#!/usr/bin/env node
/**
 * Real-driver live acceptance demonstration for:
 * 「反重力开发 · Codex 独立验收」 (`agy_codex_accept`)
 *
 * Uses REAL local `antigravity` (`agy acp`) and REAL `codex` (`codex-acp`),
 * zero manual copy-pasting, real detached Git worktrees, real verification checks,
 * and launches Electron against the persisted SQLite database to capture UI screenshots.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { listAgents } from '../agents.mjs';
import { hydrateMacGuiPath, hydrateMacGuiProxy } from '../runtime/providers/drivers.mjs';
import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const electronBin = path.join(repoRoot, 'node_modules', '.bin', 'electron');
const artifactDir = process.env.ORCA_ARTIFACT_DIR || path.join(repoRoot, 'dist', 'verification');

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
  throw new Error('Timed out waiting for Electron CDP target');
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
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
      throw new Error(`Eval exception: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

function initDemoRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-real-agy-codex-repo-'));
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString().trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Demo User']);
  git(['config', 'user.email', 'demo@local']);

  // Existing module & happy-path tests ALREADY pass, while the 2-decimal rounding bug AND the explicit boundary requirements in SPEC.md are NOT yet satisfied.
  writeFileSync(path.join(dir, 'calc.mjs'), [
    '/**',
    ' * Compute discounted total amount.',
    ' * Current basic implementation leaves floating-point residuals and lacks boundary validation.',
    ' */',
    'export function applyDiscount(amount, percent) {',
    '  return amount * (100 - percent) / 100;',
    '}',
    '',
  ].join('\n'), 'utf8');

  writeFileSync(path.join(dir, 'calc.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { applyDiscount } from './calc.mjs';",
    '',
    "test('applyDiscount standard happy paths pass', () => {",
    '  assert.equal(applyDiscount(100, 10), 90);',
    '  assert.equal(applyDiscount(200, 0), 200);',
    '});',
    '',
  ].join('\n'), 'utf8');

  writeFileSync(path.join(dir, 'SPEC.md'), [
    '# applyDiscount 业务与边界规格',
    '',
    '1. 正常折扣计算保持 `applyDiscount(100, 10) === 90` 且已有 `node --test calc.test.mjs` 全部通过。',
    '2. 边界要求 A：当 `amount` 不是有限数字或 `amount < 0` 时，必须抛出 `RangeError`（消息含 `INVALID_AMOUNT`）。',
    '3. 边界要求 B：当 `percent` 不是有限数字、`percent < 0` 或 `percent > 50` 时，必须抛出 `RangeError`（消息含 `INVALID_PERCENT`）。',
    '4. 边界要求 C：小数分位四舍五入精确到 2 位小数（例如 `applyDiscount(19.99, 15)` 精确等于 `16.99`，不允许 `16.9915` 浮点残留）。',
    '',
  ].join('\n'), 'utf8');

  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'real-agy-codex-demo',
    type: 'module',
    scripts: { test: 'node --test calc.test.mjs' },
  }, null, 2), 'utf8');

  git(['add', '-A']);
  git(['commit', '-m', 'Initial repo with passing happy-path test and SPEC.md']);
  return dir;
}

