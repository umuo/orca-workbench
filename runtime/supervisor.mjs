import { z } from 'zod';
import { listAgents } from '../agents.mjs';
import { resolveMentions, summarizeRolesForAgent } from './roles.mjs';
import { validatePlan, validateAdditionalTasks, DAG_SCHEDULING_GUIDANCE } from './planner.mjs';
import { runWorkspaceTests } from './test-runner.mjs';
import { summarizeWorkspaceForPlanner } from './workspace.mjs';
import { isSerializableHttpModel, runMastraWorkerRequest } from './mastra-worker-host.mjs';
import { DEFAULT_INTERACTION_MODE, normalizeInteractionMode } from './permission-policy.mjs';
import { filterWorkerSkillContexts, loadBuiltinSkill } from './skills.mjs';
import {
  ORCHESTRATION_SLASH_COMMAND,
  ORCHESTRATION_EMPTY_GOAL_MESSAGE,
  ORCHESTRATION_NO_EXECUTORS_MESSAGE,
  ORCHESTRATION_PLAN_REQUIRED_MESSAGE,
  WORKFLOW_MODE_ORCHESTRATION,
  createOrchestrationError,
  parseSlashOrchestrationInput,
  buildOrchestrationCoordinatorGuidance,
} from './orchestration-directive.mjs';
import {
  canRunMarkCompleted,
  evaluatePendingOrchestrationReviews,
} from './review-outcome.mjs';
import {
  isAcpSupervisorModel,
  handleUserTurnWithAcp,
  superviseRunWithAcp,
} from './acp-supervisor.mjs';

let mastraCorePromise = null;

export async function loadMastraCore() {
  if (!mastraCorePromise) {
    mastraCorePromise = Promise.all([
      import('@mastra/core/agent'),
      import('@mastra/core/agent-controller'),
      import('@mastra/core/storage'),
      import('@mastra/core/tools'),
    ]).then(([agentMod, ctrlMod, storageMod, toolsMod]) => ({
      Agent: agentMod.Agent,
      AgentController: ctrlMod.AgentController,
      InMemoryStore: storageMod.InMemoryStore,
      createTool: toolsMod.createTool,
    }));
  }
  return mastraCorePromise;
}

function extractSessionTextDelta(evt) {
  if (evt?.type === 'message_update' && evt.event?.type === 'text-delta' && typeof evt.event.delta === 'string') {
    return evt.event.delta;
  }
  if (evt?.type === 'text_delta' && typeof evt.delta === 'string') return evt.delta;
  if (evt?.type === 'message_delta' && typeof evt.text === 'string') return evt.text;
  return '';
}

/**
 * Execute one Mastra AgentController turn with verified live-steering and clean manual abort support.
 */
