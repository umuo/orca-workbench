import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { assertPathWithinRoot, computeSha256, redactText } from './policy.mjs';

const execFileAsync = promisify(execFile);
const unbornInitLocks = new Map();
const repoWorktreeLocks = new Map();

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'rev-parse',
  'log',
  'show',
  'ls-files',
  'branch',
  'merge-base',
  'for-each-ref',
]);

/**
 * Serialize Git worktree metadata mutations (`worktree add/remove/prune`) per repository so
 * parallel tasks in the same repo never collide on shared `.git/worktrees` or ref locks while
 * keeping actual worker execution fully concurrent.
 */
async function withRepoWorktreeLock(repoRoot, fn) {
  const lockKey = resolveCanonicalPath(repoRoot);
  const previous = repoWorktreeLocks.get(lockKey) ?? Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const tail = previous.catch(() => {}).then(() => gate);
  repoWorktreeLocks.set(lockKey, tail);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (repoWorktreeLocks.get(lockKey) === tail) {
      repoWorktreeLocks.delete(lockKey);
    }
  }
}

function resolveCanonicalPath(targetPath) {
  const abs = path.resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isSameOrParentDir(candidateParent, childPath) {
  const parent = resolveCanonicalPath(candidateParent);
  const child = resolveCanonicalPath(childPath);
  if (parent === child) return true;
  const rel = path.relative(parent, child);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function git(cwd, args, options = {}) {
  const cmd = Array.isArray(args) ? args[0] : '';
  const isReadOnly = READ_ONLY_GIT_SUBCOMMANDS.has(cmd) || (cmd === 'worktree' && args[1] === 'list');
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_TERMINAL_PROMPT: '0',
      ...(isReadOnly ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
      ...(options.env ?? {}),
    },
  });
  return { stdout: options.raw ? stdout : stdout.trim(), stderr: stderr.trim() };
}

export async function inspectRepository(projectRoot) {
  if (!projectRoot) {
    return {
      isGit: false,
      rootPath: null,
      branch: null,
      headCommit: null,
      isDirty: false,
      hasStagedChanges: false,
      uncommittedFiles: [],
    };
  }
  const resolved = path.resolve(projectRoot);
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) {
    throw new Error('PROJECT_ROOT_NOT_FOUND');
  }
  try {
    const { stdout: topLevel } = await git(resolved, ['rev-parse', '--show-toplevel']);
    const { stdout: branch } = await git(topLevel, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ({ stdout: 'HEAD' }));
    const { stdout: headCommit } = await git(topLevel, ['rev-parse', 'HEAD']).catch(() => ({ stdout: null }));
    const { stdout: statusOut } = await git(topLevel, ['status', '--porcelain'], { raw: true });
    const rawLines = statusOut ? statusOut.split('\n').filter(Boolean) : [];
    const uncommittedFiles = rawLines.map(line => line.slice(3).trim());
    const hasStagedChanges = rawLines.some(line => line[0] && line[0] !== '?' && line[0] !== ' ' && line[0] !== '!');
    return {
      isGit: true,
      rootPath: topLevel,
      branch,
      headCommit,
      isDirty: uncommittedFiles.length > 0,
      hasStagedChanges,
      uncommittedFiles,
    };
  } catch {
    return {
      isGit: false,
      rootPath: resolved,
      branch: null,
      headCommit: null,
      isDirty: false,
      hasStagedChanges: false,
      uncommittedFiles: [],
    };
  }
}

/**
 * Bootstrap an unborn Git repository (e.g. `git init` with zero commits) by creating
 * an empty root commit purely inside Git's object database without modifying `.git/index`
 * or existing working-tree files. Concurrent callers for the same repository serialize cleanly.
 */
export async function ensureGitBaseCommit(projectRoot) {
  const initial = await inspectRepository(projectRoot);
  if (!initial.isGit || initial.headCommit) return initial;

  const lockKey = initial.rootPath;
  const previous = unbornInitLocks.get(lockKey) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    const fresh = await inspectRepository(lockKey);
    if (!fresh.isGit || fresh.headCommit) return fresh;

    const { stdout: emptyTreeRaw } = await gitWithInput(lockKey, ['mktree'], '');
    const emptyTree = emptyTreeRaw.trim();
    const { stdout: rootCommitRaw } = await gitWithInput(
      lockKey,
      ['commit-tree', emptyTree],
      'Orca: initialize repository root commit\n',
      {
        env: {
          GIT_AUTHOR_NAME: 'Orca',
          GIT_AUTHOR_EMAIL: 'super-agent@local',
          GIT_COMMITTER_NAME: 'Orca',
          GIT_COMMITTER_EMAIL: 'super-agent@local',
        },
      },
    );
    const rootCommit = rootCommitRaw.trim();
    const zeroOid = '0'.repeat(rootCommit.length || 40);
    try {
      await git(lockKey, ['update-ref', 'HEAD', rootCommit, zeroOid]);
    } catch (err) {
      const raced = await inspectRepository(lockKey);
      if (raced.headCommit) return raced;
      throw err;
    }
    return inspectRepository(lockKey);
  });

  unbornInitLocks.set(lockKey, current);
  try {
    return await current;
  } finally {
    if (unbornInitLocks.get(lockKey) === current) {
      unbornInitLocks.delete(lockKey);
    }
  }
}

export async function createTaskWorktree({
  projectRoot,
  runId,
  planKey,
  baseCommit,
  worktreeBaseDir = path.join(tmpdir(), 'super-agent-worktrees'),
}) {
  let repo = await inspectRepository(projectRoot);
  if (repo.isGit && !repo.headCommit) {
    repo = await ensureGitBaseCommit(repo.rootPath || projectRoot);
  }
  const shortRun = runId.slice(0, 8);
  const safeKey = planKey.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32);
  const runDir = path.join(worktreeBaseDir, shortRun);

  if (!repo.isGit) {
    const resolvedProjectRoot = path.resolve(repo.rootPath || projectRoot);
    return {
      isGit: false,
      projectRoot: resolvedProjectRoot,
      rootPath: resolvedProjectRoot,
      branch: null,
      baseCommit: null,
      headCommit: null,
    };
  }

  await mkdir(runDir, { recursive: true });
  const base = baseCommit || repo.headCommit;
  if (!base) {
    throw new Error('GIT_BASE_COMMIT_UNAVAILABLE');
  }
  const suffix = randomUUID().slice(0, 8);
  const branch = `sa/${shortRun}/${safeKey}-${suffix}`;
  const worktreePath = path.join(runDir, `${safeKey}-${suffix}`);

  await withRepoWorktreeLock(repo.rootPath, async () => {
    await git(repo.rootPath, ['worktree', 'add', '-b', branch, worktreePath, base]);
  });
  return {
    isGit: true,
    projectRoot: repo.rootPath,
    rootPath: worktreePath,
    branch,
    baseCommit: base,
    headCommit: base,
  };
}

export async function commitAndCollectWorktreeDiff({
  worktreePath,
  baseCommit,
  commitMessage = 'Orca task output',
}) {
  const { stdout: statusOut } = await git(worktreePath, ['status', '--porcelain']);
  if (statusOut) {
    await git(worktreePath, ['add', '-A']);
    await git(worktreePath, [
      '-c', 'user.name=Orca',
      '-c', 'user.email=super-agent@local',
      'commit', '-m', commitMessage,
    ]);
  }
  const { stdout: headCommit } = await git(worktreePath, ['rev-parse', 'HEAD']);
  const { stdout: changedOut } = await git(worktreePath, ['diff', '--name-only', `${baseCommit}..${headCommit}`]);
  const { stdout: diffStat } = await git(worktreePath, ['diff', '--stat', `${baseCommit}..${headCommit}`]);
  const { stdout: diffText } = await git(worktreePath, ['diff', `${baseCommit}..${headCommit}`]);
  const changedFiles = changedOut ? changedOut.split('\n').filter(Boolean) : [];
  return {
    headCommit,
    changedFiles,
    diffSummary: diffStat || (changedFiles.length ? `${changedFiles.length} files changed` : 'No changes'),
    diffText,
    diffSha256: computeSha256(diffText),
    hasChanges: changedFiles.length > 0 || headCommit !== baseCommit,
  };
}

