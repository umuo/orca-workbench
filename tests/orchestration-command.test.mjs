import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  ORCHESTRATION_SLASH_COMMAND,
  parseSlashOrchestrationInput,
  parseTurnDirectives,
  buildOrchestrationCoordinatorGuidance,
  resolveOrchestrationExecutionPolicy,
  resolveOrchestrationTargetConversation,
  buildWorkerTaskInstructions,
} from '../runtime/orchestration-directive.mjs';
import {
  loadBuiltinSkill,
  isCoordinatorOnlySkill,
  filterWorkerSkillContexts,
} from '../runtime/skills.mjs';
import { loadRoleSkillInstructions } from '../runtime/roles.mjs';
import { validatePlan } from '../runtime/planner.mjs';
import { handleUserTurn } from '../runtime/supervisor.mjs';
import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import { formatUserError } from '../runtime/errors.mjs';
import { DEFAULT_CAPABILITIES } from '../runtime/providers/drivers.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function makeStreamModel(sequence, { onPrompt = null } = {}) {
  const queue = [...sequence];
  return {
    specificationVersion: 'v2',
    provider: 'fixture',
    modelId: 'orch-supervisor-fixture',
    supportedUrls: {},
    async doStream(options) {
      onPrompt?.(options);
      const step = queue.shift();
      const parts = [];
      let finishReason = 'stop';
      if (step?.tool) {
        parts.push({
          type: 'tool-call',
          toolCallId: randomUUID(),
          toolName: step.tool,
          input: JSON.stringify(step.input ?? {}),
        });
        finishReason = 'tool-calls';
      } else {
        const text = step?.text ?? '普通直接回复。';
        parts.push(
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: text },
          { type: 'text-end', id: 't1' },
        );
      }
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const p of parts) controller.enqueue(p);
            controller.enqueue({
              type: 'finish',
              finishReason,
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            });
            controller.close();
          },
        }),
      };
    },
  };
}

function initTempGitRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-orch-cmd-git-'));
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@local']);
  writeFileSync(path.join(dir, 'README.md'), '# Orchestration Repo\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'Initial commit']);
  return dir;
}

function makeFixtureWorker(id, extraArgs = []) {
  return {
    id,
    name: id,
    vendor: 'Fixture',
    driverKind: 'custom-acp',
    kind: 'external',
    protocol: 'acp',
    command: process.execPath,
    args: [fixturePath, `--vendor=${id}`, ...extraArgs],
    environment: { PATH: process.env.PATH },
    nativeAcp: true,
    canExecute: true,
    enabled: true,
    capabilities: { ...DEFAULT_CAPABILITIES, sessions: true, cancel: true, planMode: true },
  };
}