export async function runSteerableMastraSession({
  session,
  content,
  timeoutMs = 120000,
  onDelta = null,
  onSteerReset = null,
  onRegisterLive = null,
}) {
  let closed = false;
  let manuallyAborted = false;
  let timedOut = false;
  let steered = false;
  let textReply = '';
  const pendingSteers = [];
  const steerTokens = [];
  const startedAt = Date.now();

  const resolveToken = token => {
    if (!token || token.done) return;
    token.done = true;
    token.resolve();
  };

  const resolveAllSteerTokens = (admitErr = null) => {
    for (const token of steerTokens) {
      resolveToken(token);
      if (admitErr && !token.admitted) {
        token.onAdmitError?.(admitErr);
      } else if (!token.admitted) {
        token.onAdmitted?.();
      }
    }
  };

  const unsub = session.subscribe(evt => {
    if (evt?.type === 'agent_start') {
      const nextUnstarted = steerTokens.find(t => !t.started && !t.done);
      if (nextUnstarted) {
        nextUnstarted.started = true;
        nextUnstarted.onAdmitted?.();
      }
    } else if (evt?.type === 'agent_end') {
      const activeSteer = steerTokens.find(t => t.started && !t.done);
      if (activeSteer) {
        activeSteer.onAdmitted?.();
        resolveToken(activeSteer);
      }
    } else if (evt?.type === 'error') {
      const errObj = evt?.error instanceof Error ? evt.error : new Error(String(evt?.error?.message || evt?.error || ''));
      const errName = String(errObj?.name || '');
      const errMsg = String(errObj?.message || '');
      const unstarted = steerTokens.find(t => !t.admitted && !t.done);
      if (unstarted && !errName.includes('Abort') && /wasn't sent|rejected|拒收|not sent|blocked/i.test(errMsg)) {
        errObj.code = errObj.code || 'STEER_REJECTED';
        unstarted.onAdmitError?.(errObj);
        resolveToken(unstarted);
        return;
      }
      const targetSteer = steerTokens.find(t => t.started && !t.done) || steerTokens.find(t => !t.done);
      if (targetSteer) resolveToken(targetSteer);
    }
    const chunk = extractSessionTextDelta(evt);
    if (chunk) {
      textReply += chunk;
      onDelta?.(chunk);
    }
  });

  const timer = setTimeout(() => {
    timedOut = true;
    const err = new Error('连接超时，引导投递结果未知');
    err.code = 'STEER_DELIVERY_UNKNOWN';
    resolveAllSteerTokens(err);
    try { session.abort(); } catch {}
  }, timeoutMs);

  const steerFn = async steerText => {
    if (closed || manuallyAborted || timedOut) {
      const err = new Error('目标协调会话已结束，无法即时投递引导');
      err.code = 'STEER_TARGET_ENDED';
      throw err;
    }
    const prevSteered = steered;
    const prevTextReply = textReply;
    steered = true;
    textReply = '';
    onSteerReset?.();
    let resolveFn;
    let resolveAdmit;
    let rejectAdmit;
    const promise = new Promise(resolve => { resolveFn = resolve; });
    const admitPromise = new Promise((resolve, reject) => {
      resolveAdmit = resolve;
      rejectAdmit = reject;
    });
    const token = {
      started: false,
      done: false,
      admitted: false,
      promise,
      resolve: resolveFn,
      onAdmitted: () => {
        if (token.admitted) return;
        token.admitted = true;
        resolveAdmit();
      },
      onAdmitError: err => {
        if (token.admitted) return;
        token.admitted = true;
        rejectAdmit(err);
      },
    };
    steerTokens.push(token);

    const steerPrompt = `【用户实时引导（高优先级，请立即按此调整方向）】\n${steerText}`;
    let p;
    try {
      p = Promise.resolve(session.steer({ content: steerPrompt }));
    } catch (err) {
      steered = prevSteered;
      textReply = prevTextReply;
      const idx = steerTokens.indexOf(token);
      if (idx !== -1) steerTokens.splice(idx, 1);
      throw err;
    }
    p.then(
      () => { token.onAdmitted(); },
      err => {
        resolveToken(token);
        token.onAdmitError(err);
      },
    );
    pendingSteers.push(p);

    try {
      await admitPromise;
    } catch (err) {
      steered = prevSteered;
      if (!textReply) textReply = prevTextReply;
      const idx = steerTokens.indexOf(token);
      if (idx !== -1) steerTokens.splice(idx, 1);
      const pIdx = pendingSteers.indexOf(p);
      if (pIdx !== -1) pendingSteers.splice(pIdx, 1);
      throw err;
    }
    return { deliveredLive: true };
  };

  const abortFn = () => {
    manuallyAborted = true;
    const err = new Error('目标协调会话已手动停止');
    err.code = 'TURN_CANCELLED';
    resolveAllSteerTokens(err);
    try { session.abort(); } catch {}
  };

  const unregister = typeof onRegisterLive === 'function'
    ? onRegisterLive({
        driverKind: 'mastra-coordinator',
        targetAgentId: 'super-agent',
        targetAgentName: '协调 Agent (Orca)',
        supportsLiveDelivery: true,
        steerFn,
        abortFn,
      })
    : null;

  if (manuallyAborted) {
    try { unregister?.(); } catch {}
    const err = new Error('用户手动停止当前任务');
    err.code = 'TURN_CANCELLED';
    throw err;
  }

  try {
    try {
      const initialRes = await session.sendMessage({ content, untilIdle: true });
      if (!steered && !textReply.trim() && typeof initialRes?.text === 'string') {
        textReply = initialRes.text;
      }
    } catch (err) {
      if (!steered || manuallyAborted || timedOut) throw err;
    }

    while (pendingSteers.length > 0 && !manuallyAborted && !timedOut) {
      const p = pendingSteers.shift();
      try {
        const steerRes = await p;
        if (!textReply.trim() && typeof steerRes?.text === 'string') {
          textReply = steerRes.text;
        }
      } catch (err) {
        if (manuallyAborted || timedOut) break;
        if (pendingSteers.length > 0) continue;
        throw err;
      }
    }

    for (const token of steerTokens) {
      if (token.done || manuallyAborted || timedOut) continue;
      const remaining = Math.max(50, timeoutMs - (Date.now() - startedAt));
      let waitTimer;
      await Promise.race([
        token.promise,
        new Promise(resolve => { waitTimer = setTimeout(resolve, remaining); }),
      ]);
      if (waitTimer) clearTimeout(waitTimer);
    }

    if (steered && !manuallyAborted && !timedOut && typeof session.waitForStreamIdle === 'function') {
      const remaining = Math.max(1000, timeoutMs - (Date.now() - startedAt));
      await session.waitForStreamIdle(remaining);
    }

    if (manuallyAborted) {
      const err = new Error('用户手动停止当前任务');
      err.code = 'TURN_CANCELLED';
      throw err;
    }
    if (timedOut) {
      const err = new Error(`协调会话响应超时（>${Math.round(timeoutMs / 1000)}s）`);
      err.code = 'TURN_TIMEOUT';
      throw err;
    }

    return { text: textReply.trim(), steered };
  } finally {
    closed = true;
    const endedErr = new Error('目标协调会话已结束，无法即时投递引导');
    endedErr.code = 'STEER_TARGET_ENDED';
    resolveAllSteerTokens(endedErr);
    clearTimeout(timer);
    if (typeof unregister === 'function') {
      try { unregister(); } catch {}
    }
    if (typeof unsub === 'function') {
      try { unsub(); } catch {}
    }
  }
}

const taskSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,39}$/),
  agentId: z.string(),
  roleId: z.string().nullable().optional(),
  kind: z.enum(['plan', 'execute', 'review', 'repair', 'merge']).optional(),
  mode: z.enum(['read-only', 'workspace-write']).optional(),
  objective: z.string().trim().min(1).max(2000),
  acceptance: z.string().trim().min(1).max(2000),
  dependsOn: z.array(z.string()).max(11),
});
const planSchema = z.object({ tasks: z.array(taskSchema).min(1).max(12) });

/**
 * Adaptive Entry Point (TDD §7.1):
 * Decides whether to answer directly (Direct mode) OR create a validated multi-agent plan (Orchestrate mode).
 * Explicit @Role / @Agent mentions always force delegation and never silently substitute unavailable agents (T02).
 */
