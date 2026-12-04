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
import {
  WORKFLOW_MODE_AGY_CODEX,
  AgyCodexWorkflowRunner,
  DuoWorkflowRunner,
  parseVerificationVerdict,
} from '../runtime/agy-codex-workflow.mjs';
import { WORKFLOW_MODE_DUO } from '../runtime/duo-workflow.mjs';
import { resolveApprovalEvidence } from '../runtime/approval-evidence.mjs';
import { buildBoardViewModel } from '../plugins/task-board/board-model.mjs';

const duoFixturePath = fileURLToPath(new URL('./fixtures/duo-acp-fixture.mjs', import.meta.url));

function initDiscountRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-agy-codex-compat-'));
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@local']);
  writeFileSync(path.join(dir, 'discount.mjs'), 'export function calcPayable(price, percent) {\n  return price;\n}\n', 'utf8');
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'compat-fixture', type: 'module' }, null, 2), 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'Initial skeleton']);
  return dir;
}

function makeTempStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-agy-codex-db-'));
  const store = new TaskStore(path.join(dir, 'store.sqlite'));
  return {
    store,
    dir,
    cleanup() {
      try { store.db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeCompatAgent({ id, name, role, logFile, scenario = 'two_round_accept' }) {
  return {
    id,
    name,
    vendor: id === 'antigravity' ? 'Google' : 'OpenAI',
    driverKind: 'acp',
    kind: 'external',
    protocol: 'acp',
    command: process.execPath,
    args: [duoFixturePath, `--role=${role}`, `--scenario=${scenario}`, `--log=${logFile}`, '--load-session=1'],
    environment: { PATH: process.env.PATH },
    nativeAcp: true,
    canExecute: true,
    available: true,
    enabled: true,
    capabilities: { sessions: true, resumeSession: true, cancel: true },
  };
}

function readJsonLines(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
}

test('agy-codex-workflow compatibility shim re-exports DuoWorkflowRunner and parseVerificationVerdict works cleanly', () => {
  assert.equal(AgyCodexWorkflowRunner, DuoWorkflowRunner);
  assert.equal(WORKFLOW_MODE_AGY_CODEX, WORKFLOW_MODE_DUO);

  const blockedFailed = parseVerificationVerdict('', { taskState: 'FAILED', taskError: 'CLI exited' });
  assert.equal(blockedFailed.verdict, 'blocked');
  assert.match(blockedFailed.blockingReason, /CLI exited/);

  const blockedMalformed = parseVerificationVerdict('freeform text without json');
  assert.equal(blockedMalformed.verdict, 'blocked');
  assert.match(blockedMalformed.blockingReason, /结构化/);

  const downgraded = parseVerificationVerdict(JSON.stringify({
    verdict: 'passed',
    summary: 'claims passed',
    checks: [{ name: 'edge test', command: 'node -e ...', result: 'fail', evidence: 'AssertionError' }],
    failingCases: ['edge'],
  }));
  assert.equal(downgraded.verdict, 'changes_requested');
  assert.match(downgraded.feedback, /fail|edge/);
});

test('Legacy agy_codex_accept startAgyCodexWorkflow hydrates to Duo (Codex Lead + Antigravity Builder) with board integration and pause/guidance/resume', async () => {
  const projRoot = initDiscountRepo();
  const { store, dir, cleanup } = makeTempStore();
  const wtDir = path.join(dir, 'wt');
  const logFile = path.join(dir, 'compat-events.jsonl');

  const execProfile = makeCompatAgent({ id: 'antigravity', name: 'Antigravity', role: 'builder', logFile, scenario: 'two_round_accept' });
  const verifyProfile = makeCompatAgent({ id: 'codex', name: 'Codex', role: 'lead', logFile, scenario: 'two_round_accept' });

  const orchestrator = new Orchestrator(store, {
    worktreeBaseDir: wtDir,
    taskTimeoutMs: 30000,
    getAgents: async () => [execProfile, verifyProfile],
  });

  try {
    await assert.rejects(
      () => orchestrator.startAgyCodexWorkflow({
        mode: 'agy_codex_accept',
        goal: '缺驱动检查',
        conversationId: randomUUID(),
        projectRoot: projRoot,
        agents: [execProfile, { ...verifyProfile, available: false, canExecute: false }],
      }),
      err => err?.code === 'DUO_AGENT_UNAVAILABLE' && /Codex/.test(err.message),
    );

    const convId = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, convId, '兼容模式两轮协作', ['antigravity', 'codex']);
    store.upsertConversation({ id: convId, title: '兼容模式两轮协作', projectRoot: projRoot });

    const started = await orchestrator.startAgyCodexWorkflow({
      mode: 'agy_codex_accept',
      goal: '兼容模式两轮协作',
      acceptanceCriteria: '严格验收',
      conversationId: convId,
      projectRoot: projRoot,
      request: reqId,
      agents: [execProfile, verifyProfile],
      awaitLoop: false,
    });
    const completed = await started.loopPromise;
    assert.equal(completed.mode, WORKFLOW_MODE_DUO);
    assert.equal(completed.leadAgentId, 'codex');
    assert.equal(completed.builderAgentId, 'antigravity');
    assert.equal(completed.phase, 'waiting_user_confirmation');
    assert.equal(completed.currentRoundNo, 2);

    const board = buildBoardViewModel(store.getTaskSnapshot(), { activeConversationId: convId });
    const card = [...board.columns.attention, ...board.columns.running, ...board.columns.done].find(c => c.workId === started.workId);
    assert.ok(card);
    assert.equal(card.column, 'attention');

    const logs = readJsonLines(logFile).filter(e => e.event === 'prompt');
    assert.ok(logs.some(e => e.role === 'lead'));
    assert.ok(logs.some(e => e.role === 'builder'));
    orchestrator.stopDuoWorkflow(started.workId, 'done');
  } finally {
    orchestrator.duoWorkflow.shutdownAll();
    cleanup();
    rmSync(projRoot, { recursive: true, force: true });
  }
});

test('resolveApprovalEvidence matches Codex independent_verification artifacts on git_merge approvals', () => {
  const ev = resolveApprovalEvidence(
    {
      id: 'ap-merge-1',
      kind: 'git_merge',
      payload: { targetBranch: 'main', sourceTaskIds: ['t-exec'], expectedHeadCommit: 'abc123456' },
    },
    {
      deliveryRound: 2,
      tasks: [
        { taskId: 't-exec', kind: 'execute', state: 'SUCCEEDED', roleName: '施工方' },
        { taskId: 't-verify', kind: 'verify', state: 'SUCCEEDED', acceptanceState: 'passed', roleName: '主导者独立验收' },
      ],
      artifacts: [
        {
          id: 'art-diff',
          taskId: 't-exec',
          kind: 'git_diff',
          content: 'diff --git a/discount.mjs b/discount.mjs\n+throw new RangeError();',
          metadata: { diffSummary: '1 file changed, 3 insertions(+)', headCommit: 'abc123456' },
        },
        {
          id: 'art-verify',
          taskId: 't-verify',
          kind: 'independent_verification',
          content: '{"verdict":"passed"}',
          metadata: { verdict: 'passed', roundNo: 2 },
        },
      ],
    },
  );
  assert.equal(ev.review?.taskId, 't-verify');
  assert.equal(ev.review?.acceptanceState, 'passed');
  assert.equal(ev.review?.roleName, '主导者独立验收');
});
