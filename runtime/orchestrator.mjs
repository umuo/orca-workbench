import { listAgents } from '../agents.mjs';
import {
  dispatch,
  dispatchParallel,
  cancel,
  cancelRun,
  awaitTasks,
  resolvePermissionApproval,
  answerTaskQuestion,
  getTaskControlState,
  queueTaskFollowup,
  requestTaskPause,
  resumePausedTask,
} from './executor.mjs';
import { inspectRepository, integrateBranches, applyApprovedMerge } from './workspace.mjs';
import { redactText } from './policy.mjs';
import { findRoleByCapability } from './roles.mjs';
import { resolveApprovalEvidence } from './approval-evidence.mjs';
import { runWorkspaceTests } from './test-runner.mjs';
import { DuoWorkflowRunner } from './duo-workflow.mjs';
import { defaultAcpComplianceGuard } from './acp-compliance.mjs';
import { resolveAutopilotEnabled } from './permission-policy.mjs';
import { WORKFLOW_MODE_ORCHESTRATION } from './orchestration-directive.mjs';
import {
  classifyReviewVerdict,
  canRunMarkCompleted,
  getUnpassedLeafReviewTasks,
  resolveReviewedTaskIds,
} from './review-outcome.mjs';

function allocateUniquePlanKey(existingKeys, rawBase) {
  const base = String(rawBase || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, 't-')
    .slice(0, 36);
  if (!existingKeys.has(base)) {
    existingKeys.add(base);
    return base;
  }
  for (let i = 2; i < 100; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 40 - suffix.length)}${suffix}`;
    if (!existingKeys.has(candidate)) {
      existingKeys.add(candidate);
      return candidate;
    }
  }
  const fallback = `t-${Date.now().toString(36).slice(-8)}`;
  existingKeys.add(fallback);
  return fallback;
}

export class Orchestrator {
  constructor(store, options = {}) {
    this.store = store;
    this.getAgents = options.getAgents ?? listAgents;
    this.worktreeBaseDir = options.worktreeBaseDir;
    this.taskTimeoutMs = options.taskTimeoutMs ?? 300000;
    this.cancelGraceMs = options.cancelGraceMs ?? 5000;
    this.defaultEnablePermissionBridge = options.defaultEnablePermissionBridge === true;
    // Optional `(skillId, projectRoot) => { name, instructions } | null` used for role Skills.
    this.loadSkill = typeof options.loadSkill === 'function' ? options.loadSkill : null;
    this.activeWorkflows = new Set();
    this.duoWorkflow = new DuoWorkflowRunner({ store: this.store, orchestrator: this });
    this.agyCodexWorkflow = this.duoWorkflow;
  }

  isWorkflowRunning(runId) {
    return this.activeWorkflows.has(runId) || this.duoWorkflow.isRunRunning(runId);
  }

  isAutopilotForRun(run, options = {}) {
    const convModes = run?.conversationId
      ? this.store.getConversationModes(run.conversationId)
      : { runtimeMode: null, interactionMode: null, autopilotMode: null };
    return resolveAutopilotEnabled({
      explicit: options?.autopilotMode,
      conversationModes: convModes,
      policy: this.store.policy,
    });
  }

  maybeAutoAcceptDelivery(runId, { autopilotMode, reason } = {}) {
    const run = this.store.getRun(runId);
    if (run.workflowMode === WORKFLOW_MODE_ORCHESTRATION) {
      return { autoAccepted: false, delivery: run.delivery || null, reason: 'ORCHESTRATION_MANUAL_DELIVERY_REQUIRED' };
    }
    const enabled = this.isAutopilotForRun(run, { autopilotMode }) || Boolean(this.store.policy?.autoAcceptDelivery);
    if (!enabled) return { autoAccepted: false, delivery: run.delivery || null };
    if (
      run.delivery?.acceptanceStatus === 'pending' &&
      !run.approvals.some(a => a.decision === 'pending') &&
      run.tasks.length > 0 &&
      run.tasks.every(t => t.state === 'SUCCEEDED') &&
      getUnpassedLeafReviewTasks(run.tasks, run.workflowMode).length === 0
    ) {
      try {
        const res = this.store.acceptDeliveryAtomic({
          deliveryId: run.delivery.id,
          comment: reason || '无人值守模式自动验收通过',
        });
        return { autoAccepted: true, delivery: res.delivery, run: res.run };
      } catch {
        return { autoAccepted: false, delivery: run.delivery || null };
      }
    }
    return { autoAccepted: false, delivery: run.delivery || null };
  }

  startDuoWorkflow(options = {}) {
    return this.duoWorkflow.start(options);
  }

  pauseDuoWorkflow(workId, reason) {
    return this.duoWorkflow.pause(workId, reason);
  }

  resumeDuoWorkflow(workId, options = {}) {
    return this.duoWorkflow.resume(workId, options);
  }

  retryDuoVerification(workId, options = {}) {
    return this.duoWorkflow.retryVerification(workId, options);
  }

  addDuoGuidance(workId, content, options = {}) {
    return this.duoWorkflow.addGuidance(workId, content, options);
  }

  stopDuoWorkflow(workId, reason) {
    return this.duoWorkflow.stop(workId, reason);
  }

  resolveDuoPermissionApproval(approval) {
    return this.duoWorkflow.resolvePermissionApproval(approval);
  }

  startAgyCodexWorkflow(options = {}) {
    return this.startDuoWorkflow(options);
  }

  pauseAgyCodexWorkflow(workId, reason) {
    return this.pauseDuoWorkflow(workId, reason);
  }

  resumeAgyCodexWorkflow(workId, options = {}) {
    return this.resumeDuoWorkflow(workId, options);
  }

  retryAgyCodexVerification(workId, options = {}) {
    return this.retryDuoWorkflow ? this.retryDuoVerification(workId, options) : this.duoWorkflow.retryVerification(workId, options);
  }

  addAgyCodexGuidance(workId, content) {
    return this.addDuoGuidance(workId, content);
  }

  startAutomatedWorkflow(runId, options = {}) {
    if (this.activeWorkflows.has(runId)) {
      return { started: false, alreadyRunning: true, runId };
    }
    this.activeWorkflows.add(runId);
    const promise = this.runAutomatedWorkflow(runId, options)
      .then(run => {
        if (run?.conversationId) {
          const done = run.tasks.filter(t => t.state === 'SUCCEEDED').length;
          const waitingApproval = run.approvals.some(a => a.decision === 'pending');
          const waitingQuestion = (run.questions || []).some(q => q.status === 'pending')
            || run.tasks.some(t => t.state === 'WAITING_USER_INPUT');
          const summary = waitingQuestion
            ? `自动编排已暂停等待用户答复（${done}/${run.tasks.length} 完成），请在任务区卡片中回复后继续执行。`
            : waitingApproval
              ? `⚡ 自动编排已推进至合并审批阶段（${done}/${run.tasks.length} 完成），请核对审批卡片后决定是否合并。`
              : `⚡ 自动编排流程已结束（当前状态：${run.status}，${done}/${run.tasks.length} 任务完成）。`;
          try {
            this.store.addMessage({
              conversationId: run.conversationId,
              runId,
              role: 'assistant',
              content: summary,
              metadata: { kind: 'workflow_settled', status: run.status },
            });
          } catch {}
        }
        return run;
      })
      .catch(err => {
        try {
          const run = this.store.getRun(runId);
          if (run?.conversationId) {
            this.store.addMessage({
              conversationId: run.conversationId,
              runId,
              role: 'assistant',
              content: `自动编排中断：${err?.message || '未知错误'}`,
              metadata: { kind: 'workflow_error' },
            });
          }
        } catch {}
      })
      .finally(() => {
        this.activeWorkflows.delete(runId);
      });
    return { started: true, alreadyRunning: false, runId, promise };
  }

  async dispatchTask(taskId, options = {}) {
    const agents = options.agents ?? await this.getAgents();
    return dispatch(this.store, taskId, {
      timeoutMs: this.taskTimeoutMs,
      enablePermissionBridge: this.defaultEnablePermissionBridge,
      ...(this.loadSkill ? { loadSkill: this.loadSkill } : {}),
      ...options,
      agents,
      worktreeBaseDir: options.worktreeBaseDir ?? this.worktreeBaseDir,
    });
  }

  async dispatchParallel(taskIds, options = {}) {
    const agents = options.agents ?? await this.getAgents();
    return dispatchParallel(this.store, taskIds, {
      timeoutMs: this.taskTimeoutMs,
      enablePermissionBridge: this.defaultEnablePermissionBridge,
      ...(this.loadSkill ? { loadSkill: this.loadSkill } : {}),
      ...options,
      agents,
      worktreeBaseDir: options.worktreeBaseDir ?? this.worktreeBaseDir,
    });
  }

  async dispatchAllReady(runId, options = {}) {
    const tasks = this.store.tasks(runId);
    const allowedTeamSet = Array.isArray(options.allowedTeamIds) && options.allowedTeamIds.length > 0
      ? new Set(options.allowedTeamIds)
      : null;
    const ready = tasks.filter(t => (
      t.state === 'READY'
      && t.kind !== 'merge'
      && (!allowedTeamSet || allowedTeamSet.has(t.agentId))
      && !(options.enforceReadOnly === true && t.mode === 'workspace-write')
    ));
    if (!ready.length) return [];
    const activeCount = this.store.db
      .prepare("SELECT count(*) AS n FROM sa_attempts WHERE state IN ('RUNNING','CANCEL_REQUESTED','WAITING_AGENT')")
      .get().n;
    const availableSlots = Math.max(0, (options.maxConcurrency ?? this.store.policy.maxConcurrency) - activeCount);
    if (availableSlots === 0) return [];
    const batch = [];
    const perAgentSelected = new Map();
    for (const task of ready) {
      if (batch.length >= availableSlots) break;
      const agentSlots = defaultAcpComplianceGuard.getAvailableSlots(task.agentId);
      const picked = perAgentSelected.get(task.agentId) ?? 0;
      if (picked >= agentSlots) continue;
      perAgentSelected.set(task.agentId, picked + 1);
      batch.push(task.taskId);
    }
    if (!batch.length) return [];
    return this.dispatchParallel(batch, options);
  }

  awaitTasks(taskIds, options = {}) {
    return awaitTasks(this.store, taskIds, options);
  }

  sendMessage(taskId, text) {
    const task = this.store.get(taskId);
    const safeText = redactText(text);
    const evt = this.store.event(taskId, task.attemptId ?? null, 'task.message_queued', {
      text: safeText,
      mode: 'next_turn',
    });
    return { queued: true, eventId: evt.eventId, taskId };
  }

  answerTaskQuestion(payload = {}) {
    return answerTaskQuestion(this.store, payload);
  }

  getTaskControlState(payload = {}) {
    return getTaskControlState(this.store, payload);
  }

  queueTaskFollowup(payload = {}) {
    return queueTaskFollowup(this.store, payload);
  }

  requestTaskPause(payload = {}) {
    return requestTaskPause(this.store, payload);
  }

  resumePausedTask(payload = {}) {
    return resumePausedTask(this.store, payload);
  }

  cancelTask(taskId, options = {}) {
    return cancel(this.store, taskId, { graceMs: this.cancelGraceMs, ...options });
  }

  cancelRun(runId, options = {}) {
    const wf = this.store.getWorkflowSessionByRun?.(runId);
    if (wf && this.duoWorkflow.isWorkRunning(wf.workId)) {
      this.duoWorkflow.stop(wf.workId, '用户已停止运行');
    }
    return cancelRun(this.store, runId, { graceMs: this.cancelGraceMs, ...options });
  }

  retryTask(taskId, options = {}) {
    const task = this.store.get(taskId);
    defaultAcpComplianceGuard.assertNotCircuitOpen(task.agentId);
    return this.store.retryTask(taskId, options);
  }

  /**
   * Integrate completed task branches (if Git repo) and create an independent Reviewer task
   * carrying real artifacts, real diff, and acceptance criteria (T05, T07).
   */
  async requestReview(runId, options = {}) {
    const run = this.store.getRun(runId);
    const targetTasks = options.targetTaskIds?.length
      ? options.targetTaskIds.map(id => {
          const t = this.store.get(id);
          if (t.runId !== runId) {
            const err = new Error(`Target task ${id} does not belong to run ${runId}`);
            err.code = 'TASK_RUN_MISMATCH';
            throw err;
          }
          return t;
        })
      : run.tasks.filter(t => t.state === 'SUCCEEDED' && ['execute', 'repair'].includes(t.kind));

    if (!targetTasks.length) {
      throw new Error('NO_COMPLETED_TASKS_TO_REVIEW');
    }

    const maxTasksPerRun = Number(this.store.policy?.maxTasksPerRun ?? 12);
    if (run.tasks.length + 1 > maxTasksPerRun) {
      const err = new Error(`任务数已达单次运行上限（${run.tasks.length}/${maxTasksPerRun}），无法继续创建审查任务`);
      err.code = 'BUDGET_TASKS_EXCEEDED';
      throw err;
    }

    const rawAgents = options.agents ?? await this.getAgents();
    const allowedTeamSet = Array.isArray(options.allowedTeamIds) && options.allowedTeamIds.length > 0
      ? new Set(options.allowedTeamIds)
      : null;
    if (allowedTeamSet && options.reviewerAgentId && !allowedTeamSet.has(options.reviewerAgentId)) {
      const err = new Error(`Reviewer agent ${options.reviewerAgentId} is outside authorized team`);
      err.code = 'TEAM_BOUNDARY_VIOLATION';
      throw err;
    }
    const agents = allowedTeamSet
      ? rawAgents.filter(a => allowedTeamSet.has(a.id))
      : rawAgents;
    // Pick the reviewer by capability instead of a hard-coded role id, so custom review roles work.
    const reviewerRole = findRoleByCapability(this.store.listRoles(), 'review', {
      preferId: options.reviewerRoleId || null,
      preferAgentId: options.reviewerAgentId || null,
      agents,
    });
    const authorIds = new Set(targetTasks.map(t => t.agentId).filter(Boolean));
    const fallbackTeamReviewer = allowedTeamSet
      ? (agents.find(a => a.canExecute && !authorIds.has(a.id)) || agents.find(a => a.canExecute))
      : null;
    const roleProfileAllowed = reviewerRole?.profileId && (!allowedTeamSet || allowedTeamSet.has(reviewerRole.profileId))
      ? reviewerRole.profileId
      : null;
    const reviewerAgentId = options.reviewerAgentId || roleProfileAllowed || fallbackTeamReviewer?.id;
    const reviewerAgent = agents.find(a => a.id === reviewerAgentId && a.canExecute);
    if (!reviewerAgent) {
      const err = new Error(`Reviewer agent unavailable: ${reviewerAgentId}`);
      err.code = 'REVIEWER_UNAVAILABLE';
      throw err;
    }

    const artifactIds = [];
    for (const t of targetTasks) {
      const arts = this.store.listArtifacts(runId, t.taskId);
      for (const a of arts) artifactIds.push(a.id);
    }
    // Always include real test_output artifacts from this run as hard evidence for the Reviewer (T05).
    for (const a of this.store.listArtifacts(runId)) {
      if (a.kind === 'test_output' && !artifactIds.includes(a.id)) {
        artifactIds.push(a.id);
      }
    }

    // If tasks created Git worktree branches, build a candidate integration branch & diff first.
    let integrationResult = null;
    let integrationWorkspaceId = null;
    let integrationBranch = null;
    let integrationHeadCommit = null;
    let integrationArtifactId = null;
    const targetWorkspaces = run.workspaces.filter(w => targetTasks.some(t => t.taskId === w.taskId) && w.branch);
    const taskBranches = targetWorkspaces.map(w => w.branch);
    const sourceTaskIds = targetTasks.map(t => t.taskId);
    const sourceBranches = [...new Set(taskBranches)];
    const sourceCommits = [...new Set(targetWorkspaces.map(w => w.headCommit).filter(Boolean))];

    if (run.projectRoot && taskBranches.length > 0) {
      const baseCommit = run.workspaces.find(w => w.baseCommit)?.baseCommit;
      integrationResult = await integrateBranches({
        projectRoot: run.projectRoot,
        runId,
        baseCommit,
        branches: [...new Set(taskBranches)],
        worktreeBaseDir: options.worktreeBaseDir ?? this.worktreeBaseDir,
      });

      const intWs = this.store.recordWorkspace({
        runId,
        taskId: null,
        projectRoot: run.projectRoot,
        rootPath: integrationResult.integrationPath,
        branch: integrationResult.integrationBranch,
        baseCommit: integrationResult.baseCommit,
        headCommit: integrationResult.headCommit,
        status: integrationResult.ok ? 'INTEGRATED' : 'CONFLICT',
        diffSummary: integrationResult.diffSummary,
        conflicts: integrationResult.conflicts,
      });
      integrationWorkspaceId = intWs.id;
      integrationBranch = integrationResult.integrationBranch;
      integrationHeadCommit = integrationResult.headCommit;

      const intArtifact = this.store.recordArtifact({
        runId,
        taskId: targetTasks[0].taskId,
        kind: integrationResult.ok ? 'integration_diff' : 'merge_conflict',
        uri: integrationResult.integrationPath,
        content: integrationResult.diffText || integrationResult.diffSummary,
        metadata: {
          workspaceId: intWs.id,
          integrationBranch: integrationResult.integrationBranch,
          branch: integrationResult.integrationBranch,
          baseCommit: integrationResult.baseCommit,
          headCommit: integrationResult.headCommit,
          diffSummary: integrationResult.diffSummary,
          conflicts: integrationResult.conflicts,
          changedFiles: integrationResult.changedFiles ?? [],
          sourceTaskIds,
          sourceBranches,
          sourceCommits,
        },
      });
      integrationArtifactId = intArtifact.id;
      artifactIds.push(intArtifact.id);
    }

    const reviewIndex = run.tasks.filter(t => t.kind === 'review').length + 1;
    const reviewPlanKey = `review-${reviewIndex}`;
    const acceptanceList = targetTasks.map(t => `[${t.planKey}] ${t.acceptance}`);
    const reviewTask = this.store.addTaskToRun(runId, {
      id: reviewPlanKey,
      agentId: reviewerAgent.id,
      agent: reviewerAgent.name,
      roleId: reviewerRole?.id ?? null,
      roleName: reviewerRole?.name ?? '审查官',
      kind: 'review',
      mode: 'read-only',
      objective: options.objective || `独立审查以下已完成任务的真实产物与 Diff：${targetTasks.map(t => t.planKey).join(', ')}`,
      task: options.objective || `独立审查任务产物：${targetTasks.map(t => t.planKey).join(', ')}`,
      acceptance: options.acceptance || '核对所有验收标准、Diff 与冲突情况，明确输出 REVIEW_PASSED 或 REVIEW_FAILED 及修复建议。',
      acceptanceCriteria: acceptanceList,
      dependsOn: targetTasks.map(t => t.planKey),
      artifactIds,
      reviewedTaskIds: targetTasks.map(t => t.taskId),
      integrationWorkspaceId,
      integrationBranch,
      integrationHeadCommit,
      integrationArtifactId,
      depth: 1,
    });

    return { reviewTask, integration: integrationResult };
  }

  /**
   * Evaluate Reviewer output and either pass acceptance, flag ambiguous review for manual handling,
   * or create a bounded Repair task (and optional read-only re-review task) (T05).
   */
  evaluateReviewOutcome(reviewTaskId, options = {}) {
    const reviewTask = this.store.get(reviewTaskId);
    if (reviewTask.state !== 'SUCCEEDED') {
      throw new Error(`Review task has not finished cleanly (state: ${reviewTask.state})`);
    }
    const run = this.store.getRun(reviewTask.runId);
    const strictVerdict = options.strictVerdict !== undefined
      ? Boolean(options.strictVerdict)
      : run.workflowMode === WORKFLOW_MODE_ORCHESTRATION;
    const output = String(reviewTask.result ?? '');
    const classified = classifyReviewVerdict(output, { strict: strictVerdict });
    const reviewedTaskIds = resolveReviewedTaskIds(reviewTask, run.tasks);

    if (classified.verdict === 'passed') {
      this.store.setAcceptanceState(reviewTaskId, 'passed');
      for (const tid of reviewedTaskIds) {
        this.store.setAcceptanceState(tid, 'passed');
      }
      let runCompleted = false;
      if (options.settleIfComplete === true) {
        const latest = this.store.getRun(reviewTask.runId);
        if (canRunMarkCompleted(latest)) {
          this.store.setRunStatus(reviewTask.runId, 'COMPLETED');
          runCompleted = true;
        }
      }
      return {
        passed: true,
        verdict: 'passed',
        ambiguous: false,
        repairTask: null,
        reReviewTask: null,
        runCompleted,
        runStatus: this.store.getRun(reviewTask.runId).status,
      };
    }

    if (classified.verdict === 'ambiguous') {
      return {
        passed: false,
        verdict: 'ambiguous',
        ambiguous: true,
        repairTask: null,
        reReviewTask: null,
        runCompleted: false,
        runStatus: run.status,
        reason: classified.reason || '审查结论不明确，未给出明确的通过或修改要求，请人工核查。',
      };
    }

    this.store.setAcceptanceState(reviewTaskId, 'failed');
    for (const tid of reviewedTaskIds) {
      this.store.setAcceptanceState(tid, 'failed');
    }

    if (options.autoCreateRepair === false) {
      return {
        passed: false,
        verdict: 'changes_requested',
        ambiguous: false,
        repairTask: null,
        reReviewTask: null,
      };
    }

    // Idempotency guard: if rework was already created for this exact reviewTask, return it without duplicating.
    const existingRepair = run.tasks.find(
      t => t.kind === 'repair' && (t.parentId === reviewTask.taskId || (t.dependsOn || []).includes(reviewTask.planKey)),
    ) || null;
    if (existingRepair) {
      const existingReReview = run.tasks.find(
        t => t.kind === 'review' && (t.parentId === existingRepair.taskId || (t.dependsOn || []).includes(existingRepair.planKey)),
      ) || null;
      return {
        passed: false,
        verdict: 'changes_requested',
        ambiguous: false,
        repairTask: existingRepair,
        reReviewTask: existingReReview,
        round: run.repairRounds,
        deduplicated: true,
      };
    }

    const pickTargetTask = () => {
      if (options.repairTargetTaskId) return this.store.get(options.repairTargetTaskId);
      if (!reviewedTaskIds.length) return null;
      const candidates = reviewedTaskIds.map(id => run.tasks.find(t => t.taskId === id)).filter(Boolean);
      if (candidates.length === 1) return candidates[0];
      // If reviewer explicitly named one of the reviewed planKeys, target that task.
      const mentioned = candidates.find(t => t.planKey && output.includes(t.planKey));
      if (mentioned) return mentioned;
      // Otherwise prefer the latest repair/execute candidate (or first reviewed task).
      return candidates.find(t => t.kind === 'repair') || candidates[0] || null;
    };

    const targetTask = pickTargetTask();
    if (!targetTask) {
      return {
        passed: false,
        verdict: 'changes_requested',
        ambiguous: false,
        repairTask: null,
        reReviewTask: null,
        reason: '未找到可定位的返工目标任务，请人工核查。',
      };
    }

    const createReReview = options.createReReview === true;
    const allowedTeamSet = Array.isArray(options.allowedTeamIds) && options.allowedTeamIds.length > 0
      ? new Set(options.allowedTeamIds)
      : null;
    if (allowedTeamSet) {
      if (!allowedTeamSet.has(targetTask.agentId) || (createReReview && !allowedTeamSet.has(reviewTask.agentId))) {
        return {
          passed: false,
          verdict: 'changes_requested',
          ambiguous: false,
          repairTask: null,
          reReviewTask: null,
          teamViolation: true,
          reason: '返工或复审成员不在原始授权团队范围内，已停止自动返工，请人工处理。',
        };
      }
    }

    // Enforce maxTasksPerRun BEFORE incrementing repairRounds so budget exhaustion never leaves partial rework.
    const neededSlots = createReReview ? 2 : 1;
    const maxTasksPerRun = Number(this.store.policy?.maxTasksPerRun ?? 12);
    if (run.tasks.length + neededSlots > maxTasksPerRun) {
      return {
        passed: false,
        verdict: 'changes_requested',
        ambiguous: false,
        repairTask: null,
        reReviewTask: null,
        budgetExhausted: true,
        budgetCode: 'BUDGET_TASKS_EXCEEDED',
        reason: `当前任务数已接近单次运行上限（${run.tasks.length}/${maxTasksPerRun}），无法继续创建返工与复审任务，请人工处理。`,
      };
    }

    // Enforce bounded repair rounds (T05 / T11).
    let round;
    try {
      round = this.store.incrementRepairRounds(reviewTask.runId);
    } catch (err) {
      if (err.code === 'REPAIR_LIMIT_REACHED') {
        this.store.setRunStatus(reviewTask.runId, 'REPAIR_LIMIT_REACHED');
        const maxRounds = this.store.policy?.maxRepairRounds ?? 2;
        return {
          passed: false,
          verdict: 'changes_requested',
          ambiguous: false,
          repairTask: null,
          reReviewTask: null,
          repairLimitReached: true,
          runCompleted: false,
          runStatus: 'REPAIR_LIMIT_REACHED',
          reason: `已达到最大自动返工轮次上限（${maxRounds} 轮），请人工核查审查意见与工作区改动。`,
        };
      }
      throw err;
    }

    const existingKeys = new Set(run.tasks.map(t => t.planKey));
    const repairPlanKey = allocateUniquePlanKey(existingKeys, `repair-${round}-${targetTask.planKey}`);
    const repairTask = this.store.addTaskToRun(reviewTask.runId, {
      id: repairPlanKey,
      agentId: targetTask.agentId,
      agent: targetTask.agent,
      roleId: targetTask.roleId,
      roleName: targetTask.roleName,
      kind: 'repair',
      mode: targetTask.mode || 'read-only',
      objective: `根据审查意见修复 [${targetTask.planKey}]：${output.slice(0, 1200)}`,
      task: `修复 [${targetTask.planKey}] 的审查问题（第 ${round} 轮）`,
      acceptance: targetTask.acceptance,
      dependsOn: [reviewTask.planKey],
      parentId: reviewTask.taskId,
      depth: 1,
    });

    let reReviewTask = null;
    if (createReReview) {
      const reReviewPlanKey = allocateUniquePlanKey(existingKeys, `re-review-${round}-${reviewTask.planKey}`);
      const reReviewedIds = [...new Set([repairTask.taskId, ...reviewedTaskIds])];
      reReviewTask = this.store.addTaskToRun(reviewTask.runId, {
        id: reReviewPlanKey,
        agentId: reviewTask.agentId,
        agent: reviewTask.agent,
        roleId: reviewTask.roleId,
        roleName: reviewTask.roleName || '审查官',
        kind: 'review',
        mode: 'read-only',
        objective: `第 ${round} 轮返工后独立只读复审 [${repairTask.planKey}] 及关联改动`,
        task: `第 ${round} 轮独立只读复审 [${repairTask.planKey}]`,
        acceptance: '核对返工修复与原始验收条件，明确输出 REVIEW_PASSED 或 REVIEW_FAILED 及剩余问题。',
        acceptanceCriteria: Array.isArray(reviewTask.acceptanceCriteria) && reviewTask.acceptanceCriteria.length
          ? reviewTask.acceptanceCriteria
          : [targetTask.acceptance, '明确输出 REVIEW_PASSED 或 REVIEW_FAILED'],
        dependsOn: [repairTask.planKey],
        reviewedTaskIds: reReviewedIds,
        parentId: repairTask.taskId,
        depth: 1,
      });
    }

    return {
      passed: false,
      verdict: 'changes_requested',
      ambiguous: false,
      repairTask,
      reReviewTask,
      round,
    };
  }

  /**
   * Generate a merge plan and create an Approval gate bound to actionDigest (T07, T11).
   */
  async requestMerge(runId, options = {}) {
    const run = this.store.getRun(runId);
    if (!run.projectRoot) throw new Error('NO_PROJECT_ROOT');
    const repo = await inspectRepository(run.projectRoot);
    if (!repo.isGit) throw new Error('NOT_A_GIT_REPOSITORY');

    const sourceWorkspaces = run.workspaces.filter(w => w.taskId && w.branch && w.status === 'COMPLETED');
    let integrationWs = run.workspaces
      .filter(w => w.status === 'INTEGRATED' || w.status === 'CONFLICT')
      .at(-1);

    if (integrationWs && sourceWorkspaces.length) {
      const integrationIdx = run.workspaces.lastIndexOf(integrationWs);
      const lastSourceIdx = run.workspaces.lastIndexOf(sourceWorkspaces[sourceWorkspaces.length - 1]);
      if (lastSourceIdx > integrationIdx) {
        // Post-review completed work (e.g. a repair task) supersedes earlier integration snapshots.
        integrationWs = null;
      }
    }

    let integrationArt = null;
    if (integrationWs) {
      integrationArt = [...(run.artifacts || [])].reverse().find(a =>
        (a.kind === 'integration_diff' || a.kind === 'merge_conflict') &&
        (a.metadata?.workspaceId === integrationWs.id ||
          (integrationWs.headCommit && a.metadata?.headCommit === integrationWs.headCommit) ||
          (integrationWs.branch && (a.metadata?.integrationBranch === integrationWs.branch || a.metadata?.branch === integrationWs.branch)))
      ) || null;
    }

    const sourceTaskIds = integrationArt?.metadata?.sourceTaskIds?.length
      ? integrationArt.metadata.sourceTaskIds
      : [...new Set(sourceWorkspaces.map(w => w.taskId).filter(Boolean))];
    const sourceBranches = integrationArt?.metadata?.sourceBranches?.length
      ? integrationArt.metadata.sourceBranches
      : [...new Set(sourceWorkspaces.map(w => w.branch).filter(Boolean))];
    const sourceCommits = integrationArt?.metadata?.sourceCommits?.length
      ? integrationArt.metadata.sourceCommits
      : [...new Set(sourceWorkspaces.map(w => w.headCommit).filter(Boolean))];

    if (!integrationWs) {
      const taskBranches = sourceWorkspaces.map(w => w.branch);
      if (!taskBranches.length) {
        const hasDiffError = run.workspaces.some(w => w.status === 'DIFF_ERROR');
        const readOnlyOnly = run.tasks.length > 0 && run.tasks.every(t => t.mode === 'read-only');
        const reason = hasDiffError
          ? 'NO_BRANCHES_TO_MERGE: 工作区提交失败 (DIFF_ERROR)，无法生成可合并分支'
          : (readOnlyOnly
              ? 'NO_BRANCHES_TO_MERGE: 当前任务运行于只读模式 (read-only)，未创建可合并的 Git 工作区分支'
              : 'NO_BRANCHES_TO_MERGE: 当前运行尚未产生已完成的可合并工作区分支');
        const err = new Error(reason);
        err.code = 'NO_BRANCHES_TO_MERGE';
        err.details = { hasDiffError, readOnlyOnly, workspaceCount: run.workspaces.length };
        throw err;
      }
      const baseCommit =
        options.baseCommit
        ?? run.workspaces.find(w => w.baseCommit)?.baseCommit
        ?? sourceWorkspaces.find(w => w.baseCommit)?.baseCommit
        ?? repo.headCommit;
      const integrated = await integrateBranches({
        projectRoot: run.projectRoot,
        runId,
        baseCommit,
        branches: [...new Set(taskBranches)],
        worktreeBaseDir: options.worktreeBaseDir ?? this.worktreeBaseDir,
      });
      integrationWs = this.store.recordWorkspace({
        runId,
        taskId: null,
        projectRoot: run.projectRoot,
        rootPath: integrated.integrationPath,
        branch: integrated.integrationBranch,
        baseCommit: integrated.baseCommit,
        headCommit: integrated.headCommit,
        status: integrated.ok ? 'INTEGRATED' : 'CONFLICT',
        diffSummary: integrated.diffSummary,
        conflicts: integrated.conflicts,
      });
      const diffPayload = integrated.diffText || integrated.diffSummary;
      if (diffPayload) {
        const anchorTaskId = run.tasks[0]?.taskId ?? null;
        if (anchorTaskId) {
          integrationArt = this.store.recordArtifact({
            runId,
            taskId: anchorTaskId,
            kind: integrated.ok ? 'integration_diff' : 'merge_conflict',
            uri: integrated.integrationPath,
            content: diffPayload,
            metadata: {
              workspaceId: integrationWs.id,
              integrationBranch: integrated.integrationBranch,
              branch: integrated.integrationBranch,
              baseCommit: integrated.baseCommit,
              headCommit: integrated.headCommit,
              diffSummary: integrated.diffSummary,
              changedFiles: integrated.changedFiles ?? [],
              conflicts: integrated.conflicts,
              sourceTaskIds,
              sourceBranches,
              sourceCommits,
            },
          });
        }
      }
    }

    if (integrationWs.status === 'CONFLICT' || integrationWs.conflicts?.length > 0) {
      const err = new Error(`Integration has unresolved conflicts: ${integrationWs.conflicts.join(', ')}`);
      err.code = 'MERGE_CONFLICT_UNRESOLVED';
      err.conflicts = integrationWs.conflicts;
      throw err;
    }

    const targetBranch = options.targetBranch || repo.branch;
    const mergeIndex = run.tasks.filter(t => t.kind === 'merge').length + 1;
    const mergeTask = this.store.addTaskToRun(runId, {
      id: `merge-${mergeIndex}`,
      agentId: 'super-agent',
      agent: 'Orca',
      kind: 'merge',
      mode: 'read-only',
      objective: `合并集成分支 ${integrationWs.branch} 到 ${targetBranch}（不自动推送）`,
      task: `合并 ${integrationWs.branch} → ${targetBranch}`,
      acceptance: '获得用户批准且不覆盖未提交修改后完成本地合并。',
      dependsOn: [],
      state: 'WAITING_APPROVAL',
      depth: 1,
    });

    const approval = this.store.createApproval({
      runId,
      taskId: mergeTask.taskId,
      kind: 'git_merge',
      title: `批准合并到 ${targetBranch}`,
      description: `将集成分支 ${integrationWs.branch} (${integrationWs.headCommit?.slice(0, 8)}) 合并到本地分支 ${targetBranch}。不会执行 git push。\n${integrationWs.diffSummary || ''}`,
      payload: {
        projectRoot: run.projectRoot,
        targetBranch,
        integrationBranch: integrationWs.branch,
        expectedHeadCommit: integrationWs.headCommit,
        workspaceId: integrationWs.id,
        integrationArtifactId: integrationArt?.id ?? null,
        sourceTaskIds,
        sourceBranches,
        sourceCommits,
      },
    });

    const isOrchestration = run.workflowMode === WORKFLOW_MODE_ORCHESTRATION;
    const autopilot = isOrchestration ? false : this.isAutopilotForRun(run, options);
    const requireMergeApproval = isOrchestration
      ? true
      : (options.requireMergeApproval !== undefined
          ? Boolean(options.requireMergeApproval)
          : (autopilot ? false : this.store.policy?.requireMergeApproval !== false));

    if (requireMergeApproval) {
      this.store.setRunStatus(runId, 'WAITING_APPROVAL');
      return { mergeTask, approval, workspace: integrationWs, autoMerged: false };
    }

    let mergeResult;
    try {
      mergeResult = await applyApprovedMerge({
        projectRoot: run.projectRoot,
        targetBranch,
        integrationBranch: integrationWs.branch,
        expectedHeadCommit: integrationWs.headCommit,
      });
    } catch (err) {
      const waitReason = `自动合并已安全降级为人工审批：${err?.message || '存在未提交改动或冲突'}`;
      try {
        this.store.db.prepare('UPDATE sa_tasks SET waiting_reason=?, updated=CURRENT_TIMESTAMP WHERE id=?')
          .run(waitReason, mergeTask.taskId);
      } catch {}
      this.store.setRunStatus(runId, 'WAITING_APPROVAL');
      if (run.conversationId) {
        try {
          this.store.addMessage({
            conversationId: run.conversationId,
            runId,
            role: 'assistant',
            content: `${waitReason}。请在审批卡片确认后再执行本地合并（不会自动 git push）。`,
            metadata: { kind: 'auto_merge_fallback', approvalId: approval.id, errorCode: err?.code || null },
          });
        } catch {}
      }
      return {
        mergeTask: this.store.get(mergeTask.taskId),
        approval,
        workspace: integrationWs,
        autoMerged: false,
        fallbackReason: err?.code || err?.message || 'AUTO_MERGE_FALLBACK',
      };
    }

    const resolved = this.store.resolveApproval(approval.id, 'approved', approval.actionDigest);
    let delivery = null;
    try {
      const preRun = this.store.getRun(runId);
      const preEv = resolveApprovalEvidence(resolved, preRun);
      delivery = this.store.ensureDeliveryForRun(runId, {
        commitSha: mergeResult.mergedCommit,
        branch: mergeResult.targetBranch,
        mergeApprovalId: resolved.id,
        diffArtifactId: preEv.matchingDiff?.id ?? null,
        testArtifactId: preEv.testArt?.id ?? null,
        reviewTaskId: preEv.reviewTask?.taskId ?? null,
      });
    } catch {}

    this.store.transitionTask(mergeTask.taskId, 'SUCCEEDED');
    this.store.db.prepare('UPDATE sa_tasks SET result=? WHERE id=?').run(
      `已自动本地合并 ${mergeResult.sourceBranch} → ${mergeResult.targetBranch} (commit ${mergeResult.mergedCommit.slice(0, 8)}, 未推送)`,
      mergeTask.taskId,
    );
    this.store.setAcceptanceState(mergeTask.taskId, 'passed');
    this.store.setRunStatus(runId, 'COMPLETED');

    if (run.conversationId) {
      try {
        this.store.addMessage({
          conversationId: run.conversationId,
          runId,
          role: 'assistant',
          content: `✓ 无人值守模式已自动完成本地合并：将 \`${mergeResult.sourceBranch}\` 合并到 \`${mergeResult.targetBranch}\`（提交号 \`${mergeResult.mergedCommit.slice(0, 8)}\`，未自动推送）。`,
          metadata: {
            kind: 'merge_completed',
            autoMerged: true,
            approvalId: resolved.id,
            mergedCommit: mergeResult.mergedCommit,
            targetBranch: mergeResult.targetBranch,
            sourceBranch: mergeResult.sourceBranch,
          },
        });
      } catch {}
    }

    const autoAcc = this.maybeAutoAcceptDelivery(runId, {
      autopilotMode: autopilot,
      reason: '无人值守模式自动合并并验收通过（未推送）',
    });

    return {
      mergeTask: this.store.get(mergeTask.taskId),
      approval: resolved,
      workspace: integrationWs,
      autoMerged: true,
      autoAccepted: Boolean(autoAcc?.autoAccepted),
      mergedCommit: mergeResult.mergedCommit,
      targetBranch: mergeResult.targetBranch,
      delivery: autoAcc?.delivery || delivery,
    };
  }

  /**
   * Resolve a pending approval. Rejecting blocks execution; approving executes the bound action (T11).
   */
  async resolveApproval(approvalId, decision, actionDigest) {
    const resolved = this.store.resolveApproval(approvalId, decision, actionDigest);
    if (resolved.kind === 'acp_permission') {
      const forwarded = resolved.payload?.duoWorkId
        ? this.duoWorkflow.resolvePermissionApproval(resolved)
        : resolvePermissionApproval(this.store, resolved);
      return { approval: resolved, executed: resolved.decision === 'approved', ...forwarded };
    }

    if (resolved.decision === 'rejected') {
      if (resolved.taskId) {
        this.store.transitionTask(resolved.taskId, 'CANCELLED', { waitingReason: '用户拒绝审批' });
      }
      this.store.setRunStatus(resolved.runId, 'APPROVAL_REJECTED');
      try {
        const run = this.store.getRun(resolved.runId);
        if (run?.conversationId) {
          this.store.addMessage({
            conversationId: run.conversationId,
            runId: resolved.runId,
            role: 'assistant',
            content: `已按你的决定拒绝「${resolved.title}」，分支更改未写入目标分支。`,
            metadata: { kind: 'approval_rejected', approvalId: resolved.id },
          });
        }
      } catch {}
      return { approval: resolved, executed: false };
    }

    if (resolved.kind === 'git_merge') {
      const result = await applyApprovedMerge({
        projectRoot: resolved.payload.projectRoot,
        targetBranch: resolved.payload.targetBranch,
        integrationBranch: resolved.payload.integrationBranch,
        expectedHeadCommit: resolved.payload.expectedHeadCommit,
      });
      let delivery = null;
      let preRun = null;
      let preEv = null;
      try {
        preRun = this.store.getRun(resolved.runId);
        preEv = resolveApprovalEvidence(resolved, preRun);
        delivery = this.store.ensureDeliveryForRun(resolved.runId, {
          commitSha: result.mergedCommit,
          branch: result.targetBranch,
          mergeApprovalId: resolved.id,
          diffArtifactId: preEv.matchingDiff?.id ?? null,
          testArtifactId: preEv.testArt?.id ?? null,
          reviewTaskId: preEv.reviewTask?.taskId ?? null,
        });
      } catch {}

      if (resolved.taskId) {
        this.store.transitionTask(resolved.taskId, 'SUCCEEDED');
        this.store.db.prepare('UPDATE sa_tasks SET result=? WHERE id=?').run(
          `已合并 ${result.sourceBranch} → ${result.targetBranch} (commit ${result.mergedCommit.slice(0, 8)}, 未推送)`,
          resolved.taskId,
        );
        this.store.setAcceptanceState(resolved.taskId, 'passed');
      }
      this.store.setRunStatus(resolved.runId, 'COMPLETED');
      try {
        const run = preRun || this.store.getRun(resolved.runId);
        const ev = preEv || resolveApprovalEvidence(resolved, run);
        const diffSummaryText = ev.diff?.summary || ev.matchingWs?.diffSummary || '';
        const latestTest = ev.testArt;
        const latestReview = ev.reviewTask?.state === 'SUCCEEDED' ? ev.reviewTask : null;
        if (run?.conversationId) {
          const lines = [
            `✓ 已完成本地合并：将 \`${result.sourceBranch}\` 合并到 \`${result.targetBranch}\`（提交号 \`${result.mergedCommit.slice(0, 8)}\`，未自动推送）。`,
          ];
          if (diffSummaryText) {
            const oneLineSummary = diffSummaryText.split(/\r?\n/).map(s => s.trim()).filter(Boolean).join(' · ');
            lines.push(`- **变更摘要**：${oneLineSummary}`);
          }
          if (latestTest) {
            const passed = latestTest.metadata?.ok === true;
            lines.push(`- **测试结果**：${passed ? '✓ 通过' : '× 未通过'}${latestTest.metadata?.command ? `（\`${latestTest.metadata.command}\`）` : ''}`);
          }
          if (latestReview) {
            const verdict = latestReview.acceptanceState === 'passed' ? '✓ 审查通过' : (latestReview.acceptanceState || '已完成');
            lines.push(`- **独立审查**：${verdict}（${latestReview.roleName ? `@${latestReview.roleName} · ` : ''}${latestReview.agent || latestReview.agentId}）`);
          }
          this.store.addMessage({
            conversationId: run.conversationId,
            runId: resolved.runId,
            role: 'assistant',
            content: lines.join('\n'),
            metadata: {
              kind: 'merge_completed',
              approvalId: resolved.id,
              mergedCommit: result.mergedCommit,
              targetBranch: result.targetBranch,
              sourceBranch: result.sourceBranch,
            },
          });
        }
      } catch {}
      const autoAcc = this.maybeAutoAcceptDelivery(resolved.runId, {
        reason: '已按自动验收设置完成交付归档',
      });
      return { approval: resolved, executed: true, mergeResult: result, delivery: autoAcc?.delivery || delivery };
    }

    return { approval: resolved, executed: true };
  }

  acceptDelivery({ deliveryId, comment = '' } = {}) {
    const { delivery, run } = this.store.acceptDeliveryAtomic({ deliveryId, comment });
    return {
      ok: true,
      delivery,
      run,
    };
  }

  async requestDeliveryChanges({
    deliveryId,
    feedback,
    autoDispatch = true,
    autoRunTests = undefined,
    testCommand = null,
    autoRequestMerge = false,
    targetBranch = null,
    agents = null,
  } = {}) {
    if (!deliveryId || typeof deliveryId !== 'string') throw new Error('DELIVERY_ID_REQUIRED');
    const cleanFeedback = String(feedback ?? '').trim();
    if (!cleanFeedback) {
      const err = new Error('请填写需要修改的具体缺陷或反馈内容');
      err.code = 'INVALID_ACCEPTANCE_FEEDBACK';
      throw err;
    }

    const delivery = this.store.getDelivery(deliveryId, { includeEvidence: true });
    if (!delivery) {
      const err = new Error('Delivery not found');
      err.code = 'DELIVERY_NOT_FOUND';
      throw err;
    }
    if (delivery.acceptanceStatus !== 'pending' || delivery.followupRunId) {
      const err = new Error(`该轮交付已完成验收处理（当前状态：${delivery.acceptanceStatus}）`);
      err.code = 'DELIVERY_ALREADY_DECIDED';
      throw err;
    }

    const sourceRun = this.store.getRun(delivery.runId);
    const availableAgents = agents ?? await this.getAgents();
    const prevWorkerTask = [...(sourceRun.tasks || [])].reverse().find(t => ['execute', 'repair'].includes(t.kind))
      || sourceRun.tasks?.[0]
      || null;
    const matchedAgent = (prevWorkerTask?.agentId
      ? availableAgents.find(a => a.id === prevWorkerTask.agentId && a.canExecute)
      : null)
      || availableAgents.find(a => a.canExecute)
      || null;

    const mode = sourceRun.projectRoot ? 'workspace-write' : (prevWorkerTask?.mode || 'read-only');
    // Rework keeps the previous worker's role; otherwise fall back to any role that can implement.
    const fallbackImplementRole = prevWorkerTask?.roleId
      ? null
      : findRoleByCapability(this.store.listRoles(), 'implement', {
        preferAgentId: matchedAgent?.id || null,
        agents: availableAgents,
      });
    // If Round N was not merged via Git merge approval and has an unmerged headCommit, branch Round N+1 from it cleanly.
    const unmergedBaseCommit = (!delivery.mergeApprovalId && delivery.commitSha && sourceRun.workspaces?.some(w => w.headCommit === delivery.commitSha))
      ? delivery.commitSha
      : null;

    // Single SQLite IMMEDIATE transaction validates pending acceptance, creates follow-up run + task(s),
    // binds defect feedback & followup_run_id on sa_deliveries, and logs the feedback message.
    const committed = this.store.createReworkRunForDelivery({
      deliveryId,
      feedback: cleanFeedback,
      buildPlan: ({ workId, nextRound, cleanFeedback: safeFeedback }) => {
        const evidenceContext = [
          `你正在执行同一件工作的第 ${nextRound} 轮返工修复（Work ID: ${workId}）。`,
          `原始任务目标：${sourceRun.goal}`,
          `上一轮（第 ${delivery.roundNo} 轮）交付标识：${delivery.branch || '工作区'}${delivery.commitSha ? ` (${delivery.commitSha.slice(0, 8)})` : ''}`,
          delivery.evidence?.diff?.summary ? `上一轮变更摘要：${delivery.evidence.diff.summary}` : null,
          delivery.evidence?.test ? `上一轮测试结果：${delivery.evidence.test.ok ? '通过' : '未通过'} (${delivery.evidence.test.command || '项目测试'})` : null,
          `第 ${delivery.roundNo} 轮人工验收意见（需要修改）：${safeFeedback}`,
          '请基于最新代码直接定位并修复用户指出的问题，补充或更新相应验证逻辑。',
        ].filter(Boolean);

        return [{
          id: `rework-r${nextRound}`,
          agentId: matchedAgent?.id || prevWorkerTask?.agentId || 'codex',
          agent: matchedAgent?.name || prevWorkerTask?.agent || matchedAgent?.id || 'Worker',
          roleId: prevWorkerTask?.roleId || fallbackImplementRole?.id || null,
          roleName: prevWorkerTask?.roleName || fallbackImplementRole?.name || '研发工程师',
          kind: 'repair',
          mode,
          objective: `第 ${nextRound} 轮返工修复：${safeFeedback.slice(0, 140)}`,
          acceptance: `修复第 ${delivery.roundNo} 轮验收问题：${safeFeedback.slice(0, 140)}`,
          dependsOn: [],
          instructions: evidenceContext,
          baseCommit: unmergedBaseCommit,
          parentRunId: sourceRun.runId,
          sourceDeliveryId: delivery.id,
        }];
      },
    });

    const { previousDelivery, followupRunId, roundNo: nextRound, workId } = committed;

    // Dispatch ONLY after the DB transaction has committed cleanly.
    if (autoDispatch && followupRunId) {
      await this.dispatchAllReady(followupRunId, { agents: availableAgents, baseCommit: unmergedBaseCommit });
      const prevTestCmd = testCommand || delivery.evidence?.test?.command || null;
      this.#watchReworkRunToDelivery(followupRunId, {
        roundNo: nextRound,
        workId,
        prevTestCommand: prevTestCmd,
        autoRunTests,
        autoRequestMerge,
        targetBranch: targetBranch || delivery.mergeApproval?.targetBranch || 'main',
      });
    }

    return {
      ok: true,
      previousDelivery,
      followupRunId,
      followupRun: followupRunId ? this.store.getRun(followupRunId) : null,
      roundNo: nextRound,
    };
  }

  #watchReworkRunToDelivery(runId, {
    roundNo,
    workId,
    prevTestCommand = null,
    autoRunTests = undefined,
    autoRequestMerge = false,
    targetBranch = 'main',
  } = {}) {
    if (!runId || this.activeWorkflows.has(runId)) return;
    this.activeWorkflows.add(runId);
    void (async () => {
      try {
        const taskIds = this.store.tasks(runId).map(t => t.taskId);
        if (!taskIds.length) return;
        await this.awaitTasks(taskIds, { timeoutMs: Math.max(this.taskTimeoutMs * 2, 120000) });

        const runAfter = this.store.getRun(runId);
        if (['CANCELLED', 'CANCELLING', 'APPROVAL_REJECTED'].includes(runAfter.status)) return;
        if (!runAfter.tasks.every(t => t.state === 'SUCCEEDED')) return;

        const completedWs = [...(runAfter.workspaces || [])].reverse().find(w => w.status === 'COMPLETED' || w.status === 'INTEGRATED')
          || runAfter.workspaces?.[0]
          || null;
        const primaryTask = runAfter.tasks.find(t => t.kind === 'repair' || t.kind === 'execute') || runAfter.tasks[0] || null;
        const testCwd = completedWs?.rootPath || runAfter.projectRoot || null;
        const shouldRunTests = autoRunTests !== false && Boolean(testCwd);

        if (shouldRunTests && (prevTestCommand || autoRunTests === true || completedWs?.rootPath)) {
          await runWorkspaceTests({
            cwd: testCwd,
            command: prevTestCommand || null,
            store: this.store,
            runId,
            taskId: primaryTask?.taskId ?? null,
            workspaceId: completedWs?.id ?? null,
            branch: completedWs?.branch ?? null,
            headCommit: completedWs?.headCommit ?? null,
          }).catch(() => null);
        }

        const settled = this.store.getRun(runId);
        if (['CANCELLED', 'CANCELLING', 'APPROVAL_REJECTED'].includes(settled.status)) return;
        if (!settled.tasks.every(t => t.state === 'SUCCEEDED')) return;

        const hasBranches = settled.workspaces.some(w => w.taskId && w.branch && w.status === 'COMPLETED');
        if ((autoRequestMerge || this.isAutopilotForRun(settled)) && settled.projectRoot && hasBranches) {
          const mergeRes = await this.requestMerge(runId, { targetBranch });
          if (mergeRes?.autoMerged && !mergeRes.autoAccepted) {
            this.maybeAutoAcceptDelivery(runId);
          }
          return;
        }

        const nextDelivery = this.store.ensureDeliveryForRun(runId);
        this.store.setRunStatus(runId, 'COMPLETED');
        const autoAcc = this.maybeAutoAcceptDelivery(runId);
        if (settled.conversationId && !autoAcc?.autoAccepted) {
          this.store.addMessage({
            conversationId: settled.conversationId,
            runId,
            role: 'assistant',
            content: `✓ 第 ${roundNo} 轮返工修复已完成，请核对新的交付摘要与证据并决定「验收通过」或「需要修改」。`,
            metadata: {
              kind: 'delivery_ready',
              workId,
              deliveryId: nextDelivery?.id ?? null,
              roundNo,
            },
          });
        }
      } catch (err) {
        try {
          const run = this.store.getRun(runId);
          if (run?.conversationId) {
            this.store.addMessage({
              conversationId: run.conversationId,
              runId,
              role: 'assistant',
              content: `第 ${roundNo} 轮返工流程中断：${err?.message || '未知错误'}`,
              metadata: { kind: 'rework_error', workId, roundNo },
            });
          }
        } catch {}
      } finally {
        this.activeWorkflows.delete(runId);
      }
    })();
  }

  /**
   * Deterministic pipeline driver:
   * 1. Executes waves of READY tasks in parallel until all plan/execute tasks settle.
   * 2. Optionally runs independent Reviewer + bounded Repair loop.
   * 3. Optionally creates approval-gated merge request (never merges without approval).
   */
  async runAutomatedWorkflow(runId, options = {}) {
    const autoReview = options.autoReview ?? false;
    const autoRequestMerge = options.autoRequestMerge ?? false;

    while (true) {
      const dispatched = await this.dispatchAllReady(runId, options);
      if (!dispatched.length) break;
      const ids = dispatched.map(d => d.taskId);
      await this.awaitTasks(ids, { timeoutMs: options.timeoutMs ?? this.taskTimeoutMs });
      const run = this.store.getRun(runId);
      if (['CANCELLED', 'CANCELLING'].includes(run.status)) return run;
    }

    if (autoReview) {
      while (true) {
        const currentRun = this.store.getRun(runId);
        const targetIds = currentRun.tasks
          .filter(t => t.state === 'SUCCEEDED' && ['execute', 'repair'].includes(t.kind))
          .map(t => t.taskId);
        if (!targetIds.length) break;

        const { reviewTask } = await this.requestReview(runId, {
          targetTaskIds: targetIds,
          reviewerAgentId: options.reviewerAgentId,
          agents: options.agents,
        });
        await this.dispatchTask(reviewTask.taskId, options);
        await this.awaitTasks([reviewTask.taskId], { timeoutMs: options.timeoutMs ?? this.taskTimeoutMs });

        const outcome = this.evaluateReviewOutcome(reviewTask.taskId, { autoCreateRepair: true });
        if (outcome.passed || !outcome.repairTask) break;

        // Run repair task, then loop to re-review!
        await this.dispatchTask(outcome.repairTask.taskId, options);
        await this.awaitTasks([outcome.repairTask.taskId], { timeoutMs: options.timeoutMs ?? this.taskTimeoutMs });
      }
    }

    if (autoRequestMerge) {
      const currentRun = this.store.getRun(runId);
      const allPassed = currentRun.tasks.some(t => t.kind === 'review' && t.acceptanceState === 'passed');
      const hasBranches = currentRun.workspaces.some(w => w.taskId && w.branch && w.status === 'COMPLETED');
      if (allPassed && currentRun.projectRoot && hasBranches) {
        await this.requestMerge(runId, { targetBranch: options.targetBranch });
      } else if (allPassed) {
        this.store.setRunStatus(runId, 'COMPLETED');
      }
    }

    const finalRun = this.store.getRun(runId);
    if ((finalRun.status === 'ACTIVE' && canRunMarkCompleted(finalRun)) || (finalRun.status === 'COMPLETED' && finalRun.tasks.length > 0 && finalRun.tasks.every(t => t.state === 'SUCCEEDED'))) {
      if (!finalRun.delivery) {
        this.store.ensureDeliveryForRun(runId);
      }
      if (finalRun.status !== 'COMPLETED') {
        this.store.setRunStatus(runId, 'COMPLETED');
      }
      this.maybeAutoAcceptDelivery(runId);
      return this.store.getRun(runId);
    }
    return finalRun;
  }
}
