import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';

test('Mastra ACP worker receives its own session and returns streamed public text', {timeout:150000}, async t => {
  const fixture = fileURLToPath(new URL('./fixtures/acp-agent.mjs',import.meta.url));
  const worker = fork(new URL('../runtime/worker.mjs',import.meta.url),{
    execArgv:[],cwd:tmpdir(),env:{PATH:process.env.PATH},stdio:['ignore','ignore','ignore','ipc'],
  });
  t.after(() => worker.kill());
  const messages=[];
  worker.on('message',message => messages.push(message));
  const done=once(worker,'exit');
  worker.send({profile:{id:'fixture',name:'Fixture',command:process.execPath,args:[fixture]},cwd:tmpdir(),context:{objective:'expected text'}});
  const [code]=await done;
  assert.equal(code,0);
  assert.ok(messages.some(m => m.type==='activity' && m.text==='expected text'));
  assert.ok(messages.some(m => m.type==='result' && m.session==='fixture-session' && m.text==='expected text'));
});

function makeTimedFixtureProfile(id, extraArgs) {
  const fixture = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
  return {
    id,
    name: id,
    vendor: 'Fixture',
    kind: 'external',
    protocol: 'acp',
    command: process.execPath,
    args: [fixture, `--vendor=${id}`, ...extraArgs],
    environment: { PATH: process.env.PATH },
    nativeAcp: true,
    canExecute: true,
    enabled: true,
    capabilities: { sessions: true, resumeSession: false, cancel: true, steering: false, approval: false, usage: false, planMode: true, delegate: false },
  };
}

test('executor idle watchdog resets on streaming progress so active tasks finish past single timeout window', { timeout: 20000 }, async () => {
  const store = new TaskStore(':memory:');
  try {
    // 4 pulses × 220ms = ~880ms total wall-clock (> 500ms timeoutMs), yet every gap < 500ms.
    const profile = makeTimedFixtureProfile('pulse-agent', ['--pulse-count=4', '--pulse-interval=220']);
    const orch = new Orchestrator(store, { getAgents: async () => [profile], taskTimeoutMs: 500 });
    const [task] = store.record('Streaming past idle window', [
      { id: 't1', agentId: 'pulse-agent', agent: 'pulse-agent', objective: 'stream work', acceptance: 'done', dependsOn: [], state: 'READY' },
    ]);

    await orch.dispatchTask(task.taskId);
    const settled = await orch.awaitTasks([task.taskId], { timeoutMs: 500 });
    assert.equal(settled[0].state, 'SUCCEEDED');
    assert.ok(settled[0].result.includes('stream work'));
  } finally {
    store.db.close();
  }
});

test('executor idle watchdog interrupts truly silent stalled tasks cleanly', { timeout: 20000 }, async () => {
  const store = new TaskStore(':memory:');
  try {
    const profile = makeTimedFixtureProfile('silent-agent', ['--silent-delay=1800']);
    const orch = new Orchestrator(store, { getAgents: async () => [profile], taskTimeoutMs: 350 });
    const [task] = store.record('Silent stall test', [
      { id: 't1', agentId: 'silent-agent', agent: 'silent-agent', objective: 'stall', acceptance: 'done', dependsOn: [], state: 'READY' },
    ]);

    await orch.dispatchTask(task.taskId);
    const settled = await orch.awaitTasks([task.taskId], { timeoutMs: 10000 });
    assert.equal(settled[0].state, 'INTERRUPTED');
    assert.ok(String(settled[0].result || '').includes('连续无响应超时'));
  } finally {
    store.db.close();
  }
});

test('awaitTasks renews idle window on task events and resolves when streaming task completes', { timeout: 20000 }, async () => {
  const store = new TaskStore(':memory:');
  try {
    const profile = makeTimedFixtureProfile('pulse-await', ['--pulse-count=4', '--pulse-interval=200']);
    const orch = new Orchestrator(store, { getAgents: async () => [profile], taskTimeoutMs: 600 });
    const [task] = store.record('awaitTasks renewal test', [
      { id: 't1', agentId: 'pulse-await', agent: 'pulse-await', objective: 'renew await', acceptance: 'done', dependsOn: [], state: 'READY' },
    ]);

    await orch.dispatchTask(task.taskId);
    // Total runtime (~800ms) > awaitTasks idle timeout (450ms); succeeds because activity renews timer.
    const settled = await orch.awaitTasks([task.taskId], { timeoutMs: 450 });
    assert.equal(settled[0].state, 'SUCCEEDED');
  } finally {
    store.db.close();
  }
});

test('executor and awaitTasks stay alive on throttled heartbeat during thought and in_progress updates', { timeout: 20000 }, async () => {
  const store = new TaskStore(':memory:');
  try {
    // 2 pulses × 2150ms = ~4.3s total (> 2600ms timeoutMs); spaced >2000ms to hit real worker heartbeat throttle cleanly.
    const profile = makeTimedFixtureProfile('thought-agent', ['--pulse-count=2', '--pulse-interval=2150', '--thought-stream']);
    const orch = new Orchestrator(store, { getAgents: async () => [profile], taskTimeoutMs: 2600 });
    const [task] = store.record('Thought stream keepalive test', [
      { id: 't1', agentId: 'thought-agent', agent: 'thought-agent', objective: 'deep reasoning', acceptance: 'done', dependsOn: [], state: 'READY' },
    ]);

    await orch.dispatchTask(task.taskId);
    const settled = await orch.awaitTasks([task.taskId], { timeoutMs: 2600 });
    assert.equal(settled[0].state, 'SUCCEEDED');
    assert.ok(String(settled[0].result || '').includes('deep reasoning'));
  } finally {
    store.db.close();
  }
});
