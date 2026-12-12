// Offline ACP v1 contract fixture. Only automated contract tests launch this process.
import { createInterface } from 'node:readline';
import { writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const args = new Map();
for (const arg of process.argv.slice(2)) {
  const [k, ...rest] = arg.split('=');
  args.set(k, rest.length ? rest.join('=') : '1');
}

const vendor = args.get('--vendor') || 'fixture';
const delayMs = Number(args.get('--delay') || 0);
const pulseCount = Number(args.get('--pulse-count') || 0);
const pulseIntervalMs = Number(args.get('--pulse-interval') || 0);
const silentDelayMs = Number(args.get('--silent-delay') || 0);
const ignoreCancel = args.has('--ignore-cancel');
const writeFile = args.get('--write-file');
const appendFile = args.get('--append-file');
const requireFiles = (args.get('--require-files') || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const writeContent = args.get('--write-content') || 'generated';
const reviewMode = args.get('--review-mode') || '';
const requestPermission = args.has('--request-permission');
const advertiseCaps = args.has('--advertise-caps');
const thoughtStream = args.has('--thought-stream');

const lines = createInterface({ input: process.stdin });
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

let activePrompt = null;
let rpcSeq = 1000;
const pendingClientRequests = new Map();
const sessionId = vendor === 'fixture' ? 'fixture-session' : `${vendor}-session-${randomUUID().slice(0, 8)}`;

function requestClient(method, params) {
  const reqId = ++rpcSeq;
  return new Promise(resolve => {
    pendingClientRequests.set(reqId, resolve);
    send({ id: reqId, method, params });
  });
}

lines.on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // Handle JSON-RPC responses to agent -> client requests (e.g. session/request_permission)
  if (!msg.method && msg.id !== undefined && pendingClientRequests.has(msg.id)) {
    const resolve = pendingClientRequests.get(msg.id);
    pendingClientRequests.delete(msg.id);
    resolve(msg.result ?? msg.error ?? null);
    return;
  }

  const { method, id, params } = msg;
  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        ...(advertiseCaps
          ? {
              agentInfo: { name: `${vendor}-acp-agent`, version: '1.2.3' },
              agentCapabilities: { loadSession: true },
            }
          : { agentCapabilities: {} }),
      },
    });
    return;
  }
  if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId,
        ...(advertiseCaps
          ? {
              modes: {
                currentModeId: 'read-only',
                availableModes: [
                  { id: 'read-only', name: 'Read Only' },
                  { id: 'workspace-write', name: 'Workspace Write' },
                ],
              },
            }
          : {}),
      },
    });
    return;
  }
  if (method === 'session/cancel') {
    if (!ignoreCancel && activePrompt) {
      clearTimeout(activePrompt.timer);
      const promptId = activePrompt.id;
      activePrompt = null;
      send({ id: promptId, result: { stopReason: 'cancelled' } });
    }
    return;
  }
  if (method === 'session/prompt') {
    const rawPromptText = String(params?.prompt?.[0]?.text ?? '');
    let task;
    try {
      task = JSON.parse(rawPromptText);
    } catch {
      task = { objective: rawPromptText, rawText: rawPromptText };
    }
    const finish = async () => {
      activePrompt = null;
      let permNote = '';
      if (requestPermission) {
        const permRes = await requestClient('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tc-1', title: 'Run build script', kind: 'execute' },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        });
        const outcome = permRes?.outcome;
        permNote = outcome?.outcome === 'selected'
          ? `PERMISSION_GRANTED:${outcome.optionId}`
          : 'PERMISSION_CANCELLED';
      }

      if (requireFiles.length) {
        const missing = requireFiles.filter(rel => !existsSync(path.resolve(process.cwd(), rel)));
        if (missing.length) {
          send({
            id,
            error: {
              code: -32001,
              message: `Missing required upstream files in ${process.cwd()}: ${missing.join(', ')}`,
            },
          });
          process.exitCode = 1;
          setTimeout(() => process.exit(1), 20);
          return;
        }
      }

      if (writeFile) {
        const dest = path.resolve(process.cwd(), writeFile);
        mkdirSync(path.dirname(dest), { recursive: true });
        writeFileSync(dest, writeContent, 'utf8');
      }
      if (appendFile) {
        const dest = path.resolve(process.cwd(), appendFile);
        mkdirSync(path.dirname(dest), { recursive: true });
        appendFileSync(dest, writeContent, 'utf8');
      }

      let output = permNote || task.objective;
      if (!permNote && reviewMode === 'fail-if-unrepaired') {
        const hasRepairDep = (task.dependencies || []).some(d => String(d.plan_key || '').startsWith('repair-'));
        const hasArtifacts = Array.isArray(task.artifactRefs) && task.artifactRefs.length > 0;
        if (!hasArtifacts) {
          output = 'REVIEW_FAILED: missing real artifacts';
        } else if (!hasRepairDep) {
          output = 'REVIEW_FAILED: 需要补充边界校验测试';
        } else {
          output = 'REVIEW_PASSED: 已核对修复产物与验收标准';
        }
      } else if (!permNote && reviewMode === 'always-fail') {
        output = 'REVIEW_FAILED: 始终不通过以验证修复轮次上限';
      } else if (!permNote && vendor !== 'fixture') {
        output = `[${vendor}] ${task.objective}`;
      }

      send({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: output } },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
    };

    if (pulseCount > 0 && pulseIntervalMs > 0) {
      let emitted = 0;
      const schedulePulse = () => {
        const timer = setTimeout(() => {
          emitted++;
          const update = thoughtStream
            ? (emitted % 2 === 1
                ? { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `[${vendor}:thought-${emitted}] ` } }
                : { sessionUpdate: 'tool_call_update', toolCallId: 'tc-stream', status: 'in_progress', title: `step-${emitted}` })
            : { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `[${vendor}:pulse-${emitted}] ` } };
          send({
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update,
            },
          });
          if (emitted < pulseCount) {
            schedulePulse();
          } else {
            void finish();
          }
        }, pulseIntervalMs);
        activePrompt = { id, timer };
      };
      schedulePulse();
    } else if (silentDelayMs > 0) {
      const timer = setTimeout(() => { void finish(); }, silentDelayMs);
      activePrompt = { id, timer };
    } else if (delayMs > 0) {
      send({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `[${vendor}:start] ` } },
        },
      });
      const timer = setTimeout(() => { void finish(); }, delayMs);
      activePrompt = { id, timer };
    } else {
      void finish();
    }
  }
});
