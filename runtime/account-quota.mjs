import { spawn } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { allowlistedEnv } from './policy.mjs';
import { resolveManagedAntigravityBinary } from './providers/antigravity-setup.mjs';

export const DEFAULT_QUOTA_CACHE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_QUOTA_FAILURE_COOLDOWN_MS = 60 * 1000;
export const DEFAULT_QUOTA_RATE_LIMIT_BACKOFF_MS = 5 * 60 * 1000;
export const MAX_SANE_RESET_BACKOFF_MS = 35 * 24 * 60 * 60 * 1000;
export const DEFAULT_QUOTA_TIMEOUT_MS = 8000;
export const DEFAULT_QUOTA_MAX_OUTPUT_BYTES = 128 * 1024;
export const AGY_MIN_USAGE_VERSION = '1.5.22';

export const QUOTA_DISCLAIMER =
  '仅反映当前本机 CLI 登录态的只读账号额度快照，与本地 Token/费用估算独立；账号额度不保证不触发平台风控或临时限流。';

const PROVIDER_DEFS = Object.freeze({
  antigravity: Object.freeze({
    providerId: 'antigravity',
    providerName: 'Antigravity CLI',
    shortName: 'AGY',
    supported: true,
    sourceLabel: '官方 agy usage --json（只读）',
    officialUrl: 'https://antigravity.google/docs/cli/commands/usage/',
  }),
  codex: Object.freeze({
    providerId: 'codex',
    providerName: 'Codex CLI',
    shortName: 'Codex',
    supported: true,
    sourceLabel: '官方 codex app-server（只读）',
    officialUrl: 'https://chatgpt.com/codex/settings/usage',
  }),
});

export const SUPPORTED_QUOTA_PROVIDER_IDS = Object.freeze(Object.keys(PROVIDER_DEFS));

export const UNSUPPORTED_QUOTA_PROVIDERS = Object.freeze([
  Object.freeze({
    providerId: 'claude',
    providerName: 'Claude / Anthropic',
    supported: false,
    officialUrl: 'https://console.anthropic.com/settings/limits',
    notice: '暂不支持应用内查询，请前往官方控制台查看账号限额与余额。',
  }),
  Object.freeze({
    providerId: 'openai-api',
    providerName: 'OpenAI API',
    supported: false,
    officialUrl: 'https://platform.openai.com/usage',
    notice: '暂不支持应用内查询，请前往 OpenAI 官方后台查看用量与额度。',
  }),
  Object.freeze({
    providerId: 'deepseek',
    providerName: 'DeepSeek API',
    supported: false,
    officialUrl: 'https://platform.deepseek.com/usage',
    notice: '暂不支持应用内查询，请前往 DeepSeek 官方控制台查看余额。',
  }),
]);

const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bAIza[A-Za-z0-9_-]{12,}/g,
  /\bya29\.[A-Za-z0-9._-]+/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /(?:\/Users\/|\/Volumes\/|\/home\/|\/private\/var\/)[^\s"'`]+/g,
  /[A-Za-z]:\\[^\s"'`]+/g,
];

export function sanitizeShortText(raw, maxLen = 64) {
  if (raw == null) return '';
  let str = String(raw)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const re of SECRET_PATTERNS) {
    str = str.replace(re, '');
  }
  str = str.replace(/\s+/g, ' ').trim();
  if (str.length > maxLen) {
    str = `${str.slice(0, Math.max(1, maxLen - 1))}…`;
  }
  return str;
}

export function extractSemver(raw) {
  const m = String(raw || '').match(/\bv?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/);
  return m ? m[1] : null;
}

export function compareSemver(a, b) {
  const parse = s => {
    const m = String(s || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function isPathInsideDir(targetPath, dirPath) {
  if (!targetPath || !dirPath) return false;
  try {
    const realTarget = realpathSync(targetPath);
    const realDir = realpathSync(dirPath);
    return realTarget === realDir || realTarget.startsWith(`${realDir}${path.sep}`);
  } catch {
    const resolvedTarget = path.resolve(targetPath);
    const resolvedDir = path.resolve(dirPath);
    return resolvedTarget === resolvedDir || resolvedTarget.startsWith(`${resolvedDir}${path.sep}`);
  }
}

export function isTrustedCliPath(candidatePath, projectRoot = null) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
  if (!path.isAbsolute(candidatePath)) return false;
  let realPath;
  try {
    realPath = realpathSync(candidatePath);
    const st = statSync(realPath);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      accessSync(realPath, constants.X_OK);
    }
  } catch {
    return false;
  }
  if (projectRoot && isPathInsideDir(realPath, projectRoot)) {
    return false;
  }
  return true;
}

function getTrustedSearchDirs(env = process.env, projectRoot = null) {
  const home = homedir();
  const ordered = [];
  const seen = new Set();
  const addDir = dir => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    if (!path.isAbsolute(dir)) return;
    if (projectRoot && isPathInsideDir(dir, projectRoot)) return;
    const clean = path.resolve(dir);
    if (seen.has(clean)) return;
    seen.add(clean);
    ordered.push(clean);
  };

  if (process.platform === 'darwin') {
    addDir('/opt/homebrew/bin');
    addDir('/usr/local/bin');
    addDir('/usr/bin');
    addDir(path.join(home, '.local', 'bin'));
    addDir(path.join(home, '.antigravity', 'bin'));
    addDir(path.join(home, '.npm-global', 'bin'));
  } else {
    addDir('/usr/local/bin');
    addDir('/usr/bin');
    addDir(path.join(home, '.local', 'bin'));
  }

  for (const part of String(env?.PATH || '').split(path.delimiter)) {
    addDir(part);
  }
  return ordered;
}

