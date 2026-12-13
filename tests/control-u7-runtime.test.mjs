import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';
import {
  dispatch,
  cancel,
  getActiveWorkerCount,
  getTaskControlState,
  queueTaskFollowup,
  requestTaskPause,
  resumePausedTask,
  answerTaskQuestion,
  resolvePermissionApproval,
  shutdownAllWorkers,
} from '../runtime/executor.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import { canRunMarkCompleted } from '../runtime/review-outcome.mjs';
import { WORKFLOW_MODE_ORCHESTRATION } from '../runtime/orchestration-directive.mjs';
import { removeTempDir, resolveTestTempRoot } from './electron-test-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const fixturePath = path.join(repoRoot, 'tests', 'fixtures', 'orchestration-control-acp-fixture.mjs');

function makeAgentProfile(id, name, extraArgs = []) {
  return {
    id,
    name,
    canExecute: true,
    command: process.execPath,
    args: [fixturePath, `--vendor=${id}`, ...extraArgs],
    defaultMode: 'read-only',
  };
}

async function waitFor(predicate, { timeoutMs = 15000, intervalMs = 30, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function readTrace(tracePath) {
  return JSON.parse(readFileSync(tracePath, 'utf8'));
}

test('U7 Runtime: dual-task isolation, same-ACP-session turn-boundary follow-up, idempotency, and secret redaction', { timeout: 45000 }, async () => {
  const tmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u7-rt-dual-'));
  const store = new TaskStore(path.join(tmpDir, 'u7.sqlite'), { policy: { maxConcurrency: 4 } });
  try {
    const convId = randomUUID();
    store.upsertConversation({ id: convId, title: 'U7 双任务定向补充测试', projectRoot: tmpDir });

    const gateA1 = path.join(tmpDir, 'gate-a1.flag');
    const gateB1 = path.join(tmpDir, 'gate-b1.flag');
    const traceA = path.join(tmpDir, 'trace-a.json');
    const traceB = path.join(tmpDir, 'trace-b.json');

    const agents = [
      makeAgentProfile('u7-worker-a', '核心开发 A', [`--turn1-gate-file=${gateA1}`, `--trace-file=${traceA}`]),
      makeAgentProfile('u7-worker-b', '并行开发 B', [`--turn1-gate-file=${gateB1}`, `--trace-file=${traceB}`]),
    ];

    const tasks = store.record('并行验证双任务定向补充隔离', [
      { id: 'task_a', agentId: 'u7-worker-a', agent: '核心开发 A', roleName: '核心开发', kind: 'execute', mode: 'read-only', objective: '实现任务 A', acceptance: 'ok', dependsOn: [] },
      { id: 'task_b', agentId: 'u7-worker-b', agent: '并行开发 B', roleName: '并行开发', kind: 'execute', mode: 'read-only', objective: '实现任务 B', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: tmpDir, workflowMode: WORKFLOW_MODE_ORCHESTRATION });

    const tA = tasks[0];
    const tB = tasks[1];

    const dA = await dispatch(store, tA.taskId, { agents, timeoutMs: 25000 });
    const dB = await dispatch(store, tB.taskId, { agents, timeoutMs: 25000 });

    // Wait until both real ACP workers have opened their sessions and streamed Turn 1 chunks
    await waitFor(() => {
      const a = store.get(tA.taskId);
      const b = store.get(tB.taskId);
      return Boolean(a.sessionRef && b.sessionRef && a.activity && b.activity);
    }, { label: 'both ACP workers streaming Turn 1' });

    const ctrlA = getTaskControlState(store, { conversationId: convId, runId: tA.runId, taskId: tA.taskId });
    assert.equal(ctrlA.supported, true);
    assert.equal(ctrlA.deliveryMode, 'turn_boundary');
    assert.equal(ctrlA.realtimeSteerSupported, false);
    assert.equal(ctrlA.canSendFollowup, true);
    assert.equal(ctrlA.canPause, true);

    // Queue follow-up strictly to Task A (includes synthetic secret to verify redaction)
    const liveA = store.get(tA.taskId);
    const fuText = '请补充空数组边界测试，同时不要回显 Bearer u7SecretToken9988776655';
    const res1 = queueTaskFollowup(store, {
      conversationId: convId,
      runId: tA.runId,
      taskId: tA.taskId,
      attemptId: liveA.attemptId,
      expectedVersion: liveA.version,
      clientRequestId: 'fu-idemp-1',
      text: fuText,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.deduplicated, false);
    assert.equal(res1.status, 'queued');
    assert.equal(res1.deliveryMode, 'turn_boundary');

    // Same clientRequestId must deduplicate idempotently
    const res1Dup = queueTaskFollowup(store, {
      conversationId: convId,
      runId: tA.runId,
      taskId: tA.taskId,
      attemptId: liveA.attemptId,
      expectedVersion: liveA.version,
      clientRequestId: 'fu-idemp-1',
      text: fuText,
    });
    assert.equal(res1Dup.ok, true);
    assert.equal(res1Dup.deduplicated, true);
    assert.equal(res1Dup.directiveId, res1.directiveId);

    // Second distinct follow-up while first is still queued must be rejected
    assert.throws(() => {
      queueTaskFollowup(store, {
        conversationId: convId,
        runId: tA.runId,
        taskId: tA.taskId,
        attemptId: liveA.attemptId,
        expectedVersion: liveA.version,
        clientRequestId: 'fu-second-2',
        text: '另一条重复补充',
      });
    }, err => err?.code === 'TASK_CONTROL_FOLLOWUP_ALREADY_QUEUED');

    // Release Turn 1 gates on both workers
    writeFileSync(gateA1, 'go', 'utf8');
    writeFileSync(gateB1, 'go', 'utf8');

    const [doneA, doneB] = await Promise.all([dA.done, dB.done]);
    assert.equal(doneA.state, 'SUCCEEDED');
    assert.equal(doneB.state, 'SUCCEEDED');

    // Verify REAL ACP fixture traces on disk!
    const tTraceA = readTrace(traceA);
    const tTraceB = readTrace(traceB);

    assert.equal(tTraceA.sessionNewCalls, 1, 'Task A must NOT open a second paid ACP session');
    assert.equal(tTraceA.turns.length, 2, 'Task A must run Turn 1 + Turn 2 follow-up');
    assert.equal(tTraceA.turns[0].sessionId, tTraceA.turns[1].sessionId, 'Turn 2 must run on EXACT SAME ACP session');
    assert.ok(tTraceA.turns[1].extractedFollowup.includes('请补充空数组边界测试'), 'Fixture must receive exact follow-up text');
    assert.equal(tTraceA.turns[1].prompt.includes('u7SecretToken9988776655'), false, 'Prompt must redact secrets');

    assert.equal(tTraceB.sessionNewCalls, 1);
    assert.equal(tTraceB.turns.length, 1, 'Task B must NOT receive Task A follow-up');
    assert.notEqual(tTraceA.sessionId, tTraceB.sessionId);

    // Verify persisted event stream on Task A vs Task B
    const replayA = store.replayEvents(tA.runId, 0, 200, { taskId: tA.taskId }).events;
    const replayB = store.replayEvents(tB.runId, 0, 200, { taskId: tB.taskId }).events;
    const qEvt = replayA.find(e => e.type === 'task.control_followup_queued');
    const dEvt = replayA.find(e => e.type === 'task.control_followup_delivered');
    assert.ok(qEvt, 'Must persist task.control_followup_queued');
    assert.ok(dEvt, 'Must persist task.control_followup_delivered');
    assert.equal(dEvt.payload.turnNo, 2);
    assert.equal(JSON.stringify(replayA).includes('u7SecretToken9988776655'), false, 'Persisted events must redact secrets');
    assert.equal(replayB.some(e => String(e.type).startsWith('task.control_')), false, 'Task B must have zero control events');
  } finally {
    shutdownAllWorkers();
    store.db.close();
    await removeTempDir(tmpDir);
  }
});

test('U7 Runtime: cooperative pause releases concurrency slot, prevents premature settlement, and resume without input sends ZERO extra prompt', { timeout: 45000 }, async () => {
  const tmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u7-rt-pause-'));
  const store = new TaskStore(path.join(tmpDir, 'u7.sqlite'), { policy: { maxConcurrency: 1 } });
  try {
    const convId = randomUUID();
    store.upsertConversation({ id: convId, title: 'U7 暂停释放并发槽与零空提示收尾', projectRoot: tmpDir });

    const gateP1 = path.join(tmpDir, 'gate-p1.flag');
    const traceP1 = path.join(tmpDir, 'trace-p1.json');
    const traceP2 = path.join(tmpDir, 'trace-p2.json');

    const agents = [
      makeAgentProfile('u7-p1', '暂停开发', [`--turn1-gate-file=${gateP1}`, `--trace-file=${traceP1}`]),
      makeAgentProfile('u7-p2', '槽位验证开发', [`--trace-file=${traceP2}`]),
    ];

    const tasks = store.record('验证暂停释放槽位与无输入收尾', [
      { id: 'p1', agentId: 'u7-p1', agent: '暂停开发', roleName: '主开发', kind: 'execute', mode: 'read-only', objective: '任务 P1', acceptance: 'ok', dependsOn: [] },
      { id: 'p2', agentId: 'u7-p2', agent: '槽位验证开发', roleName: '辅助开发', kind: 'execute', mode: 'read-only', objective: '任务 P2', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: tmpDir, workflowMode: WORKFLOW_MODE_ORCHESTRATION });

    const tP1 = tasks[0];
    const tP2 = tasks[1];

    const dP1 = await dispatch(store, tP1.taskId, { agents, maxConcurrency: 1, timeoutMs: 25000 });
    await waitFor(() => Boolean(store.get(tP1.taskId).sessionRef), { label: 'P1 session opened' });
    assert.equal(getActiveWorkerCount(), 1);

    // While P1 is RUNNING and maxConcurrency=1, dispatching P2 must hit CONCURRENCY_LIMIT
    await assert.rejects(() => dispatch(store, tP2.taskId, { agents, maxConcurrency: 1 }), err => err?.code === 'CONCURRENCY_LIMIT');

    // Request cooperative pause on P1
    const snapP1 = store.get(tP1.taskId);
    const pauseRes = requestTaskPause(store, {
      conversationId: convId,
      runId: tP1.runId,
      taskId: tP1.taskId,
      attemptId: snapP1.attemptId,
      expectedVersion: snapP1.version,
      clientRequestId: 'pause-req-1',
    });
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.pauseState, 'pause_requested');
    assert.equal(pauseRes.controlState.pauseState, 'pause_requested');
    assert.equal(store.get(tP1.taskId).attemptState, 'RUNNING', 'Must NOT pretend immediately paused before turn boundary');

    // Duplicate distinct pause request rejected
    assert.throws(() => {
      requestTaskPause(store, {
        conversationId: convId,
        runId: tP1.runId,
        taskId: tP1.taskId,
        attemptId: snapP1.attemptId,
        expectedVersion: snapP1.version,
        clientRequestId: 'pause-req-2',
      });
    }, err => err?.code === 'TASK_CONTROL_PAUSE_ALREADY_REQUESTED');

    // Release Turn 1 gate -> P1 reaches turn boundary and parks in PAUSED
    writeFileSync(gateP1, 'go', 'utf8');
    await waitFor(() => {
      const st = getTaskControlState(store, { conversationId: convId, runId: tP1.runId, taskId: tP1.taskId });
      return st.pauseState === 'paused';
    }, { label: 'P1 reached cooperative pause boundary' });

    assert.equal(store.get(tP1.taskId).attemptState, 'PAUSED');
    assert.equal(getActiveWorkerCount(), 0, 'Paused worker must release global concurrency slot');

    // With maxConcurrency=1, P2 can now dispatch and finish cleanly while P1 is PAUSED!
    const dP2 = await dispatch(store, tP2.taskId, { agents, maxConcurrency: 1, timeoutMs: 25000 });
    const doneP2 = await dP2.done;
    assert.equal(doneP2.state, 'SUCCEEDED');

    // Run MUST NOT be settled as COMPLETED while P1 is paused!
    const runWhilePaused = store.getRun(tP1.runId);
    assert.equal(runWhilePaused.status, 'ACTIVE');
    assert.equal(canRunMarkCompleted(runWhilePaused), false);

    // Resume P1 with NO new instruction -> finishes cleanly with ZERO extra paid prompt!
    const pausedSnap = store.get(tP1.taskId);
    const resumeRes = resumePausedTask(store, {
      conversationId: convId,
      runId: tP1.runId,
      taskId: tP1.taskId,
      attemptId: pausedSnap.attemptId,
      expectedVersion: pausedSnap.version,
      clientRequestId: 'resume-empty-1',
    });
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.mode, 'finish');

    const doneP1 = await dP1.done;
    assert.equal(doneP1.state, 'SUCCEEDED');

    const tTraceP1 = readTrace(traceP1);
    assert.equal(tTraceP1.turns.length, 1, 'Resume without new input MUST NOT send any extra paid prompt');
  } finally {
    shutdownAllWorkers();
    store.db.close();
    await removeTempDir(tmpDir);
  }
});

test('U7 Runtime: paused resume with follow-up respects maxConcurrency slot queue and preserves ACP permission bridge', { timeout: 45000 }, async () => {
  const tmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u7-rt-slot-perm-'));
  const store = new TaskStore(path.join(tmpDir, 'u7.sqlite'), { policy: { maxConcurrency: 1 } });
  try {
    const convId = randomUUID();
    store.upsertConversation({ id: convId, title: 'U7 槽位排队与权限边界', projectRoot: tmpDir });

    const gateA1 = path.join(tmpDir, 'gate-a1.flag');
    const gateB1 = path.join(tmpDir, 'gate-b1.flag');
    const traceA = path.join(tmpDir, 'trace-a.json');

    const agents = [
      makeAgentProfile('u7-perm-a', '权限测试开发 A', [`--turn1-gate-file=${gateA1}`, '--permission-on-followup', `--trace-file=${traceA}`]),
      makeAgentProfile('u7-slot-b', '占槽开发 B', [`--turn1-gate-file=${gateB1}`]),
    ];

    const tasks = store.record('验证恢复排队与审批不绕过', [
      { id: 'perm_a', agentId: 'u7-perm-a', agent: '权限测试开发 A', roleName: '开发 A', kind: 'execute', mode: 'read-only', objective: 'A', acceptance: 'ok', dependsOn: [] },
      { id: 'slot_b', agentId: 'u7-slot-b', agent: '占槽开发 B', roleName: '开发 B', kind: 'execute', mode: 'read-only', objective: 'B', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: tmpDir, workflowMode: WORKFLOW_MODE_ORCHESTRATION });

    const tA = tasks[0];
    const tB = tasks[1];

    const dA = await dispatch(store, tA.taskId, { agents, maxConcurrency: 1, enablePermissionBridge: true, timeoutMs: 25000 });
    await waitFor(() => Boolean(store.get(tA.taskId).sessionRef), { label: 'A opened' });

    const snapA1 = store.get(tA.taskId);
    requestTaskPause(store, {
      conversationId: convId,
      runId: tA.runId,
      taskId: tA.taskId,
      attemptId: snapA1.attemptId,
      expectedVersion: snapA1.version,
      clientRequestId: 'pause-a',
    });
    writeFileSync(gateA1, 'go', 'utf8');
    await waitFor(() => store.get(tA.taskId).attemptState === 'PAUSED', { label: 'A paused' });

    // Occupy the single concurrency slot with Task B
    const dB = await dispatch(store, tB.taskId, { agents, maxConcurrency: 1, timeoutMs: 25000 });
    await waitFor(() => Boolean(store.get(tB.taskId).sessionRef), { label: 'B running in slot' });

    // Send follow-up to paused Task A while slot is occupied -> must queue for slot!
    const snapA2 = store.get(tA.taskId);
    const fuRes = queueTaskFollowup(store, {
      conversationId: convId,
      runId: tA.runId,
      taskId: tA.taskId,
      attemptId: snapA2.attemptId,
      expectedVersion: snapA2.version,
      clientRequestId: 'fu-slot-a',
      text: '请执行校验脚本验证接口',
      maxConcurrency: 1,
    });
    assert.equal(fuRes.ok, true);
    assert.equal(fuRes.queuedForSlot, true);
    assert.equal(fuRes.controlState.pauseState, 'resume_waiting_slot');

    // Release Task B -> slot frees -> Task A resumes automatically & hits permission approval!
    writeFileSync(gateB1, 'go', 'utf8');
    const doneB = await dB.done;
    assert.equal(doneB.state, 'SUCCEEDED');

    const pendingApproval = await waitFor(() => {
      const run = store.getRun(tA.runId);
      return (run.approvals || []).find(a => a.taskId === tA.taskId && a.decision === 'pending') || null;
    }, { label: 'follow-up turn triggers ACP permission approval' });

    // While WAITING_APPROVAL, task control must refuse with TASK_CONTROL_APPROVAL_PRIORITY
    const ctrlWaitingAp = getTaskControlState(store, { conversationId: convId, runId: tA.runId, taskId: tA.taskId });
    assert.equal(ctrlWaitingAp.supported, false);
    assert.equal(ctrlWaitingAp.reasonCode, 'waiting_approval');

    // Approve permission via canonical store + executor path
    const resolvedAp = store.resolveApproval(pendingApproval.id, 'approved', pendingApproval.actionDigest);
    resolvePermissionApproval(store, resolvedAp);

    const doneA = await dA.done;
    assert.equal(doneA.state, 'SUCCEEDED');
    const tTraceA = readTrace(traceA);
    assert.equal(tTraceA.turns.length, 2);
    assert.equal(tTraceA.turns[0].sessionId, tTraceA.turns[1].sessionId);
    assert.ok(tTraceA.turns[1].output.includes('|PERM:allow_once'), 'Permission bridge must remain active on follow-up turn');
  } finally {
    shutdownAllWorkers();
    store.db.close();
    await removeTempDir(tmpDir);
  }
});

test('U7 Runtime: validation guards (Q&A priority, non-orchestration, historical, stale version/attempt), cancel, crash, and restart recovery', { timeout: 45000 }, async () => {
  const tmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u7-rt-guards-'));
  const dbPath = path.join(tmpDir, 'u7-guards.sqlite');
  let store = new TaskStore(dbPath, { policy: { maxConcurrency: 4 } });
  try {
    const convId = randomUUID();
    const otherConvId = randomUUID();
    store.upsertConversation({ id: convId, title: 'U7 守卫与恢复测试', projectRoot: tmpDir });
    store.upsertConversation({ id: otherConvId, title: '其他会话', projectRoot: tmpDir });

    // 1. Native task question priority
    const traceQ = path.join(tmpDir, 'trace-q.json');
    const qAgents = [
      makeAgentProfile('u7-q', '提问开发', ['--ask-question-turn1=是否启用严格模式？', `--trace-file=${traceQ}`]),
    ];
    const qTasks = store.record('问答优先验证', [
      { id: 'qa1', agentId: 'u7-q', agent: '提问开发', roleName: '开发', kind: 'execute', mode: 'read-only', objective: 'Q', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: tmpDir, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const tQ = qTasks[0];
    const dQ = await dispatch(store, tQ.taskId, { agents: qAgents, timeoutMs: 20000 });
    const pendingQ = await waitFor(() => store.get(tQ.taskId).pendingQuestion, { label: 'pending question' });

    const qCtrl = getTaskControlState(store, { conversationId: convId, runId: tQ.runId, taskId: tQ.taskId });
    assert.equal(qCtrl.supported, false);
    assert.equal(qCtrl.reasonCode, 'waiting_question');
    const snapQ = store.get(tQ.taskId);
    assert.throws(() => {
      queueTaskFollowup(store, {
        conversationId: convId,
        runId: tQ.runId,
        taskId: tQ.taskId,
        attemptId: snapQ.attemptId,
        expectedVersion: snapQ.version,
        text: '绕过提问的补充',
      });
    }, err => err?.code === 'TASK_CONTROL_QUESTION_PRIORITY');

    answerTaskQuestion(store, { questionId: pendingQ.id, answer: '启用严格模式', conversationId: convId, runId: tQ.runId, taskId: tQ.taskId });
    const doneQ = await dQ.done;
    assert.equal(doneQ.state, 'SUCCEEDED');

    // 2. Non-orchestration run must reject control
    const gateDef = path.join(tmpDir, 'gate-def.flag');
    const defAgents = [makeAgentProfile('u7-def', '普通开发', [`--turn1-gate-file=${gateDef}`])];
    const defTasks = store.record('普通模式测试', [
      { id: 'def1', agentId: 'u7-def', agent: '普通开发', roleName: '开发', kind: 'execute', mode: 'read-only', objective: 'D', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: otherConvId, projectRoot: tmpDir, workflowMode: 'default' });
    const tDef = defTasks[0];
    const dDef = await dispatch(store, tDef.taskId, { agents: defAgents, timeoutMs: 20000 });
    await waitFor(() => Boolean(store.get(tDef.taskId).sessionRef), { label: 'default task running' });
    const defCtrl = getTaskControlState(store, { conversationId: otherConvId, runId: tDef.runId, taskId: tDef.taskId });
    assert.equal(defCtrl.supported, false);
    assert.equal(defCtrl.reasonCode, 'not_orchestration');
    writeFileSync(gateDef, 'go', 'utf8');
    await dDef.done;

    // 3. Stale version, wrong attempt, wrong conversation, cancel with queued follow-up -> honest failed receipt
    const gateCancel = path.join(tmpDir, 'gate-cancel.flag');
    const traceCancel = path.join(tmpDir, 'trace-cancel.json');
    const cancelAgents = [makeAgentProfile('u7-cancel', '取消测试开发', [`--turn1-gate-file=${gateCancel}`, `--trace-file=${traceCancel}`])];
    const cancelTasks = store.record('取消与过期目标验证', [
      { id: 'c1', agentId: 'u7-cancel', agent: '取消测试开发', roleName: '开发', kind: 'execute', mode: 'read-only', objective: 'C', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: tmpDir, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const tC = cancelTasks[0];
    const dC = await dispatch(store, tC.taskId, { agents: cancelAgents, timeoutMs: 20000 });
    await waitFor(() => Boolean(store.get(tC.taskId).sessionRef), { label: 'cancel task running' });
    const snapC = store.get(tC.taskId);

    // Wrong conversation
    assert.throws(() => queueTaskFollowup(store, {
      conversationId: otherConvId, runId: tC.runId, taskId: tC.taskId, attemptId: snapC.attemptId, expectedVersion: snapC.version, text: 'x',
    }), err => err?.code === 'TASK_CONTROL_CONVERSATION_MISMATCH');
    // Wrong attempt
    assert.throws(() => queueTaskFollowup(store, {
      conversationId: convId, runId: tC.runId, taskId: tC.taskId, attemptId: 'wrong-attempt', expectedVersion: snapC.version, text: 'x',
    }), err => err?.code === 'TASK_CONTROL_ATTEMPT_MISMATCH');
    // Stale version
    assert.throws(() => queueTaskFollowup(store, {
      conversationId: convId, runId: tC.runId, taskId: tC.taskId, attemptId: snapC.attemptId, expectedVersion: snapC.version + 99, text: 'x',
    }), err => err?.code === 'TASK_CONTROL_VERSION_CONFLICT');

    // Queue follow-up then cancel -> must emit task.control_followup_failed and never execute Turn 2
    queueTaskFollowup(store, {
      conversationId: convId, runId: tC.runId, taskId: tC.taskId, attemptId: snapC.attemptId, expectedVersion: snapC.version, clientRequestId: 'fu-cancel', text: '取消前排入的补充',
    });
    cancel(store, tC.taskId);
    const doneC = await dC.done;
    assert.ok(['CANCELLED', 'INTERRUPTED'].includes(doneC.state));
    const cancelEvts = store.replayEvents(tC.runId, 0, 100, { taskId: tC.taskId }).events;
    const failedFu = cancelEvts.find(e => e.type === 'task.control_followup_failed');
    assert.ok(failedFu, 'Cancelled task must emit honest task.control_followup_failed');
    assert.equal(cancelEvts.some(e => e.type === 'task.control_followup_delivered'), false);

    // 4. Historical run rejected when conversation advances to a newer run
    const histRunId = tC.runId;
    const gateCrash = path.join(tmpDir, 'gate-crash.flag');
    const crashFlag = path.join(tmpDir, 'do-crash.flag');
    const crashAgents = [makeAgentProfile('u7-crash', '掉线测试开发', [`--turn1-gate-file=${gateCrash}`, `--crash-gate-file=${crashFlag}`])];
    const newerTasks = store.record('新轮次掉线与重启验证', [
      { id: 'cr1', agentId: 'u7-crash', agent: '掉线测试开发', roleName: '开发', kind: 'execute', mode: 'read-only', objective: 'CR', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: tmpDir, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const tCr = newerTasks[0];

    const histCtrl = getTaskControlState(store, { conversationId: convId, runId: histRunId, taskId: tC.taskId });
    assert.equal(histCtrl.supported, false);
    assert.equal(histCtrl.reasonCode, 'historical_run');

    // Crash while paused -> cleanly marks INTERRUPTED without silent retry
    const dCr = await dispatch(store, tCr.taskId, { agents: crashAgents, timeoutMs: 20000 });
    await waitFor(() => Boolean(store.get(tCr.taskId).sessionRef), { label: 'crash task running' });
    const snapCr = store.get(tCr.taskId);
    requestTaskPause(store, {
      conversationId: convId, runId: tCr.runId, taskId: tCr.taskId, attemptId: snapCr.attemptId, expectedVersion: snapCr.version, clientRequestId: 'pause-cr',
    });
    writeFileSync(gateCrash, 'go', 'utf8');
    await waitFor(() => store.get(tCr.taskId).attemptState === 'PAUSED', { label: 'crash task paused' });
    writeFileSync(crashFlag, 'crash', 'utf8');
    const doneCr = await dCr.done;
    assert.equal(doneCr.state, 'INTERRUPTED');

    // 5. Simulated app restart while a task is PAUSED -> recoverInterrupted marks INTERRUPTED, zero silent resend
    const gateRestart = path.join(tmpDir, 'gate-restart.flag');
    const restartAgents = [makeAgentProfile('u7-restart', '重启测试开发', [`--turn1-gate-file=${gateRestart}`])];
    const restartTasks = store.record('重启恢复验证', [
      { id: 'rs1', agentId: 'u7-restart', agent: '重启测试开发', roleName: '开发', kind: 'execute', mode: 'read-only', objective: 'RS', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: tmpDir, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const tRs = restartTasks[0];
    await dispatch(store, tRs.taskId, { agents: restartAgents, timeoutMs: 20000 });
    await waitFor(() => Boolean(store.get(tRs.taskId).sessionRef), { label: 'restart task running' });
    const snapRs = store.get(tRs.taskId);
    requestTaskPause(store, {
      conversationId: convId, runId: tRs.runId, taskId: tRs.taskId, attemptId: snapRs.attemptId, expectedVersion: snapRs.version, clientRequestId: 'pause-rs',
    });
    writeFileSync(gateRestart, 'go', 'utf8');
    await waitFor(() => store.get(tRs.taskId).attemptState === 'PAUSED', { label: 'restart task paused' });

    // Force-kill worker + reopen fresh TaskStore (simulates full app restart)
    shutdownAllWorkers();
    store.db.close();
    store = new TaskStore(dbPath, { policy: { maxConcurrency: 4 } });
    const recoveredTask = store.get(tRs.taskId);
    assert.equal(recoveredTask.state, 'INTERRUPTED', 'App restart must mark PAUSED task INTERRUPTED without silent resend');
    assert.ok(String(recoveredTask.result || '').includes('已暂停'), 'Interrupted message must mention paused process exit');
    const postRestartCtrl = getTaskControlState(store, { conversationId: convId, runId: tRs.runId, taskId: tRs.taskId });
    assert.equal(postRestartCtrl.supported, false);
  } finally {
    shutdownAllWorkers();
    try { store.db.close(); } catch {}
    await removeTempDir(tmpDir);
  }
});

test('U7 Runtime: ACP delivery confirmation requires verifiable response (disconnect-before-output stays unconfirmed, first-event preserves strict seq order, no-text end_turn confirms cleanly)', { timeout: 45000 }, async () => {
  const tmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u7-rt-confirm-'));
  const store = new TaskStore(path.join(tmpDir, 'u7-confirm.sqlite'), { policy: { maxConcurrency: 4 } });
  try {
    const convId = randomUUID();
    store.upsertConversation({ id: convId, title: 'U7 真实送达确认边界测试', projectRoot: tmpDir });

    // Case 1: Turn 2 receives session/prompt and disconnects BEFORE any update/output -> MUST NOT report delivered, MUST report unconfirmed & INTERRUPTED, zero blind retry
    const gateDisc = path.join(tmpDir, 'gate-disc.flag');
    const traceDisc = path.join(tmpDir, 'trace-disc.json');
    const discAgents = [
      makeAgentProfile('u7-disc', '断线测试开发', [`--turn1-gate-file=${gateDisc}`, '--turn2-disconnect-before-output', `--trace-file=${traceDisc}`]),
    ];
    const [tDisc] = store.record('第二轮请求后无输出即断开', [
      { id: 'disc1', agentId: 'u7-disc', agent: '断线测试开发', roleName: '断线开发', kind: 'execute', mode: 'read-only', objective: 'D1', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: tmpDir, workflowMode: WORKFLOW_MODE_ORCHESTRATION });

    const dDisc = await dispatch(store, tDisc.taskId, { agents: discAgents, timeoutMs: 20000 });
    await waitFor(() => Boolean(store.get(tDisc.taskId).sessionRef), { label: 'disc worker opened' });
    const snapDisc = store.get(tDisc.taskId);
    queueTaskFollowup(store, {
      conversationId: convId,
      runId: tDisc.runId,
      taskId: tDisc.taskId,
      attemptId: snapDisc.attemptId,
      expectedVersion: snapDisc.version,
      clientRequestId: 'fu-disc-1',
      text: '第二轮未输出即断线验证指令',
    });
    writeFileSync(gateDisc, 'go', 'utf8');
    const doneDisc = await dDisc.done;
    assert.equal(doneDisc.state, 'INTERRUPTED', 'Abrupt disconnect before Turn 2 ACP confirmation must end INTERRUPTED');

    const discTrace = readTrace(traceDisc);
    assert.equal(discTrace.sessionNewCalls, 1, 'Must NOT silently retry or spawn a new session');
    assert.equal(discTrace.turns.length, 2, 'Fixture must have actually received Turn 2 session/prompt before crashing');
    assert.equal(discTrace.turns[1].disconnectedBeforeOutput, true);

    const discEvts = store.replayEvents(tDisc.runId, 0, 200, { taskId: tDisc.taskId }).events;
    assert.equal(discEvts.some(e => e.type === 'task.control_followup_delivered'), false, 'MUST NEVER falsely emit delivered before ACP confirmation');
    const unconfEvt = discEvts.find(e => e.type === 'task.control_followup_failed');
    assert.ok(unconfEvt, 'Must persist honest failed/unconfirmed follow-up event');
    assert.equal(unconfEvt.payload.status, 'unconfirmed');
    assert.equal(unconfEvt.payload.unconfirmed, true);

    // Case 2: Normal first-event confirmation preserves strict seq order: last Turn 1 delta < delivered < first Turn 2 delta
    const gateOrd = path.join(tmpDir, 'gate-ord.flag');
    const traceOrd = path.join(tmpDir, 'trace-ord.json');
    const ordAgents = [
      makeAgentProfile('u7-ord', '次序测试开发', [`--turn1-gate-file=${gateOrd}`, `--trace-file=${traceOrd}`]),
    ];
    const [tOrd] = store.record('正常首事件确认与回放次序', [
      { id: 'ord1', agentId: 'u7-ord', agent: '次序测试开发', roleName: '次序开发', kind: 'execute', mode: 'read-only', objective: 'O1', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: tmpDir, workflowMode: WORKFLOW_MODE_ORCHESTRATION });

    const dOrd = await dispatch(store, tOrd.taskId, { agents: ordAgents, timeoutMs: 20000 });
    await waitFor(() => Boolean(store.get(tOrd.taskId).sessionRef), { label: 'ord worker opened' });
    const snapOrd = store.get(tOrd.taskId);
    queueTaskFollowup(store, {
      conversationId: convId,
      runId: tOrd.runId,
      taskId: tOrd.taskId,
      attemptId: snapOrd.attemptId,
      expectedVersion: snapOrd.version,
      clientRequestId: 'fu-ord-1',
      text: '核对首事件确认与回放顺序',
    });
    writeFileSync(gateOrd, 'go', 'utf8');
    const doneOrd = await dOrd.done;
    assert.equal(doneOrd.state, 'SUCCEEDED');

    const ordEvts = store.replayEvents(tOrd.runId, 0, 200, { taskId: tOrd.taskId }).events;
    const delivEvt = ordEvts.find(e => e.type === 'task.control_followup_delivered');
    assert.ok(delivEvt, 'Must emit delivered on first verifiable ACP event');
    assert.equal(delivEvt.payload.evidence, 'first_chunk');
    const turn1DoneDelta = ordEvts.find(e => e.type === 'message.delta' && String(e.payload?.text || '').includes('TURN1_DONE'));
    const turn2FirstDelta = ordEvts.find(e => e.type === 'message.delta' && String(e.payload?.text || '').includes('第 2 轮回应'));
    assert.ok(turn1DoneDelta && turn2FirstDelta);
    assert.ok(turn1DoneDelta.seq < delivEvt.seq, 'delivered seq must come strictly AFTER Turn 1 completion output');
    assert.ok(delivEvt.seq < turn2FirstDelta.seq, 'delivered seq must come strictly BEFORE Turn 2 first output');

    // Case 3: No-text clean end_turn on Turn 2 confirms cleanly via prompt_completed
    const gateEmpty = path.join(tmpDir, 'gate-empty.flag');
    const traceEmpty = path.join(tmpDir, 'trace-empty.json');
    const emptyAgents = [
      makeAgentProfile('u7-empty', '无文本成功开发', [`--turn1-gate-file=${gateEmpty}`, '--turn2-empty-success', `--trace-file=${traceEmpty}`]),
    ];
    const [tEmpty] = store.record('无文本成功确认', [
      { id: 'emp1', agentId: 'u7-empty', agent: '无文本成功开发', roleName: '静默开发', kind: 'execute', mode: 'read-only', objective: 'E1', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: tmpDir, workflowMode: WORKFLOW_MODE_ORCHESTRATION });

    const dEmpty = await dispatch(store, tEmpty.taskId, { agents: emptyAgents, timeoutMs: 20000 });
    await waitFor(() => Boolean(store.get(tEmpty.taskId).sessionRef), { label: 'empty-turn2 worker opened' });
    const snapEmpty = store.get(tEmpty.taskId);
    queueTaskFollowup(store, {
      conversationId: convId,
      runId: tEmpty.runId,
      taskId: tEmpty.taskId,
      attemptId: snapEmpty.attemptId,
      expectedVersion: snapEmpty.version,
      clientRequestId: 'fu-empty-1',
      text: '静默确认无需额外正文',
    });
    writeFileSync(gateEmpty, 'go', 'utf8');
    const doneEmpty = await dEmpty.done;
    assert.equal(doneEmpty.state, 'SUCCEEDED', 'Clean no-text ACP end_turn must succeed');

    const emptyTrace = readTrace(traceEmpty);
    assert.equal(emptyTrace.turns.length, 2);
    assert.equal(emptyTrace.turns[1].emptySuccess, true);
    assert.equal(emptyTrace.turns[0].sessionId, emptyTrace.turns[1].sessionId);

    const emptyEvts = store.replayEvents(tEmpty.runId, 0, 200, { taskId: tEmpty.taskId }).events;
    const emptyDeliv = emptyEvts.find(e => e.type === 'task.control_followup_delivered');
    assert.ok(emptyDeliv, 'No-text clean ACP end_turn must confirm delivery via prompt_completed');
    assert.equal(emptyDeliv.payload.evidence, 'prompt_completed');
  } finally {
    shutdownAllWorkers();
    store.db.close();
    await removeTempDir(tmpDir);
  }
});
