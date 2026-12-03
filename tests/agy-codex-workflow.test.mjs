import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import { TurnQueueCoordinator } from '../runtime/turn-queue.mjs';
import {
  WORKFLOW_MODE_AGY_CODEX,
  parseVerificationVerdict,
} from '../runtime/agy-codex-workflow.mjs';
import { resolveApprovalEvidence } from '../runtime/approval-evidence.mjs';
import { buildBoardViewModel } from '../plugins/task-board/board-model.mjs';

const pairFixturePath = fileURLToPath(new URL('./fixtures/agy-codex-pair-fixture.mjs', import.meta.url));

function initDiscountRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-agy-codex-repo-'));
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@local']);
  writeFileSync(path.join(dir, 'discount.mjs'), 'export function calcPayable(price, percent) {\n  return price;\n}\n', 'utf8');
  writeFileSync(path.join(dir, 'test.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { calcPayable } from './discount.mjs';",
    'assert.equal(calcPayable(100, 10), 90);',
    "console.log('DISCOUNT_HAPPY_PATH_PASS');",
  ].join('\n'), 'utf8');
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'agy-codex-workflow-fixture',
    type: 'module',
    scripts: { test: 'node test.mjs' },
  }, null, 2), 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'Initial discount skeleton']);
  return dir;
}

function makeTempStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-agy-codex-db-'));
  const dbPath = path.join(dir, 'store.sqlite');
  const store = new TaskStore(dbPath);
  return {
    store,
    dbPath,
    dir,
    cleanup() {
      try { store.db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makePairAgent({ id, name, role, logFile, stateFile, scenario = 'two-round', driverKind = null }) {
  return {
    id,
    name,
    vendor: id === 'antigravity' ? 'Google' : 'OpenAI',
    driverKind: driverKind || (id === 'antigravity' ? 'antigravity-acp' : 'codex-acp'),
    kind: 'external',
    protocol: 'acp',
    command: process.execPath,
    args: [
      pairFixturePath,
      `--role=${role}`,
      `--scenario=${scenario}`,
      `--log-file=${logFile}`,
      `--state-file=${stateFile}`,
    ],
    environment: { PATH: process.env.PATH },
    nativeAcp: true,
    canExecute: true,
    enabled: true,
    capabilities: { sessions: true, resumeSession: true, cancel: true, steering: false, approval: true, usage: false, planMode: true, delegate: false },
  };
}

function readJsonLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map(l => JSON.parse(l));
}

test('parseVerificationVerdict validates strict verdicts, rejects malformed output as blocked, and downgrades fake passed when checks fail', () => {
  const blockedFailed = parseVerificationVerdict('', { taskState: 'FAILED', taskError: 'CLI exited' });
  assert.equal(blockedFailed.verdict, 'blocked');
  assert.match(blockedFailed.blockingReason, /CLI exited/);

  const blockedMalformed = parseVerificationVerdict('freeform text without json');
  assert.equal(blockedMalformed.verdict, 'blocked');
  assert.match(blockedMalformed.blockingReason, /结构化/);

  const downgraded = parseVerificationVerdict(JSON.stringify({
    verdict: 'passed',
    summary: 'claims passed',
    executedChecks: [{ name: 'edge test', command: 'node -e ...', ok: false, exitCode: 1, summary: 'AssertionError' }],
    failingCases: [{ name: 'edge', expected: 'throws', actual: 'no throw' }],
  }));
  assert.equal(downgraded.verdict, 'changes_requested');
  assert.match(downgraded.feedback, /检查未通过|AssertionError/);
});

test('AgyCodexWorkflow full 2-round autonomous loop: handoff, detached Codex checkout, single-rework, prior-failure rerun, board card, merge approval, and queue order', async () => {
  const projRoot = initDiscountRepo();
  const { store, dir, cleanup } = makeTempStore();
  const wtDir = path.join(dir, 'wt');
  const logFile = path.join(dir, 'fixture-events.jsonl');
  const stateFile = path.join(dir, 'fixture-state.json');

  const execProfile = makePairAgent({ id: 'antigravity', name: 'Antigravity', role: 'executor', logFile, stateFile, scenario: 'two-round' });
  const verifyProfile = makePairAgent({ id: 'codex', name: 'Codex', role: 'verifier', logFile, stateFile, scenario: 'two-round' });

  const orchestrator = new Orchestrator(store, {
    worktreeBaseDir: wtDir,
    taskTimeoutMs: 30000,
    getAgents: async () => [execProfile, verifyProfile],
  });

  const queuedExecutions = [];
  const turnQueue = new TurnQueueCoordinator({
    store,
    orchestrator,
    executeTurn: async ({ item }) => {
      queuedExecutions.push(item.content);
      return { outcome: 'succeeded', runId: null };
    },
  });

  try {
    const convId = randomUUID();
    const reqId = randomUUID();
    const goal = '实现折扣金额计算函数 calcPayable(price, percent)，现有测试需继续通过';
    const acceptanceCriteria = '当 price < 0 或 percent > 50 时必须抛出 RangeError 异常；并保持现有正常用例通过';

    store.reserve(reqId, convId, goal, ['antigravity', 'codex']);
    store.upsertConversation({ id: convId, title: goal, projectRoot: projRoot });

    const started = await orchestrator.startAgyCodexWorkflow({
      goal,
      acceptanceCriteria,
      conversationId: convId,
      projectRoot: projRoot,
      request: reqId,
      agents: [execProfile, verifyProfile],
      autoStart: true,
    });

    // While workflow is busy in Round 1 -> enqueue an unrelated message -> must stay queued across Round 1 & Round 2 until final user acceptance
    assert.equal(turnQueue.getExecutionState(convId).isBusy, true);
    store.enqueueMessage({ conversationId: convId, content: '后续独立需求：更新 README 文档' });
    turnQueue.onMessageEnqueued(convId);

    assert.equal(started.workflowSession.mode, WORKFLOW_MODE_AGY_CODEX);
    const workId = started.workId;

    // Track board card transitions along the way
    const seenPhases = [];
    const unsub = store.subscribe(evt => {
      if (evt.type === 'workflow.updated' && evt.payload?.workId === workId) {
        seenPhases.push({
          phase: evt.payload.phase,
          ownerRole: evt.payload.ownerRole,
          ownerLabel: evt.payload.ownerLabel,
          round: evt.payload.currentRoundNo,
        });
      }
    });

    const settledSession = await started.loopPromise;
    unsub();

    assert.equal(settledSession.phase, 'waiting_user_confirmation');
    assert.equal(settledSession.currentRoundNo, 2);
    assert.equal(settledSession.ownerRole, 'user');
    assert.equal(settledSession.ownerLabel, '等待用户确认');
    assert.ok(seenPhases.some(p => p.phase === 'handoff_ready' && p.round === 1));
    assert.ok(seenPhases.some(p => p.phase === 'verifying' && p.round === 1));
    assert.ok(seenPhases.some(p => p.phase === 'reworking' && p.round === 2));
    assert.ok(seenPhases.some(p => p.phase === 'verifying' && p.round === 2));

    // Verify 2 distinct rounds & commits + isolated Codex checkouts
    const handoffs = store.listHandoffsForWork(workId, { includeArtifacts: true });
    assert.equal(handoffs.length, 2);
    const [h1, h2] = handoffs;

    assert.equal(h1.roundNo, 1);
    assert.equal(h1.originalGoal, goal);
    assert.equal(h1.acceptanceCriteria, acceptanceCriteria);
    assert.equal(h1.verdict, 'changes_requested');
    assert.ok(h1.candidateCommit && h1.candidateCommit !== h1.baseCommit);
    assert.equal(h1.verifierCheckedOutCommit, h1.candidateCommit, 'Codex R1 must inspect exact Round 1 commit');
    assert.equal(h1.executorTest?.ok, true, 'Round 1 existing npm test must pass');
    assert.ok(h1.failingCases.length >= 1, 'Codex R1 must report failing boundary case');
    assert.match(h1.reproEvidence || '', /negative price did not throw|RangeError|INVALID/);

    assert.equal(h2.roundNo, 2);
    assert.equal(h2.verdict, 'passed');
    assert.ok(h2.candidateCommit && h2.candidateCommit !== h1.candidateCommit, 'Round 2 must produce a new commit');
    assert.equal(h2.verifierCheckedOutCommit, h2.candidateCommit, 'Codex R2 must checkout exact Round 2 commit');
    assert.ok(
      h2.executedChecks.some(c => c.isPriorFailureRerun === true && c.ok === true),
      'Round 2 Codex verification must prioritize rerunning Round 1 failed case',
    );

    // Verify workspace & prompt isolation from fixture log
    const events = readJsonLines(logFile);
    const verifierPrompts = events.filter(e => e.type === 'prompt' && e.role === 'verifier');
    const executorPrompts = events.filter(e => e.type === 'prompt' && e.role === 'executor');
    assert.equal(executorPrompts.length, 2);
    assert.equal(verifierPrompts.length, 2);
    assert.notEqual(verifierPrompts[0].cwd, executorPrompts[0].cwd, 'Codex workspace must differ from Antigravity workspace');
    assert.equal(verifierPrompts[0].headCommit, h1.candidateCommit);
    assert.equal(verifierPrompts[1].headCommit, h2.candidateCommit);
    assert.equal(verifierPrompts[1].hasPriorFailurePriority, true);
    assert.equal(executorPrompts[1].hasFeedback, true);

    // Ensure verifier NEVER produced product branches or git_diff artifacts
    const allWs = store.db.prepare('SELECT status, branch, root_path FROM sa_workspaces WHERE run_id IN (?, ?)').all(h1.runId, h2.runId);
    const verWs = allWs.filter(w => w.status.startsWith('VERIFICATION'));
    assert.equal(verWs.length, 2);
    assert.ok(verWs.every(w => w.branch === null && w.status === 'VERIFICATION_DONE'));
    assert.ok(!existsSync(verWs[0].root_path), 'Temp detached verification worktree should be cleaned after verdict');
    assert.equal(
      store.db.prepare("SELECT count(*) AS n FROM sa_artifacts WHERE kind='git_diff' AND task_id IN (?,?)").get(h1.verifierTaskId, h2.verifierTaskId).n,
      0,
      'Verifier must never create product git_diff commits',
    );

    // Single-rework guarantee per delivery: Round 1 delivery already decided, duplicate rework rejected
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM sa_runs WHERE work_id = ?').get(workId).n, 2);
    await assert.rejects(
      () => orchestrator.requestDeliveryChanges({ deliveryId: h1.deliveryId, feedback: '重复触发返工' }),
      err => err?.code === 'DELIVERY_ALREADY_DECIDED',
    );

    // Independent queued message MUST still be paused waiting for user confirmation!
    assert.deepEqual(queuedExecutions, [], 'Queued requirement must NOT run before human approval + acceptance');

    // Task Board consolidates into ONE work card showing current owner / round / next step
    const snapBeforeAccept = store.getTaskSnapshot({ projectRoot: projRoot, scope: 'project' });
    const boardBeforeAccept = buildBoardViewModel(snapBeforeAccept, { scope: 'project' });
    const attentionCards = boardBeforeAccept.columns.attention.filter(c => c.workId === workId);
    assert.equal(attentionCards.length, 1);
    assert.equal(attentionCards[0].workflowMode, WORKFLOW_MODE_AGY_CODEX);
    assert.equal(attentionCards[0].latestRoundNo, 2);
    assert.equal(attentionCards[0].isHumanApproval, true);
    assert.match(attentionCards[0].kindLabel, /第 2 轮/);

    // Verify main repo was NOT modified directly before Git merge approval
    assert.match(readFileSync(path.join(projRoot, 'discount.mjs'), 'utf8'), /return price;/);

    // User approves Git merge AND clicks final "验收通过"
    const run2Detail = store.getRun(h2.runId);
    const mergeAp = run2Detail.approvals.find(a => a.kind === 'git_merge' && a.decision === 'pending');
    assert.ok(mergeAp, 'Expected pending git_merge approval after Codex passed');
    await orchestrator.resolveApproval(mergeAp.id, 'approved', mergeAp.actionDigest);

    // Main branch now has the merged fix!
    assert.match(readFileSync(path.join(projRoot, 'discount.mjs'), 'utf8'), /INVALID_DISCOUNT_PERCENT/);
    assert.match(execFileSync('npm', ['test'], { cwd: projRoot, encoding: 'utf8' }), /DISCOUNT_TESTS_PASS_R2/);

    // Complete human acceptance -> workflow transitions to completed & queued requirement drains!
    orchestrator.acceptDelivery({ deliveryId: h2.deliveryId, comment: '边界与回归均已核查通过' });
    await new Promise(r => setTimeout(r, 80));

    const finalWorkflow = store.getWorkflowSession(workId);
    assert.equal(finalWorkflow.phase, 'completed');
    assert.deepEqual(queuedExecutions, ['后续独立需求：更新 README 文档']);

    const finalSnap = store.getTaskSnapshot({ projectRoot: projRoot, scope: 'project' });
    const finalBoard = buildBoardViewModel(finalSnap, { scope: 'project' });
    assert.equal(finalBoard.columns.done.filter(c => c.workId === workId).length, 1);
  } finally {
    turnQueue.destroy();
    cleanup();
    rmSync(projRoot, { recursive: true, force: true });
  }
});

test('AgyCodexWorkflow handles blocked verdict by preserving current round and retrying verification on the same round', async () => {
  const projRoot = initDiscountRepo();
  const { store, dir, cleanup } = makeTempStore();
  const wtDir = path.join(dir, 'wt');
  const logFile = path.join(dir, 'blocked-events.jsonl');
  const stateFile = path.join(dir, 'blocked-state.json');

  const execProfile = makePairAgent({ id: 'antigravity', name: 'Antigravity', role: 'executor', logFile, stateFile, scenario: 'two-round' });
  const verifyProfile = makePairAgent({ id: 'codex', name: 'Codex', role: 'verifier', logFile, stateFile, scenario: 'blocked-once' });

  const orchestrator = new Orchestrator(store, {
    worktreeBaseDir: wtDir,
    taskTimeoutMs: 30000,
    getAgents: async () => [execProfile, verifyProfile],
  });

  try {
    const convId = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, convId, '修复边界校验后触发阻塞并重试', ['antigravity', 'codex']);
    store.upsertConversation({ id: convId, title: '阻塞与重试验收', projectRoot: projRoot });

    // Pre-write Round 2 passing logic on Round 1 executor via scenario/prompt? Wait: in two-round, R1 misses boundary; let's force executor to pass boundary or let's inspect blocked retry cleanly:
    // On R1, executor misses boundary, Codex returns blocked once; on retryVerification, Codex checks out same R1 commit and returns changes_requested -> R2 fixes -> R2 passes!
    const started = await orchestrator.startAgyCodexWorkflow({
      goal: '实现 calcPayable 边界校验（阻塞后同轮重试）',
      acceptanceCriteria: 'price < 0 与 percent > 50 报错',
      conversationId: convId,
      projectRoot: projRoot,
      request: reqId,
      agents: [execProfile, verifyProfile],
      autoStart: true,
    });

    const afterBlocked = await started.loopPromise;
    assert.equal(afterBlocked.phase, 'blocked');
    assert.equal(afterBlocked.currentRoundNo, 1, 'Blocked verdict MUST preserve current round without creating Round 2');
    assert.match(afterBlocked.blockingReason, /CODEX_ENV_BLOCKED/);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM sa_runs WHERE work_id = ?').get(started.workId).n, 1);

    const h1Blocked = store.getHandoffByRun(started.runId);
    assert.equal(h1Blocked.verdict, 'blocked');
    assert.equal(h1Blocked.attemptCount, 1);
    assert.equal(store.getDelivery(h1Blocked.deliveryId).acceptanceStatus, 'pending');

    // Retry verification on the SAME round (now verifier proceeds with real check -> changes_requested -> R2 -> passed!)
    const afterRetry = await orchestrator.retryAgyCodexVerification(started.workId, { agents: [execProfile, verifyProfile] });
    assert.equal(afterRetry.phase, 'waiting_user_confirmation');
    assert.equal(afterRetry.currentRoundNo, 2);

    const h1Retried = store.getHandoffByRun(started.runId);
    assert.equal(h1Retried.attemptCount, 2, 'Same Round 1 handoff incremented verification attemptCount to 2 on retry');
    assert.equal(h1Retried.verdict, 'changes_requested');
    assert.ok(store.tasks(started.runId).some(t => t.planKey === 'verify-r1-a2'));
  } finally {
    cleanup();
    rmSync(projRoot, { recursive: true, force: true });
  }
});

test('AgyCodexWorkflow supports pause, supplementary guidance, resume, and rejects missing drivers without silent substitution', async () => {
  const projRoot = initDiscountRepo();
  const { store, dir, cleanup } = makeTempStore();
  const wtDir = path.join(dir, 'wt');
  const logFile = path.join(dir, 'pause-events.jsonl');
  const stateFile = path.join(dir, 'pause-state.json');

  const execProfile = makePairAgent({ id: 'antigravity', name: 'Antigravity', role: 'executor', logFile, stateFile, scenario: 'two-round' });
  const verifyProfile = makePairAgent({ id: 'codex', name: 'Codex', role: 'verifier', logFile, stateFile, scenario: 'two-round' });

  const orchestrator = new Orchestrator(store, {
    worktreeBaseDir: wtDir,
    taskTimeoutMs: 30000,
    getAgents: async () => [execProfile, verifyProfile],
  });

  try {
    // 1. Missing driver rejection test
    await assert.rejects(
      () => orchestrator.startAgyCodexWorkflow({
        goal: '缺驱动检查',
        conversationId: randomUUID(),
        projectRoot: projRoot,
        agents: [execProfile, { ...verifyProfile, canExecute: false }],
      }),
      err => err?.code === 'WORKFLOW_DRIVER_UNAVAILABLE' && /Codex/.test(err.message),
    );

    // 2. Start & pause when handoff_ready -> add guidance -> resume
    const convId = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, convId, '暂停与补充引导验证', ['antigravity', 'codex']);
    store.upsertConversation({ id: convId, title: '暂停引导', projectRoot: projRoot });

    let pauseWorkId = null;
    const unsub = store.subscribe(evt => {
      if (evt.type === 'workflow.updated' && evt.payload?.phase === 'handoff_ready' && !evt.payload?.paused && pauseWorkId) {
        orchestrator.pauseAgyCodexWorkflow(pauseWorkId, '人工暂停以补充验收约束');
      }
    });

    const started = await orchestrator.startAgyCodexWorkflow({
      goal: '暂停与补充引导验证',
      acceptanceCriteria: 'percent > 50 抛出异常',
      conversationId: convId,
      projectRoot: projRoot,
      request: reqId,
      agents: [execProfile, verifyProfile],
      autoStart: true,
    });
    pauseWorkId = started.workId;

    const pausedSession = await started.loopPromise;
    unsub();
    assert.equal(pausedSession.paused, true);
    assert.equal(pausedSession.phase, 'handoff_ready');

    orchestrator.addAgyCodexGuidance(started.workId, '额外要求：NaN 或 Infinity 折扣率也要报错');
    const afterGuidance = store.getWorkflowSession(started.workId);
    assert.equal(afterGuidance.userGuidance.length, 1);

    const resumed = await orchestrator.resumeAgyCodexWorkflow(started.workId, { agents: [execProfile, verifyProfile] });
    assert.equal(resumed.phase, 'waiting_user_confirmation');

    const events = readJsonLines(logFile);
    const verifierPrompts = events.filter(e => e.type === 'prompt' && e.role === 'verifier');
    assert.ok(verifierPrompts.some(p => p.promptPreview.includes('NaN 或 Infinity 折扣率也要报错')));
  } finally {
    cleanup();
    rmSync(projRoot, { recursive: true, force: true });
  }
});

