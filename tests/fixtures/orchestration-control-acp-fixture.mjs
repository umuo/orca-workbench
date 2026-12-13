// Offline ACP v1 contract fixture for U7 targeted sub-agent follow-up & cooperative pause/resume.
// Runs locally with zero network or paid service calls. Records full session/turn trace to --trace-file.
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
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

const vendor = args.get('--vendor') || 'u7-ctrl-fixture';
const traceFile = args.get('--trace-file') || '';
const turn1GateFile = args.get('--turn1-gate-file') || '';
const turn2GateFile = args.get('--turn2-gate-file') || '';
const crashGateFile = args.get('--crash-gate-file') || '';
const turn1DelayMs = Number(args.get('--turn1-delay-ms') || 0);
const turn2DelayMs = Number(args.get('--turn2-delay-ms') || 0);
const permissionOnFollowup = args.has('--permission-on-followup');
const askQuestionTurn1 = args.get('--ask-question-turn1') || '';
const writeFileRel = args.get('--write-file') || '';
const turn2DisconnectBeforeOutput = args.has('--turn2-disconnect-before-output');
const turn2EmptySuccess = args.has('--turn2-empty-success');

const lines = createInterface({ input: process.stdin });
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

const sessionId = `${vendor}-sess-${randomUUID().slice(0, 8)}`;
let turnCount = 0;
let rpcSeq = 2000;
const pendingClientRequests = new Map();
let cancelled = false;
let activePromptId = null;

const trace = {
  pid: process.pid,
  vendor,
  sessionId,
  cwd: process.cwd(),
  sessionNewCalls: 0,
  turns: [],
};

function flushTrace() {
  if (!traceFile) return;
  try {
    mkdirSync(path.dirname(traceFile), { recursive: true });
    writeFileSync(traceFile, JSON.stringify(trace, null, 2), 'utf8');
  } catch {}
}

function requestClient(method, params) {
  const reqId = ++rpcSeq;
  return new Promise(resolve => {
    pendingClientRequests.set(reqId, resolve);
    send({ id: reqId, method, params });
  });
}

function extractTagData(promptText, tag) {
  const re = new RegExp(`<<<${tag}\\r?\\n([\\s\\S]*?)\\r?\\n${tag}>>>`);
  const m = String(promptText || '').match(re);
  return m ? m[1].trim() : '';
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
  if (status === 'started') {
    send({
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId,
          title,
          kind: 'read',
          locations: [{ path: 'src/module.js' }],
        },
      },
    });
  } else {
    send({
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          title,
          kind: 'read',
          status: 'completed',
          locations: [{ path: 'src/module.js' }],
        },
      },
    });
  }
}

async function waitForGateOrDelay(gatePath, delayMs) {
  if (gatePath) {
    const deadline = Date.now() + 25000;
    while (!cancelled && Date.now() < deadline) {
      if (existsSync(gatePath)) return;
      await new Promise(r => setTimeout(r, 35));
    }
    return;
  }
  if (delayMs > 0) {
    const deadline = Date.now() + delayMs;
    while (!cancelled && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, Math.min(40, Math.max(5, deadline - Date.now()))));
    }
  }
}

if (crashGateFile) {
  const crashWatcher = setInterval(() => {
    if (existsSync(crashGateFile)) {
      clearInterval(crashWatcher);
      process.exit(1);
    }
  }, 40);
  crashWatcher.unref();
}

lines.on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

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

    const extractedFollowup = extractTagData(rawPrompt, 'USER_FOLLOWUP_INSTRUCTION');
    const extractedAnswer = extractTagData(rawPrompt, 'USER_ANSWER_DATA');

    if (myTurn === 1) {
      if (askQuestionTurn1) {
        const qJson = JSON.stringify({
          type: 'orca_task_question',
          version: 1,
          question: askQuestionTurn1,
          context: '请先确认提问优先级测试',
        });
        await waitForGateOrDelay(turn1GateFile, turn1DelayMs);
        if (cancelled) return;
        trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, extractedFollowup, extractedAnswer, output: qJson });
        flushTrace();
        emitText(sid, qJson);
        activePromptId = null;
        send({ id, result: { stopReason: 'end_turn' } });
        return;
      }

      emitTool(sid, `tc-${vendor}-1`, `检查模块 (${vendor})`, 'started');
      const header = `### 第 1 轮进展（${vendor}）\n正在分析任务目标并整理初步实现方案。\n\n`;
      emitText(sid, header);
      await waitForGateOrDelay(turn1GateFile, turn1DelayMs);
      if (cancelled) return;
      emitTool(sid, `tc-${vendor}-1`, `检查模块 (${vendor})`, 'completed');
      const tail = `TURN1_DONE|vendor=${vendor}|session=${sid}\n`;
      emitText(sid, tail);
      const fullOut = header + tail;
      trace.turns.push({ turnNo: myTurn, sessionId: sid, prompt: rawPrompt, extractedFollowup, extractedAnswer, output: fullOut });
      flushTrace();
      activePromptId = null;
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    // Turn 2+ (follow-up instruction or user answer continuation on SAME ACP session!)
    if (myTurn === 2 && turn2DisconnectBeforeOutput) {
      trace.turns.push({
        turnNo: myTurn,
        sessionId: sid,
        prompt: rawPrompt,
        extractedFollowup,
        extractedAnswer,
        output: '',
        disconnectedBeforeOutput: true,
      });
      flushTrace();
      // Disconnect abruptly right after receiving session/prompt BEFORE emitting any update or end_turn!
      process.exit(1);
    }

    if (myTurn === 2 && turn2EmptySuccess) {
      trace.turns.push({
        turnNo: myTurn,
        sessionId: sid,
        prompt: rawPrompt,
        extractedFollowup,
        extractedAnswer,
        output: '',
        emptySuccess: true,
      });
      flushTrace();
      activePromptId = null;
      // Valid ACP protocol confirmation with ZERO text/tool updates.
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    let permNote = '';
    if (permissionOnFollowup && extractedFollowup) {
      const permRes = await requestClient('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId: `tc-perm-${myTurn}`, title: 'Run verification script after followup', kind: 'execute' },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      const outcome = permRes?.outcome;
      permNote = outcome?.outcome === 'selected' ? `|PERM:${outcome.optionId}` : '|PERM:CANCELLED';
    }

    const intro = `### 第 ${myTurn} 轮回应（${vendor}）\n已沿同一会话收到指令，正在按补充要求更新结果。\n\n`;
    emitText(sid, intro);
    await waitForGateOrDelay(turn2GateFile, turn2DelayMs);
    if (cancelled) return;

    if (writeFileRel) {
      const dest = path.resolve(process.cwd(), writeFileRel);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(
        dest,
        `// session=${sid}\n// turns=${myTurn}\nexport const followup = ${JSON.stringify(extractedFollowup || extractedAnswer || '')};\n`,
        'utf8',
      );
    }

    const body = extractedFollowup
      ? `FOLLOWUP_APPLIED|vendor=${vendor}|session=${sid}|turn=${myTurn}|text=${extractedFollowup}${permNote}\n`
      : `ANSWER_APPLIED|vendor=${vendor}|session=${sid}|turn=${myTurn}|answer=${extractedAnswer}${permNote}\n`;
    emitText(sid, body);
    const fullOut = intro + body;
    trace.turns.push({
      turnNo: myTurn,
      sessionId: sid,
      prompt: rawPrompt,
      extractedFollowup,
      extractedAnswer,
      output: fullOut,
    });
    flushTrace();
    activePromptId = null;
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
