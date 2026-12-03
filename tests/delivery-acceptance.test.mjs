import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import { TurnQueueCoordinator } from '../runtime/turn-queue.mjs';
import { resolveDeliveryEvidence } from '../runtime/approval-evidence.mjs';
import { runWorkspaceTests } from '../runtime/test-runner.mjs';
import { buildBoardViewModel } from '../plugins/task-board/board-model.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));

function initTempGitRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-deliv-git-'));
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@local']);
  writeFileSync(path.join(dir, 'calc.mjs'), 'export function avg(arr) {\n  return arr.reduce((a, b) => a + b, 0) / arr.length;\n}\n', 'utf8');
  writeFileSync(path.join(dir, 'test.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { avg } from './calc.mjs';",
    "assert.equal(avg([2, 4]), 3);",
    "console.log('CALC_TEST_PASS');",
  ].join('\n'), 'utf8');
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'delivery-acceptance-fixture',
    type: 'module',
    scripts: { test: 'node test.mjs' },
  }, null, 2), 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'Initial calc commit']);
  return dir;
}

function makeTempStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-deliv-db-'));
  const dbPath = path.join(dir, 'store.sqlite');
  const store = new TaskStore(dbPath);
  return {
    store,
    dbPath,
    cleanup() {
      try { store.db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeWriterProfile(id, file, content) {
  return {
    id,
    name: id,
    vendor: 'Fixture',
    kind: 'external',
    protocol: 'acp',
    command: process.execPath,
    args: [fixturePath, `--vendor=${id}`, `--write-file=${file}`, `--write-content=${content}`],
    environment: { PATH: process.env.PATH },
    nativeAcp: true,
    canExecute: true,
    enabled: true,
    capabilities: { sessions: true, resumeSession: false, cancel: true, steering: false, approval: false, usage: false, planMode: true, delegate: false },
  };
}

test('ID reuse (workId/parentRunId/deliveryRound), legacy fallback, and cascade deletion', () => {
  const { store, cleanup } = makeTempStore();
  try {
    const convId = randomUUID();
    const req1 = randomUUID();
    store.reserve(req1, convId, '实现统计平均数模块', ['codex']);
    const [t1] = store.record(
      '实现统计平均数模块',
      [{ id: 'exec-1', agentId: 'codex', roleName: '后端工程师', kind: 'execute', mode: 'read-only', objective: '实现 avg', acceptance: 'ok', dependsOn: [] }],
      req1,
      { conversation: convId },
    );
    const run1 = store.getRun(t1.runId);
    assert.equal(run1.workId, run1.runId, 'Round 1 workId must reuse canonical runId');
    assert.equal(run1.parentRunId, null);
    assert.equal(run1.deliveryRound, 1);

    // Legacy row with NULL work_id resolves seamlessly to run.id
    const legacyConv = randomUUID();
    const legacyRunId = randomUUID();
    store.db.prepare('INSERT INTO sa_runs(id, goal, conversation, status, work_id) VALUES(?,?,?,?,NULL)')
      .run(legacyRunId, 'Legacy goal', legacyConv, 'COMPLETED');
    const legacyTaskId = randomUUID();
    store.db.prepare(`
      INSERT INTO sa_tasks(id, run, plan_key, spec, state)
      VALUES(?,?,?,?,?)
    `).run(legacyTaskId, legacyRunId, 'leg-1', JSON.stringify({ id: 'leg-1', objective: 'legacy task', agentId: 'codex', mode: 'read-only' }), 'SUCCEEDED');
    const legacyRun = store.getRun(legacyRunId);
    assert.equal(legacyRun.workId, legacyRunId);
    assert.equal(legacyRun.deliveryRound, 1);

    // Deleting conversation with sa_deliveries cleans up FK constraints cleanly
    store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED' WHERE id=?").run(t1.taskId);
    store.setRunStatus(t1.runId, 'COMPLETED');
    const deliv = store.ensureDeliveryForRun(t1.runId, { summary: 'R1 summary' });
    assert.equal(deliv.workId, t1.runId);
    assert.equal(deliv.roundNo, 1);
    assert.equal(deliv.acceptanceStatus, 'pending');

    const delRes = store.deleteConversation(convId);
    assert.equal(delRes.deleted, true);
    assert.equal(store.getDelivery(deliv.id), null);
  } finally {
    cleanup();
  }
});

test('Git merge approval and human acceptance are recorded separately across rounds', { timeout: 30000 }, async () => {
  const repoDir = initTempGitRepo();
  const wtBase = mkdtempSync(path.join(tmpdir(), 'sa-deliv-wt-'));
  const { store, cleanup } = makeTempStore();
  try {
    const convId = randomUUID();
    const writer = makeWriterProfile('writer-r1', 'calc.mjs', 'export function avg(arr) {\n  return arr.reduce((a, b) => a + b, 0) / arr.length;\n}\n// r1\n');
    const orch = new Orchestrator(store, { getAgents: async () => [writer], worktreeBaseDir: wtBase });

    const [t1] = store.record(
      '修复 avg 计算模块',
      [{ id: 'exec-r1', agentId: 'writer-r1', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '实现 avg 函数', acceptance: '测试通过', dependsOn: [] }],
      null,
      { conversation: convId, projectRoot: repoDir },
    );
    const run1Id = t1.runId;
    await orch.dispatchTask(t1.taskId);
    await orch.awaitTasks([t1.taskId]);

    const ws1 = store.listWorkspaces(run1Id)[0];
    const test1 = await runWorkspaceTests({
      cwd: ws1.rootPath,
      command: 'npm test',
      store,
      runId: run1Id,
      taskId: t1.taskId,
      workspaceId: ws1.id,
      branch: ws1.branch,
      headCommit: ws1.headCommit,
    });
    assert.equal(test1.ok, true);

    const { approval } = await orch.requestMerge(run1Id, { targetBranch: 'main' });
    assert.equal(approval.kind, 'git_merge');
    assert.equal(approval.decision, 'pending');

    // Approve Git merge -> records approval approved AND creates pending human delivery separately!
    const merged = await orch.resolveApproval(approval.id, 'approved', approval.actionDigest);
    assert.equal(merged.executed, true);
    assert.ok(merged.delivery, 'Approving git_merge must record a separate delivery awaiting human acceptance');

    const storedAp = store.getApproval(approval.id);
    assert.equal(storedAp.kind, 'git_merge');
    assert.equal(storedAp.decision, 'approved');

    const run1AfterMerge = store.getRun(run1Id);
    assert.equal(run1AfterMerge.delivery.id, merged.delivery.id);
    assert.equal(run1AfterMerge.delivery.mergeApprovalId, approval.id);
    assert.equal(run1AfterMerge.delivery.acceptanceStatus, 'pending', 'Git merge approval must NOT auto-accept human delivery');
    assert.equal(run1AfterMerge.delivery.evidence.mergeApproval?.decision, 'approved');
    assert.match(run1AfterMerge.delivery.evidence.test?.output || '', /CALC_TEST_PASS/);

    // Human acceptance is recorded explicitly on sa_deliveries
    const accepted = orch.acceptDelivery({ deliveryId: merged.delivery.id, comment: '边界与风格均符合要求' });
    assert.equal(accepted.ok, true);
    assert.equal(accepted.delivery.acceptanceStatus, 'accepted');
    assert.equal(accepted.delivery.acceptanceFeedback, '边界与风格均符合要求');
    assert.ok(accepted.delivery.acceptedAt);
    assert.equal(store.getApproval(approval.id).decision, 'approved');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
    cleanup();
  }
});

test('Per-round immutable evidence isolation across rework & single work card with waiting items', { timeout: 30000 }, async () => {
  const { store, cleanup } = makeTempStore();
  try {
    const convId = randomUUID();
    const projRoot = mkdtempSync(path.join(tmpdir(), 'sa-deliv-proj-'));
    try {
      const dummyAgent = {
        id: 'dev-a',
        name: 'Dev A',
        kind: 'external',
        canExecute: true,
        capabilities: {},
      };
      const orch = new Orchestrator(store, { getAgents: async () => [dummyAgent] });

      // Seed Round 1 directly
      const [t1] = store.record(
        '实现订单退款幂等',
        [{ id: 'impl-r1', agentId: 'dev-a', roleName: '后端工程师', kind: 'execute', mode: 'read-only', objective: '首次实现幂等校验', acceptance: '通过', dependsOn: [] }],
        null,
        { conversation: convId },
      );
      const run1 = t1.runId;
      store.db.prepare('UPDATE sa_runs SET project_root=? WHERE id=?').run(projRoot, run1);
      store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', result='Round 1 impl done' WHERE id=?").run(t1.taskId);
      const ws1 = store.recordWorkspace({
        runId: run1,
        taskId: t1.taskId,
        projectRoot: projRoot,
        rootPath: path.join(projRoot, '.wt1'),
        branch: 'sa/r1/exec',
        baseCommit: '0000',
        headCommit: '1111aaaa1111aaaa',
        status: 'COMPLETED',
        diffSummary: 'ROUND_1_DIFF_SUMMARY',
      });
      const diff1 = store.recordArtifact({
        runId: run1,
        taskId: t1.taskId,
        kind: 'git_diff',
        content: 'diff --git a/refund.js b/refund.js\n+ROUND_1_BUGGY_CODE',
        metadata: { workspaceId: ws1.id, branch: 'sa/r1/exec', headCommit: '1111aaaa1111aaaa', diffSummary: 'ROUND_1_DIFF_SUMMARY', changedFiles: ['refund.js'] },
      });
      const test1 = store.recordArtifact({
        runId: run1,
        taskId: t1.taskId,
        kind: 'test_output',
        content: 'ROUND_1_TEST_OUTPUT # pass 1',
        metadata: { workspaceId: ws1.id, branch: 'sa/r1/exec', headCommit: '1111aaaa1111aaaa', command: 'npm test', ok: true, exitCode: 0, durationMs: 25 },
      });
      store.setRunStatus(run1, 'COMPLETED');
      const d1 = store.ensureDeliveryForRun(run1, { diffArtifactId: diff1.id, testArtifactId: test1.id });
      assert.equal(d1.roundNo, 1);

      // Request changes on Round 1 -> starts Round 2 with same workId
      const rework = await orch.requestDeliveryChanges({
        deliveryId: d1.id,
        feedback: '重复并发请求时缺少锁保护',
        autoDispatch: false,
        agents: [dummyAgent],
      });
      assert.equal(rework.ok, true);
      assert.equal(rework.roundNo, 2);
      const run2 = rework.followupRunId;
      store.db.prepare('UPDATE sa_runs SET project_root=? WHERE id=?').run(projRoot, run2);

      const r2Detail = store.getRun(run2);
      assert.equal(r2Detail.workId, run1);
      assert.equal(r2Detail.parentRunId, run1);
      assert.equal(r2Detail.deliveryRound, 2);

      // While Round 2 has READY subtask & active test run, board card MUST stay out of done/待验收 and list concrete waiting items
      const t2 = r2Detail.tasks[0];
      const activeTest = store.beginTestRun({ runId: run2, taskId: t2.taskId, command: 'npm run test:e2e', cwd: projRoot });
      try {
        assert.throws(
          () => orch.acceptDelivery({ deliveryId: d1.id }),
          err => err.code === 'DELIVERY_ALREADY_DECIDED',
        );

        const snapRunning = store.getTaskSnapshot({ projectRoot: projRoot, scope: 'project' });
        const modelRunning = buildBoardViewModel(snapRunning, { scope: 'project' });
        const allCardsRunning = [
          ...modelRunning.columns.todo,
          ...modelRunning.columns.running,
          ...modelRunning.columns.attention,
          ...modelRunning.columns.done,
        ];
        const workCardsRunning = allCardsRunning.filter(c => c.workId === run1);
        assert.equal(workCardsRunning.length, 1, 'Work must appear as strictly ONE card across rounds');
        assert.equal(workCardsRunning[0].column, 'running', 'Active test/subtask must keep card in running');
        assert.ok(workCardsRunning[0].waitingItems.some(w => w.kind === 'test' && w.label.includes('npm run test:e2e')));
        assert.ok(workCardsRunning[0].waitingItems.some(w => w.kind === 'task'));
      } finally {
        store.endTestRun(run2, activeTest.id, { ok: true, exitCode: 0, command: 'npm run test:e2e' });
      }

      // Finish Round 2 with its OWN commit, diff, test output, and delivery
      store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', result='Round 2 fixed lock' WHERE id=?").run(t2.taskId);
      const ws2 = store.recordWorkspace({
        runId: run2,
        taskId: t2.taskId,
        projectRoot: projRoot,
        rootPath: path.join(projRoot, '.wt2'),
        branch: 'sa/r2/repair',
        baseCommit: '1111aaaa1111aaaa',
        headCommit: '2222bbbb2222bbbb',
        status: 'COMPLETED',
        diffSummary: 'ROUND_2_DIFF_SUMMARY',
      });
      const diff2 = store.recordArtifact({
        runId: run2,
        taskId: t2.taskId,
        kind: 'git_diff',
        content: 'diff --git a/refund.js b/refund.js\n+ROUND_2_FIXED_LOCK',
        metadata: { workspaceId: ws2.id, branch: 'sa/r2/repair', headCommit: '2222bbbb2222bbbb', diffSummary: 'ROUND_2_DIFF_SUMMARY', changedFiles: ['refund.js'] },
      });
      const test2 = store.recordArtifact({
        runId: run2,
        taskId: t2.taskId,
        kind: 'test_output',
        content: 'ROUND_2_TEST_OUTPUT # pass 2',
        metadata: { workspaceId: ws2.id, branch: 'sa/r2/repair', headCommit: '2222bbbb2222bbbb', command: 'npm test', ok: true, exitCode: 0, durationMs: 30 },
      });
      const d2 = store.ensureDeliveryForRun(run2, { diffArtifactId: diff2.id, testArtifactId: test2.id });
      store.setRunStatus(run2, 'COMPLETED');

      // Cannot accept Round 2 while another test is running on Round 2
      const activeTest2 = store.beginTestRun({ runId: run2, taskId: t2.taskId, command: 'node --test', cwd: projRoot });
      assert.throws(
        () => orch.acceptDelivery({ deliveryId: d2.id }),
        err => err.code === 'DELIVERY_HAS_UNFINISHED_WORK',
      );
      store.endTestRun(run2, activeTest2.id, { ok: true, exitCode: 0, artifactId: test2.id, command: 'node --test' });

      // Both rounds' evidence remain strictly isolated!
      const finalR2 = store.getRun(run2);
      assert.equal(finalR2.workDeliveries.length, 2);
      const [ev1, ev2] = finalR2.workDeliveries;
      assert.equal(ev1.roundNo, 1);
      assert.equal(ev1.acceptanceStatus, 'changes_requested');
      assert.equal(ev1.acceptanceFeedback, '重复并发请求时缺少锁保护');
      assert.match(ev1.evidence.diff.content, /ROUND_1_BUGGY_CODE/);
      assert.doesNotMatch(ev1.evidence.diff.content, /ROUND_2_FIXED_LOCK/);
      assert.match(ev1.evidence.test.output, /ROUND_1_TEST_OUTPUT/);

      assert.equal(ev2.roundNo, 2);
      assert.equal(ev2.acceptanceStatus, 'pending');
      assert.match(ev2.evidence.diff.content, /ROUND_2_FIXED_LOCK/);
      assert.doesNotMatch(ev2.evidence.diff.content, /ROUND_1_BUGGY_CODE/);
      assert.match(ev2.evidence.test.output, /ROUND_2_TEST_OUTPUT/);

      // Direct resolveDeliveryEvidence check
      const resolved1 = resolveDeliveryEvidence(ev1, store.getRun(run1));
      assert.equal(resolved1.diff.headCommit, '1111aaaa1111aaaa');

      // Accept Round 2 -> board card moves to done while remaining strictly ONE card with 2 rounds
      orch.acceptDelivery({ deliveryId: d2.id });
      const snapDone = store.getTaskSnapshot({ projectRoot: projRoot, scope: 'project' });
      const modelDone = buildBoardViewModel(snapDone, { scope: 'project' });
      assert.equal(modelDone.columns.done.length, 1);
      assert.equal(modelDone.columns.attention.length, 0);
      assert.equal(modelDone.columns.done[0].workId, run1);
      assert.equal(modelDone.columns.done[0].roundCount, 2);
      assert.equal(modelDone.columns.done[0].rounds.length, 2);
      assert.equal(modelDone.columns.done[0].rounds[0].delivery.acceptanceFeedback, '重复并发请求时缺少锁保护');
      assert.equal(modelDone.columns.done[0].rounds[1].delivery.acceptanceStatus, 'accepted');
    } finally {
      rmSync(projRoot, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

test('TurnQueue preserves independent queued requirements order across merge approval, acceptance wait, and rework until accepted', async () => {
  const { store, cleanup } = makeTempStore();
  const dispatched = [];
  const dummyAgent = { id: 'dev-q', name: 'Dev Q', kind: 'external', canExecute: true, capabilities: {} };
  const orch = new Orchestrator(store, { getAgents: async () => [dummyAgent] });

  const turnQueue = new TurnQueueCoordinator({
    store,
    orchestrator: orch,
    executeTurn: async ({ item }) => {
      dispatched.push(item.content);
      return { outcome: 'succeeded', runId: null };
    },
  });

  try {
    const convId = randomUUID();
    const req1 = randomUUID();
    store.reserve(req1, convId, '主需求：实现折扣引擎', ['dev-q']);
    const [t1] = store.record(
      '主需求：实现折扣引擎',
      [{ id: 'q-r1', agentId: 'dev-q', roleName: '后端工程师', kind: 'execute', mode: 'read-only', objective: '开发折扣引擎', acceptance: 'ok', dependsOn: [] }],
      req1,
      { conversation: convId },
    );
    const run1 = t1.runId;

    // Enqueue 2 independent requirements while Round 1 is active
    store.enqueueMessage({ conversationId: convId, runId: run1, content: '独立需求 1：补充监控埋点' });
    turnQueue.onMessageEnqueued(convId);
    store.enqueueMessage({ conversationId: convId, runId: run1, content: '独立需求 2：清理历史配置' });
    turnQueue.onMessageEnqueued(convId);

    // Round 1 delivers -> waits for human acceptance -> queued items paused in original order
    store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed' WHERE id=?").run(t1.taskId);
    const d1 = store.ensureDeliveryForRun(run1, { summary: 'R1 delivered' });
    store.setRunStatus(run1, 'COMPLETED');
    await new Promise(r => setTimeout(r, 40));

    assert.deepEqual(dispatched, [], 'Queued requirements must NOT execute while waiting for human acceptance');
    const qWait1 = store.getQueueState(convId);
    assert.equal(qWait1.paused, true);
    assert.equal(qWait1.pauseReason, 'waiting_acceptance');
    assert.deepEqual(qWait1.items.map(i => i.content), ['独立需求 1：补充监控埋点', '独立需求 2：清理历史配置']);

    // User clicks "需要修改" -> rework Round 2 starts; queued requirements stay paused in exact order
    const rework = await orch.requestDeliveryChanges({
      deliveryId: d1.id,
      feedback: '折扣上限需要封顶 80%',
      autoDispatch: false,
      agents: [dummyAgent],
    });
    const run2 = rework.followupRunId;
    await new Promise(r => setTimeout(r, 40));

    assert.deepEqual(dispatched, [], 'Queued requirements must NOT jump ahead when requesting changes');
    const qRework = store.getQueueState(convId);
    assert.equal(qRework.paused, true);
    assert.equal(qRework.pauseReason, 'rework_in_progress');
    assert.deepEqual(qRework.items.map(i => i.content), ['独立需求 1：补充监控埋点', '独立需求 2：清理历史配置']);

    // Round 2 finishes and delivers -> STILL paused at waiting_acceptance until user accepts
    const t2 = store.tasks(run2)[0];
    store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed' WHERE id=?").run(t2.taskId);
    const d2 = store.ensureDeliveryForRun(run2, { summary: 'R2 delivered' });
    store.setRunStatus(run2, 'COMPLETED');
    await new Promise(r => setTimeout(r, 40));

    assert.deepEqual(dispatched, [], 'Round 2 delivery must still wait for human acceptance');
    const qWait2 = store.getQueueState(convId);
    assert.equal(qWait2.paused, true);
    assert.equal(qWait2.pauseReason, 'waiting_acceptance');
    assert.deepEqual(qWait2.items.map(i => i.content), ['独立需求 1：补充监控埋点', '独立需求 2：清理历史配置']);

    // User clicks "验收通过" -> queue unpauses automatically and consumes strictly in original order #1 -> #2!
    orch.acceptDelivery({ deliveryId: d2.id });
    await new Promise(r => setTimeout(r, 80));

    assert.deepEqual(dispatched, ['独立需求 1：补充监控埋点', '独立需求 2：清理历史配置']);
    assert.equal(store.getQueueState(convId).items.length, 0);
    assert.equal(store.getQueueState(convId).paused, false);
  } finally {
    turnQueue.destroy();
    cleanup();
  }
});

async function waitForRunSettled(store, runId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = store.getRun(runId);
    if (info && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(info.status) && info.delivery) {
      return info;
    }
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for rework run ${runId} to settle`);
}

test('Concurrency Regression ①: duplicate concurrent requestDeliveryChanges creates strictly one Round 2 run, one repair task, and at most one dispatch', async () => {
  const projRoot = initTempGitRepo();
  const { store, dbPath, cleanup } = makeTempStore();
  const wtDir = path.join(path.dirname(dbPath), 'wt');
  try {
    const writer = makeWriterProfile('writer-conc-1', 'conc-fix.txt', 'fixed-once');
    let callersAtGetAgents = 0;
    let releaseBarrier;
    const bothArrived = new Promise(resolve => { releaseBarrier = resolve; });

    let dispatchCount = 0;
    const dispatchedRunIds = [];

    const orch = new Orchestrator(store, {
      worktreeBaseDir: wtDir,
      getAgents: async () => {
        callersAtGetAgents += 1;
        if (callersAtGetAgents >= 2) {
          releaseBarrier();
        } else {
          await bothArrived;
        }
        return [writer];
      },
    });
    const origDispatchAllReady = orch.dispatchAllReady.bind(orch);
    orch.dispatchAllReady = async (runId, options) => {
      dispatchCount += 1;
      dispatchedRunIds.push(runId);
      return origDispatchAllReady(runId, options);
    };

    const convId = randomUUID();
    const req1 = randomUUID();
    store.reserve(req1, convId, '并发返工唯一性回归', [writer.id]);
    const [t1] = store.record(
      '并发返工唯一性回归',
      [{
        id: 'exec-1',
        agentId: writer.id,
        roleName: '后端工程师',
        kind: 'execute',
        mode: 'read-write',
        objective: '实现第一版模块',
        acceptance: '测试通过',
        dependsOn: [],
      }],
      req1,
      { conversation: convId, projectRoot: projRoot },
    );
    const run1 = t1.runId;
    store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed' WHERE id=?").run(t1.taskId);
    const d1 = store.ensureDeliveryForRun(run1, { summary: 'Round 1 初始交付' });
    store.setRunStatus(run1, 'COMPLETED');

    const [resA, resB] = await Promise.allSettled([
      orch.requestDeliveryChanges({
        deliveryId: d1.id,
        feedback: '第一次提交：请补充锁保护',
        autoDispatch: true,
        autoRunTests: false,
        autoRequestMerge: false,
      }),
      orch.requestDeliveryChanges({
        deliveryId: d1.id,
        feedback: '第二次并发提交：请补充锁保护',
        autoDispatch: true,
        autoRunTests: false,
        autoRequestMerge: false,
      }),
    ]);

    const fulfilled = [resA, resB].filter(r => r.status === 'fulfilled');
    const rejected = [resA, resB].filter(r => r.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'Expected strictly one requestDeliveryChanges call to win');
    assert.equal(rejected.length, 1, 'Expected the duplicate concurrent call to be rejected');
    assert.equal(rejected[0].reason?.code, 'DELIVERY_ALREADY_DECIDED');

    const winnerRunId = fulfilled[0].value.followupRunId;
    assert.equal(fulfilled[0].value.roundNo, 2);

    // Wait for spawned worker & watcher to settle cleanly before DB inspection/cleanup
    await orch.awaitTasks(store.tasks(winnerRunId).map(t => t.taskId), { timeoutMs: 15000 });
    await waitForRunSettled(store, winnerRunId);

    assert.equal(dispatchCount, 1, 'dispatchAllReady must run at most once');
    assert.deepEqual(dispatchedRunIds, [winnerRunId]);

    const allWorkRuns = store.db
      .prepare('SELECT id, parent_run_id, delivery_round FROM sa_runs WHERE work_id = ? ORDER BY delivery_round ASC')
      .all(run1);
    assert.equal(allWorkRuns.length, 2, 'Strictly Round 1 + single Round 2 in sa_runs');
    assert.equal(allWorkRuns[0].id, run1);
    assert.equal(allWorkRuns[1].id, winnerRunId);
    assert.equal(allWorkRuns[1].parent_run_id, run1);
    assert.equal(allWorkRuns[1].delivery_round, 2);

    const parentCount = store.db
      .prepare('SELECT count(*) AS n FROM sa_runs WHERE parent_run_id = ?')
      .get(run1).n;
    assert.equal(parentCount, 1);

    const round2Tasks = store.tasks(winnerRunId);
    assert.equal(round2Tasks.length, 1, 'Strictly one repair task created for Round 2');
    assert.equal(round2Tasks[0].kind, 'repair');

    const changeMsgs = store.db
      .prepare("SELECT metadata_json FROM sa_messages WHERE conversation_id = ? AND metadata_json LIKE '%acceptance_changes_requested%'")
      .all(convId);
    assert.equal(changeMsgs.length, 1, 'Strictly one acceptance_changes_requested message logged');

    const convRow = store.db.prepare('SELECT latest_run_id FROM sa_conversations WHERE id = ?').get(convId);
    assert.equal(convRow.latest_run_id, winnerRunId);

    // Schema-level partial unique index safety check: duplicate parent_run_id must fail at DB layer too
    assert.throws(
      () => {
        store.db
          .prepare("INSERT INTO sa_runs(id, goal, conversation, status, work_id, parent_run_id, delivery_round) VALUES(?,?,?,?,?,?,?)")
          .run(randomUUID(), 'duplicate parent guard', convId, 'RUNNING', run1, run1, 3);
      },
      err => err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(String(err?.message || '')),
    );
  } finally {
    cleanup();
    rmSync(projRoot, { recursive: true, force: true });
  }
});

test('Concurrency Regression ②: simultaneous acceptDelivery and requestDeliveryChanges yields strictly one decision with zero orphan runs', async () => {
  // Subcase A: acceptDelivery commits while requestDeliveryChanges is suspended before its SQLite transaction
  {
    const projRoot = initTempGitRepo();
    const { store, dbPath, cleanup } = makeTempStore();
    const wtDir = path.join(path.dirname(dbPath), 'wt');
    try {
      const writer = makeWriterProfile('writer-conc-2a', 'conc-2a.txt', 'should-not-run');
      let signalEntered;
      const enteredGetAgents = new Promise(resolve => { signalEntered = resolve; });
      let releaseGetAgents;
      const holdGetAgents = new Promise(resolve => { releaseGetAgents = resolve; });

      let dispatchCount = 0;
      const orch = new Orchestrator(store, {
        worktreeBaseDir: wtDir,
        getAgents: async () => {
          signalEntered();
          await holdGetAgents;
          return [writer];
        },
      });
      const origDispatchAllReady = orch.dispatchAllReady.bind(orch);
      orch.dispatchAllReady = async (runId, options) => {
        dispatchCount += 1;
        return origDispatchAllReady(runId, options);
      };

      const convId = randomUUID();
      const req1 = randomUUID();
      store.reserve(req1, convId, '验收与返工并发竞争 A', [writer.id]);
      const [t1] = store.record(
        '验收与返工并发竞争 A',
        [{
          id: 'exec-1',
          agentId: writer.id,
          roleName: '后端工程师',
          kind: 'execute',
          mode: 'read-write',
          objective: '实现基础版本',
          acceptance: '通过',
          dependsOn: [],
        }],
        req1,
        { conversation: convId, projectRoot: projRoot },
      );
      const run1 = t1.runId;
      store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed' WHERE id=?").run(t1.taskId);
      const d1 = store.ensureDeliveryForRun(run1, { summary: 'R1 delivered' });
      store.setRunStatus(run1, 'COMPLETED');

      const pChanges = orch.requestDeliveryChanges({
        deliveryId: d1.id,
        feedback: '误点击返工',
        autoDispatch: true,
        autoRunTests: false,
        autoRequestMerge: false,
      });
      await enteredGetAgents;

      const pAccept = Promise.resolve().then(() => orch.acceptDelivery({ deliveryId: d1.id, comment: '验收通过' }));
      const acceptRes = await pAccept;
      releaseGetAgents();

      const [changesOutcome] = await Promise.allSettled([pChanges]);
      assert.equal(acceptRes.ok, true);
      assert.equal(changesOutcome.status, 'rejected');
      assert.equal(changesOutcome.reason?.code, 'DELIVERY_ALREADY_DECIDED');
      assert.equal(dispatchCount, 0, 'Losing requestDeliveryChanges must never dispatch');

      const runs = store.db.prepare('SELECT id, parent_run_id FROM sa_runs WHERE work_id = ?').all(run1);
      assert.equal(runs.length, 1, 'Zero orphan Round 2 runs when acceptDelivery wins');
      assert.equal(runs[0].id, run1);

      const dRow = store.db.prepare('SELECT acceptance_status, followup_run_id, accepted_at FROM sa_deliveries WHERE id = ?').get(d1.id);
      assert.equal(dRow.acceptance_status, 'accepted');
      assert.equal(dRow.followup_run_id, null);
      assert.ok(dRow.accepted_at);

      const passMsgs = store.db
        .prepare("SELECT count(*) AS n FROM sa_messages WHERE conversation_id = ? AND metadata_json LIKE '%acceptance_passed%'")
        .get(convId).n;
      const reworkMsgs = store.db
        .prepare("SELECT count(*) AS n FROM sa_messages WHERE conversation_id = ? AND metadata_json LIKE '%acceptance_changes_requested%'")
        .get(convId).n;
      assert.equal(passMsgs, 1);
      assert.equal(reworkMsgs, 0);
    } finally {
      cleanup();
      rmSync(projRoot, { recursive: true, force: true });
    }
  }

  // Subcase B: requestDeliveryChanges commits first while acceptDelivery races concurrently
  {
    const projRoot = initTempGitRepo();
    const { store, dbPath, cleanup } = makeTempStore();
    const wtDir = path.join(path.dirname(dbPath), 'wt');
    try {
      const writer = makeWriterProfile('writer-conc-2b', 'conc-2b.txt', 'rework-wins');
      let dispatchCount = 0;
      const orch = new Orchestrator(store, {
        worktreeBaseDir: wtDir,
        getAgents: async () => [writer],
      });
      const origDispatchAllReady = orch.dispatchAllReady.bind(orch);
      orch.dispatchAllReady = async (runId, options) => {
        dispatchCount += 1;
        return origDispatchAllReady(runId, options);
      };

      const convId = randomUUID();
      const req1 = randomUUID();
      store.reserve(req1, convId, '验收与返工并发竞争 B', [writer.id]);
      const [t1] = store.record(
        '验收与返工并发竞争 B',
        [{
          id: 'exec-1',
          agentId: writer.id,
          roleName: '后端工程师',
          kind: 'execute',
          mode: 'read-write',
          objective: '实现基础版本',
          acceptance: '通过',
          dependsOn: [],
        }],
        req1,
        { conversation: convId, projectRoot: projRoot },
      );
      const run1 = t1.runId;
      store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed' WHERE id=?").run(t1.taskId);
      const d1 = store.ensureDeliveryForRun(run1, { summary: 'R1 delivered' });
      store.setRunStatus(run1, 'COMPLETED');

      const pChanges = orch.requestDeliveryChanges({
        deliveryId: d1.id,
        feedback: '补充边界校验',
        autoDispatch: true,
        autoRunTests: false,
        autoRequestMerge: false,
      });
      // Yield past pChanges's single microtask getAgents() so createReworkRunForDelivery commits just ahead of acceptDelivery
      const pAccept = Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => orch.acceptDelivery({ deliveryId: d1.id, comment: '并发误点通过' }));

      const [changesOutcome, acceptOutcome] = await Promise.allSettled([pChanges, pAccept]);
      assert.equal(changesOutcome.status, 'fulfilled');
      assert.equal(changesOutcome.value.roundNo, 2);
      assert.equal(acceptOutcome.status, 'rejected');
      assert.equal(acceptOutcome.reason?.code, 'DELIVERY_ALREADY_DECIDED');

      const run2 = changesOutcome.value.followupRunId;
      await orch.awaitTasks(store.tasks(run2).map(t => t.taskId), { timeoutMs: 15000 });
      await waitForRunSettled(store, run2);

      assert.equal(dispatchCount, 1);
      const runs = store.db.prepare('SELECT id, parent_run_id, delivery_round FROM sa_runs WHERE work_id = ? ORDER BY delivery_round ASC').all(run1);
      assert.equal(runs.length, 2);
      assert.equal(runs[1].id, run2);
      assert.equal(runs[1].parent_run_id, run1);

      const dRow = store.db.prepare('SELECT acceptance_status, followup_run_id, accepted_at FROM sa_deliveries WHERE id = ?').get(d1.id);
      assert.equal(dRow.acceptance_status, 'changes_requested');
      assert.equal(dRow.followup_run_id, run2);
      assert.equal(dRow.accepted_at, null);

      const passMsgs = store.db
        .prepare("SELECT count(*) AS n FROM sa_messages WHERE conversation_id = ? AND metadata_json LIKE '%acceptance_passed%'")
        .get(convId).n;
      const reworkMsgs = store.db
        .prepare("SELECT count(*) AS n FROM sa_messages WHERE conversation_id = ? AND metadata_json LIKE '%acceptance_changes_requested%'")
        .get(convId).n;
      assert.equal(passMsgs, 0);
      assert.equal(reworkMsgs, 1);
    } finally {
      cleanup();
      rmSync(projRoot, { recursive: true, force: true });
    }
  }
});

function createLegacyDbBeforeParentUniqueIndex(dbPath, seedLegacyFn) {
  const bootstrapStore = new TaskStore(dbPath);
  bootstrapStore.db.close();
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    PRAGMA foreign_keys=ON;
    DROP INDEX IF EXISTS idx_sa_runs_parent_run_unique;
    DROP TABLE IF EXISTS sa_legacy_followup_audit;
  `);
  try {
    seedLegacyFn(rawDb);
  } finally {
    rawDb.close();
  }
}

function commitLegacyFixture(dir, filename, content, message) {
  writeFileSync(path.join(dir, filename), content, 'utf8');
  execFileSync('git', ['add', filename], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', message], { cwd: dir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, stdio: 'pipe' }).toString().trim();
}

function insertLegacyRunWithEvidence(rawDb, {
  runId,
  workId,
  parentRunId = null,
  deliveryRound = 1,
  conversationId,
  projectRoot,
  goal,
  agentId = 'legacy-dev',
  taskId = randomUUID(),
  planKey = 'exec-1',
  taskKind = deliveryRound > 1 ? 'repair' : 'execute',
  branch,
  headCommit,
  diffText,
  testText,
  messageText,
  created = '2026-12-01T10:00:00.000Z',
  updated = created,
  withDelivery = true,
  acceptanceStatus = 'pending',
  acceptanceFeedback = null,
  followupRunId = null,
  deliveryId = randomUUID(),
}) {
  rawDb.prepare(`
    INSERT INTO sa_runs(id, goal, conversation, mentions_json, status, budget_json, project_root, work_id, parent_run_id, delivery_round, created, updated)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
  `).run(runId, goal, conversationId, '[]', 'COMPLETED', '{}', projectRoot, workId, parentRunId, deliveryRound, created, updated);

  const spec = JSON.stringify({
    id: planKey,
    agentId,
    roleName: '后端工程师',
    kind: taskKind,
    mode: 'read-write',
    objective: `${goal} (${planKey})`,
    acceptance: '通过',
    dependsOn: [],
  });
  rawDb.prepare(`
    INSERT INTO sa_tasks(id, run, plan_key, spec, state, result, acceptance_state, kind, depth, created, updated)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
  `).run(taskId, runId, planKey, spec, 'SUCCEEDED', `result:${runId}`, 'passed', taskKind, 1, created, updated);

  const wsId = randomUUID();
  rawDb.prepare(`
    INSERT INTO sa_workspaces(id, run_id, task_id, project_root, root_path, branch, base_commit, head_commit, status, diff_summary, created)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
  `).run(wsId, runId, taskId, projectRoot, path.join(projectRoot, `.wt-${runId.slice(0, 6)}`), branch, '00000000', headCommit, 'COMPLETED', `diff:${headCommit}`, created);

  const diffArtId = randomUUID();
  rawDb.prepare(`
    INSERT INTO sa_artifacts(id, run_id, task_id, kind, sha256, metadata_json, content, created)
    VALUES(?,?,?,?,?,?,?,?)
  `).run(
    diffArtId,
    runId,
    taskId,
    'git_diff',
    headCommit.repeat(8).slice(0, 64),
    JSON.stringify({ workspaceId: wsId, branch, headCommit, diffSummary: `diff:${headCommit}`, changedFiles: ['calc.mjs'] }),
    diffText,
    created,
  );

  const testArtId = randomUUID();
  rawDb.prepare(`
    INSERT INTO sa_artifacts(id, run_id, task_id, kind, sha256, metadata_json, content, created)
    VALUES(?,?,?,?,?,?,?,?)
  `).run(
    testArtId,
    runId,
    taskId,
    'test_output',
    `${headCommit}ff`.repeat(8).slice(0, 64),
    JSON.stringify({ workspaceId: wsId, branch, headCommit, command: 'npm test', ok: true, exitCode: 0, durationMs: 12 }),
    testText,
    created,
  );

  if (messageText) {
    rawDb.prepare(`
      INSERT INTO sa_messages(id, conversation_id, run_id, role, content, mentions_json, metadata_json, created)
      VALUES(?,?,?,?,?,?,?,?)
    `).run(randomUUID(), conversationId, runId, 'assistant', messageText, '[]', JSON.stringify({ kind: 'task_note', runId }), created);
  }

  if (withDelivery) {
    rawDb.prepare(`
      INSERT INTO sa_deliveries(
        id, work_id, run_id, conversation_id, round_no, title, summary, branch, commit_sha,
        diff_artifact_id, test_artifact_id, acceptance_status, acceptance_feedback, accepted_at,
        followup_run_id, created, updated
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      deliveryId,
      workId,
      runId,
      conversationId,
      deliveryRound,
      `第 ${deliveryRound} 轮交付`,
      `summary:${runId}`,
      branch,
      headCommit,
      diffArtId,
      testArtId,
      acceptanceStatus,
      acceptanceFeedback,
      acceptanceStatus === 'accepted' ? created : null,
      followupRunId,
      created,
      updated,
    );
  }

  return { runId, taskId, wsId, diffArtId, testArtId, deliveryId: withDelivery ? deliveryId : null };
}

function snapshotLegacyUpgradeState(db) {
  return {
    runs: db.prepare('SELECT id, goal, conversation, status, project_root, work_id, parent_run_id, delivery_round FROM sa_runs ORDER BY id ASC').all(),
    tasks: db.prepare('SELECT id, run, plan_key, spec, state, acceptance_state, kind FROM sa_tasks ORDER BY id ASC').all(),
    messages: db.prepare('SELECT id, conversation_id, run_id, role, content, metadata_json FROM sa_messages ORDER BY id ASC').all(),
    workspaces: db.prepare('SELECT id, run_id, task_id, project_root, root_path, branch, base_commit, head_commit, status FROM sa_workspaces ORDER BY id ASC').all(),
    artifacts: db.prepare('SELECT id, run_id, task_id, kind, sha256, metadata_json, content FROM sa_artifacts ORDER BY id ASC').all(),
    deliveries: db.prepare('SELECT id, work_id, run_id, conversation_id, round_no, branch, commit_sha, diff_artifact_id, test_artifact_id, acceptance_status, acceptance_feedback, followup_run_id FROM sa_deliveries ORDER BY id ASC').all(),
    conversations: db.prepare('SELECT id, title, project_root, latest_run_id FROM sa_conversations ORDER BY id ASC').all(),
    audits: db.prepare('SELECT id, original_parent_run_id, run_id, work_id, conversation_id, delivery_id, delivery_acceptance_status, delivery_followup_run_id, canonical_run_id, resolution, reason, sibling_run_ids_json, migrated_at FROM sa_legacy_followup_audit ORDER BY run_id ASC').all(),
  };
}

test('Legacy Upgrade Regression ①: resolves duplicate Round 2 via delivery followup_run_id, preserves all evidence, stays idempotent on reboot, and enforces single post-upgrade dispatch', async () => {
  const projRoot = initTempGitRepo();
  const dbDir = mkdtempSync(path.join(tmpdir(), 'sa-legacy-mig-1-'));
  const dbPath = path.join(dbDir, 'store.sqlite');
  const wtDir = path.join(dbDir, 'wt');

  const convId = randomUUID();
  const run1 = randomUUID();
  const run2a = randomUUID();
  const run2b = randomUUID();
  const d1Id = randomUUID();
  const d2aId = randomUUID();
  const d2bId = randomUUID();
  const t2aId = randomUUID();
  const t2bId = randomUUID();

  const shaR1 = commitLegacyFixture(projRoot, 'legacy-r1.txt', 'round1', 'legacy round 1');
  const shaR2a = commitLegacyFixture(projRoot, 'legacy-r2a.txt', 'round2a', 'legacy round 2a');
  const shaR2b = commitLegacyFixture(projRoot, 'legacy-r2b.txt', 'round2b', 'legacy round 2b');

  try {
    createLegacyDbBeforeParentUniqueIndex(dbPath, rawDb => {
      rawDb.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, manual_title, archived, created, updated)
        VALUES(?,?,?,?,0,0,?,?)
      `).run(convId, '旧库双第2轮升级验收', projRoot, run2b, '2026-12-01T09:00:00.000Z', '2026-12-02T20:59:00.000Z');

      insertLegacyRunWithEvidence(rawDb, {
        runId: run1,
        workId: run1,
        parentRunId: null,
        deliveryRound: 1,
        conversationId: convId,
        projectRoot: projRoot,
        goal: '旧库双第2轮升级验收',
        agentId: 'writer-legacy-1',
        branch: 'sa/r1',
        headCommit: shaR1,
        diffText: 'DIFF_R1',
        testText: 'TEST_R1_PASS',
        messageText: 'MSG_R1',
        created: '2026-12-01T10:00:00.000Z',
        withDelivery: true,
        acceptanceStatus: 'changes_requested',
        acceptanceFeedback: '旧库第1轮需要修改',
        followupRunId: run2a,
        deliveryId: d1Id,
      });

      // Official Round 2 referenced by d1.followup_run_id (created earlier than duplicate run2b)
      insertLegacyRunWithEvidence(rawDb, {
        runId: run2a,
        workId: run1,
        parentRunId: run1,
        deliveryRound: 2,
        conversationId: convId,
        projectRoot: projRoot,
        goal: '旧库双第2轮升级验收',
        agentId: 'writer-legacy-1',
        taskId: t2aId,
        branch: 'sa/r2a',
        headCommit: shaR2a,
        diffText: 'DIFF_R2A_CANONICAL',
        testText: 'TEST_R2A_OUTPUT',
        messageText: 'MSG_R2A_CANONICAL',
        created: '2026-12-01T11:00:00.000Z',
        withDelivery: true,
        acceptanceStatus: 'pending',
        deliveryId: d2aId,
      });

      // Duplicate Round 2 created by legacy race (given later updated timestamp & pointed to by sa_conversations.latest_run_id)
      insertLegacyRunWithEvidence(rawDb, {
        runId: run2b,
        workId: run1,
        parentRunId: run1,
        deliveryRound: 2,
        conversationId: convId,
        projectRoot: projRoot,
        goal: '旧库双第2轮升级验收',
        agentId: 'writer-legacy-1',
        taskId: t2bId,
        branch: 'sa/r2b',
        headCommit: shaR2b,
        diffText: 'DIFF_R2B_DUPLICATE',
        testText: 'TEST_R2B_OUTPUT',
        messageText: 'MSG_R2B_DUPLICATE',
        created: '2026-12-01T11:01:00.000Z',
        updated: '2026-12-02T20:59:00.000Z',
        withDelivery: true,
        acceptanceStatus: 'pending',
        deliveryId: d2bId,
      });
    });

    // Boot #1: upgrade runs automatically before unique index creation
    let store = new TaskStore(dbPath);
    const indexes = store.db.prepare('PRAGMA index_list(sa_runs)').all();
    const uniqueIdx = indexes.find(idx => idx.name === 'idx_sa_runs_parent_run_unique');
    assert.ok(uniqueIdx && uniqueIdx.unique === 1, 'Unique index idx_sa_runs_parent_run_unique must exist after upgrade');

    const r2aRow = store.db.prepare('SELECT id, work_id, parent_run_id, delivery_round FROM sa_runs WHERE id = ?').get(run2a);
    const r2bRow = store.db.prepare('SELECT id, work_id, parent_run_id, delivery_round FROM sa_runs WHERE id = ?').get(run2b);
    assert.equal(r2aRow.parent_run_id, run1);
    assert.equal(r2aRow.work_id, run1);
    assert.equal(r2aRow.delivery_round, 2);
    assert.equal(r2bRow.parent_run_id, null, 'Duplicate Round 2 must detach parent_run_id while preserving run row');
    assert.equal(r2bRow.work_id, run1);
    assert.equal(r2bRow.delivery_round, 2);

    const convRow = store.db.prepare('SELECT latest_run_id FROM sa_conversations WHERE id = ?').get(convId);
    assert.equal(convRow.latest_run_id, run2a, 'latest_run_id pointing to detached duplicate must repair to canonical run2a');

    // Audit record check
    const audits = store.listLegacyFollowupAudits({ workId: run1 });
    assert.equal(audits.length, 1);
    assert.equal(audits[0].runId, run2b);
    assert.equal(audits[0].originalParentRunId, run1);
    assert.equal(audits[0].canonicalRunId, run2a);
    assert.equal(audits[0].deliveryId, d1Id);
    assert.equal(audits[0].deliveryFollowupRunId, run2a);
    assert.equal(audits[0].resolution, 'resolved_by_delivery_followup');
    assert.deepEqual(audits[0].siblingRunIds, [run2a, run2b]);

    // All runs, tasks, messages, commits, diff & test artifacts remain intact & readable
    const r2bDetail = store.getRun(run2b);
    assert.equal(r2bDetail.tasks.length, 1);
    assert.equal(r2bDetail.tasks[0].taskId, t2bId);
    assert.equal(r2bDetail.workspaces[0].headCommit, shaR2b);
    assert.equal(r2bDetail.workspaces[0].branch, 'sa/r2b');
    assert.equal(r2bDetail.delivery.id, d2bId);
    assert.equal(r2bDetail.delivery.legacyAudit?.runId, run2b);
    assert.match(r2bDetail.delivery.evidence.diff.content, /DIFF_R2B_DUPLICATE/);
    assert.match(r2bDetail.delivery.evidence.test.output, /TEST_R2B_OUTPUT/);
    assert.ok(r2bDetail.messages.some(m => m.runId === run2b && m.content === 'MSG_R2B_DUPLICATE'));

    const r2aDetail = store.getRun(run2a);
    assert.equal(r2aDetail.delivery.legacyAudit, null);
    assert.equal(r2aDetail.workRounds.length, 3);
    assert.equal(r2aDetail.legacyFollowupAudits.length, 1);
    assert.ok(r2aDetail.workRounds.find(r => r.runId === run2b)?.isLegacyDuplicate);
    assert.equal(r2aDetail.workRounds.find(r => r.runId === run2a)?.isLegacyDuplicate, false);

    // Snapshot & TaskBoard pick canonical run2a while preserving all 3 rounds in history
    const snap = store.getTaskSnapshot({ projectRoot: projRoot, scope: 'project' });
    assert.equal(snap.works.length, 1);
    assert.equal(snap.works[0].latestRunId, run2a);
    assert.equal(snap.works[0].roundCount, 2);
    assert.equal(snap.works[0].legacyDuplicateCount, 1);
    assert.equal(snap.works[0].rounds.length, 3);
    const board = buildBoardViewModel(snap, { scope: 'project' });
    const allCards = [...board.columns.todo, ...board.columns.running, ...board.columns.attention, ...board.columns.done];
    assert.equal(allCards.length, 1);
    assert.equal(allCards[0].runId, run2a);

    const stateAfterBoot1 = snapshotLegacyUpgradeState(store.db);
    store.db.close();

    // Boot #2: restarting again is strictly idempotent
    store = new TaskStore(dbPath);
    const stateAfterBoot2 = snapshotLegacyUpgradeState(store.db);
    assert.deepEqual(stateAfterBoot2, stateAfterBoot1, 'Second boot must produce identical state');

    // Post-upgrade dispatch guarantees
    const writer = makeWriterProfile('writer-legacy-1', 'legacy-r3-fix.txt', 'fixed-r3');
    let callersAtGetAgents = 0;
    let releaseBarrier;
    const bothArrived = new Promise(resolve => { releaseBarrier = resolve; });
    let dispatchCount = 0;
    const orch = new Orchestrator(store, {
      worktreeBaseDir: wtDir,
      getAgents: async () => {
        callersAtGetAgents += 1;
        if (callersAtGetAgents >= 2) {
          releaseBarrier();
        } else {
          await bothArrived;
        }
        return [writer];
      },
    });
    const origDispatch = orch.dispatchAllReady.bind(orch);
    orch.dispatchAllReady = async (runId, opts) => {
      dispatchCount += 1;
      return origDispatch(runId, opts);
    };

    // d1 is already decided -> rejected, 0 dispatches
    await assert.rejects(
      () => orch.requestDeliveryChanges({ deliveryId: d1Id, feedback: '已旧决策重试', autoDispatch: true, agents: [writer] }),
      err => err?.code === 'DELIVERY_ALREADY_DECIDED',
    );
    assert.equal(dispatchCount, 0);

    // Concurrent duplicate requestDeliveryChanges on official pending Round 2 delivery d2a -> at most 1 dispatch
    const [resA, resB] = await Promise.allSettled([
      orch.requestDeliveryChanges({
        deliveryId: d2aId,
        feedback: '并发发起第3轮 #1',
        autoDispatch: true,
        autoRunTests: false,
        autoRequestMerge: false,
      }),
      orch.requestDeliveryChanges({
        deliveryId: d2aId,
        feedback: '并发发起第3轮 #2',
        autoDispatch: true,
        autoRunTests: false,
        autoRequestMerge: false,
      }),
    ]);
    const won = [resA, resB].filter(r => r.status === 'fulfilled');
    const lost = [resA, resB].filter(r => r.status === 'rejected');
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    assert.equal(lost[0].reason?.code, 'DELIVERY_ALREADY_DECIDED');

    const run3Id = won[0].value.followupRunId;
    assert.equal(won[0].value.roundNo, 3);
    await orch.awaitTasks(store.tasks(run3Id).map(t => t.taskId), { timeoutMs: 15000 });
    await waitForRunSettled(store, run3Id);

    assert.equal(dispatchCount, 1);
    assert.equal(store.tasks(run3Id).length, 1);
    assert.equal(store.tasks(run3Id)[0].kind, 'repair');
    const r3Row = store.db.prepare('SELECT parent_run_id, delivery_round FROM sa_runs WHERE id = ?').get(run3Id);
    assert.equal(r3Row.parent_run_id, run2a);
    assert.equal(r3Row.delivery_round, 3);

    // Direct DB uniqueness guard still holds post-upgrade
    assert.throws(
      () => {
        store.db
          .prepare('INSERT INTO sa_runs(id, goal, conversation, status, work_id, parent_run_id, delivery_round) VALUES(?,?,?,?,?,?,?)')
          .run(randomUUID(), 'duplicate after migration', convId, 'RUNNING', run1, run2a, 4);
      },
      err => err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(String(err?.message || '')),
    );

    store.db.close();
  } finally {
    rmSync(dbDir, { recursive: true, force: true });
    rmSync(projRoot, { recursive: true, force: true });
  }
});

test('Legacy Upgrade Regression ②: preserves all ambiguous duplicate Round 2 runs with audit metadata across restarts and handles post-upgrade rework safely', async () => {
  const projRoot = initTempGitRepo();
  const dbDir = mkdtempSync(path.join(tmpdir(), 'sa-legacy-mig-2-'));
  const dbPath = path.join(dbDir, 'store.sqlite');
  const wtDir = path.join(dbDir, 'wt');

  const convA = randomUUID();
  const convB = randomUUID();
  const convC = randomUUID();

  const run1a = randomUUID();
  const run2a1 = randomUUID();
  const run2a2 = randomUUID();
  const d1aId = randomUUID();

  const run1b = randomUUID();
  const run2b1 = randomUUID();
  const run2b2 = randomUUID();
  const d1bId = randomUUID();

  const run1c = randomUUID();
  const run2c1 = randomUUID();
  const run2c2 = randomUUID();

  const shaA1 = commitLegacyFixture(projRoot, 'amb-a1.txt', 'a1', 'amb A1');
  const shaA21 = commitLegacyFixture(projRoot, 'amb-a21.txt', 'a21', 'amb A21');
  const shaA22 = commitLegacyFixture(projRoot, 'amb-a22.txt', 'a22', 'amb A22');

  try {
    createLegacyDbBeforeParentUniqueIndex(dbPath, rawDb => {
      const insertConv = rawDb.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, manual_title, archived, created, updated)
        VALUES(?,?,?,?,0,0,?,?)
      `);
      insertConv.run(convA, '模糊冲突A：缺少followup_run_id', projRoot, run2a1, '2026-12-01T08:00:00.000Z', '2026-12-01T08:30:00.000Z');
      insertConv.run(convB, '模糊冲突B：followup_run_id失配', projRoot, run2b2, '2026-12-01T08:00:00.000Z', '2026-12-01T08:30:00.000Z');
      insertConv.run(convC, '模糊冲突C：无交付记录', projRoot, run2c1, '2026-12-01T08:00:00.000Z', '2026-12-01T08:30:00.000Z');

      // Group A: delivery pending with followup_run_id = NULL
      insertLegacyRunWithEvidence(rawDb, {
        runId: run1a, workId: run1a, deliveryRound: 1, conversationId: convA, projectRoot: projRoot,
        goal: '模糊组A', branch: 'sa/a1', headCommit: shaA1, diffText: 'DIFF_A1', testText: 'TEST_A1', messageText: 'MSG_A1',
        withDelivery: true, acceptanceStatus: 'pending', followupRunId: null, deliveryId: d1aId,
      });
      insertLegacyRunWithEvidence(rawDb, {
        runId: run2a1, workId: run1a, parentRunId: run1a, deliveryRound: 2, conversationId: convA, projectRoot: projRoot,
        goal: '模糊组A', branch: 'sa/a21', headCommit: shaA21, diffText: 'DIFF_A21', testText: 'TEST_A21', messageText: 'MSG_A21',
        created: '2026-12-01T10:01:00.000Z', withDelivery: false,
      });
      insertLegacyRunWithEvidence(rawDb, {
        runId: run2a2, workId: run1a, parentRunId: run1a, deliveryRound: 2, conversationId: convA, projectRoot: projRoot,
        goal: '模糊组A', branch: 'sa/a22', headCommit: shaA22, diffText: 'DIFF_A22', testText: 'TEST_A22', messageText: 'MSG_A22',
        created: '2026-12-01T10:02:00.000Z', withDelivery: false,
      });

      // Group B: delivery has mismatched followup_run_id
      insertLegacyRunWithEvidence(rawDb, {
        runId: run1b, workId: run1b, deliveryRound: 1, conversationId: convB, projectRoot: projRoot,
        goal: '模糊组B', branch: 'sa/b1', headCommit: 'b1000001', diffText: 'DIFF_B1', testText: 'TEST_B1', messageText: 'MSG_B1',
        withDelivery: true, acceptanceStatus: 'changes_requested', followupRunId: 'missing-or-other-run', deliveryId: d1bId,
      });
      insertLegacyRunWithEvidence(rawDb, {
        runId: run2b1, workId: run1b, parentRunId: run1b, deliveryRound: 2, conversationId: convB, projectRoot: projRoot,
        goal: '模糊组B', branch: 'sa/b21', headCommit: 'b2100001', diffText: 'DIFF_B21', testText: 'TEST_B21', messageText: 'MSG_B21',
        created: '2026-12-01T10:01:00.000Z', withDelivery: true,
      });
      insertLegacyRunWithEvidence(rawDb, {
        runId: run2b2, workId: run1b, parentRunId: run1b, deliveryRound: 2, conversationId: convB, projectRoot: projRoot,
        goal: '模糊组B', branch: 'sa/b22', headCommit: 'b2200002', diffText: 'DIFF_B22', testText: 'TEST_B22', messageText: 'MSG_B22',
        created: '2026-12-01T10:02:00.000Z', withDelivery: true,
      });

      // Group C: missing delivery row for parent run1c
      insertLegacyRunWithEvidence(rawDb, {
        runId: run1c, workId: run1c, deliveryRound: 1, conversationId: convC, projectRoot: projRoot,
        goal: '模糊组C', branch: 'sa/c1', headCommit: 'c1000001', diffText: 'DIFF_C1', testText: 'TEST_C1', messageText: 'MSG_C1',
        withDelivery: false,
      });
      insertLegacyRunWithEvidence(rawDb, {
        runId: run2c1, workId: run1c, parentRunId: run1c, deliveryRound: 2, conversationId: convC, projectRoot: projRoot,
        goal: '模糊组C', branch: 'sa/c21', headCommit: 'c2100001', diffText: 'DIFF_C21', testText: 'TEST_C21', messageText: 'MSG_C21',
        created: '2026-12-01T10:01:00.000Z', withDelivery: false,
      });
      insertLegacyRunWithEvidence(rawDb, {
        runId: run2c2, workId: run1c, parentRunId: run1c, deliveryRound: 2, conversationId: convC, projectRoot: projRoot,
        goal: '模糊组C', branch: 'sa/c22', headCommit: 'c2200002', diffText: 'DIFF_C22', testText: 'TEST_C22', messageText: 'MSG_C22',
        created: '2026-12-01T10:02:00.000Z', withDelivery: false,
      });
    });

    // Boot #1
    let store = new TaskStore(dbPath);
    const indexes = store.db.prepare('PRAGMA index_list(sa_runs)').all();
    assert.ok(indexes.some(idx => idx.name === 'idx_sa_runs_parent_run_unique' && idx.unique === 1));

    const dupIds = [run2a1, run2a2, run2b1, run2b2, run2c1, run2c2];
    for (const id of dupIds) {
      const row = store.db.prepare('SELECT id, parent_run_id FROM sa_runs WHERE id = ?').get(id);
      assert.ok(row, `Run ${id} must be preserved`);
      assert.equal(row.parent_run_id, null, `Ambiguous run ${id} must have parent_run_id detached`);
      const detail = store.getRun(id);
      assert.equal(detail.tasks.length, 1);
      assert.equal(detail.workspaces.length, 1);
      assert.equal(detail.artifacts.length, 2);
      assert.ok(detail.messages.some(m => m.runId === id));
      assert.equal(detail.legacyFollowupAudit?.resolution, 'unresolved_ambiguous');
      assert.equal(detail.legacyFollowupAudit?.canonicalRunId, null);
    }

    const audits = store.listLegacyFollowupAudits();
    assert.equal(audits.length, 6);
    const auditMap = new Map(audits.map(a => [a.runId, a]));
    assert.equal(auditMap.get(run2a1).reason, 'missing_delivery_followup_run_id');
    assert.deepEqual(auditMap.get(run2a1).siblingRunIds, [run2a1, run2a2]);
    assert.equal(auditMap.get(run2b2).reason, 'delivery_followup_mismatch');
    assert.equal(auditMap.get(run2b2).deliveryFollowupRunId, 'missing-or-other-run');
    assert.deepEqual(auditMap.get(run2b2).siblingRunIds, [run2b1, run2b2]);
    assert.equal(auditMap.get(run2c1).reason, 'missing_delivery');
    assert.equal(auditMap.get(run2c1).deliveryId, null);
    assert.deepEqual(auditMap.get(run2c1).siblingRunIds, [run2c1, run2c2]);

    // TaskBoard consolidates ambiguous multi-round groups cleanly into one card each
    const snap = store.getTaskSnapshot({ projectRoot: projRoot, scope: 'project' });
    const board = buildBoardViewModel(snap, { scope: 'project' });
    const allCards = [...board.columns.todo, ...board.columns.running, ...board.columns.attention, ...board.columns.done];
    assert.equal(allCards.length, 3, 'Each work group (A, B, C) consolidates into 1 card even when Round 2 attribution is ambiguous');

    const boot1State = snapshotLegacyUpgradeState(store.db);
    store.db.close();

    // Boot #2: strict idempotency
    store = new TaskStore(dbPath);
    const boot2State = snapshotLegacyUpgradeState(store.db);
    assert.deepEqual(boot2State, boot1State);

    // Concurrent rework on pending d1a creates strictly 1 Round 3 run & dispatches once
    const writer = makeWriterProfile('writer-legacy-2', 'ambiguous-r3.txt', 'resolved-in-r3');
    let callersAtGetAgents = 0;
    let releaseBarrier;
    const bothArrived = new Promise(resolve => { releaseBarrier = resolve; });
    let dispatchCount = 0;
    const orch = new Orchestrator(store, {
      worktreeBaseDir: wtDir,
      getAgents: async () => {
        callersAtGetAgents += 1;
        if (callersAtGetAgents >= 2) {
          releaseBarrier();
        } else {
          await bothArrived;
        }
        return [writer];
      },
    });
    const origDispatch = orch.dispatchAllReady.bind(orch);
    orch.dispatchAllReady = async (runId, opts) => {
      dispatchCount += 1;
      return origDispatch(runId, opts);
    };

    const [p1, p2] = await Promise.allSettled([
      orch.requestDeliveryChanges({
        deliveryId: d1aId,
        feedback: '模糊组A补充修复 #1',
        autoDispatch: true,
        autoRunTests: false,
        autoRequestMerge: false,
      }),
      orch.requestDeliveryChanges({
        deliveryId: d1aId,
        feedback: '模糊组A补充修复 #2',
        autoDispatch: true,
        autoRunTests: false,
        autoRequestMerge: false,
      }),
    ]);
    const won = [p1, p2].filter(r => r.status === 'fulfilled');
    const lost = [p1, p2].filter(r => r.status === 'rejected');
    assert.equal(won.length, 1);
    assert.equal(lost.length, 1);
    assert.equal(lost[0].reason?.code, 'DELIVERY_ALREADY_DECIDED');

    const run3aId = won[0].value.followupRunId;
    assert.equal(won[0].value.roundNo, 3);
    await orch.awaitTasks(store.tasks(run3aId).map(t => t.taskId), { timeoutMs: 15000 });
    await waitForRunSettled(store, run3aId);
    assert.equal(dispatchCount, 1);

    // Audit & preserved duplicate Round 2 runs remain intact
    assert.equal(store.listLegacyFollowupAudits({ workId: run1a }).length, 2);
    assert.ok(store.getRun(run2a1));
    assert.ok(store.getRun(run2a2));

    // deleteConversation cascades cleanly across audit rows without FK errors
    const delRes = store.deleteConversation(convC);
    assert.equal(delRes.deleted, true);
    assert.equal(store.listLegacyFollowupAudits({ conversationId: convC }).length, 0);
    assert.equal(store.listLegacyFollowupAudits({ workId: run1c }).length, 0);
    assert.equal(store.listLegacyFollowupAudits().length, 4);

    store.db.close();
  } finally {
    rmSync(dbDir, { recursive: true, force: true });
    rmSync(projRoot, { recursive: true, force: true });
  }
});
