import { createHash } from 'node:crypto';
import { realpathSync, existsSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_ACP_COMPLIANCE_POLICY = Object.freeze({
  acpPolicyComplianceMode: true,
  acpMaxConcurrencyPerAgent: 1,
  acpMinIntervalSec: 3,
  acpMaxRequestsPerHour: 30,
  acpCooldownOnRateLimitMin: 15,
});

export const DEFAULT_POLICY = Object.freeze({
  id: 'default-local',
  maxConcurrency: 3,
  maxDelegationDepth: 1,
  maxRetriesPerTask: 2,
  maxRepairRounds: 2,
  maxTasksPerRun: 12,
  approvalTtlMs: 30 * 60 * 1000,
  allowAutoPush: false,
  requireMergeApproval: true,
  protectDirtyWorktree: true,
  autopilotMode: false,
  autoAcceptDelivery: false,
  ...DEFAULT_ACP_COMPLIANCE_POLICY,
});

const SECRET_PATTERNS = [
  /\bsk-ant-[a-zA-Z0-9_-]{12,}\b/g,
  /\bsk-(?:proj-|svcacct-|live-|test-)?[a-zA-Z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}\b/g,
  /\bgithub_pat_[a-zA-Z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b((?:OPENAI|ANTHROPIC|DEEPSEEK|GEMINI|GOOGLE|GITHUB|API|AUTH|ACCESS|SECRET|PRIVATE)_[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*[=:]\s*)([^\s'"`,;]+)/gi,
];

const SENSITIVE_KEY_RE = /(api[_-]?key|secret|token|password|credential|authorization|private[_-]?key)/i;

export function redactText(text) {
  if (typeof text !== 'string') return text;
  let cleaned = text;
  for (const pattern of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, (...args) => {
      // Preserve prefix capture group when present (e.g. "Bearer " or "OPENAI_API_KEY=").
      if (args.length >= 4 && typeof args[1] === 'string' && args[1].length > 0 && args[0].startsWith(args[1])) {
        return `${args[1]}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return cleaned;
}

export function redactSecrets(value, seen = new WeakSet()) {
  if (typeof value === 'string') return redactText(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[CIRCULAR]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => redactSecrets(item, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k) && typeof v === 'string' && v.length > 0) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactSecrets(v, seen);
    }
  }
  return out;
}

export function computeActionDigest(action) {
  const canonical = stableStringify(action);
  return createHash('sha256').update(canonical).digest('hex');
}

export function computeSha256(content) {
  return createHash('sha256').update(typeof content === 'string' ? content : JSON.stringify(content)).digest('hex');
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function resolveNearestRealpath(targetPath) {
  const resolved = path.resolve(targetPath);
  if (existsSync(resolved)) return realpathSync(resolved);
  const parts = [];
  let cursor = resolved;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    parts.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return path.join(realBase, ...parts);
}

export function assertPathWithinRoot(rootPath, targetPath) {
  if (typeof rootPath !== 'string' || !rootPath.trim()) throw new Error('PATH_INVALID_ROOT');
  if (typeof targetPath !== 'string' || !targetPath.trim()) throw new Error('PATH_INVALID_TARGET');
  const realRoot = realpathSync(path.resolve(rootPath));
  const candidate = path.isAbsolute(targetPath) ? targetPath : path.join(realRoot, targetPath);
  const realTarget = resolveNearestRealpath(candidate);
  const relative = path.relative(realRoot, realTarget);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    const err = new Error(`Path escapes workspace root: ${targetPath}`);
    err.code = 'PATH_OUT_OF_BOUNDS';
    throw err;
  }
  return realTarget;
}

export function intersectPermissions(layers = []) {
  const keys = ['readFiles', 'writeFiles', 'runShell', 'gitCommit', 'gitPush', 'network'];
  const effective = {};
  for (const key of keys) {
    effective[key] = layers.length > 0 && layers.every(layer => Boolean(layer?.[key]));
  }
  return effective;
}

export function allowlistedEnv(sourceEnv = process.env, extra = {}) {
  const env = {};
  for (const key of [
    'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'USER', 'LOGNAME',
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
  ]) {
    if (sourceEnv[key]) env[key] = sourceEnv[key];
  }
  for (const [k, v] of Object.entries(extra)) {
    if (SENSITIVE_KEY_RE.test(k)) continue;
    if (typeof v === 'string') env[k] = v;
  }
  return env;
}
