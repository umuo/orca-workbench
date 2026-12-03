import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TaskStore } from '../runtime/task-store.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const electronBin = path.join(repoRoot, 'node_modules', '.bin', 'electron');
const ARTIFACT_DIR = process.env.ORCA_ARTIFACT_DIR || path.join(repoRoot, 'dist', 'verification');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForPageTarget(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find(t => t.type === 'page' && t.url.includes('ui/index.html') && t.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('Timed out waiting for Electron page CDP target');
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.consoleErrors = [];
    this.exceptions = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve);
      this.ws.addEventListener('error', reject);
    });
    this.ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(msg.params?.exceptionDetails?.text || 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        this.consoleErrors.push(JSON.stringify(msg.params.args));
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval exception: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

async function waitForFile(filePath, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return true;
    await new Promise(r => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for marker file: ${filePath}`);
}

const GATED_PAIR_FIXTURE_SOURCE = `
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const args = new Map();
for (const arg of process.argv.slice(2)) {
  const [k, ...rest] = arg.split('=');
  args.set(k, rest.length ? rest.join('=') : '1');
}

const role = args.get('--role') || 'executor';
const gateDir = args.get('--gate-dir') || '';
const stateFile = args.get('--state-file') || '';
const logFile = args.get('--log-file') || '';

const lines = createInterface({ input: process.stdin });
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const sessionId = \`\${role}-session-\${randomUUID().slice(0, 8)}\`;

function gitHead(cwd) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, stdio: 'pipe' }).toString().trim();
  } catch {
    return null;
  }
}

function logEvent(entry) {
  if (!logFile) return;
  mkdirSync(path.dirname(logFile), { recursive: true });
  appendFileSync(logFile, JSON.stringify(entry) + '\\n', 'utf8');
}

function nextStateCounter(key) {
  if (!stateFile) return 1;
  mkdirSync(path.dirname(stateFile), { recursive: true });
  let obj = {};
  if (existsSync(stateFile)) {
    try { obj = JSON.parse(readFileSync(stateFile, 'utf8')); } catch {}
  }
  const next = Number(obj[key] || 0) + 1;
  obj[key] = next;
  writeFileSync(stateFile, JSON.stringify(obj, null, 2), 'utf8');
  return next;
}

async function waitGate(name) {
  if (!gateDir) return;
  mkdirSync(gateDir, { recursive: true });
  writeFileSync(path.join(gateDir, \`\${name}.started\`), String(Date.now()), 'utf8');
  const goFile = path.join(gateDir, \`\${name}.go\`);
  while (!existsSync(goFile)) {
    await new Promise(r => setTimeout(r, 60));
  }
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
        agentInfo: { name: \`\${role}-fixture\`, version: '1.0.0' },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId,
        modes: {
          currentModeId: role === 'verifier' ? 'read-only' : 'workspace-write',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'read-only', name: 'Read-only' },
            { id: 'workspace-write', name: 'Workspace Write' },
          ],
        },
      },
    });
    return;
  }

  if (method === 'session/set_mode' || method === 'session/set_config_option' || method === 'session/cancel') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    const promptText = String(params?.prompt?.[0]?.text ?? '');
    const cwd = process.cwd();
    const isCoordinatorTurn = promptText.includes('你是用户的私人 AI 管家');
    if (isCoordinatorTurn) {
      logEvent({ type: 'supervisor-prompt', role, cwd, promptPreview: promptText.slice(0, 300) });
      send({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到，继续。' } },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    const callCount = nextStateCounter(\`\${role}:calls\`);
    logEvent({ type: 'prompt', role, callCount, cwd, promptPreview: promptText.slice(0, 1200) });

    if (role === 'worker-b') {
      send({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'wb-1', title: 'grep: 审计认证中间件会话缓存' },
        },
      });
      await waitGate('worker-b-1');
      send({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '并发会话任务完成。' } },
        },
      });
      send({ id, result: { stopReason: 'end_turn' } });
      return;
    }

    const headCommit = gitHead(cwd);
    let replyText = '';

    if (role === 'executor') {
      const isRound2 = promptText.includes('上一轮（第 1 轮）Codex 独立验收反馈') || promptText.includes('需要修改') || callCount > 1;
      send({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: \`ex-\${callCount}\`,
            title: isRound2 ? 'edit discount.mjs & test.mjs' : 'implement calcPayable',
          },
        },
      });
      await waitGate(\`executor-\${callCount}\`);

      if (!isRound2) {
        writeFileSync(path.join(cwd, 'discount.mjs'), [
          'export function calcPayable(price, percent) {',
          '  return Math.round(price * (100 - percent)) / 100;',
          '}',
          '',
        ].join('\\n'), 'utf8');
        replyText = '第 1 轮已实现 calcPayable 主流程，现有单测通过。';
      } else {
        writeFileSync(path.join(cwd, 'discount.mjs'), [
          'export function calcPayable(price, percent) {',
          '  if (typeof price !== "number" || !Number.isFinite(price) || price < 0) {',
          '    throw new RangeError("INVALID_PRICE");',
          '  }',
          '  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 50) {',
          '    throw new RangeError("INVALID_DISCOUNT_PERCENT");',
          '  }',
          '  return Math.round(price * (100 - percent)) / 100;',
          '}',
          '',
        ].join('\\n'), 'utf8');
        writeFileSync(path.join(cwd, 'test.mjs'), [
          "import assert from 'node:assert/strict';",
          "import { calcPayable } from './discount.mjs';",
          'assert.equal(calcPayable(100, 10), 90);',
          'assert.throws(() => calcPayable(-10, 10), RangeError);',
          'assert.throws(() => calcPayable(100, 80), RangeError);',
          "console.log('DISCOUNT_TESTS_PASS_R2');",
        ].join('\\n'), 'utf8');
        replyText = '第 2 轮已补全负数价格与超 50% 折扣边界校验与单元测试。';
      }
    } else {
      send({
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: \`vf-\${callCount}\`, title: 'npm test' },
        },
      });
      await waitGate(\`verifier-\${callCount}\`);

      let npmOk = false;
      let npmOut = '';
      try {
        npmOut = execFileSync('npm', ['test'], { cwd, stdio: 'pipe', encoding: 'utf8' });
        npmOk = true;
      } catch (err) {
        npmOk = false;
        npmOut = (err.stdout || '') + '\\n' + (err.stderr || err.message);
      }

      let negOk = false;
      try {
        execFileSync(process.execPath, ['-e', "import('./discount.mjs').then(m => { try { m.calcPayable(-10, 10); process.exit(1); } catch { process.exit(0); } })"], { cwd, stdio: 'pipe' });
        negOk = true;
      } catch {}

      let capOk = false;
      try {
        execFileSync(process.execPath, ['-e', "import('./discount.mjs').then(m => { try { m.calcPayable(100, 80); process.exit(1); } catch { process.exit(0); } })"], { cwd, stdio: 'pipe' });
        capOk = true;
      } catch {}

      if (!npmOk || !negOk || !capOk) {
        replyText = [
          \`已在独立工作区检出提交 \${headCommit} 验证，发现 2 个边界失败用例。\`,
          '\`\`\`json',
          JSON.stringify({
            verdict: 'changes_requested',
            summary: '现有测试通过，但负数价格与超过 50% 折扣边界未拦截',
            feedback: '1) price < 0 须抛出 RangeError；2) percent > 50 须抛出 RangeError',
            blockingReason: '',
            executedChecks: [
              { name: '项目测试 (npm test)', command: 'npm test', ok: npmOk, exitCode: npmOk ? 0 : 1, summary: npmOut.trim().slice(0, 200), isPriorFailureRerun: false },
              { name: '边界校验检查', command: 'node -e boundary-check', ok: false, exitCode: 1, summary: 'negative/cap missing', isPriorFailureRerun: false },
            ],
            failingCases: [
              { name: '负数价格校验 (price < 0)', command: 'node -e "calcPayable(-10, 10)"', expected: 'RangeError', actual: 'returned -9', reproSteps: 'calcPayable(-10, 10) 未抛错' },
              { name: '超上限折扣校验 (percent > 50)', command: 'node -e "calcPayable(100, 80)"', expected: 'RangeError', actual: 'returned 20', reproSteps: 'calcPayable(100, 80) 未抛错' },
            ],
            reproEvidence: 'negative price & percent > 50 boundary assertions failed',
          }, null, 2),
          '\`\`\`',
        ].join('\\n');
      } else {
        const isRerun = promptText.includes('优先在当前独立检出的工作区重跑上一轮失败用例');
        replyText = [
          \`已在独立工作区检出提交 \${headCommit} 完成复验，2 个上一轮失败用例与全量测试全部通过。\`,
          '\`\`\`json',
          JSON.stringify({
            verdict: 'passed',
            summary: '上一轮失败边界均已修复并通过全量测试',
            feedback: '负数价格与折扣上限校验完备，独立验收通过。',
            blockingReason: '',
            executedChecks: [
              { name: '负数价格校验 [优先复验]', command: 'node -e "calcPayable(-10, 10)"', ok: true, exitCode: 0, summary: 'RangeError thrown', isPriorFailureRerun: isRerun },
              { name: '超上限折扣校验 [优先复验]', command: 'node -e "calcPayable(100, 80)"', ok: true, exitCode: 0, summary: 'RangeError thrown', isPriorFailureRerun: isRerun },
              { name: '全量单测 (npm test)', command: 'npm test', ok: true, exitCode: 0, summary: npmOut.trim().slice(0, 200), isPriorFailureRerun: false },
            ],
            failingCases: [],
            reproEvidence: npmOut.trim().slice(0, 300),
          }, null, 2),
          '\`\`\`',
        ].join('\\n');
      }
    }

    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } },
      },
    });
    send({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (id !== undefined) send({ id, result: {} });
});
`;

async function main() {
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'sa-p1p2-data-'));
  const projectDir = await mkdtemp(path.join(tmpdir(), 'sa-p1p2-proj-'));
  const wtBase = await mkdtemp(path.join(tmpdir(), 'sa-p1p2-wt-'));
  const fxDir = await mkdtemp(path.join(tmpdir(), 'sa-p1p2-fx-'));
  const gateDir = path.join(fxDir, 'gates');
  const enqueueGateDir = path.join(fxDir, 'enqueue-gates');
  const framesDir = await mkdtemp(path.join(tmpdir(), 'sa-p1p2-frames-'));
  await mkdir(gateDir, { recursive: true });
  await mkdir(enqueueGateDir, { recursive: true });
  await mkdir(ARTIFACT_DIR, { recursive: true });

  // 1. Initialize real Git repo on main
  execFileSync('git', ['init', '-b', 'main'], { cwd: projectDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Verify User'], { cwd: projectDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'verify@local'], { cwd: projectDir, stdio: 'pipe' });
  await writeFile(path.join(projectDir, 'discount.mjs'), 'export function calcPayable(price, percent) {\n  return price;\n}\n', 'utf8');
  await writeFile(path.join(projectDir, 'test.mjs'), [
    "import assert from 'node:assert/strict';",
    "import { calcPayable } from './discount.mjs';",
    'assert.equal(calcPayable(100, 10), 90);',
    "console.log('DISCOUNT_HAPPY_PATH_PASS');",
  ].join('\n'), 'utf8');
  await writeFile(path.join(projectDir, 'package.json'), JSON.stringify({
    name: 'p1p2-verify-repo',
    type: 'module',
    scripts: { test: 'node test.mjs' },
  }, null, 2), 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: projectDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'Initial skeleton'], { cwd: projectDir, stdio: 'pipe' });

  const fixturePath = path.join(fxDir, 'gated-pair-fixture.mjs');
  const logFile = path.join(fxDir, 'events.jsonl');
  const stateFile = path.join(fxDir, 'state.json');
  await writeFile(fixturePath, GATED_PAIR_FIXTURE_SOURCE, 'utf8');

  await writeFile(path.join(userDataDir, 'providers.json'), JSON.stringify({
    customInstances: [
      {
        id: 'antigravity',
        name: 'Antigravity',
        vendor: 'Google',
        command: process.execPath,
        args: [fixturePath, '--role=executor', `--gate-dir=${gateDir}`, `--state-file=${stateFile}`, `--log-file=${logFile}`],
        defaultMode: 'workspace-write',
        enabled: true,
      },
      {
        id: 'codex',
        name: 'Codex',
        vendor: 'OpenAI',
        command: process.execPath,
        args: [fixturePath, '--role=verifier', `--gate-dir=${gateDir}`, `--state-file=${stateFile}`, `--log-file=${logFile}`],
        defaultMode: 'read-only',
        enabled: true,
      },
      {
        id: 'worker-b',
        name: '并发审计员',
        vendor: 'Custom',
        command: process.execPath,
        args: [fixturePath, '--role=worker-b', `--gate-dir=${gateDir}`, `--state-file=${stateFile}`, `--log-file=${logFile}`],
        defaultMode: 'read-only',
        enabled: true,
      },
    ],
  }, null, 2), 'utf8');

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'cmpl-1', choices: [{ index: 0, message: { role: 'assistant', content: '收到，继续。' }, finish_reason: 'stop' }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const mockUrl = `http://127.0.0.1:${server.address().port}/v1`;

  await writeFile(path.join(userDataDir, 'app-settings.json'), JSON.stringify({
    provider: 'openai-compatible',
    model: 'mock-coord',
    baseUrl: mockUrl,
    apiMode: 'chat',
    encryptedKeys: {},
    lastProjectRoot: projectDir,
    worktreeRootMode: 'custom',
    customWorktreeDir: wtBase,
  }, null, 2), 'utf8');

  const convA = randomUUID();
  const convB = randomUUID();
  const dbPath = path.join(userDataDir, 'super-agent.sqlite');
  const seedStore = new TaskStore(dbPath);
  seedStore.upsertConversation({ id: convA, title: '边界校验修复工作流', projectRoot: projectDir });
  seedStore.addMessage({ conversationId: convA, runId: null, role: 'user', content: '请开启反重力开发 · Codex 独立验收，补齐 calcPayable(price, percent) 边界校验。' });
  seedStore.upsertConversation({ id: convB, title: '排队草稿保护验证会话', projectRoot: projectDir });
  seedStore.addMessage({ conversationId: convB, runId: null, role: 'user', content: '正在审计认证中间件会话缓存。' });
  const reqB = randomUUID();
  seedStore.reserve(reqB, convB, '审计认证中间件会话缓存失效策略', ['worker-b']);
  const [taskB] = seedStore.record(
    '审计认证中间件会话缓存失效策略',
    [{ id: 'tb-sec', agentId: 'worker-b', roleName: '安全审计', kind: 'execute', mode: 'read-only', objective: '审计认证中间件会话缓存 keys 是否包含租户隔离前缀', acceptance: '完成审计', dependsOn: [] }],
    reqB,
    { conversation: convB, projectRoot: projectDir },
  );
  seedStore.db.close();

  const port = await getFreePort();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.SUPER_AGENT_E2E = '1';
  env.SUPER_AGENT_USER_DATA = userDataDir;
  env.SUPER_AGENT_PROJECT_ROOT = projectDir;
  env.SUPER_AGENT_E2E_ENQUEUE_GATE_DIR = enqueueGateDir;

  const child = spawn(electronBin, [`--remote-debugging-port=${port}`, repoRoot], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let cdp = null;

  const captureShot = async outPath => {
    const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(outPath, Buffer.from(res.data, 'base64'));
    return outPath;
  };

  try {
    const target = await waitForPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    const booted = await cdp.eval(`(async () => {
      for (let i = 0; i < 120; i++) {
        if (
          document.readyState === 'complete'
          && typeof window.desktop?.allocate === 'function'
          && document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item')
          && document.querySelector('#threads .thread-entry[data-thread-id="${convB}"] .thread-item')
          && document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]')
        ) {
          return true;
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return false;
    })()`);
    assert.equal(booted, true, 'Electron UI failed to boot cleanly');

    // =========================================================================
    // Part A: P1 Video — Send A (gated delayed enqueue), type B, keep B + caret
    // =========================================================================
    await cdp.eval(`window.desktop.dispatch('${taskB.taskId}')`);
    await waitForFile(path.join(gateDir, 'worker-b-1.started'));

    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convB}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        if (active === '${convB}' && document.getElementById('assign-label')?.textContent?.trim() === '加入队列') return true;
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error('convB did not enter running queue mode');
    })()`);

    let frameIdx = 0;
    const captureFrame = async (repeat = 1) => {
      const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(res.data, 'base64');
      for (let r = 0; r < repeat; r++) {
        frameIdx += 1;
        await writeFile(path.join(framesDir, `frame-${String(frameIdx).padStart(4, '0')}.png`), buf);
      }
    };

    // Frame 1-2: User typed A in composer
    await cdp.eval(`(() => {
      const ta = document.getElementById('draft');
      ta.focus();
      ta.value = '队列消息 A：稍后补齐边界日志';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await new Promise(r => setTimeout(r, 80));
    await captureFrame(2);

    // Click #assign -> enters gated delayed enqueue-1 -> immediately type B + position caret at 4
    await cdp.eval(`document.getElementById('assign').click()`);
    await waitForFile(path.join(enqueueGateDir, 'enqueue-1.started'));
    await new Promise(r => setTimeout(r, 60));
    await captureFrame(1);

    await cdp.eval(`(() => {
      const ta = document.getElementById('draft');
      ta.focus();
      ta.value = '用户继续写的下一条消息 B';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.setSelectionRange(4, 4);
    })()`);
    await new Promise(r => setTimeout(r, 80));
    await captureFrame(2);

    // Release delayed enqueue-1 receipt while B is typed!
    await writeFile(path.join(enqueueGateDir, 'enqueue-1.go'), '1', 'utf8');

    const p1Result = await cdp.eval(`(async () => {
      for (let i = 0; i < 80; i++) {
        const qItems = [...document.querySelectorAll('#queue-list .queue-item')];
        const savedText = document.getElementById('saved')?.textContent || '';
        if (qItems.length === 1 && savedText.includes('已加入队列')) {
          const ta = document.getElementById('draft');
          return {
            queueCount: qItems.length,
            queueText: qItems[0].textContent || '',
            savedText,
            draftVal: ta.value,
            focused: document.activeElement === ta,
            selStart: ta.selectionStart,
            selEnd: ta.selectionEnd,
          };
        }
        await new Promise(r => setTimeout(r, 40));
      }
      return null;
    })()`);
    assert.ok(p1Result, 'P1 enqueue receipt did not appear cleanly');
    assert.equal(p1Result.queueCount, 1);
    assert.match(p1Result.queueText, /队列消息 A：稍后补齐边界日志/);
    assert.match(p1Result.savedText, /已加入队列 · 第 1 条/);
    assert.equal(p1Result.draftVal, '用户继续写的下一条消息 B');
    assert.equal(p1Result.focused, true);
    assert.equal(p1Result.selStart, 4);
    assert.equal(p1Result.selEnd, 4);
    await captureFrame(4);

    const mp4Path = path.join(ARTIFACT_DIR, 'p1-enqueue-preserve-b.mp4');
    execFileSync('/opt/homebrew/bin/ffmpeg', [
      '-y', '-framerate', '3',
      '-i', path.join(framesDir, 'frame-%04d.png'),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      mp4Path,
    ], { stdio: 'pipe' });
    console.log(`✓ Part A (P1): Delayed receipt kept B & caret(4,4) intact; video (${frameIdx} frames): ${mp4Path}`);

    // Finish convB background worker cleanly so focus moves to convA workflow
    await writeFile(path.join(gateDir, 'worker-b-1.go'), 'go', 'utf8');

    // =========================================================================
    // Part B: P2 Codex Re-verification -> Waiting Approval -> Board CTA -> Merge
    // =========================================================================
    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        if (active === '${convA}') break;
        await new Promise(r => setTimeout(r, 40));
      }
      const pill = document.getElementById('composer-agy-codex-pill');
      if (pill.getAttribute('aria-pressed') !== 'true') pill.click();
      const ta = document.getElementById('draft');
      ta.focus();
      ta.value = '修复 calcPayable(price, percent)：price < 0 或 percent > 50 抛出 RangeError 并保持单测通过';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('assign').click();
    })()`);

    await waitForFile(path.join(gateDir, 'executor-1.started'));
    await writeFile(path.join(gateDir, 'executor-1.go'), 'go', 'utf8');
    await waitForFile(path.join(gateDir, 'verifier-1.started'));
    await writeFile(path.join(gateDir, 'verifier-1.go'), 'go', 'utf8');
    await waitForFile(path.join(gateDir, 'executor-2.started'));
    await writeFile(path.join(gateDir, 'executor-2.go'), 'go', 'utf8');
    await waitForFile(path.join(gateDir, 'verifier-2.started'));

    const p2Reverify = await cdp.eval(`(async () => {
      for (let i = 0; i < 150; i++) {
        const summary = document.getElementById('plan-summary')?.textContent?.trim() || '';
        const pill = document.getElementById('run-status-pill')?.textContent?.trim() || '';
        const ctaText = document.querySelector('#exec-cta-slot .exec-cta-btn')?.textContent?.trim() || '';
        const steerBtn = document.getElementById('btn-steer');
        const steerText = steerBtn && !steerBtn.classList.contains('hidden') ? steerBtn.textContent.trim() : '';
        const wfCard = document.querySelector('#delivery-summary-panel .workflow-loop-card');
        const wfGuidanceBtns = document.querySelectorAll('#delivery-summary-panel [data-action="toggle-workflow-guidance"]').length;
        const standaloneDeliveryCards = document.querySelectorAll('#delivery-summary-panel .delivery-card:not(.workflow-loop-card)').length;
        if (
          summary.includes('Codex 正在复验 2 个失败用例')
          && summary.includes('第 2 轮')
          && ctaText === '查看失败用例'
          && steerText === '补充下轮要求'
          && wfCard?.classList.contains('is-compact-running')
        ) {
          const scroller = document.getElementById('timeline-scroll');
          if (scroller) scroller.scrollTop = scroller.scrollHeight;
          return {
            summary,
            pill,
            ctaText,
            steerText,
            wfGuidanceBtns,
            standaloneDeliveryCards,
            compactRunning: wfCard.classList.contains('is-compact-running'),
            stopText: document.getElementById('btn-stop-turn')?.textContent?.trim() || '',
          };
        }
        await new Promise(r => setTimeout(r, 60));
      }
      return null;
    })()`);
    assert.ok(p2Reverify, 'P2 Codex Round 2 re-verification consolidated view did not render');
    assert.match(p2Reverify.summary, /Codex 正在复验 2 个失败用例.*第 2 轮/);
    assert.equal(p2Reverify.pill, '复验中');
    assert.equal(p2Reverify.ctaText, '查看失败用例');
    assert.equal(p2Reverify.steerText, '补充下轮要求');
    assert.equal(p2Reverify.wfGuidanceBtns, 0, 'Duplicate workflow guidance button must be absent during active run');
    assert.equal(p2Reverify.standaloneDeliveryCards, 0, 'Premature delivery cards must be collapsed by default during re-verify');
    assert.equal(p2Reverify.compactRunning, true);
    assert.equal(p2Reverify.stopText, '停止Codex');

    await new Promise(r => setTimeout(r, 120));
    const reverifyShot = await captureShot(path.join(ARTIFACT_DIR, 'p2-codex-reverify.png'));
    console.log('✓ Part B-1 (P2 Reverify): Single progress summary & CTA verified:', p2Reverify, reverifyShot);

    // Click '查看失败用例' CTA -> verify failing cases inspector opens cleanly, then collapse it back
    const ctaInspector = await cdp.eval(`(async () => {
      document.querySelector('#exec-cta-slot .exec-cta-btn').click();
      for (let i = 0; i < 40; i++) {
        const failRound = document.querySelector('#delivery-summary-panel .handoff-round-card');
        if (failRound && failRound.textContent.includes('负数价格校验')) {
          document.querySelector('#delivery-summary-panel [data-action="toggle-handoff-inspector"]').click();
          await new Promise(r => setTimeout(r, 60));
          return { opened: true, collapsedAfter: document.querySelectorAll('#delivery-summary-panel .handoff-round-card').length === 0 };
        }
        await new Promise(r => setTimeout(r, 40));
      }
      return null;
    })()`);
    assert.equal(ctaInspector?.opened, true, '查看失败用例 CTA must expand handoff failures');
    assert.equal(ctaInspector?.collapsedAfter, true);

    // Release Codex Round 2 -> Passed -> Waiting Human Merge Approval
    await writeFile(path.join(gateDir, 'verifier-2.go'), 'go', 'utf8');

    const p2WaitingApproval = await cdp.eval(`(async () => {
      for (let i = 0; i < 150; i++) {
        const summary = document.getElementById('plan-summary')?.textContent?.trim() || '';
        const row = document.querySelector('#exec-approval-rows .exec-approval-row.is-pending');
        const passTag = row?.querySelector('.approval-codex-pass-tag')?.textContent?.trim() || '';
        const stateTag = row?.querySelector('.approval-state-tag')?.textContent?.trim() || '';
        const approveBtn = row?.querySelector('.exec-inline-btn.approve');
        const ctaCount = document.querySelectorAll('#exec-cta-slot .exec-cta-btn').length;
        const standaloneDeliveryCards = document.querySelectorAll('#delivery-summary-panel .delivery-card:not(.workflow-loop-card)').length;
        if (
          summary.includes('Codex 第 2 轮验收已通过')
          && summary.includes('等待人工审批合并到 main')
          && row
          && passTag.includes('Codex 验收通过')
          && stateTag === '等待人工审批合并'
          && approveBtn && !approveBtn.disabled
        ) {
          const scroller = document.getElementById('timeline-scroll');
          if (scroller) scroller.scrollTop = scroller.scrollHeight;
          return {
            summary,
            passTag,
            stateTag,
            rowText: row.textContent || '',
            approveText: approveBtn.textContent.trim(),
            ctaCount,
            standaloneDeliveryCards,
            wfStatusLines: document.querySelectorAll('#delivery-summary-panel .workflow-status-lines').length,
          };
        }
        await new Promise(r => setTimeout(r, 60));
      }
      return null;
    })()`);
    assert.ok(p2WaitingApproval, 'P2 waiting-approval default view did not render');
    assert.match(p2WaitingApproval.passTag, /Codex 验收通过/);
    assert.equal(p2WaitingApproval.stateTag, '等待人工审批合并');
    assert.match(p2WaitingApproval.rowText, /main/);
    assert.equal(p2WaitingApproval.approveText, '批准合并');
    assert.equal(p2WaitingApproval.ctaCount, 0, 'Duplicate #exec-cta-slot approve button must be omitted while inline 批准合并 is visible');
    assert.equal(p2WaitingApproval.standaloneDeliveryCards, 0, 'Premature delivery card must be collapsed while merge approval is pending');
    assert.equal(p2WaitingApproval.wfStatusLines, 0, 'Duplicate workflow status lines must be hidden while merge approval is pending');

    await new Promise(r => setTimeout(r, 120));
    const approvalShot = await captureShot(path.join(ARTIFACT_DIR, 'p2-waiting-approval.png'));
    console.log('✓ Part B-2 (P2 Waiting Approval): Distinct Codex pass + Human merge approval + single CTA verified:', p2WaitingApproval, approvalShot);

    // Task Board CTA jump back into session + Real Git merge commit on main
    const boardJump = await cdp.eval(`(async () => {
      document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]').click();
      for (let i = 0; i < 80; i++) {
        const card = [...document.querySelectorAll('#view-plugin-host .tb-card')].find(c => c.dataset.conversationId === '${convA}');
        if (card?.dataset.column === 'attention') {
          const ctaText = card.querySelector('.tb-card-cta-btn')?.textContent?.trim() || '';
          card.querySelector('.tb-card-cta-btn').click();
          for (let j = 0; j < 60; j++) {
            const approveBtn = document.querySelector('#exec-approval-rows .exec-approval-row.is-pending .exec-inline-btn.approve');
            if (!document.getElementById('view-workspace').classList.contains('hidden') && approveBtn) {
              return { ctaText, jumpedToApprove: true };
            }
            await new Promise(r => setTimeout(r, 50));
          }
        }
        await new Promise(r => setTimeout(r, 60));
      }
      return null;
    })()`);
    assert.equal(boardJump?.ctaText, '审批合并');
    assert.equal(boardJump?.jumpedToApprove, true);

    const afterMerge = await cdp.eval(`(async () => {
      document.querySelector('#exec-approval-rows .exec-inline-btn.approve').click();
      for (let i = 0; i < 120; i++) {
        const badge = document.querySelector('#exec-approval-rows .approval-state-tag')?.textContent || '';
        const directErr = document.getElementById('direct-feedback')?.textContent || '';
        if (directErr.includes('NO_BRANCHES_TO_MERGE')) return { error: directErr };
        if (badge.includes('已批准')) return { badge, merged: true };
        await new Promise(r => setTimeout(r, 80));
      }
      return null;
    })()`);
    assert.ok(afterMerge?.merged, `Real Git merge failed: ${JSON.stringify(afterMerge)}`);

    const gitLogMain = execFileSync('git', ['log', 'main', '-n', '5', '--oneline'], { cwd: projectDir, encoding: 'utf8' });
    const mainTestOut = execFileSync('npm', ['test'], { cwd: projectDir, encoding: 'utf8' });
    assert.match(mainTestOut, /DISCOUNT_TESTS_PASS_R2/, 'Merged Round 2 tests must run and pass on main');
    console.log('✓ Part B-3: Task Board CTA jump + Real Git merge landed cleanly on main:\n' + gitLogMain.trim());

    assert.deepEqual(cdp.exceptions, [], `Unexpected page exceptions: ${cdp.exceptions.join('; ')}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);
    console.log('\nALL P1 & P2 REAL ELECTRON VERIFICATIONS PASSED!');
  } catch (err) {
    try {
      const { readdirSync, readFileSync } = await import('node:fs');
      console.error('GATE FILES:', readdirSync(gateDir));
      if (existsSync(logFile)) console.error('EVENTS LOG:\n' + readFileSync(logFile, 'utf8'));
      const runSummary = await cdp?.eval?.(`(async () => {
        const list = await window.desktop.listRuns?.() || [];
        return list;
      })()`).catch(() => null);
      if (runSummary) console.error('RUNS:', JSON.stringify(runSummary, null, 2));
    } catch {}
    throw err;
  } finally {
    try { await writeFile(path.join(gateDir, 'worker-b-1.go'), 'go', 'utf8'); } catch {}
    for (let i = 1; i <= 4; i++) {
      try { await writeFile(path.join(enqueueGateDir, `enqueue-${i}.go`), '1', 'utf8'); } catch {}
    }
    cdp?.close();
    try { child.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 400));
    try { child.kill('SIGKILL'); } catch {}
    server.close();
    await rm(fxDir, { recursive: true, force: true });
    await rm(wtBase, { recursive: true, force: true });
    await rm(userDataDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
    await rm(framesDir, { recursive: true, force: true });
  }
}

await main();
