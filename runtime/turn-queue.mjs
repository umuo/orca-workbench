import { randomUUID } from 'node:crypto';
import { logger } from './logger.mjs';
import { isDuoWorkflowMode } from './duo-workflow.mjs';
import { canRunMarkCompleted } from './review-outcome.mjs';

const RUNNING_TASK_STATES = new Set(['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED']);
const TERMINAL_BAD_RUN_STATUSES = new Set(['CANCELLED', 'CANCELLING', 'APPROVAL_REJECTED', 'REPAIR_LIMIT_REACHED']);
const UNKNOWN_ERR_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ECONNABORTED',
  'ENETRESET',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'TURN_TIMEOUT',
  'STEER_DELIVERY_UNKNOWN',
]);
const UNKNOWN_ERR_MSG_RE = /(?:socket hang up|econnreset|epipe|broken pipe|connection (?:reset|closed|lost|dropped|terminated|interrupted)|disconnected|premature close|stream (?:closed|aborted|reset|ended unexpectedly)|network (?:error|disconnect|lost)|fetch failed|timed ?out|timeout|连接中断|连接断开|网络中断|结果未知|超时)/i;

function classifySteerFailure(err, defaultKind = 'rejected') {
  const msg = String(err?.message || err || '').trim();
  const code = err?.code || err?.cause?.code || '';
  if (code === 'STEER_TARGET_ENDED') {
    return { kind: 'target_ended', reason: msg || '目标运行在投递前已结束' };
  }
  if (code === 'TURN_CANCELLED') {
    return { kind: 'cancelled', reason: msg || '已手动停止当前任务' };
  }
  if (code === 'STEER_DELIVERY_UNKNOWN' || err?.deliveryOutcome === 'unknown') {
    return { kind: 'unknown', reason: msg || code || '连接中断' };
  }
  if (code === 'STEER_REJECTED' || code === 'STEER_DRIVER_REJECTED' || err?.deliveryOutcome === 'rejected') {
    return { kind: 'rejected', reason: msg || '驱动明确拒收此引导' };
  }
  if (err?.deliveryOutcome === 'failed') {
    return { kind: 'failed', reason: msg || '执行失败' };
  }
  if (UNKNOWN_ERR_CODES.has(code) || UNKNOWN_ERR_MSG_RE.test(msg)) {
    return { kind: 'unknown', reason: msg || code || '连接中断' };
  }
  return { kind: defaultKind, reason: msg || (defaultKind === 'rejected' ? '驱动拒收引导' : '引导执行失败') };
}

function classifyDriverReturn(res) {
  if (!res || typeof res !== 'object') return { kind: 'succeeded', reason: '' };
  if (res.code === 'STEER_TARGET_ENDED') {
    return { kind: 'target_ended', reason: res.message || '目标运行已结束' };
  }
  if (res.outcome === 'cancelled' || res.cancelled === true) {
    return { kind: 'cancelled', reason: res.reason || res.message || '已手动停止当前任务' };
  }
  if (res.outcome === 'unknown' || res.deliveryStatus === 'unknown' || res.code === 'STEER_DELIVERY_UNKNOWN') {
    return { kind: 'unknown', reason: res.reason || res.message || '连接中断，投递结果未知' };
  }
  if (
    res.accepted === false
    || res.rejected === true
    || res.outcome === 'rejected'
    || res.code === 'STEER_REJECTED'
    || (res.ok === false && res.outcome !== 'failed')
  ) {
    return { kind: 'rejected', reason: res.reason || res.message || '驱动明确拒收此引导' };
  }
  if (res.outcome === 'failed') {
    return { kind: 'failed', reason: res.reason || res.message || '引导执行失败' };
  }
  return { kind: 'succeeded', reason: '' };
}

/**
 * Coordinates per-conversation message queuing, capability-honest task steering,
 * stale-target protection, manual stop / resume, and strict 1-at-a-time queue consumption.
 */
export class TurnQueueCoordinator {
  constructor({
    store,
    orchestrator = null,
    executeTurn = null,
    applyCheckpointSteers = null,
    resolveCoordinatorMeta = null,
    emitEvent = null,
    isAutoSupervisionPending = null,
    onTurnSettled = null,
    onManualStop = null,
  }) {
    if (!store) throw new Error('TurnQueueCoordinator requires a TaskStore');
    this.store = store;
    this.orchestrator = orchestrator;
    this.executeTurn = executeTurn;
    this.applyCheckpointSteers = applyCheckpointSteers;
    this.resolveCoordinatorMeta = resolveCoordinatorMeta;
    this.emitEvent = emitEvent;
    this.isAutoSupervisionPending = typeof isAutoSupervisionPending === 'function' ? isAutoSupervisionPending : null;
    this.onTurnSettled = typeof onTurnSettled === 'function' ? onTurnSettled : null;
    this.onManualStop = typeof onManualStop === 'function' ? onManualStop : null;

    this.activeTurns = new Map();
    this.workflowLiveByConv = new Map();
    this.workflowAbortedByRun = new Set();
    this.consumingConversations = new Set();
    this.manualStopByConv = new Set();
    this.acknowledgedRunIdByConv = new Map();

    this.unsubscribeStore = this.store.subscribe(evt => this.#handleStoreEvent(evt));
  }

  destroy() {
    try { this.unsubscribeStore?.(); } catch {}
    this.activeTurns.clear();
    this.workflowLiveByConv.clear();
    this.acknowledgedRunIdByConv.clear();
  }

  #emit(evt) {
    if (typeof this.emitEvent === 'function') {
      try { this.emitEvent(evt); } catch {}
    }
  }

