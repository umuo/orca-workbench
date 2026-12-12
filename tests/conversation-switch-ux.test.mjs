import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CdpClient,
  buildElectronTestEnv,
  getFreePort,
  isProcessGroupAlive,
  removeTempDir,
  resolveTestTempRoot,
  spawnElectron,
  stopElectronChild,
  waitForPageTarget,
} from './electron-test-helpers.mjs';
import { TaskStore } from '../runtime/task-store.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function seedSwitchTestDb(userDataDir, projectDir) {
  const dbPath = path.join(userDataDir, 'super-agent.sqlite');
  const store = new TaskStore(dbPath);
  const baseTs = Date.now() - 200 * 60_000;

  const longConvA = 'conv-long-a';
  const longConvB = 'conv-long-b';
  const shortConvC = 'conv-short-c';
  const histRunConv = 'conv-hist-run';

  const insertConv = store.db.prepare(`
    INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated)
    VALUES(?,?,?,?,0,1,?,?)
  `);
  const insertMsg = store.db.prepare(`
    INSERT INTO sa_messages(id, conversation_id, run_id, role, content, mentions_json, metadata_json, created)
    VALUES(?,?,?,?,?,?,?,?)
  `);
  const insertRun = store.db.prepare(`
    INSERT INTO sa_runs(id, conversation, goal, status, project_root, created, updated)
    VALUES(?,?,?,?,?,?,?)
  `);
  const insertTask = store.db.prepare(`
    INSERT INTO sa_tasks(id, run, plan_key, spec, state, kind, created, updated)
    VALUES(?,?,?,?,?,?,?,?)
  `);

  const seedMessages = (convId, count, tag, startTs) => {
    for (let i = 0; i < count; i++) {
      const isUser = i % 2 === 0;
      const turnNo = Math.floor(i / 2) + 1;
      const created = new Date(startTs + i * 1000).toISOString();
      let content;
      if (isUser) {
        content = `[${tag}] 第 ${turnNo} 轮问题：请检查模块 ${turnNo % 17}${turnNo === 5 ? ' UNIQUE_EARLY_NEEDLE_5' : ''}。`;
      } else if (turnNo % 10 === 0) {
        content = `### [${tag}] 第 ${turnNo} 轮结论\n\n\`\`\`js\nexport const turn_${turnNo} = '${convId}';\n\`\`\``;
      } else {
        content = `[${tag}] 第 ${turnNo} 轮回复：消息 #${i + 1} 已核对。`;
      }
      insertMsg.run(`${convId}-msg-${String(i).padStart(4, '0')}`, convId, null, isUser ? 'user' : 'assistant', content, '[]', '{}', created);
    }
  };

  store.db.exec('BEGIN');
  try {
    const tsA = new Date(baseTs + 199 * 60_000).toISOString();
    const tsB = new Date(baseTs + 198 * 60_000).toISOString();
    const tsC = new Date(baseTs + 197 * 60_000).toISOString();
    const tsH = new Date(baseTs + 196 * 60_000).toISOString();

    insertConv.run(longConvA, '长会话 A（1000条消息）', projectDir, null, tsA, tsA);
    seedMessages(longConvA, 1000, 'LONG-A', baseTs);

    insertConv.run(longConvB, '长会话 B（1000条消息）', projectDir, null, tsB, tsB);
    seedMessages(longConvB, 1000, 'LONG-B', baseTs + 5000);

    insertConv.run(shortConvC, '短会话 C（6条消息）', projectDir, null, tsC, tsC);
    seedMessages(shortConvC, 6, 'SHORT-C', baseTs + 10000);

    insertConv.run(histRunConv, '历史 Run 会话 H', projectDir, 'run-hist-new', tsH, tsH);
    insertRun.run('run-hist-old', histRunConv, '历史轮次目标：旧 Run 任务验收', 'COMPLETED', projectDir, tsH, tsH);
    insertTask.run('task-hist-old-1', 'run-hist-old', 'T1', JSON.stringify({ title: '旧轮次任务 1', agent: 'codex', prompt: 'old task' }), 'SUCCEEDED', 'execute', tsH, tsH);
    insertRun.run('run-hist-new', histRunConv, '最新轮次目标：新 Run 任务验收', 'COMPLETED', projectDir, tsA, tsA);
    insertTask.run('task-hist-new-1', 'run-hist-new', 'T1', JSON.stringify({ title: '最新轮次任务 1', agent: 'codex', prompt: 'new task' }), 'SUCCEEDED', 'execute', tsA, tsA);
    seedMessages(histRunConv, 20, 'HIST-H', baseTs + 20000);

    for (let c = 0; c < 196; c++) {
      const id = `conv-bg-${String(c).padStart(3, '0')}`;
      const ts = new Date(baseTs + c * 60_000).toISOString();
      insertConv.run(id, `合成会话 #${c + 1}`, projectDir, null, ts, ts);
      insertMsg.run(`${id}-m0`, id, null, 'user', `背景会话 #${c + 1} 提问`, '[]', '{}', ts);
      insertMsg.run(`${id}-m1`, id, null, 'assistant', `背景会话 #${c + 1} 回复`, '[]', '{}', ts);
    }
    store.db.exec('COMMIT');
  } catch (err) {
    store.db.exec('ROLLBACK');
    throw err;
  } finally {
    store.db.close();
  }

  return { longConvA, longConvB, shortConvC, histRunConv };
}

