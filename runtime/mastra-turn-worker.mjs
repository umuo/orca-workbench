import { parentPort } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { summarizeRolesForAgent } from './roles.mjs';
import { validatePlan, DAG_SCHEDULING_GUIDANCE } from './planner.mjs';
import { runSteerableMastraSession } from './supervisor.mjs';
import { DEFAULT_INTERACTION_MODE, normalizeInteractionMode } from './permission-policy.mjs';
import { filterWorkerSkillContexts } from './skills.mjs';
import {
  ORCHESTRATION_NO_EXECUTORS_MESSAGE,
  ORCHESTRATION_PLAN_REQUIRED_MESSAGE,
  createOrchestrationError,
  buildOrchestrationCoordinatorGuidance,
} from './orchestration-directive.mjs';

let mastraCorePromise = null;

async function loadMastraCore() {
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

function serializeError(err) {
  return {
    message: err?.message || String(err || 'UNKNOWN_WORKER_ERROR'),
    code: err?.code || null,
    name: err?.name || 'Error',
  };
}

function deserializeError(info) {
  const err = new Error(info?.message || 'Host tool call failed');
  if (info?.code) err.code = info.code;
  if (info?.name) err.name = info.name;
  return err;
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

const liveHandles = new Map();
const pendingToolCalls = new Map();

function callHostTool(reqId, name, input) {
  const callId = randomUUID();
  return new Promise((resolve, reject) => {
    pendingToolCalls.set(callId, { resolve, reject });
    parentPort.postMessage({ type: 'tool_call', reqId, callId, name, input });
  });
}

function makeWorkerLiveHook(reqId) {
  return handle => {
    liveHandles.set(reqId, handle);
    parentPort.postMessage({ type: 'live_registered', reqId });
    return () => {
      if (liveHandles.get(reqId) === handle) liveHandles.delete(reqId);
      parentPort.postMessage({ type: 'live_unregistered', reqId });
    };
  };
}

async function runHandleUserTurn(reqId, payload) {
  const { Agent, AgentController, InMemoryStore, createTool } = await loadMastraCore();
  const {
    goal,
    team = [],
    roles = [],
    resolvedMentions = [],
    historyMessages = [],
    skillContexts = [],
    coordinatorSkillContexts = [],
    projectMemoryPrompt = '',
    workspaceSummary = '',
    goalMode = false,
    orchestrationMode = false,
    interactionMode = DEFAULT_INTERACTION_MODE,
    model,
    timeoutMs = 120000,
  } = payload;

  const isOrchestration = Boolean(orchestrationMode);
  if (isOrchestration && (!Array.isArray(team) || team.length === 0)) {
    throw createOrchestrationError('ORCHESTRATION_NO_EXECUTORS', ORCHESTRATION_NO_EXECUTORS_MESSAGE);
  }
  const effInteractionMode = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE);
  const isPlanOnly = effInteractionMode === 'plan';
  const effectiveGoalMode = isOrchestration ? false : Boolean(goalMode);
  const safeWorkerSkills = filterWorkerSkillContexts(skillContexts);

  let createdPlan = null;
  let lastPlanValidationError = null;
  let directReply = '';
  const emitProgress = evt => parentPort.postMessage({ type: 'progress', reqId, evt });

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
            orchestrationMode: isOrchestration,
            enforceReadOnly: isOrchestration && isPlanOnly,
          });
          createdPlan = tasks;
          lastPlanValidationError = null;
          return { accepted: true, taskIds: tasks.map(t => t.id) };
        } catch (err) {
          if (isOrchestration) {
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

  const mustDelegate = isOrchestration || resolvedMentions.length > 0 || (effectiveGoalMode && team.length > 0);
  const mentionPrompt = resolvedMentions.length
    ? `\n用户明确指派了以下成员（必须调用 create_plan 委派给对应执行者，禁止静默替换）：${resolvedMentions.map(m => `${m.label} -> agentId="${m.agentId}"${m.roleId ? ` (roleId="${m.roleId}")` : ''}`).join('；')}。`
    : '';
  const skillsPrompt = safeWorkerSkills.length
    ? `\n【本次启用的技能 Skills】\n${safeWorkerSkills.map(s => `### ${s.name}\n${s.instructions.slice(0, 1500)}`).join('\n\n')}`
    : '';
  const memoryPrompt = typeof projectMemoryPrompt === 'string' && projectMemoryPrompt.trim()
    ? `\n${projectMemoryPrompt.trim().slice(0, 4800)}`
    : '';
  const workspacePrompt = typeof workspaceSummary === 'string' && workspaceSummary.trim()
    ? `\n${workspaceSummary.trim()}`
    : '';
  const schedulingPrompt = team.length > 0 ? DAG_SCHEDULING_GUIDANCE : '';
  const goalPrompt = effectiveGoalMode
    ? '\n【/goal 持续自治目标模式】请将目标拆解为完整、可闭环验证的子任务并准备由监督循环持续推进直到达成。'
    : '';
  const orchestrationPrompt = buildOrchestrationCoordinatorGuidance({
    orchestrationMode: isOrchestration,
    interactionMode: effInteractionMode,
    coordinatorSkillContexts,
    team,
    roles,
  });

  const historyText = (isOrchestration ? [] : historyMessages).slice(-8)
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
        ? (isOrchestration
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
    maxSteps: isOrchestration ? 6 : 4,
    modes: [{ id: 'route', name: '路由与规划', availableTools: team.length > 0 ? Object.keys(tools) : [] }],
  });

  try {
    await controller.init();
    const session = await controller.createSession({ resourceId: 'local-project' });
    for (const toolName of Object.keys(tools)) {
      if (team.length > 0) await session.permissions.setForTool({ toolName, policy: 'allow' });
    }

    const content = historyText ? `【近期对话】\n${historyText}\n\n【用户消息】\n${goal}` : goal;
    emitProgress({ kind: 'stage', stage: 'waiting', label: isOrchestration ? '主导 Agent 正在拆解多智能体协作计划…' : '主 Agent 正在思考…' });
    const outcome = await runSteerableMastraSession({
      session,
      content,
      timeoutMs,
      onDelta: delta => emitProgress({ kind: 'reply_delta', delta }),
      onSteerReset: () => {
        directReply = '';
        emitProgress({ kind: 'reset' });
      },
      onRegisterLive: makeWorkerLiveHook(reqId),
    });
    directReply = outcome.text;

    if (createdPlan) {
      return { mode: 'orchestrate', plan: createdPlan, resolvedMentions, reply: directReply.trim() };
    }
    if (isOrchestration) {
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

async function runFollowUp(reqId, payload) {
  const { Agent, AgentController, InMemoryStore, createTool } = await loadMastraCore();
  const {
    taskSummary = '',
    recentHistory = '',
    followUpText,
    team = [],
    roles = [],
    resolvedMentions = [],
    skillContexts = [],
    projectMemoryPrompt = '',
    goalMode = false,
    model,
    timeoutMs = 120000,
  } = payload;

  let assistantReply = '';
  const emitProgress = evt => parentPort.postMessage({ type: 'progress', reqId, evt });

  const tools = {
    list_agents: createTool({
      id: 'list_agents',
      description: 'List available agents and role bindings for this run.',
      inputSchema: z.object({}),
      execute: async () => team.map(({ id, name, vendor }) => ({
        id,
        name,
        vendor,
        roles: summarizeRolesForAgent(roles, id),
      })),
    }),
    add_tasks: createTool({
      id: 'add_tasks',
      description: 'Append one or more new validated tasks to the current run. May depend on existing planKeys.',
      inputSchema: planSchema,
      execute: async input => callHostTool(reqId, 'add_tasks', input),
    }),
    send_task_instruction: createTool({
      id: 'send_task_instruction',
      description: 'Queue a follow-up instruction for an existing task by its planKey.',
      inputSchema: z.object({
        planKey: z.string(),
        instruction: z.string().trim().min(1).max(4000),
      }),
      execute: async input => callHostTool(reqId, 'send_task_instruction', input),
    }),
    request_review: createTool({
      id: 'request_review',
      description: 'Create an independent Reviewer task inspecting completed tasks in this run.',
      inputSchema: z.object({
        objective: z.string().optional(),
        acceptance: z.string().optional(),
      }),
      execute: async input => callHostTool(reqId, 'request_review', input),
    }),
  };

  const mentionHint = resolvedMentions.length
    ? `\n本次用户明确指派（禁止静默替换）：${resolvedMentions.map(m => `${m.label} -> agentId="${m.agentId}"${m.roleId ? ` (roleId="${m.roleId}")` : ''}`).join('；')}。`
    : '';
  const skillsHint = skillContexts.length
    ? `\n【启用技能 Skills】\n${skillContexts.map(s => `### ${s.name}\n${s.instructions.slice(0, 1200)}`).join('\n\n')}`
    : '';
  const memoryHint = typeof projectMemoryPrompt === 'string' && projectMemoryPrompt.trim()
    ? `\n${projectMemoryPrompt.trim().slice(0, 3600)}`
    : '';
  const goalHint = goalMode ? '\n【/goal 持续目标模式】请补充完整可验收的子任务以便持续自治闭环完成目标。' : '';

  const supervisor = new Agent({
    id: 'super-agent-followup',
    name: 'Orca',
    model,
    instructions:
      '你是用户的私人 AI 管家（Orca），正在多轮对话中随时响应用户并帮用户管理手底下的执行 Agent（你自己不亲自写代码干活）：\n' +
      '1. 日常追问、进度汇报、结果总结、思路讨论：直接用自然简洁的中文答复，不要强行调用写工具。\n' +
      '2. 需要新增工作或调整方案：调用 add_tasks 追加不重名的新子任务（可用 dependsOn 依赖已有 planKey）。\n' +
      '3. 需要给手下已有任务传话/补充指令：调用 send_task_instruction。\n' +
      '4. 需要独立验收审查：调用 request_review。\n' +
      '最后用自然简洁的中文向用户汇报。' + mentionHint + goalHint + skillsHint + memoryHint,
  });

  const controller = new AgentController({
    id: 'super-agent-followup-controller',
    agent: supervisor,
    tools,
    storage: new InMemoryStore({ id: 'followup-session' }),
    maxSteps: 5,
    modes: [{ id: 'coordinate', name: '协调', availableTools: Object.keys(tools) }],
  });

  try {
    await controller.init();
    const session = await controller.createSession({ resourceId: 'local-project' });
    for (const toolName of Object.keys(tools)) {
      await session.permissions.setForTool({ toolName, policy: 'allow' });
    }

    const prompt = [
      '【当前 Run 任务状态】',
      taskSummary || '(无任务)',
      recentHistory ? `\n【近期对话】\n${recentHistory}` : '',
      `\n【用户最新消息】\n${followUpText}`,
    ].filter(Boolean).join('\n');

    emitProgress({ kind: 'stage', stage: 'waiting', label: '主 Agent 正在思考…' });
    const outcome = await runSteerableMastraSession({
      session,
      content: prompt,
      timeoutMs,
      onDelta: delta => emitProgress({ kind: 'reply_delta', delta }),
      onSteerReset: () => {
        assistantReply = '';
        emitProgress({ kind: 'reset' });
      },
      onRegisterLive: makeWorkerLiveHook(reqId),
    });
    assistantReply = outcome.text;
    return { reply: assistantReply.trim() };
  } finally {
    await controller.destroy();
  }
}

async function runSuperviseTurn(reqId, payload) {
  const { Agent, AgentController, InMemoryStore, createTool } = await loadMastraCore();
  const {
    digest,
    turnNo = 1,
    autopilotMode = false,
    isOrchestration = false,
    model,
    timeoutMs = 120000,
  } = payload;

  const effectiveAutopilot = isOrchestration ? false : Boolean(autopilotMode);
  const tools = {
    dispatch_parallel: createTool({
      id: 'dispatch_parallel',
      description: 'Dispatch all or specific READY tasks concurrently and wait until they settle.',
      inputSchema: z.object({ taskIds: z.array(z.string()).optional() }),
      execute: async input => callHostTool(reqId, 'dispatch_parallel', input),
    }),
    run_workspace_tests: createTool({
      id: 'run_workspace_tests',
      description: 'Run allowlisted project/worktree tests to collect real test_output evidence.',
      inputSchema: z.object({ command: z.string().optional(), taskId: z.string().optional() }),
      execute: async input => callHostTool(reqId, 'run_workspace_tests', input),
    }),
    add_tasks: createTool({
      id: 'add_tasks',
      description: 'Append targeted repair or follow-up tasks based on real test/review findings.',
      inputSchema: planSchema,
      execute: async input => callHostTool(reqId, 'add_tasks', input),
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
      execute: async input => callHostTool(reqId, 'request_review', input),
    }),
    ...(!isOrchestration
      ? {
          request_merge: createTool({
            id: 'request_merge',
            description: 'Create an approval-gated Git merge request bound to actionDigest (never merges without user approval).',
            inputSchema: z.object({ targetBranch: z.string().optional() }),
            execute: async input => callHostTool(reqId, 'request_merge', input),
          }),
        }
      : {}),
    get_task_result: createTool({
      id: 'get_task_result',
      description: 'Inspect full output and artifacts of a specific task.',
      inputSchema: z.object({ taskId: z.string() }),
      execute: async input => callHostTool(reqId, 'get_task_result', input),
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
            ? '4. 【无人值守模式已开启】测试与审查通过且存在可合并 Git 分支时，请调用 request_merge 完成本地自动合并并验收（系统保护未提交改动且永不 git push），切勿停下来等待人工点击。\n'
            : '4. 审查通过且存在可合并的 Git 分支时，调用 request_merge 生成合并审批单后停止等待用户批准。\n')) +
      '5. 若全部完成、等待审批、等待用户答复或需要人工介入，不调用工具，直接用简洁中文汇报结论。',
  });

  const controller = new AgentController({
    id: `super-agent-loop-${turnNo}`,
    agent: supervisor,
    tools,
    storage: new InMemoryStore({ id: `loop-${turnNo}` }),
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
      onRegisterLive: makeWorkerLiveHook(reqId),
    });
    return { text: outcome.text || '', steered: Boolean(outcome.steered) };
  } finally {
    await controller.destroy();
  }
}

parentPort.on('message', async msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'prewarm') {
    try {
      await loadMastraCore();
      parentPort.postMessage({ type: 'ready' });
    } catch {}
    return;
  }

  if (msg.type === 'tool_result') {
    const pending = pendingToolCalls.get(msg.callId);
    if (!pending) return;
    pendingToolCalls.delete(msg.callId);
    if (msg.ok) pending.resolve(msg.result);
    else pending.reject(deserializeError(msg.error));
    return;
  }

  if (msg.type === 'abort') {
    try { liveHandles.get(msg.reqId)?.abortFn?.(); } catch {}
    return;
  }

  if (msg.type === 'steer') {
    try {
      const handle = liveHandles.get(msg.reqId);
      if (!handle || typeof handle.steerFn !== 'function') {
        const err = new Error('目标协调会话已结束，无法即时投递引导');
        err.code = 'STEER_TARGET_ENDED';
        throw err;
      }
      const res = await handle.steerFn(msg.text);
      parentPort.postMessage({ type: 'steer_result', callId: msg.callId, ok: true, result: res });
    } catch (err) {
      parentPort.postMessage({ type: 'steer_result', callId: msg.callId, ok: false, error: serializeError(err) });
    }
    return;
  }

  if (msg.type === 'run') {
    const { reqId, op, payload } = msg;
    try {
      let result;
      if (op === 'handleUserTurn') result = await runHandleUserTurn(reqId, payload);
      else if (op === 'followUp') result = await runFollowUp(reqId, payload);
      else if (op === 'superviseTurn') result = await runSuperviseTurn(reqId, payload);
      else throw new Error(`Unknown worker op: ${op}`);
      parentPort.postMessage({ type: 'result', reqId, result });
    } catch (err) {
      parentPort.postMessage({ type: 'error', reqId, error: serializeError(err) });
    } finally {
      liveHandles.delete(reqId);
    }
  }
});