test('Parsing & equivalence: manual /orchestration matches slash menu selection, rejects empty target, and preserves /goal & normal commands', async () => {
  const manual = parseSlashOrchestrationInput('/orchestration 拆分前后端模块并安排独立审查');
  const menu = parseSlashOrchestrationInput('拆分前后端模块并安排独立审查', { orchestrationMode: true });
  const upperMultiline = parseSlashOrchestrationInput('/ORCHESTRATION\n第一阶段实现\n第二阶段审查');
  const combined = parseSlashOrchestrationInput('/orchestration 拆分前后端模块并安排独立审查', { orchestrationMode: true });

  assert.equal(manual.isOrchestration, true);
  assert.equal(menu.isOrchestration, true);
  assert.equal(manual.emptyGoal, false);
  assert.equal(menu.emptyGoal, false);
  assert.equal(manual.goalText, menu.goalText);
  assert.equal(combined.goalText, menu.goalText);
  assert.equal(upperMultiline.isOrchestration, true);
  assert.equal(upperMultiline.goalText, '第一阶段实现\n第二阶段审查');

  // Empty target cases
  assert.equal(parseSlashOrchestrationInput('/orchestration').emptyGoal, true);
  assert.equal(parseSlashOrchestrationInput('/orchestration   \n  ').emptyGoal, true);
  assert.equal(parseSlashOrchestrationInput('   ', { orchestrationMode: true }).emptyGoal, true);

  // Non-orchestration inputs stay untouched
  assert.equal(parseSlashOrchestrationInput('/orchestration-custom foo').isOrchestration, false);
  assert.equal(parseSlashOrchestrationInput('/goal 持续自治任务').isOrchestration, false);
  assert.equal(parseSlashOrchestrationInput('什么是 ACP 协议？').isOrchestration, false);

  // parseTurnDirectives equivalence + empty target Chinese error
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-orch-skills-'));
  try {
    const normalSkillDir = path.join(dir, '.agents', 'skills', 'api-style');
    mkdirSync(normalSkillDir, { recursive: true });
    writeFileSync(path.join(normalSkillDir, 'SKILL.md'), [
      '---',
      'name: api-style',
      'description: "接口风格约定"',
      '---',
      '返回 JSON 必须包含 requestId 字段。',
    ].join('\n'), 'utf8');

    const dManual = await parseTurnDirectives('/orchestration 实现用户接口并审查', { skillIds: ['api-style'] }, { projectRoot: dir });
    const dMenu = await parseTurnDirectives('实现用户接口并审查', { orchestrationMode: true, goalMode: true, skillIds: ['api-style'] }, { projectRoot: dir });

    assert.equal(dManual.orchestrationMode, true);
    assert.equal(dMenu.orchestrationMode, true);
    assert.equal(dManual.goalMode, false);
    assert.equal(dMenu.goalMode, false);
    assert.equal(dManual.acpCommand, null);
    assert.equal(dMenu.acpCommand, null);
    assert.equal(dManual.text, dMenu.text);
    assert.equal(dManual.coordinatorSkillContexts.length, 1);
    assert.equal(dManual.coordinatorSkillContexts[0].id, ORCHESTRATION_SLASH_COMMAND);
    assert.equal(dManual.coordinatorSkillContexts[0].coordinatorOnly, true);
    assert.deepEqual(dManual.workerSkillContexts.map(s => s.id), ['api-style']);
    assert.deepEqual(dMenu.workerSkillContexts.map(s => s.id), ['api-style']);

    // Empty target throws Chinese error with ORCHESTRATION_GOAL_REQUIRED
    await assert.rejects(
      () => parseTurnDirectives('/orchestration   ', {}, { projectRoot: dir }),
      err => err.code === 'ORCHESTRATION_GOAL_REQUIRED' && /\/orchestration/.test(err.message) && /目标/.test(err.message),
    );
    await assert.rejects(
      () => parseTurnDirectives('   ', { orchestrationMode: true }, { projectRoot: dir }),
      err => err.code === 'ORCHESTRATION_GOAL_REQUIRED' && /\/orchestration/.test(err.message),
    );

    // Existing /goal & /plan remain unaffected
    const dGoal = await parseTurnDirectives('/goal 补齐全部测试', {}, { projectRoot: dir });
    assert.equal(dGoal.goalMode, true);
    assert.equal(dGoal.orchestrationMode, false);
    assert.equal(dGoal.text, '补齐全部测试');

    const dPlan = await parseTurnDirectives('/plan 梳理目录结构', {}, { projectRoot: dir });
    assert.equal(dPlan.acpCommand, 'plan');
    assert.equal(dPlan.orchestrationMode, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Routing: /orchestration always allocates a fresh conversation when invoked on an existing session or run, preserving modes without elevation', () => {
  const store = new TaskStore(':memory:');
  try {
    const oldConvId = randomUUID();
    store.upsertConversation({ id: oldConvId, title: '旧普通聊天', projectRoot: '/tmp/proj-a' });
    store.setConversationModes(oldConvId, {
      runtimeMode: 'approval-required',
      interactionMode: 'plan',
      autopilotMode: false,
    });
    store.addMessage({ conversationId: oldConvId, role: 'user', content: '之前聊过的内容' });

    const routed = resolveOrchestrationTargetConversation({
      store,
      requestedConversationId: oldConvId,
      requestId: randomUUID(),
      orchestrationMode: true,
    });
    assert.notEqual(routed.conversationId, oldConvId, 'Must mint a fresh conversation ID instead of reusing old chat');
    assert.equal(routed.redirectedFromConversationId, oldConvId);
    assert.equal(routed.inheritedProjectRoot, '/tmp/proj-a');
    assert.deepEqual(routed.inheritedModes, {
      runtimeMode: 'approval-required',
      interactionMode: 'plan',
      autopilotMode: false,
    });

    // Existing conversation with an active Run also allocates a fresh conversation
    const runConvId = randomUUID();
    store.record('旧协作任务', [{
      id: 'old_t1', agentId: 'coder', agent: 'Coder', objective: 'old work', acceptance: 'done', dependsOn: [], state: 'READY',
    }], null, { conversation: runConvId, projectRoot: '/tmp/proj-b' });
    const runRouted = resolveOrchestrationTargetConversation({
      store,
      requestedConversationId: runConvId,
      requestId: randomUUID(),
      orchestrationMode: true,
    });
    assert.notEqual(runRouted.conversationId, runConvId);
    assert.equal(runRouted.redirectedFromConversationId, runConvId);
    assert.equal(runRouted.inheritedProjectRoot, '/tmp/proj-b');

    // Fresh empty conversation stays as-is
    const freshConvId = randomUUID();
    const freshRouted = resolveOrchestrationTargetConversation({
      store,
      requestedConversationId: freshConvId,
      requestId: randomUUID(),
      orchestrationMode: true,
    });
    assert.equal(freshRouted.conversationId, freshConvId);
    assert.equal(freshRouted.redirectedFromConversationId, null);

    // Duplicate idempotent request keeps reserved conversation
    const dupReqId = randomUUID();
    store.reserve(dupReqId, oldConvId, '/orchestration 幂等测试', ['coder']);
    const dupRouted = resolveOrchestrationTargetConversation({
      store,
      requestedConversationId: oldConvId,
      requestId: dupReqId,
      orchestrationMode: true,
    });
    assert.equal(dupRouted.conversationId, oldConvId);
    assert.equal(dupRouted.redirectedFromConversationId, null);

    // Non-orchestration leaves existing conversation untouched
    const normalRouted = resolveOrchestrationTargetConversation({
      store,
      requestedConversationId: oldConvId,
      requestId: randomUUID(),
      orchestrationMode: false,
    });
    assert.equal(normalRouted.conversationId, oldConvId);
  } finally {
    store.db.close();
  }
});

test('Coordinator skill isolation: built-in orchestration skill guides coordinator only and is never injected into worker tasks or role skills', async () => {
  const builtin = await loadBuiltinSkill('orchestration');
  assert.ok(builtin, 'Built-in runtime/skills/orchestration/SKILL.md must load');
  assert.equal(builtin.source, 'builtin');
  assert.equal(isCoordinatorOnlySkill(builtin), true);
  assert.match(builtin.instructions, /不向执行者递归注入主导规范/);
  assert.match(builtin.instructions, /独立审查/);

  const normalSkill = {
    id: 'ts-style',
    name: 'ts-style',
    source: 'project',
    instructions: '保持严格 TypeScript 类型检查。',
  };
  const filtered = filterWorkerSkillContexts([builtin, normalSkill]);
  assert.deepEqual(filtered.map(s => s.id), ['ts-style']);

  const workerInstructions = buildWorkerTaskInstructions({
    workerSkillContexts: [builtin, normalSkill],
    contextText: '附加文件上下文',
  });
  assert.equal(workerInstructions.some(line => line.includes('不向执行者递归注入主导规范')), false);
  assert.equal(workerInstructions.some(line => line.includes('[Skill: orchestration]')), false);
  assert.equal(workerInstructions.some(line => line.includes('[Skill: ts-style]')), true);

  // Even if a role somehow references `orchestration`, loadRoleSkillInstructions must skip it
  const roleLoaded = await loadRoleSkillInstructions(
    { config: { skills: ['orchestration', 'ts-style'] } },
    async id => (id === 'orchestration' ? builtin : normalSkill),
  );
  assert.deepEqual(roleLoaded.loaded, ['ts-style']);
  assert.equal(roleLoaded.instructions.some(line => line.includes('orchestration')), false);

  // Verify buildContextPackage & store.record preserve orchestrationMode metadata without leaking coordinator skill to workers
  const store = new TaskStore(':memory:');
  try {
    const convId = randomUUID();
    const reqId = randomUUID();
    store.upsertConversation({ id: convId, title: '原生协作测试' });
    const userMsg = store.addMessage({
      conversationId: convId,
      role: 'user',
      content: '拆分前后端并审查',
      metadata: { kind: 'direct_user', orchestrationMode: true, goalMode: false, runtimeMode: 'approval-required', interactionMode: 'default' },
    });
    store.reserve(reqId, convId, '拆分前后端并审查', ['coder-a']);
    const [task] = store.record('拆分前后端并审查', [{
      id: 'be-1',
      agentId: 'coder-a',
      agent: 'Coder A',
      kind: 'execute',
      mode: 'read-only',
      objective: '实现后端路由',
      acceptance: '单测通过',
      dependsOn: [],
      state: 'READY',
      instructions: workerInstructions,
    }], reqId, { conversation: convId, skipUserMessage: true, userMessageId: userMsg.id });

    const pkg = store.buildContextPackage(task);
    assert.equal(pkg.instructions.some(line => line.includes('不向执行者递归注入主导规范')), false);
    assert.equal(pkg.instructions.some(line => line.includes('[Skill: ts-style]')), true);

    const savedUserMsg = store.listMessages(convId).find(m => m.id === userMsg.id);
    assert.equal(savedUserMsg?.metadata?.orchestrationMode, true);
    assert.equal(savedUserMsg?.metadata?.kind, 'initial_goal');
  } finally {
    store.db.close();
  }
});

test('Prohibit silent direct-answer & enforce team availability on Mastra supervisor path', async () => {
  const agents = [
    { id: 'coder-a', name: 'Coder A', vendor: 'Local', canExecute: true, enabled: true },
    { id: 'rev-b', name: 'Reviewer B', vendor: 'Local', canExecute: true, enabled: true },
    { id: 'disabled-c', name: 'Disabled C', vendor: 'Local', canExecute: false, enabled: false },
  ];

  // 1) No executable team members -> fast fail BEFORE invoking model
  let modelCalled = false;
  const spyModel = makeStreamModel([{ text: '不应被调用' }], { onPrompt: () => { modelCalled = true; } });
  await assert.rejects(
    () => handleUserTurn({
      goal: '/orchestration 拆解前后端模块',
      teamIds: ['disabled-c'],
      model: spyModel,
      agents,
    }),
    err => err.code === 'ORCHESTRATION_NO_EXECUTORS' && /没有可用的执行 Agent/.test(err.message),
  );
  assert.equal(modelCalled, false, 'Model must not be called when no executors are available');

  // 2) Model tries to reply directly without calling create_plan -> MUST fail with ORCHESTRATION_PLAN_REQUIRED
  const directOnlyModel = makeStreamModel([{ text: '我觉得你可以自己先写个文件试试。' }]);
  await assert.rejects(
    () => handleUserTurn({
      goal: '/orchestration 实现搜索与缓存并安排独立审查',
      teamIds: ['coder-a', 'rev-b'],
      model: directOnlyModel,
      agents,
    }),
    err => err.code === 'ORCHESTRATION_PLAN_REQUIRED' && /禁止静默降级为普通直答/.test(err.message),
  );

  // 3) Valid orchestration creates DAG with parallel tasks + dependent independent review
  const capturedPrompts = [];
  const validPlanModel = makeStreamModel([
    {
      tool: 'create_plan',
      input: {
        tasks: [
          {
            id: 'mod_a',
            agentId: 'coder-a',
            kind: 'execute',
            mode: 'workspace-write',
            objective: '实现搜索模块',
            acceptance: '搜索单元测试通过',
            dependsOn: [],
          },
          {
            id: 'mod_b',
            agentId: 'coder-a',
            kind: 'execute',
            mode: 'workspace-write',
            objective: '实现缓存模块',
            acceptance: '缓存单元测试通过',
            dependsOn: [],
          },
          {
            id: 'review_ab',
            agentId: 'rev-b',
            kind: 'review',
            mode: 'read-only',
            objective: '独立审查搜索与缓存实现',
            acceptance: '无回归且满足全部验收标准',
            dependsOn: ['mod_a', 'mod_b'],
          },
        ],
      },
    },
    { text: '已拆分 2 个并行实现任务与 1 个依赖后独立审查任务。' },
  ], { onPrompt: opts => capturedPrompts.push(JSON.stringify(opts?.prompt || '')) });

  const outcome = await handleUserTurn({
    goal: '/orchestration 实现搜索与缓存并安排独立审查',
    teamIds: ['coder-a', 'rev-b'],
    model: validPlanModel,
    agents,
  });
  assert.equal(outcome.mode, 'orchestrate');
  assert.equal(outcome.plan.length, 3);
  assert.equal(outcome.plan.find(t => t.id === 'mod_a').state, 'READY');
  assert.equal(outcome.plan.find(t => t.id === 'mod_b').state, 'READY');
  assert.equal(outcome.plan.find(t => t.id === 'review_ab').state, 'BLOCKED');
  assert.deepEqual(outcome.plan.find(t => t.id === 'review_ab').dependsOn, ['mod_a', 'mod_b']);
  assert.ok(capturedPrompts.some(p => p.includes('原生多智能体协作模式') && p.includes('独立审查')));

  // 4) Normal non-orchestration chat still answers directly (no regression)
  const normalModel = makeStreamModel([{ text: '这是一个正常的直接回答。' }]);
  const normalRes = await handleUserTurn({
    goal: '你好，介绍一下自己',
    teamIds: ['coder-a'],
    model: normalModel,
    agents,
  });
  assert.equal(normalRes.mode, 'direct');
  assert.equal(normalRes.plan, null);
});

test('ACP Supervisor path: prohibits silent direct-answer, enforces Plan mode read-only via self-repair, and fails cleanly when refusing to plan', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-orch-acp-'));
  try {
    const scriptPath = path.join(dir, 'mock-acp-orch.mjs');
    await writeFile(scriptPath, `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }
function sendText(sessionId, text) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  });
}

rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentInfo: { name: 'mock-acp-orch', version: '1.0.0' } } });
  } else if (req.method === 'session/new') {
    send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'orch-sess-1' } });
  } else if (req.method === 'session/set_config_option' || req.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: req.id, result: { configOptions: [] } });
  } else if (req.method === 'session/prompt') {
    const sid = req.params.sessionId;
    const text = (req.params.prompt || []).map(p => p.text || '').join('\\n');
    let reply;
    if (text.includes('顽固直答测试')) {
      reply = '\`\`\`json\\n{"action":"direct","reply":"我就想直接聊天回复"}\\n\`\`\`';
    } else if (text.includes('Plan 仅规划模式，禁止创建 workspace-write')) {
      // Self-repair into read-only tasks after Plan mode validation rejects write task
      reply = '\`\`\`json\\n{"action":"create_plan","reply":"已修正为只读协作调研计划。","tasks":[{"id":"audit_1","agentId":"worker-a","kind":"plan","mode":"read-only","objective":"只读调研接口","acceptance":"输出方案文档","dependsOn":[]},{"id":"review_1","agentId":"worker-b","kind":"review","mode":"read-only","objective":"审查调研方案","acceptance":"确认无遗漏","dependsOn":["audit_1"]}]}\\n\`\`\`';
    } else if (text.includes('计划模式协作校验')) {
      // First attempt violates Plan mode with workspace-write
      reply = '\`\`\`json\\n{"action":"create_plan","reply":"尝试写入","tasks":[{"id":"edit_1","agentId":"worker-a","kind":"execute","mode":"workspace-write","objective":"直接修改代码","acceptance":"改完","dependsOn":[]}]}\\n\`\`\`';
    } else {
      reply = '\`\`\`json\\n{"action":"direct","reply":"普通对话直答 OK"}\\n\`\`\`';
    }
    sendText(sid, reply);
    send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');

    const workerA = {
      id: 'worker-a',
      name: 'Worker A',
      vendor: 'Local',
      driverKind: 'custom-acp',
      command: process.execPath,
      args: [scriptPath],
      environment: {},
      nativeAcp: true,
      canExecute: true,
      enabled: true,
      capabilities: { ...DEFAULT_CAPABILITIES, sessions: true, cancel: true },
    };
    const workerB = { ...workerA, id: 'worker-b', name: 'Worker B' };
    const model = {
      transport: 'acp',
      providerId: 'acp',
      modelId: 'mock-v1',
      acpAgentId: 'worker-a',
      acpModel: 'mock-v1',
      agentProfile: workerA,
    };

    // 1) Refusing to plan (returning action:"direct") fails loudly instead of silent direct reply
    await assert.rejects(
      () => handleUserTurn({
        goal: '/orchestration 顽固直答测试',
        teamIds: ['worker-a', 'worker-b'],
        model,
        agents: [workerA, workerB],
        timeoutMs: 30000,
      }),
      err => err.code === 'ORCHESTRATION_PLAN_REQUIRED' && /禁止静默降级为普通直答/.test(err.message),
    );

    // 2) Plan mode + /orchestration rejects workspace-write and self-repairs to read-only DAG (no silent direct fallback)
    const planModeRes = await handleUserTurn({
      goal: '/orchestration 计划模式协作校验',
      teamIds: ['worker-a', 'worker-b'],
      interactionMode: 'plan',
      model,
      agents: [workerA, workerB],
      timeoutMs: 30000,
    });
    assert.equal(planModeRes.mode, 'orchestrate');
    assert.equal(planModeRes.plan.length, 2);
    assert.ok(planModeRes.plan.every(t => t.mode === 'read-only'), 'All tasks in Plan mode must be read-only');
    assert.equal(planModeRes.plan[0].state, 'READY');
    assert.equal(planModeRes.plan[1].state, 'BLOCKED');
    assert.deepEqual(planModeRes.plan[1].dependsOn, ['audit_1']);

    // 3) Empty team fails fast without spawning ACP process
    await assert.rejects(
      () => handleUserTurn({
        goal: '/orchestration 空团队测试',
        teamIds: [],
        model,
        agents: [workerA],
        timeoutMs: 30000,
      }),
      err => err.code === 'ORCHESTRATION_NO_EXECUTORS',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('validatePlan orchestrationMode rules: forbid write review/plan (including role defaults), require downstream read-only review coverage for write tasks, allow pure read-only research, preserve normal mode', () => {
  const team = [
    { id: 'worker-a', name: 'Worker A' },
    { id: 'worker-b', name: 'Worker B' },
  ];
  const roles = [
    { id: 'write_role', name: '写入角色', profileId: 'worker-a', mode: 'workspace-write', instructions: '' },
    { id: 'rev_role', name: '审查角色', profileId: 'worker-b', mode: 'read-only', instructions: '' },
  ];

  // 1) Standalone workspace-write review MUST be rejected in orchestrationMode
  assert.throws(
    () => validatePlan({
      tasks: [{
        id: 'rev_only', agentId: 'worker-b', kind: 'review', mode: 'workspace-write',
        objective: '审查并顺手改代码', acceptance: '完成', dependsOn: [],
      }],
    }, team, { roles, orchestrationMode: true }),
    err => err.code === 'ORCHESTRATION_PLAN_INVALID' && /review/.test(err.message) && /read-only/.test(err.message),
  );

  // 2) review inheriting workspace-write from role.mode MUST also be rejected after role/default resolution
  assert.throws(
    () => validatePlan({
      tasks: [{
        id: 'rev_role_write', agentId: 'worker-a', roleId: 'write_role', kind: 'review',
        objective: '使用写入角色做审查', acceptance: '完成', dependsOn: [],
      }],
    }, team, { roles, orchestrationMode: true }),
    err => err.code === 'ORCHESTRATION_PLAN_INVALID' && /review/.test(err.message) && /workspace-write/.test(err.message),
  );

  // 3) plan with workspace-write (explicit or via role default) MUST be rejected in orchestrationMode
  assert.throws(
    () => validatePlan({
      tasks: [{
        id: 'plan_write', agentId: 'worker-a', kind: 'plan', mode: 'workspace-write',
        objective: '写方案顺便改文件', acceptance: '完成', dependsOn: [],
      }],
    }, team, { roles, orchestrationMode: true }),
    err => err.code === 'ORCHESTRATION_PLAN_INVALID' && /plan/.test(err.message) && /read-only/.test(err.message),
  );
  assert.throws(
    () => validatePlan({
      tasks: [{
        id: 'plan_role_write', agentId: 'worker-a', roleId: 'write_role', kind: 'plan',
        objective: '继承写入角色的 plan', acceptance: '完成', dependsOn: [],
      }],
    }, team, { roles, orchestrationMode: true }),
    err => err.code === 'ORCHESTRATION_PLAN_INVALID' && /plan/.test(err.message),
  );

  // 4) Single workspace-write execute WITHOUT downstream read-only review MUST be rejected
  assert.throws(
    () => validatePlan({
      tasks: [{
        id: 'impl_only', agentId: 'worker-a', kind: 'execute', mode: 'workspace-write',
        objective: '仅写代码无审查', acceptance: '单测通过', dependsOn: [],
      }],
    }, team, { roles, orchestrationMode: true }),
    err => err.code === 'ORCHESTRATION_PLAN_INVALID' && /impl_only/.test(err.message) && /review/.test(err.message),
  );

  // 5) Write task inherited from role.mode WITHOUT downstream review MUST also be rejected
  assert.throws(
    () => validatePlan({
      tasks: [{
        id: 'impl_via_role', agentId: 'worker-a', roleId: 'write_role', kind: 'execute',
        objective: '通过角色默认写入', acceptance: '通过', dependsOn: [],
      }],
    }, team, { roles, orchestrationMode: true }),
    err => err.code === 'ORCHESTRATION_PLAN_INVALID' && /impl_via_role/.test(err.message) && /review/.test(err.message),
  );

  // 6) Partial review coverage: two write tasks, review only depends on impl_a -> rejects naming impl_b
  assert.throws(
    () => validatePlan({
      tasks: [
        { id: 'impl_a', agentId: 'worker-a', kind: 'execute', mode: 'workspace-write', objective: 'A', acceptance: 'A ok', dependsOn: [] },
        { id: 'impl_b', agentId: 'worker-a', kind: 'execute', mode: 'workspace-write', objective: 'B', acceptance: 'B ok', dependsOn: [] },
        { id: 'rev_a', agentId: 'worker-b', kind: 'review', mode: 'read-only', objective: 'Review A', acceptance: 'ok', dependsOn: ['impl_a'] },
      ],
    }, team, { roles, orchestrationMode: true }),
    err => err.code === 'ORCHESTRATION_PLAN_INVALID' && /impl_b/.test(err.message) && !/impl_a/.test(err.message),
  );

  // 7) Transitive dependency chain coverage (impl_a -> impl_b -> rev_all) IS accepted
  const chained = validatePlan({
    tasks: [
      { id: 'impl_a', agentId: 'worker-a', kind: 'execute', mode: 'workspace-write', objective: 'A', acceptance: 'A ok', dependsOn: [] },
      { id: 'impl_b', agentId: 'worker-a', kind: 'execute', mode: 'workspace-write', objective: 'B', acceptance: 'B ok', dependsOn: ['impl_a'] },
      { id: 'rev_all', agentId: 'worker-b', kind: 'review', mode: 'read-only', objective: 'Review A+B', acceptance: 'ok', dependsOn: ['impl_b'] },
    ],
  }, team, { roles, orchestrationMode: true });
  assert.equal(chained.length, 3);
  assert.equal(chained[2].state, 'BLOCKED');

  // 8) Pure read-only research plan WITHOUT review IS allowed in orchestrationMode
  const researchOnly = validatePlan({
    tasks: [
      { id: 'survey_a', agentId: 'worker-a', kind: 'plan', mode: 'read-only', objective: '调研架构', acceptance: '输出报告', dependsOn: [] },
      { id: 'survey_b', agentId: 'worker-b', kind: 'execute', mode: 'read-only', objective: '盘点依赖', acceptance: '输出清单', dependsOn: [] },
    ],
  }, team, { roles, orchestrationMode: true });
  assert.equal(researchOnly.length, 2);
  assert.ok(researchOnly.every(t => t.mode === 'read-only'));

  // 9) Normal mode (orchestrationMode not set) preserves original behavior without forcing review
  const normalWriteOnly = validatePlan({
    tasks: [{
      id: 'normal_impl', agentId: 'worker-a', kind: 'execute', mode: 'workspace-write',
      objective: '普通模式单任务写入', acceptance: '完成', dependsOn: [],
    }],
  }, team, { roles });
  assert.equal(normalWriteOnly.length, 1);
  assert.equal(normalWriteOnly[0].mode, 'workspace-write');

  const normalWriteReview = validatePlan({
    tasks: [{
      id: 'normal_rev', agentId: 'worker-b', kind: 'review', mode: 'workspace-write',
      objective: '普通模式保留原行为', acceptance: '完成', dependsOn: [],
    }],
  }, team, { roles });
  assert.equal(normalWriteReview.length, 1);
  assert.equal(normalWriteReview[0].mode, 'workspace-write');
});

test('Both planning paths (Mastra & ACP) receive explicit correction feedback and self-repair or report exact validation error', async () => {
  const agents = [
    { id: 'worker-a', name: 'Worker A', vendor: 'Local', canExecute: true, enabled: true },
    { id: 'worker-b', name: 'Worker B', vendor: 'Local', canExecute: true, enabled: true },
  ];

  // 1) Mastra path: first create_plan omits downstream review -> tool returns explicit correction error -> model self-repairs on next step
  const mastraPromptHistory = [];
  const selfRepairMastra = makeStreamModel([
    {
      tool: 'create_plan',
      input: {
        tasks: [{
          id: 'impl_1', agentId: 'worker-a', kind: 'execute', mode: 'workspace-write',
          objective: '实现新接口', acceptance: '单测通过', dependsOn: [],
        }],
      },
    },
    {
      tool: 'create_plan',
      input: {
        tasks: [
          {
            id: 'impl_1', agentId: 'worker-a', kind: 'execute', mode: 'workspace-write',
            objective: '实现新接口', acceptance: '单测通过', dependsOn: [],
          },
          {
            id: 'review_1', agentId: 'worker-b', kind: 'review', mode: 'read-only',
            objective: '独立审查新接口实现', acceptance: '无回归且满足验收标准', dependsOn: ['impl_1'],
          },
        ],
      },
    },
    { text: '已补充下游只读独立审查任务。' },
  ], { onPrompt: opts => mastraPromptHistory.push(JSON.stringify(opts?.prompt || '')) });

  const mastraFixed = await handleUserTurn({
    goal: '/orchestration 实现新接口',
    teamIds: ['worker-a', 'worker-b'],
    model: selfRepairMastra,
    agents,
  });
  assert.equal(mastraFixed.mode, 'orchestrate');
  assert.equal(mastraFixed.plan.length, 2);
  assert.ok(
    mastraPromptHistory.some(p => p.includes('缺少依赖它们的下游只读独立审查任务') && p.includes('impl_1')),
    'Mastra model must receive explicit Chinese correction hint from create_plan tool',
  );

  // 2) Mastra path negative: model refuses to fix invalid workspace-write review -> throws ORCHESTRATION_PLAN_INVALID with exact reason
  const stubbornMastra = makeStreamModel([
    {
      tool: 'create_plan',
      input: {
        tasks: [{
          id: 'bad_rev', agentId: 'worker-b', kind: 'review', mode: 'workspace-write',
          objective: '写盘审查', acceptance: 'ok', dependsOn: [],
        }],
      },
    },
    { text: '我不改了。' },
  ]);
  await assert.rejects(
    () => handleUserTurn({
      goal: '/orchestration 审查模块',
      teamIds: ['worker-a', 'worker-b'],
      model: stubbornMastra,
      agents,
    }),
    err => err.code === 'ORCHESTRATION_PLAN_INVALID' && /bad_rev/.test(err.message) && /read-only/.test(err.message),
  );

  // 3) ACP path: self-repair on missing downstream review AND hard fail on persistent workspace-write review
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-orch-acp-repair-'));
  try {
    const scriptPath = path.join(dir, 'mock-acp-repair.mjs');
    await writeFile(scriptPath, `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }
function sendText(sessionId, text) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  });
}

rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentInfo: { name: 'mock-acp-repair', version: '1.0.0' } } });
  } else if (req.method === 'session/new') {
    send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'repair-sess-1' } });
  } else if (req.method === 'session/set_config_option' || req.method === 'session/set_mode') {
    send({ jsonrpc: '2.0', id: req.id, result: { configOptions: [] } });
  } else if (req.method === 'session/prompt') {
    const sid = req.params.sessionId;
    const text = (req.params.prompt || []).map(p => p.text || '').join('\\n');
    let reply;
    if (text.includes('顽固写入审查') || text.includes('bad_rev')) {
      reply = '\`\`\`json\\n{"action":"create_plan","reply":"尝试写入审查","tasks":[{"id":"bad_rev","agentId":"worker-b","kind":"review","mode":"workspace-write","objective":"写盘审查","acceptance":"ok","dependsOn":[]}]}\\n\`\`\`';
    } else if (text.includes('缺少依赖它们的下游只读独立审查任务') && text.includes('impl_only')) {
      reply = '\`\`\`json\\n{"action":"create_plan","reply":"已补充下游只读独立审查任务。","tasks":[{"id":"impl_only","agentId":"worker-a","kind":"execute","mode":"workspace-write","objective":"实现核心模块","acceptance":"测试通过","dependsOn":[]},{"id":"rev_final","agentId":"worker-b","kind":"review","mode":"read-only","objective":"独立审查核心模块","acceptance":"验收通过","dependsOn":["impl_only"]}]}\\n\`\`\`';
    } else if (text.includes('缺审查自修复')) {
      reply = '\`\`\`json\\n{"action":"create_plan","reply":"先只给执行任务","tasks":[{"id":"impl_only","agentId":"worker-a","kind":"execute","mode":"workspace-write","objective":"实现核心模块","acceptance":"测试通过","dependsOn":[]}]}\\n\`\`\`';
    } else {
      reply = '\`\`\`json\\n{"action":"direct","reply":"ok"}\\n\`\`\`';
    }
    sendText(sid, reply);
    send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');

    const acpA = {
      id: 'worker-a', name: 'Worker A', vendor: 'Local', driverKind: 'custom-acp',
      command: process.execPath, args: [scriptPath], environment: {},
      nativeAcp: true, canExecute: true, enabled: true,
      capabilities: { ...DEFAULT_CAPABILITIES, sessions: true, cancel: true },
    };
    const acpB = { ...acpA, id: 'worker-b', name: 'Worker B' };
    const acpModel = {
      transport: 'acp', providerId: 'acp', modelId: 'mock-v1',
      acpAgentId: 'worker-a', acpModel: 'mock-v1', agentProfile: acpA,
    };

    const repaired = await handleUserTurn({
      goal: '/orchestration 缺审查自修复',
      teamIds: ['worker-a', 'worker-b'],
      model: acpModel,
      agents: [acpA, acpB],
      timeoutMs: 30000,
    });
    assert.equal(repaired.mode, 'orchestrate');
    assert.equal(repaired.plan.length, 2);
    assert.equal(repaired.plan[1].kind, 'review');
    assert.equal(repaired.plan[1].mode, 'read-only');
    assert.deepEqual(repaired.plan[1].dependsOn, ['impl_only']);

    await assert.rejects(
      () => handleUserTurn({
        goal: '/orchestration 顽固写入审查',
        teamIds: ['worker-a', 'worker-b'],
        model: acpModel,
        agents: [acpA, acpB],
        timeoutMs: 30000,
      }),
      err => err.code === 'ORCHESTRATION_PLAN_INVALID' && /bad_rev/.test(err.message) && /read-only/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Permission boundaries & validatePlan: /orchestration never enables autopilot, auto-merge, or full-access, and enforces Plan mode & team limits', () => {
  // 1) Default step mode: no implicit autopilot, no runtimeMode elevation, no forced supervisor loop (unlike /goal)
  const orchDefault = resolveOrchestrationExecutionPolicy({
    orchestrationMode: true,
    goalMode: false,
    executionMode: 'step',
    interactionMode: 'default',
    runtimeMode: 'approval-required',
    autopilotMode: false,
    autoDispatchReady: false,
  });
  assert.equal(orchDefault.autopilotMode, false);
  assert.equal(orchDefault.runtimeMode, 'approval-required');
  assert.equal(orchDefault.interactionMode, 'default');
  assert.equal(orchDefault.shouldLaunchSupervisorLoop, false);
  assert.equal(orchDefault.shouldAutoDispatchReady, false);
  assert.equal(orchDefault.isDuoMode, false);

  // Contrast with /goal: /goal preserves 10-turn loop
  const goalDefault = resolveOrchestrationExecutionPolicy({
    orchestrationMode: false,
    goalMode: true,
    executionMode: 'step',
    interactionMode: 'default',
    runtimeMode: 'auto-accept-edits',
    autopilotMode: false,
    autoDispatchReady: false,
  });
  assert.equal(goalDefault.goalMode, true);
  assert.equal(goalDefault.shouldLaunchSupervisorLoop, true);
  assert.equal(goalDefault.supervisorMaxTurns, 10);

  // 2) Plan mode boundary: even if executionMode='auto', autoDispatchReady=true, or autopilotMode=true,
  // Plan mode stays read-only, never elevates runtimeMode to full-access, and never auto-dispatches
  const orchPlan = resolveOrchestrationExecutionPolicy({
    orchestrationMode: true,
    goalMode: false,
    executionMode: 'auto',
    interactionMode: 'plan',
    runtimeMode: 'approval-required',
    autopilotMode: true,
    autoDispatchReady: true,
  });
  assert.equal(orchPlan.interactionMode, 'plan');
  assert.equal(orchPlan.runtimeMode, 'approval-required');
  assert.equal(orchPlan.enforceReadOnlyTasks, true);
  assert.equal(orchPlan.shouldLaunchSupervisorLoop, false);
  assert.equal(orchPlan.shouldAutoDispatchReady, false);

  // 3) Duo mode selector is not hijacked into Duo when invoking /orchestration, while normal Duo is preserved
  const orchOverDuo = resolveOrchestrationExecutionPolicy({
    orchestrationMode: true,
    executionMode: 'duo',
    interactionMode: 'default',
    runtimeMode: 'auto-accept-edits',
    autopilotMode: false,
  });
  assert.equal(orchOverDuo.isDuoMode, false);
  assert.equal(orchOverDuo.executionMode, 'step');

  const normalDuo = resolveOrchestrationExecutionPolicy({
    orchestrationMode: false,
    executionMode: 'duo',
    interactionMode: 'default',
    runtimeMode: 'auto-accept-edits',
    autopilotMode: false,
  });
  assert.equal(normalDuo.isDuoMode, true);

  // 4) validatePlan rejects workspace-write under enforceReadOnly, direct merge tasks, unauthorized agents, and cycles
  const team = [
    { id: 'worker-a', name: 'Worker A' },
    { id: 'worker-b', name: 'Worker B' },
  ];
  assert.throws(
    () => validatePlan({
      tasks: [{
        id: 't1', agentId: 'worker-a', kind: 'execute', mode: 'workspace-write',
        objective: '修改文件', acceptance: '完成', dependsOn: [],
      }],
    }, team, { orchestrationMode: true, enforceReadOnly: true }),
    err => err.code === 'PLAN_MODE_WRITE_FORBIDDEN',
  );
  assert.throws(
    () => validatePlan({
      tasks: [{
        id: 'm1', agentId: 'worker-a', kind: 'merge', mode: 'workspace-write',
        objective: '直接合并', acceptance: '合并', dependsOn: [],
      }],
    }, team, { orchestrationMode: true }),
    err => err.code === 'ORCHESTRATION_PLAN_INVALID',
  );
  assert.throws(
    () => validatePlan({
      tasks: [{
        id: 't1', agentId: 'unauthorized-agent', kind: 'execute', mode: 'read-only',
        objective: '越权任务', acceptance: '完成', dependsOn: [],
      }],
    }, team, { orchestrationMode: true }),
    /Agent unavailable/,
  );
  assert.throws(
    () => validatePlan({
      tasks: [
        { id: 'a', agentId: 'worker-a', objective: 'A', acceptance: 'ok', dependsOn: ['b'] },
        { id: 'b', agentId: 'worker-b', objective: 'B', acceptance: 'ok', dependsOn: ['a'] },
      ],
    }, team, { orchestrationMode: true }),
    /Cyclic dependencies/,
  );

  // Coordinator guidance includes Plan mode read-only constraint when interactionMode='plan'
  const planGuidance = buildOrchestrationCoordinatorGuidance({
    orchestrationMode: true,
    interactionMode: 'plan',
    team,
  });
  assert.match(planGuidance, /Plan 仅规划模式/);
  assert.match(planGuidance, /mode: "read-only"/);

  // formatUserError preserves Chinese orchestration error messages cleanly
  const e1 = Object.assign(new Error('请在 /orchestration 后输入明确的协作目标'), { code: 'ORCHESTRATION_GOAL_REQUIRED' });
  assert.equal(formatUserError(e1), '请在 /orchestration 后输入明确的协作目标');
});

