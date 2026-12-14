import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { listAgents, defaultProviderRegistry } from '../agents.mjs';
import { redactText } from './policy.mjs';
import {
  inspectRepository,
  createTaskWorktree,
  commitAndCollectWorktreeDiff,
  integrateBranches,
  pruneSubsumedBranches,
  cleanupWorktree,
} from './workspace.mjs';
import { resolveUnpackedPath } from './providers/drivers.mjs';
import { logger } from './logger.mjs';
import { applyRoleOverrides, loadRoleSkillInstructions } from './roles.mjs';
import { loadSkillBody } from './skills.mjs';
import { defaultAcpComplianceGuard, ACP_COMPLIANCE_SYSTEM_NOTICE } from './acp-compliance.mjs';
import { WORKFLOW_MODE_ORCHESTRATION } from './orchestration-directive.mjs';
import {
  ORCHESTRATION_TASK_QUESTION_INSTRUCTION,
  TASK_QUESTION_ANSWER_MAX_LENGTH,
} from './task-question-protocol.mjs';
import {
  MAX_TASK_FOLLOWUP_ROUNDS,
  validateTaskFollowupText,
} from './task-control-protocol.mjs';
import { ORCHESTRATION_REVIEW_VERDICT_INSTRUCTION } from './review-outcome.mjs';
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_INTERACTION_MODE,
  SessionPermissionGrants,
  normalizeRuntimeMode,
  normalizeInteractionMode,
  resolveAutopilotEnabled,
  selectPermissionOptionId,
} from './permission-policy.mjs';
import {
  buildCodexQuotaManualError,
  buildQuotaWaitState,
  formatQuotaWaitingReason,
  isVerifiableCodexAcpProfile,
  resolveWorkerQuotaWaitBufferMs,
  waitForCodexReset,
} from './quota-worker.mjs';

/**
 * Resolve the starting Git commit for a `workspace-write` task from its upstream `dependsOn`
 * subgraph so sequential tasks inherit upstream changes cleanly and diamond DAGs pre-integrate
 * independent sibling branches before creating the downstream worktree.
 */
async function resolveUpstreamWorktreeBase(store, task, { projectRoot, worktreeBaseDir } = {}) {
  const deps = Array.isArray(task?.dependsOn) ? task.dependsOn : [];
  if (!deps.length || !projectRoot) {
    return { baseCommit: null, upstreamBranches: [], conflictNote: null };
  }
  const repo = await inspectRepository(projectRoot).catch(() => ({ isGit: false }));
  if (!repo.isGit || !repo.rootPath) {
    return { baseCommit: null, upstreamBranches: [], conflictNote: null };
  }

  const runTasks = store.tasks(task.runId);
  const taskByPlanKey = new Map(runTasks.map(t => [t.planKey, t]));
  const workspaces = store.listWorkspaces(task.runId);
  const completedWsByTaskId = new Map();
  for (const ws of workspaces) {
    if (ws.taskId && ws.branch && ws.headCommit && ws.status === 'COMPLETED') {
      completedWsByTaskId.set(ws.taskId, ws);
    }
  }

  const branchCommits = new Map();
  const integrationHeadCommits = [];
  const visitedPlanKeys = new Set();

  const visitDepKey = depKey => {
    if (!depKey || visitedPlanKeys.has(depKey)) return;
    visitedPlanKeys.add(depKey);
    const up = taskByPlanKey.get(depKey);
    if (!up) return;

    if (up.integrationHeadCommit) {
      if (up.integrationBranch) {
        branchCommits.set(up.integrationBranch, up.integrationHeadCommit);
      } else {
        integrationHeadCommits.push(up.integrationHeadCommit);
      }
      return;
    }

    const upWs = completedWsByTaskId.get(up.taskId);
    if (upWs) {
      branchCommits.set(upWs.branch, upWs.headCommit);
      return;
    }

    if (Array.isArray(up.dependsOn) && up.dependsOn.length) {
      for (const nestedKey of up.dependsOn) {
        visitDepKey(nestedKey);
      }
    }
  };

  for (const depKey of deps) {
    visitDepKey(depKey);
  }

  const rawBranches = [...branchCommits.keys()];
  if (rawBranches.length === 0) {
    return {
      baseCommit: integrationHeadCommits[0] || null,
      upstreamBranches: [],
      conflictNote: null,
    };
  }

  const keptBranches = await pruneSubsumedBranches(repo.rootPath, rawBranches);
  if (keptBranches.length === 1) {
    const chosenBranch = keptBranches[0];
    return {
      baseCommit: branchCommits.get(chosenBranch) || null,
      upstreamBranches: keptBranches,
      conflictNote: null,
    };
  }

  const runBaseCommit = workspaces.find(w => w.baseCommit)?.baseCommit || repo.headCommit;
  const integrated = await integrateBranches({
    projectRoot: repo.rootPath,
    runId: task.runId,
    baseCommit: runBaseCommit,
    branches: keptBranches,
    worktreeBaseDir,
  });
  await cleanupWorktree(repo.rootPath, integrated.integrationPath).catch(() => {});

  if (integrated.ok && integrated.headCommit) {
    return {
      baseCommit: integrated.headCommit,
      upstreamBranches: keptBranches,
      conflictNote: null,
    };
  }

  const fallbackBranch = integrated.mergedBranches?.at(-1) || keptBranches[0];
  const conflictNote =
    `【上游分支合并冲突提示】前置并行分支（${keptBranches.join(', ')}）在预合入时存在冲突` +
    `${integrated.conflicts?.length ? `（${integrated.conflicts.join(', ')}）` : ''}，` +
    `当前工作区暂基于 ${fallbackBranch} 创建；请在改动前核查冲突文件。`;
  return {
    baseCommit: branchCommits.get(fallbackBranch) || runBaseCommit || null,
    upstreamBranches: keptBranches,
    conflictNote,
  };
}

const workers = new Map();
const pendingPermissionApprovals = new Map();
const pendingTaskQuestions = new Map();
const queuedAnsweredResumes = new Map();
const queuedControlResumes = new Map();
const queuedQuotaResumes = new Map();
const slotDrainSubscribedStores = new WeakSet();
export const sessionPermissionGrants = new SessionPermissionGrants();

const SETTLED_CONTROL_RUN_STATUSES = new Set([
  'COMPLETED',
  'CANCELLED',
  'CANCELLING',
  'APPROVAL_REJECTED',
  'REPAIR_LIMIT_REACHED',
]);

export function getActiveWorkerCount() {
  let count = 0;
  for (const w of workers.values()) {
    const quotaParked = Boolean(w.quotaWait && w.quotaWait.status !== 'resuming');
    if (!w.waitingUserQuestion && !w.pausedAtBoundary && !quotaParked) count += 1;
  }
  return count;
}

export function isWorkerActive(taskId) {
  return workers.has(taskId);
}

/**
 * Gracefully stops and force-kills all active worker process groups on application shutdown.
 */
export function shutdownAllWorkers() {
  let count = 0;
  for (const [taskId, worker] of workers.entries()) {
    count += 1;
    worker.stopping = true;
    worker.forceKilled = true;
    try { worker.quotaWait?.abortController?.abort(); } catch {}
    worker.quotaWait = null;
    worker.queuedForQuotaSlot = false;
    clearTimeout(worker.grace);
    try { worker.child.send({ type: 'cancel' }); } catch {}
    try { process.kill(-worker.child.pid, 'SIGKILL'); } catch {
      try { worker.child.kill('SIGKILL'); } catch {}
    }
    workers.delete(taskId);
  }
  pendingPermissionApprovals.clear();
  pendingTaskQuestions.clear();
  queuedAnsweredResumes.clear();
  queuedControlResumes.clear();
  queuedQuotaResumes.clear();
  if (count > 0) {
    logger.info('executor', `Shutdown terminated ${count} active worker(s)`);
  }
  return count;
}

function clearPendingQuestionsForTask(store, taskId, status = 'cancelled', reason = '任务已结束，提问已关闭。') {
  queuedAnsweredResumes.delete(taskId);
  for (const [questionId, bridge] of pendingTaskQuestions.entries()) {
    if (bridge.taskId === taskId) {
      pendingTaskQuestions.delete(questionId);
    }
  }
  try {
    store?.resolvePendingQuestionsForTask?.(taskId, status, reason);
  } catch {}
}

function deliverAnswerToLiveWorker(store, { worker, questionId, taskId, attemptId, requestId, answer }) {
  worker.waitingUserQuestion = false;
  worker.queuedForSlot = false;
  worker.activeQuestionId = null;
  worker.resumeTimer?.();
  try {
    worker.child.send({
      type: 'user_answer',
      requestId,
      answer,
    });
    return true;
  } catch {
    const deliveryErrMsg = '向原执行进程投递答复失败（进程连接已断开），任务已标记为中断待核查（不会自动重执行）。';
    try {
      store.markTaskQuestionInterrupted(questionId, deliveryErrMsg);
      store.complete(taskId, attemptId, 'INTERRUPTED', deliveryErrMsg);
    } catch {}
    return false;
  }
}

function failPendingFollowup(store, worker, reason, { unconfirmed = false } = {}) {
  if (!worker?.queuedFollowup) return false;
  const qf = worker.queuedFollowup;
  worker.queuedFollowup = null;
  if (!['queued', 'delivering', 'queued_for_slot'].includes(qf.status)) return false;
  const isUnconfirmed = Boolean(unconfirmed || qf.status === 'delivering');
  const outcomeStatus = isUnconfirmed ? 'unconfirmed' : 'failed';
  const defaultReason = isUnconfirmed
    ? '已向原会话发出补充要求，但执行进程在收到 ACP 响应确认前断开，送达状态未确认（不会自动重发）。'
    : '补充要求未送达。';
  const safeReason = redactText(String(reason || defaultReason)).trim();
  const updatedAt = new Date().toISOString();
  worker.lastReceipt = {
    directiveId: qf.directiveId,
    status: outcomeStatus,
    unconfirmed: isUnconfirmed,
    textPreview: qf.preview,
    turnNo: qf.turnNo ?? worker.turnNo ?? 1,
    reason: safeReason,
    updatedAt,
  };
  try {
    store.event(
      worker.taskId,
      worker.attempt,
      'task.control_followup_failed',
      {
        directiveId: qf.directiveId,
        text: qf.safeText,
        status: outcomeStatus,
        unconfirmed: isUnconfirmed,
        reason: safeReason,
        turnNo: qf.turnNo ?? worker.turnNo ?? 1,
        sessionRef: worker.sessionRef ?? null,
      },
      { runId: worker.runId },
    );
  } catch {}
  return true;
}

function hasPendingApprovalsForTask(store, taskId) {
  for (const bridge of pendingPermissionApprovals.values()) {
    if (bridge.taskId === taskId) return true;
  }
  try {
    const row = store?.db?.prepare("SELECT 1 FROM sa_approvals WHERE task=? AND status='PENDING' LIMIT 1").get(taskId);
    return Boolean(row);
  } catch {
    return false;
  }
}

function clearWorkerQuotaWaitState(store, worker, {
  outcome = 'cleared',
  reason = null,
  clearWaitingReason = false,
  emitEvent = true,
} = {}) {
  if (!worker) return false;
  const active = worker.quotaWait;
  queuedQuotaResumes.delete(worker.taskId);
  worker.quotaWait = null;
  worker.queuedForQuotaSlot = false;
  if (active?.abortController && !active.abortController.signal.aborted) {
    try { active.abortController.abort(); } catch {}
  }
  try {
    store?.clearTaskQuotaWait?.(worker.taskId, worker.attempt, { clearWaitingReason });
  } catch {}
  if (active && emitEvent) {
    try {
      store?.event?.(
        worker.taskId,
        worker.attempt,
        'task.quota_wait_cleared',
        {
          provider: 'codex',
          resetAt: active.resetAt ?? null,
          outcome,
          reason: reason ? redactText(String(reason)) : null,
          sessionRef: worker.sessionRef ?? null,
        },
        { runId: worker.runId },
      );
    } catch {}
  }
  return Boolean(active);
}

function deliverQuotaWaitDecision(store, worker, {
  requestId,
  action,
  reason = '',
  directive = null,
  manualResume = false,
}) {
  try {
    worker.child.send({
      type: 'quota_wait_decision',
      requestId,
      action,
      reason,
      manualResume,
      ...(directive ? { directiveId: directive.directiveId, instruction: directive.text } : {}),
    });
    return true;
  } catch {
    if (directive) {
      failPendingFollowup(store, worker, '原执行进程连接已断开，补充要求未送达（不会自动重发）。');
    }
    const lostMsg = buildCodexQuotaManualError('connection_lost').message;
    clearWorkerQuotaWaitState(store, worker, {
      outcome: 'interrupted',
      reason: lostMsg,
      clearWaitingReason: true,
    });
    try {
      store.complete(worker.taskId, worker.attempt, 'INTERRUPTED', lostMsg);
    } catch {}
    return false;
  }
}

function deliverTurnBoundaryDecision(store, worker, { requestId, action, directive = null, isQuotaParked = false }) {
  if (isQuotaParked) {
    return deliverQuotaWaitDecision(store, worker, {
      requestId,
      action: action === 'cancel' ? 'cancel' : 'continue',
      directive,
      manualResume: true,
    });
  }
  try {
    worker.child.send({
      type: 'turn_boundary_decision',
      requestId,
      action,
      ...(directive ? { directiveId: directive.directiveId, instruction: directive.text } : {}),
    });
    return true;
  } catch {
    if (directive) {
      failPendingFollowup(store, worker, '原执行进程连接已断开，补充要求未送达（不会自动重发）。');
    }
    try {
      store.complete(
        worker.taskId,
        worker.attempt,
        'INTERRUPTED',
        '向原执行进程交接控制指令失败（进程连接已断开），任务已标记为中断待核查（不会自动重执行）。',
      );
    } catch {}
    return false;
  }
}