export async function handleUserTurn({
  goal,
  teamIds,
  model,
  roles = [],
  mentions = [],
  agents = null,
  historyMessages = [],
  skillContexts = [],
  coordinatorSkillContexts = [],
  projectMemoryPrompt = '',
  goalMode = false,
  orchestrationMode = false,
  acpCommand = null,
  projectRoot = null,
  runtimeMode = null,
  interactionMode = null,
  sessionGrants = null,
  scopeKey = null,
  onPermissionRequest = null,
  timeoutMs = 120000,
  onRegisterLive = null,
  onProgress = null,
  quotaWaitOptions = null,
}) {
  const parsedOrch = parseSlashOrchestrationInput(goal, { orchestrationMode: Boolean(orchestrationMode) });
  if (parsedOrch.isOrchestration && parsedOrch.emptyGoal) {
    throw createOrchestrationError('ORCHESTRATION_GOAL_REQUIRED', ORCHESTRATION_EMPTY_GOAL_MESSAGE);
  }
  const effectiveOrchestrationMode = parsedOrch.isOrchestration;
  const effectiveGoal = effectiveOrchestrationMode ? parsedOrch.goalText : goal;
  const effectiveGoalMode = effectiveOrchestrationMode ? false : Boolean(goalMode);
  const effectiveAcpCommand = effectiveOrchestrationMode ? null : acpCommand;
  const effectiveHistoryMessages = effectiveOrchestrationMode ? [] : historyMessages;
  const effInteractionMode = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE);
  const isPlanOnly = effInteractionMode === 'plan';

  z.string().trim().min(1).max(16000).parse(effectiveGoal);
  z.array(z.string()).max(16).parse(teamIds);

  const allAgents = agents ?? await listAgents();
  const resolvedMentions = resolveMentions(mentions, roles, allAgents, teamIds);
  const team = allAgents.filter(a => a.canExecute && teamIds.includes(a.id));

  if (effectiveOrchestrationMode && team.length === 0) {
    throw createOrchestrationError('ORCHESTRATION_NO_EXECUTORS', ORCHESTRATION_NO_EXECUTORS_MESSAGE);
  }
  if (!model) throw new Error('SUPERVISOR_MODEL_REQUIRED');

  const safeWorkerSkillContexts = filterWorkerSkillContexts(skillContexts);
  let effectiveCoordinatorSkills = Array.isArray(coordinatorSkillContexts)
    ? coordinatorSkillContexts.filter(s => s && s.instructions)
    : [];
  if (effectiveOrchestrationMode && effectiveCoordinatorSkills.length === 0) {
    const builtinOrch = await loadBuiltinSkill(ORCHESTRATION_SLASH_COMMAND, 6000).catch(() => null);
    if (builtinOrch) effectiveCoordinatorSkills = [builtinOrch];
  }

  const workspaceSummary = projectRoot
    ? await summarizeWorkspaceForPlanner(projectRoot).catch(() => '')
    : '';
  const schedulingGuidance = team.length > 0 ? DAG_SCHEDULING_GUIDANCE : '';

  if (isAcpSupervisorModel(model)) {
    return handleUserTurnWithAcp({
      goal: effectiveGoal,
      team,
      roles,
      resolvedMentions,
      historyMessages: effectiveHistoryMessages,
      skillContexts: safeWorkerSkillContexts,
      coordinatorSkillContexts: effectiveCoordinatorSkills,
      projectMemoryPrompt,
      workspaceSummary,
      schedulingGuidance,
      goalMode: effectiveGoalMode,
      orchestrationMode: effectiveOrchestrationMode,
      acpCommand: effectiveAcpCommand,
      projectRoot,
      runtimeMode,
      interactionMode: effInteractionMode,
      sessionGrants,
      scopeKey,
      onPermissionRequest,
      model,
      validatePlan,
      timeoutMs,
      onRegisterLive,
      onProgress,
      quotaWaitOptions,
    });
  }

  if (isSerializableHttpModel(model)) {
    return runMastraWorkerRequest('handleUserTurn', {
      goal: effectiveGoal,
      team,
      roles,
      resolvedMentions,
      historyMessages: effectiveHistoryMessages,
      skillContexts: safeWorkerSkillContexts,
      coordinatorSkillContexts: effectiveCoordinatorSkills,
      projectMemoryPrompt,
      workspaceSummary,
      goalMode: effectiveGoalMode,
      orchestrationMode: effectiveOrchestrationMode,
      interactionMode: effInteractionMode,
      model,
      timeoutMs,
    }, {
      onProgress,
      onRegisterLive,
    });
  }

  const { Agent, AgentController, InMemoryStore, createTool } = await loadMastraCore();
  let createdPlan = null;
  let lastPlanValidationError = null;
  let directReply = '';

  const tools = {
    list_agents: createTool({
      id: 'list_agents',
      description: 'List authorized agents, roles, and capabilities for this run.',
      inputSchema: z.object({}),
      execute: async () => team.map(({ id, name, vendor, capabilities }) => ({
        id,
        name,
        vendor,
        capabilities,
        roles: summarizeRolesForAgent(roles, id),
      })),
    }),
    create_plan: createTool({
      id: 'create_plan',
      description: 'Delegate work by recording a validated structured task plan with owners, roles, dependencies, and acceptance criteria.',
      inputSchema: planSchema,
      execute: async input => {
        try {
          const tasks = validatePlan(input, team, {
            roles,
            resolvedMentions,
            orchestrationMode: effectiveOrchestrationMode,
            enforceReadOnly: effectiveOrchestrationMode && isPlanOnly,
          });
          createdPlan = tasks;
          lastPlanValidationError = null;
          return { accepted: true, taskIds: tasks.map(t => t.id) };
        } catch (err) {
          if (effectiveOrchestrationMode) {
            lastPlanValidationError = err;
            return {
              accepted: false,
              error: err?.message || '计划校验失败',
              retryHint: '请根据上述校验错误修正 tasks（review/plan 必须 read-only，所有 workspace-write 任务必须被后续只读 review 的 dependsOn 依赖链覆盖）后重新调用 create_plan。',
            };
          }
          throw err;
        }
      },
    }),
  };

  const mustDelegate = effectiveOrchestrationMode || resolvedMentions.length > 0 || (effectiveGoalMode && team.length > 0);
  const mentionPrompt = resolvedMentions.length
    ? `\n用户明确指派了以下成员（必须调用 create_plan 委派给对应执行者，禁止静默替换）：${resolvedMentions.map(m => `${m.label} -> agentId="${m.agentId}"${m.roleId ? ` (roleId="${m.roleId}")` : ''}`).join('；')}。`
    : '';
  const skillsPrompt = safeWorkerSkillContexts.length
    ? `\n【本次启用的技能 Skills】\n${safeWorkerSkillContexts.map(s => `### ${s.name}\n${s.instructions.slice(0, 1500)}`).join('\n\n')}`
    : '';
  const memoryPrompt = typeof projectMemoryPrompt === 'string' && projectMemoryPrompt.trim()
    ? `\n${projectMemoryPrompt.trim().slice(0, 4800)}`
    : '';
  const workspacePrompt = typeof workspaceSummary === 'string' && workspaceSummary.trim()
    ? `\n${workspaceSummary.trim()}`
    : '';
  const schedulingPrompt = schedulingGuidance;
  const goalPrompt = effectiveGoalMode
    ? '\n【/goal 持续自治目标模式】请将目标拆解为完整、可闭环验证的子任务并准备由监督循环持续推进直到达成。'
    : '';
  const orchestrationPrompt = buildOrchestrationCoordinatorGuidance({
    orchestrationMode: effectiveOrchestrationMode,
    interactionMode: effInteractionMode,
    coordinatorSkillContexts: effectiveCoordinatorSkills,
    team,
    roles,
  });

  const historyText = effectiveHistoryMessages.slice(-8)
    .map(m => `${m.role === 'user' ? '用户' : 'Orca'}: ${m.content.slice(0, 400)}`)
    .join('\n');

  const supervisor = new Agent({
    id: 'super-agent-router',
    name: 'Orca',
    model,
    instructions:
      '你是用户的私人 AI 管家（Orca），随时响应用户的对话、咨询、状态查询与团队管理指令。\n' +
      '重要定位：你本身不是亲自写代码干活的人，而是帮用户管理手底下执行 Agent 的私人主管——不要动不动强行拆任务！\n' +
      (mustDelegate
        ? (effectiveOrchestrationMode
            ? '本次为显式 /orchestration 多智能体协作任务：必须先调用 list_agents，再调用 create_plan 生成包含清晰职责、无冲突并行拆分、显式依赖与独立验收审查的结构化任务计划后结束，严禁直接聊天回复。'
            : '本次需要委派手下执行：请先调用 list_agents，再调用 create_plan 生成清晰、可验收的结构化任务计划后结束。')
        : '请先自然判断用户意图：\n' +
          '- 日常对话、概念解答、方案讨论、头脑风暴、建议咨询或闲聊：直接用自然清晰的中文回答，绝对不要强行调用 create_plan。\n' +
          '- 明确需要工程落地、代码改造、深度审查、多步骤执行或明确要求安排手下去干活：先调用 list_agents，再调用 create_plan 委派给合适的手下（请依据工作区继承与并发原则合理设置 dependsOn）。') +
      mentionPrompt + workspacePrompt + schedulingPrompt + goalPrompt + orchestrationPrompt + skillsPrompt + memoryPrompt,
  });

  const controller = new AgentController({
    id: 'super-agent-router-controller',
    agent: supervisor,
    tools: team.length > 0 ? tools : {},
    storage: new InMemoryStore({ id: 'router-session' }),
    maxSteps: effectiveOrchestrationMode ? 6 : 4,
    modes: [{ id: 'route', name: '路由与规划', availableTools: team.length > 0 ? Object.keys(tools) : [] }],
  });

  try {
    await controller.init();
    const session = await controller.createSession({ resourceId: 'local-project' });
    for (const toolName of Object.keys(tools)) {
      if (team.length > 0) await session.permissions.setForTool({ toolName, policy: 'allow' });
    }

    const content = historyText ? `【近期对话】\n${historyText}\n\n【用户消息】\n${effectiveGoal}` : effectiveGoal;
    onProgress?.({ kind: 'stage', stage: 'waiting', label: effectiveOrchestrationMode ? '主导 Agent 正在拆解多智能体协作计划…' : '主 Agent 正在思考…' });
    const outcome = await runSteerableMastraSession({
      session,
      content,
      timeoutMs,
      onDelta: delta => onProgress?.({ kind: 'reply_delta', delta }),
      onSteerReset: () => {
        directReply = '';
        onProgress?.({ kind: 'reset' });
      },
      onRegisterLive,
    });
    directReply = outcome.text;

    if (createdPlan) {
      return { mode: 'orchestrate', plan: createdPlan, resolvedMentions, reply: directReply.trim() };
    }
    if (effectiveOrchestrationMode) {
      if (lastPlanValidationError) {
        throw createOrchestrationError(
          lastPlanValidationError.code || 'ORCHESTRATION_PLAN_INVALID',
          `协作计划校验失败：${lastPlanValidationError.message}`,
        );
      }
      throw createOrchestrationError('ORCHESTRATION_PLAN_REQUIRED', ORCHESTRATION_PLAN_REQUIRED_MESSAGE);
    }
    if (mustDelegate) {
      throw new Error('No validated plan created for explicit @mention delegation');
    }
    if (!directReply.trim()) {
      throw new Error('Empty supervisor response');
    }
    return { mode: 'direct', plan: null, resolvedMentions, reply: directReply.trim() };
  } finally {
    await controller.destroy();
  }
}