test('End-to-end DAG execution pipeline: parallel conflict-free worktrees, dependency unblocking for independent review, and approval-gated merge (no auto-merge)', { timeout: 60000 }, async () => {
  const repoDir = initTempGitRepo();
  const wtBase = mkdtempSync(path.join(tmpdir(), 'sa-orch-cmd-wt-'));
  const store = new TaskStore(':memory:');
  try {
    const workerA = makeFixtureWorker('coder-a', ['--write-file=src/mod-a.js', '--write-content=export const a = 1;\n']);
    const workerB = makeFixtureWorker('coder-b', ['--write-file=src/mod-b.js', '--write-content=export const b = 2;\n']);
    const reviewer = makeFixtureWorker('reviewer-c', []);
    const agents = [workerA, workerB, reviewer];

    const plan = validatePlan({
      tasks: [
        {
          id: 'mod_a',
          agentId: 'coder-a',
          kind: 'execute',
          mode: 'workspace-write',
          objective: '实现模块 A',
          acceptance: 'src/mod-a.js 存在且导出 a',
          dependsOn: [],
        },
        {
          id: 'mod_b',
          agentId: 'coder-b',
          kind: 'execute',
          mode: 'workspace-write',
          objective: '实现模块 B',
          acceptance: 'src/mod-b.js 存在且导出 b',
          dependsOn: [],
        },
        {
          id: 'review_ab',
          agentId: 'reviewer-c',
          kind: 'review',
          mode: 'read-only',
          objective: '独立审查模块 A 与模块 B',
          acceptance: '两者无冲突且满足验收条件',
          dependsOn: ['mod_a', 'mod_b'],
        },
      ],
    }, agents, { orchestrationMode: true });

    const convId = randomUUID();
    const recorded = store.record('实现模块 A/B 并独立审查', plan, null, {
      conversation: convId,
      projectRoot: repoDir,
    });
    const runId = recorded[0].runId;
    const taskA = recorded.find(t => t.planKey === 'mod_a');
    const taskB = recorded.find(t => t.planKey === 'mod_b');
    const taskRev = recorded.find(t => t.planKey === 'review_ab');

    assert.equal(taskA.state, 'READY');
    assert.equal(taskB.state, 'READY');
    assert.equal(taskRev.state, 'BLOCKED');

    const orch = new Orchestrator(store, { getAgents: async () => agents, worktreeBaseDir: wtBase });

    // Round 1: dispatchAllReady dispatches only the two independent parallel tasks; review remains BLOCKED
    const batch1 = await orch.dispatchAllReady(runId);
    assert.equal(batch1.length, 2);
    assert.deepEqual(batch1.map(d => d.taskId).sort(), [taskA.taskId, taskB.taskId].sort());
    await orch.awaitTasks([taskA.taskId, taskB.taskId]);

    assert.equal(store.get(taskA.taskId).state, 'SUCCEEDED');
    assert.equal(store.get(taskB.taskId).state, 'SUCCEEDED');
    // Dependent independent review task must now be automatically unblocked to READY!
    assert.equal(store.get(taskRev.taskId).state, 'READY');

    // Round 2: dispatch independent review task
    const batch2 = await orch.dispatchAllReady(runId);
    assert.equal(batch2.length, 1);
    assert.equal(batch2[0].taskId, taskRev.taskId);
    await orch.awaitTasks([taskRev.taskId]);
    assert.equal(store.get(taskRev.taskId).state, 'SUCCEEDED');

    // Verify merge remains strictly approval-gated (no implicit auto-merge!)
    const mergeRes = await orch.requestMerge(runId, { targetBranch: 'main' });
    assert.equal(mergeRes.autoMerged, false);
    assert.equal(mergeRes.approval.decision, 'pending');
    assert.equal(existsSync(path.join(repoDir, 'src/mod-a.js')), false, 'Main worktree must remain untouched before user approval');
    assert.equal(existsSync(path.join(repoDir, 'src/mod-b.js')), false, 'Main worktree must remain untouched before user approval');
  } finally {
    store.db.close();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
  }
});

