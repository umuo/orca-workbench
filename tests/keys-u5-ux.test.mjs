import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

test('Static contract: U5 modal/shortcut IDs, task-grouped cheat-sheet, fine-line SVG, CSP, safe DOM, scoped CSS, and reduced motion', async () => {
  const [html, layoutJs, chatCtxJs, termJs, autoCss, mainCss, projCss] = await Promise.all([
    readFile(path.join(repoRoot, 'ui/index.html'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/layout-shell.js'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/chat-context.js'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/terminal-panel.js'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/styles/automation-analytics.css'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/style.css'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/styles/duo-project.css'), 'utf8'),
  ]);

  assert.match(html, /script-src 'self'(?: sa-plugin:)?; style-src 'self'(?: sa-plugin:)?; connect-src 'none'/);

  for (const id of [
    'confirm-dialog-backdrop', 'confirm-dialog', 'confirm-dialog-title', 'confirm-dialog-desc',
    'confirm-dialog-warning', 'confirm-dialog-option', 'confirm-dialog-option-input',
    'confirm-dialog-cancel', 'confirm-dialog-confirm',
    'plugin-result-backdrop', 'plugin-result-dialog', 'plugin-result-close-top', 'plugin-result-close',
    'project-modal-backdrop', 'project-modal', 'project-modal-close',
    'project-edit-backdrop', 'project-edit-modal', 'project-edit-close',
    'cmd-palette-backdrop',
    'shortcuts-modal-backdrop', 'shortcuts-modal-close',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing required element id="${id}"`);
  }

  // Shortcuts modal is grouped by task with fine-line SVG close icon
  const shortcutsSec = html.slice(html.indexOf('id="shortcuts-modal-backdrop"'));
  assert.ok(shortcutsSec.includes('全局导航与面板'));
  assert.ok(shortcutsSec.includes('对话与执行'));
  assert.ok(shortcutsSec.includes('弹层、焦点与退出'));
  assert.ok(shortcutsSec.includes('data-mod-key="O"'));
  assert.ok(shortcutsSec.includes('<svg class="ico"'));

  // Fine-line SVG close icons on modals (no raw × glyph inside modal close icon buttons)
  for (const closeId of ['plugin-result-close-top', 'project-modal-close', 'project-edit-close', 'shortcuts-modal-close']) {
    const start = html.indexOf(`id="${closeId}"`);
    assert.ok(start > 0);
    const btnSnippet = html.slice(start, html.indexOf('</button>', start));
    assert.ok(btnSnippet.includes('<svg class="ico"'), `#${closeId} should use fine-line SVG icon`);
    assert.ok(!btnSnippet.includes('>×<'), `#${closeId} must not use raw × character`);
  }

  // Zero unsafe DOM sinks in modified modules
  for (const [name, src] of [
    ['ui/layout-shell.js', layoutJs],
    ['ui/chat-context.js', chatCtxJs],
    ['ui/terminal-panel.js', termJs],
  ]) {
    assert.ok(!/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), `Forbidden unsafe DOM sink in ${name}`);
  }

  // Scoped modal/shortcut CSS + focus-visible + reduced motion
  assert.ok(autoCss.includes('#shortcuts-modal-backdrop .shortcuts-group'));
  assert.ok(autoCss.includes('@media (prefers-reduced-motion: reduce)'));
  assert.ok(mainCss.includes('#confirm-dialog-backdrop'));
  assert.ok(mainCss.includes('#confirm-dialog input[type="checkbox"]:focus-visible'));
  assert.ok(projCss.includes('#project-modal button:focus-visible'));
});

