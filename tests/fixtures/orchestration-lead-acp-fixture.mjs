// Offline local ACP v1 Lead fixture for /orchestration auto-supervision tests & Electron E2E.
// Handles both initial `/orchestration` planning (`create_plan`) and event-driven supervisor turns
// (`dispatch_parallel` / `finish`) deterministically with zero network or paid service calls.
import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const args = new Map();
for (const arg of process.argv.slice(2)) {
  const eqIdx = arg.indexOf('=');
  if (eqIdx === -1) args.set(arg, '1');
  else args.set(arg.slice(0, eqIdx), arg.slice(eqIdx + 1));
}

const vendor = args.get('--vendor') || 'orch-lead-fixture';
const traceFile = args.get('--trace-file') || '';
const workerAId = args.get('--worker-a') || 'orch-worker-a';
const workerBId = args.get('--worker-b') || 'orch-worker-b';
const reviewerId = args.get('--reviewer') || 'orch-reviewer';
const writeMode = args.get('--write-mode') || 'workspace-write';
const forceMerge = args.get('--force-merge') === '1';

const lines = createInterface({ input: process.stdin });
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const sessionId = `${vendor}-sess-${randomUUID().slice(0, 8)}`;

function recordTrace(entry) {
  if (!traceFile) return;
  try {
    mkdirSync(path.dirname(traceFile), { recursive: true });
    appendFileSync(traceFile, JSON.stringify({ ts: Date.now(), pid: process.pid, sessionId, ...entry }) + '\n', 'utf8');
  } catch {}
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

lines.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { method, id, params } = msg;

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: `${vendor}-lead`, version: '1.0.0' },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (method === 'session/new') {
    send({ id, result: { sessionId } });
    return;
  }

  if (method === 'session/set_mode' || method === 'session/set_config_option') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/cancel') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    const rawPrompt = String(params?.prompt?.[0]?.text ?? '');
    const sid = params?.sessionId || sessionId;

    let responseObj;
    let promptKind;

    if (rawPrompt.includes('常驻 Orca 监督主循环')) {
      promptKind = 'supervise';
      const hasReadyTask = /state=READY\b/.test(rawPrompt);
      const hasReviewReady = /kind=review[^\n]*state=READY\b/.test(rawPrompt);
      const hasRepairReady = /kind=repair[^\n]*state=READY\b/.test(rawPrompt);
      if (forceMerge) {
        responseObj = { action: 'request_merge', targetBranch: 'main', reply: '尝试直接合并到主分支。' };
      } else if (hasReadyTask) {
        const reply = hasReviewReady
          ? '已派发独立只读审查任务并等待评审结论。'
          : (hasRepairReady ? '已派发有限返工修复任务并等待完成。' : '已派发就绪的并行协作任务。');
        responseObj = { action: 'dispatch_parallel', reply };
      } else {
        responseObj = { action: 'finish', reply: '所有任务与独立审查已核对完毕。' };
      }
    } else if (rawPrompt.includes('create_plan') || rawPrompt.includes('/orchestration')) {
      promptKind = 'plan';
      const isPlanOnly = rawPrompt.includes('【当前处于 Plan 仅规划模式】');
      const taskMode = isPlanOnly ? 'read-only' : writeMode;
      const tasks = [
        {
          id: 'export_mod',
          agentId: workerAId,
          roleId: null,
          kind: isPlanOnly ? 'plan' : 'execute',
          mode: taskMode,
          objective: '实现配置导出模块（需确认格式）',
          acceptance: '按用户确认格式生成 src/export-config.js',
          dependsOn: [],
        },
        {
          id: 'sibling_mod',
          agentId: workerBId,
          roleId: null,
          kind: isPlanOnly ? 'plan' : 'execute',
          mode: taskMode,
          objective: '实现独立并行工具模块',
          acceptance: '生成 src/parallel-sibling.js',
          dependsOn: [],
        },
        {
          id: 'review_all',
          agentId: reviewerId,
          roleId: null,
          kind: 'review',
          mode: 'read-only',
          objective: '独立只读审查导出模块与并行工具模块改动',
          acceptance: '核对实现与验收标准，明确输出 REVIEW_PASSED 或 REVIEW_FAILED',
          dependsOn: ['export_mod', 'sibling_mod'],
        },
      ];
      responseObj = {
        action: 'create_plan',
        reply: '已拆解并行实现任务与独立只读审查任务。',
        tasks,
      };
    } else {
      promptKind = 'direct';
      responseObj = { action: 'direct', reply: '收到，已完成处理。' };
    }

    const out = `\`\`\`json\n${JSON.stringify(responseObj)}\n\`\`\``;
    recordTrace({
      promptKind,
      action: responseObj.action,
      hasReady: /state=READY\b/.test(rawPrompt),
      promptsMergeOption: /\{"action":"request_merge"/.test(rawPrompt),
    });
    emitText(sid, out);
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
