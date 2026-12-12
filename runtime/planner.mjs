import { z } from 'zod';
import { listAgents } from '../agents.mjs';
import { resolveMentions, summarizeRolesForAgent } from './roles.mjs';
import { runSteerableMastraSession, loadMastraCore } from './supervisor.mjs';
import { isSerializableHttpModel, runMastraWorkerRequest } from './mastra-worker-host.mjs';
import { DEFAULT_INTERACTION_MODE, normalizeInteractionMode } from './permission-policy.mjs';
import { WORKFLOW_MODE_ORCHESTRATION } from './orchestration-directive.mjs';
import {
  isAcpSupervisorModel,
  planWithAcpSupervisor,
  followUpWithAcpSupervisor,
} from './acp-supervisor.mjs';

function makeTool(def, toolFactory = null) {
  if (typeof toolFactory === 'function') return toolFactory(def);
  return {
    id: def.id,
    description: def.description,
    inputSchema: def.inputSchema,
    execute: async (input, ...rest) => {
      const parsed = def.inputSchema ? def.inputSchema.parse(input ?? {}) : input;
      return def.execute(parsed, ...rest);
    },
  };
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

const planSchema = z.object({
  tasks: z.array(taskSchema).min(1).max(12),
});

export const DAG_SCHEDULING_GUIDANCE =
  '\n【工作区继承与并行/顺序编排原则（严禁套用固定模板，请结合真实工作区与需求自行判断）】\n' +
  '- 并行（`dependsOn: []`）：同层无依赖的写入任务各自从同一基准提交检出**完全隔离**的 Git worktree 并行执行，彼此看不到对方尚未合入的新文件（若目录为空或需要共享基础骨架，不应盲目并行）。\n' +
  '- 顺序（`dependsOn: ["upstream_id"]`）：下游写入任务会自动继承上游任务的最新提交作为基准检出工作区，可直接读取并基于上游产物继续开发；若下游任务汇聚多个并行前置分支，系统会先自动预合入这些分支（存在冲突时会给出提示）。\n' +
  '- 请结合上方「工作区概况」及用户真实需求具体问题具体分析：\n' +
  '  1) 若项目已具备基础目录结构、共用配置或边界明确的模块，可让相互独立的子任务并行推进；\n' +
  '  2) 若项目尚为空目录，或后续任务依赖前置任务创建的脚手架、公共配置、接口契约或产物文件，请通过 `dependsOn` 串联前置准备任务，再安排后续任务并行或顺延执行。';

export function validatePlan(input, team, options = {}) {
  const { tasks } = planSchema.parse(input);
  const byId = new Map(tasks.map(task => [task.id, task]));
  if (byId.size !== tasks.length) throw new Error('Duplicate task ID');
  const resolvedMentions = options.resolvedMentions ?? [];
  const roleById = new Map((options.roles ?? []).map(r => [r.id, r]));

  const completed = new Set();
  const visiting = new Set();
  function visit(task) {
    if (completed.has(task.id)) return;
    if (visiting.has(task.id)) throw new Error('Cyclic dependencies');
    visiting.add(task.id);
    for (const id of task.dependsOn) {
      if (!byId.has(id)) throw new Error('Unknown dependency');
      visit(byId.get(id));
    }
    visiting.delete(task.id);
    completed.add(task.id);
  }

  // Enforce locked mention bindings (T02): if user explicitly mentioned a role,
  // tasks assigned to that role must use the exact locked agentId.
  const lockedRoleAgents = new Map();
  for (const m of resolvedMentions) {
    if (m.kind === 'role' && m.roleId) lockedRoleAgents.set(m.roleId, m.agentId);
  }

  const normalized = tasks.map(task => {
    const owner = team.find(a => a.id === task.agentId);
    if (!owner) throw new Error('Agent unavailable');
    const kind = task.kind || 'execute';
    if (options.orchestrationMode === true && kind === 'merge') {
      const err = new Error('协作规划阶段不能直接创建 merge 合并任务，合并需在验收后通过审批流程发起');
      err.code = 'ORCHESTRATION_PLAN_INVALID';
      throw err;
    }
    if (options.enforceReadOnly === true && task.mode === 'workspace-write') {
      const err = new Error('当前处于 Plan 仅规划模式，禁止创建 workspace-write 写入任务，请将所有任务 mode 设为 read-only');
      err.code = 'PLAN_MODE_WRITE_FORBIDDEN';
      throw err;
    }
    if (task.roleId && lockedRoleAgents.has(task.roleId)) {
      const expectedAgentId = lockedRoleAgents.get(task.roleId);
      if (task.agentId !== expectedAgentId) {
        throw new Error(`Role @${task.roleId} is locked to agent ${expectedAgentId}; silent substitution is forbidden`);
      }
    }
    visit(task);
    const role = task.roleId ? roleById.get(task.roleId) : null;
    const mode = options.enforceReadOnly === true
      ? 'read-only'
      : (task.mode || role?.mode || (kind === 'plan' || kind === 'review' ? 'read-only' : 'read-only'));
    if (options.orchestrationMode === true && (kind === 'review' || kind === 'plan') && mode === 'workspace-write') {
      const err = new Error(`协作规划中任务「${task.id}」的 kind 为 ${kind}，不允许使用 workspace-write 写入模式，请将其 mode 设为 read-only`);
      err.code = 'ORCHESTRATION_PLAN_INVALID';
      throw err;
    }
    return {
      ...task,
      kind,
      roleId: task.roleId ?? null,
      roleName: role?.name ?? null,
      mode,
      agent: owner.name,
      task: task.objective,
      state: task.dependsOn.length ? 'BLOCKED' : 'READY',
    };
  });

  if (options.orchestrationMode === true) {
    const writeTasks = normalized.filter(t => t.mode === 'workspace-write');
    if (writeTasks.length > 0) {
      const normalizedById = new Map(normalized.map(t => [t.id, t]));
      const readOnlyReviews = normalized.filter(t => t.kind === 'review' && t.mode === 'read-only');
      const coveredByReview = new Set();
      const collectAncestors = startId => {
        const stack = [...(normalizedById.get(startId)?.dependsOn || [])];
        while (stack.length > 0) {
          const depId = stack.pop();
          if (coveredByReview.has(depId)) continue;
          coveredByReview.add(depId);
          const depTask = normalizedById.get(depId);
          if (depTask?.dependsOn?.length) {
            for (const upstream of depTask.dependsOn) {
              if (!coveredByReview.has(upstream)) stack.push(upstream);
            }
          }
        }
      };
      for (const rev of readOnlyReviews) {
        collectAncestors(rev.id);
      }
      const uncoveredWrites = writeTasks.filter(t => !coveredByReview.has(t.id));
      if (uncoveredWrites.length > 0) {
        const err = new Error(
          `协作计划包含写入任务（${uncoveredWrites.map(t => t.id).join('、')}），但缺少依赖它们的下游只读独立审查任务（kind: "review", mode: "read-only"）；请补充覆盖这些写入任务依赖链的 review 任务。`,
        );
        err.code = 'ORCHESTRATION_PLAN_INVALID';
        throw err;
      }
    }
  }

  // Verify every explicitly mentioned agent/role appears in the validated plan (no silent drop/swap).
  for (const m of resolvedMentions) {
    const matched = normalized.some(t =>
      m.kind === 'role'
        ? (t.roleId === m.roleId && t.agentId === m.agentId) || t.agentId === m.agentId
        : t.agentId === m.agentId
    );
    if (!matched) {
      throw new Error(`Explicit mention ${m.label} must be assigned in the plan without silent substitution`);
    }
  }

  return normalized;
}

export function validateAdditionalTasks(input, existingPlanKeys, team, options = {}) {
  const { tasks } = planSchema.parse(input);
  const existingSet = new Set(existingPlanKeys);
  const byId = new Map();
  for (const task of tasks) {
    if (existingSet.has(task.id) || byId.has(task.id)) throw new Error(`Duplicate task ID: ${task.id}`);
    byId.set(task.id, task);
  }
  const resolvedMentions = options.resolvedMentions ?? [];
  const roleById = new Map((options.roles ?? []).map(r => [r.id, r]));
  const lockedRoleAgents = new Map();
  for (const m of resolvedMentions) {
    if (m.kind === 'role' && m.roleId) lockedRoleAgents.set(m.roleId, m.agentId);
  }

  const completed = new Set();
  const visiting = new Set();
  function visit(task) {
    if (completed.has(task.id)) return;
    if (visiting.has(task.id)) throw new Error('Cyclic dependencies');
    visiting.add(task.id);
    for (const depId of task.dependsOn) {
      if (existingSet.has(depId)) continue;
      if (!byId.has(depId)) throw new Error(`Unknown dependency: ${depId}`);
      visit(byId.get(depId));
    }
    visiting.delete(task.id);
    completed.add(task.id);
  }

  const normalized = tasks.map(task => {
    const owner = team.find(a => a.id === task.agentId);
    if (!owner) throw new Error('Agent unavailable');
    const kind = task.kind || 'execute';
    if (options.orchestrationMode === true && kind === 'merge') {
      const err = new Error('协作模式下禁止追加 merge 合并任务，合并需在验收后由人工发起审批');
      err.code = 'ORCHESTRATION_PLAN_INVALID';
      throw err;
    }
    if (options.enforceReadOnly === true && task.mode === 'workspace-write') {
      const err = new Error('当前处于 Plan 仅规划模式，禁止追加 workspace-write 写入任务');
      err.code = 'PLAN_MODE_WRITE_FORBIDDEN';
      throw err;
    }
    if (task.roleId && lockedRoleAgents.has(task.roleId)) {
      const expected = lockedRoleAgents.get(task.roleId);
      if (task.agentId !== expected) {
        throw new Error(`Role @${task.roleId} is locked to agent ${expected}; silent substitution is forbidden`);
      }
    }
    visit(task);
    const role = task.roleId ? roleById.get(task.roleId) : null;
    const mode = options.enforceReadOnly === true
      ? 'read-only'
      : (task.mode || role?.mode || 'read-only');
    if (options.orchestrationMode === true && (kind === 'review' || kind === 'plan') && mode === 'workspace-write') {
      const err = new Error(`协作模式下任务「${task.id}」的 kind 为 ${kind}，不允许使用 workspace-write 写入模式，必须为 read-only`);
      err.code = 'ORCHESTRATION_PLAN_INVALID';
      throw err;
    }
    return {
      ...task,
      kind,
      roleId: task.roleId ?? null,
      roleName: role?.name ?? null,
      mode,
      agent: owner.name,
      task: task.objective,
    };
  });

  if (Number.isInteger(options.maxTasksPerRun) && existingPlanKeys.length + normalized.length > options.maxTasksPerRun) {
    const err = new Error(`追加后任务总数将超过单次运行上限（${existingPlanKeys.length + normalized.length}/${options.maxTasksPerRun}）`);
    err.code = 'BUDGET_TASKS_EXCEEDED';
    throw err;
  }

  if (options.orchestrationMode === true && options.requireReviewForWrites === true) {
    const writeTasks = normalized.filter(t => t.kind !== 'review' && t.kind !== 'merge' && (t.mode === 'workspace-write' || t.kind === 'repair'));
    if (writeTasks.length > 0) {
      const normalizedById = new Map(normalized.map(t => [t.id, t]));
      const readOnlyReviews = normalized.filter(t => t.kind === 'review' && t.mode === 'read-only');
      const coveredByReview = new Set();
      const collectAncestors = startId => {
        const stack = [...(normalizedById.get(startId)?.dependsOn || [])];
        while (stack.length > 0) {
          const depId = stack.pop();
          if (coveredByReview.has(depId)) continue;
          coveredByReview.add(depId);
          const depTask = normalizedById.get(depId);
          if (depTask?.dependsOn?.length) {
            for (const upstream of depTask.dependsOn) {
              if (!coveredByReview.has(upstream)) stack.push(upstream);
            }
          }
        }
      };
      for (const rev of readOnlyReviews) {
        collectAncestors(rev.id);
      }
      const uncoveredWrites = writeTasks.filter(t => !coveredByReview.has(t.id));
      if (uncoveredWrites.length > 0) {
        const err = new Error(
          `协作模式下追加的写入/返工任务（${uncoveredWrites.map(t => t.id).join('、')}）必须同时包含覆盖它们的下游只读独立审查任务（kind: "review", mode: "read-only"）。`,
        );
        err.code = 'ORCHESTRATION_PLAN_INVALID';
        throw err;
      }
    }
  }

  for (const m of resolvedMentions) {
    const matched = normalized.some(t =>
      m.kind === 'role'
        ? (t.roleId === m.roleId && t.agentId === m.agentId) || t.agentId === m.agentId
        : t.agentId === m.agentId
    );
    if (!matched) {
      throw new Error(`Explicit mention ${m.label} must be assigned in added tasks without silent substitution`);
    }
  }
  return normalized;
}

export function planningTools(team, accept, options = {}) {
  const roles = options.roles ?? [];
  const resolvedMentions = options.resolvedMentions ?? [];
  const toolFactory = options.createTool ?? null;
  return {
    list_agents: makeTool({
      id: 'list_agents',
      description: 'List the agents, roles, and capabilities authorized for this run.',
      inputSchema: z.object({}),
      execute: async () => team.map(({ id, name, vendor, capabilities }) => ({
        id,
        name,
        ...(vendor ? { vendor } : {}),
        ...(capabilities ? { capabilities } : {}),
        ...(roles.length ? { roles: summarizeRolesForAgent(roles, id) } : {}),
      })),
    }, toolFactory),
    create_plan: makeTool({
      id: 'create_plan',
      description: 'Record a validated task plan with owners, roles, dependencies, and acceptance criteria.',
      inputSchema: planSchema,
      execute: async input => {
        const tasks = validatePlan(input, team, { roles, resolvedMentions });
        accept(tasks);
        return { accepted: true, taskIds: tasks.map(t => t.id) };
      },
    }, toolFactory),
  };
}

/**
 * Full 12-tool TDD §7.2 Mastra orchestration tool suite.
 * Uses the exact same thin product orchestration layer — no second implementation.
 */
export function createOrchestrationTools({ store, orchestrator, team, roles = [], resolvedMentions = [], onPlan, createTool: toolFactory = null }) {
  const base = planningTools(team, tasks => { if (onPlan) onPlan(tasks); }, { roles, resolvedMentions, createTool: toolFactory });
  return {
    ...base,
    dispatch_task: makeTool({
      id: 'dispatch_task',
      description: 'Submit a single READY task for execution (non-blocking). Returns attemptId.',
      inputSchema: z.object({
        taskId: z.string(),
        idempotencyKey: z.string().optional(),
      }),
      execute: async ({ taskId, idempotencyKey }) => orchestrator.dispatchTask(taskId, { idempotencyKey }),
    }, toolFactory),
    dispatch_parallel: makeTool({
      id: 'dispatch_parallel',
      description: 'Validate and submit multiple independent READY tasks concurrently.',
      inputSchema: z.object({
        taskIds: z.array(z.string()).min(1).max(8),
        idempotencyPrefix: z.string().optional(),
      }),
      execute: async ({ taskIds, idempotencyPrefix }) => orchestrator.dispatchParallel(taskIds, { idempotencyPrefix }),
    }, toolFactory),
    get_task_status: makeTool({
      id: 'get_task_status',
      description: 'Query task state, acceptanceState, waiting reason, and latest activity.',
      inputSchema: z.object({ taskId: z.string() }),
      execute: async ({ taskId }) => {
        const t = store.get(taskId);
        return {
          taskId: t.taskId,
          planKey: t.planKey,
          state: t.state,
          acceptanceState: t.acceptanceState,
          waitingReason: t.waitingReason,
          sessionRef: t.sessionRef,
          activity: t.activity,
        };
      },
    }, toolFactory),
    get_task_result: makeTool({
      id: 'get_task_result',
      description: 'Return structured task summary and associated Artifact references.',
      inputSchema: z.object({ taskId: z.string() }),
      execute: async ({ taskId }) => {
        const t = store.get(taskId);
        const artifacts = store.listArtifacts(t.runId, taskId).map(({ id, kind, uri, sha256, metadata }) => ({
          id, kind, uri, sha256, metadata,
        }));
        return { taskId, state: t.state, acceptanceState: t.acceptanceState, result: t.result, artifacts };
      },
    }, toolFactory),
    await_tasks: makeTool({
      id: 'await_tasks',
      description: 'Wait via persistent event notification until target tasks finish or require approval (no polling).',
      inputSchema: z.object({
        taskIds: z.array(z.string()).min(1).max(12),
        timeoutMs: z.number().int().min(1000).max(300000).optional(),
      }),
      execute: async ({ taskIds, timeoutMs }) => orchestrator.awaitTasks(taskIds, { timeoutMs }),
    }, toolFactory),
    send_message: makeTool({
      id: 'send_message',
      description: 'Steer an active agent if supported, otherwise queue instruction for the next turn.',
      inputSchema: z.object({ taskId: z.string(), text: z.string().min(1).max(8000) }),
      execute: async ({ taskId, text }) => orchestrator.sendMessage(taskId, text),
    }, toolFactory),
    request_review: makeTool({
      id: 'request_review',
      description: 'Create an independent Reviewer task receiving real artifacts, diff, and acceptance criteria.',
      inputSchema: z.object({
        runId: z.string(),
        targetTaskIds: z.array(z.string()).min(1),
        reviewerAgentId: z.string().optional(),
        objective: z.string().optional(),
        acceptance: z.string().optional(),
      }),
      execute: async input => orchestrator.requestReview(input.runId, input),
    }, toolFactory),
    request_merge: makeTool({
      id: 'request_merge',
      description: 'Generate an integration merge plan and request explicit user approval before merging.',
      inputSchema: z.object({
        runId: z.string(),
        targetBranch: z.string().optional(),
      }),
      execute: async ({ runId, targetBranch }) => orchestrator.requestMerge(runId, { targetBranch }),
    }, toolFactory),
    cancel_task: makeTool({
      id: 'cancel_task',
      description: 'Request cancellation of a task and wait for confirmation.',
      inputSchema: z.object({ taskId: z.string() }),
      execute: async ({ taskId }) => orchestrator.cancelTask(taskId),
    }, toolFactory),
    retry_task: makeTool({
      id: 'retry_task',
      description: 'Create a new attempt for a FAILED or INTERRUPTED task with optimistic version check.',
      inputSchema: z.object({
        taskId: z.string(),
        expectedVersion: z.number().int().optional(),
      }),
      execute: async ({ taskId, expectedVersion }) => orchestrator.retryTask(taskId, { expectedVersion }),
    }, toolFactory),
  };
}

export async function allocate(goal, ids, model, options = {}) {
  z.string().trim().min(1).max(16000).parse(goal);
  z.array(z.string()).min(1).max(16).parse(ids);
  const allAgents = options.agents ?? await listAgents();
  const roles = options.roles ?? [];
  const mentions = options.mentions ?? [];

  // Enforce T02 before calling the LLM: any unavailable explicit @Role or @Agent fails immediately.
  const resolvedMentions = resolveMentions(mentions, roles, allAgents, ids);

  const team = allAgents.filter(a => a.canExecute && ids.includes(a.id));
  if (!team.length) throw new Error('No eligible agents');
  if (!model) throw new Error('SUPERVISOR_MODEL_REQUIRED');
  return planWithSession(goal, team, model, { roles, resolvedMentions, timeoutMs: options.timeoutMs });
}

export async function planWithSession(goal, team, model, options = {}) {
  if (isAcpSupervisorModel(model)) {
    return planWithAcpSupervisor(goal, team, model, {
      roles: options.roles ?? [],
      resolvedMentions: options.resolvedMentions ?? [],
      validatePlan,
      timeoutMs: options.timeoutMs ?? 120000,
    });
  }
  const { Agent, AgentController, InMemoryStore, createTool } = await loadMastraCore();
  let plan;
  const roles = options.roles ?? [];
  const resolvedMentions = options.resolvedMentions ?? [];
  const tools = planningTools(team, tasks => { plan = tasks; }, { roles, resolvedMentions, createTool });

  const mentionPrompt = resolvedMentions.length
    ? `\n用户明确指定的角色/执行者（禁止静默替换）：${resolvedMentions.map(m => `${m.label} -> agentId="${m.agentId}"${m.roleId ? ` (roleId="${m.roleId}")` : ''}`).join('；')}。`
    : '';

  const supervisor = new Agent({
    id: 'super-agent',
    name: 'Orca',
    model,
    instructions:
      '你是 Orca 主协调器，负责拆解目标并制定结构化任务计划。' +
      '先调用 list_agents 查看本次授权成员与职位，再调用 create_plan 提交结构化任务列表（包含 id、agentId、可选 roleId/kind/mode、具体目标 objective、验收标准 acceptance 与依赖 dependsOn）。' +
      '独立任务应不互相依赖以便并行执行；需要前置规划/接口契约的任务用 dependsOn 串联；仅分配给本次授权成员。提交计划后结束。' +
      mentionPrompt,
  });

  const controller = new AgentController({
    id: 'super-agent-controller',
    agent: supervisor,
    tools,
    storage: new InMemoryStore({ id: 'planning-session' }),
    maxSteps: 4,
    modes: [{ id: 'plan', name: '规划', availableTools: Object.keys(tools) }],
  });

  try {
    await controller.init();
    const session = await controller.createSession({ resourceId: 'local-project' });
    for (const toolName of Object.keys(tools)) {
      await session.permissions.setForTool({ toolName, policy: 'allow' });
    }
    const timeout = setTimeout(() => session.abort(), options.timeoutMs ?? 120000);
    try {
      await session.sendMessage({ content: goal, untilIdle: true });
    } finally {
      clearTimeout(timeout);
    }
    if (!plan) throw new Error('No validated plan');
    return plan;
  } finally {
    await controller.destroy();
  }
}

/**
 * Multi-turn follow-up conversation inside an existing Run.
 * Supervisor can reply directly, append validated new tasks, queue task instructions, or request review.
 */
export async function followUpWithSession({
  run,
  messages = [],
  followUpText,
  team,
  roles = [],
  resolvedMentions = [],
  skillContexts = [],
  projectMemoryPrompt = '',
  goalMode = false,
  projectRoot = null,
  runtimeMode = null,
  interactionMode = null,
  sessionGrants = null,
  scopeKey = null,
  onPermissionRequest = null,
  model,
  store,
  orchestrator,
  timeoutMs = 120000,
  onRegisterLive = null,
  onProgress = null,
}) {
  z.string().trim().min(1).max(16000).parse(followUpText);
  if (!model) throw new Error('SUPERVISOR_MODEL_REQUIRED');

  if (isAcpSupervisorModel(model)) {
    return followUpWithAcpSupervisor({
      run,
      messages,
      followUpText,
      team,
      roles,
      resolvedMentions,
      skillContexts,
      projectMemoryPrompt,
      goalMode,
      projectRoot,
      runtimeMode,
      interactionMode,
      sessionGrants,
      scopeKey,
      onPermissionRequest,
      model,
      store,
      orchestrator,
      validateAdditionalTasks,
      timeoutMs,
      onRegisterLive,
      onProgress,
    });
  }

  const addedTasks = [];
  const sentInstructions = [];
  let reviewCreated = null;
  let assistantReply = '';

  const existingKeys = run.tasks.map(t => t.planKey || t.id);
  const isOrchestration = run?.workflowMode === WORKFLOW_MODE_ORCHESTRATION;
  const isPlanOnly = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE) === 'plan';
  const frozenTeamIds = team.map(a => a.id);

  const followUpHandlers = {
    add_tasks: async input => {
      const validated = validateAdditionalTasks(input, existingKeys, team, {
        roles,
        resolvedMentions,
        orchestrationMode: isOrchestration,
        enforceReadOnly: isOrchestration && isPlanOnly,
        requireReviewForWrites: isOrchestration,
        maxTasksPerRun: store.policy?.maxTasksPerRun,
      });
      const appended = store.appendTasksToRun(run.runId, validated);
      for (const t of appended) {
        existingKeys.push(t.planKey);
        addedTasks.push(t);
      }
      return { added: true, taskIds: appended.map(t => t.planKey) };
    },
    send_task_instruction: async ({ planKey, instruction }) => {
      const target = store.tasks(run.runId).find(t => t.planKey === planKey || t.taskId === planKey);
      if (!target) throw new Error(`Unknown task: ${planKey}`);
      const res = orchestrator.sendMessage(target.taskId, instruction);
      sentInstructions.push({ planKey: target.planKey, instruction });
      return res;
    },
    request_review: async input => {
      const res = await orchestrator.requestReview(run.runId, {
        ...(input || {}),
        ...(isOrchestration ? { agents: team, allowedTeamIds: frozenTeamIds } : {}),
      });
      reviewCreated = res.reviewTask;
      addedTasks.push(res.reviewTask);
      return { reviewTaskKey: res.reviewTask.planKey, state: res.reviewTask.state };
    },
  };

  const taskSummary = run.tasks.map(t =>
    `- [${t.planKey}] owner=${t.agentId}${t.roleName ? ` (@${t.roleName})` : ''} kind=${t.kind} state=${t.state} acceptance=${t.acceptanceState} objective="${t.objective.slice(0, 120)}"${t.result ? ` result="${String(t.result).slice(0, 160)}"` : ''}`
  ).join('\n');

  const recentHistory = messages.slice(-8).map(m => `${m.role === 'user' ? '用户' : 'Orca'}: ${m.content.slice(0, 300)}`).join('\n');

  if (isSerializableHttpModel(model)) {
    const workerRes = await runMastraWorkerRequest('followUp', {
      taskSummary,
      recentHistory,
      followUpText,
      team,
      roles,
      resolvedMentions,
      skillContexts,
      projectMemoryPrompt,
      goalMode,
      model,
      timeoutMs,
    }, {
      toolHandlers: followUpHandlers,
      onProgress,
      onRegisterLive,
    });
    assistantReply = workerRes?.reply || '';
  } else {
    const { Agent, AgentController, InMemoryStore, createTool } = await loadMastraCore();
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
        execute: followUpHandlers.add_tasks,
      }),
      send_task_instruction: createTool({
        id: 'send_task_instruction',
        description: 'Queue a follow-up instruction for an existing task by its planKey.',
        inputSchema: z.object({
          planKey: z.string(),
          instruction: z.string().trim().min(1).max(4000),
        }),
        execute: followUpHandlers.send_task_instruction,
      }),
      request_review: createTool({
        id: 'request_review',
        description: 'Create an independent Reviewer task inspecting completed tasks in this run.',
        inputSchema: z.object({
          objective: z.string().optional(),
          acceptance: z.string().optional(),
        }),
        execute: followUpHandlers.request_review,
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

      onProgress?.({ kind: 'stage', stage: 'waiting', label: '主 Agent 正在思考…' });
      const outcome = await runSteerableMastraSession({
        session,
        content: prompt,
        timeoutMs,
        onDelta: delta => onProgress?.({ kind: 'reply_delta', delta }),
        onSteerReset: () => {
          assistantReply = '';
          onProgress?.({ kind: 'reset' });
        },
        onRegisterLive,
      });
      assistantReply = outcome.text;
    } finally {
      await controller.destroy();
    }
  }

  if (!assistantReply.trim()) {
    const parts = [];
    if (addedTasks.length) {
      parts.push(`已追加 ${addedTasks.length} 个子任务：${addedTasks.map(t => `[${t.planKey}] ${t.agent}`).join('、')}`);
    }
    if (sentInstructions.length) {
      parts.push(`已向 ${sentInstructions.map(s => s.planKey).join('、')} 下发补充指令`);
    }
    if (reviewCreated) {
      parts.push(`已创建独立审查任务 [${reviewCreated.planKey}]`);
    }
    assistantReply = parts.length ? parts.join('；') + '。' : '已收到指令并更新当前对话状态。';
  }

  return { reply: assistantReply.trim(), addedTasks, sentInstructions, reviewCreated };
}
