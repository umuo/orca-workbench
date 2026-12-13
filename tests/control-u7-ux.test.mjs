import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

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

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const fixturePath = path.join(repoRoot, 'tests', 'fixtures', 'orchestration-control-acp-fixture.mjs');

function initTempGitRepo(baseDir) {
  const dir = path.join(baseDir, 'repo');
  mkdirSync(dir, { recursive: true });
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  writeFileSync(path.join(dir, 'README.md'), '# U7 Control E2E\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return dir;
}

async function waitForEval(cdp, expression, { timeoutMs = 20000, intervalMs = 60, label = 'eval condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await cdp.eval(expression);
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('Static & security contract: U7 controls safe DOM, CSP, scoped CSS, preload IPC, and reduced-motion', async () => {
  const [html, ctrlJs, threadJs, ctrlCss, preloadJs] = await Promise.all([
    readFile(path.join(repoRoot, 'ui/index.html'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/agent-thread-controls.js'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/agent-thread.js'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/styles/agent-thread-controls.css'), 'utf8'),
    readFile(path.join(repoRoot, 'preload.cjs'), 'utf8'),
  ]);

  assert.ok(html.includes("script-src 'self'"), 'CSP script-src must stay self');
  assert.ok(html.includes("connect-src 'none'"), 'CSP connect-src must stay none');
  assert.ok(html.includes('./agent-thread-controls.js'));
  assert.ok(html.includes('./styles/agent-thread-controls.css'));

  assert.equal(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/.test(ctrlJs), false, 'agent-thread-controls.js must use safe DOM APIs only');
  assert.equal(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/.test(threadJs), false, 'agent-thread.js must use safe DOM APIs only');

  assert.ok(ctrlCss.includes('#agent-thread-reader'), 'Controls CSS must be scoped to #agent-thread-reader');
  assert.ok(ctrlCss.includes('@media (prefers-reduced-motion: reduce)'), 'Controls CSS must respect reduced motion');

  assert.ok(preloadJs.includes('tasks:control_state'));
  assert.ok(preloadJs.includes('tasks:send_followup'));
  assert.ok(preloadJs.includes('tasks:pause'));
  assert.ok(preloadJs.includes('tasks:resume'));
});

test('Real Electron U7 E2E: targeted same-session follow-up, dual-task isolation, cooperative pause/resume, IME & draft safety, historical readonly, reload replay & responsive 920/1100/1280/1440 screenshots', { timeout: 120000 }, async () => {
  const screenshotDir = String(process.env.SAVE_U7_SCREENSHOTS || '').trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const runTmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u7-e2e-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const projectRoot = initTempGitRepo(runTmpDir);
  const worktreeDir = path.join(runTmpDir, 'worktrees');
  const gateA1 = path.join(runTmpDir, 'gate-a1.flag');
  const gateB1 = path.join(runTmpDir, 'gate-b1.flag');
  const gateC1 = path.join(runTmpDir, 'gate-c1.flag');
  const gateD1 = path.join(runTmpDir, 'gate-d1.flag');
  const traceA = path.join(runTmpDir, 'trace-a.json');
  const traceB = path.join(runTmpDir, 'trace-b.json');
  const traceC = path.join(runTmpDir, 'trace-c.json');
  const traceD = path.join(runTmpDir, 'trace-d.json');

  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });

  await writeFile(path.join(userDataDir, 'app-settings.json'), JSON.stringify({
    theme: 'light',
    worktreeRootMode: 'custom',
    customWorktreeDir: worktreeDir,
    autoDispatchReady: false,
    desktopNotifications: false,
  }, null, 2));

  await writeFile(path.join(userDataDir, 'providers.json'), JSON.stringify({
    customInstances: [
      {
        id: 'u7-e2e-alpha',
        name: '前端引擎工程师',
        vendor: 'TestACP',
        command: process.execPath,
        args: [fixturePath, '--vendor=u7-e2e-alpha', `--turn1-gate-file=${gateA1}`, `--trace-file=${traceA}`],
        defaultMode: 'read-only',
        enabled: true,
      },
      {
        id: 'u7-e2e-beta',
        name: '并行数据工程师',
        vendor: 'TestACP',
        command: process.execPath,
        args: [fixturePath, '--vendor=u7-e2e-beta', `--turn1-gate-file=${gateB1}`, `--trace-file=${traceB}`],
        defaultMode: 'read-only',
        enabled: true,
      },
      {
        id: 'u7-e2e-pause',
        name: '暂停验证工程师',
        vendor: 'TestACP',
        command: process.execPath,
        args: [fixturePath, '--vendor=u7-e2e-pause', `--turn1-gate-file=${gateC1}`, `--trace-file=${traceC}`],
        defaultMode: 'read-only',
        enabled: true,
      },
      {
        id: 'u7-e2e-pause-fu',
        name: '暂停续补工程师',
        vendor: 'TestACP',
        command: process.execPath,
        args: [fixturePath, '--vendor=u7-e2e-pause-fu', `--turn1-gate-file=${gateD1}`, `--trace-file=${traceD}`],
        defaultMode: 'read-only',
        enabled: true,
      },
    ],
  }, null, 2), { mode: 0o600 });

  const convMain = randomUUID();
  const convHist = randomUUID();
  let runMainId;
  let taskAId;
  let taskBId;
  let taskCId;
  let taskDId;
  let runHistOldId;
  let taskHistOldId;

  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'), { policy: { maxConcurrency: 4 } });
  try {
    seedStore.upsertConversation({ id: convMain, title: 'U7 子智能体定向补充与暂停验收', projectRoot });
    seedStore.addMessage({
      conversationId: convMain,
      runId: null,
      role: 'user',
      content: '/orchestration 并行实现并核验定向补充与协作式暂停控制',
      metadata: { kind: 'direct_user', orchestrationMode: true },
    });
    const tasks = seedStore.record('并行验证子智能体定向补充与暂停控制', [
      {
        id: 'alpha_01',
        agentId: 'u7-e2e-alpha',
        agent: '前端引擎工程师',
        roleName: '前端引擎',
        kind: 'execute',
        mode: 'read-only',
        objective: '实现增量渲染并等待用户补充边界要求。',
        acceptance: '按补充要求在同一会话中输出第 2 轮结论。',
        dependsOn: [],
      },
      {
        id: 'beta_02',
        agentId: 'u7-e2e-beta',
        agent: '并行数据工程师',
        roleName: '数据校验',
        kind: 'execute',
        mode: 'read-only',
        objective: '并行核验独立数据通道，不得受到其他子任务补充要求干扰。',
        acceptance: '仅执行自身第 1 轮任务。',
        dependsOn: [],
      },
      {
        id: 'pause_03',
        agentId: 'u7-e2e-pause',
        agent: '暂停验证工程师',
        roleName: '协作暂停',
        kind: 'execute',
        mode: 'read-only',
        objective: '演示轮次边界协作式暂停与仅继续直接收尾（不带入未提交草稿）。',
        acceptance: '恢复时不额外触发付费空请求。',
        dependsOn: [],
      },
      {
        id: 'pause_fu_04',
        agentId: 'u7-e2e-pause-fu',
        agent: '暂停续补工程师',
        roleName: '暂停续补',
        kind: 'execute',
        mode: 'read-only',
        objective: '演示暂停后通过「补充并继续」显式携带新要求进入第 2 轮。',
        acceptance: '同会话执行第 2 轮并记录补充内容。',
        dependsOn: [],
      },
    ], null, { conversation: convMain, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    runMainId = tasks[0].runId;
    taskAId = tasks[0].taskId;
    taskBId = tasks[1].taskId;
    taskCId = tasks[2].taskId;
    taskDId = tasks[3].taskId;

    // Historical conversation with 2 runs (Round 1 is historical read-only)
    seedStore.upsertConversation({ id: convHist, title: 'U7 历史轮次只读对照', projectRoot });
    const oldTasks = seedStore.record('历史旧轮次', [
      { id: 'hist_01', agentId: 'u7-e2e-alpha', agent: '前端引擎工程师', roleName: '历史开发', kind: 'execute', mode: 'read-only', objective: '历史任务', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convHist, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    runHistOldId = oldTasks[0].runId;
    taskHistOldId = oldTasks[0].taskId;
    const oldAtt = seedStore.startAttempt(taskHistOldId, { maxConcurrency: 4 });
    seedStore.event(taskHistOldId, oldAtt.attemptId, 'message.delta', { text: '历史轮次公开输出内容。' });
    seedStore.finish(taskHistOldId, oldAtt.attemptId, 'SUCCEEDED', '历史轮次完成');

    seedStore.record('最新轮次', [
      { id: 'new_01', agentId: 'u7-e2e-alpha', agent: '前端引擎工程师', roleName: '最新开发', kind: 'execute', mode: 'read-only', objective: '最新任务', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convHist, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
  } finally {
    seedStore.db.close();
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot });
  const child = spawnElectron(port, env, repoRoot);

  const rendererExceptions = [];
  const metrics = {};
  let cdp = null;

  try {
    const target = await waitForPageTarget(port, 60000);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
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

    const setViewport = async (width, height, theme = 'light', openInspector = false) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.eval(`(() => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        if (typeof showInspector === 'function') showInspector(${openInspector ? 'true' : 'false'});
      })()`);
      await new Promise(r => setTimeout(r, 140));
    };

    const measureControlLayout = async () => cdp.eval(`(() => {
      const reader = document.getElementById('agent-thread-reader');
      const bar = document.getElementById('agent-thread-control-bar');
      const sendBtn = document.getElementById('agent-thread-send-btn');
      const pauseBtn = document.getElementById('agent-thread-pause-btn');
      const resumeBtn = document.getElementById('agent-thread-resume-btn');
      const visibleBtn = [pauseBtn, resumeBtn, sendBtn].filter(b => b && !b.classList.contains('hidden'));
      const minBtnHeight = visibleBtn.length ? Math.min(...visibleBtn.map(b => b.getBoundingClientRect().height)) : 0;
      const rRect = reader?.getBoundingClientRect();
      const bRect = bar?.getBoundingClientRect();
      return {
        viewportW: window.innerWidth,
        readerW: rRect ? Math.round(rRect.width) : 0,
        barVisible: Boolean(bar && bRect && bRect.width > 0 && bRect.height > 0),
        barW: bRect ? Math.round(bRect.width) : 0,
        minBtnHeight: Math.round(minBtnHeight),
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        readerOverflowX: reader ? (reader.scrollWidth > reader.clientWidth + 1) : false,
      };
    })()`);

    const ready = await waitForBootReady(
      cdp,
      `Boolean(document.getElementById('agent-thread-reader') && typeof agentThreadReader === 'object' && agentThreadReader && typeof drafts !== 'undefined' && Array.isArray(drafts) && drafts.some(d => d.id === ${JSON.stringify(convMain)}))`,
    );
    assert.ok(ready, 'Electron renderer did not boot cleanly');

    await setViewport(1280, 860, 'light', false);

    // 1. Open main conversation, seed main chat draft (must NEVER be disturbed!), dispatch Task A & Task B
    await cdp.eval(`(async () => {
      const target = drafts.find(d => d.id === ${JSON.stringify(convMain)});
      openDraft(target);
      await new Promise(r => setTimeout(r, 300));
      const mainDraft = document.getElementById('draft');
      if (mainDraft) {
        mainDraft.value = '主聊天草稿不应被干扰';
        mainDraft.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await window.desktop.dispatch(${JSON.stringify(taskAId)});
      await window.desktop.dispatch(${JSON.stringify(taskBId)});
    })()`);

    // Wait for both real ACP workers to open and become controllable
    await waitForEval(
      cdp,
      `(async () => {
        const a = await window.desktop.getTaskControlState({ conversationId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskAId)} });
        const b = await window.desktop.getTaskControlState({ conversationId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskBId)} });
        return Boolean(a?.supported && a?.sessionRef && b?.supported && b?.sessionRef);
      })()`,
      { label: 'Task A & Task B live ACP sessions controllable' },
    );

    // Open Task A thread reader & verify target name, honest mode badge, IME guard, draft isolation across A <-> B
    const draftAndImeCheck = await cdp.eval(`(async () => {
      const toggleBtn = document.getElementById('btn-toggle-exec-detail');
      if (toggleBtn && toggleBtn.getAttribute('aria-expanded') !== 'true') toggleBtn.click();
      await new Promise(r => setTimeout(r, 180));
      if (typeof selectAgentTask === 'function') selectAgentTask(${JSON.stringify(taskAId)}, true, false);
      await new Promise(r => setTimeout(r, 120));
      document.querySelector('#agent-detail [data-action="open-agent-thread"]')?.click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 50));
        if (document.getElementById('agent-thread-control-input')) break;
      }

      const targetNameA = document.getElementById('agent-thread-target-name')?.textContent?.trim() || '';
      const modeBadgeA = document.getElementById('agent-thread-control-mode')?.textContent?.trim() || '';
      const inputA = document.getElementById('agent-thread-control-input');
      inputA.focus();
      inputA.value = 'TaskA 草稿：请补充边界用例';
      inputA.dispatchEvent(new Event('input', { bubbles: true }));

      // Simulate IME composition + Enter -> must NOT submit!
      inputA.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      inputA.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, isComposing: true, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 80));
      const stillDraftAfterIme = inputA.value === 'TaskA 草稿：请补充边界用例';
      inputA.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));

      // Switch to Task B -> verify isolated draft
      agentThreadReader.open({ convId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskBId)} });
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 50));
        const tn = document.getElementById('agent-thread-target-name')?.textContent || '';
        if (tn.includes('数据校验') || tn.includes('并行数据')) break;
      }
      const inputB = document.getElementById('agent-thread-control-input');
      const taskBInitiallyEmpty = (inputB?.value || '') === '';
      inputB.value = 'TaskB 独立草稿';
      inputB.dispatchEvent(new Event('input', { bubbles: true }));

      // Switch back to Task A -> verify Task A draft restored!
      agentThreadReader.open({ convId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskAId)} });
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 50));
        const tn = document.getElementById('agent-thread-target-name')?.textContent || '';
        if (tn.includes('前端引擎')) break;
      }
      const restoredDraftA = document.getElementById('agent-thread-control-input')?.value || '';
      const mainChatDraftVal = document.getElementById('draft')?.value || '';

      return {
        targetNameA,
        modeBadgeA,
        stillDraftAfterIme,
        taskBInitiallyEmpty,
        restoredDraftA,
        mainChatDraftVal,
      };
    })()`);

    assert.ok(draftAndImeCheck.targetNameA.includes('前端引擎'), `Expected target name to include 前端引擎, got: ${draftAndImeCheck.targetNameA}`);
    assert.ok(draftAndImeCheck.modeBadgeA.includes('本轮结束后生效'), `Must honestly indicate turn-boundary mode, got: ${draftAndImeCheck.modeBadgeA}`);
    assert.equal(draftAndImeCheck.stillDraftAfterIme, true, 'IME Enter must NOT submit');
    assert.equal(draftAndImeCheck.taskBInitiallyEmpty, true, 'Task B must not inherit Task A draft');
    assert.equal(draftAndImeCheck.restoredDraftA, 'TaskA 草稿：请补充边界用例', 'Switching back to Task A must restore its draft');
    assert.equal(draftAndImeCheck.mainChatDraftVal, '主聊天草稿不应被干扰', 'Main chat composer draft must remain untouched');

    metrics['control-1280-running-light'] = await measureControlLayout();
    assert.equal(metrics['control-1280-running-light'].barVisible, true);
    assert.equal(metrics['control-1280-running-light'].overflowX, false);
    assert.ok(metrics['control-1280-running-light'].minBtnHeight >= 28);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'control-1280-running-light.png'));

    await setViewport(1280, 860, 'dark', false);
    metrics['control-1280-running-dark'] = await measureControlLayout();
    assert.equal(metrics['control-1280-running-dark'].overflowX, false);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'control-1280-running-dark.png'));
    await setViewport(1280, 860, 'light', false);

    // 2. Submit Task A follow-up via real Cmd+Enter -> verify zero penetration to main composer & queued receipt
    const submitCheck = await cdp.eval(`(async () => {
      const input = document.getElementById('agent-thread-control-input');
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 50));
        const rTxt = document.getElementById('agent-thread-control-receipt')?.textContent || '';
        if (rTxt.includes('待送达')) break;
      }
      return {
        receiptText: document.getElementById('agent-thread-control-receipt')?.textContent || '',
        inputCleared: (document.getElementById('agent-thread-control-input')?.value || '') === '',
        inputDisabledWhileQueued: Boolean(document.getElementById('agent-thread-control-input')?.disabled),
        mainChatDraftStillUntouched: document.getElementById('draft')?.value === '主聊天草稿不应被干扰',
      };
    })()`);

    assert.ok(submitCheck.receiptText.includes('待送达'), `Expected queued receipt, got: ${submitCheck.receiptText}`);
    assert.equal(submitCheck.inputCleared, true);
    assert.equal(submitCheck.inputDisabledWhileQueued, true);
    assert.equal(submitCheck.mainChatDraftStillUntouched, true, 'Cmd+Enter in sub-agent composer must NEVER penetrate to main chat');

    // Release Turn 1 gates on Task A & Task B -> Task A runs Turn 2 on SAME ACP session, Task B finishes Turn 1 cleanly
    writeFileSync(gateA1, 'go', 'utf8');
    writeFileSync(gateB1, 'go', 'utf8');

    const postFollowupCheck = await waitForEval(
      cdp,
      `(() => {
        const reader = document.getElementById('agent-thread-reader');
        const txt = reader?.textContent || '';
        const fuCards = [...reader.querySelectorAll('.agent-thread-followup[data-followup-status="delivered"]')];
        const hasTurn2Reply = txt.includes('FOLLOWUP_APPLIED') && txt.includes('TaskA 草稿：请补充边界用例');
        const noTextareaAfterDone = reader.querySelectorAll('textarea').length === 0;
        if (fuCards.length >= 1 && hasTurn2Reply && noTextareaAfterDone) {
          return {
            fuCardCount: fuCards.length,
            hasTurn2Reply,
            noTextareaAfterDone,
            footerText: document.querySelector('#agent-thread-footer .agent-thread-footer-text')?.textContent || '',
          };
        }
        return null;
      })()`,
      { label: 'Task A Turn 2 follow-up delivered, rendered, and settled to read-only' },
    );

    assert.equal(postFollowupCheck.fuCardCount, 1);
    assert.equal(postFollowupCheck.hasTurn2Reply, true);
    assert.equal(postFollowupCheck.noTextareaAfterDone, true, 'Completed task must remove composer textarea');

    // Verify real ACP fixture traces on disk!
    const traceAData = JSON.parse(readFileSync(traceA, 'utf8'));
    const traceBData = JSON.parse(readFileSync(traceB, 'utf8'));
    assert.equal(traceAData.sessionNewCalls, 1, 'Task A must reuse exact same ACP session');
    assert.equal(traceAData.turns.length, 2);
    assert.equal(traceAData.turns[0].sessionId, traceAData.turns[1].sessionId);
    assert.equal(traceAData.turns[1].extractedFollowup, 'TaskA 草稿：请补充边界用例');
    assert.equal(traceBData.turns.length, 1, 'Task B must remain completely isolated from Task A follow-up');

    // 3. Dispatch Task C -> real click Pause -> verify pause_requested vs paused -> failure preserves draft -> Resume without input (ZERO extra prompt)
    await cdp.eval(`(async () => {
      await window.desktop.dispatch(${JSON.stringify(taskCId)});
      agentThreadReader.open({ convId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskCId)} });
    })()`);

    await waitForEval(
      cdp,
      `Boolean(document.getElementById('agent-thread-pause-btn') && !document.getElementById('agent-thread-pause-btn').classList.contains('hidden'))`,
      { label: 'Task C pause button visible' },
    );

    const pauseRequestedCheck = await cdp.eval(`(async () => {
      document.getElementById('agent-thread-pause-btn').click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 50));
        const m = document.getElementById('agent-thread-control-mode')?.textContent || '';
        if (m.includes('已请求暂停')) break;
      }
      return {
        modeText: document.getElementById('agent-thread-control-mode')?.textContent || '',
        headerPill: document.getElementById('agent-thread-status-pill')?.textContent || '',
        cancelPauseVisible: !document.getElementById('agent-thread-cancel-pause-btn')?.classList.contains('hidden'),
      };
    })()`);
    assert.ok(pauseRequestedCheck.modeText.includes('已请求暂停'));
    assert.ok(pauseRequestedCheck.headerPill.includes('已请求暂停'));
    assert.equal(pauseRequestedCheck.cancelPauseVisible, true);

    // Release Turn 1 gate -> Task C reaches cooperative pause boundary!
    writeFileSync(gateC1, 'go', 'utf8');
    await waitForEval(
      cdp,
      `(() => {
        const m = document.getElementById('agent-thread-control-mode')?.textContent || '';
        const resumeBtn = document.getElementById('agent-thread-resume-btn');
        return m.includes('已在轮次边界暂停') && resumeBtn && !resumeBtn.classList.contains('hidden');
      })()`,
      { label: 'Task C actually paused at turn boundary' },
    );

    // Responsive & theme screenshots while paused (920, 1100 split-inspector, 1440 dark)
    await setViewport(920, 760, 'light', false);
    metrics['control-920-paused-light'] = await measureControlLayout();
    assert.equal(metrics['control-920-paused-light'].barVisible, true);
    assert.equal(metrics['control-920-paused-light'].overflowX, false);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'control-920-paused-light.png'));

    await setViewport(1100, 820, 'light', true);
    metrics['control-1100-split-paused-light'] = await measureControlLayout();
    assert.equal(metrics['control-1100-split-paused-light'].barVisible, true);
    assert.equal(metrics['control-1100-split-paused-light'].overflowX, false);
    const narrowPausedCheck = await cdp.eval(`(() => {
      const input = document.getElementById('agent-thread-control-input');
      const resumeBtn = document.getElementById('agent-thread-resume-btn');
      const sendBtn = document.getElementById('agent-thread-send-btn');
      return {
        placeholder: input?.placeholder || '',
        inputClientH: input ? Math.round(input.clientHeight) : 0,
        inputScrollH: input ? Math.round(input.scrollHeight) : 0,
        resumeText: resumeBtn?.textContent?.trim() || '',
        sendText: sendBtn?.textContent?.trim() || '',
      };
    })()`);
    assert.ok(narrowPausedCheck.placeholder.length <= 22, `464px placeholder must stay short single-line, got: ${narrowPausedCheck.placeholder}`);
    assert.ok(narrowPausedCheck.inputScrollH <= narrowPausedCheck.inputClientH + 2, `464px placeholder must not vertically clip (scrollH=${narrowPausedCheck.inputScrollH}, clientH=${narrowPausedCheck.inputClientH})`);
    assert.equal(narrowPausedCheck.resumeText, '仅继续');
    assert.equal(narrowPausedCheck.sendText, '补充并继续');
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'control-1100-split-paused-light.png'));

    await setViewport(1440, 900, 'dark', false);
    metrics['control-1440-paused-dark'] = await measureControlLayout();
    assert.equal(metrics['control-1440-paused-dark'].barVisible, true);
    assert.equal(metrics['control-1440-paused-dark'].overflowX, false);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'control-1440-paused-dark.png'));

    await setViewport(1280, 860, 'light', false);

    // Verify failure preserves draft (send oversized text > 4000 chars -> main process rejects -> draft stays intact!)
    const failPreserveCheck = await cdp.eval(`(async () => {
      const input = document.getElementById('agent-thread-control-input');
      const longDraft = '保留草稿校验-' + 'X'.repeat(4050);
      input.value = longDraft;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('agent-thread-send-btn').click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 50));
        const r = document.getElementById('agent-thread-control-receipt');
        if (r && r.classList.contains('is-error')) break;
      }
      const preserved = input.value === longDraft;
      const errMsg = document.getElementById('agent-thread-control-receipt')?.textContent || '';
      // Replace with an UNSUBMITTED draft, verify top button is secondary "仅继续" and bottom button is primary "补充并继续"
      input.value = '未提交草稿-不应随仅继续发出';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const resumeBtn = document.getElementById('agent-thread-resume-btn');
      const sendBtn = document.getElementById('agent-thread-send-btn');
      return {
        preserved,
        errMsg,
        resumeTextWithDraft: resumeBtn?.textContent?.trim() || '',
        resumeIsSecondaryWithDraft: Boolean(resumeBtn?.classList.contains('btn-secondary')),
        sendTextWithDraft: sendBtn?.textContent?.trim() || '',
        sendIsPrimaryWithDraft: Boolean(sendBtn?.classList.contains('btn-primary')),
      };
    })()`);
    assert.equal(failPreserveCheck.preserved, true, 'Failed follow-up submission MUST preserve user draft');
    assert.ok(failPreserveCheck.errMsg.includes('过长'), `Expected length validation error, got: ${failPreserveCheck.errMsg}`);
    assert.equal(failPreserveCheck.resumeTextWithDraft, '仅继续');
    assert.equal(failPreserveCheck.resumeIsSecondaryWithDraft, true, 'With draft present, 仅继续 must step back to secondary');
    assert.equal(failPreserveCheck.sendTextWithDraft, '补充并继续');
    assert.equal(failPreserveCheck.sendIsPrimaryWithDraft, true, 'With draft present, 补充并继续 must be clearly marked primary');

    // Real click "仅继续" WITH unsubmitted draft in textarea -> MUST NOT send draft, ZERO extra paid prompt!
    await cdp.eval(`document.getElementById('agent-thread-resume-btn').click();`);
    await waitForEval(
      cdp,
      `(() => {
        const reader = document.getElementById('agent-thread-reader');
        const txt = reader?.textContent || '';
        return txt.includes('已在第 1 轮结束后暂停') && txt.includes('正常收尾') && reader.querySelectorAll('textarea').length === 0;
      })()`,
      { label: 'Task C resumed via 仅继续 without sending unsubmitted draft' },
    );

    const traceCData = JSON.parse(readFileSync(traceC, 'utf8'));
    assert.equal(traceCData.turns.length, 1, 'Clicking 仅继续 with unsubmitted draft MUST NOT send draft or any extra paid prompt');

    // 3b. Task D: Pause -> type draft -> explicitly click "补充并继续" -> runs Turn 2 on SAME ACP session!
    await cdp.eval(`(async () => {
      await window.desktop.dispatch(${JSON.stringify(taskDId)});
      agentThreadReader.open({ convId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskDId)} });
    })()`);
    await waitForEval(
      cdp,
      `Boolean(document.getElementById('agent-thread-pause-btn') && !document.getElementById('agent-thread-pause-btn').classList.contains('hidden'))`,
      { label: 'Task D pause button visible' },
    );
    await cdp.eval(`document.getElementById('agent-thread-pause-btn').click();`);
    await waitForEval(
      cdp,
      `(document.getElementById('agent-thread-control-mode')?.textContent || '').includes('已请求暂停')`,
      { label: 'Task D pause requested' },
    );
    writeFileSync(gateD1, 'go', 'utf8');
    await waitForEval(
      cdp,
      `(document.getElementById('agent-thread-control-mode')?.textContent || '').includes('已在轮次边界暂停')`,
      { label: 'Task D paused at turn boundary' },
    );
    const sendWhilePausedBtnText = await cdp.eval(`(() => {
      const input = document.getElementById('agent-thread-control-input');
      input.value = '暂停后显式补充并继续';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const btn = document.getElementById('agent-thread-send-btn');
      const label = btn?.textContent?.trim() || '';
      btn.click();
      return label;
    })()`);
    assert.equal(sendWhilePausedBtnText, '补充并继续');
    await waitForEval(
      cdp,
      `(() => {
        const reader = document.getElementById('agent-thread-reader');
        const txt = reader?.textContent || '';
        return txt.includes('FOLLOWUP_APPLIED') && txt.includes('暂停后显式补充并继续') && reader.querySelectorAll('textarea').length === 0;
      })()`,
      { label: 'Task D Turn 2 follow-up completed via 补充并继续' },
    );
    const traceDData = JSON.parse(readFileSync(traceD, 'utf8'));
    assert.equal(traceDData.sessionNewCalls, 1);
    assert.equal(traceDData.turns.length, 2);
    assert.equal(traceDData.turns[0].sessionId, traceDData.turns[1].sessionId);
    assert.equal(traceDData.turns[1].extractedFollowup, '暂停后显式补充并继续');

    // 3c. Delayed IPC race regression inside Electron renderer:
    // Verifies A->B accepted draft cleanup, A->B->A in-flight duplicate-send block, newer edit protection, and isolated late failure!
    const delayedRaceCheck = await cdp.eval(`(async () => {
      const host = document.createElement('div');
      host.style.display = 'none';
      document.body.append(host);
      try {
        let resolveSendA1;
        let rejectSendA2;
        let sendCalls = [];
        const makeState = (taskId, extra = {}) => ({
          supported: true,
          deliveryMode: 'turn_boundary',
          realtimeSteerSupported: false,
          conversationId: 'c1',
          runId: 'r1',
          taskId,
          attemptId: 'att-' + taskId,
          taskVersion: 1,
          pauseState: 'none',
          canSendFollowup: true,
          canPause: true,
          canCancelPauseRequest: false,
          canResume: false,
          pendingFollowup: null,
          lastReceipt: null,
          ...extra,
        });
        const stateMap = { tA: makeState('tA'), tB: makeState('tB') };
        let sendAttempt = 0;
        const mockDesktop = {
          getTaskControlState: async ({ taskId }) => ({ ...stateMap[taskId] }),
          sendTaskFollowup: payload => {
            sendAttempt += 1;
            sendCalls.push({ attempt: sendAttempt, taskId: payload.taskId, text: payload.text });
            if (sendAttempt === 1) {
              return new Promise(resolve => { resolveSendA1 = resolve; });
            }
            return new Promise((_resolve, reject) => { rejectSendA2 = reject; });
          },
          pauseTask: async () => ({ ok: true }),
          resumeTask: async () => ({ ok: true }),
        };

        const ctrl = window.createAgentThreadControls({ host, desktop: mockDesktop });
        // Open A, wait for controlState
        ctrl.syncContext({ convId: 'c1', runId: 'r1', taskId: 'tA', targetName: '任务A', item: { state: 'RUNNING', version: 1 } });
        await new Promise(r => setTimeout(r, 30));
        const input = host.querySelector('#agent-thread-control-input');
        const sendBtn = host.querySelector('#agent-thread-send-btn');

        // Race 1 & 2: Start delayed send on A, switch A -> B -> A while in flight -> A must stay locked (no duplicate send!),
        // then switch back to B and resolve A's delayed IPC -> A's accepted draft must be cleared even while viewing B!
        input.value = 'delayed-A-v1';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        sendBtn.click();
        await new Promise(r => setTimeout(r, 15));

        // Switch to B while A is in flight -> B must be editable and empty
        ctrl.syncContext({ convId: 'c1', runId: 'r1', taskId: 'tB', targetName: '任务B', item: { state: 'RUNNING', version: 1 } });
        await new Promise(r => setTimeout(r, 30));
        const bEmptyWhileAInFlight = input.value === '' && !input.disabled;
        input.value = 'draft-B-keep';
        input.dispatchEvent(new Event('input', { bubbles: true }));

        // Switch back to A while A's send is STILL in flight -> A MUST remain disabled & refuse duplicate send!
        ctrl.syncContext({ convId: 'c1', runId: 'r1', taskId: 'tA', targetName: '任务A', item: { state: 'RUNNING', version: 1 } });
        await new Promise(r => setTimeout(r, 30));
        const aLockedOnReturn = Boolean(input.disabled && sendBtn.disabled && ctrl.isActionInFlightForKey('c1', 'r1', 'tA'));
        sendBtn.click(); // attempt duplicate send -> must be ignored!
        const dupBlocked = sendCalls.length === 1;

        // Switch to B and resolve A's delayed IPC while viewing B!
        ctrl.syncContext({ convId: 'c1', runId: 'r1', taskId: 'tB', targetName: '任务B', item: { state: 'RUNNING', version: 1 } });
        await new Promise(r => setTimeout(r, 20));
        stateMap.tA = makeState('tA', {
          taskVersion: 2,
          canSendFollowup: false,
          pendingFollowup: { directiveId: 'd1', status: 'queued', textPreview: 'delayed-A-v1' },
        });
        resolveSendA1({ ok: true, controlState: stateMap.tA });
        await new Promise(r => setTimeout(r, 30));

        const bDraftIntactAfterAResolve = input.value === 'draft-B-keep';
        const aDraftClearedWhileOnB = ctrl.getDraftForKey('c1', 'r1', 'tA') === '';

        // Race 3: Delayed failure on A while viewing B must NOT show error on B, and must preserve A's draft!
        stateMap.tA = makeState('tA', { taskVersion: 3, canSendFollowup: true, pendingFollowup: null });
        ctrl.syncContext({ convId: 'c1', runId: 'r1', taskId: 'tA', targetName: '任务A', item: { state: 'RUNNING', version: 3 } });
        await new Promise(r => setTimeout(r, 30));
        const aInputEmptyAfterReturn = input.value === '';
        input.value = 'retry-draft-A';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        sendBtn.click();
        await new Promise(r => setTimeout(r, 15));
        ctrl.syncContext({ convId: 'c1', runId: 'r1', taskId: 'tB', targetName: '任务B', item: { state: 'RUNNING', version: 1 } });
        await new Promise(r => setTimeout(r, 20));
        rejectSendA2(new Error('模拟延迟失败'));
        await new Promise(r => setTimeout(r, 30));
        const bHasNoErrorFromA = host.querySelector('#agent-thread-control-receipt')?.classList.contains('hidden');
        const aDraftPreservedAfterLateFail = ctrl.getDraftForKey('c1', 'r1', 'tA') === 'retry-draft-A';

        return {
          bEmptyWhileAInFlight,
          aLockedOnReturn,
          dupBlocked,
          bDraftIntactAfterAResolve,
          aDraftClearedWhileOnB,
          aInputEmptyAfterReturn,
          bHasNoErrorFromA,
          aDraftPreservedAfterLateFail,
        };
      } finally {
        host.remove();
      }
    })()`);
    assert.equal(delayedRaceCheck.bEmptyWhileAInFlight, true);
    assert.equal(delayedRaceCheck.aLockedOnReturn, true, 'Returning A->B->A while A send is in flight must stay locked');
    assert.equal(delayedRaceCheck.dupBlocked, true, 'Duplicate send while in flight must be blocked');
    assert.equal(delayedRaceCheck.bDraftIntactAfterAResolve, true);
    assert.equal(delayedRaceCheck.aDraftClearedWhileOnB, true, 'Accepted A draft must be cleared even when resolved while viewing B');
    assert.equal(delayedRaceCheck.aInputEmptyAfterReturn, true);
    assert.equal(delayedRaceCheck.bHasNoErrorFromA, true, 'Late failure on A must NOT bleed onto B');
    assert.equal(delayedRaceCheck.aDraftPreservedAfterLateFail, true, 'Late failure on A must preserve A draft');

    // 4. Historical Read-Only check
    const histCheck = await cdp.eval(`(async () => {
      const target = drafts.find(d => d.id === ${JSON.stringify(convHist)});
      openDraft(target, { targetRunId: ${JSON.stringify(runHistOldId)}, targetTaskId: ${JSON.stringify(taskHistOldId)}, expandExecPanel: true });
      await new Promise(r => setTimeout(r, 350));
      document.querySelector('#agent-detail [data-action="open-agent-thread"]')?.click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 40));
        if (!agentThreadReader.getState().loading) break;
      }
      const reader = document.getElementById('agent-thread-reader');
      return {
        zeroTextareas: reader.querySelectorAll('textarea').length === 0,
        noControlBar: !document.getElementById('agent-thread-control-bar'),
        footerText: document.querySelector('#agent-thread-footer .agent-thread-footer-text')?.textContent || '',
      };
    })()`);
    assert.equal(histCheck.zeroTextareas, true);
    assert.equal(histCheck.noControlBar, true);
    assert.ok(histCheck.footerText.includes('历史轮次只读'));

    // 5. Reload persistence replay check: Task A must replay Turn 1 -> Follow-up -> Turn 2 in exact order
    await cdp.eval(`window.__u7PreReload = true;`);
    await cdp.send('Page.reload', { ignoreCache: true });
    const reloadedReady = await waitForBootReady(
      cdp,
      `!window.__u7PreReload && Boolean(document.getElementById('agent-thread-reader') && typeof agentThreadReader === 'object' && typeof drafts !== 'undefined' && Array.isArray(drafts) && drafts.some(d => d.id === ${JSON.stringify(convMain)}))`,
    );
    assert.ok(reloadedReady, 'Electron renderer did not recover after reload');

    const replayOrderCheck = await cdp.eval(`(async () => {
      const target = drafts.find(d => d.id === ${JSON.stringify(convMain)});
      openDraft(target);
      await new Promise(r => setTimeout(r, 350));
      agentThreadReader.open({ convId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskAId)} });
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 50));
        if (!agentThreadReader.getState().loading && agentThreadReader.getState().eventCount > 0) break;
      }
      await new Promise(r => setTimeout(r, 120));
      const entries = [...document.querySelectorAll('#agent-thread-timeline .agent-thread-entry')];
      const kinds = entries.map(e => e.dataset.entryKind);
      const fuIdx = kinds.indexOf('followup');
      const fullText = document.getElementById('agent-thread-timeline')?.textContent || '';
      const turn1Idx = fullText.indexOf('TURN1_DONE');
      const fuTextIdx = fullText.indexOf('TaskA 草稿：请补充边界用例');
      const turn2Idx = fullText.indexOf('FOLLOWUP_APPLIED');
      return {
        kinds,
        fuIdx,
        chronologicalOrder: turn1Idx >= 0 && fuTextIdx > turn1Idx && turn2Idx > fuTextIdx,
        zeroTextareasOnReplay: document.getElementById('agent-thread-reader').querySelectorAll('textarea').length === 0,
      };
    })()`);
    assert.ok(replayOrderCheck.fuIdx > 0, `Follow-up entry must appear after Turn 1, got kinds: ${JSON.stringify(replayOrderCheck.kinds)}`);
    assert.equal(replayOrderCheck.chronologicalOrder, true, 'Replay must preserve Turn 1 -> Follow-up -> Turn 2 order');
    assert.equal(replayOrderCheck.zeroTextareasOnReplay, true);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'control-1280-followup-replay-light.png'));

    assert.deepEqual(rendererExceptions, [], `Unexpected renderer exceptions: ${rendererExceptions.join(' | ')}`);
    await cdp.close();
  } finally {
    await stopElectronChild(child);
    await removeTempDir(runTmpDir);
  }
});
