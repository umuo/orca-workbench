import { logger } from './logger.mjs';
import { DEFAULT_ACP_COMPLIANCE_POLICY } from './policy.mjs';

export { DEFAULT_ACP_COMPLIANCE_POLICY };

export const ACP_COMPLIANCE_SYSTEM_NOTICE = [
  '[GLOBAL ACP COMPLIANCE POLICY — MANDATORY]',
  'All actions must strictly comply with the official Terms of Service and Acceptable Use Policy of the underlying AI/ACP provider:',
  '1. Never attempt to bypass rate limits, usage quotas, authentication tiers, CAPTCHA/human-verification gates, or sandbox/policy boundaries.',
  '2. Never perform automated bulk scraping, account-sharing concurrency, or abusive high-frequency retries.',
  '3. If a provider returns rate-limit (429), quota exhaustion, authorization, or policy-refusal responses, stop immediately and report the exact limit to the user without retrying.',
].join('\n');

const ONE_HOUR_MS = 60 * 60 * 1000;

const RATE_LIMIT_RE = /\b429\b|rate[\s_-]?limit|too many requests|throttl|slow down|retry[- ]after|overloaded/i;
const QUOTA_RE = /quota|usage[\s_-]?limit|limit[\s_-]?exceeded|insufficient_quota|out of credits|billing/i;
const AUTH_OR_BAN_RE = /IneligibleTierError|account\s+(?:suspended|banned|disabled|locked|restricted)|terms of service|policy violation|usage policy|safety policy|abuse|captcha|verify you are human|unusual activity|suspicious activity|\b401\b|\b403\b|unauthorized|forbidden/i;

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function sanitizeAcpCompliancePolicy(raw = {}, base = DEFAULT_ACP_COMPLIANCE_POLICY) {
  const merged = { ...base, ...(raw && typeof raw === 'object' ? raw : {}) };
  return {
    acpPolicyComplianceMode: true, // Hard security/compliance invariant
    acpMaxConcurrencyPerAgent: clampInt(merged.acpMaxConcurrencyPerAgent, 1, 2, base.acpMaxConcurrencyPerAgent),
    acpMinIntervalSec: clampInt(merged.acpMinIntervalSec, 1, 30, base.acpMinIntervalSec),
    acpMaxRequestsPerHour: clampInt(merged.acpMaxRequestsPerHour, 5, 120, base.acpMaxRequestsPerHour),
    acpCooldownOnRateLimitMin: clampInt(merged.acpCooldownOnRateLimitMin, 5, 120, base.acpCooldownOnRateLimitMin),
  };
}

export function classifyAcpPolicyError(rawMessage) {
  const text = String(rawMessage ?? '').trim();
  if (!text) {
    return { isPolicyRisk: false, category: null, reason: '' };
  }
  if (AUTH_OR_BAN_RE.test(text)) {
    return {
      isPolicyRisk: true,
      category: 'auth_or_ban',
      reason: '检测到账号认证受限、政策拦截或异常活动信号',
    };
  }
  if (QUOTA_RE.test(text)) {
    return {
      isPolicyRisk: true,
      category: 'quota',
      reason: '检测到账号配额或用量上限提示',
    };
  }
  if (RATE_LIMIT_RE.test(text)) {
    return {
      isPolicyRisk: true,
      category: 'rate_limit',
      reason: '检测到厂商限流 / 请求过快（429 / rate limit）',
    };
  }
  return { isPolicyRisk: false, category: null, reason: '' };
}

export class AcpComplianceGuard {
  constructor(initialPolicy = DEFAULT_ACP_COMPLIANCE_POLICY) {
    this.policy = sanitizeAcpCompliancePolicy(initialPolicy);
    this.agents = new Map();
  }

  configure(patch = {}) {
    this.policy = sanitizeAcpCompliancePolicy(patch, this.policy);
    return this.getPolicy();
  }

  getPolicy() {
    return { ...this.policy };
  }