export function resolveTrustedCliBinary(
  providerId,
  { projectRoot = null, env = process.env, managedResolver = resolveManagedAntigravityBinary } = {},
) {
  if (providerId !== 'antigravity' && providerId !== 'codex') return null;

  const isE2e = env?.SUPER_AGENT_E2E === '1';
  if (isE2e) {
    const mockEnvVar = providerId === 'antigravity' ? 'ORCA_U6_MOCK_AGY_BIN' : 'ORCA_U6_MOCK_CODEX_BIN';
    const mockPath = typeof env?.[mockEnvVar] === 'string' ? env[mockEnvVar].trim() : '';
    if (mockPath) {
      if (!isTrustedCliPath(mockPath, projectRoot)) return null;
      return {
        binaryPath: realpathSync(mockPath),
        version: null,
      };
    }
  }

  if (providerId === 'antigravity' && typeof managedResolver === 'function') {
    try {
      const managed = managedResolver();
      if (managed?.binaryPath && isTrustedCliPath(managed.binaryPath, projectRoot)) {
        return {
          binaryPath: realpathSync(managed.binaryPath),
          version: typeof managed.version === 'string' && managed.version.trim() ? managed.version.trim() : null,
        };
      }
    } catch {}
  }

  const exeName = providerId === 'antigravity' ? 'agy' : 'codex';
  const dirs = getTrustedSearchDirs(env, projectRoot);
  for (const dir of dirs) {
    const candidate = path.join(dir, exeName);
    if (isTrustedCliPath(candidate, projectRoot)) {
      return { binaryPath: realpathSync(candidate), version: null };
    }
  }
  return null;
}

function parseValidFractionToPercent(val) {
  if (val == null || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || n > 1) return null;
  return Math.round(n * 1000) / 10;
}

function parseValidPercent(val) {
  if (val == null || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n * 10) / 10;
}

function parseValidCount(val) {
  if (val == null || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function isDisabledEntry(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.disabled === true || obj.isDisabled === true || obj.is_disabled === true) return true;
  if (obj.enabled === false || obj.isEnabled === false || obj.is_enabled === false) return true;
  const st = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
  return st === 'disabled' || st === 'inactive' || st === 'unavailable';
}

function normalizeResetValue(raw) {
  if (raw == null || raw === '') return { resetAt: null, resetText: null };
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) {
      return { resetAt: d.toISOString(), resetText: null };
    }
    return { resetAt: null, resetText: null };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { resetAt: null, resetText: null };
    if (/^\d{9,13}$/.test(trimmed)) {
      const num = Number(trimmed);
      const ms = num > 1e12 ? num : num * 1000;
      const d = new Date(ms);
      if (Number.isFinite(d.getTime())) {
        return { resetAt: d.toISOString(), resetText: null };
      }
    }
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs) && /\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return { resetAt: new Date(parsedMs).toISOString(), resetText: null };
    }
    const safeRel = sanitizeShortText(trimmed, 32);
    return { resetAt: null, resetText: safeRel || null };
  }
  return { resetAt: null, resetText: null };
}

function computeAdvisoryLevel({ remainingPercent, usedPercent, remainingCount }) {
  if (
    (remainingPercent !== null && remainingPercent <= 0)
    || (usedPercent !== null && usedPercent >= 100)
    || (remainingCount !== null && remainingCount <= 0)
  ) {
    return 'exhausted';
  }
  if (
    (usedPercent !== null && usedPercent >= 80)
    || (remainingPercent !== null && remainingPercent <= 20)
  ) {
    return 'warning';
  }
  return 'normal';
}

function formatWindowDurationLabel(mins) {
  const n = Number(mins);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n % (60 * 24) === 0) {
    const days = n / (60 * 24);
    return days === 7 ? '7 天窗口' : `${days} 天窗口`;
  }
  if (n % 60 === 0) {
    return `${n / 60} 小时窗口`;
  }
  return `${Math.round(n)} 分钟窗口`;
}

function formatAgyWindowTag(rawWin) {
  const s = sanitizeShortText(rawWin, 28);
  if (!s) return null;
  const lower = s.toLowerCase();
  if (lower === '5h' || lower === '5_hour' || lower === '5hours' || lower === '5-hour') return '5 小时窗口';
  if (lower === 'weekly' || lower === '7d' || lower === '1w' || lower === 'week') return '7 天窗口';
  if (lower === 'daily' || lower === '24h' || lower === '1d') return '24 小时窗口';
  return s;
}

