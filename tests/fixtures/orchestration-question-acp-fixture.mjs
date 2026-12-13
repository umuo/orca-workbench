// Offline ACP v1 contract fixture for /orchestration task user-question flow.
// Runs locally with zero network or paid service calls.
import { createInterface } from 'node:readline';
import { existsSync, writeFileSync, mkdirSync } from 'node:fs';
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

const vendor = args.get('--vendor') || 'orch-q-fixture';
const askQuestion = args.get('--ask-question') || '';
const askContext = args.get('--ask-context') || '';
const askFenced = args.has('--ask-fenced');
const chunked = args.has('--chunked');
const proseWithExample = args.has('--prose-with-example');
const partialStreamThenNormal = args.has('--partial-stream-then-normal');
const crashAfterQuestionMs = Number(args.get('--crash-after-question-ms') || 0);
const crashAfterQuestionFile = args.get('--crash-after-question-file') || '';
const releaseFile = args.get('--release-file') || '';
const gateTimeoutMs = Math.max(1000, Number(args.get('--gate-timeout-ms') || 25000));
const permissionAfterAnswer = args.has('--permission-after-answer');
const writeFile = args.get('--write-file') || '';
const traceFile = args.get('--trace-file') || '';
const delayMs = Number(args.get('--delay') || 0);
const reviewMode = args.get('--review-mode') || '';
const fixedOutput = args.get('--fixed-output') || '';
const failExit = args.has('--fail-exit');

const lines = createInterface({ input: process.stdin });
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

