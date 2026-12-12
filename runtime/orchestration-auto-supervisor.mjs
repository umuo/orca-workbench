import { WORKFLOW_MODE_ORCHESTRATION } from './orchestration-directive.mjs';
import { superviseRun as defaultSuperviseRun } from './supervisor.mjs';
import {
  canRunMarkCompleted,
  evaluatePendingOrchestrationReviews,
} from './review-outcome.mjs';

const SETTLED_RUN_STATUSES = new Set([
  'COMPLETED',
  'CANCELLED',
  'CANCELLING',
  'REPAIR_LIMIT_REACHED',
  'APPROVAL_REJECTED',
]);

const RUNNING_TASK_STATES = new Set(['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED']);
const FAILED_TASK_STATES = new Set(['FAILED', 'INTERRUPTED']);

/**
 * Event-driven auto-supervision coordinator strictly scoped to native `/orchestration` runs
 * where auto-supervision was explicitly enabled.
 *
 * Guarantees:
 * - Zero polling (strictly driven by `store.subscribe`, microtask coalescing, and `finally` handoff).
 * - Strictly in-memory lifecycle (no silent execution after app restart).
 * - Preserves original model, team, permissions, cumulative turns, and run budget.
 * - Never loses wakeups on duplicate events, simultaneous completions, event-before-finally,
 *   already-active supervisor, or queue races.
 * - Never silently runs on manual/step/dispatch-only, normal, Plan, Duo, manual stop, cancel,
 *   abnormal interruption, pending approval, or expired/superseded runs.
 */