/**
 * Filter out branches already subsumed by another branch in the list (strict ancestor or
 * duplicate tip) so downstream stacked branches cleanly carry upstream commits without re-merging
 * ancestor branches and causing false conflicts.
 */
export async function pruneSubsumedBranches(repoRoot, branches = []) {
  const unique = [];
  const seen = new Set();
  for (const branch of branches) {
    if (!branch || seen.has(branch)) continue;
    seen.add(branch);
    unique.push(branch);
  }
  if (unique.length <= 1) return unique;

  const resolved = [];
  for (const branch of unique) {
    try {
      const { stdout: sha } = await git(repoRoot, ['rev-parse', branch]);
      resolved.push({ branch, sha });
    } catch {
      resolved.push({ branch, sha: null });
    }
  }

  const kept = [];
  for (let i = 0; i < resolved.length; i++) {
    const item = resolved[i];
    if (!item.sha) {
      kept.push(item.branch);
      continue;
    }
    let subsumed = false;
    for (let j = 0; j < resolved.length; j++) {
      if (i === j) continue;
      const other = resolved[j];
      if (!other.sha) continue;
      if (item.sha === other.sha) {
        if (j > i) {
          subsumed = true;
          break;
        }
        continue;
      }
      try {
        await git(repoRoot, ['merge-base', '--is-ancestor', item.sha, other.sha]);
        subsumed = true;
        break;
      } catch {
        // Not an ancestor (exit code 1) or object missing.
      }
    }
    if (!subsumed) kept.push(item.branch);
  }
  return kept;
}

export async function integrateBranches({
  projectRoot,
  runId,
  baseCommit,
  branches,
  worktreeBaseDir = path.join(tmpdir(), 'super-agent-worktrees'),
}) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) throw new Error('NOT_A_GIT_REPOSITORY');

  const shortRun = runId.slice(0, 8);
  const suffix = randomUUID().slice(0, 8);
  const integrationBranch = `sa/${shortRun}/integrate-${suffix}`;
  const runDir = path.join(worktreeBaseDir, shortRun);
  await mkdir(runDir, { recursive: true });
  const integrationPath = path.join(runDir, `integrate-${suffix}`);
  const base = baseCommit || repo.headCommit;
  const effectiveBranches = await pruneSubsumedBranches(repo.rootPath, branches);

  await withRepoWorktreeLock(repo.rootPath, async () => {
    await git(repo.rootPath, ['worktree', 'add', '-b', integrationBranch, integrationPath, base]);
  });

  const mergedBranches = [];
  for (const branch of effectiveBranches) {
    try {
      await git(integrationPath, [
        '-c', 'user.name=Orca',
        '-c', 'user.email=super-agent@local',
        'merge', '--no-ff', '-m', `Integrate ${branch}`, branch,
      ]);
      mergedBranches.push(branch);
    } catch {
      // Preserve conflict state so reviewer/user can inspect exact conflicting files (T07).
      const { stdout: conflictOut } = await git(integrationPath, ['diff', '--name-only', '--diff-filter=U']).catch(() => ({ stdout: '' }));
      const conflicts = conflictOut ? conflictOut.split('\n').filter(Boolean) : ['(merge conflict)'];
      const { stdout: conflictDiff } = await git(integrationPath, ['diff']).catch(() => ({ stdout: '' }));
      return {
        ok: false,
        integrationBranch,
        integrationPath,
        baseCommit: base,
        headCommit: null,
        mergedBranches,
        conflictingBranch: branch,
        conflicts,
        diffSummary: `Merge conflict on ${branch}: ${conflicts.join(', ')}`,
        diffText: conflictDiff,
        diffSha256: computeSha256(conflictDiff),
      };
    }
  }

  const { stdout: headCommit } = await git(integrationPath, ['rev-parse', 'HEAD']);
  const { stdout: changedOut } = await git(integrationPath, ['diff', '--name-only', `${base}..${headCommit}`]);
  const { stdout: diffStat } = await git(integrationPath, ['diff', '--stat', `${base}..${headCommit}`]);
  const { stdout: diffText } = await git(integrationPath, ['diff', `${base}..${headCommit}`]);
  return {
    ok: true,
    integrationBranch,
    integrationPath,
    baseCommit: base,
    headCommit,
    mergedBranches,
    conflicts: [],
    changedFiles: changedOut ? changedOut.split('\n').filter(Boolean) : [],
    diffSummary: diffStat || 'Clean integration (no diff)',
    diffText,
    diffSha256: computeSha256(diffText),
  };
}

/**
 * Apply an explicitly approved merge into the user's target branch.
 * Refuses to overwrite uncommitted user modifications and NEVER runs git push.
 */
export async function applyApprovedMerge({
  projectRoot,
  targetBranch,
  integrationBranch,
  expectedHeadCommit,
}) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) throw new Error('NOT_A_GIT_REPOSITORY');

  // Verify the integration branch still points at the exact approved commit.
  const { stdout: actualIntegrationHead } = await git(repo.rootPath, ['rev-parse', integrationBranch]);
  if (expectedHeadCommit && actualIntegrationHead !== expectedHeadCommit) {
    const err = new Error('Integration branch commit changed since approval');
    err.code = 'MERGE_COMMIT_MISMATCH';
    throw err;
  }

  // Protect user's uncommitted modifications in the main working tree (T07).
  if (repo.isDirty) {
    const err = new Error(`Target repository has uncommitted changes (${repo.uncommittedFiles.join(', ')}); commit or stash before merging.`);
    err.code = 'DIRTY_WORKTREE_PROTECTED';
    throw err;
  }

  if (targetBranch && repo.branch !== targetBranch) {
    await git(repo.rootPath, ['checkout', targetBranch]);
  }

  await git(repo.rootPath, [
    '-c', 'user.name=Orca',
    '-c', 'user.email=super-agent@local',
    'merge', '--no-ff', '-m', `Orca approved merge: ${integrationBranch}`, integrationBranch,
  ]);
  const { stdout: mergedCommit } = await git(repo.rootPath, ['rev-parse', 'HEAD']);
  return {
    targetBranch: targetBranch || repo.branch,
    sourceBranch: integrationBranch,
    mergedCommit,
    pushed: false,
  };
}

export async function cleanupWorktree(projectRoot, worktreePath, { preserve = false } = {}) {
  if (preserve || !worktreePath) return false;
  if (projectRoot && isSameOrParentDir(worktreePath, projectRoot)) {
    return false;
  }
  const repo = await inspectRepository(projectRoot).catch(() => ({ isGit: false }));
  if (repo.isGit && repo.rootPath && isSameOrParentDir(worktreePath, repo.rootPath)) {
    return false;
  }
  if (repo.isGit) {
    await withRepoWorktreeLock(repo.rootPath, async () => {
      await git(repo.rootPath, ['worktree', 'remove', '--force', worktreePath]).catch(() => {});
    });
  }
  await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
  return true;
}

export function resolveSafeWorkspacePath(workspaceRoot, relativeOrAbsPath) {
  return assertPathWithinRoot(workspaceRoot, relativeOrAbsPath);
}

