import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { TaskStore } from '../runtime/task-store.mjs';
import { WORKFLOW_MODE_ORCHESTRATION } from '../runtime/orchestration-directive.mjs';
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

const APP_ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixturePath = path.join(APP_ROOT, 'tests', 'fixtures', 'orchestration-control-acp-fixture.mjs');

function initTempGitRepo(baseDir) {
  const dir = path.join(baseDir, 'repo');
  mkdirSync(dir, { recursive: true });
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@local.invalid']);
  git(['config', 'user.name', 'Test Local']);
  writeFileSync(path.join(dir, 'README.md'), '# U7 State Consistency E2E\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return dir;
}

async function waitForEval(cdp, expression, { timeoutMs = 25000, intervalMs = 60, label = 'eval condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await cdp.eval(expression);
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('U7 State Consistency: pause_requested vs PAUSED unit contract across sidebar-model & unread store', async () => {
  const sidebarModelSrc = await readFile(path.join(APP_ROOT, 'ui/sidebar-model.js'), 'utf8');
  const thisTestSrc = await readFile(path.join(APP_ROOT, 'tests/tree-u7-control.test.mjs'), 'utf8');
  const forbiddenPathPattern = new RegExp(`/${'Volumes'}/|/${'Users'}/`);
  assert.doesNotMatch(thisTestSrc, forbiddenPathPattern, 'Test must not contain hardcoded machine paths');

  const sandbox = { window: {}, globalThis: {} };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(sidebarModelSrc, sandbox);
  const api = sandbox.SuperAgentSidebar;

  const taskPauseReq = { taskId: 't1', runId: 'r1', roleName: '前端工程师', state: 'RUNNING', attemptState: 'RUNNING', pauseState: 'pause_requested' };
  const taskPaused = { taskId: 't1', runId: 'r1', roleName: '前端工程师', state: 'RUNNING', attemptState: 'PAUSED' };
  const taskResumed = { taskId: 't1', runId: 'r1', roleName: '前端工程师', state: 'RUNNING', attemptState: 'RUNNING' };

  assert.equal(api.resolveTaskPauseState(taskPauseReq), 'pause_requested');
  assert.equal(api.resolveTaskPauseState(taskPaused), 'paused');
  assert.equal(api.resolveTaskPauseState(taskResumed), 'none');

  // pause_requested must NOT pretend to be paused
  const metaReq = api.deriveSubtaskDisplayMeta(taskPauseReq);
  assert.equal(metaReq.statusTag, '已请求暂停');
  const threadReq = api.deriveThreadState({ id: 'c1', runId: 'r1', plan: [taskPauseReq] });
  assert.equal(threadReq.group, 'active');
  assert.match(threadReq.dot, /running pulse/);
  assert.match(threadReq.subtitle, /已请求暂停/);
  const progReq = api.deriveLiveRunProgress({ id: 'c1', runId: 'r1', plan: [taskPauseReq] });
  assert.equal(progReq.pillText, '已请求暂停');
  assert.match(progReq.dotCls, /running pulse/);
  assert.equal(progReq.canStop, true);

  // Genuine PAUSED (task.state=RUNNING, attemptState=PAUSED) must show 已暂停 with zero pulse dot and keep canStop
  const metaPaused = api.deriveSubtaskDisplayMeta(taskPaused);
  assert.equal(metaPaused.statusTag, '已暂停');
  assert.equal(metaPaused.statusTone, 'warn');
  const threadPaused = api.deriveThreadState({ id: 'c1', runId: 'r1', plan: [taskPaused] });
  assert.equal(threadPaused.badge, '已暂停');
  assert.equal(threadPaused.dot, 'waiting');
  assert.doesNotMatch(threadPaused.dot, /pulse/);
  const progPaused = api.deriveLiveRunProgress({ id: 'c1', runId: 'r1', plan: [taskPaused] });
  assert.equal(progPaused.pillText, '已暂停');
  assert.equal(progPaused.dotCls, 'roster-dot waiting');
  assert.doesNotMatch(progPaused.dotCls, /pulse/);
  assert.equal(progPaused.canStop, true);

  // Unread store: ignore pause_requested, record real pause boundary when not at bottom, reset burst on resume
  const store = api.createSidebarTreeUnreadStore();
  assert.equal(store.recordLiveEvent({ eventId: 'pr-1', type: 'task.control_pause_requested', taskId: 't1', runId: 'r1', payload: {} }, { convId: 'c1', runId: 'r1', isReadingAtBottom: false }), false);
  assert.equal(store.recordLiveEvent({ eventId: 'p-1', type: 'task.control_paused', taskId: 't1', runId: 'r1', payload: {} }, { convId: 'c1', runId: 'r1', isReadingAtBottom: false }), true);
  assert.equal(store.getTaskUnread('c1', 'r1', 't1').count, 1);
  assert.equal(store.recordLiveEvent({ eventId: 'res-1', type: 'task.control_resumed', taskId: 't1', runId: 'r1', payload: {} }, { convId: 'c1', runId: 'r1', isReadingAtBottom: false }), false);
  assert.equal(store.recordLiveEvent({ eventId: 'm-1', type: 'message.delta', taskId: 't1', runId: 'r1', payload: { text: '继续后的新回复' } }, { convId: 'c1', runId: 'r1', isReadingAtBottom: false }), true);
  assert.equal(store.getTaskUnread('c1', 'r1', 't1').count, 2);
});

test('Real Electron U7 Cross-Feature: sidebar tree -> native ACP running subtask -> pause_requested -> boundary PAUSED -> parent return -> sibling switch -> resume & isolation', { timeout: 120000 }, async () => {
  const screenshotDir = String(process.env.SAVE_U7_SCREENSHOTS || '').trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const runTmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u7-state-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const projectRoot = initTempGitRepo(runTmpDir);
  const worktreeDir = path.join(runTmpDir, 'worktrees');
  const gateA1 = path.join(runTmpDir, 'gate-a1.flag');
  const gateB1 = path.join(runTmpDir, 'gate-b1.flag');
  const gateCancelA = path.join(runTmpDir, 'gate-cancel-a.flag');
  const gateCancelB = path.join(runTmpDir, 'gate-cancel-b.flag');
  const traceA = path.join(runTmpDir, 'trace-a.json');
  const traceB = path.join(runTmpDir, 'trace-b.json');
  const traceCancelA = path.join(runTmpDir, 'trace-cancel-a.json');
  const traceCancelB = path.join(runTmpDir, 'trace-cancel-b.json');

  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });

  await writeFile(path.join(userDataDir, 'app-settings.json'), JSON.stringify({
    theme: 'dark',
    worktreeRootMode: 'custom',
    customWorktreeDir: worktreeDir,
    autoDispatchReady: false,
    desktopNotifications: false,
  }, null, 2));

  await writeFile(path.join(userDataDir, 'providers.json'), JSON.stringify({
    customInstances: [
      {
        id: 'u7-state-alpha',
        name: '暂停联调工程师',
        vendor: 'TestACP',
        command: process.execPath,
        args: [fixturePath, '--vendor=u7-state-alpha', `--turn1-gate-file=${gateA1}`, `--trace-file=${traceA}`],
        defaultMode: 'read-only',
        enabled: true,
      },
      {
        id: 'u7-state-beta',
        name: '并行对照工程师',
        vendor: 'TestACP',
        command: process.execPath,
        args: [fixturePath, '--vendor=u7-state-beta', `--turn1-gate-file=${gateB1}`, `--trace-file=${traceB}`],
        defaultMode: 'read-only',
        enabled: true,
      },
      {
        id: 'u7-state-cancel-a',
        name: '暂停取消目标工程师',
        vendor: 'TestACP',
        command: process.execPath,
        args: [fixturePath, '--vendor=u7-state-cancel-a', `--turn1-gate-file=${gateCancelA}`, `--trace-file=${traceCancelA}`],
        defaultMode: 'read-only',
        enabled: true,
      },
      {
        id: 'u7-state-cancel-b',
        name: '未受影响兄弟工程师',
        vendor: 'TestACP',
        command: process.execPath,
        args: [fixturePath, '--vendor=u7-state-cancel-b', `--turn1-gate-file=${gateCancelB}`, `--trace-file=${traceCancelB}`],
        defaultMode: 'read-only',
        enabled: true,
      },
    ],
  }, null, 2), { mode: 0o600 });

  const convMain = randomUUID();
  const convCancel = randomUUID();
  let runMainId;
  let taskAId;
  let taskBId;
  let taskCancelAId;
  let taskCancelBId;

  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'), { policy: { maxConcurrency: 4 } });
  try {
    seedStore.upsertConversation({ id: convMain, title: 'U7 跨功能暂停与会话树一致性联调', projectRoot });
    seedStore.addMessage({
      conversationId: convMain,
      runId: null,
      role: 'user',
      content: '/orchestration 验证原生 ACP 暂停态在侧栏、主工作区和阅读器之间完全一致',
      metadata: { kind: 'direct_user', orchestrationMode: true },
    });
    const tasks = seedStore.record('验证原生 ACP 暂停态一致性与多子任务隔离', [
      {
        id: 'pause_alpha_01',
        agentId: 'u7-state-alpha',
        agent: '暂停联调工程师',
        roleName: '暂停联调',
        kind: 'execute',
        mode: 'read-only',
        objective: '验证请求暂停、轮次边界真实暂停及恢复执行的状态一致性',
        acceptance: '暂停态无运行计时与脉冲，恢复后完成第2轮',
        dependsOn: [],
      },
      {
        id: 'sibling_beta_02',
        agentId: 'u7-state-beta',
        agent: '并行对照工程师',
        roleName: '并行对照',
        kind: 'execute',
        mode: 'read-only',
        objective: '验证切换并行子任务时的独立草稿、未读计数与状态隔离',
        acceptance: '不受另一子任务草稿或暂停态干扰',
        dependsOn: [],
      },
    ], null, { conversation: convMain, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    runMainId = tasks[0].runId;
    taskAId = tasks[0].taskId;
    taskBId = tasks[1].taskId;

    // Second conversation: cancel a genuinely paused task via real visible roster stop button without impacting running sibling
    seedStore.upsertConversation({ id: convCancel, title: 'U7 暂停态单任务取消与兄弟隔离验证', projectRoot });
    seedStore.addMessage({
      conversationId: convCancel,
      runId: null,
      role: 'user',
      content: '/orchestration 验证暂停期间取消单个子任务不影响兄弟任务继续完成',
      metadata: { kind: 'direct_user', orchestrationMode: true },
    });
    const cancelTasks = seedStore.record('验证暂停期间取消目标且兄弟任务不受影响', [
      {
        id: 'cancel_paused_01',
        agentId: 'u7-state-cancel-a',
        agent: '暂停取消目标工程师',
        roleName: '取消目标',
        kind: 'execute',
        mode: 'read-only',
        objective: '到达暂停边界后通过流水线行停止按钮取消本任务',
        acceptance: '仅目标任务取消',
        dependsOn: [],
      },
      {
        id: 'cancel_sibling_02',
        agentId: 'u7-state-cancel-b',
        agent: '未受影响兄弟工程师',
        roleName: '兄弟任务',
        kind: 'execute',
        mode: 'read-only',
        objective: '目标取消期间持续运行并独立完成',
        acceptance: '不受目标取消影响，正常 SUCCEEDED',
        dependsOn: [],
      },
    ], null, { conversation: convCancel, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    taskCancelAId = cancelTasks[0].taskId;
    taskCancelBId = cancelTasks[1].taskId;
  } finally {
    seedStore.db.close();
  }

  await writeFile(path.join(userDataDir, 'settings.json'), JSON.stringify({
    recentProjects: [projectRoot],
    activeProjectRoot: projectRoot,
    theme: 'dark',
    inspectorOpen: false,
  }, null, 2));

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot });
  const child = spawnElectron(port, env, APP_ROOT);
  let cdp = null;
  const consoleErrors = [];
  const pageErrors = [];

  try {
    const page = await waitForPageTarget(port, 60000);
    cdp = new CdpClient(page.webSocketDebuggerUrl);
    cdp.ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          consoleErrors.push((msg.params.args || []).map(a => a.value ?? a.description).join(' '));
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params?.exceptionDetails || {};
          pageErrors.push(d.exception?.description || d.text || 'exception');
        }
      } catch {}
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });

    const ready = await waitForBootReady(
      cdp,
      `Boolean(document.getElementById('threads') && typeof drafts !== 'undefined' && drafts.some(d => d.id === ${JSON.stringify(convMain)}) && typeof agentThreadReader === 'object' && agentThreadReader)`,
      25000,
    );
    assert.ok(ready, 'Electron renderer did not boot with U7 state fixtures');

    // 1. Open Conv Main, write unsent main draft, expand sidebar tree, dispatch native ACP Task A
    await cdp.eval(`(async () => {
      const target = drafts.find(d => d.id === ${JSON.stringify(convMain)});
      await openDraft(target);
      const ta = document.getElementById('draft');
      ta.value = '主会话独立草稿（不得丢失）';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const expBtn = document.querySelector('[data-thread-id="${convMain}"] .thread-expand-btn');
      if (expBtn && expBtn.getAttribute('aria-expanded') !== 'true') expBtn.click();
      await window.desktop.dispatch(${JSON.stringify(taskAId)});
      await refreshActiveRun();
    })()`);

    // Wait until Task A is visibly RUNNING in sidebar with live elapsed timer and pulsing dot
    const runningCheck = await waitForEval(
      cdp,
      `(() => {
        const subA = document.querySelector('[data-thread-id="${convMain}"] .subthread-item[data-task-id="${taskAId}"]');
        if (!subA) return null;
        const dotCls = subA.querySelector('.roster-dot')?.className || '';
        const meta = subA.querySelector('.subthread-meta');
        if (dotCls.includes('running') && dotCls.includes('pulse') && meta?.dataset?.elapsedStart) {
          return { dotCls, elapsedStart: meta.dataset.elapsedStart, metaText: meta.textContent.trim() };
        }
        return null;
      })()`,
      { label: 'Task A running in sidebar tree' },
    );
    assert.ok(runningCheck.elapsedStart, 'Running Task A in sidebar must have live elapsed timer');

    // 2. Enter running Task A directly from sidebar tree -> write isolated subthread draft -> click Request Pause
    await cdp.eval(`(() => {
      document.querySelector('[data-thread-id="${convMain}"] .subthread-item[data-task-id="${taskAId}"]')?.click();
      return true;
    })()`);

    await waitForEval(
      cdp,
      `Boolean(agentThreadReader.isOpen() && agentThreadReader.getState().taskId === ${JSON.stringify(taskAId)} && document.getElementById('agent-thread-pause-btn') && !document.getElementById('agent-thread-pause-btn').classList.contains('hidden'))`,
      { label: 'Task A opened via sidebar with pause button visible' },
    );

    await cdp.eval(`(() => {
      const inp = document.getElementById('agent-thread-control-input');
      inp.value = 'TaskA 恢复后补充指令：核对边界日志';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('agent-thread-pause-btn').click();
      return true;
    })()`);

    // Verify pause_requested: MUST NOT pretend to be already paused across reader, sidebar, or workspace!
    const pauseReqCheck = await waitForEval(
      cdp,
      `(() => {
        const subA = document.querySelector('[data-thread-id="${convMain}"] .subthread-item[data-task-id="${taskAId}"]');
        const pill = document.getElementById('agent-thread-status-pill')?.textContent?.trim() || '';
        if (!subA || subA.dataset.pauseState !== 'pause_requested' || !pill.includes('已请求暂停')) return null;
        const subADot = subA.querySelector('.roster-dot')?.className || '';
        const subARole = subA.querySelector('.subthread-role')?.textContent?.trim() || '';
        const subAElapsed = Boolean(subA.querySelector('.subthread-meta')?.dataset?.elapsedStart);
        const summaryText = document.getElementById('plan-summary')?.textContent?.trim() || '';
        const pipeTitle = document.getElementById('pipeline-head-title')?.textContent?.trim() || '';
        const parentBadge = document.querySelector('[data-thread-id="${convMain}"] .thread-badge:not(.hidden)')?.textContent?.trim() || '';
        return { pill, subADot, subARole, subAElapsed, summaryText, pipeTitle, parentBadge };
      })()`,
      { label: 'pause_requested reflected honestly without pretending paused' },
    );
    assert.ok(pauseReqCheck.pill.includes('已请求暂停'));
    assert.ok(pauseReqCheck.subADot.includes('pulse'), 'pause_requested must stay running/pulsing until real boundary');
    assert.ok(pauseReqCheck.subARole.includes('已请求暂停'), `Sidebar child must show 已请求暂停 (got ${pauseReqCheck.subARole})`);
    assert.equal(pauseReqCheck.subAElapsed, true, 'pause_requested is still running and keeps live timer until boundary');
    assert.notEqual(pauseReqCheck.parentBadge, '已暂停', 'pause_requested must NOT pretend parent is already paused');
    assert.ok(pauseReqCheck.summaryText.includes('已请求暂停') && !pauseReqCheck.summaryText.includes('已暂停（'), `Summary must show 已请求暂停 (got ${pauseReqCheck.summaryText})`);
    assert.ok(pauseReqCheck.pipeTitle.includes('已请求暂停'), `Pipeline header must show 已请求暂停 (got ${pauseReqCheck.pipeTitle})`);

    // 3. Release Turn 1 gate -> real cooperative boundary PAUSED -> verify ALL surfaces converge to 已暂停 with ZERO pulse & ZERO running timer!
    writeFileSync(gateA1, 'go', 'utf8');

    const pausedCheck = await waitForEval(
      cdp,
      `(() => {
        const subA = document.querySelector('[data-thread-id="${convMain}"] .subthread-item[data-task-id="${taskAId}"]');
        const pill = document.getElementById('agent-thread-status-pill')?.textContent?.trim() || '';
        const parentBadge = document.querySelector('[data-thread-id="${convMain}"] .thread-badge:not(.hidden)')?.textContent?.trim() || '';
        if (!subA || subA.dataset.pauseState !== 'paused' || !pill.includes('已暂停') || parentBadge !== '已暂停') return null;

        const subADot = subA.querySelector('.roster-dot')?.className || '';
        const subAMeta = subA.querySelector('.subthread-meta');
        const subAMetaText = subAMeta?.textContent?.trim() || '';
        const subAHasElapsedAttr = Boolean(subAMeta?.dataset?.elapsedStart);

        const parentDot = document.querySelector('[data-thread-id="${convMain}"] .thread-dot')?.className || '';
        const summaryText = document.getElementById('plan-summary')?.textContent?.trim() || '';
        const summaryDot = document.getElementById('exec-summary-dot')?.className || '';
        const pipeTitle = document.getElementById('pipeline-head-title')?.textContent?.trim() || '';
        const pipeOrb = document.getElementById('pipeline-status-orb')?.className || '';
        const primaryChipText = document.getElementById('run-primary-slot')?.textContent?.trim() || '';
        const rosterRowA = document.querySelector('#agents-roster [data-task-id="${taskAId}"]');
        const rosterStateText = rosterRowA?.querySelector('.pipeline-state')?.textContent?.trim() || '';
        const rosterHasElapsed = Boolean(rosterRowA?.querySelector('[data-elapsed-start]'));
        const detailEl = document.getElementById('agent-detail');
        const detailText = detailEl?.textContent || '';
        const detailHasElapsed = Boolean(detailEl?.querySelector('[data-elapsed-start]'));
        const rosterHasStopBtn = Boolean(rosterRowA?.querySelector('button[data-action="stop"]'));
        const assignLabel = document.getElementById('assign-label')?.textContent?.trim() || '';
        const composerBusy = Boolean(document.getElementById('composer-box')?.classList.contains('is-busy'));
        const stopTurnVisible = !document.getElementById('btn-stop-turn')?.classList.contains('hidden');
        const resumeBtnVisible = !document.getElementById('agent-thread-resume-btn')?.classList.contains('hidden');

        return {
          pill,
          subADot,
          subAMetaText,
          subAHasElapsedAttr,
          parentBadge,
          parentDot,
          summaryText,
          summaryDot,
          pipeTitle,
          pipeOrb,
          primaryChipText,
          rosterStateText,
          rosterHasElapsed,
          detailHasPaused: detailText.includes('已暂停'),
          detailHasElapsed,
          rosterHasStopBtn,
          assignLabel,
          composerBusy,
          stopTurnVisible,
          resumeBtnVisible,
        };
      })()`,
      { label: 'Task A real boundary PAUSED across sidebar, workspace & reader' },
    );

    assert.equal(pausedCheck.subAMetaText, '已暂停');
    assert.equal(pausedCheck.subAHasElapsedAttr, false, 'Paused sidebar child must NOT have running data-elapsed-start');
    assert.equal(pausedCheck.subADot.includes('pulse'), false, 'Paused sidebar child dot must NOT pulse');
    assert.equal(pausedCheck.parentBadge, '已暂停');
    assert.equal(pausedCheck.parentDot.includes('pulse'), false, 'Paused parent dot must NOT pulse');
    assert.ok(pausedCheck.summaryText.includes('已暂停'), `Exec summary must show 已暂停 (got ${pausedCheck.summaryText})`);
    assert.equal(pausedCheck.summaryDot.includes('pulse'), false, 'Paused summary dot must NOT pulse');
    assert.ok(pausedCheck.pipeTitle.includes('已暂停'), `Pipeline header must show 已暂停 (got ${pausedCheck.pipeTitle})`);
    assert.equal(pausedCheck.pipeOrb.includes('running'), false, 'Paused pipeline orb must NOT show running animation');
    assert.equal(pausedCheck.primaryChipText, '已暂停', `Pipeline primary chip must show 已暂停 (got ${pausedCheck.primaryChipText})`);
    assert.equal(pausedCheck.rosterStateText, '已暂停');
    assert.equal(pausedCheck.rosterHasElapsed, false, 'Paused pipeline row must NOT have running timer');
    assert.equal(pausedCheck.detailHasPaused, true, 'Agent detail must show 已暂停');
    assert.equal(pausedCheck.detailHasElapsed, false, 'Paused agent detail must NOT have running timer');
    assert.equal(pausedCheck.rosterHasStopBtn, true, 'Paused task row must keep 停止 entry');
    assert.equal(pausedCheck.assignLabel, '加入队列', 'Paused run must keep queue busy anti-mis-send protection');
    assert.equal(pausedCheck.composerBusy, true);
    assert.equal(pausedCheck.stopTurnVisible, true, 'Paused run must keep top-level stop entry');
    assert.equal(pausedCheck.resumeBtnVisible, true);

    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'state-paused-dark.png'));

    // Wait 1.2s and confirm paused sidebar & pipeline texts did NOT tick!
    const afterTickCheck = await cdp.eval(`(async () => {
      await new Promise(r => setTimeout(r, 1200));
      const subAMeta = document.querySelector('[data-thread-id="${convMain}"] .subthread-item[data-task-id="${taskAId}"] .subthread-meta');
      const rosterState = document.querySelector('#agents-roster [data-task-id="${taskAId}"] .pipeline-state');
      return {
        subAMetaText: subAMeta?.textContent?.trim() || '',
        subAHasElapsed: Boolean(subAMeta?.dataset?.elapsedStart),
        rosterStateText: rosterState?.textContent?.trim() || '',
      };
    })()`);
    assert.equal(afterTickCheck.subAMetaText, '已暂停', 'Paused sidebar item must remain static 已暂停 after 1.2s');
    assert.equal(afterTickCheck.subAHasElapsed, false);
    assert.equal(afterTickCheck.rosterStateText, '已暂停');

    // 4. Click Parent item -> returns to main chat -> verify parallel grid card also shows 已暂停 with zero timer & main draft preserved!
    const parentReturnCheck = await cdp.eval(`(async () => {
      document.querySelector('[data-thread-id="${convMain}"] .thread-item')?.click();
      await new Promise(r => setTimeout(r, 120));
      const readerClosed = !agentThreadReader.isOpen();
      const mainDraftVal = document.getElementById('draft')?.value || '';
      setAgentViewMode('grid', { focusButton: false, clearReturn: true });
      await new Promise(r => setTimeout(r, 150));
      const cardA = document.querySelector('#plan .task-card[data-task-id="${taskAId}"]');
      const cardAPill = cardA?.querySelector('.pill')?.textContent?.trim() || '';
      const cardADot = cardA?.querySelector('.roster-dot')?.className || '';
      const cardAElapsedHidden = Boolean(cardA?.querySelector('.roster-elapsed')?.classList.contains('hidden'));
      const cardAHasElapsedAttr = Boolean(cardA?.querySelector('[data-elapsed-start]'));
      const cardAHasStop = [...(cardA?.querySelectorAll('button') || [])].some(b => b.textContent.includes('停止任务'));
      return { readerClosed, mainDraftVal, cardAPill, cardADot, cardAElapsedHidden, cardAHasElapsedAttr, cardAHasStop };
    })()`);
    assert.equal(parentReturnCheck.readerClosed, true, 'Clicking parent must return to main chat');
    assert.equal(parentReturnCheck.mainDraftVal, '主会话独立草稿（不得丢失）', 'Main chat draft must be preserved');
    assert.equal(parentReturnCheck.cardAPill, '已暂停', 'Parallel grid card must show 已暂停');
    assert.equal(parentReturnCheck.cardADot.includes('pulse'), false, 'Paused parallel card dot must NOT pulse');
    assert.equal(parentReturnCheck.cardAElapsedHidden, true, 'Paused parallel card must hide running elapsed timer');
    assert.equal(parentReturnCheck.cardAHasElapsedAttr, false);
    assert.equal(parentReturnCheck.cardAHasStop, true, 'Paused parallel card must retain 停止任务 button');

    await cdp.eval(`(() => { document.documentElement.dataset.theme = 'light'; return true; })()`);
    await new Promise(r => setTimeout(r, 120));
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'state-paused-main-light.png'));
    await cdp.eval(`(() => { document.documentElement.dataset.theme = 'dark'; return true; })()`);

    // 5. Dispatch sibling Task B and switch into Task B via sidebar tree -> verify independent drafts & running B alongside paused A
    await cdp.eval(`(async () => {
      await window.desktop.dispatch(${JSON.stringify(taskBId)});
      await refreshActiveRun();
      document.querySelector('[data-thread-id="${convMain}"] .subthread-item[data-task-id="${taskBId}"]')?.click();
    })()`);

    const siblingCheck = await waitForEval(
      cdp,
      `(() => {
        if (!agentThreadReader.isOpen() || agentThreadReader.getState().taskId !== ${JSON.stringify(taskBId)}) return null;
        const inpB = document.getElementById('agent-thread-control-input');
        const subA = document.querySelector('[data-thread-id="${convMain}"] .subthread-item[data-task-id="${taskAId}"]');
        const subB = document.querySelector('[data-thread-id="${convMain}"] .subthread-item[data-task-id="${taskBId}"]');
        if (!inpB || !subA || !subB) return null;
        if (!subB.querySelector('.roster-dot')?.className?.includes('running')) return null;
        return {
          taskBDraftInitiallyEmpty: inpB.value === '',
          taskAStillPausedInSidebar: subA.dataset.pauseState === 'paused' && subA.querySelector('.subthread-meta')?.textContent?.trim() === '已暂停',
          taskBRunningInSidebar: subB.querySelector('.roster-dot')?.className?.includes('pulse') && Boolean(subB.querySelector('.subthread-meta')?.dataset?.elapsedStart),
        };
      })()`,
      { label: 'Task B running in reader & sidebar while Task A stays paused' },
    );
    assert.equal(siblingCheck.taskBDraftInitiallyEmpty, true, 'Task B composer must NOT inherit Task A draft');
    assert.equal(siblingCheck.taskAStillPausedInSidebar, true, 'Task A must remain 已暂停 while Task B runs');
    assert.equal(siblingCheck.taskBRunningInSidebar, true, 'Task B must run with pulsing dot and live timer');

    // Write independent draft in Task B, then re-enter paused Task A via sidebar tree!
    await cdp.eval(`(() => {
      const inpB = document.getElementById('agent-thread-control-input');
      inpB.value = 'TaskB 独立草稿（不发给 A）';
      inpB.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-thread-id="${convMain}"] .subthread-item[data-task-id="${taskAId}"]')?.click();
      return true;
    })()`);

    // Wait for Task A re-entry with restored draft & Resume button
    const reenterCheck = await waitForEval(
      cdp,
      `(() => {
        if (!agentThreadReader.isOpen() || agentThreadReader.getState().taskId !== ${JSON.stringify(taskAId)}) return null;
        const inpA = document.getElementById('agent-thread-control-input');
        const resumeBtn = document.getElementById('agent-thread-resume-btn');
        if (!inpA || !resumeBtn || resumeBtn.classList.contains('hidden')) return null;
        return {
          restoredDraftA: inpA.value,
          headerPill: document.getElementById('agent-thread-status-pill')?.textContent?.trim() || '',
        };
      })()`,
      { label: 'Re-entered paused Task A with restored draft' },
    );
    assert.equal(reenterCheck.restoredDraftA, 'TaskA 恢复后补充指令：核对边界日志', 'Re-entering Task A must restore its independent draft');
    assert.ok(reenterCheck.headerPill.includes('已暂停'));

    // Release Task B gate while viewing Task A -> Task B finishes in background & earns real unread (NOT affecting Task A!)
    writeFileSync(gateB1, 'go', 'utf8');
    const bgUnreadCheck = await waitForEval(
      cdp,
      `(() => {
        const uB = sidebarTreeUnread.getTaskUnread(${JSON.stringify(convMain)}, ${JSON.stringify(runMainId)}, ${JSON.stringify(taskBId)}).count;
        const taskBState = drafts.find(d => d.id === ${JSON.stringify(convMain)})?.plan?.find(t => t.taskId === ${JSON.stringify(taskBId)})?.state;
        if (uB > 0 && taskBState === 'SUCCEEDED') {
          return {
            uB,
            uA: sidebarTreeUnread.getTaskUnread(${JSON.stringify(convMain)}, ${JSON.stringify(runMainId)}, ${JSON.stringify(taskAId)}).count,
            doneUnreadText: document.querySelector('[data-thread-id="${convMain}"] .subthread-done-unread:not(.hidden)')?.textContent?.trim() || '',
          };
        }
        return null;
      })()`,
      { label: 'Background Task B finished with real unread rolled into completed group' },
    );
    assert.ok(bgUnreadCheck.uB >= 1, 'Background Task B real completion/reply must increment Task B unread');
    assert.equal(bgUnreadCheck.uA, 0, 'Task B background updates must not contaminate active Task A unread');
    assert.ok(bgUnreadCheck.doneUnreadText.includes('未读'), `Collapsed completed group must roll up Task B unread (got ${bgUnreadCheck.doneUnreadText})`);

    // 6. Resume paused Task A with restored draft via agent-thread-send-btn -> verify pause clears, Task A completes Turn 2 on SAME ACP session, and drafts/traces stay isolated!
    const sendResumeClick = await cdp.eval(`(() => {
      const btn = document.getElementById('agent-thread-send-btn');
      const rect = btn?.getBoundingClientRect();
      const visible = Boolean(btn && !btn.classList.contains('hidden') && rect && rect.width > 0 && rect.height > 0);
      const enabled = Boolean(btn && !btn.disabled);
      const label = btn?.textContent?.trim() || '';
      if (visible && enabled) btn.click();
      return { visible, enabled, label };
    })()`);
    assert.equal(sendResumeClick.visible, true, 'agent-thread-send-btn must be visible when resuming paused task with draft');
    assert.equal(sendResumeClick.enabled, true, 'agent-thread-send-btn must be enabled when restored draft is present');
    assert.ok(sendResumeClick.label.includes('补充并继续'), `agent-thread-send-btn must be labeled 补充并继续 (got ${sendResumeClick.label})`);

    const resumedAndFinishedCheck = await waitForEval(
      cdp,
      `(() => {
        const d = drafts.find(x => x.id === ${JSON.stringify(convMain)});
        const tA = d?.plan?.find(t => t.taskId === ${JSON.stringify(taskAId)});
        const txt = document.getElementById('agent-thread-reader')?.textContent || '';
        if (tA?.state === 'SUCCEEDED' && txt.includes('FOLLOWUP_APPLIED')) {
          return {
            taskAState: tA.state,
            hasFollowupApplied: true,
            parentBadgeHidden: document.querySelector('[data-thread-id="${convMain}"] .thread-badge')?.classList.contains('hidden'),
            mainDraftStillIntact: document.getElementById('draft')?.value === '主会话独立草稿（不得丢失）',
          };
        }
        return null;
      })()`,
      { label: 'Task A resumed and finished Turn 2 cleanly' },
    );
    assert.equal(resumedAndFinishedCheck.taskAState, 'SUCCEEDED');
    assert.equal(resumedAndFinishedCheck.hasFollowupApplied, true);
    assert.equal(resumedAndFinishedCheck.parentBadgeHidden, true, 'Parent badge must clear 已暂停 after resume & completion');
    assert.equal(resumedAndFinishedCheck.mainDraftStillIntact, true, 'Main draft must stay intact through full pause/switch/resume lifecycle');

    // Verify native ACP traces on disk: Task A reused exact same session with its draft; Task B stayed 100% isolated!
    const traceAData = JSON.parse(readFileSync(traceA, 'utf8'));
    const traceBData = JSON.parse(readFileSync(traceB, 'utf8'));
    assert.equal(traceAData.sessionNewCalls, 1, 'Task A must reuse exact same ACP session after pause/resume');
    assert.equal(traceAData.turns.length, 2);
    assert.equal(traceAData.turns[0].sessionId, traceAData.turns[1].sessionId);
    assert.equal(traceAData.turns[1].extractedFollowup, 'TaskA 恢复后补充指令：核对边界日志');
    assert.equal(traceBData.turns.length, 1, 'Task B must remain 100% isolated from Task A resume instruction');

    // 7. Cancel a genuinely paused task via real visible roster row stop button while sibling runs -> sibling completes SUCCEEDED unaffected!
    await cdp.eval(`(async () => {
      agentThreadReader.close({ restoreFocus: false, restoreScroll: false });
      const target = drafts.find(d => d.id === ${JSON.stringify(convCancel)});
      await openDraft(target, { expandExecPanel: true });
      const expBtn = document.querySelector('[data-thread-id="${convCancel}"] .thread-expand-btn');
      if (expBtn && expBtn.getAttribute('aria-expanded') !== 'true') expBtn.click();
      await window.desktop.dispatch(${JSON.stringify(taskCancelAId)});
      await window.desktop.dispatch(${JSON.stringify(taskCancelBId)});
      await refreshActiveRun();
      document.querySelector('[data-thread-id="${convCancel}"] .subthread-item[data-task-id="${taskCancelAId}"]')?.click();
    })()`);

    await waitForEval(
      cdp,
      `Boolean(agentThreadReader.isOpen() && agentThreadReader.getState().taskId === ${JSON.stringify(taskCancelAId)} && document.getElementById('agent-thread-pause-btn') && !document.getElementById('agent-thread-pause-btn').classList.contains('hidden'))`,
      { label: 'Cancel-scenario Task A opened with pause button' },
    );

    await cdp.eval(`(() => {
      document.getElementById('agent-thread-pause-btn').click();
      return true;
    })()`);
    writeFileSync(gateCancelA, 'go', 'utf8');

    await waitForEval(
      cdp,
      `(() => {
        const subA = document.querySelector('[data-thread-id="${convCancel}"] .subthread-item[data-task-id="${taskCancelAId}"]');
        const subB = document.querySelector('[data-thread-id="${convCancel}"] .subthread-item[data-task-id="${taskCancelBId}"]');
        return Boolean(subA && subA.dataset.pauseState === 'paused' && subB && subB.querySelector('.roster-dot')?.className?.includes('running'));
      })()`,
      { label: 'Cancel-scenario Task A paused while sibling Task B running' },
    );

    // Return to parent, switch to split view, verify visible stop button on exact taskCancelA roster row, and click it!
    const clickCancelStop = await cdp.eval(`(async () => {
      document.querySelector('[data-thread-id="${convCancel}"] .thread-item')?.click();
      await new Promise(r => setTimeout(r, 100));
      setAgentViewMode('split', { focusButton: false, clearReturn: true });
      await new Promise(r => setTimeout(r, 120));
      const rowA = document.querySelector('#agents-roster [data-task-id="${taskCancelAId}"]');
      const stopBtnA = rowA?.querySelector('button[data-action="stop"]');
      const rect = stopBtnA?.getBoundingClientRect();
      const visible = Boolean(stopBtnA && rect && rect.width > 0 && rect.height > 0 && stopBtnA.textContent.trim() === '停止');
      if (visible) stopBtnA.click();
      return { visible, label: stopBtnA?.textContent?.trim() || '' };
    })()`);
    assert.equal(clickCancelStop.visible, true, 'Paused task roster row must expose visible 停止 button');

    const cancelledWhileSiblingRunning = await waitForEval(
      cdp,
      `(() => {
        const d = drafts.find(x => x.id === ${JSON.stringify(convCancel)});
        const tA = d?.plan?.find(t => t.taskId === ${JSON.stringify(taskCancelAId)});
        const tB = d?.plan?.find(t => t.taskId === ${JSON.stringify(taskCancelBId)});
        if (tA?.state === 'CANCELLED' && tB?.state === 'RUNNING') {
          return { tAState: tA.state, tBState: tB.state };
        }
        return null;
      })()`,
      { label: 'Paused Task A cancelled while sibling Task B remains RUNNING' },
    );
    assert.equal(cancelledWhileSiblingRunning.tAState, 'CANCELLED');
    assert.equal(cancelledWhileSiblingRunning.tBState, 'RUNNING', 'Cancelling paused Task A must NOT cancel running sibling Task B');

    // Release sibling gate -> sibling finishes SUCCEEDED cleanly!
    writeFileSync(gateCancelB, 'go', 'utf8');
    const siblingFinishedCleanly = await waitForEval(
      cdp,
      `(() => {
        const d = drafts.find(x => x.id === ${JSON.stringify(convCancel)});
        const tA = d?.plan?.find(t => t.taskId === ${JSON.stringify(taskCancelAId)});
        const tB = d?.plan?.find(t => t.taskId === ${JSON.stringify(taskCancelBId)});
        if (tA?.state === 'CANCELLED' && tB?.state === 'SUCCEEDED') {
          return { tAState: tA.state, tBState: tB.state };
        }
        return null;
      })()`,
      { label: 'Sibling Task B completed SUCCEEDED after paused Task A was cancelled' },
    );
    assert.equal(siblingFinishedCleanly.tAState, 'CANCELLED');
    assert.equal(siblingFinishedCleanly.tBState, 'SUCCEEDED');
    const traceCancelBData = JSON.parse(readFileSync(traceCancelB, 'utf8'));
    assert.equal(traceCancelBData.turns.length, 1, 'Unaffected sibling must complete its real ACP turn cleanly');

    assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join(' | ')}`);
    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join(' | ')}`);
  } finally {
    try { cdp?.close(); } catch {}
    await stopElectronChild(child);
    await removeTempDir(runTmpDir);
  }
});