function buildWindowDto({
  id,
  poolName = null,
  windowLabel = null,
  remainingFraction = null,
  remainingPercent = null,
  usedFraction = null,
  usedPercent = null,
  remainingCount = null,
  limitCount = null,
  resetRaw = null,
}) {
  // Reject invalid out-of-range values strictly (never coerce e.g. fraction 3 -> 3%).
  const hasInvalidFraction =
    (remainingFraction != null && remainingFraction !== '' && parseValidFractionToPercent(remainingFraction) === null)
    || (usedFraction != null && usedFraction !== '' && parseValidFractionToPercent(usedFraction) === null);
  const hasInvalidPercent =
    (remainingPercent != null && remainingPercent !== '' && parseValidPercent(remainingPercent) === null)
    || (usedPercent != null && usedPercent !== '' && parseValidPercent(usedPercent) === null);
  if (hasInvalidFraction || hasInvalidPercent) return null;

  let remPct = parseValidPercent(remainingPercent);
  let uPct = parseValidPercent(usedPercent);

  if (remPct === null) remPct = parseValidFractionToPercent(remainingFraction);
  if (uPct === null) uPct = parseValidFractionToPercent(usedFraction);

  const remCnt = parseValidCount(remainingCount);
  const limCntRaw = parseValidCount(limitCount);
  const limCnt = limCntRaw !== null && limCntRaw > 0 ? limCntRaw : null;
  if (remCnt !== null && limCnt !== null && remCnt > limCnt) return null;

  if (remPct === null && uPct !== null) {
    remPct = Math.round((100 - uPct) * 10) / 10;
  } else if (uPct === null && remPct !== null) {
    uPct = Math.round((100 - remPct) * 10) / 10;
  } else if (remPct === null && uPct === null && remCnt !== null && limCnt !== null) {
    remPct = Math.round(((remCnt / limCnt) * 100) * 10) / 10;
    uPct = Math.round((100 - remPct) * 10) / 10;
  }

  if (remPct === null && uPct === null && remCnt === null) return null;

  const { resetAt, resetText } = normalizeResetValue(resetRaw);
  const safePool = sanitizeShortText(poolName, 48) || null;
  const safeWin = sanitizeShortText(windowLabel, 32) || null;
  const label = [safePool, safeWin].filter(Boolean).join(' · ') || '额度窗口';
  const advisoryLevel = computeAdvisoryLevel({
    remainingPercent: remPct,
    usedPercent: uPct,
    remainingCount: remCnt,
  });

  return {
    id: sanitizeShortText(id || label, 48) || 'window',
    label,
    poolName: safePool,
    windowLabel: safeWin,
    remainingPercent: remPct,
    usedPercent: uPct,
    remainingCount: remCnt,
    limitCount: limCnt,
    resetAt,
    resetText,
    advisoryLevel,
  };
}

function extractWindowFromBucket(bucket, { defaultPool = null, idx = 0 } = {}) {
  if (!bucket || typeof bucket !== 'object' || isDisabledEntry(bucket)) return null;
  const poolName = bucket.poolName ?? bucket.pool ?? bucket.model ?? bucket.modelId
    ?? bucket.modelName ?? bucket.displayName ?? bucket.name ?? bucket.label ?? defaultPool;
  const rawWindow = bucket.window ?? bucket.period ?? bucket.windowLabel ?? bucket.interval ?? null;
  const durationMins = bucket.windowDurationMins ?? bucket.window_duration_mins ?? null;
  const windowLabel = formatAgyWindowTag(rawWindow)
    || formatWindowDurationLabel(durationMins)
    || null;

  const remFrac = bucket.remaining_fraction ?? bucket.remainingFraction ?? bucket.quotaRemainingFraction ?? null;
  const remPct = bucket.remaining_percent ?? bucket.remainingPercent ?? bucket.remainingPercentage ?? bucket.remaining_pct ?? null;
  const usedFrac = bucket.used_fraction ?? bucket.usedFraction ?? null;
  const usedPct = bucket.used_percent ?? bucket.usedPercent ?? bucket.usedPercentage ?? bucket.used_pct ?? null;
  const remCnt = bucket.remaining_count ?? bucket.remainingCount ?? bucket.remaining ?? null;
  const limCnt = bucket.limit_count ?? bucket.limitCount ?? bucket.limit ?? bucket.total ?? null;
  const resetRaw = bucket.reset_time ?? bucket.resetTime ?? bucket.reset_at ?? bucket.resetAt ?? bucket.resetsAt ?? bucket.resets_at ?? null;

  return buildWindowDto({
    id: `${defaultPool || poolName || 'pool'}-${rawWindow || idx}`,
    poolName: defaultPool || poolName,
    windowLabel: windowLabel || (defaultPool && poolName && poolName !== defaultPool ? poolName : null),
    remainingFraction: remFrac,
    remainingPercent: remPct,
    usedFraction: usedFrac,
    usedPercent: usedPct,
    remainingCount: typeof remCnt === 'number' || (typeof remCnt === 'string' && /^-?\d+$/.test(remCnt.trim())) ? remCnt : null,
    limitCount: limCnt,
    resetRaw,
  });
}

function classifyTextError(text) {
  const lower = String(text || '').toLowerCase();
  if (!lower) return null;
  if (
    /\b403\b/.test(lower)
    || /\bforbidden\b|access denied|permission denied|account suspended|account banned/.test(lower)
  ) {
    return 'forbidden';
  }
  if (
    /\b429\b/.test(lower)
    || /rate[\s_-]?limit|too many requests|quota[\s_-]?exceeded|resource[\s_-]?exhausted/.test(lower)
  ) {
    return 'rate_limited';
  }
  if (
    /\b401\b|unauthenticated|unauthorized|not logged in|login required|please log in|sign in|no active account|auth required/.test(lower)
  ) {
    return 'unauthenticated';
  }
  if (/unknown command|unknown flag|unrecognized|not supported/.test(lower)) {
    return 'unsupported_version';
  }
  return null;
}

function parseRetryAfterMs(text, nowMs = Date.now()) {
  const raw = String(text || '');
  const secMatch = raw.match(/retry[-_\s]?after[:=\s]+(\d{1,7})\b/i);
  if (secMatch) {
    const sec = Number(secMatch[1]);
    if (Number.isFinite(sec) && sec > 0) return sec * 1000;
  }
  const dateMatch = raw.match(/retry[-_\s]?after[:=\s]+([A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT|\d{4}-\d{2}-\d{2}T[^\s"']+)/i);
  if (dateMatch) {
    const targetMs = Date.parse(dateMatch[1]);
    if (Number.isFinite(targetMs) && targetMs > nowMs) {
      return targetMs - nowMs;
    }
  }
  return null;
}

function safeParseJsonPayload(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {}
  const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      try { return JSON.parse(lines[i]); } catch {}
    }
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try { return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)); } catch {}
  }
  return null;
}