/**
 * Inspect real file changes in the project's Git working tree (staged, unstaged, untracked)
 * with +additions/-deletions stats for the Codex Desktop–style right Diff panel.
 */
export async function getWorkingTreeChanges(projectRoot) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) {
    return {
      isGit: false,
      branch: null,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      stagedCount: 0,
      unstagedCount: 0,
      hasRemote: false,
      remoteName: null,
      ahead: 0,
      behind: 0,
      branches: [],
    };
  }

  const [statusRes, remotesRes, branchesRes, aheadBehindRes] = await Promise.all([
    git(repo.rootPath, ['status', '--porcelain=v1', '-uall'], { raw: true }),
    git(repo.rootPath, ['remote']).catch(() => ({ stdout: '' })),
    git(repo.rootPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).catch(() => ({ stdout: '' })),
    git(repo.rootPath, ['rev-list', '--left-right', '--count', '@{u}...HEAD']).catch(() => ({ stdout: '' })),
  ]);

  const remotes = remotesRes.stdout ? remotesRes.stdout.split('\n').map(s => s.trim()).filter(Boolean) : [];
  const hasRemote = remotes.length > 0;
  const remoteName = remotes.includes('origin') ? 'origin' : (remotes[0] || null);
  const branches = branchesRes.stdout ? branchesRes.stdout.split('\n').map(s => s.trim()).filter(Boolean) : [];
  if (repo.branch && repo.branch !== 'HEAD' && !branches.includes(repo.branch)) {
    branches.unshift(repo.branch);
  }
  let ahead = 0;
  let behind = 0;
  if (aheadBehindRes.stdout) {
    const parts = aheadBehindRes.stdout.trim().split(/\s+/);
    if (parts.length >= 2) {
      behind = Number(parts[0]) || 0;
      ahead = Number(parts[1]) || 0;
    }
  }

  const statusOut = statusRes.stdout;
  if (!statusOut.trim()) {
    return {
      isGit: true,
      branch: repo.branch,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      stagedCount: 0,
      unstagedCount: 0,
      hasRemote,
      remoteName,
      ahead,
      behind,
      branches,
    };
  }

  const statsMap = new Map();
  const stagedStatsMap = new Map();
  const unstagedStatsMap = new Map();
  const parseNumstat = (out, targetMap) => {
    for (const line of out.split('\n').filter(Boolean)) {
      const [add, del, ...rest] = line.split('\t');
      const file = rest.join('\t');
      if (!file) continue;
      const aNum = add === '-' ? 0 : Number(add) || 0;
      const dNum = del === '-' ? 0 : Number(del) || 0;
      const prev = statsMap.get(file) || { additions: 0, deletions: 0 };
      prev.additions += aNum;
      prev.deletions += dNum;
      statsMap.set(file, prev);
      if (targetMap) {
        targetMap.set(file, { additions: aNum, deletions: dNum });
      }
    }
  };

  const [unstagedRes, stagedRes] = await Promise.all([
    git(repo.rootPath, ['diff', '--numstat']).catch(() => ({ stdout: '' })),
    git(repo.rootPath, ['diff', '--cached', '--numstat']).catch(() => ({ stdout: '' })),
  ]);
  parseNumstat(unstagedRes.stdout, unstagedStatsMap);
  parseNumstat(stagedRes.stdout, stagedStatsMap);

  const files = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let stagedCount = 0;
  let unstagedCount = 0;

  for (const rawLine of statusOut.split('\n').filter(Boolean)) {
    const code = rawLine.slice(0, 2);
    const indexStatus = code[0] || ' ';
    const worktreeStatus = code[1] || ' ';
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(' -> ')) filePath = filePath.split(' -> ').pop().trim();
    if (filePath.startsWith('"') && filePath.endsWith('"')) filePath = filePath.slice(1, -1);

    let status = 'M';
    if (code === '??') status = 'U';
    else if (code.includes('A')) status = 'A';
    else if (code.includes('D')) status = 'D';
    else if (code.includes('R')) status = 'R';

    const staged = indexStatus !== ' ' && indexStatus !== '?';
    const unstaged = worktreeStatus !== ' ' || code === '??';
    if (staged) stagedCount += 1;
    if (unstaged) unstagedCount += 1;

    const st = statsMap.get(filePath) || { additions: 0, deletions: 0 };
    const stagedStat = stagedStatsMap.get(filePath) || { additions: 0, deletions: 0 };
    const unstagedStat = unstagedStatsMap.get(filePath) || { additions: 0, deletions: 0 };
    totalAdditions += st.additions;
    totalDeletions += st.deletions;
    files.push({
      path: filePath,
      status,
      indexStatus,
      worktreeStatus,
      staged,
      unstaged,
      additions: st.additions,
      deletions: st.deletions,
      stagedAdditions: stagedStat.additions,
      stagedDeletions: stagedStat.deletions,
      unstagedAdditions: unstagedStat.additions,
      unstagedDeletions: unstagedStat.deletions,
    });
  }

  return {
    isGit: true,
    branch: repo.branch,
    files,
    totalAdditions,
    totalDeletions,
    stagedCount,
    unstagedCount,
    hasRemote,
    remoteName,
    ahead,
    behind,
    branches,
  };
}

/**
 * Read a single file's unified diff from the Git working tree (or new untracked file preview).
 */
export async function getWorkingTreeFileDiff(projectRoot, filePath, options = {}) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) return { path: filePath, diff: '' };
  const safeAbs = assertPathWithinRoot(repo.rootPath, filePath);
  const relPath = path.relative(repo.rootPath, safeAbs);
  const scope = options?.scope === 'staged' || options?.scope === 'unstaged' ? options.scope : 'all';

  let diff = '';
  if (scope === 'staged') {
    const res = await git(repo.rootPath, ['diff', '--cached', '--', relPath]).catch(() => ({ stdout: '' }));
    diff = res.stdout;
  } else if (scope === 'unstaged') {
    const res = await git(repo.rootPath, ['diff', '--', relPath]).catch(() => ({ stdout: '' }));
    diff = res.stdout;
  } else if (repo.headCommit) {
    const res = await git(repo.rootPath, ['diff', 'HEAD', '--', relPath]).catch(() => ({ stdout: '' }));
    diff = res.stdout;
  } else {
    const res = await git(repo.rootPath, ['diff', '--cached', '--', relPath]).catch(() => ({ stdout: '' }));
    diff = res.stdout;
  }

  if (!diff && scope !== 'staged') {
    // Only use --no-index when relPath is genuinely untracked (not already staged/tracked).
    const untrackedCheck = await git(repo.rootPath, ['ls-files', '--others', '--exclude-standard', '--', relPath]).catch(() => ({ stdout: '' }));
    if (untrackedCheck.stdout.trim()) {
      try {
        await execFileAsync('git', ['diff', '--no-index', '--', '/dev/null', relPath], {
          cwd: repo.rootPath,
          maxBuffer: 2 * 1024 * 1024,
        });
      } catch (err) {
        if (typeof err?.stdout === 'string' && err.stdout.trim()) {
          diff = err.stdout.trim();
        }
      }
    }
  }

  return { path: relPath, scope, diff: diff.slice(0, 60000) };
}

function normalizeSafeRelPaths(rootPath, filePaths) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return null;
  const out = [];
  for (const fp of filePaths) {
    if (typeof fp !== 'string' || !fp.trim()) continue;
    const safeAbs = assertPathWithinRoot(rootPath, fp.trim());
    const rel = path.relative(rootPath, safeAbs);
    if (rel) out.push(rel);
  }
  return out.length ? out : null;
}

