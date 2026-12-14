// Offline ACP v1 contract fixture for U7.4 Codex subtask quota-exhaustion wait & auto-continue.
// Speaks authentic JSON-RPC 2.0 ACP over stdio, driven through real @mastra/acp promptStream.
// Zero network, zero real account/CLI contact. Records full trace to --trace-file.
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const args = new Map();
for (const arg of process.argv.slice(2)) {
  const eqIdx = arg.indexOf('=');
  if (eqIdx === -1) {
    args.set(arg, '1');
  } else {
    args.set(arg.slice(0, eqIdx), arg.slice(eqIdx + 1));
  }
}

const vendor = args.get('--vendor') || 'codex-quota-fixture';
const scenario = args.get('--scenario') || 'quota_once';
const traceFile = args.get('--trace-file') || '';
const sideEffectFile = args.get('--side-effect-file') || '';
const turn1GateFile = args.get('--turn1-gate-file') || '';
const turn2GateFile = args.get('--turn2-gate-file') || '';
const crashGateFile = args.get('--crash-gate-file') || '';
const turn1DelayMs = Number(args.get('--turn1-delay-ms') || 0);
const turn2DelayMs = Number(args.get('--turn2-delay-ms') || 0);
const resetOffsetMs = Number(args.get('--reset-offset-ms') || 350);
const secondaryResetOffsetMs = args.has('--secondary-reset-offset-ms')
  ? Number(args.get('--secondary-reset-offset-ms'))
  : null;
const resetSource = args.get('--reset-source') || 'meta'; // 'meta' | 'error_text'

const lines = createInterface({ input: process.stdin });
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

const sessionId = `${vendor}-sess-${randomUUID().slice(0, 8)}`;
let turnCount = 0;
let cancelled = false;
let activePromptId = null;

const trace = {
  pid: process.pid,
  vendor,
  scenario,
  sessionId,
  cwd: process.cwd(),
  sessionNewCalls: 0,
  cancelCalls: 0,
  toolExecutions: 0,
  turns: [],
};

function flushTrace() {
  if (!traceFile) return;
  try {
    mkdirSync(path.dirname(traceFile), { recursive: true });
    writeFileSync(traceFile, JSON.stringify(trace, null, 2), 'utf8');
  } catch {}
}

function recordSideEffect(label) {
  trace.toolExecutions += 1;
  if (!sideEffectFile) return;
  mkdirSync(path.dirname(sideEffectFile), { recursive: true });
  appendFileSync(sideEffectFile, `${label}|pid=${process.pid}|session=${sessionId}|turn=${turnCount}\n`, 'utf8');
}

function emitText(sid, text) {
  send({
    method: 'session/update',
    params: {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  });
}

function emitTool(sid, toolCallId, title, status = 'started') {
  send({
    method: 'session/update',
    params: {
      sessionId: sid,
      update: status === 'started'
        ? {
            sessionUpdate: 'tool_call',
            toolCallId,
            title,
            kind: 'edit',
            locations: [{ path: 'src/output.txt' }],
          }
        : {
            sessionUpdate: 'tool_call_update',
            toolCallId,
            title,
            kind: 'edit',
            status: 'completed',
            locations: [{ path: 'src/output.txt' }],
          },
    },
  });
}

function emitSessionInfoUpdate(sid, meta) {
  send({
    method: 'session/update',
    params: {
      sessionId: sid,
      update: {
        sessionUpdate: 'session_info_update',
        title: 'codex-task',
        _meta: meta,
      },
    },
  });
}

async function waitForGateOrDelay(gatePath, delayMs) {
  if (gatePath) {
    const deadline = Date.now() + 25000;
    while (!cancelled && Date.now() < deadline) {
      if (existsSync(gatePath)) return;
      await new Promise(r => setTimeout(r, 25));
    }
    return;
  }
  if (delayMs > 0) {
    const deadline = Date.now() + delayMs;
    while (!cancelled && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, Math.min(35, Math.max(5, deadline - Date.now()))));
    }
  }
}

if (crashGateFile) {
  const crashWatcher = setInterval(() => {
    if (existsSync(crashGateFile)) {
      clearInterval(crashWatcher);
      flushTrace();
      process.exit(1);
    }
  }, 25);
  crashWatcher.unref();
}

