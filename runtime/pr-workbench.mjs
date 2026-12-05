import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactSecrets } from './policy.mjs';
import { inspectRepository } from './workspace.mjs';

const execFileAsync = promisify(execFile);

let ghDetectCache = { checkedAt: 0, installed: false };

async function runCmd(bin, args, { cwd = undefined, timeout = 8000 } = {}) {
  return execFileAsync(bin, args, {
    cwd,
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GH_PROMPT_DISABLED: '1',
    },
  });
}

/**
 * Parse SSH / HTTPS Git remote URL into provider metadata and web base URL.
 */
export function parseGitRemoteUrl(remoteUrl) {
  if (typeof remoteUrl !== 'string') return null;
  const raw = remoteUrl.trim();
  if (!raw) return null;

  let host = '';
  let rawPath = '';

  const sshScpMatch = raw.match(/^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):([^\s]+)$/);
  if (sshScpMatch && !raw.includes('://')) {
    host = sshScpMatch[1].toLowerCase();
    rawPath = sshScpMatch[2];
  } else {
    try {
      const normalized = raw.startsWith('ssh://') ? raw.replace(/^ssh:/, 'http:') : raw;
      const u = new URL(normalized);
      host = (u.hostname || '').toLowerCase();
      rawPath = u.pathname || '';
    } catch {
      return null;
    }
  }

  const cleanPath = rawPath.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const segments = cleanPath.split('/').filter(Boolean);
  if (!host || segments.length < 2) return null;

  const repo = segments[segments.length - 1];
  const owner = segments.slice(0, -1).join('/');
  const webBaseUrl = `https://${host}/${segments.join('/')}`;
  const provider = host.includes('github')
    ? 'github'
    : (host.includes('gitlab') ? 'gitlab' : 'other');

  return {
    host,
    owner,
    repo,
    pathSegments: segments,
    webBaseUrl,
    provider,
  };
}

/**
 * Build a safe HTTPS URL for creating a PR/MR directly in the browser.
 */
export function buildComparePrUrl({ remoteInfo, baseBranch, headBranch, title = '', body = '' } = {}) {
  if (!remoteInfo?.webBaseUrl || !baseBranch || !headBranch) return null;
  if (headBranch === 'HEAD' || baseBranch === headBranch) return null;

  const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 200) : '';
  const cleanBody = typeof body === 'string' ? body.trim().slice(0, 2000) : '';

  if (remoteInfo.provider === 'gitlab') {
    const baseUrl = `${remoteInfo.webBaseUrl}/-/merge_requests/new`;
    const params = new URLSearchParams();
    params.set('merge_request[source_branch]', headBranch);
    params.set('merge_request[target_branch]', baseBranch);
    if (cleanTitle) params.set('merge_request[title]', cleanTitle);
    if (cleanBody) params.set('merge_request[description]', cleanBody);
    return `${baseUrl}?${params.toString()}`;
  }

  const encodedBase = encodeURIComponent(baseBranch);
  const encodedHead = encodeURIComponent(headBranch);
  const compareBase = `${remoteInfo.webBaseUrl}/compare/${encodedBase}...${encodedHead}`;
  if (remoteInfo.provider === 'github') {
    const params = new URLSearchParams();
    params.set('expand', '1');
    if (cleanTitle) params.set('title', cleanTitle);
    if (cleanBody) params.set('body', cleanBody);
    return `${compareBase}?${params.toString()}`;
  }
  return compareBase;
}

const FAIL_CONCLUSIONS = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'CANCELLED', 'STARTUP_FAILURE', 'STALE']);
const PASS_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

/**
 * Normalize `gh pr view --json ...` payload into consistent check counts and status fields.
 */
