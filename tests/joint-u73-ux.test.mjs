import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';

import {
  buildElectronTestEnv,
  CdpClient,
  getFreePort,
  removeTempDir,
  resolveTestTempRoot,
  spawnElectron,
  stopElectronChild,
  waitForBootReady,
  waitForPageTarget,
} from './electron-test-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function initTempGitRepo(baseDir) {
  const dir = path.join(baseDir, 'repo');
  mkdirSync(dir, { recursive: true });
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  writeFileSync(path.join(dir, 'README.md'), '# U7.3 Joint E2E\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return dir;
}

test('Real Electron U7.3 Joint E2E: review-next close -> normal detail open -> Esc restores Card 2 focus (not stale reviewReturnCardKey), single-layer Esc with filter, drawer tabs keyboard, live control event fan-out & zero accidental approval', { timeout: 90000 }, async () => {
  const runTmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u73-joint-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const projectRoot = initTempGitRepo(runTmpDir);
  mkdirSync(userDataDir, { recursive: true });

  await writeFile(path.join(userDataDir, 'app-settings.json'), JSON.stringify({
    theme: 'light',
    autoDispatchReady: false,
    desktopNotifications: false,
  }, null, 2));

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot });
  const child = spawnElectron(port, env, repoRoot);
  const rendererExceptions = [];
  let cdp = null;

  try {
    const pageTarget = await waitForPageTarget(port, 60000);
    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    cdp.ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params?.exceptionDetails || {};
          rendererExceptions.push(d.exception?.description || d.text || 'Renderer exception');
        }
      } catch {}
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
    const booted = await waitForBootReady(cdp, `Boolean(document.querySelector('.plugin-view-btn[data-plugin-id="task-board"]'))`);
    assert.ok(booted, 'Electron renderer did not boot cleanly');

    const res = await cdp.eval(`(async () => {
      const mod = await import('../plugins/task-board/view.mjs');
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;inset:0;z-index:999;background:#fff;display:flex;';
      document.body.appendChild(host);

      const futureIso = new Date(Date.now() + 600_000).toISOString();
      const resolveCalls = [];
      let emitEvt = null;

      const snap = {
        conversations: [
          { id: 'c-j1', title: '联合测试1', runId: 'r-j1' },
          { id: 'c-j2', title: '联合测试2', runId: 'r-j2' },
          { id: 'c-j3', title: '联合测试3', runId: 'r-j3' },
        ],
        tasks: [
          {
            taskId: 't-j1',
            runId: 'r-j1',
            conversationId: 'c-j1',
            conversationTitle: '联合测试1',
            state: 'WAITING_APPROVAL',
            objective: '审批卡1：逐项查看目标',
            pendingApproval: { id: 'ap-j1', runId: 'r-j1', taskId: 't-j1', kind: 'git_merge', title: '合并卡1', actionDigest: 'dig-j1', targetBranch: 'main' },
          },
          {
            taskId: 't-j2',
            runId: 'r-j2',
            conversationId: 'c-j2',
            conversationTitle: '联合测试2',
            state: 'FAILED',
            objective: '失败卡2：普通详情打开目标',
          },
          {
            taskId: 't-j3',
            runId: 'r-j3',
            conversationId: 'c-j3',
            conversationTitle: '联合测试3',
            state: 'RUNNING',
            objective: '执行卡3：实时控制事件同步目标',
          },
        ],
      };

      const runs = {
        'r-j1': {
          runId: 'r-j1',
          deliveryRound: 1,
          tasks: [snap.tasks[0]],
          approvals: [{ id: 'ap-j1', runId: 'r-j1', taskId: 't-j1', kind: 'git_merge', decision: 'pending', actionDigest: 'dig-j1', targetBranch: 'main', branch: 'feat/j1', expiresAt: futureIso, evidence: { hasAny: true, diff: { content: '+1' } } }],
          questions: [],
          artifacts: [],
        },
        'r-j2': { runId: 'r-j2', deliveryRound: 1, tasks: [snap.tasks[1]], approvals: [], questions: [], artifacts: [] },
        'r-j3': { runId: 'r-j3', deliveryRound: 1, tasks: [snap.tasks[2]], approvals: [], questions: [], artifacts: [] },
      };

      const ctrl = await mod.mount(host, {
        pluginId: 'task-board-joint-test',
        getContext: () => ({ activeConversationId: 'c-j1' }),
        getTaskSnapshot: async () => snap,
        getRunDetail: async rid => runs[rid] || null,
        getTaskStatus: async tid => snap.tasks.find(t => t.taskId === tid) || null,
        replayRunEvents: async () => ({ events: [], cursor: 0, hasMore: false }),
        listWorkHandoffs: async () => [],
        resolveApproval: async arg => { resolveCalls.push(arg); return {}; },
        subscribeTaskEvents: cb => { emitEvt = cb; return () => { emitEvt = null; }; },
      });

      host.querySelector('.tb-seg-btn[data-scope="all"]')?.click();
      await new Promise(r => setTimeout(r, 60));

      const hasBulkBtn = Boolean(host.querySelector('.tb-col-bulk-btn, button[data-action="bulk-approve-attention"]'));

      // Step 1: Click 逐项查看 -> opens Card 1 -> Close -> focuses Card 1
      const reviewBtn = host.querySelector('button[data-action="review-attention-next"]');
      reviewBtn?.click();
      await new Promise(r => setTimeout(r, 60));
      const openedReviewTitle = host.querySelector('.tb-drawer-title')?.textContent || '';
      host.querySelector('.tb-drawer-head-actions button[aria-label="关闭详情"]')?.click();
      await new Promise(r => setTimeout(r, 30));
      const card1 = host.querySelector('.tb-card[data-task-id="t-j1"]');
      const focusAfterReviewCloseIsCard1 = document.activeElement === card1;

      // Step 2: Now open ANOTHER card (Card 2) via normal detail button, then press Esc!
      // Focus MUST return to Card 2's trigger (NOT stale Card 1 reviewReturnCardKey!)
      const card2 = host.querySelector('.tb-card[data-task-id="t-j2"]');
      const card2DetailBtn = card2?.querySelector('[data-action="open-detail"]');
      card2DetailBtn?.focus();
      card2DetailBtn?.click();
      await new Promise(r => setTimeout(r, 60));
      const openedCard2Title = host.querySelector('.tb-drawer-title')?.textContent || '';
      const card2HasStaleApprove = Boolean(host.querySelector('[data-action="drawer-approve"], [data-action="drawer-confirm-merge"]'));

      // Verify drawer tab ArrowRight / End / Home keyboard navigation while open
      const tabOverview = host.querySelector('.tb-drawer-tab[data-tab="overview"]');
      tabOverview?.focus();
      tabOverview?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      const activeTabAfterRight = host.querySelector('.tb-drawer-tab.active')?.dataset?.tab;
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
      const activeTabAfterEnd = host.querySelector('.tb-drawer-tab.active')?.dataset?.tab;
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
      const activeTabAfterHome = host.querySelector('.tb-drawer-tab.active')?.dataset?.tab;

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 30));
      const drawerClosedAfterEsc = host.querySelector('.tb-drawer').classList.contains('hidden');
      const focusReturnedToCard2 = Boolean(card2 && card2.contains(document.activeElement));
      const focusStuckOnCard1 = Boolean(card1 && (document.activeElement === card1 || card1.contains(document.activeElement)));

      // Step 3: Single-layer Esc with active attention filter
      host.querySelector('[data-attention-filter="approval"]')?.click();
      await new Promise(r => setTimeout(r, 30));
      const card1DetailBtn = host.querySelector('.tb-card[data-task-id="t-j1"] [data-action="open-detail"]');
      card1DetailBtn?.click();
      await new Promise(r => setTimeout(r, 50));
      // 1st Esc closes drawer ONLY; attention filter stays 'approval'
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 30));
      const drawerClosedOnEsc1 = host.querySelector('.tb-drawer').classList.contains('hidden');
      const filterStillActiveOnEsc1 = Boolean(host.querySelector('[data-attention-filter="approval"].active'));
      // 2nd Esc clears attention filter back to 'all' (no active attention pill & all 3 cards restored)
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 30));
      const filterClearedOnEsc2 = !host.querySelector('[data-attention-filter].active') && host.querySelectorAll('.tb-card').length === 3;

      // Step 4: Live control event (task.control_paused + task.question_requested) reaches BOTH board AND open drawer timeline without duplicates
      host.querySelector('.tb-card[data-task-id="t-j3"] [data-action="open-detail"]')?.click();
      await new Promise(r => setTimeout(r, 50));
      host.querySelector('.tb-drawer-tab[data-tab="logs"]')?.click();
      await new Promise(r => setTimeout(r, 30));
      emitEvt?.({ eventId: 'ev-j3-pause', runId: 'r-j3', taskId: 't-j3', seq: 10, type: 'task.control_paused', payload: { reason: 'JOINT_PAUSE_SYNC' } });
      emitEvt?.({ eventId: 'ev-j3-pause', runId: 'r-j3', taskId: 't-j3', seq: 10, type: 'task.control_paused', payload: { reason: 'JOINT_PAUSE_SYNC' } });
      emitEvt?.({ eventId: 'ev-j3-q', runId: 'r-j3', taskId: 't-j3', seq: 11, type: 'task.question_requested', payload: { questionId: 'q-j3', question: 'JOINT_QUESTION_SYNC?' } });
      await new Promise(r => setTimeout(r, 60));
      const drawerLogText = host.querySelector('.tb-drawer-body')?.textContent || '';
      const pauseMatches = (drawerLogText.match(/JOINT_PAUSE_SYNC/g) || []).length;
      const questionMatches = (drawerLogText.match(/JOINT_QUESTION_SYNC\?/g) || []).length;

      ctrl.onHide();
      ctrl.unmount();
      host.remove();

      return {
        hasBulkBtn,
        openedReviewTitle,
        focusAfterReviewCloseIsCard1,
        openedCard2Title,
        card2HasStaleApprove,
        activeTabAfterRight,
        activeTabAfterEnd,
        activeTabAfterHome,
        drawerClosedAfterEsc,
        focusReturnedToCard2,
        focusStuckOnCard1,
        drawerClosedOnEsc1,
        filterStillActiveOnEsc1,
        filterClearedOnEsc2,
        pauseMatches,
        questionMatches,
        resolveCallCount: resolveCalls.length,
      };
    })()`);

    assert.equal(res.hasBulkBtn, false, 'Bulk approve button must remain removed');
    assert.ok(res.openedReviewTitle.includes('审批卡1'), `Review-next must open Card 1, got: ${res.openedReviewTitle}`);
    assert.equal(res.focusAfterReviewCloseIsCard1, true, 'Closing review-next drawer must restore focus to Card 1');
    assert.ok(res.openedCard2Title.includes('失败卡2'), `Normal detail click must open Card 2, got: ${res.openedCard2Title}`);
    assert.equal(res.card2HasStaleApprove, false, 'Card 2 must not inherit Card 1 approval action');
    assert.equal(res.activeTabAfterRight, 'logs');
    assert.equal(res.activeTabAfterEnd, 'evidence');
    assert.equal(res.activeTabAfterHome, 'overview');
    assert.equal(res.drawerClosedAfterEsc, true);
    assert.equal(res.focusReturnedToCard2, true, 'Esc after normal detail open must return focus to Card 2 trigger');
    assert.equal(res.focusStuckOnCard1, false, 'Normal detail open must NOT inherit stale reviewReturnCardKey (Card 1)');
    assert.equal(res.drawerClosedOnEsc1, true, 'First Esc must close drawer');
    assert.equal(res.filterStillActiveOnEsc1, true, 'First Esc must NOT clear attention filter while drawer was open');
    assert.equal(res.filterClearedOnEsc2, true, 'Second Esc must clear attention filter');
    assert.equal(res.pauseMatches, 1, 'Live task.control_paused must reach drawer timeline exactly once');
    assert.equal(res.questionMatches, 1, 'Live task.question_requested must reach drawer timeline exactly once');
    assert.equal(res.resolveCallCount, 0, 'Zero unintended approvals must occur');
    assert.deepEqual(rendererExceptions, [], `Renderer exceptions: ${rendererExceptions.join('; ')}`);
  } finally {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
    await stopElectronChild(child);
    await removeTempDir(runTmpDir);
  }
});