  #getState(agentId) {
    const id = typeof agentId === 'string' && agentId.trim() ? agentId.trim() : 'unknown';
    let state = this.agents.get(id);
    if (!state) {
      state = {
        agentId: id,
        active: 0,
        timestamps: [],
        lastStartedAt: 0,
        circuitOpenUntil: 0,
        circuitReason: '',
        circuitCategory: null,
      };
      this.agents.set(id, state);
    }
    return state;
  }

  #pruneOldTimestamps(state, now = Date.now()) {
    const cutoff = now - ONE_HOUR_MS;
    if (state.timestamps.length > 0 && state.timestamps[0] <= cutoff) {
      state.timestamps = state.timestamps.filter(ts => ts > cutoff);
    }
  }

  assertNotCircuitOpen(agentId) {
    const state = this.#getState(agentId);
    const now = Date.now();
    if (state.circuitOpenUntil > now) {
      const retryAfterSec = Math.max(1, Math.ceil((state.circuitOpenUntil - now) / 1000));
      const remainMin = Math.ceil(retryAfterSec / 60);
      const err = new Error(
        `ACP 合规保护已熔断 [${state.agentId}]：${state.circuitReason || '触发厂商风控或限流保护'}。请在 ${remainMin} 分钟（约 ${retryAfterSec} 秒）后再试，请遵守厂商使用政策勿强行重试。`,
      );
      err.code = 'ACP_POLICY_CIRCUIT_OPEN';
      err.agentId = state.agentId;
      err.retryAfterSec = retryAfterSec;
      throw err;
    }
    if (state.circuitOpenUntil > 0 && state.circuitOpenUntil <= now) {
      state.circuitOpenUntil = 0;
      state.circuitReason = '';
      state.circuitCategory = null;
    }
  }

  getAvailableSlots(agentId) {
    const state = this.#getState(agentId);
    const now = Date.now();
    if (state.circuitOpenUntil > now) return 0;
    return Math.max(0, this.policy.acpMaxConcurrencyPerAgent - state.active);
  }

  recordFailure(agentId, errorMessage) {
    const state = this.#getState(agentId);
    const classified = classifyAcpPolicyError(errorMessage);
    if (classified.isPolicyRisk) {
      const cooldownMs = this.policy.acpCooldownOnRateLimitMin * 60 * 1000;
      state.circuitOpenUntil = Math.max(state.circuitOpenUntil, Date.now() + cooldownMs);
      state.circuitReason = classified.reason;
      state.circuitCategory = classified.category;
      logger.warn('acp-compliance', 'Opened ACP compliance circuit breaker', {
        agentId: state.agentId,
        category: classified.category,
        cooldownMin: this.policy.acpCooldownOnRateLimitMin,
      });
    }
    return classified;
  }

  async acquire(agentId, { operation = 'worker', waitForCooldown = true } = {}) {
    const state = this.#getState(agentId);
    this.assertNotCircuitOpen(state.agentId);

    if (state.active >= this.policy.acpMaxConcurrencyPerAgent) {
      const err = new Error(
        `ACP 合规并发限制 [${state.agentId}]：同一账号同时最多允许 ${this.policy.acpMaxConcurrencyPerAgent} 个活动会话，以防并发过高触发风控。`,
      );
      err.code = 'ACP_POLICY_CONCURRENCY_LIMIT';
      err.agentId = state.agentId;
      throw err;
    }

    const now0 = Date.now();
    this.#pruneOldTimestamps(state, now0);
    if (state.timestamps.length >= this.policy.acpMaxRequestsPerHour) {
      const oldest = state.timestamps[0];
      const waitSec = Math.max(1, Math.ceil((oldest + ONE_HOUR_MS - now0) / 1000));
      const err = new Error(
        `ACP 合规频控限制 [${state.agentId}]：近 1 小时调用已达上限（${this.policy.acpMaxRequestsPerHour} 次），请约 ${waitSec} 秒后再试以保护账号安全。`,
      );
      err.code = 'ACP_POLICY_RATE_LIMIT';
      err.agentId = state.agentId;
      err.retryAfterSec = waitSec;
      throw err;
    }

    // Reserve concurrency slot before awaiting interval cooldown to prevent races
    state.active += 1;
    let timestampRecorded = false;
    try {
      const minIntervalMs = this.policy.acpMinIntervalSec * 1000;
      if (waitForCooldown && minIntervalMs > 0 && state.lastStartedAt > 0) {
        const elapsed = Date.now() - state.lastStartedAt;
        const remaining = minIntervalMs - elapsed;
        if (remaining > 0) {
          logger.info('acp-compliance', 'Throttling ACP request to comply with min interval', {
            agentId: state.agentId,
            operation,
            waitMs: remaining,
          });
          await sleep(remaining);
        }
      }

      this.assertNotCircuitOpen(state.agentId);

      const now = Date.now();
      this.#pruneOldTimestamps(state, now);
      if (state.timestamps.length >= this.policy.acpMaxRequestsPerHour) {
        const oldest = state.timestamps[0];
        const waitSec = Math.max(1, Math.ceil((oldest + ONE_HOUR_MS - now) / 1000));
        const err = new Error(
          `ACP 合规频控限制 [${state.agentId}]：近 1 小时调用已达上限（${this.policy.acpMaxRequestsPerHour} 次），请约 ${waitSec} 秒后再试以保护账号安全。`,
        );
        err.code = 'ACP_POLICY_RATE_LIMIT';
        err.agentId = state.agentId;
        err.retryAfterSec = waitSec;
        throw err;
      }

      state.lastStartedAt = now;
      state.timestamps.push(now);
      timestampRecorded = true;
    } catch (err) {
      state.active = Math.max(0, state.active - 1);
      throw err;
    }

    let released = false;
    return {
      agentId: state.agentId,
      release: ({ ok = true, errorMessage = '', skipped = false } = {}) => {
        if (released) return;
        released = true;
        state.active = Math.max(0, state.active - 1);
        if (skipped && timestampRecorded && state.timestamps.length > 0) {
          state.timestamps.pop();
          return;
        }
        if (!ok && errorMessage) {
          this.recordFailure(state.agentId, errorMessage);
        }
      },
    };
  }

  resetCircuit(agentId = null) {
    if (agentId) {
      const state = this.agents.get(agentId);
      if (state) {
        state.circuitOpenUntil = 0;
        state.circuitReason = '';
        state.circuitCategory = null;
      }
      return;
    }
    for (const state of this.agents.values()) {
      state.circuitOpenUntil = 0;
      state.circuitReason = '';
      state.circuitCategory = null;
    }
  }

  resetAll() {
    this.agents.clear();
  }

  getStatus() {
    const now = Date.now();
    const agents = [];
    for (const state of this.agents.values()) {
      this.#pruneOldTimestamps(state, now);
      if (state.circuitOpenUntil > 0 && state.circuitOpenUntil <= now) {
        state.circuitOpenUntil = 0;
        state.circuitReason = '';
        state.circuitCategory = null;
      }
      const circuitOpen = state.circuitOpenUntil > now;
      agents.push({
        agentId: state.agentId,
        active: state.active,
        requestsLastHour: state.timestamps.length,
        hourlyLimit: this.policy.acpMaxRequestsPerHour,
        circuitOpen,
        circuitRemainingSec: circuitOpen ? Math.max(1, Math.ceil((state.circuitOpenUntil - now) / 1000)) : 0,
        circuitReason: state.circuitReason || '',
        circuitCategory: state.circuitCategory || null,
        lastStartedAt: state.lastStartedAt || null,
      });
    }
    return {
      policy: this.getPolicy(),
      agents,
    };
  }
}

export const defaultAcpComplianceGuard = new AcpComplianceGuard();