test('UI scenario contract: scopes orchestration error/draft/mode handling strictly to orchestration while preserving coord-base normal error (#direct-feedback) path', () => {
  const appJs = readFileSync(path.join(repoRoot, 'ui/app.js'), 'utf8');
  const directiveMjs = readFileSync(path.join(repoRoot, 'runtime/orchestration-directive.mjs'), 'utf8');

  assert.match(appJs, /id:\s*'orchestration',\s*label:\s*'\/orchestration'/);
  assert.match(appJs, /ORCHESTRATION_EMPTY_GOAL_HINT/);
  assert.match(appJs, /parseOrchestrationDirective/);
  assert.match(appJs, /needsFreshConversation/);
  assert.match(appJs, /orchestrationMode:\s*true/);
  assert.equal(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/.test(appJs), false, 'AGENTS.md forbids innerHTML/outerHTML/insertAdjacentHTML');

  // No newly added compass or gear emoji in orchestration copy/chips/pills
  assert.equal(appJs.includes('🧭'), false, 'Must not use compass emoji in ui/app.js');
  assert.equal(directiveMjs.includes('⚙'), false, 'Must not use gear emoji in runtime/orchestration-directive.mjs');
  assert.equal(/ORCHESTRATION_NO_EXECUTORS_HINT\s*=.*⚙/.test(appJs), false, 'Must not use gear emoji in ORCHESTRATION_NO_EXECUTORS_HINT');
  const orchBlockStart = appJs.indexOf('if (parsedOrch.isOrchestration) {');
  const orchBlockEnd = appJs.indexOf('if (!rawTrimmed && draftAttachments.length === 0) return;', orchBlockStart);
  assert.ok(orchBlockStart > 0 && orchBlockEnd > orchBlockStart, 'Orchestration submit block must exist');
  const orchBlock = appJs.slice(orchBlockStart, orchBlockEnd);
  assert.equal(orchBlock.includes('⚙'), false, 'Must not use gear emoji inside orchestration submit block');
  assert.equal(orchBlock.includes('🧭'), false, 'Must not use compass emoji inside orchestration submit block');

  // Regression guard for normal path (e.g. early MENTION_AGENT_UNAVAILABLE -> #direct-feedback visible):
  // showFeed and #direct-feedback preserve coord-base behavior for draft.error.
  assert.match(
    appJs,
    /const showFeed = hasTasks \|\| viewingHistorical \|\| isBusy \|\| hasQueue \|\| hasSteers \|\| Boolean\(draft\.error\) \|\| Boolean\(draft\.messages\?\.length\);/,
  );
  assert.match(
    appJs,
    /if \(draft\.error && \(!hasTasks \|\| !isExecExpanded\(draft\)\)\) \{/,
  );

  // Orchestration errors use isolated draft.orchestrationError + #composer-error-banner (never touching draft.error or duplicating into #saved)
  assert.match(appJs, /function ensureComposerErrorBanner\(\)/);
  assert.match(appJs, /function syncOrchestrationErrorBanner\(draft\)/);
  assert.match(appJs, /if \(draft\?\.orchestrationError\) \{/);
  assert.equal(/showSaveStatus\(ORCHESTRATION_EMPTY_GOAL_HINT/.test(appJs), false, 'Must not duplicate empty-goal error into #saved');
  assert.equal(/showSaveStatus\(ORCHESTRATION_NO_EXECUTORS_HINT/.test(appJs), false, 'Must not duplicate no-executors error into #saved');
  assert.equal(orchBlock.includes('draft.error ='), false, 'Orchestration preflight must write draft.orchestrationError, not draft.error');
  assert.equal(orchBlock.includes('targetDraft.error ='), false, 'Orchestration allocate catch must write targetDraft.orchestrationError, not targetDraft.error');

  // Draft bubble guard applies strictly to orchestration unsent drafts
  assert.match(
    appJs,
    /if \(draft\.body\?\.trim\(\) && !isOrchestrationUnsentDraft\(draft\)\)/,
  );

  // Bottom toolbar accurately shows active collaboration without mutating saved executionMode preference
  assert.match(appJs, /label\.textContent = hasOrch\s*\?\s*'本次：多智能体协作'/);
  assert.match(appJs, /renderExecutionModePill\(draft\)/);

  // Allocation failure restores retryable draft text & orchestrationMode
  assert.match(appJs, /targetDraft\.body = orchGoalText;\s*targetDraft\.orchestrationMode = true;/);
  assert.match(appJs, /el\('draft'\)\.value = orchGoalText;/);

  // Scenario-level behavioral verification of the exact helper functions from ui/app.js
  const helperStart = appJs.indexOf('const ORCHESTRATION_LEADING_RE =');
  const helperEnd = appJs.indexOf('function ensureComposerErrorBanner()', helperStart);
  assert.ok(helperStart > 0 && helperEnd > helperStart, 'Orchestration UI helpers must exist');
  const helperSrc = appJs.slice(helperStart, helperEnd);
  const loadHelpers = new Function(
    'usesFollowUpInput',
    `${helperSrc}\nreturn { parseOrchestrationDirective, isOrchestrationActiveForDraft, isOrchestrationUnsentDraft, ORCHESTRATION_EMPTY_GOAL_HINT, ORCHESTRATION_NO_EXECUTORS_HINT };`,
  );
  const helpers = loadHelpers(d => Boolean(d?.runId || d?.messages?.length || d?.queue?.items?.length));

  // Scenario 1: Normal @前端工程师 early failure -> NOT orchestration; showFeed=true; synthetic bubble & #direct-feedback preserved
  const normalMentionDraft = {
    body: '@前端工程师 帮我写一个贪吃蛇',
    messages: [],
    error: '职位 @前端工程师 绑定的执行器不可用，禁止静默替换',
  };
  assert.equal(helpers.isOrchestrationActiveForDraft(normalMentionDraft), false);
  assert.equal(helpers.isOrchestrationUnsentDraft(normalMentionDraft), false);
  assert.equal(Boolean(normalMentionDraft.error), true);
  assert.equal(Boolean(normalMentionDraft.orchestrationError), false);

  // Scenario 2: /orchestration empty target (slash menu) -> stays on home hero (showFeed=false), single orchestrationError
  const orchEmptyMenuDraft = {
    body: '',
    messages: [],
    orchestrationMode: true,
    orchestrationError: helpers.ORCHESTRATION_EMPTY_GOAL_HINT,
  };
  assert.equal(helpers.isOrchestrationActiveForDraft(orchEmptyMenuDraft), true);
  assert.equal(helpers.isOrchestrationUnsentDraft(orchEmptyMenuDraft), true);
  assert.equal(Boolean(orchEmptyMenuDraft.error), false);

  // Scenario 3: /orchestration manual typing with no executors or allocate failure -> no fake sent bubble, stays on home hero, retryable
  const orchFailedDraft = {
    body: '/orchestration 拆解项目并审查',
    messages: [],
    orchestrationMode: false,
    orchestrationError: helpers.ORCHESTRATION_NO_EXECUTORS_HINT,
  };
  assert.equal(helpers.isOrchestrationActiveForDraft(orchFailedDraft), true);
  assert.equal(helpers.isOrchestrationUnsentDraft(orchFailedDraft), true);
  assert.equal(Boolean(orchFailedDraft.error), false);

  // Scenario 4: Once orchestration run has started (has messages or runId), it is no longer an unsent draft
  const orchActiveDraft = {
    body: '拆解项目并审查',
    runId: 'run-1',
    messages: [{ id: 'm1', role: 'user', content: '拆解项目并审查' }],
  };
  assert.equal(helpers.isOrchestrationUnsentDraft(orchActiveDraft), false);
});