test('Static contract: safe DOM APIs and CSP preserved across conversation switching modules', async () => {
  const html = await readFile(path.join(repoRoot, 'ui', 'index.html'), 'utf8');
  const appJs = await readFile(path.join(repoRoot, 'ui', 'app.js'), 'utf8');
  const chatContextJs = await readFile(path.join(repoRoot, 'ui', 'chat-context.js'), 'utf8');

  assert.match(html, /Content-Security-Policy" content="default-src 'self'/);
  for (const [name, src] of [['ui/app.js', appJs], ['ui/chat-context.js', chatContextJs]]) {
    assert.equal(
      /\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/.test(src),
      false,
      `${name} must not assign innerHTML/outerHTML/insertAdjacentHTML`,
    );
  }
});

test('Electron E2E Conversation Switching: zero unchanged DOM rebuilds, anchor stability, async race safety, drafts, and historical run jump', async () => {
  const tempRoot = resolveTestTempRoot();
  await mkdir(tempRoot, { recursive: true });
  const baseTmp = await mkdtemp(path.join(tempRoot, 'orca-conv-switch-e2e-'));
  const userDataDir = path.join(baseTmp, 'user-data');
  const projectDir = path.join(baseTmp, 'proj');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(projectDir, 'README.md'), '# Conversation Switch E2E\n');

  const ids = seedSwitchTestDb(userDataDir, projectDir);
  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot: projectDir });
  const child = spawnElectron(port, env, repoRoot);

  let cdp = null;
  let testErr = null;
  try {
    const target = await waitForPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 820,
      deviceScaleFactor: 2,
      mobile: false,
    });

    const bootInfo = await cdp.eval(`(async () => {
      for (let i = 0; i < 200; i++) {
        if (
          typeof drafts !== 'undefined'
          && Array.isArray(drafts)
          && drafts.length >= 200
          && Boolean(projectInfo?.rootPath)
          && document.querySelector('[data-thread-id="${ids.longConvA}"] .thread-item')
          && document.querySelector('[data-thread-id="${ids.longConvB}"] .thread-item')
        ) {
          return {
            draftCount: drafts.length,
            msgCountA: drafts.find(d => d.id === '${ids.longConvA}')?.messages?.length || 0,
            msgCountB: drafts.find(d => d.id === '${ids.longConvB}')?.messages?.length || 0,
            hasRequire: typeof require !== 'undefined',
            hasProcess: typeof process !== 'undefined',
            projectRoot: projectInfo?.rootPath || '',
          };
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return null;
    })()`);
    assert.ok(bootInfo, 'App did not boot with 200 synthetic conversations');
    assert.equal(bootInfo.hasRequire, false, 'Default Electron sandbox must remain active');
    assert.equal(bootInfo.hasProcess, false, 'Default Electron sandbox must remain active');
    assert.equal(bootInfo.projectRoot, projectDir);
    assert.ok(bootInfo.draftCount >= 200);
    assert.equal(bootInfo.msgCountA, 1000);
    assert.equal(bootInfo.msgCountB, 1000);

    const results = await cdp.eval(`(async () => {
      const raf = () => new Promise(r => requestAnimationFrame(() => r()));
      const raf2 = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      const scroller = document.getElementById('timeline-scroll');
      const turnsWrap = document.getElementById('conversation-turns');
      const ta = document.getElementById('draft');

      const clickThread = (convId) => {
        const btn = document.querySelector(\`[data-thread-id="\${convId}"] .thread-item\`);
        if (!btn) throw new Error('Missing thread button for ' + convId);
        btn.click();
        return btn;
      };

      const findTopVisibleCard = () => {
        const sr = scroller.getBoundingClientRect();
        for (const c of turnsWrap.children) {
          const r = c.getBoundingClientRect();
          if (r.bottom > sr.top + 4 && r.top < sr.bottom - 4) {
            return { key: c.dataset.renderKey, topOffset: r.top - sr.top };
          }
        }
        return null;
      };

      // 1. Prime A and B, then switch 30 times A <-> B and assert 0 unchanged DOM rebuilds & 0 cross-session leaks
      clickThread('${ids.longConvA}');
      await raf2();
      await new Promise(r => setTimeout(r, 40));
      clickThread('${ids.longConvB}');
      await raf2();
      await new Promise(r => setTimeout(r, 40));

      let createdNodesAcross30 = 0;
      let sidebarFullRendersAcross30 = 0;
      let leakedCrossSession = false;
      const origCreate = window.createTurnNode;
      const origSidebar = window.renderSidebarThreads;
      window.createTurnNode = function(...args) {
        createdNodesAcross30++;
        return origCreate.apply(this, args);
      };
      window.renderSidebarThreads = function(...args) {
        sidebarFullRendersAcross30++;
        return origSidebar.apply(this, args);
      };

      const switchSyncSamples = [];
      for (let i = 0; i < 30; i++) {
        const targetId = i % 2 === 0 ? '${ids.longConvA}' : '${ids.longConvB}';
        const expectedTag = i % 2 === 0 ? '[LONG-A]' : '[LONG-B]';
        const forbiddenTag = i % 2 === 0 ? '[LONG-B]' : '[LONG-A]';
        const t0 = performance.now();
        const btn = clickThread(targetId);
        switchSyncSamples.push(performance.now() - t0);

        const lastText = turnsWrap.lastElementChild?.textContent || '';
        const firstText = turnsWrap.firstElementChild?.textContent || '';
        if (
          active !== targetId
          || btn.getAttribute('aria-current') !== 'true'
          || !lastText.includes(expectedTag)
          || firstText.includes(forbiddenTag)
          || lastText.includes(forbiddenTag)
        ) {
          leakedCrossSession = true;
        }
        await raf();
      }
      window.createTurnNode = origCreate;
      window.renderSidebarThreads = origSidebar;
      await raf2();

      // 2. Verify pendingScrollRestoreConvId does not get stuck on direct chat (no runId)
      const pendingStuckDirectChat = pendingScrollRestoreConvId !== null;

      // 3. Off-bottom reading + new message arriving -> anchor drift <= 2px, no jump to bottom
      clickThread('${ids.longConvA}');
      await raf2();
      scroller.scrollTop = Math.max(600, Math.floor((scroller.scrollHeight - scroller.clientHeight) * 0.45));
      await raf2();
      const distBeforeOffBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const anchorBeforeNew = findTopVisibleCard();
      const draftA = drafts.find(d => d.id === '${ids.longConvA}');
      draftA.messages.push({
        id: 'conv-long-a-live-new-1',
        role: 'assistant',
        content: '离底阅读时收到的新消息，不得拉扯视口。',
        created: new Date().toISOString(),
      });
      displayPlan(draftA, { skipAnimation: false });
      await raf2();
      const anchorAfterNewEl = anchorBeforeNew
        ? turnsWrap.querySelector(\`[data-render-key="\${CSS.escape(anchorBeforeNew.key)}"]\`)
        : null;
      const offBottomNewMsgDriftPx = (anchorBeforeNew && anchorAfterNewEl)
        ? Math.abs((anchorAfterNewEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top) - anchorBeforeNew.topOffset)
        : 9999;
      const offBottomStillOffBottom = (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) > 500;

      // 4. Scroll near top of windowed long conversation -> auto-loads older chunk with anchor drift <= 2px
      const countBeforeExpand = turnsWrap.children.length;
      scroller.scrollTop = 260;
      await raf();
      const anchorBeforeExpand = findTopVisibleCard();
      scroller.dispatchEvent(new Event('scroll'));
      await raf2();
      const countAfterExpand = turnsWrap.children.length;
      const anchorAfterExpandEl = anchorBeforeExpand
        ? turnsWrap.querySelector(\`[data-render-key="\${CSS.escape(anchorBeforeExpand.key)}"]\`)
        : null;
      const olderExpandDriftPx = (anchorBeforeExpand && anchorAfterExpandEl)
        ? Math.abs((anchorAfterExpandEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top) - anchorBeforeExpand.topOffset)
        : 9999;

      // 5. Long <-> Short switch preserves off-bottom reading anchor <= 2px
      scroller.scrollTop = Math.max(700, Math.floor((scroller.scrollHeight - scroller.clientHeight) * 0.5));
      await raf2();
      const anchorBeforeShort = findTopVisibleCard();
      clickThread('${ids.shortConvC}');
      await raf2();
      const shortTurnsCount = turnsWrap.children.length;
      const shortHasOnlyC = Array.from(turnsWrap.children).every(n => (n.textContent || '').includes('[SHORT-C]'));
      clickThread('${ids.longConvA}');
      await raf2();
      const anchorAfterShortEl = anchorBeforeShort
        ? turnsWrap.querySelector(\`[data-render-key="\${CSS.escape(anchorBeforeShort.key)}"]\`)
        : null;
      const longShortReturnDriftPx = (anchorBeforeShort && anchorAfterShortEl)
        ? Math.abs((anchorAfterShortEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top) - anchorBeforeShort.topOffset)
        : 9999;

      // 6. At-bottom user follows new message (both live and after returning from another conversation)
      scroller.scrollTop = scroller.scrollHeight;
      await raf2();
      draftA.messages.push({
        id: 'conv-long-a-live-new-2',
        role: 'assistant',
        content: '底部跟随新消息：段落一\\n\\n段落二\\n\\n段落三。',
        created: new Date().toISOString(),
      });
      displayPlan(draftA, { skipAnimation: false });
      await raf2();
      const atBottomDistAfterLive = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;

      // Leave A while at bottom -> message arrives in A while viewing C -> return to A lands at bottom
      clickThread('${ids.shortConvC}');
      await raf2();
      draftA.messages.push({
        id: 'conv-long-a-bg-new-3',
        role: 'assistant',
        content: '切走期间到达的新消息，切回底部会话应保持在最底。',
        created: new Date().toISOString(),
      });
      clickThread('${ids.longConvA}');
      await raf2();
      const atBottomDistAfterReturn = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const bgMsgVisibleAtEnd = turnsWrap.lastElementChild?.dataset?.messageId === 'conv-long-a-bg-new-3';

      // 7. Draft text, selection range, popover closure, and focus/selection behavior across switches
      ta.blur();
      clickThread('${ids.shortConvC}');
      await raf2();
      ta.blur();
      clickThread('${ids.longConvA}');
      await raf2();
      ta.focus();
      ta.value = '/goal';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const slashOpenedOnA = !document.getElementById('slash-popover')?.classList.contains('hidden');
      ta.value = '长会话A未发送草稿_保留选区';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.setSelectionRange(3, 8);
      // Simulate real mouse click on sidebar button (blur textarea -> focus sidebar button -> click)
      const btnC = document.querySelector('[data-thread-id="${ids.shortConvC}"] .thread-item');
      ta.blur();
      btnC.focus();
      btnC.click();
      await raf2();
      const slashClosedOnSwitch = document.getElementById('slash-popover')?.classList.contains('hidden');
      const valOnCInitial = ta.value;
      const noFocusStealOnC = document.activeElement !== ta;
      ta.focus();
      ta.value = '短会话C独立草稿';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.setSelectionRange(1, 4);
      const btnA = document.querySelector('[data-thread-id="${ids.longConvA}"] .thread-item');
      ta.blur();
      btnA.focus();
      btnA.click();
      await raf2();
      const restoredValA = ta.value;
      const noFocusStealOnA = document.activeElement !== ta;
      ta.focus();
      const restoredSelStartA = ta.selectionStart;
      const restoredSelEndA = ta.selectionEnd;
      // Clear test drafts cleanly
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      clickThread('${ids.shortConvC}');
      await raf2();
      const restoredValC = ta.value;
      ta.focus();
      const restoredSelStartC = ta.selectionStart;
      const restoredSelEndC = ta.selectionEnd;
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));

      // 8. Rapid A -> B switch & stale rAF / async refresh protection
      clickThread('${ids.longConvA}');
      await raf2();
      scroller.scrollTop = scroller.scrollHeight;
      await raf2();
      // Push new message on A (queues bottom-follow rAF), then immediately switch to B (scrolled off-bottom)
      clickThread('${ids.longConvB}');
      await raf2();
      const midTopB = Math.max(600, Math.floor((scroller.scrollHeight - scroller.clientHeight) * 0.4));
      scroller.scrollTop = midTopB;
      await raf2();
      const savedTopB = scroller.scrollTop;
      clickThread('${ids.longConvA}');
      await raf2();
      scroller.scrollTop = scroller.scrollHeight;
      draftA.messages.push({
        id: 'conv-long-a-race-raf',
        role: 'assistant',
        content: '触发 rAF 滚动后立刻切到 B，不能把 B 拉到底部。',
        created: new Date().toISOString(),
      });
      displayPlan(draftA, { skipAnimation: false });
      clickThread('${ids.longConvB}');
      await raf2();
      const bStillMidAfterRaceRaf = Math.abs(scroller.scrollTop - savedTopB) <= 2 && active === '${ids.longConvB}';

      // 9. Historical Run jump -> banner + historical dataset -> switch to C -> return to H clears override
      const histDraft = drafts.find(d => d.id === '${ids.histRunConv}');
      await openDraft(histDraft, { targetRunId: 'run-hist-old' });
      await raf2();
      const histJumpState = {
        activeId: active,
        bannerVisible: !document.getElementById('historical-run-banner')?.classList.contains('hidden'),
        bannerText: document.getElementById('historical-run-label')?.textContent || '',
        datasetHistorical: document.getElementById('agent-turn')?.dataset?.historicalRun || '',
        datasetRunId: document.getElementById('agent-turn')?.dataset?.runId || '',
        msgCount: histDraft.messages.length,
      };
      clickThread('${ids.histRunConv}');
      await raf2();
      await new Promise(r => setTimeout(r, 60));
      const histClearedAfterReopen = document.getElementById('historical-run-banner')?.classList.contains('hidden');

      // 10. Anchor jump from bottom & off-bottom (no 1000-turn mount!), visible check, forward reading, new msg while anchored, return-to-latest
      clickThread('${ids.longConvB}');
      await raf2();
      scroller.scrollTop = scroller.scrollHeight;
      await raf2();
      jumpToChatAnchor(4);
      await raf2();
      const bCountAfterJumpFromBottom = turnsWrap.children.length;
      const bTurn5El = turnsWrap.querySelector('[data-render-key="id:${ids.longConvB}-msg-0008"]');
      const bScrollerRect1 = scroller.getBoundingClientRect();
      const bTurn5Rect1 = bTurn5El ? bTurn5El.getBoundingClientRect() : null;
      const bTurn5VisibleAfterJump = Boolean(
        bTurn5Rect1 && bTurn5Rect1.bottom > bScrollerRect1.top && bTurn5Rect1.top < bScrollerRect1.bottom,
      );
      const bTurn5TopBeforeNewMsg = bTurn5Rect1 ? (bTurn5Rect1.top - bScrollerRect1.top) : null;

      // New message arrives while viewing Turn 5 -> must NOT mount 1001 turns and must keep Turn 5 anchored <= 2px
      const draftB = drafts.find(d => d.id === '${ids.longConvB}');
      draftB.messages.push({
        id: 'conv-long-b-anchor-new-1',
        role: 'assistant',
        content: '历史锚点浏览期间到达的新消息，不可触发全量挂载。',
        created: new Date().toISOString(),
      });
      displayPlan(draftB, { skipAnimation: false });
      await raf2();
      const bCountAfterAnchorNewMsg = turnsWrap.children.length;
      const bTurn5ElAfterNew = turnsWrap.querySelector('[data-render-key="id:${ids.longConvB}-msg-0008"]');
      const bTurn5DriftOnAnchorNewMsg = (bTurn5TopBeforeNewMsg !== null && bTurn5ElAfterNew)
        ? Math.abs((bTurn5ElAfterNew.getBoundingClientRect().top - scroller.getBoundingClientRect().top) - bTurn5TopBeforeNewMsg)
        : 9999;

      // Read forward by clicking "加载后续消息" -> mounts next page without mounting all 1001
      const loadNewerBtn = document.querySelector('#turn-window-newer-bar [data-action="load-newer"]');
      const newerBarVisibleOnAnchor = Boolean(loadNewerBtn && !document.getElementById('turn-window-newer-bar')?.classList.contains('hidden'));
      loadNewerBtn?.click();
      await raf2();
      const bCountAfterLoadNewer = turnsWrap.children.length;

      // Return to latest -> mounts tail page (<= 80 turns, NOT 1001) and lands at bottom showing new message
      const jumpLatestBtn = document.querySelector('#turn-window-newer-bar [data-action="jump-latest"]');
      jumpLatestBtn?.click();
      await raf2();
      const bCountAfterJumpLatest = turnsWrap.children.length;
      const bDistAfterJumpLatest = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const bLatestNewMsgVisible = turnsWrap.lastElementChild?.dataset?.messageId === 'conv-long-b-anchor-new-1';

      // Also test off-bottom -> jumpToChatAnchor(4) -> new message arrives -> still <= 80 turns mounted!
      scroller.scrollTop = Math.max(400, Math.floor((scroller.scrollHeight - scroller.clientHeight) * 0.4));
      await raf2();
      jumpToChatAnchor(4);
      await raf2();
      draftB.messages.push({
        id: 'conv-long-b-anchor-new-2',
        role: 'assistant',
        content: '从离底跳到第5轮后再来新消息，仍保持按页挂载。',
        created: new Date().toISOString(),
      });
      displayPlan(draftB, { skipAnimation: false });
      await raf2();
      const bCountAfterOffBottomJumpNewMsg = turnsWrap.children.length;
      document.querySelector('#turn-window-newer-bar [data-action="jump-latest"]')?.click();
      await raf2();
      const bLatestNewMsg2Visible = turnsWrap.lastElementChild?.dataset?.messageId === 'conv-long-b-anchor-new-2';

      // 10b. Explicit user send (displayDrafts({ scrollToBottom: true })) from anchor page -> resets to tail 60, shows sent user msg at bottom, clears anchor bar; rapid switch cancels stale rAF
      scroller.scrollTop = scroller.scrollHeight;
      await raf2();
      jumpToChatAnchor(4);
      await new Promise(r => setTimeout(r, 600));
      const sentMsgId = 'conv-long-b-explicit-user-send-1';
      currentDraft().messages.push({
        id: sentMsgId,
        role: 'user',
        content: '锚点浏览时主动发出的用户消息，必须切回尾页60条并滚到底可见。',
        created: new Date().toISOString(),
      });
      displayDrafts({ scrollToBottom: true });
      await new Promise(r => setTimeout(r, 700));
      const explicitSendMountedCount = turnsWrap.children.length;
      const explicitSendLastEl = turnsWrap.lastElementChild;
      const explicitSendLastId = explicitSendLastEl?.dataset?.messageId || '';
      const explicitSendDistBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      const explicitSendLastRect = explicitSendLastEl ? explicitSendLastEl.getBoundingClientRect() : null;
      const explicitSendScrollerRect = scroller.getBoundingClientRect();
      const explicitSendMsgVisible = Boolean(
        explicitSendLastRect
        && explicitSendLastRect.bottom > explicitSendScrollerRect.top
        && explicitSendLastRect.top < explicitSendScrollerRect.bottom,
      );
      const explicitSendNewerBarHidden = Boolean(
        !document.getElementById('turn-window-newer-bar')
        || document.getElementById('turn-window-newer-bar').classList.contains('hidden'),
      );
      const explicitSendPageMode = turnPageByConv.get('${ids.longConvB}')?.mode || '';

      // Rapid switch right after explicit scrollToBottom on B -> stale rAF must NOT pull A away from off-bottom reading position
      clickThread('${ids.longConvA}');
      await raf2();
      const aOffBottomTarget = Math.max(600, Math.floor((scroller.scrollHeight - scroller.clientHeight) * 0.4));
      scroller.scrollTop = aOffBottomTarget;
      await raf2();
      const aSavedTopBeforeRace = scroller.scrollTop;
      clickThread('${ids.longConvB}');
      await raf2();
      jumpToChatAnchor(4);
      await raf2();
      draftB.messages.push({
        id: 'conv-long-b-explicit-user-send-race',
        role: 'user',
        content: '主动发送触发 scrollToBottom 后立刻切去 A，旧 rAF 不得拉走 A。',
        created: new Date().toISOString(),
      });
      displayDrafts({ scrollToBottom: true });
      clickThread('${ids.longConvA}');
      await raf2();
      const aPreservedTopAfterExplicitSendRace = Math.abs(scroller.scrollTop - aSavedTopBeforeRace) <= 2 && active === '${ids.longConvA}';

      // Historical run viewing must not be forced off historical view by scrollToBottom on another or historical draft
      await openDraft(histDraft, { targetRunId: 'run-hist-old' });
      await raf2();
      displayDrafts({ scrollToBottom: true });
      await raf2();
      const histStillHistoricalAfterScrollOpt = !document.getElementById('historical-run-banner')?.classList.contains('hidden')
        && document.getElementById('agent-turn')?.dataset?.historicalRun === 'true';

      // 11. Cmd+F Find across 1000-message conversation must NOT mount all 1000 turns (neither during search nor on later switches)
      clickThread('${ids.longConvA}');
      await raf2();
      chatContext.openFindBar();
      const findInput = document.getElementById('thread-find-input');
      findInput.value = 'UNIQUE_EARLY_NEEDLE_5';
      findInput.dispatchEvent(new Event('input', { bubbles: true }));
      await raf2();
      const findResultCount = document.getElementById('thread-find-count')?.textContent || '';
      const countDuringFind = turnsWrap.children.length;
      chatContext.closeFindBar({ clear: true });
      clickThread('${ids.shortConvC}');
      await raf2();
      clickThread('${ids.longConvA}');
      await raf2();
      const countAfterFindSwitchBack = turnsWrap.children.length;

      // 12. Parked cache total nodes stay strictly bounded <= CONVERSATION_TURN_CACHE_MAX_NODES
      const parkedNodesWithinCap = parkedTurnNodeCount <= CONVERSATION_TURN_CACHE_MAX_NODES;

      // 13. Structural sidebar change (deleting active draft and calling openDraft on next) must refresh sidebar DOM
      const victimId = 'conv-bg-000';
      clickThread(victimId);
      await raf2();
      const victimConnectedBefore = Boolean(document.querySelector(\`#threads .thread-entry[data-thread-id="\${victimId}"]\`));
      drafts = drafts.filter(d => d.id !== victimId);
      invalidateConversationTurnCache(victimId);
      openDraft(drafts.find(d => d.id === '${ids.shortConvC}'));
      await raf2();
      const victimRemovedFromSidebar = !document.querySelector(\`#threads .thread-entry[data-thread-id="\${victimId}"]\`);

      return {
        createdNodesAcross30,
        sidebarFullRendersAcross30,
        leakedCrossSession,
        switchSyncSamples,
        pendingStuckDirectChat,
        distBeforeOffBottom,
        offBottomNewMsgDriftPx,
        offBottomStillOffBottom,
        countBeforeExpand,
        countAfterExpand,
        olderExpandDriftPx,
        shortTurnsCount,
        shortHasOnlyC,
        longShortReturnDriftPx,
        atBottomDistAfterLive,
        atBottomDistAfterReturn,
        bgMsgVisibleAtEnd,
        slashOpenedOnA,
        slashClosedOnSwitch,
        valOnCInitial,
        noFocusStealOnC,
        restoredValA,
        restoredSelStartA,
        restoredSelEndA,
        noFocusStealOnA,
        restoredValC,
        restoredSelStartC,
        restoredSelEndC,
        bStillMidAfterRaceRaf,
        histJumpState,
        histClearedAfterReopen,
        bCountAfterJumpFromBottom,
        bTurn5VisibleAfterJump,
        bCountAfterAnchorNewMsg,
        bTurn5DriftOnAnchorNewMsg,
        newerBarVisibleOnAnchor,
        bCountAfterLoadNewer,
        bCountAfterJumpLatest,
        bDistAfterJumpLatest,
        bLatestNewMsgVisible,
        bCountAfterOffBottomJumpNewMsg,
        bLatestNewMsg2Visible,
        explicitSendMountedCount,
        explicitSendLastId,
        explicitSendDistBottom,
        explicitSendMsgVisible,
        explicitSendNewerBarHidden,
        explicitSendPageMode,
        aPreservedTopAfterExplicitSendRace,
        histStillHistoricalAfterScrollOpt,
        findResultCount,
        countDuringFind,
        countAfterFindSwitchBack,
        parkedNodesWithinCap,
        victimConnectedBefore,
        victimRemovedFromSidebar,
      };
    })()`);

    assert.equal(results.createdNodesAcross30, 0, 'Unchanged history DOM must not be rebuilt across 30 A/B switches');
    assert.equal(results.sidebarFullRendersAcross30, 0, 'Active-only switch between loaded threads should not re-render all 200 sidebar items');
    assert.equal(results.leakedCrossSession, false, 'Switching must never leak another conversation content or wrong active state');
    assert.equal(results.pendingStuckDirectChat, false, 'pendingScrollRestoreConvId must clear on direct chats without runId');

    assert.ok(results.distBeforeOffBottom > 500, 'Off-bottom test must actually be away from bottom');
    assert.ok(results.offBottomNewMsgDriftPx <= 2, `Off-bottom new message anchor drift (${results.offBottomNewMsgDriftPx}px) must be <= 2px`);
    assert.equal(results.offBottomStillOffBottom, true, 'Off-bottom reader must not be yanked to bottom on new message');

    assert.ok(results.countAfterExpand > results.countBeforeExpand, 'Scrolling near top of long conversation must load older messages');
    assert.ok(results.olderExpandDriftPx <= 2, `Older-chunk expansion anchor drift (${results.olderExpandDriftPx}px) must be <= 2px`);

    assert.equal(results.shortTurnsCount, 6);
    assert.equal(results.shortHasOnlyC, true);
    assert.ok(results.longShortReturnDriftPx <= 2, `Long<->Short return anchor drift (${results.longShortReturnDriftPx}px) must be <= 2px`);

    assert.ok(results.atBottomDistAfterLive <= 2, `At-bottom user must stay at bottom on new message (dist=${results.atBottomDistAfterLive}px)`);
    assert.ok(results.atBottomDistAfterReturn <= 2, `Bottom-parked user must land at bottom when new message arrived while away (dist=${results.atBottomDistAfterReturn}px)`);
    assert.equal(results.bgMsgVisibleAtEnd, true);

    assert.equal(results.slashOpenedOnA, true);
    assert.equal(results.slashClosedOnSwitch, true, 'Slash popover from A must close when switching to C');
    assert.equal(results.valOnCInitial, '');
    assert.equal(results.noFocusStealOnC, true, 'Switching via sidebar click must not steal focus to textarea');
    assert.equal(results.restoredValA, '长会话A未发送草稿_保留选区');
    assert.equal(results.restoredSelStartA, 3);
    assert.equal(results.restoredSelEndA, 8);
    assert.equal(results.noFocusStealOnA, true);
    assert.equal(results.restoredValC, '短会话C独立草稿');
    assert.equal(results.restoredSelStartC, 1);
    assert.equal(results.restoredSelEndC, 4);

    assert.equal(results.bStillMidAfterRaceRaf, true, 'Stale bottom-follow rAF from A must not hijack B scrollTop');

    assert.equal(results.histJumpState.activeId, ids.histRunConv);
    assert.equal(results.histJumpState.bannerVisible, true);
    assert.match(results.histJumpState.bannerText, /旧 Run 任务验收/);
    assert.equal(results.histJumpState.datasetHistorical, 'true');
    assert.equal(results.histJumpState.datasetRunId, 'run-hist-old');
    assert.equal(results.histJumpState.msgCount, 20);
    assert.equal(results.histClearedAfterReopen, true);

    assert.ok(results.bCountAfterJumpFromBottom <= 80, `jumpToChatAnchor from bottom must NOT mount 1000 turns (got ${results.bCountAfterJumpFromBottom})`);
    assert.equal(results.bTurn5VisibleAfterJump, true, 'Jumped anchor turn #5 must be visible inside timeline viewport');
    assert.ok(results.bCountAfterAnchorNewMsg <= 80, `New message while viewing anchor must NOT mount 1001 turns (got ${results.bCountAfterAnchorNewMsg})`);
    assert.ok(results.bTurn5DriftOnAnchorNewMsg <= 2, `Turn #5 anchor drift on new message (${results.bTurn5DriftOnAnchorNewMsg}px) must be <= 2px`);
    assert.equal(results.newerBarVisibleOnAnchor, true, 'Newer-messages / jump-latest bar must be visible while viewing earlier anchor page');
    assert.ok(results.bCountAfterLoadNewer > results.bCountAfterAnchorNewMsg && results.bCountAfterLoadNewer <= 160, `Load-newer must incrementally extend page (got ${results.bCountAfterLoadNewer})`);
    assert.ok(results.bCountAfterJumpLatest <= 80, `Jump-latest must mount only tail page (got ${results.bCountAfterJumpLatest})`);
    assert.ok(results.bDistAfterJumpLatest <= 2, `Jump-latest must scroll to bottom (dist=${results.bDistAfterJumpLatest}px)`);
    assert.equal(results.bLatestNewMsgVisible, true, 'Jump-latest must show newly arrived message at bottom');
    assert.ok(results.bCountAfterOffBottomJumpNewMsg <= 80, `Off-bottom -> jumpToChatAnchor -> new message must NOT mount 1001 turns (got ${results.bCountAfterOffBottomJumpNewMsg})`);
    assert.equal(results.bLatestNewMsg2Visible, true);

    assert.ok(results.explicitSendMountedCount <= 80, `Explicit send from anchor must reset to tail page <= 80 turns (got ${results.explicitSendMountedCount})`);
    assert.equal(results.explicitSendLastId, 'conv-long-b-explicit-user-send-1', 'Explicitly sent user message must be mounted as last turn');
    assert.ok(results.explicitSendDistBottom <= 2, `Explicit send from anchor must scroll to bottom (dist=${results.explicitSendDistBottom}px)`);
    assert.equal(results.explicitSendMsgVisible, true, 'Explicitly sent user message must be visible in viewport');
    assert.equal(results.explicitSendNewerBarHidden, true, 'Old anchor newer-messages bar must clear after returning to tail on explicit send');
    assert.equal(results.explicitSendPageMode, 'tail', 'Explicit send must reset page mode from anchor to tail');
    assert.equal(results.aPreservedTopAfterExplicitSendRace, true, 'Stale explicit scrollToBottom rAF from B must not pull A off its reading position');
    assert.equal(results.histStillHistoricalAfterScrollOpt, true, 'Historical run view must remain intact');

    assert.equal(results.findResultCount, '1 / 1', 'Cmd+F find must search across full 1000-message history');
    assert.ok(results.countDuringFind <= 80, `Cmd+F reveal must mount only the target page, not all 1000 turns (got ${results.countDuringFind})`);
    assert.ok(results.countAfterFindSwitchBack <= 80, `Switching back after Cmd+F must NOT mount all 1000 turns (got ${results.countAfterFindSwitchBack})`);
    assert.equal(results.parkedNodesWithinCap, true, 'Parked turn DOM cache must respect total node budget');
    assert.equal(results.victimConnectedBefore, true);
    assert.equal(results.victimRemovedFromSidebar, true, 'Deleting active conversation must force full sidebar refresh');

    assert.deepEqual(cdp.exceptions, [], `Unexpected runtime exceptions: ${cdp.exceptions.join('; ')}`);
  } catch (err) {
    testErr = err;
    throw err;
  } finally {
    try {
      await stopElectronChild(child, cdp);
      await removeTempDir(userDataDir);
      await removeTempDir(projectDir);
      await removeTempDir(baseTmp);
    } catch (cleanupErr) {
      if (!testErr) throw cleanupErr;
    }
  }

  assert.equal(child._closed, true, 'Electron child process must exit cleanly');
  assert.equal(isProcessGroupAlive(child.pid), false, 'Electron process group must exit cleanly');
  assert.equal(existsSync(baseTmp), false, 'Isolated temp dir must be cleaned up');
});
