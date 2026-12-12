import { randomUUID } from 'node:crypto';
import {
  discoverSkills as defaultDiscoverSkills,
  loadSkillBody as defaultLoadSkillBody,
  loadBuiltinSkill as defaultLoadBuiltinSkill,
  isCoordinatorOnlySkill,
  filterWorkerSkillContexts,
} from './skills.mjs';
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_INTERACTION_MODE,
  normalizeRuntimeMode,
  normalizeInteractionMode,
} from './permission-policy.mjs';
import { isDuoWorkflowMode } from './duo-workflow.mjs';

export const ORCHESTRATION_SLASH_COMMAND = 'orchestration';
export const WORKFLOW_MODE_ORCHESTRATION = 'orchestration';

export function isOrchestrationWorkflowMode(mode) {
  return mode === WORKFLOW_MODE_ORCHESTRATION;
}

export const ORCHESTRATION_EMPTY_GOAL_MESSAGE =
  '请在 /orchestration 后输入明确的协作目标（例如需要完成的功能、模块分工或验收要求）。';

export const ORCHESTRATION_NO_EXECUTORS_MESSAGE =
  '当前没有可用的执行 Agent，无法启动 /orchestration 多智能体协作。请先在「设置 → 本地 Agent」启用可用执行器，或检查当前授权团队。';

export const ORCHESTRATION_PLAN_REQUIRED_MESSAGE =
  '主导 Agent 未生成合法的多智能体协作计划（/orchestration 禁止静默降级为普通直答），请细化协作目标或检查主模型与团队配置后重试。';

export function createOrchestrationError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

const LEADING_ORCHESTRATION_RE = /^\/orchestration(?:\s+([\s\S]*))?$/i;

/**
 * Pure synchronous parser for native `/orchestration` entry points.
 * Treats manual `/orchestration <goal>` and slash-menu `{ orchestrationMode: true }` equivalently.
 */
export function parseSlashOrchestrationInput(rawText, { orchestrationMode = false } = {}) {
  const trimmed = String(rawText ?? '').trim();
  const match = trimmed.match(LEADING_ORCHESTRATION_RE);
  if (match) {
    const goalText = (match[1] || '').trim();
    return {
      isOrchestration: true,
      goalText,
      strippedSlash: true,
      emptyGoal: !goalText,
    };
  }
  if (orchestrationMode) {
    return {
      isOrchestration: true,
      goalText: trimmed,
      strippedSlash: false,
      emptyGoal: !trimmed,
    };
  }
  return {
    isOrchestration: false,
    goalText: trimmed,
    strippedSlash: false,
    emptyGoal: false,
  };
}

/**
 * Parse leading slash directives and attached skills for a user turn.
 * Keeps coordinator-only skills (e.g. built-in `orchestration`) isolated from worker task injection.
 */
export async function parseTurnDirectives(rawText, extra = {}, deps = {}) {
  const projectRoot = deps.projectRoot ?? null;
  const extraSkills = Array.isArray(deps.extraSkills) ? deps.extraSkills : [];
  const discoverSkillsFn = deps.discoverSkills ?? defaultDiscoverSkills;
  const loadSkillBodyFn = deps.loadSkillBody ?? defaultLoadSkillBody;
  const loadBuiltinSkillFn = deps.loadBuiltinSkill ?? defaultLoadBuiltinSkill;

  let text = String(rawText ?? '').trim();
  let goalMode = Boolean(extra?.goalMode);
  let orchestrationMode = false;
  let acpCommand = typeof extra?.acpCommand === 'string' && extra.acpCommand.trim()
    ? extra.acpCommand.trim()
    : null;
  const skillIds = new Set(
    Array.isArray(extra?.skillIds)
      ? extra.skillIds.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim())
      : [],
  );

  const parsedOrch = parseSlashOrchestrationInput(text, {
    orchestrationMode: Boolean(extra?.orchestrationMode),
  });

  if (parsedOrch.isOrchestration) {
    if (parsedOrch.emptyGoal) {
      throw createOrchestrationError('ORCHESTRATION_GOAL_REQUIRED', ORCHESTRATION_EMPTY_GOAL_MESSAGE);
    }
    orchestrationMode = true;
    goalMode = false;
    acpCommand = null;
    text = parsedOrch.goalText;
    // Never treat `orchestration` as a worker-attached skill ID.
    skillIds.delete(ORCHESTRATION_SLASH_COMMAND);
  } else {
    // Detect leading slash directives like `/goal ...`, `/plan ...`, or `/<skill-id> ...`
    const slashMatch = text.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
    if (slashMatch) {
      const cmd = slashMatch[1].toLowerCase();
      const rest = (slashMatch[2] || '').trim();
      if (cmd === 'goal') {
        goalMode = true;
        if (rest) text = rest;
      } else if (cmd === 'plan') {
        acpCommand = 'plan';
        if (rest) text = rest;
      } else {
        const skills = await discoverSkillsFn(projectRoot, { extraSkills }).catch(() => []);
        const matchedSkill = skills.find(s => s.id === cmd || s.name.toLowerCase() === cmd);
        if (matchedSkill) {
          skillIds.add(matchedSkill.id);
          if (rest) text = rest;
        } else if (!acpCommand) {
          acpCommand = cmd;
        }
      }
    }
  }

  const coordinatorSkillContexts = [];
  const workerSkillContexts = [];

  if (orchestrationMode) {
    try {
      const builtinOrch = await loadBuiltinSkillFn(ORCHESTRATION_SLASH_COMMAND, 6000);
      if (builtinOrch) coordinatorSkillContexts.push(builtinOrch);
    } catch {}
  }

  for (const sid of skillIds) {
    try {
      const loaded = await loadSkillBodyFn(sid, projectRoot, 6000, { extraSkills });
      if (!loaded) continue;
      if (isCoordinatorOnlySkill(loaded)) {
        if (!coordinatorSkillContexts.some(s => s.id === loaded.id)) {
          coordinatorSkillContexts.push(loaded);
        }
      } else {
        workerSkillContexts.push(loaded);
      }
    } catch {}
  }

  return {
    text,
    goalMode,
    orchestrationMode,
    acpCommand,
    skillContexts: workerSkillContexts,
    coordinatorSkillContexts,
    workerSkillContexts,
    skillIds: [...skillIds],
  };
}

