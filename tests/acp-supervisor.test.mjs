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
import { extractJsonObject } from '../runtime/acp-supervisor.mjs';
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
