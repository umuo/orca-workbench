#!/usr/bin/env node
// Dedicated offline mock `codex` CLI binary speaking real `codex app-server` JSON-RPC
// for U7.4 UI & Electron E2E tests (runs real @agentclientprotocol/codex-acp with zero network/paid calls).
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const args = process.argv.slice(2);
const traceFile = process.env.ORCA_U74_APPSERVER_TRACE || '';
const quotaReadCountFile = process.env.ORCA_U74_APPSERVER_QUOTA_READ_COUNT || '';
const rawResetIso = process.env.ORCA_U74_RESET_ISO || new Date(Date.now() + 14 * 60_000).toISOString();
const resetIso = rawResetIso.replace(/\.\d+Z$/, 'Z');
const partialText = process.env.ORCA_U74_PARTIAL_TEXT || '已读取目标文件并整理第一阶段分析。';

function trace(record) {
  if (!traceFile) return;
  try {
    appendFileSync(traceFile, JSON.stringify({ ts: Date.now(), pid: process.pid, ...record }) + '\n');
  } catch {}
}

function bumpQuotaReadCount() {
  if (!quotaReadCountFile) return;
  try {
    const prev = Number(readFileSync(quotaReadCountFile, 'utf8') || '0') || 0;
    writeFileSync(quotaReadCountFile, String(prev + 1));
  } catch {}
}

if (args.includes('--version') || args.includes('-V')) {
  process.stdout.write('codex-cli 0.118.0-offline-fixture\n');
  process.exit(0);
}

if (args[0] !== 'app-server') {
  trace({ event: 'non_app_server_invocation', args });
  process.exit(0);
}

trace({ event: 'app_server_start', args });

const send = obj => {
  process.stdout.write(JSON.stringify(obj) + '\n');
};

let threadSeq = 0;
let turnSeq = 0;
const turnCountByThread = new Map();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  const { id, method, params } = msg;
  if (!method) return;

  if (method === 'initialize') {
    send({
      id,
      result: {
        userAgent: 'codex-offline-fixture/1.0',
        codexHome: process.env.CODEX_HOME || '/tmp',
      },
    });
    return;
  }

  if (method === 'initialized') {
    return;
  }

  if (method === 'account/read') {
    send({
      id,
      result: {
        account: {
          type: 'chatgpt',
          email: 'offline-fixture@local.test',
          planType: 'pro',
        },
        requiresOpenaiAuth: false,
      },
    });
    return;
  }

  if (method === 'account/rateLimits/read') {
    bumpQuotaReadCount();
    trace({ event: 'account_rate_limits_read' });
    send({
      id,
      result: {
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor(Date.parse(resetIso) / 1000) },
          secondary: null,
        },
      },
    });
    return;
  }

  if (method === 'model/list') {
    send({
      id,
      result: {
        data: [
          {
            id: 'gpt-5-codex',
            model: 'gpt-5-codex',
            displayName: 'GPT-5 Codex',
            description: 'Offline fixture model',
            hidden: false,
            upgrade: null,
            inputModalities: ['text'],
            supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium' }],
            defaultReasoningEffort: 'medium',
            isDefault: true,
          },
        ],
        nextCursor: null,
      },
    });
    return;
  }

  if (method === 'config/read' || method === 'configRequirements/read') {
    send({ id, result: { config: {}, origins: {}, layers: [] } });
    return;
  }

  if (method === 'thread/start') {
    const threadId = `thr-u74-${++threadSeq}-${randomUUID().slice(0, 6)}`;
    trace({ event: 'thread_start', threadId, cwd: params?.cwd || '' });
    send({
      id,
      result: {
        thread: {
          id: threadId,
          preview: '',
          modelProvider: 'openai',
          createdAt: Math.floor(Date.now() / 1000),
          path: null,
        },
        model: 'gpt-5-codex',
        modelProvider: 'openai',
        cwd: params?.cwd || process.cwd(),
        approvalPolicy: 'on-request',
        sandbox: { type: 'readOnly' },
        reasoningEffort: 'medium',
      },
    });
    return;
  }

  if (method === 'turn/start') {
    const threadId = params?.threadId || `thr-u74-${threadSeq}`;
    const turnId = `turn-u74-${++turnSeq}`;
    const n = (turnCountByThread.get(threadId) || 0) + 1;
    turnCountByThread.set(threadId, n);
    const inputText = Array.isArray(params?.input)
      ? params.input.map(i => (typeof i?.text === 'string' ? i.text : '')).join('\n')
      : '';
    trace({ event: 'turn_start', threadId, turnId, callIndex: n, inputPreview: inputText.slice(0, 120) });

    send({
      id,
      result: {
        turn: {
          id: turnId,
          items: [],
          status: 'inProgress',
          error: null,
        },
      },
    });

    setTimeout(() => {
      const errMsg = `You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at ${resetIso}.`;
      send({
        method: 'turn/started',
        params: {
          threadId,
          turn: { id: turnId, items: [], status: 'inProgress', error: null },
        },
      });
      if (partialText) {
        send({
          method: 'item/agentMessage/delta',
          params: {
            threadId,
            turnId,
            itemId: `msg-${turnId}`,
            delta: partialText,
          },
        });
      }
      send({
        method: 'error',
        params: {
          threadId,
          turnId,
          willRetry: false,
          error: {
            message: errMsg,
            codexErrorInfo: 'usageLimitExceeded',
            additionalDetails: null,
          },
        },
      });
      send({
        method: 'turn/completed',
        params: {
          threadId,
          turn: {
            id: turnId,
            items: [],
            status: 'failed',
            error: {
              message: errMsg,
              codexErrorInfo: 'usageLimitExceeded',
              additionalDetails: null,
            },
          },
        },
      });
    }, 30);
    return;
  }

  if (method === 'turn/interrupt') {
    trace({ event: 'turn_interrupt', threadId: params?.threadId || '' });
    send({ id, result: {} });
    return;
  }

  // Fallback empty ok for any optional metadata/list RPCs (e.g. skills/list, collaborationMode/list)
  if (id !== undefined) {
    send({ id, result: { data: [] } });
  }
});
