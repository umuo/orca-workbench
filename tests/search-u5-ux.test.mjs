import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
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
  const raw = String(process.env.SAVE_U5_SCREENSHOTS || '').trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'false') return null;
  if (raw === '1' || raw.toLowerCase() === 'true') {
    return path.join(APP_ROOT, 'evidence');
  }
  return path.isAbsolute(raw) ? raw : path.resolve(APP_ROOT, raw);
}

function seedFixtureDb(userDataDir, projectDir) {
  const store = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
  const isoAt = offsetSec => new Date(baseMs + offsetSec * 1000).toISOString();
  const now = isoAt(250);
  try {
    store.db.prepare(
      `INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated) VALUES(?,?,?,?,0,1,?,?)`,
    ).run('u5-conv-1', '排查命令面板搜索响应延迟与长中文标题展示异常问题', projectDir, 'u5-run-1', isoAt(0), now);
    store.db.prepare(
      `INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated) VALUES(?,?,?,?,0,1,?,?)`,
    ).run('u5-conv-2', '工作区切换与快捷键冲突回归记录', projectDir, null, isoAt(10), now);
    const insertMsg = store.db.prepare(
      `INSERT INTO sa_messages(id, conversation_id, run_id, role, content, mentions_json, metadata_json, created) VALUES(?,?,?,?,?,?,?,?)`,
    );
    insertMsg.run('u5-msg-1', 'u5-conv-1', null, 'user', '请帮我定位 token-refresh-controller 的刷新竞态问题，确保搜索命中后可直接跳转。', '[]', '{}', isoAt(1));
    insertMsg.run('u5-msg-2', 'u5-conv-1', null, 'assistant', '已定位到 token-refresh-controller 中的并发刷新竞态，建议增加请求版本号防覆盖。', '[]', '{}', isoAt(2));
    // Append 180 newer messages to u5-conv-1 so u5-msg-2 sits far outside the initial tail turn window (>80).
    for (let i = 1; i <= 180; i += 1) {
      const role = i % 2 === 1 ? 'user' : 'assistant';
      insertMsg.run(
        `u5-msg-pad-${String(i).padStart(3, '0')}`,
        'u5-conv-1',
        null,
        role,
        `后续跟进记录第 ${i} 条：继续检查常规日志与构建产物状态。`,
        '[]',
        '{}',
        isoAt(10 + i),
      );
    }
    insertMsg.run('u5-msg-3', 'u5-conv-2', null, 'user', '在命令面板内按 Ctrl+N 不应触发新建会话。', '[]', '{}', isoAt(200));
    store.db.prepare(
      `INSERT INTO sa_runs(id, conversation, goal, status, project_root, created, updated) VALUES(?,?,?,?,?,?,?)`,
    ).run('u5-run-1', 'u5-conv-1', '修复 token-refresh-controller 并发竞态', 'DONE', projectDir, isoAt(1), now);
    store.db.prepare(
      `INSERT INTO sa_tasks(id, run, plan_key, spec, state, result, created, updated) VALUES(?,?,?,?,?,?,?,?)`,
    ).run(
      'u5-task-1',
      'u5-run-1',
      'fix-token-refresh',
      JSON.stringify({ objective: '为 token-refresh-controller 增加请求序号保护并补充单测' }),
      'DONE',
      JSON.stringify({ summary: '已完成 token-refresh-controller 竞态修复与验证' }),
      now,
      now,
    );
    store.db.prepare(
      `INSERT INTO sa_artifacts(id, run_id, task_id, kind, uri, sha256, content, created) VALUES(?,?,?,?,?,?,?,?)`,
    ).run(
      'u5-art-1',
      'u5-run-1',
      'u5-task-1',
      'report',
      'docs/token-refresh-controller-audit.md',
      'e3b0c44298fc1c149afbf4c8996fb924',
      'token-refresh-controller 并发审计报告与性能数据',
      now,
    );
  } finally {
    store.db.close();
  }
}