export class OrchestrationAutoSupervisor {
  constructor({
    store,
    orchestrator,
    turnQueue = null,
    superviseRunFn = defaultSuperviseRun,
    resolveModel = null,
    getAgents = null,
    getTimeoutMs = () => 120000,
    logger = null,
  }) {
    if (!store) throw new Error('OrchestrationAutoSupervisor requires a TaskStore');
    if (!orchestrator) throw new Error('OrchestrationAutoSupervisor requires an Orchestrator');
    this.store = store;
    this.orchestrator = orchestrator;
    this.turnQueue = turnQueue;
    this.superviseRunFn = superviseRunFn;
    this.resolveModel = resolveModel;
    this.getAgents = getAgents;
    this.getTimeoutMs = getTimeoutMs;
    this.logger = logger;

    this.registrations = new Map();
    this.haltedRunIds = new Set();
    this.activePromises = new Map();
    this.destroyed = false;

    this.unsubscribeStore = this.store.subscribe(evt => this.#onStoreEvent(evt));
  }

  setTurnQueue(turnQueue) {
    this.turnQueue = turnQueue;
  }

  destroy() {
    this.destroyed = true;
    try { this.unsubscribeStore?.(); } catch {}
    for (const entry of this.registrations.values()) {
      entry.halted = true;
      entry.haltReason = 'destroyed';
      entry.pendingWake = false;
      this.haltedRunIds.add(entry.runId);
    }
    this.registrations.clear();
  }

  isRegistered(runId) {
    const entry = this.registrations.get(runId);
    return Boolean(entry && !entry.halted);
  }

  isManagedActiveOrPending(runId) {
    const entry = this.registrations.get(runId);
    if (!entry || entry.halted) return false;
    return Boolean(entry.active || entry.launching || entry.pendingWake || entry.scheduledMicrotask);
  }

  isPendingWake(runId) {
    const entry = this.registrations.get(runId);
    if (!entry || entry.halted) return false;
    return Boolean(entry.launching || entry.pendingWake || entry.scheduledMicrotask);
  }

  getRunState(runId) {
    const entry = this.registrations.get(runId);
    if (!entry) {
      return {
        registered: false,
        halted: this.haltedRunIds.has(runId),
      };
    }
    return {
      registered: !entry.halted,
      halted: entry.halted,
      haltReason: entry.haltReason,
      active: entry.active,
      launching: entry.launching,
      pendingWake: entry.pendingWake,
      waitingForResume: entry.waitingForResume,
      turnsUsed: entry.turnsUsed,
      maxTurns: entry.maxTurns,
      wakeEpoch: entry.wakeEpoch,
      teamIds: [...entry.teamIds],
    };
  }

  getActivePromise(runId) {
    return this.activePromises.get(runId) || null;
  }

  /**
   * Explicitly register and launch auto-supervision for a native `/orchestration` run.
   * Rejects non-orchestration, Plan-mode, settled, approval-gated, or manually stopped runs.
   */
  startRun(runId, opts = {}) {
    if (this.destroyed || typeof runId !== 'string' || !runId) {
      return { started: false, alreadyRunning: false, reason: 'invalid_run', runId };
    }
    let run;
    try {
      run = this.store.getRun(runId);
    } catch {
      return { started: false, alreadyRunning: false, reason: 'run_not_found', runId };
    }

    if (run.workflowMode !== WORKFLOW_MODE_ORCHESTRATION) {
      return { started: false, alreadyRunning: false, reason: 'not_orchestration', runId };
    }
    if (SETTLED_RUN_STATUSES.has(run.status)) {
      return { started: false, alreadyRunning: false, reason: 'run_settled', status: run.status, runId };
    }
    if (this.orchestrator.isWorkflowRunning(runId)) {
      const existing = this.registrations.get(runId);
      if (existing && !existing.halted) {
        return { started: false, alreadyRunning: true, runId };
      }
      return { started: false, alreadyRunning: true, runId };
    }

    const convModes = run.conversationId
      ? this.store.getConversationModes(run.conversationId)
      : { runtimeMode: null, interactionMode: null, autopilotMode: null };
    const effectiveInteractionMode = opts.interactionMode ?? convModes.interactionMode ?? 'default';
    if (effectiveInteractionMode === 'plan') {
      return { started: false, alreadyRunning: false, reason: 'plan_mode_forbidden', runId };
    }

    if ((run.approvals || []).some(a => a.decision === 'pending') || run.tasks.some(t => t.state === 'WAITING_APPROVAL')) {
      return { started: false, alreadyRunning: false, reason: 'waiting_approval', runId };
    }

    const tasks = run.tasks || [];
    const hasReady = tasks.some(t => t.state === 'READY' && t.kind !== 'merge');
    const hasWaitingQuestion = Boolean(
      (run.questions || []).some(q => q.status === 'pending')
      || tasks.some(t => t.state === 'WAITING_USER_INPUT'),
    );
    const hasRunning = tasks.some(t => RUNNING_TASK_STATES.has(t.state));
    const hasUnevaluatedReview = tasks.some(
      t => t.kind === 'review' && t.state === 'SUCCEEDED' && t.acceptanceState === 'pending',
    );
    const hasFailedOrCancelled = tasks.some(t => ['FAILED', 'INTERRUPTED', 'CANCELLED'].includes(t.state));

    if (hasWaitingQuestion && !hasReady) {
      return { started: false, alreadyRunning: false, reason: 'waiting_user_input', runId };
    }
    if (!hasReady && !hasRunning && !hasUnevaluatedReview) {
      return {
        started: false,
        alreadyRunning: false,
        reason: hasFailedOrCancelled ? 'needs_intervention' : 'no_actionable_tasks',
        runId,
      };
    }

    // Reuse existing non-halted registration if user re-invokes `runs:auto` on the same run;
    // otherwise freeze original model, authorized team, permissions, and turn budget.
    let entry = this.registrations.get(runId);
    if (!entry || entry.halted) {
      this.haltedRunIds.delete(runId);
      const frozenTeamIds = Array.isArray(opts.teamIds) && opts.teamIds.length > 0
        ? [...new Set(opts.teamIds.filter(id => typeof id === 'string' && id.trim()))]
        : [...new Set(tasks.map(t => t.agentId).filter(Boolean))];
      entry = {
        runId,
        conversationId: run.conversationId || null,
        workflowMode: WORKFLOW_MODE_ORCHESTRATION,
        teamIds: frozenTeamIds,
        model: opts.model ?? null,
        // Native /orchestration strictly forbids auto-approve, auto-merge, and auto-accept delivery
        // even when global autopilot is enabled.
        autopilotMode: false,
        runtimeMode: opts.runtimeMode ?? convModes.runtimeMode ?? undefined,
        interactionMode: effectiveInteractionMode,
        maxTurns: Math.max(1, Number.isInteger(opts.maxTurns) ? opts.maxTurns : 6),
        turnsUsed: Math.max(0, Number.isInteger(opts.turnOffset) ? opts.turnOffset : 0),
        timeoutMs: opts.timeoutMs ?? null,
        active: false,
        launching: false,
        pendingWake: false,
        scheduledMicrotask: false,
        wakeEpoch: 0,
        halted: false,
        haltReason: null,
        waitingForResume: false,
        announcedKeys: new Set(),
      };
      this.registrations.set(runId, entry);
    }

    if (entry.active || entry.launching) {
      return { started: false, alreadyRunning: true, runId };
    }

    if (hasRunning && !hasReady && !hasUnevaluatedReview) {
      // Tasks are already running with no READY tasks to dispatch; wait event-driven without spinning Lead.
      entry.waitingForResume = true;
      return { started: false, alreadyRunning: false, reason: 'tasks_still_running', waiting: true, runId };
    }

    const promise = this.#launchExecution(entry, { isResume: false, readyTasks: tasks.filter(t => t.state === 'READY' && t.kind !== 'merge') });
    return { started: true, alreadyRunning: false, runId, promise };
  }

  onRunManuallyStopped(runId) {
    if (!runId) return;
    this.haltedRunIds.add(runId);
    const entry = this.registrations.get(runId);
    if (!entry) return;
    entry.halted = true;
    entry.haltReason = 'manual_stop';
    entry.pendingWake = false;
    entry.waitingForResume = false;
    if (!entry.active && !entry.launching) {
      this.registrations.delete(runId);
    }
  }

  onConversationStopped(conversationId) {
    if (!conversationId) return;
    for (const [runId, entry] of [...this.registrations.entries()]) {
      if (entry.conversationId === conversationId) {
        this.onRunManuallyStopped(runId);
      }
    }
  }

  onTurnSettled(conversationId, runId = null) {
    if (this.destroyed || !conversationId) return;
    for (const entry of this.registrations.values()) {
      if (entry.halted || entry.conversationId !== conversationId) continue;
      if (runId && entry.runId !== runId) continue;
      if (entry.pendingWake && !entry.active && !entry.launching) {
        this.#scheduleEvaluate(entry);
      }
    }
  }

  #haltEntry(entry, reason) {
    if (!entry) return;
    entry.halted = true;
    entry.haltReason = reason || 'halted';
    entry.pendingWake = false;
    entry.waitingForResume = false;
    this.haltedRunIds.add(entry.runId);
    if (!entry.active && !entry.launching) {
      this.registrations.delete(entry.runId);
    }
  }

