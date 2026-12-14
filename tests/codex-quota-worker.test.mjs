import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { TaskStore } from '../runtime/task-store.mjs';
import {
  dispatch,
  cancel,
  awaitTasks,
  getActiveWorkerCount,
  getTaskControlState,
  requestTaskPause,
  resumePausedTask,
  shutdownAllWorkers,
} from '../runtime/executor.mjs';
import { defaultAcpComplianceGuard } from '../runtime/acp-compliance.mjs';
import { CODEX_CONTINUE_PROMPT } from '../runtime/quota-worker.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, 'fixtures', 'codex-quota-worker-acp.mjs');
const TMP_ROOT = process.env.ORCA_TEST_TMPDIR || process.env.TMPDIR || tmpdir();

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function waitUntil(predicate, { timeoutMs = 15000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeTempDir(prefix) {
  return mkdtempSync(path.join(TMP_ROOT, prefix));
}

function makeCodexProfile({
  id,
  vendor = id,
  scenario = 'quota_once',
  traceFile,
  sideEffectFile = '',
  resetOffsetMs = 450,
  secondaryResetOffsetMs = null,
  resetSource = 'meta',
  turn1GateFile = '',
  turn2GateFile = '',
  crashGateFile = '',
  turn1DelayMs = 0,
  turn2DelayMs = 0,
  driverKind = 'codex-acp',
  authType = null,
  environment = undefined,
}) {
  const args = [
    FIXTURE,
    `--vendor=${vendor}`,
    `--scenario=${scenario}`,
    `--trace-file=${traceFile}`,
    `--reset-offset-ms=${resetOffsetMs}`,
    `--reset-source=${resetSource}`,
  ];
  if (sideEffectFile) args.push(`--side-effect-file=${sideEffectFile}`);
  if (secondaryResetOffsetMs !== null) args.push(`--secondary-reset-offset-ms=${secondaryResetOffsetMs}`);
  if (turn1GateFile) args.push(`--turn1-gate-file=${turn1GateFile}`);
  if (turn2GateFile) args.push(`--turn2-gate-file=${turn2GateFile}`);
  if (crashGateFile) args.push(`--crash-gate-file=${crashGateFile}`);
  if (turn1DelayMs > 0) args.push(`--turn1-delay-ms=${turn1DelayMs}`);
  if (turn2DelayMs > 0) args.push(`--turn2-delay-ms=${turn2DelayMs}`);

  return {
    id,
    name: `Codex Fixture (${id})`,
    driverKind,
    canExecute: true,
    command: process.execPath,
    args,
    selectedModel: 'gpt-5.3-codex',
    ...(authType ? { authType } : {}),
    ...(environment ? { environment } : {}),
  };
}

function createOrchestrationStore(dir, plan, { maxConcurrency = 2 } = {}) {
  const dbPath = path.join(dir, 'tasks.sqlite');
  const store = new TaskStore(dbPath, { policy: { maxConcurrency } });
  const convId = randomUUID();
  store.upsertConversation({ id: convId, title: 'U7.4 Quota Worker Test', projectRoot: dir });
  const tasks = store.record(
    'Verify Codex ACP subtask quota wait and auto-continue',
    plan.map((item, idx) => ({
      id: item.planKey || `step_${idx + 1}`,
      agentId: item.agentId,
      agent: item.agent || item.agentId,
      roleName: item.roleName || '执行',
      kind: item.kind || 'execute',
      mode: item.mode || 'read-only',
      objective: item.objective,
      acceptance: 'ok',
      dependsOn: item.dependsOn || [],
    })),
    null,
    { conversation: convId, projectRoot: dir, workflowMode: 'orchestration' },
  );
  const runId = tasks[0]?.runId;
  return { dbPath, store, conv: { id: convId }, run: { id: runId }, tasks };
}

test.afterEach(() => {
  shutdownAllWorkers();
  defaultAcpComplianceGuard.configure({
    acpMaxConcurrencyPerAgent: 2,
    acpMinIntervalSec: 1,
    acpMaxRequestsPerHour: 120,
  });
});

test('1. Real @mastra/acp promptStream quota wait: same session, zero tool replay, timeout pause, downstream dependsOn held', async () => {
  const dir = makeTempDir('u74-qw-e2e-');
  const traceFile = path.join(dir, 'trace.json');
  const sideEffectFile = path.join(dir, 'side-effects.log');
  const agentId = 'codex-e2e-1';
  const codexProfile = makeCodexProfile({
    id: agentId,
    scenario: 'quota_once',
    traceFile,
    sideEffectFile,
    resetOffsetMs: 1200,
  });

  const { store, conv, run, tasks: [upstream, downstream] } = createOrchestrationStore(dir, [
    {
      planKey: 'step-a',
      agentId,
      kind: 'execute',
      mode: 'read-only',
      objective: 'UNIQUE_INITIAL_OBJECTIVE_SHOULD_NOT_REPLAY_XYZ',
    },
    {
      planKey: 'step-b',
      agentId,
      kind: 'execute',
      mode: 'read-only',
      objective: 'Downstream task waiting on step-a',
      dependsOn: ['step-a'],
    },
  ], { maxConcurrency: 2 });

  const observedEvents = [];
  const unsub = store.subscribe(evt => {
    if (evt.taskId === upstream.taskId) {
      observedEvents.push(evt);
    }
  });

  try {
    // Give cold worker fork plenty of headroom; awaitTasks below proves short idle/total timers pause during quotaWait.
    const handle = await dispatch(store, upstream.taskId, {
      agents: [codexProfile],
      timeoutMs: 15000,
      maxTotalMs: 30000,
      quotaWaitBufferMs: 120,
      quotaWaitMaxChunkMs: 100,
    });

    // Wait for task to enter quotaWait ('waiting')
    const waitingTask = await waitUntil(() => {
      const t = store.get(upstream.taskId);
      if (['FAILED', 'INTERRUPTED', 'CANCELLED', 'SUCCEEDED'].includes(t.state)) {
        throw new Error(`Task settled unexpectedly before quotaWait: state=${t.state} result=${t.result}`);
      }
      return t.quotaWait?.status === 'waiting' ? t : null;
    }, { label: 'quotaWait waiting state' });

    assert.equal(waitingTask.state, 'RUNNING');
    assert.equal(waitingTask.attemptState, 'PAUSED');
    assert.equal(waitingTask.quotaWait.provider, 'codex');
    assert.equal(waitingTask.quotaWait.status, 'waiting');
    assert.ok(Date.parse(waitingTask.quotaWait.resetAt) > 0);
    assert.equal(getActiveWorkerCount(), 0, 'Global active worker count must release while quota-waiting');

    // Downstream dependsOn task MUST remain BLOCKED during quota wait (never auto-advanced)
    assert.equal(store.get(downstream.taskId).state, 'BLOCKED');

    // Verify quotaWait is exposed on store.getRun() AND store.getTaskSnapshot() (both tasks & works)
    const liveRun = store.getRun(run.id);
    const runTask = liveRun.tasks.find(t => t.taskId === upstream.taskId);
    assert.deepEqual(runTask.quotaWait, waitingTask.quotaWait);

    const snapshot = store.getTaskSnapshot({ conversationId: conv.id });
    const snapTask = snapshot.tasks.find(t => t.taskId === upstream.taskId);
    assert.deepEqual(snapTask.quotaWait, waitingTask.quotaWait);
    const workTask = snapshot.works
      .flatMap(w => w.rounds || [])
      .flatMap(r => r.tasks || [])
      .find(t => t.taskId === upstream.taskId);
    assert.deepEqual(workTask?.quotaWait, waitingTask.quotaWait);

    // Also test awaitTasks with short timeout during active quota wait — must NOT throw AWAIT_TIMEOUT!
    const [settled] = await awaitTasks(store, [upstream.taskId], { timeoutMs: 300, maxTotalMs: 500 });
    const doneRes = await handle.done;

    assert.equal(doneRes.state, 'SUCCEEDED');
    assert.equal(settled.state, 'SUCCEEDED');
    assert.equal(settled.quotaWait, null, 'quotaWait must clear to null after completion');
    assert.equal(settled.attemptId, waitingTask.attemptId, 'Must stay on exact same attemptId');
    assert.match(settled.result, /CONTINUED_OK/);

    // Downstream task becomes READY ONLY AFTER upstream truly succeeded
    assert.equal(store.get(downstream.taskId).state, 'READY');

    // Verify events emitted in chronological order
    const quotaEventTypes = observedEvents
      .map(e => e.type)
      .filter(t => t.startsWith('task.quota_'));
    assert.ok(quotaEventTypes.includes('task.quota_waiting'));
    assert.ok(quotaEventTypes.includes('task.quota_resuming'));
    assert.ok(quotaEventTypes.includes('task.quota_wait_cleared'));
    assert.ok(quotaEventTypes.indexOf('task.quota_waiting') < quotaEventTypes.indexOf('task.quota_resuming'));

    // Verify ACP trace: exact same sessionId, session/new called ONCE, 2 turns, zero initial prompt replay, zero tool replay!
    const trace = JSON.parse(readFileSync(traceFile, 'utf8'));
    assert.equal(trace.sessionNewCalls, 1, 'Must never open a second ACP session');
    assert.equal(trace.turns.length, 2, 'Expected Turn 1 (quota) + Turn 2 (auto-continue)');
    assert.equal(trace.turns[0].sessionId, trace.turns[1].sessionId, 'Must reuse exact same ACP sessionId');
    assert.equal(trace.toolExecutions, 1, 'Turn 1 tool side-effect must NOT be replayed on continuation');
    assert.ok(trace.turns[1].prompt.includes(CODEX_CONTINUE_PROMPT), 'Turn 2 must use CODEX_CONTINUE_PROMPT');
    assert.ok(!trace.turns[1].prompt.includes('UNIQUE_INITIAL_OBJECTIVE_SHOULD_NOT_REPLAY_XYZ'), 'Turn 2 must NOT replay initial prompt');

    const sideEffectLines = readFileSync(sideEffectFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(sideEffectLines.length, 1, 'Side-effect file must have exactly 1 write (zero duplicate execution)');
  } finally {
    unsub();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Multi-window exhaustion waits until LATEST exhausted window reset timestamp + buffer', async () => {
  const dir = makeTempDir('u74-qw-multiwin-');
  const traceFile = path.join(dir, 'trace.json');
  const agentId = 'codex-multiwin-2';
  const codexProfile = makeCodexProfile({
    id: agentId,
    scenario: 'quota_once',
    traceFile,
    resetOffsetMs: 250,
    secondaryResetOffsetMs: 1100,
  });

  const { store, tasks: [task] } = createOrchestrationStore(dir, [{
    planKey: 'mw',
    agentId,
    kind: 'execute',
    mode: 'read-only',
    objective: 'Multi-window reset verification',
  }], { maxConcurrency: 2 });

  let resumedAtMs = 0;
  const unsub = store.subscribe(evt => {
    if (evt.taskId === task.taskId && evt.type === 'task.quota_resuming') {
      resumedAtMs = Date.now();
    }
  });

  try {
    const bufferMs = 150;
    const handle = await dispatch(store, task.taskId, {
      agents: [codexProfile],
      timeoutMs: 15000,
      maxTotalMs: 30000,
      quotaWaitBufferMs: bufferMs,
      quotaWaitMaxChunkMs: 100,
    });

    const waitingTask = await waitUntil(() => {
      const t = store.get(task.taskId);
      if (['FAILED', 'INTERRUPTED', 'CANCELLED', 'SUCCEEDED'].includes(t.state)) {
        throw new Error(`Multi-window task settled unexpectedly before quotaWait: state=${t.state} result=${t.result}`);
      }
      return t.quotaWait?.status === 'waiting' ? t : null;
    }, { label: 'multi-window quotaWait' });

    // Even with awaitTasks idle/total budgets (300ms / 450ms) far shorter than the 1100ms+ wait, timers pause cleanly!
    await awaitTasks(store, [task.taskId], { timeoutMs: 300, maxTotalMs: 450 });
    const doneRes = await handle.done;
    assert.equal(doneRes.state, 'SUCCEEDED');

    const trace = JSON.parse(readFileSync(traceFile, 'utf8'));
    const latestWindowMs = Math.max(trace.turns[0].primaryResetMs, trace.turns[0].secondaryResetMs);
    assert.equal(Date.parse(waitingTask.quotaWait.resetAt), latestWindowMs, 'Must pick the latest exhausted window resetAt');
    assert.ok(resumedAtMs >= latestWindowMs + bufferMs - 30, `Must wait until latestWindow + buffer (${resumedAtMs} vs ${latestWindowMs + bufferMs})`);
  } finally {
    unsub();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Global concurrency slot release, non-blocking other driver, and waiting_slot FIFO re-queueing (maxConcurrency: 1)', async () => {
  const dir = makeTempDir('u74-qw-slot-');
  const codexTrace = path.join(dir, 'codex-trace.json');
  const claudeTrace = path.join(dir, 'claude-trace.json');
  const claudeGate = path.join(dir, 'claude.gate');
  const codexAgentId = 'codex-slot-3';
  const claudeAgentId = 'claude-slot-3';
  const codexProfile = makeCodexProfile({
    id: codexAgentId,
    scenario: 'quota_once',
    traceFile: codexTrace,
    resetOffsetMs: 350,
  });
  const claudeProfile = makeCodexProfile({
    id: claudeAgentId,
    vendor: 'claude-other',
    scenario: 'normal_gated',
    traceFile: claudeTrace,
    turn1GateFile: claudeGate,
    driverKind: 'claude-acp',
  });

  const { store, tasks: [codexTask, claudeTask] } = createOrchestrationStore(dir, [
    { planKey: 'codex-a', agentId: codexAgentId, kind: 'execute', mode: 'read-only', objective: 'Codex task hits quota' },
    { planKey: 'claude-b', agentId: claudeAgentId, kind: 'execute', mode: 'read-only', objective: 'Claude task runs during Codex quota wait' },
  ], { maxConcurrency: 1 });

  try {
    const codexHandle = await dispatch(store, codexTask.taskId, {
      agents: [codexProfile, claudeProfile],
      maxConcurrency: 1,
      quotaWaitBufferMs: 80,
      quotaWaitMaxChunkMs: 60,
    });

    // Wait for Codex to enter quotaWait and release global concurrency slot
    await waitUntil(() => store.get(codexTask.taskId).quotaWait?.status === 'waiting', {
      label: 'codex enters waiting',
    });
    assert.equal(getActiveWorkerCount(), 0);

    // Dispatch Claude under maxConcurrency: 1 — MUST succeed without CONCURRENCY_LIMIT!
    const claudeHandle = await dispatch(store, claudeTask.taskId, {
      agents: [codexProfile, claudeProfile],
      maxConcurrency: 1,
    });
    assert.equal(getActiveWorkerCount(), 1);

    // Wait for Codex reset timer to expire WHILE Claude is still holding the single slot -> must enter waiting_slot!
    const waitingSlotTask = await waitUntil(() => {
      const t = store.get(codexTask.taskId);
      return t.quotaWait?.status === 'waiting_slot' ? t : null;
    }, { label: 'codex enters waiting_slot while claude holds slot' });

    assert.equal(waitingSlotTask.attemptState, 'PAUSED', 'Codex must NOT break maxConcurrency: 1 while waiting_slot');
    const runningAttempts = store.db.prepare("SELECT COUNT(*) AS c FROM sa_attempts WHERE state='RUNNING'").get().c;
    assert.equal(runningAttempts, 1, 'Strict concurrency cap: exactly 1 RUNNING attempt');

    // Release Claude -> Codex must automatically claim the freed slot, resume, and complete!
    writeFileSync(claudeGate, 'go\n', 'utf8');
    const [claudeDone, codexDone] = await Promise.all([claudeHandle.done, codexHandle.done]);

    assert.equal(claudeDone.state, 'SUCCEEDED');
    assert.equal(codexDone.state, 'SUCCEEDED');
    assert.equal(store.get(codexTask.taskId).quotaWait, null);

    const trace = JSON.parse(readFileSync(codexTrace, 'utf8'));
    assert.equal(trace.sessionNewCalls, 1);
    assert.equal(trace.turns.length, 2);
    assert.equal(trace.turns[0].sessionId, trace.turns[1].sessionId);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Dual-task isolation & cancel during quota wait: cancelling Task A leaves Task B untouched and sends zero continuation', async () => {
  const dir = makeTempDir('u74-qw-cancel-');
  const traceA = path.join(dir, 'trace-a.json');
  const traceB = path.join(dir, 'trace-b.json');
  const gateB = path.join(dir, 'gate-b');
  const agentA = 'codex-iso-a';
  const agentB = 'codex-iso-b';
  const profileA = makeCodexProfile({
    id: agentA,
    scenario: 'quota_once',
    traceFile: traceA,
    resetOffsetMs: 5000, // long wait so cancel definitely happens during wait
  });
  const profileB = makeCodexProfile({
    id: agentB,
    scenario: 'normal_gated',
    traceFile: traceB,
    turn1GateFile: gateB,
  });

  const { store, tasks: [taskA, taskB] } = createOrchestrationStore(dir, [
    { planKey: 'task-a', agentId: agentA, kind: 'execute', mode: 'read-only', objective: 'Task A waits and gets cancelled' },
    { planKey: 'task-b', agentId: agentB, kind: 'execute', mode: 'read-only', objective: 'Task B runs concurrently and completes' },
  ], { maxConcurrency: 2 });

  try {
    const handleA = await dispatch(store, taskA.taskId, {
      agents: [profileA, profileB],
      quotaWaitBufferMs: 100,
    });
    const handleB = await dispatch(store, taskB.taskId, {
      agents: [profileA, profileB],
    });

    await waitUntil(() => store.get(taskA.taskId).quotaWait?.status === 'waiting', {
      label: 'taskA enters quotaWait',
    });
    assert.equal(store.get(taskB.taskId).quotaWait, null, 'Task B must not inherit Task A quotaWait');

    // Cancel Task A during wait
    const cancelRes = cancel(store, taskA.taskId);
    assert.equal(cancelRes.accepted, true);
    const doneA = await handleA.done;
    assert.equal(doneA.state, 'CANCELLED');
    assert.equal(store.get(taskA.taskId).quotaWait, null);

    // Let Task B finish normally
    writeFileSync(gateB, 'go\n', 'utf8');
    const doneB = await handleB.done;
    assert.equal(doneB.state, 'SUCCEEDED');

    const parsedA = JSON.parse(readFileSync(traceA, 'utf8'));
    assert.equal(parsedA.turns.length, 1, 'Cancelled quota-waiting task must NEVER send continuation turn');
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('5. Manual pause during quota wait cancels auto-resume and does not bypass manual pause when reset time passes', async () => {
  const dir = makeTempDir('u74-qw-pause-');
  const traceFile = path.join(dir, 'trace.json');
  const agentId = 'codex-pause-5';
  const profile = makeCodexProfile({
    id: agentId,
    scenario: 'quota_once',
    traceFile,
    resetOffsetMs: 450,
  });

  const { store, conv, run, tasks: [task] } = createOrchestrationStore(dir, [{
    planKey: 'pause-task',
    agentId,
    kind: 'execute',
    mode: 'read-only',
    objective: 'Manual pause overrides auto-resume',
  }], { maxConcurrency: 2 });

  try {
    const handle = await dispatch(store, task.taskId, {
      agents: [profile],
      quotaWaitBufferMs: 80,
      quotaWaitMaxChunkMs: 60,
    });

    const waitingTask = await waitUntil(() => {
      const t = store.get(task.taskId);
      return t.quotaWait?.status === 'waiting' ? t : null;
    }, { label: 'task enters quotaWait before manual pause' });

    const ctrlBefore = getTaskControlState(store, {
      conversationId: conv.id,
      runId: run.id,
      taskId: task.taskId,
    });
    assert.equal(ctrlBefore.supported, true);
    assert.equal(ctrlBefore.canPause, true);
    assert.equal(ctrlBefore.canSendFollowup, false);
    assert.equal(ctrlBefore.quotaWait?.status, 'waiting');

    // User manually pauses during quota wait
    const pauseRes = requestTaskPause(store, {
      conversationId: conv.id,
      runId: run.id,
      taskId: task.taskId,
      attemptId: waitingTask.attemptId,
      expectedVersion: waitingTask.version,
    });
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.pauseState, 'paused');
    assert.equal(store.get(task.taskId).quotaWait, null);

    // Wait well past resetOffsetMs (450ms) + bufferMs (80ms) -> MUST stay paused and NOT auto-resume!
    await sleep(800);
    const traceStillPaused = JSON.parse(readFileSync(traceFile, 'utf8'));
    assert.equal(traceStillPaused.turns.length, 1, 'Auto-resume MUST NOT bypass manual pause');
    assert.equal(store.get(task.taskId).attemptState, 'PAUSED');

    // Explicit manual resume continues along the exact same live ACP session and completes!
    const current = store.get(task.taskId);
    const resumeRes = resumePausedTask(store, {
      conversationId: conv.id,
      runId: run.id,
      taskId: task.taskId,
      attemptId: current.attemptId,
      expectedVersion: current.version,
    });
    assert.equal(resumeRes.ok, true);

    const doneRes = await handle.done;
    assert.equal(doneRes.state, 'SUCCEEDED');
    const traceAfter = JSON.parse(readFileSync(traceFile, 'utf8'));
    assert.equal(traceAfter.sessionNewCalls, 1);
    assert.equal(traceAfter.turns.length, 2);
    assert.equal(traceAfter.turns[0].sessionId, traceAfter.turns[1].sessionId);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('6. Second exhaustion fails cleanly with Chinese manual guidance and zero 2nd auto-retry', async () => {
  const dir = makeTempDir('u74-qw-twice-');
  const traceFile = path.join(dir, 'trace.json');
  const agentId = 'codex-twice-6';
  const profile = makeCodexProfile({
    id: agentId,
    scenario: 'quota_twice',
    traceFile,
    resetOffsetMs: 250,
  });

  const { store, tasks: [task] } = createOrchestrationStore(dir, [{
    planKey: 'twice',
    agentId,
    kind: 'execute',
    mode: 'read-only',
    objective: 'Second exhaustion must fail cleanly',
  }], { maxConcurrency: 2 });

  try {
    const handle = await dispatch(store, task.taskId, {
      agents: [profile],
      quotaWaitBufferMs: 60,
      quotaWaitMaxChunkMs: 50,
    });
    const doneRes = await handle.done;
    const finalTask = store.get(task.taskId);

    assert.equal(doneRes.state, 'FAILED');
    assert.equal(finalTask.state, 'FAILED');
    assert.equal(finalTask.quotaWait, null);
    assert.match(finalTask.result, /自动续跑一次后再次触及额度上限|手动核查/);

    const trace = JSON.parse(readFileSync(traceFile, 'utf8'));
    assert.equal(trace.sessionNewCalls, 1);
    assert.equal(trace.turns.length, 2, 'Must attempt auto-continue at most ONCE');
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('7. Fail-closed negative cases: unknown reset, 429, auth, billing, context, fake model text, non-codex driver, API-key profile never auto-wait', async () => {
  const cases = [
    { name: 'unknown_reset', scenario: 'quota_unknown_reset', driverKind: 'codex-acp', expectChineseManual: true },
    { name: 'rate_limit_429', scenario: 'rate_limit_429', driverKind: 'codex-acp' },
    { name: 'auth_error', scenario: 'auth_error', driverKind: 'codex-acp' },
    { name: 'billing_error', scenario: 'billing_error', driverKind: 'codex-acp' },
    { name: 'context_exhausted', scenario: 'context_exhausted', driverKind: 'codex-acp' },
    { name: 'model_text_fake_quota', scenario: 'model_text_fake_quota', driverKind: 'codex-acp' },
    { name: 'non_codex_driver', scenario: 'quota_once', driverKind: 'claude-acp' },
    { name: 'api_key_auth_type', scenario: 'quota_once', driverKind: 'codex-acp', authType: 'api_key' },
    { name: 'api_key_env', scenario: 'quota_once', driverKind: 'codex-acp', environment: { OPENAI_API_KEY: 'sk-test-fake-000' } },
  ];

  for (const tc of cases) {
    const dir = makeTempDir(`u74-qw-neg-${tc.name}-`);
    const traceFile = path.join(dir, 'trace.json');
    const agentId = `neg-${tc.name}`;
    const { store, tasks: [task] } = createOrchestrationStore(dir, [{
      planKey: tc.name,
      agentId,
      kind: 'execute',
      mode: 'read-only',
      objective: `Negative case ${tc.name}`,
    }], { maxConcurrency: 2 });
    const quotaEvents = [];
    const unsub = store.subscribe(evt => {
      if (evt.type.startsWith('task.quota_')) quotaEvents.push(evt);
    });

    try {
      const profile = makeCodexProfile({
        id: agentId,
        scenario: tc.scenario,
        traceFile,
        driverKind: tc.driverKind,
        authType: tc.authType || null,
        environment: tc.environment,
        resetOffsetMs: 250,
      });

      const handle = await dispatch(store, task.taskId, {
        agents: [profile],
        quotaWaitBufferMs: 50,
      });
      const doneRes = await handle.done;
      const finalTask = store.get(task.taskId);
      const trace = JSON.parse(readFileSync(traceFile, 'utf8'));

      assert.equal(doneRes.state, 'FAILED', `${tc.name} must fail immediately`);
      assert.equal(finalTask.quotaWait, null, `${tc.name} must not leave quotaWait set`);
      assert.equal(quotaEvents.length, 0, `${tc.name} must emit zero task.quota_* events`);
      assert.equal(trace.turns.length, 1, `${tc.name} must never auto-retry`);
      if (tc.expectChineseManual) {
        assert.match(finalTask.result, /未返回明确的可解析恢复时间|手动核查/);
      }
    } finally {
      unsub();
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('8. Disconnect during quota wait transitions cleanly to INTERRUPTED with zero blind retry', async () => {
  const dir = makeTempDir('u74-qw-disc-');
  const traceFile = path.join(dir, 'trace.json');
  const crashGate = path.join(dir, 'crash.gate');
  const agentId = 'codex-disc-8';
  const profile = makeCodexProfile({
    id: agentId,
    scenario: 'quota_once',
    traceFile,
    crashGateFile: crashGate,
    resetOffsetMs: 5000,
  });

  const { store, tasks: [task] } = createOrchestrationStore(dir, [{
    planKey: 'disc',
    agentId,
    kind: 'execute',
    mode: 'read-only',
    objective: 'Crash during quota wait',
  }], { maxConcurrency: 2 });

  try {
    const handle = await dispatch(store, task.taskId, {
      agents: [profile],
      quotaWaitBufferMs: 100,
    });

    await waitUntil(() => store.get(task.taskId).quotaWait?.status === 'waiting', {
      label: 'task enters quotaWait before crash',
    });

    // Crash the ACP child process while parked in quotaWait
    writeFileSync(crashGate, 'crash\n', 'utf8');
    const doneRes = await handle.done;
    const finalTask = store.get(task.taskId);

    assert.equal(doneRes.state, 'INTERRUPTED');
    assert.equal(finalTask.state, 'INTERRUPTED');
    assert.equal(finalTask.quotaWait, null);
    assert.match(finalTask.result, /断开|退出|手动核查|手动处理/);

    const trace = JSON.parse(readFileSync(traceFile, 'utf8'));
    assert.equal(trace.turns.length, 1, 'Disconnected worker must never blind-retry');
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('9. App restart boundary: recoverInterrupted marks quota-waiting task INTERRUPTED, clears quotaWait, never auto-reexecutes', async () => {
  const dir = makeTempDir('u74-qw-restart-');
  const { dbPath, store, conv, tasks: [task] } = createOrchestrationStore(dir, [{
    planKey: 'restart-task',
    agentId: 'codex-restart-9',
    kind: 'execute',
    mode: 'read-only',
    objective: 'Simulate app restart while waiting for Codex quota',
  }], { maxConcurrency: 2 });

  try {
    const { attemptId } = store.startAttempt(task.taskId);
    const resetAt = new Date(Date.now() + 60_000).toISOString();
    store.pauseAttempt({
      taskId: task.taskId,
      attemptId,
      waitingReason: 'Codex 用量已耗尽，等待自动继续',
    });
    store.setTaskQuotaWait(task.taskId, attemptId, {
      provider: 'codex',
      resetAt,
      status: 'waiting',
    });

    assert.deepEqual(store.get(task.taskId).quotaWait, {
      provider: 'codex',
      resetAt,
      status: 'waiting',
    });
    store.db.close();

    // Reopen SQLite DB simulating app restart (TaskStore constructor runs #recoverInterrupted automatically)
    const restarted = new TaskStore(dbPath);
    try {
      const t = restarted.get(task.taskId);
      assert.equal(t.state, 'INTERRUPTED');
      assert.equal(t.quotaWait, null);
      assert.equal(t.waitingReason, null);
      assert.match(t.result, /应用重启导致等待 Codex 额度恢复|不会自动重执行/);

      const snap = restarted.getTaskSnapshot({ conversationId: conv.id });
      const snapTask = snap.tasks.find(x => x.taskId === task.taskId);
      assert.equal(snapTask.quotaWait, null);
      assert.equal(snapTask.state, 'INTERRUPTED');
    } finally {
      restarted.db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10. ACP v2 end_turn + _meta.jetbrains.air.sessionFailure (Response._meta & session_info_update): auto-continues once with zero JSON-RPC throw; ignores fake model text & warning', async () => {
  // Sub-case A: PromptResponse._meta.jetbrains.air.sessionFailure (terminalFailurePromptResponse)
  // Sub-case B: session_info_update._meta.jetbrains.air.sessionFailure + plain end_turn
  for (const variant of ['v2_quota_response_meta', 'v2_quota_session_info_update']) {
    const dir = makeTempDir(`u74-qw-${variant}-`);
    const traceFile = path.join(dir, 'trace.json');
    const sideEffectFile = path.join(dir, 'side-effects.log');
    const agentId = `codex-${variant}`;
    const profile = makeCodexProfile({
      id: agentId,
      scenario: variant,
      traceFile,
      sideEffectFile,
      resetOffsetMs: 400,
    });
    const { store, tasks: [task] } = createOrchestrationStore(dir, [{
      planKey: variant,
      agentId,
      kind: 'execute',
      mode: 'read-only',
      objective: `ACP v2 ${variant} INITIAL_SHOULD_NOT_REPLAY`,
    }], { maxConcurrency: 2 });

    const quotaEvents = [];
    const unsub = store.subscribe(evt => {
      if (evt.taskId === task.taskId && evt.type.startsWith('task.quota_')) quotaEvents.push(evt);
    });

    try {
      const handle = await dispatch(store, task.taskId, {
        agents: [profile],
        quotaWaitBufferMs: 80,
        quotaWaitMaxChunkMs: 60,
      });

      const waitingTask = await waitUntil(() => {
        const t = store.get(task.taskId);
        return t.quotaWait?.status === 'waiting' ? t : null;
      }, { label: `${variant} enters quotaWait` });
      assert.equal(waitingTask.quotaWait.provider, 'codex');

      const doneRes = await handle.done;
      const finalTask = store.get(task.taskId);
      assert.equal(doneRes.state, 'SUCCEEDED', `${variant} must succeed after auto-continue`);
      assert.equal(finalTask.quotaWait, null);
      assert.match(finalTask.result, /CONTINUED_OK/);
      assert.ok(quotaEvents.some(e => e.type === 'task.quota_waiting'));
      assert.ok(quotaEvents.some(e => e.type === 'task.quota_resuming'));

      const trace = JSON.parse(readFileSync(traceFile, 'utf8'));
      assert.equal(trace.sessionNewCalls, 1);
      assert.equal(trace.turns.length, 2);
      assert.equal(trace.turns[0].sessionId, trace.turns[1].sessionId);
      assert.equal(trace.toolExecutions, 1, `${variant} must not replay Turn 1 tool side effect`);
      assert.ok(trace.turns[1].prompt.includes(CODEX_CONTINUE_PROMPT));
      assert.ok(!trace.turns[1].prompt.includes('INITIAL_SHOULD_NOT_REPLAY'));
      const writes = readFileSync(sideEffectFile, 'utf8').trim().split('\n').filter(Boolean);
      assert.equal(writes.length, 1);
    } finally {
      unsub();
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Sub-case C: Ordinary model text mimicking _meta.jetbrains.air.sessionFailure + clean end_turn -> zero quota wait
  // Sub-case D: Transient severity='warning' sessionFailure + clean end_turn -> completes normally with zero quota wait
  for (const variant of ['v2_model_text_fake_session_failure', 'v2_warning_then_success']) {
    const dir = makeTempDir(`u74-qw-${variant}-`);
    const traceFile = path.join(dir, 'trace.json');
    const agentId = `codex-${variant}`;
    const profile = makeCodexProfile({
      id: agentId,
      scenario: variant,
      traceFile,
    });
    const { store, tasks: [task] } = createOrchestrationStore(dir, [{
      planKey: variant,
      agentId,
      kind: 'execute',
      mode: 'read-only',
      objective: `Verify ${variant} never triggers quota wait`,
    }], { maxConcurrency: 2 });
    const quotaEvents = [];
    const unsub = store.subscribe(evt => {
      if (evt.type.startsWith('task.quota_')) quotaEvents.push(evt);
    });
    try {
      const handle = await dispatch(store, task.taskId, { agents: [profile] });
      const doneRes = await handle.done;
      assert.equal(doneRes.state, 'SUCCEEDED');
      assert.equal(quotaEvents.length, 0, `${variant} must emit zero quota events`);
      const trace = JSON.parse(readFileSync(traceFile, 'utf8'));
      assert.equal(trace.turns.length, 1);
    } finally {
      unsub();
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('11. ACP v2 continuation emits benign session_info_update then end_turn + auth_required: never emits premature resumed ack, fails cleanly without retry', async () => {
  const dir = makeTempDir('u74-qw-v2-auth-');
  const traceFile = path.join(dir, 'trace.json');
  const sideEffectFile = path.join(dir, 'side-effects.log');
  const agentId = 'codex-v2-auth-11';
  const profile = makeCodexProfile({
    id: agentId,
    scenario: 'v2_quota_then_auth_failure',
    traceFile,
    sideEffectFile,
    resetOffsetMs: 300,
  });
  const { store, tasks: [task] } = createOrchestrationStore(dir, [{
    planKey: 'v2-auth',
    agentId,
    kind: 'execute',
    mode: 'read-only',
    objective: 'ACP v2 Turn 2 auth failure must fail cleanly',
  }], { maxConcurrency: 2 });

  const quotaEvents = [];
  const unsub = store.subscribe(evt => {
    if (evt.taskId === task.taskId && evt.type.startsWith('task.quota_')) {
      quotaEvents.push(evt);
    }
  });

  try {
    const handle = await dispatch(store, task.taskId, {
      agents: [profile],
      quotaWaitBufferMs: 60,
      quotaWaitMaxChunkMs: 50,
    });
    const doneRes = await handle.done;
    const finalTask = store.get(task.taskId);

    assert.equal(doneRes.state, 'FAILED', 'Turn 2 auth_required via end_turn MUST NOT be misjudged SUCCEEDED');
    assert.equal(finalTask.state, 'FAILED');
    assert.equal(finalTask.quotaWait, null);
    assert.match(finalTask.result, /Authentication required|401/);

    const resumedClears = quotaEvents.filter(e => e.type === 'task.quota_wait_cleared' && e.payload?.outcome === 'resumed');
    assert.equal(resumedClears.length, 0, 'Benign session_info_update before auth_required MUST NOT emit premature resumed ack');

    const trace = JSON.parse(readFileSync(traceFile, 'utf8'));
    assert.equal(trace.sessionNewCalls, 1);
    assert.equal(trace.turns.length, 2, 'Auth failure on continuation must NOT retry');
    assert.equal(trace.toolExecutions, 1);
  } finally {
    unsub();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('12. Simultaneous dual-task resume contention for single concurrency slot: cancelling queued target leaves peer intact and FIFO resumes cleanly', async () => {
  // Sub-case A: Task A and Task B both enter waiting_slot simultaneously behind Claude holder (maxConcurrency: 1).
  // Cancelling queued Task A leaves Task B untouched; once Claude releases the slot, Task B resumes & succeeds!
  {
    const dir = makeTempDir('u74-qw-compete-cancel-');
    const traceA = path.join(dir, 'trace-a.json');
    const traceB = path.join(dir, 'trace-b.json');
    const traceC = path.join(dir, 'trace-c.json');
    const claudeGate = path.join(dir, 'claude.gate');

    const agentA = 'codex-comp-a1';
    const agentB = 'codex-comp-b1';
    const agentC = 'claude-holder-1';
    const profileA = makeCodexProfile({ id: agentA, scenario: 'quota_once', traceFile: traceA, resetOffsetMs: 1200 });
    const profileB = makeCodexProfile({ id: agentB, scenario: 'quota_once', traceFile: traceB, resetOffsetMs: 1200 });
    const profileC = makeCodexProfile({
      id: agentC,
      vendor: 'claude-holder',
      scenario: 'normal_gated',
      traceFile: traceC,
      turn1GateFile: claudeGate,
      driverKind: 'claude-acp',
    });

    const { store, tasks: [taskA, taskB, taskC] } = createOrchestrationStore(dir, [
      { planKey: 'comp-a', agentId: agentA, kind: 'execute', mode: 'read-only', objective: 'Compete A (will cancel in queue)' },
      { planKey: 'comp-b', agentId: agentB, kind: 'execute', mode: 'read-only', objective: 'Compete B (peer must succeed)' },
      { planKey: 'holder-c', agentId: agentC, kind: 'execute', mode: 'read-only', objective: 'Claude holds single slot' },
    ], { maxConcurrency: 1 });

    try {
      const agents = [profileA, profileB, profileC];
      // Step 1: Dispatch Task A -> hits quota & releases slot
      const handleA = await dispatch(store, taskA.taskId, { agents, maxConcurrency: 1, quotaWaitBufferMs: 80, quotaWaitMaxChunkMs: 50 });
      await waitUntil(() => store.get(taskA.taskId).quotaWait?.status === 'waiting', { label: 'taskA enters waiting' });

      // Step 2: Dispatch Task B -> hits quota & releases slot
      const handleB = await dispatch(store, taskB.taskId, { agents, maxConcurrency: 1, quotaWaitBufferMs: 80, quotaWaitMaxChunkMs: 50 });
      await waitUntil(() => store.get(taskB.taskId).quotaWait?.status === 'waiting', { label: 'taskB enters waiting' });

      // Step 3: Dispatch Claude holder occupying the single slot
      const handleC = await dispatch(store, taskC.taskId, { agents, maxConcurrency: 1 });

      // Step 4: Both Task A and Task B reach reset while Claude holds the slot -> BOTH enter waiting_slot!
      await waitUntil(() => (
        store.get(taskA.taskId).quotaWait?.status === 'waiting_slot' &&
        store.get(taskB.taskId).quotaWait?.status === 'waiting_slot'
      ), { label: 'both taskA and taskB enter waiting_slot' });

      const runningWhileQueued = store.db.prepare("SELECT COUNT(*) AS c FROM sa_attempts WHERE state='RUNNING'").get().c;
      assert.equal(runningWhileQueued, 1, 'Concurrency cap 1 strictly held while two tasks compete');

      // Step 5: Cancel queued Task A -> Task B must stay cleanly in waiting_slot!
      cancel(store, taskA.taskId);
      const doneA = await handleA.done;
      assert.equal(doneA.state, 'CANCELLED');
      assert.equal(store.get(taskA.taskId).quotaWait, null);
      assert.equal(store.get(taskB.taskId).quotaWait?.status, 'waiting_slot', 'Cancelling queued Task A must NOT disturb peer Task B');
      assert.equal(store.get(taskB.taskId).state, 'RUNNING');

      // Step 6: Release Claude -> Task B claims single slot and completes on its exact same session!
      writeFileSync(claudeGate, 'go\n', 'utf8');
      const [doneC, doneB] = await Promise.all([handleC.done, handleB.done]);
      assert.equal(doneC.state, 'SUCCEEDED');
      assert.equal(doneB.state, 'SUCCEEDED');
      assert.equal(store.get(taskB.taskId).quotaWait, null);

      const parsedA = JSON.parse(readFileSync(traceA, 'utf8'));
      const parsedB = JSON.parse(readFileSync(traceB, 'utf8'));
      assert.equal(parsedA.turns.length, 1, 'Cancelled queued Task A must not run Turn 2');
      assert.equal(parsedB.sessionNewCalls, 1);
      assert.equal(parsedB.turns.length, 2);
      assert.equal(parsedB.turns[0].sessionId, parsedB.turns[1].sessionId);
    } finally {
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Sub-case B: Two tasks simultaneously queued for single slot both resume sequentially (FIFO, max 1 RUNNING at all times!)
  {
    const dir = makeTempDir('u74-qw-compete-fifo-');
    const traceA = path.join(dir, 'trace-a.json');
    const traceB = path.join(dir, 'trace-b.json');
    const traceC = path.join(dir, 'trace-c.json');
    const gateA2 = path.join(dir, 'gate-a2.flag');
    const gateB2 = path.join(dir, 'gate-b2.flag');
    const claudeGate = path.join(dir, 'claude.gate');

    const agentA = 'codex-fifo-a2';
    const agentB = 'codex-fifo-b2';
    const agentC = 'claude-holder-2';
    const profileA = makeCodexProfile({
      id: agentA,
      scenario: 'quota_once',
      traceFile: traceA,
      resetOffsetMs: 1200,
      turn2GateFile: gateA2,
    });
    const profileB = makeCodexProfile({
      id: agentB,
      scenario: 'quota_once',
      traceFile: traceB,
      resetOffsetMs: 1200,
      turn2GateFile: gateB2,
    });
    const profileC = makeCodexProfile({
      id: agentC,
      vendor: 'claude-holder',
      scenario: 'normal_gated',
      traceFile: traceC,
      turn1GateFile: claudeGate,
      driverKind: 'claude-acp',
    });

    const { store, tasks: [taskA, taskB, taskC] } = createOrchestrationStore(dir, [
      { planKey: 'fifo-a', agentId: agentA, kind: 'execute', mode: 'read-only', objective: 'FIFO A competes for single slot' },
      { planKey: 'fifo-b', agentId: agentB, kind: 'execute', mode: 'read-only', objective: 'FIFO B competes for single slot' },
      { planKey: 'holder-c', agentId: agentC, kind: 'execute', mode: 'read-only', objective: 'Claude holds single slot' },
    ], { maxConcurrency: 1 });

    const waitingSlotOrder = [];
    const unsub = store.subscribe(evt => {
      if (evt.type === 'task.quota_waiting' && evt.payload?.status === 'waiting_slot') {
        if (!waitingSlotOrder.includes(evt.taskId)) waitingSlotOrder.push(evt.taskId);
      }
    });

    try {
      const agents = [profileA, profileB, profileC];
      const handleA = await dispatch(store, taskA.taskId, { agents, maxConcurrency: 1, quotaWaitBufferMs: 80, quotaWaitMaxChunkMs: 50 });
      await waitUntil(() => store.get(taskA.taskId).quotaWait?.status === 'waiting', { label: 'fifoA enters waiting' });

      const handleB = await dispatch(store, taskB.taskId, { agents, maxConcurrency: 1, quotaWaitBufferMs: 80, quotaWaitMaxChunkMs: 50 });
      await waitUntil(() => store.get(taskB.taskId).quotaWait?.status === 'waiting', { label: 'fifoB enters waiting' });

      const handleC = await dispatch(store, taskC.taskId, { agents, maxConcurrency: 1 });
      await waitUntil(() => (
        store.get(taskA.taskId).quotaWait?.status === 'waiting_slot' &&
        store.get(taskB.taskId).quotaWait?.status === 'waiting_slot' &&
        waitingSlotOrder.length === 2
      ), { label: 'both fifoA and fifoB queued in waiting_slot' });

      const firstId = waitingSlotOrder[0];
      const secondId = waitingSlotOrder[1];
      const gateById = new Map([[taskA.taskId, gateA2], [taskB.taskId, gateB2]]);

      // Release Claude -> strictly FIFO head claims the single slot; peer MUST remain waiting_slot!
      writeFileSync(claudeGate, 'go\n', 'utf8');
      const doneC = await handleC.done;
      assert.equal(doneC.state, 'SUCCEEDED');

      await waitUntil(() => store.get(firstId).attemptState === 'RUNNING', { label: 'FIFO head claims single slot' });
      assert.equal(store.get(secondId).quotaWait?.status, 'waiting_slot', 'Peer task must stay waiting_slot while FIFO head holds the single slot');
      const runningMid = store.db.prepare("SELECT COUNT(*) AS c FROM sa_attempts WHERE state='RUNNING'").get().c;
      assert.equal(runningMid, 1, 'Never exceed maxConcurrency: 1 during dual-task resume');

      // Release FIFO head -> peer claims single slot and completes cleanly!
      writeFileSync(gateById.get(firstId), 'go\n', 'utf8');
      await waitUntil(() => store.get(secondId).attemptState === 'RUNNING', { label: 'FIFO peer claims single slot after head completes' });
      const runningSecond = store.db.prepare("SELECT COUNT(*) AS c FROM sa_attempts WHERE state='RUNNING'").get().c;
      assert.equal(runningSecond, 1, 'Strict concurrency cap 1 when peer resumes');

      writeFileSync(gateById.get(secondId), 'go\n', 'utf8');
      const [doneA, doneB] = await Promise.all([handleA.done, handleB.done]);
      assert.equal(doneA.state, 'SUCCEEDED');
      assert.equal(doneB.state, 'SUCCEEDED');
      assert.equal(store.get(taskA.taskId).quotaWait, null);
      assert.equal(store.get(taskB.taskId).quotaWait, null);

      const parsedA = JSON.parse(readFileSync(traceA, 'utf8'));
      const parsedB = JSON.parse(readFileSync(traceB, 'utf8'));
      assert.equal(parsedA.turns.length, 2);
      assert.equal(parsedB.turns.length, 2);
      assert.equal(parsedA.turns[0].sessionId, parsedA.turns[1].sessionId);
      assert.equal(parsedB.turns[0].sessionId, parsedB.turns[1].sessionId);
    } finally {
      unsub();
      store.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('13. TaskStore attempt-freshness guard: old attempt or non-existent attempt cannot overwrite or clear newer attempt quotaWait', async () => {
  const dir = makeTempDir('u74-qw-stale-attempt-');
  const { store, tasks: [task] } = createOrchestrationStore(dir, [{
    planKey: 'retry-guard',
    agentId: 'codex-guard-13',
    kind: 'execute',
    mode: 'read-only',
    objective: 'Verify stale/non-existent attempt cannot mutate latest attempt quotaWait',
  }], { maxConcurrency: 2 });

  try {
    // Attempt 1 starts, fails, then task is retried into Attempt 2
    const att1 = store.startAttempt(task.taskId);
    const reset1 = new Date(Date.now() + 30_000).toISOString();
    assert.ok(store.setTaskQuotaWait(task.taskId, att1.attemptId, {
      provider: 'codex',
      resetAt: reset1,
      status: 'waiting',
    }));
    store.complete(task.taskId, att1.attemptId, 'FAILED', 'Attempt 1 failed');
    assert.equal(store.get(task.taskId).quotaWait, null, 'finish must clear quotaWait');

    // Attempt 1 (ended) cannot set quotaWait while task is FAILED or after retry
    assert.equal(
      store.setTaskQuotaWait(task.taskId, att1.attemptId, { provider: 'codex', resetAt: reset1, status: 'waiting' }),
      null,
    );

    store.retryTask(task.taskId);
    assert.equal(store.get(task.taskId).quotaWait, null);
    const att2 = store.startAttempt(task.taskId);
    assert.notEqual(att1.attemptId, att2.attemptId);

    // Attempt 2 enters quotaWait
    const reset2 = new Date(Date.now() + 90_000).toISOString();
    const set2 = store.setTaskQuotaWait(task.taskId, att2.attemptId, {
      provider: 'codex',
      resetAt: reset2,
      status: 'waiting',
    }, { waitingReason: 'Attempt 2 waiting for Codex quota' });
    assert.deepEqual(set2, { provider: 'codex', resetAt: reset2, status: 'waiting' });

    // Stale Attempt 1 MUST NOT overwrite Attempt 2's quotaWait
    const staleOverwrite = store.setTaskQuotaWait(task.taskId, att1.attemptId, {
      provider: 'codex',
      resetAt: reset1,
      status: 'resuming',
    }, { waitingReason: 'STALE_OVERWRITE' });
    assert.equal(staleOverwrite, null, 'Old attempt must NOT overwrite newer attempt quotaWait');
    assert.deepEqual(store.get(task.taskId).quotaWait, { provider: 'codex', resetAt: reset2, status: 'waiting' });
    assert.equal(store.get(task.taskId).waitingReason, 'Attempt 2 waiting for Codex quota');

    // Non-existent attemptId or missing/blank attemptId MUST NOT overwrite or clear Attempt 2's quotaWait
    assert.equal(
      store.setTaskQuotaWait(task.taskId, 'non-existent-attempt-id', { provider: 'codex', resetAt: reset1, status: 'resuming' }),
      null,
    );
    assert.equal(
      store.setTaskQuotaWait(task.taskId, null, { provider: 'codex', resetAt: reset1, status: 'resuming' }),
      null,
    );
    assert.equal(store.clearTaskQuotaWait(task.taskId, att1.attemptId, { clearWaitingReason: true }), false, 'Old attempt must NOT clear newer attempt quotaWait');
    assert.equal(store.clearTaskQuotaWait(task.taskId, 'non-existent-attempt-id', { clearWaitingReason: true }), false, 'Non-existent attempt must NOT clear newer attempt quotaWait');
    assert.equal(store.clearTaskQuotaWait(task.taskId, '', { clearWaitingReason: true }), false, 'Blank attemptId must NOT clear newer attempt quotaWait');
    assert.deepEqual(store.get(task.taskId).quotaWait, { provider: 'codex', resetAt: reset2, status: 'waiting' });

    // Latest Attempt 2 CAN update and clear its own quotaWait cleanly
    assert.deepEqual(
      store.setTaskQuotaWait(task.taskId, att2.attemptId, { provider: 'codex', resetAt: reset2, status: 'waiting_slot' }),
      { provider: 'codex', resetAt: reset2, status: 'waiting_slot' },
    );
    assert.equal(store.clearTaskQuotaWait(task.taskId, att2.attemptId, { clearWaitingReason: true }), true);
    assert.equal(store.get(task.taskId).quotaWait, null);
    assert.equal(store.get(task.taskId).waitingReason, null);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('14. Real offline codex-acp worker strips verified trailing quota error chunk before flush (preserving preceding text), while normal quoted text is untouched', async () => {
  const dir = makeTempDir('u74-qw-strip-tail-');
  const appServerFixture = path.join(__dirname, 'fixtures', 'codex-quota-ui-appserver-fixture.mjs');
  const codexAcpEntry = path.resolve(__dirname, '..', 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js');
  const resetIso = new Date(Date.now() + 3 * 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const mockCodexBin = path.join(dir, 'codex');
  writeFileSync(
    mockCodexBin,
    `#!/bin/sh\nexport ORCA_U74_RESET_ISO="${resetIso}"\nexec "${process.execPath}" "${appServerFixture}" "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(mockCodexBin, 0o755);

  const { store, tasks: [quotaTask, normalTask] } = createOrchestrationStore(dir, [
    {
      planKey: 'real-codex-strip',
      agentId: 'codex-strip-14a',
      kind: 'execute',
      mode: 'read-only',
      objective: 'Verify worker strips echoed trailing usage limit error chunk before flushing',
    },
    {
      planKey: 'normal-quote-preserve',
      agentId: 'codex-strip-14b',
      kind: 'execute',
      mode: 'read-only',
      objective: 'Verify normal output quoting usage limit without provider quota event stays intact',
    },
  ], { maxConcurrency: 2 });

  const traceNormal = path.join(dir, 'trace-normal-14.json');
  try {
    // Part A: Real codex-acp hits usageLimitExceeded after emitting preceding Chinese text
    const realCodexProfile = {
      id: 'codex-strip-14a',
      name: 'Codex Real ACP',
      vendor: 'codex-strip-14a',
      driverKind: 'codex-acp',
      canExecute: true,
      enabled: true,
      command: process.execPath,
      args: [codexAcpEntry],
      environment: {
        CODEX_PATH: mockCodexBin,
        INITIAL_AGENT_MODE: 'read-only',
        MODEL_PROVIDER: 'openai',
        NO_BROWSER: '1',
      },
      selectedModel: 'gpt-5-codex',
      selectedConfig: {},
      capabilities: { sessions: true, cancel: true, approval: true, planMode: true },
    };

    const hQuota = await dispatch(store, quotaTask.taskId, {
      agents: [realCodexProfile],
      timeoutMs: 25_000,
      maxTotalMs: 40_000,
    });

    await waitUntil(() => {
      const t = store.get(quotaTask.taskId);
      if (['FAILED', 'INTERRUPTED', 'CANCELLED', 'SUCCEEDED'].includes(t.state)) {
        throw new Error(`Unexpected state before quota_waiting: ${t.state} ${t.result}`);
      }
      return t.quotaWait?.status === 'waiting' ? t : null;
    }, { timeoutMs: 20_000, label: 'real codex-acp worker quota_waiting' });

    const deltaEvents = store.db
      .prepare("SELECT payload FROM sa_events WHERE task=? AND type='message.delta' ORDER BY seq ASC")
      .all(quotaTask.taskId)
      .map(r => JSON.parse(r.payload || '{}').text || '')
      .join('');
    assert.ok(deltaEvents.includes('已读取目标文件并整理第一阶段分析。'), `Preceding text must be preserved, got: ${deltaEvents}`);
    assert.doesNotMatch(deltaEvents, /usage limit|Upgrade to Pro|chatgpt\.com\/explore\/pro/i, `Provider quota error tail must NOT leak into message.delta: ${deltaEvents}`);
    assert.equal(deltaEvents.includes(resetIso), false, `Raw UTC reset ISO must NOT leak into message.delta: ${deltaEvents}`);

    cancel(store, quotaTask.taskId);
    await hQuota.done;

    // Part B: Normal assistant output quoting "You've hit your usage limit" WITHOUT a provider quota event stays 100% intact
    const normalProfile = makeCodexProfile({
      id: 'codex-strip-14b',
      scenario: 'v2_model_text_fake_session_failure',
      traceFile: traceNormal,
    });
    const hNormal = await dispatch(store, normalTask.taskId, {
      agents: [normalProfile],
      timeoutMs: 10_000,
      maxTotalMs: 20_000,
    });
    const normalDone = await hNormal.done;
    assert.equal(normalDone.state, 'SUCCEEDED');
    const normalPersisted = store.get(normalTask.taskId);
    assert.match(String(normalPersisted?.result || ''), /usage limit/i, 'Normal output quoting usage limit without provider quota event must NOT be stripped');
    const normalDeltas = store.db
      .prepare("SELECT payload FROM sa_events WHERE task=? AND type='message.delta' ORDER BY seq ASC")
      .all(normalTask.taskId)
      .map(r => JSON.parse(r.payload || '{}').text || '')
      .join('');
    assert.match(normalDeltas, /usage limit/i, 'Normal message.delta quoting usage limit must NOT be stripped');
  } finally {
    await shutdownAllWorkers();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