test('U5 search static contract: CSP, safe DOM, required IDs, scoped CSS, Fuse reuse, and reduced-motion', async () => {
  const [html, paletteJs, modalCss] = await Promise.all([
    readFile(path.join(APP_ROOT, 'ui/index.html'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/command-palette.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/styles/canvas-modals.css'), 'utf8'),
  ]);

  assert.match(html, /default-src 'self'/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /fuse\.js\/dist\/fuse\.min\.js/);

  for (const id of [
    'cmd-palette-backdrop',
    'cmd-palette-dialog',
    'cmd-palette-input',
    'cmd-palette-clear',
    'cmd-palette-tabs',
    'cmd-palette-status',
    'cmd-palette-status-text',
    'cmd-palette-retry',
    'cmd-palette-list',
    'cmd-palette-scope',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `ui/index.html must contain #${id}`);
  }

  assert.match(html, /id="cmd-palette-input"[^>]*role="combobox"/);
  assert.match(html, /id="cmd-palette-tabs"[^>]*role="tablist"/);
  assert.match(html, /class="cmd-tab-btn active"[^>]*role="tab"/);

  // Zero unsafe DOM sinks in command-palette.js
  assert.doesNotMatch(paletteJs, /\b(innerHTML|outerHTML|insertAdjacentHTML)\b/);
  assert.match(paletteJs, /new root\.Fuse\(/);
  assert.match(paletteJs, /compositionstart/);
  assert.match(paletteJs, /compositionend/);
  assert.match(paletteJs, /\[aria-modal="true"\]/);

  // Scoped CSS & reduced-motion
  assert.match(modalCss, /#cmd-palette-backdrop\s+\.cmd-palette-status/);
  assert.match(modalCss, /#cmd-palette-backdrop\s+\.cmd-group-label/);
  assert.match(modalCss, /prefers-reduced-motion:\s*reduce/);
});

test('U5 Electron E2E: fast local search, async races, IME/keyboard/modal isolation, real SQLite/file jump, and 920-1440 layouts', { timeout: 110_000 }, async () => {
  const tempRoot = resolveTestTempRoot();
  await mkdir(tempRoot, { recursive: true });
  const baseTmp = await mkdtemp(path.join(tempRoot, 'orca-u5-search-e2e-'));
  const userDataDir = path.join(baseTmp, 'user-data');
  const projectDir = path.join(baseTmp, 'demo-workspace-search');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(path.join(projectDir, 'src/modules/authentication/providers/oauth'), { recursive: true });
  await mkdir(path.join(projectDir, 'docs/architecture/deep-nested-folder-name'), { recursive: true });

  await writeFile(
    path.join(projectDir, 'src/modules/authentication/providers/oauth/token-refresh-controller.mjs'),
    'export function refreshOAuthToken() { return "token-refreshed"; }\n',
  );
  await writeFile(
    path.join(projectDir, 'docs/architecture/deep-nested-folder-name/全局搜索与命令面板设计说明.md'),
    '# 全局搜索设计说明\n用于验证长中文标题和长路径在命令面板中的可读性与跳转。\n',
  );
  await writeFile(path.join(projectDir, 'README.md'), '# U5 Search Fixture\n');
  seedFixtureDb(userDataDir, projectDir);

  const screenshotDir = resolveScreenshotDir();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot: projectDir });
  const child = spawnElectron(port, env, APP_ROOT);
  let cdp = null;

  try {
    const target = await waitForPageTarget(port, 45000);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });

    const booted = await cdp.eval(`(async () => {
      for (let i = 0; i < 220; i++) {
        if (typeof commandPalette !== 'undefined' && typeof drafts !== 'undefined' && Boolean(projectInfo?.rootPath)) return true;
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(booted, true, 'Electron app must boot cleanly');

    // 1. Default Electron sandbox & project binding check
    const sandbox = await cdp.eval(`({
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
      hasDesktop: typeof window.desktop === 'object' && window.desktop !== null,
      projectRoot: projectInfo?.rootPath || '',
      hasApi: Boolean(
        typeof commandPalette.open === 'function'
        && typeof commandPalette.close === 'function'
        && typeof commandPalette.toggle === 'function'
        && typeof commandPalette.isOpen === 'function'
      ),
    })`);
    assert.equal(sandbox.hasRequire, false);
    assert.equal(sandbox.hasProcess, false);
    assert.equal(sandbox.hasDesktop, true);
    assert.equal(sandbox.projectRoot, projectDir);
    assert.equal(sandbox.hasApi, true);

    // 2. Real SQLite & temp project files search, Ctrl+N no-bubble, draft selection restore, Esc layering, modal guard, file & message jumps
    const realFlow = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const input = document.getElementById('cmd-palette-input');
      const backdrop = document.getElementById('cmd-palette-backdrop');
      const list = document.getElementById('cmd-palette-list');
      const scopeEl = document.getElementById('cmd-palette-scope');
      const draftEl = document.getElementById('draft');

      // Open u5-conv-2 (non-empty conversation) first so Ctrl+N bubbling would visibly call newDraft()
      await navigateToConversation('u5-conv-2');
      await wait(120);
      const activeBeforeCtrlN = active;
      const draftsLenBeforeCtrlN = drafts.length;

      // Focus draft with selection range, open via Cmd/Ctrl+K, close via Esc -> restore exact selection!
      draftEl.focus();
      draftEl.value = '保留草稿选区与光标测试文本';
      draftEl.setSelectionRange(2, 6);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true, cancelable: true }));
      await wait(60);
      const openViaShortcut = commandPalette.isOpen();
      const ariaWhenOpen = backdrop.getAttribute('aria-hidden');
      const expandedWhenOpen = input.getAttribute('aria-expanded');
      const scopeText = scopeEl.textContent;
      const scopeTitle = scopeEl.title;

      // Ctrl+N inside open palette must move selection down AND must NOT trigger newDraft()
      const selectedBeforeCtrlN = list.querySelector('.cmd-palette-item.is-selected')?.dataset?.index || '';
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true }));
      await wait(50);
      const selectedAfterCtrlN = list.querySelector('.cmd-palette-item.is-selected')?.dataset?.index || '';
      const activeAfterCtrlN = active;
      const draftsLenAfterCtrlN = drafts.length;

      // Press Escape -> closes palette & restores draft focus + selection (2..6)
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await wait(40);
      const closedViaEsc = !commandPalette.isOpen();
      const ariaWhenClosed = backdrop.getAttribute('aria-hidden');
      const draftRestoredFocus = document.activeElement === draftEl;
      const draftRestoredSel = [draftEl.selectionStart, draftEl.selectionEnd];

      // Esc only closes palette layer when opened over Settings view
      switchView('settings', 'general');
      await wait(60);
      commandPalette.open();
      await wait(40);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await wait(40);
      const stillInSettingsAfterEsc = currentView === 'settings' && !commandPalette.isOpen();
      switchView('workspace');
      await wait(40);

      // Modal collision guard: visible non-palette aria-modal dialog blocks both Cmd/Ctrl+K and open()
      const fakeModal = document.createElement('div');
      fakeModal.id = 'u5-test-blocking-modal';
      fakeModal.setAttribute('role', 'dialog');
      fakeModal.setAttribute('aria-modal', 'true');
      fakeModal.textContent = 'Blocking Modal';
      document.body.append(fakeModal);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
      const blockedViaShortcut = !commandPalette.isOpen();
      const openReturnWhenBlocked = commandPalette.open();
      const blockedViaApi = !commandPalette.isOpen();
      fakeModal.remove();

      // Real SQLite + Real project file search for 'token-refresh-controller'
      commandPalette.open({ initialQuery: 'token-refresh-controller', category: 'all' });
      await wait(320);
      const tokenItems = [...list.querySelectorAll('.cmd-palette-item')].map(n => ({
        title: n.querySelector('.cmd-item-title')?.textContent || '',
        badge: n.querySelector('.cmd-item-badge')?.textContent || '',
        snippet: n.querySelector('.cmd-item-snippet')?.textContent || '',
        titleAttr: n.querySelector('.cmd-item-snippet')?.title || '',
        key: n.dataset.key || '',
      }));
      const fileItemIdx = tokenItems.findIndex(x => x.badge === '文件' && x.title === 'token-refresh-controller.mjs');
      const msgItemIdx = tokenItems.findIndex(x => x.badge === '消息' && x.key === 'message:u5-msg-2');
      const taskItemFound = tokenItems.some(x => x.badge === '子任务');
      const artifactItemFound = tokenItems.some(x => x.badge === '产物');
      const sectionLabels = [...list.querySelectorAll('.cmd-group-label > span:first-child')].map(n => n.textContent);
      const uniqueSectionLabels = new Set(sectionLabels).size === sectionLabels.length;

      // Execute file jump -> opens Inspector files tab & loads file, focus NOT pulled back to palette input!
      const fileBtn = list.querySelectorAll('.cmd-palette-item')[fileItemIdx];
      fileBtn.click();
      await wait(240);
      const fileJumpOk = {
        paletteClosed: !commandPalette.isOpen(),
        inspectorVisible: !document.getElementById('inspector').hidden,
        filesPaneVisible: !document.getElementById('ins-files').classList.contains('hidden'),
        filePathShown: document.getElementById('file-viewer-path')?.textContent || '',
        focusNotPulledToPalette: document.activeElement !== input,
      };

      // Long Chinese nested file search
      commandPalette.open({ initialQuery: '全局搜索与命令面板设计说明', category: 'files' });
      await wait(280);
      const longCnFile = list.querySelector('.cmd-palette-item');
      const longCnFileInfo = {
        title: longCnFile?.querySelector('.cmd-item-title')?.textContent || '',
        snippet: longCnFile?.querySelector('.cmd-item-snippet')?.textContent || '',
        fullTooltip: longCnFile?.querySelector('.cmd-item-snippet')?.title || '',
      };

      // Execute historical SQLite message jump (u5-msg-2 in u5-conv-1 with 182 total messages)
      commandPalette.open({ initialQuery: 'token-refresh-controller', category: 'messages' });
      await wait(280);
      const msgBtn = [...list.querySelectorAll('.cmd-palette-item')].find(n => n.dataset.key === 'message:u5-msg-2');
      msgBtn.click();
      await wait(360);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const scroller = document.getElementById('timeline-scroll');
      const turnsWrap = document.getElementById('conversation-turns');
      const targetMsgEl = turnsWrap?.querySelector('[data-message-id="u5-msg-2"]') || null;
      const mountedTurnCount = turnsWrap ? turnsWrap.querySelectorAll('[data-render-key]').length : 0;
      const scrollerRect = scroller ? scroller.getBoundingClientRect() : null;
      const targetRect = targetMsgEl ? targetMsgEl.getBoundingClientRect() : null;
      const targetInViewport = Boolean(
        scrollerRect
        && targetRect
        && targetRect.height > 0
        && targetRect.top >= scrollerRect.top - 6
        && targetRect.top < scrollerRect.bottom - 6
        && targetRect.bottom > scrollerRect.top + 6,
      );
      const msgJumpOk = {
        paletteClosed: !commandPalette.isOpen(),
        activeConv: active,
        targetMsgRendered: Boolean(targetMsgEl),
        mountedTurnCount,
        targetInViewport,
        focusNotPulledToPalette: document.activeElement !== input,
      };

      // Stale jumpToConversationMessage await/rAF must NOT steal an immediate switch to u5-conv-2
      const staleJumpPromise = jumpToConversationMessage('u5-conv-1', 'u5-msg-1');
      const conv2Draft = drafts.find(d => d.id === 'u5-conv-2');
      openDraft(conv2Draft);
      await staleJumpPromise;
      await wait(120);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const staleJumpDidNotSteal = active === 'u5-conv-2';

      return {
        openViaShortcut,
        ariaWhenOpen,
        expandedWhenOpen,
        scopeText,
        scopeTitle,
        selectedBeforeCtrlN,
        selectedAfterCtrlN,
        ctrlNKeptConversation: activeAfterCtrlN === activeBeforeCtrlN && draftsLenAfterCtrlN === draftsLenBeforeCtrlN,
        closedViaEsc,
        ariaWhenClosed,
        draftRestoredFocus,
        draftRestoredSel,
        stillInSettingsAfterEsc,
        blockedViaShortcut,
        openReturnWhenBlocked,
        blockedViaApi,
        fileItemFound: fileItemIdx >= 0,
        msgItemFound: msgItemIdx >= 0,
        taskItemFound,
        artifactItemFound,
        uniqueSectionLabels,
        fileSnippet: fileItemIdx >= 0 ? tokenItems[fileItemIdx].snippet : '',
        fileTooltip: fileItemIdx >= 0 ? tokenItems[fileItemIdx].titleAttr : '',
        fileJumpOk,
        longCnFileInfo,
        msgJumpOk,
        staleJumpDidNotSteal,
      };
    })()`);

    assert.equal(realFlow.openViaShortcut, true);
    assert.equal(realFlow.ariaWhenOpen, 'false', 'backdrop aria-hidden must be false when open');
    assert.equal(realFlow.expandedWhenOpen, 'true', 'combobox aria-expanded must be true when open');
    assert.ok(realFlow.scopeText.includes('demo-workspace-search'));
    assert.ok(realFlow.scopeTitle.includes('demo-workspace-search'));
    assert.equal(realFlow.selectedBeforeCtrlN, '0');
    assert.equal(realFlow.selectedAfterCtrlN, '1', 'Ctrl+N must advance selection');
    assert.equal(realFlow.ctrlNKeptConversation, true, 'Ctrl+N must NOT bubble to create a new conversation');
    assert.equal(realFlow.closedViaEsc, true);
    assert.equal(realFlow.ariaWhenClosed, 'true');
    assert.equal(realFlow.draftRestoredFocus, true, 'closing palette must restore focus to draft');
    assert.deepEqual(realFlow.draftRestoredSel, [2, 6], 'closing palette must restore draft selection range');
    assert.equal(realFlow.stillInSettingsAfterEsc, true, 'Esc must close only palette layer');
    assert.equal(realFlow.blockedViaShortcut, true, 'Cmd/Ctrl+K must not open over visible aria-modal dialog');
    assert.equal(realFlow.openReturnWhenBlocked, false);
    assert.equal(realFlow.blockedViaApi, true, 'open() must not open over visible aria-modal dialog');
    assert.equal(realFlow.fileItemFound, true, 'real project file search must unwrap {rootPath, files} and match token-refresh-controller.mjs');
    assert.equal(realFlow.msgItemFound, true, 'real SQLite search must match seeded message u5-msg-2');
    assert.equal(realFlow.taskItemFound, true, 'real SQLite search must match seeded task');
    assert.equal(realFlow.artifactItemFound, true, 'real SQLite search must match seeded artifact');
    assert.equal(realFlow.uniqueSectionLabels, true, 'all-tab section headers must never duplicate or split');
    assert.equal(realFlow.fileSnippet, 'src/modules/authentication/providers/oauth/token-refresh-controller.mjs');
    assert.equal(realFlow.fileTooltip, 'src/modules/authentication/providers/oauth/token-refresh-controller.mjs');
    assert.equal(realFlow.fileJumpOk.paletteClosed, true);
    assert.equal(realFlow.fileJumpOk.inspectorVisible, true);
    assert.equal(realFlow.fileJumpOk.filesPaneVisible, true);
    assert.ok(realFlow.fileJumpOk.filePathShown.includes('token-refresh-controller.mjs'));
    assert.equal(realFlow.fileJumpOk.focusNotPulledToPalette, true);
    assert.equal(realFlow.longCnFileInfo.title, '全局搜索与命令面板设计说明.md');
    assert.equal(realFlow.longCnFileInfo.fullTooltip, 'docs/architecture/deep-nested-folder-name/全局搜索与命令面板设计说明.md');
    assert.equal(realFlow.msgJumpOk.paletteClosed, true);
    assert.equal(realFlow.msgJumpOk.activeConv, 'u5-conv-1');
    assert.equal(realFlow.msgJumpOk.targetMsgRendered, true, 'early message u5-msg-2 must mount via mountTurnPageForKey even with 180+ newer messages');
    assert.ok(
      realFlow.msgJumpOk.mountedTurnCount > 0 && realFlow.msgJumpOk.mountedTurnCount <= 80,
      `mounted turns must stay paginated <= 80, got ${realFlow.msgJumpOk.mountedTurnCount}`,
    );
    assert.equal(realFlow.msgJumpOk.targetInViewport, true, 'early message u5-msg-2 must scroll into timeline viewport');
    assert.equal(realFlow.msgJumpOk.focusNotPulledToPalette, true);
    assert.equal(realFlow.staleJumpDidNotSteal, true, 'stale jumpToConversationMessage await/rAF must not steal newer conversation switch');

    // 3. Isolated-mock matrix: fast query + Enter, debounce/category IPC counts, independent slow file vs DB, partial error & retry, stale race/close/project switch, IME, keyboard tabs, Tab trap, mouse+keyboard
    const mockMatrix = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;inset:0;z-index:260;pointer-events:auto;';
      const clone = document.getElementById('cmd-palette-backdrop').cloneNode(true);
      clone.classList.add('hidden');
      host.append(clone);
      document.body.append(host);
      const q = id => host.querySelector('#' + id);

      let activeRoot = '/tmp/proj-alpha';
      let dbDelayMs = 20;
      let fileDelayMs = 20;
      let dbShouldFail = false;
      let fileShouldFail = false;
      let customDbHandler = null;
      let customFileHandler = null;
      const ipcCalls = { db: [], files: [] };
      const executed = [];

      const mockDesktop = {
        searchWorkspace: async payload => {
          ipcCalls.db.push({ ...payload });
          if (customDbHandler) return customDbHandler(payload);
          await wait(dbDelayMs);
          if (dbShouldFail) throw new Error('DB_MOCK_ERROR');
          if (!payload.query) {
            return [{ kind: 'conversation', id: 'c-recent', conversationId: 'c-recent', title: '最近会话 Alpha', snippet: payload.projectRoot, projectRoot: payload.projectRoot }];
          }
          if (payload.query === 'no-match-anywhere-xyz') return [];
          return [
            { kind: 'message', id: 'm1', messageId: 'm1', conversationId: 'c1', title: '会话一 · 提问', snippet: '命中 ' + payload.query + ' 第一条', projectRoot: payload.projectRoot },
            { kind: 'message', id: 'm2', messageId: 'm2', conversationId: 'c1', title: '会话一 · 回复', snippet: '命中 ' + payload.query + ' 第二条', projectRoot: payload.projectRoot },
            { kind: 'task', id: 't1', taskId: 't1', conversationId: 'c1', title: '[build] ' + payload.query, snippet: '子任务结果', projectRoot: payload.projectRoot },
          ];
        },
        searchProjectFiles: async query => {
          ipcCalls.files.push({ query, root: activeRoot });
          if (customFileHandler) return customFileHandler(query, activeRoot);
          await wait(fileDelayMs);
          if (fileShouldFail) throw new Error('FILES_MOCK_ERROR');
          if (query === 'no-match-anywhere-xyz') return { rootPath: activeRoot, files: [] };
          return {
            rootPath: activeRoot,
            files: [
              { path: 'src/deep/nested/' + (query || 'index') + '-alpha.mjs', name: (query || 'index') + '-alpha.mjs' },
              { path: 'src/deep/nested/' + (query || 'index') + '-beta.mjs', name: (query || 'index') + '-beta.mjs' },
            ],
          };
        },
      };

      const pal = window.createCommandPalette({
        el: q,
        desktop: mockDesktop,
        getRecentProjects: () => ['/tmp/proj-alpha', '/tmp/proj-beta'],
        getProjectRoot: () => activeRoot,
        getCommands: () => [
          { id: 'cmd-new-chat', title: '新建对话线程', subtitle: '开启空白会话', shortcut: '⌘N', keywords: 'new chat', run: () => executed.push('cmd-new-chat') },
          { id: 'cmd-settings', title: '打开应用设置', subtitle: '模型与外观', shortcut: '⌘,', keywords: 'settings shezhi', run: () => executed.push('cmd-settings') },
          { id: 'cmd-terminal', title: '切换嵌入式项目终端', subtitle: 'PTY 终端', shortcut: '⌘J', keywords: 'terminal pty', run: () => executed.push('cmd-terminal') },
        ],
        onExecuteAction: item => { executed.push(item.kind + ':' + (item.id || item.filePath)); },
      });

      try {
        const input = q('cmd-palette-input');
        const list = q('cmd-palette-list');

        // M1a) Fast local query + immediate Enter executes NEW local match (NOT stale default item)
        pal.open();
        const tLocal0 = performance.now();
        input.value = '设置';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const localFirstTitle = list.querySelector('.cmd-item-title')?.textContent || '';
        const localLatencyMs = +(performance.now() - tLocal0).toFixed(2);
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await wait(30);
        const m1aExecuted = [...executed];

        // M1b) Fast Enter on loading async-only query does NOT execute stale item AND does NOT auto-execute when async loads!
        executed.length = 0;
        dbDelayMs = 70;
        fileDelayMs = 70;
        pal.open();
        input.value = 'async-only-target';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const countWhileLoading = list.querySelectorAll('.cmd-palette-item').length;
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await wait(140);
        const m1bExecuted = [...executed];
        const m1bLoadedCount = list.querySelectorAll('.cmd-palette-item').length;
        pal.close({ restoreFocus: false });

        // M2) Debounce collapses rapid typing + irrelevant categories trigger ZERO useless IPCs + tab cache reuse
        ipcCalls.db.length = 0;
        ipcCalls.files.length = 0;
        dbDelayMs = 15;
        fileDelayMs = 15;
        pal.open();
        await wait(40);
        const emptyAllFileCalls = ipcCalls.files.length; // must be 0 on empty query in all!

        ipcCalls.db.length = 0;
        ipcCalls.files.length = 0;
        for (const qStr of ['r', 'ra', 'rap', 'rapi', 'rapid']) {
          input.value = qStr;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await wait(15);
        }
        await wait(220);
        const rapidDbCalls = ipcCalls.db.length;
        const rapidFileCalls = ipcCalls.files.length;

        // Switching to files & messages on SAME cached query triggers ZERO extra IPCs!
        ipcCalls.db.length = 0;
        ipcCalls.files.length = 0;
        q('cmd-palette-tabs').querySelector('[data-cat="files"]').click();
        await wait(30);
        q('cmd-palette-tabs').querySelector('[data-cat="messages"]').click();
        await wait(30);
        const cacheSwitchIpcCalls = ipcCalls.db.length + ipcCalls.files.length;

        // Commands & projects categories trigger ZERO DB & ZERO file IPCs on new query
        ipcCalls.db.length = 0;
        ipcCalls.files.length = 0;
        q('cmd-palette-tabs').querySelector('[data-cat="commands"]').click();
        input.value = 'term';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(200);
        q('cmd-palette-tabs').querySelector('[data-cat="projects"]').click();
        input.value = 'beta';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(200);
        const irrelevantCatIpcCalls = ipcCalls.db.length + ipcCalls.files.length;

        // Files-only category calls ONLY searchProjectFiles (0 DB calls)
        q('cmd-palette-tabs').querySelector('[data-cat="files"]').click();
        await wait(30);
        ipcCalls.db.length = 0;
        ipcCalls.files.length = 0;
        input.value = 'only-file-q';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(200);
        const filesTabDbCalls = ipcCalls.db.length;
        const filesTabFileCalls = ipcCalls.files.length;

        // Messages-only category calls ONLY searchWorkspace (0 file calls)
        q('cmd-palette-tabs').querySelector('[data-cat="messages"]').click();
        await wait(30);
        ipcCalls.db.length = 0;
        ipcCalls.files.length = 0;
        input.value = 'only-msg-q';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(200);
        const msgTabDbCalls = ipcCalls.db.length;
        const msgTabFileCalls = ipcCalls.files.length;
        pal.close({ restoreFocus: false });

        // M3a) Fast DB (15ms) renders before slow files (130ms); user selection & scrollTop preserved when slow files arrive
        dbDelayMs = 15;
        fileDelayMs = 130;
        pal.open({ initialQuery: 'split-speed', category: 'all' });
        await wait(55);
        const itemsBeforeSlowFiles = list.querySelectorAll('.cmd-palette-item').length;
        const statusWhileSlowFiles = q('cmd-palette-status-text').textContent;
        // Move selection to message:m2 and set scrollTop
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        const keyBeforeFilesArrive = list.querySelector('.cmd-palette-item.is-selected')?.dataset?.key || '';
        list.scrollTop = 20;
        const scrollBeforeFilesArrive = list.scrollTop;
        await wait(140);
        const keyAfterFilesArrive = list.querySelector('.cmd-palette-item.is-selected')?.dataset?.key || '';
        const scrollAfterFilesArrive = list.scrollTop;
        const itemsAfterSlowFiles = list.querySelectorAll('.cmd-palette-item').length;
        const statusHiddenWhenDone = q('cmd-palette-status').classList.contains('hidden');
        pal.close({ restoreFocus: false });

        // M3b) Reverse order: fast files (15ms) vs slow DB (120ms) -> selection stays locked on file by stable key!
        dbDelayMs = 120;
        fileDelayMs = 15;
        pal.open({ initialQuery: 'reverse-order', category: 'all' });
        await wait(55);
        const keyOnFastFile = list.querySelector('.cmd-palette-item.is-selected')?.dataset?.key || '';
        await wait(130);
        const keyAfterSlowDbInsert = list.querySelector('.cmd-palette-item.is-selected')?.dataset?.key || '';
        pal.close({ restoreFocus: false });

        // M3c) Partial failure (files fail, DB succeeds) + targeted Retry retries ONLY failed source!
        dbDelayMs = 15;
        fileDelayMs = 20;
        dbShouldFail = false;
        fileShouldFail = true;
        pal.open({ initialQuery: 'partial-err', category: 'all' });
        await wait(80);
        const partialErrDbCount = list.querySelectorAll('.cmd-palette-item').length;
        const partialErrStatus = q('cmd-palette-status-text').textContent;
        const retryBtnVisible = !q('cmd-palette-retry').classList.contains('hidden');
        ipcCalls.db.length = 0;
        ipcCalls.files.length = 0;
        fileShouldFail = false;
        q('cmd-palette-retry').click();
        await wait(80);
        const retryDbCalls = ipcCalls.db.length;
        const retryFileCalls = ipcCalls.files.length;
        const countAfterRetry = list.querySelectorAll('.cmd-palette-item').length;
        const statusHiddenAfterRetry = q('cmd-palette-status').classList.contains('hidden');
        pal.close({ restoreFocus: false });

        // M4) Out-of-order delayed query, close-while-loading, and project-switch race protection
        customDbHandler = async payload => {
          if (payload.query === 'slow-old') {
            await wait(140);
            return [{ kind: 'message', id: 'stale-old', conversationId: 'c-old', title: 'STALE OLD RESULT', snippet: 'stale', projectRoot: payload.projectRoot }];
          }
          await wait(15);
          return [{ kind: 'message', id: 'fresh-new', conversationId: 'c-new', title: 'FRESH NEW RESULT', snippet: 'fresh', projectRoot: payload.projectRoot }];
        };
        customFileHandler = async (query, rootPath) => {
          if (query === 'slow-old') {
            await wait(140);
            return { rootPath, files: [{ path: 'stale/old.mjs', name: 'old.mjs' }] };
          }
          await wait(15);
          return { rootPath, files: [{ path: 'fresh/new.mjs', name: 'new.mjs' }] };
        };
        pal.open({ initialQuery: 'slow-old', category: 'all' });
        await wait(20);
        input.value = 'fresh-new';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(320);
        const raceTitles = [...list.querySelectorAll('.cmd-item-title')].map(n => n.textContent);
        const staleOverwroteFresh = raceTitles.some(t => t.includes('STALE') || t === 'old.mjs');
        const freshPresent = raceTitles.some(t => t.includes('FRESH')) && raceTitles.includes('new.mjs');

        // M4b) Project switch while slow file search is in flight: drops old project, does NOT stay stuck in loading, recovers to new project
        customDbHandler = null;
        customFileHandler = async (query, rootAtStart) => {
          await wait(70);
          return {
            rootPath: rootAtStart,
            files: [{ path: rootAtStart.split('/').pop() + '/' + query + '.mjs', name: query + '.mjs' }],
          };
        };
        activeRoot = '/tmp/proj-alpha';
        pal.open({ initialQuery: 'proj-switch', category: 'files' });
        await wait(20);
        activeRoot = '/tmp/proj-beta';
        await wait(240);
        const projSwitchSnippets = [...list.querySelectorAll('.cmd-item-snippet')].map(n => n.textContent);
        const projSwitchScope = q('cmd-palette-scope').textContent;
        const projSwitchNotStuckLoading = q('cmd-palette-status').classList.contains('hidden');
        const projSwitchDroppedAlpha = !projSwitchSnippets.some(s => s.includes('proj-alpha'));
        const projSwitchLoadedBeta = projSwitchSnippets.some(s => s.includes('proj-beta'));
        pal.close({ restoreFocus: false });

        // M4c) Already-rendered items + project switch: old click AND old Enter must NOT execute stale item, and refresh to new project
        executed.length = 0;
        activeRoot = '/tmp/proj-alpha';
        pal.open({ initialQuery: 'stale-exec', category: 'files' });
        await wait(120);
        const staleAlphaBtn = list.querySelector('.cmd-palette-item');
        activeRoot = '/tmp/proj-beta';
        staleAlphaBtn.click();
        await wait(20);
        const execAfterStaleClick = executed.length;
        const stillOpenAfterStaleClick = pal.isOpen();
        await wait(120);
        const snippetsAfterStaleClickRefresh = [...list.querySelectorAll('.cmd-item-snippet')].map(n => n.textContent);
        activeRoot = '/tmp/proj-gamma';
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await wait(20);
        const execAfterStaleEnter = executed.length;
        const stillOpenAfterStaleEnter = pal.isOpen();
        await wait(120);
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await wait(30);
        const execAfterFreshEnter = [...executed];

        // M4d) Wrong rootPath returned by searchProjectFiles must NOT stay stuck in loading; shows error + Retry and recovers cleanly
        let returnWrongRoot = true;
        customFileHandler = async (query, rootAtStart) => {
          await wait(30);
          if (returnWrongRoot) {
            return {
              rootPath: '/tmp/proj-WRONG-ROOT',
              files: [{ path: 'wrong-root/leak.mjs', name: 'leak.mjs' }],
            };
          }
          return {
            rootPath: rootAtStart,
            files: [{ path: 'src/recovered-after-wrong-root.mjs', name: 'recovered-after-wrong-root.mjs' }],
          };
        };
        activeRoot = '/tmp/proj-alpha';
        pal.open({ initialQuery: 'wrong-root-check', category: 'files' });
        await wait(100);
        const wrongRootLeakCount = list.querySelectorAll('.cmd-palette-item').length;
        const wrongRootIsError = q('cmd-palette-status').classList.contains('is-error');
        const wrongRootRetryVisible = !q('cmd-palette-retry').classList.contains('hidden');
        returnWrongRoot = false;
        q('cmd-palette-retry').click();
        await wait(100);
        const wrongRootRecoveredTitles = [...list.querySelectorAll('.cmd-item-title')].map(n => n.textContent);
        const wrongRootStatusHiddenAfterRetry = q('cmd-palette-status').classList.contains('hidden');
        customFileHandler = null;
        pal.close({ restoreFocus: false });

        // M5) Chinese IME compositionstart / candidate Enter & Esc / compositionend
        executed.length = 0;
        dbDelayMs = 15;
        fileDelayMs = 15;
        pal.open();
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        input.value = 'shezhi';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
        const stillOpenDuringIme = pal.isOpen();
        const executedDuringIme = executed.length;
        input.value = '设置';
        input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '设置' }));
        const titleAfterImeEnd = list.querySelector('.cmd-item-title')?.textContent || '';

        // M6) Tab focus trap + keyboard category switching + mouse/keyboard mixed use
        input.focus();
        q('cmd-palette-dialog').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        // Clear btn is visible because input has '设置', so 2nd Tab goes to active tab
        const focusStep1Id = document.activeElement?.id || document.activeElement?.dataset?.cat || '';
        q('cmd-palette-dialog').dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        const focusStep2Cat = document.activeElement?.dataset?.cat || '';
        q('cmd-palette-tabs').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
        const catAfterArrowRight = document.activeElement?.dataset?.cat || '';
        q('cmd-palette-tabs').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
        const catAfterEnd = document.activeElement?.dataset?.cat || '';
        q('cmd-palette-tabs').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
        const catAfterHome = document.activeElement?.dataset?.cat || '';
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        const focusBackOnInputAfterTabEnter = document.activeElement === input;

        // Mixed mouse + keyboard: stationary pointermove does NOT hijack keyboard selection; moving pointer DOES
        input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(200);
        const itemsNow = [...list.querySelectorAll('.cmd-palette-item')];
        itemsNow[0].dispatchEvent(new PointerEvent('pointermove', { clientX: 100, clientY: 120, pointerType: 'mouse', bubbles: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        const idxAfterKeyDown = list.querySelector('.cmd-palette-item.is-selected')?.dataset?.index;
        itemsNow[0].dispatchEvent(new PointerEvent('pointermove', { clientX: 100, clientY: 120, pointerType: 'mouse', bubbles: true }));
        const idxAfterStationaryPointer = list.querySelector('.cmd-palette-item.is-selected')?.dataset?.index;
        itemsNow[2].dispatchEvent(new PointerEvent('pointermove', { clientX: 100, clientY: 220, pointerType: 'mouse', bubbles: true }));
        const idxAfterMovedPointer = list.querySelector('.cmd-palette-item.is-selected')?.dataset?.index;

        // M7) Empty state with cross-category hint & clear action
        q('cmd-palette-tabs').querySelector('[data-cat="files"]').click();
        input.value = 'no-match-anywhere-xyz';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(200);
        const emptyText = list.querySelector('.cmd-palette-empty')?.textContent || '';
        const hasClearAction = Boolean(list.querySelector('.cmd-empty-action'));
        pal.close({ restoreFocus: false });

        return {
          localFirstTitle,
          localLatencyMs,
          m1aExecuted,
          countWhileLoading,
          m1bExecuted,
          m1bLoadedCount,
          emptyAllFileCalls,
          rapidDbCalls,
          rapidFileCalls,
          cacheSwitchIpcCalls,
          irrelevantCatIpcCalls,
          filesTabDbCalls,
          filesTabFileCalls,
          msgTabDbCalls,
          msgTabFileCalls,
          itemsBeforeSlowFiles,
          statusWhileSlowFiles,
          keyBeforeFilesArrive,
          keyAfterFilesArrive,
          scrollBeforeFilesArrive,
          scrollAfterFilesArrive,
          itemsAfterSlowFiles,
          statusHiddenWhenDone,
          keyOnFastFile,
          keyAfterSlowDbInsert,
          partialErrDbCount,
          partialErrStatus,
          retryBtnVisible,
          retryDbCalls,
          retryFileCalls,
          countAfterRetry,
          statusHiddenAfterRetry,
          staleOverwroteFresh,
          freshPresent,
          projSwitchScope,
          projSwitchNotStuckLoading,
          projSwitchDroppedAlpha,
          projSwitchLoadedBeta,
          execAfterStaleClick,
          stillOpenAfterStaleClick,
          snippetsAfterStaleClickRefresh,
          execAfterStaleEnter,
          stillOpenAfterStaleEnter,
          execAfterFreshEnter,
          wrongRootLeakCount,
          wrongRootIsError,
          wrongRootRetryVisible,
          wrongRootRecoveredTitles,
          wrongRootStatusHiddenAfterRetry,
          stillOpenDuringIme,
          executedDuringIme,
          titleAfterImeEnd,
          focusStep1Id,
          focusStep2Cat,
          catAfterArrowRight,
          catAfterEnd,
          catAfterHome,
          focusBackOnInputAfterTabEnter,
          idxAfterKeyDown,
          idxAfterStationaryPointer,
          idxAfterMovedPointer,
          emptyText,
          hasClearAction,
        };
      } finally {
        host.remove();
      }
    })()`);

    assert.equal(mockMatrix.localFirstTitle, '打开应用设置', 'local Fuse match must render synchronously on input');
    assert.ok(mockMatrix.localLatencyMs < 50, `local first-item latency should be instant, got ${mockMatrix.localLatencyMs}ms`);
    assert.deepEqual(mockMatrix.m1aExecuted, ['cmd-settings'], 'fast query + Enter must execute new local match, never stale item');
    assert.equal(mockMatrix.countWhileLoading, 0, 'stale items must clear immediately on new async-only query');
    assert.deepEqual(mockMatrix.m1bExecuted, [], 'Enter during loading must NOT execute stale item or auto-execute later');
    assert.ok(mockMatrix.m1bLoadedCount >= 3, 'async results must still load cleanly after Enter flush');

    assert.equal(mockMatrix.emptyAllFileCalls, 0, 'opening empty palette in all must not scan project files');
    assert.equal(mockMatrix.rapidDbCalls, 1, 'rapid typing must collapse DB IPC via debounce');
    assert.equal(mockMatrix.rapidFileCalls, 1, 'rapid typing must collapse project file scan via debounce');
    assert.equal(mockMatrix.cacheSwitchIpcCalls, 0, 'switching categories on same query must reuse session cache');
    assert.equal(mockMatrix.irrelevantCatIpcCalls, 0, 'commands/projects categories must make 0 DB/file IPC calls');
    assert.equal(mockMatrix.filesTabDbCalls, 0, 'files category must not call searchWorkspace');
    assert.equal(mockMatrix.filesTabFileCalls, 1);
    assert.equal(mockMatrix.msgTabDbCalls, 1);
    assert.equal(mockMatrix.msgTabFileCalls, 0, 'messages category must not call searchProjectFiles');

    assert.equal(mockMatrix.itemsBeforeSlowFiles, 3, 'fast DB results must render independently before slow files');
    assert.ok(mockMatrix.statusWhileSlowFiles.includes('项目文件'));
    assert.equal(mockMatrix.keyBeforeFilesArrive, 'message:m2');
    assert.equal(mockMatrix.keyAfterFilesArrive, 'message:m2', 'selection must stay locked by stable identity when slow files append');
    assert.equal(mockMatrix.scrollAfterFilesArrive, mockMatrix.scrollBeforeFilesArrive, 'scrollTop must not jump on async append');
    assert.equal(mockMatrix.itemsAfterSlowFiles, 5);
    assert.equal(mockMatrix.statusHiddenWhenDone, true);

    assert.ok(mockMatrix.keyOnFastFile.startsWith('file:'));
    assert.equal(mockMatrix.keyAfterSlowDbInsert, mockMatrix.keyOnFastFile, 'selection must stay on file item even when slow DB inserts above');

    assert.equal(mockMatrix.partialErrDbCount, 3, 'partial file failure must keep DB results visible');
    assert.ok(mockMatrix.partialErrStatus.includes('失败'));
    assert.equal(mockMatrix.retryBtnVisible, true);
    assert.equal(mockMatrix.retryDbCalls, 0, 'retry must NOT re-call already succeeded DB source');
    assert.equal(mockMatrix.retryFileCalls, 1, 'retry must re-call only failed file source');
    assert.equal(mockMatrix.countAfterRetry, 5);
    assert.equal(mockMatrix.statusHiddenAfterRetry, true);

    assert.equal(mockMatrix.staleOverwroteFresh, false, 'delayed stale query must never overwrite newer query');
    assert.equal(mockMatrix.freshPresent, true);
    assert.equal(mockMatrix.projSwitchDroppedAlpha, true, 'stale project-root file results must be discarded');
    assert.equal(mockMatrix.projSwitchLoadedBeta, true, 'project switch during in-flight search must recover to new project');
    assert.equal(mockMatrix.projSwitchNotStuckLoading, true, 'project switch during in-flight search must not stay stuck in loading');
    assert.ok(mockMatrix.projSwitchScope.includes('proj-beta'));
    assert.equal(mockMatrix.execAfterStaleClick, 0, 'clicking already-rendered item after project switch must not execute stale item');
    assert.equal(mockMatrix.stillOpenAfterStaleClick, true);
    assert.ok(mockMatrix.snippetsAfterStaleClickRefresh.some(s => s.includes('proj-beta')));
    assert.equal(mockMatrix.execAfterStaleEnter, 0, 'pressing Enter after project switch must not execute stale item');
    assert.equal(mockMatrix.stillOpenAfterStaleEnter, true);
    assert.deepEqual(mockMatrix.execAfterFreshEnter, ['file:file:proj-gamma/stale-exec.mjs'], 'Enter after refreshing to new project must execute new item');
    assert.equal(mockMatrix.wrongRootLeakCount, 0, 'mismatched rootPath response must never leak items');
    assert.equal(mockMatrix.wrongRootIsError, true, 'mismatched rootPath must exit loading into recoverable error state');
    assert.equal(mockMatrix.wrongRootRetryVisible, true, 'mismatched rootPath must expose retry button');
    assert.ok(mockMatrix.wrongRootRecoveredTitles.includes('recovered-after-wrong-root.mjs'), 'retry after wrong rootPath must recover cleanly');
    assert.equal(mockMatrix.wrongRootStatusHiddenAfterRetry, true);

    assert.equal(mockMatrix.stillOpenDuringIme, true, 'IME candidate Esc must not close palette');
    assert.equal(mockMatrix.executedDuringIme, 0, 'IME candidate Enter must not execute item');
    assert.equal(mockMatrix.titleAfterImeEnd, '打开应用设置', 'compositionend must trigger search immediately');

    assert.equal(mockMatrix.focusStep1Id, 'cmd-palette-clear');
    assert.equal(mockMatrix.focusStep2Cat, 'all');
    assert.equal(mockMatrix.catAfterArrowRight, 'commands');
    assert.equal(mockMatrix.catAfterEnd, 'projects');
    assert.equal(mockMatrix.catAfterHome, 'all');
    assert.equal(mockMatrix.focusBackOnInputAfterTabEnter, true);

    assert.equal(mockMatrix.idxAfterKeyDown, '1');
    assert.equal(mockMatrix.idxAfterStationaryPointer, '1', 'stationary pointer must not hijack keyboard selection');
    assert.equal(mockMatrix.idxAfterMovedPointer, '2', 'moved pointer must update selection');

    assert.ok(mockMatrix.emptyText.includes('没有找到'));
    assert.equal(mockMatrix.hasClearAction, true);

    // 4. Responsive layout checks across 920, 1100, 1280, 1440 x light & dark + optional SAVE_U5_SCREENSHOTS (search- prefix)
    const scenes = [
      ['search-verify-920-light', 920, 'light', 'token-refresh-controller', 'all'],
      ['search-verify-920-dark', 920, 'dark', 'token-refresh-controller', 'all'],
      ['search-verify-1100-light', 1100, 'light', '', 'all'],
      ['search-verify-1280-dark', 1280, 'dark', '全局搜索', 'all'],
      ['search-verify-1440-light', 1440, 'light', 'token-refresh-controller', 'all'],
      ['search-verify-1440-dark', 1440, 'dark', '', 'all'],
    ];
    for (const [name, width, theme, query, cat] of scenes) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 2, mobile: false });
      const m = await cdp.eval(`(async () => {
        document.documentElement.dataset.theme = '${theme}';
        commandPalette.open({ initialQuery: ${JSON.stringify(query)}, category: '${cat}' });
        await new Promise(r => setTimeout(r, 260));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const dlg = document.getElementById('cmd-palette-dialog');
        const list = document.getElementById('cmd-palette-list');
        const tabs = document.getElementById('cmd-palette-tabs');
        const dRect = dlg.getBoundingClientRect();
        const clippedTabs = [...tabs.querySelectorAll('.cmd-tab-btn')].filter(b => b.getBoundingClientRect().right > dRect.right + 1).length;
        const outsideViewport = dRect.left < 0 || dRect.right > window.innerWidth + 1 || dRect.bottom > window.innerHeight + 1;
        return {
          listOverflowX: Math.max(0, Math.round(list.scrollWidth - list.clientWidth)),
          tabsOverflowX: Math.max(0, Math.round(tabs.scrollWidth - tabs.clientWidth)),
          clippedTabs,
          outsideViewport,
        };
      })()`);
      assert.equal(m.listOverflowX, 0, `${name} list must not overflow horizontally`);
      assert.equal(m.tabsOverflowX, 0, `${name} tabs must not overflow horizontally`);
      assert.equal(m.clippedTabs, 0, `${name} tabs must not clip`);
      assert.equal(m.outsideViewport, false, `${name} dialog must stay inside viewport`);
      if (screenshotDir) {
        await cdp.screenshot(path.join(screenshotDir, `${name}.png`));
      }
    }
    await cdp.eval(`commandPalette.close({ restoreFocus: false })`);
  } finally {
    await stopElectronChild(child, cdp);
    await removeTempDir(baseTmp);
  }
});
