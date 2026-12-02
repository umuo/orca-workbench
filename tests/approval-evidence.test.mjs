import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import { resolveApprovalEvidence } from '../runtime/approval-evidence.mjs';
import { formatUserError } from '../runtime/errors.mjs';
import {
  BUILT_IN_DRIVERS,
  findBinaryInPath,
  getDriverByKind,
  parseMacScutilProxy,
  resetPathDiscoveryCache,
} from '../runtime/providers/drivers.mjs';

test('Approval evidence strictly isolates same workspace advancing from old commit to new commit', () => {
  const store = new TaskStore(':memory:');
  try {
    const convId = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, convId, 'Workspace commit advance test', ['codex']);
    const [execTask] = store.record(
      'Workspace commit advance test',
      [{ id: 'exec-1', agentId: 'codex', roleId: 'backend', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: 'impl', acceptance: 'done', dependsOn: [] }],
      reqId,
      { conversation: convId },
    );
    const runId = execTask.runId;
    const commit1 = '1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa';
    const commit2 = '2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb';
    const commit3 = '3333cccc3333cccc3333cccc3333cccc3333cccc';

    const ws = store.recordWorkspace({
      runId,
      taskId: execTask.taskId,
      projectRoot: '/tmp/proj',
      rootPath: '/tmp/proj/.wt-adv',
      branch: 'feat/advance',
      baseCommit: '0000000000000000000000000000000000000000',
      headCommit: commit1,
      status: 'INTEGRATED',
      diffSummary: 'DIFF_SUMMARY_V1',
    });

    const art1 = store.recordArtifact({
      runId,
      taskId: execTask.taskId,
      kind: 'integration_diff',
      content: 'diff --git a/v1.js b/v1.js\n+DIFF_COMMIT_1',
      metadata: {
        workspaceId: ws.id,
        integrationBranch: 'feat/advance',
        branch: 'feat/advance',
        headCommit: commit1,
        diffSummary: 'DIFF_SUMMARY_V1',
        changedFiles: ['v1.js'],
      },
    });
    store.recordArtifact({
      runId,
      taskId: execTask.taskId,
      kind: 'test_output',
      content: 'TEST_COMMIT_1_OK',
      metadata: {
        workspaceId: ws.id,
        branch: 'feat/advance',
        headCommit: commit1,
        ok: true,
        command: 'npm test',
      },
    });
    const rev1 = store.addTaskToRun(runId, {
      id: 'review-1',
      agentId: 'codex',
      agent: 'Reviewer 1',
      roleId: 'reviewer',
      roleName: '审查官V1',
      kind: 'review',
      mode: 'read-only',
      objective: 'Review v1',
      acceptance: 'ok',
      dependsOn: [],
      artifactIds: [art1.id],
      integrationWorkspaceId: ws.id,
      integrationBranch: 'feat/advance',
      integrationHeadCommit: commit1,
      integrationArtifactId: art1.id,
    });
    store.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', result=? WHERE id=?`).run('REVIEW_COMMIT_1_PASSED', rev1.taskId);

    // Same workspace advances to commit2!
    store.updateWorkspace(ws.id, { headCommit: commit2, diffSummary: 'DIFF_SUMMARY_V2' });
    const art2 = store.recordArtifact({
      runId,
      taskId: execTask.taskId,
      kind: 'integration_diff',
      content: 'diff --git a/v2.js b/v2.js\n+DIFF_COMMIT_2',
      metadata: {
        workspaceId: ws.id,
        integrationBranch: 'feat/advance',
        branch: 'feat/advance',
        headCommit: commit2,
        diffSummary: 'DIFF_SUMMARY_V2',
        changedFiles: ['v2.js'],
      },
    });
    store.recordArtifact({
      runId,
      taskId: execTask.taskId,
      kind: 'test_output',
      content: 'TEST_COMMIT_2_FAIL',
      metadata: {
        workspaceId: ws.id,
        branch: 'feat/advance',
        headCommit: commit2,
        ok: false,
        command: 'npm test -- v2',
      },
    });
    const rev2 = store.addTaskToRun(runId, {
      id: 'review-2',
      agentId: 'codex',
      agent: 'Reviewer 2',
      roleId: 'reviewer',
      roleName: '审查官V2',
      kind: 'review',
      mode: 'read-only',
      objective: 'Review v2',
      acceptance: 'ok',
      dependsOn: [],
      artifactIds: [art2.id],
      integrationWorkspaceId: ws.id,
      integrationBranch: 'feat/advance',
      integrationHeadCommit: commit2,
      integrationArtifactId: art2.id,
    });
    store.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='failed', result=? WHERE id=?`).run('REVIEW_COMMIT_2_FAILED', rev2.taskId);

    const ap1 = store.createApproval({
      runId,
      taskId: execTask.taskId,
      kind: 'git_merge',
      title: 'Merge V1',
      description: 'v1',
      payload: { targetBranch: 'main', integrationBranch: 'feat/advance', expectedHeadCommit: commit1, workspaceId: ws.id },
    });
    const ap2 = store.createApproval({
      runId,
      taskId: execTask.taskId,
      kind: 'git_merge',
      title: 'Merge V2',
      description: 'v2',
      payload: { targetBranch: 'main', integrationBranch: 'feat/advance', expectedHeadCommit: commit2, workspaceId: ws.id },
    });
    const ap3 = store.createApproval({
      runId,
      taskId: execTask.taskId,
      kind: 'git_merge',
      title: 'Merge V3 (no evidence yet)',
      description: 'v3',
      payload: { targetBranch: 'main', integrationBranch: 'feat/advance', expectedHeadCommit: commit3, workspaceId: ws.id },
    });

    const run = store.getRun(runId);
    const e1 = run.approvals.find(a => a.id === ap1.id).evidence;
    const e2 = run.approvals.find(a => a.id === ap2.id).evidence;
    const e3 = run.approvals.find(a => a.id === ap3.id).evidence;

    assert.equal(e1.diff.artifactId, art1.id);
    assert.match(e1.diff.content, /DIFF_COMMIT_1/);
    assert.equal(e1.diff.summary, 'DIFF_SUMMARY_V1');
    assert.equal(e1.test.ok, true);
    assert.match(e1.test.output, /TEST_COMMIT_1_OK/);
    assert.equal(e1.review.result, 'REVIEW_COMMIT_1_PASSED');
    assert.doesNotMatch(e1.diff.content + e1.test.output + e1.review.result, /COMMIT_2/);

    assert.equal(e2.diff.artifactId, art2.id);
    assert.match(e2.diff.content, /DIFF_COMMIT_2/);
    assert.equal(e2.test.ok, false);
    assert.match(e2.test.output, /TEST_COMMIT_2_FAIL/);
    assert.equal(e2.review.result, 'REVIEW_COMMIT_2_FAILED');

    assert.equal(e3.diff, null, 'Unmatched commit3 must not inherit V2 workspace diffSummary');
    assert.equal(e3.test, null);
    assert.equal(e3.review, null);
  } finally {
    store.db.close();
  }
});

test('Explicit integrationArtifactId shows ONLY pinned artifact even when newer artifact exists, and clears on missing/commit conflict', () => {
  const store = new TaskStore(':memory:');
  try {
    const convId = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, convId, 'Pinned artifact test', ['codex']);
    const [execTask] = store.record(
      'Pinned artifact test',
      [{ id: 'exec-pin', agentId: 'codex', roleId: 'backend', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: 'impl', acceptance: 'done', dependsOn: [] }],
      reqId,
      { conversation: convId },
    );
    const runId = execTask.runId;
    const c1 = 'aaaa9999aaaa9999aaaa9999aaaa9999aaaa9999';
    const ws = store.recordWorkspace({
      runId,
      taskId: execTask.taskId,
      projectRoot: '/tmp/proj',
      rootPath: '/tmp/proj/.wt-pin',
      branch: 'feat/pinned',
      baseCommit: '0000000000000000000000000000000000000000',
      headCommit: c1,
      status: 'INTEGRATED',
      diffSummary: 'WS_SUMMARY',
    });

    const artOld = store.recordArtifact({
      runId,
      taskId: execTask.taskId,
      kind: 'integration_diff',
      content: 'diff --git a/old.js b/old.js\n+PINNED_OLD_ARTIFACT',
      metadata: { workspaceId: ws.id, integrationBranch: 'feat/pinned', branch: 'feat/pinned', headCommit: c1, diffSummary: 'OLD_SUMMARY' },
    });
    const revOld = store.addTaskToRun(runId, {
      id: 'review-old',
      agentId: 'codex',
      agent: 'Reviewer Old',
      roleId: 'reviewer',
      roleName: '旧审查官',
      kind: 'review',
      mode: 'read-only',
      objective: 'Review old',
      acceptance: 'ok',
      dependsOn: [],
      artifactIds: [artOld.id],
      integrationWorkspaceId: ws.id,
      integrationBranch: 'feat/pinned',
      integrationHeadCommit: c1,
      integrationArtifactId: artOld.id,
    });
    store.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', result=? WHERE id=?`).run('OLD_ARTIFACT_REVIEW_PASSED', revOld.taskId);

    // Insert a newer artifact + review for the EXACT same workspace, branch & commit!
    const artNew = store.recordArtifact({
      runId,
      taskId: execTask.taskId,
      kind: 'integration_diff',
      content: 'diff --git a/new.js b/new.js\n+NEWER_ARTIFACT_MUST_NOT_SHADOW',
      metadata: { workspaceId: ws.id, integrationBranch: 'feat/pinned', branch: 'feat/pinned', headCommit: c1, diffSummary: 'NEW_SUMMARY' },
    });
    const revNew = store.addTaskToRun(runId, {
      id: 'review-new',
      agentId: 'codex',
      agent: 'Reviewer New',
      roleId: 'reviewer',
      roleName: '新审查官',
      kind: 'review',
      mode: 'read-only',
      objective: 'Review new',
      acceptance: 'ok',
      dependsOn: [],
      artifactIds: [artNew.id],
      integrationWorkspaceId: ws.id,
      integrationBranch: 'feat/pinned',
      integrationHeadCommit: c1,
      integrationArtifactId: artNew.id,
    });
    store.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', result=? WHERE id=?`).run('NEWER_REVIEW_MUST_NOT_SHADOW', revNew.taskId);

    const apPinnedOld = store.createApproval({
      runId,
      taskId: execTask.taskId,
      kind: 'git_merge',
      title: 'Merge pinned old',
      description: 'pinned old',
      payload: {
        targetBranch: 'main',
        integrationBranch: 'feat/pinned',
        expectedHeadCommit: c1,
        workspaceId: ws.id,
        integrationArtifactId: artOld.id,
      },
    });
    const apMissingArt = store.createApproval({
      runId,
      taskId: execTask.taskId,
      kind: 'git_merge',
      title: 'Merge missing artifact',
      description: 'missing',
      payload: {
        targetBranch: 'main',
        integrationBranch: 'feat/pinned',
        expectedHeadCommit: c1,
        workspaceId: ws.id,
        integrationArtifactId: 'missing-artifact-id',
      },
    });
    const apConflictCommit = store.createApproval({
      runId,
      taskId: execTask.taskId,
      kind: 'git_merge',
      title: 'Merge commit conflict',
      description: 'conflict',
      payload: {
        targetBranch: 'main',
        integrationBranch: 'feat/pinned',
        expectedHeadCommit: 'cccc8888cccc8888cccc8888cccc8888cccc8888',
        workspaceId: ws.id,
        integrationArtifactId: artOld.id,
      },
    });

    const run = store.getRun(runId);
    const evOld = run.approvals.find(a => a.id === apPinnedOld.id).evidence;
    assert.equal(evOld.diff.artifactId, artOld.id);
    assert.match(evOld.diff.content, /PINNED_OLD_ARTIFACT/);
    assert.equal(evOld.diff.summary, 'OLD_SUMMARY');
    assert.equal(evOld.review.result, 'OLD_ARTIFACT_REVIEW_PASSED');
    assert.doesNotMatch(evOld.diff.content + evOld.review.result, /MUST_NOT_SHADOW/);

    const evMissing = run.approvals.find(a => a.id === apMissingArt.id).evidence;
    assert.equal(evMissing.diff, null, 'Missing explicit integrationArtifactId must return null diff without fallback');
    assert.equal(evMissing.review, null);

    const evConflict = run.approvals.find(a => a.id === apConflictCommit.id).evidence;
    assert.equal(evConflict.diff, null, 'Commit-conflicting explicit integrationArtifactId must return null diff');
    assert.equal(evConflict.review, null);
  } finally {
    store.db.close();
  }
});

