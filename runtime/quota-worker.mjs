import {
  CODEX_CONTINUE_PROMPT,
  DEFAULT_CODEX_RESET_BUFFER_MS,
  MAX_SESSION_INFO_UPDATES,
  buildCodexQuotaManualError,
  buildQuotaWaitState,
  detectCodexQuotaWait,
  formatCodexResetTimeLabel,
  isVerifiableCodexAcpProfile,
  waitForCodexReset,
} from './codex-quota-wait.mjs';
import { ORCHESTRATION_REVIEW_VERDICT_INSTRUCTION } from './review-outcome.mjs';

export {
  CODEX_CONTINUE_PROMPT,
  DEFAULT_CODEX_RESET_BUFFER_MS,
  MAX_SESSION_INFO_UPDATES,
  buildCodexQuotaManualError,
  buildQuotaWaitState,
  detectCodexQuotaWait,
  formatCodexResetTimeLabel,
  isVerifiableCodexAcpProfile,
  waitForCodexReset,
};

export const QUOTA_WAIT_STATUSES = Object.freeze(['waiting', 'waiting_slot', 'resuming']);

export function sanitizeQuotaWaitState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const provider = raw.provider === 'codex' ? 'codex' : null;
  const status = QUOTA_WAIT_STATUSES.includes(raw.status) ? raw.status : null;
  const resetAt = typeof raw.resetAt === 'string' && raw.resetAt.trim() ? raw.resetAt.trim() : null;
  if (!provider || !status || !resetAt) return null;
  return { provider, resetAt, status };
}

export function buildQuotaContinuationPrompt({
  basePrompt = CODEX_CONTINUE_PROMPT,
  interactionMode = 'default',
  mode = 'read-only',
  isOrchestrationReview = false,
} = {}) {
  const lines = [String(basePrompt || CODEX_CONTINUE_PROMPT).trim()];
  if (interactionMode === 'plan' || mode === 'read-only') {
    lines.push('【边界提醒】当前仍处于只读 / Plan 约束内，严禁修改文件、写入磁盘或执行写命令。');
  }
  if (isOrchestrationReview) {
    lines.push(ORCHESTRATION_REVIEW_VERDICT_INSTRUCTION);
  }
  return lines.join('\n');
}

export function resolveWorkerQuotaWaitBufferMs(overrideMs) {
  if (Number.isFinite(overrideMs) && overrideMs >= 0) return Math.round(overrideMs);
  const envRaw = process.env.ORCA_CODEX_QUOTA_WAIT_BUFFER_MS;
  if (envRaw !== undefined && envRaw !== '') {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
  }
  return DEFAULT_CODEX_RESET_BUFFER_MS;
}

export function formatQuotaWaitingReason(resetAtMs, status = 'waiting') {
  const label = formatCodexResetTimeLabel(resetAtMs);
  if (status === 'waiting_slot') {
    return `Codex 额度已到恢复时间（${label}），正在等待并发空位后沿原会话继续`;
  }
  if (status === 'resuming') {
    return `Codex 额度已恢复（${label}），正在沿原会话继续执行`;
  }
  return `Codex 用量已耗尽，等待至 ${label} 后沿原会话自动继续`;
}

/**
 * Inspect ACP v2 terminal failure metadata delivered on a normal `end_turn` PromptResponse `_meta`
 * (e.g. codex-acp `terminalFailurePromptResponse`) or via `session_info_update._meta`.
 * Only trusts structured provider metadata (never agent_message_chunk model text).
 * Returns null unless a terminal error (`severity === 'error'` or non-retrying `codex.error`) is active.
 */
export function extractTerminalSessionFailure(responseMeta, sessionInfoUpdates = []) {
  const resMeta = responseMeta && typeof responseMeta === 'object' ? responseMeta : null;
  const resFailure = resMeta?.jetbrains?.air?.sessionFailure;
  if (resFailure && typeof resFailure === 'object' && resFailure.severity === 'error') {
    return { kind: 'sessionFailure', failure: resFailure, meta: resMeta };
  }

  let activeFailure = null;
  let activeFailureMeta = null;
  let activeCodexError = null;
  let activeCodexErrorMeta = null;

  if (Array.isArray(sessionInfoUpdates)) {
    for (const upd of sessionInfoUpdates) {
      if (!upd || typeof upd !== 'object' || upd.sessionUpdate !== 'session_info_update') continue;
      const meta = upd._meta;
      if (!meta || typeof meta !== 'object') continue;
      const jetbrains = meta.jetbrains;
      const air = jetbrains && typeof jetbrains === 'object' ? jetbrains.air : null;
      if (air && typeof air === 'object') {
        if (air.sessionFailure && typeof air.sessionFailure === 'object') {
          activeFailure = air.sessionFailure;
          activeFailureMeta = meta;
        } else if (activeFailure) {
          // Matches codex-acp clearSessionFailure patching _meta.jetbrains.air without sessionFailure.
          activeFailure = null;
          activeFailureMeta = null;
        }
      }
      if (meta.codex?.error && typeof meta.codex.error === 'object' && meta.codex.error.willRetry !== true) {
        activeCodexError = meta.codex.error;
        activeCodexErrorMeta = meta;
      }
    }
  }

  if (activeFailure && activeFailure.severity === 'error') {
    const mergedMeta = resMeta ? { ...resMeta, ...activeFailureMeta } : activeFailureMeta;
    return { kind: 'sessionFailure', failure: activeFailure, meta: mergedMeta };
  }

  if (resMeta?.codex?.error && typeof resMeta.codex.error === 'object' && resMeta.codex.error.willRetry !== true) {
    return { kind: 'codexError', codexError: resMeta.codex.error, meta: resMeta };
  }

  if (activeCodexError) {
    const mergedMeta = resMeta ? { ...resMeta, ...activeCodexErrorMeta } : activeCodexErrorMeta;
    return { kind: 'codexError', codexError: activeCodexError, meta: mergedMeta };
  }

  return null;
}

export function buildTerminalSessionFailureError(extracted, sessionInfoUpdates = []) {
  if (!extracted || typeof extracted !== 'object') return null;
  let message = 'ACP 会话返回终止性失败状态';
  let code = 'ACP_SESSION_FAILURE';
  let data = null;

  if (extracted.kind === 'sessionFailure' && extracted.failure) {
    const sf = extracted.failure;
    const parts = [sf.title, sf.details].filter(v => typeof v === 'string' && v.trim());
    if (parts.length > 0) message = parts.join('\n');
    if (sf.category === 'access' || sf.category === 'auth') {
      code = 'ACP_AUTH_REQUIRED';
    }
  } else if (extracted.kind === 'codexError' && extracted.codexError) {
    const ce = extracted.codexError;
    const parts = [ce.additionalDetails, ce.message].filter(v => typeof v === 'string' && v.trim());
    if (parts.length > 0) message = parts.join('\n');
    data = ce;
  }

  const err = new Error(message);
  err.code = code;
  if (data) err.data = data;
  if (extracted.meta && typeof extracted.meta === 'object') {
    err._meta = extracted.meta;
  }
  if (Array.isArray(sessionInfoUpdates) && sessionInfoUpdates.length > 0) {
    Object.defineProperty(err, '__promptSessionInfoUpdates', {
      value: sessionInfoUpdates.slice(),
      enumerable: false,
      configurable: true,
    });
  }
  return err;
}
