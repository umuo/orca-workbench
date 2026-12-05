import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import {
  inspectRepository,
  integrateBranches,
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
