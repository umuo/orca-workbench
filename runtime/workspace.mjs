import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { assertPathWithinRoot, computeSha256, redactText } from './policy.mjs';

const execFileAsync = promisify(execFile);

async function git(cwd, args, options = {}) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_TERMINAL_PROMPT: '0',
      ...(options.env ?? {}),
    },
  });
  return { stdout: options.raw ? stdout : stdout.trim(), stderr: stderr.trim() };
}

export async function inspectRepository(projectRoot) {
  if (!projectRoot) {
    return { isGit: false, rootPath: null, branch: null, headCommit: null, isDirty: false, uncommittedFiles: [] };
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
    const uncommittedFiles = statusOut
      ? statusOut.split('\n').filter(Boolean).map(line => line.slice(3).trim())
      : [];
    return {
      isGit: true,
      rootPath: topLevel,
      branch,
      headCommit,
      isDirty: uncommittedFiles.length > 0,
      uncommittedFiles,
    };
  } catch {
    return {
      isGit: false,
      rootPath: resolved,
      branch: null,
      headCommit: null,
      isDirty: false,
      uncommittedFiles: [],
    };
  }
}

export async function createTaskWorktree({
  projectRoot,
  runId,
  planKey,
  baseCommit,
  worktreeBaseDir = path.join(tmpdir(), 'super-agent-worktrees'),
}) {
  const repo = await inspectRepository(projectRoot);
  const shortRun = runId.slice(0, 8);
  const safeKey = planKey.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32);
  const runDir = path.join(worktreeBaseDir, shortRun);
  await mkdir(runDir, { recursive: true });

  if (!repo.isGit || !repo.headCommit) {
    const taskDir = path.join(runDir, `${safeKey}-${Date.now()}`);
    await mkdir(taskDir, { recursive: true });
    return {
      isGit: false,
      projectRoot: repo.rootPath || projectRoot,
      rootPath: taskDir,
      branch: null,
      baseCommit: null,
      headCommit: null,
    };
  }

  const base = baseCommit || repo.headCommit;
  const suffix = Math.random().toString(36).slice(2, 6);
  const branch = `sa/${shortRun}/${safeKey}-${suffix}`;
  const worktreePath = path.join(runDir, `${safeKey}-${suffix}`);

  await git(repo.rootPath, ['worktree', 'add', '-b', branch, worktreePath, base]);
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
  const suffix = Math.random().toString(36).slice(2, 6);
  const integrationBranch = `sa/${shortRun}/integrate-${suffix}`;
  const runDir = path.join(worktreeBaseDir, shortRun);
  await mkdir(runDir, { recursive: true });
  const integrationPath = path.join(runDir, `integrate-${suffix}`);
  const base = baseCommit || repo.headCommit;

  await git(repo.rootPath, ['worktree', 'add', '-b', integrationBranch, integrationPath, base]);

  const mergedBranches = [];
  for (const branch of branches) {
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
  const repo = await inspectRepository(projectRoot).catch(() => ({ isGit: false }));
  if (repo.isGit) {
    await git(repo.rootPath, ['worktree', 'remove', '--force', worktreePath]).catch(() => {});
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
    return { isGit: false, branch: null, files: [], totalAdditions: 0, totalDeletions: 0 };
  }

  const { stdout: statusOut } = await git(repo.rootPath, ['status', '--porcelain=v1', '-uall'], { raw: true });
  if (!statusOut.trim()) {
    return { isGit: true, branch: repo.branch, files: [], totalAdditions: 0, totalDeletions: 0 };
  }

  const statsMap = new Map();
  const parseNumstat = out => {
    for (const line of out.split('\n').filter(Boolean)) {
      const [add, del, ...rest] = line.split('\t');
      const file = rest.join('\t');
      if (!file) continue;
      const prev = statsMap.get(file) || { additions: 0, deletions: 0 };
      prev.additions += add === '-' ? 0 : Number(add) || 0;
      prev.deletions += del === '-' ? 0 : Number(del) || 0;
      statsMap.set(file, prev);
    }
  };

  const unstaged = await git(repo.rootPath, ['diff', '--numstat']).catch(() => ({ stdout: '' }));
  const staged = await git(repo.rootPath, ['diff', '--cached', '--numstat']).catch(() => ({ stdout: '' }));
  parseNumstat(unstaged.stdout);
  parseNumstat(staged.stdout);

  const files = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const rawLine of statusOut.split('\n').filter(Boolean)) {
    const code = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(' -> ')) filePath = filePath.split(' -> ').pop().trim();
    if (filePath.startsWith('"') && filePath.endsWith('"')) filePath = filePath.slice(1, -1);

    let status = 'M';
    if (code === '??') status = 'U';
    else if (code.includes('A')) status = 'A';
    else if (code.includes('D')) status = 'D';
    else if (code.includes('R')) status = 'R';

    const st = statsMap.get(filePath) || { additions: 0, deletions: 0 };
    totalAdditions += st.additions;
    totalDeletions += st.deletions;
    files.push({ path: filePath, status, additions: st.additions, deletions: st.deletions });
  }

  return {
    isGit: true,
    branch: repo.branch,
    files,
    totalAdditions,
    totalDeletions,
  };
}

/**
 * Read a single file's unified diff from the Git working tree (or new untracked file preview).
 */
export async function getWorkingTreeFileDiff(projectRoot, filePath) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) return { path: filePath, diff: '' };
  const safeAbs = assertPathWithinRoot(repo.rootPath, filePath);
  const relPath = path.relative(repo.rootPath, safeAbs);

  // Try tracked diff against HEAD first (covers both staged + unstaged changes).
  let diff = '';
  if (repo.headCommit) {
    const res = await git(repo.rootPath, ['diff', 'HEAD', '--', relPath]).catch(() => ({ stdout: '' }));
    diff = res.stdout;
  } else {
    const res = await git(repo.rootPath, ['diff', '--cached', '--', relPath]).catch(() => ({ stdout: '' }));
    diff = res.stdout;
  }

  if (!diff) {
    // Untracked file: generate unified diff via git diff --no-index or synthetic preview.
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

  return { path: relPath, diff: diff.slice(0, 60000) };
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
        path: path.relative(resolvedRoot, safeAbs),
        sizeBytes: info.size,
        binary: true,
        truncated: false,
        content: '',
      };
    }
  }
  return {
    path: path.relative(resolvedRoot, safeAbs),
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
  const suffix = Math.random().toString(36).slice(2, 6);
  const runDir = path.join(worktreeBaseDir, shortRun);
  await mkdir(runDir, { recursive: true });
  const verifyPath = path.join(runDir, `verify-r${Number(roundNo || 1)}-${suffix}`);

  await git(repo.rootPath, ['worktree', 'add', '--detach', verifyPath, commitSha]);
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
