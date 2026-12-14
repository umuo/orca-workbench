/**
 * Shared Codex ACP quota-exhaustion detection, reset-time parsing, and wake-aware waiting.
 *
 * Contract shared by both Main Session (runtime/acp-supervisor.mjs) and Subtask workers:
 * - detectCodexQuotaWait(error, { profile, updates, nowMs }) -> null | { resetAtMs: number | null }
 * - waitForCodexReset(resetAtMs, { signal, nowFn, bufferMs, maxChunkMs }) -> Promise<void>
 * - CODEX_CONTINUE_PROMPT -> minimal Chinese continuation instruction (never resends original prompt)
 *
 * Security / fail-closed principles:
 * - Only verifiable `codex-acp` profiles (rejects other drivers and explicit API-key bindings).
 * - Only trusts provider-level errors and bounded raw ACP `session_info_update` `_meta` from the same prompt.
 * - Never trusts model output text, tool outputs, or user prompt content.
 * - Excludes ordinary 429 / rateLimitExceeded, auth (401/403), billing/balance, context/budget, transport loss.
 * - When multiple quota windows are exhausted, waits for the LATEST explicit reset time across ALL exhausted
 *   windows; if any exhausted window has an unknown/unparseable reset time, fails closed ({ resetAtMs: null }).
 * - Minute-only precision timestamps round UP to the end of that minute (+60s) before waitForCodexReset adds bufferMs.
 */

export const CODEX_CONTINUE_PROMPT =
  '额度已恢复，请从刚才中断的位置继续完成未结束的工作，不要重复执行已完成的操作。';

export const DEFAULT_CODEX_RESET_BUFFER_MS = 5_000;
export const DEFAULT_WAIT_CHUNK_MS = 15_000;
export const MAX_SESSION_INFO_UPDATES = 32;
export const MAX_RESET_HORIZON_MS = 35 * 24 * 60 * 60 * 1000;

const MONTH_MAP = new Map([
  ['jan', 0], ['january', 0],
  ['feb', 1], ['february', 1],
  ['mar', 2], ['march', 2],
  ['apr', 3], ['april', 3],
  ['may', 4],
  ['jun', 5], ['june', 5],
  ['jul', 6], ['july', 6],
  ['aug', 7], ['august', 7],
  ['sep', 8], ['sept', 8], ['september', 8],
  ['oct', 9], ['october', 9],
  ['nov', 10], ['november', 10],
  ['dec', 11], ['december', 11],
]);

const API_KEY_AUTH_MARKERS = new Set([
  'apikey',
  'api_key',
  'api-key',
  'openai_api_key',
  'codex_api_key',
  'key',
]);

const EXCLUDED_CODEX_ERROR_KEYS = new Set([
  'ratelimitexceeded',
  'rate_limited',
  'contextwindowexceeded',
  'context_exhausted',
  'sessionbudgetexceeded',
  'budget_exhausted',
  'unauthorized',
  'auth_required',
  'sandboxerror',
  'responsestreamdisconnected',
  'responsetoomanyfailedattempts',
  'badrequest',
  'httpconnectionfailed',
  'internalservererror',
  'serveroverloaded',
  'overloaded',
  'flexunavailable',
  'cyberpolicy',
  'misalignmentpolicyviolation',
  'toomanydenials',
  'other',
]);

const EXCLUDED_HTTP_STATUSES = new Set([401, 402, 403, 429, 500, 502, 503, 504]);

const EXCLUDED_BILLING_RE = /\b(insufficient_quota|billing_hard_limit(?:_reached)?|payment[\s_-]*required|credit\s+balance\s+is\s+too\s+low|insufficient\s+credits?|out\s+of\s+credits?|check\s+your\s+plan\s+and\s+billing|exceeded\s+your\s+current\s+quota|account\s+deactivated|subscription\s+expired|ineligibletiererror)\b/i;
const EXCLUDED_AUTH_RE = /\b(unauthorized|auth_required|invalid_api_key|incorrect\s+api\s+key|authentication\s+failed|not\s+logged\s+in|login\s+required|sign\s+in\s+again|token\s+expired|http\s*401|status\s*401|http\s*403|status\s*403)\b/i;
const EXCLUDED_RATE_LIMIT_RE = /\b(ratelimitexceeded|rate[\s_-]*limit[\s_-]*exceeded|rate_limited|too\s+many\s+requests|requests\s+per\s+min(?:ute)?|tokens\s+per\s+min(?:ute)?|http\s*429|status\s*(?:code\s*)?429|\b429\b)\b/i;
const EXCLUDED_CONTEXT_BUDGET_RE = /\b(contextwindowexceeded|context_length_exceeded|context\s+window\s+exceeded|maximum\s+context\s+length|sessionbudgetexceeded|session\s+budget\s+exceeded|budget_exhausted|context_exhausted)\b/i;
const EXCLUDED_TRANSPORT_RE = /\b(econnreset|etimedout|econnrefused|epipe|socket\s+hang\s+up|stream\s+disconnected|websocket\s+.*(?:closed|error|disconnect)|transport\s*(?:lost|closed|error)|server\s+overloaded|overloaded)\b|提前退出/i;

