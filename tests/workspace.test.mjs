import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import {
  inspectRepository,
  ensureGitBaseCommit,
  createTaskWorktree,
  commitAndCollectWorktreeDiff,
  integrateBranches,
  pruneSubsumedBranches,
  cleanupWorktree,
  cleanupCompletedWorktrees,
  summarizeWorkspaceForPlanner,
  getWorkingTreeChanges,
  getWorkingTreeFileDiff,
  stageWorkingTreeFiles,
  unstageWorkingTreeFiles,
  discardWorkingTreeFile,
  commitWorkingTree,
  switchOrCreateGitBranch,
  pushCurrentBranchExplicit,
  buildFallbackCommitMessage,
} from '../runtime/workspace.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));

function initTempGitRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-git-test-'));
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@local']);
  writeFileSync(path.join(dir, 'README.md'), '# Demo Project\n', 'utf8');
  writeFileSync(path.join(dir, 'shared.txt'), 'line 1\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'Initial commit']);
  return dir;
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

test('T07 & T11: parallel Git worktrees protect uncommitted user edits, detect conflicts, and gate merge behind actionDigest approval', { timeout: 60000 }, async () => {
  const repoDir = initTempGitRepo();
  const wtBase = mkdtempSync(path.join(tmpdir(), 'sa-wt-base-'));
  const store = new TaskStore(':memory:');
  try {
    // User has uncommitted changes in main repo working tree -> MUST NOT be overwritten!
    const userWipPath = path.join(repoDir, 'user-wip.txt');
    writeFileSync(userWipPath, 'my precious uncommitted work\n', 'utf8');

    const agents = [
      makeWriterProfile('be-writer', 'backend/api.js', 'export const ok = true;\n'),
      makeWriterProfile('fe-writer', 'frontend/ui.js', 'export const ui = "ready";\n'),
      makeWriterProfile('rev', 'unused.txt', 'unused'),
    ];
    // Make reviewer read-only so it doesn't write files.
    agents[2].args = [fixturePath, '--vendor=rev'];
    store.saveRole({ id: 'reviewer', name: '审查官', description: '审查', profileId: 'rev', instructions: '', mode: 'read-only' });

    const orch = new Orchestrator(store, { getAgents: async () => agents, worktreeBaseDir: wtBase });
    const [beTask, feTask] = store.record('Parallel code changes', [
      { id: 'backend', kind: 'execute', mode: 'workspace-write', agentId: 'be-writer', agent: 'be-writer', objective: 'add api', acceptance: 'api file exists', dependsOn: [], state: 'READY' },
      { id: 'frontend', kind: 'execute', mode: 'workspace-write', agentId: 'fe-writer', agent: 'fe-writer', objective: 'add ui', acceptance: 'ui file exists', dependsOn: [], state: 'READY' },
    ], null, { projectRoot: repoDir });

    await orch.dispatchParallel([beTask.taskId, feTask.taskId]);
    await orch.awaitTasks([beTask.taskId, feTask.taskId]);

    // User's uncommitted file in main working tree is untouched and isolated files haven't touched main yet!
    assert.equal(readFileSync(userWipPath, 'utf8'), 'my precious uncommitted work\n');
    assert.equal(existsSync(path.join(repoDir, 'backend/api.js')), false);
    assert.equal(existsSync(path.join(repoDir, 'frontend/ui.js')), false);

    // Two distinct worktrees & branches were created from the same baseCommit.
    const workspaces = store.listWorkspaces(beTask.runId);
    assert.equal(workspaces.length, 2);
    assert.equal(workspaces[0].baseCommit, workspaces[1].baseCommit);
    assert.notEqual(workspaces[0].branch, workspaces[1].branch);
    assert.notEqual(workspaces[0].rootPath, workspaces[1].rootPath);

    // Request independent review -> builds candidate integration branch + real diff artifact!
    const { reviewTask, integration } = await orch.requestReview(beTask.runId, { reviewerAgentId: 'rev' });
    assert.equal(integration.ok, true);
    assert.ok(integration.changedFiles.includes('backend/api.js'));
    assert.ok(integration.changedFiles.includes('frontend/ui.js'));

    await orch.dispatchTask(reviewTask.taskId);
    await orch.awaitTasks([reviewTask.taskId]);
    const reviewOutcome = orch.evaluateReviewOutcome(reviewTask.taskId);
    assert.equal(reviewOutcome.passed, true);

    // Request merge -> creates Approval bound to actionDigest (does not merge automatically!).
    const { approval } = await orch.requestMerge(beTask.runId, { targetBranch: 'main' });
    assert.equal(approval.decision, 'pending');

    // Tampered actionDigest is rejected (T11).
    await assert.rejects(
      () => orch.resolveApproval(approval.id, 'approved', '0000000000000000'),
      err => err.code === 'APPROVAL_DIGEST_MISMATCH',
    );

    // Rejecting approval blocks merge cleanly (T11).
    const rejected = await orch.resolveApproval(approval.id, 'rejected', approval.actionDigest);
    assert.equal(rejected.executed, false);
    assert.equal(existsSync(path.join(repoDir, 'backend/api.js')), false);

    // Request merge again, try approving while main repo still has uncommitted user-wip.txt -> protected!
    const { approval: approval2 } = await orch.requestMerge(beTask.runId, { targetBranch: 'main' });
    await assert.rejects(
      () => orch.resolveApproval(approval2.id, 'approved', approval2.actionDigest),
      err => err.code === 'DIRTY_WORKTREE_PROTECTED',
    );

    // Once user cleans/removes their WIP file, request approval & approve -> merges locally, never pushes!
    rmSync(userWipPath);
    const { approval: approval3 } = await orch.requestMerge(beTask.runId, { targetBranch: 'main' });
    const merged = await orch.resolveApproval(approval3.id, 'approved', approval3.actionDigest);
    assert.equal(merged.executed, true);
    assert.equal(merged.mergeResult.pushed, false);
    assert.equal(readFileSync(path.join(repoDir, 'backend/api.js'), 'utf8'), 'export const ok = true;\n');
    assert.equal(readFileSync(path.join(repoDir, 'frontend/ui.js'), 'utf8'), 'export const ui = "ready";\n');
  } finally {
    store.db.close();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
  }
});

test('T07 conflict detection: conflicting parallel task branches surface exact conflicting files and preserve state', { timeout: 60000 }, async () => {
  const repoDir = initTempGitRepo();
  const wtBase = mkdtempSync(path.join(tmpdir(), 'sa-wt-conflict-'));
  const store = new TaskStore(':memory:');
  try {
    const agents = [
      makeWriterProfile('writer-a', 'shared.txt', 'change from A\n'),
      makeWriterProfile('writer-b', 'shared.txt', 'conflicting change from B\n'),
    ];
    const orch = new Orchestrator(store, { getAgents: async () => agents, worktreeBaseDir: wtBase });
    const [tA, tB] = store.record('Conflicting edits', [
      { id: 'a', kind: 'execute', mode: 'workspace-write', agentId: 'writer-a', agent: 'writer-a', objective: 'edit shared', acceptance: 'ok', dependsOn: [], state: 'READY' },
      { id: 'b', kind: 'execute', mode: 'workspace-write', agentId: 'writer-b', agent: 'writer-b', objective: 'edit shared', acceptance: 'ok', dependsOn: [], state: 'READY' },
    ], null, { projectRoot: repoDir });

    await orch.dispatchParallel([tA.taskId, tB.taskId]);
    await orch.awaitTasks([tA.taskId, tB.taskId]);

    const repo = await inspectRepository(repoDir);
    const branches = store.listWorkspaces(tA.runId).map(w => w.branch);
    const integrated = await integrateBranches({
      projectRoot: repoDir,
      runId: tA.runId,
      baseCommit: repo.headCommit,
      branches,
      worktreeBaseDir: wtBase,
    });

    assert.equal(integrated.ok, false);
    assert.ok(integrated.conflicts.includes('shared.txt'));
    assert.equal(existsSync(integrated.integrationPath), true, 'Conflict worktree must be preserved for inspection');
  } finally {
    store.db.close();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
  }
});

test('Right-panel Git file changes and unified diff reader reports modified/untracked files and blocks path escape', async () => {
  const repoDir = initTempGitRepo();
  try {
    writeFileSync(path.join(repoDir, 'README.md'), '# Demo Project\nAdded line\n', 'utf8');
    writeFileSync(path.join(repoDir, 'new-file.js'), 'export const x = 42;\n', 'utf8');

    const changes = await getWorkingTreeChanges(repoDir);
    assert.equal(changes.isGit, true);
    assert.equal(changes.branch, 'main');
    assert.equal(changes.files.length, 2);
    const readme = changes.files.find(f => f.path === 'README.md');
    const newFile = changes.files.find(f => f.path === 'new-file.js');
    assert.equal(readme?.status, 'M');
    assert.equal(readme?.additions, 1);
    assert.equal(newFile?.status, 'U');

    const readmeDiff = await getWorkingTreeFileDiff(repoDir, 'README.md');
    assert.ok(readmeDiff.diff.includes('+Added line'));

    const newFileDiff = await getWorkingTreeFileDiff(repoDir, 'new-file.js');
    assert.ok(newFileDiff.diff.includes('+export const x = 42;'));

    await assert.rejects(
      () => getWorkingTreeFileDiff(repoDir, '../../etc/passwd'),
      err => err.code === 'PATH_OUT_OF_BOUNDS',
    );
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Git Delivery Workbench: stage, unstage, diff scopes, discard, commit, branch switch/create, and explicit push to bare remote', async () => {
  const repoDir = initTempGitRepo();
  const bareDir = mkdtempSync(path.join(tmpdir(), 'sa-git-bare-'));
  try {
    execFileSync('git', ['init', '--bare', bareDir], { stdio: 'pipe' });
    execFileSync('git', ['remote', 'add', 'origin', bareDir], { cwd: repoDir, stdio: 'pipe' });
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repoDir, stdio: 'pipe' });

    writeFileSync(path.join(repoDir, 'README.md'), '# Demo Project\nUnstaged edit\n', 'utf8');
    writeFileSync(path.join(repoDir, 'temp-untracked.txt'), 'temp\n', 'utf8');

    // Empty paths array should be a safe no-op
    let changes = await stageWorkingTreeFiles(repoDir, { paths: [] });
    assert.equal(changes.stagedCount, 0);
    assert.equal(changes.unstagedCount, 2);

    // Stage single file with { paths }
    changes = await stageWorkingTreeFiles(repoDir, { paths: ['README.md'] });
    assert.equal(changes.stagedCount, 1);
    assert.equal(changes.unstagedCount, 1);
    const readmeEntry = changes.files.find(f => f.path === 'README.md');
    assert.equal(readmeEntry?.staged, true);

    // Scope-specific diffs
    const stagedDiff = await getWorkingTreeFileDiff(repoDir, 'README.md', { scope: 'staged' });
    assert.ok(stagedDiff.diff.includes('+Unstaged edit'));
    const unstagedDiff = await getWorkingTreeFileDiff(repoDir, 'README.md', { scope: 'unstaged' });
    assert.equal(unstagedDiff.diff, '');

    // Fallback commit msg respects onlyStaged
    const onlyStagedMsg = await buildFallbackCommitMessage(repoDir, { onlyStaged: true });
    assert.ok(onlyStagedMsg.includes('README.md'));
    assert.equal(onlyStagedMsg.includes('temp-untracked.txt'), false);

    // Unstage file
    changes = await unstageWorkingTreeFiles(repoDir, { paths: ['README.md'] });
    assert.equal(changes.stagedCount, 0);
    assert.equal(changes.unstagedCount, 2);

    // Discard tracked + untracked files and reject path escape
    await assert.rejects(
      () => discardWorkingTreeFile(repoDir, '../escape.txt'),
      err => err.code === 'PATH_OUT_OF_BOUNDS',
    );
    await discardWorkingTreeFile(repoDir, 'temp-untracked.txt');
    assert.equal(existsSync(path.join(repoDir, 'temp-untracked.txt')), false);
    await discardWorkingTreeFile(repoDir, 'README.md');
    assert.equal(readFileSync(path.join(repoDir, 'README.md'), 'utf8'), '# Demo Project\n');

    // Commit with empty message rejected; commit with stageAllIfEmpty succeeds
    writeFileSync(path.join(repoDir, 'shared.txt'), 'line 1\nline 2\n', 'utf8');
    await assert.rejects(() => commitWorkingTree(repoDir, { message: '   ', stageAllIfEmpty: true }));
    const committed = await commitWorkingTree(repoDir, { message: 'feat: update shared file', stageAllIfEmpty: true });
    assert.equal(committed.ok, true);
    assert.ok(committed.commitSha);
    assert.equal(committed.changes.files.length, 0);
    assert.equal(committed.changes.hasRemote, true);
    assert.equal(committed.changes.ahead, 1);

    // Create new branch and switch back to main
    const created = await switchOrCreateGitBranch(repoDir, { branch: 'feat/test-branch', create: true });
    assert.equal(created.branch, 'feat/test-branch');
    const switchedBack = await switchOrCreateGitBranch(repoDir, { branch: 'main', create: false });
    assert.equal(switchedBack.branch, 'main');
    await assert.rejects(() => switchOrCreateGitBranch(repoDir, { branch: 'bad..branch', create: true }));

    // Explicit push updates bare remote and resets ahead to 0
    const pushed = await pushCurrentBranchExplicit(repoDir);
    assert.equal(pushed.ok, true);
    assert.equal(pushed.remote, 'origin');
    assert.equal(pushed.branch, 'main');
    assert.equal(pushed.changes.ahead, 0);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(bareDir, { recursive: true, force: true });
  }
});