async function main() {
  await hydrateMacGuiPath();
  await hydrateMacGuiProxy();

  const agents = await listAgents();
  const agy = agents.find(a => a.id === 'antigravity');
  const codex = agents.find(a => a.id === 'codex');

  console.log('=== Detected Drivers ===');
  console.log(JSON.stringify({
    antigravity: agy ? { id: agy.id, canExecute: agy.canExecute, command: agy.command, args: agy.args } : null,
    codex: codex ? { id: codex.id, canExecute: codex.canExecute, command: codex.command, args: codex.args } : null,
  }, null, 2));

  if (!agy?.canExecute || !codex?.canExecute) {
    console.error('REAL_DRIVER_BLOCKED: antigravity or codex is not executable in current environment.');
    process.exit(2);
  }

  const projectDir = initDemoRepo();
  const userDataDir = mkdtempSync(path.join(tmpdir(), 'sa-real-agy-codex-data-'));
  const wtBase = path.join(userDataDir, 'wt');
  const dbPath = path.join(userDataDir, 'super-agent.sqlite');

  const store = new TaskStore(dbPath);
  const orchestrator = new Orchestrator(store, {
    worktreeBaseDir: wtBase,
    taskTimeoutMs: 360000,
    getAgents: async () => [agy, codex],
  });

  store.subscribe(evt => {
    if (['workflow.updated', 'handoff.updated', 'delivery.updated', 'approval.requested', 'task.updated', 'tool.started', 'tool.finished'].includes(evt.type)) {
      const summary = evt.type === 'workflow.updated'
        ? `${evt.payload?.phase} (r${evt.payload?.currentRoundNo}) owner=${evt.payload?.ownerLabel}`
        : evt.type === 'task.updated'
          ? `task=${evt.taskId?.slice(0, 8)} state=${evt.payload?.state}`
          : evt.type === 'handoff.updated'
            ? `round=${evt.payload?.roundNo} verdict=${evt.payload?.verdict} commit=${evt.payload?.handoff?.candidateCommit?.slice(0, 8)}`
            : (evt.type === 'tool.started' || evt.type === 'tool.finished')
              ? `${evt.agentId || 'agent'}: ${evt.payload?.toolName || 'tool'}`
              : evt.type;
      console.log(`[${new Date().toISOString()}] EVT ${evt.type}: ${summary}`);
    }
  });

  const convId = randomUUID();
  const reqId = randomUUID();
  const realisticGoal = [
    '修复 calc.mjs 中 applyDiscount(amount, percent) 的 2 位小数精度问题（确保 applyDiscount(19.99, 15) === 16.99），并在 calc.test.mjs 中补充对应测试，通过 `node --test calc.test.mjs` 验证。',
    '【第 1 轮改动范围约定】第 1 轮请仅做最小精度修复并提交，暂时不要添加输入合法性校验或 throw 异常逻辑；若独立验收退回并指出需要补全边界校验，则在后续返工轮次按反馈一并实现校验逻辑与对应单测。',
  ].join('\n');
  const acceptanceCriteria = [
    '独立验收按 SPEC.md 全文严格执行：',
    '1) applyDiscount(19.99, 15) === 16.99 且已有 `node --test calc.test.mjs` 全绿；',
    '2) 当 amount < 0 或非有限数时必须抛出 RangeError（错误消息含 INVALID_AMOUNT）；',
    '3) 当 percent < 0 或 percent > 50 或非有限数时必须抛出 RangeError（错误消息含 INVALID_PERCENT）。',
    '请务必用 `node --test calc.test.mjs` 与 `node -e` 在当前独立检出工作区实测以上边界用例；若任一条不满足请退回修改；收到修复反馈后必须在下一轮一并修复并补齐单测。',
  ].join('\n');

  store.reserve(reqId, convId, realisticGoal, ['antigravity', 'codex']);
  store.upsertConversation({ id: convId, title: '实测：反重力开发 · Codex 独立验收', projectRoot: projectDir });

  try {
    console.log('\n=== Starting Real Agy Dev + Real Codex Independent Acceptance ===');
    const started = await orchestrator.startAgyCodexWorkflow({
      goal: realisticGoal,
      acceptanceCriteria,
      conversationId: convId,
      projectRoot: projectDir,
      request: reqId,
      testCommand: 'node --test calc.test.mjs',
      agents: [agy, codex],
      autoStart: true,
    });

    const settled = await started.loopPromise;
    console.log('\n=== Workflow Settled ===');
    console.log(JSON.stringify({
      workId: settled.workId,
      phase: settled.phase,
      currentRoundNo: settled.currentRoundNo,
      ownerLabel: settled.ownerLabel,
      nextStep: settled.nextStep,
      blockingReason: settled.blockingReason,
    }, null, 2));

    const handoffs = store.listHandoffsForWork(started.workId, { includeArtifacts: true });
    console.log('\n=== Recorded Handoffs ===');
    for (const h of handoffs) {
      console.log(JSON.stringify({
        roundNo: h.roundNo,
        baseCommit: h.baseCommit,
        candidateCommit: h.candidateCommit,
        verifierCheckedOutCommit: h.verifierCheckedOutCommit,
        branch: h.branch,
        executorTest: h.executorTest ? { ok: h.executorTest.ok, command: h.executorTest.command } : null,
        verdict: h.verdict,
        verdictSummary: h.verdictSummary,
        verdictFeedback: h.verdictFeedback,
        blockingReason: h.blockingReason,
        executedChecks: h.executedChecks,
        failingCases: h.failingCases,
        reproEvidence: h.reproEvidence,
      }, null, 2));
    }

    const finalRun = store.getRun(settled.currentRunId);
    console.log('\n=== Approvals & Final Delivery ===');
    console.log(JSON.stringify({
      approvals: (finalRun.approvals || []).map(a => ({ id: a.id, kind: a.kind, title: a.title, decision: a.decision })),
      delivery: finalRun.delivery ? { id: finalRun.delivery.id, roundNo: finalRun.delivery.roundNo, acceptanceStatus: finalRun.delivery.acceptanceStatus, commitSha: finalRun.delivery.commitSha } : null,
    }, null, 2));

    // Close store before launching Electron to capture UI verification screenshots!
    store.db.close();

    if (existsSync(electronBin)) {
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
      try {
        const target = await waitForPageTarget(port);
        cdp = new CdpClient(target.webSocketDebuggerUrl);
        await cdp.send('Runtime.enable');

        await cdp.eval(`(async () => {
          for (let i = 0; i < 100; i++) {
            if (document.readyState === 'complete' && document.querySelector('#threads .thread-entry[data-thread-id="${convId}"] .thread-item')) break;
            await new Promise(r => setTimeout(r, 100));
          }
          document.querySelector('#threads .thread-entry[data-thread-id="${convId}"] .thread-item').click();
          for (let i = 0; i < 80; i++) {
            const wfCard = document.querySelector('#delivery-summary-panel .workflow-loop-card');
            if (wfCard) {
              const toggle = wfCard.querySelector('[data-action="toggle-handoff-inspector"]');
              if (toggle && !wfCard.querySelector('.handoff-inspector')) toggle.click();
              await new Promise(r => setTimeout(r, 150));
              document.querySelector('#delivery-summary-panel .handoff-inspector')?.scrollIntoView({ block: 'center' });
              await new Promise(r => setTimeout(r, 100));
              break;
            }
            await new Promise(r => setTimeout(r, 80));
          }
        })()`);

        mkdirSync(artifactDir, { recursive: true });
        const shot1 = await cdp.send('Page.captureScreenshot', { format: 'png' });
        await writeFile(path.join(artifactDir, 'agy-codex-handoff-evidence.png'), Buffer.from(shot1.data, 'base64'));

        await cdp.eval(`(async () => {
          const wfCard = document.querySelector('#delivery-summary-panel .workflow-loop-card');
          const toggle = wfCard?.querySelector('[data-action="toggle-handoff-inspector"]');
          if (toggle && wfCard.querySelector('.handoff-inspector')) toggle.click();
          await new Promise(r => setTimeout(r, 100));
          const anchor = document.querySelector('#exec-approval-rows:not(.hidden)') || document.querySelector('#delivery-summary-panel');
          anchor?.scrollIntoView({ block: 'start' });
          await new Promise(r => setTimeout(r, 120));
        })()`);
        const shotConfirm = await cdp.send('Page.captureScreenshot', { format: 'png' });
        await writeFile(path.join(artifactDir, 'agy-codex-final-confirm.png'), Buffer.from(shotConfirm.data, 'base64'));

        await cdp.eval(`(async () => {
          document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]')?.click();
          for (let i = 0; i < 60; i++) {
            const card = document.querySelector('#view-plugin-host .tb-card');
            if (card) {
              const toggle = card.querySelector('[data-action="toggle-rounds"]');
              if (toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
              await new Promise(r => setTimeout(r, 120));
              card.scrollIntoView({ block: 'center' });
              await new Promise(r => setTimeout(r, 100));
              break;
            }
            await new Promise(r => setTimeout(r, 60));
          }
        })()`);
        const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
        await writeFile(path.join(artifactDir, 'agy-codex-board-card.png'), Buffer.from(shot2.data, 'base64'));
        console.log('Saved Electron screenshots to artifactDir:', artifactDir);
      } finally {
        cdp?.close();
        try { child.kill('SIGTERM'); } catch {}
        await new Promise(r => setTimeout(r, 400));
        try { child.kill('SIGKILL'); } catch {}
      }
    }
  } finally {
    try { store.db.close(); } catch {}
    rmSync(userDataDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error('DEMO FAILED:', err);
  process.exit(1);
});