const OFFICIAL_USAGE_LIMIT_TEXT_RE = /\b(you(?:'|’)?ve\s+hit\s+your\s+usage\s+limit|usage\s+limit\s+(?:exceeded|reached)|usagelimitexceeded|codex\s+usage\s+limit)\b/i;

const RESET_CUE_RE = /\b(?:try\s+again|resets?|available(?:\s+again)?|wait\s+until|quota\s+resets?)\s+(?:at|on|after|until|in)\s+([^.\n;!?\r]+(?:\.\d+)?)/gi;

/**
 * Check whether an agent profile is a verifiable `codex-acp` subscription/account profile.
 * Rejects other drivers and explicit API-key auth bindings.
 */
export function isVerifiableCodexAcpProfile(profile) {
  if (!profile || typeof profile !== 'object') return false;
  if (profile.driverKind !== 'codex-acp') return false;

  const authFields = [
    profile.authType,
    profile.authMode,
    profile.accountType,
    profile.authMethod,
    profile.billingMode,
    profile.selectedConfig?.authType,
    profile.selectedConfig?.authMode,
  ];
  for (const field of authFields) {
    if (typeof field === 'string' && API_KEY_AUTH_MARKERS.has(field.trim().toLowerCase())) {
      return false;
    }
  }

  const env = profile.environment;
  if (env && typeof env === 'object') {
    if (typeof env.OPENAI_API_KEY === 'string' && env.OPENAI_API_KEY.trim()) return false;
    if (typeof env.CODEX_API_KEY === 'string' && env.CODEX_API_KEY.trim()) return false;
  }

  return true;
}

function isValidFutureMs(ms, nowMs) {
  return Number.isFinite(ms) && Number.isFinite(nowMs) && ms > nowMs && ms <= nowMs + MAX_RESET_HORIZON_MS;
}

/**
 * Parse an explicit timezone token.
 * Accepts UTC, GMT, Z, or numeric offsets like +08:00, GMT+8, UTC-05:30.
 * Rejects ambiguous abbreviations (CST, PST, IST, EST, etc.) by returning { kind: 'ambiguous' }.
 */
function parseTimezoneToken(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return { kind: 'local' };

  const upper = token.toUpperCase();
  if (upper === 'Z' || upper === 'UTC' || upper === 'GMT') {
    return { kind: 'offset', offsetMinutes: 0 };
  }

  const m = upper.match(/^(?:(?:UTC|GMT))?([+-])(\d{1,2})(?::?(\d{2}))?$/);
  if (m) {
    const sign = m[1] === '-' ? -1 : 1;
    const hours = Number(m[2]);
    const minutes = m[3] ? Number(m[3]) : 0;
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes > 0)) {
      return { kind: 'ambiguous' };
    }
    return { kind: 'offset', offsetMinutes: sign * (hours * 60 + minutes) };
  }

  return { kind: 'ambiguous' };
}

function buildCalendarTimestamp({ year, monthIndex, day, hour, minute, second = 0, ms = 0, hasSeconds = false, tz }) {
  if (
    !Number.isInteger(year) || year < 2000 || year > 2100 ||
    !Number.isInteger(monthIndex) || monthIndex < 0 || monthIndex > 11 ||
    !Number.isInteger(day) || day < 1 || day > 31 ||
    !Number.isInteger(hour) || hour < 0 || hour > 23 ||
    !Number.isInteger(minute) || minute < 0 || minute > 59 ||
    !Number.isInteger(second) || second < 0 || second > 59 ||
    !Number.isInteger(ms) || ms < 0 || ms > 999
  ) {
    return null;
  }

  let timestampMs;
  if (tz?.kind === 'offset') {
    const check = new Date(Date.UTC(year, monthIndex, day, hour, minute, second, ms));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== monthIndex ||
      check.getUTCDate() !== day
    ) {
      return null;
    }
    timestampMs = check.getTime() - tz.offsetMinutes * 60_000;
  } else if (tz?.kind === 'local') {
    const check = new Date(year, monthIndex, day, hour, minute, second, ms);
    if (
      check.getFullYear() !== year ||
      check.getMonth() !== monthIndex ||
      check.getDate() !== day
    ) {
      return null;
    }
    timestampMs = check.getTime();
  } else {
    return null;
  }

  // Minute-only wall-clock precision (e.g. "2:30 PM" or "14:30") truncates seconds;
  // round UP to the end of that minute (+60_000 ms) so we never wake up early.
  if (!hasSeconds) {
    timestampMs += 60_000;
  }

  return timestampMs;
}

function normalizeHour12(hourRaw, meridiem) {
  if (!meridiem) {
    if (hourRaw < 0 || hourRaw > 23) return null;
    return hourRaw;
  }
  if (hourRaw < 1 || hourRaw > 12) return null;
  const up = meridiem.toUpperCase();
  if (up === 'AM') return hourRaw === 12 ? 0 : hourRaw;
  if (up === 'PM') return hourRaw === 12 ? 12 : hourRaw + 12;
  return null;
}

function getDatePartsInTz(nowMs, tz) {
  if (tz?.kind === 'offset') {
    const shifted = new Date(nowMs + tz.offsetMinutes * 60_000);
    return {
      year: shifted.getUTCFullYear(),
      monthIndex: shifted.getUTCMonth(),
      day: shifted.getUTCDate(),
    };
  }
  const d = new Date(nowMs);
  return {
    year: d.getFullYear(),
    monthIndex: d.getMonth(),
    day: d.getDate(),
  };
}

function parseIsoDateTimeClause(clause, nowMs) {
  const m = clause.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:\s*(Z|[+-]\d{2}:?\d{2}|(?:UTC|GMT)(?:[+-]\d{1,2}(?::?\d{2})?)?|[A-Za-z]{2,5}))?(?:\s*[\.,;)\]]*)?$/i,
  );
  if (!m) return null;

  const year = Number(m[1]);
  const monthIndex = Number(m[2]) - 1;
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const hasSeconds = m[6] !== undefined;
  const second = hasSeconds ? Number(m[6]) : 0;
  const ms = m[7] ? Number(m[7].padEnd(3, '0')) : 0;
  const tz = parseTimezoneToken(m[8] || '');
  if (tz.kind === 'ambiguous') return null;

  const resolved = buildCalendarTimestamp({ year, monthIndex, day, hour, minute, second, ms, hasSeconds, tz });
  return isValidFutureMs(resolved, nowMs) ? resolved : null;
}