export function parseAntigravityUsageJson(rawText) {
  const data = safeParseJsonPayload(rawText);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, status: 'unknown_schema', planLabel: null, windows: [] };
  }

  const errSignal = classifyTextError(
    [data.error, data.error?.message, data.message, data.status, data.code].filter(Boolean).join(' '),
  );
  if (errSignal) {
    return {
      ok: false,
      status: errSignal,
      planLabel: null,
      windows: [],
      retryAfterMs: parseRetryAfterMs(rawText),
    };
  }

  const container = (data.command && typeof data.command.data === 'object' && data.command.data)
    || (data.structured_output && typeof data.structured_output === 'object' && data.structured_output)
    || (data.data && typeof data.data === 'object' && data.data)
    || data;

  const planRaw = container.plan ?? container.planType ?? container.tier ?? data.plan ?? data.tier ?? null;
  const planLabel = sanitizeShortText(planRaw, 32) || null;
  const windows = [];

  const groups = Array.isArray(container.groups) ? container.groups : null;
  if (groups) {
    for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
      const grp = groups[gIdx];
      if (!grp || typeof grp !== 'object' || isDisabledEntry(grp)) continue;
      const gName = grp.name ?? grp.label ?? grp.displayName ?? grp.pool ?? `模型池 ${gIdx + 1}`;
      const subBuckets = Array.isArray(grp.buckets) ? grp.buckets
        : Array.isArray(grp.windows) ? grp.windows
          : Array.isArray(grp.quotas) ? grp.quotas
            : null;
      if (subBuckets && subBuckets.length) {
        subBuckets.forEach((b, bIdx) => {
          const w = extractWindowFromBucket(b, { defaultPool: gName, idx: bIdx });
          if (w) windows.push(w);
        });
      } else {
        const w = extractWindowFromBucket(grp, { defaultPool: gName, idx: gIdx });
        if (w) windows.push(w);
      }
    }
  }

  if (!windows.length) {
    const flatArr = [
      container.pools,
      container.models,
      container.quotas,
      container.buckets,
      container.windows,
      data.pools,
      data.models,
      data.quotas,
      data.buckets,
      data.windows,
    ].find(Array.isArray);
    if (flatArr) {
      flatArr.forEach((item, idx) => {
        const w = extractWindowFromBucket(item, { idx });
        if (w) windows.push(w);
      });
    }
  }

  if (!windows.length && container.quota && typeof container.quota === 'object') {
    const w = extractWindowFromBucket(container.quota, { defaultPool: 'Antigravity', idx: 0 });
    if (w) windows.push(w);
  }

  if (!windows.length) {
    const direct = extractWindowFromBucket(container, { defaultPool: 'Antigravity', idx: 0 });
    if (direct) windows.push(direct);
  }

  if (!windows.length) {
    return { ok: false, status: 'unknown_schema', planLabel, windows: [] };
  }

  return { ok: true, status: 'ok', planLabel, windows: windows.slice(0, 12) };
}

export function parseCodexRateLimitsResult(result) {
  if (!result || typeof result !== 'object') {
    return { ok: false, status: 'unknown_schema', planLabel: null, windows: [] };
  }

  const rootLimits = (result.rateLimits && typeof result.rateLimits === 'object')
    ? result.rateLimits
    : ((result.primary || result.secondary) ? result : null);
  const byId = (result.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === 'object')
    ? result.rateLimitsByLimitId
    : null;

  const planRaw = rootLimits?.planType ?? rootLimits?.plan ?? result.planType ?? result.plan ?? null;
  const planLabel = sanitizeShortText(planRaw, 32) || null;
  const windows = [];

  const pushBucketWindows = (bucket, poolPrefix = null) => {
    if (!bucket || typeof bucket !== 'object' || isDisabledEntry(bucket)) return;
    const pool = poolPrefix || bucket.limitName || null;
    if (bucket.primary && typeof bucket.primary === 'object' && !isDisabledEntry(bucket.primary)) {
      const wLabel = formatWindowDurationLabel(bucket.primary.windowDurationMins ?? bucket.primary.window_duration_mins)
        || '主窗口';
      const w = buildWindowDto({
        id: `${bucket.limitId || pool || 'codex'}-primary`,
        poolName: pool,
        windowLabel: wLabel,
        usedPercent: bucket.primary.usedPercent ?? bucket.primary.used_percent,
        remainingPercent: bucket.primary.remainingPercent ?? bucket.primary.remaining_percent,
        resetRaw: bucket.primary.resetsAt ?? bucket.primary.resets_at ?? bucket.primary.resetAt,
      });
      if (w) windows.push(w);
    }
    if (bucket.secondary && typeof bucket.secondary === 'object' && !isDisabledEntry(bucket.secondary)) {
      const wLabel = formatWindowDurationLabel(bucket.secondary.windowDurationMins ?? bucket.secondary.window_duration_mins)
        || '长周期窗口';
      const w = buildWindowDto({
        id: `${bucket.limitId || pool || 'codex'}-secondary`,
        poolName: pool,
        windowLabel: wLabel,
        usedPercent: bucket.secondary.usedPercent ?? bucket.secondary.used_percent,
        remainingPercent: bucket.secondary.remainingPercent ?? bucket.secondary.remaining_percent,
        resetRaw: bucket.secondary.resetsAt ?? bucket.secondary.resets_at ?? bucket.secondary.resetAt,
      });
      if (w) windows.push(w);
    }
  };

  if (rootLimits) {
    pushBucketWindows(rootLimits, rootLimits.limitName || null);
  }
  if (byId) {
    const seenLimitId = rootLimits?.limitId || null;
    for (const [limitKey, bucket] of Object.entries(byId)) {
      if (!bucket || typeof bucket !== 'object') continue;
      if (seenLimitId && (limitKey === seenLimitId || bucket.limitId === seenLimitId)) continue;
      const poolLabel = bucket.limitName || limitKey;
      pushBucketWindows(bucket, poolLabel);
    }
  }

  if (!windows.length) {
    return { ok: false, status: 'unknown_schema', planLabel, windows: [] };
  }

  return { ok: true, status: 'ok', planLabel, windows: windows.slice(0, 12) };
}