test('Backend post-merge conversation summary matches frontend ap.evidence using identical resolver', async () => {
  const repoDir = mkdtempSync(path.join(tmpdir(), 'sa-merge-consistency-'));
  const git = args => execFileSync('git', args, { cwd: repoDir, stdio: 'pipe' }).toString().trim();
  const store = new TaskStore(':memory:');
  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Test User']);
    git(['config', 'user.email', 'test@local']);
    writeFileSync(path.join(repoDir, 'app.js'), 'export const v = 1;\n', 'utf8');
    git(['add', '-A']);
    git(['commit', '-m', 'init']);

    git(['checkout', '-b', 'sa/test/integrate']);
    writeFileSync(path.join(repoDir, 'app.js'), 'export const v = 2;\n', 'utf8');
    git(['add', '-A']);
    git(['commit', '-m', 'feat: v2']);
    const featureCommit = git(['rev-parse', 'HEAD']);
    git(['checkout', 'main']);

    const convId = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, convId, 'Consistency check', ['codex']);
    const [execTask] = store.record(
      'Consistency check',
      [{ id: 'exec-c', agentId: 'codex', roleId: 'backend', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: 'impl', acceptance: 'done', dependsOn: [] }],
      reqId,
      { conversation: convId, projectRoot: repoDir },
    );
    const runId = execTask.runId;

    const ws = store.recordWorkspace({
      runId,
      taskId: execTask.taskId,
      projectRoot: repoDir,
      rootPath: repoDir,
      branch: 'sa/test/integrate',
      baseCommit: git(['rev-parse', 'main']),
      headCommit: featureCommit,
      status: 'INTEGRATED',
      diffSummary: 'WS_INT_SUMMARY',
    });

    const artPinned = store.recordArtifact({
      runId,
      taskId: execTask.taskId,
      kind: 'integration_diff',
      content: 'diff --git a/app.js b/app.js\n+export const v = 2;',
      metadata: { workspaceId: ws.id, integrationBranch: 'sa/test/integrate', branch: 'sa/test/integrate', headCommit: featureCommit, diffSummary: 'PINNED_DIFF_SUMMARY' },
    });
    store.recordArtifact({
      runId,
      taskId: execTask.taskId,
      kind: 'test_output',
      content: 'pass pinned',
      metadata: { workspaceId: ws.id, branch: 'sa/test/integrate', headCommit: featureCommit, ok: true, command: 'npm run test:pinned' },
    });
    const revPinned = store.addTaskToRun(runId, {
      id: 'review-pinned',
      agentId: 'codex',
      agent: 'Pinned Reviewer',
      roleId: 'reviewer',
      roleName: '定点审查官',
      kind: 'review',
      mode: 'read-only',
      objective: 'review pinned',
      acceptance: 'ok',
      dependsOn: [],
      artifactIds: [artPinned.id],
      integrationWorkspaceId: ws.id,
      integrationBranch: 'sa/test/integrate',
      integrationHeadCommit: featureCommit,
      integrationArtifactId: artPinned.id,
    });
    store.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', result='OK' WHERE id=?`).run(revPinned.taskId);

    // Newer artifacts that must NOT hijack the pinned approval's summary
    const artNewer = store.recordArtifact({
      runId,
      taskId: execTask.taskId,
      kind: 'integration_diff',
      content: 'newer diff',
      metadata: { workspaceId: ws.id, integrationBranch: 'sa/test/integrate', branch: 'sa/test/integrate', headCommit: featureCommit, diffSummary: 'SHADOW_NEW_SUMMARY' },
    });
    const revNewer = store.addTaskToRun(runId, {
      id: 'review-newer',
      agentId: 'codex',
      agent: 'Shadow Reviewer',
      roleId: 'reviewer',
      roleName: '影子审查官',
      kind: 'review',
      mode: 'read-only',
      objective: 'review shadow',
      acceptance: 'ok',
      dependsOn: [],
      artifactIds: [artNewer.id],
      integrationWorkspaceId: ws.id,
      integrationBranch: 'sa/test/integrate',
      integrationHeadCommit: featureCommit,
      integrationArtifactId: artNewer.id,
    });
    store.db.prepare(`UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed', result='OK' WHERE id=?`).run(revNewer.taskId);

    const mergeTask = store.addTaskToRun(runId, {
      id: 'merge-pinned',
      agentId: 'super-agent',
      agent: 'Super Agent',
      kind: 'merge',
      mode: 'read-only',
      objective: 'merge pinned',
      acceptance: 'ok',
      dependsOn: [],
      state: 'WAITING_APPROVAL',
    });
    const approval = store.createApproval({
      runId,
      taskId: mergeTask.taskId,
      kind: 'git_merge',
      title: '批准合并到 main',
      description: 'merge pinned',
      payload: {
        projectRoot: repoDir,
        targetBranch: 'main',
        integrationBranch: 'sa/test/integrate',
        expectedHeadCommit: featureCommit,
        workspaceId: ws.id,
        integrationArtifactId: artPinned.id,
      },
    });

    const preRun = store.getRun(runId);
    const uiEv = preRun.approvals.find(a => a.id === approval.id).evidence;
    assert.equal(uiEv.diff.summary, 'PINNED_DIFF_SUMMARY');
    assert.equal(uiEv.review.roleName, '定点审查官');

    const orch = new Orchestrator(store);
    await orch.resolveApproval(approval.id, 'approved', approval.actionDigest);

    const msgs = store.listMessages(convId);
    const mergeMsg = msgs.find(m => m.metadata?.kind === 'merge_completed');
    assert.ok(mergeMsg, 'Post-merge message must be appended');
    assert.match(mergeMsg.content, /PINNED_DIFF_SUMMARY/);
    assert.match(mergeMsg.content, /npm run test:pinned/);
    assert.match(mergeMsg.content, /@定点审查官/);
    assert.doesNotMatch(mergeMsg.content, /SHADOW_NEW_SUMMARY|影子审查官/);
  } finally {
    store.db.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Finder/Dock minimal PATH discovers external-volume agy CLI via login shell & /Volumes scan', { skip: process.platform !== 'darwin' || !existsSync('/Volumes/Nas/envs/antigravity-cli/bin/agy') }, async () => {
  resetPathDiscoveryCache();
  const resolved = await findBinaryInPath('agy', '/usr/bin:/bin:/usr/sbin:/sbin');
  assert.equal(resolved, '/Volumes/Nas/envs/antigravity-cli/bin/agy');

  const prevPath = process.env.PATH;
  process.env.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  try {
    const agyDriver = BUILT_IN_DRIVERS.find(d => d.id === 'antigravity');
    assert.ok(agyDriver, 'Built-in antigravity driver must exist');
    const detected = await agyDriver.detect();
    assert.equal(detected.canExecute, true);
    assert.equal(detected.binary, '/Volumes/Nas/envs/antigravity-cli/bin/agy');
    assert.deepEqual(detected.args, ['acp']);
    const launchEnv = agyDriver.buildLaunchEnv({ binary: detected.binary, environment: detected.environment });
    assert.ok(String(launchEnv.PATH || '').includes('/Volumes/Nas/envs/antigravity-cli/bin'));
  } finally {
    process.env.PATH = prevPath;
  }
});