test('unborn Git repo (0 commits) bootstraps empty root commit safely without losing staged/untracked user files', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-unborn-git-'));
  const wtBase = mkdtempSync(path.join(tmpdir(), 'sa-unborn-wt-'));
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
  try {
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Test User']);
    git(['config', 'user.email', 'test@local']);
    writeFileSync(path.join(dir, 'draft.txt'), 'untracked draft\n', 'utf8');
    writeFileSync(path.join(dir, 'staged.txt'), 'staged content\n', 'utf8');
    git(['add', 'staged.txt']);

    const before = await inspectRepository(dir);
    assert.equal(before.isGit, true);
    assert.equal(before.headCommit, null);
    assert.equal(before.hasStagedChanges, true);

    const [b1, b2] = await Promise.all([
      ensureGitBaseCommit(dir),
      ensureGitBaseCommit(dir),
    ]);
    assert.ok(b1.headCommit);
    assert.equal(b1.headCommit, b2.headCommit);

    // User's untracked & staged files remain completely intact in main working tree & index
    assert.equal(readFileSync(path.join(dir, 'draft.txt'), 'utf8'), 'untracked draft\n');
    assert.equal(readFileSync(path.join(dir, 'staged.txt'), 'utf8'), 'staged content\n');
    const after = await inspectRepository(dir);
    assert.equal(after.hasStagedChanges, true);
    const status = git(['status', '--porcelain']);
    assert.ok(status.includes('A  staged.txt'));
    assert.ok(status.includes('?? draft.txt'));

    // Task worktree starts cleanly from empty root commit, without user's uncommitted files
    const wt = await createTaskWorktree({
      projectRoot: dir,
      runId: randomUUID(),
      planKey: 'init-task',
      worktreeBaseDir: wtBase,
    });
    assert.equal(wt.isGit, true);
    assert.ok(wt.branch);
    assert.notEqual(path.resolve(wt.rootPath), path.resolve(dir));
    assert.equal(existsSync(path.join(wt.rootPath, 'staged.txt')), false);

    writeFileSync(path.join(wt.rootPath, 'scaffold.txt'), 'from task\n', 'utf8');
    const diff = await commitAndCollectWorktreeDiff({
      worktreePath: wt.rootPath,
      baseCommit: wt.baseCommit,
      commitMessage: 'init scaffold',
    });
    assert.equal(diff.hasChanges, true);
    assert.deepEqual(diff.changedFiles, ['scaffold.txt']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
  }
});