function killChildSafely(child) {
  if (!child) return;
  try { child.stdin?.destroy?.(); } catch {}
  if (child.exitCode !== null || child.signalCode !== null || child.killed) return;
  try { child.kill('SIGTERM'); } catch {}
  const killer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }, 400);
  killer.unref?.();
  child.once?.('exit', () => clearTimeout(killer));
  child.once?.('close', () => clearTimeout(killer));
}

function buildSafeSpawnEnv(env = process.env) {
  const base = allowlistedEnv(env);
  return {
    ...base,
    NO_COLOR: '1',
    TERM: 'dumb',
    CI: '1',
  };
}

function probeAntigravityVersion(binaryPath, { timeoutMs, spawnImpl = spawn, env = process.env }) {
  return new Promise(resolve => {
    let settled = false;
    let totalBytes = 0;
    const chunks = [];
    const maxBytes = 16 * 1024;
    const probeTimeout = Math.min(4000, Math.max(250, timeoutMs));

    let child;
    try {
      child = spawnImpl(binaryPath, ['--version'], {
        cwd: tmpdir(),
        env: buildSafeSpawnEnv(env),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ ok: false, status: 'cli_missing', version: null });
      return;
    }

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      killChildSafely(child);
      finish({ ok: false, status: 'unsupported_version', version: null });
    }, probeTimeout);
    timer.unref?.();

    const onChunk = chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        killChildSafely(child);
        finish({ ok: false, status: 'unsupported_version', version: null });
        return;
      }
      chunks.push(buf);
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);

    child.once('error', err => {
      finish({ ok: false, status: err?.code === 'ENOENT' ? 'cli_missing' : 'unsupported_version', version: null });
    });

    child.once('close', code => {
      if (settled) return;
      const out = Buffer.concat(chunks).toString('utf8');
      const ver = extractSemver(out);
      if (code === 0 && ver) {
        finish({ ok: true, status: 'ok', version: ver });
      } else {
        finish({ ok: false, status: 'unsupported_version', version: ver });
      }
    });
  });
}

function runAntigravityCli(binaryPath, { timeoutMs, maxOutputBytes, spawnImpl = spawn, env = process.env, now = () => Date.now() }) {
  return new Promise(resolve => {
    let settled = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let outputOverflow = false;

    let child;
    try {
      child = spawnImpl(binaryPath, ['usage', '--json'], {
        cwd: tmpdir(),
        env: buildSafeSpawnEnv(env),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ ok: false, status: 'cli_missing' });
      return;
    }

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChildSafely(child);
      finish({ ok: false, status: 'timeout' });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      stdoutBytes += buf.length;
      if (stdoutBytes > maxOutputBytes) {
        outputOverflow = true;
        killChildSafely(child);
        finish({ ok: false, status: 'error', reason: 'OUTPUT_LIMIT_EXCEEDED' });
        return;
      }
      stdoutChunks.push(buf);
    });

    child.stderr?.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      stderrBytes += buf.length;
      if (stderrBytes > maxOutputBytes) {
        outputOverflow = true;
        killChildSafely(child);
        finish({ ok: false, status: 'error', reason: 'OUTPUT_LIMIT_EXCEEDED' });
        return;
      }
      stderrChunks.push(buf);
    });

    child.once('error', err => {
      if (err?.code === 'ENOENT') {
        finish({ ok: false, status: 'cli_missing' });
      } else {
        finish({ ok: false, status: 'error' });
      }
    });

    child.once('close', code => {
      if (timedOut || outputOverflow) return;
      const stdoutStr = Buffer.concat(stdoutChunks).toString('utf8');
      const stderrStr = Buffer.concat(stderrChunks).toString('utf8');
      const combined = `${stderrStr}\n${stdoutStr}`;

      if (code === 0) {
        const parsed = parseAntigravityUsageJson(stdoutStr);
        if (parsed.ok) {
          finish(parsed);
        } else {
          finish({
            ok: false,
            status: parsed.status,
            retryAfterMs: parsed.retryAfterMs ?? parseRetryAfterMs(combined, now()),
          });
        }
        return;
      }

      const errClass = classifyTextError(combined);
      if (errClass) {
        finish({
          ok: false,
          status: errClass,
          retryAfterMs: parseRetryAfterMs(combined, now()),
        });
        return;
      }
      finish({ ok: false, status: 'error', exitCode: code });
    });
  });
}