function resolveBatchPathsInput(rootPath, input) {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    if (input.all === true) return { mode: 'all', relPaths: null };
    if (Array.isArray(input.paths)) {
      if (input.paths.length === 0) return { mode: 'noop', relPaths: null };
      const relPaths = normalizeSafeRelPaths(rootPath, input.paths);
      return relPaths ? { mode: 'paths', relPaths } : { mode: 'noop', relPaths: null };
    }
    return { mode: 'noop', relPaths: null };
  }
  if (Array.isArray(input)) {
    if (input.length === 0) return { mode: 'noop', relPaths: null };
    const relPaths = normalizeSafeRelPaths(rootPath, input);
    return relPaths ? { mode: 'paths', relPaths } : { mode: 'noop', relPaths: null };
  }
  return { mode: 'all', relPaths: null };
}

export async function stageWorkingTreeFiles(projectRoot, input = null) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) throw new Error('NOT_A_GIT_REPOSITORY');
  const resolved = resolveBatchPathsInput(repo.rootPath, input);
  if (resolved.mode === 'noop') {
    return getWorkingTreeChanges(repo.rootPath);
  }
  if (resolved.mode === 'paths') {
    await git(repo.rootPath, ['add', '--', ...resolved.relPaths]);
  } else {
    await git(repo.rootPath, ['add', '-A']);
  }
  return getWorkingTreeChanges(repo.rootPath);
}

export async function unstageWorkingTreeFiles(projectRoot, input = null) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) throw new Error('NOT_A_GIT_REPOSITORY');
  const resolved = resolveBatchPathsInput(repo.rootPath, input);
  if (resolved.mode === 'noop') {
    return getWorkingTreeChanges(repo.rootPath);
  }
  if (repo.headCommit) {
    if (resolved.mode === 'paths') {
      await git(repo.rootPath, ['reset', 'HEAD', '--', ...resolved.relPaths]);
    } else {
      await git(repo.rootPath, ['reset', 'HEAD']);
    }
  } else if (resolved.mode === 'paths') {
    await git(repo.rootPath, ['rm', '-r', '--cached', '--ignore-unmatch', '--', ...resolved.relPaths]);
  } else {
    await git(repo.rootPath, ['rm', '-r', '--cached', '--ignore-unmatch', '.']);
  }
  return getWorkingTreeChanges(repo.rootPath);
}

export async function discardWorkingTreeFile(projectRoot, filePath) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) throw new Error('NOT_A_GIT_REPOSITORY');
  const safeAbs = assertPathWithinRoot(repo.rootPath, filePath);
  const relPath = path.relative(repo.rootPath, safeAbs);
  if (!relPath) throw new Error('INVALID_FILE_PATH');

  const { stdout: statusOut } = await git(repo.rootPath, ['status', '--porcelain=v1', '--', relPath], { raw: true });
  const line = statusOut.split('\n').find(Boolean) || '';
  const code = line.slice(0, 2);

  if (code === '??') {
    await rm(safeAbs, { recursive: true, force: true });
  } else {
    let existsInHead = false;
    if (repo.headCommit) {
      try {
        await git(repo.rootPath, ['cat-file', '-e', `HEAD:${relPath}`]);
        existsInHead = true;
      } catch {}
    }
    if (existsInHead) {
      await git(repo.rootPath, ['checkout', 'HEAD', '--', relPath]);
    } else {
      await git(repo.rootPath, ['rm', '-f', '--ignore-unmatch', '--', relPath]);
      await rm(safeAbs, { recursive: true, force: true }).catch(() => {});
    }
  }
  invalidateProjectFileCache(repo.rootPath);
  return getWorkingTreeChanges(repo.rootPath);
}

export async function commitWorkingTree(projectRoot, input) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) throw new Error('NOT_A_GIT_REPOSITORY');
  const rawMessage = (input && typeof input === 'object') ? input.message : input;
  const stageAllIfEmpty = Boolean(input && typeof input === 'object' && input.stageAllIfEmpty);
  const cleanMsg = String(rawMessage ?? '').replace(/\x00/g, '').trim().slice(0, 2000);
  if (!cleanMsg) throw new Error('请输入提交说明（Commit Message）');

  let { stdout: stagedFiles } = await git(repo.rootPath, ['diff', '--cached', '--name-only']);
  if (!stagedFiles.trim() && stageAllIfEmpty) {
    await git(repo.rootPath, ['add', '-A']);
    ({ stdout: stagedFiles } = await git(repo.rootPath, ['diff', '--cached', '--name-only']));
  }
  if (!stagedFiles.trim()) {
    throw new Error('暂存区为空，请先暂存至少一个改动文件再提交');
  }

  const authorArgs = [];
  const hasName = await git(repo.rootPath, ['config', 'user.name']).then(r => Boolean(r.stdout)).catch(() => false);
  const hasEmail = await git(repo.rootPath, ['config', 'user.email']).then(r => Boolean(r.stdout)).catch(() => false);
  if (!hasName) authorArgs.push('-c', 'user.name=Orca User');
  if (!hasEmail) authorArgs.push('-c', 'user.email=orca@local');

  await git(repo.rootPath, [...authorArgs, 'commit', '-m', cleanMsg]);
  const { stdout: commitSha } = await git(repo.rootPath, ['rev-parse', 'HEAD']);
  const changes = await getWorkingTreeChanges(repo.rootPath);
  return {
    ok: true,
    commitSha,
    branch: changes.branch || repo.branch,
    message: cleanMsg,
    changes,
  };
}

export async function switchOrCreateGitBranch(projectRoot, { branch, create = false } = {}) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) throw new Error('NOT_A_GIT_REPOSITORY');
  const cleanBranch = String(branch ?? '').trim();
  if (!cleanBranch || cleanBranch.length > 120) throw new Error('无效的分支名称');
  await git(repo.rootPath, ['check-ref-format', '--branch', cleanBranch]);
  if (create) {
    await git(repo.rootPath, ['checkout', '-b', cleanBranch]);
  } else {
    await git(repo.rootPath, ['checkout', cleanBranch]);
  }
  invalidateProjectFileCache(repo.rootPath);
  return {
    ok: true,
    branch: cleanBranch,
    changes: await getWorkingTreeChanges(repo.rootPath),
    repo: await inspectRepository(repo.rootPath),
  };
}

export async function pushCurrentBranchExplicit(projectRoot, { remote = null } = {}) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) throw new Error('NOT_A_GIT_REPOSITORY');
  if (!repo.branch || repo.branch === 'HEAD') {
    throw new Error('当前处于游离 HEAD 状态，请先切换到具体分支后再推送');
  }
  const { stdout: remoteOut } = await git(repo.rootPath, ['remote']);
  const remotes = remoteOut ? remoteOut.split('\n').map(s => s.trim()).filter(Boolean) : [];
  if (!remotes.length) {
    throw new Error('当前仓库尚未配置远端（git remote）');
  }
  const targetRemote = (remote && remotes.includes(remote))
    ? remote
    : (remotes.includes('origin') ? 'origin' : remotes[0]);

  const hasUpstream = await git(repo.rootPath, ['rev-parse', '--abbrev-ref', '@{u}']).then(() => true).catch(() => false);
  const pushArgs = hasUpstream
    ? ['push']
    : ['push', '-u', targetRemote, repo.branch];
  const { stdout, stderr } = await git(repo.rootPath, pushArgs);
  return {
    ok: true,
    remote: targetRemote,
    branch: repo.branch,
    output: [stdout, stderr].filter(Boolean).join('\n').trim(),
    changes: await getWorkingTreeChanges(repo.rootPath),
  };
}