  #emitExecutionUpdated(conversationId) {
    if (!conversationId) return;
    const exec = this.getExecutionState(conversationId);
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'execution.updated',
      conversationId,
      runId: exec.activeRunId,
      timestamp: new Date().toISOString(),
      payload: exec,
    });
  }

  #resolveLatestRunId(conversationId) {
    if (!conversationId) return null;
    try {
      const conv = this.store.db.prepare('SELECT latest_run_id FROM sa_conversations WHERE id=?').get(conversationId);
      if (conv?.latest_run_id) return conv.latest_run_id;
      const req = this.store.db
        .prepare('SELECT run FROM sa_requests WHERE conversation=? AND run IS NOT NULL ORDER BY rowid DESC LIMIT 1')
        .get(conversationId);
      return req?.run ?? null;
    } catch {
      return null;
    }
  }

  #resolveCoordinatorFallbackMeta() {
    if (typeof this.resolveCoordinatorMeta === 'function') {
      try {
        const meta = this.resolveCoordinatorMeta();
        if (meta && typeof meta === 'object') return meta;
      } catch {}
    }
    return {
      agentId: 'super-agent',
      agentName: '协调 Agent (Orca)',
      driverKind: 'mastra-coordinator',
      supportsLiveDelivery: false,
    };
  }

  getExecutionState(conversationId) {
    if (!conversationId || typeof conversationId !== 'string') {
      const meta = this.#resolveCoordinatorFallbackMeta();
      return {
        conversationId: null,
        isBusy: false,
        workflowRunning: false,
        activeRunId: null,
        activeTurnId: null,
        runningTaskCount: 0,
        waitingQuestionTaskCount: 0,
        pendingQuestionCount: 0,
        pendingApprovalCount: 0,
        activeTestCount: 0,
        pendingDeliveryCount: 0,
        steering: {
          available: false,
          targetKind: 'coordinator',
          targetAgentId: meta.agentId,
          targetAgentName: meta.agentName,
          targetPhase: null,
          targetRoundNo: null,
          targetTaskId: null,
          targetExecutorKey: null,
          targetSummary: '',
          targetAmbiguous: false,
          driverKind: meta.driverKind,
          supportsLiveDelivery: false,
          deliveryMode: 'unavailable',
          deliveryCapabilityLabel: '当前空闲，直接发送即可',
          runId: null,
          turnId: null,
          activeTaskLabel: null,
        },
      };
    }

    const latestRunId = this.#resolveLatestRunId(conversationId);
    let run = null;
    if (latestRunId) {
      try { run = this.store.getRun(latestRunId); } catch {}
    }

    const activeTurn = this.activeTurns.get(conversationId) || null;
    const workflowLive = this.workflowLiveByConv.get(conversationId) || null;
    const workflowRunning = Boolean(
      latestRunId
      && (this.orchestrator?.isWorkflowRunning?.(latestRunId) || this.isAutoSupervisionPending?.(latestRunId))
      && !this.workflowAbortedByRun.has(latestRunId)
      && !['CANCELLED', 'CANCELLING', 'COMPLETED'].includes(run?.status),
    );
    const tasks = run?.tasks || [];
    const approvals = run?.approvals || [];
    const questions = run?.questions || [];
    const runningTasks = tasks.filter(t => RUNNING_TASK_STATES.has(t.state));
    const waitingUserInputTasks = tasks.filter(t => t.state === 'WAITING_USER_INPUT');
    const pendingQuestions = questions.filter(q => q.status === 'pending');
    const pendingApprovals = approvals.filter(a => a.decision === 'pending');
    const activeTestCount = (latestRunId && typeof this.store.listActiveTests === 'function')
      ? this.store.listActiveTests(latestRunId).length
      : 0;
    const hasPendingDelivery = typeof this.store.hasPendingDeliveryForConversation === 'function'
      ? this.store.hasPendingDeliveryForConversation(conversationId)
      : false;

    const workflowSession = run?.workflowSession || null;
    const workflowSessionActive = Boolean(
      workflowSession &&
      ['starting', 'lead_planning', 'building', 'lead_reviewing', 'developing', 'handoff_ready', 'verifying', 'reworking'].includes(workflowSession.phase) &&
      !workflowSession.paused,
    );
    const isBusy = Boolean(
      activeTurn ||
      workflowLive ||
      workflowRunning ||
      workflowSessionActive ||
      runningTasks.length > 0 ||
      waitingUserInputTasks.length > 0 ||
      activeTestCount > 0,
    );
    const activeRunId = activeTurn?.runId
      || workflowLive?.runId
      || ((workflowRunning || workflowSessionActive || runningTasks.length > 0 || waitingUserInputTasks.length > 0 || activeTestCount > 0) ? (workflowSession?.currentRunId || latestRunId) : null);
    const activeTurnId = activeTurn?.turnId || workflowLive?.turnId || null;

    const meta = this.#resolveCoordinatorFallbackMeta();
    const liveCandidate = (activeTurn?.supportsLiveDelivery && typeof activeTurn?.steerFn === 'function')
      ? activeTurn
      : ((workflowLive?.supportsLiveDelivery && typeof workflowLive?.steerFn === 'function') ? workflowLive : null);

    const focusTask = runningTasks[0] || waitingUserInputTasks[0] || null;
    const activeTaskLabel = focusTask
      ? `${focusTask.roleName || focusTask.agent || focusTask.agentId}`
      : null;

    let steering;
    if (!isBusy) {
      steering = {
        available: false,
        targetKind: 'coordinator',
        targetAgentId: meta.agentId,
        targetAgentName: meta.agentName,
        targetPhase: null,
        targetRoundNo: null,
        targetTaskId: null,
        targetExecutorKey: null,
        targetSummary: '',
        targetAmbiguous: false,
        driverKind: meta.driverKind,
        supportsLiveDelivery: false,
        deliveryMode: 'unavailable',
        deliveryCapabilityLabel: '当前空闲，直接发送即可',
        runId: latestRunId,
        turnId: null,
        activeTaskLabel: null,
      };
    } else if (workflowSessionActive && isDuoWorkflowMode(workflowSession.mode)) {
      const wfRound = Number(workflowSession.currentRoundNo || 1);
      const isBuilderStage = workflowSession.phase === 'building' || workflowSession.phase === 'executing';
      const isLeadReviewStage = ['lead_reviewing', 'verifying', 'handoff_ready'].includes(workflowSession.phase);
      const normalizedPhase = isBuilderStage ? 'building' : (isLeadReviewStage ? 'lead_reviewing' : workflowSession.phase);
      const wfTargetAgentId = isBuilderStage
        ? (workflowSession.builderAgentId || workflowSession.executorAgentId || '')
        : (workflowSession.leadAgentId || workflowSession.verifierAgentId || '');
      const wfRoleTitle = isBuilderStage ? '施工方' : '主导者';
      const wfTargetAgentName = isBuilderStage
        ? (workflowSession.builderAgentName || workflowSession.builderAgentId || '施工方')
        : (workflowSession.leadAgentName || workflowSession.leadAgentId || '主导者');
      const wfDisplayLabel = `${wfRoleTitle} · ${wfTargetAgentName}`;
      const stageActionText = isBuilderStage
        ? (wfRound > 1 ? '返工施工' : '施工')
        : (isLeadReviewStage ? '检查验收' : '规划指令');
      steering = {
        available: true,
        targetKind: 'workflow_stage',
        targetAgentId: wfTargetAgentId,
        targetAgentName: wfDisplayLabel,
        targetPhase: normalizedPhase,
        targetRoundNo: wfRound,
        targetTaskId: runningTasks[0]?.taskId || null,
        targetExecutorKey: `wf:${workflowSession.workId}:r${wfRound}:${normalizedPhase}:${wfTargetAgentId}`,
        targetSummary: `发给 ${wfDisplayLabel} · 第 ${wfRound} 轮${stageActionText}`,
        targetAmbiguous: true,
        driverKind: isBuilderStage ? 'duo-builder' : 'duo-lead',
        supportsLiveDelivery: false,
        deliveryMode: 'checkpoint',
        deliveryCapabilityLabel: `将于下一检查点送达 ${wfDisplayLabel}（加 @施工方 可直达施工方）`,
        runId: activeRunId,
        turnId: null,
        activeTaskLabel: runningTasks[0] ? `${wfDisplayLabel}（第 ${wfRound} 轮${stageActionText}）` : null,
      };
    } else if (liveCandidate) {
      const tAgentId = liveCandidate.targetAgentId || meta.agentId;
      const tAgentName = liveCandidate.targetAgentName || meta.agentName;
      const tTaskId = runningTasks[0]?.taskId || null;
      const targetAmbiguous = runningTasks.length > 0;
      steering = {
        available: true,
        targetKind: 'coordinator',
        targetAgentId: tAgentId,
        targetAgentName: tAgentName,
        targetPhase: 'live',
        targetRoundNo: Number(run?.deliveryRound || 1),
        targetTaskId: tTaskId,
        targetExecutorKey: `turn:${liveCandidate.turnId || ''}:run:${liveCandidate.runId || activeRunId || ''}:agent:${tAgentId}:task:${tTaskId || ''}`,
        targetSummary: targetAmbiguous ? `发给 ${tAgentName}（当前执行：${activeTaskLabel}）` : '',
        targetAmbiguous,
        driverKind: liveCandidate.driverKind || meta.driverKind,
        supportsLiveDelivery: true,
        deliveryMode: 'live',
        deliveryCapabilityLabel: '支持即时投递',
        runId: liveCandidate.runId || activeRunId,
        turnId: liveCandidate.turnId || activeTurnId,
        activeTaskLabel,
      };
    } else {
      const refTurn = activeTurn || workflowLive;
      const tAgentId = refTurn?.targetAgentId || meta.agentId;
      const tAgentName = refTurn?.targetAgentName || meta.agentName;
      const tTaskId = focusTask?.taskId || null;
      const onlyWaitingInput = runningTasks.length === 0 && waitingUserInputTasks.length > 0;
      const targetAmbiguous = runningTasks.length > 0 || waitingUserInputTasks.length > 0;
      const waitingPhase = onlyWaitingInput ? 'waiting_user_input' : 'checkpoint';
      steering = {
        available: true,
        targetKind: 'coordinator',
        targetAgentId: tAgentId,
        targetAgentName: tAgentName,
        targetPhase: waitingPhase,
        targetRoundNo: Number(run?.deliveryRound || 1),
        targetTaskId: tTaskId,
        targetExecutorKey: `turn:${activeTurnId || ''}:run:${activeRunId || ''}:agent:${tAgentId}:task:${tTaskId || ''}`,
        targetSummary: targetAmbiguous
          ? (onlyWaitingInput
              ? `发给 ${tAgentName}（当前待答复：${activeTaskLabel}）`
              : `发给 ${tAgentName}（当前执行：${activeTaskLabel}）`)
          : '',
        targetAmbiguous,
        driverKind: refTurn?.driverKind || meta.driverKind,
        supportsLiveDelivery: false,
        deliveryMode: 'checkpoint',
        deliveryCapabilityLabel: onlyWaitingInput
          ? '协作任务等待答复中，新消息将入队保留，待当前任务完成后处理'
          : '待下一检查点投递（当前执行驱动不支持运行中即时注入）',
        runId: activeRunId,
        turnId: activeTurnId,
        activeTaskLabel,
      };
    }

    return {
      conversationId,
      isBusy,
      workflowRunning,
      activeRunId,
      activeTurnId,
      runningTaskCount: runningTasks.length,
      waitingQuestionTaskCount: waitingUserInputTasks.length,
      pendingQuestionCount: Math.max(pendingQuestions.length, waitingUserInputTasks.filter(t => Boolean(t.pendingQuestion)).length),
      pendingApprovalCount: pendingApprovals.length,
      activeTestCount,
      pendingDeliveryCount: hasPendingDelivery ? 1 : 0,
      steering,
    };
  }

  /**
   * Register an active turn (planning / direct / follow-up / queue-consumer / checkpoint-steer)
   * so UI busy state, steering capability, and manual stop reflect the live session truthfully.
   */
  beginTurn({ conversationId, runId = null, kind = 'turn', meta = null } = {}) {
    if (!conversationId || typeof conversationId !== 'string') {
      throw new Error('INVALID_CONVERSATION_ID');
    }
    const turnId = randomUUID();
    const fallbackMeta = meta || this.#resolveCoordinatorFallbackMeta();
    this.manualStopByConv.delete(conversationId);
    if (runId && this.acknowledgedRunIdByConv.get(conversationId) !== runId) {
      this.acknowledgedRunIdByConv.delete(conversationId);
    }

    const record = {
      turnId,
      conversationId,
      runId,
      kind,
      driverKind: fallbackMeta.driverKind || 'mastra-coordinator',
      targetAgentId: fallbackMeta.agentId || 'super-agent',
      targetAgentName: fallbackMeta.agentName || '协调 Agent (Orca)',
      supportsLiveDelivery: Boolean(fallbackMeta.supportsLiveDelivery),
      steerFn: null,
      abortFn: null,
      manuallyStopped: false,
    };
    this.activeTurns.set(conversationId, record);
    this.#emitExecutionUpdated(conversationId);

    const registerLiveSession = live => {
      const current = this.activeTurns.get(conversationId);
      if (!current || current.turnId !== turnId) return () => {};
      if (live && typeof live === 'object') {
        current.driverKind = live.driverKind || current.driverKind;
        current.targetAgentId = live.targetAgentId || current.targetAgentId;
        current.targetAgentName = live.targetAgentName || current.targetAgentName;
        current.supportsLiveDelivery = Boolean(live.supportsLiveDelivery && typeof live.steerFn === 'function');
        current.steerFn = typeof live.steerFn === 'function' ? live.steerFn : null;
        current.abortFn = typeof live.abortFn === 'function' ? live.abortFn : null;
      }
      this.#emitExecutionUpdated(conversationId);
      return () => {
        const latest = this.activeTurns.get(conversationId);
        if (!latest || latest.turnId !== turnId) return;
        latest.supportsLiveDelivery = false;
        latest.steerFn = null;
        latest.abortFn = null;
        this.#emitExecutionUpdated(conversationId);
      };
    };

    const updateRunId = nextRunId => {
      const current = this.activeTurns.get(conversationId);
      if (current && current.turnId === turnId && nextRunId) {
        current.runId = nextRunId;
        if (this.acknowledgedRunIdByConv.get(conversationId) !== nextRunId) {
          this.acknowledgedRunIdByConv.delete(conversationId);
        }
        this.#emitExecutionUpdated(conversationId);
      }
    };

    const isManuallyStopped = () => Boolean(record.manuallyStopped || this.manualStopByConv.has(conversationId));

    const finish = ({ outcome = 'succeeded', runId: resolvedRunId = null, errorMessage = null } = {}) => {
      const current = this.activeTurns.get(conversationId);
      if (current && current.turnId === turnId) {
        this.activeTurns.delete(conversationId);
      }
      const effectiveRunId = resolvedRunId || record.runId || null;
      this.#emitExecutionUpdated(conversationId);

      if (outcome === 'cancelled' || isManuallyStopped()) {
        this.#pauseQueueIfNonEmpty(
          conversationId,
          'manual_stop',
          '已手动停止当前任务，排队消息已保留；点击「恢复队列」后逐条执行。',
        );
        return;
      }
      if (outcome === 'failed') {
        this.#pauseQueueIfNonEmpty(
          conversationId,
          'task_failed',
          `当前任务执行失败（${errorMessage || '请核查错误后手动恢复队列'}），排队消息已保留。`,
        );
        return;
      }
      if (outcome === 'succeeded') {
        try { this.onTurnSettled?.(conversationId, effectiveRunId); } catch {}
        this.#scheduleSettleCheck(conversationId, effectiveRunId);
      }
    };

    return {
      turnId,
      registerLiveSession,
      updateRunId,
      isManuallyStopped,
      finish,
    };
  }

  attachWorkflowLiveSession(runId, live) {
    if (!runId || !live || typeof live !== 'object') return () => {};
    let run = null;
    try { run = this.store.getRun(runId); } catch {}
    const convId = run?.conversationId || null;
    if (this.workflowAbortedByRun.has(runId) || ['CANCELLED', 'CANCELLING', 'COMPLETED'].includes(run?.status)) {
      try { live.abortFn?.(); } catch {}
      return () => {};
    }
    if (!convId) return () => {};

    const turnId = `wf-${randomUUID()}`;
    const record = {
      turnId,
      conversationId: convId,
      runId,
      driverKind: live.driverKind || 'mastra-coordinator',
      targetAgentId: live.targetAgentId || 'super-agent',
      targetAgentName: live.targetAgentName || '协调 Agent (Orca)',
      supportsLiveDelivery: Boolean(live.supportsLiveDelivery && typeof live.steerFn === 'function'),
      steerFn: typeof live.steerFn === 'function' ? live.steerFn : null,
      abortFn: typeof live.abortFn === 'function' ? live.abortFn : null,
    };
    this.workflowLiveByConv.set(convId, record);
    this.#emitExecutionUpdated(convId);

    return () => {
      const cur = this.workflowLiveByConv.get(convId);
      if (cur && cur.turnId === turnId) {
        this.workflowLiveByConv.delete(convId);
        this.#emitExecutionUpdated(convId);
      }
    };
  }

  onWorkflowStarted(runId) {
    if (!runId) return;
    let convId = null;
    try { convId = this.store.getRun(runId)?.conversationId || null; } catch {}
    if (!convId) return;
    this.workflowAbortedByRun.delete(runId);
    this.manualStopByConv.delete(convId);
    this.#emitExecutionUpdated(convId);
  }

  onWorkflowSettled(runId) {
    if (!runId) return;
    let run = null;
    try { run = this.store.getRun(runId); } catch {}
    const convId = run?.conversationId;
    if (!convId) return;
    this.workflowLiveByConv.delete(convId);
    this.#emitExecutionUpdated(convId);
    if (!this.manualStopByConv.has(convId) && !this.workflowAbortedByRun.has(runId)) {
      this.#scheduleSettleCheck(convId, runId);
    }
    this.workflowAbortedByRun.delete(runId);
  }

  #pauseQueueIfNonEmpty(conversationId, reason, detail) {
    if (!conversationId) return;
    const queue = this.store.getQueueState(conversationId);
    if (!queue.items.length) return;
    if (queue.paused && queue.pauseReason === reason && queue.pauseDetail === detail) return;
    this.store.setQueuePaused(conversationId, { paused: true, reason, detail });
  }

  #pauseQueueForWaitingUserInput(conversationId) {
    if (!conversationId) return;
    if (this.manualStopByConv.has(conversationId)) return;
    const queue = this.store.getQueueState(conversationId);
    if (!queue.items.length) return;
    if (queue.paused && ['manual_stop', 'waiting_approval', 'approval_rejected', 'task_failed'].includes(queue.pauseReason)) {
      return;
    }
    this.#pauseQueueIfNonEmpty(conversationId, 'waiting_user_input', '存在待用户答复的协作任务提问，排队消息已暂停等待回复。');
  }

  #hasConversationWaitingUserInput(conversationId) {
    if (!conversationId) return false;
    try {
      const waitingTask = this.store.db.prepare(`
        SELECT 1
        FROM sa_tasks t
        JOIN sa_runs r ON r.id = t.run
        WHERE r.conversation = ?
          AND t.state = 'WAITING_USER_INPUT'
        LIMIT 1
      `).get(conversationId);
      if (waitingTask) return true;

      const pendingQuestion = this.store.db.prepare(`
        SELECT 1
        FROM sa_task_questions q
        JOIN sa_runs r ON r.id = q.run_id
        WHERE (r.conversation = ? OR q.conversation_id = ?)
          AND q.status = 'pending'
        LIMIT 1
      `).get(conversationId, conversationId);
      return Boolean(pendingQuestion);
    } catch {
      const exec = this.getExecutionState(conversationId);
      return Boolean(exec.waitingQuestionTaskCount > 0 || exec.pendingQuestionCount > 0);
    }
  }

  #hasConversationPendingApproval(conversationId) {
    if (!conversationId) return false;
    try {
      const waitingApprovalTask = this.store.db.prepare(`
        SELECT 1
        FROM sa_tasks t
        JOIN sa_runs r ON r.id = t.run
        WHERE r.conversation = ?
          AND t.state = 'WAITING_APPROVAL'
        LIMIT 1
      `).get(conversationId);
      if (waitingApprovalTask) return true;

      const pendingApproval = this.store.db.prepare(`
        SELECT 1
        FROM sa_approvals a
        JOIN sa_runs r ON r.id = a.run_id
        WHERE r.conversation = ?
          AND a.decision = 'pending'
        LIMIT 1
      `).get(conversationId);
      return Boolean(pendingApproval);
    } catch {
      const exec = this.getExecutionState(conversationId);
      return exec.pendingApprovalCount > 0;
    }
  }

  #maybeClearWaitingUserInputPause(conversationId, evtRunId = null) {
    if (!conversationId) return false;
    if (this.manualStopByConv.has(conversationId)) return false;
    const queue = this.store.getQueueState(conversationId);
    if (!queue.paused || queue.pauseReason !== 'waiting_user_input') return false;

    const latestRunId = this.#resolveLatestRunId(conversationId);
    if (evtRunId && latestRunId && evtRunId !== latestRunId) return false;

    if (this.#hasConversationWaitingUserInput(conversationId)) return false;

    const exec = this.getExecutionState(conversationId);
    if (exec.pendingApprovalCount > 0 || this.#hasConversationPendingApproval(conversationId)) {
      this.#pauseQueueIfNonEmpty(conversationId, 'waiting_approval', '存在待人工审批操作，排队消息已暂停等待审批处理。');
      return false;
    }
    if (exec.pendingDeliveryCount > 0) {
      this.#pauseQueueIfNonEmpty(
        conversationId,
        'waiting_acceptance',
        '当前工程交付等待人工验收，队列中后续需求已按原顺序保留，验收通过后继续执行。',
      );
      return false;
    }

    this.store.setQueuePaused(conversationId, { paused: false });
    return true;
  }

  #handleStoreEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    let convId = evt.conversationId || null;
    if (!convId && evt.runId) {
      try { convId = this.store.getRun(evt.runId)?.conversationId || null; } catch {}
    }
    if (!convId) return;

    if (evt.type === 'task.updated') {
      const state = evt.payload?.state;
      this.#emitExecutionUpdated(convId);
      const isAckedOldRun = Boolean(evt.runId && this.acknowledgedRunIdByConv.get(convId) === evt.runId);
      if (state === 'WAITING_APPROVAL') {
        this.#pauseQueueIfNonEmpty(convId, 'waiting_approval', '存在待人工审批操作，排队消息已暂停等待审批处理。');
      } else if (state === 'WAITING_USER_INPUT') {
        this.#pauseQueueForWaitingUserInput(convId);
      } else if (state === 'RUNNING') {
        if (evt.payload?.resumedFromSlotQueue === true || Boolean(evt.payload?.questionId)) {
          this.#maybeClearWaitingUserInputPause(convId, evt.runId);
        }
      } else if (state === 'FAILED' || state === 'INTERRUPTED') {
        if (isAckedOldRun) {
          if (!this.manualStopByConv.has(convId) && !this.getExecutionState(convId).isBusy) {
            this.#scheduleSettleCheck(convId, null);
          }
        } else {
          this.#pauseQueueIfNonEmpty(convId, 'task_failed', '子任务执行失败或中断，排队消息已保留；请核查后手动恢复。');
        }
      } else if (state === 'CANCELLED') {
        if (isAckedOldRun) {
          if (!this.manualStopByConv.has(convId) && !this.getExecutionState(convId).isBusy) {
            this.#scheduleSettleCheck(convId, null);
          }
        } else {
          this.#pauseQueueIfNonEmpty(convId, 'manual_stop', '当前任务已停止，排队消息已保留；点击「恢复队列」后逐条执行。');
        }
      } else if (state === 'SUCCEEDED') {
        const exec = this.getExecutionState(convId);
        const queue = this.store.getQueueState(convId);
        if (queue.paused && queue.pauseReason === 'waiting_approval' && exec.pendingApprovalCount === 0 && exec.pendingDeliveryCount === 0) {
          this.store.setQueuePaused(convId, { paused: false });
        }
        this.#scheduleSettleCheck(convId, evt.runId);
      }
      return;
    }

    if (evt.type === 'task.question_requested') {
      this.#emitExecutionUpdated(convId);
      this.#pauseQueueForWaitingUserInput(convId);
      return;
    }

    if (evt.type === 'task.question_answered') {
      this.#emitExecutionUpdated(convId);
      this.#maybeClearWaitingUserInputPause(convId, evt.runId);
      return;
    }

    if (evt.type === 'task.question_resolved') {
      this.#emitExecutionUpdated(convId);
      return;
    }

    if (evt.type === 'test.started') {
      this.#emitExecutionUpdated(convId);
      return;
    }

    if (evt.type === 'test.finished') {
      this.#emitExecutionUpdated(convId);
      this.#scheduleSettleCheck(convId, evt.runId);
      return;
    }

    if (evt.type === 'delivery.updated') {
      this.#emitExecutionUpdated(convId);
      const deliveryStatus = evt.payload?.delivery?.acceptanceStatus || evt.payload?.status;
      if (deliveryStatus === 'pending') {
        this.#pauseQueueIfNonEmpty(
          convId,
          'waiting_acceptance',
          '当前工程交付等待人工验收，队列中后续需求已按原顺序保留，验收通过后继续执行。',
        );
      } else if (deliveryStatus === 'changes_requested') {
        this.#pauseQueueIfNonEmpty(
          convId,
          'rework_in_progress',
          '当前工作正在返工修复中，队列中独立需求保持原顺序等待，验收通过后继续执行。',
        );
      } else if (deliveryStatus === 'accepted') {
        const exec = this.getExecutionState(convId);
        const queue = this.store.getQueueState(convId);
        if (exec.pendingDeliveryCount === 0 && exec.pendingApprovalCount === 0 && !this.manualStopByConv.has(convId)) {
          if (queue.paused && ['waiting_acceptance', 'rework_in_progress'].includes(queue.pauseReason)) {
            this.store.setQueuePaused(convId, { paused: false });
          }
          this.#scheduleSettleCheck(convId, evt.runId);
        }
      }
      return;
    }

    if (evt.type === 'approval.requested') {
      this.#emitExecutionUpdated(convId);
      this.#pauseQueueIfNonEmpty(convId, 'waiting_approval', '存在待人工审批操作，排队消息已暂停等待审批处理。');
      return;
    }

    if (evt.type === 'approval.resolved') {
      this.#emitExecutionUpdated(convId);
      const decision = evt.payload?.decision;
      if (decision === 'rejected') {
        this.#pauseQueueIfNonEmpty(convId, 'approval_rejected', '审批已拒绝，排队消息已暂停保留；确认后可手动恢复。');
      } else if (decision === 'approved') {
        const exec = this.getExecutionState(convId);
        const queue = this.store.getQueueState(convId);
        if (exec.pendingApprovalCount === 0 && exec.pendingDeliveryCount > 0) {
          this.#pauseQueueIfNonEmpty(
            convId,
            'waiting_acceptance',
            '当前工程交付等待人工验收，队列中后续需求已按原顺序保留，验收通过后继续执行。',
          );
          return;
        }
        let stillHasWaitingApprovalTask = false;
        if (evt.runId) {
          try {
            const r = this.store.getRun(evt.runId);
            stillHasWaitingApprovalTask = Boolean(r?.tasks?.some(t => t.state === 'WAITING_APPROVAL'));
          } catch {}
        }
        if (exec.pendingApprovalCount === 0 && !stillHasWaitingApprovalTask && queue.paused && queue.pauseReason === 'waiting_approval') {
          this.store.setQueuePaused(convId, { paused: false });
        }
        this.#scheduleSettleCheck(convId, evt.runId);
      }
      return;
    }

    if (evt.type === 'run.updated') {
      this.#emitExecutionUpdated(convId);
      const status = evt.payload?.status;
      const isAckedOldRun = Boolean(evt.runId && this.acknowledgedRunIdByConv.get(convId) === evt.runId);
      if (status === 'WAITING_APPROVAL') {
        this.#pauseQueueIfNonEmpty(convId, 'waiting_approval', '存在待人工审批操作，排队消息已暂停等待审批处理。');
      } else if (status === 'CANCELLED') {
        if (isAckedOldRun) {
          if (!this.manualStopByConv.has(convId) && !this.getExecutionState(convId).isBusy) {
            this.#scheduleSettleCheck(convId, null);
          }
        } else {
          this.#pauseQueueIfNonEmpty(convId, 'manual_stop', '当前任务已停止，排队消息已保留；点击「恢复队列」后逐条执行。');
        }
      } else if (status === 'APPROVAL_REJECTED') {
        if (!isAckedOldRun) {
          this.#pauseQueueIfNonEmpty(convId, 'approval_rejected', '审批已拒绝，排队消息已暂停保留；确认后可手动恢复。');
        }
      } else if (status === 'REPAIR_LIMIT_REACHED') {
        if (!isAckedOldRun) {
          this.#pauseQueueIfNonEmpty(convId, 'task_failed', '已达到最大自动修复轮次上限，排队消息已暂停保留；请核查后手动恢复。');
        }
      } else if (status === 'COMPLETED') {
        const exec = this.getExecutionState(convId);
        const queue = this.store.getQueueState(convId);
        if (exec.pendingDeliveryCount > 0) {
          this.#pauseQueueIfNonEmpty(
            convId,
            'waiting_acceptance',
            '当前工程交付等待人工验收，队列中后续需求已按原顺序保留，验收通过后继续执行。',
          );
          return;
        }
        if (queue.paused && queue.pauseReason === 'waiting_approval') {
          this.store.setQueuePaused(convId, { paused: false });
        }
        this.#scheduleSettleCheck(convId, evt.runId);
      }
      return;
    }

    if (evt.type === 'workflow.updated') {
      this.#emitExecutionUpdated(convId);
      const wf = evt.payload?.workflowSession || evt.payload || null;
      const phase = wf?.phase;
      if (wf?.paused) {
        this.#pauseQueueIfNonEmpty(
          convId,
          'workflow_paused',
          wf.pauseReason || '自主开发验收流程已暂停，队列中后续需求已按原顺序保留。',
        );
      } else if (phase === 'blocked') {
        this.#pauseQueueIfNonEmpty(
          convId,
          'verification_blocked',
          wf.blockingReason || 'Codex 独立验收受阻，队列中后续需求已暂停保留；核查或重试通过后继续。',
        );
      } else if (phase === 'waiting_user_confirmation') {
        this.#pauseQueueIfNonEmpty(
          convId,
          'waiting_acceptance',
          'Codex 独立验收已通过，等待用户最终确认；队列中后续需求已按原顺序保留。',
        );
      } else if (['verifying', 'reworking', 'rework_pending'].includes(phase)) {
        this.#pauseQueueIfNonEmpty(
          convId,
          'rework_in_progress',
          '当前工作处于 Codex 独立验收/返工阶段，队列中后续需求保持原顺序等待。',
        );
      } else if (phase === 'completed') {
        const exec = this.getExecutionState(convId);
        const queue = this.store.getQueueState(convId);
        if (exec.pendingDeliveryCount === 0 && exec.pendingApprovalCount === 0 && !this.manualStopByConv.has(convId)) {
          if (queue.paused && ['waiting_acceptance', 'rework_in_progress', 'workflow_paused', 'verification_blocked'].includes(queue.pauseReason)) {
            this.store.setQueuePaused(convId, { paused: false });
          }
          this.#scheduleSettleCheck(convId, evt.runId);
        }
      }
    }
  }

  #scheduleSettleCheck(conversationId, runId = null) {
    if (!conversationId) return;
    queueMicrotask(() => {
      void this.#onConversationMaybeSettled(conversationId, runId);
    });
  }

  async #onConversationMaybeSettled(conversationId, runId = null) {
    if (!conversationId || this.consumingConversations.has(conversationId)) return;
    if (this.manualStopByConv.has(conversationId)) return;

    const exec = this.getExecutionState(conversationId);
    if (exec.isBusy) return;
    if (exec.pendingApprovalCount > 0) {
      this.#pauseQueueIfNonEmpty(conversationId, 'waiting_approval', '存在待人工审批操作，排队消息已暂停等待审批处理。');
      return;
    }
    if (exec.pendingDeliveryCount > 0) {
      this.#pauseQueueIfNonEmpty(
        conversationId,
        'waiting_acceptance',
        '当前工程交付等待人工验收，队列中后续需求已按原顺序保留，验收通过后继续执行。',
      );
      return;
    }

    const latestRunId = this.#resolveLatestRunId(conversationId);
    const checkRunId = runId || latestRunId;
    const ackRunId = this.acknowledgedRunIdByConv.get(conversationId) || null;
    const ignoreCheckRun = Boolean(checkRunId && ackRunId && checkRunId === ackRunId);

    if (checkRunId && !ignoreCheckRun) {
      if (this.isAutoSupervisionPending?.(checkRunId)) {
        return;
      }
      let run = null;
      try { run = this.store.getRun(checkRunId); } catch {}
      if (run) {
        if (run.tasks.some(t => ['FAILED', 'INTERRUPTED'].includes(t.state))) {
          this.#pauseQueueIfNonEmpty(conversationId, 'task_failed', '当前运行存在失败或中断任务，排队消息已保留；请核查后手动恢复。');
          return;
        }
        if (run.status === 'REPAIR_LIMIT_REACHED' && checkRunId === latestRunId) {
          this.#pauseQueueIfNonEmpty(conversationId, 'task_failed', '已达到最大自动修复轮次上限，排队消息已暂停保留；请核查后手动恢复。');
          return;
        }
        if (TERMINAL_BAD_RUN_STATUSES.has(run.status) && checkRunId === latestRunId) {
          // Do not auto-drain after a stop/cancel/reject unless user explicitly clicks 恢复队列
          const q = this.store.getQueueState(conversationId);
          if (q.paused) return;
        }
        if (run.status === 'WAITING_APPROVAL' || run.tasks.some(t => t.state === 'WAITING_APPROVAL' || t.state === 'WAITING_USER_INPUT')) {
          return;
        }
        if (run.status === 'ACTIVE' && run.tasks.some(t => t.state === 'READY' || t.state === 'BLOCKED')) {
          return;
        }
        if (run.status === 'ACTIVE' && run.tasks.length > 0 && !canRunMarkCompleted(run)) {
          return;
        }
      }
    }

    // 1. Apply any pending checkpoint steer bound specifically to this settled runId ONCE before draining queue.
    if (checkRunId && !ignoreCheckRun && this.store.hasPendingSteersForRun(checkRunId) && typeof this.applyCheckpointSteers === 'function') {
      const steers = this.store.claimPendingSteersForRun(checkRunId);
      if (steers.length > 0) {
        const steerIds = steers.map(s => s.id);
        this.consumingConversations.add(conversationId);
        let outcome = 'succeeded';
        let failureReason = '';
        try {
          const res = await this.applyCheckpointSteers({ conversationId, runId: checkRunId, steers });
          const classified = classifyDriverReturn(res);
          outcome = classified.kind;
          failureReason = classified.reason;
        } catch (err) {
          if (err?.code === 'TURN_CANCELLED' || this.manualStopByConv.has(conversationId)) {
            outcome = 'cancelled';
            failureReason = err?.message || '已手动停止';
          } else {
            const classified = classifySteerFailure(err, 'failed');
            outcome = classified.kind;
            failureReason = classified.reason;
          }
          logger.error('turn-queue', 'Failed applying checkpoint steer', {
            conversationId,
            runId: checkRunId,
            outcome,
            error: err?.message,
          });
        } finally {
          this.consumingConversations.delete(conversationId);
        }

        if (outcome === 'cancelled' || this.manualStopByConv.has(conversationId)) {
          this.store.finalizeClaimedSteers(steerIds, {
            deliveryStatus: 'cancelled',
            deliveryDetail: '检查点引导投递已手动停止',
            deliveredAt: null,
            appliedAt: null,
          });
          this.#pauseQueueIfNonEmpty(
            conversationId,
            'manual_stop',
            '已手动停止当前任务，排队消息已保留；点击「恢复队列」后逐条执行。',
          );
          return;
        }
        if (outcome === 'unknown') {
          const detailReason = failureReason || '连接中断';
          this.store.finalizeClaimedSteers(steerIds, {
            deliveryStatus: 'unknown',
            deliveryDetail: `连接中断，投递结果未知（${detailReason}）；已保留原文，请确认对方是否已收到后再决定是否重试，不会自动重复执行。`,
            deliveredAt: null,
            appliedAt: null,
          });
          this.#pauseQueueIfNonEmpty(
            conversationId,
            'steer_unknown',
            `引导投递结果未知（${detailReason}），已暂停后续队列以免重复执行；核查后可手动重试或恢复队列。`,
          );
          return;
        }
        if (outcome === 'failed' || outcome === 'rejected' || outcome === 'target_ended') {
          const detailReason = failureReason || '驱动执行失败';
          this.store.finalizeClaimedSteers(steerIds, {
            deliveryStatus: outcome === 'rejected' ? 'rejected' : 'failed',
            deliveryDetail: `检查点引导投递失败：${detailReason}`,
            deliveredAt: null,
            appliedAt: null,
          });
          this.#pauseQueueIfNonEmpty(
            conversationId,
            'steer_failed',
            `检查点引导执行失败（${detailReason}），已暂停后续队列；原文已保留，请核查后决定是否重试或恢复队列。`,
          );
          return;
        }

        const confirmedAt = new Date().toISOString();
        const appliedSteers = this.store.finalizeClaimedSteers(steerIds, {
          deliveryStatus: 'applied',
          deliveryDetail: '协调 Agent 已确认接收并应用此引导',
          deliveredAt: confirmedAt,
          appliedAt: confirmedAt,
        });
        for (const s of appliedSteers) {
          this.store.addConfirmedSteerMessage(s);
        }
        this.#scheduleSettleCheck(conversationId, checkRunId);
        return;
      }
    }

    // 2. Sequentially consume strictly ONE queued message if queue is active and not paused.
    if (typeof this.executeTurn !== 'function') return;
    const queue = this.store.getQueueState(conversationId);
    if (queue.paused || queue.items.length === 0) return;

    this.consumingConversations.add(conversationId);
    const nextItem = this.store.claimNextQueuedMessage(conversationId);
    if (!nextItem) {
      this.consumingConversations.delete(conversationId);
      return;
    }

    let outcome = 'succeeded';
    let nextRunId = nextItem.runId || null;
    try {
      const res = await this.executeTurn({
        conversationId,
        item: nextItem,
        isQueueConsumer: true,
      });
      if (res?.outcome) outcome = res.outcome;
      if (res?.runId) nextRunId = res.runId;
    } catch (err) {
      outcome = (err?.code === 'TURN_CANCELLED' || this.manualStopByConv.has(conversationId))
        ? 'cancelled'
        : 'failed';
      logger.error('turn-queue', 'Queued message execution failed', {
        conversationId,
        itemId: nextItem.id,
        error: err?.message,
      });
    } finally {
      this.consumingConversations.delete(conversationId);
    }

    if (outcome === 'cancelled' || this.manualStopByConv.has(conversationId)) {
      this.#pauseQueueIfNonEmpty(
        conversationId,
        'manual_stop',
        '已手动停止当前任务，排队消息已保留；点击「恢复队列」后逐条执行。',
      );
      return;
    }
    if (outcome === 'failed') {
      this.#pauseQueueIfNonEmpty(
        conversationId,
        'task_failed',
        '上一条消息执行失败，后续排队消息已暂停保留；核查后可手动恢复。',
      );
      return;
    }
    if (outcome === 'succeeded') {
      this.#scheduleSettleCheck(conversationId, nextRunId);
    }
  }

  #buildStaleTargetResponse({ content, conversationId, expectedRunId, expectedTurnId, targetAgentName, sourceQueueItemId = null }) {
    return {
      ok: false,
      code: 'STEER_TARGET_ENDED',
      originalText: String(content ?? '').trim(),
      conversationId,
      expectedRunId: expectedRunId ?? null,
      expectedTurnId: expectedTurnId ?? null,
      targetAgentName: targetAgentName || '协调 Agent',
      sourceQueueItemId,
      message: '目标运行在投递前已结束，已保留原文；请选择将其加入队列或丢弃，避免误投给下一轮。',
    };
  }

  #buildTargetChangedResponse({
    content,
    conversationId,
    execState,
    expectedTargetKey = null,
    expectedTargetLabel = null,
    sourceQueueItemId = null,
  }) {
    const prevLabel = expectedTargetLabel || '原执行目标';
    const nextSummary = execState?.steering?.targetSummary || `发给 ${execState?.steering?.targetAgentName || '当前执行器'}`;
    return {
      ok: false,
      code: 'STEER_TARGET_CHANGED',
      originalText: String(content ?? '').trim(),
      conversationId,
      expectedTargetKey: expectedTargetKey ?? null,
      previousTargetLabel: prevLabel,
      currentTargetKey: execState?.steering?.targetExecutorKey ?? null,
      currentTargetName: execState?.steering?.targetAgentName || '协调 Agent',
      currentTargetSummary: nextSummary,
      sourceQueueItemId,
      queue: this.store.getQueueState(conversationId),
      steers: this.store.listSteers(conversationId),
      execution: execState,
      message: `引导目标已变化（${prevLabel} → ${execState?.steering?.targetAgentName || '新执行器'}），已保留原文，避免误发给下一位执行者。`,
    };
  }

  #isTargetChanged(execState, { expectedTargetKey = null, expectedAgentId = null, expectedPhase = null } = {}) {
    if (!execState?.isBusy || !execState.steering) return false;
    const s = execState.steering;
    if (expectedTargetKey && s.targetExecutorKey && expectedTargetKey !== s.targetExecutorKey) {
      return true;
    }
    if (expectedAgentId && s.targetAgentId && expectedAgentId !== s.targetAgentId) {
      return true;
    }
    if (expectedPhase && s.targetPhase && expectedPhase !== s.targetPhase) {
      return true;
    }
    return false;
  }

  #isTargetStale(execState, expectedRunId, expectedTurnId, activeTurn) {
    if (!execState.isBusy) return true;
    if (expectedRunId && (!execState.activeRunId || execState.activeRunId !== expectedRunId)) {
      return true;
    }
    if (expectedTurnId) {
      if (activeTurn && activeTurn.turnId !== expectedTurnId) return true;
      if (!activeTurn && execState.activeTurnId && execState.activeTurnId !== expectedTurnId) return true;
      if (!activeTurn && !execState.activeTurnId && !expectedRunId) return true;
    }
    return false;
  }

  async steerConversation({
    conversationId,
    content,
    expectedRunId = null,
    expectedTurnId = null,
    expectedTargetKey = null,
    expectedAgentId = null,
    expectedPhase = null,
    expectedTargetLabel = null,
    sourceQueueItemId = null,
  } = {}) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const clean = String(content ?? '').trim();
    if (!clean || clean.length > 16000) throw new Error('INVALID_STEER_CONTENT');

    const execState = this.getExecutionState(conversationId);
    const activeTurn = this.activeTurns.get(conversationId) || this.workflowLiveByConv.get(conversationId) || null;

    if (!execState.isBusy) {
      return this.#buildStaleTargetResponse({
        content: clean,
        conversationId,
        expectedRunId,
        expectedTurnId,
        targetAgentName: execState.steering.targetAgentName,
        sourceQueueItemId,
      });
    }

    if (expectedTurnId && this.#isTargetStale(execState, null, expectedTurnId, activeTurn)) {
      return this.#buildStaleTargetResponse({
        content: clean,
        conversationId,
        expectedRunId,
        expectedTurnId,
        targetAgentName: execState.steering.targetAgentName,
        sourceQueueItemId,
      });
    }

    if (this.#isTargetChanged(execState, { expectedTargetKey, expectedAgentId, expectedPhase })) {
      return this.#buildTargetChangedResponse({
        content: clean,
        conversationId,
        execState,
        expectedTargetKey,
        expectedTargetLabel,
        sourceQueueItemId,
      });
    }

    if (this.#isTargetStale(execState, expectedRunId, expectedTurnId, activeTurn)) {
      return this.#buildStaleTargetResponse({
        content: clean,
        conversationId,
        expectedRunId,
        expectedTurnId,
        targetAgentName: execState.steering.targetAgentName,
        sourceQueueItemId,
      });
    }

    const nowIso = new Date().toISOString();
    const target = execState.steering;
    const runIdForRecord = execState.activeRunId || expectedRunId || null;

    // Case 1: Live-steering verified on active coordinator driver
    if (activeTurn?.supportsLiveDelivery && typeof activeTurn?.steerFn === 'function') {
      const targetAgentId = activeTurn.targetAgentId || target.targetAgentId;
      const targetAgentName = activeTurn.targetAgentName || target.targetAgentName;
      const driverKind = activeTurn.driverKind || target.driverKind;
      const inFlightSteer = this.store.createSteerRecord({
        conversationId,
        runId: runIdForRecord,
        turnId: activeTurn.turnId,
        targetKind: 'coordinator',
        targetAgentId,
        targetAgentName,
        driverKind,
        supportsLiveDelivery: true,
        content: clean,
        deliveryStatus: 'delivering',
        deliveryDetail: `正在向 ${targetAgentName} 即时投递引导…`,
        sourceQueueItemId,
        deliveredAt: null,
        appliedAt: null,
      });

      let deliveryOutcome = 'succeeded';
      let failureReason = '';
      try {
        const driverRes = await activeTurn.steerFn(clean);
        const classified = classifyDriverReturn(driverRes);
        deliveryOutcome = classified.kind;
        failureReason = classified.reason;
      } catch (err) {
        const classified = classifySteerFailure(err, 'rejected');
        deliveryOutcome = classified.kind;
        failureReason = classified.reason;
      }

      if (deliveryOutcome === 'target_ended') {
        this.store.deleteSteerRecord(inFlightSteer.id);
        return this.#buildStaleTargetResponse({
          content: clean,
          conversationId,
          expectedRunId,
          expectedTurnId,
          targetAgentName,
          sourceQueueItemId,
        });
      }

      if (deliveryOutcome === 'succeeded') {
        const confirmedAt = new Date().toISOString();
        const steer = this.store.updateSteerRecord(inFlightSteer.id, {
          deliveryStatus: 'delivered_live',
          deliveryDetail: `已即时投递给 ${targetAgentName}`,
          deliveredAt: confirmedAt,
          appliedAt: confirmedAt,
        });
        const message = this.store.addConfirmedSteerMessage(steer);
        return {
          ok: true,
          steer,
          message,
          queue: this.store.getQueueState(conversationId),
          steers: this.store.listSteers(conversationId),
          execution: this.getExecutionState(conversationId),
        };
      }

      if (deliveryOutcome === 'unknown' || deliveryOutcome === 'cancelled') {
        const reason = failureReason || '连接中断';
        const steer = this.store.updateSteerRecord(inFlightSteer.id, {
          deliveryStatus: 'unknown',
          deliveryDetail: `连接中断，投递结果未知（${reason}）；已保留原文，请确认对方是否已收到后再决定是否重试，不会自动重复执行。`,
          deliveredAt: null,
          appliedAt: null,
        });
        return {
          ok: false,
          code: 'STEER_DELIVERY_UNKNOWN',
          deliveryStatus: 'unknown',
          originalText: clean,
          reason,
          targetAgentName,
          sourceQueueItemId,
          restoredToQueue: false,
          message: `连接中断，引导投递结果未知（${reason}）；已保留原文，请由您决定是否重试，避免自动重复执行。`,
          steer,
          queue: this.store.getQueueState(conversationId),
          steers: this.store.listSteers(conversationId),
          execution: this.getExecutionState(conversationId),
        };
      }

      // Explicit driver rejection / failure: never fall back to checkpoint or auto-execute next round
      const reason = failureReason || '驱动拒收此引导';
      const steer = this.store.updateSteerRecord(inFlightSteer.id, {
        deliveryStatus: 'rejected',
        deliveryDetail: `驱动拒收：${reason}`,
        deliveredAt: null,
        appliedAt: null,
      });
      return {
        ok: false,
        code: 'STEER_REJECTED',
        deliveryStatus: 'rejected',
        originalText: clean,
        reason,
        targetAgentName,
        sourceQueueItemId,
        restoredToQueue: false,
        message: `引导被驱动拒收（${reason}），已保留原文且不会在下轮自动执行。`,
        steer,
        queue: this.store.getQueueState(conversationId),
        steers: this.store.listSteers(conversationId),
        execution: this.getExecutionState(conversationId),
      };
    }

    // Case 2: Current driver / child worker does not support mid-turn live injection -> bind strictly to current run for next checkpoint
    let workflowGuidanceApplied = false;
    const addGuidanceFn = this.orchestrator?.addDuoGuidance || this.orchestrator?.addAgyCodexGuidance;
    if (runIdForRecord && typeof this.store.getWorkflowSessionByRun === 'function' && typeof addGuidanceFn === 'function') {
      try {
        const wf = this.store.getWorkflowSessionByRun(runIdForRecord);
        if (wf && isDuoWorkflowMode(wf.mode) && !['completed', 'aborted', 'stopped'].includes(wf.phase)) {
          addGuidanceFn.call(this.orchestrator, wf.workId, clean);
          workflowGuidanceApplied = true;
        }
      } catch {}
    }

    const targetName = target.targetAgentName || '协调 Agent (Orca)';
    const steer = this.store.createSteerRecord({
      conversationId,
      runId: runIdForRecord,
      turnId: execState.activeTurnId,
      targetKind: target.targetKind || 'coordinator',
      targetAgentId: target.targetAgentId,
      targetAgentName: targetName,
      targetTaskId: target.targetTaskId ?? null,
      driverKind: target.driverKind,
      supportsLiveDelivery: false,
      content: clean,
      deliveryStatus: 'queued_for_checkpoint',
      deliveryDetail: workflowGuidanceApplied
        ? `待投递：将在下一检查点随交接或复验指令送达 ${targetName}`
        : `待投递：将在下一检查点送达 ${targetName}`,
      sourceQueueItemId,
      deliveredAt: null,
      appliedAt: null,
    });
    return {
      ok: true,
      steer,
      message: null,
      queue: this.store.getQueueState(conversationId),
      steers: this.store.listSteers(conversationId),
      execution: this.getExecutionState(conversationId),
    };
  }

  async promoteQueuedToSteer({
    conversationId,
    itemId,
    expectedRunId = null,
    expectedTurnId = null,
    expectedTargetKey = null,
    expectedAgentId = null,
    expectedPhase = null,
    expectedTargetLabel = null,
  } = {}) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const items = this.store.listQueuedMessages(conversationId);
    const targetItem = items.find(i => i.id === itemId);
    if (!targetItem) {
      const err = new Error('Queued message not found');
      err.code = 'QUEUE_ITEM_NOT_FOUND';
      throw err;
    }

    const execState = this.getExecutionState(conversationId);
    const activeTurn = this.activeTurns.get(conversationId) || this.workflowLiveByConv.get(conversationId) || null;
    if (!execState.isBusy || (expectedTurnId && this.#isTargetStale(execState, null, expectedTurnId, activeTurn))) {
      return {
        ...this.#buildStaleTargetResponse({
          content: targetItem.content,
          conversationId,
          expectedRunId,
          expectedTurnId,
          targetAgentName: execState.steering.targetAgentName,
          sourceQueueItemId: targetItem.id,
        }),
        restoredToQueue: true,
        originalPosition: targetItem.position,
        queue: this.store.getQueueState(conversationId),
      };
    }

    if (this.#isTargetChanged(execState, { expectedTargetKey, expectedAgentId, expectedPhase })) {
      return {
        ...this.#buildTargetChangedResponse({
          content: targetItem.content,
          conversationId,
          execState,
          expectedTargetKey,
          expectedTargetLabel,
          sourceQueueItemId: targetItem.id,
        }),
        restoredToQueue: true,
        originalPosition: targetItem.position,
        queue: this.store.getQueueState(conversationId),
      };
    }

    if (this.#isTargetStale(execState, expectedRunId, expectedTurnId, activeTurn)) {
      return {
        ...this.#buildStaleTargetResponse({
          content: targetItem.content,
          conversationId,
          expectedRunId,
          expectedTurnId,
          targetAgentName: execState.steering.targetAgentName,
          sourceQueueItemId: targetItem.id,
        }),
        restoredToQueue: true,
        originalPosition: targetItem.position,
        queue: this.store.getQueueState(conversationId),
      };
    }

    const promoting = this.store.beginPromotingQueuedMessage(conversationId, itemId);
    if (!promoting) {
      const err = new Error('Queued message already dispatched');
      err.code = 'QUEUE_ITEM_NOT_FOUND';
      throw err;
    }

    let result;
    try {
      result = await this.steerConversation({
        conversationId,
        content: promoting.content,
        expectedRunId,
        expectedTurnId,
        expectedTargetKey,
        expectedAgentId,
        expectedPhase,
        expectedTargetLabel,
        sourceQueueItemId: promoting.id,
      });
    } catch (err) {
      const classified = classifySteerFailure(err, 'rejected');
      if (classified.kind === 'unknown') {
        this.store.commitQueuedMessagePromoted(conversationId, promoting.id);
        return {
          ok: false,
          code: 'STEER_DELIVERY_UNKNOWN',
          deliveryStatus: 'unknown',
          originalText: promoting.content,
          reason: classified.reason,
          targetAgentName: execState.steering.targetAgentName,
          sourceQueueItemId: promoting.id,
          originalPosition: promoting.position,
          restoredToQueue: false,
          message: `连接中断，引导投递结果未知（${classified.reason}）；已保留原文，请由您决定是否重试，避免自动重复执行。`,
          queue: this.store.getQueueState(conversationId),
          steers: this.store.listSteers(conversationId),
          execution: this.getExecutionState(conversationId),
        };
      }
      const restored = this.store.restorePromotedQueuedMessage(conversationId, promoting.id, promoting.position);
      return {
        ok: false,
        code: 'STEER_REJECTED',
        deliveryStatus: 'rejected',
        originalText: promoting.content,
        reason: classified.reason,
        targetAgentName: execState.steering.targetAgentName,
        sourceQueueItemId: promoting.id,
        originalPosition: promoting.position,
        restoredToQueue: Boolean(restored),
        restoredItem: restored?.item || null,
        message: `引导失败（${classified.reason}），已恢复到队列第 #${promoting.position} 位并可重试。`,
        queue: restored?.queue || this.store.getQueueState(conversationId),
        steers: this.store.listSteers(conversationId),
        execution: this.getExecutionState(conversationId),
      };
    }

    if (result?.ok === true) {
      const committed = this.store.commitQueuedMessagePromoted(conversationId, promoting.id);
      return {
        ...result,
        originalPosition: promoting.position,
        queue: committed?.queue || this.store.getQueueState(conversationId),
      };
    }

    if (result?.code === 'STEER_TARGET_ENDED' || result?.code === 'STEER_TARGET_CHANGED') {
      const restored = this.store.restorePromotedQueuedMessage(conversationId, promoting.id, promoting.position);
      return {
        ...result,
        restoredToQueue: Boolean(restored),
        restoredItem: restored?.item || null,
        originalPosition: promoting.position,
        queue: restored?.queue || this.store.getQueueState(conversationId),
      };
    }

    if (result?.code === 'STEER_DELIVERY_UNKNOWN') {
      const committed = this.store.commitQueuedMessagePromoted(conversationId, promoting.id);
      return {
        ...result,
        restoredToQueue: false,
        originalPosition: promoting.position,
        queue: committed?.queue || this.store.getQueueState(conversationId),
      };
    }

    // STEER_REJECTED -> restore original queue item in exact original position as retryable
    const restored = this.store.restorePromotedQueuedMessage(conversationId, promoting.id, promoting.position);
    return {
      ...result,
      restoredToQueue: Boolean(restored),
      restoredItem: restored?.item || null,
      originalPosition: promoting.position,
      message: `驱动拒收引导（${result?.reason || '拒收'}），已保留原文并恢复到队列第 #${promoting.position} 位，可重试。`,
      queue: restored?.queue || this.store.getQueueState(conversationId),
    };
  }

  onRunManuallyStopped(runId) {
    if (!runId) return;
    let convId = null;
    try { convId = this.store.getRun(runId)?.conversationId || null; } catch {}
    if (!convId) return;
    this.manualStopByConv.add(convId);
    this.workflowAbortedByRun.add(runId);
    try { this.onManualStop?.({ conversationId: convId, runId }); } catch {}

    const activeTurn = this.activeTurns.get(convId);
    if (activeTurn) {
      activeTurn.manuallyStopped = true;
      try { activeTurn.abortFn?.(); } catch {}
    }
    const wfLive = this.workflowLiveByConv.get(convId);
    if (wfLive) {
      try { wfLive.abortFn?.(); } catch {}
    }
    this.store.cancelPendingSteersForRun(runId);
    this.#pauseQueueIfNonEmpty(
      convId,
      'manual_stop',
      '已手动停止当前任务，排队消息已保留；点击「恢复队列」后逐条执行。',
    );
    this.#emitExecutionUpdated(convId);
  }

  stopConversation(conversationId, { silent = false } = {}) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    this.manualStopByConv.add(conversationId);
    try { this.onManualStop?.({ conversationId, runId: null }); } catch {}

    const activeTurn = this.activeTurns.get(conversationId) || null;
    if (activeTurn) {
      activeTurn.manuallyStopped = true;
      try { activeTurn.abortFn?.(); } catch {}
    }

    const wfLive = this.workflowLiveByConv.get(conversationId) || null;
    if (wfLive) {
      this.workflowAbortedByRun.add(wfLive.runId);
      try { wfLive.abortFn?.(); } catch {}
    }

    const fallbackLatestRunId = this.#resolveLatestRunId(conversationId);
    let runIdToCancel = activeTurn?.runId || wfLive?.runId || null;
    if (!runIdToCancel && fallbackLatestRunId) {
      let latestRun = null;
      try { latestRun = this.store.getRun(fallbackLatestRunId); } catch {}
      const hasLiveWork = Boolean(
        this.orchestrator?.isWorkflowRunning?.(fallbackLatestRunId)
        || (latestRun && (
          ['ACTIVE', 'WAITING_APPROVAL'].includes(latestRun.status)
          || latestRun.tasks?.some(t => ['RUNNING', 'WAITING_AGENT', 'WAITING_USER_INPUT', 'CANCEL_REQUESTED', 'READY', 'BLOCKED'].includes(t.state))
        ))
      );
      if (hasLiveWork) runIdToCancel = fallbackLatestRunId;
    }
    if (runIdToCancel && this.orchestrator) {
      this.workflowAbortedByRun.add(runIdToCancel);
      try { this.orchestrator.cancelRun(runIdToCancel); } catch {}
    }
    const steerRunId = runIdToCancel || fallbackLatestRunId;
    if (steerRunId) {
      this.store.cancelPendingSteersForRun(steerRunId);
    }

    if (!silent) {
      this.#pauseQueueIfNonEmpty(
        conversationId,
        'manual_stop',
        '已手动停止当前任务，排队消息已保留；点击「恢复队列」后逐条执行。',
      );
      this.#emitExecutionUpdated(conversationId);
    }

    return {
      ok: true,
      stopped: true,
      queue: this.store.getQueueState(conversationId),
      steers: this.store.listSteers(conversationId),
      execution: this.getExecutionState(conversationId),
    };
  }

  onMessageEnqueued(conversationId) {
    if (!conversationId || typeof conversationId !== 'string') return;
    const exec = this.getExecutionState(conversationId);
    if (exec.pendingApprovalCount > 0) {
      this.#pauseQueueIfNonEmpty(conversationId, 'waiting_approval', '存在待人工审批操作，排队消息已暂停等待审批处理。');
    } else if (exec.pendingDeliveryCount > 0) {
      this.#pauseQueueIfNonEmpty(
        conversationId,
        'waiting_acceptance',
        '当前工程交付等待人工验收，队列中后续需求已按原顺序保留，验收通过后继续执行。',
      );
    }
    const queue = this.store.getQueueState(conversationId);
    this.#emitExecutionUpdated(conversationId);
    if (!queue.paused && queue.items.length > 0 && !exec.isBusy && !this.manualStopByConv.has(conversationId)) {
      this.#scheduleSettleCheck(conversationId, null);
    }
  }

  resumeQueue(conversationId) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const exec = this.getExecutionState(conversationId);
    if (exec.pendingApprovalCount > 0) {
      const err = new Error('存在待人工审批操作，请先处理审批后再恢复队列');
      err.code = 'QUEUE_BLOCKED_BY_APPROVAL';
      throw err;
    }

    const latestRunId = this.#resolveLatestRunId(conversationId);
    if (latestRunId) {
      this.acknowledgedRunIdByConv.set(conversationId, latestRunId);
    }
    this.manualStopByConv.delete(conversationId);
    const queue = this.store.setQueuePaused(conversationId, { paused: false });
    this.#emitExecutionUpdated(conversationId);
    if (!exec.isBusy) {
      this.#scheduleSettleCheck(conversationId, null);
    }
    return {
      ok: true,
      resumed: true,
      queue,
      execution: this.getExecutionState(conversationId),
    };
  }
}
