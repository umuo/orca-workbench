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

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

test('Static contract: composer IDs, CSP, and safe DOM APIs preserved', async () => {
  const html = await readFile(path.join(repoRoot, 'ui', 'index.html'), 'utf8');
  const appJs = await readFile(path.join(repoRoot, 'ui', 'app.js'), 'utf8');
  const styleCss = await readFile(path.join(repoRoot, 'ui', 'style.css'), 'utf8');

  for (const id of [
    'composer-box', 'draft', 'composer-plus-btn', 'composer-perm-btn', 'composer-perm-label',
    'composer-settings-btn', 'composer-mode-label', 'composer-duo-chip', 'composer-duo-chip-label',
    'composer-context-pill', 'composer-model-pill', 'composer-model-trigger-label',
    'composer-model-knob-chip', 'btn-steer', 'composer-stop-btn', 'assign', 'assign-label', 'saved',
    'composer-plus-popover', 'composer-perm-popover', 'composer-settings-popover',
    'duo-config-popover', 'composer-model-popover', 'composer-source-select', 'composer-model-select',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing required element id="${id}"`);
  }

  assert.match(html, /Content-Security-Policy" content="default-src 'self'/);
  assert.equal(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/.test(appJs), false, 'ui/app.js must not assign innerHTML/outerHTML/insertAdjacentHTML');
  assert.equal(styleCss.includes('.composer-mode-btn #composer-mode-label {\n    display: none;'), false, 'Must not hide #composer-mode-label in narrow composer');
});

test('Electron E2E A2 Composer UX: adaptive 1/2-row layout, zero-jump auto-save, all modes & widths, and empty-model config flow', async () => {
  const tempRoot = resolveTestTempRoot();
  await mkdir(tempRoot, { recursive: true });
  const baseTmp = await mkdtemp(path.join(tempRoot, 'orca-a2-e2e-'));
  const userDataDir = path.join(baseTmp, 'user-data');
  const projectDir = path.join(baseTmp, 'proj');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(projectDir, 'README.md'), '# A2 Composer E2E\n');

  const screenshotDir = process.env.SAVE_A2_SCREENSHOTS || '';
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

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
      width: 1100,
      height: 780,
      deviceScaleFactor: 2,
      mobile: false,
    });

    // Wait for UI boot and initial model catalog fetch to settle
    const booted = await cdp.eval(`(async () => {
      for (let i = 0; i < 120; i++) {
        if (
          typeof renderComposerModelSelect === 'function'
          && document.getElementById('composer-model-pill')
          && document.getElementById('draft')
          && composerCatalogState !== 'loading'
          && !document.getElementById('scan')?.disabled
        ) {
          return true;
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(booted, true, 'App UI did not finish booting');

    // Verify Electron default security sandbox is active (no --no-sandbox / nodeIntegration disabled)
    const sandboxCheck = await cdp.eval(`(() => ({
      hasRequire: typeof require !== 'undefined',
      hasProcess: typeof process !== 'undefined',
      hasDesktopBridge: typeof window.desktop === 'object' && window.desktop !== null,
      projectRoot: projectInfo?.rootPath || '',
    }))()`);
    assert.equal(sandboxCheck.hasRequire, false, 'Renderer must keep default sandbox without require');
    assert.equal(sandboxCheck.hasProcess, false, 'Renderer must keep default sandbox without process');
    assert.equal(sandboxCheck.hasDesktopBridge, true);
    assert.equal(sandboxCheck.projectRoot, projectDir, 'SUPER_AGENT_PROJECT_ROOT must bind project workspace');

    const measureMatrix = async (width, leftOpen, rightOpen) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 780,
        deviceScaleFactor: 2,
        mobile: false,
      });
      return cdp.eval(`(async () => {
        showSidebar(${leftOpen});
        showInspector(${rightOpen}, false);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

        const box = document.getElementById('composer-box');
        const footer = box.querySelector('.composer-footer');
        const meta = box.querySelector('.composer-meta-pills');
        const actions = box.querySelector('.composer-actions');
        const plusBtn = document.getElementById('composer-plus-btn');
        const permBtn = document.getElementById('composer-perm-btn');
        const permLabel = document.getElementById('composer-perm-label');
        const modeBtn = document.getElementById('composer-settings-btn');
        const modeLabel = document.getElementById('composer-mode-label');
        const modelPill = document.getElementById('composer-model-pill');
        const modelLabel = document.getElementById('composer-model-trigger-label');
        const sendBtn = document.getElementById('assign');
        const duoChip = document.getElementById('composer-duo-chip');
        const steerBtn = document.getElementById('btn-steer');
        const stopBtn = document.getElementById('composer-stop-btn');

        const rBox = box.getBoundingClientRect();
        const rFooter = footer.getBoundingClientRect();
        const rMeta = meta.getBoundingClientRect();
        const rActions = actions.getBoundingClientRect();
        const insideBox = node => {
          if (!node || node.classList.contains('hidden')) return true;
          const r = node.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.left >= rBox.left - 1 && r.right <= rBox.right + 1;
        };
        const modeStyle = getComputedStyle(modeLabel);
        const permStyle = getComputedStyle(permLabel);
        const rows = Math.abs(rMeta.top - rActions.top) > 8 ? 2 : 1;
        return {
          width: window.innerWidth,
          mainWidth: Math.round(document.querySelector('.main-area')?.getBoundingClientRect()?.width || 0),
          footerWidth: Math.round(rFooter.width),
          rows,
          footerOverflow: footer.scrollWidth > footer.clientWidth + 2,
          permText: permLabel.textContent.trim(),
          permVisible: permStyle.display !== 'none' && permLabel.getBoundingClientRect().width > 0,
          permTruncated: permLabel.scrollWidth > permLabel.clientWidth + 1,
          modeText: modeLabel.textContent.trim(),
          modeVisible: modeStyle.display !== 'none' && modeLabel.getBoundingClientRect().width > 0,
          modeTruncated: modeLabel.scrollWidth > modeLabel.clientWidth + 1,
          modelText: modelLabel.textContent.trim(),
          modelTitle: modelPill.title,
          allInsideBox: [plusBtn, permBtn, modeBtn, modelPill, sendBtn, duoChip, steerBtn, stopBtn].every(insideBox),
        };
      })()`);
    };

    // ------------------------------------------------------------------
    // PART 1: Responsive layout across 920 / 1100 / 1280 / 1440 & modes
    // ------------------------------------------------------------------
    await cdp.eval(`(() => {
      renderComposerModelSelect({
        activeSourceKey: 'anthropic',
        activeModel: 'claude-sonnet-4-5-20250929-extended-thinking-preview',
        groups: [
          {
            sourceKey: 'anthropic',
            provider: 'anthropic',
            label: 'Anthropic',
            models: [
              { id: 'claude-sonnet-4-5-20250929-extended-thinking-preview', label: 'claude-sonnet-4-5-20250929-extended-thinking-preview' },
              { id: 'claude-haiku-4-5', label: 'claude-haiku-4-5' },
            ],
            rememberedModel: 'claude-sonnet-4-5-20250929-extended-thinking-preview',
          },
          {
            sourceKey: 'deepseek',
            provider: 'deepseek',
            label: 'DeepSeek',
            models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }],
            rememberedModel: 'deepseek-chat',
          },
        ],
      });
    })()`);

    const matrixReport = [];
    for (const w of [920, 1100, 1280, 1440]) {
      for (const [leftOpen, rightOpen] of [[true, true], [false, true], [true, false], [false, false]]) {
        const m = await measureMatrix(w, leftOpen, rightOpen);
        matrixReport.push({ w, leftOpen, rightOpen, ...m });
        assert.equal(m.allInsideBox, true, `Overflow at ${w} L=${leftOpen} R=${rightOpen}: ${JSON.stringify(m)}`);
        assert.equal(m.footerOverflow, false, `Footer scroll overflow at ${w} L=${leftOpen} R=${rightOpen}`);
        assert.equal(m.permVisible, true, `Perm hidden at ${w} L=${leftOpen} R=${rightOpen}`);
        assert.equal(m.permTruncated, false, `Perm truncated at ${w} L=${leftOpen} R=${rightOpen}: ${m.permText}`);
        assert.equal(m.modeVisible, true, `Mode hidden at ${w} L=${leftOpen} R=${rightOpen}`);
        assert.equal(m.modeTruncated, false, `Mode truncated at ${w} L=${leftOpen} R=${rightOpen}: ${m.modeText}`);
        assert.ok(m.modelTitle.includes('claude-sonnet-4-5-20250929-extended-thinking-preview'), `Full model name must be viewable via title (got: ${m.modelTitle}, label: ${m.modelText})`);
      }
    }

    const m1100Both = matrixReport.find(x => x.w === 1100 && x.leftOpen && x.rightOpen);
    assert.equal(m1100Both.rows, 2, '1100 both-open with long model should naturally split into 2 rows');
    assert.equal(m1100Both.permText, '自动改文件');
    assert.equal(m1100Both.modeText, '单 Agent');

    const m1280Both = matrixReport.find(x => x.w === 1280 && x.leftOpen && x.rightOpen);
    const m1440Both = matrixReport.find(x => x.w === 1440 && x.leftOpen && x.rightOpen);
    assert.equal(m1280Both.rows, 1, '1280 both-open normal idle should stay compact single row');
    assert.equal(m1440Both.rows, 1, '1440 both-open normal idle should stay compact single row');

    // ------------------------------------------------------------------
    // PART 1B: Real auto-save before/during/after geometry stability (<= 1px)
    //          at 1100 both-open typing "/orchestration 检查布局并审查"
    // ------------------------------------------------------------------
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 780, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`(() => { showSidebar(true); showInspector(true, false); })()`);

    const realAutoSaveHero = await cdp.eval(`(async () => {
      const waitFor = async (fn, tries = 100, step = 40) => {
        for (let i = 0; i < tries; i++) {
          const v = fn();
          if (v) return v;
          await new Promise(r => setTimeout(r, step));
        }
        return null;
      };
      const snap = () => {
        const box = document.getElementById('composer-box').getBoundingClientRect();
        const draft = document.getElementById('draft').getBoundingClientRect();
        const assign = document.getElementById('assign').getBoundingClientRect();
        const perm = document.getElementById('composer-perm-btn').getBoundingClientRect();
        const mode = document.getElementById('composer-settings-btn').getBoundingClientRect();
        const model = document.getElementById('composer-model-pill').getBoundingClientRect();
        const saved = document.getElementById('saved').getBoundingClientRect();
        const starters = document.querySelector('.starter-chips')?.getBoundingClientRect() || null;
        return {
          boxHeight: box.height,
          boxTop: box.top,
          boxBottom: box.bottom,
          draftX: draft.left,
          draftY: draft.top,
          assignX: assign.left,
          assignY: assign.top,
          permX: perm.left,
          permY: perm.top,
          modeX: mode.left,
          modeY: mode.top,
          modelX: model.left,
          modelY: model.top,
          savedTop: saved.top,
          savedBottom: saved.bottom,
          savedHeight: saved.height,
          starterBottom: starters ? starters.bottom : null,
          viewportHeight: window.innerHeight,
        };
      };

      showSaveStatus('');
      const ta = document.getElementById('draft');
      ta.focus();
      ta.value = '/orchestration 检查布局并审查';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      const before = snap();
      const beforeSavedVisible = document.getElementById('saved').classList.contains('visible');

      // Wait for real debounced auto-save to show "已保存"
      const gotSaved = await waitFor(() => {
        const s = document.getElementById('saved');
        return s.classList.contains('visible') && s.textContent.trim().length > 0 ? s.textContent.trim() : null;
      }, 100, 35);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const during = snap();

      // Wait for real auto-save toast to fade out automatically
      const fadedOut = await waitFor(() => !document.getElementById('saved').classList.contains('visible'), 120, 40);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const after = snap();

      return { beforeSavedVisible, gotSaved, fadedOut, before, during, after };
    })()`);

    assert.equal(realAutoSaveHero.beforeSavedVisible, false, '#saved should be hidden immediately before debounce fires');
    assert.equal(realAutoSaveHero.gotSaved, '已保存', 'Real debounced auto-save must display 已保存');
    assert.equal(realAutoSaveHero.fadedOut, true, 'Real auto-save notice must fade out automatically');
    for (const [phaseName, phase] of [['during', realAutoSaveHero.during], ['after', realAutoSaveHero.after]]) {
      assert.ok(Math.abs(phase.draftX - realAutoSaveHero.before.draftX) <= 1, `Hero ${phaseName} #draft X shifted: ${realAutoSaveHero.before.draftX} -> ${phase.draftX}`);
      assert.ok(Math.abs(phase.draftY - realAutoSaveHero.before.draftY) <= 1, `Hero ${phaseName} #draft Y shifted: ${realAutoSaveHero.before.draftY} -> ${phase.draftY}`);
      assert.ok(Math.abs(phase.assignX - realAutoSaveHero.before.assignX) <= 1, `Hero ${phaseName} #assign X shifted: ${realAutoSaveHero.before.assignX} -> ${phase.assignX}`);
      assert.ok(Math.abs(phase.assignY - realAutoSaveHero.before.assignY) <= 1, `Hero ${phaseName} #assign Y shifted: ${realAutoSaveHero.before.assignY} -> ${phase.assignY}`);
      assert.ok(Math.abs(phase.boxHeight - realAutoSaveHero.before.boxHeight) <= 1, `Hero ${phaseName} #composer-box height changed: ${realAutoSaveHero.before.boxHeight} -> ${phase.boxHeight}`);
      assert.ok(Math.abs(phase.permY - realAutoSaveHero.before.permY) <= 1, `Hero ${phaseName} #composer-perm-btn Y shifted`);
      assert.ok(Math.abs(phase.modeY - realAutoSaveHero.before.modeY) <= 1, `Hero ${phaseName} #composer-settings-btn Y shifted`);
      assert.ok(Math.abs(phase.modelY - realAutoSaveHero.before.modelY) <= 1, `Hero ${phaseName} #composer-model-pill Y shifted`);
    }
    assert.ok(realAutoSaveHero.during.savedHeight >= 10, '#saved must have visible height during auto-save');
    assert.ok(realAutoSaveHero.during.savedTop >= realAutoSaveHero.during.boxBottom, '#saved must not overlap #composer-box');
    assert.ok(realAutoSaveHero.during.savedTop >= realAutoSaveHero.during.starterBottom, '#saved must not overlap .starter-chips in hero state');
    assert.ok(realAutoSaveHero.during.savedBottom <= realAutoSaveHero.during.viewportHeight + 1, '#saved must stay within viewport');

    // Also verify real auto-save stability in non-empty conversation state (composer pinned to viewport bottom)
    const realAutoSaveChat = await cdp.eval(`(async () => {
      const waitFor = async (fn, tries = 100, step = 40) => {
        for (let i = 0; i < tries; i++) {
          const v = fn();
          if (v) return v;
          await new Promise(r => setTimeout(r, step));
        }
        return null;
      };
      const snap = () => {
        const box = document.getElementById('composer-box').getBoundingClientRect();
        const draft = document.getElementById('draft').getBoundingClientRect();
        const assign = document.getElementById('assign').getBoundingClientRect();
        const saved = document.getElementById('saved').getBoundingClientRect();
        return {
          boxHeight: box.height,
          boxBottom: box.bottom,
          draftX: draft.left,
          draftY: draft.top,
          assignX: assign.left,
          assignY: assign.top,
          savedTop: saved.top,
          savedBottom: saved.bottom,
          savedHeight: saved.height,
          viewportHeight: window.innerHeight,
        };
      };

      const draftObj = currentDraft();
      const prevMessages = draftObj.messages ? [...draftObj.messages] : [];
      draftObj.messages = [{ id: 'msg-chat-1', role: 'user', content: '已有历史消息', createdAt: new Date().toISOString() }];
      displayDrafts({ skipAnimation: true });
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      showSaveStatus('');
      const ta = document.getElementById('draft');
      ta.focus();
      ta.value = '/orchestration 检查底部固定态自动保存';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const before = snap();

      const gotSaved = await waitFor(() => {
        const s = document.getElementById('saved');
        return s.classList.contains('visible') && s.textContent.trim().length > 0 ? s.textContent.trim() : null;
      }, 100, 35);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const during = snap();

      const fadedOut = await waitFor(() => !document.getElementById('saved').classList.contains('visible'), 120, 40);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const after = snap();

      // Restore hero state for subsequent checks
      draftObj.messages = prevMessages;
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      flushPersistDrafts();
      showSaveStatus('');
      displayDrafts({ skipAnimation: true });

      return { gotSaved, fadedOut, before, during, after };
    })()`);

    assert.equal(realAutoSaveChat.gotSaved, '已保存');
    assert.equal(realAutoSaveChat.fadedOut, true);
    for (const [phaseName, phase] of [['during', realAutoSaveChat.during], ['after', realAutoSaveChat.after]]) {
      assert.ok(Math.abs(phase.draftX - realAutoSaveChat.before.draftX) <= 1, `Chat ${phaseName} #draft X shifted`);
      assert.ok(Math.abs(phase.draftY - realAutoSaveChat.before.draftY) <= 1, `Chat ${phaseName} #draft Y shifted`);
      assert.ok(Math.abs(phase.assignX - realAutoSaveChat.before.assignX) <= 1, `Chat ${phaseName} #assign X shifted`);
      assert.ok(Math.abs(phase.assignY - realAutoSaveChat.before.assignY) <= 1, `Chat ${phaseName} #assign Y shifted`);
      assert.ok(Math.abs(phase.boxHeight - realAutoSaveChat.before.boxHeight) <= 1, `Chat ${phaseName} #composer-box height changed`);
    }
    assert.ok(realAutoSaveChat.during.savedTop >= realAutoSaveChat.during.boxBottom, 'Chat #saved must sit below #composer-box without covering controls');
    assert.ok(realAutoSaveChat.during.savedBottom <= realAutoSaveChat.during.viewportHeight + 1, 'Chat #saved must fit inside viewport bottom padding');

    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, '1100-both-normal-light.png'));
    }

    // Check permission risk states (full-access & autopilot) & Shift+Tab keyboard path at 1100 both open
    const riskCheck = await cdp.eval(`(async () => {
      const draft = currentDraft();
      const origRuntime = draft.runtimeMode;
      const origAutopilot = draft.autopilotMode;
      const origInteraction = draft.interactionMode;

      await setActiveConversationModes({ runtimeMode: 'full-access', autopilotMode: false, interactionMode: 'default' });
      await new Promise(r => requestAnimationFrame(r));
      const fullAccessLabel = document.getElementById('composer-perm-label').textContent.trim();
      const fullAccessTrunc = document.getElementById('composer-perm-label').scrollWidth > document.getElementById('composer-perm-label').clientWidth + 1;
      const fullAccessModeAttr = document.getElementById('composer-perm-btn').dataset.mode;

      await setActiveConversationModes({ autopilotMode: true, interactionMode: 'default' });
      await new Promise(r => requestAnimationFrame(r));
      const autoLabel = document.getElementById('composer-perm-label').textContent.trim();
      const autoTrunc = document.getElementById('composer-perm-label').scrollWidth > document.getElementById('composer-perm-label').clientWidth + 1;
      const autoHasClass = document.getElementById('composer-perm-btn').classList.contains('is-autopilot');

      const ta = document.getElementById('draft');
      ta.focus();
      const beforeShiftTab = document.getElementById('composer-perm-label').textContent.trim();
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 80));
      const afterShiftTab = document.getElementById('composer-perm-label').textContent.trim();

      await setActiveConversationModes({
        runtimeMode: origRuntime ?? null,
        autopilotMode: typeof origAutopilot === 'boolean' ? origAutopilot : null,
        interactionMode: origInteraction ?? null,
      });
      showSaveStatus('');

      return { fullAccessLabel, fullAccessTrunc, fullAccessModeAttr, autoLabel, autoTrunc, autoHasClass, beforeShiftTab, afterShiftTab };
    })()`);
    assert.equal(riskCheck.fullAccessLabel, '完全放行');
    assert.equal(riskCheck.fullAccessTrunc, false);
    assert.equal(riskCheck.fullAccessModeAttr, 'full-access');
    assert.equal(riskCheck.autoLabel, '无人值守 ⚡');
    assert.equal(riskCheck.autoTrunc, false);
    assert.equal(riskCheck.autoHasClass, true);
    assert.notEqual(riskCheck.beforeShiftTab, riskCheck.afterShiftTab, 'Shift+Tab must still cycle permission mode');

    // Check /orchestration mode at 1100 both open
    const orchCheck = await cdp.eval(`(async () => {
      const draft = currentDraft();
      draft.orchestrationMode = true;
      syncComposerInputControls(draft);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const box = document.getElementById('composer-box').getBoundingClientRect();
      const permLabel = document.getElementById('composer-perm-label');
      const modeLabel = document.getElementById('composer-mode-label');
      const rMode = document.getElementById('composer-settings-btn').getBoundingClientRect();
      const rModel = document.getElementById('composer-model-pill').getBoundingClientRect();
      const rSend = document.getElementById('assign').getBoundingClientRect();
      return {
        modeText: modeLabel.textContent.trim(),
        modeTruncated: modeLabel.scrollWidth > modeLabel.clientWidth + 1,
        permText: permLabel.textContent.trim(),
        permTruncated: permLabel.scrollWidth > permLabel.clientWidth + 1,
        allInside: [rMode, rModel, rSend].every(r => r.width > 0 && r.left >= box.left - 1 && r.right <= box.right + 1),
      };
    })()`);
    assert.equal(orchCheck.modeText, '本次：多智能体协作');
    assert.equal(orchCheck.modeTruncated, false);
    assert.equal(orchCheck.permTruncated, false);
    assert.equal(orchCheck.allInside, true);
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, '1100-both-orchestration-light.png'));
    }

    // Check Duo mode at 1100 both open
    const duoCheck = await cdp.eval(`(async () => {
      const draft = currentDraft();
      draft.orchestrationMode = false;
      executionMode = 'duo';
      renderExecutionModePill(draft);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const box = document.getElementById('composer-box').getBoundingClientRect();
      const permLabel = document.getElementById('composer-perm-label');
      const modeLabel = document.getElementById('composer-mode-label');
      const duoChip = document.getElementById('composer-duo-chip');
      const rDuo = duoChip.getBoundingClientRect();
      const rModel = document.getElementById('composer-model-pill').getBoundingClientRect();
      const rSend = document.getElementById('assign').getBoundingClientRect();
      return {
        modeText: modeLabel.textContent.trim(),
        modeTruncated: modeLabel.scrollWidth > modeLabel.clientWidth + 1,
        permTruncated: permLabel.scrollWidth > permLabel.clientWidth + 1,
        duoVisible: !duoChip.classList.contains('hidden') && rDuo.width > 40,
        allInside: [rDuo, rModel, rSend].every(r => r.width > 0 && r.left >= box.left - 1 && r.right <= box.right + 1),
      };
    })()`);
    assert.equal(duoCheck.modeText, '双 Agent 协作');
    assert.equal(duoCheck.modeTruncated, false);
    assert.equal(duoCheck.permTruncated, false);
    assert.equal(duoCheck.duoVisible, true);
    assert.equal(duoCheck.allInside, true);
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, '1100-both-duo-light.png'));
    }
    await cdp.eval(`(() => { executionMode = 'step'; renderExecutionModePill(currentDraft()); })()`);

    // Check Busy state (steer + stop + queue send) + status hint non-displacement (X & Y & height) + popover positioning
    const busyAndStatusCheck = await cdp.eval(`(async () => {
      const box = document.getElementById('composer-box');
      const steer = document.getElementById('btn-steer');
      const stop = document.getElementById('composer-stop-btn');
      const send = document.getElementById('assign');
      const sendLabel = document.getElementById('assign-label');

      box.classList.add('is-busy');
      steer.classList.remove('hidden');
      steer.disabled = false;
      stop.classList.remove('hidden');
      send.classList.add('is-queue');
      sendLabel.textContent = '加入队列';
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      const rBoxBefore = box.getBoundingClientRect();
      const ids = ['draft', 'composer-plus-btn', 'composer-perm-btn', 'composer-settings-btn', 'composer-model-pill', 'btn-steer', 'composer-stop-btn', 'assign'];
      const before = Object.fromEntries(ids.map(id => {
        const r = document.getElementById(id).getBoundingClientRect();
        return [id, { left: r.left, top: r.top, width: r.width, right: r.right }];
      }));

      showSaveStatus('已加入队列 · 第 1 条（超长状态提示测试，确认不会挤走任何输入区控件）', { persist: true });
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      const rBoxAfter = box.getBoundingClientRect();
      const savedEl = document.getElementById('saved');
      const rSaved = savedEl.getBoundingClientRect();
      const savedVisible = savedEl.classList.contains('visible') && rSaved.height >= 10;
      const savedDoesNotCoverBox = rSaved.top >= rBoxAfter.bottom - 0.5;
      const after = Object.fromEntries(ids.map(id => {
        const r = document.getElementById(id).getBoundingClientRect();
        return [id, { left: r.left, top: r.top, width: r.width, right: r.right }];
      }));

      const maxShift = Math.max(
        Math.abs(rBoxBefore.height - rBoxAfter.height),
        ...ids.map(id => Math.max(
          Math.abs(before[id].left - after[id].left),
          Math.abs(before[id].top - after[id].top),
          Math.abs(before[id].width - after[id].width),
        )),
      );
      const allInside = ids.every(id => after[id].width > 0 && after[id].left >= rBoxAfter.left - 1 && after[id].right <= rBoxAfter.right + 1);

      const popoverResults = {};
      for (const [btnId, popId] of [
        ['composer-plus-btn', 'composer-plus-popover'],
        ['composer-perm-btn', 'composer-perm-popover'],
        ['composer-settings-btn', 'composer-settings-popover'],
        ['composer-model-pill', 'composer-model-popover'],
      ]) {
        document.getElementById(btnId).click();
        await new Promise(r => requestAnimationFrame(r));
        const pop = document.getElementById(popId);
        const rp = pop.getBoundingClientRect();
        const rb = box.getBoundingClientRect();
        popoverResults[popId] = !pop.classList.contains('hidden') && rp.height > 20 && rp.bottom <= rb.top + 2;
        closeAllComposerPopovers();
      }

      showSaveStatus('');
      box.classList.remove('is-busy');
      steer.classList.add('hidden');
      stop.classList.add('hidden');
      send.classList.remove('is-queue');
      sendLabel.textContent = '发送';

      return {
        allInside,
        maxShift,
        savedVisible,
        savedDoesNotCoverBox,
        popoverResults,
      };
    })()`);
    assert.equal(busyAndStatusCheck.allInside, true, 'All busy controls must remain inside composer box');
    assert.ok(busyAndStatusCheck.maxShift <= 1, `Status hint must not shift controls or height (shifted by ${busyAndStatusCheck.maxShift}px)`);
    assert.equal(busyAndStatusCheck.savedVisible, true);
    assert.equal(busyAndStatusCheck.savedDoesNotCoverBox, true);
    for (const [popId, ok] of Object.entries(busyAndStatusCheck.popoverResults)) {
      assert.equal(ok, true, `Popover ${popId} must open cleanly above composer`);
    }

    // ------------------------------------------------------------------
    // PART 2: Model Catalog Empty State ("配置模型") & Return-to-Session
    // ------------------------------------------------------------------
    const loadingCheck = await cdp.eval(`(async () => {
      composerCatalogHasModels = false;
      composerCatalogState = 'loading';
      syncComposerModelTrigger();
      await new Promise(r => requestAnimationFrame(r));

      const label = document.getElementById('composer-model-trigger-label').textContent.trim();
      const hasConfigClass = document.getElementById('composer-model-pill').classList.contains('is-config-model');
      document.getElementById('composer-model-pill').click();
      await new Promise(r => setTimeout(r, 30));
      const stayedInWorkspace = currentView === 'workspace';
      const popOpened = !document.getElementById('composer-model-popover').classList.contains('hidden');
      closeAllComposerPopovers();

      composerCatalogHasModels = false;
      composerCatalogState = 'error';
      syncComposerModelTrigger();
      await new Promise(r => requestAnimationFrame(r));
      const errLabel = document.getElementById('composer-model-trigger-label').textContent.trim();
      const errHasConfigClass = document.getElementById('composer-model-pill').classList.contains('is-config-model');
      document.getElementById('composer-model-pill').click();
      await new Promise(r => setTimeout(r, 30));
      const errStayedInWorkspace = currentView === 'workspace';
      const errPopOpened = !document.getElementById('composer-model-popover').classList.contains('hidden');
      closeAllComposerPopovers();

      return { label, hasConfigClass, stayedInWorkspace, popOpened, errLabel, errHasConfigClass, errStayedInWorkspace, errPopOpened };
    })()`);
    assert.equal(loadingCheck.label, '读取中…');
    assert.equal(loadingCheck.hasConfigClass, false);
    assert.equal(loadingCheck.stayedInWorkspace, true);
    assert.equal(loadingCheck.popOpened, true);
    assert.equal(loadingCheck.errLabel, '读取模型失败');
    assert.equal(loadingCheck.errHasConfigClass, false);
    assert.equal(loadingCheck.errStayedInWorkspace, true);
    assert.equal(loadingCheck.errPopOpened, true);

    const partialEmptyCheck = await cdp.eval(`(async () => {
      renderComposerModelSelect({
        activeSourceKey: 'openai',
        activeModel: '',
        groups: [
          { sourceKey: 'openai', provider: 'openai', label: 'OpenAI', models: [] },
          {
            sourceKey: 'deepseek',
            provider: 'deepseek',
            label: 'DeepSeek',
            models: [
              { id: 'deepseek-chat', label: 'DeepSeek Chat' },
              { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
            ],
            rememberedModel: 'deepseek-chat',
          },
        ],
      });
      await new Promise(r => requestAnimationFrame(r));
      const pill = document.getElementById('composer-model-pill');
      const label = document.getElementById('composer-model-trigger-label').textContent.trim();
      const hasConfigClass = pill.classList.contains('is-config-model');
      pill.click();
      await new Promise(r => setTimeout(r, 30));
      const popOpened = !document.getElementById('composer-model-popover').classList.contains('hidden');
      const sourceSel = document.getElementById('composer-source-select');
      const sourceOptions = [...sourceSel.options].map(o => o.value);
      const hasTomSelect = Boolean(document.querySelector('#composer-model-popover .composer-model-picker .ts-control'));
      const deepseekGroup = lastCatalog.groups.find(g => g.sourceKey === 'deepseek');
      selectedSourceKey = 'deepseek';
      sourceSel.value = 'deepseek';
      renderLinkedModelsForGroup(deepseekGroup, 'deepseek-chat');
      const switchedModelCount = document.getElementById('composer-model-select').options.length;
      const switchedLabel = document.getElementById('composer-model-trigger-label').textContent.trim();
      closeAllComposerPopovers();
      return { label, hasConfigClass, stayedInWorkspace: currentView === 'workspace', popOpened, sourceOptions, hasTomSelect, switchedModelCount, switchedLabel };
    })()`);
    assert.notEqual(partialEmptyCheck.label, '配置模型');
    assert.equal(partialEmptyCheck.hasConfigClass, false);
    assert.equal(partialEmptyCheck.stayedInWorkspace, true);
    assert.equal(partialEmptyCheck.popOpened, true);
    assert.ok(partialEmptyCheck.sourceOptions.includes('openai') && partialEmptyCheck.sourceOptions.includes('deepseek'));
    assert.equal(partialEmptyCheck.hasTomSelect, true);
    assert.equal(partialEmptyCheck.switchedModelCount, 2);
    assert.equal(partialEmptyCheck.switchedLabel, 'DeepSeek Chat');

    const emptyConfigFlow = await cdp.eval(`(async () => {
      const modelSettingsBefore = await window.desktop.modelSettings();

      newDraft({ forceFresh: true });
      const convB = currentDraft();
      convB.body = '会话B草稿内容';
      document.getElementById('draft').value = convB.body;
      document.getElementById('draft').dispatchEvent(new Event('input', { bubbles: true }));

      newDraft({ forceFresh: true });
      const convA = currentDraft();
      convA.orchestrationMode = true;
      const ta = document.getElementById('draft');
      ta.focus();
      ta.value = '实现登录校验与刷新令牌';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.setSelectionRange(2, 6);
      syncComposerInputControls(convA);

      const permBefore = document.getElementById('composer-perm-label').textContent.trim();
      const msgCountBefore = (convA.messages || []).length;

      renderComposerModelSelect({ groups: [], activeSourceKey: '', activeModel: '' });
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      const pill = document.getElementById('composer-model-pill');
      const btnLabel = document.getElementById('composer-model-trigger-label').textContent.trim();
      const hasConfigClass = pill.classList.contains('is-config-model');

      pill.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      ta.blur();
      pill.focus();
      pill.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      const inSettings = currentView === 'settings';
      const modelsSecVisible = !document.getElementById('set-sec-models').classList.contains('hidden');
      const modelsNavActive = document.querySelector('.settings-nav-item[data-section="models"]')?.classList.contains('active') || false;
      const popoverRemainedHidden = document.getElementById('composer-model-popover').classList.contains('hidden');

      document.getElementById('settings-back').click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))));

      const backInWorkspace = currentView === 'workspace';
      const stillConvA = active === convA.id;
      const draftPreserved = ta.value === '实现登录校验与刷新令牌';
      const orchPreserved = Boolean(convA.orchestrationMode) && document.getElementById('composer-mode-label').textContent.trim() === '本次：多智能体协作';
      const selStartRestored = ta.selectionStart;
      const selEndRestored = ta.selectionEnd;
      const focusRestored = document.activeElement === ta;
      const permAfter = document.getElementById('composer-perm-label').textContent.trim();
      const msgCountAfter = (convA.messages || []).length;
      const modelSettingsAfter = await window.desktop.modelSettings();

      ta.focus();
      ta.setSelectionRange(3, 7);
      pill.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      ta.blur();
      pill.focus();
      pill.click();
      await new Promise(r => requestAnimationFrame(r));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))));
      const escReturnedConvA = currentView === 'workspace' && active === convA.id && document.activeElement === ta && ta.selectionStart === 3 && ta.selectionEnd === 7;

      ta.focus();
      ta.setSelectionRange(1, 4);
      pill.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      ta.blur();
      pill.focus();
      pill.click();
      await new Promise(r => requestAnimationFrame(r));

      const convBItem = document.querySelector(\`#threads .thread-entry[data-thread-id="\${convB.id}"] .thread-item\`);
      convBItem.focus();
      convBItem.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60))));

      const switchedToConvB = active === convB.id && currentView === 'workspace';
      const convBDraftLoaded = ta.value === '会话B草稿内容';
      const didNotStealFocusOnConvB = document.activeElement !== ta;

      return {
        btnLabel,
        hasConfigClass,
        inSettings,
        modelsSecVisible,
        modelsNavActive,
        popoverRemainedHidden,
        backInWorkspace,
        stillConvA,
        draftPreserved,
        orchPreserved,
        selStartRestored,
        selEndRestored,
        focusRestored,
        permUnchanged: permBefore === permAfter,
        msgUnchanged: msgCountBefore === msgCountAfter && !convA.runId && !convA.isReplying,
        modelPrefUnchanged: modelSettingsBefore.provider === modelSettingsAfter.provider && modelSettingsBefore.model === modelSettingsAfter.model,
        escReturnedConvA,
        switchedToConvB,
        convBDraftLoaded,
        didNotStealFocusOnConvB,
      };
    })()`);

    assert.equal(emptyConfigFlow.btnLabel, '配置模型');
    assert.equal(emptyConfigFlow.hasConfigClass, true);
    assert.equal(emptyConfigFlow.inSettings, true);
    assert.equal(emptyConfigFlow.modelsSecVisible, true);
    assert.equal(emptyConfigFlow.modelsNavActive, true);
    assert.equal(emptyConfigFlow.popoverRemainedHidden, true);
    assert.equal(emptyConfigFlow.backInWorkspace, true);
    assert.equal(emptyConfigFlow.stillConvA, true);
    assert.equal(emptyConfigFlow.draftPreserved, true);
    assert.equal(emptyConfigFlow.orchPreserved, true);
    assert.equal(emptyConfigFlow.selStartRestored, 2);
    assert.equal(emptyConfigFlow.selEndRestored, 6);
    assert.equal(emptyConfigFlow.focusRestored, true);
    assert.equal(emptyConfigFlow.permUnchanged, true);
    assert.equal(emptyConfigFlow.msgUnchanged, true);
    assert.equal(emptyConfigFlow.modelPrefUnchanged, true);
    assert.equal(emptyConfigFlow.escReturnedConvA, true);
    assert.equal(emptyConfigFlow.switchedToConvB, true);
    assert.equal(emptyConfigFlow.convBDraftLoaded, true);
    assert.equal(emptyConfigFlow.didNotStealFocusOnConvB, true);

    if (screenshotDir) {
      await cdp.eval(`(async () => {
        showSidebar(true);
        showInspector(true, false);
        newDraft({ forceFresh: true });
        renderComposerModelSelect({ groups: [], activeSourceKey: '', activeModel: '' });
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 780, deviceScaleFactor: 2, mobile: false });
      await cdp.screenshot(path.join(screenshotDir, '1100-both-config-model-light.png'));

      await cdp.eval(`(async () => {
        document.documentElement.dataset.theme = 'dark';
        await new Promise(r => setTimeout(r, 280));
      })()`);
      await cdp.screenshot(path.join(screenshotDir, '1100-both-config-model-dark.png'));
    }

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

  // Verify Electron process & process group exited cleanly and temp dirs are fully removed
  assert.equal(child._closed, true, 'Electron child process must have exited cleanly');
  assert.equal(isProcessGroupAlive(child.pid), false, 'Electron process group must not remain alive after teardown');
  assert.equal(existsSync(userDataDir), false, 'Isolated userDataDir must be cleaned up');
  assert.equal(existsSync(projectDir), false, 'Isolated projectDir must be cleaned up');
  assert.equal(existsSync(baseTmp), false, 'Isolated baseTmp must be cleaned up');
});
