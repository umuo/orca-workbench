import {
  createPullRequest,
  getFailedCiLogs,
  getPrWorkbenchStatus,
} from '../pr-workbench.mjs';

export function registerGitPrIpc({
  handle,
  getActiveProjectRoot,
  openExternal,
}) {
  handle('git:pr_status', async () => {
    const projectRoot = getActiveProjectRoot?.();
    if (!projectRoot) {
      return {
        isGit: false,
        branch: null,
        baseBranch: 'main',
        hasRemote: false,
        remoteName: null,
        remoteInfo: null,
        commitsAheadOfBase: 0,
        hasGh: false,
        ghAuthenticated: false,
        pr: null,
        compareUrl: null,
        error: null,
      };
    }
    return getPrWorkbenchStatus(projectRoot);
  });

  handle('git:pr_create', async (payload = {}) => {
    const projectRoot = getActiveProjectRoot?.();
    if (!projectRoot) throw new Error('尚未选择本地项目目录');
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    return createPullRequest(projectRoot, {
      title: safePayload.title,
      body: safePayload.body,
      base: safePayload.base,
      draft: Boolean(safePayload.draft),
    });
  });

  handle('git:pr_failed_logs', async (payload = {}) => {
    const projectRoot = getActiveProjectRoot?.();
    if (!projectRoot) return { ok: false, text: '', reason: '尚未选择本地项目目录' };
    const safePayload = payload && typeof payload === 'object' ? payload : {};
    return getFailedCiLogs(projectRoot, {
      prNumber: safePayload.prNumber ?? null,
      maxChars: safePayload.maxChars ?? 6000,
    });
  });

  handle('git:open_external_url', async url => {
    if (typeof url !== 'string' || !/^https?:\/\/[^\s]{4,2000}$/i.test(url.trim())) {
      throw new Error('Invalid external URL');
    }
    if (typeof openExternal !== 'function') {
      throw new Error('openExternal handler unavailable');
    }
    await openExternal(url.trim());
    return { ok: true };
  });
}