function parseEnglishDateTimeClause(clause, nowMs) {
  // Format A: "Mar 15th, 2026 2:30 PM [TZ]" or "Dec 14, 2026 at 14:30 [TZ]" or "Dec 14, 2:30 PM [TZ]"
  const monthFirstRe = /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:,?\s+(?:at\s+)?)(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?(?:\s+([A-Za-z]{2,5}(?:[+-]\d{1,2}(?::?\d{2})?)?|[+-]\d{2}:?\d{2}))?(?:\s*[\.,;)\]]*)?$/i;
  // Format B: "15 Mar 2026 14:30 [TZ]" or "15th March, 2026 at 2:30 PM [TZ]"
  const dayFirstRe = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?(?:,?\s+(\d{4}))?(?:,?\s+(?:at\s+)?)(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?(?:\s+([A-Za-z]{2,5}(?:[+-]\d{1,2}(?::?\d{2})?)?|[+-]\d{2}:?\d{2}))?(?:\s*[\.,;)\]]*)?$/i;

  let monthRaw;
  let dayRaw;
  let yearRaw;
  let hourRaw;
  let minuteRaw;
  let secondRaw;
  let meridiem;
  let tzRaw;

  let m = clause.match(monthFirstRe);
  if (m) {
    [, monthRaw, dayRaw, yearRaw, hourRaw, minuteRaw, secondRaw, meridiem, tzRaw] = m;
  } else {
    m = clause.match(dayFirstRe);
    if (!m) return null;
    [, dayRaw, monthRaw, yearRaw, hourRaw, minuteRaw, secondRaw, meridiem, tzRaw] = m;
  }

  const monthIndex = MONTH_MAP.get(String(monthRaw || '').toLowerCase());
  if (monthIndex === undefined) return null;

  const day = Number(dayRaw);
  const hour = normalizeHour12(Number(hourRaw), meridiem);
  if (hour === null) return null;
  const minute = Number(minuteRaw);
  const hasSeconds = secondRaw !== undefined;
  const second = hasSeconds ? Number(secondRaw) : 0;

  // Reject trailing unknown/ambiguous timezone tokens (e.g., CST, PST, EST, IST).
  const tz = parseTimezoneToken(tzRaw || '');
  if (tz.kind === 'ambiguous') return null;

  if (yearRaw) {
    const year = Number(yearRaw);
    const resolved = buildCalendarTimestamp({ year, monthIndex, day, hour, minute, second, hasSeconds, tz });
    return isValidFutureMs(resolved, nowMs) ? resolved : null;
  }

  // Year omitted (e.g. "Jan 2, 3:00 PM"): try current year in target tz, then next year (only valid if within horizon).
  const nowParts = getDatePartsInTz(nowMs, tz);
  for (const candidateYear of [nowParts.year, nowParts.year + 1]) {
    const resolved = buildCalendarTimestamp({
      year: candidateYear,
      monthIndex,
      day,
      hour,
      minute,
      second,
      hasSeconds,
      tz,
    });
    if (isValidFutureMs(resolved, nowMs)) return resolved;
  }

  return null;
}

function parseTimeOfDayClause(clause, nowMs) {
  const m = clause.match(
    /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?(?:\s+([A-Za-z]{2,5}(?:[+-]\d{1,2}(?::?\d{2})?)?|[+-]\d{2}:?\d{2}))?(?:\s*[\.,;)\]]*)?$/i,
  );
  if (!m) return null;

  const hour = normalizeHour12(Number(m[1]), m[4]);
  if (hour === null) return null;
  const minute = Number(m[2]);
  const hasSeconds = m[3] !== undefined;
  const second = hasSeconds ? Number(m[3]) : 0;

  const tz = parseTimezoneToken(m[5] || '');
  if (tz.kind === 'ambiguous') return null;

  const { year, monthIndex, day } = getDatePartsInTz(nowMs, tz);
  const todayCandidate = buildCalendarTimestamp({
    year,
    monthIndex,
    day,
    hour,
    minute,
    second,
    hasSeconds,
    tz,
  });
  if (isValidFutureMs(todayCandidate, nowMs)) return todayCandidate;

  // Cross-midnight rollover to next calendar day (DST-safe for local timezone).
  let tomorrowYear = year;
  let tomorrowMonth = monthIndex;
  let tomorrowDay = day + 1;
  if (tz.kind === 'offset') {
    const nextUtc = new Date(Date.UTC(year, monthIndex, day + 1));
    tomorrowYear = nextUtc.getUTCFullYear();
    tomorrowMonth = nextUtc.getUTCMonth();
    tomorrowDay = nextUtc.getUTCDate();
  } else {
    const nextLocal = new Date(year, monthIndex, day + 1);
    tomorrowYear = nextLocal.getFullYear();
    tomorrowMonth = nextLocal.getMonth();
    tomorrowDay = nextLocal.getDate();
  }

  const tomorrowCandidate = buildCalendarTimestamp({
    year: tomorrowYear,
    monthIndex: tomorrowMonth,
    day: tomorrowDay,
    hour,
    minute,
    second,
    hasSeconds,
    tz,
  });
  return isValidFutureMs(tomorrowCandidate, nowMs) ? tomorrowCandidate : null;
}

function parseRelativeDurationClause(clause, nowMs) {
  const cleaned = clause.replace(/[\.,;)\]]+$/, '').trim();
  if (!cleaned) return null;

  // Strip optional leading "about " — reject vague phrasing like "a few minutes", "shortly", "soon"
  const tokenRe = /(\d+)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)\b/gi;
  let totalMs = 0;
  let matchCount = 0;
  let hasSecondsUnit = false;
  let cursor = 0;

  for (const match of cleaned.matchAll(tokenRe)) {
    const gap = cleaned.slice(cursor, match.index);
    if (gap && !/^[\s,]*(?:and\s+)?[\s,]*$/i.test(gap)) {
      return null;
    }
    const qty = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (!Number.isFinite(qty) || qty < 0) return null;
    if (unit === 'd' || unit.startsWith('day')) {
      totalMs += qty * 86_400_000;
    } else if (unit === 'h' || unit.startsWith('hr') || unit.startsWith('hour')) {
      totalMs += qty * 3_600_000;
    } else if (unit === 'm' || unit.startsWith('min')) {
      totalMs += qty * 60_000;
    } else if (unit === 's' || unit.startsWith('sec')) {
      totalMs += qty * 1_000;
      hasSecondsUnit = true;
    }
    matchCount++;
    cursor = match.index + match[0].length;
  }

  const trailing = cleaned.slice(cursor).trim();
  if (matchCount === 0 || trailing) return null;
  if (totalMs <= 0) return null;

  // Minute-only durations (e.g. "2 hours 15 minutes") can truncate seconds; round up +60s for safety.
  const targetMs = nowMs + totalMs + (hasSecondsUnit ? 0 : 60_000);
  return isValidFutureMs(targetMs, nowMs) ? targetMs : null;
}

function parseSingleResetClause(clauseRaw, nowMs, { allowDuration = false } = {}) {
  const clause = String(clauseRaw || '')
    .trim()
    .replace(/^[\(\[]+/, '')
    .replace(/[\)\]\.,;:]+$/, '')
    .trim();
  if (!clause) return null;

  if (allowDuration) {
    const dur = parseRelativeDurationClause(clause, nowMs);
    if (dur !== null) return dur;
  }

  const iso = parseIsoDateTimeClause(clause, nowMs);
  if (iso !== null) return iso;

  const enDate = parseEnglishDateTimeClause(clause, nowMs);
  if (enDate !== null) return enDate;

  const tod = parseTimeOfDayClause(clause, nowMs);
  if (tod !== null) return tod;

  return null;
}