function convertQuotaWaitToManualPause(store, worker, { pauseRequestId = null } = {}) {
  const qWait = worker?.quotaWait;
  if (!qWait) return null;
  const reqId = pauseRequestId || worker.pauseRequestId || randomUUID();
  worker.pauseRequested = false;
  worker.pauseRequestId = null;
  clearWorkerQuotaWaitState(store, worker, {
    outcome: 'manual_pause',
    reason: '已手动暂停，已取消 Codex 额度恢复自动续跑。',
    clearWaitingReason: false,
    emitEvent: true,
  });
  worker.pausedAtBoundary = {
    requestId: qWait.requestId,
    turnNo: qWait.turnNo || worker.turnNo || 1,
    session: worker.sessionRef ?? null,
    isQuotaParked: true,
  };
  try {
    store.db
      .prepare('UPDATE sa_tasks SET waiting_reason=?, updated_at=? WHERE id=?')
      .run('已手动暂停（已取消 Codex 额度恢复自动续跑），等待手动继续', Date.now(), worker.taskId);
  } catch {}
  try {
    store.event(
      worker.taskId,
      worker.attempt,
      'task.control_paused',
      {
        requestId: reqId,
        turnNo: worker.pausedAtBoundary.turnNo,
        status: 'paused',
        fromQuotaWait: true,
        sessionRef: worker.sessionRef ?? null,
      },
      { runId: worker.runId },
    );
  } catch {}
  return reqId;
}

function drainQueuedQuotaResumes(store) {
  if (!store || queuedQuotaResumes.size === 0) return 0;
  let resumedCount = 0;
  for (const [taskId, entry] of [...queuedQuotaResumes.entries()]) {
    if (entry.store !== store) continue;
    const worker = workers.get(taskId);
    const workerAlive = Boolean(
      worker &&
      !worker.stopping &&
      worker.attempt === entry.attemptId &&
      worker.quotaWait &&
      worker.quotaWait.requestId === entry.requestId &&
      worker.quotaWait.status === 'waiting_slot' &&
      worker.child?.connected,
    );
    if (!workerAlive) {
      queuedQuotaResumes.delete(taskId);
      if (worker) worker.queuedForQuotaSlot = false;
      continue;
    }

    if (worker.pauseRequested) {
      queuedQuotaResumes.delete(taskId);
      convertQuotaWaitToManualPause(store, worker);
      continue;
    }
    if (worker.pausedAtBoundary || hasPendingApprovalsForTask(store, taskId)) {
      continue;
    }

    let liveRun = null;
    let liveTask = null;
    try {
      liveRun = store.db.prepare('SELECT status FROM sa_runs WHERE id=?').get(entry.runId);
      liveTask = store.get(taskId);
    } catch {
      queuedQuotaResumes.delete(taskId);
      continue;
    }
    if (
      !liveRun ||
      SETTLED_CONTROL_RUN_STATUSES.has(liveRun.status) ||
      !liveTask ||
      liveTask.state !== 'RUNNING' ||
      liveTask.attemptState !== 'PAUSED'
    ) {
      queuedQuotaResumes.delete(taskId);
      clearWorkerQuotaWaitState(store, worker, {
        outcome: 'aborted',
        reason: '任务或运行状态已变更，已取消 Codex 额度自动续跑。',
        clearWaitingReason: false,
      });
      continue;
    }

    let claim;
    try {
      claim = store.claimSlotForPausedTask({
        taskId,
        attemptId: entry.attemptId,
        maxConcurrency: entry.maxConcurrency,
        forFinishOnly: false,
      });
    } catch {
      queuedQuotaResumes.delete(taskId);
      continue;
    }

    if (claim?.stale) {
      queuedQuotaResumes.delete(taskId);
      clearWorkerQuotaWaitState(store, worker, {
        outcome: 'stale',
        reason: '任务暂停状态已过期，已停止 Codex 额度自动续跑。',
        clearWaitingReason: false,
      });
      continue;
    }
    if (!claim?.claimed) {
      // Concurrency cap is still full; preserve FIFO order and wait for next slot release.
      break;
    }

    queuedQuotaResumes.delete(taskId);
    worker.queuedForQuotaSlot = false;
    worker.quotaWait.status = 'resuming';
    const resumingState = buildQuotaWaitState(entry.resetAtMs, 'resuming');
    const resumingReason = formatQuotaWaitingReason(entry.resetAtMs, 'resuming');
    try {
      store.setTaskQuotaWait(taskId, entry.attemptId, resumingState, { waitingReason: resumingReason });
      store.event(
        taskId,
        entry.attemptId,
        'task.quota_resuming',
        {
          provider: 'codex',
          resetAt: resumingState.resetAt,
          status: 'resuming',
          requestId: entry.requestId,
          turnNo: entry.turnNo,
          resumedFromSlotQueue: true,
          sessionRef: worker.sessionRef ?? null,
        },
        { runId: entry.runId },
      );
    } catch {}
    worker.resumeTimer?.();
    if (deliverQuotaWaitDecision(store, worker, {
      requestId: entry.requestId,
      action: 'continue',
    })) {
      resumedCount += 1;
    }
  }
  return resumedCount;
}

function drainQueuedControlResumes(store) {
  if (!store || queuedControlResumes.size === 0) return 0;
  let resumedCount = 0;
  for (const [taskId, entry] of [...queuedControlResumes.entries()]) {
    if (entry.store !== store) continue;
    const worker = workers.get(taskId);
    const workerAlive = Boolean(
      worker &&
      !worker.stopping &&
      worker.attempt === entry.attemptId &&
      worker.pausedAtBoundary &&
      worker.pausedAtBoundary.requestId === entry.boundaryRequestId &&
      worker.child?.connected,
    );
    if (!workerAlive) {
      queuedControlResumes.delete(taskId);
      if (worker) {
        worker.queuedForControlSlot = false;
        failPendingFollowup(store, worker, '原执行进程在等待并发空位期间退出，补充要求未送达（不会自动重发）。');
      }
      continue;
    }

    let claim;
    try {
      claim = store.claimSlotForPausedTask({
        taskId,
        attemptId: entry.attemptId,
        maxConcurrency: entry.maxConcurrency,
        forFinishOnly: false,
      });
    } catch {
      queuedControlResumes.delete(taskId);
      continue;
    }

    if (claim?.stale) {
      queuedControlResumes.delete(taskId);
      worker.queuedForControlSlot = false;
      continue;
    }
    if (!claim?.claimed) {
      // Concurrency cap is still full; preserve FIFO order and wait for next slot release.
      break;
    }

    queuedControlResumes.delete(taskId);
    const boundary = worker.pausedAtBoundary;
    worker.pausedAtBoundary = null;
    worker.queuedForControlSlot = false;
    worker.resumeTimer?.();
    const directive = worker.queuedFollowup && ['queued', 'queued_for_slot'].includes(worker.queuedFollowup.status)
      ? worker.queuedFollowup
      : null;
    if (directive) {
      directive.status = 'delivering';
      worker.lastReceipt = {
        directiveId: directive.directiveId,
        status: 'delivering',
        textPreview: directive.preview,
        turnNo: boundary.turnNo,
        reason: null,
        updatedAt: new Date().toISOString(),
      };
    }
    try {
      store.event(
        taskId,
        entry.attemptId,
        'task.control_resumed',
        {
          requestId: randomUUID(),
          turnNo: boundary.turnNo,
          mode: directive ? 'followup' : 'finish',
          directiveId: directive?.directiveId ?? null,
          queuedForSlot: false,
          resumedFromSlotQueue: true,
          sessionRef: worker.sessionRef ?? null,
        },
        { runId: entry.runId },
      );
    } catch {}

    const isQuotaParked = Boolean(boundary.isQuotaParked);
    if (deliverTurnBoundaryDecision(store, worker, {
      requestId: boundary.requestId,
      action: directive ? 'followup' : (isQuotaParked ? 'continue' : 'finish'),
      directive,
      isQuotaParked,
    })) {
      resumedCount += 1;
    }
  }
  return resumedCount;
}

export function drainQueuedAnsweredResumes(store) {
  if (!store) return 0;
  let resumedCount = 0;
  if (queuedAnsweredResumes.size > 0) {
    for (const [taskId, entry] of [...queuedAnsweredResumes.entries()]) {
      if (entry.store !== store) continue;
      const worker = workers.get(taskId);
      const workerAlive = Boolean(
        worker &&
        !worker.stopping &&
        worker.attempt === entry.attemptId &&
        worker.child?.connected,
      );
      if (!workerAlive) {
        queuedAnsweredResumes.delete(taskId);
        const lostReason = '已收到答复但原执行进程在等待并发空位期间退出，任务已标记为中断待核查（不会自动重执行）。';
        try {
          store.markTaskQuestionInterrupted(entry.questionId, lostReason);
          const t = store.get(taskId);
          if (t.state === 'WAITING_USER_INPUT') {
            if (t.attemptId) store.complete(taskId, t.attemptId, 'INTERRUPTED', lostReason);
            else store.transitionTask(taskId, 'INTERRUPTED', { waitingReason: null });
          }
        } catch {}
        continue;
      }

      let claim;
      try {
        claim = store.claimSlotForAnsweredTask({
          taskId,
          attemptId: entry.attemptId,
          questionId: entry.questionId,
          maxConcurrency: entry.maxConcurrency,
        });
      } catch {
        queuedAnsweredResumes.delete(taskId);
        continue;
      }

      if (claim?.stale) {
        queuedAnsweredResumes.delete(taskId);
        continue;
      }
      if (!claim?.claimed) {
        // Concurrency cap is still full; preserve FIFO order and wait for next slot release.
        break;
      }

      queuedAnsweredResumes.delete(taskId);
      if (deliverAnswerToLiveWorker(store, {
        worker,
        questionId: entry.questionId,
        taskId,
        attemptId: entry.attemptId,
        requestId: entry.requestId,
        answer: entry.answer,
      })) {
        resumedCount += 1;
      }
    }
  }
  resumedCount += drainQueuedControlResumes(store);
  resumedCount += drainQueuedQuotaResumes(store);
  return resumedCount;
}

function ensureSlotDrainListener(store) {
  if (!store || typeof store.subscribe !== 'function' || slotDrainSubscribedStores.has(store)) return;
  slotDrainSubscribedStores.add(store);
  store.subscribe(evt => {
    const isSlotReleaseEvent = Boolean(
      (evt?.type === 'task.updated' && ['SUCCEEDED', 'FAILED', 'INTERRUPTED', 'CANCELLED', 'WAITING_USER_INPUT'].includes(evt.payload?.state))
      || evt?.type === 'task.control_paused'
      || (evt?.type === 'task.quota_waiting' && evt.payload?.status === 'waiting'),
    );
    if (!isSlotReleaseEvent) return;
    if (queuedAnsweredResumes.size === 0 && queuedControlResumes.size === 0 && queuedQuotaResumes.size === 0) return;
    queueMicrotask(() => {
      try { drainQueuedAnsweredResumes(store); } catch {}
    });
  });
}

/**
 * Authoritative main-process handler for answering a pending orchestration task question.
 * Validates association, state, non-empty answer, and live worker continuity before resuming
 * the exact same attempt & ACP session. Enforces maxConcurrency strictly by queuing answered
 * resumes until a slot frees up rather than exceeding the global concurrency limit.
 */