  #announceOnce(entry, key, content, metadata = {}) {
    if (!entry || !entry.conversationId || !content || !key) return false;
    if (entry.announcedKeys.has(key)) return false;
    entry.announcedKeys.add(key);
    try {
      this.store.addMessage({
        conversationId: entry.conversationId,
        runId: entry.runId,
        role: 'assistant',
        content,
        metadata: {
          kind: 'orchestration_supervision',
          runId: entry.runId,
          ...metadata,
        },
      });
      return true;
    } catch {
      return false;
    }
  }

  #pauseConversationQueueForManualStop(entry, reason, detail) {
    if (!entry?.conversationId) return;
    try {
      const queue = this.store.getQueueState(entry.conversationId);
      if (!queue?.items?.length) return;
      if (queue.paused && ['manual_stop', 'waiting_approval', 'approval_rejected', 'task_failed'].includes(queue.pauseReason)) {
        return;
      }
      this.store.setQueuePaused(entry.conversationId, {
        paused: true,
        reason: reason || 'task_failed',
        detail: detail || '自动监督已暂停等待人工处理，排队消息已按原顺序保留。',
      });
    } catch {}
  }

  #onStoreEvent(evt) {
    if (this.destroyed || !evt || typeof evt !== 'object') return;
    const runId = evt.runId;
    if (!runId) return;
    const entry = this.registrations.get(runId);
    if (!entry || entry.halted) return;

    if (evt.type === 'run.updated') {
      const status = evt.payload?.status;
      if (SETTLED_RUN_STATUSES.has(status)) {
        if ((status === 'REPAIR_LIMIT_REACHED' || status === 'COMPLETED') && entry.active) {
          // Let the active supervisor invocation finish emitting the final/manual-handling notice before halting.
          entry.pendingWake = false;
        } else {
          this.#haltEntry(entry, `run_${String(status).toLowerCase()}`);
        }
      }
      return;
    }

    if (evt.type === 'approval.resolved') {
      if (evt.payload?.decision === 'rejected') {
        this.#haltEntry(entry, 'approval_rejected');
      }
      return;
    }

    if (evt.type === 'task.question_resolved') {
      const qStatus = evt.payload?.status;
      if (qStatus === 'interrupted' || qStatus === 'cancelled') {
        this.#haltEntry(entry, `question_${qStatus}`);
      }
      return;
    }

    if (evt.type === 'task.updated') {
      const state = evt.payload?.state;
      if (FAILED_TASK_STATES.has(state)) {
        const wasWaiting = entry.waitingForResume && !entry.active;
        this.#haltEntry(entry, state === 'INTERRUPTED' ? 'task_interrupted' : 'task_failed');
        if (wasWaiting) {
          let failedLabel = '子任务';
          try {
            const t = this.store.get(evt.taskId);
            const title = String(t.task || t.objective || '').trim().split(/[，,。；;：\n]/)[0].trim();
            if (title && title.length <= 24) failedLabel = `「${title}」`;
          } catch {}
          const msg = `${failedLabel}执行${state === 'INTERRUPTED' ? '中断' : '失败'}，自动监督已停止（不会自动重试或合并），请排查后手动处理。`;
          this.#announceOnce(entry, `final:task_failed:${evt.taskId || state}`, msg, {
            phase: 'manual_required',
            reason: state === 'INTERRUPTED' ? 'task_interrupted' : 'task_failed',
            taskId: evt.taskId || null,
          });
          this.#pauseConversationQueueForManualStop(entry, 'task_failed', msg);
        }
        return;
      }

      if (state === 'CANCELLED') {
        try {
          const run = this.store.getRun(runId);
          if (['CANCELLED', 'CANCELLING'].includes(run.status) || this.turnQueue?.manualStopByConv?.has(entry.conversationId)) {
            this.#haltEntry(entry, 'cancelled');
          }
        } catch {
          this.#haltEntry(entry, 'cancelled');
        }
        return;
      }

      // Strictly event-driven wake triggers: only on task completion or dependency unblocking (BLOCKED -> READY).
      // Never wake while a task is RUNNING or WAITING_USER_INPUT (including queued-for-slot).
      if (state === 'SUCCEEDED' || state === 'READY') {
        this.#onProgressEvent(entry);
      }
    }
  }

  #onProgressEvent(entry) {
    if (this.destroyed || !entry || entry.halted) return;
    entry.pendingWake = true;
    if (entry.active || entry.launching || this.orchestrator.isWorkflowRunning(entry.runId)) {
      // Event arrived while supervisor is still active or before its `finally` block:
      // `finally` will observe `entry.pendingWake === true` and re-evaluate immediately.
      return;
    }
    this.#scheduleEvaluate(entry);
  }

  #scheduleEvaluate(entry) {
    if (this.destroyed || !entry || entry.halted || entry.scheduledMicrotask) return;
    entry.scheduledMicrotask = true;
    queueMicrotask(() => {
      this.#evaluateScheduledWake(entry.runId);
    });
  }

  #isRunExpiredOrStale(entry) {
    if (!entry.conversationId) return false;
    try {
      const convRow = this.store.db
        .prepare('SELECT id, archived, latest_run_id FROM sa_conversations WHERE id=?')
        .get(entry.conversationId);
      if (!convRow || convRow.archived === 1) return true;
      if (convRow.latest_run_id && convRow.latest_run_id !== entry.runId) return true;
      return false;
    } catch {
      return true;
    }
  }

  #evaluateScheduledWake(runId) {
    const entry = this.registrations.get(runId);
    if (!entry) return;
    entry.scheduledMicrotask = false;
    if (this.destroyed || entry.halted) {
      entry.pendingWake = false;
      return;
    }
    if (entry.active || entry.launching || this.orchestrator.isWorkflowRunning(runId)) {
      // Still running; keep pendingWake=true for `finally`.
      entry.pendingWake = true;
      return;
    }

    entry.pendingWake = false;

    if (
      this.haltedRunIds.has(runId)
      || (entry.conversationId && this.turnQueue?.manualStopByConv?.has(entry.conversationId))
      || this.turnQueue?.workflowAbortedByRun?.has(runId)
    ) {
      this.#haltEntry(entry, 'manual_stop');
      return;
    }

    if (this.#isRunExpiredOrStale(entry)) {
      this.#haltEntry(entry, 'run_expired');
      return;
    }

    let run;
    try {
      run = this.store.getRun(runId);
    } catch {
      this.#haltEntry(entry, 'run_not_found');
      return;
    }

    if (run.workflowMode !== WORKFLOW_MODE_ORCHESTRATION) {
      this.#haltEntry(entry, 'not_orchestration');
      return;
    }
    if (SETTLED_RUN_STATUSES.has(run.status)) {
      this.#haltEntry(entry, `run_${String(run.status).toLowerCase()}`);
      return;
    }

    // Respect Plan mode if conversation switched to read-only Plan mode.
    if (entry.conversationId) {
      const liveModes = this.store.getConversationModes(entry.conversationId);
      if (liveModes?.interactionMode === 'plan') {
        this.#haltEntry(entry, 'plan_mode_active');
        return;
      }
    }

    // Queue/turn race guard: do not collide with an active foreground turn on the same conversation.
    if (entry.conversationId && this.turnQueue?.activeTurns?.has(entry.conversationId)) {
      const activeTurn = this.turnQueue.activeTurns.get(entry.conversationId);
      if (activeTurn?.runId && activeTurn.runId !== runId) {
        this.#haltEntry(entry, 'run_expired');
        return;
      }
      if (activeTurn?.kind !== 'allocate') {
        // Keep pendingWake=true so `onTurnSettled` resumes evaluation right after the foreground turn finishes.
        entry.pendingWake = true;
        return;
      }
    }

    const tasks = run.tasks || [];
    const hasPendingApproval = Boolean(
      (run.approvals || []).some(a => a.decision === 'pending')
      || tasks.some(t => t.state === 'WAITING_APPROVAL'),
    );
    if (hasPendingApproval) {
      return;
    }

    if (tasks.some(t => ['CANCELLED', 'CANCEL_REQUESTED'].includes(t.state))) {
      this.#haltEntry(entry, 'task_cancelled');
      return;
    }

    const failedTask = tasks.find(t => FAILED_TASK_STATES.has(t.state));
    if (failedTask) {
      this.#haltEntry(entry, failedTask.state === 'INTERRUPTED' ? 'task_interrupted' : 'task_failed');
      const msg = `子任务（${failedTask.planKey || failedTask.taskId}）执行${failedTask.state === 'INTERRUPTED' ? '中断' : '失败'}，自动监督已停止且不会自动重试或合并。请排查任务详情后决定是否手动重试。`;
      this.#announceOnce(entry, `final:task_failed:${failedTask.taskId}`, msg, {
        phase: 'manual_required',
        reason: failedTask.state === 'INTERRUPTED' ? 'task_interrupted' : 'task_failed',
        taskId: failedTask.taskId,
      });
      this.#pauseConversationQueueForManualStop(entry, 'task_failed', msg);
      return;
    }

    if ((run.questions || []).some(q => q.status === 'interrupted')) {
      this.#haltEntry(entry, 'question_interrupted');
      return;
    }

    const readyTasks = tasks.filter(t => t.state === 'READY' && t.kind !== 'merge');
    const unevaluatedReviews = tasks.filter(
      t => t.kind === 'review' && t.state === 'SUCCEEDED' && t.acceptanceState === 'pending',
    );
    const hasWaitingUserInput = Boolean(
      (run.questions || []).some(q => q.status === 'pending')
      || tasks.some(t => t.state === 'WAITING_USER_INPUT'),
    );
    const hasRunning = tasks.some(t => RUNNING_TASK_STATES.has(t.state));

    // Zero spinning while any task is still waiting for user reply, waiting for a concurrency slot,
    // or still executing, when no READY tasks or unevaluated reviews need Lead action.
    if (hasWaitingUserInput && readyTasks.length === 0) {
      entry.waitingForResume = true;
      return;
    }
    if (hasRunning && readyTasks.length === 0 && unevaluatedReviews.length === 0) {
      entry.waitingForResume = true;
      return;
    }

    // If a review task already finished SUCCEEDED before wake, evaluate it deterministically first
    // (this doesn't consume a model turn and prevents premature COMPLETED or wasted Lead calls).
    if (unevaluatedReviews.length > 0 && readyTasks.length === 0) {
      const revCheck = evaluatePendingOrchestrationReviews({
        store: this.store,
        orchestrator: this.orchestrator,
        runId,
        allowedTeamIds: entry.teamIds,
        onReworkCreated: info => this.#announceRework(entry, info),
      });
      if (revCheck.manualIntervention) {
        this.#haltEntry(entry, revCheck.manualIntervention.reason);
        this.#announceOnce(
          entry,
          `final:${revCheck.manualIntervention.reason}:${revCheck.manualIntervention.reviewTask?.taskId || runId}`,
          revCheck.manualIntervention.detail,
          {
            phase: 'manual_required',
            reason: revCheck.manualIntervention.reason,
            reviewTaskId: revCheck.manualIntervention.reviewTask?.taskId || null,
          },
        );
        this.#pauseConversationQueueForManualStop(entry, 'task_failed', revCheck.manualIntervention.detail);
        return;
      }
      run = this.store.getRun(runId);
    }

    const refreshedReady = (run.tasks || []).filter(t => t.state === 'READY' && t.kind !== 'merge');
    if (refreshedReady.length === 0) {
      if (!entry.autopilotMode && canRunMarkCompleted(run)) {
        this.store.setRunStatus(runId, 'COMPLETED');
        this.#haltEntry(entry, 'completed');
        this.#announceOnce(entry, 'final:completed', '独立审查已通过，本次多智能体协作任务已完成。', {
          phase: 'completed',
        });
      }
      return;
    }

    // Enforce cumulative turn budget across pause/resume boundaries!
    if (entry.turnsUsed >= entry.maxTurns) {
      const msg = `自动监督已达到轮次预算上限（${entry.turnsUsed}/${entry.maxTurns} 轮），已停止继续派发且不会自动批准或合并。请核查当前任务状态（就绪任务：${refreshedReady.map(t => t.planKey).join('、')}）后人工处理。`;
      this.#haltEntry(entry, 'turn_budget_exhausted');
      this.#announceOnce(entry, 'final:turn_budget_exhausted', msg, {
        phase: 'manual_required',
        reason: 'turn_budget_exhausted',
        turnsUsed: entry.turnsUsed,
        maxTurns: entry.maxTurns,
      });
      this.#pauseConversationQueueForManualStop(entry, 'task_failed', msg);
      return;
    }

    this.#launchExecution(entry, { isResume: true, readyTasks: refreshedReady });
  }

  #announceRework(entry, { reviewTask, repairTask, reReviewTask, round }) {
    const maxRounds = this.store.policy?.maxRepairRounds ?? 2;
    const reReviewNote = reReviewTask ? '，完成后将再次进行独立只读复审' : '';
    const msg = `独立审查要求修改，已进入第 ${round}/${maxRounds} 轮有限返工${reReviewNote}。`;
    this.#announceOnce(entry, `rework:${reviewTask?.taskId || 'rev'}:r${round}`, msg, {
      phase: 'rework_started',
      round,
      reviewTaskId: reviewTask?.taskId || null,
      repairTaskId: repairTask?.taskId || null,
      reReviewTaskId: reReviewTask?.taskId || null,
    });
  }

  #launchExecution(entry, { isResume = false, readyTasks = [] } = {}) {
    if (
      this.destroyed
      || entry.halted
      || entry.active
      || entry.launching
      || this.orchestrator.isWorkflowRunning(entry.runId)
    ) {
      return null;
    }

    entry.launching = true;
    entry.active = true;
    entry.waitingForResume = false;
    entry.wakeEpoch += 1;

    this.orchestrator.activeWorkflows.add(entry.runId);
    this.turnQueue?.onWorkflowStarted?.(entry.runId);

    let resumePhase = null;
    let resumeReadyKeys = [];
    if (isResume && readyTasks.length > 0) {
      const reviewReady = readyTasks.filter(t => t.kind === 'review');
      const repairReady = readyTasks.filter(t => t.kind === 'repair');
      resumeReadyKeys = readyTasks.map(t => t.planKey || t.taskId).sort();
      resumePhase = reviewReady.length > 0 ? 'resumed_review' : (repairReady.length > 0 ? 'resumed_rework' : 'resumed');
      const anchorTask = reviewReady[0] || repairReady[0] || readyTasks[0];
      if (anchorTask?.taskId && typeof this.store.event === 'function') {
        try {
          this.store.event(
            anchorTask.taskId,
            null,
            'orchestration.supervision_resumed',
            {
              phase: resumePhase,
              readyCount: readyTasks.length,
              wakeEpoch: entry.wakeEpoch,
            },
            { runId: entry.runId },
          );
        } catch {}
      }
    }

    const promise = (async () => {
      try {
        entry.launching = false;
        const agents = typeof this.getAgents === 'function' ? await this.getAgents() : null;
        if (!entry.model && typeof this.resolveModel === 'function') {
          entry.model = await this.resolveModel({ agents });
        }
        if (!entry.model) {
          throw new Error('SUPERVISOR_MODEL_REQUIRED');
        }
        if (entry.halted || this.destroyed) return null;

        const timeoutMs = entry.timeoutMs ?? (typeof this.getTimeoutMs === 'function' ? this.getTimeoutMs() : 120000);
        const result = await this.superviseRunFn({
          runId: entry.runId,
          model: entry.model,
          teamIds: entry.teamIds,
          store: this.store,
          orchestrator: this.orchestrator,
          agents,
          maxTurns: entry.maxTurns,
          turnOffset: entry.turnsUsed,
          timeoutMs,
          autopilotMode: entry.autopilotMode,
          runtimeMode: entry.runtimeMode,
          interactionMode: entry.interactionMode,
          onRegisterLive: live => (
            this.turnQueue?.attachWorkflowLiveSession
              ? this.turnQueue.attachWorkflowLiveSession(entry.runId, live)
              : () => {}
          ),
          onReworkCreated: info => this.#announceRework(entry, info),
        });

        if (result && Number.isInteger(result.totalTurns)) {
          entry.turnsUsed = Math.max(entry.turnsUsed, result.totalTurns);
        } else if (result && Number.isInteger(result.turns)) {
          entry.turnsUsed += result.turns;
        }

        if (this.destroyed) return result;
        if (entry.halted && entry.haltReason === 'manual_stop') return result;

        const latestRun = result?.run || this.store.getRun(entry.runId);
        if (result?.awaitingManualIntervention) {
          const reason = result.manualInterventionReason || 'manual_required';
          const detail = result.manualInterventionDetail
            || '自动监督已停止，不会自动批准或合并。请核查当前任务与审查详情后人工处理。';
          this.#haltEntry(entry, reason);
          this.#announceOnce(entry, `final:${reason}:${entry.turnsUsed}`, detail, {
            phase: 'manual_required',
            reason,
            turnsUsed: entry.turnsUsed,
            maxTurns: entry.maxTurns,
          });
          this.#pauseConversationQueueForManualStop(entry, 'task_failed', detail);
          return result;
        }

        if (entry.halted) return result;

        if (result?.pausedForUserQuestion) {
          entry.waitingForResume = true;
          const pendingQIds = (latestRun.questions || [])
            .filter(q => q.status === 'pending')
            .map(q => q.id)
            .sort();
          if (pendingQIds.length > 0) {
            this.#announceOnce(
              entry,
              `paused:q:${pendingQIds.join(',')}`,
              '已暂停自动监督，等待你答复提问；答复后将自动恢复。',
              { phase: 'waiting_user_input', questionIds: pendingQIds },
            );
          }
          return result;
        }

        if (result?.waitingForRunningTasks) {
          entry.waitingForResume = true;
          if (resumePhase && !String(result?.summary || '').trim()) {
            const resumeMsg = resumePhase === 'resumed_review'
              ? '前置任务已完成，已自动恢复独立只读审查。'
              : (resumePhase === 'resumed_rework' ? '依赖已就绪，已自动恢复有限返工。' : '前置任务已完成，已自动恢复监督。');
            this.#announceOnce(entry, `resumed:${resumeReadyKeys.join(',')}`, resumeMsg, {
              phase: resumePhase,
              wakeEpoch: entry.wakeEpoch,
            });
          }
          return result;
        }

        if (latestRun.status === 'COMPLETED') {
          this.#haltEntry(entry, 'completed');
          const summaryText = String(result?.summary || '').trim();
          const hasReviewPassed = (latestRun.tasks || []).some(t => t.kind === 'review' && t.acceptanceState === 'passed');
          const summaryMentionsFinal = /(?:审查已通过|评审通过|审查通过|已完成|全部完成|REVIEW_PASSED)/.test(summaryText);
          if (!summaryText || !summaryMentionsFinal) {
            const finalMsg = hasReviewPassed
              ? '独立审查已通过，协作任务已完成（未自动合并，请在变更面板核对）。'
              : '协作任务已完成。';
            this.#announceOnce(entry, 'final:completed', finalMsg, {
              phase: 'completed',
              reviewPassed: hasReviewPassed,
            });
          }
          return result;
        }

        if (latestRun.status === 'REPAIR_LIMIT_REACHED') {
          const maxRounds = this.store.policy?.maxRepairRounds ?? 2;
          const msg = `独立审查仍要求修改，已达到最大自动返工轮次上限（${maxRounds} 轮），自动监督已停止且不会自动批准或合并。请人工核查审查意见与工作区改动。`;
          this.#haltEntry(entry, 'repair_limit_reached');
          this.#announceOnce(entry, 'final:repair_limit_reached', msg, {
            phase: 'manual_required',
            reason: 'repair_limit_reached',
          });
          this.#pauseConversationQueueForManualStop(entry, 'task_failed', msg);
          return result;
        }

        if (SETTLED_RUN_STATUSES.has(latestRun.status)) {
          this.#haltEntry(entry, `run_${String(latestRun.status).toLowerCase()}`);
          return result;
        }

        // If pending approvals exist, stay registered passively without waking until handled or halted.
        const hasPendingApproval = Boolean(
          (latestRun.approvals || []).some(a => a.decision === 'pending')
          || (latestRun.tasks || []).some(t => t.state === 'WAITING_APPROVAL'),
        );
        if (hasPendingApproval) {
          entry.waitingForResume = true;
          return result;
        }

        // If non-completed, no waiting tasks, and Lead stopped without taking action -> check if still waiting or settled.
        const hasActiveWork = (latestRun.tasks || []).some(
          t => RUNNING_TASK_STATES.has(t.state) || t.state === 'WAITING_USER_INPUT' || t.state === 'BLOCKED',
        );
        if (hasActiveWork) {
          entry.waitingForResume = true;
        }
        return result;
      } catch (err) {
        if (err?.code === 'TURN_CANCELLED' || entry.halted) {
          this.#haltEntry(entry, 'manual_stop');
          return null;
        }
        this.#haltEntry(entry, 'supervisor_error');
        this.logger?.error?.('orchestration-auto-supervisor', 'Auto-supervision run failed', {
          runId: entry.runId,
          error: err?.message || String(err),
        });
        try {
          const run = this.store.getRun(entry.runId);
          if (run?.conversationId) {
            this.store.addMessage({
              conversationId: run.conversationId,
              runId: entry.runId,
              role: 'assistant',
              content: `监督循环中断：${err?.message || '未知错误'}。已停止自动推进，请核查后人工处理。`,
              metadata: { kind: 'supervisor_error', runId: entry.runId },
            });
          }
        } catch {}
        this.#pauseConversationQueueForManualStop(entry, 'task_failed', `监督循环中断：${err?.message || '未知错误'}`);
        return null;
      } finally {
        entry.active = false;
        entry.launching = false;
        this.orchestrator.activeWorkflows.delete(entry.runId);
        if (this.activePromises.get(entry.runId) === promise) {
          this.activePromises.delete(entry.runId);
        }

        const shouldReEvaluate = Boolean(entry.pendingWake && !entry.halted && !this.destroyed);
        if (shouldReEvaluate) {
          // Schedule re-evaluation BEFORE calling `onWorkflowSettled` so `isPendingWake(runId)`
          // remains true during the handoff and TurnQueueCoordinator never races to drain queued messages.
          this.#scheduleEvaluate(entry);
        } else if (entry.halted) {
          this.registrations.delete(entry.runId);
        }

        this.turnQueue?.onWorkflowSettled?.(entry.runId);
      }
    })();

    this.activePromises.set(entry.runId, promise);
    return promise;
  }
}
