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

async function waitForFile(filePath, timeoutMs = 20000) {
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

  if (method === 'session/set_mode' || method === 'session/set_config_option') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/cancel') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    const promptText = String(params?.prompt?.[0]?.text ?? '');
    const cwd = process.cwd();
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
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '会话缓存审计完成，发现 0 处风险。' } },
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
  }
});
`;

async function main() {
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'sa-ux-e2e-data-'));
  const projectDir = await mkdtemp(path.join(tmpdir(), 'sa-ux-e2e-proj-'));
  const wtBase = await mkdtemp(path.join(tmpdir(), 'sa-ux-e2e-wt-'));
  const fxDir = await mkdtemp(path.join(tmpdir(), 'sa-ux-e2e-fx-'));
  const gateDir = path.join(fxDir, 'gates');
  const framesDir = await mkdtemp(path.join(tmpdir(), 'sa-ux-e2e-frames-'));
  await mkdir(gateDir, { recursive: true });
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
    name: 'runtime-ux-verify-repo',
    type: 'module',
    scripts: { test: 'node test.mjs' },
  }, null, 2), 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: projectDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'Initial skeleton'], { cwd: projectDir, stdio: 'pipe' });

  const fixturePath = path.join(fxDir, 'gated-pair-fixture.mjs');
  const logFile = path.join(fxDir, 'events.jsonl');
  const stateFile = path.join(fxDir, 'state.json');
  await writeFile(fixturePath, GATED_PAIR_FIXTURE_SOURCE, 'utf8');

  // 2. Register gated antigravity, codex, and secondary worker-b in providers.json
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

  // Lightweight HTTP mock coordinator server (needed if settings validation checks endpoint)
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

  // Seed Session B with long message history (for scrollTop verification) + active task for Task Board running column,
  // plus Session A (short seed messages so scrollHeight > clientHeight during run)
  const convA = randomUUID();
  const convB = randomUUID();
  const dbPath = path.join(userDataDir, 'super-agent.sqlite');
  const seedStore = new TaskStore(dbPath);
  seedStore.upsertConversation({ id: convA, title: '边界校验修复工作流', projectRoot: projectDir });
  for (let i = 1; i <= 14; i++) {
    seedStore.addMessage({ conversationId: convA, runId: null, role: i % 2 === 1 ? 'user' : 'assistant', content: `历史背景上下文条目 #${i}：检查 calcPayable(price, percent) 的负数价格和超 50% 折扣拦截要求，以及合并后测试保持全绿。` });
  }
  seedStore.upsertConversation({ id: convB, title: '会话级缓存并发审计', projectRoot: projectDir });
  for (let i = 1; i <= 14; i++) {
    seedStore.addMessage({ conversationId: convB, runId: null, role: i % 2 === 1 ? 'user' : 'assistant', content: `会话 B 独立历史记录 #${i}：审计鉴权中间件与内存淘汰策略。` });
  }
  const reqB = randomUUID();
  seedStore.reserve(reqB, convB, '审计认证中间件会话缓存失效策略', ['worker-b']);
  const [taskB] = seedStore.record(
    '审计认证中间件会话缓存失效策略',
    [{ id: 'tb-sec', agentId: 'worker-b', roleName: '安全审计', kind: 'execute', mode: 'read-only', objective: 'grep 检查认证中间件会话缓存 keys 是否包含租户隔离前缀', acceptance: '完成审计', dependsOn: [] }],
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

  const child = spawn(electronBin, [`--remote-debugging-port=${port}`, repoRoot], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let cdp = null;
  let frameTimer = null;

  const captureShot = async outPath => {
    const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(outPath, Buffer.from(res.data, 'base64'));
    return outPath;
  };

  try {
    const target = await waitForPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });

    const booted = await cdp.eval(`(async () => {
      for (let i = 0; i < 120; i++) {
        if (
          document.readyState === 'complete'
          && typeof window.desktop?.allocate === 'function'
          && document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item')
          && document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]')
        ) {
          return true;
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return false;
    })()`);
    assert.equal(booted, true, 'Electron UI failed to boot cleanly');

    // Start Session B background running worker first so it runs cleanly in parallel on Task Board
    await cdp.eval(`window.desktop.dispatch('${taskB.taskId}')`);
    await waitForFile(path.join(gateDir, 'worker-b-1.started'));

    // Also create a blank untouched draft and switch to Session A -> verify blank draft is hidden in sidebar!
    const blankDraftId = await cdp.eval(`(async () => {
      document.getElementById('new').click();
      await new Promise(r => setTimeout(r, 80));
      const createdId = active;
      const aBtn = document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item');
      aBtn.click();
      for (let i = 0; i < 40; i++) {
        if (active === '${convA}') break;
        await new Promise(r => setTimeout(r, 40));
      }
      return createdId;
    })()`);

    const hiddenBlankInSidebar = await cdp.eval(`Boolean(!document.querySelector('#threads .thread-entry[data-thread-id="' + ${JSON.stringify(blankDraftId)} + '"]'))`);
    assert.equal(hiddenBlankInSidebar, true, 'Untouched blank draft must be hidden when switching away');

    // Scroll Session B to top=110 and leave isolated draft text inside Session B
    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convB}"] .thread-item').click();
      for (let i = 0; i < 40; i++) { if (active === '${convB}') break; await new Promise(r => setTimeout(r, 40)); }
      const ta = document.getElementById('draft');
      ta.value = '会话 B 专属待发送草稿';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const scroller = document.getElementById('timeline-scroll');
      scroller.scrollTop = Math.min(110, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
      await new Promise(r => setTimeout(r, 60));
      document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item').click();
      for (let i = 0; i < 40; i++) { if (active === '${convA}') break; await new Promise(r => setTimeout(r, 40)); }
    })()`);

    // 1. Enable agy_codex_accept mode on Session A and start work
    await cdp.eval(`(async () => {
      const pill = document.getElementById('composer-agy-codex-pill');
      if (pill.getAttribute('aria-pressed') !== 'true') pill.click();
      const ta = document.getElementById('draft');
      ta.value = '修复 calcPayable(price, percent)：price < 0 或 percent > 50 抛出 RangeError 并保持单测通过';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('assign').click();
    })()`);

    await waitForFile(path.join(gateDir, 'executor-1.started'));

    // Wait for running composer + unified progress bar in Antigravity Round 1
    const r1Ui = await cdp.eval(`(async () => {
      for (let i = 0; i < 120; i++) {
        const assignLbl = document.getElementById('assign-label')?.textContent?.trim();
        const steerBtn = document.getElementById('btn-steer');
        const stopBtn = document.getElementById('btn-stop-turn');
        const summary = document.getElementById('plan-summary')?.textContent?.trim() || '';
        const steerBar = document.getElementById('steer-status-bar');
        const planMsgs = [...document.querySelectorAll('.assistant-turn')].filter(n => n.textContent.includes('拆解为'));
        if (
          assignLbl === '加入队列'
          && steerBtn && !steerBtn.classList.contains('hidden') && steerBtn.textContent.trim() === '下一检查点引导'
          && stopBtn && !stopBtn.classList.contains('hidden') && !stopBtn.closest('.composer-actions')
          && summary.includes('反重力')
        ) {
          return {
            assignLbl,
            steerText: steerBtn.textContent.trim(),
            stopText: stopBtn.textContent.trim(),
            stopInSummary: Boolean(stopBtn.closest('#exec-summary-bar')),
            summary,
            hasDuplicatedNoise: summary.includes('1 个任务 · 1 个运行中') || planMsgs.length > 0,
            initialSteerBarText: steerBar && !steerBar.classList.contains('hidden') ? steerBar.textContent : '',
          };
        }
        await new Promise(r => setTimeout(r, 60));
      }
      return null;
    })()`);
    assert.ok(r1Ui, 'Round 1 running composer / progress bar did not appear');
    assert.equal(r1Ui.stopInSummary, true, 'Stop button must live inside #exec-summary-bar');
    assert.equal(r1Ui.steerText, '下一检查点引导');
    assert.match(r1Ui.stopText, /^停止反重力/);
    assert.equal(r1Ui.hasDuplicatedNoise, false, 'Must not repeat 1 个任务 · 1 个运行中 or 拆解为 1 个子任务');
    console.log('✓ Step 1: Running composer & unified progress bar verified:', r1Ui);

    // 2. Enqueue 2 ordinary messages + verify failed enqueue preserves draft + explicit steer ("待投递")
    const queueAndSteer = await cdp.eval(`(async () => {
      const waitFor = async (fn, tries = 100) => {
        for (let i = 0; i < tries; i++) {
          const v = await fn();
          if (v) return v;
          await new Promise(r => setTimeout(r, 50));
        }
        return null;
      };
      const ta = document.getElementById('draft');

      // Enqueue #1 via button
      ta.value = '补接口文档';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('assign').click();
      const saved1 = await waitFor(() => {
        const t = document.getElementById('saved')?.textContent || '';
        return t.includes('第 1 条') ? t : null;
      });

      // Enqueue #2 via Cmd+Enter
      ta.value = '补边界单测';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      const saved2 = await waitFor(() => {
        const t = document.getElementById('saved')?.textContent || '';
        return t.includes('第 2 条') ? t : null;
      });
      await waitFor(() => document.querySelectorAll('#queue-list .queue-item').length === 2);

      // Verify failed enqueue (>16000 chars -> real backend rejection) preserves draft!
      const tooLong = '待保留草稿_' + 'x'.repeat(16020);
      ta.value = tooLong;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('assign').click();
      await waitFor(() => (document.getElementById('feedback-bar')?.textContent || document.getElementById('direct-feedback')?.textContent || '').includes('加入队列失败'));
      const draftPreservedOnFail = ta.value === tooLong;

      // Submit explicit checkpoint steer while Antigravity is busy
      ta.value = '先确认负数价格校验';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-steer').click();
      const steerStatus = await waitFor(() => {
        const bar = document.getElementById('steer-status-bar');
        const t = bar?.textContent || '';
        return bar && !bar.classList.contains('hidden') && t.includes('待投递') ? t : null;
      });

      const subText = document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-sub')?.textContent || '';
      const queueReasonHiddenWhileBusy = document.getElementById('queue-pause-reason')?.classList.contains('hidden');
      return { saved1, saved2, draftPreservedOnFail, steerStatus, subText, queueReasonHiddenWhileBusy };
    })()`);
    assert.match(queueAndSteer.saved1 || '', /已加入队列 · 第 1 条/);
    assert.match(queueAndSteer.saved2 || '', /已加入队列 · 第 2 条/);
    assert.equal(queueAndSteer.draftPreservedOnFail, true, 'Failed enqueue must preserve user draft');
    assert.match(queueAndSteer.steerStatus || '', /待投递.*反重力.*先确认负数价格校验/);
    assert.match(queueAndSteer.subText, /反重力开发中 · 2 条排队/);
    assert.equal(queueAndSteer.queueReasonHiddenWhileBusy, true, 'Queue panel must not repeat non-paused hint');
    console.log('✓ Step 2: Queueing, draft preservation on failure & honest steer verified:', queueAndSteer);

    await captureShot(path.join(ARTIFACT_DIR, 'runtime-ux-1-composer.png'));
    console.log('✓ Saved screenshot runtime-ux-1-composer.png');

    // 3. Mid-typing handoff protection + timed frame capture into MP4 video!
    await cdp.eval(`(async () => {
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const scroller = document.getElementById('timeline-scroll');
      scroller.scrollTop = Math.min(180, Math.max(40, scroller.scrollHeight - scroller.clientHeight));
      await new Promise(r => requestAnimationFrame(r));
      const ta = document.getElementById('draft');
      ta.focus();
      ta.value = '仅发给反重力的实现细节提示';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.setSelectionRange(4, 4);
    })()`);

    const aScrollBeforeSwitch = await cdp.eval(`Math.round(document.getElementById('timeline-scroll').scrollTop)`);

    // Start frame capture loop for short MP4 showing handoff -> target changed -> session switching
    let frameIdx = 0;
    let capturing = false;
    const takeFrame = async () => {
      if (capturing) return;
      capturing = true;
      try {
        const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
        frameIdx += 1;
        await writeFile(path.join(framesDir, `frame-${String(frameIdx).padStart(4, '0')}.png`), Buffer.from(res.data, 'base64'));
      } catch {} finally {
        capturing = false;
      }
    };
    await takeFrame();
    frameTimer = setInterval(() => { void takeFrame(); }, 250);

    // Release Antigravity Round 1 -> wait until Codex Round 1 is active (`verifier-1.started`)
    await writeFile(path.join(gateDir, 'executor-1.go'), 'go', 'utf8');
    await waitForFile(path.join(gateDir, 'verifier-1.started'));

    const midTypingHandoff = await cdp.eval(`(async () => {
      for (let i = 0; i < 120; i++) {
        const statusBar = document.getElementById('steer-status-bar')?.textContent || '';
        const summary = document.getElementById('plan-summary')?.textContent || '';
        if (summary.includes('Codex') && statusBar.includes('目标已变化')) {
          const draftBeforeClick = document.getElementById('draft').value;
          document.getElementById('btn-steer').click();
          for (let j = 0; j < 40; j++) {
            const bar = document.getElementById('steer-conflict-bar');
            if (bar && !bar.classList.contains('hidden') && bar.textContent.includes('目标已变化')) {
              return {
                summary,
                statusBar,
                draftBeforeClick,
                draftAfterClick: document.getElementById('draft').value,
                conflictText: bar.textContent,
              };
            }
            await new Promise(r => setTimeout(r, 40));
          }
        }
        await new Promise(r => setTimeout(r, 60));
      }
      return null;
    })()`);
    assert.ok(midTypingHandoff, 'Mid-typing handoff target protection failed');
    assert.equal(midTypingHandoff.draftBeforeClick, '仅发给反重力的实现细节提示');
    assert.equal(midTypingHandoff.draftAfterClick, '仅发给反重力的实现细节提示', 'Stale click must preserve draft');
    assert.match(midTypingHandoff.conflictText, /目标已变化/);
    console.log('✓ Step 3: Mid-typing handoff preserved draft & blocked stale steer:', midTypingHandoff);

    // Switch A -> B -> A while capturing frames and verifying isolation & scroll/caret restoration
    await new Promise(r => setTimeout(r, 350));
    const switchIsolation = await cdp.eval(`(async () => {
      const waitFor = async (fn, tries = 80) => {
        for (let i = 0; i < tries; i++) {
          const v = await fn();
          if (v) return v;
          await new Promise(r => setTimeout(r, 50));
        }
        return null;
      };
      document.querySelector('#threads .thread-entry[data-thread-id="${convB}"] .thread-item').click();
      await waitFor(() => active === '${convB}' && document.getElementById('draft').value === '会话 B 专属待发送草稿');
      const bState = {
        draft: document.getElementById('draft').value,
        queueHidden: document.getElementById('queue-panel').classList.contains('hidden'),
        conflictHidden: document.getElementById('steer-conflict-bar').classList.contains('hidden'),
      };
      await new Promise(r => setTimeout(r, 350));

      document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item').click();
      await waitFor(() => active === '${convA}' && document.getElementById('draft').value === '仅发给反重力的实现细节提示');
      await new Promise(r => setTimeout(r, 250));
      const ta = document.getElementById('draft');
      return {
        bState,
        aRestoredDraft: ta.value,
        aFocused: document.activeElement === ta,
        aCaret: ta.selectionStart,
        aRestoredScroll: Math.round(document.getElementById('timeline-scroll').scrollTop),
        aQueueLen: document.querySelectorAll('#queue-list .queue-item').length,
      };
    })()`);

    clearInterval(frameTimer);
    frameTimer = null;
    await takeFrame();

    assert.equal(switchIsolation.bState.draft, '会话 B 专属待发送草稿');
    assert.equal(switchIsolation.bState.queueHidden, true, 'Session A queue must not leak to Session B');
    assert.equal(switchIsolation.bState.conflictHidden, true, 'Session A conflict must not leak to Session B');
    assert.equal(switchIsolation.aRestoredDraft, '仅发给反重力的实现细节提示');
    assert.equal(switchIsolation.aFocused, true, 'Focus must restore to Session A composer');
    assert.equal(switchIsolation.aCaret, 4, 'Caret position must restore accurately');
    assert.ok(Math.abs(switchIsolation.aRestoredScroll - aScrollBeforeSwitch) <= 8, `Expected Session A scroll ~${aScrollBeforeSwitch}, got ${switchIsolation.aRestoredScroll}`);
    assert.equal(switchIsolation.aQueueLen, 2, 'Session A queue must stay intact across switch');
    console.log('✓ Step 4: Session A/B isolation & scroll/caret restoration verified:', switchIsolation);

    // Encode MP4 video with ffmpeg
    const mp4Path = path.join(ARTIFACT_DIR, 'runtime-ux-handoff-switch.mp4');
    execFileSync('/opt/homebrew/bin/ffmpeg', [
      '-y', '-framerate', '4',
      '-i', path.join(framesDir, 'frame-%04d.png'),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      mp4Path,
    ], { stdio: 'pipe' });
    console.log(`✓ Generated video (${frameIdx} frames): ${mp4Path}`);

    // Clean draft & dismiss conflict, scroll back down to live progress, release Codex R1 & Antigravity R2, hold Codex R2
    await cdp.eval(`(() => {
      document.querySelector('#steer-conflict-bar [data-steer-conflict-action="keep-draft"]')?.click();
      const ta = document.getElementById('draft');
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const scroller = document.getElementById('timeline-scroll');
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    })()`);

    await writeFile(path.join(gateDir, 'verifier-1.go'), 'go', 'utf8');
    await waitForFile(path.join(gateDir, 'executor-2.started'));
    await writeFile(path.join(gateDir, 'executor-2.go'), 'go', 'utf8');
    await waitForFile(path.join(gateDir, 'verifier-2.started'));

    // 4. Verify Codex Round 2 verifying state & capture runtime-ux-2-codex-verifying.png
    const codexR2Ui = await cdp.eval(`(async () => {
      for (let i = 0; i < 120; i++) {
        const summary = document.getElementById('plan-summary')?.textContent?.trim() || '';
        const stopText = document.getElementById('btn-stop-turn')?.textContent?.trim() || '';
        const steerStatus = document.getElementById('steer-status-bar')?.textContent || '';
        const subText = document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-sub')?.textContent || '';
        if (summary.includes('正在复验 2 个失败用例') && summary.includes('第 2 轮') && subText.includes('Codex 复验中')) {
          return { summary, stopText, steerStatus, subText };
        }
        await new Promise(r => setTimeout(r, 60));
      }
      return null;
    })()`);
    assert.ok(codexR2Ui, 'Codex Round 2 priority re-verification UI did not appear');
    assert.equal(codexR2Ui.stopText, '停止Codex');
    assert.match(codexR2Ui.steerStatus, /发给 Codex · 第 2 轮(?:复验|验收)/);
    console.log('✓ Step 5: Codex Round 2 priority verification verified:', codexR2Ui);

    await cdp.eval(`(() => {
      const scroller = document.getElementById('timeline-scroll');
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    })()`);
    await new Promise(r => setTimeout(r, 80));
    await captureShot(path.join(ARTIFACT_DIR, 'runtime-ux-2-codex-verifying.png'));
    console.log('✓ Saved screenshot runtime-ux-2-codex-verifying.png');

    // 5. Release Codex R2 -> passes -> Git merge approval appears with green Codex evidence & single CTA -> open Task Board
    await writeFile(path.join(gateDir, 'verifier-2.go'), 'go', 'utf8');

    const mergeApprovalUi = await cdp.eval(`(async () => {
      for (let i = 0; i < 150; i++) {
        const row = document.querySelector('#exec-approval-rows .exec-approval-row.is-pending');
        const btn = row?.querySelector('.exec-inline-btn.approve');
        const evTexts = row ? [...row.querySelectorAll('.approval-ev-pill')].map(n => n.textContent) : [];
        const ctaText = document.querySelector('#exec-cta-slot .exec-cta-btn')?.textContent?.trim() || '';
        const approveText = btn?.textContent?.trim() || '';
        const sectionsHidden = document.getElementById('approvals-section')?.classList.contains('hidden');
        if (row && btn && !btn.disabled && evTexts.some(t => t.includes('通过'))) {
          return {
            summary: document.getElementById('plan-summary')?.textContent || '',
            ctaText,
            approveText,
            evTexts,
            sectionsHidden,
            pendingCountVisible: document.querySelectorAll('#exec-approval-rows .exec-inline-btn.approve').length,
          };
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return null;
    })()`);
    assert.ok(mergeApprovalUi, 'Git merge approval with Codex evidence did not appear');
    assert.equal(mergeApprovalUi.sectionsHidden, true, 'Duplicate #approvals-section must remain hidden');
    assert.equal(mergeApprovalUi.pendingCountVisible, 1, 'Strictly ONE primary approve action');
    assert.equal(mergeApprovalUi.ctaText, '', 'Summary bar must omit duplicate approve CTA when inline row is visible');
    assert.equal(mergeApprovalUi.approveText, '批准合并');
    console.log('✓ Step 6: Codex Pass + Git Merge Approval + single primary CTA verified:', mergeApprovalUi);

    // Switch to Task Board while Session B is running & Session A waits for merge approval
    const boardUi = await cdp.eval(`(async () => {
      document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]').click();
      for (let i = 0; i < 100; i++) {
        const cards = [...document.querySelectorAll('#view-plugin-host .tb-card')];
        const cardA = cards.find(c => c.dataset.conversationId === '${convA}');
        const cardB = cards.find(c => c.dataset.conversationId === '${convB}');
        if (cardA?.dataset.column === 'attention' && cardB?.dataset.column === 'running') {
          const badgeB = cardB.querySelector('.tb-badge');
          const actionLblB = cardB.querySelector('.tb-meta-lbl:last-of-type');
          const ctaA = cardA.querySelector('.tb-card-cta-btn');
          return {
            aCol: cardA.dataset.column,
            aCta: ctaA?.textContent?.trim() || '',
            aBadge: cardA.querySelector('.tb-badge')?.textContent?.trim() || '',
            bCol: cardB.dataset.column,
            bBadgeHidden: badgeB?.classList.contains('hidden'),
            bText: cardB.textContent,
          };
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return null;
    })()`);
    assert.ok(boardUi, 'Task Board did not render running B and attention A cards');
    assert.equal(boardUi.aCta, '审批合并');
    assert.equal(boardUi.bBadgeHidden, true, 'Running column must not show duplicate 执行中 badge');
    assert.ok(!boardUi.bText.includes('正在执行任务'), 'Running card must not show generic 正在执行任务 filler');
    console.log('✓ Step 7: Task Board running + attention cards verified:', boardUi);

    await captureShot(path.join(ARTIFACT_DIR, 'runtime-ux-3-board-attention.png'));
    console.log('✓ Saved screenshot runtime-ux-3-board-attention.png');

    // Click Task Board CTA -> verify direct jump back to Session A pending approval row
    const jumpBack = await cdp.eval(`(async () => {
      const cardA = [...document.querySelectorAll('#view-plugin-host .tb-card')].find(c => c.dataset.conversationId === '${convA}');
      cardA.querySelector('.tb-card-cta-btn').click();
      for (let i = 0; i < 80; i++) {
        const row = document.querySelector('#exec-approval-rows .exec-approval-row.is-pending');
        if (active === '${convA}' && !document.getElementById('view-workspace').classList.contains('hidden') && row) {
          return { activeConv: active, hasApprovalRow: true };
        }
        await new Promise(r => setTimeout(r, 50));
      }
      return null;
    })()`);
    assert.ok(jumpBack?.hasApprovalRow, 'Clicking Task Board CTA must jump to Session A approval row');

    // 6. Verify narrow viewport layout (920x680 and 760x640) on both Session A (approval) & Session B (busy composer)
    for (const vp of [{ width: 920, height: 680 }, { width: 760, height: 640 }]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false });
      const checkA = await cdp.eval(`(async () => {
        document.querySelector('#threads .thread-entry[data-thread-id="${convA}"] .thread-item').click();
        await new Promise(r => setTimeout(r, 120));
        const appBtn = document.querySelector('#exec-approval-rows .exec-inline-btn.approve')?.getBoundingClientRect();
        const assignRect = document.getElementById('assign')?.getBoundingClientRect();
        return {
          innerW: window.innerWidth,
          scrollW: document.documentElement.scrollWidth,
          appRight: appBtn ? Math.round(appBtn.right) : 0,
          assignRight: assignRect ? Math.round(assignRect.right) : 0,
        };
      })()`);
      assert.ok(checkA.scrollW <= checkA.innerW + 2, `Horizontal overflow at ${vp.width}x${vp.height}: scrollW=${checkA.scrollW} innerW=${checkA.innerW}`);
      assert.ok(checkA.appRight > 0 && checkA.appRight <= checkA.innerW + 2, `Approve btn clipped at ${vp.width}`);
      assert.ok(checkA.assignRight > 0 && checkA.assignRight <= checkA.innerW + 2, `Send btn clipped at ${vp.width}`);
    }
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
    console.log('✓ Step 8: Narrow window responsiveness (920x680 & 760x640) verified');

    // 7. Execute REAL Git merge in Electron UI & verify commit lands on main + npm test passes on main!
    const afterMerge = await cdp.eval(`(async () => {
      document.querySelector('#exec-approval-rows .exec-inline-btn.approve').click();
      for (let i = 0; i < 120; i++) {
        const badge = document.querySelector('#exec-approval-rows .approval-state-tag')?.textContent || '';
        const fb = document.getElementById('feedback-bar')?.textContent || '';
        if (fb.includes('NO_BRANCHES_TO_MERGE')) return { error: fb };
        if (badge.includes('已批准')) return { badge, merged: true };
        await new Promise(r => setTimeout(r, 80));
      }
      return null;
    })()`);
    assert.ok(afterMerge?.merged, `Real Git merge failed: ${JSON.stringify(afterMerge)}`);

    const gitLogMain = execFileSync('git', ['log', 'main', '-n', '5', '--oneline'], { cwd: projectDir, encoding: 'utf8' });
    const mainTestOut = execFileSync('npm', ['test'], { cwd: projectDir, encoding: 'utf8' });
    assert.match(mainTestOut, /DISCOUNT_TESTS_PASS_R2/, 'Merged Round 2 tests must run and pass on main');
    console.log('✓ Step 9: Real Git merge landed cleanly on main (zero NO_BRANCHES_TO_MERGE):\n' + gitLogMain.trim());

    assert.deepEqual(cdp.exceptions, [], `Unexpected page exceptions: ${cdp.exceptions.join('; ')}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);

    console.log('\nALL REAL ELECTRON RUNTIME UX VERIFICATIONS PASSED!');
  } finally {
    if (frameTimer) clearInterval(frameTimer);
    try { await writeFile(path.join(gateDir, 'worker-b-1.go'), 'go', 'utf8'); } catch {}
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