export function parseGhPrStatusJson(input) {
  if (!input) return null;
  let obj = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || !obj.number) return null;

  const rollup = Array.isArray(obj.statusCheckRollup) ? obj.statusCheckRollup : [];
  let passingChecksCount = 0;
  let failedChecksCount = 0;
  let pendingChecksCount = 0;

  const checks = rollup.map(item => {
    const typename = String(item?.__typename || '');
    const name = item?.name || item?.context || 'Unnamed Check';
    const workflow = item?.workflowName || '';
    const link = item?.detailsUrl || item?.targetUrl || null;

    let normalizedState = 'PENDING';
    let conclusion = String(item?.conclusion || item?.state || '').toUpperCase();

    if (typename === 'StatusContext' || (!item?.status && item?.state)) {
      const st = String(item?.state || '').toUpperCase();
      if (st === 'SUCCESS') normalizedState = 'PASS';
      else if (st === 'FAILURE' || st === 'ERROR') normalizedState = 'FAIL';
      else normalizedState = 'PENDING';
      conclusion = st || 'PENDING';
    } else {
      const status = String(item?.status || '').toUpperCase();
      const conc = String(item?.conclusion || '').toUpperCase();
      if (conc) {
        if (PASS_CONCLUSIONS.has(conc)) normalizedState = 'PASS';
        else if (FAIL_CONCLUSIONS.has(conc)) normalizedState = 'FAIL';
        else normalizedState = 'PENDING';
        conclusion = conc;
      } else if (status === 'COMPLETED') {
        normalizedState = 'PASS';
        conclusion = 'COMPLETED';
      } else {
        normalizedState = 'PENDING';
        conclusion = status || 'QUEUED';
      }
    }

    if (normalizedState === 'PASS') passingChecksCount++;
    else if (normalizedState === 'FAIL') failedChecksCount++;
    else pendingChecksCount++;

    return {
      name,
      workflow,
      state: normalizedState,
      conclusion,
      link,
    };
  });

  return {
    number: Number(obj.number),
    title: String(obj.title || ''),
    url: String(obj.url || ''),
    state: String(obj.state || 'OPEN').toUpperCase(),
    isDraft: Boolean(obj.isDraft),
    headRefName: String(obj.headRefName || ''),
    baseRefName: String(obj.baseRefName || ''),
    mergeable: String(obj.mergeable || 'UNKNOWN').toUpperCase(),
    reviewDecision: obj.reviewDecision ? String(obj.reviewDecision).toUpperCase() : '',
    checks,
    passingChecksCount,
    failedChecksCount,
    pendingChecksCount,
  };
}

export async function detectGhCli({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && ghDetectCache.checkedAt && now - ghDetectCache.checkedAt < 30000) {
    return ghDetectCache.installed;
  }
  try {
    await runCmd('gh', ['--version'], { timeout: 2500 });
    ghDetectCache = { checkedAt: now, installed: true };
    return true;
  } catch {
    ghDetectCache = { checkedAt: now, installed: false };
    return false;
  }
}

async function resolveDefaultBaseBranch(repoRoot, remoteName) {
  if (remoteName) {
    try {
      const { stdout } = await runCmd(
        'git',
        ['symbolic-ref', '--short', `refs/remotes/${remoteName}/HEAD`],
        { cwd: repoRoot, timeout: 3000 },
      );
      const ref = stdout.trim();
      const prefix = `${remoteName}/`;
      if (ref.startsWith(prefix)) return ref.slice(prefix.length);
      if (ref) return ref;
    } catch {}
  }

  for (const candidate of ['main', 'master']) {
    try {
      await runCmd('git', ['rev-parse', '--verify', '--quiet', candidate], { cwd: repoRoot, timeout: 2000 });
      return candidate;
    } catch {}
  }
  return 'main';
}