/**
 * Build coordinator-only instructions for native `/orchestration` planning.
 * Never injected into worker tasks.
 */
export function buildOrchestrationCoordinatorGuidance({
  orchestrationMode = false,
  interactionMode = DEFAULT_INTERACTION_MODE,
  coordinatorSkillContexts = [],
  team = [],
  roles = [],
} = {}) {
  if (!orchestrationMode) return '';
  const effInteractionMode = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE);
  const isPlanOnly = effInteractionMode === 'plan';
  const hasMultipleAgents = Array.isArray(team) && team.length > 1;
  const hasReviewerRole = Array.isArray(roles) && roles.some(
    r => r && r.enabled !== false && Array.isArray(r.capabilities) && r.capabilities.includes('review'),
  );

  const lines = [
    '【/orchestration 原生多智能体协作模式（仅约束主导者，严禁转发给子执行者）】',
    '- 本次由用户显式发起新的多智能体协作任务，**必须**生成并通过校验的结构化任务计划（`create_plan`），**严禁静默降级为普通聊天直答**。',
    '- 请为每个子任务明确分配：授权团队内的 `agentId`（必要时附带 `roleId`）、`kind`、`mode`、清晰的职责范围 `objective`、可核验的验收条件 `acceptance` 以及显式依赖 `dependsOn`。',
    '- 优先把文件/模块边界无冲突的独立工作拆成同层并行任务（`dependsOn: []`）；涉及公共骨架、接口契约或共享配置的先置前置任务并通过 `dependsOn` 串联下游任务。',
    `- 涉及写入改动（\`mode: "workspace-write"\`）的协作任务，每个写入任务都必须被后续只读独立审查任务（\`kind: "review"\`、\`mode: "read-only"\`）通过 \`dependsOn\` 依赖链覆盖${hasMultipleAgents || hasReviewerRole ? '，并优先指派与实现者不同的独立审查执行者/审查角色' : ''}；纯只读调研计划允许不附带 review 任务。`,
    '- `kind: "review"` 与 `kind: "plan"` 任务必须保持 `mode: "read-only"`，禁止设为 `workspace-write`。',
    '- 严禁编造授权团队外的 Agent，严禁在规划中直接创建 `merge` 任务，也不得假设开启了无人值守、自动合并或更高工具权限。',
  ];

  if (isPlanOnly) {
    lines.push(
      '- 【当前处于 Plan 仅规划模式】所有子任务必须保持 `mode: "read-only"`，严禁创建 `workspace-write` 写入任务，也不得在规划阶段修改任何文件。',
    );
  }

  const coordSkills = Array.isArray(coordinatorSkillContexts)
    ? coordinatorSkillContexts.filter(s => s?.instructions)
    : [];
  if (coordSkills.length) {
    lines.push(
      '【内置协作主导规范（仅主导者参考，不得写入子任务指令）】',
      ...coordSkills.map(s => `### ${s.name}\n${String(s.instructions).slice(0, 2400)}`),
    );
  }

  return `\n${lines.join('\n')}`;
}

/**
 * Resolve execution & permission boundaries so `/orchestration` differs strictly from `/goal`:
 * - Never implicitly enables autopilotMode, auto-merge, or full-access runtimeMode.
 * - Preserves Plan mode (`interactionMode === 'plan'`) and read-only enforcement.
 * - Never hijacks `/orchestration` into Duo workflow mode.
 */