/**
 * Build a concise, evidence-backed digest of the current Run for the Supervisor Loop
 * (hard evidence: task states, real artifacts, diffs, test results, conflicts, pending approvals).
 */
export function buildEvidenceDigest(store, runId, { turnUsed = null, maxTurns = null } = {}) {
  const run = store.getRun(runId);
  const taskLines = run.tasks.map(t => {
    const snippet = t.result ? ` result="${String(t.result).replace(/\s+/g, ' ').slice(0, 260)}"` : '';
    return `- [${t.planKey}] taskId=${t.taskId} kind=${t.kind} mode=${t.mode || 'read-only'} owner=${t.agentId} state=${t.state} acceptance=${t.acceptanceState} deps=[${(t.dependsOn || []).join(',')}]${snippet}`;
  }).join('\n');

  const testArtifacts = run.artifacts.filter(a => a.kind === 'test_output').slice(-3);
  const testLines = testArtifacts.map(a =>
    `- test(${a.metadata?.command || 'auto'}) ok=${a.metadata?.ok} exit=${a.metadata?.exitCode} (${a.metadata?.durationMs}ms): "${String(a.content || '').replace(/\s+/g, ' ').slice(-320)}"`
  ).join('\n');

  const diffArtifacts = run.artifacts.filter(a => ['git_diff', 'integration_diff', 'merge_conflict'].includes(a.kind)).slice(-4);
  const diffLines = diffArtifacts.map(a =>
    `- ${a.kind} branch=${a.metadata?.branch || a.metadata?.integrationBranch || '-'} conflicts=[${(a.metadata?.conflicts || []).join(',')}] files=[${(a.metadata?.changedFiles || []).join(',')}]`
  ).join('\n');

  const pendingApprovals = run.approvals.filter(a => a.decision === 'pending');
  const pendingQuestions = (run.questions || []).filter(q => q.status === 'pending');
  const memPrompt = run.projectRoot && typeof store.getEffectiveProjectMemoryPrompt === 'function'
    ? store.getEffectiveProjectMemoryPrompt(run.projectRoot)
    : '';
  const turnBudgetNote = (Number.isInteger(turnUsed) && Number.isInteger(maxTurns))
    ? ` | supervisorTurns=${turnUsed}/${maxTurns}`
    : '';

  return [
    `Run ${run.runId} | status=${run.status} | workflowMode=${run.workflowMode || 'default'} | repairRounds=${run.repairRounds}/${store.policy.maxRepairRounds}${turnBudgetNote} | projectRoot=${run.projectRoot || 'none'}`,
    `目标: ${run.goal}`,
    memPrompt ? `\n${memPrompt.slice(0, 2400)}` : '',
    `\n【任务状态】\n${taskLines || '(无)'}`,
    testLines ? `\n【真实测试证据】\n${testLines}` : '',
    diffLines ? `\n【Git Diff 与冲突证据】\n${diffLines}` : '',
    pendingQuestions.length ? `\n【待用户答复提问】${pendingQuestions.map(q => `${q.taskId}:${q.question.slice(0, 120)}`).join('; ')}` : '',
    pendingApprovals.length ? `\n【待人工审批】${pendingApprovals.map(a => `${a.kind}:${a.title}`).join('; ')}` : '',
  ].filter(Boolean).join('\n');
}