export async function buildFallbackCommitMessage(projectRoot, { onlyStaged = false } = {}) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) return '';
  let { stdout } = await git(repo.rootPath, ['diff', '--cached', '--name-status']).catch(() => ({ stdout: '' }));
  if (!stdout.trim() && !onlyStaged) {
    const { stdout: statusOut } = await git(repo.rootPath, ['status', '--porcelain=v1'], { raw: true }).catch(() => ({ stdout: '' }));
    stdout = statusOut;
  }
  if (!stdout.trim()) return '';
  const lines = stdout.split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return '';

  const names = [];
  const actions = new Set();
  for (const line of lines) {
    const parts = line.split(/\s+/);
    const code = parts[0] || 'M';
    const rawFile = parts.slice(1).join(' ').split(' -> ').pop() || '';
    const base = path.basename(rawFile.replace(/^"|"$/g, ''));
    if (base) names.push(base);
    if (code.includes('A') || code.includes('?')) actions.add('Add');
    else if (code.includes('D')) actions.add('Remove');
    else actions.add('Update');
  }

  const verb = actions.size === 1 ? [...actions][0] : 'Update';
  const preview = names.slice(0, 3).join(', ');
  const suffix = names.length > 3 ? ` (+${names.length - 3} files)` : '';
  return `${verb} ${preview || 'workspace changes'}${suffix}`.slice(0, 120);
}

function gitWithInput(cwd, args, stdinText, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GIT_TERMINAL_PROMPT: '0',
        ...(options.env ?? {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr?.on('data', d => { stderr += d.toString('utf8'); });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) {
        reject(new Error((stderr || stdout || `git ${args[0]} failed (${code})`).trim()));
        return;
      }
      resolve({ stdout, stderr });
    });
    child.stdin.end(String(stdinText ?? ''), 'utf8');
  });
}

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

/**
 * Extract a valid single-hunk unified patch string from a single-file git diff.
 */
export function buildSingleHunkPatch(fileDiffText, hunkIndex) {
  if (typeof fileDiffText !== 'string' || !fileDiffText.trim()) {
    throw new Error('EMPTY_DIFF_PATCH');
  }
  if (!Number.isInteger(hunkIndex) || hunkIndex < 0) {
    throw new Error('INVALID_HUNK_INDEX');
  }
  const lines = fileDiffText.replace(/\r\n/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const headerLines = [];
  const hunks = [];
  let currentHunk = null;

  for (const line of lines) {
    if (HUNK_HEADER_RE.test(line)) {
      if (currentHunk) hunks.push(currentHunk);
      currentHunk = [line];
    } else if (currentHunk) {
      currentHunk.push(line);
    } else {
      headerLines.push(line);
    }
  }
  if (currentHunk) hunks.push(currentHunk);

  if (hunkIndex >= hunks.length) {
    throw new Error('INVALID_HUNK_INDEX');
  }
  const hasFrom = headerLines.some(l => l.startsWith('--- '));
  const hasTo = headerLines.some(l => l.startsWith('+++ '));
  if (!hasFrom || !hasTo) {
    throw new Error('INVALID_DIFF_HEADER');
  }

  return `${[...headerLines, ...hunks[hunkIndex]].join('\n')}\n`;
}

/**
 * Stage, unstage, or discard a single diff hunk in a tracked working-tree file.
 */
export async function applyWorkingTreeHunk(projectRoot, {
  filePath,
  scope = 'unstaged',
  hunkIndex,
  action,
} = {}) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) throw new Error('NOT_A_GIT_REPOSITORY');
  if (!['stage', 'unstage', 'discard'].includes(action)) {
    throw new Error('INVALID_HUNK_ACTION');
  }
  const safeAbs = assertPathWithinRoot(repo.rootPath, filePath);
  const relPath = path.relative(repo.rootPath, safeAbs);
  if (!relPath) throw new Error('INVALID_FILE_PATH');

  if (action !== 'unstage') {
    const { stdout: untrackedOut } = await git(repo.rootPath, [
      'ls-files', '--others', '--exclude-standard', '--', relPath,
    ]).catch(() => ({ stdout: '' }));
    if (untrackedOut.trim()) {
      throw new Error('未跟踪的新文件请使用整文件暂存或删除');
    }
  }

  const diffArgs = action === 'unstage'
    ? ['diff', '--cached', '--no-color', '--', relPath]
    : ['diff', '--no-color', '--', relPath];
  const { stdout: rawDiff } = await git(repo.rootPath, diffArgs, { raw: true });
  const singlePatch = buildSingleHunkPatch(rawDiff, hunkIndex);

  const applyArgs = action === 'stage'
    ? ['apply', '--cached', '--unidiff-zero', '-']
    : action === 'unstage'
      ? ['apply', '--cached', '--reverse', '--unidiff-zero', '-']
      : ['apply', '--reverse', '--unidiff-zero', '-'];

  await gitWithInput(repo.rootPath, applyArgs, singlePatch);
  if (action === 'discard') {
    invalidateProjectFileCache(repo.rootPath);
  }

  const nextScope = action === 'unstage' ? 'staged' : (scope === 'staged' ? 'staged' : 'unstaged');
  const [changes, nextDiff] = await Promise.all([
    getWorkingTreeChanges(repo.rootPath),
    getWorkingTreeFileDiff(repo.rootPath, relPath, { scope: nextScope }),
  ]);
  return {
    ok: true,
    action,
    filePath: relPath,
    scope: nextScope,
    changes,
    diff: nextDiff.diff || '',
  };
}

/**
 * List all Git worktrees attached to projectRoot (main + task/manual worktrees).
 */
export async function listProjectWorktrees(projectRoot) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) {
    return { isGit: false, mainPath: null, worktrees: [] };
  }
  const canon = p => {
    try { return existsSync(p) ? realpathSync(p) : path.resolve(p); } catch { return path.resolve(p); }
  };
  const normMain = canon(repo.rootPath);
  const { stdout } = await git(repo.rootPath, ['worktree', 'list', '--porcelain'], { raw: true });
  const stanzas = stdout.split(/\r?\n\r?\n/).filter(s => s.trim());
  const parsed = [];

  for (const stanza of stanzas) {
    const entry = {
      path: '',
      head: null,
      branch: null,
      detached: false,
      bare: false,
      prunable: false,
      locked: false,
      exists: false,
      dirtyCount: 0,
      isMain: false,
      isOrcaManaged: false,
    };
    for (const line of stanza.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) entry.path = line.slice('worktree '.length).trim();
      else if (line.startsWith('HEAD ')) entry.head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch ')) {
        entry.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      }
      else if (line === 'detached') entry.detached = true;
      else if (line === 'bare') entry.bare = true;
      else if (line.startsWith('prunable')) entry.prunable = true;
      else if (line.startsWith('locked')) entry.locked = true;
    }
    if (!entry.path) continue;
    entry.isMain = canon(entry.path) === normMain;
    entry.exists = existsSync(entry.path);
    entry.isOrcaManaged = Boolean(
      (entry.branch && entry.branch.startsWith('sa/'))
      || entry.path.includes('super-agent-worktrees'),
    );
    if (!entry.isMain && entry.exists && !entry.bare) {
      const { stdout: dirtyOut } = await git(entry.path, ['status', '--porcelain=v1'], { raw: true })
        .catch(() => ({ stdout: '' }));
      entry.dirtyCount = dirtyOut ? dirtyOut.split('\n').filter(Boolean).length : 0;
    }
    parsed.push(entry);
  }

  return {
    isGit: true,
    mainPath: repo.rootPath,
    worktrees: parsed,
  };
}

/**
 * Explicitly remove a non-main Git worktree registered with projectRoot.
 */