/**
 * Parse an official Codex reset timestamp or duration string into an epoch millisecond value.
 * Returns null (fail-closed) when missing, ambiguous, past, or outside safe horizon.
 */
export function parseCodexResetTimeMs(text, { nowMs = Date.now() } = {}) {
  if (typeof text !== 'string' || !Number.isFinite(nowMs)) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 1. Check anchored official reset cues first ("try again at ...", "resets at ...", "try again in ...").
  const cueMatches = [...trimmed.matchAll(RESET_CUE_RE)];
  if (cueMatches.length > 0) {
    for (const match of cueMatches) {
      const fullCue = match[0];
      const isDurationCue = /\bin\s+/i.test(fullCue.slice(0, fullCue.length - match[1].length));
      // Trim trailing non-reset clauses like " or upgrade..." or " (UTC)" handling
      let rawClause = match[1].trim();
      // Preserve parenthesized timezone if present right after time, e.g., "2:30 PM (UTC)" -> "2:30 PM UTC"
      rawClause = rawClause.replace(/\s+\(([A-Za-z0-9:+-]{1,12})\)\s*$/, ' $1');
      // Cut off trailing " or ..." / " to ..." / " for ..."
      rawClause = rawClause.replace(/\s+(?:or|to|for|if|when|please)\b.*$/i, '').trim();
      const parsed = parseSingleResetClause(rawClause, nowMs, { allowDuration: isDurationCue });
      if (parsed !== null) return parsed;
    }
    return null;
  }

  // 2. Allow standalone date/time/ISO strings when no surrounding prose exists.
  const standaloneDuration = trimmed.match(/^in\s+(.+)$/i);
  if (standaloneDuration) {
    return parseSingleResetClause(standaloneDuration[1], nowMs, { allowDuration: true });
  }
  return parseSingleResetClause(trimmed, nowMs, { allowDuration: false });
}

function normalizeEpochResetValue(value, nowMs) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    return isValidFutureMs(ms, nowMs) ? ms : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        const ms = n < 1e12 ? n * 1000 : n;
        return isValidFutureMs(ms, nowMs) ? ms : null;
      }
    }
    return parseCodexResetTimeMs(trimmed, { nowMs });
  }
  return null;
}

function extractWindowResetMs(win, nowMs) {
  if (!win || typeof win !== 'object') return null;

  for (const key of ['resetsAt', 'resets_at', 'resetAt', 'reset_at', 'resetTimestamp', 'reset_timestamp']) {
    if (win[key] !== undefined && win[key] !== null) {
      const parsed = normalizeEpochResetValue(win[key], nowMs);
      if (parsed !== null) return parsed;
    }
  }

  for (const key of ['resetsInSeconds', 'resets_in_seconds', 'resetAfterSeconds', 'reset_after_seconds']) {
    const sec = Number(win[key]);
    if (Number.isFinite(sec) && sec > 0) {
      const ms = nowMs + sec * 1000;
      if (isValidFutureMs(ms, nowMs)) return ms;
    }
  }

  return null;
}

function isWindowExhausted(win) {
  if (!win || typeof win !== 'object') return false;
  if (win.exhausted === true || win.isExhausted === true || win.is_exhausted === true) return true;

  const usedPercent = win.usedPercent ?? win.used_percent;
  if (typeof usedPercent === 'number' && Number.isFinite(usedPercent) && usedPercent >= 100) {
    return true;
  }

  const remainingPercent = win.remainingPercent ?? win.remaining_percent;
  if (typeof remainingPercent === 'number' && Number.isFinite(remainingPercent) && remainingPercent <= 0) {
    return true;
  }

  const remaining = win.remaining ?? win.remainingCount ?? win.remaining_count;
  const total = win.limit ?? win.total ?? win.max;
  if (
    typeof remaining === 'number' && Number.isFinite(remaining) && remaining <= 0 &&
    typeof total === 'number' && Number.isFinite(total) && total > 0
  ) {
    return true;
  }

  const used = win.used;
  if (
    typeof used === 'number' && Number.isFinite(used) &&
    typeof total === 'number' && Number.isFinite(total) && total > 0 &&
    used >= total
  ) {
    return true;
  }

  return false;
}

function collectQuotaWindowsFromObject(root, out, seen) {
  if (!root || typeof root !== 'object' || seen.has(root)) return;
  seen.add(root);

  if (Array.isArray(root)) {
    for (const item of root) collectQuotaWindowsFromObject(item, out, seen);
    return;
  }

  // Check if this object itself looks like a single quota window
  const hasWindowSignal =
    root.usedPercent !== undefined ||
    root.used_percent !== undefined ||
    root.remainingPercent !== undefined ||
    root.remaining_percent !== undefined ||
    root.exhausted !== undefined ||
    root.isExhausted !== undefined ||
    (root.used !== undefined && root.total !== undefined);
  if (hasWindowSignal) {
    out.push(root);
  }

  for (const key of ['primary', 'secondary', 'individualLimit', 'individual_limit']) {
    if (root[key] && typeof root[key] === 'object') {
      collectQuotaWindowsFromObject(root[key], out, seen);
    }
  }
  for (const key of ['windows', 'rateLimits', 'rate_limits', 'additionalRateLimits', 'additional_rate_limits', 'quota']) {
    if (root[key] && typeof root[key] === 'object') {
      collectQuotaWindowsFromObject(root[key], out, seen);
    }
  }
  for (const key of ['rateLimitsByLimitId', 'rate_limits_by_limit_id']) {
    const mapObj = root[key];
    if (mapObj && typeof mapObj === 'object' && !Array.isArray(mapObj)) {
      for (const val of Object.values(mapObj)) {
        collectQuotaWindowsFromObject(val, out, seen);
      }
    }
  }
}

/**
 * Inspect structured quota window objects across provider sources.
 * When one or more windows are exhausted, returns the LATEST reset timestamp across ALL exhausted windows.
 * If ANY exhausted window has an unknown/unparseable/past reset time, fails closed with { hasExhausted: true, resetAtMs: null }.
 */
