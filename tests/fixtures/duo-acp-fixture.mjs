import { appendFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { AgentSideConnection, ndJsonStream, PROTOCOL_VERSION } from '../../runtime/node_modules/@agentclientprotocol/sdk/dist/acp.js';

function parseCliArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) out[arg.slice(2)] = '1';
    else out[arg.slice(2, eq)] = arg.slice(eq + 1);
  }
  return out;
}

const args = parseCliArgs(process.argv.slice(2));
const role = args.role || 'builder';
const scenario = args.scenario || 'one_round_accept';
const logPath = args.log || '';
const supportsLoadSession = args['load-session'] === '1';
const touchFile = args['touch-file'] || 'duo-output.txt';
const permCommand = args['perm-command'] || '';

function recordLog(entry) {
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${JSON.stringify({ ts: Date.now(), pid: process.pid, role, scenario, ...entry })}\n`, 'utf8');
  } catch {}
}

class DuoAcpFixtureAgent {
  constructor(connection) {
    this.connection = connection;
    this.sessions = new Map();
    this.permAsked = false;
  }

  async initialize() {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: supportsLoadSession,
      },
      agentInfo: {
        name: `duo-fixture-${role}`,
        version: '1.0.0',
      },
    };
  }

  async authenticate() {
    return {};
  }

  async newSession(params) {
    const sessionId = `sess-${role}-${randomUUID().slice(0, 8)}`;
    const state = {
      sessionId,
      cwd: params.cwd,
      modeId: 'default',
      turnIndex: 0,
      history: [],
    };
    this.sessions.set(sessionId, state);
    recordLog({ event: 'newSession', sessionId, cwd: params.cwd });
    return {
      sessionId,
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'plan', name: 'Plan / Review' },
          { id: 'code', name: 'Code / Edit' },
        ],
      },
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'fixture-default',
          options: [
            { value: 'fixture-default', name: 'Fixture Default' },
            { value: 'fixture-lead-pro', name: 'Fixture Lead Pro' },
            { value: 'fixture-builder-fast', name: 'Fixture Builder Fast' },
          ],
        },
      ],
    };
  }

  async loadSession(params) {
    const sid = params.sessionId;
    if (!supportsLoadSession) {
      throw new Error('loadSession not supported');
    }
    let state = this.sessions.get(sid);
    if (!state) {
      state = {
        sessionId: sid,
        cwd: params.cwd,
        modeId: 'default',
        turnIndex: 1,
        history: ['resumed-from-id'],
      };
      this.sessions.set(sid, state);
    }
    recordLog({ event: 'loadSession', sessionId: sid, cwd: params.cwd });
    return {
      modes: {
        currentModeId: state.modeId,
        availableModes: [
          { id: 'plan', name: 'Plan / Review' },
          { id: 'code', name: 'Code / Edit' },
        ],
      },
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'fixture-default',
          options: [
            { value: 'fixture-default', name: 'Fixture Default' },
            { value: 'fixture-lead-pro', name: 'Fixture Lead Pro' },
            { value: 'fixture-builder-fast', name: 'Fixture Builder Fast' },
          ],
        },
      ],
    };
  }

  async setSessionMode(params) {
    const state = this.sessions.get(params.sessionId);
    if (state) state.modeId = params.modeId;
    return {};
  }

  async setSessionConfigOption(params) {
    recordLog({
      event: 'setSessionConfigOption',
      sessionId: params?.sessionId ?? null,
      configId: params?.configId ?? null,
      value: params?.value ?? null,
    });
    return {};
  }

  async cancel() {
    return {};
  }

  async #emitText(sessionId, text) {
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    });
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'usage_update',
        _meta: {
          usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
        },
      },
    });
  }

  async prompt(params) {
    const sid = params.sessionId;
    const state = this.sessions.get(sid) || { sessionId: sid, cwd: process.cwd(), turnIndex: 0, history: [] };
    state.turnIndex += 1;
    this.sessions.set(sid, state);

    const promptText = (params.prompt || [])
      .filter(p => p?.type === 'text')
      .map(p => p.text)
      .join('\n');
    state.history.push(promptText);

    recordLog({
      event: 'prompt',
      sessionId: sid,
      cwd: state.cwd,
      turnIndex: state.turnIndex,
      historyLen: state.history.length,
      promptText,
    });

    if (permCommand && !this.permAsked) {
      this.permAsked = true;
      await this.connection.requestPermission({
        sessionId: sid,
        toolCall: {
          toolCallId: `tc-perm-${state.turnIndex}`,
          kind: 'execute',
          title: `运行命令: ${permCommand}`,
          command: permCommand,
        },
        options: [
          { optionId: 'allow-once', kind: 'allow_once', name: '批准' },
          { optionId: 'reject-once', kind: 'reject_once', name: '拒绝' },
        ],
      });
    }

    let reply = '';
    const isCorrectionPrompt = promptText.includes('缺少合法的 JSON 动作块');

    if (role === 'lead') {
      if (scenario === 'abort_immediately') {
        reply = '发现阻断问题，无法继续。\n```json\n{"action":"abort","message":"缺少必要的外部环境变量配置","checks":[{"name":"env","command":"check","result":"fail","evidence":"missing key"}],"failingCases":["env"]}\n```';
      } else if (scenario === 'invalid_json_once_then_accept') {
        if (!isCorrectionPrompt && state.turnIndex === 1) {
          reply = '这是一段忘记带 JSON 块的分析文字。';
        } else {
          reply = '纠错后输出合法动作：\n```json\n{"action":"accept","message":"纠错后验收通过","checks":[{"name":"sanity","command":"echo ok","result":"pass","evidence":"ok"}],"failingCases":[]}\n```';
        }
      } else if (scenario === 'invalid_json_always') {
        reply = '始终没有合法的 JSON 输出。';
      } else if (scenario === 'ask_user_then_accept') {
        if (state.turnIndex === 1) {
          reply = '需要确认输出格式：\n```json\n{"action":"ask_user","message":"请问需要输出 JSON 还是 Markdown 格式？","checks":[],"failingCases":[]}\n```';
        } else {
          reply = '已收到用户答复，直接确认通过。\n```json\n{"action":"accept","message":"已按用户指定格式完成验收","checks":[{"name":"format","command":"verify","result":"pass","evidence":"confirmed"}],"failingCases":[]}\n```';
        }
      } else if (scenario === 'two_round_accept') {
        if (state.turnIndex === 1) {
          reply = '第 1 轮拆分指令：\n```json\n{"action":"instruct","message":"ROUND1_INSTRUCTION_TOKEN_XYZ: 创建基础实现文件","checks":[],"failingCases":[]}\n```';
        } else if (state.turnIndex === 2) {
          reply = '检查第 1 轮后仍需补充：\n```json\n{"action":"instruct","message":"ROUND2_INSTRUCTION_TOKEN_ABC: 追加边界测试与导出","checks":[{"name":"round1-check","command":"test -f duo-output.txt","result":"pass","evidence":"exists"}],"failingCases":["missing edge export"]}\n```';
        } else {
          reply = '第 2 轮已全部达标：\n```json\n{"action":"accept","message":"两轮协作后全部检查通过","checks":[{"name":"round2-check","command":"verify","result":"pass","evidence":"all passed"}],"failingCases":[]}\n```';
        }
      } else if (scenario === 'always_instruct') {
        reply = '```json\n{"action":"instruct","message":"继续调整实现细节","checks":[],"failingCases":["still pending"]}\n```';
      } else {
        // Default 1-round loop: turn 1 instructs builder, turn 2 accepts builder's output
        if (state.turnIndex === 1) {
          reply = '请施工方开始实现：\n```json\n{"action":"instruct","message":"ONE_ROUND_INSTRUCTION_123: 完成实现并汇报","checks":[],"failingCases":[]}\n```';
        } else {
          reply = '已检出候选提交并完成验收：\n```json\n{"action":"accept","message":"单轮协作验收通过","checks":[{"name":"diff","command":"git diff --stat","result":"pass","evidence":"updated"}],"failingCases":[]}\n```';
        }
      }
    } else {
      // builder role
      await this.connection.sessionUpdate({
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `tc-${state.turnIndex}`,
          kind: 'edit',
          title: `Edit ${touchFile}`,
          locations: [{ path: touchFile }],
        },
      });
      await this.connection.sessionUpdate({
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: `tc-${state.turnIndex}`,
          status: 'completed',
          title: `Edit ${touchFile}`,
        },
      });
      if (scenario !== 'no_progress') {
        const target = path.join(state.cwd, touchFile);
        await writeFile(target, `builder turn=${state.turnIndex} history=${state.history.length}\n${promptText.slice(0, 80)}\n`, 'utf8');
      }
      reply = `施工方已完成第 ${state.turnIndex} 次执行（累计记忆轮数=${state.history.length}，工作区=${state.cwd}）。`;
    }

    await this.#emitText(sid, reply);
    return {
      stopReason: 'end_turn',
      _meta: { usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 } },
    };
  }
}

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
new AgentSideConnection(conn => new DuoAcpFixtureAgent(conn), stream);