export function answerTaskQuestion(store, {
  questionId,
  answer,
  conversationId,
  runId = null,
  taskId = null,
  maxConcurrency = undefined,
} = {}) {
  if (typeof answer !== 'string' || !answer.trim()) {
    const err = new Error('请输入有效的答复内容后再继续。');
    err.code = 'TASK_QUESTION_EMPTY_ANSWER';
    throw err;
  }
  const trimmedAnswer = answer.trim();
  if (trimmedAnswer.length > TASK_QUESTION_ANSWER_MAX_LENGTH) {
    const err = new Error(`答复内容过长（最多 ${TASK_QUESTION_ANSWER_MAX_LENGTH} 字符）。`);
    err.code = 'TASK_QUESTION_ANSWER_TOO_LONG';
    throw err;
  }
  if (typeof questionId !== 'string' || !questionId.trim()) {
    const err = new Error('未找到对应的待答复提问。');
    err.code = 'TASK_QUESTION_NOT_FOUND';
    throw err;
  }
  if (typeof conversationId !== 'string' || !conversationId.trim()) {
    const err = new Error('缺少当前会话标识，拒绝跨会话答复。');
    err.code = 'TASK_QUESTION_CONVERSATION_MISMATCH';
    throw err;
  }

  const cleanQid = questionId.trim();
  const cleanConvId = conversationId.trim();
  const q = store.getTaskQuestion(cleanQid);

  if (!q.conversationId || q.conversationId !== cleanConvId) {
    const err = new Error('不能跨会话答复其他会话的任务提问。');
    err.code = 'TASK_QUESTION_CONVERSATION_MISMATCH';
    throw err;
  }
  if (runId && q.runId !== runId) {
    const err = new Error('提问与目标运行不匹配，已拒绝答复。');
    err.code = 'TASK_QUESTION_ASSOCIATION_MISMATCH';
    throw err;
  }
  if (taskId && q.taskId !== taskId) {
    const err = new Error('提问与目标任务不匹配，已拒绝答复。');
    err.code = 'TASK_QUESTION_ASSOCIATION_MISMATCH';
    throw err;
  }
  if (q.status === 'answered') {
    const err = new Error('该问题已答复并提交，请勿重复提交。');
    err.code = 'TASK_QUESTION_ALREADY_ANSWERED';
    throw err;
  }
  if (q.status !== 'pending') {
    const err = new Error(q.resolutionReason || '该提问已过期、取消或中断，无法继续答复。');
    err.code = 'TASK_QUESTION_EXPIRED';
    throw err;
  }

  const runRow = store.db.prepare('SELECT id, conversation, status, workflow_mode FROM sa_runs WHERE id=?').get(q.runId);
  if (!runRow || runRow.workflow_mode !== WORKFLOW_MODE_ORCHESTRATION) {
    const err = new Error('仅原生 /orchestration 协作任务支持答复续跑。');
    err.code = 'TASK_QUESTION_NOT_ORCHESTRATION';
    throw err;
  }
  if (runRow.conversation !== cleanConvId) {
    const err = new Error('不能跨会话答复其他会话的任务提问。');
    err.code = 'TASK_QUESTION_CONVERSATION_MISMATCH';
    throw err;
  }

  const bridge = pendingTaskQuestions.get(cleanQid);
  const worker = workers.get(q.taskId);
  const workerAlive = Boolean(
    bridge &&
    worker &&
    !worker.stopping &&
    worker.attempt === q.attemptId &&
    bridge.requestId === q.requestId &&
    worker.child?.connected,
  );

  if (!workerAlive) {
    pendingTaskQuestions.delete(cleanQid);
    const lostReason = '原执行进程已退出或连接断开，该提问已失效，任务已标记为中断待核查（不会自动重执行）。';
    store.resolvePendingQuestionsForTask(q.taskId, 'interrupted', lostReason);
    try {
      const currentTask = store.get(q.taskId);
      if (currentTask.state === 'WAITING_USER_INPUT') {
        if (currentTask.attemptId) {
          store.complete(q.taskId, currentTask.attemptId, 'INTERRUPTED', lostReason);
        } else {
          store.transitionTask(q.taskId, 'INTERRUPTED', { waitingReason: null });
        }
      }
    } catch {}
    const err = new Error(lostReason);
    err.code = 'TASK_QUESTION_EXPIRED';
    throw err;
  }

  // Synchronously claim the in-memory bridge to block concurrent duplicate submits.
  pendingTaskQuestions.delete(cleanQid);

  const effMaxConcurrency = maxConcurrency ?? store.policy?.maxConcurrency;
  let updatedQuestion;
  try {
    updatedQuestion = store.answerTaskQuestion({
      questionId: cleanQid,
      answer: trimmedAnswer,
      conversationId: cleanConvId,
      runId: runId || q.runId,
      taskId: taskId || q.taskId,
      maxConcurrency: effMaxConcurrency,
    });
  } catch (dbErr) {
    // Only restore bridge if the question is somehow still pending and worker is still alive.
    try {
      const latest = store.getTaskQuestion(cleanQid);
      if (latest.status === 'pending' && workers.get(q.taskId) === worker && !worker.stopping && worker.child?.connected) {
        pendingTaskQuestions.set(cleanQid, bridge);
      }
    } catch {}
    throw dbErr;
  }

  if (updatedQuestion.queuedForSlot) {
    worker.waitingUserQuestion = true;
    worker.queuedForSlot = true;
    worker.activeQuestionId = cleanQid;
    ensureSlotDrainListener(store);
    queuedAnsweredResumes.set(q.taskId, {
      store,
      questionId: cleanQid,
      taskId: q.taskId,
      runId: q.runId,
      attemptId: q.attemptId,
      requestId: bridge.requestId,
      answer: updatedQuestion.answer,
      maxConcurrency: effMaxConcurrency,
    });
    // Immediately check in case a slot was released concurrently right after the transaction.
    const drainedNow = drainQueuedAnsweredResumes(store);
    const stillQueued = queuedAnsweredResumes.has(q.taskId);
    return {
      ok: true,
      queuedForSlot: stillQueued && drainedNow === 0,
      waitingReason: stillQueued ? '已答复，等待并发空位后沿原会话继续' : null,
      question: updatedQuestion,
      task: store.get(q.taskId),
    };
  }

  if (!deliverAnswerToLiveWorker(store, {
    worker,
    questionId: cleanQid,
    taskId: q.taskId,
    attemptId: q.attemptId,
    requestId: bridge.requestId,
    answer: updatedQuestion.answer,
  })) {
    const err = new Error('原执行进程连接已断开，未能送达答复，任务已标记为中断待核查。');
    err.code = 'TASK_QUESTION_DELIVERY_FAILED';
    throw err;
  }

  return {
    ok: true,
    queuedForSlot: false,
    question: updatedQuestion,
    task: store.get(q.taskId),
  };
}

function formatWorkerControlStateDto({
  conversationId,
  runId,
  taskId,
  task = null,
  worker = null,
  supported = false,
  reasonCode = null,
  reasonText = '',
}) {
  if (!supported || !worker || !task) {
    return {
      supported: false,
      deliveryMode: 'none',
      realtimeSteerSupported: false,
      reasonCode: reasonCode || 'unavailable',
      reasonText: reasonText || '当前任务暂不支持会话内补充要求或暂停。',
      conversationId: conversationId || null,
      runId: runId || task?.runId || null,
      taskId: taskId || task?.taskId || null,
      attemptId: task?.attemptId || null,
      taskVersion: task?.version ?? null,
      sessionRef: task?.sessionRef || null,
      turnNo: 1,
      followupRounds: 0,
      maxFollowupRounds: MAX_TASK_FOLLOWUP_ROUNDS,
      pauseState: 'none',
      canSendFollowup: false,
      canPause: false,
      canCancelPauseRequest: false,
      canResume: false,
      pendingFollowup: null,
      quotaWait: task?.quotaWait ?? null,
      lastReceipt: worker?.lastReceipt ? { ...worker.lastReceipt } : null,
    };
  }

  const pauseState = worker.queuedForControlSlot
    ? 'resume_waiting_slot'
    : (worker.pausedAtBoundary
      ? 'paused'
      : (worker.pauseRequested ? 'pause_requested' : 'none'));
  const pendingFollowup = worker.queuedFollowup
    ? {
        directiveId: worker.queuedFollowup.directiveId,
        status: worker.queuedFollowup.status,
        textPreview: worker.queuedFollowup.preview,
        createdAt: worker.queuedFollowup.createdAt,
        turnNo: worker.queuedFollowup.turnNo,
      }
    : null;
  const activeQuotaWait = worker.quotaWait
    ? buildQuotaWaitState(worker.quotaWait.resetAtMs, worker.quotaWait.status)
    : (task.quotaWait ?? null);

  return {
    supported: true,
    deliveryMode: 'turn_boundary',
    realtimeSteerSupported: false,
    reasonCode: null,
    reasonText: '',
    conversationId,
    runId,
    taskId,
    attemptId: worker.attempt,
    taskVersion: task.version,
    sessionRef: worker.sessionRef || task.sessionRef || null,
    turnNo: worker.turnNo || 1,
    followupRounds: worker.followupRounds || 0,
    maxFollowupRounds: MAX_TASK_FOLLOWUP_ROUNDS,
    pauseState,
    canSendFollowup: !pendingFollowup && !worker.queuedForControlSlot && !activeQuotaWait && (worker.followupRounds || 0) < MAX_TASK_FOLLOWUP_ROUNDS,
    canPause: pauseState === 'none',
    canCancelPauseRequest: pauseState === 'pause_requested',
    canResume: pauseState === 'paused',
    pendingFollowup,
    quotaWait: activeQuotaWait,
    lastReceipt: worker.lastReceipt ? { ...worker.lastReceipt } : null,
  };
}

function inspectControlTarget(store, { conversationId, runId, taskId } = {}) {
  const cleanConvId = typeof conversationId === 'string' ? conversationId.trim() : '';
  const cleanRunId = typeof runId === 'string' ? runId.trim() : '';
  const cleanTaskId = typeof taskId === 'string' ? taskId.trim() : '';

  if (!cleanConvId || !cleanRunId || !cleanTaskId) {
    return {
      ok: false,
      code: 'TASK_CONTROL_INVALID_TARGET',
      reasonCode: 'invalid_target',
      reasonText: '缺少会话、运行或任务标识，无法确认目标。',
      task: null,
      worker: null,
    };
  }

  const convRow = store.db
    .prepare('SELECT id, archived, latest_run_id FROM sa_conversations WHERE id=?')
    .get(cleanConvId);
  if (!convRow || convRow.archived === 1) {
    return {
      ok: false,
      code: 'TASK_CONTROL_CONVERSATION_INVALID',
      reasonCode: 'conversation_invalid',
      reasonText: '目标会话不存在或已归档，无法发送补充要求或暂停。',
      task: null,
      worker: null,
    };
  }

  const runRow = store.db
    .prepare('SELECT id, conversation, status, workflow_mode FROM sa_runs WHERE id=?')
    .get(cleanRunId);
  if (!runRow) {
    return {
      ok: false,
      code: 'TASK_CONTROL_RUN_NOT_FOUND',
      reasonCode: 'run_not_found',
      reasonText: '未找到目标协作运行。',
      task: null,
      worker: null,
    };
  }
  if (runRow.conversation !== cleanConvId) {
    return {
      ok: false,
      code: 'TASK_CONTROL_CONVERSATION_MISMATCH',
      reasonCode: 'conversation_mismatch',
      reasonText: '会话与协作运行不匹配，已拒绝跨会话操作。',
      task: null,
      worker: null,
    };
  }
  if (convRow.latest_run_id && convRow.latest_run_id !== cleanRunId) {
    return {
      ok: false,
      code: 'TASK_CONTROL_HISTORICAL_RUN',
      reasonCode: 'historical_run',
      reasonText: '历史轮次仅支持只读回放，不可发送补充要求或暂停。',
      task: null,
      worker: null,
    };
  }
  if (runRow.workflow_mode !== WORKFLOW_MODE_ORCHESTRATION) {
    return {
      ok: false,
      code: 'TASK_CONTROL_NOT_ORCHESTRATION',
      reasonCode: 'not_orchestration',
      reasonText: '仅原生 /orchestration 多智能体协作任务支持会话内补充要求与暂停。',
      task: null,
      worker: null,
    };
  }
  if (SETTLED_CONTROL_RUN_STATUSES.has(runRow.status)) {
    return {
      ok: false,
      code: 'TASK_CONTROL_RUN_SETTLED',
      reasonCode: 'run_settled',
      reasonText: '当前协作运行已结束或正在取消，不可再发送补充要求或暂停。',
      task: null,
      worker: null,
    };
  }

  let task;
  try {
    task = store.get(cleanTaskId);
  } catch {
    return {
      ok: false,
      code: 'TASK_CONTROL_TASK_NOT_FOUND',
      reasonCode: 'task_not_found',
      reasonText: '未找到目标子任务。',
      task: null,
      worker: null,
    };
  }

  if (task.runId !== cleanRunId) {
    return {
      ok: false,
      code: 'TASK_CONTROL_ASSOCIATION_MISMATCH',
      reasonCode: 'association_mismatch',
      reasonText: '任务与当前运行不匹配，已拒绝操作。',
      task,
      worker: null,
    };
  }
  if (task.kind === 'merge') {
    return {
      ok: false,
      code: 'TASK_CONTROL_UNSUPPORTED_KIND',
      reasonCode: 'unsupported_kind',
      reasonText: '合并任务不支持会话内补充要求或暂停。',
      task,
      worker: null,
    };
  }
  if (task.state === 'WAITING_USER_INPUT') {
    return {
      ok: false,
      code: 'TASK_CONTROL_QUESTION_PRIORITY',
      reasonCode: 'waiting_question',
      reasonText: '当前任务存在待答复提问，请优先在上方答复原提问。',
      task,
      worker: workers.get(cleanTaskId) || null,
    };
  }
  if (task.state === 'WAITING_APPROVAL') {
    return {
      ok: false,
      code: 'TASK_CONTROL_APPROVAL_PRIORITY',
      reasonCode: 'waiting_approval',
      reasonText: '当前任务等待人工审批，请先在主会话完成审批后再操作。',
      task,
      worker: workers.get(cleanTaskId) || null,
    };
  }
  if (task.state !== 'RUNNING') {
    const settled = ['SUCCEEDED', 'FAILED', 'INTERRUPTED', 'CANCELLED'].includes(task.state);
    return {
      ok: false,
      code: 'TASK_CONTROL_TASK_NOT_ACTIVE',
      reasonCode: settled ? 'task_settled' : 'task_not_running',
      reasonText: settled
        ? '任务已结束，仅支持只读查看。'
        : '任务尚未进入执行中状态，暂不可发送补充要求或暂停。',
      task,
      worker: workers.get(cleanTaskId) || null,
    };
  }

  const worker = workers.get(cleanTaskId) || null;
  const workerValid = Boolean(
    worker &&
    worker.taskId === cleanTaskId &&
    worker.runId === cleanRunId &&
    worker.conversationId === cleanConvId &&
    worker.attempt === task.attemptId &&
    worker.allowTaskControl === true &&
    !worker.stopping &&
    !worker.waitingUserQuestion &&
    worker.child?.connected === true,
  );
  if (!workerValid) {
    return {
      ok: false,
      code: 'TASK_CONTROL_WORKER_UNAVAILABLE',
      reasonCode: 'worker_unavailable',
      reasonText: '当前未检测到可精确送达的活动 ACP 执行进程，已禁用操作（不会降级转交 Lead 或另开会话）。',
      task,
      worker: null,
    };
  }

  return {
    ok: true,
    conversationId: cleanConvId,
    runId: cleanRunId,
    taskId: cleanTaskId,
    task,
    worker,
  };
}

function recordWorkerIdempotentResult(worker, clientRequestId, result) {
  if (!worker || typeof clientRequestId !== 'string' || !clientRequestId.trim()) return;
  const key = clientRequestId.trim().slice(0, 128);
  worker.handledClientRequestIds.set(key, result);
  if (worker.handledClientRequestIds.size > 64) {
    const oldest = worker.handledClientRequestIds.keys().next().value;
    if (oldest !== undefined) worker.handledClientRequestIds.delete(oldest);
  }
}

function getWorkerIdempotentResult(worker, clientRequestId) {
  if (!worker || typeof clientRequestId !== 'string' || !clientRequestId.trim()) return null;
  const key = clientRequestId.trim().slice(0, 128);
  return worker.handledClientRequestIds.get(key) || null;
}

function validateMutationControlTarget(store, {
  conversationId,
  runId,
  taskId,
  attemptId,
  expectedVersion,
  clientRequestId = null,
} = {}) {
  const inspected = inspectControlTarget(store, { conversationId, runId, taskId });
  if (!inspected.ok) {
    const err = new Error(inspected.reasonText);
    err.code = inspected.code;
    throw err;
  }

  const { task, worker } = inspected;
  const cleanAttemptId = typeof attemptId === 'string' ? attemptId.trim() : '';
  if (!cleanAttemptId || task.attemptId !== cleanAttemptId || worker.attempt !== cleanAttemptId) {
    const err = new Error('执行轮次（attempt）已变化或不匹配，已拒绝过期操作。');
    err.code = 'TASK_CONTROL_ATTEMPT_MISMATCH';
    throw err;
  }

  // Idempotent replay check happens BEFORE expectedVersion mismatch so rapid duplicate clicks
  // with the same clientRequestId cleanly deduplicate even if version incremented on the first click.
  const prior = getWorkerIdempotentResult(worker, clientRequestId);
  if (prior) {
    return {
      ...inspected,
      deduplicatedResult: {
        ...prior,
        deduplicated: true,
        controlState: formatWorkerControlStateDto({
          conversationId: inspected.conversationId,
          runId: inspected.runId,
          taskId: inspected.taskId,
          task: store.get(inspected.taskId),
          worker,
          supported: true,
        }),
      },
    };
  }

  if (!Number.isInteger(expectedVersion) || task.version !== expectedVersion) {
    const err = new Error(`任务状态版本已更新（期望 v${expectedVersion ?? '?'}，当前 v${task.version}），请刷新后重试。`);
    err.code = 'TASK_CONTROL_VERSION_CONFLICT';
    throw err;
  }

  return { ...inspected, deduplicatedResult: null };
}

