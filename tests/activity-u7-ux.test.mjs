import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';
import {
  buildCollaborationTimeline,
  buildDrawerBriefSummary,
  deriveMergeFact,
  filterAndDedupEvents,
  getSameRunPendingApproval,
  isHistoricalDrawerTarget,
  redactPublicText,
  resolveSameRunPendingApproval,
  resolveSameRunPendingDelivery,
  sanitizeSafePath,
} from '../plugins/task-board/drawer-activity.mjs';
import {
  buildElectronTestEnv,
  CdpClient,
  getFreePort,
  removeTempDir,
  resolveTestTempRoot,
  spawnElectron,
  stopElectronChild,
  waitForBootReady,
  waitForPageTarget,
} from './electron-test-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function initTempGitRepo(baseDir) {
  const dir = path.join(baseDir, 'repo');
  mkdirSync(dir, { recursive: true });
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  writeFileSync(path.join(dir, 'README.md'), '# U7.3 Activity Drawer E2E\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return dir;
}

async function waitForEval(cdp, expression, { timeoutMs = 20000, intervalMs = 60, label = 'eval condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await cdp.eval(expression);
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function capturePng(cdp, filePath) {
  const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(filePath, Buffer.from(res.data, 'base64'));
}

test('Static & security contract: U7.3 drawer pure-DOM, CSP, replayRunEvents passthrough & reduced-motion', async () => {
  const [html, viewJs, drawerActJs, viewCss, appJs] = await Promise.all([
    readFile(path.join(repoRoot, 'ui/index.html'), 'utf8'),
    readFile(path.join(repoRoot, 'plugins/task-board/view.mjs'), 'utf8'),
    readFile(path.join(repoRoot, 'plugins/task-board/drawer-activity.mjs'), 'utf8'),
    readFile(path.join(repoRoot, 'plugins/task-board/view.css'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/app.js'), 'utf8'),
  ]);

  assert.ok(html.includes("script-src 'self'"), 'CSP script-src must stay self');
  assert.ok(html.includes("connect-src 'none'"), 'CSP connect-src must stay none');

  assert.equal(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/.test(viewJs), false, 'task-board/view.mjs must not use innerHTML/outerHTML/insertAdjacentHTML');
  assert.equal(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/.test(drawerActJs), false, 'drawer-activity.mjs must not use innerHTML/outerHTML/insertAdjacentHTML');

  assert.ok(viewCss.includes('@media (prefers-reduced-motion: reduce)'), 'view.css must preserve reduced-motion');
  assert.match(appJs, /replayRunEvents:\s*async\s*\(runId,\s*afterSeq\s*=\s*0,\s*limit\s*=\s*120,\s*options\s*=\s*null\)/, 'host replayRunEvents must accept optional taskId options');
  assert.match(appJs, /replayRunEvents:[\s\S]{0,220}requireCap\('tasks:read'\)/, 'host replayRunEvents must keep tasks:read capability check');
});

test('Unit: drawer-activity redaction, parallel isolation, tool aggregation, receipts, retry dividers, historical & merge truth', () => {
  // 1. Secret & home path redaction
  const redacted = redactPublicText('token=sk-ant-1234567890abcdef path=/Users/alice/work/secret.env Bearer abcdefghijklmnop');
  assert.equal(redacted.includes('sk-ant-1234567890abcdef'), false);
  assert.equal(redacted.includes('/Users/alice'), false);
  assert.ok(redacted.includes('[REDACTED]'));
  assert.ok(redacted.includes('~/work/secret.env'));

  assert.equal(sanitizeSafePath('/Users/bob/proj/src/a.js?foo=1', '/Users/bob/proj'), 'src/a.js');
  assert.equal(sanitizeSafePath('/Users/bob/other/file.txt', '/Users/bob/proj'), '~/other/file.txt');

  // 2. Parallel task isolation, hidden event drop, dedup, cross-chunk redaction, tool aggregation, receipts, retry divider
  const rawEvents = [
    { eventId: 'e1', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 1, type: 'task.created', payload: { objective: '修复并发锁' }, timestamp: '2026-12-10T10:00:00Z' },
    // Duplicate of e1 must be deduplicated
    { eventId: 'e1', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 1, type: 'task.created', payload: { objective: '重复' }, timestamp: '2026-12-10T10:00:00Z' },
    // Sibling task B event must NOT leak
    { eventId: 'e-sib', runId: 'r1', taskId: 'tB', attemptId: 'attB', seq: 2, type: 'tool.started', payload: { toolName: 'SIBLING_LEAK' }, timestamp: '2026-12-10T10:00:01Z' },
    // Hidden thought must NOT leak
    { eventId: 'e-th', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 3, type: 'thought.delta', payload: { text: 'SECRET_THOUGHT' }, timestamp: '2026-12-10T10:00:02Z' },
    // 3 consecutive tool calls collapse into 1 tool_group
    { eventId: 'e4', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 4, type: 'tool.started', payload: { callId: 'c1', toolName: 'read_file', path: '/Users/alice/app/a.js' }, timestamp: '2026-12-10T10:00:03Z' },
    { eventId: 'e5', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 5, type: 'tool.finished', payload: { callId: 'c1', toolName: 'read_file', ok: true }, timestamp: '2026-12-10T10:00:04Z' },
    { eventId: 'e6', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 6, type: 'tool.started', payload: { callId: 'c2', toolName: 'edit_file' }, timestamp: '2026-12-10T10:00:05Z' },
    { eventId: 'e7', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 7, type: 'tool.finished', payload: { callId: 'c2', toolName: 'edit_file', ok: true }, timestamp: '2026-12-10T10:00:06Z' },
    // Split-chunk secret across two message.delta events
    { eventId: 'e8', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 8, type: 'message.delta', payload: { text: '结果密钥 sk-ant-' }, timestamp: '2026-12-10T10:00:07Z' },
    { eventId: 'e9', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 9, type: 'message.delta', payload: { text: 'SplitChunkSecret998877 完成' }, timestamp: '2026-12-10T10:00:08Z' },
    // Followup receipts: delivered + unconfirmed
    { eventId: 'e10', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 10, type: 'task.control_followup_queued', payload: { followupId: 'fu1', text: '补单测' }, timestamp: '2026-12-10T10:00:09Z' },
    { eventId: 'e11', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 11, type: 'task.control_followup_delivered', payload: { followupId: 'fu1', text: '补单测' }, timestamp: '2026-12-10T10:00:10Z' },
    { eventId: 'e12', runId: 'r1', taskId: 'tA', attemptId: 'att1', seq: 12, type: 'task.control_followup_failed', payload: { followupId: 'fu2', text: '再查边界', status: 'unconfirmed', reason: '进程提前退出' }, timestamp: '2026-12-10T10:00:11Z' },
    // Retry attempt 2
    { eventId: 'e13', runId: 'r1', taskId: 'tA', attemptId: 'att2', seq: 13, type: 'session.opened', payload: { agent: 'codex', reason: '自动重试' }, timestamp: '2026-12-10T10:00:12Z' },
  ];

  const deduped = filterAndDedupEvents([], rawEvents, { runId: 'r1', taskId: 'tA', isWorkCard: false });
  assert.equal(deduped.some(e => e.taskId === 'tB'), false, 'sibling task events must be filtered');
  assert.equal(deduped.some(e => e.type === 'thought.delta'), false, 'hidden thought events must be filtered');
  assert.equal(deduped.filter(e => e.eventId === 'e1').length, 1, 'duplicate eventId must be deduplicated');

  const tl = buildCollaborationTimeline(deduped, {
    cardModel: { runId: 'r1', taskId: 'tA', isWorkCard: false },
    isWorkCard: false,
  });
  const toolGroups = tl.filter(x => x.kind === 'tool_group');
  assert.equal(toolGroups.length, 1, 'consecutive tool calls must aggregate into 1 tool_group');
  assert.equal(toolGroups[0].tools.length, 2);

  const replies = tl.filter(x => x.kind === 'reply_summary');
  assert.equal(replies.length, 1, 'contiguous message.delta must collapse into 1 reply_summary');
  assert.equal(replies[0].fullText.includes('SplitChunkSecret998877'), false, 'cross-chunk secret must be redacted');
  assert.ok(replies[0].fullText.includes('[REDACTED]'));

  const followups = tl.filter(x => x.kind === 'followup');
  assert.equal(followups.length, 2);
  assert.equal(followups[0].receiptStatus, 'delivered');
  assert.equal(followups[1].receiptStatus, 'unconfirmed');
  assert.equal(followups[1].badge, '送达未确认');

  assert.ok(tl.some(x => x.kind === 'attempt_divider' && x.title.includes('第 2 次尝试')), 'retry attempt divider must render');

  // 3. Honest merge truth strictly aligned with ui/app.js deriveRunMergeState 3 rules + internal/external runId
  // 3a. Negative: plain commitSha + ordinary SUCCEEDED task -> NOT merged
  const unmergedPlain = deriveMergeFact({
    cardModel: { runId: 'r1', branch: 'feat/lock', commitSha: 'abc12345deadbeef', state: 'SUCCEEDED' },
    run: { runId: 'r1', tasks: [{ taskId: 't1', runId: 'r1', kind: 'execute', state: 'SUCCEEDED' }], approvals: [], workspaces: [{ id: 'w1', runId: 'r1', status: 'INTEGRATED', branch: 'feat/lock' }] },
    delivery: { id: 'd1', runId: 'r1', commitSha: 'abc12345deadbeef', branch: 'feat/lock', acceptanceStatus: 'pending' },
  });
  assert.equal(unmergedPlain.merged, false);
  assert.match(unmergedPlain.label, /未合并/);

  // 3b. Negative: standalone git_merge approved approval alone MUST NOT claim merged
  const unmergedStandaloneAp = deriveMergeFact({
    cardModel: { runId: 'r1', branch: 'feat/lock' },
    run: {
      runId: 'r1',
      tasks: [{ taskId: 't1', runId: 'r1', kind: 'execute', state: 'SUCCEEDED' }],
      approvals: [{ id: 'ap-m', runId: 'r1', kind: 'git_merge', decision: 'approved', targetBranch: 'main' }],
      workspaces: [{ id: 'w1', runId: 'r1', status: 'COMPLETED', branch: 'feat/lock' }],
    },
    delivery: { id: 'd1', runId: 'r1', acceptanceStatus: 'accepted' },
  });
  assert.equal(unmergedStandaloneAp.merged, false, 'standalone git_merge approved must NOT be treated as merged');

  // 3c. Negative: nested delivery.evidence.mergeApproval approved alone (without commitSha + mergeApprovalId) MUST NOT claim merged
  const unmergedNestedAp = deriveMergeFact({
    cardModel: { runId: 'r1' },
    run: { runId: 'r1', tasks: [], approvals: [], workspaces: [] },
    delivery: {
      id: 'd1',
      runId: 'r1',
      commitSha: 'abc12345',
      mergeApprovalId: '',
      evidence: { mergeApproval: { id: 'ap-m', runId: 'r1', decision: 'approved', targetBranch: 'main' } },
    },
  });
  assert.equal(unmergedNestedAp.merged, false, 'nested mergeApproval approved without mergeApprovalId must NOT be treated as merged');

  // 3d. Negative: unaccepted merge task SUCCEEDED (missing or pending acceptanceState) MUST NOT claim merged
  const unmergedUnacceptedTask = deriveMergeFact({
    cardModel: { runId: 'r1' },
    run: {
      runId: 'r1',
      tasks: [
        { taskId: 'tm1', runId: 'r1', kind: 'merge', state: 'SUCCEEDED' },
        { taskId: 'tm2', runId: 'r1', kind: 'merge', state: 'SUCCEEDED', acceptanceState: 'pending' },
      ],
      approvals: [],
      workspaces: [],
    },
  });
  assert.equal(unmergedUnacceptedTask.merged, false, 'unaccepted merge SUCCEEDED task must NOT be treated as merged');

  // 3e. Negative: cross-run (external & internal runId mismatch) MUST NOT claim merged
  const crossRunExternal = deriveMergeFact({
    cardModel: { runId: 'r-new' },
    run: {
      runId: 'r-old',
      workspaces: [{ id: 'w1', runId: 'r-old', status: 'MERGED' }],
      tasks: [{ taskId: 'tm', runId: 'r-old', kind: 'merge', state: 'SUCCEEDED', acceptanceState: 'passed' }],
      delivery: { id: 'd-old', runId: 'r-old', commitSha: 'deadbeef', mergeApprovalId: 'ap-old' },
    },
  });
  assert.equal(crossRunExternal.merged, false, 'external runId mismatch must NOT claim merged');

  const crossRunInternal = deriveMergeFact({
    cardModel: { runId: 'r-new' },
    run: {
      runId: 'r-new',
      workspaces: [{ id: 'w1', runId: 'r-old', status: 'MERGED' }],
      tasks: [{ taskId: 'tm', runId: 'r-old', kind: 'merge', state: 'SUCCEEDED', acceptanceState: 'passed' }],
      approvals: [{ id: 'ap-old', runId: 'r-old', kind: 'git_merge', decision: 'approved' }],
      delivery: { id: 'd-new', runId: 'r-new', commitSha: 'deadbeef', mergeApprovalId: 'ap-old' },
    },
  });
  assert.equal(crossRunInternal.merged, false, 'internal cross-run workspace/task/approval must NOT claim merged');

  // 3f. Positive Rule 1: same-run workspace status === MERGED
  const mergedRule1 = deriveMergeFact({
    cardModel: { runId: 'r1' },
    run: { runId: 'r1', workspaces: [{ id: 'w1', runId: 'r1', status: 'MERGED', targetBranch: 'release/1.2' }], tasks: [], approvals: [] },
  });
  assert.equal(mergedRule1.merged, true);
  assert.equal(mergedRule1.hasMergedWorkspace, true);
  assert.equal(mergedRule1.label, '已合并到 release/1.2');

  // 3g. Positive Rule 2: same-run merge task SUCCEEDED && acceptanceState === passed
  const mergedRule2 = deriveMergeFact({
    cardModel: { runId: 'r1' },
    run: { runId: 'r1', workspaces: [], tasks: [{ taskId: 'tm', runId: 'r1', kind: 'merge', state: 'SUCCEEDED', acceptanceState: 'passed' }], approvals: [] },
  });
  assert.equal(mergedRule2.merged, true);
  assert.equal(mergedRule2.hasSucceededMergeTask, true);

  // 3h. Positive Rule 3: same-run delivery commitSha + mergeApprovalId
  const mergedRule3 = deriveMergeFact({
    cardModel: { runId: 'r1' },
    run: {
      runId: 'r1',
      workspaces: [],
      tasks: [],
      approvals: [{ id: 'ap-m1', runId: 'r1', kind: 'git_merge', decision: 'approved', payload: { targetBranch: 'main' } }],
      delivery: { id: 'd1', runId: 'r1', commitSha: 'abc12345deadbeef', mergeApprovalId: 'ap-m1' },
    },
  });
  assert.equal(mergedRule3.merged, true);
  assert.equal(mergedRule3.hasMergeDelivery, true);
  assert.equal(mergedRule3.label, '已合并到 main');

  // 4. Strict same-run approval resolution: no guessing taskless a1, no stale cardModel fallback, block ambiguous/expired/missing-target/missing-evidence
  const futureIso = new Date(Date.now() + 600_000).toISOString();
  const pastIso = new Date(Date.now() - 60_000).toISOString();

  // 4a. Task B with pendingApprovalId='b1' MUST NOT match taskless 'a1'
  assert.equal(
    getSameRunPendingApproval(
      { runId: 'r1', taskId: 'task-b', pendingApprovalId: 'b1' },
      { runId: 'r1', approvals: [{ id: 'a1', runId: 'r1', taskId: null, kind: 'git_merge', decision: 'pending', actionDigest: 'dig-a1', targetBranch: 'main', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+1' } } }] },
    ),
    null,
    'task b with pendingApprovalId=b1 must NEVER return taskless a1'
  );

  // 4a-2. Explicit task card whose pendingApprovalId points to a taskless approval MUST be blocked (mismatch)
  const tasklessExact = resolveSameRunPendingApproval(
    { runId: 'r1', taskId: 'task-b', pendingApprovalId: 'a1' },
    { runId: 'r1', approvals: [{ id: 'a1', runId: 'r1', taskId: null, kind: 'git_merge', decision: 'pending', actionDigest: 'dig-a1', targetBranch: 'main', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+1' } } }] },
  );
  assert.equal(tasklessExact.status, 'mismatch');
  assert.equal(tasklessExact.canApprove, false);

  // 4a-3. hardRedline (top-level & payload.hardRedline) MUST block direct approval
  const hrTop = resolveSameRunPendingApproval(
    { runId: 'r1', taskId: 't1' },
    { runId: 'r1', approvals: [{ id: 'hr1', runId: 'r1', taskId: 't1', kind: 'permission', hardRedline: true, description: '危险删除', decision: 'pending', actionDigest: 'd-hr1', expiresAt: futureIso }] },
  );
  assert.equal(hrTop.status, 'hard_redline');
  assert.equal(hrTop.canApprove, false);

  const hrPayload = resolveSameRunPendingApproval(
    { runId: 'r1', taskId: 't1' },
    { runId: 'r1', approvals: [{ id: 'hr2', runId: 'r1', taskId: 't1', kind: 'git_merge', payload: { hardRedline: true, targetBranch: 'main' }, decision: 'pending', actionDigest: 'd-hr2', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+1' } } }] },
  );
  assert.equal(hrPayload.status, 'hard_redline');
  assert.equal(hrPayload.canApprove, false);

  // 4a-4. kind='merge' & evidence.isMergeLike=true both classify as isMergeLike=true
  const mergeKindCheck = resolveSameRunPendingApproval(
    { runId: 'r1', taskId: 't1' },
    { runId: 'r1', approvals: [{ id: 'mk1', runId: 'r1', taskId: 't1', kind: 'merge', decision: 'pending', actionDigest: 'd-mk1', targetBranch: 'release/1', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+1' } } }] },
  );
  assert.equal(mergeKindCheck.canApprove, true);
  assert.equal(mergeKindCheck.isMergeLike, true);

  const evMergeLikeCheck = resolveSameRunPendingApproval(
    { runId: 'r1', taskId: 't1' },
    { runId: 'r1', approvals: [{ id: 'eml1', runId: 'r1', taskId: 't1', kind: 'permission', decision: 'pending', actionDigest: 'd-eml1', targetBranch: 'release/2', expiresAt: futureIso, evidence: { isMergeLike: true, hasAny: true, diff: { content: '+1' } } }] },
  );
  assert.equal(evMergeLikeCheck.canApprove, true);
  assert.equal(evMergeLikeCheck.isMergeLike, true);

  // 4a-5. Non-merge with ONLY payload.command produces redacted operationSummary; empty non-merge is blocked
  const cmdOnlyCheck = resolveSameRunPendingApproval(
    { runId: 'r1', taskId: 't1' },
    { runId: 'r1', approvals: [{ id: 'cmd1', runId: 'r1', taskId: 't1', kind: 'permission', title: '执行脚本', payload: { command: 'node run.mjs --key sk-ant-1234567890abcdef' }, decision: 'pending', actionDigest: 'd-cmd1', expiresAt: futureIso }] },
  );
  assert.equal(cmdOnlyCheck.canApprove, true);
  assert.ok(cmdOnlyCheck.operationSummary.includes('命令：node run.mjs --key [REDACTED]'));
  assert.equal(cmdOnlyCheck.operationSummary.includes('sk-ant-1234567890abcdef'), false);

  const blindNonMerge = resolveSameRunPendingApproval(
    { runId: 'r1', taskId: 't1' },
    { runId: 'r1', approvals: [{ id: 'blind1', runId: 'r1', taskId: 't1', kind: 'permission', title: '未知敏感操作', payload: {}, decision: 'pending', actionDigest: 'd-b1', expiresAt: futureIso }] },
  );
  assert.equal(blindNonMerge.status, 'missing_evidence');
  assert.equal(blindNonMerge.canApprove, false);

  // 4b. Task B without pendingApprovalId MUST NOT guess taskless 'a1'
  assert.equal(
    getSameRunPendingApproval(
      { runId: 'r1', taskId: 'task-b' },
      { runId: 'r1', approvals: [{ id: 'a1', runId: 'r1', taskId: null, kind: 'git_merge', decision: 'pending', actionDigest: 'dig-a1', targetBranch: 'main', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+1' } } }] },
    ),
    null,
    'task card must NEVER guess a taskless approval'
  );

  // 4c. Empty live run.approvals MUST NOT fall back to stale cardModel.pendingApproval
  assert.equal(
    getSameRunPendingApproval(
      { runId: 'r1', taskId: 'task-a', pendingApproval: { id: 'stale-1', runId: 'r1', taskId: 'task-a', decision: 'pending', actionDigest: 'dig-s', targetBranch: 'main' } },
      { runId: 'r1', approvals: [] },
    ),
    null,
    'empty run.approvals must NEVER fall back to stale cardModel.pendingApproval'
  );

  // 4d. Multiple concurrent approvals without exact pendingApprovalId -> ambiguous, blocked
  const ambCheck = resolveSameRunPendingApproval(
    { runId: 'r1', isWorkCard: true },
    {
      runId: 'r1',
      approvals: [
        { id: 'ap1', runId: 'r1', taskId: 't1', kind: 'git_merge', decision: 'pending', actionDigest: 'd1', targetBranch: 'main', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+1' } } },
        { id: 'ap2', runId: 'r1', taskId: 't2', kind: 'git_merge', decision: 'pending', actionDigest: 'd2', targetBranch: 'main', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+2' } } },
      ],
    },
  );
  assert.equal(ambCheck.status, 'ambiguous');
  assert.equal(ambCheck.canApprove, false);

  // 4e. Missing explicit targetBranch on git_merge -> blocked (never defaults to main!)
  const missingTargetCheck = resolveSameRunPendingApproval(
    { runId: 'r1', taskId: 't1' },
    {
      runId: 'r1',
      approvals: [{ id: 'ap-nt', runId: 'r1', taskId: 't1', kind: 'git_merge', decision: 'pending', actionDigest: 'd-nt', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+1' } } }],
    },
  );
  assert.equal(missingTargetCheck.status, 'missing_target');
  assert.equal(missingTargetCheck.canApprove, false);

  // 4f. Expired approval -> blocked
  const expCheck = resolveSameRunPendingApproval(
    { runId: 'r1', taskId: 't1' },
    {
      runId: 'r1',
      approvals: [{ id: 'ap-exp', runId: 'r1', taskId: 't1', kind: 'git_merge', decision: 'pending', actionDigest: 'd-exp', targetBranch: 'main', expiresAt: pastIso, evidence: { hasAny: true, diff: { content: '+1' } } }],
    },
  );
  assert.equal(expCheck.status, 'expired');
  assert.equal(expCheck.canApprove, false);

  // 4g. Missing evidence on git_merge -> blocked
  const noEvApCheck = resolveSameRunPendingApproval(
    { runId: 'r1', taskId: 't1' },
    {
      runId: 'r1',
      approvals: [{ id: 'ap-ne', runId: 'r1', taskId: 't1', kind: 'git_merge', decision: 'pending', actionDigest: 'd-ne', targetBranch: 'main', expiresAt: futureIso, evidence: { hasAny: false } }],
    },
  );
  assert.equal(noEvApCheck.status, 'missing_evidence');
  assert.equal(noEvApCheck.canApprove, false);

  // 4h. Missing evidence on pending delivery -> direct acceptance blocked
  const noEvDelCheck = resolveSameRunPendingDelivery(
    { runId: 'r2', taskId: 't2' },
    { runId: 'r2', delivery: { id: 'del-x', runId: 'r2', roundNo: 1, acceptanceStatus: 'pending', commitSha: '99887766', evidence: { diff: null, test: null, review: null } } },
  );
  assert.equal(noEvDelCheck.status, 'missing_evidence');
  assert.equal(noEvDelCheck.canAccept, false);

  // 5. Real TaskStore.getTaskSnapshot historical detection (using real conv.runId & isLatestRun fields)
  const memStore = new TaskStore(':memory:');
  try {
    const cid = randomUUID();
    memStore.upsertConversation({ id: cid, title: '真实快照历史验证', projectRoot: '/tmp/u73-mem-proj' });
    const req1 = randomUUID();
    memStore.reserve(req1, cid, '旧轮', ['codex']);
    const tOld = memStore.record('旧轮', [{ id: 'p1', agentId: 'codex', roleName: 'dev', kind: 'execute', mode: 'read-only', objective: '旧任务', acceptance: 'ok', dependsOn: [] }], req1, { conversation: cid, projectRoot: '/tmp/u73-mem-proj' });
    const req2 = randomUUID();
    memStore.reserve(req2, cid, '新轮', ['codex']);
    const tNew = memStore.record('新轮', [{ id: 'p2', agentId: 'codex', roleName: 'dev', kind: 'execute', mode: 'read-only', objective: '新任务', acceptance: 'ok', dependsOn: [] }], req2, { conversation: cid, projectRoot: '/tmp/u73-mem-proj' });

    const realSnap = memStore.getTaskSnapshot({ scope: 'all' });
    assert.equal(realSnap.conversations[0].runId, tNew[0].runId, 'real TaskStore snapshot uses conv.runId for latest run');
    // Even without cardModel.isLatestRun passed, real snapshot identifies old run as historical
    const oldHist = isHistoricalDrawerTarget({
      cardModel: { runId: tOld[0].runId, taskId: tOld[0].taskId, workId: tOld[0].runId, conversationId: cid },
      snapshot: realSnap,
    });
    assert.equal(oldHist.isHistorical, true, 'real snapshot must identify superseded run as historical');
    const newHist = isHistoricalDrawerTarget({
      cardModel: { runId: tNew[0].runId, taskId: tNew[0].taskId, workId: tNew[0].runId, conversationId: cid },
      snapshot: realSnap,
    });
    assert.equal(newHist.isHistorical, false, 'real snapshot must keep latest run non-historical');
  } finally {
    memStore.db.close();
  }

  // Brief missing-evidence warning
  const brief = buildDrawerBriefSummary({
    cardModel: { runId: 'r2', taskId: 't2', latestRoundNo: 1, state: 'SUCCEEDED', actorText: 'codex' },
    run: {
      runId: 'r2',
      deliveryRound: 1,
      delivery: { id: 'del-x', runId: 'r2', roundNo: 1, acceptanceStatus: 'pending', commitSha: '99887766' },
      artifacts: [],
      approvals: [],
    },
    task: { taskId: 't2', state: 'SUCCEEDED' },
  });
  assert.equal(brief.waitingWho, '等你验收本轮交付');
  assert.equal(brief.mergeFact.merged, false);
  assert.equal(brief.deliveryCheck.canAccept, false);
  assert.ok(brief.missingEvidenceNotes.length >= 2, 'must warn about missing diff and test evidence');
});

test('Real Electron U7.3 E2E: drawer isolation, >120 & >800 pagination, A/B late-return guard, draft/focus/scroll preservation, historical readonly, Esc focus restore & 920/1100/1280/1440 screenshots', { timeout: 120000 }, async () => {
  const screenshotDir = String(process.env.SAVE_U73_SCREENSHOTS || '').trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const runTmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u73-e2e-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const projectRoot = initTempGitRepo(runTmpDir);
  const worktreeDir = path.join(runTmpDir, 'worktrees');
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });

  await writeFile(path.join(userDataDir, 'app-settings.json'), JSON.stringify({
    theme: 'light',
    worktreeRootMode: 'custom',
    customWorktreeDir: worktreeDir,
    autoDispatchReady: false,
    desktopNotifications: false,
  }, null, 2));

  const convMain = randomUUID();
  const convDeliver = randomUUID();
  const convLong = randomUUID();
  const convHist = randomUUID();

  let runMainId;
  let taskAId;
  let taskA2Id;
  let runDeliverId;
  let taskBId;
  let runLongId;
  let taskLongId;
  let runHistOldId;
  let taskHistOldId;

  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'), { policy: { maxConcurrency: 4 } });
  try {
    // 1. Main conversation: parallel Task A (260 events + git_merge approval) & sibling Task A2 in SAME runId
    seedStore.upsertConversation({ id: convMain, title: 'U7.3 协作动态与并行隔离', projectRoot });
    seedStore.addMessage({ conversationId: convMain, role: 'user', content: '执行并行修复与隔离验证' });
    const reqMain = randomUUID();
    seedStore.reserve(reqMain, convMain, '并行修复与隔离验证', ['codex', 'claude']);
    const recMain = seedStore.record(
      '并行修复与隔离验证',
      [
        {
          id: 'plan-a',
          agentId: 'codex',
          roleName: '核心开发',
          kind: 'execute',
          mode: 'edit',
          objective: '任务A：实现并发锁与事件回放',
          acceptance: '并发锁测试通过且日志脱敏',
          dependsOn: [],
        },
        {
          id: 'plan-a2',
          agentId: 'claude',
          roleName: '并行审计',
          kind: 'execute',
          mode: 'read-only',
          objective: '并行兄弟任务A2：独立数据通道扫描',
          acceptance: '事件与任务A严格隔离',
          dependsOn: [],
        },
      ],
      reqMain,
      { conversation: convMain, projectRoot },
    );
    runMainId = recMain[0].runId;
    taskAId = recMain[0].taskId;
    taskA2Id = recMain[1].taskId;

    // Put Task A in WAITING_APPROVAL with git_merge approval AND verified same-run Diff + Test evidence
    seedStore.transitionTask(taskAId, 'RUNNING', { waitingReason: '执行中' });
    seedStore.transitionTask(taskAId, 'WAITING_APPROVAL', { waitingReason: '等待批准本地合并' });
    seedStore.transitionTask(taskA2Id, 'RUNNING', { waitingReason: '并行扫描中' });
    seedStore.recordArtifact({
      runId: runMainId,
      taskId: taskAId,
      kind: 'git_diff',
      content: 'diff --git a/lock.mjs b/lock.mjs\n+export const lock = true;\n',
      metadata: { branch: 'feat/u73-lock', headCommit: '11223344aabb', diffSummary: '1 file changed, 1 insertion(+)' },
    });
    seedStore.recordArtifact({
      runId: runMainId,
      taskId: taskAId,
      kind: 'test_output',
      content: 'ok 1 - lock concurrency test\n',
      metadata: { branch: 'feat/u73-lock', headCommit: '11223344aabb', command: 'node --test lock.test.mjs', ok: true, exitCode: 0 },
    });
    seedStore.createApproval({
      runId: runMainId,
      taskId: taskAId,
      kind: 'git_merge',
      title: '批准合并 feat/u73-lock → main',
      description: '分支 feat/u73-lock 已完成修复并通过测试，等待人工批准合并',
      payload: { branch: 'feat/u73-lock', targetBranch: 'main', expectedHeadCommit: '11223344aabb' },
    });

    // Seed 260 events for Task A (> 120 old limit!) plus sibling Task A2 events in SAME runId that must NEVER leak into A
    seedStore.event(taskAId, 'att-a-1', 'task.created', { objective: '任务A已派发' });
    seedStore.event(taskAId, 'att-a-1', 'session.opened', { agent: 'codex' });
    seedStore.event(taskAId, 'att-a-1', 'thought.delta', { text: 'HIDDEN_THOUGHT_MUST_NOT_LEAK' });
    // 6 consecutive tool calls -> collapsed into 1 tool_group
    for (let i = 1; i <= 6; i += 1) {
      seedStore.event(taskAId, 'att-a-1', 'tool.started', { callId: `tc-${i}`, toolName: i % 2 === 0 ? 'edit_file' : 'read_file', path: `/Users/alice/secret-proj/mod-${i}.mjs` });
      seedStore.event(taskAId, 'att-a-1', 'tool.finished', { callId: `tc-${i}`, toolName: i % 2 === 0 ? 'edit_file' : 'read_file', ok: true });
    }
    // Split-chunk secret in message.delta
    seedStore.event(taskAId, 'att-a-1', 'message.delta', { text: '第一段输出含敏感令牌 sk-ant-' });
    seedStore.event(taskAId, 'att-a-1', 'message.delta', { text: 'secret1234567890abcd 以及路径 /Users/alice/private/key.pem' });
    // Follow-up receipts: delivered + unconfirmed
    seedStore.event(taskAId, 'att-a-1', 'task.control_followup_queued', { followupId: 'fu-ok', text: '补充边界断言' });
    seedStore.event(taskAId, 'att-a-1', 'task.control_followup_delivered', { followupId: 'fu-ok', text: '补充边界断言' });
    seedStore.event(taskAId, 'att-a-1', 'task.control_followup_failed', { followupId: 'fu-unc', text: '核查超长队列', status: 'unconfirmed', reason: '进程收尾未回执' });
    // Pause & resume
    seedStore.event(taskAId, 'att-a-1', 'task.control_paused', { reason: '人工暂停核查' });
    seedStore.event(taskAId, 'att-a-1', 'task.control_resumed', { mode: 'finish', reason: '继续执行' });
    // Task question & answer
    seedStore.event(taskAId, 'att-a-1', 'task.question_requested', { questionId: 'q-a1', question: '是否保留旧兼容参数？' });
    seedStore.event(taskAId, 'att-a-1', 'task.question_answered', { questionId: 'q-a1', question: '是否保留旧兼容参数？', answer: '保留三参数兼容签名' });
    // Sibling Task A2 events interleaved in SAME runId (must NEVER leak into Task A!)
    for (let i = 1; i <= 15; i += 1) {
      seedStore.event(taskA2Id, 'att-a2-1', 'tool.started', { callId: `sib-${i}`, toolName: `SIBLING_TASK_B_LEAK_MARKER_${i}` });
      seedStore.event(taskA2Id, 'att-a2-1', 'tool.finished', { callId: `sib-${i}`, toolName: `SIBLING_TASK_B_LEAK_MARKER_${i}`, ok: true });
    }
    // Pad Task A past 240 events in attempt 2 (retry!) so old 120-event cap would miss MARKER_EVENT_PAST_120
    seedStore.event(taskAId, 'att-a-2', 'session.opened', { agent: 'codex', reason: '超时后重试执行' });
    for (let i = 1; i <= 115; i += 1) {
      seedStore.event(taskAId, 'att-a-2', 'tool.started', { callId: `pad-${i}`, toolName: 'rg_search', summary: `扫描第 ${i} 批文件` });
      seedStore.event(taskAId, 'att-a-2', 'tool.finished', { callId: `pad-${i}`, toolName: 'rg_search', ok: true });
    }
    seedStore.event(taskAId, 'att-a-2', 'handoff.updated', { verdict: 'passed', summary: 'MARKER_EVENT_PAST_120：超过120条后的独立核验通过' });

    // 2. Delivery conversation: Task B SUCCEEDED with commitSha & pending delivery, NO diff/test artifacts & NO merge approval
    seedStore.upsertConversation({ id: convDeliver, title: 'U7.3 交付证据核验', projectRoot });
    const reqDel = randomUUID();
    seedStore.reserve(reqDel, convDeliver, '任务B：无测试证据候选交付核验', ['claude']);
    const recDel = seedStore.record(
      '任务B：无测试证据候选交付核验',
      [{ id: 'plan-b', agentId: 'claude', roleName: '交付核查', kind: 'execute', mode: 'edit', objective: '任务B：无测试证据候选交付核验', acceptance: '必须具备 Diff 与测试证据才能确认交付', dependsOn: [] }],
      reqDel,
      { conversation: convDeliver, projectRoot },
    );
    runDeliverId = recDel[0].runId;
    taskBId = recDel[0].taskId;
    seedStore.transitionTask(taskBId, 'RUNNING');
    seedStore.transitionTask(taskBId, 'SUCCEEDED', { result: '任务B已完成提交，等待核验' });
    seedStore.ensureDeliveryForRun(runDeliverId, {
      title: '任务B：无测试证据候选交付核验',
      summary: '已完成代码修改，尚未补充 Diff 和测试证据',
      branch: 'feat/task-b-draft',
      commitSha: 'deadbeef12345678',
    });

    // 3. Long conversation: > 850 events on single task to test honest truncation + load-more pagination
    seedStore.upsertConversation({ id: convLong, title: 'U7.3 超长日志分页验证', projectRoot });
    const reqLong = randomUUID();
    seedStore.reserve(reqLong, convLong, '超长日志分页任务', ['codex']);
    const recLong = seedStore.record(
      '超长日志分页任务',
      [{ id: 'plan-long', agentId: 'codex', roleName: '构建员', kind: 'execute', mode: 'read-only', objective: '任务C：超长860条事件分页测试', acceptance: '分页加载不丢尾且不重复', dependsOn: [] }],
      reqLong,
      { conversation: convLong, projectRoot },
    );
    runLongId = recLong[0].runId;
    taskLongId = recLong[0].taskId;
    seedStore.transitionTask(taskLongId, 'RUNNING');
    for (let i = 1; i <= 428; i += 1) {
      seedStore.event(taskLongId, 'att-l-1', 'tool.started', { callId: `l-${i}`, toolName: 'scan_chunk', summary: `chunk-${i}` });
      seedStore.event(taskLongId, 'att-l-1', 'tool.finished', { callId: `l-${i}`, toolName: 'scan_chunk', ok: true });
    }
    seedStore.event(taskLongId, 'att-l-1', 'delivery.updated', { acceptanceStatus: 'pending', title: 'MARKER_EVENT_TAIL_860：第860条尾事件已加载' });

    // 4. Historical conversation with 2 separate runs (Round 1 superseded by newer run -> isLatestRun=false)
    seedStore.upsertConversation({ id: convHist, title: 'U7.3 历史只读验证', projectRoot });
    const reqHistOld = randomUUID();
    seedStore.reserve(reqHistOld, convHist, '历史旧轮任务', ['codex']);
    const recHistOld = seedStore.record(
      '历史旧轮任务',
      [{ id: 'h1', agentId: 'codex', roleName: '开发', kind: 'execute', mode: 'edit', objective: '历史旧轮待审批任务（应只读）', acceptance: 'ok', dependsOn: [] }],
      reqHistOld,
      { conversation: convHist, projectRoot },
    );
    runHistOldId = recHistOld[0].runId;
    taskHistOldId = recHistOld[0].taskId;
    seedStore.transitionTask(taskHistOldId, 'RUNNING');
    seedStore.transitionTask(taskHistOldId, 'WAITING_APPROVAL', { waitingReason: '历史待审批' });
    seedStore.createApproval({
      runId: runHistOldId,
      taskId: taskHistOldId,
      kind: 'git_merge',
      title: '历史轮次合并审批（不得显示可操作按钮）',
      description: '旧轮次合并请求',
      payload: { branch: 'feat/old', targetBranch: 'main' },
    });
    const reqHistNew = randomUUID();
    seedStore.reserve(reqHistNew, convHist, '最新一轮任务', ['codex']);
    const recHistNew = seedStore.record(
      '最新一轮任务',
      [{ id: 'h2', agentId: 'codex', roleName: '开发', kind: 'execute', mode: 'edit', objective: '最新当前轮任务', acceptance: 'ok', dependsOn: [] }],
      reqHistNew,
      { conversation: convHist, projectRoot },
    );
    seedStore.transitionTask(recHistNew[0].taskId, 'RUNNING');
  } finally {
    seedStore.db.close();
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot });
  const child = spawnElectron(port, env, repoRoot);
  const rendererExceptions = [];

  let cdp = null;
  try {
    const pageTarget = await waitForPageTarget(port, 60000);
    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    cdp.ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params?.exceptionDetails || {};
          rendererExceptions.push(d.exception?.description || d.text || 'Renderer exception');
        }
      } catch {}
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });
    const booted = await waitForBootReady(cdp, `Boolean(document.querySelector('.plugin-view-btn[data-plugin-id="task-board"]'))`);
    assert.ok(booted, 'Electron renderer did not boot with task-board plugin button');

    // Switch to bundled Task Board view
    await cdp.eval(`document.querySelector('.plugin-view-btn[data-plugin-id="task-board"]').click()`);
    await waitForEval(cdp, `Boolean(document.querySelector('.tb-root') && document.querySelectorAll('.tb-card').length >= 2)`, { label: 'task-board cards rendered' });

    // Switch scope to 'all' so every seeded card is visible
    await cdp.eval(`document.querySelector('.tb-seg-btn[data-scope="all"]')?.click()`);
    await waitForEval(cdp, `Boolean(document.querySelector('.tb-card[data-task-id="${taskAId}"]') && document.querySelector('.tb-card[data-run-id="${runDeliverId}"]') && document.querySelector('.tb-card[data-task-id="${taskHistOldId}"]'))`, { label: 'Task A, Task B delivery, and historical cards visible' });

    // === Check 1: A -> B rapid switch immediately clears A's dangerous actions & rejects late out-of-order A return ===
    // 1a. Open Task A and confirm git_merge approval action appears
    await cdp.eval(`document.querySelector('.tb-card[data-task-id="${taskAId}"] [data-action="open-detail"]').click()`);
    await waitForEval(cdp, `(() => {
      const actions = document.querySelector('.tb-drawer-actions')?.textContent || '';
      return !document.querySelector('.tb-drawer').classList.contains('hidden') && actions.includes('批准合并');
    })()`, { label: 'Task A drawer with git_merge approval button' });

    // 1b. Switch to Task B and verify Task A's dangerous approval button is cleared synchronously/immediately
    const immediateAfterSwitch = await cdp.eval(`(() => {
      document.querySelector('.tb-card[data-run-id="${runDeliverId}"] [data-action="open-detail"]').click();
      const drawer = document.querySelector('.tb-drawer');
      const title = drawer.querySelector('.tb-drawer-title')?.textContent || '';
      const actionsText = drawer.querySelector('.tb-drawer-actions')?.textContent || '';
      return { title, hasMergeApproveBtn: actionsText.includes('批准合并') };
    })()`);
    assert.ok(immediateAfterSwitch.title.includes('任务B'), `Drawer title should switch immediately to Task B, got: ${immediateAfterSwitch.title}`);
    assert.equal(immediateAfterSwitch.hasMergeApproveBtn, false, 'Task A merge approval button must be cleared immediately on switch to B');

    // Task B lacks same-run Diff/Test/Review evidence -> direct 验收通过 MUST be blocked/hidden while safe 退回修改 remains available!
    await waitForEval(cdp, `(() => {
      const blockedCard = document.querySelector('.tb-drawer-action-card[data-acceptance-blocked="missing_evidence"]');
      const hasAcceptBtn = Boolean(document.querySelector('[data-action="drawer-accept-delivery"]'));
      const actions = document.querySelector('.tb-drawer-actions')?.textContent || '';
      return Boolean(blockedCard && !hasAcceptBtn && actions.includes('禁止直接验收通过') && actions.includes('退回修改'));
    })()`, { label: 'Task B delivery acceptance blocked when missing evidence' });

    // 1c. Deterministic out-of-order late-return, concurrent approvals ambiguity, no-evidence/missing-target/expired blocking,
    // and bound confirmation invalidation on digest/target update & card switch in real Chromium DOM
    const oooResult = await cdp.eval(`(async () => {
      const mod = await import('../plugins/task-board/view.mjs');
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:-9999px;top:0;width:1200px;height:760px;';
      document.body.appendChild(host);
      let resolveSlowA;
      const slowAPromise = new Promise(r => { resolveSlowA = r; });
      const futureIso = new Date(Date.now() + 600_000).toISOString();
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      let currentDigest = 'dig-v1';
      let currentTargetBranch = 'release/1.0';
      const snap = {
        conversations: [
          { id: 'c-ooo-a', title: '并发乱序A', runId: 'r-ooo-a' },
          { id: 'c-ooo-b', title: '并发乱序B', runId: 'r-ooo-b' },
          { id: 'c-amb', title: '并发歧义', runId: 'r-amb' },
          { id: 'c-noev', title: '无证据审批', runId: 'r-noev' },
          { id: 'c-exp', title: '过期审批', runId: 'r-exp' },
          { id: 'c-bind', title: '确认绑定', runId: 'r-bind' },
        ],
        tasks: [
          { taskId: 't-ooo-a', runId: 'r-ooo-a', conversationId: 'c-ooo-a', conversationTitle: '并发乱序A', state: 'WAITING_APPROVAL', objective: '旧卡A：危险合并审批', pendingApproval: { id: 'ap-a', runId: 'r-ooo-a', taskId: 't-ooo-a', kind: 'git_merge', title: '合并A', actionDigest: 'dig-a', targetBranch: 'main' } },
          { taskId: 't-ooo-b', runId: 'r-ooo-b', conversationId: 'c-ooo-b', conversationTitle: '并发乱序B', state: 'RUNNING', objective: '新卡B：常规只读执行' },
          { taskId: 't-amb', runId: 'r-amb', conversationId: 'c-amb', conversationTitle: '并发歧义', state: 'WAITING_APPROVAL', objective: '并发歧义任务' },
          { taskId: 't-noev', runId: 'r-noev', conversationId: 'c-noev', conversationTitle: '无证据审批', state: 'WAITING_APPROVAL', objective: '无证据合并审批任务' },
          { taskId: 't-exp', runId: 'r-exp', conversationId: 'c-exp', conversationTitle: '过期审批', state: 'WAITING_APPROVAL', objective: '过期审批任务' },
          { taskId: 't-bind', runId: 'r-bind', conversationId: 'c-bind', conversationTitle: '确认绑定', state: 'WAITING_APPROVAL', objective: '确认绑定失效验证任务' },
        ],
      };
      let emitLiveEvent = null;
      let failNextReplay = false;
      let resolvedCalls = [];
      const ctrl = await mod.mount(host, {
        pluginId: 'task-board-ooo-test',
        getContext: () => ({ activeConversationId: 'c-other' }),
        getTaskSnapshot: async ({ scope }) => {
          if (scope === 'conversation') return { conversations: [], tasks: [] };
          return snap;
        },
        getRunDetail: async (rid) => {
          if (rid === 'r-ooo-a') return slowAPromise;
          if (rid === 'r-amb') {
            return {
              runId: 'r-amb',
              deliveryRound: 1,
              tasks: [snap.tasks[2]],
              approvals: [
                { id: 'amb-1', runId: 'r-amb', taskId: 't-amb', kind: 'git_merge', decision: 'pending', actionDigest: 'd1', targetBranch: 'main', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+1' } } },
                { id: 'amb-2', runId: 'r-amb', taskId: 't-amb', kind: 'git_merge', decision: 'pending', actionDigest: 'd2', targetBranch: 'main', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+2' } } },
              ],
              questions: [],
              artifacts: [],
            };
          }
          if (rid === 'r-noev') {
            return {
              runId: 'r-noev',
              deliveryRound: 1,
              tasks: [snap.tasks[3]],
              approvals: [
                { id: 'noev-1', runId: 'r-noev', taskId: 't-noev', kind: 'git_merge', decision: 'pending', actionDigest: 'd-ne', targetBranch: 'main', expiresAt: futureIso, evidence: { hasAny: false } },
              ],
              questions: [],
              artifacts: [],
            };
          }
          if (rid === 'r-exp') {
            return {
              runId: 'r-exp',
              deliveryRound: 1,
              tasks: [snap.tasks[4]],
              approvals: [
                { id: 'exp-1', runId: 'r-exp', taskId: 't-exp', kind: 'git_merge', decision: 'pending', actionDigest: 'd-exp', targetBranch: 'main', expiresAt: pastIso, evidence: { hasAny: true, diff: { content: '+1' } } },
              ],
              questions: [],
              artifacts: [],
            };
          }
          if (rid === 'r-bind') {
            return {
              runId: 'r-bind',
              deliveryRound: 1,
              tasks: [snap.tasks[5]],
              approvals: [
                { id: 'bind-1', runId: 'r-bind', taskId: 't-bind', kind: 'git_merge', decision: 'pending', actionDigest: currentDigest, targetBranch: currentTargetBranch, branch: 'feat/bind', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+1' } } },
              ],
              questions: [],
              artifacts: [],
            };
          }
          return { runId: 'r-ooo-b', deliveryRound: 1, tasks: [snap.tasks[1]], approvals: [], questions: [], artifacts: [] };
        },
        getTaskStatus: async (tid) => snap.tasks.find(t => t.taskId === tid) || null,
        replayRunEvents: async (rid) => {
          if (failNextReplay) {
            failNextReplay = false;
            throw new Error('模拟回放通道中断');
          }
          if (rid === 'r-ooo-a') {
            await slowAPromise;
            return { events: [{ eventId: 'late-a-1', runId: 'r-ooo-a', taskId: 't-ooo-a', seq: 1, type: 'task.created', payload: { objective: 'STALE_A_LEAK' } }], cursor: 1, hasMore: false };
          }
          return { events: [{ eventId: 'fast-b-1', runId: rid, taskId: 't-ooo-b', seq: 1, type: 'task.created', payload: { objective: 'FRESH_B_EVENT' } }], cursor: 1, hasMore: false };
        },
        listWorkHandoffs: async () => [],
        resolveApproval: async (arg) => { resolvedCalls.push(arg); return {}; },
        subscribeTaskEvents: (cb) => { emitLiveEvent = cb; return () => { emitLiveEvent = null; }; },
      });
      host.querySelector('.tb-seg-btn[data-scope="all"]')?.click();
      await new Promise(r => setTimeout(r, 40));

      // (i) Open A (slow), then switch to B (fast), then resolve slow A AFTER B loads
      host.querySelector('.tb-card[data-task-id="t-ooo-a"] [data-action="open-detail"]').click();
      host.querySelector('.tb-card[data-task-id="t-ooo-b"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 50));
      host.querySelector('.tb-drawer-tab[data-tab="logs"]').click();
      await new Promise(r => setTimeout(r, 20));
      resolveSlowA({ runId: 'r-ooo-a', deliveryRound: 1, tasks: [snap.tasks[0]], approvals: [{ ...snap.tasks[0].pendingApproval, expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+a' } } }], questions: [], artifacts: [] });
      await new Promise(r => setTimeout(r, 60));

      // Push live event for B + live event for sibling A (sibling must be ignored!)
      emitLiveEvent?.({ eventId: 'live-sib-ignored', runId: 'r-ooo-b', taskId: 't-ooo-a', seq: 2, type: 'task.control_paused', payload: { reason: 'SIBLING_LIVE_IGNORED' } });
      emitLiveEvent?.({ eventId: 'live-b-2', runId: 'r-ooo-b', taskId: 't-ooo-b', seq: 3, type: 'task.control_followup_delivered', payload: { followupId: 'fu-live', text: 'LIVE_PUSH_DELIVERED' } });
      emitLiveEvent?.({ eventId: 'live-b-2', runId: 'r-ooo-b', taskId: 't-ooo-b', seq: 3, type: 'task.control_followup_delivered', payload: { followupId: 'fu-live', text: 'LIVE_PUSH_DELIVERED' } });
      await new Promise(r => setTimeout(r, 40));

      const afterLiveBody = host.querySelector('.tb-drawer-body')?.textContent || '';
      const afterBTitle = host.querySelector('.tb-drawer-title')?.textContent || '';
      const afterBActions = host.querySelector('.tb-drawer-actions')?.textContent || '';
      const liveMatches = (afterLiveBody.match(/LIVE_PUSH_DELIVERED/g) || []).length;

      // Test replay error -> retry recovery
      failNextReplay = true;
      host.querySelector('[data-action="refresh-drawer-logs"]')?.click();
      await new Promise(r => setTimeout(r, 50));
      const sawReplayError = (host.querySelector('.tb-drawer-body')?.textContent || '').includes('模拟回放通道中断');
      host.querySelector('[data-action="retry-drawer-load"]')?.click();
      await new Promise(r => setTimeout(r, 50));
      const recoveredFromError = !(host.querySelector('.tb-drawer-body')?.textContent || '').includes('模拟回放通道中断');

      // (ii) Concurrent approvals -> blocked ambiguous, ZERO approve button
      host.querySelector('.tb-card[data-task-id="t-amb"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 50));
      const ambBlocked = Boolean(host.querySelector('[data-approval-blocked="ambiguous"]'));
      const ambHasApprove = Boolean(host.querySelector('[data-action="drawer-approve"], [data-action="drawer-confirm-merge"]'));

      // (iii) No-evidence merge approval -> blocked missing_evidence, ZERO approve button
      host.querySelector('.tb-card[data-task-id="t-noev"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 50));
      const noEvBlocked = Boolean(host.querySelector('[data-approval-blocked="missing_evidence"]'));
      const noEvHasApprove = Boolean(host.querySelector('[data-action="drawer-approve"], [data-action="drawer-confirm-merge"]'));

      // (iv) Expired approval -> blocked expired, ZERO approve/reject button
      host.querySelector('.tb-card[data-task-id="t-exp"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 50));
      const expBlocked = Boolean(host.querySelector('[data-approval-blocked="expired"]'));
      const expBtnCount = host.querySelectorAll('.tb-drawer-action-card button').length;

      // (v) Bound 2-step merge confirm: invalidates when actionDigest changes on refresh, and when switching cards
      host.querySelector('.tb-card[data-task-id="t-bind"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 50));
      host.querySelector('[data-action="drawer-approve"]')?.click();
      const armedConfirmText = host.querySelector('[data-action="drawer-confirm-merge"]')?.textContent || '';
      // Change actionDigest and trigger drawer reload -> confirm MUST invalidate!
      currentDigest = 'dig-v2-changed';
      host.querySelector('.tb-drawer-tab[data-tab="logs"]')?.click();
      host.querySelector('[data-action="refresh-drawer-logs"]')?.click();
      await new Promise(r => setTimeout(r, 60));
      const confirmStillArmedAfterDigestChange = Boolean(host.querySelector('[data-action="drawer-confirm-merge"]'));
      // Re-arm on v2, then switch to another card -> confirm MUST invalidate!
      host.querySelector('[data-action="drawer-approve"]')?.click();
      const rearmedV2 = Boolean(host.querySelector('[data-action="drawer-confirm-merge"]'));
      host.querySelector('.tb-card[data-task-id="t-ooo-b"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 50));
      const confirmAfterSwitch = Boolean(host.querySelector('[data-action="drawer-confirm-merge"]'));

      // (vi) Scope switch removing open card closes drawer cleanly
      host.querySelector('.tb-seg-btn[data-scope="conversation"]')?.click();
      await new Promise(r => setTimeout(r, 60));
      const closedOnScopeSwitch = host.querySelector('.tb-drawer').classList.contains('hidden');

      const out = {
        title: afterBTitle,
        actionsText: afterBActions,
        bodyText: afterLiveBody,
        liveMatches,
        leakedSiblingLive: afterLiveBody.includes('SIBLING_LIVE_IGNORED'),
        sawReplayError,
        recoveredFromError,
        ambBlocked,
        ambHasApprove,
        noEvBlocked,
        noEvHasApprove,
        expBlocked,
        expBtnCount,
        armedConfirmText,
        confirmStillArmedAfterDigestChange,
        rearmedV2,
        confirmAfterSwitch,
        resolvedCallCount: resolvedCalls.length,
        closedOnScopeSwitch,
      };
      ctrl.unmount();
      host.remove();
      return out;
    })()`);
    assert.ok(oooResult.title.includes('新卡B'), `Late A must not overwrite B title, got: ${oooResult.title}`);
    assert.equal(oooResult.actionsText.includes('批准合并'), false, 'Late A approval must NOT appear on B');
    assert.equal(oooResult.bodyText.includes('STALE_A_LEAK'), false, 'Late A events must NOT contaminate B timeline');
    assert.equal(oooResult.liveMatches, 1, 'Live event push must append once with deduplication');
    assert.equal(oooResult.leakedSiblingLive, false, 'Sibling live event must NOT enter open task drawer');
    assert.equal(oooResult.sawReplayError, true, 'Replay failure must display explicit error state');
    assert.equal(oooResult.recoveredFromError, true, 'Retry button must recover from replay error');
    assert.equal(oooResult.ambBlocked, true, 'Concurrent pending approvals must show ambiguous block');
    assert.equal(oooResult.ambHasApprove, false, 'Concurrent pending approvals must expose ZERO approve buttons');
    assert.equal(oooResult.noEvBlocked, true, 'No-evidence git_merge approval must be blocked');
    assert.equal(oooResult.noEvHasApprove, false, 'No-evidence git_merge approval must expose ZERO approve buttons');
    assert.equal(oooResult.expBlocked, true, 'Expired approval must be blocked');
    assert.equal(oooResult.expBtnCount, 0, 'Expired approval must expose ZERO action buttons');
    assert.ok(oooResult.armedConfirmText.includes('确认合并到 release/1.0'), `Expected bound target branch confirm, got: ${oooResult.armedConfirmText}`);
    assert.equal(oooResult.confirmStillArmedAfterDigestChange, false, 'Confirm MUST invalidate when actionDigest changes on update');
    assert.equal(oooResult.rearmedV2, true, 'User should be able to re-arm confirmation on updated digest');
    assert.equal(oooResult.confirmAfterSwitch, false, 'Confirm MUST invalidate on card switch');
    assert.equal(oooResult.resolvedCallCount, 0, 'No unintended resolveApproval call should happen');
    assert.equal(oooResult.closedOnScopeSwitch, true, 'Switching scope away from open card must close drawer cleanly');

    // 1d. Dedicated Electron assertions: merge-like 2-step click counts & exact targets, work-card ap.taskId confirm invalidation,
    // taskless approval on task card, hardRedline block +原会话导航, and non-merge visible operationSummary / no blind approval
    const approvalGuardRes = await cdp.eval(`(async () => {
      const mod = await import('../plugins/task-board/view.mjs');
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:-9999px;top:0;width:1200px;height:760px;';
      document.body.appendChild(host);
      const futureIso = new Date(Date.now() + 600_000).toISOString();
      let workApTaskId = 'wt-1';
      const resolveCalls = [];
      const navCalls = [];
      const snap = {
        conversations: [
          { id: 'c-mk', title: '合并类型1', runId: 'r-mk' },
          { id: 'c-eml', title: '合并类型2', runId: 'r-eml' },
          { id: 'c-wk', title: '工作卡确认', runId: 'r-wk' },
          { id: 'c-tl', title: '缺taskId审批', runId: 'r-tl' },
          { id: 'c-hr', title: '硬红线', runId: 'r-hr' },
          { id: 'c-cmd', title: '命令审批', runId: 'r-cmd' },
          { id: 'c-blind', title: '盲批拦截', runId: 'r-blind' },
        ],
        works: [
          {
            workId: 'w-wk',
            latestRunId: 'r-wk',
            conversationId: 'c-wk',
            conversationTitle: '工作卡确认',
            goal: '工作卡合并确认绑定taskId',
            roundCount: 1,
            latestRoundNo: 1,
            isLatestRun: true,
            hasDelivery: true,
            pendingApproval: { id: 'ap-wk', runId: 'r-wk', taskId: 'wt-1', kind: 'git_merge', actionDigest: 'dig-wk', targetBranch: 'release/wk' },
            rounds: [{ roundNo: 1, runId: 'r-wk', status: 'ACTIVE', isLatestRun: true, tasks: [{ taskId: 'wt-1', runId: 'r-wk', state: 'WAITING_APPROVAL', objective: '子任务1' }] }],
          },
        ],
        tasks: [
          { taskId: 't-mk', runId: 'r-mk', conversationId: 'c-mk', conversationTitle: '合并类型1', state: 'WAITING_APPROVAL', objective: 'kind=merge 二次确认' },
          { taskId: 't-eml', runId: 'r-eml', conversationId: 'c-eml', conversationTitle: '合并类型2', state: 'WAITING_APPROVAL', objective: 'evidence.isMergeLike 二次确认' },
          { taskId: 't-tl', runId: 'r-tl', conversationId: 'c-tl', conversationTitle: '缺taskId审批', state: 'WAITING_APPROVAL', objective: '明确任务卡缺taskId拦截', pendingApproval: { id: 'ap-tl', runId: 'r-tl', taskId: null, kind: 'git_merge', actionDigest: 'dig-tl', targetBranch: 'main' } },
          { taskId: 't-hr', runId: 'r-hr', conversationId: 'c-hr', conversationTitle: '硬红线', state: 'WAITING_APPROVAL', objective: '硬红线审批阻断' },
          { taskId: 't-cmd', runId: 'r-cmd', conversationId: 'c-cmd', conversationTitle: '命令审批', state: 'WAITING_APPROVAL', objective: '仅payload.command非合并审批' },
          { taskId: 't-blind', runId: 'r-blind', conversationId: 'c-blind', conversationTitle: '盲批拦截', state: 'WAITING_APPROVAL', objective: '无摘要非合并盲批拦截' },
        ],
      };
      const runs = {
        'r-mk': { runId: 'r-mk', deliveryRound: 1, tasks: [snap.tasks[0]], approvals: [{ id: 'ap-mk', runId: 'r-mk', taskId: 't-mk', kind: 'merge', decision: 'pending', actionDigest: 'dig-mk', targetBranch: 'release/mk', branch: 'feat/mk', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+1' } } }], questions: [], artifacts: [] },
        'r-eml': { runId: 'r-eml', deliveryRound: 1, tasks: [snap.tasks[1]], approvals: [{ id: 'ap-eml', runId: 'r-eml', taskId: 't-eml', kind: 'permission', decision: 'pending', actionDigest: 'dig-eml', targetBranch: 'release/eml', branch: 'feat/eml', expiresAt: futureIso, evidence: { isMergeLike: true, hasAny: true, diff: { content: '+2' } } }], questions: [], artifacts: [] },
        'r-tl': { runId: 'r-tl', deliveryRound: 1, tasks: [snap.tasks[2]], approvals: [{ id: 'ap-tl', runId: 'r-tl', taskId: null, kind: 'git_merge', decision: 'pending', actionDigest: 'dig-tl', targetBranch: 'main', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+3' } } }], questions: [], artifacts: [] },
        'r-hr': { runId: 'r-hr', deliveryRound: 1, tasks: [snap.tasks[3]], approvals: [{ id: 'ap-hr', runId: 'r-hr', taskId: 't-hr', kind: 'git_merge', title: '强制推送保护分支', payload: { hardRedline: true, targetBranch: 'main' }, decision: 'pending', actionDigest: 'dig-hr', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+4' } } }], questions: [], artifacts: [] },
        'r-cmd': { runId: 'r-cmd', deliveryRound: 1, tasks: [snap.tasks[4]], approvals: [{ id: 'ap-cmd', runId: 'r-cmd', taskId: 't-cmd', kind: 'permission', title: '执行迁移命令', payload: { command: 'npm run migrate --key sk-ant-9999888877776666' }, decision: 'pending', actionDigest: 'dig-cmd', expiresAt: futureIso }], questions: [], artifacts: [] },
        'r-blind': { runId: 'r-blind', deliveryRound: 1, tasks: [snap.tasks[5]], approvals: [{ id: 'ap-blind', runId: 'r-blind', taskId: 't-blind', kind: 'permission', title: '未知敏感操作', payload: {}, decision: 'pending', actionDigest: 'dig-blind', expiresAt: futureIso }], questions: [], artifacts: [] },
      };
      const ctrl = await mod.mount(host, {
        pluginId: 'task-board-guard-test',
        getContext: () => ({ activeConversationId: 'c-mk' }),
        getTaskSnapshot: async () => snap,
        getRunDetail: async (rid) => {
          if (rid === 'r-wk') {
            return {
              runId: 'r-wk',
              deliveryRound: 1,
              tasks: [{ taskId: workApTaskId, runId: 'r-wk', state: 'WAITING_APPROVAL' }],
              approvals: [{ id: 'ap-wk', runId: 'r-wk', taskId: workApTaskId, kind: 'git_merge', decision: 'pending', actionDigest: 'dig-wk', targetBranch: 'release/wk', branch: 'feat/wk', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+w' } } }],
              questions: [],
              artifacts: [],
            };
          }
          return runs[rid] || null;
        },
        getTaskStatus: async (tid) => snap.tasks.find(t => t.taskId === tid) || null,
        replayRunEvents: async () => ({ events: [], cursor: 0, hasMore: false }),
        listWorkHandoffs: async () => [],
        resolveApproval: async (arg) => { resolveCalls.push(arg); return {}; },
        navigateToApproval: (arg) => { navCalls.push({ kind: 'approval', ...arg }); },
        navigateToTask: (arg) => { navCalls.push({ kind: 'task', ...arg }); },
        navigateToDelivery: (arg) => { navCalls.push({ kind: 'delivery', ...arg }); },
        subscribeTaskEvents: () => () => {},
      });
      host.querySelector('.tb-seg-btn[data-scope="all"]')?.click();
      await new Promise(r => setTimeout(r, 40));

      // 1) kind='merge' MUST require 2 clicks (never 1-click approve)
      host.querySelector('.tb-card[data-task-id="t-mk"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 40));
      host.querySelector('[data-action="drawer-approve"]')?.click();
      const mkCallsAfterClick1 = resolveCalls.length;
      const mkConfirmText = host.querySelector('[data-action="drawer-confirm-merge"]')?.textContent || '';
      host.querySelector('[data-action="drawer-confirm-merge"]')?.click();
      await new Promise(r => setTimeout(r, 40));
      const mkCallsAfterClick2 = resolveCalls.length;
      const mkResolved = resolveCalls[0] || null;

      // 2) evidence.isMergeLike=true MUST require 2 clicks
      host.querySelector('.tb-card[data-task-id="t-eml"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 40));
      host.querySelector('[data-action="drawer-approve"]')?.click();
      const emlCallsAfterClick1 = resolveCalls.length;
      const emlConfirmText = host.querySelector('[data-action="drawer-confirm-merge"]')?.textContent || '';
      host.querySelector('[data-action="drawer-confirm-merge"]')?.click();
      await new Promise(r => setTimeout(r, 40));
      const emlCallsAfterClick2 = resolveCalls.length;
      const emlResolved = resolveCalls[1] || null;

      // 3) Work card merge confirm invalidates when ap.taskId changes (even with identical approvalId/digest/targetBranch!)
      host.querySelector('.tb-card[data-work-id="w-wk"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 40));
      host.querySelector('[data-action="drawer-approve"]')?.click();
      const wkArmed = Boolean(host.querySelector('[data-action="drawer-confirm-merge"]'));
      workApTaskId = 'wt-2';
      host.querySelector('.tb-drawer-tab[data-tab="logs"]')?.click();
      host.querySelector('[data-action="refresh-drawer-logs"]')?.click();
      await new Promise(r => setTimeout(r, 50));
      const wkStillArmedAfterTaskChange = Boolean(host.querySelector('[data-action="drawer-confirm-merge"]'));
      const wkCallsCount = resolveCalls.length;

      // 4) Explicit task card with taskless approval -> blocked mismatch, ZERO approve buttons
      host.querySelector('.tb-card[data-task-id="t-tl"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 40));
      const tlBlocked = Boolean(host.querySelector('[data-approval-blocked="mismatch"]'));
      const tlHasApprove = Boolean(host.querySelector('[data-action="drawer-approve"], [data-action="drawer-confirm-merge"]'));

      // 5) hardRedline -> blocked hard_redline, ZERO approve buttons, nav button opens original conversation
      host.querySelector('.tb-card[data-task-id="t-hr"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 40));
      const hrBlocked = Boolean(host.querySelector('[data-approval-blocked="hard_redline"]'));
      const hrHasApprove = Boolean(host.querySelector('[data-action="drawer-approve"], [data-action="drawer-confirm-merge"]'));
      host.querySelector('[data-action="drawer-goto-session"]')?.click();
      const hrNavTarget = navCalls[navCalls.length - 1] || null;

      // 6) Non-merge with ONLY payload.command renders redacted summary visibly before 1-click approve
      host.querySelector('.tb-card[data-task-id="t-cmd"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 40));
      const cmdSummaryText = host.querySelector('[data-approval-summary="true"]')?.textContent || '';
      host.querySelector('[data-action="drawer-approve"]')?.click();
      await new Promise(r => setTimeout(r, 40));
      const cmdResolved = resolveCalls[2] || null;

      // 7) Empty non-merge approval -> blocked missing_evidence, ZERO approve buttons (no blind approval)
      host.querySelector('.tb-card[data-task-id="t-blind"] [data-action="open-detail"]').click();
      await new Promise(r => setTimeout(r, 40));
      const blindBlocked = Boolean(host.querySelector('[data-approval-blocked="missing_evidence"]'));
      const blindHasApprove = Boolean(host.querySelector('[data-action="drawer-approve"], [data-action="drawer-confirm-merge"]'));

      ctrl.unmount();
      host.remove();
      return {
        mkCallsAfterClick1,
        mkConfirmText,
        mkCallsAfterClick2,
        mkResolved,
        emlCallsAfterClick1,
        emlConfirmText,
        emlCallsAfterClick2,
        emlResolved,
        wkArmed,
        wkStillArmedAfterTaskChange,
        wkCallsCount,
        tlBlocked,
        tlHasApprove,
        hrBlocked,
        hrHasApprove,
        hrNavTarget,
        cmdSummaryText,
        cmdResolved,
        blindBlocked,
        blindHasApprove,
      };
    })()`);

    assert.equal(approvalGuardRes.mkCallsAfterClick1, 0, 'kind=merge must NOT one-click approve');
    assert.ok(approvalGuardRes.mkConfirmText.includes('确认合并到 release/mk'));
    assert.equal(approvalGuardRes.mkCallsAfterClick2, 1);
    assert.deepEqual(approvalGuardRes.mkResolved, { approvalId: 'ap-mk', decision: 'approved', actionDigest: 'dig-mk' });

    assert.equal(approvalGuardRes.emlCallsAfterClick1, 1, 'evidence.isMergeLike must NOT one-click approve');
    assert.ok(approvalGuardRes.emlConfirmText.includes('确认合并到 release/eml'));
    assert.equal(approvalGuardRes.emlCallsAfterClick2, 2);
    assert.deepEqual(approvalGuardRes.emlResolved, { approvalId: 'ap-eml', decision: 'approved', actionDigest: 'dig-eml' });

    assert.equal(approvalGuardRes.wkArmed, true);
    assert.equal(approvalGuardRes.wkStillArmedAfterTaskChange, false, 'Work card merge confirm MUST invalidate when ap.taskId changes');
    assert.equal(approvalGuardRes.wkCallsCount, 2);

    assert.equal(approvalGuardRes.tlBlocked, true, 'Explicit task card must block taskless approval');
    assert.equal(approvalGuardRes.tlHasApprove, false);

    assert.equal(approvalGuardRes.hrBlocked, true, 'hardRedline must block drawer direct approval');
    assert.equal(approvalGuardRes.hrHasApprove, false);
    assert.equal(approvalGuardRes.hrNavTarget?.conversationId, 'c-hr', 'hardRedline guide button must navigate to original conversation');
    assert.equal(approvalGuardRes.hrNavTarget?.runId, 'r-hr', 'hardRedline guide button must carry exact runId');
    assert.equal(approvalGuardRes.hrNavTarget?.taskId, 't-hr', 'hardRedline guide button must carry exact taskId');

    assert.ok(approvalGuardRes.cmdSummaryText.includes('命令：npm run migrate --key [REDACTED]'), `Expected visible redacted command summary, got: ${approvalGuardRes.cmdSummaryText}`);
    assert.equal(approvalGuardRes.cmdSummaryText.includes('sk-ant-9999888877776666'), false, 'Command secret must be redacted in drawer UI');
    assert.deepEqual(approvalGuardRes.cmdResolved, { approvalId: 'ap-cmd', decision: 'approved', actionDigest: 'dig-cmd' });

    assert.equal(approvalGuardRes.blindBlocked, true, 'Non-merge approval with no visible summary must block blind approval');
    assert.equal(approvalGuardRes.blindHasApprove, false);

    // === Check 2: Same-target refresh preserves rework draft + focus ===
    await cdp.eval(`(() => {
      const btn = [...document.querySelectorAll('.tb-drawer-actions button')].find(b => b.textContent.includes('退回修改'));
      btn?.click();
      return Boolean(btn);
    })()`);
    await waitForEval(cdp, `Boolean(document.querySelector('.tb-da-textarea[data-drawer-field="rework"]'))`, { label: 'rework textarea opened' });
    await cdp.eval(`(() => {
      const ta = document.querySelector('.tb-da-textarea[data-drawer-field="rework"]');
      ta.focus();
      ta.value = '保留的返工草稿内容';
      ta.setSelectionRange(9, 9);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      // Trigger a board refresh on same target
      document.querySelector('.tb-controls button[title*="刷新"]')?.click();
      return true;
    })()`);
    await new Promise(r => setTimeout(r, 250));
    const draftPreserved = await cdp.eval(`(() => {
      const ta = document.querySelector('.tb-da-textarea[data-drawer-field="rework"]');
      return {
        value: ta?.value || '',
        focused: document.activeElement === ta,
      };
    })()`);
    assert.equal(draftPreserved.value, '保留的返工草稿内容', 'Same-target refresh must preserve rework draft');
    assert.equal(draftPreserved.focused, true, 'Same-target refresh must preserve textarea focus');

    // === Check 3: Evidence tab honest merge status (commitSha without merge approval MUST NOT say 已合并) ===
    await cdp.eval(`document.querySelector('.tb-drawer-tab[data-tab="evidence"]').click()`);
    await waitForEval(cdp, `Boolean(document.querySelector('.tb-evidence-merge-card'))`, { label: 'evidence merge card' });
    const evidenceState = await cdp.eval(`(() => {
      const card = document.querySelector('.tb-evidence-merge-card');
      const warn = document.querySelector('.tb-drawer-missing-ev');
      return {
        mergedAttr: card?.dataset?.merged,
        mergeText: card?.textContent || '',
        missingWarn: warn?.textContent || '',
      };
    })()`);
    assert.equal(evidenceState.mergedAttr, 'false', 'commitSha without merge approval must NOT mark merged=true');
    assert.ok(evidenceState.mergeText.includes('未合并'), `Expected 未合并 label, got: ${evidenceState.mergeText}`);
    assert.ok(evidenceState.missingWarn.includes('证据缺口'), 'Missing diff/test evidence warning must appear on Evidence tab');

    // Screenshot 1440 dark Evidence tab
    await cdp.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
    await new Promise(r => setTimeout(r, 120));
    const overflow1440 = await cdp.eval(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 2`);
    assert.equal(overflow1440, true, '1440 dark must have zero horizontal overflow');
    if (screenshotDir) await capturePng(cdp, path.join(screenshotDir, 'activity-1440-evidence-dark.png'));

    // === Check 4: Task A (>120 events, isolation, redaction, tool aggregation, reply summary, receipts, retry divider, detached scroll + 回到底部) ===
    await cdp.eval(`document.documentElement.setAttribute('data-theme', 'light')`);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`document.querySelector('.tb-card[data-task-id="${taskAId}"] [data-action="open-detail"]').click()`);
    await cdp.eval(`document.querySelector('.tb-drawer-tab[data-tab="overview"]').click()`);
    await waitForEval(cdp, `(() => {
      const brief = document.querySelector('.tb-drawer-brief');
      return Boolean(brief && brief.textContent.includes('谁在等什么') && brief.textContent.includes('执行到哪一轮') && brief.textContent.includes('凭什么交付'));
    })()`, { label: 'Task A overview brief loaded' });

    if (screenshotDir) await capturePng(cdp, path.join(screenshotDir, 'activity-1280-overview-light.png'));

    // Switch to Collaboration Timeline tab ([data-tab="logs"]) in dark mode
    await cdp.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
    await cdp.eval(`document.querySelector('.tb-drawer-tab[data-tab="logs"]').click()`);
    await waitForEval(cdp, `(() => {
      const txt = document.querySelector('.tb-drawer-body')?.textContent || '';
      return txt.includes('MARKER_EVENT_PAST_120');
    })()`, { label: 'Task A timeline loaded past 120 events' });
    await new Promise(r => setTimeout(r, 180));

    const timelineAudit = await cdp.eval(`(() => {
      const body = document.querySelector('.tb-drawer-body');
      const txt = body?.textContent || '';
      const toolGroups = body.querySelectorAll('.tb-timeline-row[data-timeline-kind="tool_group"]').length;
      const replySummaries = body.querySelectorAll('.tb-timeline-row[data-timeline-kind="reply_summary"]').length;
      const dividers = body.querySelectorAll('.tb-tl-divider').length;
      const deliveredFu = body.querySelectorAll('.tb-timeline-row[data-receipt-status="delivered"]').length;
      const unconfirmedFu = body.querySelectorAll('.tb-timeline-row[data-receipt-status="unconfirmed"]').length;
      return {
        hasPast120: txt.includes('MARKER_EVENT_PAST_120'),
        leakedSiblingB: txt.includes('SIBLING_TASK_B_LEAK_MARKER'),
        leakedThought: txt.includes('HIDDEN_THOUGHT_MUST_NOT_LEAK'),
        leakedSecret: txt.includes('sk-ant-secret1234567890abcd') || txt.includes('/Users/alice'),
        hasRedacted: txt.includes('[REDACTED]'),
        hasQuestion: txt.includes('是否保留旧兼容参数'),
        hasPause: txt.includes('任务已暂停'),
        toolGroups,
        replySummaries,
        dividers,
        deliveredFu,
        unconfirmedFu,
      };
    })()`);
    assert.equal(timelineAudit.hasPast120, true, 'Drawer must load past old 120-event cap');
    assert.equal(timelineAudit.leakedSiblingB, false, 'Parallel sibling Task B events must NEVER leak into Task A');
    assert.equal(timelineAudit.leakedThought, false, 'Hidden thought.delta must NEVER leak');
    assert.equal(timelineAudit.leakedSecret, false, 'Secrets and user home paths must be redacted');
    assert.equal(timelineAudit.hasRedacted, true, 'Redacted marker must replace secret');
    assert.equal(timelineAudit.hasQuestion, true, 'Task Q&A must appear in timeline');
    assert.equal(timelineAudit.hasPause, true, 'Pause milestone must appear in timeline');
    assert.ok(timelineAudit.toolGroups >= 2, 'Consecutive tool calls must aggregate into tool groups');
    assert.equal(timelineAudit.replySummaries, 1, 'Contiguous message.delta must collapse into 1 expandable reply summary');
    assert.ok(timelineAudit.dividers >= 1, 'Retry attempt divider must render');
    assert.equal(timelineAudit.deliveredFu, 1, 'Delivered follow-up receipt must render');
    assert.equal(timelineAudit.unconfirmedFu, 1, 'Unconfirmed follow-up receipt must render distinctly');

    if (screenshotDir) await capturePng(cdp, path.join(screenshotDir, 'activity-1280-timeline-dark.png'));

    // Detached scroll check + Jump to bottom button
    await cdp.eval(`(() => {
      const body = document.querySelector('.tb-drawer-body');
      body.scrollTop = 10;
      body.dispatchEvent(new Event('scroll'));
      return body.scrollTop;
    })()`);
    await new Promise(r => setTimeout(r, 80));
    const scrollBtnVisible = await cdp.eval(`(() => {
      const body = document.querySelector('.tb-drawer-body');
      const foot = document.querySelector('.tb-drawer-scroll-foot');
      const scrollable = body.scrollHeight > body.clientHeight + 40;
      return { scrollable, hidden: foot.classList.contains('hidden'), scrollTop: body.scrollTop };
    })()`);
    if (scrollBtnVisible.scrollable) {
      assert.equal(scrollBtnVisible.hidden, false, 'Scrolling up in long timeline must reveal 回到底部 button');
      await cdp.eval(`document.querySelector('.tb-drawer-jump-bottom').click()`);
      await new Promise(r => setTimeout(r, 60));
      const jumped = await cdp.eval(`(() => {
        const body = document.querySelector('.tb-drawer-body');
        const foot = document.querySelector('.tb-drawer-scroll-foot');
        return { nearBottom: (body.scrollHeight - body.scrollTop - body.clientHeight) <= 28, hidden: foot.classList.contains('hidden') };
      })()`);
      assert.equal(jumped.nearBottom, true, 'Clicking 回到底部 must scroll to bottom');
      assert.equal(jumped.hidden, true, '回到底部 button should hide once at bottom');
    }

    // === Check 5: >800 events honest truncation + bounded incremental load-more (zero duplicates) ===
    await cdp.eval(`document.querySelector('.tb-card[data-task-id="${taskLongId}"] [data-action="open-detail"]').click()`);
    await cdp.eval(`document.querySelector('.tb-drawer-tab[data-tab="logs"]').click()`);
    await waitForEval(cdp, `Boolean(document.querySelector('.tb-drawer-trunc-banner[data-truncated="true"]'))`, { label: 'truncation banner for >800 events' });
    const beforeLoadMore = await cdp.eval(`(() => {
      const txt = document.querySelector('.tb-drawer-body')?.textContent || '';
      return {
        hasTruncBanner: Boolean(document.querySelector('.tb-drawer-trunc-banner[data-truncated="true"]')),
        hasTail860: txt.includes('MARKER_EVENT_TAIL_860'),
      };
    })()`);
    assert.equal(beforeLoadMore.hasTruncBanner, true, 'Must show honest truncation banner when >800 events');
    assert.equal(beforeLoadMore.hasTail860, false, 'Tail event 860 should wait for explicit load-more');

    await cdp.eval(`document.querySelector('[data-action="load-more-events"]').click()`);
    await waitForEval(cdp, `(document.querySelector('.tb-drawer-body')?.textContent || '').includes('MARKER_EVENT_TAIL_860')`, { label: 'tail event 860 loaded after clicking load-more' });
    const afterLoadMore = await cdp.eval(`(() => {
      const body = document.querySelector('.tb-drawer-body');
      const matches = (body.textContent.match(/MARKER_EVENT_TAIL_860/g) || []).length;
      return {
        hasTruncBanner: Boolean(body.querySelector('.tb-drawer-trunc-banner[data-truncated="true"]')),
        tailMatches: matches,
      };
    })()`);
    assert.equal(afterLoadMore.hasTruncBanner, false, 'Truncation banner must clear once all pages are loaded');
    assert.equal(afterLoadMore.tailMatches, 1, 'Tail event must appear exactly once with zero duplicates');

    // === Check 5.5: Historical run drawer is strictly read-only (hides all mutation buttons) ===
    await cdp.eval(`document.querySelector('.tb-card[data-task-id="${taskHistOldId}"] [data-action="open-detail"]').click()`);
    await waitForEval(cdp, `document.querySelector('.tb-drawer')?.dataset?.historical === 'true'`, { label: 'historical drawer opened in read-only mode' });
    const histAudit = await cdp.eval(`(() => {
      const drawer = document.querySelector('.tb-drawer');
      const histPill = drawer.querySelector('.tb-drawer-hist-pill');
      const roBar = drawer.querySelector('.tb-drawer-readonly-bar');
      const mutationBtns = [...drawer.querySelectorAll('.tb-drawer-actions button')];
      return {
        pillVisible: Boolean(histPill && !histPill.classList.contains('hidden')),
        roBarText: roBar?.textContent || '',
        mutationBtnCount: mutationBtns.length,
      };
    })()`);
    assert.equal(histAudit.pillVisible, true, 'Historical drawer must show 历史只读 badge');
    assert.ok(histAudit.roBarText.includes('历史轮次只读'), 'Historical drawer must show read-only notice');
    assert.equal(histAudit.mutationBtnCount, 0, 'Historical drawer must expose ZERO mutation buttons');

    // === Check 6: Responsive 1100 split & 920 light screenshots + Esc focus restoration ===
    await cdp.eval(`document.documentElement.setAttribute('data-theme', 'light')`);
    await cdp.eval(`document.querySelector('.tb-card[data-task-id="${taskAId}"] [data-action="open-detail"]').click()`);
    await cdp.eval(`document.querySelector('.tb-drawer-tab[data-tab="overview"]').click()`);
    await waitForEval(cdp, `(document.querySelector('.tb-drawer-title')?.textContent || '').includes('任务A')`, { label: 'Task A reopened for responsive checks' });

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 820, deviceScaleFactor: 2, mobile: false });
    await new Promise(r => setTimeout(r, 120));
    const overflow1100 = await cdp.eval(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 2`);
    assert.equal(overflow1100, true, '1100 split light must have zero horizontal overflow');
    if (screenshotDir) await capturePng(cdp, path.join(screenshotDir, 'activity-1100-split-light.png'));

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 920, height: 760, deviceScaleFactor: 2, mobile: false });
    await new Promise(r => setTimeout(r, 120));
    const overflow920 = await cdp.eval(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 2`);
    assert.equal(overflow920, true, '920 light must have zero horizontal overflow');
    if (screenshotDir) await capturePng(cdp, path.join(screenshotDir, 'activity-920-light.png'));

    // Esc closes drawer and restores focus to Task A card trigger
    await cdp.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await waitForEval(cdp, `document.querySelector('.tb-drawer').classList.contains('hidden')`, { label: 'drawer closed by Esc' });
    const focusRestored = await cdp.eval(`(() => {
      const card = document.querySelector('.tb-card[data-task-id="${taskAId}"]');
      return Boolean(card && card.contains(document.activeElement));
    })()`);
    assert.equal(focusRestored, true, 'Esc must restore keyboard focus to the original card trigger');
    assert.deepEqual(rendererExceptions, [], `Renderer exceptions detected: ${rendererExceptions.join('; ')}`);
  } finally {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
    await stopElectronChild(child);
    await removeTempDir(runTmpDir);
  }
});