export function extractLatestExhaustedWindowResetMs(sources, { nowMs = Date.now() } = {}) {
  const list = Array.isArray(sources) ? sources : [sources];
  const windows = [];
  const seen = new Set();
  for (const src of list) {
    collectQuotaWindowsFromObject(src, windows, seen);
  }

  const exhausted = windows.filter(isWindowExhausted);
  if (exhausted.length === 0) {
    return { hasExhausted: false, resetAtMs: null };
  }

  let latestMs = null;
  for (const win of exhausted) {
    const resetMs = extractWindowResetMs(win, nowMs);
    if (resetMs === null) {
      // Fail closed: at least one exhausted window has no valid future reset time.
      return { hasExhausted: true, resetAtMs: null };
    }
    if (latestMs === null || resetMs > latestMs) {
      latestMs = resetMs;
    }
  }

  return { hasExhausted: true, resetAtMs: latestMs };
}

function getCodexErrorInfoKind(codexErrorInfo) {
  if (!codexErrorInfo) return null;
  if (typeof codexErrorInfo === 'string') return codexErrorInfo.trim();
  if (typeof codexErrorInfo === 'object' && !Array.isArray(codexErrorInfo)) {
    const keys = Object.keys(codexErrorInfo);
    if (keys.length === 1) return keys[0];
    if (typeof codexErrorInfo.type === 'string') return codexErrorInfo.type.trim();
    if (typeof codexErrorInfo.kind === 'string') return codexErrorInfo.kind.trim();
  }
  return null;
}

