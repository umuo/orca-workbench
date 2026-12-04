import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { ModelSettings, parseAcpModelSpec } from '../runtime/model-settings.mjs';
import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import { handleUserTurn, superviseRun } from '../runtime/supervisor.mjs';
import { followUpWithSession } from '../runtime/planner.mjs';
import { readFileSync } from 'node:fs';
import {
  extractJsonObject,
  extractStreamingReplyPreview,
  handleUserTurnWithAcp,
  evictWarmAcpSession,
  shutdownAllWarmAcpSessions,
  getWarmAcpSessionCount,
} from '../runtime/acp-supervisor.mjs';
import { defaultAcpComplianceGuard } from '../runtime/acp-compliance.mjs';
import { extractAcpModels } from '../runtime/providers/acp-runtime.mjs';
import { DEFAULT_CAPABILITIES } from '../runtime/providers/drivers.mjs';

async function createMockAcpSupervisorScript(dir) {
  const scriptPath = path.join(dir, 'mock-acp-supervisor.mjs');
  await writeFile(scriptPath, `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let promptCount = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

function sendText(sessionId, text) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  });
}

rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-acp-supervisor', version: '1.0.0' },
        agentCapabilities: { loadSession: false },
      },
    });
  } else if (req.method === 'session/new') {
    send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'sup-sess-1' } });
  } else if (req.method === 'session/set_config_option') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        configOptions: [{ id: 'model', category: 'model', currentValue: req.params?.value || 'mock-v2' }],
      },
    });
  } else if (req.method === 'session/prompt') {
    promptCount++;
    const sessionId = req.params.sessionId;
    const text = (req.params.prompt || []).map(p => p.text || '').join('\\n');

    let reply;
    if (text.includes('什么是 ACP')) {
      reply = '\`\`\`json\\n{"action":"direct","reply":"ACP（Agent Client Protocol）是连接桌面主控与本地编码 Agent 的标准 stdio JSON-RPC 协议。"}\\n\`\`\`';
    } else if (text.includes('多轮对话') || text.includes('多轮追问')) {
      reply = '\`\`\`json\\n{"action":"add_tasks","reply":"已追加测试任务 test-2。","tasks":[{"id":"test-2","agentId":"worker-a","kind":"execute","mode":"read-only","objective":"补充单元测试","acceptance":"覆盖率达标","dependsOn":["design-1"]}]}\\n\`\`\`';
    } else if (text.includes('监督主循环')) {
      if (text.includes('state=READY')) {
        reply = '\`\`\`json\\n{"action":"dispatch_parallel","reply":"正在并行派发就绪任务。"}\\n\`\`\`';
      } else {
        reply = '\`\`\`json\\n{"action":"finish","reply":"全部子任务均已完成并通过检查。"}\\n\`\`\`';
      }
    } else if (text.includes('计划校验失败') || text.includes('未通过确定性校验')) {
      // Self-repair turn after first intentional bad agentId
      reply = '\`\`\`json\\n{"action":"create_plan","reply":"已修正计划并指派给 worker-a。","tasks":[{"id":"design-1","agentId":"worker-a","roleId":"architect","kind":"execute","mode":"read-only","objective":"输出接口契约","acceptance":"包含完整字段说明","dependsOn":[]}]}\\n\`\`\`';
    } else if (text.includes('设计接口契约')) {
      // First attempt intentionally returns an unauthorized agentId to test automatic self-repair
      reply = '\`\`\`json\\n{"action":"create_plan","tasks":[{"id":"design-1","agentId":"wrong-agent","roleId":"architect","objective":"输出接口契约","acceptance":"完整","dependsOn":[]}]}\\n\`\`\`';
    } else {
      reply = '普通任务执行输出 OK';
    }

    sendText(sessionId, reply);
    send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  } else if (req.method === 'session/cancel') {
    // ignore
  }
});
`, 'utf8');
  return scriptPath;
}

test('extractJsonObject handles fenced JSON blocks, raw JSON, and prose-wrapped JSON', () => {
  assert.deepEqual(extractJsonObject('思考过程...\n```json\n{"action":"direct","reply":"ok"}\n```'), {
    action: 'direct',
    reply: 'ok',
  });
  assert.deepEqual(extractJsonObject('{"action":"finish","reply":"done"}'), {
    action: 'finish',
    reply: 'done',
  });
  assert.equal(extractJsonObject('纯中文回复，无 JSON'), null);
});

