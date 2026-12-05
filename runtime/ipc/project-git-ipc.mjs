import {
  applyWorkingTreeHunk,
  buildFallbackCommitMessage,
  commitWorkingTree,
  discardWorkingTreeFile,
  getWorkingTreeChanges,
  getWorkingTreeFileDiff,
  inspectRepository,
  listProjectTree,
  listProjectWorktrees,
  pushCurrentBranchExplicit,
  readSafeProjectFile,
  removeProjectWorktree,
  searchProjectFiles,
  stageWorkingTreeFiles,
  switchOrCreateGitBranch,
  unstageWorkingTreeFiles,
} from '../workspace.mjs';

export function registerProjectGitIpc({
  handle,
  getActiveProjectRoot,
  emitWorkspaceChanged,
}) {
  handle('project:inspect', () => inspectRepository(getActiveProjectRoot()));
  handle('project:changes', () => getWorkingTreeChanges(getActiveProjectRoot()));
  handle('project:file_diff', (filePath, opts = {}) => {
    if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 512) {
      throw new Error('Invalid file path');
    }
    return getWorkingTreeFileDiff(getActiveProjectRoot(), filePath, opts && typeof opts === 'object' ? opts : {});
  });
  handle('project:apply_hunk', async (payload = {}) => {
    const filePath = payload?.filePath;
    if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 512) {
      throw new Error('Invalid file path');
    }
    const res = await applyWorkingTreeHunk(getActiveProjectRoot(), {
      filePath: filePath.trim(),
      scope: payload?.scope,
      hunkIndex: payload?.hunkIndex,
      action: payload?.action,
    });
    emitWorkspaceChanged?.();
    return res;
  });
  handle('project:worktrees_list', () => listProjectWorktrees(getActiveProjectRoot()));
  handle('project:worktrees_remove', async worktreePath => {
    if (typeof worktreePath !== 'string' || !worktreePath.trim() || worktreePath.length > 1024) {
      throw new Error('Invalid worktree path');
    }
    const res = await removeProjectWorktree(getActiveProjectRoot(), worktreePath.trim());
    emitWorkspaceChanged?.();
    return res;
  });
  handle('project:stage', async paths => {
    const res = await stageWorkingTreeFiles(getActiveProjectRoot(), paths);
    emitWorkspaceChanged?.();
    return res;
  });
  handle('project:unstage', async paths => {
    const res = await unstageWorkingTreeFiles(getActiveProjectRoot(), paths);
    emitWorkspaceChanged?.();
    return res;
  });
  handle('project:discard', async filePath => {
    if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 512) {
      throw new Error('Invalid file path');
    }
    const res = await discardWorkingTreeFile(getActiveProjectRoot(), filePath);
    emitWorkspaceChanged?.();
    return res;
  });
  handle('project:commit', async message => {
    const res = await commitWorkingTree(getActiveProjectRoot(), message);
    emitWorkspaceChanged?.();
    return res;
  });
  handle('project:switch_branch', async (payload = {}) => {
    const res = await switchOrCreateGitBranch(getActiveProjectRoot(), payload && typeof payload === 'object' ? payload : {});
    emitWorkspaceChanged?.();
    return res;
  });
  handle('project:push_explicit', async (payload = {}) => {
    const res = await pushCurrentBranchExplicit(getActiveProjectRoot(), payload && typeof payload === 'object' ? payload : {});
    emitWorkspaceChanged?.();
    return res;
  });
  handle('project:generate_commit_msg', async (opts = {}) => {
    const fallback = await buildFallbackCommitMessage(getActiveProjectRoot(), opts && typeof opts === 'object' ? opts : {});
    return { message: fallback || 'Update project files' };
  });
  handle('project:tree', relDir => {
    const safeRel = typeof relDir === 'string' ? relDir.slice(0, 1024) : '';
    return listProjectTree(getActiveProjectRoot(), safeRel);
  });
  handle('project:read_file', relPath => {
    if (typeof relPath !== 'string' || !relPath.trim() || relPath.length > 1024) {
      throw new Error('Invalid file path');
    }
    return readSafeProjectFile(getActiveProjectRoot(), relPath);
  });
  handle('project:search_files', query =>
    searchProjectFiles(getActiveProjectRoot(), typeof query === 'string' ? query : ''),
  );
}