/**
 * Authoritative read-only inspection of whether a specific sub-agent task currently supports
 * targeted turn-boundary follow-up / cooperative pause / resume.
 */
export function getTaskControlState(store, { conversationId, runId, taskId } = {}) {
  const inspected = inspectControlTarget(store, { conversationId, runId, taskId });
  if (!inspected.ok) {
    return formatWorkerControlStateDto({
      conversationId,
      runId,
      taskId,
      task: inspected.task,
      worker: inspected.worker,
      supported: false,
      reasonCode: inspected.reasonCode,
      reasonText: inspected.reasonText,
    });
  }
  return formatWorkerControlStateDto({
    conversationId: inspected.conversationId,
    runId: inspected.runId,
    taskId: inspected.taskId,
    task: inspected.task,
    worker: inspected.worker,
    supported: true,
  });
}

function resumeParkedWorker(store, {
  worker,
  conversationId,
  runId,
  taskId,
  attemptId,
  maxConcurrency = undefined,
}) {
  const boundary = worker.pausedAtBoundary;
  if (!boundary) {
    const err = new Error('当前任务未处于轮次边界暂停状态。');
    err.code = 'TASK_CONTROL_NOT_PAUSED';
    throw err;
  }

  const directive = worker.queuedFollowup && worker.queuedFollowup.status === 'queued'
    ? worker.queuedFollowup
    : null;
  const isQuotaParked = Boolean(boundary.isQuotaParked);
  const effMaxConcurrency = maxConcurrency ?? store.policy?.maxConcurrency;

  if (!directive && !isQuotaParked) {
    // Resume WITHOUT new input -> finish cleanly at current turn boundary with ZERO extra paid prompt.
    const claim = store.claimSlotForPausedTask({
      taskId,
      attemptId,
      maxConcurrency: effMaxConcurrency,
      forFinishOnly: true,
    });
    if (claim?.stale) {
      const err = new Error('任务暂停状态已过期，无法继续。');
      err.code = 'TASK_CONTROL_NOT_PAUSED';
      throw err;
    }
    worker.pausedAtBoundary = null;
    worker.queuedForControlSlot = false;
    worker.resumeTimer?.();
    store.event(
      taskId,
      attemptId,
      'task.control_resumed',
      {
        requestId: randomUUID(),
        turnNo: boundary.turnNo,
        mode: 'finish',
        directiveId: null,
        queuedForSlot: false,
        sessionRef: worker.sessionRef ?? null,
      },
      { runId },
    );
    if (!deliverTurnBoundaryDecision(store, worker, {
      requestId: boundary.requestId,
      action: 'finish',
      directive: null,
    })) {
      const err = new Error('原执行进程连接已断开，未能恢复任务，任务已标记为中断待核查。');
      err.code = 'TASK_CONTROL_DELIVERY_FAILED';
      throw err;
    }
    return {
      ok: true,
      mode: 'finish',
      directiveId: null,
      queuedForSlot: false,
      status: 'finishing',
      controlState: getTaskControlState(store, { conversationId, runId, taskId }),
    };
  }

  // Resume WITH follow-up (or from a quota-parked pause) -> strictly enforce global concurrency slot limit.
  const resumeMode = directive ? 'followup' : 'continue';
  const claim = store.claimSlotForPausedTask({
    taskId,
    attemptId,
    maxConcurrency: effMaxConcurrency,
    forFinishOnly: false,
  });
  if (claim?.stale) {
    const err = new Error('任务暂停状态已过期，无法继续。');
    err.code = 'TASK_CONTROL_NOT_PAUSED';
    throw err;
  }
  if (!claim?.claimed) {
    worker.queuedForControlSlot = true;
    if (directive) {
      directive.status = 'queued_for_slot';
      worker.lastReceipt = {
        directiveId: directive.directiveId,
        status: 'queued_for_slot',
        textPreview: directive.preview,
        turnNo: boundary.turnNo,
        reason: null,
        updatedAt: new Date().toISOString(),
      };
    }
    ensureSlotDrainListener(store);
    queuedControlResumes.set(taskId, {
      store,
      taskId,
      runId,
      attemptId,
      boundaryRequestId: boundary.requestId,
      maxConcurrency: effMaxConcurrency,
    });
    store.event(
      taskId,
      attemptId,
      'task.control_resumed',
      {
        requestId: randomUUID(),
        turnNo: boundary.turnNo,
        mode: resumeMode,
        directiveId: directive?.directiveId ?? null,
        queuedForSlot: true,
        sessionRef: worker.sessionRef ?? null,
      },
      { runId },
    );
    drainQueuedAnsweredResumes(store);
    const stillQueued = queuedControlResumes.has(taskId);
    return {
      ok: true,
      mode: resumeMode,
      directiveId: directive?.directiveId ?? null,
      queuedForSlot: stillQueued,
      status: stillQueued ? 'queued_for_slot' : (directive?.status || 'delivering'),
      controlState: getTaskControlState(store, { conversationId, runId, taskId }),
    };
  }

  worker.pausedAtBoundary = null;
  worker.queuedForControlSlot = false;
  worker.resumeTimer?.();
  if (directive) {
    directive.status = 'delivering';
    worker.lastReceipt = {
      directiveId: directive.directiveId,
      status: 'delivering',
      textPreview: directive.preview,
      turnNo: boundary.turnNo,
      reason: null,
      updatedAt: new Date().toISOString(),
    };
  }
  store.event(
    taskId,
    attemptId,
    'task.control_resumed',
    {
      requestId: randomUUID(),
      turnNo: boundary.turnNo,
      mode: resumeMode,
      directiveId: directive?.directiveId ?? null,
      queuedForSlot: false,
      sessionRef: worker.sessionRef ?? null,
    },
    { runId },
  );
  if (!deliverTurnBoundaryDecision(store, worker, {
    requestId: boundary.requestId,
    action: directive ? 'followup' : 'continue',
    directive,
    isQuotaParked,
  })) {
    const err = new Error('原执行进程连接已断开，补充要求未送达，任务已标记为中断待核查。');
    err.code = 'TASK_CONTROL_DELIVERY_FAILED';
    throw err;
  }
  return {
    ok: true,
    mode: resumeMode,
    directiveId: directive?.directiveId ?? null,
    queuedForSlot: false,
    status: 'delivering',
    controlState: getTaskControlState(store, { conversationId, runId, taskId }),
  };
}

/**
 * Authoritative main-process handler for queuing a turn-boundary supplemental instruction
 * to one exact live `/orchestration` ACP sub-agent worker.
 */
export function queueTaskFollowup(store, {
  conversationId,
  runId,
  taskId,
  attemptId,
  expectedVersion,
  clientRequestId = null,
  text,
  maxConcurrency = undefined,
} = {}) {
  const validatedText = validateTaskFollowupText(text);
  const target = validateMutationControlTarget(store, {
    conversationId,
    runId,
    taskId,
    attemptId,
    expectedVersion,
    clientRequestId,
  });
  if (target.deduplicatedResult) return target.deduplicatedResult;

  const { worker } = target;
  if ((worker.followupRounds || 0) >= MAX_TASK_FOLLOWUP_ROUNDS) {
    const err = new Error(`单次任务补充轮次已达上限（${MAX_TASK_FOLLOWUP_ROUNDS}），请等待当前轮结束或返回主会话发起新轮次。`);
    err.code = 'TASK_CONTROL_ROUND_LIMIT';
    throw err;
  }
  if (worker.queuedForControlSlot) {
    const err = new Error('该任务已请求继续并正在等待并发空位，请稍候。');
    err.code = 'TASK_CONTROL_RESUME_PENDING';
    throw err;
  }
  if (worker.quotaWait) {
    const err = new Error('当前任务正在等待 Codex 额度恢复，请先暂停或等待自动续跑后再补充要求。');
    err.code = 'TASK_CONTROL_QUOTA_WAITING';
    throw err;
  }
  if (worker.queuedFollowup) {
    const err = new Error('已有一条补充要求待本轮结束后送达，请等待其送达后再继续补充。');
    err.code = 'TASK_CONTROL_FOLLOWUP_ALREADY_QUEUED';
    throw err;
  }

  const nowIso = new Date().toISOString();
  const directive = {
    directiveId: randomUUID(),
    text: validatedText.rawText,
    safeText: validatedText.safeText,
    preview: validatedText.preview,
    status: 'queued',
    createdAt: nowIso,
    turnNo: worker.turnNo || 1,
  };
  worker.queuedFollowup = directive;
  worker.lastReceipt = {
    directiveId: directive.directiveId,
    status: 'queued',
    textPreview: directive.preview,
    turnNo: directive.turnNo,
    reason: null,
    updatedAt: nowIso,
  };

  store.event(
    target.taskId,
    worker.attempt,
    'task.control_followup_queued',
    {
      directiveId: directive.directiveId,
      text: directive.safeText,
      deliveryMode: 'turn_boundary',
      turnNo: directive.turnNo,
      status: 'queued',
      sessionRef: worker.sessionRef ?? null,
    },
    { runId: target.runId },
  );

  // If the worker is already cooperatively paused at a turn boundary, sending a follow-up
  // immediately resumes it along the exact same ACP session with this instruction.
  if (worker.pausedAtBoundary) {
    const resumed = resumeParkedWorker(store, {
      worker,
      conversationId: target.conversationId,
      runId: target.runId,
      taskId: target.taskId,
      attemptId: worker.attempt,
      maxConcurrency,
    });
    const out = {
      ok: true,
      deduplicated: false,
      directiveId: directive.directiveId,
      status: resumed.status,
      deliveryMode: 'turn_boundary',
      queuedForSlot: resumed.queuedForSlot,
      controlState: resumed.controlState,
    };
    recordWorkerIdempotentResult(worker, clientRequestId, out);
    return out;
  }

  const out = {
    ok: true,
    deduplicated: false,
    directiveId: directive.directiveId,
    status: 'queued',
    deliveryMode: 'turn_boundary',
    queuedForSlot: false,
    controlState: getTaskControlState(store, {
      conversationId: target.conversationId,
      runId: target.runId,
      taskId: target.taskId,
    }),
  };
  recordWorkerIdempotentResult(worker, clientRequestId, out);
  return out;
}

/**
 * Authoritative main-process handler for requesting a cooperative turn-boundary pause
 * on one exact live `/orchestration` ACP sub-agent worker.
 */
export function requestTaskPause(store, {
  conversationId,
  runId,
  taskId,
  attemptId,
  expectedVersion,
  clientRequestId = null,
} = {}) {
  const target = validateMutationControlTarget(store, {
    conversationId,
    runId,
    taskId,
    attemptId,
    expectedVersion,
    clientRequestId,
  });
  if (target.deduplicatedResult) return target.deduplicatedResult;

  const { worker } = target;
  if (worker.pausedAtBoundary) {
    const err = new Error('当前任务已在轮次边界暂停，无需重复暂停。');
    err.code = 'TASK_CONTROL_ALREADY_PAUSED';
    throw err;
  }
  if (worker.pauseRequested) {
    const err = new Error('已请求暂停，将在当前回复结束后暂停。');
    err.code = 'TASK_CONTROL_PAUSE_ALREADY_REQUESTED';
    throw err;
  }
  if (worker.queuedForControlSlot) {
    const err = new Error('当前任务正在等待并发空位继续，无法暂停。');
    err.code = 'TASK_CONTROL_RESUME_PENDING';
    throw err;
  }

  const requestId = randomUUID();
  if (worker.quotaWait && ['waiting', 'waiting_slot'].includes(worker.quotaWait.status)) {
    convertQuotaWaitToManualPause(store, worker, { pauseRequestId: requestId });
    const out = {
      ok: true,
      deduplicated: false,
      requestId,
      pauseState: 'paused',
      controlState: getTaskControlState(store, {
        conversationId: target.conversationId,
        runId: target.runId,
        taskId: target.taskId,
      }),
    };
    recordWorkerIdempotentResult(worker, clientRequestId, out);
    return out;
  }

  worker.pauseRequested = true;
  worker.pauseRequestId = requestId;
  store.event(
    target.taskId,
    worker.attempt,
    'task.control_pause_requested',
    {
      requestId,
      turnNo: worker.turnNo || 1,
      status: 'pause_requested',
      sessionRef: worker.sessionRef ?? null,
    },
    { runId: target.runId },
  );

  const out = {
    ok: true,
    deduplicated: false,
    requestId,
    pauseState: 'pause_requested',
    controlState: getTaskControlState(store, {
      conversationId: target.conversationId,
      runId: target.runId,
      taskId: target.taskId,
    }),
  };
  recordWorkerIdempotentResult(worker, clientRequestId, out);
  return out;
}

/**
 * Authoritative main-process handler for resuming a paused task (or cancelling a pending pause request).
 * Resuming without new input finishes cleanly with zero extra paid prompt; resuming with new input
 * enforces the global concurrency slot cap and continues on the exact same ACP session.
 */
