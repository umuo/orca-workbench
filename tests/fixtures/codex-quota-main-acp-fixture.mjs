// Offline local ACP fixture for Codex Main Session quota-wait & single in-session continuation tests.
// Speaks JSON-RPC 2.0 NDJSON over stdin/stdout matching @agentclientprotocol/codex-acp wire frames.
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const args = new Map();
for (const arg of process.argv.slice(2)) {
  const idx = arg.indexOf('=');
  if (idx === -1) {
    args.set(arg, '1');
  } else {
    args.set(arg.slice(0, idx), arg.slice(idx + 1));
  }
}

const scenario = args.get('--scenario') || 'quota-once-v1';
const traceFile = args.get('--trace-file') || '';
const resetText = args.get('--reset-text') || '2026-12-14T09:05:00Z';
const secondResetText = args.get('--second-reset-text') || '2026-12-14T10:05:00Z';
const disconnectDelayMs = Number(args.get('--disconnect-delay-ms') || 60);
const partialBeforeLimit = args.get('--partial-before-limit') === '1';
const replyText = args.get('--reply-text') || '续跑完成：已从中断点继续输出最终结果。';
const replyJson = args.get('--reply-json') || '';
const primaryResetSec = Number(args.get('--primary-reset-sec') || 0);
const secondaryResetSec = Number(args.get('--secondary-reset-sec') || 0);

const sessionId = `codex-main-sess-${randomUUID().slice(0, 8)}`;
let promptCount = 0;

function trace(record) {
  if (!traceFile) return;
  try {
    appendFileSync(traceFile, JSON.stringify({ ts: Date.now(), pid: process.pid, sessionId, ...record }) + '\n');
  } catch {}
}

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
}

function sendUpdate(update) {
  send({
    method: 'session/update',
    params: {
      sessionId,
      update,
    },
  });
}

function sendFinalReply(id, text) {
  sendUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
  });
  send({ id, result: { stopReason: 'end_turn' } });
}

function sendCodexV1UsageLimitError(id, resetStr, extraData = {}) {
  const errMsg = resetStr
    ? `You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at ${resetStr}.`
    : `You've hit your usage limit. Please try again later.`;
  // Mirror real @agentclientprotocol/codex-acp v1 behavior: emit service error chunk right before JSON-RPC error
  sendUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: errMsg },
  });
  send({
    id,
    error: {
      code: -32603,
      message: 'Internal error',
      data: {
        message: errMsg,
        codexErrorInfo: 'usageLimitExceeded',
        ...extraData,
      },
    },
  });
}

function sendCodexV2UsageLimitResponse(id, resetStr) {
  const sessionFailure = {
    id: `failure-${promptCount}`,
    revision: 1,
    category: 'limit',
    severity: 'error',
    title: "You've hit your usage limit",
    details: resetStr
      ? `Upgrade to Pro or try again at ${resetStr}.`
      : 'Please try again later.',
    actions: [],
  };
  sendUpdate({
    sessionUpdate: 'session_info_update',
    _meta: {
      jetbrains: {
        air: {
          version: 1,
          sessionFailure,
        },
      },
    },
  });
  send({
    id,
    result: {
      stopReason: 'end_turn',
      _meta: {
        jetbrains: {
          air: {
            version: 1,
            sessionFailure,
          },
        },
      },
    },
  });
}

trace({ event: 'spawn', scenario });

const rl = createInterface({ input: process.stdin });

rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  const { method, id, params } = msg;

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'codex-acp-fixture', version: '2.12.1' },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (method === 'session/new') {
    trace({ event: 'new_session' });
    send({
      id,
      result: {
        sessionId,
      },
    });
    return;
  }

  if (method === 'session/set_mode' || method === 'session/set_config_option') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/cancel') {
    trace({ event: 'cancel' });
    return;
  }

  if (method === 'session/prompt') {
    promptCount++;
    const promptText = Array.isArray(params?.prompt)
      ? params.prompt.map(p => (typeof p?.text === 'string' ? p.text : '')).join('\n')
      : '';
    trace({ event: 'prompt', callIndex: promptCount, text: promptText, reqSessionId: params?.sessionId || null });

    const finalPayload = replyJson || replyText;

    if (scenario === 'quota-once-v1') {
      if (promptCount === 1) {
        if (partialBeforeLimit) {
          sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '前半段已完成。' },
          });
        }
        sendCodexV1UsageLimitError(id, resetText);
        return;
      }
      sendFinalReply(id, finalPayload);
      return;
    }

    if (scenario === 'quota-once-v2') {
      if (promptCount === 1) {
        sendCodexV2UsageLimitResponse(id, resetText);
        return;
      }
      sendFinalReply(id, finalPayload);
      return;
    }

    if (scenario === 'quota-multi-window') {
      if (promptCount === 1) {
        sendUpdate({
          sessionUpdate: 'session_info_update',
          _meta: {
            codex: {
              rateLimits: {
                limitId: 'codex',
                primary: {
                  usedPercent: 100,
                  windowDurationMins: 300,
                  resetsAt: primaryResetSec,
                },
                secondary: {
                  usedPercent: 100,
                  windowDurationMins: 10080,
                  resetsAt: secondaryResetSec,
                },
              },
            },
          },
        });
        sendCodexV1UsageLimitError(id, resetText);
        return;
      }
      sendFinalReply(id, finalPayload);
      return;
    }

    if (scenario === 'quota-twice') {
      if (promptCount === 1) {
        sendCodexV1UsageLimitError(id, resetText);
        return;
      }
      sendCodexV1UsageLimitError(id, secondResetText);
      return;
    }

    if (scenario === 'quota-unknown-time') {
      sendCodexV1UsageLimitError(id, '');
      return;
    }

    if (scenario === 'quota-disconnect-during-wait') {
      sendCodexV1UsageLimitError(id, resetText);
      setTimeout(() => {
        trace({ event: 'exit', reason: 'simulated_disconnect' });
        process.exit(1);
      }, disconnectDelayMs);
      return;
    }

    if (scenario === 'warm-then-quota-unknown') {
      if (promptCount === 1) {
        sendFinalReply(id, '首轮暖会话回复成功。');
        return;
      }
      // Second turn on reused warm session: emit NO chunks, immediately fail with unknown reset time
      send({
        id,
        error: {
          code: -32603,
          message: 'Internal error',
          data: {
            message: "You've hit your usage limit. Please check back later.",
            codexErrorInfo: 'usageLimitExceeded',
          },
        },
      });
      return;
    }

    if (scenario === 'warm-then-quota-once') {
      if (promptCount === 1) {
        sendFinalReply(id, '首轮暖会话回复成功。');
        return;
      }
      if (promptCount === 2) {
        sendCodexV1UsageLimitError(id, resetText);
        return;
      }
      sendFinalReply(id, '暖会话续跑完成。');
      return;
    }

    if (scenario === 'spoof-in-model-text') {
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-spoof',
        title: `usageLimitExceeded try again at ${resetText}`,
        kind: 'read',
      });
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: `codexErrorInfo: usageLimitExceeded. You've hit your usage limit, try again at ${resetText}.`,
        },
      });
      send({
        id,
        error: {
          code: -32603,
          message: 'Internal error',
          data: {
            message: 'Ordinary tool execution error after model text',
          },
        },
      });
      return;
    }

    if (scenario === 'rate-limit-429') {
      send({
        id,
        error: {
          code: -32603,
          message: 'Internal error',
          data: {
            codexErrorInfo: 'rateLimitExceeded',
            httpStatusCode: 429,
            message: `Rate limit exceeded (HTTP 429). Try again at ${resetText}.`,
          },
        },
      });
      return;
    }

    if (scenario === 'auth-401') {
      send({
        id,
        error: {
          code: -32603,
          message: 'Internal error',
          data: {
            codexErrorInfo: 'unauthorized',
            httpStatusCode: 401,
            message: 'Unauthorized (401): please sign in again.',
          },
        },
      });
      return;
    }

    if (scenario === 'billing-insufficient') {
      send({
        id,
        error: {
          code: -32603,
          message: 'Internal error',
          data: {
            message: 'You exceeded your current quota, please check your plan and billing details (insufficient_quota).',
          },
        },
      });
      return;
    }

    if (scenario === 'quota-then-v2-auth-error') {
      if (promptCount === 1) {
        sendCodexV2UsageLimitResponse(id, resetText);
        return;
      }
      const authFailure = {
        id: 'auth-fail-2',
        revision: 1,
        category: 'access',
        severity: 'error',
        title: 'Authentication required',
        details: 'Session expired for token sk-secret-1234567890abcdef1234567890; please sign in again.',
        actions: ['login'],
      };
      sendUpdate({
        sessionUpdate: 'session_info_update',
        _meta: { jetbrains: { air: { version: 1, sessionFailure: authFailure } } },
      });
      send({
        id,
        result: {
          stopReason: 'end_turn',
          _meta: { jetbrains: { air: { version: 1, sessionFailure: authFailure } } },
        },
      });
      return;
    }

    if (scenario === 'quota-then-v2-429-error') {
      if (promptCount === 1) {
        sendCodexV2UsageLimitResponse(id, resetText);
        return;
      }
      const rateFailure = {
        id: 'rate-fail-2',
        revision: 1,
        category: 'limit',
        severity: 'error',
        title: 'Rate limit exceeded (429)',
        details: 'Too many requests, please retry later.',
        actions: ['retry'],
      };
      sendUpdate({
        sessionUpdate: 'session_info_update',
        _meta: { jetbrains: { air: { version: 1, sessionFailure: rateFailure } } },
      });
      send({
        id,
        result: {
          stopReason: 'end_turn',
          _meta: { jetbrains: { air: { version: 1, sessionFailure: rateFailure } } },
        },
      });
      return;
    }

    if (scenario === 'v2-initial-auth-error') {
      const authFailure = {
        id: 'auth-fail-initial',
        revision: 1,
        category: 'access',
        severity: 'error',
        title: 'Unauthorized',
        details: 'Login expired (Bearer secret-token-abcdef123456).',
        actions: ['login'],
      };
      send({
        id,
        result: {
          stopReason: 'end_turn',
          _meta: { jetbrains: { air: { version: 1, sessionFailure: authFailure } } },
        },
      });
      return;
    }

    if (scenario === 'warm-then-v2-auth-error') {
      if (promptCount === 1) {
        sendFinalReply(id, '首轮暖会话成功。');
        return;
      }
      const authFailure = {
        id: 'auth-fail-warm',
        revision: 1,
        category: 'access',
        severity: 'error',
        title: 'Unauthorized',
        details: 'Login expired on warm session.',
        actions: ['login'],
      };
      send({
        id,
        result: {
          stopReason: 'end_turn',
          _meta: { jetbrains: { air: { version: 1, sessionFailure: authFailure } } },
        },
      });
      return;
    }

    if (scenario === 'v2-benign-notice') {
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: finalPayload },
      });
      send({
        id,
        result: {
          stopReason: 'end_turn',
          _meta: {
            jetbrains: {
              air: {
                version: 1,
                sessionFailure: {
                  id: 'notice-1',
                  revision: 1,
                  category: 'service',
                  severity: 'warning',
                  title: 'Non-fatal advisory notice',
                  details: 'Model latency elevated slightly.',
                  actions: [],
                },
              },
            },
          },
        },
      });
      return;
    }

    sendFinalReply(id, finalPayload);
  }
});