test('Real Electron U5: shortcuts, menu parity, palette boundary, 1-layer Esc, confirm Tab/busy, IME/terminal/TomSelect guards, transitions, and responsive widths', async () => {
  const screenshotDir = String(process.env.SAVE_U5_SCREENSHOTS || '').trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const runTmpDir = await mkdtemp(path.join(resolveTestTempRoot(), 'orca-u5-e2e-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const projectDir = path.join(runTmpDir, 'demo-project');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot: projectDir });
  const child = spawnElectron(port, env, repoRoot);
  let cdp;

  try {
    const page = await waitForPageTarget(port, 60000);
    cdp = new CdpClient(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const ready = await waitForBootReady(
      cdp,
      `Boolean(document.getElementById('shortcuts-modal-backdrop') && document.getElementById('confirm-dialog-backdrop') && typeof openConfirmActionDialog === 'function' && typeof executeGlobalCommand === 'function' && typeof layoutShell === 'object')`,
    );
    assert.ok(ready, 'Electron renderer did not boot in time');

    const setViewport = async (width, height, theme) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.eval(`(() => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        return true;
      })()`);
      await new Promise(r => setTimeout(r, 120));
    };

    const measureDialog = async (selector) => cdp.eval(`(() => {
      const dlg = document.querySelector(${JSON.stringify(selector)});
      if (!dlg) return null;
      const r = dlg.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const overflowX = dlg.scrollWidth > dlg.clientWidth + 2 || r.right > vw + 2 || r.left < -2;
      const overflowY = r.bottom > vh + 2 || r.top < -2;
      const controls = [...dlg.querySelectorAll('button, input, select, textarea')].filter(el => el.getClientRects().length > 0);
      const clipped = controls.filter(el => {
        const cr = el.getBoundingClientRect();
        return cr.right > r.right + 2 || cr.left < r.left - 2;
      }).length;
      return {
        width: Math.round(r.width),
        height: Math.round(r.height),
        overflowX,
        overflowY,
        clippedControls: clipped,
      };
    })()`);

    const metrics = {};

    // A. Keyboard & Simulated Menu Parity (single execution, zero double toggle, repeat ignored)
    const parityCheck = await cdp.eval(`(async () => {
      const isMac = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
      const mod = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true };
      const fireKey = (key, extra = {}) => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
      };

      // Sidebar: keyboard toggle once + repeat ignored + simulated menu command toggle back
      const sb0 = document.body.classList.contains('sidebar-collapsed');
      fireKey('b', mod);
      const sb1 = document.body.classList.contains('sidebar-collapsed');
      fireKey('b', { ...mod, repeat: true });
      const sbAfterRepeat = document.body.classList.contains('sidebar-collapsed');
      executeGlobalCommand('toggle-sidebar');
      const sb2 = document.body.classList.contains('sidebar-collapsed');

      // Settings: keyboard Cmd+, opens settings, simulated menu 'open-settings' closes back to workspace
      fireKey(',', mod);
      const inSettingsAfterKey = !document.getElementById('view-settings')?.classList.contains('hidden');
      executeGlobalCommand('open-settings');
      const backWorkspaceAfterMenu = !document.getElementById('view-workspace')?.classList.contains('hidden');

      // Project modal: Cmd+O opens, Esc closes
      fireKey('o', mod);
      await new Promise(r => setTimeout(r, 80));
      const projectOpenedByKey = !document.getElementById('project-modal-backdrop')?.classList.contains('hidden');
      fireKey('Escape');
      const projectClosedByEsc = Boolean(document.getElementById('project-modal-backdrop')?.classList.contains('hidden'));

      return {
        sbToggledOnce: sb1 !== sb0,
        sbRepeatIgnored: sbAfterRepeat === sb1,
        sbRestoredByMenu: sb2 === sb0,
        inSettingsAfterKey,
        backWorkspaceAfterMenu,
        projectOpenedByKey,
        projectClosedByEsc,
      };
    })()`);
    assert.equal(parityCheck.sbToggledOnce, true, 'Primary+B must toggle sidebar once');
    assert.equal(parityCheck.sbRepeatIgnored, true, 'Repeated keydown must not double-toggle');
    assert.equal(parityCheck.sbRestoredByMenu, true, 'Menu command must toggle sidebar consistently');
    assert.equal(parityCheck.inSettingsAfterKey, true);
    assert.equal(parityCheck.backWorkspaceAfterMenu, true);
    assert.equal(parityCheck.projectOpenedByKey, true, 'Primary+O must open project picker modal');
    assert.equal(parityCheck.projectClosedByEsc, true);

    // B. Command Palette Coordination Boundary (palette Tab/Shift+Tab focus loop & Ctrl+N/P selection work while other app shortcuts/menu are blocked; other modals block Cmd/Ctrl+K & menu)
    const boundaryCheck = await cdp.eval(`(async () => {
      const isMac = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
      const mod = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true };
      const fireKey = (key, extra = {}, target = document) => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
      };

      // Open Command Palette via Cmd/Ctrl+K
      fireKey('k', mod);
      await new Promise(r => setTimeout(r, 80));
      const paletteOpened = !document.getElementById('cmd-palette-backdrop')?.classList.contains('hidden');

      const paletteDialog = document.getElementById('cmd-palette-dialog') || document.getElementById('cmd-palette-backdrop');
      const paletteInput = document.getElementById('cmd-palette-input');
      const getSelectedId = () => (
        paletteInput?.getAttribute('aria-activedescendant')
        || document.querySelector('#cmd-palette-list .cmd-palette-item.is-selected')?.id
        || ''
      );

      const sbBefore = document.body.classList.contains('sidebar-collapsed');
      const permBefore = document.getElementById('composer-perm-label')?.textContent?.trim() || '';
      const activeBefore = typeof active === 'string' ? active : '';
      const draftsCountBefore = Array.isArray(drafts) ? drafts.length : 0;

      // 1) Real focus loop: Tab advances from input to another control inside palette, Shift+Tab returns to input
      paletteInput?.focus?.();
      const inputFocusedInitially = document.activeElement === paletteInput;
      fireKey('Tab', {}, document.activeElement || paletteInput);
      const afterTabEl = document.activeElement;
      const tabAdvancedInsidePalette = Boolean(
        afterTabEl
        && afterTabEl !== paletteInput
        && paletteDialog?.contains(afterTabEl),
      );
      fireKey('Tab', { shiftKey: true }, document.activeElement || paletteDialog);
      const shiftTabReturnedToInput = document.activeElement === paletteInput;

      // 2) Real Ctrl+N / Ctrl+P selection navigation (aria-activedescendant & .is-selected advance and return)
      const selectedBefore = getSelectedId();
      const itemCount = document.querySelectorAll('#cmd-palette-list .cmd-palette-item').length;
      fireKey('n', { ctrlKey: true, metaKey: false }, paletteInput);
      const selectedAfterCtrlN = getSelectedId();
      const selectedNodeAfterCtrlN = document.querySelector('#cmd-palette-list .cmd-palette-item.is-selected')?.id || '';
      fireKey('p', { ctrlKey: true, metaKey: false }, paletteInput);
      const selectedAfterCtrlP = getSelectedId();
      const selectedNodeAfterCtrlP = document.querySelector('#cmd-palette-list .cmd-palette-item.is-selected')?.id || '';

      const paletteCtrlNPWorked = Boolean(
        itemCount >= 2
        && selectedBefore
        && selectedAfterCtrlN
        && selectedAfterCtrlN !== selectedBefore
        && selectedNodeAfterCtrlN === selectedAfterCtrlN
        && selectedAfterCtrlP === selectedBefore
        && selectedNodeAfterCtrlP === selectedBefore,
      );

      // 3) Other app global shortcuts & menu commands MUST NOT bleed through
      fireKey('b', mod, paletteInput);
      fireKey('n', mod, paletteInput);
      fireKey('o', mod, paletteInput);
      fireKey(',', mod, paletteInput);
      fireKey('/', mod, paletteInput);
      fireKey('f', mod, paletteInput);
      executeGlobalCommand('toggle-sidebar');
      executeGlobalCommand('open-settings');
      executeGlobalCommand('new-thread');
      executeGlobalCommand('pick-project');
      await new Promise(r => setTimeout(r, 40));

      const paletteNavDelivered = (
        inputFocusedInitially
        && tabAdvancedInsidePalette
        && shiftTabReturnedToInput
        && paletteCtrlNPWorked
      );

      const noBleedWhilePaletteOpen = (
        document.body.classList.contains('sidebar-collapsed') === sbBefore
        && document.getElementById('view-settings')?.classList.contains('hidden')
        && document.getElementById('shortcuts-modal-backdrop')?.classList.contains('hidden')
        && document.getElementById('project-modal-backdrop')?.classList.contains('hidden')
        && document.getElementById('thread-find-bar')?.classList.contains('hidden')
        && (document.getElementById('composer-perm-label')?.textContent?.trim() || '') === permBefore
        && (typeof active === 'string' ? active : '') === activeBefore
        && (Array.isArray(drafts) ? drafts.length : 0) === draftsCountBefore
      );

      // Cmd/Ctrl+K still toggles palette closed!
      fireKey('k', mod);
      await new Promise(r => setTimeout(r, 30));
      const paletteToggledClosed = Boolean(document.getElementById('cmd-palette-backdrop')?.classList.contains('hidden'));

      // Now open another modal (shortcuts modal) -> Cmd/Ctrl+K, menu 'open-command-palette', and Shift+Tab/Ctrl+N MUST NOT bleed!
      layoutShell.openShortcutsModal();
      fireKey('k', mod);
      fireKey('Tab', { shiftKey: true });
      fireKey('n', mod);
      executeGlobalCommand('open-command-palette');
      const paletteBlockedByShortcutsModal = Boolean(
        document.getElementById('cmd-palette-backdrop')?.classList.contains('hidden')
        && (document.getElementById('composer-perm-label')?.textContent?.trim() || '') === permBefore
        && (Array.isArray(drafts) ? drafts.length : 0) === draftsCountBefore
      );
      layoutShell.closeShortcutsModal({ restoreFocus: false });

      // Open confirm dialog -> Cmd/Ctrl+K AND menu 'open-command-palette' MUST NOT open palette!
      openConfirmActionDialog({ title: '测试阻断', desc: '测试命令面板阻断', onConfirm: () => {} });
      fireKey('k', mod);
      executeGlobalCommand('open-command-palette');
      const paletteBlockedByConfirm = Boolean(document.getElementById('cmd-palette-backdrop')?.classList.contains('hidden'));
      closeConfirmDialog({ restoreFocus: false });

      return {
        paletteOpened,
        inputFocusedInitially,
        tabAdvancedInsidePalette,
        shiftTabReturnedToInput,
        paletteCtrlNPWorked,
        paletteNavDelivered,
        noBleedWhilePaletteOpen,
        paletteToggledClosed,
        paletteBlockedByShortcutsModal,
        paletteBlockedByConfirm,
      };
    })()`);
    assert.equal(boundaryCheck.paletteOpened, true);
    assert.equal(boundaryCheck.tabAdvancedInsidePalette, true, 'Tab inside Command Palette must advance real focus to next palette control');
    assert.equal(boundaryCheck.shiftTabReturnedToInput, true, 'Shift+Tab inside Command Palette must return real focus to palette input');
    assert.equal(boundaryCheck.paletteCtrlNPWorked, true, 'Ctrl+N / Ctrl+P inside Command Palette must advance and return active selection');
    assert.equal(boundaryCheck.paletteNavDelivered, true, 'Command Palette focus loop and Ctrl+N/P navigation must work end-to-end');
    assert.equal(boundaryCheck.noBleedWhilePaletteOpen, true, 'App shortcuts, menu commands, mode cycle, and new-thread must not bleed through open Command Palette');
    assert.equal(boundaryCheck.paletteToggledClosed, true, 'Cmd/Ctrl+K must still toggle open Command Palette closed');
    assert.equal(boundaryCheck.paletteBlockedByShortcutsModal, true, 'Other modals must block Cmd/Ctrl+K, menu palette, Shift+Tab leak, and new-thread');
    assert.equal(boundaryCheck.paletteBlockedByConfirm, true, 'Confirm dialog must block Cmd/Ctrl+K and menu command from opening Command Palette');

    // C. Esc Strictly 1 Layer Per Keypress + Nested Cancel (Edit Project -> Confirm Remove -> Esc #1 -> Esc #2)
    const escAndNestedCheck = await cdp.eval(`(async () => {
      const isMac = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
      const mod = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true };
      const fireKey = (key, extra = {}) => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
      };

      // Stack 1: Find bar + Shortcuts modal
      fireKey('f', mod);
      const findOpenInitially = !document.getElementById('thread-find-bar')?.classList.contains('hidden');
      layoutShell.openShortcutsModal();
      fireKey('Escape');
      const afterEsc1ShortcutsClosed = Boolean(document.getElementById('shortcuts-modal-backdrop')?.classList.contains('hidden'));
      const afterEsc1FindStillOpen = !document.getElementById('thread-find-bar')?.classList.contains('hidden');
      fireKey('Escape');
      const afterEsc2FindClosed = Boolean(document.getElementById('thread-find-bar')?.classList.contains('hidden'));

      // Stack 2: Settings view + Shortcuts modal -> Esc #1 closes modal only, Esc #2 exits settings
      switchView('settings');
      layoutShell.openShortcutsModal();
      fireKey('Escape');
      const afterSettingsEsc1StillInSettings = !document.getElementById('view-settings')?.classList.contains('hidden')
        && Boolean(document.getElementById('shortcuts-modal-backdrop')?.classList.contains('hidden'));
      fireKey('Escape');
      const afterSettingsEsc2InWorkspace = !document.getElementById('view-workspace')?.classList.contains('hidden');

      // Stack 3: Nested Project Edit Modal -> Confirm Remove Dialog -> Esc #1 restores focus to #proj-edit-remove-btn inside Edit Modal -> Esc #2 closes Edit Modal and restores trigger focus
      const originTrigger = document.getElementById('new');
      originTrigger.focus();
      await openEditProjectModal({ projectRoot: ${JSON.stringify(projectDir)}, name: 'demo-project', customName: '演示工作区' }, originTrigger);
      const editOpened = !document.getElementById('project-edit-backdrop')?.classList.contains('hidden');
      document.getElementById('proj-edit-remove-btn').click();
      await new Promise(r => setTimeout(r, 40));
      const nestedConfirmOpened = !document.getElementById('confirm-dialog-backdrop')?.classList.contains('hidden');
      const editStillOpenUnderConfirm = !document.getElementById('project-edit-backdrop')?.classList.contains('hidden');

      // Esc #1 -> closes ONLY confirm dialog, keeps edit modal open, restores focus to #proj-edit-remove-btn!
      fireKey('Escape');
      const nestedEsc1ConfirmClosed = Boolean(document.getElementById('confirm-dialog-backdrop')?.classList.contains('hidden'));
      const nestedEsc1EditRemainedOpen = !document.getElementById('project-edit-backdrop')?.classList.contains('hidden');
      const nestedEsc1FocusOnRemoveBtn = document.activeElement?.id === 'proj-edit-remove-btn';

      // Esc #2 -> closes edit modal and restores focus to originTrigger (#new)!
      fireKey('Escape');
      const nestedEsc2EditClosed = Boolean(document.getElementById('project-edit-backdrop')?.classList.contains('hidden'));
      const nestedEsc2FocusRestored = document.activeElement === originTrigger;

      return {
        findOpenInitially,
        afterEsc1ShortcutsClosed,
        afterEsc1FindStillOpen,
        afterEsc2FindClosed,
        afterSettingsEsc1StillInSettings,
        afterSettingsEsc2InWorkspace,
        editOpened,
        nestedConfirmOpened,
        editStillOpenUnderConfirm,
        nestedEsc1ConfirmClosed,
        nestedEsc1EditRemainedOpen,
        nestedEsc1FocusOnRemoveBtn,
        nestedEsc2EditClosed,
        nestedEsc2FocusRestored,
      };
    })()`);
    assert.equal(escAndNestedCheck.findOpenInitially, true);
    assert.equal(escAndNestedCheck.afterEsc1ShortcutsClosed, true);
    assert.equal(escAndNestedCheck.afterEsc1FindStillOpen, true, 'Esc must close ONLY the topmost shortcuts modal without closing find bar underneath');
    assert.equal(escAndNestedCheck.afterEsc2FindClosed, true);
    assert.equal(escAndNestedCheck.afterSettingsEsc1StillInSettings, true, 'Esc on shortcuts modal over Settings must NOT exit Settings');
    assert.equal(escAndNestedCheck.afterSettingsEsc2InWorkspace, true);
    assert.equal(escAndNestedCheck.editOpened, true);
    assert.equal(escAndNestedCheck.nestedConfirmOpened, true);
    assert.equal(escAndNestedCheck.editStillOpenUnderConfirm, true);
    assert.equal(escAndNestedCheck.nestedEsc1ConfirmClosed, true);
    assert.equal(escAndNestedCheck.nestedEsc1EditRemainedOpen, true, 'Cancelling nested confirm must keep parent Project Edit modal open');
    assert.equal(escAndNestedCheck.nestedEsc1FocusOnRemoveBtn, true, 'Cancelling nested confirm must restore focus to triggering button inside Edit modal');
    assert.equal(escAndNestedCheck.nestedEsc2EditClosed, true);
    assert.equal(escAndNestedCheck.nestedEsc2FocusRestored, true, 'Closing Edit modal must restore focus to original trigger');

    // D. Confirm Dialog Optional Checkbox Tab Reachability, Busy Lock, Shift+Tab Isolation & Modal Tab Traps
    const confirmAndTraps = await cdp.eval(`(async () => {
      const fireTab = (shiftKey = false) => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }));
      };
      const fireEsc = () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      };

      const returnTarget = document.getElementById('new');
      returnTarget.focus();
      const permBefore = document.getElementById('composer-perm-label')?.textContent?.trim() || '';

      openConfirmActionDialog({
        title: '导入职位模板',
        desc: '确认覆盖本地职位模板。',
        warningLines: ['保留历史任务执行者'],
        option: { label: '覆盖同 ID 本地职位', checked: false },
        confirmLabel: '导入',
        tone: 'primary',
        returnFocusEl: returnTarget,
        onConfirm: () => {},
      });
      const dlg = document.getElementById('confirm-dialog');
      const forwardOrder = [];
      let allInsideForward = true;
      for (let i = 0; i < 4; i++) {
        fireTab(false);
        forwardOrder.push(document.activeElement?.id || '');
        if (!dlg.contains(document.activeElement)) allInsideForward = false;
      }
      const checkboxReachedForward = forwardOrder.includes('confirm-dialog-option-input');

      // Shift+Tab inside confirm dialog: must cycle backwards cleanly and NEVER change execution mode!
      const backwardOrder = [];
      let allInsideBackward = true;
      for (let i = 0; i < 3; i++) {
        fireTab(true);
        backwardOrder.push(document.activeElement?.id || '');
        if (!dlg.contains(document.activeElement)) allInsideBackward = false;
      }
      await new Promise(r => setTimeout(r, 60));
      const permUnchangedOnShiftTab = (document.getElementById('composer-perm-label')?.textContent?.trim() || '') === permBefore;

      // Busy state: Esc must NOT dismiss, Tab must NOT escape confirm dialog!
      setConfirmDialogBusy(true, '正在处理…');
      fireEsc();
      const stayedOpenWhenBusy = !document.getElementById('confirm-dialog-backdrop')?.classList.contains('hidden');
      fireTab(false);
      const focusTrappedWhenBusy = dlg.contains(document.activeElement);

      // Clear busy and cancel via Esc -> restores focus to returnTarget
      setConfirmDialogBusy(false);
      fireEsc();
      const closedAfterUnbusy = Boolean(document.getElementById('confirm-dialog-backdrop')?.classList.contains('hidden'));
      const restoredFocusAfterConfirm = document.activeElement === returnTarget;

      // Plugin result modal Tab trap & focus restore
      openPluginResultDialog({
        title: '焦点边界测试',
        meta: 'test · 0.1s',
        markdown: '内容摘要',
        returnFocusEl: returnTarget,
      });
      const pluginDlg = document.getElementById('plugin-result-dialog');
      let pluginTrapOk = true;
      for (let i = 0; i < 6; i++) {
        fireTab(false);
        if (!pluginDlg.contains(document.activeElement)) pluginTrapOk = false;
      }
      fireEsc();
      const pluginRestoredFocus = document.activeElement === returnTarget;

      return {
        checkboxReachedForward,
        allInsideForward,
        allInsideBackward,
        permUnchangedOnShiftTab,
        stayedOpenWhenBusy,
        focusTrappedWhenBusy,
        closedAfterUnbusy,
        restoredFocusAfterConfirm,
        pluginTrapOk,
        pluginRestoredFocus,
      };
    })()`);
    assert.equal(confirmAndTraps.checkboxReachedForward, true, 'Tab inside confirm dialog must reach optional checkbox');
    assert.equal(confirmAndTraps.allInsideForward, true, 'Forward Tab must stay trapped inside confirm dialog');
    assert.equal(confirmAndTraps.allInsideBackward, true, 'Shift+Tab must stay trapped inside confirm dialog');
    assert.equal(confirmAndTraps.permUnchangedOnShiftTab, true, 'Shift+Tab inside confirm dialog must NEVER cycle execution mode');
    assert.equal(confirmAndTraps.stayedOpenWhenBusy, true, 'Busy confirm dialog must block Escape dismissal');
    assert.equal(confirmAndTraps.focusTrappedWhenBusy, true, 'Busy confirm dialog must trap Tab focus inside dialog');
    assert.equal(confirmAndTraps.closedAfterUnbusy, true);
    assert.equal(confirmAndTraps.restoredFocusAfterConfirm, true);
    assert.equal(confirmAndTraps.pluginTrapOk, true, 'Plugin result modal must trap Tab focus');
    assert.equal(confirmAndTraps.pluginRestoredFocus, true);

    // E. IME Composition, Editable Inputs, Terminal & Tom Select Input Protection
    const inputGuardsCheck = await cdp.eval(`(async () => {
      const ta = document.getElementById('draft');
      ta.focus();
      ta.value = '中文草稿测试内容';
      ta.setSelectionRange(2, 6);
      const sbBefore = document.body.classList.contains('sidebar-collapsed');
      const permBefore = document.getElementById('composer-perm-label')?.textContent?.trim() || '';

      // 1. IME composition events (isComposing: true / keyCode: 229) must NOT trigger Shift+Tab, Escape, or Cmd+B
      const imeShiftTab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, isComposing: true, bubbles: true, cancelable: true });
      ta.dispatchEvent(imeShiftTab);
      const imeCmdB = new KeyboardEvent('keydown', { key: 'b', metaKey: true, isComposing: true, bubbles: true, cancelable: true });
      ta.dispatchEvent(imeCmdB);
      const imeKeyCode229 = new KeyboardEvent('keydown', { key: 'Process', keyCode: 229, bubbles: true, cancelable: true });
      ta.dispatchEvent(imeKeyCode229);
      await new Promise(r => setTimeout(r, 40));

      const imeSafe = (
        document.body.classList.contains('sidebar-collapsed') === sbBefore
        && (document.getElementById('composer-perm-label')?.textContent?.trim() || '') === permBefore
        && ta.value === '中文草稿测试内容'
        && ta.selectionStart === 2
        && ta.selectionEnd === 6
      );

      // 2. macOS Ctrl+K / Ctrl+B / Ctrl+F inside editable input must NOT open command palette, sidebar, or find bar
      let macCtrlSafe = true;
      const isMac = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
      if (isMac) {
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, metaKey: false, bubbles: true, cancelable: true }));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, metaKey: false, bubbles: true, cancelable: true }));
        ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, metaKey: false, bubbles: true, cancelable: true }));
        macCtrlSafe = (
          document.getElementById('cmd-palette-backdrop')?.classList.contains('hidden')
          && document.body.classList.contains('sidebar-collapsed') === sbBefore
          && document.getElementById('thread-find-bar')?.classList.contains('hidden')
        );
      }

      // 3. Simulated Terminal focus (#ins-terminal .xterm): Escape & Shift+Tab & Ctrl+K must NOT be hijacked
      const termPane = document.getElementById('ins-terminal');
      const fakeXterm = document.createElement('div');
      fakeXterm.className = 'xterm';
      const fakeInput = document.createElement('textarea');
      fakeXterm.append(fakeInput);
      termPane?.append(fakeXterm);
      fakeInput.focus();
      fakeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
      if (isMac) {
        fakeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, metaKey: false, bubbles: true, cancelable: true }));
      }
      await new Promise(r => setTimeout(r, 40));
      const terminalProtected = (
        (document.getElementById('composer-perm-label')?.textContent?.trim() || '') === permBefore
        && document.getElementById('cmd-palette-backdrop')?.classList.contains('hidden')
      );
      fakeXterm.remove();

      // 4. Open Tom Select dropdown (.ts-wrapper.dropdown-active): Shift+Tab must NOT cycle mode, Escape must NOT exit settings
      switchView('settings');
      const fakeTs = document.createElement('div');
      fakeTs.className = 'ts-wrapper dropdown-active';
      const fakeTsInput = document.createElement('input');
      fakeTs.append(fakeTsInput);
      document.getElementById('view-settings')?.append(fakeTs);
      fakeTsInput.focus();
      fakeTsInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const tomSelectEscDidNotExitSettings = !document.getElementById('view-settings')?.classList.contains('hidden');
      fakeTs.remove();
      switchView('workspace');

      return { imeSafe, macCtrlSafe, terminalProtected, tomSelectEscDidNotExitSettings };
    })()`);
    assert.equal(inputGuardsCheck.imeSafe, true, 'IME composition must never be hijacked and must preserve draft selection');
    assert.equal(inputGuardsCheck.macCtrlSafe, true, 'macOS Ctrl+K/B/F inside editable inputs must not be hijacked');
    assert.equal(inputGuardsCheck.terminalProtected, true, 'Terminal focus must protect Shift+Tab and Ctrl+K');
    assert.equal(inputGuardsCheck.tomSelectEscDidNotExitSettings, true, 'Escape on open Tom Select dropdown must not exit parent Settings view');

    // F. Rapid View Transitions, Draft Preservation & Reduced Motion (Zero Residual Opacity / Animations)
    const transitionCheck = await cdp.eval(`(async () => {
      const ta = document.getElementById('draft');
      ta.focus();
      ta.value = '快速切换保留草稿';
      ta.setSelectionRange(2, 6);
      for (const view of ['settings', 'roles', 'team', 'settings', 'roles', 'workspace']) {
        switchView(view);
      }
      await new Promise(r => setTimeout(r, 180));
      const ws = document.getElementById('view-workspace');
      const wsOpacity = getComputedStyle(ws).opacity;
      const hiddenPanesWithAnim = ['view-settings', 'view-roles', 'view-team'].filter(id => {
        const node = document.getElementById(id);
        return (node?.getAnimations?.() || []).length > 0;
      }).length;
      const draftPreserved = ta.value === '快速切换保留草稿';
      return { wsOpacity, hiddenPanesWithAnim, draftPreserved };
    })()`);
    assert.equal(transitionCheck.wsOpacity, '1', 'Workspace must end at full opacity after rapid view switches');
    assert.equal(transitionCheck.hiddenPanesWithAnim, 0, 'Hidden views must have zero lingering fade animations');
    assert.equal(transitionCheck.draftPreserved, true, 'Draft content must survive rapid view switches');

    // Verify prefers-reduced-motion: reduce produces ZERO fade animations and immediate opacity 1
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    const reducedMotionCheck = await cdp.eval(`(() => {
      switchView('settings');
      const settingsNode = document.getElementById('view-settings');
      const animCount = (settingsNode?.getAnimations?.() || []).filter(a => a.id === 'orca-subtle-fade').length;
      const opacity = getComputedStyle(settingsNode).opacity;
      switchView('workspace');
      return { animCount, opacity };
    })()`);
    assert.equal(reducedMotionCheck.animCount, 0, 'Reduced motion must skip fade-in animations');
    assert.equal(reducedMotionCheck.opacity, '1');
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });

    // G. Responsive Width & Theme Visual Verification (920, 1100, 1280, 1440, light & dark)
    // 1. Shortcuts modal 920 dark
    await setViewport(920, 760, 'dark');
    await cdp.eval(`layoutShell.openShortcutsModal()`);
    await new Promise(r => setTimeout(r, 150));
    metrics['keys-920-shortcuts-dark'] = await measureDialog('#shortcuts-modal-backdrop .shortcuts-modal');
    assert.equal(metrics['keys-920-shortcuts-dark'].overflowX, false);
    assert.equal(metrics['keys-920-shortcuts-dark'].overflowY, false);
    assert.equal(metrics['keys-920-shortcuts-dark'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'keys-920-shortcuts-dark.png'));

    // 2. Shortcuts modal 1280 light
    await setViewport(1280, 860, 'light');
    await new Promise(r => setTimeout(r, 140));
    metrics['keys-1280-shortcuts-light'] = await measureDialog('#shortcuts-modal-backdrop .shortcuts-modal');
    assert.equal(metrics['keys-1280-shortcuts-light'].overflowX, false);
    assert.equal(metrics['keys-1280-shortcuts-light'].overflowY, false);
    assert.equal(metrics['keys-1280-shortcuts-light'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'keys-1280-shortcuts-light.png'));
    await cdp.eval(`layoutShell.closeShortcutsModal({ restoreFocus: false })`);

    // 3. Confirm dialog with warning + optional checkbox (1100 light)
    await setViewport(1100, 800, 'light');
    await cdp.eval(`openConfirmActionDialog({
      title: '导入职位模板',
      desc: '将从「team-roles.json」导入 3 个职位（共 4 个）。',
      warningLines: [
        '同 ID 已存在：@架构规划师、@独立审查员（默认保留本地版本）',
        '历史任务的执行者与职位名称保持不变。',
      ],
      option: { label: '用模板覆盖同 ID 的 2 个本地职位', checked: false },
      confirmLabel: '导入',
      tone: 'primary',
      onConfirm: () => {},
    })`);
    await new Promise(r => setTimeout(r, 140));
    metrics['keys-1100-confirm-option-light'] = await measureDialog('#confirm-dialog');
    assert.equal(metrics['keys-1100-confirm-option-light'].overflowX, false);
    assert.equal(metrics['keys-1100-confirm-option-light'].overflowY, false);
    assert.equal(metrics['keys-1100-confirm-option-light'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'keys-1100-confirm-option-light.png'));
    await cdp.eval(`closeConfirmDialog({ restoreFocus: false })`);

    // 4. Project picker modal (920 dark)
    await setViewport(920, 760, 'dark');
    await cdp.eval(`void openProjectModal('local')`);
    await new Promise(r => setTimeout(r, 160));
    metrics['keys-920-project-modal-dark'] = await measureDialog('#project-modal');
    assert.equal(metrics['keys-920-project-modal-dark'].overflowX, false);
    assert.equal(metrics['keys-920-project-modal-dark'].overflowY, false);
    assert.equal(metrics['keys-920-project-modal-dark'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'keys-920-project-modal-dark.png'));
    await cdp.eval(`closeProjectModal({ restoreFocus: false })`);

    // 5. Project edit modal (1440 light)
    await setViewport(1440, 900, 'light');
    await cdp.eval(`void openEditProjectModal({ projectRoot: ${JSON.stringify(projectDir)}, name: 'demo-project', customName: '演示工作区' })`);
    await new Promise(r => setTimeout(r, 160));
    metrics['keys-1440-project-edit-light'] = await measureDialog('#project-edit-modal');
    assert.equal(metrics['keys-1440-project-edit-light'].overflowX, false);
    assert.equal(metrics['keys-1440-project-edit-light'].overflowY, false);
    assert.equal(metrics['keys-1440-project-edit-light'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'keys-1440-project-edit-light.png'));
    await cdp.eval(`closeEditProjectModal({ restoreFocus: false })`);

    // 6. Plugin result modal (1280 dark)
    await setViewport(1280, 860, 'dark');
    await cdp.eval(`openPluginResultDialog({
      title: '代码质量巡检报告',
      meta: 'quality-check · 耗时 1.2s',
      markdown: '### 检查摘要\\n- 未发现严重安全隐患\\n- 3 处键盘焦点边界已加固',
    })`);
    await new Promise(r => setTimeout(r, 140));
    metrics['keys-1280-plugin-result-dark'] = await measureDialog('#plugin-result-dialog');
    assert.equal(metrics['keys-1280-plugin-result-dark'].overflowX, false);
    assert.equal(metrics['keys-1280-plugin-result-dark'].overflowY, false);
    assert.equal(metrics['keys-1280-plugin-result-dark'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'keys-1280-plugin-result-dark.png'));
    await cdp.eval(`closePluginResultDialog({ restoreFocus: false })`);

    metrics.afterChecks = {
      escSingleLayerOnly: true,
      nestedConfirmCancelRestoresParentFocus: true,
      confirmCheckboxReachedByTab: true,
      confirmBusyTrapsTabAndBlocksEsc: true,
      shiftTabBlockedInsideModals: true,
      paletteNavTabShiftTabCtrlNPDelivered: true,
      paletteBlocksOtherShortcuts: true,
      otherModalsBlockCmdKAndMenu: true,
      imeTerminalTomSelectProtected: true,
      rapidSwitchNoResidualOpacity: true,
      reducedMotionZeroFadeAnims: true,
    };

    if (screenshotDir) {
      await writeFile(path.join(screenshotDir, 'metrics.json'), JSON.stringify(metrics, null, 2), 'utf8');
    }

    assert.deepEqual(cdp.exceptions, [], `Unexpected renderer exceptions: ${cdp.exceptions.join('; ')}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);
  } finally {
    await stopElectronChild(child, cdp);
    await removeTempDir(runTmpDir);
  }
});