function extractHttpStatusCode(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of ['httpStatusCode', 'http_status_code', 'statusCode', 'status_code', 'status']) {
    const v = Number(obj[key]);
    if (Number.isInteger(v) && v >= 100 && v <= 599) return v;
  }
  if (obj.codexErrorInfo && typeof obj.codexErrorInfo === 'object') {
    for (const val of Object.values(obj.codexErrorInfo)) {
      const nested = extractHttpStatusCode(val);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function filterSessionInfoUpdates(updates) {
  if (!Array.isArray(updates) || updates.length === 0) return [];
  const bounded = updates.length > MAX_SESSION_INFO_UPDATES
    ? updates.slice(-MAX_SESSION_INFO_UPDATES)
    : updates;
  return bounded.filter(u => u && typeof u === 'object' && u.sessionUpdate === 'session_info_update');
}

/**
 * Detect whether a provider-level error/failure from a `codex-acp` prompt represents
 * authentic Codex account quota exhaustion (not 429, auth, billing, context, or transport loss).
 *
 * Returns:
 * - `null` if NOT authentic Codex quota exhaustion (caller should treat as normal error).
 * - `{ resetAtMs: number }` if authentic Codex quota exhaustion with a verified future reset timestamp.
 * - `{ resetAtMs: null }` if authentic Codex quota exhaustion whose reset time is missing/ambiguous (fail closed).
 */
export function detectCodexQuotaWait(error, { profile, updates = [], nowMs = Date.now() } = {}) {
  if (!isVerifiableCodexAcpProfile(profile)) return null;
  if (!error || typeof error !== 'object') return null;
  if (!Number.isFinite(nowMs)) return null;

  // Hard exclusion: manual cancellation / abort
  if (error.code === 'TURN_CANCELLED' || error.name === 'AbortError') return null;

  const infoUpdates = filterSessionInfoUpdates(updates);
  const errorData = error.data && typeof error.data === 'object' ? error.data : null;

  // Gather provider-only codexErrorInfo & typed sessionFailure records
  const codexErrorsFromMeta = [];
  const typedFailures = [];
  const structuredSources = [];

  if (errorData) structuredSources.push(errorData);
  if (error._meta && typeof error._meta === 'object') {
    structuredSources.push(error._meta);
    const sf = error._meta?.jetbrains?.air?.sessionFailure;
    if (sf && typeof sf === 'object') typedFailures.push(sf);
    if (error._meta?.codex && typeof error._meta.codex === 'object') {
      structuredSources.push(error._meta.codex);
      if (error._meta.codex.error && typeof error._meta.codex.error === 'object') {
        codexErrorsFromMeta.push(error._meta.codex.error);
      }
    }
  }

  for (const upd of infoUpdates) {
    const meta = upd._meta;
    if (!meta || typeof meta !== 'object') continue;
    structuredSources.push(meta);
    if (meta.codex && typeof meta.codex === 'object') {
      structuredSources.push(meta.codex);
      if (meta.codex.error && typeof meta.codex.error === 'object') {
        codexErrorsFromMeta.push(meta.codex.error);
      }
    }
    const sf = meta.jetbrains?.air?.sessionFailure;
    if (sf && typeof sf === 'object') {
      typedFailures.push(sf);
    }
  }

  // Inspect explicit codexErrorInfo on error / error.data / meta
  const directCodexInfo = errorData?.codexErrorInfo ?? error.codexErrorInfo ?? null;
  const directCodexKind = getCodexErrorInfoKind(directCodexInfo);
  if (directCodexKind && EXCLUDED_CODEX_ERROR_KEYS.has(directCodexKind.toLowerCase())) {
    return null;
  }

  // Inspect HTTP status codes on error / error.data / meta errors
  for (const obj of [error, errorData, ...codexErrorsFromMeta]) {
    const status = extractHttpStatusCode(obj);
    if (status !== null && EXCLUDED_HTTP_STATUSES.has(status)) {
      return null;
    }
  }

  // Collect provider-only textual error messages (NEVER model output or tool chunks)
  const providerTexts = [];
  const pushText = val => {
    if (typeof val === 'string' && val.trim()) providerTexts.push(val.trim());
  };
  pushText(errorData?.additionalDetails);
  pushText(errorData?.message);
  pushText(errorData?.details);
  for (const sf of typedFailures) {
    pushText(sf.details);
    pushText(sf.title);
  }
  for (const ce of codexErrorsFromMeta) {
    if (ce.willRetry !== true) {
      pushText(ce.additionalDetails);
      pushText(ce.message);
    }
  }
  pushText(error.message);

  const combinedText = providerTexts.join('\n');

  // Hard exclusion on non-quota error wording
  if (
    EXCLUDED_BILLING_RE.test(combinedText) ||
    EXCLUDED_AUTH_RE.test(combinedText) ||
    EXCLUDED_RATE_LIMIT_RE.test(combinedText) ||
    EXCLUDED_CONTEXT_BUDGET_RE.test(combinedText) ||
    EXCLUDED_TRANSPORT_RE.test(combinedText)
  ) {
    return null;
  }

  // Check positive confirmation from authentic codex-acp provider signals
  let confirmed = false;

  // Signal 1: Direct codexErrorInfo === 'usageLimitExceeded' on error or error.data
  if (directCodexKind && directCodexKind.toLowerCase() === 'usagelimitexceeded') {
    confirmed = true;
  }

  // Signal 2: Non-retrying session_info_update._meta.codex.error with usageLimitExceeded
  const terminalMetaCodexErrors = codexErrorsFromMeta.filter(ce => ce.willRetry !== true);
  if (!confirmed && terminalMetaCodexErrors.length > 0) {
    const lastMetaErr = terminalMetaCodexErrors[terminalMetaCodexErrors.length - 1];
    const metaKind = getCodexErrorInfoKind(lastMetaErr.codexErrorInfo);
    if (metaKind && EXCLUDED_CODEX_ERROR_KEYS.has(metaKind.toLowerCase())) {
      return null;
    }
    if (metaKind && metaKind.toLowerCase() === 'usagelimitexceeded') {
      confirmed = true;
    }
  }

  // Signal 3: ACP v2 typed sessionFailure (quota_exhausted policy: category === 'limit', severity === 'error', actions === [])
  if (!confirmed && typedFailures.length > 0) {
    const lastFailure = typedFailures[typedFailures.length - 1];
    const hasActions = Array.isArray(lastFailure.actions) && lastFailure.actions.length > 0;
    if (lastFailure.category !== 'limit' || hasActions) {
      return null;
    }
    if (lastFailure.severity === 'error') {
      const sfText = [lastFailure.title, lastFailure.details].filter(Boolean).join('\n');
      if (OFFICIAL_USAGE_LIMIT_TEXT_RE.test(sfText)) {
        confirmed = true;
      }
    }
  }

  // Signal 4: Provider JSON-RPC error object (from connection.prompt()) carrying official Codex usage limit wording
  if (!confirmed && (typeof error.code === 'number' || errorData !== null)) {
    const rpcText = [errorData?.message, errorData?.additionalDetails, error.message].filter(Boolean).join('\n');
    if (OFFICIAL_USAGE_LIMIT_TEXT_RE.test(rpcText)) {
      confirmed = true;
    }
  }

  if (!confirmed) return null;

  // Resolve reset timestamp (fail closed to { resetAtMs: null } when unknown or ambiguous)
  // Priority 1: Multi-window structured quota data -> latest reset across ALL exhausted windows
  const multiWindow = extractLatestExhaustedWindowResetMs(structuredSources, { nowMs });
  if (multiWindow.hasExhausted) {
    return { resetAtMs: multiWindow.resetAtMs };
  }

  // Priority 2: Direct structured reset fields on error.data / codexErrorInfo / meta
  const directStructuredCandidates = [
    errorData,
    typeof directCodexInfo === 'object' ? directCodexInfo?.usageLimitExceeded : null,
    ...terminalMetaCodexErrors,
    error._meta?.quota,
  ].filter(Boolean);
  for (const candidate of directStructuredCandidates) {
    const resetMs = extractWindowResetMs(candidate, nowMs);
    if (resetMs !== null) {
      return { resetAtMs: resetMs };
    }
  }

  // Priority 3: Official Codex reset copy in provider error strings
  for (const text of providerTexts) {
    const parsed = parseCodexResetTimeMs(text, { nowMs });
    if (parsed !== null) {
      return { resetAtMs: parsed };
    }
  }

  return { resetAtMs: null };
}

function createAbortError(signal) {
  const reason = signal?.reason;
  const isDefaultDomAbort =
    typeof DOMException !== 'undefined' &&
    reason instanceof DOMException &&
    reason.name === 'AbortError';
  if (reason instanceof Error && !isDefaultDomAbort) {
    return reason;
  }
  const err = new Error('用户手动停止当前任务');
  err.code = 'TURN_CANCELLED';
  err.name = 'AbortError';
  return err;
}

/**
 * Wake-aware, abortable wait until `resetAtMs + bufferMs`.
 * Sleeps in bounded short chunks (default 15s) and re-checks wall-clock time on every wake so
 * macOS sleep/wake jumps complete promptly without 32-bit setTimeout overflow or external polling.
 */
export async function waitForCodexReset(
  resetAtMs,
  {
    signal = null,
    nowFn = Date.now,
    bufferMs = DEFAULT_CODEX_RESET_BUFFER_MS,
    maxChunkMs = DEFAULT_WAIT_CHUNK_MS,
  } = {},
) {
  if (!Number.isFinite(resetAtMs)) {
    const err = new Error('无法等待 Codex 额度恢复：缺少有效的重置时间。');
    err.code = 'CODEX_QUOTA_INVALID_RESET_TIME';
    throw err;
  }

  if (signal?.aborted) {
    throw createAbortError(signal);
  }

  const safeBuffer = Number.isFinite(bufferMs) && bufferMs >= 0 ? bufferMs : DEFAULT_CODEX_RESET_BUFFER_MS;
  const targetMs = resetAtMs + safeBuffer;
  const chunkCap = Number.isFinite(maxChunkMs) && maxChunkMs > 0
    ? Math.min(maxChunkMs, 60_000)
    : DEFAULT_WAIT_CHUNK_MS;

  if (nowFn() >= targetMs) return;

  return new Promise((resolve, reject) => {
    let timer = null;
    let settled = false;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(signal));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
    }

    const scheduleNext = () => {
      if (settled) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      const remaining = targetMs - nowFn();
      if (remaining <= 0) {
        settled = true;
        cleanup();
        resolve();
        return;
      }
      const delay = Math.max(1, Math.min(remaining, chunkCap));
      timer = setTimeout(() => {
        timer = null;
        scheduleNext();
      }, delay);
    };

    scheduleNext();
  });
}

/**
 * Build the standardized quotaWait progress/status payload shared with Batch 2 UI.
 */
export function buildQuotaWaitState(resetAtMs, status = 'waiting') {
  if (!Number.isFinite(resetAtMs)) return null;
  const validStatus = status === 'waiting_slot' || status === 'resuming' ? status : 'waiting';
  return {
    provider: 'codex',
    resetAt: new Date(resetAtMs).toISOString(),
    status: validStatus,
  };
}

/**
 * Format a reset timestamp into a concise Chinese local wall-clock label.
 */
