import { randomUUID } from 'node:crypto';
import { logger } from './logger.mjs';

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
  }) {
    if (!store) throw new Error('TurnQueueCoordinator requires a TaskStore');
    this.store = store;
    this.orchestrator = orchestrator;
    this.executeTurn = executeTurn;
    this.applyCheckpointSteers = applyCheckpointSteers;
    this.resolveCoordinatorMeta = resolveCoordinatorMeta;
    this.emitEvent = emitEvent;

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
      agentName: '协调 Agent (Super Agent)',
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
        activeRunId: null,
        activeTurnId: null,
        runningTaskCount: 0,
        pendingApprovalCount: 0,
        steering: {
          available: false,
          targetKind: 'coordinator',
          targetAgentId: meta.agentId,
          targetAgentName: meta.agentName,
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
    const workflowRunning = Boolean(latestRunId && this.orchestrator?.isWorkflowRunning?.(latestRunId));
    const tasks = run?.tasks || [];
    const approvals = run?.approvals || [];
    const runningTasks = tasks.filter(t => RUNNING_TASK_STATES.has(t.state));
    const pendingApprovals = approvals.filter(a => a.decision === 'pending');

    const isBusy = Boolean(activeTurn || workflowLive || workflowRunning || runningTasks.length > 0);
    const activeRunId = activeTurn?.runId
      || workflowLive?.runId
      || ((workflowRunning || runningTasks.length > 0) ? latestRunId : null);
    const activeTurnId = activeTurn?.turnId || workflowLive?.turnId || null;

    const meta = this.#resolveCoordinatorFallbackMeta();
    const liveCandidate = (activeTurn?.supportsLiveDelivery && typeof activeTurn?.steerFn === 'function')
      ? activeTurn
      : ((workflowLive?.supportsLiveDelivery && typeof workflowLive?.steerFn === 'function') ? workflowLive : null);

    const activeTaskLabel = runningTasks[0]
      ? `${runningTasks[0].roleName || runningTasks[0].agent || runningTasks[0].agentId}`
      : null;

    let steering;
    if (!isBusy) {
      steering = {
        available: false,
        targetKind: 'coordinator',
        targetAgentId: meta.agentId,
        targetAgentName: meta.agentName,
        driverKind: meta.driverKind,
        supportsLiveDelivery: false,
        deliveryMode: 'unavailable',
        deliveryCapabilityLabel: '当前空闲，直接发送即可',
        runId: latestRunId,
        turnId: null,
        activeTaskLabel: null,
      };
    } else if (liveCandidate) {
      steering = {
        available: true,
        targetKind: 'coordinator',
        targetAgentId: liveCandidate.targetAgentId || meta.agentId,
        targetAgentName: liveCandidate.targetAgentName || meta.agentName,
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
      steering = {
        available: true,
        targetKind: 'coordinator',
        targetAgentId: refTurn?.targetAgentId || meta.agentId,
        targetAgentName: refTurn?.targetAgentName || meta.agentName,
        driverKind: refTurn?.driverKind || meta.driverKind,
        supportsLiveDelivery: false,
        deliveryMode: 'checkpoint',
        deliveryCapabilityLabel: '待下一检查点投递（当前执行驱动不支持运行中即时注入）',
        runId: activeRunId,
        turnId: activeTurnId,
        activeTaskLabel,
      };
    }

    return {
      conversationId,
      isBusy,
      activeRunId,
      activeTurnId,
      runningTaskCount: runningTasks.length,
      pendingApprovalCount: pendingApprovals.length,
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
      targetAgentName: fallbackMeta.agentName || '协调 Agent (Super Agent)',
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
    let convId = null;
    try { convId = this.store.getRun(runId)?.conversationId || null; } catch {}
    if (!convId) return () => {};

    const turnId = `wf-${randomUUID()}`;
    const record = {
      turnId,
      conversationId: convId,
      runId,
      driverKind: live.driverKind || 'mastra-coordinator',
      targetAgentId: live.targetAgentId || 'super-agent',
      targetAgentName: live.targetAgentName || '协调 Agent (Super Agent)',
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
        this.#scheduleSettleCheck(convId, evt.runId);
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
        if (exec.pendingApprovalCount === 0 && queue.paused && queue.pauseReason === 'waiting_approval') {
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
      } else if (status === 'COMPLETED') {
        const queue = this.store.getQueueState(convId);
        if (queue.paused && queue.pauseReason === 'waiting_approval') {
          this.store.setQueuePaused(convId, { paused: false });
        }
        this.#scheduleSettleCheck(convId, evt.runId);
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

    const latestRunId = this.#resolveLatestRunId(conversationId);
    const checkRunId = runId || latestRunId;
    const ackRunId = this.acknowledgedRunIdByConv.get(conversationId) || null;
    const ignoreCheckRun = Boolean(checkRunId && ackRunId && checkRunId === ackRunId);

    if (checkRunId && !ignoreCheckRun) {
      let run = null;
      try { run = this.store.getRun(checkRunId); } catch {}
      if (run) {
        if (run.tasks.some(t => ['FAILED', 'INTERRUPTED'].includes(t.state))) {
          this.#pauseQueueIfNonEmpty(conversationId, 'task_failed', '当前运行存在失败或中断任务，排队消息已保留；请核查后手动恢复。');
          return;
        }
        if (TERMINAL_BAD_RUN_STATUSES.has(run.status) && checkRunId === latestRunId) {
          // Do not auto-drain after a stop/cancel/reject unless user explicitly clicks 恢复队列
          const q = this.store.getQueueState(conversationId);
          if (q.paused) return;
        }
        if (run.status === 'ACTIVE' && run.tasks.some(t => t.state === 'READY' || t.state === 'BLOCKED')) {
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
    sourceQueueItemId = null,
  } = {}) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const clean = String(content ?? '').trim();
    if (!clean || clean.length > 16000) throw new Error('INVALID_STEER_CONTENT');

    const execState = this.getExecutionState(conversationId);
    const activeTurn = this.activeTurns.get(conversationId) || this.workflowLiveByConv.get(conversationId) || null;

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
    const targetName = target.targetAgentName || '协调 Agent (Super Agent)';
    const taskHint = target.activeTaskLabel ? `（当前正在等待 ${target.activeTaskLabel}，将在下一检查点由 ${targetName} 接收）` : '（当前执行驱动不支持运行中即时注入，将在下一检查点投递）';
    const steer = this.store.createSteerRecord({
      conversationId,
      runId: runIdForRecord,
      turnId: execState.activeTurnId,
      targetKind: 'coordinator',
      targetAgentId: target.targetAgentId,
      targetAgentName: targetName,
      driverKind: target.driverKind,
      supportsLiveDelivery: false,
      content: clean,
      deliveryStatus: 'queued_for_checkpoint',
      deliveryDetail: `已绑定当前运行，待下一检查点投递给 ${targetName}${taskHint}`,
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

    if (result?.code === 'STEER_TARGET_ENDED') {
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
          || latestRun.tasks?.some(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED', 'READY', 'BLOCKED'].includes(t.state))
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
    const queue = this.store.getQueueState(conversationId);
    const exec = this.getExecutionState(conversationId);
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