test('non-Git plain directory writes directly to projectRoot and cleanupWorktree refuses to delete projectRoot/ancestors', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-nongit-test-'));
  const store = new TaskStore(':memory:');
  try {
    writeFileSync(path.join(dir, 'existing.txt'), 'keep me\n', 'utf8');

    const wt = await createTaskWorktree({
      projectRoot: dir,
      runId: randomUUID(),
      planKey: 'plain-write',
    });
    assert.equal(wt.isGit, false);
    assert.equal(path.resolve(wt.rootPath), path.resolve(dir));
    assert.equal(wt.branch, null);

    const agents = [makeWriterProfile('plain-writer', 'hello.txt', 'written in place\n')];
    const orch = new Orchestrator(store, { getAgents: async () => agents });
    const [task] = store.record('Plain folder write', [
      { id: 't1', kind: 'execute', mode: 'workspace-write', agentId: 'plain-writer', agent: 'plain-writer', objective: 'create hello', acceptance: 'hello exists', dependsOn: [], state: 'READY' },
    ], null, { projectRoot: dir });

    await orch.dispatchTask(task.taskId);
    await orch.awaitTasks([task.taskId]);

    assert.equal(store.get(task.taskId).state, 'SUCCEEDED');
    assert.equal(readFileSync(path.join(dir, 'hello.txt'), 'utf8'), 'written in place\n');
    assert.equal(readFileSync(path.join(dir, 'existing.txt'), 'utf8'), 'keep me\n');

    // Safety guard: cleanupWorktree must NEVER delete projectRoot or any ancestor directory
    assert.equal(await cleanupWorktree(dir, dir), false);
    assert.equal(await cleanupWorktree(dir, path.dirname(dir)), false);
    const cleanupResult = await cleanupCompletedWorktrees(dir, store.listWorkspaces(task.runId));
    assert.deepEqual(cleanupResult.cleaned, []);
    assert.equal(existsSync(dir), true);
    assert.equal(readFileSync(path.join(dir, 'hello.txt'), 'utf8'), 'written in place\n');
    assert.equal(readFileSync(path.join(dir, 'existing.txt'), 'utf8'), 'keep me\n');
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sequential dependsOn chain and review -> repair inherit upstream worktree commits and merge cleanly', { timeout: 60000 }, async () => {
  const repoDir = initTempGitRepo();
  const wtBase = mkdtempSync(path.join(tmpdir(), 'sa-seq-wt-'));
  const store = new TaskStore(':memory:');
  try {
    const writer1 = makeWriterProfile('writer-1', 'flow.txt', 'step1\n');
    const writer2 = {
      ...makeWriterProfile('writer-2', 'unused', 'unused'),
      args: [fixturePath, '--vendor=writer-2', '--require-files=flow.txt', '--append-file=flow.txt', '--write-content=step2\n'],
    };
    const rev = {
      ...makeWriterProfile('rev', 'unused', 'unused'),
      args: [fixturePath, '--vendor=rev', '--review-mode=fail-if-unrepaired'],
    };
    const agents = [writer1, writer2, rev];
    store.saveRole({ id: 'reviewer', name: '审查官', description: '审查', profileId: 'rev', instructions: '', mode: 'read-only' });

    const orch = new Orchestrator(store, { getAgents: async () => agents, worktreeBaseDir: wtBase });
    const [t1, t2] = store.record('Sequential chain', [
      { id: 't1', kind: 'execute', mode: 'workspace-write', agentId: 'writer-1', agent: 'writer-1', objective: 'create flow', acceptance: 'step1 exists', dependsOn: [], state: 'READY' },
      { id: 't2', kind: 'execute', mode: 'workspace-write', agentId: 'writer-2', agent: 'writer-2', objective: 'append step2', acceptance: 'step2 appended', dependsOn: ['t1'], state: 'BLOCKED' },
    ], null, { projectRoot: repoDir });

    await orch.dispatchTask(t1.taskId);
    await orch.awaitTasks([t1.taskId]);
    assert.equal(store.get(t1.taskId).state, 'SUCCEEDED');

    await orch.dispatchTask(t2.taskId);
    await orch.awaitTasks([t2.taskId]);
    assert.equal(store.get(t2.taskId).state, 'SUCCEEDED');

    const workspaces = store.listWorkspaces(t1.runId);
    const ws1 = workspaces.find(w => w.taskId === t1.taskId);
    const ws2 = workspaces.find(w => w.taskId === t2.taskId);
    assert.equal(ws2.baseCommit, ws1.headCommit);

    // Review fails on first round, spawning a repair task targeting t2
    const { reviewTask, integration } = await orch.requestReview(t1.runId, { reviewerAgentId: 'rev' });
    assert.equal(integration.ok, true);
    await orch.dispatchTask(reviewTask.taskId);
    await orch.awaitTasks([reviewTask.taskId]);
    const outcome = orch.evaluateReviewOutcome(reviewTask.taskId, { repairTargetTaskId: t2.taskId });
    assert.equal(outcome.passed, false);
    assert.ok(outcome.repairTask);

    // Repair task inherits the reviewed tip (flow.txt already has step1 + step2) and appends repaired
    writer2.args = [fixturePath, '--vendor=writer-2', '--require-files=flow.txt', '--append-file=flow.txt', '--write-content=repaired\n'];
    await orch.dispatchTask(outcome.repairTask.taskId);
    await orch.awaitTasks([outcome.repairTask.taskId]);
    assert.equal(store.get(outcome.repairTask.taskId).state, 'SUCCEEDED');

    const { approval } = await orch.requestMerge(t1.runId, { targetBranch: 'main' });
    const merged = await orch.resolveApproval(approval.id, 'approved', approval.actionDigest);
    assert.equal(merged.executed, true);
    assert.equal(readFileSync(path.join(repoDir, 'flow.txt'), 'utf8'), 'step1\nstep2\nrepaired\n');
  } finally {
    store.db.close();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
  }
});