/**
 * True Event-Driven Supervisor Loop:
 * Wakes Mastra AgentController on each milestone with real hard evidence (artifacts, diffs, tests)
 * so the Orca brain drives dispatch -> await -> test -> review -> targeted repair -> merge approval.
 */
export async function superviseRun({
  runId,
  model,
  teamIds = null,
  store,
  orchestrator,
  agents = null,
  maxTurns = 6,
  turnOffset = 0,
  timeoutMs = 120000,
  autopilotMode = undefined,
  runtimeMode = undefined,
  interactionMode = undefined,
  onRegisterLive = null,
  onReworkCreated = null,
  onProgress = null,
  quotaWaitOptions = null,
}) {
  if (!model) throw new Error('SUPERVISOR_MODEL_REQUIRED');
  const allAgents = agents ?? await listAgents();
  const initialRun = store.getRun(runId);
  const isOrchestration = initialRun.workflowMode === WORKFLOW_MODE_ORCHESTRATION;
  const effectiveTeamIds = Array.isArray(teamIds) && teamIds.length > 0
    ? teamIds
    : (isOrchestration
        ? [...new Set((initialRun.tasks || []).map(t => t.agentId).filter(Boolean))]
        : null);
  const team = allAgents.filter(a => a.canExecute && (!effectiveTeamIds || effectiveTeamIds.includes(a.id)));
  const allowedTeamIds = team.map(a => a.id);
  const allowedTeamSet = new Set(allowedTeamIds);
  const effectiveAgents = isOrchestration ? team : allAgents;
  const roles = store.listRoles();
  const resolvedAutopilot = typeof autopilotMode === 'boolean'
    ? autopilotMode
    : Boolean(orchestrator.isAutopilotForRun?.(initialRun));
  const effectiveAutopilot = isOrchestration ? false : resolvedAutopilot;
  const isPlanOnly = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE) === 'plan';
  const safeTurnOffset = Math.max(0, Number.isInteger(turnOffset) ? turnOffset : 0);

  if (isAcpSupervisorModel(model)) {
    return superviseRunWithAcp({
      runId,
      model,
      team,
      allAgents: effectiveAgents,
      roles,
      store,
      orchestrator,
      buildEvidenceDigest,
      validateAdditionalTasks,
      maxTurns,
      turnOffset: safeTurnOffset,
      timeoutMs,
      autopilotMode: effectiveAutopilot,
      runtimeMode,
      interactionMode,
      onRegisterLive,
      onReworkCreated,
      onProgress,
      quotaWaitOptions,
    });
  }

  let turns = 0;
  let lastSummary = '';
  let pausedForUserQuestion = false;
  let waitingForRunningTasks = false;
  let awaitingManualIntervention = false;
  let manualInterventionReason = null;
  let manualInterventionDetail = '';
  let budgetExhausted = false;
  const evaluatedAmbiguousIds = new Set();

  const recordManualStop = info => {
    if (!info) return;
    awaitingManualIntervention = true;
    manualInterventionReason = info.reason || 'manual_required';
    manualInterventionDetail = info.detail || '';
    if (info.reason === 'budget_exhausted' || info.reason === 'turn_budget_exhausted') {
      budgetExhausted = true;
    }
  };

  while (true) {
    let run = store.getRun(runId);
    if (['CANCELLED', 'CANCELLING', 'COMPLETED', 'REPAIR_LIMIT_REACHED', 'APPROVAL_REJECTED'].includes(run.status)) {
      break;
    }
    if (run.approvals.some(a => a.decision === 'pending') || run.tasks.some(t => t.state === 'WAITING_APPROVAL')) {
      break;
    }

    if (isOrchestration) {
      const preReview = evaluatePendingOrchestrationReviews({
        store,
        orchestrator,
        runId,
        allowedTeamIds,
        evaluatedAmbiguousIds,
        onReworkCreated,
      });
      if (preReview.manualIntervention) {
        recordManualStop(preReview.manualIntervention);
        break;
      }
      run = store.getRun(runId);
      if (['CANCELLED', 'CANCELLING', 'COMPLETED', 'REPAIR_LIMIT_REACHED', 'APPROVAL_REJECTED'].includes(run.status)) {
        break;
      }
      const hasPendingSteers = typeof store.hasPendingSteersForRun === 'function' && store.hasPendingSteersForRun(runId);
      if (!effectiveAutopilot && !hasPendingSteers && canRunMarkCompleted(run)) {
        break;
      }
    }

    const hasWaitingUserInput = Boolean(
      (run.questions || []).some(q => q.status === 'pending')
      || run.tasks.some(t => t.state === 'WAITING_USER_INPUT'),
    );
    const hasReadyNonMerge = run.tasks.some(t => t.state === 'READY' && t.kind !== 'merge');
    const hasRunningTasks = run.tasks.some(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state));
    const hasFailedOrInterrupted = run.tasks.some(t => ['FAILED', 'INTERRUPTED'].includes(t.state));

    if (hasWaitingUserInput && !hasReadyNonMerge) {
      pausedForUserQuestion = true;
      break;
    }
    if (isOrchestration && hasRunningTasks && !hasReadyNonMerge) {
      waitingForRunningTasks = true;
      break;
    }
    if (isOrchestration && hasFailedOrInterrupted && !hasReadyNonMerge && !hasRunningTasks) {
      const failedTask = run.tasks.find(t => ['FAILED', 'INTERRUPTED'].includes(t.state));
      recordManualStop({
        reason: 'task_failed',
        detail: `子任务（${failedTask?.planKey || failedTask?.taskId || '未知'}）执行${failedTask?.state === 'INTERRUPTED' ? '中断' : '失败'}，自动监督已停止且不会自动重试或合并。请排查任务详情后决定是否手动重试。`,
      });
      break;
    }

    if (safeTurnOffset + turns >= maxTurns) {
      if (isOrchestration && !canRunMarkCompleted(run)) {
        recordManualStop({
          reason: 'turn_budget_exhausted',
          detail: `自动监督已达到轮次预算上限（${safeTurnOffset + turns}/${maxTurns} 轮），已停止继续派发且不会自动批准或合并。请核查当前任务状态与审查结果后人工处理。`,
        });
      }
      break;
    }

    turns++;
    const effectiveTurnNo = safeTurnOffset + turns;

    const claimedSteers = typeof store.claimPendingSteersForRun === 'function'
      ? store.claimPendingSteersForRun(runId)
      : [];
    const steerNote = claimedSteers.length
      ? `\n\n【用户实时引导（高优先级，请立即据此调整方向）】\n${claimedSteers.map(s => `- ${s.content}`).join('\n')}`
      : '';

    let tookAction = false;
    let turnReply = '';
    const existingKeys = run.tasks.map(t => t.planKey);
    const dispatchOptions = {
      agents: effectiveAgents,
      ...(runtimeMode !== undefined ? { runtimeMode } : {}),
      ...(interactionMode !== undefined ? { interactionMode } : {}),
      ...(isOrchestration ? { allowedTeamIds, enforceReadOnly: isPlanOnly } : {}),
      autopilotMode: effectiveAutopilot,
    };
    const assertTaskInCurrentRun = tid => {
      const t = store.get(tid);
      if (t.runId !== runId) {
        const err = new Error(`Task ${tid} does not belong to run ${runId}`);
        err.code = 'TASK_RUN_MISMATCH';
        throw err;
      }
      return t;
    };
    const toolHandlers = {
      dispatch_parallel: async ({ taskIds }) => {
        tookAction = true;
        let dispatched;
        if (taskIds?.length) {
          const validIds = [];
          for (const tid of taskIds) {
            const t = assertTaskInCurrentRun(tid);
            if (isOrchestration) {
              if (t.kind === 'merge') {
                const err = new Error('ORCHESTRATION_MERGE_FORBIDDEN: 协作模式下禁止派发合并任务');
                err.code = 'ORCHESTRATION_MERGE_FORBIDDEN';
                throw err;
              }
              if (allowedTeamSet.size > 0 && !allowedTeamSet.has(t.agentId)) {
                const err = new Error(`TEAM_BOUNDARY_VIOLATION: 任务 ${t.planKey} 执行者 ${t.agentId} 超出冻结团队范围`);
                err.code = 'TEAM_BOUNDARY_VIOLATION';
                throw err;
              }
              if (isPlanOnly && t.mode === 'workspace-write') {
                const err = new Error('PLAN_MODE_WRITE_FORBIDDEN: Plan 模式下禁止派发写入任务');
                err.code = 'PLAN_MODE_WRITE_FORBIDDEN';
                throw err;
              }
            }
            if (t.state === 'READY') validIds.push(t.taskId);
          }
          dispatched = validIds.length ? await orchestrator.dispatchParallel(validIds, dispatchOptions) : [];
        } else {
          dispatched = await orchestrator.dispatchAllReady(runId, dispatchOptions);
        }
        if (!dispatched.length) return { dispatched: 0, settled: [], reviewEvaluations: [] };
        const settled = await orchestrator.awaitTasks(dispatched.map(d => d.taskId), { timeoutMs });
        let reviewEvaluations = [];
        if (isOrchestration) {
          const revCheck = evaluatePendingOrchestrationReviews({
            store,
            orchestrator,
            runId,
            allowedTeamIds,
            evaluatedAmbiguousIds,
            onReworkCreated,
          });
          reviewEvaluations = revCheck.evaluations;
          if (revCheck.manualIntervention) {
            recordManualStop(revCheck.manualIntervention);
          }
        }
        return {
          dispatched: dispatched.length,
          settled: settled.map(t => ({
            taskId: t.taskId,
            planKey: t.planKey,
            kind: t.kind,
            state: t.state,
            acceptanceState: store.get(t.taskId).acceptanceState,
            result: String(t.result || '').slice(0, 400),
          })),
          ...(reviewEvaluations.length
            ? {
                reviewEvaluations: reviewEvaluations.map(ev => ({
                  taskId: ev.taskId,
                  planKey: ev.planKey,
                  verdict: ev.verdict,
                  passed: ev.passed,
                  ambiguous: Boolean(ev.ambiguous),
                  repairTaskKey: ev.repairTask?.planKey ?? null,
                  reReviewTaskKey: ev.reReviewTask?.planKey ?? null,
                  repairLimitReached: Boolean(ev.repairLimitReached),
                  budgetExhausted: Boolean(ev.budgetExhausted),
                  reason: ev.reason || null,
                })),
              }
            : {}),
        };
      },
      run_workspace_tests: async ({ command, taskId }) => {
        tookAction = true;
        if (taskId) assertTaskInCurrentRun(taskId);
        const latestRun = store.getRun(runId);
        const ws = taskId
          ? latestRun.workspaces.find(w => w.taskId === taskId)
          : latestRun.workspaces.filter(w => w.status === 'INTEGRATED' || w.status === 'COMPLETED').at(-1);
        const cwd = ws?.rootPath || latestRun.projectRoot;
        if (!cwd) return { ok: false, skipped: true, output: 'No workspace directory available' };
        const res = await runWorkspaceTests({
          cwd,
          command: command || null,
          store,
          runId,
          taskId: taskId || null,
          workspaceId: ws?.id ?? null,
          branch: ws?.branch ?? null,
          headCommit: ws?.headCommit ?? null,
        });
        return { ok: res.ok, skipped: res.skipped, exitCode: res.exitCode, command: res.command, output: res.output.slice(-1500) };
      },
      add_tasks: async input => {
        tookAction = true;
        const validated = validateAdditionalTasks(input, existingKeys, team, {
          roles,
          orchestrationMode: isOrchestration,
          enforceReadOnly: isOrchestration && isPlanOnly,
          requireReviewForWrites: isOrchestration,
          maxTasksPerRun: store.policy?.maxTasksPerRun,
        });
        const appended = store.appendTasksToRun(runId, validated);
        for (const t of appended) existingKeys.push(t.planKey);
        return { added: appended.map(t => ({ taskId: t.taskId, planKey: t.planKey, state: t.state })) };
      },
      request_review: async input => {
        tookAction = true;
        const { reviewTask, integration } = await orchestrator.requestReview(runId, {
          ...(input || {}),
          agents: effectiveAgents,
          ...(isOrchestration ? { allowedTeamIds } : {}),
        });
        await orchestrator.dispatchTask(reviewTask.taskId, dispatchOptions);
        const [settled] = await orchestrator.awaitTasks([reviewTask.taskId], { timeoutMs });
        let outcome = { passed: false, verdict: 'failed', repairTask: null };
        if (settled.state === 'SUCCEEDED') {
          if (isOrchestration) {
            const revCheck = evaluatePendingOrchestrationReviews({
              store,
              orchestrator,
              runId,
              allowedTeamIds,
              evaluatedAmbiguousIds,
              onReworkCreated,
            });
            outcome = revCheck.evaluations.find(e => e.taskId === reviewTask.taskId)
              || orchestrator.evaluateReviewOutcome(reviewTask.taskId, { strictVerdict: true, autoCreateRepair: false });
            if (revCheck.manualIntervention) {
              recordManualStop(revCheck.manualIntervention);
            }
          } else {
            outcome = orchestrator.evaluateReviewOutcome(reviewTask.taskId, { autoCreateRepair: false });
          }
        }
        return {
          reviewTaskKey: reviewTask.planKey,
          state: settled.state,
          passed: outcome.passed,
          verdict: outcome.verdict || (outcome.passed ? 'passed' : 'changes_requested'),
          ambiguous: Boolean(outcome.ambiguous),
          repairTaskKey: outcome.repairTask?.planKey ?? null,
          reReviewTaskKey: outcome.reReviewTask?.planKey ?? null,
          conflicts: integration?.conflicts ?? [],
          reviewResult: String(settled.result || '').slice(0, 600),
        };
      },
      request_merge: async ({ targetBranch }) => {
        if (isOrchestration) {
          const err = new Error('ORCHESTRATION_MERGE_FORBIDDEN: /orchestration 自动监督禁止自动批准或发起合并，请交由用户人工确认。');
          err.code = 'ORCHESTRATION_MERGE_FORBIDDEN';
          throw err;
        }
        tookAction = true;
        const res = await orchestrator.requestMerge(runId, { targetBranch, autopilotMode: effectiveAutopilot });
        if (res.autoMerged) {
          return {
            waitingApproval: false,
            autoMerged: true,
            mergedCommit: res.mergedCommit,
            targetBranch: res.targetBranch,
            approvalId: res.approval.id,
          };
        }
        return { waitingApproval: true, approvalId: res.approval.id, title: res.approval.title };
      },
      get_task_result: async ({ taskId }) => {
        const t = assertTaskInCurrentRun(taskId);
        const arts = store.listArtifacts(runId, taskId).map(a => ({
          kind: a.kind, sha256: a.sha256.slice(0, 12), content: String(a.content || '').slice(0, 1200),
        }));
        return { planKey: t.planKey, state: t.state, acceptanceState: t.acceptanceState, result: String(t.result || '').slice(0, 1500), artifacts: arts };
      },
    };

    const digest = buildEvidenceDigest(store, runId, { turnUsed: effectiveTurnNo, maxTurns }) + steerNote;
    if (isSerializableHttpModel(model)) {
      const outcome = await runMastraWorkerRequest('superviseTurn', {
        digest,
        turnNo: effectiveTurnNo,
        autopilotMode: effectiveAutopilot,
        isOrchestration,
        model,
        timeoutMs,
      }, {
        toolHandlers,
        onRegisterLive,
      });
      turnReply = outcome?.text || '';
    } else {
      const { Agent, AgentController, InMemoryStore, createTool } = await loadMastraCore();
      const tools = {
        dispatch_parallel: createTool({
          id: 'dispatch_parallel',
          description: 'Dispatch all or specific READY tasks concurrently and wait until they settle.',
          inputSchema: z.object({ taskIds: z.array(z.string()).optional() }),
          execute: toolHandlers.dispatch_parallel,
        }),
        run_workspace_tests: createTool({
          id: 'run_workspace_tests',
          description: 'Run allowlisted project/worktree tests to collect real test_output evidence.',
          inputSchema: z.object({ command: z.string().optional(), taskId: z.string().optional() }),
          execute: toolHandlers.run_workspace_tests,
        }),
        add_tasks: createTool({
          id: 'add_tasks',
          description: 'Append targeted repair or follow-up tasks based on real test/review findings.',
          inputSchema: planSchema,
          execute: toolHandlers.add_tasks,
        }),
        request_review: createTool({
          id: 'request_review',
          description: 'Create and run an independent Reviewer task on completed tasks, returning its real review outcome.',
          inputSchema: z.object({
            objective: z.string().optional(),
            acceptance: z.string().optional(),
            targetTaskIds: z.array(z.string()).optional(),
            reviewerAgentId: z.string().optional(),
          }),
          execute: toolHandlers.request_review,
        }),
        ...(!isOrchestration
          ? {
              request_merge: createTool({
                id: 'request_merge',
                description: 'Create an approval-gated Git merge request bound to actionDigest (never merges without user approval).',
                inputSchema: z.object({ targetBranch: z.string().optional() }),
                execute: toolHandlers.request_merge,
              }),
            }
          : {}),
        get_task_result: createTool({
          id: 'get_task_result',
          description: 'Inspect full output and artifacts of a specific task.',
          inputSchema: z.object({ taskId: z.string() }),
          execute: toolHandlers.get_task_result,
        }),
      };

      const supervisor = new Agent({
        id: 'super-agent-supervisor-loop',
        name: 'Orca',
        model,
        instructions:
          '你是常驻 Orca 监督主循环（Loop(Model, Harness, Context(AgentRefs))）。\n' +
          '根据当前 Run 的真实状态与硬证据自主决定下一步：\n' +
          '1. 有 READY 任务（包括已规划好的独立只读 review 或返工 repair 任务）时，优先调用 dispatch_parallel 执行并等待结果，不要重复创建同类任务。\n' +
          '2. 执行任务完成后，如有本地代码目录可调用 run_workspace_tests 获取真实测试证据；若测试失败，分析报错并调用 add_tasks 创建精准修复任务。\n' +
          '3. 若尚未规划独立审查任务，测试/产出就绪后调用 request_review 发起独立审查；注意 reviewer 进程成功（SUCCEEDED）不等于评审通过，必须以 acceptance=passed 为准。\n' +
          (isOrchestration
            ? '4. 【/orchestration 模式】严禁自动批准、自动合并或自动验收交付（即使全局开启了无人值守也不可合并）；审查通过后直接用简洁中文汇报结论即可。\n'
            : (effectiveAutopilot
                ? '4. 【无人值守模式已开启】测试与审查通过且存在可合并 Git 分支时，请调用 request_merge 完成本地自动合并并归档交付（系统保护未提交改动且永不 git push），切勿停下来等待人工点击。\n'
                : '4. 审查通过且存在可合并的 Git 分支时，调用 request_merge 生成合并审批单后停止等待用户批准。\n')) +
          '5. 若全部完成、等待审批、等待用户答复或需要人工介入，不调用工具，直接用简洁中文汇报结论。',
      });

      const controller = new AgentController({
        id: `super-agent-loop-${effectiveTurnNo}`,
        agent: supervisor,
        tools,
        storage: new InMemoryStore({ id: `loop-${effectiveTurnNo}` }),
        maxSteps: 6,
        modes: [{ id: 'supervise', name: '监督编排', availableTools: Object.keys(tools) }],
      });

      try {
        await controller.init();
        const session = await controller.createSession({ resourceId: 'local-project' });
        for (const toolName of Object.keys(tools)) {
          await session.permissions.setForTool({ toolName, policy: 'allow' });
        }

        const outcome = await runSteerableMastraSession({
          session,
          content: digest,
          timeoutMs,
          onSteerReset: () => { turnReply = ''; },
          onRegisterLive,
        });
        turnReply = outcome.text;
      } finally {
        await controller.destroy();
      }
    }

    if (turnReply.trim()) {
      lastSummary = turnReply.trim();
      const latest = store.getRun(runId);
      if (latest.conversationId) {
        store.addMessage({
          conversationId: latest.conversationId,
          runId,
          role: 'assistant',
          content: lastSummary,
          metadata: { kind: 'supervisor_turn', turn: effectiveTurnNo },
        });
      }
    }

    if (isOrchestration && !awaitingManualIntervention) {
      const postReview = evaluatePendingOrchestrationReviews({
        store,
        orchestrator,
        runId,
        allowedTeamIds,
        evaluatedAmbiguousIds,
        onReworkCreated,
      });
      if (postReview.manualIntervention) {
        recordManualStop(postReview.manualIntervention);
      }
    }
    if (awaitingManualIntervention) break;

    const postTurnRun = store.getRun(runId);
    if (['CANCELLED', 'CANCELLING', 'COMPLETED', 'REPAIR_LIMIT_REACHED', 'APPROVAL_REJECTED'].includes(postTurnRun.status)) {
      break;
    }
    if (postTurnRun.approvals.some(a => a.decision === 'pending') || postTurnRun.tasks.some(t => t.state === 'WAITING_APPROVAL')) {
      break;
    }

    const postWaitingQuestion = Boolean(
      (postTurnRun.questions || []).some(q => q.status === 'pending')
      || postTurnRun.tasks.some(t => t.state === 'WAITING_USER_INPUT'),
    );
    const postHasReady = postTurnRun.tasks.some(t => t.state === 'READY' && t.kind !== 'merge');
    const postHasRunning = postTurnRun.tasks.some(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state));
    const postHasFailedOrInterrupted = postTurnRun.tasks.some(t => ['FAILED', 'INTERRUPTED'].includes(t.state));

    if (postWaitingQuestion && !postHasReady) {
      pausedForUserQuestion = true;
      break;
    }
    if (isOrchestration && postHasRunning && !postHasReady) {
      waitingForRunningTasks = true;
      break;
    }
    if (isOrchestration && postHasFailedOrInterrupted && !postHasReady && !postHasRunning) {
      const failedTask = postTurnRun.tasks.find(t => ['FAILED', 'INTERRUPTED'].includes(t.state));
      recordManualStop({
        reason: 'task_failed',
        detail: `子任务（${failedTask?.planKey || failedTask?.taskId || '未知'}）执行${failedTask?.state === 'INTERRUPTED' ? '中断' : '失败'}，自动监督已停止且不会自动重试或合并。请排查任务详情后决定是否手动重试。`,
      });
      break;
    }

    const hasMoreSteers = typeof store.hasPendingSteersForRun === 'function' && store.hasPendingSteersForRun(runId);
    if (isOrchestration && !effectiveAutopilot && !hasMoreSteers && canRunMarkCompleted(postTurnRun)) {
      break;
    }
    if (safeTurnOffset + turns >= maxTurns) {
      if (isOrchestration && !canRunMarkCompleted(postTurnRun)) {
        recordManualStop({
          reason: 'turn_budget_exhausted',
          detail: `自动监督已达到轮次预算上限（${safeTurnOffset + turns}/${maxTurns} 轮），已停止继续派发且不会自动批准或合并。请核查当前任务状态与审查结果后人工处理。`,
        });
      }
      break;
    }
    if (!tookAction && !hasMoreSteers) break;
  }

  const finalRun = store.getRun(runId);
  if (
    !awaitingManualIntervention &&
    !pausedForUserQuestion &&
    !waitingForRunningTasks &&
    !budgetExhausted &&
    canRunMarkCompleted(finalRun)
  ) {
    store.setRunStatus(runId, 'COMPLETED');
  }
  const latestFinalRun = store.getRun(runId);
  if (latestFinalRun.status === 'COMPLETED' && !isOrchestration) {
    try {
      orchestrator.maybeAutoAcceptDelivery?.(runId, { autopilotMode: effectiveAutopilot });
    } catch {}
  }
  return {
    run: store.getRun(runId),
    turns,
    totalTurns: safeTurnOffset + turns,
    summary: lastSummary,
    pausedForUserQuestion,
    waitingForRunningTasks,
    awaitingManualIntervention,
    manualInterventionReason,
    manualInterventionDetail,
    budgetExhausted,
  };
}