test('Real Electron U7.3 Joint Layout Geometry: 1100 dual-sidebar balanced 2x2 (no 3+1), 1280/1440 4-col, hideDone 3-col, single-col filter, drawer split & light/dark zero overflow', { timeout: 90000 }, async () => {
  const screenshotDir = String(process.env.SAVE_U73_JOINT_SCREENSHOTS || '').trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const runTmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u73-geom-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const projectRoot = initTempGitRepo(runTmpDir);
  mkdirSync(userDataDir, { recursive: true });

  await writeFile(path.join(userDataDir, 'app-settings.json'), JSON.stringify({
    theme: 'light',
    autoDispatchReady: false,
    desktopNotifications: false,
  }, null, 2));

  // Seed realistic tasks across all 4 columns (todo, running, attention, done)
  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'), { policy: { maxConcurrency: 4 } });
  let taskAttnId;
  try {
    const convId = randomUUID();
    seedStore.upsertConversation({ id: convId, title: 'U7.3 看板 1100 平衡栅格验证', projectRoot });
    const reqId = randomUUID();
    seedStore.reserve(reqId, convId, '平衡栅格验证', ['codex', 'claude']);
    const tasks = seedStore.record(
      '平衡栅格验证',
      [
        { id: 'g-todo', agentId: 'codex', roleName: '规划', kind: 'execute', mode: 'read-only', objective: '待办任务：补充指标文档', acceptance: 'ok', dependsOn: [] },
        { id: 'g-run', agentId: 'codex', roleName: '开发', kind: 'execute', mode: 'edit', objective: '执行中任务：重构并发事件回放', acceptance: 'ok', dependsOn: [] },
        { id: 'g-attn', agentId: 'claude', roleName: '发布', kind: 'execute', mode: 'edit', objective: '待审批任务：调整部署白名单', acceptance: 'ok', dependsOn: [] },
        { id: 'g-done', agentId: 'codex', roleName: '验证', kind: 'execute', mode: 'read-only', objective: '已完成任务：清理临时实验脚本', acceptance: 'ok', dependsOn: [] },
      ],
      reqId,
      { conversation: convId, projectRoot },
    );
    taskAttnId = tasks[2].taskId;
    seedStore.transitionTask(tasks[1].taskId, 'RUNNING', { waitingReason: '执行测试中' });
    seedStore.transitionTask(taskAttnId, 'RUNNING');
    seedStore.transitionTask(taskAttnId, 'WAITING_APPROVAL', { waitingReason: '等待人工审批' });
    seedStore.createApproval({
      runId: tasks[2].runId,
      taskId: taskAttnId,
      kind: 'permission',
      title: '修改 deploy/allowlist.json',
      description: '申请更新部署白名单配置',
      payload: { command: 'edit deploy/allowlist.json' },
    });
    seedStore.transitionTask(tasks[3].taskId, 'RUNNING');
    seedStore.transitionTask(tasks[3].taskId, 'SUCCEEDED', { result: '清理完成' });
  } finally {
    seedStore.db.close();
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot });
  const child = spawnElectron(port, env, repoRoot);
  const rendererExceptions = [];
  let cdp = null;

  try {
    const pageTarget = await waitForPageTarget(port, 60000);
    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    cdp.ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params?.exceptionDetails || {};
          rendererExceptions.push(d.exception?.description || d.text || 'Renderer exception');
        }
      } catch {}
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
    const booted = await waitForBootReady(cdp, `Boolean(document.querySelector('.plugin-view-btn[data-plugin-id="task-board"]'))`);
    assert.ok(booted, 'Electron renderer did not boot cleanly');

    await cdp.eval(`document.querySelector('.plugin-view-btn[data-plugin-id="task-board"]').click()`);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const ready = await cdp.eval(`Boolean(document.querySelector('.tb-root') && document.querySelectorAll('.tb-card').length >= 4)`);
      if (ready) break;
      await new Promise(r => setTimeout(r, 80));
    }

    const measureGrid = async () => cdp.eval(`(() => {
      const root = document.querySelector('.tb-root');
      const body = root.querySelector('.tb-body');
      const grid = root.querySelector('.tb-columns-grid');
      const drawer = root.querySelector('.tb-drawer');
      const cols = [...grid.querySelectorAll('.tb-column:not(.hidden)')].map(c => {
        const r = c.getBoundingClientRect();
        return {
          id: c.dataset.column,
          left: Math.round(r.left),
          right: Math.round(r.right),
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          width: Math.round(r.width),
          height: Math.round(r.height),
        };
      });
      // Group columns into visual rows by top coordinate (within 12px tolerance)
      const rows = [];
      for (const c of cols) {
        let row = rows.find(r => Math.abs(r.top - c.top) <= 12);
        if (!row) { row = { top: c.top, cols: [] }; rows.push(row); }
        row.cols.push(c);
      }
      rows.sort((a, b) => a.top - b.top);
      const attnReviewBtn = root.querySelector('.tb-column[data-column="attention"] .tb-col-review-btn:not(.hidden)');
      const attnCountEl = root.querySelector('.tb-column[data-column="attention"] .tb-column-count');
      const attnCountRect = attnCountEl?.getBoundingClientRect();
      return {
        bodyW: Math.round(body.getBoundingClientRect().width),
        drawerVisible: Boolean(drawer && !drawer.classList.contains('hidden')),
        drawerW: drawer && !drawer.classList.contains('hidden') ? Math.round(drawer.getBoundingClientRect().width) : 0,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        tbOverflowX: root.scrollWidth > root.clientWidth + 1,
        bodyOverflowX: body.scrollWidth > body.clientWidth + 1,
        rowCounts: rows.map(r => r.cols.length),
        cols,
        hasReviewBtn: Boolean(attnReviewBtn),
        attnCountVisuallyHidden: Boolean(attnCountRect && attnCountRect.width <= 2 && attnCountRect.height <= 2),
        attnCountTextAccessible: Boolean(attnCountEl && attnCountEl.textContent.trim().length > 0),
      };
    })()`);

    const setViewportAndTheme = async (width, height, theme, dualSidebar = true) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
      await cdp.eval(`(() => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        const sb = document.querySelector('#sidebar, .sidebar');
        if (sb) sb.classList.toggle('collapsed', ${JSON.stringify(!dualSidebar)});
      })()`);
      await new Promise(r => setTimeout(r, 180));
    };

    // 1. 1100x800 dual-sidebar light (4 columns visible): MUST be balanced 2x2 (NO 3+1!)
    await setViewportAndTheme(1100, 800, 'light', true);
    const g1100Light = await measureGrid();
    assert.deepEqual(g1100Light.rowCounts, [2, 2], `1100 dual-sidebar 4 columns must form balanced 2x2 (not 3+1), got rowCounts=${JSON.stringify(g1100Light.rowCounts)} bodyW=${g1100Light.bodyW}`);
    assert.equal(g1100Light.overflowX, false);
    assert.equal(g1100Light.tbOverflowX, false);
    assert.equal(g1100Light.bodyOverflowX, false);
    assert.ok(Math.abs(g1100Light.cols[0].width - g1100Light.cols[1].width) <= 4, 'Top 2 columns in 2x2 must share equal width');
    assert.ok(Math.abs(g1100Light.cols[2].width - g1100Light.cols[3].width) <= 4, 'Bottom 2 columns in 2x2 must share equal width');
    assert.ok(g1100Light.cols[0].width >= 340, `2x2 columns at 1100 should have generous width (>=340px), got ${g1100Light.cols[0].width}`);
    assert.equal(g1100Light.hasReviewBtn, true);
    assert.equal(g1100Light.attnCountVisuallyHidden, true, 'Duplicate count beside 逐项查看 (N) should be visually decluttered');
    assert.equal(g1100Light.attnCountTextAccessible, true, 'Accessible count text must remain in DOM');
    if (screenshotDir) {
      const png = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(path.join(screenshotDir, 'joint-1100-2x2-light.png'), Buffer.from(png.data, 'base64'));
    }

    // 2. 1100x800 dual-sidebar dark: verify dark theme & zero overflow
    await setViewportAndTheme(1100, 800, 'dark', true);
    const g1100Dark = await measureGrid();
    assert.deepEqual(g1100Dark.rowCounts, [2, 2]);
    assert.equal(g1100Dark.overflowX, false);
    assert.equal(g1100Dark.bodyOverflowX, false);

    // 3. 1100x800 dual-sidebar + hideDone (3 visible columns): MUST keep balanced 3 columns on 1 row!
    await setViewportAndTheme(1100, 800, 'light', true);
    await cdp.eval(`document.querySelector('.tb-chip-toggle[data-action="hide-done"], button.tb-chip-toggle')?.click()`);
    await new Promise(r => setTimeout(r, 120));
    const g1100HideDone = await measureGrid();
    assert.deepEqual(g1100HideDone.rowCounts, [3], `1100 hideDone must keep 3 balanced columns, got ${JSON.stringify(g1100HideDone.rowCounts)}`);
    assert.equal(g1100HideDone.bodyOverflowX, false);
    // Toggle hideDone back off
    await cdp.eval(`document.querySelector('.tb-chip-toggle[data-action="hide-done"], button.tb-chip-toggle')?.click()`);
    await new Promise(r => setTimeout(r, 120));

    // 4. Single-column filter via KPI pill -> full available width
    await cdp.eval(`document.querySelector('.tb-kpi-pill[data-kpi="attention"]')?.click()`);
    await new Promise(r => setTimeout(r, 120));
    const g1100Single = await measureGrid();
    assert.deepEqual(g1100Single.rowCounts, [1]);
    assert.ok(g1100Single.cols[0].width >= g1100Single.bodyW - 8, `Single filtered column must use full available width (${g1100Single.cols[0].width} vs ${g1100Single.bodyW})`);
    // Clear single-column filter
    await cdp.eval(`document.querySelector('.tb-kpi-pill[data-kpi="attention"]')?.click()`);
    await new Promise(r => setTimeout(r, 120));

    // 5. 1100x800 dual-sidebar + Drawer open (light & dark): clean non-overflowing split!
    await cdp.eval(`document.querySelector('.tb-card[data-task-id="${taskAttnId}"] [data-action="open-detail"]')?.click()`);
    await new Promise(r => setTimeout(r, 200));
    const g1100DrawerLight = await measureGrid();
    assert.equal(g1100DrawerLight.drawerVisible, true);
    assert.ok(g1100DrawerLight.drawerW >= 300, `Drawer width should stay readable (>=300px), got ${g1100DrawerLight.drawerW}`);
    assert.equal(g1100DrawerLight.overflowX, false);
    assert.equal(g1100DrawerLight.tbOverflowX, false);
    assert.equal(g1100DrawerLight.bodyOverflowX, false);
    assert.ok(g1100DrawerLight.rowCounts.every(n => n === 1 || n === 2), `Drawer split must never produce 3+1, got ${JSON.stringify(g1100DrawerLight.rowCounts)}`);
    if (screenshotDir) {
      const png = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(path.join(screenshotDir, 'joint-1100-drawer-light.png'), Buffer.from(png.data, 'base64'));
    }

    await setViewportAndTheme(1100, 800, 'dark', true);
    const g1100DrawerDark = await measureGrid();
    assert.equal(g1100DrawerDark.drawerVisible, true);
    assert.equal(g1100DrawerDark.overflowX, false);
    assert.equal(g1100DrawerDark.bodyOverflowX, false);
    if (screenshotDir) {
      const png = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(path.join(screenshotDir, 'joint-1100-drawer-dark.png'), Buffer.from(png.data, 'base64'));
    }

    // Close drawer, check 1280x840 & 1440x900 dual-sidebar -> full 4 columns on 1 row!
    await cdp.eval(`document.querySelector('.tb-drawer-head-actions button[aria-label="关闭详情"]')?.click()`);
    await setViewportAndTheme(1280, 840, 'dark', true);
    const g1280 = await measureGrid();
    assert.deepEqual(g1280.rowCounts, [4], `1280 dual-sidebar must render 4 columns on 1 row, got ${JSON.stringify(g1280.rowCounts)} (bodyW=${g1280.bodyW})`);
    assert.equal(g1280.overflowX, false);
    assert.equal(g1280.bodyOverflowX, false);
    if (screenshotDir) {
      const png = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(path.join(screenshotDir, 'joint-1280-4col-dark.png'), Buffer.from(png.data, 'base64'));
    }

    await setViewportAndTheme(1440, 900, 'light', true);
    const g1440 = await measureGrid();
    assert.deepEqual(g1440.rowCounts, [4], `1440 dual-sidebar must render 4 columns on 1 row, got ${JSON.stringify(g1440.rowCounts)}`);
    assert.equal(g1440.overflowX, false);

    assert.deepEqual(rendererExceptions, [], `Renderer exceptions: ${rendererExceptions.join('; ')}`);
  } finally {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
    await stopElectronChild(child);
    await removeTempDir(runTmpDir);
  }
});