test('diamond DAG (t1, t2 -> t3) pre-integrates sibling branches and prunes subsumed ancestor branches cleanly', { timeout: 60000 }, async () => {
  const repoDir = initTempGitRepo();
  const wtBase = mkdtempSync(path.join(tmpdir(), 'sa-diamond-wt-'));
  const store = new TaskStore(':memory:');
  try {
    const w1 = makeWriterProfile('w1', 'a.txt', 'fromA\n');
    const w2 = makeWriterProfile('w2', 'b.txt', 'fromB\n');
    const w3 = {
      ...makeWriterProfile('w3', 'c.txt', 'merged\n'),
      args: [fixturePath, '--vendor=w3', '--require-files=a.txt,b.txt', '--write-file=c.txt', '--write-content=merged\n'],
    };
    const orch = new Orchestrator(store, { getAgents: async () => [w1, w2, w3], worktreeBaseDir: wtBase });
    const [t1, t2, t3] = store.record('Diamond DAG', [
      { id: 't1', kind: 'execute', mode: 'workspace-write', agentId: 'w1', agent: 'w1', objective: 'write a', acceptance: 'a ok', dependsOn: [], state: 'READY' },
      { id: 't2', kind: 'execute', mode: 'workspace-write', agentId: 'w2', agent: 'w2', objective: 'write b', acceptance: 'b ok', dependsOn: [], state: 'READY' },
      { id: 't3', kind: 'execute', mode: 'workspace-write', agentId: 'w3', agent: 'w3', objective: 'verify a & b then write c', acceptance: 'c ok', dependsOn: ['t1', 't2'], state: 'BLOCKED' },
    ], null, { projectRoot: repoDir });

    await orch.dispatchParallel([t1.taskId, t2.taskId]);
    await orch.awaitTasks([t1.taskId, t2.taskId]);
    assert.equal(store.get(t1.taskId).state, 'SUCCEEDED');
    assert.equal(store.get(t2.taskId).state, 'SUCCEEDED');

    await orch.dispatchTask(t3.taskId);
    await orch.awaitTasks([t3.taskId]);
    assert.equal(store.get(t3.taskId).state, 'SUCCEEDED');

    const branches = store.listWorkspaces(t1.runId)
      .filter(w => w.taskId && w.branch)
      .map(w => w.branch);
    assert.equal(branches.length, 3);
    const pruned = await pruneSubsumedBranches(repoDir, branches);
    assert.deepEqual(pruned, [branches[2]]);

    const { approval } = await orch.requestMerge(t1.runId, { targetBranch: 'main' });
    const merged = await orch.resolveApproval(approval.id, 'approved', approval.actionDigest);
    assert.equal(merged.executed, true);
    assert.equal(readFileSync(path.join(repoDir, 'a.txt'), 'utf8'), 'fromA\n');
    assert.equal(readFileSync(path.join(repoDir, 'b.txt'), 'utf8'), 'fromB\n');
    assert.equal(readFileSync(path.join(repoDir, 'c.txt'), 'utf8'), 'merged\n');
  } finally {
    store.db.close();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
  }
});