function runCodexAppServerRead(binaryPath, { timeoutMs, maxOutputBytes, spawnImpl = spawn, env = process.env, now = () => Date.now() }) {
  return new Promise(resolve => {
    let settled = false;
    let totalBytes = 0;
    let lineBuf = '';
    const stderrChunks = [];
    let initializedSent = false;

    let child;
    try {
      child = spawnImpl(binaryPath, ['app-server'], {
        cwd: tmpdir(),
        env: buildSafeSpawnEnv(env),
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ ok: false, status: 'cli_missing' });
      return;
    }

    // Prevent unhandled async EPIPE / ERR_STREAM_DESTROYED crashes if child exits before stdin writes complete.
    child.stdin?.on('error', () => {});

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      } catch {}
      killChildSafely(child);
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, status: 'timeout' });
    }, timeoutMs);
    timer.unref?.();

    const writeRpc = obj => {
      if (settled || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`, err => {
          if (err && !settled) {
            // Async EPIPE handled gracefully; close handler will finalize status.
          }
        });
      } catch {}
    };

    child.stdout?.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      totalBytes += buf.length;
      if (totalBytes > maxOutputBytes) {
        finish({ ok: false, status: 'error', reason: 'OUTPUT_LIMIT_EXCEEDED' });
        return;
      }
      lineBuf += buf.toString('utf8');
      let nlIdx;
      while ((nlIdx = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, nlIdx).trim();
        lineBuf = lineBuf.slice(nlIdx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1 && !initializedSent) {
          if (msg.error) {
            const errText = `${msg.error?.code || ''} ${msg.error?.message || ''}`;
            const errClass = classifyTextError(errText);
            finish({ ok: false, status: errClass || 'error', retryAfterMs: parseRetryAfterMs(errText, now()) });
            return;
          }
          initializedSent = true;
          writeRpc({ jsonrpc: '2.0', method: 'initialized' });
          writeRpc({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} });
        } else if (msg.id === 2) {
          if (msg.error) {
            const errText = `${msg.error?.code || ''} ${msg.error?.message || ''}`;
            const errClass = classifyTextError(errText);
            finish({
              ok: false,
              status: errClass || 'error',
              retryAfterMs: parseRetryAfterMs(errText, now()),
            });
            return;
          }
          const parsed = parseCodexRateLimitsResult(msg.result);
          finish(parsed);
          return;
        }
      }
    });

    child.stderr?.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      totalBytes += buf.length;
      if (totalBytes > maxOutputBytes) {
        finish({ ok: false, status: 'error', reason: 'OUTPUT_LIMIT_EXCEEDED' });
        return;
      }
      stderrChunks.push(buf);
    });

    child.once('error', err => {
      if (err?.code === 'ENOENT') {
        finish({ ok: false, status: 'cli_missing' });
      } else {
        finish({ ok: false, status: 'error' });
      }
    });

    child.once('close', () => {
      if (settled) return;
      const stderrStr = Buffer.concat(stderrChunks).toString('utf8');
      const errClass = classifyTextError(stderrStr);
      finish({
        ok: false,
        status: errClass || 'error',
        retryAfterMs: parseRetryAfterMs(stderrStr, now()),
      });
    });

    writeRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'orca-workbench',
          title: 'Orca Workbench',
          version: '0.1.0',
        },
      },
    });
  });
}

function buildStatusSummary(def, status, windows, { exitCode = null } = {}) {
  if (status === 'idle') return '尚未查询（按需手动查询，不做后台轮询）';
  if (status === 'cli_missing') return `未在本机可信路径检测到 ${def.providerName} 可执行文件`;
  if (status === 'unsupported_version') {
    return def.providerId === 'antigravity'
      ? `无法确认 agy 版本 ≥ ${AGY_MIN_USAGE_VERSION}（版本过旧或未知），出于安全保护未发送 usage 查询`
      : `${def.providerName} 当前版本不支持只读额度读取`;
  }
  if (status === 'unauthenticated') return `当前本机 ${def.providerName} 未登录或登录已失效，请先完成登录后再手动查询`;
  if (status === 'forbidden') return `${def.providerName} 返回禁止访问（403 / 权限受限），已暂停查询，请前往官方页面确认账号状态`;
  if (status === 'rate_limited') return `${def.providerName} 返回限流（429 / 频率受限），已尊重服务端退避冷却`;
  if (status === 'timeout') return `${def.providerName} 只读查询超时，已终止子进程（不会自动重试）`;
  if (status === 'unknown_schema') return `${def.providerName} 返回了未识别或无效的额度数据，未伪造数值`;
  if (status === 'error') {
    return exitCode != null
      ? `${def.providerName} 退出码 ${exitCode} 且无可用额度 JSON（请确认本机 CLI 已登录）`
      : `${def.providerName} 只读额度查询失败，请稍后手动重试`;
  }
  if (status === 'ok' || status === 'stale') {
    if (status === 'stale') return '上次快照已过缓存有效期，以下为旧快照，可手动刷新';
    const hasExhausted = windows.some(w => w.advisoryLevel === 'exhausted');
    const hasWarning = windows.some(w => w.advisoryLevel === 'warning');
    if (hasExhausted) return '部分窗口额度已耗尽，请等待重置后再高频调用';
    if (hasWarning) return '部分窗口用量已达 80% 以上，建议关注重置时间';
    return '已获取当前 CLI 登录态只读快照';
  }
  return '状态未知';
}

function summarizeAdvisoryLevel(windows) {
  if (!Array.isArray(windows) || !windows.length) return 'normal';
  if (windows.some(w => w.advisoryLevel === 'exhausted')) return 'exhausted';
  if (windows.some(w => w.advisoryLevel === 'warning')) return 'warning';
  return 'normal';
}

export function createAccountQuotaService({
  getActiveProjectRoot = () => null,
  resolveBinary = null,
  spawnImpl = spawn,
  now = () => Date.now(),
  env = process.env,
  cacheTtlMs = DEFAULT_QUOTA_CACHE_TTL_MS,
  failureCooldownMs = DEFAULT_QUOTA_FAILURE_COOLDOWN_MS,
  rateLimitBackoffMs = DEFAULT_QUOTA_RATE_LIMIT_BACKOFF_MS,
  maxSaneBackoffMs = MAX_SANE_RESET_BACKOFF_MS,
  timeoutMs = DEFAULT_QUOTA_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_QUOTA_MAX_OUTPUT_BYTES,
} = {}) {
  const effectiveCacheTtlMs = Math.max(1000, Number(cacheTtlMs) || DEFAULT_QUOTA_CACHE_TTL_MS);
  const effectiveFailureCooldownMs = Math.max(500, Number(failureCooldownMs) || DEFAULT_QUOTA_FAILURE_COOLDOWN_MS);
  const effectiveRateLimitBackoffMs = Math.max(1000, Number(rateLimitBackoffMs) || DEFAULT_QUOTA_RATE_LIMIT_BACKOFF_MS);
  const effectiveMaxSaneBackoffMs = Math.max(effectiveRateLimitBackoffMs, Number(maxSaneBackoffMs) || MAX_SANE_RESET_BACKOFF_MS);
  const effectiveTimeoutMs = Math.max(200, Number(timeoutMs) || DEFAULT_QUOTA_TIMEOUT_MS);
  const effectiveMaxOutputBytes = Math.max(1024, Number(maxOutputBytes) || DEFAULT_QUOTA_MAX_OUTPUT_BYTES);

  const stateByProvider = new Map();
  const inFlightByProvider = new Map();

  for (const id of SUPPORTED_QUOTA_PROVIDER_IDS) {
    stateByProvider.set(id, {
      status: 'idle',
      summaryText: buildStatusSummary(PROVIDER_DEFS[id], 'idle', []),
      planLabel: null,
      windows: [],
      lastSuccessAtMs: null,
      lastCheckedAtMs: null,
      expiresAtMs: null,
      nextAllowedAtMs: null,
    });
  }

  function formatProviderDto(providerId, { fromCache = false } = {}) {
    const def = PROVIDER_DEFS[providerId];
    const st = stateByProvider.get(providerId);
    const nowMs = now();
    const isStale = Boolean(st.lastSuccessAtMs && st.expiresAtMs && nowMs >= st.expiresAtMs);
    const effectiveStatus = st.status === 'ok' && isStale ? 'stale' : st.status;
    const summaryText = effectiveStatus === 'stale'
      ? buildStatusSummary(def, 'stale', st.windows)
      : st.summaryText;
    const windows = st.windows.map(w => ({ ...w }));

    return {
      providerId: def.providerId,
      providerName: def.providerName,
      shortName: def.shortName,
      supported: true,
      sourceLabel: def.sourceLabel,
      officialUrl: def.officialUrl,
      status: effectiveStatus,
      summaryText,
      advisoryLevel: summarizeAdvisoryLevel(windows),
      planLabel: st.planLabel,
      windows,
      lastSuccessAt: st.lastSuccessAtMs ? new Date(st.lastSuccessAtMs).toISOString() : null,
      lastCheckedAt: st.lastCheckedAtMs ? new Date(st.lastCheckedAtMs).toISOString() : null,
      expiresAt: st.expiresAtMs ? new Date(st.expiresAtMs).toISOString() : null,
      nextAllowedAt: st.nextAllowedAtMs && nowMs < st.nextAllowedAtMs
        ? new Date(st.nextAllowedAtMs).toISOString()
        : null,
      isStale,
      fromCache: Boolean(fromCache),
      inFlight: inFlightByProvider.has(providerId),
      disclaimer: QUOTA_DISCLAIMER,
    };
  }

  function getSnapshot() {
    return {
      checkedProviders: SUPPORTED_QUOTA_PROVIDER_IDS.map(id => formatProviderDto(id, { fromCache: true })),
      unsupportedProviders: UNSUPPORTED_QUOTA_PROVIDERS.map(p => ({ ...p })),
      cacheTtlMs: effectiveCacheTtlMs,
      disclaimer: QUOTA_DISCLAIMER,
    };
  }

  async function queryProvider(rawProviderId) {
    const providerId = typeof rawProviderId === 'string' ? rawProviderId.trim().toLowerCase() : '';
    const def = PROVIDER_DEFS[providerId];
    if (!def) {
      return {
        ok: false,
        provider: {
          providerId: sanitizeShortText(providerId || 'unknown', 32),
          providerName: '未支持提供方',
          shortName: '其他',
          supported: false,
          sourceLabel: '请前往官方控制台查看',
          officialUrl: null,
          status: 'unsupported',
          summaryText: '该提供方暂不支持应用内账号额度查询，请前往官方控制台查看。',
          advisoryLevel: 'normal',
          planLabel: null,
          windows: [],
          lastSuccessAt: null,
          lastCheckedAt: null,
          expiresAt: null,
          nextAllowedAt: null,
          isStale: false,
          fromCache: false,
          inFlight: false,
          disclaimer: QUOTA_DISCLAIMER,
        },
        snapshot: getSnapshot(),
      };
    }

    if (inFlightByProvider.has(providerId)) {
      return inFlightByProvider.get(providerId);
    }

    const st = stateByProvider.get(providerId);
    const nowMs = now();
    if (st.nextAllowedAtMs && nowMs < st.nextAllowedAtMs) {
      return {
        ok: st.status === 'ok',
        provider: formatProviderDto(providerId, { fromCache: true }),
        snapshot: getSnapshot(),
      };
    }

    let task = null;
    let inFlightCleared = false;
    const clearInFlight = () => {
      if (inFlightCleared) return;
      inFlightCleared = true;
      if (inFlightByProvider.get(providerId) === task) {
        inFlightByProvider.delete(providerId);
      }
    };

    const finalizeResponse = okFlag => {
      // Remove from inFlight BEFORE constructing provider/snapshot DTOs so UI never receives inFlight: true.
      clearInFlight();
      return {
        ok: okFlag,
        provider: formatProviderDto(providerId, { fromCache: false }),
        snapshot: getSnapshot(),
      };
    };

    // Defer body by one microtask so single-flight registration (`inFlightByProvider.set`)
    // always precedes every completion or exception path (including synchronous resolvers).
    task = Promise.resolve().then(async () => {
      try {
        const projectRoot = typeof getActiveProjectRoot === 'function' ? getActiveProjectRoot() : null;
        const resolved = typeof resolveBinary === 'function'
          ? await resolveBinary(providerId, { projectRoot })
          : resolveTrustedCliBinary(providerId, { projectRoot, env });

        if (!resolved?.binaryPath || !isTrustedCliPath(resolved.binaryPath, projectRoot)) {
          const ts = now();
          st.status = 'cli_missing';
          st.summaryText = buildStatusSummary(def, 'cli_missing', st.windows);
          st.lastCheckedAtMs = ts;
          st.nextAllowedAtMs = ts + effectiveFailureCooldownMs;
          return finalizeResponse(false);
        }

        if (providerId === 'antigravity') {
          let effectiveVersion = typeof resolved.version === 'string' && resolved.version.trim()
            ? resolved.version.trim()
            : null;
          if (!effectiveVersion) {
            const probe = await probeAntigravityVersion(resolved.binaryPath, {
              timeoutMs: effectiveTimeoutMs,
              spawnImpl,
              env,
            });
            if (!probe.ok) {
              const ts = now();
              st.status = probe.status || 'unsupported_version';
              st.summaryText = buildStatusSummary(def, st.status, st.windows);
              st.lastCheckedAtMs = ts;
              st.nextAllowedAtMs = ts + effectiveFailureCooldownMs;
              return finalizeResponse(false);
            }
            effectiveVersion = probe.version;
          }
          const cmp = compareSemver(effectiveVersion, AGY_MIN_USAGE_VERSION);
          if (cmp === null || cmp < 0) {
            const ts = now();
            st.status = 'unsupported_version';
            st.summaryText = buildStatusSummary(def, 'unsupported_version', st.windows);
            st.lastCheckedAtMs = ts;
            st.nextAllowedAtMs = ts + effectiveFailureCooldownMs;
            return finalizeResponse(false);
          }
        }

        const result = providerId === 'antigravity'
          ? await runAntigravityCli(resolved.binaryPath, {
              timeoutMs: effectiveTimeoutMs,
              maxOutputBytes: effectiveMaxOutputBytes,
              spawnImpl,
              env,
              now,
            })
          : await runCodexAppServerRead(resolved.binaryPath, {
              timeoutMs: effectiveTimeoutMs,
              maxOutputBytes: effectiveMaxOutputBytes,
              spawnImpl,
              env,
              now,
            });

        const ts = now();
        st.lastCheckedAtMs = ts;

        if (result.ok) {
          st.status = 'ok';
          st.planLabel = result.planLabel || null;
          st.windows = result.windows;
          st.summaryText = buildStatusSummary(def, 'ok', st.windows);
          st.lastSuccessAtMs = ts;
          st.expiresAtMs = ts + effectiveCacheTtlMs;

          let nextAllowed = ts + effectiveCacheTtlMs;
          const exhaustedResets = st.windows
            .filter(w => w.advisoryLevel === 'exhausted' && w.resetAt)
            .map(w => Date.parse(w.resetAt))
            .filter(ms => Number.isFinite(ms) && ms > ts);
          if (exhaustedResets.length > 0) {
            const earliestReset = Math.min(...exhaustedResets);
            nextAllowed = Math.max(nextAllowed, Math.min(earliestReset, ts + effectiveMaxSaneBackoffMs));
          }
          st.nextAllowedAtMs = nextAllowed;

          return finalizeResponse(true);
        }

        st.status = result.status || 'error';
        st.summaryText = buildStatusSummary(def, st.status, st.windows, { exitCode: result.exitCode ?? null });

        if (st.status === 'rate_limited' || st.status === 'forbidden') {
          const explicitRetryMs = Number(result.retryAfterMs);
          const effectiveBackoff = Number.isFinite(explicitRetryMs) && explicitRetryMs > 0
            ? Math.max(effectiveRateLimitBackoffMs, Math.min(explicitRetryMs, effectiveMaxSaneBackoffMs))
            : effectiveRateLimitBackoffMs;
          st.nextAllowedAtMs = ts + effectiveBackoff;
        } else {
          st.nextAllowedAtMs = ts + effectiveFailureCooldownMs;
        }

        return finalizeResponse(false);
      } finally {
        clearInFlight();
      }
    });

    inFlightByProvider.set(providerId, task);
    return task;
  }

  return {
    getSnapshot,
    queryProvider,
  };
}