export function formatCodexResetTimeLabel(resetAtMs, { nowMs = Date.now() } = {}) {
  if (!Number.isFinite(resetAtMs)) return '未知时间';
  const target = new Date(resetAtMs);
  const now = new Date(nowMs);
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');

  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  if (sameDay) return `今天 ${hh}:${mm}`;

  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const isTomorrow =
    target.getFullYear() === tomorrow.getFullYear() &&
    target.getMonth() === tomorrow.getMonth() &&
    target.getDate() === tomorrow.getDate();
  if (isTomorrow) return `明天 ${hh}:${mm}`;

  return `${target.getMonth() + 1}月${target.getDate()}日 ${hh}:${mm}`;
}

/**
 * Build a clear, non-retryable Chinese error instructing manual verification when auto-continue cannot proceed.
 */
export function buildCodexQuotaManualError(reason, { resetAtMs = null, nowMs = Date.now(), detail = '' } = {}) {
  const timeHint = Number.isFinite(resetAtMs) ? `（预计恢复时间：${formatCodexResetTimeLabel(resetAtMs, { nowMs })}）` : '';
  let message;
  switch (reason) {
    case 'unknown_reset_time':
      message = 'Codex 额度已耗尽，但未返回明确的可解析恢复时间，已停止自动等待。请手动核查当前结果与 Codex 额度状态后再决定是否继续。';
      break;
    case 'second_exhaustion':
      message = `Codex 自动续跑一次后再次触及额度上限${timeHint}，已停止继续自动等待。请手动核查当前产出与剩余工作，避免重复执行。`;
      break;
    case 'connection_lost':
      message = '等待 Codex 额度恢复期间会话连接已断开，已停止自动续跑且不会重发原请求。请手动核查当前状态后再决定是否重试。';
      break;
    case 'stale_session':
      message = 'Codex 额度等待结束后原会话上下文已变化，已停止自动续跑。请手动核查当前状态后再继续。';
      break;
    default:
      message = `Codex 额度已耗尽${timeHint}，已停止自动继续。请手动核查当前状态后再决定是否继续。`;
      break;
  }
  if (detail) {
    message += `（详情：${String(detail).slice(0, 240)}）`;
  }
  const err = new Error(message);
  err.code = 'CODEX_QUOTA_EXHAUSTED';
  err.quotaReason = reason;
  err.noColdRetry = true;
  if (Number.isFinite(resetAtMs)) {
    err.resetAt = new Date(resetAtMs).toISOString();
  }
  return err;
}