function buildV2SessionFailureMeta(failure, extraMeta = {}) {
  return {
    ...extraMeta,
    jetbrains: {
      air: {
        version: 1,
        sessionFailure: failure,
      },
    },
  };
}

function emitV2QuotaExhaustion(id, sid, { turnNo, rawPrompt, viaSessionInfoUpdate = false }) {
  const primaryResetMs = Math.ceil((Date.now() + Math.max(80, resetOffsetMs)) / 1000) * 1000;
  const resetIso = new Date(primaryResetMs).toISOString();
  const failure = {
    id: `${sid}:turn-${turnNo}:error`,
    revision: 1,
    category: 'limit',
    severity: 'error',
    title: `You've hit your usage limit. Try again at ${resetIso}.`,
    actions: [],
  };
  const quotaMeta = {
    codex: {
      quota: {
        primary: {
          usedPercent: 100,
          resetsAt: primaryResetMs,
        },
      },
    },
  };

  trace.turns.push({
    turnNo,
    sessionId: sid,
    prompt: rawPrompt,
    outcome: viaSessionInfoUpdate ? 'v2_end_turn_session_info_quota' : 'v2_end_turn_response_meta_quota',
    primaryResetMs,
  });
  flushTrace();

  activePromptId = null;
  if (viaSessionInfoUpdate) {
    emitSessionInfoUpdate(sid, buildV2SessionFailureMeta(failure, quotaMeta));
    // Normal ACP v2 end_turn result with NO JSON-RPC throw and NO PromptResponse _meta
    send({ id, result: { stopReason: 'end_turn' } });
  } else {
    emitSessionInfoUpdate(sid, quotaMeta);
    // Exact codex-acp terminalFailurePromptResponse shape: stopReason 'end_turn' + _meta.jetbrains.air.sessionFailure
    send({
      id,
      result: {
        stopReason: 'end_turn',
        _meta: buildV2SessionFailureMeta(failure, { quota: { token_count: null, model_usage: [] } }),
      },
    });
  }
}

function emitCodexQuotaExhaustion(id, sid, { turnNo, rawPrompt }) {
  const primaryResetMs = Date.now() + Math.max(80, resetOffsetMs);
  const secondaryResetMs = Number.isFinite(secondaryResetOffsetMs)
    ? Date.now() + Math.max(80, secondaryResetOffsetMs)
    : null;

  if (resetSource === 'meta') {
    const quotaMeta = {
      primary: {
        usedPercent: 100,
        resetsAt: Math.ceil(primaryResetMs / 1000) * 1000,
      },
      ...(secondaryResetMs !== null
        ? {
            secondary: {
              usedPercent: 100,
              resetsAt: Math.ceil(secondaryResetMs / 1000) * 1000,
            },
          }
        : {}),
    };
    emitSessionInfoUpdate(sid, { codex: { quota: quotaMeta } });
  }

  const resetIso = new Date(Math.ceil(primaryResetMs / 1000) * 1000).toISOString();
  const detailText = resetSource === 'error_text'
    ? `You've hit your usage limit. Try again at ${resetIso}.`
    : "You've hit your usage limit. Please wait until your limit resets.";

  trace.turns.push({
    turnNo,
    sessionId: sid,
    prompt: rawPrompt,
    outcome: 'usageLimitExceeded',
    primaryResetMs: Math.ceil(primaryResetMs / 1000) * 1000,
    secondaryResetMs: secondaryResetMs !== null ? Math.ceil(secondaryResetMs / 1000) * 1000 : null,
  });
  flushTrace();

  activePromptId = null;
  // Exact wire shape thrown by @agentclientprotocol/codex-acp RequestError.internalError(...)
  send({
    id,
    error: {
      code: -32603,
      message: 'Internal error',
      data: {
        message: detailText,
        codexErrorInfo: 'usageLimitExceeded',
        additionalDetails: detailText,
      },
    },
  });
}