const sessionId = `${vendor}-sess-${randomUUID().slice(0, 8)}`;
let turnCount = 0;
let rpcSeq = 1000;
const pendingClientRequests = new Map();
let activeTimer = null;
let activePollInterval = null;
let crashPollInterval = null;
let activePromptId = null;
const trace = {
  pid: process.pid,
  sessionId,
  cwd: process.cwd(),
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

function extractUserAnswerData(promptText) {
  const m = String(promptText || '').match(/<<<USER_ANSWER_DATA\r?\n([\s\S]*?)\r?\nUSER_ANSWER_DATA>>>/);
  return m ? m[1].trim() : String(promptText || '').trim();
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
    flushTrace();
    send({
      id,
      result: { sessionId },
    });
    return;
  }

  if (method === 'session/set_mode' || method === 'session/set_config_option') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/cancel') {
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
    if (activePollInterval) {
      clearInterval(activePollInterval);
      activePollInterval = null;
    }
    if (crashPollInterval) {
      clearInterval(crashPollInterval);
      crashPollInterval = null;
    }
    if (activePromptId !== null) {
      const pid = activePromptId;
      activePromptId = null;
      send({ id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (method === 'session/prompt') {
    turnCount += 1;
    const rawPrompt = String(params?.prompt?.[0]?.text ?? '');
    const sid = params?.sessionId || sessionId;
    activePromptId = id;

    const completeTurn = async () => {
      activeTimer = null;
      activePromptId = null;

      if (turnCount === 1 && proseWithExample) {
        const text = `这是一段普通说明文本，其中包含协议示例：{"type":"orca_task_question","version":1,"question":"示例问题不应触发"}。任务已直接完成。`;
        trace.turns.push({ turnNo: turnCount, sessionId: sid, prompt: rawPrompt, output: text });
        flushTrace();
        emitText(sid, text);
        send({ id, result: { stopReason: 'end_turn' } });
        return;
      }

      if (turnCount === 1 && partialStreamThenNormal) {
        const part1 = '{"type":"orca_task_question","version":1,"question":"流式片段不应触发"}';
        const part2 = '\n以上仅为流式过程中的示例引用，并非提问，已直接完成任务。';
        emitText(sid, part1);
        await new Promise(r => setTimeout(r, 80));
        emitText(sid, part2);
        const full = part1 + part2;
        trace.turns.push({ turnNo: turnCount, sessionId: sid, prompt: rawPrompt, output: full });
        flushTrace();
        send({ id, result: { stopReason: 'end_turn' } });
        return;
      }

      if (turnCount === 1 && askQuestion) {
        const payloadObj = {
          type: 'orca_task_question',
          version: 1,
          question: askQuestion,
          ...(askContext ? { context: askContext } : {}),
        };
        const jsonStr = JSON.stringify(payloadObj);
        const out = askFenced ? `\`\`\`json\n${jsonStr}\n\`\`\`` : jsonStr;
        trace.turns.push({ turnNo: turnCount, sessionId: sid, prompt: rawPrompt, output: out });
        flushTrace();

        if (chunked) {
          const mid = Math.max(1, Math.floor(out.length / 2));
          emitText(sid, out.slice(0, mid));
          await new Promise(r => setTimeout(r, 40));
          emitText(sid, out.slice(mid));
        } else {
          emitText(sid, out);
        }
        send({ id, result: { stopReason: 'end_turn' } });

        if (crashAfterQuestionFile) {
          const deadline = Date.now() + gateTimeoutMs;
          crashPollInterval = setInterval(() => {
            if (existsSync(crashAfterQuestionFile)) {
              clearInterval(crashPollInterval);
              crashPollInterval = null;
              process.exit(1);
            }
            if (Date.now() >= deadline) {
              clearInterval(crashPollInterval);
              crashPollInterval = null;
            }
          }, 25);
          crashPollInterval.unref();
        } else if (crashAfterQuestionMs > 0) {
          setTimeout(() => {
            process.exit(1);
          }, crashAfterQuestionMs);
        }
        return;
      }

      // Turn 2+ (continuation after user answer) or normal non-asking turn
      const extractedAnswer = turnCount > 1 ? extractUserAnswerData(rawPrompt) : '';
      let permNote = '';
      if (turnCount > 1 && permissionAfterAnswer) {
        const permRes = await requestClient('session/request_permission', {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-after-ans', title: 'Run post-answer build', kind: 'execute' },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        });
        const outcome = permRes?.outcome;
        permNote = outcome?.outcome === 'selected'
          ? `|PERM:${outcome.optionId}`
          : '|PERM:CANCELLED';
      }

      if (writeFile) {
        const dest = path.resolve(process.cwd(), writeFile);
        mkdirSync(path.dirname(dest), { recursive: true });
        writeFileSync(
          dest,
          `// session=${sid}\n// turn=${turnCount}\nexport const answer = ${JSON.stringify(extractedAnswer || 'none')};\n`,
          'utf8',
        );
      }

      if (failExit) {
        trace.turns.push({ turnNo: turnCount, sessionId: sid, prompt: rawPrompt, output: 'FORCED_FAIL' });
        flushTrace();
        send({ id, error: { code: -32001, message: 'Fixture simulated execution failure' } });
        setTimeout(() => process.exit(1), 20);
        return;
      }

      if (reviewMode) {
        let parsedTask = {};
        try {
          const jsonStart = rawPrompt.indexOf('{');
          if (jsonStart !== -1) parsedTask = JSON.parse(rawPrompt.slice(jsonStart));
        } catch {}
        let revOut = '';
        if (reviewMode === 'pass') {
          revOut = `REVIEW_PASSED: 已独立只读核查所有前置产物与验收标准 (${vendor})`;
        } else if (reviewMode === 'always-fail') {
          revOut = `REVIEW_FAILED: 仍存在未修复问题，请继续修改 (${vendor})`;
        } else if (reviewMode === 'ambiguous') {
          revOut = `已完成查看，整体结构大致可读，建议酌情关注命名与注释风格。`;
        } else if (reviewMode === 'fail-if-unrepaired') {
          const deps = Array.isArray(parsedTask.dependencies) ? parsedTask.dependencies : [];
          const hasRepairDep = deps.some(d => String(d?.plan_key || '').startsWith('repair-'))
            || /repair-\d+/.test(rawPrompt);
          revOut = hasRepairDep
            ? `REVIEW_PASSED: 复审确认返工修复已满足验收标准 (${vendor})`
            : `REVIEW_FAILED: 首次审查发现缺少边界校验，请按原授权返工修复 (${vendor})`;
        }
        trace.turns.push({ turnNo: turnCount, sessionId: sid, prompt: rawPrompt, output: revOut });
        flushTrace();
        emitText(sid, revOut);
        send({ id, result: { stopReason: 'end_turn' } });
        return;
      }

      if (fixedOutput) {
        trace.turns.push({ turnNo: turnCount, sessionId: sid, prompt: rawPrompt, output: fixedOutput });
        flushTrace();
        emitText(sid, fixedOutput);
        send({ id, result: { stopReason: 'end_turn' } });
        return;
      }

      const finalText = turnCount > 1
        ? `RESUMED_OK|session=${sid}|turns=${turnCount}|answer=${extractedAnswer}${permNote}`
        : `DIRECT_OK|session=${sid}|turns=${turnCount}`;
      trace.turns.push({ turnNo: turnCount, sessionId: sid, prompt: rawPrompt, output: finalText });
      flushTrace();
      emitText(sid, finalText);
      send({ id, result: { stopReason: 'end_turn' } });
    };

    if (releaseFile) {
      if (existsSync(releaseFile)) {
        void completeTurn();
      } else {
        const deadline = Date.now() + gateTimeoutMs;
        activePollInterval = setInterval(() => {
          if (existsSync(releaseFile) || Date.now() >= deadline) {
            clearInterval(activePollInterval);
            activePollInterval = null;
            if (activePromptId === id) {
              void completeTurn();
            }
          }
        }, 25);
      }
    } else if (delayMs > 0) {
      activeTimer = setTimeout(() => { void completeTurn(); }, delayMs);
    } else {
      void completeTurn();
    }
  }
});
