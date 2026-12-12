import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyWorkingTreeHunk,
  buildSingleHunkPatch,
  getWorkingTreeFileDiff,
  listProjectWorktrees,
  removeProjectWorktree,
} from '../runtime/workspace.mjs';
import { TaskStore } from '../runtime/task-store.mjs';
import { registerConversationsIpc } from '../runtime/ipc/conversations-ipc.mjs';
import { registerProvidersIpc } from '../runtime/ipc/providers-ipc.mjs';

test('buildSingleHunkPatch and applyWorkingTreeHunk support partial hunk stage/unstage/discard', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'orca-hunk-test-'));
  try {
    const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'hunk@example.com']);
    git(['config', 'user.name', 'Hunk Tester']);

    const lines = Array.from({ length: 24 }, (_, idx) => `const line${idx + 1} = ${idx + 1};`);
    await writeFile(path.join(dir, 'sample.js'), lines.join('\n') + '\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'init sample']);

    // Modify line 1 and line 24 -> 2 distinct hunks
    const updated = [...lines];
    updated[0] = 'const line1 = 100;';
    updated[23] = 'const line24 = 240;';
    await writeFile(path.join(dir, 'sample.js'), updated.join('\n') + '\n', 'utf8');

    const fullUnstaged = await getWorkingTreeFileDiff(dir, 'sample.js', { scope: 'unstaged' });
    const p0 = buildSingleHunkPatch(fullUnstaged.diff, 0);
    assert.match(p0, /\+const line1 = 100;/);
    assert.ok(!p0.includes('line24 = 240'));
    assert.throws(() => buildSingleHunkPatch(fullUnstaged.diff, 2), /INVALID_HUNK_INDEX/);

    // Stage only hunk 0 -> staged has line1, unstaged keeps line24
    const stagedRes = await applyWorkingTreeHunk(dir, {
      filePath: 'sample.js',
      scope: 'unstaged',
      hunkIndex: 0,
      action: 'stage',
    });
    assert.equal(stagedRes.ok, true);
    assert.match(stagedRes.diff, /\+const line24 = 240;/);
    assert.ok(!stagedRes.diff.includes('line1 = 100'));

    const stagedView = await getWorkingTreeFileDiff(dir, 'sample.js', { scope: 'staged' });
    assert.match(stagedView.diff, /\+const line1 = 100;/);

    // Unstage hunk 0 -> back to both hunks unstaged
    const unstagedRes = await applyWorkingTreeHunk(dir, {
      filePath: 'sample.js',
      scope: 'staged',
      hunkIndex: 0,
      action: 'unstage',
    });
    assert.equal(unstagedRes.diff.trim(), '');
    const afterUnstage = await getWorkingTreeFileDiff(dir, 'sample.js', { scope: 'unstaged' });
    assert.match(afterUnstage.diff, /\+const line1 = 100;/);
    assert.match(afterUnstage.diff, /\+const line24 = 240;/);

    // Discard only hunk 0 -> line1 reverted while line24 stays modified
    await applyWorkingTreeHunk(dir, {
      filePath: 'sample.js',
      scope: 'unstaged',
      hunkIndex: 0,
      action: 'discard',
    });
    const diskText = await readFile(path.join(dir, 'sample.js'), 'utf8');
    assert.ok(diskText.includes('const line1 = 1;'));
    assert.ok(diskText.includes('const line24 = 240;'));

    // Guard path escape & untracked files
    await assert.rejects(
      () => applyWorkingTreeHunk(dir, { filePath: '../escape.js', hunkIndex: 0, action: 'stage' }),
    );
    await writeFile(path.join(dir, 'brandnew.txt'), 'hello\n', 'utf8');
    await assert.rejects(
      () => applyWorkingTreeHunk(dir, { filePath: 'brandnew.txt', hunkIndex: 0, action: 'stage' }),
      /未跟踪/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('listProjectWorktrees and removeProjectWorktree inspect dirty counts and block main removal', async () => {
  const repoDir = await mkdtemp(path.join(tmpdir(), 'orca-wt-main-'));
  const wtBase = await mkdtemp(path.join(tmpdir(), 'orca-wt-sec-'));
  const secPath = path.join(wtBase, 'sec-wt');
  try {
    const git = args => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'wt@example.com']);
    git(['config', 'user.name', 'WT Tester']);
    await writeFile(path.join(repoDir, 'README.md'), 'root\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    git(['worktree', 'add', '-b', 'sa/demo-branch', secPath]);
    await writeFile(path.join(secPath, 'dirty.txt'), 'uncommitted\n', 'utf8');

    const listing = await listProjectWorktrees(repoDir);
    assert.equal(listing.isGit, true);
    assert.equal(listing.worktrees.length, 2);
    const mainWt = listing.worktrees.find(w => w.isMain);
    const secWt = listing.worktrees.find(w => !w.isMain);
    assert.ok(mainWt);
    assert.ok(secWt);
    assert.equal(secWt.branch, 'sa/demo-branch');
    assert.equal(secWt.isOrcaManaged, true);
    assert.equal(secWt.dirtyCount, 1);

    await assert.rejects(() => removeProjectWorktree(repoDir, mainWt.path), /不可移除主工作区/);

    const afterRemove = await removeProjectWorktree(repoDir, secWt.path);
    assert.equal(afterRemove.ok, true);
    assert.equal(afterRemove.worktrees.length, 1);
    assert.equal(existsSync(secPath), false);
  } finally {
    await rm(wtBase, { recursive: true, force: true });
    await rm(repoDir, { recursive: true, force: true });
  }
});

test('TaskStore.compactConversation summarizes older turns cleanly and protects short threads', () => {
  const store = new TaskStore(':memory:');
  try {
    const convId = 'conv-compact-test';
    store.upsertConversation({ id: convId, title: 'Compact Test', projectRoot: '/tmp/orca-compact' });
    assert.throws(() => store.compactConversation(convId, { keepRecent: 2 }), /无需压缩/);

    const secret = 'sk-proj-secret1234567890abcdef123456';
    store.addMessage({ conversationId: convId, role: 'user', content: `请检查 @ui/app.js#L10-L20 和密钥 ${secret}` });
    store.addMessage({ conversationId: convId, role: 'assistant', content: '已完成对 `ui/app.js` 第 10-20 行的排查。' });
    store.addMessage({ conversationId: convId, role: 'user', content: '再把 Diff Hunk 补全一下' });
    const recentUser = store.addMessage({ conversationId: convId, role: 'user', content: '最后运行所有单元测试' });
    const recentAsst = store.addMessage({ conversationId: convId, role: 'assistant', content: '全部 170 项测试均已通过。' });

    const res = store.compactConversation(convId, { keepRecent: 2, customNote: '聚焦 Hunk 阶段' });
    assert.equal(res.ok, true);
    assert.equal(res.compactedCount, 3);
    assert.equal(res.keptCount, 2);
    assert.equal(res.messages.length, 3);
    assert.equal(res.messages[0].metadata.compacted, true);
    assert.equal(res.messages[0].metadata.compactedCount, 3);
    assert.match(res.messages[0].content, /聚焦说明：聚焦 Hunk 阶段/);
    assert.match(res.messages[0].content, /ui\/app\.js/);
    assert.ok(!res.messages[0].content.includes(secret));
    assert.equal(res.messages[1].id, recentUser.id);
    assert.equal(res.messages[2].id, recentAsst.id);
  } finally {
    store.db.close();
  }
});

test('registerConversationsIpc and registerProvidersIpc register expected channels cleanly', async () => {
  const store = new TaskStore(':memory:');
  try {
    const handlers = new Map();
    const handle = (ch, fn) => {
      assert.equal(handlers.has(ch), false, `Duplicate IPC channel: ${ch}`);
      handlers.set(ch, fn);
    };

    registerConversationsIpc({
      handle,
      store,
      evictWarmAcpSession: () => {},
      stopAndDeleteConversation: id => ({ deleted: true, id }),
      canonicalDir: p => p,
      activeDirectConversations: new Set(),
      turnQueue: { getExecutionState: () => null },
      cancelRun: id => ({ cancelled: id }),
    });

    registerProvidersIpc({
      handle,
      listAgents: async () => [],
      scheduleAntigravityLabelSync: () => {},
      publicAgentSummary: a => a,
      probe: async id => ({ id }),
      defaultProviderRegistry: {
        listBuiltInCatalog: async () => [],
        addBuiltInInstance: async id => ({ id }),
        addDriverInstance: async s => s,
        getInstance: async () => null,
        deleteCustomInstance: async () => ({ ok: true }),
      },
      antigravityAuthManager: { listFlows: () => [], submitCode: () => {}, cancelLogin: () => {} },
      antigravityInstaller: { cancel: () => {}, getState: () => ({ phase: 'idle' }) },
      resolveManagedAntigravityBinary: () => null,
      findBinaryInPath: async () => null,
      buildAgentLoginSpec: () => null,
      signOutAgentProfile: async () => {},
      shutdownAllWarmAcpSessions: () => {},
      emitRuntimeEvent: () => {},
      shell: { openExternal: async () => {} },
    });

    const expected = [
      'conversations:set_modes', 'conversations:rename', 'conversations:delete',
      'conversations:rollback', 'conversations:fork', 'conversations:compact',
      'runs:history', 'runs:get', 'runs:cancel',
      'agents:list', 'agents:probe', 'providers:builtin_catalog',
      'providers:add_builtin', 'providers:add_driver_instance', 'providers:auth_start',
      'providers:auth_submit', 'providers:auth_cancel', 'providers:auth_status',
      'providers:open_url', 'providers:install_cli', 'providers:install_cli_cancel',
      'providers:install_cli_status', 'providers:login', 'providers:logout',
      'providers:save_custom', 'providers:delete_custom', 'providers:set_enabled',
      'providers:set_model', 'providers:set_config',
    ];
    for (const ch of expected) {
      assert.ok(handlers.has(ch), `Missing IPC handler: ${ch}`);
    }
    assert.equal(handlers.size, expected.length);

    // Verify runs:history and runs:get expose workflowRunning accurately
    let runningFlag = true;
    const ipc2 = new Map();
    registerConversationsIpc({
      handle: (ch, fn) => ipc2.set(ch, fn),
      store,
      evictWarmAcpSession: () => {},
      stopAndDeleteConversation: id => ({ deleted: true, id }),
      canonicalDir: p => p,
      activeDirectConversations: new Set(),
      turnQueue: { getExecutionState: cid => ({ conversationId: cid, isBusy: runningFlag, workflowRunning: runningFlag }) },
      cancelRun: id => ({ cancelled: id }),
      isWorkflowRunning: () => runningFlag,
    });
    const convId = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, convId, 'IPC workflowRunning test', ['codex']);
    const [t] = store.record(
      'IPC workflowRunning test',
      [{ id: 't1', agentId: 'codex', roleName: '后端', kind: 'execute', mode: 'workspace-write', objective: 'x', acceptance: 'y', dependsOn: [] }],
      reqId,
      { conversation: convId },
    );
    const runDetail = ipc2.get('runs:get')(t.runId);
    assert.equal(runDetail.workflowRunning, true);
    assert.equal(runDetail.execution.workflowRunning, true);
    const histRec = ipc2.get('runs:history')().find(r => r.id === convId);
    assert.equal(histRec.workflowRunning, true);
    runningFlag = false;
    assert.equal(ipc2.get('runs:get')(t.runId).workflowRunning, false);
  } finally {
    store.db.close();
  }
});

