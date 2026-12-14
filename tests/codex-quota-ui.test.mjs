import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  buildElectronTestEnv,
  CdpClient,
  getFreePort,
  removeTempDir,
  resolveTestTempRoot,
  spawnElectron,
  stopElectronChild,
  waitForPageTarget,
} from './electron-test-helpers.mjs';
import { TaskStore } from '../runtime/task-store.mjs';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APPSERVER_FIXTURE = path.join(APP_ROOT, 'tests', 'fixtures', 'codex-quota-ui-appserver-fixture.mjs');

function resolveScreenshotDir() {
  const raw = String(process.env.SAVE_U74_SCREENSHOTS || '').trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'false') return null;
  if (raw === '1' || raw.toLowerCase() === 'true') {
    return path.join(APP_ROOT, 'evidence', 'u74-ui-screenshots');
  }
  return path.isAbsolute(raw) ? raw : path.resolve(APP_ROOT, raw);
}

async function loadSidebarModelSandbox() {
  const src = await readFile(path.join(APP_ROOT, 'ui/sidebar-model.js'), 'utf8');
  const ctx = { globalThis: {} };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  return ctx.SuperAgentSidebar;
}

async function waitForEval(cdp, expr, { timeoutMs = 25_000, intervalMs = 80, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await cdp.eval(expr);
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

// ============================================================================
// 1. Static & Unit Contract Tests (Zero unsafe DOM, zero production bypass, honest copy)
// ============================================================================

test('U7.4 UI static & unit contract: safe DOM, no desktop.mjs orphan cancel bypass, deduplicated main header CSS, honest copy, and waitId preservation', async () => {
  const [sidebarJs, threadJs, ctrlJs, styleCss, desktopJs, preloadJs] = await Promise.all([
    readFile(path.join(APP_ROOT, 'ui/sidebar-model.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/agent-thread.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/agent-thread-controls.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/style.css'), 'utf8'),
    readFile(path.join(APP_ROOT, 'desktop.mjs'), 'utf8'),
    readFile(path.join(APP_ROOT, 'preload.cjs'), 'utf8'),
  ]);

  // Zero unsafe HTML sinks
  for (const [name, src] of [
    ['ui/sidebar-model.js', sidebarJs],
    ['ui/agent-thread.js', threadJs],
    ['ui/agent-thread-controls.js', ctrlJs],
  ]) {
    assert.equal(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/.test(src), false, `${name} must not use unsafe HTML sinks`);
  }

  // desktop.mjs must NOT have the No active worker -> store.complete CANCELLED production bypass
  assert.doesNotMatch(desktopJs, /No active worker[\s\S]{0,400}store\.complete\(/, 'desktop.mjs must not bypass missing worker into store.complete CANCELLED');
  assert.match(desktopJs, /QUOTA_WAIT_ORPHAN/);
  assert.match(desktopJs, /MAIN_QUOTA_WAIT_STALE/);
  assert.match(desktopJs, /handle\('conversations:cancel_quota_wait'/);
  assert.match(desktopJs, /handle\('quota:main_wait_state'/);
  assert.match(preloadJs, /cancelMainQuotaWait:/);
  assert.match(preloadJs, /getMainQuotaWaitStates:/);

  // Main quota wait hides duplicate .live-turn-head (including running elapsed timer) and disables pulsing
  assert.match(styleCss, /\.conversation-live-turn\.has-quota-wait\s*>\s*\.live-turn-head[\s\S]*?display:\s*none/);
  assert.match(styleCss, /\.conversation-live-turn\.is-quota-waiting\s+\.live-turn-dot[\s\S]*?animation:\s*none/);
  assert.match(styleCss, /\.conversation-live-turn\.is-quota-slot\s+\.live-turn-dot[\s\S]*?animation:\s*none/);

  const sm = await loadSidebarModelSandbox();
  const nowMs = new Date(2026, 11, 14, 10, 0, 0, 0).getTime();
  const in14MinIso = new Date(nowMs + 14 * 60_000).toISOString();
  const in90SecIso = new Date(nowMs + 90_000).toISOString();
  const dueIso = new Date(nowMs - 5_000).toISOString();

  // sanitizeQuotaWait preserves waitId/seq/turnId/runId/scopeKind/affectsRunTasks
  const sanitized = sm.sanitizeQuotaWait({
    provider: 'codex',
    resetAt: in14MinIso,
    status: 'waiting',
    waitId: 'mqw-1-abc',
    seq: 7,
    turnId: 'turn-1',
    runId: 'run-1',
    scopeKind: 'turn',
    affectsRunTasks: true,
  });
  assert.deepEqual(JSON.parse(JSON.stringify(sanitized)), {
    provider: 'codex',
    resetAt: in14MinIso,
    status: 'waiting',
    waitId: 'mqw-1-abc',
    seq: 7,
    turnId: 'turn-1',
    runId: 'run-1',
    scopeKind: 'turn',
    affectsRunTasks: true,
  });

  // Waiting / waiting_slot / resuming copy: never prematurely claims 已恢复
  const pWait = sm.buildQuotaWaitPresentation({ provider: 'codex', resetAt: in14MinIso, status: 'waiting' }, nowMs);
  assert.equal(pWait.activeAnimation, false);
  assert.equal(pWait.dotCls, 'waiting');
  assert.match(pWait.detailText, /今天 10:14/);
  assert.match(pWait.detailText, /剩余约 14 分钟/);
  assert.doesNotMatch(pWait.detailText, /额度已恢复/);

  const pShort = sm.buildQuotaWaitPresentation({ provider: 'codex', resetAt: in90SecIso, status: 'waiting' }, nowMs);
  assert.match(pShort.detailText, /剩余 1 分 30 秒/);

  const pDue = sm.buildQuotaWaitPresentation({ provider: 'codex', resetAt: dueIso, status: 'waiting' }, nowMs);
  assert.match(pDue.detailText, /已到预计重置时间/);
  assert.doesNotMatch(pDue.detailText, /已恢复/);

  const pSlot = sm.buildQuotaWaitPresentation({ provider: 'codex', resetAt: dueIso, status: 'waiting_slot' }, nowMs);
  assert.equal(pSlot.activeAnimation, false);
  assert.equal(pSlot.dotCls, 'queued');
  assert.doesNotMatch(pSlot.title + pSlot.detailText, /已恢复/);

  const pRes = sm.buildQuotaWaitPresentation({ provider: 'codex', resetAt: dueIso, status: 'resuming' }, nowMs);
  assert.match(pRes.title, /已到重置时间，正在原会话尝试继续/);
  assert.doesNotMatch(pRes.title + pRes.detailText, /已恢复/);

  // Parked quotaWait subtask (attemptState='PAUSED') is NOT misclassified as manually paused
  const subtaskA = {
    taskId: 't-a',
    planKey: 't1',
    roleName: '开发',
    agent: 'Codex',
    state: 'RUNNING',
    attemptState: 'PAUSED',
    quotaWait: { provider: 'codex', resetAt: in14MinIso, status: 'waiting' },
  };
  const subtaskB = {
    taskId: 't-b',
    planKey: 't2',
    roleName: '审查',
    agent: 'Codex',
    state: 'RUNNING',
    attemptState: 'PAUSED',
    quotaWait: { provider: 'codex', resetAt: dueIso, status: 'waiting_slot' },
  };
  assert.equal(sm.resolveTaskPauseState(subtaskA), 'none');
  assert.equal(sm.resolveTaskPauseState(subtaskB), 'none');
  assert.equal(sm.deriveSubtaskDisplayMeta(subtaskA).statusTag, '等待额度');
  assert.equal(sm.deriveSubtaskDisplayMeta(subtaskB).statusTag, '等待空位');
  assert.equal(sm.resolveTaskQuotaWait({ ...subtaskA, state: 'SUCCEEDED' }), null);

  const threadParallel = sm.deriveThreadState({ id: 'c-par', title: '并行', plan: [subtaskA, subtaskB] });
  assert.equal(threadParallel.dot.includes('pulse'), false);
  assert.match(threadParallel.subtitle, /2 项任务等待 Codex 额度恢复/);
});

// ============================================================================
// 2. Real Electron E2E with REAL offline @agentclientprotocol/codex-acp:
//    - Real main-session waitId + reload readback + same-resetAt cross-turn + late clear + stale click
//    - Real deduplicated main card (no duplicate head/elapsed) + draft/focus/scroll preservation
//    - Real TWO live parallel codex-acp subtask workers + guarded cancel (sibling untouched)
//    - Real orphan task rejection (QUOTA_WAIT_ORPHAN, never falsely completed)
//    - Zero account quota queries (agy/codex/app-server rateLimits/read all === 0)
//    - 920 / 1100-split / 1280 / 1440 light & dark screenshots
// ============================================================================

test('U7.4 Electron E2E (real offline codex-acp): main waitId/reload/same-resetAt/late-clear/stale-cancel, deduplicated UI, real parallel subtask workers + guarded cancel + orphan rejection, zero quota queries, 920/1100-split/1280/1440 light & dark', { timeout: 180_000 }, async () => {
  const tempRoot = resolveTestTempRoot();
  await mkdir(tempRoot, { recursive: true });
  const baseTmp = await mkdtemp(path.join(tempRoot, 'orca-u74-real-e2e-'));
  const userDataDir = path.join(baseTmp, 'user-data');
  const projectDir = path.join(baseTmp, 'proj');
  const mockBinDir = path.join(baseTmp, 'mock-cli-bin');
  const quotaTrapDir = path.join(baseTmp, 'quota-trap-bin');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(mockBinDir, { recursive: true });
  await mkdir(quotaTrapDir, { recursive: true });
  await writeFile(path.join(projectDir, 'README.md'), '# U7.4 Real Offline Codex ACP E2E\n');

  // Shared future reset timestamp (used across Turn 1 and Turn 2 to explicitly test SAME resetAt across turns!)
  const sharedResetIso = new Date(Date.now() + 3 * 60_000 + 40_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const appServerTraceFile = path.join(baseTmp, 'appserver-trace.jsonl');
  const appServerQuotaReadFile = path.join(baseTmp, 'appserver-quota-reads.txt');
  const agyCountFile = path.join(baseTmp, 'agy-count.txt');
  const codexQuotaTrapFile = path.join(baseTmp, 'codex-quota-trap-count.txt');
  await writeFile(appServerTraceFile, '');
  await writeFile(appServerQuotaReadFile, '0');
  await writeFile(agyCountFile, '0');
  await writeFile(codexQuotaTrapFile, '0');

  // Real offline `codex` wrapper on PATH -> invoked by real @agentclientprotocol/codex-acp
  const mockCodexOnPath = path.join(mockBinDir, 'codex');
  await writeFile(
    mockCodexOnPath,
    `#!/bin/sh
export ORCA_U74_RESET_ISO="${sharedResetIso}"
export ORCA_U74_APPSERVER_TRACE="${appServerTraceFile}"
export ORCA_U74_APPSERVER_QUOTA_READ_COUNT="${appServerQuotaReadFile}"
exec "${process.execPath}" "${APPSERVER_FIXTURE}" "$@"
`,
    { mode: 0o755 },
  );
  await chmod(mockCodexOnPath, 0o755);

  // Separate zero-invocation quota-query traps for account-quota.mjs
  const trapAgyBin = path.join(quotaTrapDir, 'agy');
  const trapCodexBin = path.join(quotaTrapDir, 'codex');
  await writeFile(trapAgyBin, `#!/bin/sh
exec "${process.execPath}" -e "const fs=require('fs');const f=${JSON.stringify(agyCountFile)};fs.writeFileSync(f,String(Number(fs.readFileSync(f,'utf8')||'0')+1));"
`, { mode: 0o755 });
  await chmod(trapAgyBin, 0o755);
  await writeFile(trapCodexBin, `#!/bin/sh
exec "${process.execPath}" -e "const fs=require('fs');const f=${JSON.stringify(codexQuotaTrapFile)};fs.writeFileSync(f,String(Number(fs.readFileSync(f,'utf8')||'0')+1));"
`, { mode: 0o755 });
  await chmod(trapCodexBin, 0o755);

  // Configure app settings, two codex-acp driver instances (for true parallel execution), and ACP supervisor model
  await writeFile(path.join(userDataDir, 'app-settings.json'), JSON.stringify({
    theme: 'light',
    autoDispatchReady: false,
    desktopNotifications: false,
    maxConcurrency: 4,
    acpMinIntervalMs: 0,
  }, null, 2));

  await writeFile(path.join(userDataDir, 'providers.json'), JSON.stringify({
    customInstances: [],
    driverInstances: [
      { id: 'codex', driverId: 'codex', driverKind: 'codex-acp', name: 'Codex', profileIsolation: 'default', enabled: true },
      { id: 'codex-2', driverId: 'codex', driverKind: 'codex-acp', name: 'Codex #2', profileIsolation: 'default', enabled: true },
    ],
    addedBuiltIns: ['codex'],
    builtInOverrides: { codex: { enabled: true } },
    selectedModels: { codex: 'gpt-5-codex', 'codex-2': 'gpt-5-codex' },
    selectedConfigs: {},
  }, null, 2));

  await writeFile(path.join(userDataDir, 'supervisor.json'), JSON.stringify({
    provider: 'acp',
    model: 'codex/gpt-5-codex',
  }, null, 2));

  const convMainId = randomUUID();
  const convSubtasksId = randomUUID();
  const convOrphanId = randomUUID();
  const convIdleId = randomUUID();

  let runSubId;
  let taskAlphaId;
  let taskBetaId;
  let runOrphanId;
  let taskOrphanId;

  const store = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  try {
    store.upsertConversation({ id: convMainId, title: '主会话 Codex 额度恢复验收', projectRoot: projectDir });
    store.addMessage({
      conversationId: convMainId,
      runId: null,
      role: 'user',
      content: '请梳理项目核心模块的错误处理路径。',
    });
    store.addMessage({
      conversationId: convMainId,
      runId: null,
      role: 'assistant',
      content: '已完成初步梳理，接下来分析第二部分细节。',
    });

    // Two parallel READY subtasks bound to codex & codex-2 (dispatched as REAL live workers after boot!)
    store.upsertConversation({ id: convSubtasksId, title: '并行双子任务额度等待验收', projectRoot: projectDir });
    store.addMessage({
      conversationId: convSubtasksId,
      runId: null,
      role: 'user',
      content: '/orchestration 并行重构渲染层状态与补充测试',
    });
    const recorded = store.record(
      '并行重构渲染层状态与补充测试',
      [
        {
          id: 'impl_a',
          agentId: 'codex',
          agent: 'Codex',
          roleName: '前端开发',
          kind: 'execute',
          mode: 'read-only',
          objective: '实现主会话额度等待卡片与倒计时刷新',
          acceptance: '倒计时仅本地刷新且不打断焦点',
          dependsOn: [],
        },
        {
          id: 'review_b',
          agentId: 'codex-2',
          agent: 'Codex #2',
          roleName: '独立审查',
          kind: 'execute',
          mode: 'read-only',
          objective: '审查子任务取消的 attempt 定位与同伴隔离',
          acceptance: '不会误停同伴子任务',
          dependsOn: [],
        },
      ],
      'req-u74-sub-real-1',
      { conversation: convSubtasksId, projectRoot: projectDir, workflowMode: 'orchestration' },
    );
    runSubId = recorded[0].runId;
    taskAlphaId = recorded[0].taskId;
    taskBetaId = recorded[1].taskId;

    // Orphan task container (parked in SQLite AFTER boot with NO live worker to verify QUOTA_WAIT_ORPHAN rejection!)
    store.upsertConversation({ id: convOrphanId, title: '孤儿任务拒绝取消反例', projectRoot: projectDir });
    const orphanRec = store.record(
      '孤儿任务反例',
      [{
        id: 'orphan_1',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '孤儿执行者',
        kind: 'execute',
        mode: 'read-only',
        objective: '模拟进程已失联的孤儿额度等待任务',
        acceptance: '不得虚报取消成功',
        dependsOn: [],
      }],
      'req-u74-orphan-1',
      { conversation: convOrphanId, projectRoot: projectDir, workflowMode: 'orchestration' },
    );
    runOrphanId = orphanRec[0].runId;
    taskOrphanId = orphanRec[0].taskId;

    store.upsertConversation({ id: convIdleId, title: '空闲对照会话', projectRoot: projectDir });
    store.addMessage({
      conversationId: convIdleId,
      runId: null,
      role: 'user',
      content: '这是一条普通空闲对照对话。',
    });
    store.addMessage({
      conversationId: convIdleId,
      runId: null,
      role: 'assistant',
      content: '正常说明：如果服务端返回 "You\'ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 2026-12-14T01:40:35Z." 请等待额度重置。',
    });
  } finally {
    store.db.close();
  }

  const screenshotDir = resolveScreenshotDir();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({
    userDataDir,
    projectRoot: projectDir,
    extraEnv: {
      PATH: `${mockBinDir}:${process.env.PATH || ''}`,
      ORCA_U6_MOCK_AGY_BIN: trapAgyBin,
      ORCA_U6_MOCK_CODEX_BIN: trapCodexBin,
    },
  });
  const child = spawnElectron(port, env, APP_ROOT);
  let cdp = null;

  const snap = async (filename, { width, height, theme }) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`(() => { document.documentElement.dataset.theme = ${JSON.stringify(theme)}; })()`);
    await new Promise(r => setTimeout(r, 150));
    const layout = await cdp.eval(`(() => {
      const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const visibleBanners = [...document.querySelectorAll('.quota-wait-banner:not(.hidden)')].map(b => {
        const rect = b.getBoundingClientRect();
        const btns = [...b.querySelectorAll('button:not(.hidden)')].map(btn => {
          const r = btn.getBoundingClientRect();
          return { id: btn.id, w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) };
        });
        return {
          id: b.id,
          w: Math.round(rect.width),
          h: Math.round(rect.height),
          right: Math.round(rect.right),
          overflowX: b.scrollWidth - b.clientWidth,
          btns,
        };
      });
      return { docOverflow, visibleBanners };
    })()`);
    assert.ok(layout.docOverflow <= 2, `${filename} (${width}x${height} ${theme}) horizontal overflow: ${layout.docOverflow}`);
    for (const b of layout.visibleBanners) {
      assert.ok(b.h > 24 && b.w > 100, `${filename} banner #${b.id} collapsed (${b.w}x${b.h})`);
      assert.ok(b.overflowX <= 2, `${filename} banner #${b.id} internal overflow: ${b.overflowX}`);
      for (const btn of b.btns) {
        assert.ok(btn.w >= 48 && btn.h >= 22, `${filename} button #${btn.id} clipped (${btn.w}x${btn.h})`);
        assert.ok(btn.right <= width + 2, `${filename} button #${btn.id} exceeds viewport (${btn.right} > ${width})`);
      }
    }
    if (screenshotDir) {
      const res = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(path.join(screenshotDir, filename), Buffer.from(res.data, 'base64'));
    }
    return layout;
  };

  try {
    const target = await waitForPageTarget(port, 45_000);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });

    await waitForEval(
      cdp,
      `typeof drafts !== 'undefined' && typeof openDraft === 'function' && typeof onRuntimeEventMessage === 'function' && typeof agentThreadReader !== 'undefined' && drafts.some(d => d.id === ${JSON.stringify(convSubtasksId)})`,
      { timeoutMs: 30_000, label: 'Electron hydration' },
    );

    // Verify default Electron sandbox
    const sandbox = await cdp.eval(`({
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
      hasCancelMainQuotaWait: typeof window.desktop?.cancelMainQuotaWait === 'function',
      hasGetMainQuotaWaitStates: typeof window.desktop?.getMainQuotaWaitStates === 'function',
    })`);
    assert.equal(sandbox.hasRequire, false);
    assert.equal(sandbox.hasProcess, false);
    assert.equal(sandbox.hasCancelMainQuotaWait, true);
    assert.equal(sandbox.hasGetMainQuotaWaitStates, true);

    // =========================================================================
    // A. REAL Main Session codex-acp Turn 1 -> waitId + deduplicated header +
    //    draft/focus/scroll preservation + REAL renderer reload readback +
    //    switch isolation + real click cancel + stale cancel rejection
    // =========================================================================
    await cdp.eval(`(() => {
      const dMain = drafts.find(d => d.id === ${JSON.stringify(convMainId)});
      openDraft(dMain);
      // Fire real allocate turn through desktop.mjs -> supervisor -> acp-supervisor -> real codex-acp!
      window.__u74Turn1Promise = window.desktop.allocate(
        '请继续分析第二部分错误处理路径',
        [],
        ${JSON.stringify(randomUUID())},
        ${JSON.stringify(convMainId)},
        [],
        'step',
        { projectRoot: ${JSON.stringify(projectDir)} },
      ).catch(err => ({ __err: String(err?.message || err) }));
    })()`);

    // Wait for real codex-acp to hit usageLimitExceeded and emit quota_wait with real main-process waitId!
    const turn1Wait = await waitForEval(
      cdp,
      `(() => {
        const card = document.getElementById('live-turn-quota-card');
        if (!card || card.classList.contains('hidden')) return null;
        const qw = liveQuotaWaitByConv.get(${JSON.stringify(convMainId)});
        if (!qw?.waitId) return null;
        return qw;
      })()`,
      { timeoutMs: 20_000, label: 'real codex-acp main session Turn 1 quota_wait' },
    );
    assert.ok(turn1Wait.waitId && turn1Wait.waitId.startsWith('mqw-'), `Expected main-process waitId, got ${turn1Wait.waitId}`);
    assert.ok(turn1Wait.turnId, 'Expected live turnId bound on main wait');
    assert.equal(turn1Wait.status, 'waiting');

    // Verify deduplicated main header (NO duplicate title row, NO running 1.6s elapsed timer) + draft/focus/scroll
    const mainUiCheck = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const input = document.getElementById('draft');
      input.focus();
      input.value = '保留中的草稿文本_不丢失';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.setSelectionRange(6, 6);
      const scroller = document.getElementById('timeline-scroll');
      const scrollBefore = scroller ? scroller.scrollTop : 0;

      const liveTurn = document.getElementById('conversation-live-turn');
      const headDisplay = getComputedStyle(liveTurn.querySelector('.live-turn-head')).display;
      const liveBodyText = liveTurn.querySelector('.live-turn-md')?.textContent?.trim() || '';
      const card = document.getElementById('live-turn-quota-card');
      const titleText = card.querySelector('.quota-wait-title')?.textContent || '';
      const detail1 = card.querySelector('.quota-wait-detail')?.textContent || '';
      const cancelBtnText = document.getElementById('live-quota-cancel-btn')?.textContent || '';
      const topbarPill = document.querySelector('.topbar .pill')?.textContent || '';

      await wait(1200);
      const detail2 = card.querySelector('.quota-wait-detail')?.textContent || '';
      return {
        hasQuotaWaitCls: liveTurn.classList.contains('has-quota-wait'),
        headDisplay,
        liveBodyText,
        titleText,
        detail1,
        detail2,
        cancelBtnText,
        topbarPill,
        focusedAfterTick: document.activeElement === input,
        draftAfterTick: input.value,
        selStartAfterTick: input.selectionStart,
        scrollDrift: Math.abs((scroller ? scroller.scrollTop : 0) - scrollBefore),
      };
    })()`);

    assert.equal(mainUiCheck.hasQuotaWaitCls, true);
    assert.equal(mainUiCheck.headDisplay, 'none', 'Duplicate .live-turn-head + elapsed timer must be hidden during quota wait');
    assert.ok(mainUiCheck.liveBodyText.includes('已读取目标文件并整理第一阶段分析。'), `Main session must preserve preceding reply text, got: ${mainUiCheck.liveBodyText}`);
    assert.doesNotMatch(mainUiCheck.liveBodyText, /usage limit|Upgrade to Pro|chatgpt\.com\/explore\/pro/i, `Main session live preview must NOT show English usage-limit/Upgrade tail: ${mainUiCheck.liveBodyText}`);
    assert.equal(mainUiCheck.liveBodyText.includes(sharedResetIso), false, `Main session live preview must NOT show raw UTC timestamp: ${mainUiCheck.liveBodyText}`);
    assert.match(mainUiCheck.titleText, /等待 Codex 额度恢复/);
    assert.match(mainUiCheck.detail1, /剩余 \d+ 分 \d{2} 秒/);
    assert.notEqual(mainUiCheck.detail1, mainUiCheck.detail2, 'Local-clock countdown must advance text in place');
    assert.doesNotMatch(mainUiCheck.titleText + mainUiCheck.detail1, /额度已恢复/);
    assert.match(mainUiCheck.cancelBtnText, /取消自动恢复（停止当前任务）/);
    assert.equal(mainUiCheck.focusedAfterTick, true);
    assert.equal(mainUiCheck.draftAfterTick, '保留中的草稿文本_不丢失');
    assert.equal(mainUiCheck.selStartAfterTick, 6);
    assert.ok(mainUiCheck.scrollDrift <= 4);

    // Screenshots of deduplicated Main Session card at 920 & 1100 split (light & dark)
    await snap('u74-main-920-light.png', { width: 920, height: 780, theme: 'light' });
    await snap('u74-main-920-dark.png', { width: 920, height: 780, theme: 'dark' });
    await cdp.eval(`showInspector(true)`);
    await snap('u74-main-1100-split-light.png', { width: 1100, height: 780, theme: 'light' });
    await snap('u74-main-1100-split-dark.png', { width: 1100, height: 780, theme: 'dark' });
    await cdp.eval(`showInspector(false)`);

    // REAL Renderer Reload: in-memory live main quota wait MUST be read back via getMainQuotaWaitStates()!
    await cdp.eval(`window.__u74PreReloadMarker = true`);
    await cdp.send('Page.reload', { ignoreCache: true });
    await waitForEval(
      cdp,
      `!window.__u74PreReloadMarker && typeof drafts !== 'undefined' && typeof openDraft === 'function' && drafts.some(d => d.id === ${JSON.stringify(convMainId)}) && liveQuotaWaitByConv.has(${JSON.stringify(convMainId)})`,
      { timeoutMs: 25_000, label: 'in-memory reload readback of live main quota wait' },
    );
    const reloadedMain = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      openDraft(drafts.find(d => d.id === ${JSON.stringify(convMainId)}));
      await wait(120);
      const qw = liveQuotaWaitByConv.get(${JSON.stringify(convMainId)});
      const cardVisible = !document.getElementById('live-turn-quota-card')?.classList.contains('hidden');

      // Switch to idle conv -> hidden AND normal quoted usage-limit text is untouched; switch back -> restored
      openDraft(drafts.find(d => d.id === ${JSON.stringify(convIdleId)}));
      await wait(100);
      const hiddenOnIdle = document.getElementById('live-turn-quota-card')?.classList.contains('hidden');
      const idleTurnsText = document.getElementById('conversation-turns')?.textContent || '';
      openDraft(drafts.find(d => d.id === ${JSON.stringify(convMainId)}));
      await wait(100);
      const restoredAfterSwitch = !document.getElementById('live-turn-quota-card')?.classList.contains('hidden');

      // Analytics jump -> zero query!
      document.getElementById('live-quota-analytics-btn')?.click();
      await wait(160);
      const analyticsVisible = !document.getElementById('view-analytics')?.classList.contains('hidden');
      switchView('workspace');
      await wait(100);

      // Real click cancel on Turn 1
      document.getElementById('live-quota-cancel-btn')?.click();
      await wait(280);
      const clearedAfterCancel = document.getElementById('live-turn-quota-card')?.classList.contains('hidden');

      // Clicking/sending stale waitId_1 AFTER Turn 1 was cancelled MUST be rejected by main process!
      let staleAfterCancelErr = '';
      try {
        await window.desktop.cancelMainQuotaWait({
          conversationId: ${JSON.stringify(convMainId)},
          waitId: ${JSON.stringify(turn1Wait.waitId)},
          turnId: ${JSON.stringify(turn1Wait.turnId)},
        });
      } catch (err) {
        staleAfterCancelErr = String(err?.message || err);
      }

      return {
        reloadedWaitId: qw?.waitId || '',
        reloadedTurnId: qw?.turnId || '',
        cardVisible,
        hiddenOnIdle,
        idleTurnsText,
        restoredAfterSwitch,
        analyticsVisible,
        clearedAfterCancel,
        staleAfterCancelErr,
      };
    })()`);

    assert.equal(reloadedMain.reloadedWaitId, turn1Wait.waitId, 'Reload must read back the exact live waitId from main-process memory');
    assert.equal(reloadedMain.reloadedTurnId, turn1Wait.turnId);
    assert.equal(reloadedMain.cardVisible, true);
    assert.equal(reloadedMain.hiddenOnIdle, true);
    assert.match(reloadedMain.idleTurnsText, /Upgrade to Pro/, 'Normal assistant message quoting Upgrade to Pro / usage limit must NOT be stripped');
    assert.equal(reloadedMain.restoredAfterSwitch, true);
    assert.equal(reloadedMain.analyticsVisible, true);
    assert.equal(reloadedMain.clearedAfterCancel, true);
    assert.match(reloadedMain.staleAfterCancelErr, /已结束|已失效|过期/);

    // =========================================================================
    // B. Cross-Turn SAME resetAt + Late Old Clear + Old Overwrite + Stale waitId_1
    //    must NOT cancel Turn 2!
    // =========================================================================
    await cdp.eval(`(() => {
      window.__u74Turn2Promise = window.desktop.allocate(
        '第二轮请求（使用完全相同的重置时间）',
        [],
        ${JSON.stringify(randomUUID())},
        ${JSON.stringify(convMainId)},
        [],
        'step',
        { projectRoot: ${JSON.stringify(projectDir)} },
      ).catch(err => ({ __err: String(err?.message || err) }));
    })()`);

    const turn2Wait = await waitForEval(
      cdp,
      `(() => {
        const qw = liveQuotaWaitByConv.get(${JSON.stringify(convMainId)});
        if (!qw?.waitId || qw.waitId === ${JSON.stringify(turn1Wait.waitId)}) return null;
        return qw;
      })()`,
      { timeoutMs: 25_000, label: 'real codex-acp main session Turn 2 quota_wait' },
    );
    assert.notEqual(turn2Wait.waitId, turn1Wait.waitId, 'Turn 2 must get a distinct waitId even with identical resetAt');
    assert.equal(turn2Wait.resetAt, turn1Wait.resetAt, 'Test precondition: Turn 1 and Turn 2 share identical resetAt');
    assert.ok(turn2Wait.seq > turn1Wait.seq, 'Turn 2 seq must strictly increase');

    const crossTurnGuard = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      // 1. Late-arriving old clear from Turn 1 MUST NOT clear Turn 2's card!
      onRuntimeEventMessage({
        type: 'conversation.stream',
        conversationId: ${JSON.stringify(convMainId)},
        kind: 'stage',
        stage: 'quota_wait_cleared',
        label: '',
        quotaWait: null,
        clearedWaitId: ${JSON.stringify(turn1Wait.waitId)},
        turnId: ${JSON.stringify(turn1Wait.turnId)},
      });
      await wait(80);
      const stillVisibleAfterOldClear = !document.getElementById('live-turn-quota-card')?.classList.contains('hidden');
      const waitIdAfterOldClear = liveQuotaWaitByConv.get(${JSON.stringify(convMainId)})?.waitId || '';

      // 2. Stale older active event (seq_1 < seq_2) MUST NOT overwrite Turn 2!
      onRuntimeEventMessage({
        type: 'conversation.stream',
        conversationId: ${JSON.stringify(convMainId)},
        kind: 'stage',
        stage: 'quota_wait',
        label: 'old wait',
        quotaWait: {
          provider: 'codex',
          resetAt: ${JSON.stringify(turn1Wait.resetAt)},
          status: 'waiting',
          waitId: ${JSON.stringify(turn1Wait.waitId)},
          seq: ${Number(turn1Wait.seq)},
          turnId: ${JSON.stringify(turn1Wait.turnId)},
        },
      });
      await wait(80);
      const waitIdAfterOldActive = liveQuotaWaitByConv.get(${JSON.stringify(convMainId)})?.waitId || '';

      // 3. Stale cancel IPC carrying Turn 1's waitId_1 (same resetAt!) MUST be rejected by main process without stopping Turn 2!
      let staleTurn1CancelErr = '';
      try {
        await window.desktop.cancelMainQuotaWait({
          conversationId: ${JSON.stringify(convMainId)},
          waitId: ${JSON.stringify(turn1Wait.waitId)},
          turnId: ${JSON.stringify(turn1Wait.turnId)},
        });
      } catch (err) {
        staleTurn1CancelErr = String(err?.message || err);
      }
      const liveStatesAfterStale = await window.desktop.getMainQuotaWaitStates();
      const turn2StillAliveInMain = liveStatesAfterStale.some(x => x.waitId === ${JSON.stringify(turn2Wait.waitId)});

      // 4. Now real click on #live-quota-cancel-btn (bound to waitId_2) cleanly stops Turn 2!
      document.getElementById('live-quota-cancel-btn')?.click();
      await wait(280);
      const liveStatesAfterRealCancel = await window.desktop.getMainQuotaWaitStates();
      const turn2ClearedInMain = !liveStatesAfterRealCancel.some(x => x.conversationId === ${JSON.stringify(convMainId)});
      const cardHiddenAfterTurn2Cancel = document.getElementById('live-turn-quota-card')?.classList.contains('hidden');
      const liveTurnAfterCancel = document.getElementById('conversation-live-turn');
      const hasQuotaWaitAfterCancel = Boolean(liveTurnAfterCancel?.classList.contains('has-quota-wait'));
      const headDisplayAfterCancel = liveTurnAfterCancel ? getComputedStyle(liveTurnAfterCancel.querySelector('.live-turn-head')).display : '';

      return {
        stillVisibleAfterOldClear,
        waitIdAfterOldClear,
        waitIdAfterOldActive,
        staleTurn1CancelErr,
        turn2StillAliveInMain,
        turn2ClearedInMain,
        cardHiddenAfterTurn2Cancel,
        hasQuotaWaitAfterCancel,
        headDisplayAfterCancel,
      };
    })()`);

    assert.equal(crossTurnGuard.stillVisibleAfterOldClear, true, 'Late old clear must NOT clear Turn 2');
    assert.equal(crossTurnGuard.waitIdAfterOldClear, turn2Wait.waitId);
    assert.equal(crossTurnGuard.waitIdAfterOldActive, turn2Wait.waitId, 'Stale lower-seq event must NOT overwrite Turn 2');
    assert.match(crossTurnGuard.staleTurn1CancelErr, /新的等待|过期取消/);
    assert.equal(crossTurnGuard.turn2StillAliveInMain, true, 'Rejected stale cancel must NOT stop Turn 2');
    assert.equal(crossTurnGuard.turn2ClearedInMain, true, 'Real click cancel with waitId_2 must stop Turn 2');
    assert.equal(crossTurnGuard.cardHiddenAfterTurn2Cancel, true);
    assert.equal(crossTurnGuard.hasQuotaWaitAfterCancel, false, 'has-quota-wait class must clear after quota wait ends');
    assert.notEqual(crossTurnGuard.headDisplayAfterCancel, 'none', '.live-turn-head layout must restore after quota wait ends');

    // =========================================================================
    // C. REAL TWO PARALLEL LIVE SUBTASK WORKERS (codex & codex-2 via real executor/worker/codex-acp)
    //    + Strict guarded cancel (missing/stale rejected; real click stops ONLY task-alpha, sibling untouched!)
    // =========================================================================
    await cdp.eval(`(async () => {
      openDraft(drafts.find(d => d.id === ${JSON.stringify(convSubtasksId)}));
      await window.desktop.dispatchParallel(${JSON.stringify(runSubId)});
    })()`);

    // Wait until BOTH real live workers enter quota_waiting!
    const bothLiveQuota = await waitForEval(
      cdp,
      `(async () => {
        const pair = await window.desktop.status([${JSON.stringify(taskAlphaId)}, ${JSON.stringify(taskBetaId)}]);
        if (
          pair[0]?.state === 'RUNNING' && pair[0]?.quotaWait?.status === 'waiting' && pair[0]?.attemptId &&
          pair[1]?.state === 'RUNNING' && pair[1]?.quotaWait?.status === 'waiting' && pair[1]?.attemptId
        ) {
          return {
            alphaAttemptId: pair[0].attemptId,
            betaAttemptId: pair[1].attemptId,
            alphaResetAt: pair[0].quotaWait.resetAt,
            betaResetAt: pair[1].quotaWait.resetAt,
          };
        }
        return null;
      })()`,
      { timeoutMs: 30_000, intervalMs: 150, label: 'both real parallel codex-acp subtask workers entering quota_waiting' },
    );

    const parallelUi = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      await refreshActiveRun();
      await wait(160);
      const dSub = drafts.find(d => d.id === ${JSON.stringify(convSubtasksId)});
      const collapsedSummary = document.getElementById('plan-summary')?.textContent || '';
      if (!isExecExpanded(dSub)) {
        document.getElementById('btn-toggle-exec-detail')?.click();
        await wait(160);
      }
      const expandedSummary = document.getElementById('plan-summary')?.textContent || '';
      const dotCls = document.getElementById('exec-summary-dot')?.className || '';
      const runTasks = getDisplayedRunTasks(dSub);
      const rows = [...document.querySelectorAll('#agents-roster .pipeline-item')].map(el => {
        const taskId = el.dataset.taskId;
        const item = runTasks.find(t => t && t.taskId === taskId) || null;
        return {
          taskId,
          oneliner: el.querySelector('.pipeline-oneliner')?.textContent || '',
          hasCountdownAttr: el.querySelector('.pipeline-oneliner')?.dataset?.quotaCountdown === '1',
          consoleText: el.querySelector('.pipeline-console')?.textContent?.trim() || '',
          copyLiveText: item ? getTaskLiveText(item).trim() : '',
        };
      });
      return { collapsedSummary, expandedSummary, dotCls, rows };
    })()`);

    assert.match(parallelUi.collapsedSummary, /2 项任务等待 Codex 额度恢复/);
    assert.match(parallelUi.expandedSummary, /执行摘要 · 等待额度 · 2 个任务/);
    assert.equal(parallelUi.dotCls.includes('pulse'), false);
    assert.equal(parallelUi.rows.length, 2);
    assert.equal(parallelUi.rows.every(r => r.hasCountdownAttr), true);
    for (const row of parallelUi.rows) {
      assert.ok(row.copyLiveText.includes('已读取目标文件并整理第一阶段分析。'), `Subtask ${row.taskId} copy/live text must preserve preceding text, got: ${row.copyLiveText}`);
      assert.doesNotMatch(row.copyLiveText, /usage limit|Upgrade to Pro|chatgpt\.com\/explore\/pro/i, `Subtask ${row.taskId} copy/live text must NOT leak provider quota tail: ${row.copyLiveText}`);
      assert.equal(row.copyLiveText.includes(sharedResetIso), false, `Subtask ${row.taskId} copy/live text must NOT leak raw UTC reset ISO: ${row.copyLiveText}`);
      if (row.consoleText) {
        assert.doesNotMatch(row.consoleText, /usage limit|Upgrade to Pro|chatgpt\.com\/explore\/pro/i);
        assert.equal(row.consoleText.includes(sharedResetIso), false);
      }
    }

    await snap('u74-parallel-1280-light.png', { width: 1280, height: 820, theme: 'light' });
    await snap('u74-parallel-1280-dark.png', { width: 1280, height: 820, theme: 'dark' });
    await snap('u74-parallel-1440-light.png', { width: 1440, height: 900, theme: 'light' });
    await snap('u74-parallel-1440-dark.png', { width: 1440, height: 900, theme: 'dark' });

    // Open task-alpha detail drawer -> verify concise non-repetitive title + header pill + wake refresh + analytics jump
    const drawerInfo = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      agentThreadReader.open({
        convId: ${JSON.stringify(convSubtasksId)},
        runId: ${JSON.stringify(runSubId)},
        taskId: ${JSON.stringify(taskAlphaId)},
        sourceMode: 'split',
      });
      await wait(280);
      const pillText = document.getElementById('agent-thread-status-pill')?.textContent || '';
      const bannerTitle = document.querySelector('#agent-thread-quota-banner .quota-wait-title')?.textContent || '';
      const bannerDetail = document.querySelector('#agent-thread-quota-banner .quota-wait-detail')?.textContent || '';
      const dotCls = document.querySelector('#agent-thread-reader .agent-thread-head .roster-dot')?.className || '';
      const assistantNodes = [...document.querySelectorAll('#agent-thread-reader .agent-thread-entry.agent-thread-assistant')];
      const renderedReplyText = assistantNodes.map(n => n.querySelector('.agent-thread-md')?.textContent?.trim() || '').join('\\n');
      const copySegTexts = assistantNodes.map(n => String(n._segText || '').trim());
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      await wait(60);

      // Jump to analytics -> verify zero CLI query, then return and re-open drawer
      document.getElementById('agent-thread-quota-analytics-btn')?.click();
      await wait(140);
      const analyticsOpened = !document.getElementById('view-analytics')?.classList.contains('hidden');
      switchView('workspace');
      await wait(100);
      agentThreadReader.open({
        convId: ${JSON.stringify(convSubtasksId)},
        runId: ${JSON.stringify(runSubId)},
        taskId: ${JSON.stringify(taskAlphaId)},
        sourceMode: 'split',
      });
      await wait(260);
      return { pillText, bannerTitle, bannerDetail, dotCls, analyticsOpened, renderedReplyText, copySegTexts };
    })()`);

    assert.match(drawerInfo.pillText, /等待 Codex 额度恢复/);
    assert.notEqual(drawerInfo.bannerTitle, drawerInfo.pillText, 'Subtask banner title must be concise and non-repetitive with header pill');
    assert.match(drawerInfo.bannerDetail, /剩余/);
    assert.doesNotMatch(drawerInfo.bannerTitle + drawerInfo.bannerDetail, /额度已恢复/);
    assert.equal(drawerInfo.dotCls.includes('pulse'), false);
    assert.equal(drawerInfo.analyticsOpened, true);
    assert.ok(drawerInfo.renderedReplyText.includes('已读取目标文件并整理第一阶段分析。'), `Subtask detail reader must preserve preceding text, got: ${drawerInfo.renderedReplyText}`);
    assert.doesNotMatch(drawerInfo.renderedReplyText, /usage limit|Upgrade to Pro|chatgpt\.com\/explore\/pro/i, `Subtask detail reader must NOT show English usage-limit/Upgrade tail: ${drawerInfo.renderedReplyText}`);
    assert.equal(drawerInfo.renderedReplyText.includes(sharedResetIso), false, `Subtask detail reader must NOT show raw UTC reset ISO: ${drawerInfo.renderedReplyText}`);
    assert.ok(drawerInfo.copySegTexts.some(t => t.includes('已读取目标文件并整理第一阶段分析。')), `Subtask 复制分段 text must preserve preceding text: ${JSON.stringify(drawerInfo.copySegTexts)}`);
    for (const segCopy of drawerInfo.copySegTexts) {
      assert.doesNotMatch(segCopy, /usage limit|Upgrade to Pro|chatgpt\.com\/explore\/pro/i, `Subtask 复制分段 must NOT include English usage-limit/Upgrade tail: ${segCopy}`);
      assert.equal(segCopy.includes(sharedResetIso), false, `Subtask 复制分段 must NOT include raw UTC timestamp: ${segCopy}`);
    }

    await snap('u74-subtask-1280-light.png', { width: 1280, height: 820, theme: 'light' });
    await snap('u74-subtask-1280-dark.png', { width: 1280, height: 820, theme: 'dark' });
    await snap('u74-subtask-1440-light.png', { width: 1440, height: 900, theme: 'light' });
    await snap('u74-subtask-1440-dark.png', { width: 1440, height: 900, theme: 'dark' });
    await cdp.eval(`showInspector(true)`);
    await snap('u74-subtask-1100-split-light.png', { width: 1100, height: 780, theme: 'light' });
    await snap('u74-subtask-1100-split-dark.png', { width: 1100, height: 780, theme: 'dark' });
    await cdp.eval(`showInspector(false)`);

    // Strict validation + REAL live worker cancel on task-alpha MUST leave sibling task-beta alive & untouched!
    const subtaskCancelResult = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const tryErr = async fn => {
        try { await fn(); return ''; } catch (e) { return String(e?.message || e); }
      };

      const missingAttemptErr = await tryErr(() => window.desktop.cancel({
        conversationId: ${JSON.stringify(convSubtasksId)},
        runId: ${JSON.stringify(runSubId)},
        taskId: ${JSON.stringify(taskAlphaId)},
        requireQuotaWait: true,
      }));
      const missingRunErr = await tryErr(() => window.desktop.cancel({
        conversationId: ${JSON.stringify(convSubtasksId)},
        taskId: ${JSON.stringify(taskAlphaId)},
        attemptId: ${JSON.stringify(bothLiveQuota.alphaAttemptId)},
        requireQuotaWait: true,
      }));
      const wrongAttemptErr = await tryErr(() => window.desktop.cancel({
        conversationId: ${JSON.stringify(convSubtasksId)},
        runId: ${JSON.stringify(runSubId)},
        taskId: ${JSON.stringify(taskAlphaId)},
        attemptId: 'stale-attempt-id',
        requireQuotaWait: true,
      }));

      // Real click on #agent-thread-quota-cancel-btn -> cancels ONLY task-alpha's real live worker!
      document.getElementById('agent-thread-quota-cancel-btn')?.click();

      let afterPair = null;
      for (let i = 0; i < 40; i++) {
        await wait(120);
        const pair = await window.desktop.status([${JSON.stringify(taskAlphaId)}, ${JSON.stringify(taskBetaId)}]);
        if (['CANCELLED', 'CANCEL_REQUESTED'].includes(pair[0]?.state)) {
          afterPair = pair;
          if (pair[0]?.state === 'CANCELLED') break;
        }
      }
      await refreshActiveRun();
      await wait(120);
      const alphaBannerHidden = document.getElementById('agent-thread-quota-banner')?.classList.contains('hidden');

      // Check sibling task-beta is still RUNNING + live worker supported + waiting!
      const betaCtrl = await window.desktop.getTaskControlState({
        conversationId: ${JSON.stringify(convSubtasksId)},
        runId: ${JSON.stringify(runSubId)},
        taskId: ${JSON.stringify(taskBetaId)},
      });

      // Cleanly cancel task-beta via real plain string cancel compatibility check
      await window.desktop.cancel(${JSON.stringify(taskBetaId)});
      await wait(250);

      return {
        missingAttemptErr,
        missingRunErr,
        wrongAttemptErr,
        alphaStateAfter: afterPair?.[0]?.state || '',
        betaStateAfter: afterPair?.[1]?.state || '',
        betaQuotaAfter: afterPair?.[1]?.quotaWait || null,
        betaLiveSupported: Boolean(betaCtrl?.supported),
        alphaBannerHidden,
      };
    })()`);

    assert.match(subtaskCancelResult.missingAttemptErr, /缺少必需的子任务定位标识/);
    assert.match(subtaskCancelResult.missingRunErr, /缺少必需的子任务定位标识/);
    assert.match(subtaskCancelResult.wrongAttemptErr, /已进入新执行轮次|已拦截过期取消操作/);
    assert.ok(['CANCELLED', 'CANCEL_REQUESTED'].includes(subtaskCancelResult.alphaStateAfter), `Expected real worker task-alpha cancelled, got ${subtaskCancelResult.alphaStateAfter}`);
    assert.equal(subtaskCancelResult.betaStateAfter, 'RUNNING', 'Sibling live worker task-beta must remain RUNNING untouched');
    assert.equal(subtaskCancelResult.betaQuotaAfter?.status, 'waiting', 'Sibling live worker task-beta quotaWait must remain intact');
    assert.equal(subtaskCancelResult.betaLiveSupported, true, 'Sibling task-beta live worker process must still be alive');
    assert.equal(subtaskCancelResult.alphaBannerHidden, true);

    // =========================================================================
    // D. ORPHAN TASK REJECTION (NO LIVE WORKER) + IMMUTABLE AUDIT RECORD DISPLAY/COPY
    //    SANITIZATION + NORMAL QUOTED SUBTASK PRESERVATION
    // =========================================================================
    let orphanAttemptId;
    let normalAuditTaskId;
    let normalAuditRunId;
    const rawAuditTextWithTail = `前文审计保留。You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at ${sharedResetIso}.\n\n`;
    const normalQuotedSubtaskText = `正常子任务引用："You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at ${sharedResetIso}."`;
    const orphanStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
    try {
      const aOrphan = orphanStore.startAttempt(taskOrphanId, { maxConcurrency: 4 });
      orphanAttemptId = aOrphan.attemptId;
      // Record raw message.delta WITH provider error tail followed by verified task.quota_waiting
      // to verify display/copy strips the tail WITHOUT rewriting raw sa_events audit rows!
      orphanStore.event(taskOrphanId, orphanAttemptId, 'message.delta', { text: rawAuditTextWithTail });
      orphanStore.pauseAttempt({ taskId: taskOrphanId, attemptId: orphanAttemptId, waitingReason: '等待 Codex 额度重置' });
      orphanStore.setTaskQuotaWait(taskOrphanId, orphanAttemptId, {
        provider: 'codex',
        resetAt: sharedResetIso,
        status: 'waiting',
      }, { waitingReason: '等待 Codex 额度重置' });
      orphanStore.event(taskOrphanId, orphanAttemptId, 'task.quota_waiting', {
        provider: 'codex',
        resetAt: sharedResetIso,
        status: 'waiting',
      });

      // Also record a normal completed subtask (NO task.quota_waiting) quoting the exact same words
      const normalRec = orphanStore.record(
        '正常引用额度提示文案对照子任务',
        [{
          id: 'normal_quote_1',
          agentId: 'codex',
          agent: 'Codex',
          roleName: '文档整理',
          kind: 'execute',
          mode: 'read-only',
          objective: '引用 Codex 错误提示原文用于文档说明',
          acceptance: '完整保留引用文本',
          dependsOn: [],
        }],
        randomUUID(),
        { conversation: convIdleId, projectRoot: projectDir, workflowMode: 'orchestration' },
      );
      normalAuditRunId = normalRec[0].runId;
      normalAuditTaskId = normalRec[0].taskId;
      const aNorm = orphanStore.startAttempt(normalAuditTaskId, { maxConcurrency: 4 });
      orphanStore.event(normalAuditTaskId, aNorm.attemptId, 'message.delta', { text: normalQuotedSubtaskText });
      orphanStore.complete(normalAuditTaskId, aNorm.attemptId, 'SUCCEEDED', normalQuotedSubtaskText);
    } finally {
      orphanStore.db.close();
    }

    const orphanCheck = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      openDraft(drafts.find(d => d.id === ${JSON.stringify(convOrphanId)}));
      await wait(120);
      await refreshActiveRun();
      await wait(120);
      agentThreadReader.open({
        convId: ${JSON.stringify(convOrphanId)},
        runId: ${JSON.stringify(runOrphanId)},
        taskId: ${JSON.stringify(taskOrphanId)},
        sourceMode: 'split',
      });
      await wait(260);
      const auditNodes = [...document.querySelectorAll('#agent-thread-reader .agent-thread-entry.agent-thread-assistant')];
      const auditRendered = auditNodes.map(n => n.querySelector('.agent-thread-md')?.textContent?.trim() || '').join('\\n');
      const auditCopySegs = auditNodes.map(n => String(n._segText || '').trim());

      // Click cancel button on orphan task -> must fail cleanly with inline error, NEVER falsely mark CANCELLED!
      document.getElementById('agent-thread-quota-cancel-btn')?.click();
      await wait(240);
      const inlineErr = document.getElementById('agent-thread-quota-error')?.textContent || '';
      const [afterOrphan] = await window.desktop.status([${JSON.stringify(taskOrphanId)}]);

      // Now open the normal completed subtask (no task.quota_waiting) -> quoted wording MUST stay intact!
      openDraft(drafts.find(d => d.id === ${JSON.stringify(convIdleId)}));
      await wait(120);
      await refreshActiveRun();
      await wait(120);
      agentThreadReader.open({
        convId: ${JSON.stringify(convIdleId)},
        runId: ${JSON.stringify(normalAuditRunId)},
        taskId: ${JSON.stringify(normalAuditTaskId)},
        sourceMode: 'split',
      });
      await wait(260);
      const normNodes = [...document.querySelectorAll('#agent-thread-reader .agent-thread-entry.agent-thread-assistant')];
      const normRendered = normNodes.map(n => n.querySelector('.agent-thread-md')?.textContent?.trim() || '').join('\\n');
      const normCopySegs = normNodes.map(n => String(n._segText || '').trim());

      return {
        auditRendered,
        auditCopySegs,
        inlineErr,
        orphanStateAfter: afterOrphan?.state || '',
        normRendered,
        normCopySegs,
      };
    })()`);

    assert.equal(orphanCheck.auditRendered, '前文审计保留。', 'Display-layer defense-in-depth must omit trailing provider error before task.quota_waiting while preserving preceding text');
    assert.deepEqual(orphanCheck.auditCopySegs, ['前文审计保留。'], 'Copy-segment text must omit trailing provider error before task.quota_waiting');
    assert.match(orphanCheck.inlineErr, /孤儿任务|不存在|已退出/, `Orphan cancel must reject explicitly, got: ${orphanCheck.inlineErr}`);
    assert.equal(orphanCheck.orphanStateAfter, 'RUNNING', 'Orphan task must NOT be falsely marked CANCELLED');
    assert.ok(orphanCheck.normRendered.includes('Upgrade to Pro') && orphanCheck.normRendered.includes(sharedResetIso), 'Normal subtask quoting usage limit without task.quota_waiting must stay intact');
    assert.ok(orphanCheck.normCopySegs.some(s => s.includes('Upgrade to Pro') && s.includes(sharedResetIso)), 'Normal subtask copy-segment text must stay intact');

    // Verify raw sa_events audit row in SQLite was NEVER rewritten!
    const verifyAuditStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
    try {
      const rawRow = verifyAuditStore.db
        .prepare("SELECT payload FROM sa_events WHERE task=? AND type='message.delta' ORDER BY seq ASC LIMIT 1")
        .get(taskOrphanId);
      assert.equal(JSON.parse(rawRow.payload).text, rawAuditTextWithTail, 'Raw sa_events audit record must NEVER be rewritten');
    } finally {
      verifyAuditStore.db.close();
    }

    // =========================================================================
    // E. ZERO ACCOUNT QUOTA QUERIES VERIFICATION
    // =========================================================================
    const agyCount = (await readFile(agyCountFile, 'utf8')).trim();
    const codexTrapCount = (await readFile(codexQuotaTrapFile, 'utf8')).trim();
    const appServerQuotaReads = (await readFile(appServerQuotaReadFile, 'utf8')).trim();
    assert.equal(agyCount, '0', 'Must trigger ZERO automatic agy usage queries');
    assert.equal(codexTrapCount, '0', 'Must trigger ZERO automatic codex account-quota CLI queries');
    assert.equal(appServerQuotaReads, '0', 'Must trigger ZERO account/rateLimits/read RPCs');
  } finally {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
    await stopElectronChild(child);
    await removeTempDir(baseTmp);
  }
});