test('parseMacScutilProxy and antigravity-acp buildLaunchEnv preserve proxy and AGY_CLI_DISABLE_AUTO_UPDATE', () => {
  const active = parseMacScutilProxy(`
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 192.168.0.0/16
  }
  ExcludeSimpleHostnames : 1
  HTTPEnable : 1
  HTTPPort : 1082
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 1082
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 0
}
`);
  assert.equal(active.httpProxy, 'http://127.0.0.1:1082');
  assert.equal(active.httpsProxy, 'http://127.0.0.1:1082');
  assert.equal(active.socksProxy, null);
  assert.equal(active.noProxy, '*.local,192.168.0.0/16,localhost,127.0.0.1');

  const disabled = parseMacScutilProxy(`
<dictionary> {
  HTTPEnable : 0
  HTTPPort : 1082
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
  HTTPSPort : 1082
  HTTPSProxy : 127.0.0.1
  SOCKSEnable : 0
}
`);
  assert.equal(disabled.httpProxy, null);
  assert.equal(disabled.httpsProxy, null);
  assert.equal(disabled.socksProxy, null);
  assert.equal(disabled.noProxy, null);

  const agyDriver = getDriverByKind('antigravity-acp');
  assert.equal(agyDriver.id, 'antigravity');

  const prevHttp = process.env.HTTP_PROXY;
  const prevHttps = process.env.HTTPS_PROXY;
  process.env.HTTP_PROXY = 'http://127.0.0.1:1082';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:1082';
  try {
    const launchEnv = agyDriver.buildLaunchEnv({
      driverKind: 'antigravity-acp',
      binary: '/Volumes/Nas/envs/antigravity-cli/bin/agy',
      environment: { PATH: '/usr/bin:/bin' },
    });
    assert.equal(launchEnv.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
    assert.equal(launchEnv.HTTP_PROXY, 'http://127.0.0.1:1082');
    assert.equal(launchEnv.HTTPS_PROXY, 'http://127.0.0.1:1082');
    assert.ok(String(launchEnv.PATH || '').startsWith('/Volumes/Nas/envs/antigravity-cli/bin'));
    const tccMsg = formatUserError(Object.assign(new Error('ACP_EXTERNAL_VOLUME_TIMEOUT'), { code: 'ACP_EXTERNAL_VOLUME_TIMEOUT' }));
    assert.match(tccMsg, /外置宗卷/);
  } finally {
    if (prevHttp === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttp;
    if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttps;
  }
});