test('summarizeWorkspaceForPlanner reports factual empty/unborn Git, populated Git, and non-Git directories read-only', async () => {
  const unbornDir = mkdtempSync(path.join(tmpdir(), 'sa-sum-unborn-'));
  const populatedDir = initTempGitRepo();
  const nonGitDir = mkdtempSync(path.join(tmpdir(), 'sa-sum-nongit-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: unbornDir, stdio: 'pipe' });
    const unbornSummary = await summarizeWorkspaceForPlanner(unbornDir);
    assert.ok(unbornSummary.includes('尚无提交'));
    assert.ok(unbornSummary.includes('空目录'));
    assert.equal((await inspectRepository(unbornDir)).headCommit, null);

    mkdirSync(path.join(populatedDir, 'src'), { recursive: true });
    const populatedSummary = await summarizeWorkspaceForPlanner(populatedDir);
    assert.ok(populatedSummary.includes('main'));
    assert.ok(populatedSummary.includes('src/'));
    assert.ok(populatedSummary.includes('README.md'));

    writeFileSync(path.join(nonGitDir, 'notes.md'), 'hello', 'utf8');
    const nonGitSummary = await summarizeWorkspaceForPlanner(nonGitDir);
    assert.ok(nonGitSummary.includes('非 Git 仓库'));
    assert.ok(nonGitSummary.includes('notes.md'));
  } finally {
    rmSync(unbornDir, { recursive: true, force: true });
    rmSync(populatedDir, { recursive: true, force: true });
    rmSync(nonGitDir, { recursive: true, force: true });
  }
});