export function resolveOrchestrationExecutionPolicy({
  orchestrationMode = false,
  goalMode = false,
  executionMode = 'step',
  interactionMode = DEFAULT_INTERACTION_MODE,
  runtimeMode = DEFAULT_RUNTIME_MODE,
  autopilotMode = false,
  autoDispatchReady = false,
} = {}) {
  const effInteractionMode = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE);
  const effAutopilot = Boolean(autopilotMode);
  const effRuntimeMode = (effAutopilot && effInteractionMode !== 'plan')
    ? 'full-access'
    : normalizeRuntimeMode(runtimeMode, DEFAULT_RUNTIME_MODE);

  const isPlanOnly = effInteractionMode === 'plan';
  const effGoalMode = orchestrationMode ? false : Boolean(goalMode);
  const effExecutionMode = orchestrationMode
    ? (isDuoWorkflowMode(executionMode) ? 'step' : (executionMode === 'auto' ? 'auto' : 'step'))
    : executionMode;

  const isDuo = !orchestrationMode && isDuoWorkflowMode(effExecutionMode);

  // Unlike `/goal` (which forces the 10-turn autonomous loop even in `step` mode),
  // `/orchestration` only auto-runs the supervisor loop if the user explicitly chose `auto`
  // or explicitly enabled `autopilotMode` (and never in Plan mode).
  const shouldLaunchSupervisorLoop = !isPlanOnly && !isDuo && (
    effExecutionMode === 'auto' || effGoalMode || effAutopilot
  );
  const shouldAutoDispatchReady = !isPlanOnly && !isDuo && !shouldLaunchSupervisorLoop && Boolean(autoDispatchReady);

  return {
    orchestrationMode: Boolean(orchestrationMode),
    goalMode: effGoalMode,
    executionMode: effExecutionMode,
    isDuoMode: isDuo,
    interactionMode: effInteractionMode,
    runtimeMode: effRuntimeMode,
    autopilotMode: effAutopilot,
    enforceReadOnlyTasks: Boolean(orchestrationMode && isPlanOnly),
    shouldLaunchSupervisorLoop,
    supervisorMaxTurns: effGoalMode ? 10 : 6,
    shouldAutoDispatchReady,
  };
}

/**
 * Guarantee `/orchestration` starts a fresh collaboration task/conversation instead of
 * polluting an existing conversation or active run, while preserving idempotent request replays.
 */
export function resolveOrchestrationTargetConversation({
  store,
  requestedConversationId,
  requestId = null,
  orchestrationMode = false,
} = {}) {
  if (!orchestrationMode || !store?.db) {
    return {
      conversationId: requestedConversationId,
      redirectedFromConversationId: null,
      inheritedProjectRoot: null,
      inheritedModes: null,
    };
  }

  // Preserve idempotency if the exact request ID was already reserved.
  if (typeof requestId === 'string' && requestId) {
    const existingReq = store.db.prepare('SELECT conversation FROM sa_requests WHERE request=?').get(requestId);
    if (existingReq?.conversation) {
      return {
        conversationId: existingReq.conversation,
        redirectedFromConversationId: null,
        inheritedProjectRoot: null,
        inheritedModes: null,
      };
    }
  }

  const convRow = requestedConversationId
    ? store.db.prepare('SELECT id, project_root, latest_run_id FROM sa_conversations WHERE id=?').get(requestedConversationId)
    : null;
  const msgCount = requestedConversationId
    ? store.db.prepare('SELECT count(*) AS n FROM sa_messages WHERE conversation_id=?').get(requestedConversationId)?.n ?? 0
    : 0;
  const runCount = requestedConversationId
    ? store.db.prepare('SELECT count(*) AS n FROM sa_runs WHERE conversation=?').get(requestedConversationId)?.n ?? 0
    : 0;

  const hasExistingSession = Boolean(convRow?.latest_run_id || msgCount > 0 || runCount > 0);
  if (!hasExistingSession) {
    return {
      conversationId: requestedConversationId,
      redirectedFromConversationId: null,
      inheritedProjectRoot: convRow?.project_root ?? null,
      inheritedModes: null,
    };
  }

  const inheritedModes = typeof store.getConversationModes === 'function'
    ? store.getConversationModes(requestedConversationId)
    : null;

  return {
    conversationId: randomUUID(),
    redirectedFromConversationId: requestedConversationId,
    inheritedProjectRoot: convRow?.project_root ?? null,
    inheritedModes,
  };
}

/**
 * Build worker-safe extra task instructions, strictly excluding any coordinator-only skill.
 */
export function buildWorkerTaskInstructions({ workerSkillContexts = [], contextText = '' } = {}) {
  const safeSkills = filterWorkerSkillContexts(workerSkillContexts);
  const skillInstructions = safeSkills.map(
    s => `[Skill: ${s.name}]\n${String(s.instructions || '').slice(0, 1500)}`,
  );
  const contextInstructions = typeof contextText === 'string' && contextText.trim()
    ? [contextText.trim()]
    : [];
  return [...skillInstructions, ...contextInstructions];
}