export async function getPrWorkbenchStatus(projectRoot) {
  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) {
    return {
      isGit: false,
      branch: null,
      baseBranch: 'main',
      hasRemote: false,
      remoteName: null,
      remoteInfo: null,
      commitsAheadOfBase: 0,
      hasGh: await detectGhCli(),
      ghAuthenticated: false,
      pr: null,
      compareUrl: null,
      error: null,
    };
  }

  const [remotesRes, hasGh] = await Promise.all([
    runCmd('git', ['remote'], { cwd: repo.rootPath, timeout: 3000 }).catch(() => ({ stdout: '' })),
    detectGhCli(),
  ]);
  const remotes = remotesRes.stdout.split('\n').map(s => s.trim()).filter(Boolean);
  const remoteName = remotes.includes('origin') ? 'origin' : (remotes[0] || null);
  const hasRemote = Boolean(remoteName);

  let remoteInfo = null;
  if (remoteName) {
    try {
      const { stdout } = await runCmd('git', ['remote', 'get-url', remoteName], { cwd: repo.rootPath, timeout: 3000 });
      remoteInfo = parseGitRemoteUrl(stdout.trim());
    } catch {}
  }

  const baseBranch = await resolveDefaultBaseBranch(repo.rootPath, remoteName);
  let commitsAheadOfBase = 0;
  if (repo.branch && repo.branch !== 'HEAD' && repo.branch !== baseBranch) {
    try {
      const { stdout } = await runCmd('git', ['rev-list', '--count', `${baseBranch}..HEAD`], {
        cwd: repo.rootPath,
        timeout: 3000,
      });
      commitsAheadOfBase = Number(stdout.trim()) || 0;
    } catch {}
  }

  const compareUrl = buildComparePrUrl({
    remoteInfo,
    baseBranch,
    headBranch: repo.branch,
  });

  let pr = null;
  let ghAuthenticated = false;
  let error = null;

  if (hasGh && hasRemote && repo.branch && repo.branch !== 'HEAD') {
    try {
      const { stdout } = await runCmd(
        'gh',
        [
          'pr',
          'view',
          '--json',
          'number,title,url,state,isDraft,headRefName,baseRefName,mergeable,reviewDecision,statusCheckRollup',
        ],
        { cwd: repo.rootPath, timeout: 8000 },
      );
      ghAuthenticated = true;
      pr = parseGhPrStatusJson(stdout);
    } catch (err) {
      const msg = String(err?.stderr || err?.message || '');
      if (/auth login|not logged|authentication/i.test(msg)) {
        ghAuthenticated = false;
        error = 'GitHub CLI 尚未登录（可点击浏览器链接直接创建，或先执行 gh auth login）';
      } else if (/no pull requests found/i.test(msg)) {
        ghAuthenticated = true;
        pr = null;
      } else {
        ghAuthenticated = true;
        error = redactSecrets(msg.trim().split('\n')[0] || null);
      }
    }
  }

  return {
    isGit: true,
    branch: repo.branch,
    baseBranch,
    hasRemote,
    remoteName,
    remoteInfo,
    commitsAheadOfBase,
    hasGh,
    ghAuthenticated,
    pr,
    compareUrl,
    error,
  };
}