export function resumePausedTask(store, {
  conversationId,
  runId,
  taskId,
  attemptId,
  expectedVersion,
  clientRequestId = null,
  text = null,
  maxConcurrency = undefined,
} = {}) {
  const hasOptionalText = typeof text === 'string' && text.trim().length > 0;
  const validatedText = hasOptionalText ? validateTaskFollowupText(text) : null;

  const target = validateMutationControlTarget(store, {
    conversationId,
    runId,
    taskId,
    attemptId,
    expectedVersion,
    clientRequestId,
  });
  if (target.deduplicatedResult) return target.deduplicatedResult;

  const { worker } = target;
  if (worker.queuedForControlSlot) {
    const err = new Error('已请求继续并正在等待并发空位，请勿重复提交。');
    err.code = 'TASK_CONTROL_RESUME_PENDING';
    throw err;
  }

  // Case 1: User cancels a pause request before the turn boundary was reached.
  if (worker.pauseRequested && !worker.pausedAtBoundary) {
    worker.pauseRequested = false;
    worker.pauseRequestId = null;
    store.event(
      target.taskId,
      worker.attempt,
      'task.control_resumed',
      {
        requestId: randomUUID(),
        turnNo: worker.turnNo || 1,
        mode: 'cancel_pause_request',
        directiveId: null,
        queuedForSlot: false,
        sessionRef: worker.sessionRef ?? null,
      },
      { runId: target.runId },
    );
    const out = {
      ok: true,
      deduplicated: false,
      mode: 'cancel_pause_request',
      queuedForSlot: false,
      controlState: getTaskControlState(store, {
        conversationId: target.conversationId,
        runId: target.runId,
        taskId: target.taskId,
      }),
    };
    recordWorkerIdempotentResult(worker, clientRequestId, out);
    return out;
  }

  if (!worker.pausedAtBoundary) {
    const err = new Error('当前任务未处于暂停状态。');
    err.code = 'TASK_CONTROL_NOT_PAUSED';
    throw err;
  }

  if (validatedText) {
    if ((worker.followupRounds || 0) >= MAX_TASK_FOLLOWUP_ROUNDS) {
      const err = new Error(`单次任务补充轮次已达上限（${MAX_TASK_FOLLOWUP_ROUNDS}）。`);
      err.code = 'TASK_CONTROL_ROUND_LIMIT';
      throw err;
    }
    if (worker.queuedFollowup) {
      const err = new Error('已有一条补充要求待送达，请直接继续执行以送达该补充要求。');
      err.code = 'TASK_CONTROL_FOLLOWUP_ALREADY_QUEUED';
      throw err;
    }
    const nowIso = new Date().toISOString();
    const directive = {
      directiveId: randomUUID(),
      text: validatedText.rawText,
      safeText: validatedText.safeText,
      preview: validatedText.preview,
      status: 'queued',
      createdAt: nowIso,
      turnNo: worker.turnNo || 1,
    };
    worker.queuedFollowup = directive;
    worker.lastReceipt = {
      directiveId: directive.directiveId,
      status: 'queued',
      textPreview: directive.preview,
      turnNo: directive.turnNo,
      reason: null,
      updatedAt: nowIso,
    };
    store.event(
      target.taskId,
      worker.attempt,
      'task.control_followup_queued',
      {
        directiveId: directive.directiveId,
        text: directive.safeText,
        deliveryMode: 'turn_boundary',
        turnNo: directive.turnNo,
        status: 'queued',
        sessionRef: worker.sessionRef ?? null,
      },
      { runId: target.runId },
    );
  }

  const resumed = resumeParkedWorker(store, {
    worker,
    conversationId: target.conversationId,
    runId: target.runId,
    taskId: target.taskId,
    attemptId: worker.attempt,
    maxConcurrency,
  });
  const out = {
    ...resumed,
    deduplicated: false,
  };
  recordWorkerIdempotentResult(worker, clientRequestId, out);
  return out;
}

export function resolvePermissionApproval(store, approval) {
  const bridge = pendingPermissionApprovals.get(approval.id);
  if (!bridge) return { forwarded: false };
  pendingPermissionApprovals.delete(approval.id);

  const worker = workers.get(bridge.taskId);
  if (!worker) return { forwarded: false };

  if (approval.decision === 'approved' && approval.grantSession && bridge.scopeKey && bridge.toolKey) {
    sessionPermissionGrants.grant(bridge.scopeKey, bridge.toolKey);
  }

  try {
    const currentTask = store.get(bridge.taskId);
    if (currentTask.state === 'WAITING_APPROVAL') {
      store.transitionTask(bridge.taskId, 'RUNNING', { attemptId: worker.attempt });
    }
  } catch {}
  worker.resumeTimer?.();

  const rawDecision = approval.rawDecision || (approval.decision === 'approved' ? 'accept' : 'cancel');
  const optionId = approval.decision === 'approved'
    ? (approval.grantSession ? (bridge.allowAlwaysOptionId || bridge.allowOptionId) : bridge.allowOptionId)
    : (rawDecision === 'decline' ? bridge.rejectOptionId : null);

  try {
    worker.child.send({
      type: 'permission_response',
      requestId: bridge.requestId,
      decision: approval.decision,
      rawDecision,
      toolKey: bridge.toolKey || null,
      optionId,
    });
    return { forwarded: true, grantSession: Boolean(approval.grantSession), toolKey: bridge.toolKey || null };
  } catch {
    return { forwarded: false };
  }
}

function clearPendingPermissionsForTask(store, taskId) {
  for (const [approvalId, bridge] of pendingPermissionApprovals.entries()) {
    if (bridge.taskId !== taskId) continue;
    pendingPermissionApprovals.delete(approvalId);
    const worker = workers.get(taskId);
    if (worker) {
      try {
        worker.child.send({
          type: 'permission_response',
          requestId: bridge.requestId,
          decision: 'rejected',
          optionId: bridge.rejectOptionId,
        });
      } catch {}
    }
  }
  try {
    store?.cancelPendingApprovalsForTask?.(taskId);
  } catch {}
}

export function cancel(store, id, options = {}) {
  const graceMs = options.graceMs ?? 5000;
  const worker = workers.get(id);
  if (!worker) {
    const task = store.get(id);
    if (task.state === 'WAITING_USER_INPUT') {
      clearPendingPermissionsForTask(store, id);
      clearPendingQuestionsForTask(store, id, 'cancelled', '任务已取消，待答复提问已关闭。');
      if (task.attemptId) {
        store.complete(id, task.attemptId, 'CANCELLED', '任务已取消。');
      } else {
        store.transitionTask(id, 'CANCELLED');
      }
      return { accepted: true, state: 'CANCELLED' };
    }
    if (['CREATED', 'BLOCKED', 'READY', 'WAITING_APPROVAL'].includes(task.state)) {
      clearPendingPermissionsForTask(store, id);
      store.transitionTask(id, 'CANCELLED');
      return { accepted: true, state: 'CANCELLED' };
    }
    throw new Error('No active worker');
  }
  if (worker.stopping) return { accepted: true, state: 'CANCEL_REQUESTED' };
  clearPendingPermissionsForTask(store, id);
  queuedControlResumes.delete(id);
  clearWorkerQuotaWaitState(store, worker, {
    outcome: 'cancelled',
    reason: '任务已取消，已停止 Codex 额度等待。',
    clearWaitingReason: true,
  });
  worker.pauseRequested = false;
  worker.pauseRequestId = null;
  worker.pausedAtBoundary = null;
  worker.queuedForControlSlot = false;
  failPendingFollowup(store, worker, '任务已取消，补充要求未送达。');
  if (worker.waitingUserQuestion || worker.queuedForSlot || worker.activeQuestionId) {
    clearPendingQuestionsForTask(store, id, 'cancelled', '任务已取消，待答复提问已关闭。');
    worker.waitingUserQuestion = false;
    worker.queuedForSlot = false;
    worker.activeQuestionId = null;
  }
  store.markCancelRequested(id, worker.attempt);
  worker.stopping = true;
  try {
    worker.child.send({ type: 'cancel' });
  } catch {}
  worker.grace = setTimeout(() => {
    worker.forceKilled = true;
    try { process.kill(-worker.child.pid, 'SIGKILL'); } catch {}
  }, graceMs);
  return { accepted: true, state: 'CANCEL_REQUESTED' };
}

export function cancelRun(store, runId, options = {}) {
  const pendingCancelled = store.cancelPendingTasksForRun(runId);
  const runTasks = store.tasks(runId);
  const activeCancels = [];
  for (const task of runTasks) {
    if (workers.has(task.taskId)) {
      cancel(store, task.taskId, options);
      activeCancels.push(task.taskId);
    } else if (['RUNNING', 'WAITING_AGENT', 'WAITING_USER_INPUT'].includes(task.state)) {
      if (task.state === 'WAITING_USER_INPUT') {
        clearPendingQuestionsForTask(store, task.taskId, 'cancelled', '协作运行已取消，待答复提问已关闭。');
      }
      if (task.attemptId) {
        store.complete(task.taskId, task.attemptId, 'INTERRUPTED', '未确认子进程停止，已标记为中断待核查。');
      } else {
        store.transitionTask(task.taskId, 'INTERRUPTED', { waitingReason: null });
      }
    }
  }
  store.setRunStatus(runId, activeCancels.length ? 'CANCELLING' : 'CANCELLED');
  return { accepted: true, cancelledPending: pendingCancelled, cancellingActive: activeCancels };
}