test('ModelSettings supports provider="acp" without API key, lists ACP agents, tests handshake, and resolves transport="acp"', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-acp-settings-'));
  try {
    const fakeAgents = [
      {
        id: 'codex',
        name: 'Codex',
        vendor: 'OpenAI',
        command: process.execPath,
        args: [],
        nativeAcp: true,
        canExecute: true,
        availableModels: [
          { id: 'gpt-6.2-sol', name: '6.2 Sol' },
          { id: 'gpt-6.2-astra', name: '6.2 Astra' },
        ],
        defaultModel: 'gpt-6.2-sol',
        selectedModel: 'gpt-6.2-sol',
        capabilities: { ...DEFAULT_CAPABILITIES, sessions: true },
      },
      {
        id: 'claude',
        name: 'Claude Code',
        vendor: 'Anthropic',
        command: null,
        args: [],
        nativeAcp: false,
        canExecute: false,
        availableModels: [],
        capabilities: { ...DEFAULT_CAPABILITIES },
      },
    ];
    let probedId = null;
    const settings = new ModelSettings(path.join(dir, 'supervisor.json'), {
      listAgents: async () => fakeAgents,
      probeAgent: async id => {
        probedId = id;
        return {
          protocolVersion: 1,
          agentInfo: { name: 'codex-acp', version: '2.12.1' },
          models: fakeAgents[0].availableModels,
          defaultModel: 'gpt-6.2-sol',
        };
      },
    });

    assert.deepEqual(parseAcpModelSpec('codex/gpt-6.2-astra'), { agentId: 'codex', acpModel: 'gpt-6.2-astra' });
    assert.deepEqual(
      extractAcpModels([{ id: 'model', category: 'model', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] }]),
      { models: [{ id: 'm1', name: 'M1', description: '' }, { id: 'm2', name: 'M2', description: '' }], defaultModel: 'm1' },
    );

    // Save ACP supervisor with specific model & ZERO API key
    const desc = await settings.save({ provider: 'acp', model: 'codex/gpt-6.2-astra' });
    assert.equal(desc.provider, 'acp');
    assert.equal(desc.isAcp, true);
    assert.equal(desc.hasKey, true);
    assert.equal(desc.acpAgent?.name, 'Codex');
    assert.equal(desc.acpAgent?.model, 'gpt-6.2-astra');
    assert.equal(desc.providerStatuses.acp.source, 'acp');
    assert.equal(desc.providerStatuses.acp.availableCount, 1);

    // listModels returns expanded ACP agent/model entries sorted by executable first
    const listed = await settings.listModels({ provider: 'acp' });
    assert.equal(listed.ok, true);
    assert.equal(listed.models[0].id, 'codex/gpt-6.2-sol');
    assert.equal(listed.models[1].id, 'codex/gpt-6.2-astra');
    assert.equal(listed.models[2].id, 'claude');
    assert.equal(listed.models[2].canExecute, false);

    // resolve() returns transport: 'acp' + exact acpAgentId & acpModel without requiring API key
    const resolved = await settings.resolve();
    assert.equal(resolved.transport, 'acp');
    assert.equal(resolved.acpAgentId, 'codex');
    assert.equal(resolved.acpModel, 'gpt-6.2-astra');
    assert.equal(resolved.agentProfile.id, 'codex');

    // testConnection() runs real ACP probe against agentId
    const conn = await settings.testConnection();
    assert.equal(conn.ok, true);
    assert.equal(conn.protocolVersion, 1);
    assert.equal(probedId, 'codex');

    // Selecting an unavailable ACP agent rejects cleanly
    await settings.save({ provider: 'acp', model: 'claude' });
    await assert.rejects(() => settings.resolve(), err => err.code === 'ACP_SUPERVISOR_UNAVAILABLE');

    // listConfiguredModels omits unconfigured 3rd-party providers and expands executable ACP models
    const catalog = await settings.listConfiguredModels();
    assert.deepEqual(catalog.groups.map(g => g.provider), ['acp']);
    assert.deepEqual(catalog.groups[0].models.map(m => m.id), ['codex/gpt-6.2-sol', 'codex/gpt-6.2-astra']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ACP Supervisor drives Direct reply, self-repaired Orchestrate plan, Follow-up add_tasks, and Supervisor Loop end-to-end', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-acp-sup-e2e-'));
  try {
    const scriptPath = await createMockAcpSupervisorScript(dir);
    const acpProfile = {
      id: 'worker-a',
      name: 'Mock ACP',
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
    const model = {
      transport: 'acp',
      providerId: 'acp',
      modelId: 'mock-v2',
      acpAgentId: acpProfile.id,
      acpModel: 'mock-v2',
      agentProfile: acpProfile,
    };
    const roles = [
      { id: 'architect', name: '架构师', profileId: 'worker-a', mode: 'read-only', instructions: '' },
    ];

    // 1. Direct mode via ACP Supervisor (zero API key)
    const direct = await handleUserTurn({
      goal: '什么是 ACP 协议？',
      teamIds: ['worker-a'],
      model,
      roles,
      agents: [acpProfile],
      timeoutMs: 45000,
    });
    assert.equal(direct.mode, 'direct');
    assert.match(direct.reply, /Agent Client Protocol/);

    // 2. Orchestrate mode with @mention + automatic self-repair of invalid first plan
    const orchestrated = await handleUserTurn({
      goal: '@架构师 请帮我设计接口契约',
      teamIds: ['worker-a'],
      model,
      roles,
      mentions: [{ kind: 'role', id: 'architect', label: '@架构师' }],
      agents: [acpProfile],
      timeoutMs: 45000,
    });
    assert.equal(orchestrated.mode, 'orchestrate');
    assert.equal(orchestrated.plan.length, 1);
    assert.equal(orchestrated.plan[0].agentId, 'worker-a');
    assert.equal(orchestrated.plan[0].roleId, 'architect');

    // 3. Multi-turn follow-up add_tasks + Event-Driven Supervisor Loop via ACP
    const store = new TaskStore(path.join(dir, 'tasks.sqlite'));
    const orchestrator = new Orchestrator(store);
    const convId = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, convId, '@架构师 请帮我设计接口契约', ['worker-a']);
    const tasks = store.record('@架构师 请帮我设计接口契约', orchestrated.plan, reqId, { conversation: convId });
    const runId = tasks[0].runId;

    const followUp = await followUpWithSession({
      run: store.getRun(runId),
      messages: store.listMessages(convId),
      followUpText: '请补充单元测试任务',
      team: [acpProfile],
      roles,
      model,
      store,
      orchestrator,
      timeoutMs: 45000,
    });
    assert.equal(followUp.addedTasks.length, 1);
    assert.equal(followUp.addedTasks[0].planKey, 'test-2');

    // 4. Supervisor Loop dispatches READY tasks sequentially/parallel and finishes cleanly
    const loopRes = await superviseRun({
      runId,
      model,
      teamIds: ['worker-a'],
      store,
      orchestrator,
      agents: [acpProfile],
      maxTurns: 4,
      timeoutMs: 45000,
    });
    assert.equal(loopRes.run.status, 'COMPLETED');
    assert.ok(loopRes.run.tasks.every(t => t.state === 'SUCCEEDED'));
    assert.match(loopRes.summary, /完成/);
    store.db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractStreamingReplyPreview decodes incremental JSON replies, partial escapes, create_plan action, and plain text', () => {
  assert.deepEqual(extractStreamingReplyPreview('```json\n{"action":"dir'), {
    isJson: true,
    action: null,
    replyText: '',
    complete: false,
  });

  // Incomplete trailing backslash or \uXX must pause cleanly without emitting garbage
  assert.deepEqual(extractStreamingReplyPreview('```json\n{"action":"direct","reply":"你好\\'), {
    isJson: true,
    action: 'direct',
    replyText: '你好',
    complete: false,
  });
  assert.deepEqual(extractStreamingReplyPreview('```json\n{"action":"direct","reply":"\\u4e2'), {
    isJson: true,
    action: 'direct',
    replyText: '',
    complete: false,
  });

  // Completed escape sequences & quotes
  assert.deepEqual(extractStreamingReplyPreview('```json\n{"action":"direct","reply":"第一行\\n\\"引用\\" \\u4e2d\\u6587'), {
    isJson: true,
    action: 'direct',
    replyText: '第一行\n"引用" 中文',
    complete: false,
  });

  assert.deepEqual(extractStreamingReplyPreview('{"action":"create_plan","reply":"开始拆解任务","tasks":[]}'), {
    isJson: true,
    action: 'create_plan',
    replyText: '开始拆解任务',
    complete: true,
  });

  assert.deepEqual(extractStreamingReplyPreview('普通纯文本回复内容'), {
    isJson: false,
    action: 'direct',
    replyText: '普通纯文本回复内容',
    complete: false,
  });
});

