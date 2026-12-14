import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

import {
  CODEX_CONTINUE_PROMPT,
  detectCodexQuotaWait,
  extractLatestExhaustedWindowResetMs,
  isVerifiableCodexAcpProfile,
  parseCodexResetTimeMs,
  stripVerifiedTrailingQuotaError,
  waitForCodexReset,
} from '../runtime/codex-quota-wait.mjs';
import {
  handleUserTurnWithAcp,
  superviseRunWithAcp,
  shutdownAllWarmAcpSessions,
} from '../runtime/acp-supervisor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'codex-quota-main-acp-fixture.mjs');

const TEST_TMP_BASE = process.env.ORCA_TEST_TMPDIR || process.env.TMPDIR || tmpdir();

function makeTempDir(prefix) {
  return mkdtempSync(path.join(TEST_TMP_BASE, prefix));
}

function readTrace(traceFile) {
  try {
    const raw = readFileSync(traceFile, 'utf8').trim();
    if (!raw) return [];
    return raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

let modelSeq = 0;

function makeCodexModel(fixtureArgs, overrides = {}) {
  const uniqueId = overrides.id || `codex-test-main-${++modelSeq}`;
  return {
    provider: 'acp',
    transport: 'acp',
    acpModel: 'gpt-5-codex',
    agentProfile: {
      id: uniqueId,
      name: overrides.name || 'Codex',
      driverKind: overrides.driverKind ?? 'codex-acp',
      canExecute: true,
      command: process.execPath,
      args: [FIXTURE_PATH, ...fixtureArgs],
      selectedModel: 'gpt-5-codex',
      capabilities: { steering: false },
      ...(overrides.profileExtra || {}),
    },
  };
}

// ============================================================================
// 1. Unit tests: parseCodexResetTimeMs
// ============================================================================

test('parseCodexResetTimeMs parses official English date/time with minute-precision end-of-minute rounding', () => {
  const nowMs = Date.UTC(2026, 2, 15, 10, 0, 0); // 2026-03-15T10:00:00Z
  const msg = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Mar 15th, 2026 2:30 PM UTC.";
  const parsed = parseCodexResetTimeMs(msg, { nowMs });
  // 14:30 minute precision rounds UP to end of minute -> 14:31:00Z
  assert.equal(parsed, Date.UTC(2026, 2, 15, 14, 31, 0));
});

test('parseCodexResetTimeMs handles ISO timestamps (seconds exact vs minute-only rounded up) and offsets', () => {
  const nowMs = Date.UTC(2026, 11, 14, 0, 0, 0); // 2026-12-14T00:00:00Z
  assert.equal(
    parseCodexResetTimeMs('Usage limit reached. Resets at 2026-12-14T02:15:30Z.', { nowMs }),
    Date.UTC(2026, 11, 14, 2, 15, 30),
  );
  assert.equal(
    parseCodexResetTimeMs('Resets at 2026-12-14T02:15Z', { nowMs }),
    Date.UTC(2026, 11, 14, 2, 16, 0),
  );
  assert.equal(
    parseCodexResetTimeMs('Try again at Dec 14, 2026 14:30 GMT+8.', { nowMs }),
    Date.UTC(2026, 11, 14, 6, 31, 0),
  );
});

test('parseCodexResetTimeMs handles relative today, cross-midnight, year rollover, and relative durations', () => {
  // Same day UTC: now 10:00Z -> try again at 3:45 PM UTC -> 15:46:00Z
  const morningUtc = Date.UTC(2026, 11, 14, 10, 0, 0);
  assert.equal(
    parseCodexResetTimeMs('Try again at 3:45 PM UTC.', { nowMs: morningUtc }),
    Date.UTC(2026, 11, 14, 15, 46, 0),
  );

  // Cross-midnight UTC: now 23:30Z -> try again at 12:05 AM UTC -> next day 00:06:00Z
  const lateNightUtc = Date.UTC(2026, 11, 14, 23, 30, 0);
  assert.equal(
    parseCodexResetTimeMs('Try again at 12:05 AM UTC.', { nowMs: lateNightUtc }),
    Date.UTC(2026, 11, 15, 0, 6, 0),
  );

  // Local cross-midnight test (timezone-independent using local Date constructor)
  const localLate = new Date(2026, 11, 14, 23, 40, 0, 0).getTime();
  const localExpected = new Date(2026, 11, 15, 0, 16, 0, 0).getTime();
  assert.equal(
    parseCodexResetTimeMs('Try again at 00:15.', { nowMs: localLate }),
    localExpected,
  );

  // Year rollover without explicit year: Dec 31 -> Jan 2
  const newYearsEve = Date.UTC(2026, 11, 31, 22, 0, 0);
  assert.equal(
    parseCodexResetTimeMs('Try again at Jan 2, 3:00 PM UTC.', { nowMs: newYearsEve }),
    Date.UTC(2027, 0, 2, 15, 1, 0),
  );

  // Relative durations
  assert.equal(
    parseCodexResetTimeMs('Try again in 2 hours 15 minutes.', { nowMs: morningUtc }),
    morningUtc + (2 * 3600 + 16 * 60) * 1000,
  );
  assert.equal(
    parseCodexResetTimeMs('Resets in 45 seconds.', { nowMs: morningUtc }),
    morningUtc + 45_000,
  );
});

test('parseCodexResetTimeMs fails closed on ambiguous timezones, past dates, vague wording, and unanchored prose', () => {
  const nowMs = Date.UTC(2026, 11, 14, 10, 0, 0);
  assert.equal(parseCodexResetTimeMs('Try again at 3:45 PM CST.', { nowMs }), null);
  assert.equal(parseCodexResetTimeMs('Try again at 3:45 PM PST.', { nowMs }), null);
  assert.equal(parseCodexResetTimeMs('Try again at 3:45 PM IST.', { nowMs }), null);
  assert.equal(parseCodexResetTimeMs('Try again at Dec 13, 2026 3:45 PM UTC.', { nowMs }), null);
  assert.equal(parseCodexResetTimeMs('Try again later.', { nowMs }), null);
  assert.equal(parseCodexResetTimeMs('Try again in a few minutes.', { nowMs }), null);
  assert.equal(parseCodexResetTimeMs('Meeting scheduled for Dec 15, 2026 3:00 PM UTC.', { nowMs }), null);
});

// ============================================================================
// 2. Unit tests: detectCodexQuotaWait & multi-window & fail-closed exclusions
// ============================================================================

test('detectCodexQuotaWait validates driverKind and rejects apiKey bindings', () => {
  const nowMs = Date.UTC(2026, 11, 14, 1, 0, 0);
  const validErr = {
    code: -32603,
    message: 'Internal error',
    data: {
      codexErrorInfo: 'usageLimitExceeded',
      message: "You've hit your usage limit. Try again at 2026-12-14T02:00:00Z.",
    },
  };

  assert.equal(isVerifiableCodexAcpProfile({ driverKind: 'codex-acp' }), true);
  assert.equal(isVerifiableCodexAcpProfile({ driverKind: 'claude-acp' }), false);
  assert.equal(isVerifiableCodexAcpProfile({ driverKind: 'codex-acp', authType: 'apiKey' }), false);
  assert.equal(isVerifiableCodexAcpProfile({ driverKind: 'codex-acp', environment: { OPENAI_API_KEY: 'sk-test' } }), false);

  assert.deepEqual(
    detectCodexQuotaWait(validErr, { profile: { driverKind: 'codex-acp' }, nowMs }),
    { resetAtMs: Date.UTC(2026, 11, 14, 2, 0, 0) },
  );
  assert.equal(
    detectCodexQuotaWait(validErr, { profile: { driverKind: 'claude-acp' }, nowMs }),
    null,
  );
  assert.equal(
    detectCodexQuotaWait(validErr, { profile: { driverKind: 'codex-acp', authType: 'apiKey' }, nowMs }),
    null,
  );
});

test('detectCodexQuotaWait selects LATEST reset across multiple exhausted windows and fails closed if any exhausted window lacks reset time', () => {
  const nowMs = Date.UTC(2026, 11, 14, 1, 0, 0);
  const profile = { driverKind: 'codex-acp' };
  const err = {
    code: -32603,
    message: 'Internal error',
    data: {
      codexErrorInfo: 'usageLimitExceeded',
      message: "You've hit your usage limit. Try again at 2026-12-14T02:00:00Z.",
    },
  };

  const earlierSec = Math.floor(Date.UTC(2026, 11, 14, 2, 0, 0) / 1000);
  const laterSec = Math.floor(Date.UTC(2026, 11, 14, 8, 30, 0) / 1000);

  // Both primary and secondary exhausted -> pick LATER (secondary)
  const bothExhausted = detectCodexQuotaWait(err, {
    profile,
    nowMs,
    updates: [{
      sessionUpdate: 'session_info_update',
      _meta: {
        codex: {
          rateLimits: {
            primary: { usedPercent: 100, resetsAt: earlierSec },
            secondary: { usedPercent: 100, resetsAt: laterSec },
          },
        },
      },
    }],
  });
  assert.deepEqual(bothExhausted, { resetAtMs: laterSec * 1000 });

  // Only primary exhausted, secondary healthy (50%) -> pick primary
  const onlyPrimary = detectCodexQuotaWait(err, {
    profile,
    nowMs,
    updates: [{
      sessionUpdate: 'session_info_update',
      _meta: {
        codex: {
          rateLimits: {
            primary: { usedPercent: 100, resetsAt: earlierSec },
            secondary: { usedPercent: 50, resetsAt: laterSec },
          },
        },
      },
    }],
  });
  assert.deepEqual(onlyPrimary, { resetAtMs: earlierSec * 1000 });

  // Secondary exhausted but MISSING resetsAt -> fail closed ({ resetAtMs: null })
  const missingSecondaryReset = detectCodexQuotaWait(err, {
    profile,
    nowMs,
    updates: [{
      sessionUpdate: 'session_info_update',
      _meta: {
        codex: {
          rateLimits: {
            primary: { usedPercent: 100, resetsAt: earlierSec },
            secondary: { usedPercent: 100, resetsAt: null },
          },
        },
      },
    }],
  });
  assert.deepEqual(missingSecondaryReset, { resetAtMs: null });
  assert.deepEqual(
    extractLatestExhaustedWindowResetMs({ primary: { remainingPercent: 0, resetsAt: earlierSec } }, { nowMs }),
    { hasExhausted: true, resetAtMs: earlierSec * 1000 },
  );
});

test('detectCodexQuotaWait rejects 429, auth, billing, context/budget, transport loss, willRetry-only, and non-session_info_update spoofs', () => {
  const nowMs = Date.UTC(2026, 11, 14, 1, 0, 0);
  const profile = { driverKind: 'codex-acp' };

  const rejectedCases = [
    // Ordinary 429 / rateLimitExceeded
    { code: -32603, data: { codexErrorInfo: 'rateLimitExceeded', httpStatusCode: 429, message: 'Rate limit exceeded, try again at 2026-12-14T02:00:00Z' } },
    // Auth 401
    { code: -32603, data: { codexErrorInfo: 'unauthorized', httpStatusCode: 401, message: 'Unauthorized' } },
    // Billing / API insufficient_quota
    { code: -32603, data: { message: 'You exceeded your current quota, please check your plan and billing details (insufficient_quota).' } },
    { code: -32603, data: { message: 'Your credit balance is too low to access the API.' } },
    // Context / session budget
    { code: -32603, data: { codexErrorInfo: 'contextWindowExceeded', message: 'Context window exceeded' } },
    { code: -32603, data: { codexErrorInfo: 'sessionBudgetExceeded', message: 'Session budget exceeded' } },
    // Transport loss
    { code: -32603, data: { codexErrorInfo: 'responseStreamDisconnected', message: 'Stream disconnected' } },
    // ACP v2 rate_limited (actions: ['retry']) must NOT be treated as quota_exhausted
    {
      stopReason: 'end_turn',
      _meta: {
        jetbrains: {
          air: {
            sessionFailure: {
              category: 'limit',
              severity: 'error',
              title: "You've hit your usage limit",
              details: 'Try again at 2026-12-14T02:00:00Z.',
              actions: ['retry'],
            },
          },
        },
      },
    },
  ];

  for (const err of rejectedCases) {
    assert.equal(detectCodexQuotaWait(err, { profile, nowMs }), null);
  }

  // Transient willRetry: true meta update with generic error must NOT trigger quota wait
  assert.equal(
    detectCodexQuotaWait(new Error('Generic failure'), {
      profile,
      nowMs,
      updates: [{
        sessionUpdate: 'session_info_update',
        _meta: {
          codex: {
            error: {
              codexErrorInfo: 'usageLimitExceeded',
              willRetry: true,
              message: "You've hit your usage limit. Try again at 2026-12-14T02:00:00Z.",
            },
          },
        },
      }],
    }),
    null,
  );

  // Model/tool text updates passed into updates[] must be ignored
  assert.equal(
    detectCodexQuotaWait(new Error('Normal error'), {
      profile,
      nowMs,
      updates: [{
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: "usageLimitExceeded You've hit your usage limit. Try again at 2026-12-14T02:00:00Z." },
        _meta: { codex: { error: { codexErrorInfo: 'usageLimitExceeded' } } },
      }],
    }),
    null,
  );
});

// ============================================================================
// 3. Unit tests: waitForCodexReset (sleep/wake jump + buffer + AbortSignal)
// ============================================================================

test('waitForCodexReset handles OS sleep/wake clock jumps, enforces bufferMs, and cancels cleanly via AbortSignal', async () => {
  // Simulate 2-hour sleep jump on controllable clock
  let virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
  const resetAtMs = virtualNow + 2 * 3600 * 1000;
  const bufferMs = 5_000;

  let resolved = false;
  const waitPromise = waitForCodexReset(resetAtMs, {
    nowFn: () => virtualNow,
    bufferMs,
    maxChunkMs: 25,
  }).then(() => {
    resolved = true;
  });

  // Jump to exact resetAtMs (before buffer expires) -> must STILL be waiting
  virtualNow = resetAtMs;
  await new Promise(r => setTimeout(r, 40));
  assert.equal(resolved, false);

  // Jump past resetAtMs + bufferMs (simulating system wake) -> resolves on next chunk
  virtualNow = resetAtMs + bufferMs + 100;
  await waitPromise;
  assert.equal(resolved, true);

  // Immediate abort during long wait
  const ac = new AbortController();
  const abortPromise = waitForCodexReset(virtualNow + 3600_000, {
    signal: ac.signal,
    nowFn: () => virtualNow,
    bufferMs: 5_000,
    maxChunkMs: 500,
  });
  setTimeout(() => ac.abort(), 20);
  await assert.rejects(abortPromise, err => err?.code === 'TURN_CANCELLED');
});

// ============================================================================
// 4. Local ACP Integration Tests (Main Direct Chat, Orchestration Lead, Warm Reuse)
// ============================================================================

test('Direct chat ACP v1: waits across Codex usageLimitExceeded, continues ONCE in same live session with CODEX_CONTINUE_PROMPT, preserves partial output, emits & clears quotaWait', async () => {
  const dir = makeTempDir('u74-main-v1-');
  const traceFile = path.join(dir, 'trace.jsonl');
  try {
    let virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
    const resetIso = '2026-12-14T01:05:00Z';
    const resetMs = Date.parse(resetIso);
    const model = makeCodexModel([
      '--scenario=quota-once-v1',
      `--trace-file=${traceFile}`,
      `--reset-text=${resetIso}`,
      '--partial-before-limit=1',
      '--reply-text=后半段续跑完成。',
    ]);

    const events = [];
    let advanced = false;

    const result = await handleUserTurnWithAcp({
      goal: '请帮我分析项目结构并总结关键风险',
      team: [],
      model,
      timeoutMs: 120, // Intentionally short: proves waiting does NOT consume execution timeout!
      onProgress: evt => {
        events.push(evt);
        if (evt?.kind === 'stage' && evt.stage === 'quota_wait' && !advanced) {
          advanced = true;
          // Hold longer than timeoutMs (180ms > 120ms) to prove watchdog is paused during quota wait!
          setTimeout(() => {
            virtualNow = resetMs + 6_000;
          }, 180);
        }
      },
      quotaWaitOptions: {
        nowFn: () => virtualNow,
        bufferMs: 5_000,
        maxChunkMs: 25,
      },
    });

    assert.equal(result.mode, 'direct');
    // Partial work kept, trailing service error chunk stripped, continuation appended cleanly
    assert.match(result.reply, /前半段已完成。/);
    assert.match(result.reply, /后半段续跑完成。/);
    assert.doesNotMatch(result.reply, /You've hit your usage limit/i);

    // Verify wire trace: 1 spawn, 1 session, 2 prompts on SAME sessionId, prompt #2 is strictly CODEX_CONTINUE_PROMPT
    const trace = readTrace(traceFile);
    const spawns = trace.filter(t => t.event === 'spawn');
    const prompts = trace.filter(t => t.event === 'prompt');
    assert.equal(spawns.length, 1);
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0].sessionId, prompts[1].sessionId);
    assert.equal(prompts[0].reqSessionId, prompts[1].reqSessionId);
    assert.match(prompts[0].text, /请帮我分析项目结构并总结关键风险/);
    assert.equal(prompts[1].text, CODEX_CONTINUE_PROMPT);
    assert.doesNotMatch(prompts[1].text, /请帮我分析项目结构并总结关键风险/);

    // Verify progress events contract for Batch 2 UI
    const waitEvt = events.find(e => e.kind === 'stage' && e.stage === 'quota_wait');
    assert.ok(waitEvt, 'should emit quota_wait stage');
    assert.deepEqual(waitEvt.quotaWait, {
      provider: 'codex',
      resetAt: new Date(resetMs).toISOString(),
      status: 'waiting',
    });
    assert.match(waitEvt.label, /Codex 额度已达上限/);

    const resumingEvt = events.find(e => e.kind === 'stage' && e.stage === 'quota_resuming');
    assert.ok(resumingEvt, 'should emit quota_resuming stage');
    assert.doesNotMatch(resumingEvt.label, /已恢复/, 'quota_resuming must not prematurely claim recovery before server response');
    assert.match(resumingEvt.label, /已到重置时间/);
    assert.deepEqual(resumingEvt.quotaWait, {
      provider: 'codex',
      resetAt: new Date(resetMs).toISOString(),
      status: 'resuming',
    });

    const clearedEvts = events.filter(e => e.kind === 'stage' && e.quotaWait === null);
    assert.ok(clearedEvts.length >= 1, 'should clear quotaWait to null on completion');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Direct chat ACP v2 typed sessionFailure: detects resolved terminalFailurePromptResponse and auto-continues once', async () => {
  const dir = makeTempDir('u74-main-v2-');
  const traceFile = path.join(dir, 'trace.jsonl');
  try {
    let virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
    const resetIso = '2026-12-14T01:10:00Z';
    const resetMs = Date.parse(resetIso);
    const model = makeCodexModel([
      '--scenario=quota-once-v2',
      `--trace-file=${traceFile}`,
      `--reset-text=${resetIso}`,
      '--reply-text=ACP v2 续跑成功。',
    ]);

    const events = [];
    const result = await handleUserTurnWithAcp({
      goal: '测试 v2 协议额度恢复',
      team: [],
      model,
      timeoutMs: 5000,
      onProgress: evt => {
        events.push(evt);
        if (evt?.stage === 'quota_wait') {
          setTimeout(() => { virtualNow = resetMs + 6_000; }, 30);
        }
      },
      quotaWaitOptions: {
        nowFn: () => virtualNow,
        bufferMs: 5_000,
        maxChunkMs: 20,
      },
    });

    assert.equal(result.reply, 'ACP v2 续跑成功。');
    const prompts = readTrace(traceFile).filter(t => t.event === 'prompt');
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].text, CODEX_CONTINUE_PROMPT);
    assert.ok(events.some(e => e.stage === 'quota_wait' && e.quotaWait?.status === 'waiting'));
    assert.ok(events.some(e => e.quotaWait === null));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Multi-window session_info_update over real ACP picks LATER exhausted window resetAt', async () => {
  const dir = makeTempDir('u74-main-multiwin-');
  const traceFile = path.join(dir, 'trace.jsonl');
  try {
    let virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
    const primaryResetSec = Math.floor(Date.UTC(2026, 11, 14, 2, 0, 0) / 1000);
    const secondaryResetSec = Math.floor(Date.UTC(2026, 11, 14, 6, 30, 0) / 1000);
    const model = makeCodexModel([
      '--scenario=quota-multi-window',
      `--trace-file=${traceFile}`,
      '--reset-text=2026-12-14T02:00:00Z',
      `--primary-reset-sec=${primaryResetSec}`,
      `--secondary-reset-sec=${secondaryResetSec}`,
      '--reply-text=多窗口最晚时间后恢复成功。',
    ]);

    const events = [];
    const result = await handleUserTurnWithAcp({
      goal: '多窗口额度测试',
      team: [],
      model,
      timeoutMs: 5000,
      onProgress: evt => {
        events.push(evt);
        if (evt?.stage === 'quota_wait') {
          setTimeout(() => { virtualNow = secondaryResetSec * 1000 + 6_000; }, 30);
        }
      },
      quotaWaitOptions: {
        nowFn: () => virtualNow,
        bufferMs: 5_000,
        maxChunkMs: 20,
      },
    });

    assert.equal(result.reply, '多窗口最晚时间后恢复成功。');
    const waitEvt = events.find(e => e.stage === 'quota_wait');
    assert.equal(waitEvt?.quotaWait?.resetAt, new Date(secondaryResetSec * 1000).toISOString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Orchestration Lead mode: waits on Codex quota limit, continues once in same session, and returns validated plan', async () => {
  const dir = makeTempDir('u74-main-orch-');
  const traceFile = path.join(dir, 'trace.jsonl');
  try {
    let virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
    const resetIso = '2026-12-14T01:08:00Z';
    const resetMs = Date.parse(resetIso);
    const planReply = JSON.stringify({
      action: 'create_plan',
      reply: '已拆解为实现与独立审查两个子任务。',
      tasks: [
        {
          id: 'impl-1',
          agentId: 'codex-exec',
          roleId: null,
          kind: 'execute',
          mode: 'read-only',
          objective: '分析代码模块',
          acceptance: '输出分析报告',
          dependsOn: [],
        },
      ],
    });
    const model = makeCodexModel([
      '--scenario=quota-once-v1',
      `--trace-file=${traceFile}`,
      `--reset-text=${resetIso}`,
      `--reply-json=${'```json\n' + planReply + '\n```'}`,
    ]);

    const events = [];
    const result = await handleUserTurnWithAcp({
      goal: '协调团队分析模块',
      orchestrationMode: true,
      team: [{ id: 'codex-exec', name: 'Codex Exec', vendor: 'openai', canExecute: true, capabilities: {} }],
      model,
      validatePlan: plan => plan,
      timeoutMs: 5000,
      onProgress: evt => {
        events.push(evt);
        if (evt?.stage === 'quota_wait') {
          setTimeout(() => { virtualNow = resetMs + 6_000; }, 30);
        }
      },
      quotaWaitOptions: {
        nowFn: () => virtualNow,
        bufferMs: 5_000,
        maxChunkMs: 20,
      },
    });

    assert.equal(result.mode, 'orchestrate');
    assert.equal(result.plan.tasks.length, 1);
    assert.equal(result.plan.tasks[0].id, 'impl-1');
    const prompts = readTrace(traceFile).filter(t => t.event === 'prompt');
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].text, CODEX_CONTINUE_PROMPT);
    assert.ok(events.some(e => e.stage === 'quota_wait' && e.quotaWait?.status === 'waiting'));
    assert.ok(events.some(e => e.quotaWait === null));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2nd quota exhaustion stops strictly after 1 continuation with Chinese manual-check error and clears quotaWait', async () => {
  const dir = makeTempDir('u74-main-twice-');
  const traceFile = path.join(dir, 'trace.jsonl');
  try {
    let virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
    const resetIso = '2026-12-14T01:05:00Z';
    const resetMs = Date.parse(resetIso);
    const model = makeCodexModel([
      '--scenario=quota-twice',
      `--trace-file=${traceFile}`,
      `--reset-text=${resetIso}`,
      '--second-reset-text=2026-12-14T02:05:00Z',
    ]);

    const events = [];
    await assert.rejects(
      handleUserTurnWithAcp({
        goal: '连续触发两次额度耗尽',
        team: [],
        model,
        timeoutMs: 5000,
        onProgress: evt => {
          events.push(evt);
          if (evt?.stage === 'quota_wait') {
            setTimeout(() => { virtualNow = resetMs + 6_000; }, 30);
          }
        },
        quotaWaitOptions: {
          nowFn: () => virtualNow,
          bufferMs: 5_000,
          maxChunkMs: 20,
        },
      }),
      err => {
        assert.equal(err?.code, 'CODEX_QUOTA_EXHAUSTED');
        assert.equal(err?.quotaReason, 'second_exhaustion');
        assert.match(err.message, /自动续跑一次后再次触及额度上限/);
        assert.match(err.message, /手动核查/);
        return true;
      },
    );

    const trace = readTrace(traceFile);
    assert.equal(trace.filter(t => t.event === 'spawn').length, 1);
    assert.equal(trace.filter(t => t.event === 'prompt').length, 2);
    assert.ok(events.some(e => e.quotaWait === null));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Unknown reset time fails closed immediately without waiting or retrying', async () => {
  const dir = makeTempDir('u74-main-unknown-');
  const traceFile = path.join(dir, 'trace.jsonl');
  try {
    const model = makeCodexModel([
      '--scenario=quota-unknown-time',
      `--trace-file=${traceFile}`,
    ]);
    const events = [];
    await assert.rejects(
      handleUserTurnWithAcp({
        goal: '测试未知恢复时间',
        team: [],
        model,
        timeoutMs: 5000,
        onProgress: evt => events.push(evt),
      }),
      err => {
        assert.equal(err?.code, 'CODEX_QUOTA_EXHAUSTED');
        assert.equal(err?.quotaReason, 'unknown_reset_time');
        assert.match(err.message, /未返回明确的可解析恢复时间/);
        return true;
      },
    );

    assert.equal(events.some(e => e.stage === 'quota_wait'), false);
    assert.equal(readTrace(traceFile).filter(t => t.event === 'prompt').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Manual stop (abortFn) during quota wait cancels immediately, clears quotaWait, and never sends continuation', async () => {
  const dir = makeTempDir('u74-main-cancel-');
  const traceFile = path.join(dir, 'trace.jsonl');
  try {
    const virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
    const model = makeCodexModel([
      '--scenario=quota-once-v1',
      `--trace-file=${traceFile}`,
      '--reset-text=2026-12-14T05:00:00Z',
    ]);

    const events = [];
    let abortHandle = null;

    await assert.rejects(
      handleUserTurnWithAcp({
        goal: '等待期间手动停止',
        team: [],
        model,
        timeoutMs: 5000,
        onRegisterLive: live => {
          abortHandle = live.abortFn;
          return () => {};
        },
        onProgress: evt => {
          events.push(evt);
          if (evt?.stage === 'quota_wait') {
            setTimeout(() => abortHandle?.(), 30);
          }
        },
        quotaWaitOptions: {
          nowFn: () => virtualNow,
          bufferMs: 5_000,
          maxChunkMs: 25,
        },
      }),
      err => err?.code === 'TURN_CANCELLED',
    );

    const prompts = readTrace(traceFile).filter(t => t.event === 'prompt');
    assert.equal(prompts.length, 1);
    assert.ok(events.some(e => e.stage === 'quota_wait'));
    assert.ok(events.some(e => e.quotaWait === null));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Server disconnect during quota wait fails cleanly with manual-check error, clears quotaWait, and NEVER reconnects', async () => {
  const dir = makeTempDir('u74-main-disconnect-');
  const traceFile = path.join(dir, 'trace.jsonl');
  try {
    const virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
    const model = makeCodexModel([
      '--scenario=quota-disconnect-during-wait',
      `--trace-file=${traceFile}`,
      '--reset-text=2026-12-14T05:00:00Z',
      '--disconnect-delay-ms=50',
    ]);

    const events = [];
    await assert.rejects(
      handleUserTurnWithAcp({
        goal: '等待期间断连',
        team: [],
        model,
        timeoutMs: 5000,
        onProgress: evt => events.push(evt),
        quotaWaitOptions: {
          nowFn: () => virtualNow,
          bufferMs: 5_000,
          maxChunkMs: 25,
        },
      }),
      err => {
        assert.equal(err?.code, 'CODEX_QUOTA_EXHAUSTED');
        assert.equal(err?.quotaReason, 'connection_lost');
        assert.match(err.message, /会话连接已断开/);
        return true;
      },
    );

    const trace = readTrace(traceFile);
    assert.equal(trace.filter(t => t.event === 'spawn').length, 1);
    assert.equal(trace.filter(t => t.event === 'prompt').length, 1);
    assert.ok(events.some(e => e.stage === 'quota_wait'));
    assert.ok(events.some(e => e.quotaWait === null));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Warm session guard: quota failure on reused warm session NEVER triggers cold retry; valid quota waits in same warm session', async () => {
  const dir = makeTempDir('u74-main-warm-');
  const traceUnknown = path.join(dir, 'trace-unknown.jsonl');
  const traceOnce = path.join(dir, 'trace-once.jsonl');
  const projectRoot = path.join(dir, 'workspace');
  try {
    // Part A: warm session hits unknown-time quota error with 0 chunks -> MUST NOT cold-retry
    const modelUnknown = makeCodexModel([
      '--scenario=warm-then-quota-unknown',
      `--trace-file=${traceUnknown}`,
    ]);
    const scopeA = 'u74-warm-scope-unknown';
    const turn1A = await handleUserTurnWithAcp({
      goal: '第一轮暖会话',
      team: [],
      model: modelUnknown,
      projectRoot: dir,
      scopeKey: scopeA,
      timeoutMs: 5000,
    });
    assert.equal(turn1A.reply, '首轮暖会话回复成功。');

    await assert.rejects(
      handleUserTurnWithAcp({
        goal: '第二轮触发未知重置时间额度耗尽',
        team: [],
        model: modelUnknown,
        projectRoot: dir,
        scopeKey: scopeA,
        timeoutMs: 5000,
      }),
      err => err?.code === 'CODEX_QUOTA_EXHAUSTED' && err?.quotaReason === 'unknown_reset_time',
    );
    const traceARecords = readTrace(traceUnknown);
    assert.equal(traceARecords.filter(t => t.event === 'spawn').length, 1, 'warm quota failure must NOT cold-retry');
    assert.equal(traceARecords.filter(t => t.event === 'prompt').length, 2);

    // Part B: warm session hits valid quota error -> waits and continues ONCE in exact same warm session
    let virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
    const resetIso = '2026-12-14T01:05:00Z';
    const resetMs = Date.parse(resetIso);
    const modelOnce = makeCodexModel([
      '--scenario=warm-then-quota-once',
      `--trace-file=${traceOnce}`,
      `--reset-text=${resetIso}`,
    ]);
    const scopeB = 'u74-warm-scope-once';
    const turn1B = await handleUserTurnWithAcp({
      goal: '第一轮暖会话',
      team: [],
      model: modelOnce,
      projectRoot: dir,
      scopeKey: scopeB,
      timeoutMs: 5000,
    });
    assert.equal(turn1B.reply, '首轮暖会话回复成功。');

    const turn2B = await handleUserTurnWithAcp({
      goal: '第二轮暖会话触发额度耗尽',
      team: [],
      model: modelOnce,
      projectRoot: dir,
      scopeKey: scopeB,
      timeoutMs: 5000,
      onProgress: evt => {
        if (evt?.stage === 'quota_wait') {
          setTimeout(() => { virtualNow = resetMs + 6_000; }, 30);
        }
      },
      quotaWaitOptions: {
        nowFn: () => virtualNow,
        bufferMs: 5_000,
        maxChunkMs: 20,
      },
    });
    assert.equal(turn2B.reply, '暖会话续跑完成。');

    const traceBRecords = readTrace(traceOnce);
    assert.equal(traceBRecords.filter(t => t.event === 'spawn').length, 1);
    const promptsB = traceBRecords.filter(t => t.event === 'prompt');
    assert.equal(promptsB.length, 3);
    assert.equal(promptsB[0].sessionId, promptsB[1].sessionId);
    assert.equal(promptsB[1].sessionId, promptsB[2].sessionId);
    assert.equal(promptsB[2].text, CODEX_CONTINUE_PROMPT);
    void projectRoot;
  } finally {
    shutdownAllWarmAcpSessions();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Spoofed model/tool text, 429 rate limit, 401 auth, and billing errors over real ACP NEVER trigger quota wait', async () => {
  const dir = makeTempDir('u74-main-exclusions-');
  try {
    const scenarios = ['spoof-in-model-text', 'rate-limit-429', 'auth-401', 'billing-insufficient'];
    for (const sc of scenarios) {
      const traceFile = path.join(dir, `trace-${sc}.jsonl`);
      const model = makeCodexModel([
        `--scenario=${sc}`,
        `--trace-file=${traceFile}`,
        '--reset-text=2026-12-14T02:00:00Z',
      ]);
      const events = [];
      await assert.rejects(
        handleUserTurnWithAcp({
          goal: `测试排除场景 ${sc}`,
          team: [],
          model,
          timeoutMs: 5000,
          onProgress: evt => events.push(evt),
          quotaWaitOptions: {
            nowFn: () => Date.UTC(2026, 11, 14, 1, 0, 0),
            bufferMs: 5_000,
            maxChunkMs: 20,
          },
        }),
        err => err?.code !== 'CODEX_QUOTA_EXHAUSTED',
      );
      assert.equal(events.some(e => e.stage === 'quota_wait'), false, `${sc} must not enter quota_wait`);
      assert.equal(readTrace(traceFile).filter(t => t.event === 'prompt').length, 1, `${sc} must not retry`);
    }
  } finally {
    shutdownAllWarmAcpSessions();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Orchestration Lead superviseRunWithAcp: emits quotaWait during supervision turn, continues once in same session, and clears quotaWait', async () => {
  const dir = makeTempDir('u74-main-supervise-');
  const traceFile = path.join(dir, 'trace.jsonl');
  try {
    let virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
    const resetIso = '2026-12-14T01:09:00Z';
    const resetMs = Date.parse(resetIso);
    const finishReply = JSON.stringify({
      action: 'finish',
      reply: '监督阶段已恢复并确认当前无待派发任务。',
    });
    const model = makeCodexModel([
      '--scenario=quota-once-v1',
      `--trace-file=${traceFile}`,
      `--reset-text=${resetIso}`,
      `--reply-json=${'```json\n' + finishReply + '\n```'}`,
    ]);

    const fakeRun = {
      runId: 'run-lead-quota-1',
      conversationId: 'conv-lead-1',
      status: 'RUNNING',
      workflowMode: 'orchestration',
      projectRoot: dir,
      approvals: [],
      questions: [],
      tasks: [
        {
          taskId: 't-1',
          planKey: 't1',
          agentId: 'codex-exec',
          kind: 'execute',
          mode: 'read-only',
          state: 'READY',
          acceptanceState: 'pending',
        },
      ],
      workspaces: [],
    };
    const fakeStore = {
      getRun: () => fakeRun,
      setRunStatus: () => {},
      addMessage: () => {},
      hasPendingSteersForRun: () => false,
      claimPendingSteersForRun: () => [],
      policy: {},
    };
    const fakeOrchestrator = {
      isAutopilotForRun: () => false,
    };

    const events = [];
    const res = await superviseRunWithAcp({
      runId: fakeRun.runId,
      model,
      team: [{ id: 'codex-exec', name: 'Codex Exec', vendor: 'openai', canExecute: true, capabilities: {} }],
      allAgents: [{ id: 'codex-exec', name: 'Codex Exec', vendor: 'openai', canExecute: true, capabilities: {} }],
      roles: [],
      store: fakeStore,
      orchestrator: fakeOrchestrator,
      buildEvidenceDigest: () => 'Evidence digest for test run',
      validateAdditionalTasks: () => [],
      maxTurns: 1,
      timeoutMs: 5000,
      onProgress: evt => {
        events.push(evt);
        if (evt?.stage === 'quota_wait') {
          setTimeout(() => { virtualNow = resetMs + 6_000; }, 30);
        }
      },
      quotaWaitOptions: {
        nowFn: () => virtualNow,
        bufferMs: 5_000,
        maxChunkMs: 20,
      },
    });

    assert.equal(res.turns, 1);
    assert.match(res.summary, /监督阶段已恢复/);
    const prompts = readTrace(traceFile).filter(t => t.event === 'prompt');
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].text, CODEX_CONTINUE_PROMPT);
    assert.ok(events.some(e => e.stage === 'quota_wait' && e.quotaWait?.status === 'waiting'));
    assert.ok(events.some(e => e.stage === 'quota_resuming' && e.quotaWait?.status === 'resuming'));
    assert.ok(events.some(e => e.quotaWait === null));
  } finally {
    shutdownAllWarmAcpSessions();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP v2 quota exhaustion -> post-reset auth_required / 429 terminalFailurePromptResponse fails cleanly without reporting completion, resending, switching sessions, or leaking secrets', async () => {
  const dir = makeTempDir('u74-main-v2-post-fail-');
  try {
    // Case A: quota_exhausted -> reset reached -> continuation resolves end_turn + auth_required (severity: error)
    {
      const traceFile = path.join(dir, 'trace-v2-auth.jsonl');
      let virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
      const resetIso = '2026-12-14T01:05:00Z';
      const resetMs = Date.parse(resetIso);
      const model = makeCodexModel([
        '--scenario=quota-then-v2-auth-error',
        `--trace-file=${traceFile}`,
        `--reset-text=${resetIso}`,
      ]);
      const events = [];
      await assert.rejects(
        handleUserTurnWithAcp({
          goal: '验证到点后登录失效不会穿透成成功',
          team: [],
          model,
          timeoutMs: 5000,
          onProgress: evt => {
            events.push(evt);
            if (evt?.stage === 'quota_wait') {
              setTimeout(() => { virtualNow = resetMs + 6_000; }, 30);
            }
          },
          quotaWaitOptions: {
            nowFn: () => virtualNow,
            bufferMs: 5_000,
            maxChunkMs: 20,
          },
        }),
        err => {
          assert.equal(err?.code, 'ACP_SESSION_AUTH_FAILED');
          assert.equal(err?.noColdRetry, true);
          assert.match(err.message, /登录状态或认证已失效/);
          assert.match(err.message, /手动核查/);
          assert.doesNotMatch(err.message, /sk-secret-1234567890abcdef/);
          return true;
        },
      );
      const trace = readTrace(traceFile);
      assert.equal(trace.filter(t => t.event === 'spawn').length, 1);
      const prompts = trace.filter(t => t.event === 'prompt');
      assert.equal(prompts.length, 2);
      assert.equal(prompts[0].sessionId, prompts[1].sessionId);
      assert.equal(prompts[1].text, CODEX_CONTINUE_PROMPT);
      assert.ok(events.some(e => e.stage === 'quota_resuming' && !/已恢复/.test(e.label || '')));
      assert.ok(events.some(e => e.quotaWait === null));
      assert.equal(events.some(e => e.stage === 'prompt_completed'), false);
    }

    // Case B: quota_exhausted -> reset reached -> continuation resolves end_turn + 429 rate_limited (severity: error)
    {
      const traceFile = path.join(dir, 'trace-v2-429.jsonl');
      let virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
      const resetIso = '2026-12-14T01:05:00Z';
      const resetMs = Date.parse(resetIso);
      const model = makeCodexModel([
        '--scenario=quota-then-v2-429-error',
        `--trace-file=${traceFile}`,
        `--reset-text=${resetIso}`,
      ]);
      const events = [];
      await assert.rejects(
        handleUserTurnWithAcp({
          goal: '验证到点后 429 不会穿透成成功',
          team: [],
          model,
          timeoutMs: 5000,
          onProgress: evt => {
            events.push(evt);
            if (evt?.stage === 'quota_wait') {
              setTimeout(() => { virtualNow = resetMs + 6_000; }, 30);
            }
          },
          quotaWaitOptions: {
            nowFn: () => virtualNow,
            bufferMs: 5_000,
            maxChunkMs: 20,
          },
        }),
        err => {
          assert.equal(err?.code, 'ACP_SESSION_RATE_LIMITED');
          assert.equal(err?.noColdRetry, true);
          assert.match(err.message, /频率限制（429）/);
          return true;
        },
      );
      const trace = readTrace(traceFile);
      assert.equal(trace.filter(t => t.event === 'spawn').length, 1);
      assert.equal(trace.filter(t => t.event === 'prompt').length, 2);
      assert.ok(events.some(e => e.quotaWait === null));
      assert.equal(events.some(e => e.stage === 'prompt_completed'), false);
    }

    // Case C: initial prompt resolves end_turn + auth_required (severity: error) on cold AND warm session -> throws, never cold-retries
    {
      const traceWarm = path.join(dir, 'trace-v2-warm-auth.jsonl');
      const modelWarm = makeCodexModel([
        '--scenario=warm-then-v2-auth-error',
        `--trace-file=${traceWarm}`,
      ]);
      const scope = 'u74-warm-v2-auth';
      const t1 = await handleUserTurnWithAcp({
        goal: '暖会话首轮正常',
        team: [],
        model: modelWarm,
        projectRoot: dir,
        scopeKey: scope,
        timeoutMs: 5000,
      });
      assert.equal(t1.reply, '首轮暖会话成功。');

      await assert.rejects(
        handleUserTurnWithAcp({
          goal: '暖会话次轮认证失效',
          team: [],
          model: modelWarm,
          projectRoot: dir,
          scopeKey: scope,
          timeoutMs: 5000,
        }),
        err => err?.code === 'ACP_SESSION_AUTH_FAILED' && err?.noColdRetry === true,
      );
      const trace = readTrace(traceWarm);
      assert.equal(trace.filter(t => t.event === 'spawn').length, 1, 'v2 auth error on warm session must NOT cold-retry');
      assert.equal(trace.filter(t => t.event === 'prompt').length, 2);
    }

    // Case D: benign non-error notice (severity: warning) MUST still succeed normally
    {
      const traceNotice = path.join(dir, 'trace-v2-notice.jsonl');
      const modelNotice = makeCodexModel([
        '--scenario=v2-benign-notice',
        `--trace-file=${traceNotice}`,
        '--reply-text=带非致命通知的正常回复。',
      ]);
      const res = await handleUserTurnWithAcp({
        goal: '验证非致命 notice 不受影响',
        team: [],
        model: modelNotice,
        timeoutMs: 5000,
      });
      assert.equal(res.reply, '带非致命通知的正常回复。');
    }
  } finally {
    shutdownAllWarmAcpSessions();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stripVerifiedTrailingQuotaError strictly requires verified quota event, preserves preceding & quoted normal text, and syncs corrected main preview', async () => {
  const errLineShort = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 2026-12-14T01:40:35Z.";
  const errLineLong = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 2026-12-14T01:40:35Z.";
  const signalShort = { code: -32603, data: { codexErrorInfo: 'usageLimitExceeded', message: errLineShort } };

  // 1. NEVER strips when verifiedQuotaEvent is false
  const unverified = stripVerifiedTrailingQuotaError(`已读取目标文件并整理第一阶段分析。${errLineShort}\n\n`, {
    verifiedQuotaEvent: false,
    lastChunk: `${errLineShort}\n\n`,
    failureSignal: signalShort,
  });
  assert.equal(unverified.stripped, false);
  assert.ok(unverified.text.includes(errLineShort));

  // 2. Strips exact verified trailing provider error chunk (short & long variants) while preserving preceding text verbatim
  const strippedShort = stripVerifiedTrailingQuotaError(`已读取目标文件并整理第一阶段分析。${errLineShort}\n\n`, {
    verifiedQuotaEvent: true,
    lastChunk: `${errLineShort}\n\n`,
    failureSignal: signalShort,
  });
  assert.equal(strippedShort.stripped, true);
  assert.equal(strippedShort.text, '已读取目标文件并整理第一阶段分析。');

  const strippedLong = stripVerifiedTrailingQuotaError(`已读取目标文件并整理第一阶段分析。\n\n${errLineLong}\n\n`, {
    verifiedQuotaEvent: true,
    lastChunk: '',
    failureSignal: { code: -32603, data: { codexErrorInfo: 'usageLimitExceeded', message: errLineLong } },
  });
  assert.equal(strippedLong.stripped, true);
  assert.equal(strippedLong.text, '已读取目标文件并整理第一阶段分析。');

  // 3. NEVER strips short normal trailing chunks ("limit", ".", "a") that happen to be substrings of error message
  for (const shortNormalChunk of ['limit', '.', 'Pro', 'try again']) {
    const res = stripVerifiedTrailingQuotaError(`分析结论关于 ${shortNormalChunk}`, {
      verifiedQuotaEvent: true,
      lastChunk: shortNormalChunk,
      failureSignal: signalShort,
    });
    assert.equal(res.stripped, false, `Short normal chunk "${shortNormalChunk}" must NOT be stripped`);
    assert.equal(res.text, `分析结论关于 ${shortNormalChunk}`);
  }

  // 4. NEVER strips normal prose quoting or explaining the exact same wording
  const quotedCases = [
    `文档原文为："${errLineShort}"`,
    `例如：${errLineShort}`,
    `${errLineShort} 这类提示表示 Codex 账号用量已达上限。`,
  ];
  for (const normalProse of quotedCases) {
    const res = stripVerifiedTrailingQuotaError(normalProse, {
      verifiedQuotaEvent: true,
      lastChunk: normalProse,
      failureSignal: signalShort,
    });
    assert.equal(res.stripped, false, `Normal cited prose must NOT be stripped: ${normalProse}`);
    assert.equal(res.text, normalProse);
  }

  // 5. Real ACP main-session turn: emits corrected kind:'reply' preview before quota_wait (preserving partial output, stripping Upgrade to Pro tail)
  const dir = makeTempDir('u74-main-preview-sync-');
  try {
    const traceFile = path.join(dir, 'trace-preview.jsonl');
    let virtualNow = Date.UTC(2026, 11, 14, 1, 0, 0);
    const resetIso = '2026-12-14T01:05:00Z';
    const resetMs = Date.parse(resetIso);
    const model = makeCodexModel([
      '--scenario=quota-once-v1',
      `--trace-file=${traceFile}`,
      `--reset-text=${resetIso}`,
      '--partial-before-limit',
      '--reply-text=继续完成第二阶段分析。',
    ]);
    const events = [];
    const res = await handleUserTurnWithAcp({
      goal: '验证主会话流式预览同步清除尾部额度错误',
      team: [],
      model,
      timeoutMs: 5000,
      onProgress: evt => {
        events.push(evt);
        if (evt?.stage === 'quota_wait') {
          setTimeout(() => { virtualNow = resetMs + 6_000; }, 30);
        }
      },
      quotaWaitOptions: {
        nowFn: () => virtualNow,
        bufferMs: 5_000,
        maxChunkMs: 20,
      },
    });
    const waitIdx = events.findIndex(e => e?.stage === 'quota_wait');
    assert.ok(waitIdx > 0, 'Expected quota_wait stage event');
    const repliesBeforeWait = events.slice(0, waitIdx).filter(e => e?.kind === 'reply');
    assert.ok(repliesBeforeWait.length >= 1, 'Expected reply preview events before quota_wait');
    const lastPreviewAtWait = repliesBeforeWait[repliesBeforeWait.length - 1].text;
    assert.equal(lastPreviewAtWait, '前半段已完成。');
    assert.doesNotMatch(lastPreviewAtWait, /usage limit|Upgrade to Pro|chatgpt\.com|2026-12-14T/i);
    assert.ok(res.reply.includes('前半段已完成。'));
    assert.ok(res.reply.includes('继续完成第二阶段分析。'));
    assert.doesNotMatch(res.reply, /usage limit|Upgrade to Pro|chatgpt\.com/i);
  } finally {
    shutdownAllWarmAcpSessions();
    rmSync(dir, { recursive: true, force: true });
  }
});