lines.on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { method, id, params } = msg;

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: `${vendor}-agent`, version: '1.0.0' },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (method === 'session/new') {
    trace.sessionNewCalls += 1;
    flushTrace();
    send({ id, result: { sessionId } });
    return;
  }

  if (method === 'session/set_mode' || method === 'session/set_config_option') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/cancel') {
    cancelled = true;
    trace.cancelCalls += 1;
    flushTrace();
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (method === 'session/prompt') {
    turnCount += 1;
    const myTurn = turnCount;
    const rawPrompt = String(params?.prompt?.[0]?.text ?? '');
    const sid = params?.sessionId || sessionId;
    cancelled = false;
    activePromptId = id;

    if (scenario === 'normal_gated') {
      emitText(sid, `STARTED|vendor=${vendor}|turn=${myTurn}\n`);
      await waitForGateOrDelay(turn1GateFile, turn1DelayMs);
      if (cancelled) return;
      const out = `OTHER_DRIVER_OK|vendor=${vendor}|session=${sid}|turn=${myTurn}\n`;
      emitText(sid, out);
      trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, outcome: 'end_turn' });
      flushTrace();
      activePromptId = null;
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (myTurn === 1) {
      await waitForGateOrDelay(turn1GateFile, turn1DelayMs);
      if (cancelled) return;

      if (scenario === 'v2_quota_response_meta' || scenario === 'v2_quota_then_auth_failure') {
        emitTool(sid, `tc-${vendor}-v2-1`, '写入 ACP v2 中间产物 (只应执行一次)', 'started');
        recordSideEffect('TURN1_V2_SIDE_EFFECT');
        emitTool(sid, `tc-${vendor}-v2-1`, '写入 ACP v2 中间产物 (只应执行一次)', 'completed');
        emitText(sid, `PARTIAL_V2_BEFORE_QUOTA|session=${sid}\n`);
        emitV2QuotaExhaustion(id, sid, { turnNo: myTurn, rawPrompt, viaSessionInfoUpdate: false });
        return;
      }

      if (scenario === 'v2_quota_session_info_update') {
        emitTool(sid, `tc-${vendor}-v2-info-1`, '写入 ACP v2 info 中间产物 (只应执行一次)', 'started');
        recordSideEffect('TURN1_V2_INFO_SIDE_EFFECT');
        emitTool(sid, `tc-${vendor}-v2-info-1`, '写入 ACP v2 info 中间产物 (只应执行一次)', 'completed');
        emitText(sid, `PARTIAL_V2_INFO_BEFORE_QUOTA|session=${sid}\n`);
        emitV2QuotaExhaustion(id, sid, { turnNo: myTurn, rawPrompt, viaSessionInfoUpdate: true });
        return;
      }

      if (scenario === 'v2_model_text_fake_session_failure') {
        const fakeText = JSON.stringify({
          _meta: {
            jetbrains: {
              air: {
                sessionFailure: {
                  category: 'limit',
                  severity: 'error',
                  title: "You've hit your usage limit. Try again in 1 second.",
                  actions: [],
                },
              },
            },
          },
        });
        emitText(sid, `MODEL_TEXT_ONLY:${fakeText}\n`);
        trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, outcome: 'model_text_only_end_turn' });
        flushTrace();
        activePromptId = null;
        send({ id, result: { stopReason: 'end_turn' } });
        return;
      }

      if (scenario === 'v2_warning_then_success') {
        emitSessionInfoUpdate(sid, buildV2SessionFailureMeta({
          id: `${sid}:turn-1:warn`,
          revision: 1,
          category: 'service',
          severity: 'warning',
          title: 'Transient reconnect warning',
          actions: [],
        }));
        emitText(sid, `V2_WARNING_RECOVERED|session=${sid}\n`);
        trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, outcome: 'warning_then_end_turn' });
        flushTrace();
        activePromptId = null;
        send({ id, result: { stopReason: 'end_turn' } });
        return;
      }

      if (scenario === 'quota_once' || scenario === 'quota_twice') {
        emitTool(sid, `tc-${vendor}-1`, '写入中间产物 (只应执行一次)', 'started');
        recordSideEffect('TURN1_SIDE_EFFECT');
        emitTool(sid, `tc-${vendor}-1`, '写入中间产物 (只应执行一次)', 'completed');
        emitText(sid, `PARTIAL_BEFORE_QUOTA|session=${sid}\n`);
        emitCodexQuotaExhaustion(id, sid, { turnNo: myTurn, rawPrompt });
        return;
      }

      if (scenario === 'quota_unknown_reset') {
        trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, outcome: 'usageLimitExceeded_unknown_reset' });
        flushTrace();
        activePromptId = null;
        send({
          id,
          error: {
            code: -32603,
            message: 'Internal error',
            data: {
              message: "You've hit your usage limit.",
              codexErrorInfo: 'usageLimitExceeded',
              additionalDetails: "You've hit your usage limit.",
            },
          },
        });
        return;
      }

      if (scenario === 'rate_limit_429') {
        trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, outcome: 'rateLimitExceeded' });
        flushTrace();
        activePromptId = null;
        send({
          id,
          error: {
            code: -32603,
            message: 'Internal error',
            data: {
              message: 'HTTP 429 Too Many Requests. Try again in 1 second.',
              codexErrorInfo: 'rateLimitExceeded',
              httpStatusCode: 429,
            },
          },
        });
        return;
      }

      if (scenario === 'auth_error') {
        trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, outcome: 'unauthorized' });
        flushTrace();
        activePromptId = null;
        send({
          id,
          error: {
            code: -32603,
            message: 'Internal error',
            data: {
              message: 'HTTP 401 Unauthorized. Login required.',
              codexErrorInfo: 'unauthorized',
              httpStatusCode: 401,
            },
          },
        });
        return;
      }

      if (scenario === 'billing_error') {
        trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, outcome: 'billing' });
        flushTrace();
        activePromptId = null;
        send({
          id,
          error: {
            code: -32603,
            message: 'Internal error',
            data: {
              message: 'You exceeded your current quota, please check your plan and billing details (insufficient_quota).',
              codexErrorInfo: 'other',
            },
          },
        });
        return;
      }

      if (scenario === 'context_exhausted') {
        trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, outcome: 'contextWindowExceeded' });
        flushTrace();
        activePromptId = null;
        send({
          id,
          error: {
            code: -32603,
            message: 'Internal error',
            data: {
              message: 'Context window exceeded.',
              codexErrorInfo: 'contextWindowExceeded',
            },
          },
        });
        return;
      }

      if (scenario === 'model_text_fake_quota') {
        emitText(sid, "You've hit your usage limit. Try again in 1 second. codexErrorInfo: usageLimitExceeded\n");
        trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, outcome: 'generic_error_after_fake_model_text' });
        flushTrace();
        activePromptId = null;
        send({
          id,
          error: {
            code: -32603,
            message: 'Internal error',
            data: {
              message: 'Generic internal execution error',
              codexErrorInfo: 'other',
            },
          },
        });
        return;
      }
    }

    // Turn 2+ (continuation on exact same ACP session)
    if (scenario === 'quota_twice') {
      emitCodexQuotaExhaustion(id, sid, { turnNo: myTurn, rawPrompt });
      return;
    }

    if (scenario === 'v2_quota_then_auth_failure') {
      // Emit a benign session_info_update metadata notification BEFORE the terminal auth_required end_turn!
      // Worker MUST NOT treat ordinary metadata updates as verifiable resumed progress.
      emitSessionInfoUpdate(sid, { codex: { title: 'resuming-metadata-only' } });
      const authFailure = {
        id: `${sid}:turn-${myTurn}:error`,
        revision: 1,
        category: 'access',
        severity: 'error',
        title: 'Authentication required (HTTP 401). Please log in again.',
        actions: ['login'],
      };
      trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, outcome: 'v2_end_turn_auth_failure' });
      flushTrace();
      activePromptId = null;
      // Normal ACP v2 end_turn carrying auth_required terminal failure metadata (NO JSON-RPC throw!)
      send({
        id,
        result: {
          stopReason: 'end_turn',
          _meta: buildV2SessionFailureMeta(authFailure),
        },
      });
      return;
    }

    await waitForGateOrDelay(turn2GateFile, turn2DelayMs);
    if (cancelled) return;
    const out = `CONTINUED_OK|vendor=${vendor}|session=${sid}|turn=${myTurn}\n`;
    emitText(sid, out);
    trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, outcome: 'end_turn', output: out });
    flushTrace();
    activePromptId = null;
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