test('handleUserTurnWithAcp streams stage, thought, tool, and incremental reply events via onProgress', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-acp-stream-'));
  defaultAcpComplianceGuard.resetAll();
  try {
    const scriptPath = path.join(dir, 'mock-acp-stream.mjs');
    await writeFile(scriptPath, `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}
function sendUpdate(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
}

rl.on('line', async line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentInfo: { name: 'stream-mock', version: '1.0' } } });
  } else if (req.method === 'session/new') {
    send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'stream-sess-1' } });
  } else if (req.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: req.id, result: { configOptions: [] } });
  } else if (req.method === 'session/prompt') {
    const sid = req.params.sessionId;
    sendUpdate(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先检查项目结构，' } });
    sendUpdate(sid, { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Read package.json', kind: 'read' });
    sendUpdate(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '再组织中文回复。' } });
    sendUpdate(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'Read package.json', status: 'completed' });
    sendUpdate(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\`\`\`json\\n{"action":"direct","reply":"流式' } });
    sendUpdate(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '输出测试成功！"}\\n\`\`\`' } });
    send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');

    const profile = {
      id: 'stream-mock-agent',
      name: 'Stream Mock',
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

    const events = [];
    const outcome = await handleUserTurnWithAcp({
      goal: '测试流式输出',
      team: [],
      roles: [],
      model: { transport: 'acp', providerId: 'acp', agentProfile: profile },
      validatePlan: p => p.tasks,
      timeoutMs: 30000,
      onProgress: evt => events.push(evt),
    });

    assert.equal(outcome.mode, 'direct');
    assert.equal(outcome.reply, '流式输出测试成功！');
    assert.ok(events.some(e => e.kind === 'stage' && e.stage === 'initialize'));
    assert.ok(events.some(e => e.kind === 'stage' && e.stage === 'awaiting_prompt_response'));
    assert.equal(
      events.filter(e => e.kind === 'thought').map(e => e.delta).join(''),
      '先检查项目结构，再组织中文回复。',
    );
    assert.ok(events.some(e => e.kind === 'tool' && e.phase === 'started' && e.toolName === 'Read package.json'));
    assert.ok(events.some(e => e.kind === 'tool' && e.phase === 'finished' && e.toolName === 'Read package.json'));
    const replyPreviews = events.filter(e => e.kind === 'reply').map(e => e.text);
    assert.deepEqual(replyPreviews, ['流式', '流式输出测试成功！']);
  } finally {
    defaultAcpComplianceGuard.resetAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Direct-first coding runs without sub-task delegation and pauses watchdog timeout while waiting on approval', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-acp-direct-perm-'));
  try {
    defaultAcpComplianceGuard.resetAll();
    const scriptPath = path.join(dir, 'mock-direct-perm.mjs');
    await writeFile(scriptPath, `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let pendingPermResolve = null;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

function sendUpdate(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
}

rl.on('line', async line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id !== undefined && !req.method && pendingPermResolve) {
    const fn = pendingPermResolve;
    pendingPermResolve = null;
    fn(req.result);
    return;
  }
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentInfo: { name: 'direct-perm', version: '1.0' } } });
  } else if (req.method === 'session/new') {
    send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'direct-sess-1' } });
  } else if (req.method === 'session/prompt') {
    const sid = req.params.sessionId;
    sendUpdate(sid, { sessionUpdate: 'tool_call', toolCallId: 'py-1', title: 'python3 bubble_sort.py', kind: 'execute' });
    const permOutcome = await new Promise(resolve => {
      pendingPermResolve = resolve;
      send({
        jsonrpc: '2.0',
        id: 901,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'py-1', title: 'python3 bubble_sort.py', kind: 'execute', rawInput: { command: 'python3 bubble_sort.py' } },
          options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
        },
      });
    });
    sendUpdate(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'py-1', title: 'python3 bubble_sort.py', status: 'completed' });
    const granted = permOutcome?.outcome?.optionId === 'allow_once';
    sendUpdate(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\`\`\`python\\nprint([1, 2, 3])\\n\`\`\`\\n输出: ' + (granted ? '[1, 2, 3]' : 'DENIED') } });
    send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');

    const profile = {
      id: 'direct-perm-agent',
      name: 'Direct Perm',
      vendor: 'Local',
      driverKind: 'custom-acp',
      command: process.execPath,
      args: [scriptPath],
      environment: {},
      nativeAcp: true,
      canExecute: true,
      enabled: true,
      capabilities: { ...DEFAULT_CAPABILITIES, sessions: true, cancel: true, approval: true },
    };

    const events = [];
    // timeoutMs (350ms) is shorter than approval delay (600ms) -> succeeds ONLY if watchdog pauses during approval!
    const outcome = await handleUserTurnWithAcp({
      goal: '写一个 Python 冒泡排序并运行打印结果',
      team: [profile],
      roles: [],
      model: { transport: 'acp', providerId: 'acp', agentProfile: profile },
      projectRoot: dir,
      runtimeMode: 'approval-required',
      interactionMode: 'default',
      onPermissionRequest: async () => {
        await new Promise(r => setTimeout(r, 600));
        return 'accept';
      },
      validatePlan: () => { throw new Error('Should NOT create delegated plan for normal coding ask'); },
      timeoutMs: 350,
      onProgress: evt => events.push(evt),
    });

    assert.equal(outcome.mode, 'direct');
    assert.equal(outcome.plan, null);
    assert.match(outcome.reply, /\[1, 2, 3\]/);
    assert.ok(events.some(e => e.kind === 'reply' && e.text.includes('print([1, 2, 3])')));
    assert.ok(events.some(e => e.kind === 'permission' && e.status === 'approved'));
  } finally {
    shutdownAllWarmAcpSessions();
    defaultAcpComplianceGuard.resetAll();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Direct-first ACP keeps warm session alive across turns and evicts cleanly', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-acp-warm-'));
  const countersFile = path.join(dir, 'counters.json');
  try {
    shutdownAllWarmAcpSessions();
    defaultAcpComplianceGuard.resetAll();
    const scriptPath = path.join(dir, 'mock-warm.mjs');
    await writeFile(scriptPath, `
import readline from 'node:readline';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let turnInProc = 0;

function bumpCounter(key) {
  let obj = { initCount: 0, newSessionCount: 0, promptCount: 0 };
  if (existsSync(${JSON.stringify(countersFile)})) {
    try { obj = JSON.parse(readFileSync(${JSON.stringify(countersFile)}, 'utf8')); } catch {}
  }
  obj[key] = (obj[key] || 0) + 1;
  writeFileSync(${JSON.stringify(countersFile)}, JSON.stringify(obj), 'utf8');
  return obj;
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    bumpCounter('initCount');
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentInfo: { name: 'warm-mock', version: '1.0' } } });
  } else if (req.method === 'session/new') {
    bumpCounter('newSessionCount');
    send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'warm-sess-1' } });
  } else if (req.method === 'session/prompt') {
    turnInProc += 1;
    bumpCounter('promptCount');
    const sid = req.params.sessionId;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn=' + turnInProc } },
      },
    });
    send({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');

    const profile = {
      id: 'warm-mock-agent',
      name: 'Warm Mock',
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

    const res1 = await handleUserTurnWithAcp({
      goal: '第一句你好',
      team: [profile],
      roles: [],
      model: { transport: 'acp', providerId: 'acp', agentProfile: profile },
      projectRoot: dir,
      scopeKey: 'warm-conv-1',
      validatePlan: p => p.tasks,
      timeoutMs: 15000,
    });
    assert.equal(res1.reply, 'turn=1');
    assert.equal(getWarmAcpSessionCount(), 1);

    const res2 = await handleUserTurnWithAcp({
      goal: '第二句继续',
      team: [profile],
      roles: [],
      model: { transport: 'acp', providerId: 'acp', agentProfile: profile },
      projectRoot: dir,
      scopeKey: 'warm-conv-1',
      validatePlan: p => p.tasks,
      timeoutMs: 15000,
    });
    assert.equal(res2.reply, 'turn=2');
    assert.equal(getWarmAcpSessionCount(), 1);

    const counters = JSON.parse(readFileSync(countersFile, 'utf8'));
    assert.equal(counters.initCount, 1);
    assert.equal(counters.newSessionCount, 1);
    assert.equal(counters.promptCount, 2);

    assert.equal(evictWarmAcpSession('warm-conv-1'), true);
    assert.equal(getWarmAcpSessionCount(), 0);
  } finally {
    shutdownAllWarmAcpSessions();
    defaultAcpComplianceGuard.resetAll();
    await rm(dir, { recursive: true, force: true });
  }
});