export async function createPullRequest(projectRoot, { title = '', body = '', base = '', draft = false } = {}) {
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  if (!cleanTitle) {
    throw new Error('PR 标题不能为空');
  }
  const cleanBody = typeof body === 'string' ? body.trim() : '';
  const status = await getPrWorkbenchStatus(projectRoot);
  if (!status.isGit) {
    throw new Error('当前目录不是 Git 仓库');
  }
  if (!status.hasRemote) {
    throw new Error('当前仓库未配置 remote，无法创建 Pull Request');
  }

  const targetBase = (typeof base === 'string' && base.trim()) ? base.trim() : status.baseBranch;
  const compareUrl = buildComparePrUrl({
    remoteInfo: status.remoteInfo,
    baseBranch: targetBase,
    headBranch: status.branch,
    title: cleanTitle,
    body: cleanBody,
  });

  if (!status.hasGh || status.remoteInfo?.provider !== 'github') {
    return {
      ok: true,
      mode: 'compare_url',
      url: compareUrl,
      message: status.hasGh
        ? '当前远端非 GitHub，已生成浏览器 MR/PR 创建链接'
        : '未检测到 gh CLI，已生成浏览器 PR 创建链接',
    };
  }

  try {
    const args = ['pr', 'create', '--title', cleanTitle, '--body', cleanBody || '由 Orca Workbench 发起提交'];
    if (targetBase) args.push('--base', targetBase);
    if (draft) args.push('--draft');
    const { stdout } = await runCmd('gh', args, { cwd: projectRoot, timeout: 15000 });
    const createdUrl = stdout.trim().split('\n').find(l => /^https?:\/\//i.test(l.trim()))?.trim() || compareUrl;
    const nextStatus = await getPrWorkbenchStatus(projectRoot);
    return {
      ok: true,
      mode: 'gh',
      url: nextStatus.pr?.url || createdUrl,
      pr: nextStatus.pr,
      status: nextStatus,
    };
  } catch (err) {
    const rawMsg = String(err?.stderr || err?.message || '创建 PR 失败');
    return {
      ok: false,
      mode: 'compare_url',
      url: compareUrl,
      error: redactSecrets(rawMsg.trim().slice(0, 400)),
    };
  }
}

export async function getFailedCiLogs(projectRoot, { prNumber = null, maxChars = 6000 } = {}) {
  const hasGh = await detectGhCli();
  if (!hasGh) {
    return {
      ok: false,
      text: '',
      reason: '需要安装并登录 GitHub CLI (gh) 以拉取远端 CI 日志',
    };
  }

  const repo = await inspectRepository(projectRoot);
  if (!repo.isGit) {
    return { ok: false, text: '', reason: '当前目录不是 Git 仓库' };
  }

  try {
    const chunks = [];
    if (repo.branch && repo.branch !== 'HEAD') {
      const { stdout: runsOut } = await runCmd(
        'gh',
        ['run', 'list', '--branch', repo.branch, '--status', 'failure', '--json', 'databaseId,name,displayTitle', '--limit', '1'],
        { cwd: repo.rootPath, timeout: 10000 },
      ).catch(() => ({ stdout: '[]' }));
      let failedRuns = [];
      try {
        failedRuns = JSON.parse(runsOut || '[]');
      } catch {}
      if (Array.isArray(failedRuns) && failedRuns[0]?.databaseId) {
        const runId = String(failedRuns[0].databaseId);
        const { stdout: logOut } = await runCmd(
          'gh',
          ['run', 'view', runId, '--log-failed'],
          { cwd: repo.rootPath, timeout: 15000 },
        ).catch(err => ({ stdout: err?.stdout || '' }));
        if (logOut?.trim()) {
          chunks.push(`# Workflow Run #${runId} (${failedRuns[0].name || failedRuns[0].displayTitle || 'CI'})\n${logOut.trim()}`);
        }
      }
    }

    if (!chunks.length) {
      const prArgs = ['pr', 'checks'];
      if (prNumber) prArgs.push(String(prNumber));
      const { stdout: checksOut } = await runCmd('gh', prArgs, { cwd: repo.rootPath, timeout: 10000 })
        .catch(err => ({ stdout: err?.stdout || err?.stderr || '' }));
      if (checksOut?.trim()) chunks.push(checksOut.trim());
    }

    const merged = redactSecrets(chunks.join('\n\n'));
    if (!merged.trim()) {
      return {
        ok: false,
        text: '',
        reason: '暂未抓取到失败的远端 CI 日志详情',
      };
    }

    const limit = Math.max(500, Math.min(20000, Number(maxChars) || 6000));
    return {
      ok: true,
      text: merged.length > limit ? `...(已截断前部日志)...\n${merged.slice(-limit)}` : merged,
    };
  } catch (err) {
    return {
      ok: false,
      text: '',
      reason: redactSecrets(String(err?.stderr || err?.message || '拉取 CI 日志失败').trim().slice(0, 300)),
    };
  }
}
