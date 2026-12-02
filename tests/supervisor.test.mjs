import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSafeTestCommand, runWorkspaceTests } from '../runtime/test-runner.mjs';
import { handleUserTurn, superviseRun } from '../runtime/supervisor.mjs';
import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));

function makeStreamModel(sequence) {
  const queue = [...sequence];
  return {
    specificationVersion: 'v2',
    provider: 'fixture',
    modelId: 'supervisor-fixture',
    supportedUrls: {},
    async doStream() {
      const step = queue.shift();
      const parts = [];
      let finishReason = 'stop';
      if (step?.tool) {
        parts.push({
          type: 'tool-call',
          toolCallId: crypto.randomUUID(),
          toolName: step.tool,
          input: JSON.stringify(step.input ?? {}),
        });
        finishReason = 'tool-calls';
      } else {
        const text = step?.text ?? '已完成监督检查。';
        parts.push({ type: 'text-start', id: 't1' }, { type: 'text-delta', id: 't1', delta: text }, { type: 'text-end', id: 't1' });
      }
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const p of parts) controller.enqueue(p);
            controller.enqueue({ type: 'finish', finishReason, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
            controller.close();
          },
        }),
      };
    },
  };
}

test('runWorkspaceTests enforces allowlist against shell injection and records real test_output Artifacts', async () => {
  assert.throws(() => parseSafeTestCommand('npm test; rm -rf /'), err => err.code === 'UNSAFE_TEST_COMMAND');
  assert.throws(() => parseSafeTestCommand('bash -c "echo hi"'), err => err.code === 'UNSAFE_TEST_COMMAND');
  assert.throws(() => parseSafeTestCommand('npm run deploy'), err => err.code === 'UNSAFE_TEST_COMMAND');

  const dir = mkdtempSync(path.join(tmpdir(), 'sa-test-runner-'));
  const store = new TaskStore(':memory:');
  try {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'demo',
      scripts: { test: 'node --test sample.test.mjs' },
    }));
    writeFileSync(path.join(dir, 'sample.test.mjs'), `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      test('math ok', () => { assert.equal(2 + 2, 4); });
    `);

    const [t] = store.record('Test runner check', [
      { id: 'impl', agentId: 'codex', agent: 'Codex', objective: 'impl', acceptance: 'tests pass', dependsOn: [], state: 'READY' },
    ], null, { projectRoot: dir });

    const res = await runWorkspaceTests({ cwd: dir, store, runId: t.runId, taskId: t.taskId });
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.command, 'npm test');
    assert.ok(res.output.includes('math ok'));
    assert.equal(res.artifact?.kind, 'test_output');
    assert.equal(store.listArtifacts(t.runId).some(a => a.kind === 'test_output'), true);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handleUserTurn answers simple questions in Direct mode without forcing a task DAG', async () => {
  const model = makeStreamModel([{ text: 'ACP 是客户端与 Agent 通信的标准 JSON-RPC 协议。' }]);
  const outcome = await handleUserTurn({
    goal: '什么是 ACP 协议？',
    teamIds: ['codex'],
    model,
    agents: [{ id: 'codex', name: 'Codex', vendor: 'OpenAI', canExecute: true, enabled: true }],
  });
  assert.equal(outcome.mode, 'direct');
  assert.equal(outcome.plan, null);
  assert.ok(outcome.reply.includes('ACP'));
});

test('superviseRun wakes Supervisor with real test evidence, appends targeted repair, and runs independent Reviewer', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-supervisor-loop-'));
  const store = new TaskStore(':memory:');
  try {
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'demo',
      scripts: { test: 'node --test check.test.mjs' },
    }));
    writeFileSync(path.join(dir, 'check.test.mjs'), `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      test('demo pass', () => { assert.ok(true); });
    `);

    const agents = [
      {
        id: 'coder', name: 'Coder', vendor: 'V1', driverKind: 'custom-acp', kind: 'external', protocol: 'acp',
        command: process.execPath, args: [fixturePath, '--vendor=coder'], environment: { PATH: process.env.PATH },
        nativeAcp: true, canExecute: true, enabled: true, capabilities: { sessions: true, cancel: true },
      },
      {
        id: 'rev', name: 'Reviewer', vendor: 'V2', driverKind: 'custom-acp', kind: 'external', protocol: 'acp',
        command: process.execPath, args: [fixturePath, '--vendor=rev'], environment: { PATH: process.env.PATH },
        nativeAcp: true, canExecute: true, enabled: true, capabilities: { sessions: true, cancel: true },
      },
    ];
    store.saveRole({ id: 'reviewer', name: '审查官', description: '审查', profileId: 'rev', instructions: '', mode: 'read-only' });
    const orch = new Orchestrator(store, { getAgents: async () => agents });

    const convId = crypto.randomUUID();
    const [t1] = store.record('Build feature with tests and review', [
      { id: 'impl', kind: 'execute', agentId: 'coder', agent: 'Coder', objective: 'implement module', acceptance: 'tests pass', dependsOn: [], state: 'READY' },
    ], null, { conversation: convId, projectRoot: dir });

    // Supervisor turn 1: dispatch_parallel -> run_workspace_tests -> request_review -> text summary;
    // Supervisor turn 2: no action tool -> final summary -> exits cleanly!
    const model = makeStreamModel([
      { tool: 'dispatch_parallel', input: {} },
      { tool: 'run_workspace_tests', input: {} },
      { tool: 'request_review', input: { objective: '审查实现与测试结果' } },
      { text: '已执行实现任务、运行真实项目测试并完成独立审查。' },
      { text: '全部步骤已通过测试与独立审查，Run 已完成。' },
    ]);

    const result = await superviseRun({
      runId: t1.runId,
      model,
      store,
      orchestrator: orch,
      agents,
      maxTurns: 4,
    });

    assert.equal(result.run.status, 'COMPLETED');
    assert.equal(result.run.artifacts.some(a => a.kind === 'test_output'), true);
    assert.equal(result.run.tasks.some(t => t.kind === 'review' && t.acceptanceState === 'passed'), true);
    assert.ok(store.listMessages(convId).some(m => m.role === 'assistant' && m.content.includes('独立审查')));
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