test('resolveApprovalEvidence matches Codex independent_verification artifacts on git_merge approvals', () => {
  const ev = resolveApprovalEvidence(
    {
      id: 'ap-merge-1',
      kind: 'git_merge',
      title: '合并 branches -> main',
      status: 'pending',
      payload: {
        branch: 'agent/t1',
        sourceBranches: ['agent/t1'],
        sourceCommits: ['deadbeef1234'],
        sourceTaskIds: ['t-exec'],
      },
    },
    {
      workspaces: [{ id: 'ws-exec', taskId: 't-exec', branch: 'agent/t1', headCommit: 'deadbeef1234', status: 'COMPLETED' }],
      tasks: [
        { taskId: 't-exec', kind: 'execute', state: 'SUCCEEDED', roleName: '反重力开发' },
        { taskId: 't-verify', kind: 'verify', state: 'SUCCEEDED', acceptanceState: 'passed', roleName: 'Codex 独立验收' },
      ],
      artifacts: [
        {
          id: 'art-test',
          taskId: 't-verify',
          kind: 'test_output',
          metadata: { ok: true, exitCode: 0, passed: 4, total: 4, command: 'npm test', headCommit: 'deadbeef1234' },
        },
        {
          id: 'art-ver',
          taskId: 't-verify',
          kind: 'independent_verification',
          content: '## 独立验收结论\n结论：通过',
          metadata: {
            verdict: 'passed',
            candidateCommit: 'deadbeef1234',
            checkedAt: new Date().toISOString(),
            checks: ['npm test'],
          },
        },
      ],
    },
  );
  assert.equal(ev.test?.ok, true);
  assert.equal(ev.review?.taskId, 't-verify', 'Codex verify artifact must satisfy git_merge review evidence');
  assert.equal(ev.review?.state, 'SUCCEEDED');
  assert.equal(ev.review?.acceptanceState, 'passed');
  assert.equal(ev.review?.roleName, 'Codex 独立验收');
});