export async function dispatch(store, id, options = {}) {
  const task = store.get(id);
  const allAgents = options.agents ?? await listAgents();
  const profile = allAgents.find(a => a.id === task.agentId && a.canExecute);
  if (!profile) {
    const err = new Error(`Executor unavailable for agent: ${task.agentId}`);
    err.code = 'EXECUTOR_UNAVAILABLE';
    throw err;
  }

  if (options.idempotencyKey) {
    const existing = store.db.prepare('SELECT id, task FROM sa_attempts WHERE idempotency_key=?').get(options.idempotencyKey);
    if (existing) {
      if (existing.task !== id) throw new Error('Idempotency key belongs to another task');
      return { attemptId: existing.id, deduplicated: true };
    }
  }

  const complianceLease = await defaultAcpComplianceGuard.acquire(profile.id, { operation: 'worker' });
  let startInfo;
  try {
    startInfo = store.startAttempt(id, {
      idempotencyKey: options.idempotencyKey ?? null,
      expectedVersion: options.expectedVersion ?? null,
      maxConcurrency: options.maxConcurrency ?? store.policy.maxConcurrency,
    });
  } catch (startErr) {
    complianceLease.release({ ok: true, skipped: true });
    throw startErr;
  }
  if (startInfo.deduplicated) {
    complianceLease.release({ ok: true, skipped: true });
    return { attemptId: startInfo.attemptId, deduplicated: true };
  }
  const attempt = startInfo.attemptId;

  const context = {
    ...store.buildContextPackage(task),
    compliancePolicy: ACP_COMPLIANCE_SYSTEM_NOTICE,
  };
  const runRow = store.db.prepare('SELECT project_root, conversation, workflow_mode FROM sa_runs WHERE id=?').get(task.runId);
  const projectRoot = options.projectRoot ?? runRow?.project_root ?? null;
  const isOrchestrationTask = runRow?.workflow_mode === WORKFLOW_MODE_ORCHESTRATION && task.kind !== 'merge';
  if (isOrchestrationTask) {
    context.constraints = [
      ...(context.constraints || []),
      ORCHESTRATION_TASK_QUESTION_INSTRUCTION,
      ...(task.kind === 'review' ? [ORCHESTRATION_REVIEW_VERDICT_INSTRUCTION] : []),
    ];
  }

  // Role personalisation (P2): per-role model / ACP config overrides and role Skills, taken from the
  // snapshot frozen at task creation so later role edits don't change already-planned work.
  const { profile: launchProfile, applied: roleOverrides } = applyRoleOverrides(profile, task.roleSnapshot);
  const roleSkills = await loadRoleSkillInstructions(
    task.roleSnapshot,
    typeof options.loadSkill === 'function'
      ? skillId => options.loadSkill(skillId, projectRoot)
      : skillId => loadSkillBody(skillId, projectRoot),
    context.instructions,
  );
  if (roleSkills.instructions.length) {
    context.instructions = [...(context.instructions || []), ...roleSkills.instructions];
  }
  if (roleOverrides || roleSkills.loaded.length || roleSkills.missing.length) {
    logger.info('executor', 'Applied role personalisation', {
      taskId: id,
      roleId: task.roleSnapshot?.id,
      model: roleOverrides?.model ?? null,
      configKeys: Object.keys(roleOverrides?.agentConfig || {}),
      skills: roleSkills.loaded,
      missingSkills: roleSkills.missing,
    });
  }
  const convModes = runRow?.conversation
    ? store.getConversationModes(runRow.conversation)
    : { runtimeMode: null, interactionMode: null, autopilotMode: null };
  const resolvedInteractionMode = normalizeInteractionMode(
    options.interactionMode ?? convModes.interactionMode ?? store.policy?.defaultInteractionMode,
    DEFAULT_INTERACTION_MODE,
  );
  const effectiveAutopilot = isOrchestrationTask
    ? false
    : resolveAutopilotEnabled({
        explicit: options.autopilotMode,
        conversationModes: convModes,
        policy: store.policy,
      });
  const resolvedRuntimeMode = (options.autoApprovePermissions === true || (effectiveAutopilot && resolvedInteractionMode !== 'plan'))
    ? 'full-access'
    : normalizeRuntimeMode(
        options.runtimeMode ?? convModes.runtimeMode ?? store.policy?.defaultRuntimeMode,
        DEFAULT_RUNTIME_MODE,
      );
  const scopeKey = runRow?.conversation || task.runId;
  const isWriteMode = task.mode === 'workspace-write' && Boolean(projectRoot) && resolvedInteractionMode !== 'plan';
  const effectiveMode = isWriteMode ? 'workspace-write' : 'read-only';

  let cwd;
  let tempDir = null;
  let workspaceRecord = null;
  const isVerifierWorkspace = options.isVerifierWorkspace === true && Boolean(options.verifyWorktree?.rootPath);
  try {
    if (isVerifierWorkspace) {
      cwd = options.verifyWorktree.rootPath;
      workspaceRecord = store.recordWorkspace({
        runId: task.runId,
        taskId: id,
        projectRoot: options.verifyWorktree.projectRoot || projectRoot || cwd,
        rootPath: cwd,
        branch: null,
        baseCommit: options.verifyWorktree.baseCommit ?? null,
        headCommit: options.verifyWorktree.headCommit ?? null,
        status: 'VERIFICATION',
      });
    } else if (isWriteMode) {
      let resolvedBaseCommit = options.baseCommit ?? task.baseCommit ?? null;
      if (!resolvedBaseCommit && Array.isArray(task.dependsOn) && task.dependsOn.length > 0) {
        const upstream = await resolveUpstreamWorktreeBase(store, task, {
          projectRoot,
          worktreeBaseDir: options.worktreeBaseDir,
        });
        if (upstream.baseCommit) {
          resolvedBaseCommit = upstream.baseCommit;
        }
        if (upstream.conflictNote) {
          context.instructions = [...(context.instructions || []), upstream.conflictNote];
        }
      }
      const wt = await createTaskWorktree({
        projectRoot,
        runId: task.runId,
        planKey: task.planKey || task.id,
        baseCommit: resolvedBaseCommit,
        worktreeBaseDir: options.worktreeBaseDir,
      });
      cwd = wt.rootPath;
      workspaceRecord = store.recordWorkspace({
        runId: task.runId,
        taskId: id,
        projectRoot: wt.projectRoot,
        rootPath: wt.rootPath,
        branch: wt.branch,
        baseCommit: wt.baseCommit,
        headCommit: wt.headCommit,
        status: 'ACTIVE',
      });
    } else {
      tempDir = await mkdtemp(path.join(tmpdir(), 'super-agent-task-'));
      cwd = tempDir;
    }

    const baseEnv = defaultProviderRegistry.buildLaunchEnv(profile, { mode: effectiveMode, cwd });
    baseEnv.ELECTRON_RUN_AS_NODE = '1';
    baseEnv.SUPER_AGENT_TASK_ID = id;
    baseEnv.SUPER_AGENT_MODE = effectiveMode;

    const workerScript = resolveUnpackedPath(fileURLToPath(new URL('./worker.mjs', import.meta.url)));
    logger.info('executor', 'Dispatching ACP worker', {
      runId: task.runId,
      taskId: id,
      attemptId: attempt,
      agentId: profile.id,
      mode: effectiveMode,
    });
    const child = fork(workerScript, {
      cwd,
      detached: true,
      execArgv: [],
      env: baseEnv,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });

    const hasApiKeyEnv = Boolean(
      (typeof profile.environment?.OPENAI_API_KEY === 'string' && profile.environment.OPENAI_API_KEY.trim())
      || (typeof profile.environment?.CODEX_API_KEY === 'string' && profile.environment.CODEX_API_KEY.trim())
      || (typeof launchProfile.environment?.OPENAI_API_KEY === 'string' && launchProfile.environment.OPENAI_API_KEY.trim())
      || (typeof launchProfile.environment?.CODEX_API_KEY === 'string' && launchProfile.environment.CODEX_API_KEY.trim()),
    );
    const workerProfile = {
      id: profile.id,
      name: profile.name,
      driverKind: launchProfile.driverKind ?? profile.driverKind ?? null,
      authType: launchProfile.authType ?? profile.authType ?? null,
      authMode: hasApiKeyEnv ? 'api_key' : (launchProfile.authMode ?? profile.authMode ?? null),
      accountType: launchProfile.accountType ?? profile.accountType ?? null,
      authMethod: launchProfile.authMethod ?? profile.authMethod ?? null,
      billingMode: launchProfile.billingMode ?? profile.billingMode ?? null,
      command: profile.command,
      args: profile.args,
      selectedModel: launchProfile.selectedModel || null,
      selectedConfig: launchProfile.selectedConfig || {},
    };
    const allowQuotaWait = Boolean(
      isOrchestrationTask
      && isVerifiableCodexAcpProfile(profile)
      && isVerifiableCodexAcpProfile(launchProfile)
      && isVerifiableCodexAcpProfile(workerProfile),
    );
    const effMaxConcurrency = options.maxConcurrency ?? store.policy?.maxConcurrency;

    const startedAtMs = Date.now();
    const worker = {
      child,
      attempt,
      taskId: id,
      runId: task.runId,
      conversationId: runRow?.conversation ?? null,
      allowTaskControl: isOrchestrationTask,
      allowQuotaWait,
      maxConcurrency: effMaxConcurrency,
      sessionRef: null,
      turnNo: 1,
      followupRounds: 0,
      pauseRequested: false,
      pauseRequestId: null,
      pausedAtBoundary: null,
      queuedForControlSlot: false,
      queuedFollowup: null,
      quotaWait: null,
      queuedForQuotaSlot: false,
      lastReceipt: null,
      handledClientRequestIds: new Map(),
      stopping: false,
      forceKilled: false,
      waitingUserQuestion: false,
      queuedForSlot: false,
      activeQuestionId: null,
      startedAtMs,
      lastActivityAt: startedAtMs,
      donePromise: null,
    };
    workers.set(id, worker);

    let reply;
    let timedOut = false;
    let timeoutKind = null;
    const idleTimeoutMs = options.timeoutMs ?? 300000;
    const maxTotalMs = options.maxTotalMs ?? Math.max(idleTimeoutMs * 6, 30 * 60 * 1000);
    let remainingTotalMs = maxTotalMs;
    let totalStartedAt = null;
    let idleTimer = null;
    let totalTimer = null;
    let pausedForApproval = false;

    const clearTimers = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
    };

    const triggerTimeout = kind => {
      if (worker.stopping || timedOut) return;
      timedOut = true;
      timeoutKind = kind;
      clearTimers();
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    };

    const resetIdleTimer = () => {
      worker.lastActivityAt = Date.now();
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (pausedForApproval || worker.stopping || timedOut || !(idleTimeoutMs > 0)) return;
      idleTimer = setTimeout(() => triggerTimeout('idle'), idleTimeoutMs);
    };

    const pauseTimer = () => {
      pausedForApproval = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
        if (totalStartedAt !== null) {
          remainingTotalMs = Math.max(1000, remainingTotalMs - (Date.now() - totalStartedAt));
          totalStartedAt = null;
        }
      }
    };

    const resumeTimer = () => {
      if (worker.stopping || timedOut) return;
      pausedForApproval = false;
      resetIdleTimer();
      if (!totalTimer && remainingTotalMs > 0) {
        totalStartedAt = Date.now();
        totalTimer = setTimeout(() => triggerTimeout('total'), remainingTotalMs);
      }
    };

    worker.pauseTimer = pauseTimer;
    worker.resumeTimer = resumeTimer;
    resumeTimer();

    child.on('message', message => {
      if (!message || typeof message !== 'object') return;
      if (['session', 'activity', 'tool', 'heartbeat', 'permission_auto_approved', 'permission_denied', 'followup_ack', 'quota_resumed_ack'].includes(message.type)) {
        resetIdleTimer();
      }
      try {
        if (message.session) {
          worker.sessionRef = message.session;
          store.db.prepare('UPDATE sa_attempts SET session=? WHERE id=?').run(message.session, attempt);
        }
        if (message.type === 'session') {
          store.event(id, attempt, 'session.opened', { sessionRef: message.session });
        } else if (message.type === 'heartbeat') {
          // Heartbeat keepalive only — idle timer already reset above.
        } else if (message.type === 'activity') {
          store.event(id, attempt, 'message.delta', { text: redactText(message.text) });
        } else if (message.type === 'tool') {
          store.event(id, attempt, message.phase === 'started' ? 'tool.started' : 'tool.finished', {
            toolName: message.toolName,
            toolCallId: message.toolCallId ?? null,
            kind: message.kind ?? null,
            locations: Array.isArray(message.locations) ? message.locations : [],
            phase: message.phase,
          });
        } else if (message.type === 'permission_auto_approved') {
          store.event(id, attempt, 'permission.auto_approved', {
            optionId: message.optionId ?? null,
            toolName: message.summary || message.toolCall?.title || message.toolCall?.toolName || message.toolCall?.kind || null,
            category: message.category ?? null,
            toolKey: message.toolKey ?? null,
            reason: message.reason ?? null,
          });
        } else if (message.type === 'permission_denied') {
          store.event(id, attempt, 'permission.denied', {
            toolName: message.summary || message.toolCall?.title || message.toolCall?.toolName || message.toolCall?.kind || null,
            category: message.category ?? null,
            toolKey: message.toolKey ?? null,
            reason: message.reason ?? null,
          });
        } else if (message.type === 'permission_request') {
          // Bidirectional ACP Permission Bridge (T3 Code pattern):
          // Pause task in WAITING_APPROVAL, create signed sa_approvals card, await user decision.
          const opts = Array.isArray(message.options) ? message.options : [];
          const allowOptionId = selectPermissionOptionId(opts, 'accept');
          const allowAlwaysOptionId = selectPermissionOptionId(opts, 'acceptForSession');
          const rejectOptionId = selectPermissionOptionId(opts, 'decline');
          const toolTitle = message.summary || message.toolCall?.title || message.toolCall?.toolName || message.toolCall?.kind || '外部 Agent 操作';

          try {
            worker.pauseTimer?.();
            store.transitionTask(id, 'WAITING_APPROVAL', {
              attemptId: attempt,
              waitingReason: `等待审批：${toolTitle}`,
            });
            const approval = store.createApproval({
              runId: task.runId,
              taskId: id,
              attemptId: attempt,
              kind: 'acp_permission',
              title: `${profile.name} 请求权限：${toolTitle}`,
              description: `${message.reason ? `${message.reason}\n` : ''}任务 [${task.planKey || task.id}] · 参数：${JSON.stringify(message.toolCall ?? {}).slice(0, 600)}`,
              payload: {
                taskId: id,
                requestId: message.requestId,
                toolCall: message.toolCall ?? {},
                allowOptionId,
                allowAlwaysOptionId,
                category: message.category ?? 'other',
                toolKey: message.toolKey ?? null,
                summary: toolTitle,
                hardRedline: Boolean(message.hardRedline),
                reason: message.reason ?? null,
              },
            });
            pendingPermissionApprovals.set(approval.id, {
              taskId: id,
              requestId: message.requestId,
              scopeKey,
              toolKey: message.toolKey ?? null,
              allowOptionId,
              allowAlwaysOptionId,
              rejectOptionId,
            });
          } catch {
            worker.resumeTimer?.();
            try {
              child.send({ type: 'permission_response', requestId: message.requestId, decision: 'rejected' });
            } catch {}
          }
        } else if (message.type === 'user_question') {
          const reqId = typeof message.requestId === 'string' ? message.requestId.trim() : '';
          const qText = typeof message.question === 'string' ? message.question.trim() : '';
          const liveRun = store.db.prepare('SELECT workflow_mode, status, conversation FROM sa_runs WHERE id=?').get(task.runId);
          const validSource = Boolean(
            isOrchestrationTask &&
            workers.get(id) === worker &&
            !worker.stopping &&
            !timedOut &&
            reqId &&
            qText &&
            liveRun?.workflow_mode === WORKFLOW_MODE_ORCHESTRATION &&
            !['CANCELLED', 'CANCELLING', 'COMPLETED', 'APPROVAL_REJECTED'].includes(liveRun.status),
          );
          if (!validSource) {
            logger.warn('executor', 'Rejected task user_question from non-orchestration or invalid source', {
              runId: task.runId,
              taskId: id,
              workflowMode: liveRun?.workflow_mode ?? null,
            });
            try {
              child.send({
                type: 'user_question_rejected',
                requestId: reqId || message.requestId,
                reason: '仅原生 /orchestration 协作模式下的活动子任务允许向用户提问。',
              });
            } catch {}
            return;
          }
          try {
            worker.pauseTimer?.();
            worker.waitingUserQuestion = true;
            const createdQ = store.createTaskQuestion({
              runId: task.runId,
              taskId: id,
              attemptId: attempt,
              requestId: reqId,
              sessionRef: message.session ?? null,
              question: qText,
              context: message.context ?? null,
              placeholder: message.placeholder ?? null,
            });
            worker.activeQuestionId = createdQ.id;
            pendingTaskQuestions.set(createdQ.id, {
              questionId: createdQ.id,
              taskId: id,
              runId: task.runId,
              conversationId: createdQ.conversationId,
              attemptId: attempt,
              requestId: reqId,
            });
            // Releasing a running slot may allow an already-answered waiting task to resume.
            queueMicrotask(() => {
              try { drainQueuedAnsweredResumes(store); } catch {}
            });
          } catch (qErr) {
            worker.waitingUserQuestion = false;
            worker.activeQuestionId = null;
            worker.resumeTimer?.();
            try {
              child.send({
                type: 'user_question_rejected',
                requestId: reqId,
                reason: qErr?.message || '持久化任务提问失败',
              });
            } catch {}
          }
        } else if (message.type === 'turn_boundary') {
          const reqId = typeof message.requestId === 'string' ? message.requestId.trim() : '';
          const boundaryTurnNo = Number(message.turnNo) || worker.turnNo || 1;
          worker.turnNo = boundaryTurnNo;
          if (!reqId) return;
          if (worker.stopping || timedOut) {
            deliverTurnBoundaryDecision(store, worker, { requestId: reqId, action: 'cancel' });
            return;
          }
          if (worker.pauseRequested) {
            const pReqId = worker.pauseRequestId || reqId;
            worker.pauseRequested = false;
            worker.pauseRequestId = null;
            worker.pausedAtBoundary = {
              requestId: reqId,
              turnNo: boundaryTurnNo,
              session: message.session ?? worker.sessionRef ?? null,
            };
            worker.pauseTimer?.();
            const pausedRes = store.pauseAttempt({
              taskId: id,
              attemptId: attempt,
              waitingReason: '已在轮次边界暂停，等待继续执行',
            });
            if (pausedRes?.paused) {
              store.event(
                id,
                attempt,
                'task.control_paused',
                {
                  requestId: pReqId,
                  turnNo: boundaryTurnNo,
                  status: 'paused',
                  sessionRef: message.session ?? worker.sessionRef ?? null,
                },
                { runId: task.runId },
              );
              // Releasing a running concurrency slot may unblock another waiting task.
              queueMicrotask(() => {
                try { drainQueuedAnsweredResumes(store); } catch {}
              });
            } else {
              worker.pausedAtBoundary = null;
              worker.resumeTimer?.();
              deliverTurnBoundaryDecision(store, worker, { requestId: reqId, action: 'finish' });
            }
            return;
          }
          if (worker.queuedFollowup && worker.queuedFollowup.status === 'queued') {
            const directive = worker.queuedFollowup;
            directive.status = 'delivering';
            worker.lastReceipt = {
              directiveId: directive.directiveId,
              status: 'delivering',
              textPreview: directive.preview,
              turnNo: boundaryTurnNo,
              reason: null,
              updatedAt: new Date().toISOString(),
            };
            deliverTurnBoundaryDecision(store, worker, {
              requestId: reqId,
              action: 'followup',
              directive,
            });
            return;
          }
          deliverTurnBoundaryDecision(store, worker, { requestId: reqId, action: 'finish' });
        } else if (message.type === 'followup_ack') {
          const dirId = typeof message.directiveId === 'string' ? message.directiveId : '';
          const nextTurnNo = Number(message.turnNo) || ((worker.turnNo || 1) + 1);
          const evidence = typeof message.evidence === 'string' && message.evidence.trim()
            ? message.evidence.trim()
            : 'first_chunk';
          worker.turnNo = nextTurnNo;
          worker.followupRounds = (worker.followupRounds || 0) + 1;
          const qf = worker.queuedFollowup && (!dirId || worker.queuedFollowup.directiveId === dirId)
            ? worker.queuedFollowup
            : null;
          if (qf) {
            worker.queuedFollowup = null;
            const nowIso = new Date().toISOString();
            worker.lastReceipt = {
              directiveId: qf.directiveId,
              status: 'delivered',
              evidence,
              textPreview: qf.preview,
              turnNo: nextTurnNo,
              reason: null,
              updatedAt: nowIso,
            };
            store.event(
              id,
              attempt,
              'task.control_followup_delivered',
              {
                directiveId: qf.directiveId,
                text: qf.safeText,
                turnNo: nextTurnNo,
                status: 'delivered',
                evidence,
                sessionRef: message.session ?? worker.sessionRef ?? null,
              },
              { runId: task.runId },
            );
          }
        } else if (message.type === 'followup_rejected') {
          failPendingFollowup(store, worker, message.reason || '补充要求未送达。', { unconfirmed: false });
        } else if (message.type === 'quota_resumed_ack') {
          const evidence = typeof message.evidence === 'string' && message.evidence.trim()
            ? message.evidence.trim()
            : 'first_chunk';
          const nextTurnNo = Number(message.turnNo) || ((worker.turnNo || 1) + 1);
          worker.turnNo = nextTurnNo;
          if (worker.quotaWait) {
            clearWorkerQuotaWaitState(store, worker, {
              outcome: 'resumed',
              reason: `已沿原会话恢复继续（${evidence}）`,
              clearWaitingReason: true,
              emitEvent: true,
            });
          }
        } else if (message.type === 'quota_wait_request') {
          const reqId = typeof message.requestId === 'string' ? message.requestId.trim() : '';
          const resetAtMs = Number(message.resetAtMs);
          const qTurnNo = Number(message.turnNo) || worker.turnNo || 1;
          worker.turnNo = qTurnNo;
          const liveRun = store.db.prepare('SELECT workflow_mode, status FROM sa_runs WHERE id=?').get(task.runId);
          let liveTask = null;
          try { liveTask = store.get(id); } catch {}
          const validQuotaWait = Boolean(
            allowQuotaWait &&
            workers.get(id) === worker &&
            !worker.stopping &&
            !timedOut &&
            !worker.waitingUserQuestion &&
            !worker.pausedAtBoundary &&
            !worker.quotaWait &&
            reqId &&
            Number.isFinite(resetAtMs) &&
            liveRun?.workflow_mode === WORKFLOW_MODE_ORCHESTRATION &&
            !SETTLED_CONTROL_RUN_STATUSES.has(liveRun.status) &&
            liveTask?.state === 'RUNNING' &&
            !hasPendingApprovalsForTask(store, id),
          );
          if (!validQuotaWait) {
            deliverQuotaWaitDecision(store, worker, {
              requestId: reqId || message.requestId,
              action: 'abort',
              reason: '当前任务状态不满足 Codex 额度自动等待条件，已停止自动续跑，请手动核查后再决定是否继续。',
            });
            return;
          }

          worker.pauseTimer?.();

          // Respect manual pause requested before quota exhaustion arrived: never auto-resume!
          if (worker.pauseRequested) {
            const pReqId = worker.pauseRequestId || randomUUID();
            worker.pauseRequested = false;
            worker.pauseRequestId = null;
            const pausedRes = store.pauseAttempt({
              taskId: id,
              attemptId: attempt,
              waitingReason: '已手动暂停（已取消 Codex 额度恢复自动续跑），等待手动继续',
            });
            if (pausedRes?.paused) {
              worker.pausedAtBoundary = {
                requestId: reqId,
                turnNo: qTurnNo,
                session: message.session ?? worker.sessionRef ?? null,
                isQuotaParked: true,
              };
              store.event(
                id,
                attempt,
                'task.control_paused',
                {
                  requestId: pReqId,
                  turnNo: qTurnNo,
                  status: 'paused',
                  fromQuotaWait: true,
                  sessionRef: message.session ?? worker.sessionRef ?? null,
                },
                { runId: task.runId },
              );
              queueMicrotask(() => {
                try { drainQueuedAnsweredResumes(store); } catch {}
              });
            } else {
              worker.resumeTimer?.();
              deliverQuotaWaitDecision(store, worker, {
                requestId: reqId,
                action: 'abort',
                reason: '任务状态已变更，无法暂停等待。',
              });
            }
            return;
          }

          const waitState = buildQuotaWaitState(resetAtMs, 'waiting');
          const waitingReason = formatQuotaWaitingReason(resetAtMs, 'waiting');
          const pausedRes = store.pauseAttempt({
            taskId: id,
            attemptId: attempt,
            waitingReason,
          });
          if (!pausedRes?.paused || !waitState) {
            worker.resumeTimer?.();
            deliverQuotaWaitDecision(store, worker, {
              requestId: reqId,
              action: 'abort',
              reason: '无法释放并发空位以进入 Codex 额度等待，已停止自动续跑。',
            });
            return;
          }

          const abortController = new AbortController();
          worker.quotaWait = {
            requestId: reqId,
            resetAtMs,
            resetAt: waitState.resetAt,
            status: 'waiting',
            turnNo: qTurnNo,
            abortController,
          };
          worker.queuedForQuotaSlot = false;
          store.setTaskQuotaWait(id, attempt, waitState, { waitingReason });
          store.event(
            id,
            attempt,
            'task.quota_waiting',
            {
              provider: 'codex',
              resetAt: waitState.resetAt,
              status: 'waiting',
              requestId: reqId,
              turnNo: qTurnNo,
              sessionRef: message.session ?? worker.sessionRef ?? null,
            },
            { runId: task.runId },
          );
          // Releasing the global concurrency slot lets other drivers/queued tasks proceed immediately.
          queueMicrotask(() => {
            try { drainQueuedAnsweredResumes(store); } catch {}
          });

          const bufferMs = resolveWorkerQuotaWaitBufferMs(options.quotaWaitBufferMs);
          void waitForCodexReset(resetAtMs, {
            signal: abortController.signal,
            bufferMs,
            ...(typeof options.quotaWaitNowFn === 'function' ? { nowFn: options.quotaWaitNowFn } : {}),
            ...(Number.isFinite(options.quotaWaitMaxChunkMs) ? { maxChunkMs: options.quotaWaitMaxChunkMs } : {}),
          }).then(() => {
            if (
              abortController.signal.aborted ||
              workers.get(id) !== worker ||
              worker.stopping ||
              timedOut ||
              !worker.child?.connected ||
              worker.quotaWait?.requestId !== reqId
            ) {
              return;
            }
            if (worker.pauseRequested) {
              convertQuotaWaitToManualPause(store, worker);
              return;
            }
            if (worker.pausedAtBoundary || hasPendingApprovalsForTask(store, id)) {
              return;
            }
            let currentRun = null;
            let currentTask = null;
            try {
              currentRun = store.db.prepare('SELECT status FROM sa_runs WHERE id=?').get(task.runId);
              currentTask = store.get(id);
            } catch {
              return;
            }
            if (
              !currentRun ||
              SETTLED_CONTROL_RUN_STATUSES.has(currentRun.status) ||
              !currentTask ||
              currentTask.state !== 'RUNNING' ||
              currentTask.attemptState !== 'PAUSED'
            ) {
              clearWorkerQuotaWaitState(store, worker, {
                outcome: 'aborted',
                reason: '等待结束后任务状态已变化，已停止 Codex 额度自动续跑。',
                clearWaitingReason: false,
              });
              return;
            }

            const claim = store.claimSlotForPausedTask({
              taskId: id,
              attemptId: attempt,
              maxConcurrency: worker.maxConcurrency,
              forFinishOnly: false,
            });
            if (claim?.stale) {
              clearWorkerQuotaWaitState(store, worker, {
                outcome: 'stale',
                reason: '任务暂停状态已过期，已停止 Codex 额度自动续跑。',
                clearWaitingReason: false,
              });
              return;
            }
            if (!claim?.claimed) {
              worker.quotaWait.status = 'waiting_slot';
              worker.queuedForQuotaSlot = true;
              const slotState = buildQuotaWaitState(resetAtMs, 'waiting_slot');
              const slotReason = formatQuotaWaitingReason(resetAtMs, 'waiting_slot');
              store.setTaskQuotaWait(id, attempt, slotState, { waitingReason: slotReason });
              store.event(
                id,
                attempt,
                'task.quota_waiting',
                {
                  provider: 'codex',
                  resetAt: slotState.resetAt,
                  status: 'waiting_slot',
                  requestId: reqId,
                  turnNo: qTurnNo,
                  queuedForSlot: true,
                  sessionRef: worker.sessionRef ?? null,
                },
                { runId: task.runId },
              );
              ensureSlotDrainListener(store);
              queuedQuotaResumes.set(id, {
                store,
                taskId: id,
                runId: task.runId,
                attemptId: attempt,
                requestId: reqId,
                resetAtMs,
                turnNo: qTurnNo,
                maxConcurrency: worker.maxConcurrency,
              });
              // Re-check immediately in case a slot was released concurrently.
              try { drainQueuedAnsweredResumes(store); } catch {}
              return;
            }

            worker.quotaWait.status = 'resuming';
            worker.queuedForQuotaSlot = false;
            const resumingState = buildQuotaWaitState(resetAtMs, 'resuming');
            const resumingReason = formatQuotaWaitingReason(resetAtMs, 'resuming');
            store.setTaskQuotaWait(id, attempt, resumingState, { waitingReason: resumingReason });
            store.event(
              id,
              attempt,
              'task.quota_resuming',
              {
                provider: 'codex',
                resetAt: resumingState.resetAt,
                status: 'resuming',
                requestId: reqId,
                turnNo: qTurnNo,
                resumedFromSlotQueue: false,
                sessionRef: worker.sessionRef ?? null,
              },
              { runId: task.runId },
            );
            worker.resumeTimer?.();
            deliverQuotaWaitDecision(store, worker, {
              requestId: reqId,
              action: 'continue',
            });
          }).catch(waitErr => {
            if (
              abortController.signal.aborted ||
              workers.get(id) !== worker ||
              worker.stopping ||
              timedOut ||
              worker.quotaWait?.requestId !== reqId
            ) {
              return;
            }
            const errMsg = redactText(waitErr?.message || '等待 Codex 额度恢复失败，请手动核查后继续。');
            clearWorkerQuotaWaitState(store, worker, {
              outcome: 'failed',
              reason: errMsg,
              clearWaitingReason: true,
            });
            worker.resumeTimer?.();
            deliverQuotaWaitDecision(store, worker, {
              requestId: reqId,
              action: 'abort',
              reason: errMsg,
            });
          });
        } else {
          reply = message;
        }
      } catch {
        // Task/conversation may have been deleted concurrently while worker was winding down
        if (!['session', 'activity', 'tool', 'permission_request', 'permission_auto_approved', 'permission_denied', 'user_question', 'turn_boundary', 'followup_ack', 'followup_rejected', 'quota_wait_request', 'quota_resumed_ack'].includes(message.type)) {
          reply = message;
        }
      }
    });

    child.once('error', err => {
      reply = { type: 'failed', error: redactText(err.message) };
    });

    worker.donePromise = new Promise(resolve => {
      child.once('close', async code => {
        const wasWaitingUserQuestion = Boolean(worker.waitingUserQuestion || worker.activeQuestionId);
        const wasQueuedForSlot = Boolean(worker.queuedForSlot);
        const wasPausedAtBoundary = Boolean(worker.pausedAtBoundary);
        const wasQueuedForControlSlot = Boolean(worker.queuedForControlSlot);
        const wasQuotaWaiting = Boolean(worker.quotaWait && worker.quotaWait.status !== 'resuming');
        const wasQuotaResuming = Boolean(worker.quotaWait && worker.quotaWait.status === 'resuming');
        const wasUnconfirmedDelivering = Boolean(worker.queuedFollowup && worker.queuedFollowup.status === 'delivering');
        const lostQuestionId = worker.activeQuestionId || null;
        workers.delete(id);
        queuedControlResumes.delete(id);
        queuedQuotaResumes.delete(id);
        if (worker.quotaWait?.abortController && !worker.quotaWait.abortController.signal.aborted) {
          try { worker.quotaWait.abortController.abort(); } catch {}
        }
        worker.quotaWait = null;
        worker.queuedForQuotaSlot = false;
        clearPendingPermissionsForTask(store, id);
        if (worker.queuedFollowup) {
          const failReason = worker.stopping
            ? (wasUnconfirmedDelivering
              ? '任务在补充要求交接后被取消，ACP 响应未确认（不会自动重发）。'
              : '任务已取消，补充要求未送达。')
            : (timedOut
              ? (wasUnconfirmedDelivering
                ? '补充要求已发出但等待 ACP 响应超时，送达状态未确认（不会自动重发）。'
                : '任务超时中断，补充要求未送达。')
              : (wasUnconfirmedDelivering
                ? '已向原会话发出补充要求，但执行进程在收到 ACP 响应确认前断开，送达状态未确认（不会自动重发）。'
                : '执行进程已结束或断开，补充要求未送达（不会自动重发）。'));
          failPendingFollowup(store, worker, failReason, { unconfirmed: wasUnconfirmedDelivering });
        }
        worker.pauseRequested = false;
        worker.pauseRequestId = null;
        worker.pausedAtBoundary = null;
        worker.queuedForControlSlot = false;
        if (worker.stopping) {
          clearPendingQuestionsForTask(store, id, 'cancelled', '任务已取消，待答复提问已关闭。');
        } else {
          clearPendingQuestionsForTask(store, id, 'interrupted', '执行进程已退出，待答复提问已中断失效；请核查后决定是否重试。');
          if (wasQueuedForSlot && lostQuestionId) {
            try {
              store.markTaskQuestionInterrupted(
                lostQuestionId,
                '已收到答复但原执行进程在等待并发空位期间退出，任务已标记为中断待核查（不会自动重执行）。',
              );
            } catch {}
          }
        }
        worker.waitingUserQuestion = false;
        worker.queuedForSlot = false;
        worker.activeQuestionId = null;
        clearTimeout(worker.grace);
        clearTimers();
        const endedAtMs = Date.now();
        try {
          let taskExists = true;
          try {
            store.get(id);
          } catch {
            taskExists = false;
          }
          if (!taskExists) {
            resolve({ taskId: id, attemptId: attempt, state: 'CANCELLED', deleted: true, startedAtMs, endedAtMs });
            return;
          }

          if (reply?.session) {
            store.db.prepare('UPDATE sa_attempts SET session=? WHERE id=?').run(reply.session, attempt);
          }

          if (wasQuotaWaiting || wasQuotaResuming) {
            try {
              store.clearTaskQuotaWait(id, attempt, { clearWaitingReason: false });
              store.event(
                id,
                attempt,
                'task.quota_wait_cleared',
                {
                  provider: 'codex',
                  outcome: worker.stopping ? 'cancelled' : 'interrupted',
                  reason: worker.stopping
                    ? '任务已取消，已终止 Codex 额度等待。'
                    : (reply?.error || buildCodexQuotaManualError('connection_lost').message),
                  sessionRef: reply?.session ?? worker.sessionRef ?? null,
                },
                { runId: task.runId },
              );
            } catch {}
          }

          const ok = !timedOut && !worker.stopping && !wasWaitingUserQuestion && !wasPausedAtBoundary && !wasQuotaWaiting && !wasUnconfirmedDelivering && code === 0 && reply?.type === 'result' && typeof reply.text === 'string';
          let finalState;
          let finalResult;
          if (worker.stopping) {
            const confirmedCancel = !worker.forceKilled && reply?.type === 'cancelled';
            finalState = confirmedCancel ? 'CANCELLED' : 'INTERRUPTED';
            finalResult = confirmedCancel
              ? '任务已确认取消。'
              : '未收到外部 Agent 取消确认（已强制终止），状态标记为中断待核查。';
          } else if (wasUnconfirmedDelivering) {
            finalState = 'INTERRUPTED';
            finalResult = reply?.error
              ? `补充要求交接后执行进程在收到 ACP 确认前退出：${reply.error}（送达未确认，未自动重发）。`
              : '补充要求交接后执行进程在收到 ACP 确认前断开（送达未确认，未自动重发）。';
          } else if (wasQuotaWaiting || (wasQuotaResuming && reply?.type === 'process_lost')) {
            finalState = 'INTERRUPTED';
            finalResult = reply?.error || buildCodexQuotaManualError('connection_lost').message;
          } else if (wasQueuedForControlSlot || wasPausedAtBoundary) {
            finalState = 'INTERRUPTED';
            finalResult = reply?.error
              ? `执行进程在暂停期间退出：${reply.error}（已标记为中断待核查，未自动重执行）。`
              : '执行进程在暂停期间退出，已标记为中断待核查（未自动重执行）。';
          } else if (wasQueuedForSlot) {
            finalState = 'INTERRUPTED';
            finalResult = reply?.error
              ? `已收到答复但原执行进程在等待并发空位期间退出：${reply.error}（已标记为中断待核查，未自动重执行）。`
              : '已收到答复但原执行进程在等待并发空位期间退出，已标记为中断待核查（未自动重执行）。';
          } else if (wasWaitingUserQuestion) {
            finalState = 'INTERRUPTED';
            finalResult = reply?.error
              ? `执行进程在等待用户答复期间退出：${reply.error}（已标记为中断待核查，未自动重执行）。`
              : '执行进程在等待用户答复期间退出，已标记为中断待核查（未自动重执行）。';
          } else if (reply?.type === 'process_lost') {
            finalState = 'INTERRUPTED';
            finalResult = reply?.error || '执行进程意外断开，已标记为中断待核查（未自动重执行）。';
          } else if (ok) {
            finalState = 'SUCCEEDED';
            finalResult = reply.text;
          } else if (timedOut) {
            finalState = 'INTERRUPTED';
            finalResult = timeoutKind === 'total'
              ? `任务运行超过最长总时长上限（${Math.max(1, Math.round(maxTotalMs / 60000))} 分钟），状态标记为中断待核查。`
              : `任务连续无响应超时（>${Math.max(1, Math.round(idleTimeoutMs / 1000))}s 无新进度），状态标记为中断待核查。`;
          } else {
            finalState = 'FAILED';
            finalResult = reply?.error
              ? `执行失败：${reply.error}`
              : '官方 CLI 未能完成任务，请检查认证及可用模型。';
          }

          const usage = reply?.usage ?? {
            inputTokens: null, outputTokens: null, totalTokens: null, costUsd: null, source: 'unavailable', isEstimate: false,
          };
          store.recordUsage({
            runId: task.runId,
            taskId: id,
            attemptId: attempt,
            agentId: profile.id,
            ...usage,
          });

          if (ok) {
            store.recordArtifact({
              runId: task.runId,
              taskId: id,
              attemptId: attempt,
              kind: 'task_output',
              content: finalResult,
              metadata: {
                agentId: profile.id,
                sessionRef: reply.session ?? null,
                startedAtMs,
                endedAtMs,
              },
            });

            if (isVerifierWorkspace) {
              if (workspaceRecord) {
                store.updateWorkspace(workspaceRecord.id, { status: 'VERIFICATION_DONE' });
              }
            } else if (workspaceRecord?.branch && workspaceRecord?.baseCommit) {
              try {
                const diff = await commitAndCollectWorktreeDiff({
                  worktreePath: workspaceRecord.rootPath,
                  baseCommit: workspaceRecord.baseCommit,
                  commitMessage: `Orca [${task.planKey || task.id}]: ${task.objective.slice(0, 60)}`,
                });
                store.updateWorkspace(workspaceRecord.id, {
                  headCommit: diff.headCommit,
                  status: 'COMPLETED',
                  diffSummary: diff.diffSummary,
                });
                store.recordArtifact({
                  runId: task.runId,
                  taskId: id,
                  attemptId: attempt,
                  kind: 'git_diff',
                  uri: workspaceRecord.rootPath,
                  content: diff.diffText,
                  metadata: {
                    branch: workspaceRecord.branch,
                    baseCommit: workspaceRecord.baseCommit,
                    headCommit: diff.headCommit,
                    changedFiles: diff.changedFiles,
                    diffSummary: diff.diffSummary,
                  },
                });
              } catch (diffErr) {
                store.updateWorkspace(workspaceRecord.id, {
                  status: 'DIFF_ERROR',
                  diffSummary: String(diffErr.message),
                });
              }
            } else if (workspaceRecord) {
              store.updateWorkspace(workspaceRecord.id, {
                status: 'COMPLETED',
                diffSummary: 'Non-Git workspace (edited in place)',
              });
            }
          } else if (workspaceRecord) {
            store.updateWorkspace(workspaceRecord.id, {
              status: isVerifierWorkspace ? 'VERIFICATION_FAILED' : finalState,
            });
          }

          store.complete(id, attempt, finalState, finalResult);
          try { drainQueuedAnsweredResumes(store); } catch {}
          complianceLease.release({
            ok: finalState === 'SUCCEEDED',
            errorMessage: finalState === 'SUCCEEDED' ? '' : finalResult,
          });
          logger.info('executor', 'ACP worker finished', {
            runId: task.runId,
            taskId: id,
            attemptId: attempt,
            agentId: profile.id,
            state: finalState,
            durationMs: endedAtMs - startedAtMs,
          });
          resolve({ taskId: id, attemptId: attempt, state: finalState, startedAtMs, endedAtMs });
        } catch (err) {
          complianceLease.release({
            ok: false,
            errorMessage: err?.message || '',
          });
          logger.warn('executor', 'Worker close post-processing skipped', {
            taskId: id,
            error: err?.message,
          });
          resolve({ taskId: id, attemptId: attempt, state: 'INTERRUPTED', startedAtMs, endedAtMs });
        } finally {
          if (tempDir) void rm(tempDir, { recursive: true, force: true }).catch(() => {});
        }
      });
    });

    child.send({
      profile: workerProfile,
      cwd,
      context,
      mode: effectiveMode,
      enablePermissionBridge: options.enablePermissionBridge === true,
      promptText: typeof options.promptText === 'string' && options.promptText.trim()
        ? `${ACP_COMPLIANCE_SYSTEM_NOTICE}\n\n${options.promptText}`
        : null,
      sessionMode: typeof options.sessionMode === 'string' ? options.sessionMode : null,
      runtimeMode: resolvedRuntimeMode,
      interactionMode: resolvedInteractionMode,
      sessionGrantedKeys: sessionPermissionGrants.list(scopeKey),
      autoApprovePermissions: options.autoApprovePermissions === true,
      allowUserQuestions: isOrchestrationTask,
      allowTaskControl: isOrchestrationTask,
      allowQuotaWait,
    });

    return {
      attemptId: attempt,
      deduplicated: false,
      workspaceId: workspaceRecord?.id ?? null,
      done: worker.donePromise,
    };
  } catch (error) {
    complianceLease.release({ ok: false, errorMessage: error?.message || '' });
    store.complete(id, attempt, 'FAILED', `启动失败：${redactText(error.message)}`);
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function dispatchParallel(store, taskIds, options = {}) {
  if (!Array.isArray(taskIds) || taskIds.length === 0) throw new Error('EMPTY_TASK_LIST');
  const uniqueIds = [...new Set(taskIds)];
  const maxConcurrency = options.maxConcurrency ?? store.policy.maxConcurrency;
  if (uniqueIds.length + getActiveWorkerCount() > maxConcurrency) {
    const err = new Error(`Parallel dispatch exceeds concurrency limit (${maxConcurrency})`);
    err.code = 'CONCURRENCY_LIMIT';
    throw err;
  }
  const results = [];
  for (const taskId of uniqueIds) {
    const key = options.idempotencyPrefix ? `${options.idempotencyPrefix}:${taskId}` : null;
    results.push({
      taskId,
      ...(await dispatch(store, taskId, { ...options, idempotencyKey: key })),
    });
  }
  return results;
}

const TERMINAL_OR_WAITING = new Set(['SUCCEEDED', 'FAILED', 'INTERRUPTED', 'CANCELLED', 'WAITING_APPROVAL', 'WAITING_USER_INPUT']);

export function awaitTasks(store, taskIds, { timeoutMs = 300000, maxTotalMs } = {}) {
  const targets = new Set(taskIds);
  function allSettled() {
    return [...targets].every(id => {
      const t = store.get(id);
      if (t.quotaWait) return false;
      return TERMINAL_OR_WAITING.has(t.state) || t.attemptState === 'PAUSED';
    });
  }
  function hasActiveQuotaWait() {
    return [...targets].some(id => {
      try {
        return Boolean(store.get(id).quotaWait);
      } catch {
        return false;
      }
    });
  }
  if (allSettled()) {
    return Promise.resolve([...targets].map(id => store.get(id)));
  }
  const ceilingMs = maxTotalMs ?? Math.max(timeoutMs * 6, 30 * 60 * 1000);
  return new Promise((resolve, reject) => {
    let idleTimer = null;
    let totalTimer = null;
    let remainingCeilingMs = ceilingMs;
    let totalStartedAt = null;
    let timersPausedForQuota = false;

    const cleanup = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      unsubscribe();
    };
    const onTimeout = () => {
      cleanup();
      const err = new Error('Timed out waiting for tasks');
      err.code = 'AWAIT_TIMEOUT';
      reject(err);
    };
    const onIdleCheck = () => {
      if (hasActiveQuotaWait()) {
        pauseAwaitTimers();
        return;
      }
      const now = Date.now();
      let maxRemaining = 0;
      for (const tid of targets) {
        const w = workers.get(tid);
        if (w && !w.stopping && Number.isFinite(w.lastActivityAt)) {
          const remaining = timeoutMs - (now - w.lastActivityAt);
          if (remaining > maxRemaining) maxRemaining = remaining;
        }
      }
      if (maxRemaining > 0 && timeoutMs > 0) {
        idleTimer = setTimeout(onIdleCheck, Math.max(100, maxRemaining));
        return;
      }
      onTimeout();
    };
    const resetIdle = () => {
      if (timersPausedForQuota) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = timeoutMs > 0 ? setTimeout(onIdleCheck, timeoutMs) : null;
    };
    const pauseAwaitTimers = () => {
      if (timersPausedForQuota) return;
      timersPausedForQuota = true;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
        if (totalStartedAt !== null) {
          remainingCeilingMs = Math.max(1000, remainingCeilingMs - (Date.now() - totalStartedAt));
          totalStartedAt = null;
        }
      }
    };
    const resumeAwaitTimers = () => {
      timersPausedForQuota = false;
      resetIdle();
      if (!totalTimer && remainingCeilingMs > 0) {
        totalStartedAt = Date.now();
        totalTimer = setTimeout(onTimeout, remainingCeilingMs);
      }
    };
    const unsubscribe = store.subscribe(evt => {
      if (!evt?.taskId || !targets.has(evt.taskId)) return;
      if (
        (evt.type === 'task.updated' || evt.type === 'task.control_paused' || evt.type === 'task.quota_wait_cleared')
        && allSettled()
      ) {
        cleanup();
        resolve([...targets].map(id => store.get(id)));
        return;
      }
      if (hasActiveQuotaWait()) {
        pauseAwaitTimers();
        return;
      }
      if (timersPausedForQuota) {
        resumeAwaitTimers();
        return;
      }
      resetIdle();
    });
    if (hasActiveQuotaWait()) {
      pauseAwaitTimers();
    } else {
      resumeAwaitTimers();
    }
  });
}