export async function removeProjectWorktree(projectRoot, worktreePath) {
  if (typeof worktreePath !== 'string' || !worktreePath.trim()) {
    throw new Error('INVALID_WORKTREE_PATH');
  }
  const listing = await listProjectWorktrees(projectRoot);
  if (!listing.isGit) throw new Error('NOT_A_GIT_REPOSITORY');

  const canon = p => {
    try { return existsSync(p) ? realpathSync(p) : path.resolve(p); } catch { return path.resolve(p); }
  };
  const targetNorm = canon(worktreePath.trim());
  const match = listing.worktrees.find(w => canon(w.path) === targetNorm);
  if (!match) {
    throw new Error('未找到对应的 Git Worktree');
  }
  if (match.isMain) {
    throw new Error('不可移除主工作区目录');
  }

  await withRepoWorktreeLock(listing.mainPath, async () => {
    try {
      await git(listing.mainPath, ['worktree', 'remove', '--force', match.path]);
    } catch {
      await rm(match.path, { recursive: true, force: true }).catch(() => {});
    }
    await git(listing.mainPath, ['worktree', 'prune']).catch(() => {});
  });

  const nextListing = await listProjectWorktrees(projectRoot);
  return {
    ok: true,
    removedPath: match.path,
    ...nextListing,
  };
}

const IGNORED_TREE_NAMES = new Set([
  '.git',
  'node_modules',
  '.DS_Store',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'coverage',
  '.venv',
  '__pycache__',
]);

/**
 * Safely list immediate directory entries under projectRoot (guarded against symlink/path escapes).
 */
export async function listProjectTree(projectRoot, relDir = '') {
  if (!projectRoot) return { rootPath: null, dir: '', entries: [] };
  const resolvedRoot = path.resolve(projectRoot);
  const targetAbs = relDir ? assertPathWithinRoot(resolvedRoot, relDir) : resolvedRoot;
  const dirents = await readdir(targetAbs, { withFileTypes: true });
  const entries = [];
  for (const d of dirents) {
    if (IGNORED_TREE_NAMES.has(d.name)) continue;
    const childRel = path.posix.join(relDir ? relDir.replace(/\\/g, '/') : '', d.name);
    const isDir = d.isDirectory();
    const isFile = d.isFile();
    if (!isDir && !isFile) continue; // Skip symlinks/sockets/FIFOs in read-only browser
    entries.push({
      name: d.name,
      path: childRel,
      kind: isDir ? 'dir' : 'file',
    });
    if (entries.length >= 300) break;
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return {
    rootPath: resolvedRoot,
    dir: relDir ? relDir.replace(/\\/g, '/') : '',
    entries,
  };
}

/**
 * Safely read a UTF-8 text file inside projectRoot (200 KB cap, binary check, secret redaction).
 */
export async function readSafeProjectFile(projectRoot, relPath, { maxBytes = 200 * 1024 } = {}) {
  if (!projectRoot || !relPath) throw new Error('INVALID_FILE_PATH');
  const resolvedRoot = path.resolve(projectRoot);
  const canonicalRoot = existsSync(resolvedRoot) ? realpathSync(resolvedRoot) : resolvedRoot;
  const safeAbs = assertPathWithinRoot(resolvedRoot, relPath);
  const info = await stat(safeAbs);
  if (!info.isFile()) throw new Error('NOT_A_FILE');
  const buf = await readFile(safeAbs);
  const truncated = buf.length > maxBytes;
  const slice = truncated ? buf.subarray(0, maxBytes) : buf;
  // Detect binary content via NUL byte in first 8 KB.
  const sampleLen = Math.min(slice.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (slice[i] === 0) {
      return {
        path: path.relative(canonicalRoot, safeAbs),
        sizeBytes: info.size,
        binary: true,
        truncated: false,
        content: '',
      };
    }
  }
  return {
    path: path.relative(canonicalRoot, safeAbs),
    sizeBytes: info.size,
    binary: false,
    truncated,
    content: redactText(slice.toString('utf8')),
  };
}

/**
 * Safely clean up completed/merged worktrees while preserving failed/conflicted ones.
 */
export async function cleanupCompletedWorktrees(projectRoot, workspaces = [], { preserveFailed = true } = {}) {
  const cleaned = [];
  const preserved = [];
  const cleanableStatuses = new Set(['COMPLETED', 'MERGED', 'INTEGRATED']);
  for (const ws of workspaces) {
    if (!ws?.rootPath) continue;
    if (preserveFailed && !cleanableStatuses.has(ws.status)) {
      preserved.push(ws.id);
      continue;
    }
    const removed = await cleanupWorktree(projectRoot || ws.projectRoot, ws.rootPath, { preserve: false });
    if (removed) cleaned.push(ws.id);
  }
  return { cleaned, preserved };
}

/**
 * Create an isolated detached Git worktree checked out at an exact candidate commit SHA
 * for an independent verifier (e.g., Codex). Never creates a product branch or mutates main.
 */
export async function createDetachedVerificationWorktree({
  projectRoot,
  runId,
  roundNo = 1,
  commitSha,
  worktreeBaseDir = path.join(tmpdir(), 'super-agent-worktrees'),
}) {
  if (!commitSha || typeof commitSha !== 'string') {
    const err = new Error('VERIFICATION_COMMIT_REQUIRED');
    err.code = 'VERIFICATION_COMMIT_REQUIRED';
    throw err;
  }
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit || !repo.rootPath) {
    throw new Error('NOT_A_GIT_REPOSITORY');
  }
  const shortRun = String(runId || randomUUIDLike()).slice(0, 8);
  const suffix = randomUUID().slice(0, 8);
  const runDir = path.join(worktreeBaseDir, shortRun);
  await mkdir(runDir, { recursive: true });
  const verifyPath = path.join(runDir, `verify-r${Number(roundNo || 1)}-${suffix}`);

  await withRepoWorktreeLock(repo.rootPath, async () => {
    await git(repo.rootPath, ['worktree', 'add', '--detach', verifyPath, commitSha]);
  });
  const { stdout: checkedOutHead } = await git(verifyPath, ['rev-parse', 'HEAD']);
  const { stdout: expectedFull } = await git(repo.rootPath, ['rev-parse', commitSha]);
  if (!checkedOutHead || checkedOutHead !== expectedFull) {
    await git(repo.rootPath, ['worktree', 'remove', '--force', verifyPath]).catch(() => {});
    await rm(verifyPath, { recursive: true, force: true }).catch(() => {});
    const err = new Error(`Verification checkout HEAD mismatch: expected ${expectedFull}, got ${checkedOutHead}`);
    err.code = 'VERIFICATION_CHECKOUT_MISMATCH';
    throw err;
  }

  return {
    isGit: true,
    projectRoot: repo.rootPath,
    rootPath: verifyPath,
    branch: null,
    baseCommit: expectedFull,
    headCommit: checkedOutHead,
  };
}

/**
 * Move an existing detached verification worktree to a new candidate commit SHA.
 */
export async function checkoutVerificationCommit(worktreePath, commitSha) {
  if (!worktreePath || !commitSha || typeof commitSha !== 'string') {
    const err = new Error('VERIFICATION_COMMIT_REQUIRED');
    err.code = 'VERIFICATION_COMMIT_REQUIRED';
    throw err;
  }
  await git(worktreePath, ['checkout', '--detach', '--force', commitSha]);
  await git(worktreePath, ['clean', '-fd']).catch(() => {});
  const { stdout: headCommit } = await git(worktreePath, ['rev-parse', 'HEAD']);
  return { rootPath: worktreePath, headCommit };
}