test('OrcaWorkLog.groupWorkLogEntries collapses consecutive settled read probes', () => {
  const workLogPath = fileURLToPath(new URL('../ui/work-log.js', import.meta.url));
  const sandbox = { globalThis: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(workLogPath, 'utf8'), sandbox, { filename: 'ui/work-log.js' });
  const api = sandbox.OrcaWorkLog;

  const entries = api.buildWorkLogEntries([
    { kind: 'tool', phase: 'started', toolCallId: 'r1', toolName: 'read foo.js', toolKind: 'read', ts: 1000 },
    { kind: 'tool', phase: 'finished', toolCallId: 'r1', toolName: 'read foo.js', toolKind: 'read', locations: ['foo.js'], ts: 1200 },
    { kind: 'tool', phase: 'started', toolCallId: 'r2', toolName: 'search bar', toolKind: 'search', ts: 1300 },
    { kind: 'tool', phase: 'finished', toolCallId: 'r2', toolName: 'search bar', toolKind: 'search', locations: ['bar.js'], ts: 1600 },
    { kind: 'tool', phase: 'started', toolCallId: 'e1', toolName: 'edit bar.js', toolKind: 'edit', locations: ['bar.js'], ts: 2000 },
    { kind: 'tool', phase: 'finished', toolCallId: 'e1', toolName: 'edit bar.js', toolKind: 'edit', locations: ['bar.js'], ts: 2500 },
    { kind: 'tool', phase: 'started', toolCallId: 'r3', toolName: 'read baz.js', toolKind: 'read', ts: 3000 },
    { kind: 'tool', phase: 'finished', toolCallId: 'r3', toolName: 'read baz.js', toolKind: 'read', ts: 3100 },
  ]);

  const grouped = api.groupWorkLogEntries(entries);
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0].kind, 'read_group');
  assert.equal(grouped[0].count, 2);
  assert.deepEqual(Array.from(grouped[0].files), ['foo.js', 'bar.js']);
  assert.equal(grouped[1].kind, 'edit');
  assert.equal(grouped[2].kind, 'read');
});
