import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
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

function resolveScreenshotDir() {
  const raw = String(process.env.SAVE_U6_SCREENSHOTS || '').trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'false') return null;
  if (raw === '1' || raw.toLowerCase() === 'true') {
    return path.join(APP_ROOT, 'evidence');
  }
  return path.isAbsolute(raw) ? raw : path.resolve(APP_ROOT, raw);
}

function seedFixtureDb(userDataDir, projectDir) {
  const store = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  try {
    store.upsertConversation({ id: 'u6-conv-e2e', title: 'U6 账号额度与本地用量分离验证', projectRoot: projectDir });
    const tasks = store.record(
      '本地用量统计样本',
      [{ id: 't1', agentId: 'codex', objective: '生成本地估算样本', acceptance: 'ok', dependsOn: [] }],
      'req-u6-e2e-1',
      { conversation: 'u6-conv-e2e', projectRoot: projectDir },
    );
    store.recordUsage({
      runId: tasks[0].runId,
      taskId: tasks[0].taskId,
      agentId: 'codex',
      inputTokens: 6000,
      outputTokens: 2400,
      totalTokens: 8400,
      costUsd: 0.14,
      source: 'acp',
    });
  } finally {
    store.db.close();
  }
}

test('U6 quota static contract: CSP, safe DOM, required IDs, no polling, and reduced-motion', async () => {
  const [html, analyticsJs, layoutJs, css, quotaSvcJs] = await Promise.all([
    readFile(path.join(APP_ROOT, 'ui/index.html'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/analytics-panel.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/layout-shell.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/styles/automation-analytics.css'), 'utf8'),
    readFile(path.join(APP_ROOT, 'runtime/account-quota.mjs'), 'utf8'),
  ]);

  assert.match(html, /default-src 'self'/);
  assert.match(html, /connect-src 'none'/);

  for (const id of [
    'sidebar-usage-pill',
    'sidebar-usage-label',
    'sidebar-quota-hint',
    'sidebar-usage-bar',
    'sidebar-usage-fill',
    'view-analytics',
    'analytics-refresh-btn',
    'analytics-budget-input',
    'analytics-budget-save-btn',
    'analytics-budget-alert',
    'analytics-kpis',
    'analytics-chart-host',
    'analytics-agents-body',
    'analytics-runs-list',
    'analytics-quota-section',
    'analytics-quota-disclaimer',
    'analytics-quota-cards',
    'analytics-quota-unsupported',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `ui/index.html must preserve #${id}`);
  }

  // Zero unsafe DOM sinks
  assert.doesNotMatch(analyticsJs, /\b(innerHTML|outerHTML|insertAdjacentHTML)\b/);
  assert.doesNotMatch(layoutJs, /\b(innerHTML|outerHTML|insertAdjacentHTML)\b/);

  // Zero polling timers in quota modules
  assert.doesNotMatch(analyticsJs, /\bsetInterval\b/);
  assert.doesNotMatch(quotaSvcJs, /\bsetInterval\b/);
  assert.match(quotaSvcJs, /shell:\s*false/);
  assert.match(css, /#analytics-quota-section\s+\.quota-card/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});

test('U6 Electron E2E: default sandbox, zero background/switch queries, manual per-provider IPC query, single-flight, cache, zero leak, and 920-1440 layouts', { timeout: 110_000 }, async () => {
  const tempRoot = resolveTestTempRoot();
  await mkdir(tempRoot, { recursive: true });
  const baseTmp = await mkdtemp(path.join(tempRoot, 'orca-u6-quota-e2e-'));
  const userDataDir = path.join(baseTmp, 'user-data');
  const projectDir = path.join(baseTmp, 'proj');
  const mockBinDir = path.join(baseTmp, 'mock-cli-bin');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(mockBinDir, { recursive: true });
  await writeFile(path.join(projectDir, 'README.md'), '# U6 Quota E2E Fixture\n');
  seedFixtureDb(userDataDir, projectDir);

  const agyCountFile = path.join(baseTmp, 'agy-invocations.txt');
  const codexCountFile = path.join(baseTmp, 'codex-invocations.txt');
  const codexRpcFile = path.join(baseTmp, 'codex-rpcs.log');
  await writeFile(agyCountFile, '0');
  await writeFile(codexCountFile, '0');
  await writeFile(codexRpcFile, '');

  const mockAgyBin = path.join(mockBinDir, 'mock-agy.mjs');
  await writeFile(mockAgyBin, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('agy 1.5.29\\n');
  process.exit(0);
}
if (args[0] !== 'usage' || args[1] !== '--json') process.exit(9);
const n = Number(readFileSync(${JSON.stringify(agyCountFile)}, 'utf8') || '0') + 1;
writeFileSync(${JSON.stringify(agyCountFile)}, String(n));
const resetSoon = new Date(Date.now() + 45 * 60 * 1000).toISOString();
const resetLater = new Date(Date.now() + 3 * 3600 * 1000).toISOString();
setTimeout(() => {
  process.stdout.write(JSON.stringify({
    status: 'SUCCESS',
    plan: 'Pro secret@example.test',
    rawSecret: 'sk-test-secret-do-not-leak-123456',
    groups: [
      {
        name: 'Gemini Models',
        buckets: [
          { window: '5h', remaining_fraction: 0.74, reset_time: resetLater },
          { window: 'weekly', remaining_fraction: 0.14, reset_time: resetSoon }
        ]
      }
    ]
  }));
  process.exit(0);
}, 60);
`, { mode: 0o755 });
  await chmod(mockAgyBin, 0o755);

  const mockCodexBin = path.join(mockBinDir, 'mock-codex.mjs');
  await writeFile(mockCodexBin, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args[0] !== 'app-server') process.exit(9);
const n = Number(readFileSync(${JSON.stringify(codexCountFile)}, 'utf8') || '0') + 1;
writeFileSync(${JSON.stringify(codexCountFile)}, String(n));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  appendFileSync(${JSON.stringify(codexRpcFile)}, line + '\\n');
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-mock' } } }) + '\\n');
  } else if (msg.method === 'account/rateLimits/read') {
    const nowSec = Math.floor(Date.now() / 1000);
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        rateLimits: {
          limitId: 'codex',
          planType: 'Plus Bearer leaked_token_xyz',
          primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: nowSec + 7200 },
          secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: nowSec + 172800 }
        }
      }
    }) + '\\n');
  }
});
`, { mode: 0o755 });
  await chmod(mockCodexBin, 0o755);

  const screenshotDir = resolveScreenshotDir();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({
    userDataDir,
    projectRoot: projectDir,
    extraEnv: {
      ORCA_U6_MOCK_AGY_BIN: mockAgyBin,
      ORCA_U6_MOCK_CODEX_BIN: mockCodexBin,
    },
  });
  const child = spawnElectron(port, env, APP_ROOT);
  let cdp = null;

  try {
    const target = await waitForPageTarget(port, 45000);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });

    const booted = await cdp.eval(`(async () => {
      for (let i = 0; i < 200; i++) {
        if (typeof analyticsPanel !== 'undefined' && typeof layoutShell !== 'undefined' && Boolean(projectInfo?.rootPath)) return true;
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(booted, true, 'Electron app must boot cleanly');

    // 1. Default Electron sandbox + preload APIs check
    const sandbox = await cdp.eval(`({
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
      hasGetAccountQuotas: typeof window.desktop?.getAccountQuotas === 'function',
      hasQueryAccountQuota: typeof window.desktop?.queryAccountQuota === 'function',
      projectRoot: projectInfo?.rootPath || '',
    })`);
    assert.equal(sandbox.hasRequire, false);
    assert.equal(sandbox.hasProcess, false);
    assert.equal(sandbox.hasGetAccountQuotas, true);
    assert.equal(sandbox.hasQueryAccountQuota, true);
    assert.equal(sandbox.projectRoot, projectDir);

    // 2. Startup, sidebar click to analytics, local refresh, scope/days switches must trigger ZERO CLI queries!
    const idleCheck = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const initialSidebarHint = document.getElementById('sidebar-quota-hint')?.textContent || '';
      document.getElementById('sidebar-usage-pill').click();
      await wait(160);
      const analyticsVisible = !document.getElementById('view-analytics').classList.contains('hidden');
      document.getElementById('analytics-refresh-btn').click();
      await wait(120);
      document.querySelector('.analytics-range-btn[data-days="7"]')?.click();
      await wait(100);
      document.querySelector('.analytics-scope-btn[data-scope="all"]')?.click();
      await wait(100);
      document.querySelector('.analytics-scope-btn[data-scope="project"]')?.click();
      await wait(100);
      const agyStatusIdle = document.querySelector('[data-quota-provider="antigravity"] .quota-status-pill')?.textContent || '';
      const codexStatusIdle = document.querySelector('[data-quota-provider="codex"] .quota-status-pill')?.textContent || '';
      const unsupText = document.getElementById('analytics-quota-unsupported')?.textContent || '';
      return { initialSidebarHint, analyticsVisible, agyStatusIdle, codexStatusIdle, unsupText };
    })()`);

    assert.equal(idleCheck.analyticsVisible, true, 'clicking sidebar usage pill must open analytics view');
    assert.ok(idleCheck.initialSidebarHint.includes('手动'));
    assert.equal(idleCheck.agyStatusIdle, '未查询');
    assert.equal(idleCheck.codexStatusIdle, '未查询');
    assert.ok(idleCheck.unsupText.includes('Claude') && idleCheck.unsupText.includes('官方'));
    assert.equal(Number((await readFile(agyCountFile, 'utf8')).trim()), 0, 'startup/view-switch/local-refresh must spawn 0 agy CLIs');
    assert.equal(Number((await readFile(codexCountFile, 'utf8')).trim()), 0, 'startup/view-switch/local-refresh must spawn 0 codex CLIs');

    // 3. Manual Antigravity single-click MUST unlock button without switching view or querying Codex, align remaining bar widths, and second click MUST hit cache with feedback
    const agyFlow = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const btn = document.querySelector('[data-quota-query="antigravity"]');
      btn.click();
      // Wait for single click to settle WITHOUT switching views or clicking Codex
      for (let i = 0; i < 60; i++) {
        const curBtn = document.querySelector('[data-quota-query="antigravity"]');
        const statusTxt = document.querySelector('[data-quota-provider="antigravity"] .quota-status-pill')?.textContent || '';
        if (curBtn && !curBtn.disabled && statusTxt && statusTxt !== '未查询' && statusTxt !== '查询中…') break;
        await wait(50);
      }
      await wait(40);
      const btnAfterSingleClick = document.querySelector('[data-quota-query="antigravity"]');
      const unlockedAfterSingleClick = Boolean(btnAfterSingleClick && !btnAfterSingleClick.disabled);
      const statusAfterSingleClick = document.querySelector('[data-quota-provider="antigravity"] .quota-status-pill')?.textContent || '';
      const agyCardText = document.querySelector('[data-quota-provider="antigravity"]')?.textContent || '';
      const barWidths = [...document.querySelectorAll('[data-quota-provider="antigravity"] .quota-window-bar > i')].map(el => el.style.width);
      const barModes = [...document.querySelectorAll('[data-quota-provider="antigravity"] .quota-window-bar')].map(el => el.dataset.barMode);
      const sidebarHintAfterAgy = document.getElementById('sidebar-quota-hint')?.textContent || '';

      // Second click on unlocked button must hit 5-min cache & show cache feedback
      btnAfterSingleClick.click();
      await wait(120);
      const btnAfterSecondClick = document.querySelector('[data-quota-query="antigravity"]');
      const unlockedAfterSecondClick = Boolean(btnAfterSecondClick && !btnAfterSecondClick.disabled);
      const agyCardTextAfterCache = document.querySelector('[data-quota-provider="antigravity"]')?.textContent || '';

      // Direct concurrent IPC check also returns inFlight: false
      const [ipcA, ipcB] = await Promise.all([
        window.desktop.queryAccountQuota('antigravity'),
        window.desktop.queryAccountQuota('antigravity'),
      ]);
      return {
        unlockedAfterSingleClick,
        statusAfterSingleClick,
        barWidths,
        barModes,
        unlockedAfterSecondClick,
        ipcAOk: ipcA?.ok,
        ipcBOk: ipcB?.ok,
        ipcAInFlight: ipcA?.provider?.inFlight,
        ipcSnapInFlight: ipcA?.snapshot?.checkedProviders?.[0]?.inFlight,
        agyCardText,
        sidebarHintAfterAgy,
        agyCardTextAfterCache,
        ipcSerialized: JSON.stringify(ipcA),
      };
    })()`);

    assert.equal(agyFlow.unlockedAfterSingleClick, true, 'single click must unlock Antigravity button without switching views');
    assert.equal(agyFlow.statusAfterSingleClick, '用量 ≥80%');
    assert.deepEqual(agyFlow.barWidths, ['74%', '14%'], 'progress bar width must match displayed remaining percentage');
    assert.deepEqual(agyFlow.barModes, ['remaining', 'remaining']);
    assert.equal(agyFlow.unlockedAfterSecondClick, true, 'second click (cache hit) must keep button unlocked');
    assert.ok(agyFlow.agyCardTextAfterCache.includes('命中 5 分钟缓存'), 'second click must display cache hit feedback');
    assert.equal(agyFlow.ipcAOk, true);
    assert.equal(agyFlow.ipcBOk, true);
    assert.equal(agyFlow.ipcAInFlight, false);
    assert.equal(agyFlow.ipcSnapInFlight, false);
    assert.equal(Number((await readFile(agyCountFile, 'utf8')).trim()), 1, 'single click + cache hit must spawn agy ONLY ONCE');
    assert.equal(Number((await readFile(codexCountFile, 'utf8')).trim()), 0, 'querying agy must NOT query codex');
    assert.ok(agyFlow.agyCardText.includes('Gemini Models') && agyFlow.agyCardText.includes('剩余 74%') && agyFlow.agyCardText.includes('剩余 14%'));
    assert.ok(agyFlow.agyCardText.includes('≥80%'), '86% used window must show >=80% warning');
    assert.ok(agyFlow.agyCardText.includes('上次成功'));
    assert.ok(agyFlow.sidebarHintAfterAgy.includes('AGY') && agyFlow.sidebarHintAfterAgy.includes('14%'));
    assert.ok(!agyFlow.ipcSerialized.includes('sk-test-secret-do-not-leak'));
    assert.ok(!agyFlow.ipcSerialized.includes('secret@example.test'));
    assert.ok(!agyFlow.agyCardText.includes('sk-test-secret-do-not-leak'));
    assert.ok(!agyFlow.agyCardText.includes('secret@example.test'));

    // 4. Manual Codex read-only query + exhausted reminder + sidebar escalation + zero secret leak + RPC audit
    const codexFlow = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      document.querySelector('[data-quota-query="codex"]').click();
      for (let i = 0; i < 60; i++) {
        const pill = document.querySelector('[data-quota-provider="codex"] .quota-status-pill')?.textContent || '';
        if (pill && pill !== '未查询' && pill !== '查询中…') break;
        await wait(50);
      }
      await wait(40);
      const codexCardText = document.querySelector('[data-quota-provider="codex"]')?.textContent || '';
      const sidebarHintAfterCodex = document.getElementById('sidebar-quota-hint')?.textContent || '';
      const sidebarHasExhausted = document.getElementById('sidebar-usage-pill')?.classList.contains('has-quota-exhausted');
      const localKpisText = document.getElementById('analytics-kpis')?.textContent || '';
      return { codexCardText, sidebarHintAfterCodex, sidebarHasExhausted, localKpisText };
    })()`);

    assert.equal(Number((await readFile(codexCountFile, 'utf8')).trim()), 1);
    const rpcLines = (await readFile(codexRpcFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(rpcLines.map(m => m.method), ['initialize', 'initialized', 'account/rateLimits/read'], 'Codex query must be strictly read-only without starting conversations');
    assert.ok(codexFlow.codexCardText.includes('5 小时窗口') && codexFlow.codexCardText.includes('剩余 70%'));
    assert.ok(codexFlow.codexCardText.includes('7 天窗口') && codexFlow.codexCardText.includes('已耗尽'));
    assert.ok(!codexFlow.codexCardText.includes('leaked_token_xyz'));
    assert.ok(codexFlow.sidebarHintAfterCodex.includes('Codex') && codexFlow.sidebarHintAfterCodex.includes('耗尽'));
    assert.equal(codexFlow.sidebarHasExhausted, true);
    assert.ok(codexFlow.localKpisText.includes('8,400') && codexFlow.localKpisText.includes('$0.14'), 'local token/cost analytics must remain intact');

    // 4.5. Isolated panel UI test: failure unlock + recovery, 403 vs 429 labels, and local-only expiry transition (ZERO CLI polling!)
    const uiStateTransitions = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:600px;opacity:0.01;pointer-events:none;z-index:-1;';
      const viewClone = document.getElementById('view-analytics').cloneNode(true);
      viewClone.classList.remove('hidden');
      host.append(viewClone);
      document.body.append(host);
      const q = id => host.querySelector('#' + id);

      let queryCount = 0;
      let mode = '403';
      let snap = {
        checkedProviders: [
          {
            providerId: 'antigravity',
            providerName: 'Antigravity CLI',
            shortName: 'AGY',
            supported: true,
            sourceLabel: '官方 agy usage --json（只读）',
            status: 'idle',
            summaryText: '尚未查询',
            advisoryLevel: 'normal',
            planLabel: null,
            windows: [],
            lastSuccessAt: null,
            lastCheckedAt: null,
            expiresAt: null,
            nextAllowedAt: null,
            isStale: false,
            fromCache: false,
            inFlight: false,
          },
        ],
        unsupportedProviders: [],
        disclaimer: '仅本地测试',
      };

      const mockDesktop = {
        getUsageAnalytics: async () => ({ summary: { days: 14, totalTokens: 0, inputTokens: 0, outputTokens: 0, totalCostUsd: 0, todayCostUsd: 0, runCount: 0, totalTasks: 0, completedTasks: 0, failedTasks: 0, totalDeliveries: 0, acceptedDeliveries: 0 }, dailySeries: [], byAgent: [], topRuns: [], budget: {} }),
        getAccountQuotas: async () => snap,
        queryAccountQuota: async providerId => {
          queryCount += 1;
          await wait(25);
          const nowIso = new Date().toISOString();
          if (mode === '403') {
            snap = {
              ...snap,
              checkedProviders: [{
                ...snap.checkedProviders[0],
                status: 'forbidden',
                summaryText: 'Antigravity CLI 返回禁止访问（403）',
                lastCheckedAt: nowIso,
                nextAllowedAt: null,
                inFlight: false,
              }],
            };
            return { ok: false, provider: snap.checkedProviders[0], snapshot: snap };
          }
          const expIso = new Date(Date.now() + 140).toISOString();
          snap = {
            ...snap,
            checkedProviders: [{
              ...snap.checkedProviders[0],
              status: 'ok',
              summaryText: '已获取当前 CLI 登录态只读快照',
              advisoryLevel: 'normal',
              windows: [{ id: 'w1', label: 'Gemini · 5 小时窗口', remainingPercent: 80, usedPercent: 20, remainingCount: null, limitCount: null, resetAt: null, resetText: '2h', advisoryLevel: 'normal' }],
              lastSuccessAt: nowIso,
              lastCheckedAt: nowIso,
              expiresAt: expIso,
              nextAllowedAt: expIso,
              isStale: false,
              inFlight: false,
            }],
          };
          return { ok: true, provider: snap.checkedProviders[0], snapshot: snap };
        },
      };

      const ap = window.createAnalyticsPanel({
        el: q,
        desktop: mockDesktop,
        getProjectRoot: () => '',
        onOpenConversation: () => {},
        onSettingsUpdated: () => {},
      });

      try {
        await ap.refresh();
        // Click -> 403 failure unlocks button & shows distinct 403 pill
        q('analytics-quota-cards').querySelector('[data-quota-query="antigravity"]').click();
        await wait(80);
        const failPill = q('analytics-quota-cards').querySelector('.quota-status-pill')?.textContent || '';
        const failBtnDisabled = q('analytics-quota-cards').querySelector('[data-quota-query="antigravity"]').disabled;

        // Recover with ok response that expires in 140ms
        mode = 'ok_short_ttl';
        q('analytics-quota-cards').querySelector('[data-quota-query="antigravity"]').click();
        await wait(80);
        const okPillBeforeExpiry = q('analytics-quota-cards').querySelector('.quota-status-pill')?.textContent || '';
        const okBtnDisabled = q('analytics-quota-cards').querySelector('[data-quota-query="antigravity"]').disabled;
        const queriesBeforeExpiry = queryCount;

        // Stay on page past expiry (140ms) -> MUST transition locally to 已过期 WITHOUT polling CLI!
        await wait(240);
        const pillAfterExpiry = q('analytics-quota-cards').querySelector('.quota-status-pill')?.textContent || '';
        const cardTextAfterExpiry = q('analytics-quota-cards').textContent || '';
        const queriesAfterExpiry = queryCount;
        return { failPill, failBtnDisabled, okPillBeforeExpiry, okBtnDisabled, pillAfterExpiry, cardTextAfterExpiry, queriesBeforeExpiry, queriesAfterExpiry };
      } finally {
        host.remove();
      }
    })()`);

    assert.equal(uiStateTransitions.failPill, '禁止访问 (403)', '403 must render distinct forbidden pill');
    assert.equal(uiStateTransitions.failBtnDisabled, false, 'failed query must unlock button for recovery');
    assert.equal(uiStateTransitions.okPillBeforeExpiry, '正常');
    assert.equal(uiStateTransitions.okBtnDisabled, false);
    assert.equal(uiStateTransitions.pillAfterExpiry, '已过期', 'staying on page past expiresAt must flip to stale locally');
    assert.ok(uiStateTransitions.cardTextAfterExpiry.includes('剩余 80%') && uiStateTransitions.cardTextAfterExpiry.includes('旧快照'), 'expired card must keep old snapshot visible');
    assert.equal(uiStateTransitions.queriesAfterExpiry, uiStateTransitions.queriesBeforeExpiry, 'local expiry transition must trigger ZERO CLI polling');

    // 5. Responsive layout checks across 920, 1100 dual-pane, 1280, 1440 light & dark + SAVE_U6_SCREENSHOTS (quota- prefix)
    const scenes = [
      ['quota-verify-920-analytics-light', 920, 'light', 'analytics', false],
      ['quota-verify-920-analytics-dark', 920, 'dark', 'analytics', false],
      ['quota-verify-1100-dual-light', 1100, 'light', 'workspace', true],
      ['quota-verify-1280-analytics-dark', 1280, 'dark', 'analytics', false],
      ['quota-verify-1440-analytics-light', 1440, 'light', 'analytics', false],
    ];
    for (const [name, width, theme, view, openInsp] of scenes) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 2, mobile: false });
      const m = await cdp.eval(`(async () => {
        document.documentElement.dataset.theme = '${theme}';
        switchView('${view}');
        if (${openInsp}) showInspector?.(true);
        await new Promise(r => setTimeout(r, 150));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const pill = document.getElementById('sidebar-usage-pill');
        const hintEl = document.getElementById('sidebar-quota-hint');
        const sidebarRect = document.querySelector('.sidebar').getBoundingClientRect();
        const pillRect = pill.getBoundingClientRect();
        const hintRect = hintEl.getBoundingClientRect();
        const viewEl = document.getElementById('view-analytics');
        const qSec = document.getElementById('analytics-quota-section');
        const qRect = qSec ? qSec.getBoundingClientRect() : null;
        const clippedBtns = qSec && !viewEl.classList.contains('hidden')
          ? [...qSec.querySelectorAll('button')].filter(b => b.getBoundingClientRect().right > qRect.right + 1).length
          : 0;
        return {
          pillClipped: pillRect.right > sidebarRect.right + 1,
          hintVisibleInsidePill: hintRect.height >= 10 && hintRect.bottom <= pillRect.bottom + 1 && hintRect.right <= pillRect.right + 1,
          analyticsOverflowX: viewEl && !viewEl.classList.contains('hidden')
            ? Math.max(0, Math.round(viewEl.scrollWidth - viewEl.clientWidth))
            : 0,
          clippedBtns,
        };
      })()`);
      assert.equal(m.pillClipped, false, `${name} sidebar usage pill must not clip`);
      assert.equal(m.hintVisibleInsidePill, true, `${name} sidebar quota hint must fit visibly inside usage pill`);
      assert.equal(m.analyticsOverflowX, 0, `${name} analytics pane must not overflow horizontally`);
      assert.equal(m.clippedBtns, 0, `${name} quota buttons must not clip`);
      if (screenshotDir) {
        await cdp.screenshot(path.join(screenshotDir, `${name}.png`));
      }
    }
  } finally {
    await stopElectronChild(child, cdp);
    await removeTempDir(baseTmp);
  }
});