/**
 * Safely remove a detached verification worktree and prune stale worktree metadata.
 */
export async function removeVerificationWorktree({ projectRoot, worktreePath } = {}) {
  if (!worktreePath) return false;
  const repo = projectRoot ? await inspectRepository(projectRoot).catch(() => ({ isGit: false })) : { isGit: false };
  if (repo.isGit && repo.rootPath) {
    await git(repo.rootPath, ['worktree', 'remove', '--force', worktreePath]).catch(() => {});
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
    await git(repo.rootPath, ['worktree', 'prune']).catch(() => {});
  } else {
    await rm(worktreePath, { recursive: true, force: true }).catch(() => {});
  }
  return true;
}

const IGNORED_SEARCH_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.turbo',
  'coverage',
]);
const projectFileSearchCache = new Map();
const FILE_SEARCH_CACHE_TTL_MS = 8000;

export function invalidateProjectFileCache(projectRoot = null) {
  if (!projectRoot) {
    projectFileSearchCache.clear();
    return;
  }
  projectFileSearchCache.delete(path.resolve(projectRoot));
}

async function scanWorkspaceFileIndex(projectRoot, { maxDepth = 6, maxEntries = 1500 } = {}) {
  if (!projectRoot || typeof projectRoot !== 'string') return [];
  const root = path.resolve(projectRoot);
  const cached = projectFileSearchCache.get(root);
  if (cached && Date.now() - cached.ts < FILE_SEARCH_CACHE_TTL_MS) {
    return cached.entries;
  }

  const entries = [];
  const queue = [{ dir: root, rel: '', depth: 0 }];
  while (queue.length > 0 && entries.length < maxEntries) {
    const cur = queue.shift();
    let dirents;
    try {
      dirents = await readdir(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const d of dirents) {
      if (d.name === '.DS_Store' || IGNORED_SEARCH_DIRS.has(d.name)) continue;
      if (d.isSymbolicLink()) continue;
      const relPath = cur.rel ? `${cur.rel}/${d.name}` : d.name;
      const kind = d.isDirectory() ? 'dir' : 'file';
      entries.push({ path: relPath, name: d.name, kind });
      if (entries.length >= maxEntries) break;
      if (d.isDirectory() && cur.depth < maxDepth) {
        queue.push({ dir: path.join(cur.dir, d.name), rel: relPath, depth: cur.depth + 1 });
      }
    }
  }

  projectFileSearchCache.set(root, { ts: Date.now(), entries });
  return entries;
}

export async function searchProjectFiles(projectRoot, query = '', { limit = 120 } = {}) {
  const safeRoot = typeof projectRoot === 'string' && projectRoot.trim() ? path.resolve(projectRoot.trim()) : null;
  if (!safeRoot) return { rootPath: null, files: [] };
  const all = await scanWorkspaceFileIndex(safeRoot);
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  const maxItems = Math.min(300, Math.max(1, Number(limit) || 120));
  if (!q) {
    return { rootPath: safeRoot, files: all.slice(0, maxItems) };
  }
  const matched = [];
  for (const item of all) {
    if (item.path.toLowerCase().includes(q) || item.name.toLowerCase().includes(q)) {
      matched.push(item);
      if (matched.length >= maxItems) break;
    }
  }
  return { rootPath: safeRoot, files: matched };
}

function randomUUIDLike() {
  return Math.random().toString(16).slice(2, 10);
}

const GITHUB_SHORTHAND_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]+(?:\.git)?$/;
const SCP_CLONE_URL_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/;
const UNSAFE_GIT_TRANSPORT_RE = /^(?:ext|fd|remote|git\+ext)::/i;
const WEB_REPO_TRAILING_SEGMENTS = new Set(['tree', 'blob', 'commits', 'commit', 'issues', 'pull', 'pulls', 'releases', 'actions']);

/**
 * Validate a single directory/project name created under a parent directory.
 */
export function sanitizeProjectName(name) {
  if (typeof name !== 'string') {
    const err = new Error('项目名称无效');
    err.code = 'INVALID_PROJECT_NAME';
    throw err;
  }
  const clean = name.trim();
  if (!clean || clean.length > 120 || clean === '.' || clean === '..' || /[/\\\0\x00-\x1f]/.test(clean)) {
    const err = new Error('项目名称不能包含路径分隔符、控制字符或为空');
    err.code = 'INVALID_PROJECT_NAME';
    throw err;
  }
  return clean;
}

/**
 * Validate and normalize a remote Git URL (or GitHub owner/repo shorthand).
 */
export function normalizeCloneUrl(rawInput, { allowLocalPath = false } = {}) {
  if (typeof rawInput !== 'string') {
    const err = new Error('请输入有效的 Git 仓库地址');
    err.code = 'INVALID_CLONE_URL';
    throw err;
  }
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 1024 || trimmed.startsWith('-') || /[\s\x00-\x1f]/.test(trimmed)) {
    const err = new Error('Git 仓库地址格式无效或包含非法字符');
    err.code = 'INVALID_CLONE_URL';
    throw err;
  }
  if (UNSAFE_GIT_TRANSPORT_RE.test(trimmed)) {
    const err = new Error('出于安全限制，不允许使用该 Git 传输协议');
    err.code = 'UNSAFE_CLONE_URL';
    throw err;
  }
  if (GITHUB_SHORTHAND_RE.test(trimmed)) {
    const withGit = trimmed.endsWith('.git') ? trimmed : `${trimmed}.git`;
    return `https://github.com/${withGit}`;
  }
  if (SCP_CLONE_URL_RE.test(trimmed)) {
    return trimmed;
  }
  if (/^file:\/\//i.test(trimmed) || path.isAbsolute(trimmed)) {
    if (!allowLocalPath) {
      const err = new Error('拉取远程仓库仅支持 HTTPS / SSH / Git 地址或 owner/repo');
      err.code = 'UNSAFE_CLONE_URL';
      throw err;
    }
    return trimmed;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    const err = new Error('Git 仓库地址格式无效');
    err.code = 'INVALID_CLONE_URL';
    throw err;
  }
  const proto = parsed.protocol.toLowerCase();
  if (!['https:', 'http:', 'ssh:', 'git:'].includes(proto) || !parsed.hostname) {
    const err = new Error('不支持的 Git 仓库协议');
    err.code = 'UNSAFE_CLONE_URL';
    throw err;
  }
  if (proto === 'https:' || proto === 'http:') {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length >= 3 && WEB_REPO_TRAILING_SEGMENTS.has(segments[2].toLowerCase())) {
      parsed.pathname = `/${segments[0]}/${segments[1]}`;
    }
    parsed.search = '';
    parsed.hash = '';
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Derive a clean folder leaf name from a normalized or raw Git URL.
 */