const STANDALONE_CODEX_QUOTA_ERROR_MSG_RE =
  /^(?:you(?:'|’)?ve\s+hit\s+your\s+usage\s+limit|usage\s+limit\s+(?:exceeded|reached)|codex\s+usage\s+limit(?:\s+(?:exceeded|reached))?)(?:[.!:]\s*(?:(?:upgrade\s+to\s+[A-Za-z0-9 _+-]{1,48}(?:\s*\(https?:\/\/[^)\s]{1,160}\))?(?:,\s*visit\s+https?:\/\/[^\s,]{1,160}(?:\s+to\s+[A-Za-z0-9 _-]{1,48})?)?(?:\s+or\s+)?|(?:please\s+)?)?(?:try\s+again|resets?|available(?:\s+again)?|wait\s+until)\s+(?:at|on|after|until|in)\s+[A-Za-z0-9:,/+_\s-]{1,64}(?:\.\d{1,3}(?:Z|[+-]\d{2}:?\d{2})?)?|upgrade\s+to\s+[A-Za-z0-9 _+-]{1,48}(?:\s*\(https?:\/\/[^)\s]{1,160}\))?(?:,\s*visit\s+https?:\/\/[^\s,]{1,160}(?:\s+to\s+[A-Za-z0-9 _-]{1,48})?)?))?[.!]?$/i;

const TRAILING_QUOTA_ERROR_SUFFIX_RE =
  /(?:^|(?<=[\s。！？.!?;；）)\]]))(?:you(?:'|’)?ve\s+hit\s+your\s+usage\s+limit|usage\s+limit\s+(?:exceeded|reached)|codex\s+usage\s+limit(?:\s+(?:exceeded|reached))?)(?:[.!:]\s*(?:(?:upgrade\s+to\s+[A-Za-z0-9 _+-]{1,48}(?:\s*\(https?:\/\/[^)\s]{1,160}\))?(?:,\s*visit\s+https?:\/\/[^\s,]{1,160}(?:\s+to\s+[A-Za-z0-9 _-]{1,48})?)?(?:\s+or\s+)?|(?:please\s+)?)?(?:try\s+again|resets?|available(?:\s+again)?|wait\s+until)\s+(?:at|on|after|until|in)\s+[A-Za-z0-9:,/+_\s-]{1,64}(?:\.\d{1,3}(?:Z|[+-]\d{2}:?\d{2})?)?|upgrade\s+to\s+[A-Za-z0-9 _+-]{1,48}(?:\s*\(https?:\/\/[^)\s]{1,160}\))?(?:,\s*visit\s+https?:\/\/[^\s,]{1,160}(?:\s+to\s+[A-Za-z0-9 _-]{1,48})?)?))?[.!]?$/i;

function normalizeQuotaErrorText(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').trim();
}

function unwrapCodexServiceErrorText(raw) {
  const norm = normalizeQuotaErrorText(raw);
  if (!norm) return [];
  const results = [norm];
  if (norm.startsWith('{') && norm.endsWith('}')) {
    try {
      const parsed = JSON.parse(norm);
      if (
        parsed &&
        typeof parsed === 'object' &&
        parsed.type === 'error' &&
        typeof parsed.error?.message === 'string' &&
        parsed.error.message.trim()
      ) {
        results.push(normalizeQuotaErrorText(parsed.error.message));
      }
    } catch {}
  }
  return results;
}

/**
 * Extract verifiable provider-level Codex quota error texts from a confirmed failure signal
 * and its same-turn `session_info_update` metadata. Rejects short generic wrapper messages
 * (e.g. "Internal error") so normal prose can never be matched accidentally.
 */
export function extractVerifiedCodexQuotaErrorTexts(failureSignal, updates = []) {
  const rawInputs = [];
  if (failureSignal && typeof failureSignal === 'object') {
    rawInputs.push(
      failureSignal.data?.message,
      failureSignal.data?.additionalDetails,
      failureSignal.message,
      failureSignal._meta?.jetbrains?.air?.sessionFailure?.title,
      failureSignal._meta?.jetbrains?.air?.sessionFailure?.details,
    );
  }
  if (Array.isArray(updates)) {
    for (const upd of updates.slice(-MAX_SESSION_INFO_UPDATES)) {
      if (!upd || typeof upd !== 'object' || upd.sessionUpdate !== 'session_info_update') continue;
      const meta = upd._meta;
      if (!meta || typeof meta !== 'object') continue;
      rawInputs.push(
        meta.codex?.error?.message,
        meta.codex?.error?.additionalDetails,
        meta.jetbrains?.air?.sessionFailure?.title,
        meta.jetbrains?.air?.sessionFailure?.details,
      );
    }
  }

  const seen = new Set();
  const out = [];
  for (const input of rawInputs) {
    if (typeof input !== 'string' || !input.trim()) continue;
    for (const candidate of unwrapCodexServiceErrorText(input)) {
      if (!candidate || seen.has(candidate)) continue;
      // Only trust candidates that explicitly carry Codex usage-limit wording (never generic "Internal error" or short tokens)
      if (!OFFICIAL_USAGE_LIMIT_TEXT_RE.test(candidate)) continue;
      seen.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

/**
 * Check whether `candidateText` is strictly a standalone provider-emitted Codex quota error
 * (either an exact match to a verified provider error text, or an anchored standalone official
 * Codex usage-limit service error with no surrounding prose or quote wrappers).
 */
export function isVerifiedTrailingQuotaErrorText(candidateText, { providerErrorTexts = [] } = {}) {
  const norm = normalizeQuotaErrorText(candidateText);
  if (!norm || norm.length > 512) return false;
  if (Array.isArray(providerErrorTexts) && providerErrorTexts.length > 0) {
    for (const errText of providerErrorTexts) {
      if (errText && norm === errText) return true;
    }
  }
  if (norm.includes('\n')) return false;
  return STANDALONE_CODEX_QUOTA_ERROR_MSG_RE.test(norm);
}

function isAllowedQuotaTailBoundary(textBefore) {
  if (!textBefore) return true;
  const trimmedH = textBefore.replace(/[ \t]+$/, '');
  if (!trimmedH) return true;
  const lastChar = trimmedH[trimmedH.length - 1];
  // Never strip when preceded by quotes, colons, backticks, or alphanumerics (indicates quoted/cited prose)
  if (/['"`“‘”’「『《〈:：(\[A-Za-z0-9]/.test(lastChar)) return false;
  return /[\r\n。！？.!?;；）)\]]/.test(lastChar);
}

function trimCleanTrailingSeparator(textBefore, removedStart) {
  // Preserve preceding normal text intact; only trim trailing horizontal spaces/blank lines
  // that served solely as a separator before the stripped provider error chunk.
  if (!textBefore) return '';
  if (removedStart && /^\s/.test(removedStart)) return textBefore;
  return textBefore.replace(/(?:\n[ \t]*)+$/, '').replace(/[ \t]+$/, '');
}

/**
 * Strictly strip a provider-echoed trailing Codex quota error chunk ONLY when a verified
 * provider quota event has occurred (`verifiedQuotaEvent === true`).
 *
 * - Never runs when `verifiedQuotaEvent !== true`.
 * - Never strips substring matches inside normal prose or quoted citations.
 * - Preserves all preceding normal assistant text verbatim.
 */
export function stripVerifiedTrailingQuotaError(
  text,
  {
    verifiedQuotaEvent = false,
    lastChunk = '',
    failureSignal = null,
    updates = [],
    transformCandidate = null,
  } = {},
) {
  const rawText = typeof text === 'string' ? text : '';
  if (verifiedQuotaEvent !== true || !rawText) {
    return { text: rawText, stripped: false, removed: '' };
  }

  const baseCandidates = extractVerifiedCodexQuotaErrorTexts(failureSignal, updates);
  const providerErrorTexts = [];
  const seen = new Set();
  for (const cand of baseCandidates) {
    if (!seen.has(cand)) {
      seen.add(cand);
      providerErrorTexts.push(cand);
    }
    if (typeof transformCandidate === 'function') {
      const transformed = normalizeQuotaErrorText(transformCandidate(cand));
      if (transformed && !seen.has(transformed)) {
        seen.add(transformed);
        providerErrorTexts.push(transformed);
      }
    }
  }

  // Strategy 1 (strictest): exact chunk-boundary match on the final streamed chunk
  if (typeof lastChunk === 'string' && lastChunk.length > 0 && rawText.endsWith(lastChunk)) {
    if (isVerifiedTrailingQuotaErrorText(lastChunk, { providerErrorTexts })) {
      const before = rawText.slice(0, rawText.length - lastChunk.length);
      return {
        text: trimCleanTrailingSeparator(before, lastChunk),
        stripped: true,
        removed: lastChunk,
      };
    }
  }

  // Strategy 2: exact verified provider error string at the very tail (after valid boundary, ignoring trailing whitespace)
  const trimmedRight = rawText.replace(/[ \t\r\n]+$/, '');
  const normRight = trimmedRight.replace(/\r\n/g, '\n');
  const sortedErrors = [...providerErrorTexts].sort((a, b) => b.length - a.length);
  for (const errText of sortedErrors) {
    if (!errText || !normRight.endsWith(errText)) continue;
    const before = normRight.slice(0, normRight.length - errText.length);
    if (!isAllowedQuotaTailBoundary(before)) continue;
    return {
      text: trimCleanTrailingSeparator(before, ''),
      stripped: true,
      removed: rawText.slice(before.length),
    };
  }

  // Strategy 3: anchored standalone official Codex usage-limit service error at the very tail
  // (only when verifiedQuotaEvent === true, e.g. when provider error text differed from data.message or was structured-only)
  const suffixMatch = normRight.match(TRAILING_QUOTA_ERROR_SUFFIX_RE);
  if (suffixMatch && typeof suffixMatch.index === 'number') {
    const before = normRight.slice(0, suffixMatch.index);
    if (isAllowedQuotaTailBoundary(before)) {
      return {
        text: trimCleanTrailingSeparator(before, ''),
        stripped: true,
        removed: rawText.slice(before.length),
      };
    }
  }

  return { text: rawText, stripped: false, removed: '' };
}
