import { fork } from 'node:child_process';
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
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_INTERACTION_MODE,
  SessionPermissionGrants,
  normalizeRuntimeMode,
  normalizeInteractionMode,
  resolveAutopilotEnabled,
  selectPermissionOptionId,
} from './permission-policy.mjs';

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
export const sessionPermissionGrants = new SessionPermissionGrants();

export function getActiveWorkerCount() {
  return workers.size;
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
    clearTimeout(worker.grace);
    try { worker.child.send({ type: 'cancel' }); } catch {}
    try { process.kill(-worker.child.pid, 'SIGKILL'); } catch {
      try { worker.child.kill('SIGKILL'); } catch {}
    }
    workers.delete(taskId);
  }
  pendingPermissionApprovals.clear();
  if (count > 0) {
    logger.info('executor', `Shutdown terminated ${count} active worker(s)`);
  }
  return count;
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
    if (['CREATED', 'BLOCKED', 'READY', 'WAITING_APPROVAL'].includes(task.state)) {
      clearPendingPermissionsForTask(store, id);
      store.transitionTask(id, 'CANCELLED');
      return { accepted: true, state: 'CANCELLED' };
    }
    throw new Error('No active worker');
  }
  if (worker.stopping) return { accepted: true, state: 'CANCEL_REQUESTED' };
  clearPendingPermissionsForTask(store, id);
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
    } else if (['RUNNING', 'WAITING_AGENT'].includes(task.state)) {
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
  const runRow = store.db.prepare('SELECT project_root, conversation FROM sa_runs WHERE id=?').get(task.runId);
  const projectRoot = options.projectRoot ?? runRow?.project_root ?? null;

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
  const effectiveAutopilot = resolveAutopilotEnabled({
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

    const startedAtMs = Date.now();
    const worker = {
      child,
      attempt,
      taskId: id,
      runId: task.runId,
      stopping: false,
      forceKilled: false,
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
      if (['session', 'activity', 'tool', 'heartbeat', 'permission_auto_approved', 'permission_denied'].includes(message.type)) {
        resetIdleTimer();
      }
      try {
        if (message.session) {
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
        } else {
          reply = message;
        }
      } catch {
        // Task/conversation may have been deleted concurrently while worker was winding down
        if (!['session', 'activity', 'tool', 'permission_request', 'permission_auto_approved', 'permission_denied'].includes(message.type)) {
          reply = message;
        }
      }
    });

    child.once('error', err => {
      reply = { type: 'failed', error: redactText(err.message) };
    });

    worker.donePromise = new Promise(resolve => {
      child.once('close', async code => {
        workers.delete(id);
        clearPendingPermissionsForTask(store, id);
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

          const ok = !timedOut && !worker.stopping && code === 0 && reply?.type === 'result' && typeof reply.text === 'string';
          let finalState;
          let finalResult;
          if (worker.stopping) {
            const confirmedCancel = !worker.forceKilled && reply?.type === 'cancelled';
            finalState = confirmedCancel ? 'CANCELLED' : 'INTERRUPTED';
            finalResult = confirmedCancel
              ? '任务已确认取消。'
              : '未收到外部 Agent 取消确认（已强制终止），状态标记为中断待核查。';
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
      profile: {
        id: profile.id,
        name: profile.name,
        command: profile.command,
        args: profile.args,
        selectedModel: launchProfile.selectedModel || null,
        selectedConfig: launchProfile.selectedConfig || {},
      },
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

const TERMINAL_OR_WAITING = new Set(['SUCCEEDED', 'FAILED', 'INTERRUPTED', 'CANCELLED', 'WAITING_APPROVAL']);

export function awaitTasks(store, taskIds, { timeoutMs = 300000, maxTotalMs } = {}) {
  const targets = new Set(taskIds);
  function allSettled() {
    return [...targets].every(id => TERMINAL_OR_WAITING.has(store.get(id).state));
  }
  if (allSettled()) {
    return Promise.resolve([...targets].map(id => store.get(id)));
  }
  const ceilingMs = maxTotalMs ?? Math.max(timeoutMs * 6, 30 * 60 * 1000);
  return new Promise((resolve, reject) => {
    let idleTimer = null;
    let totalTimer = null;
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
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = timeoutMs > 0 ? setTimeout(onIdleCheck, timeoutMs) : null;
    };
    const unsubscribe = store.subscribe(evt => {
      if (!evt?.taskId || !targets.has(evt.taskId)) return;
      if (evt.type === 'task.updated' && allSettled()) {
        cleanup();
        resolve([...targets].map(id => store.get(id)));
        return;
      }
      resetIdle();
    });
    resetIdle();
    totalTimer = ceilingMs > 0 ? setTimeout(onTimeout, ceilingMs) : null;
  });
}