export function inferCloneFolderName(urlOrRepo) {
  const raw = typeof urlOrRepo === 'string' ? urlOrRepo.trim() : '';
  if (!raw) return '';
  const noQuery = raw.split(/[?#]/, 1)[0] || '';
  const hasScheme = noQuery.includes('://');
  const pathPart = hasScheme ? noQuery.slice(noQuery.indexOf('://') + 3) : noQuery;
  const segments = pathPart.split(/[/\\:]+/).filter(Boolean);
  if ((hasScheme || SCP_CLONE_URL_RE.test(noQuery)) && segments.length < 2) {
    return '';
  }
  const leaf = (segments.at(-1) || '').trim();
  if (!leaf || leaf === '.' || leaf === '..') return '';
  if ((hasScheme || SCP_CLONE_URL_RE.test(noQuery)) && segments.length === 2 && /^\d+$/.test(leaf)) {
    return '';
  }
  const stripped = leaf.endsWith('.git') ? leaf.slice(0, -4) : leaf;
  if (!stripped || stripped === '.' || stripped === '..' || /[/\\\0\x00-\x1f]/.test(stripped)) {
    return '';
  }
  return stripped;
}

/**
 * Create a new local project directory under parentDir and optionally initialize Git.
 */
export async function createLocalProject({ parentDir, name, initGit = true } = {}) {
  if (typeof parentDir !== 'string' || !parentDir.trim() || !path.isAbsolute(parentDir.trim())) {
    const err = new Error('请选择有效的本地父目录');
    err.code = 'PARENT_DIR_NOT_FOUND';
    throw err;
  }
  const resolvedParent = path.resolve(parentDir.trim());
  const parentInfo = await stat(resolvedParent).catch(() => null);
  if (!parentInfo?.isDirectory()) {
    const err = new Error('所选父目录不存在');
    err.code = 'PARENT_DIR_NOT_FOUND';
    throw err;
  }

  const cleanName = sanitizeProjectName(name);
  const targetDir = assertPathWithinRoot(resolvedParent, cleanName);
  if (existsSync(targetDir)) {
    const err = new Error(`目标目录已存在：${targetDir}`);
    err.code = 'PROJECT_ALREADY_EXISTS';
    throw err;
  }

  await mkdir(targetDir, { recursive: false });
  if (initGit) {
    try {
      await git(targetDir, ['init', '-b', 'main']);
    } catch {
      await git(targetDir, ['init']);
    }
  }
  invalidateProjectFileCache(targetDir);
  return inspectRepository(targetDir);
}

/**
 * Clone a remote (or local fixture when allowLocalPath=true) Git repository into parentDir.
 */
export async function cloneRemoteRepository({
  url,
  parentDir,
  folderName = '',
  shallow = false,
  onProgress = null,
  signal = null,
  allowLocalPath = false,
} = {}) {
  const normalizedUrl = normalizeCloneUrl(url, { allowLocalPath });
  if (typeof parentDir !== 'string' || !parentDir.trim() || !path.isAbsolute(parentDir.trim())) {
    const err = new Error('请选择有效的本地保存目录');
    err.code = 'PARENT_DIR_NOT_FOUND';
    throw err;
  }
  const resolvedParent = path.resolve(parentDir.trim());
  const parentInfo = await stat(resolvedParent).catch(() => null);
  if (!parentInfo?.isDirectory()) {
    const err = new Error('所选保存目录不存在');
    err.code = 'PARENT_DIR_NOT_FOUND';
    throw err;
  }

  const rawLeaf = typeof folderName === 'string' && folderName.trim()
    ? folderName.trim()
    : inferCloneFolderName(normalizedUrl);
  const cleanLeaf = sanitizeProjectName(rawLeaf);
  const targetDir = assertPathWithinRoot(resolvedParent, cleanLeaf);
  if (existsSync(targetDir)) {
    const err = new Error(`目标目录已存在：${targetDir}`);
    err.code = 'PROJECT_ALREADY_EXISTS';
    throw err;
  }

  const cloneArgs = ['clone', '--progress'];
  if (shallow) cloneArgs.push('--depth', '1');
  cloneArgs.push('--', normalizedUrl, targetDir);

  const safeEnv = {
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
  for (const key of [
    'PATH', 'HOME', 'USER', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID',
    'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
    'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
  ]) {
    if (process.env[key]) safeEnv[key] = process.env[key];
  }

  await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error('已取消拉取远程仓库');
      abortErr.code = 'CLONE_CANCELLED';
      reject(abortErr);
      return;
    }

    const child = spawn('git', cloneArgs, {
      cwd: resolvedParent,
      env: safeEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const tailLines = [];
    let settled = false;
    let killTimer = null;

    const pushLine = rawLine => {
      const line = String(rawLine || '').trim();
      if (!line) return;
      tailLines.push(line);
      if (tailLines.length > 20) tailLines.shift();
      if (typeof onProgress === 'function') {
        const pctMatch = line.match(/(\d{1,3})%/);
        const percent = pctMatch ? Math.min(100, Math.max(0, Number(pctMatch[1]))) : null;
        try {
          onProgress({ line: redactText(line), percent });
        } catch {}
      }
    };

    const handleChunk = chunk => {
      const parts = chunk.toString('utf8').split(/[\r\n]+/);
      for (const part of parts) pushLine(part);
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);

    const onAbort = () => {
      if (settled) return;
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 1500);
      if (killTimer.unref) killTimer.unref();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
    };

    child.once('error', err => {
      if (settled) return;
      settled = true;
      cleanup();
      rm(targetDir, { recursive: true, force: true }).catch(() => {});
      reject(err);
    });

    child.once('close', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted || sig === 'SIGTERM' || sig === 'SIGKILL') {
        rm(targetDir, { recursive: true, force: true }).catch(() => {});
        const abortErr = new Error('已取消拉取远程仓库');
        abortErr.code = 'CLONE_CANCELLED';
        reject(abortErr);
        return;
      }
      if (code !== 0) {
        rm(targetDir, { recursive: true, force: true }).catch(() => {});
        const detail = redactText(tailLines.slice(-4).join(' | '));
        const err = new Error(detail ? `Git 拉取失败：${detail}` : `Git 拉取失败 (exit ${code})`);
        err.code = 'GIT_CLONE_FAILED';
        reject(err);
        return;
      }
      resolve();
    });
  });

  invalidateProjectFileCache(targetDir);
  return {
    repo: await inspectRepository(targetDir),
    remoteUrl: normalizedUrl,
    targetDir,
  };
}

/**
 * Produce a concise, strictly factual summary of `projectRoot` (Git state and
 * top-level entries) so planning agents can reason case-by-case without framework
 * or role hardcoding. Read-only; never mutates Git or filesystem state.
 */
export async function summarizeWorkspaceForPlanner(projectRoot) {
  if (!projectRoot) return '';
  const resolved = path.resolve(projectRoot);
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) return '';

  const repo = await inspectRepository(resolved).catch(() => ({
    isGit: false,
    branch: null,
    headCommit: null,
    isDirty: false,
    uncommittedFiles: [],
  }));

  let gitSummary;
  if (!repo.isGit) {
    gitSummary = '普通目录（非 Git 仓库，将直接在当前目录写入）';
  } else if (!repo.headCommit) {
    gitSummary = `Git 仓库（分支 ${repo.branch || 'HEAD'}，尚无提交；调度写入任务时会自动创建空根提交并在隔离 worktree 中工作）`;
  } else {
    const dirtyNote = repo.isDirty
      ? `，当前主工作区有 ${repo.uncommittedFiles.length} 项未提交改动`
      : '，工作区干净';
    gitSummary = `Git 仓库（分支 ${repo.branch || 'HEAD'} @ ${repo.headCommit.slice(0, 7)}${dirtyNote}）`;
  }

  let entriesSummary = '无法读取目录内容';
  try {
    const dirents = await readdir(resolved, { withFileTypes: true });
    const visible = dirents
      .filter(d => d.name !== '.git')
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    if (visible.length === 0) {
      entriesSummary = '空目录（尚无任何项目文件）';
    } else {
      const limit = 25;
      const shown = visible.slice(0, limit).map(d => (d.isDirectory() ? `${d.name}/` : d.name));
      entriesSummary = visible.length > limit
        ? `${shown.join(', ')} 等共 ${visible.length} 项`
        : shown.join(', ');
    }
  } catch {
    entriesSummary = '目录不可读';
  }

  return `工作区概况（${resolved}）：${gitSummary}；顶层内容：${entriesSummary}。`;
}
