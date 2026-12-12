import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CdpClient,
  buildElectronTestEnv,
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
  const raw = String(process.env.SAVE_U4_SCREENSHOTS || '').trim();
  if (!raw || raw === '0' || raw.toLowerCase() === 'false') return null;
  if (raw === '1' || raw.toLowerCase() === 'true') {
    return path.join(APP_ROOT, 'evidence');
  }
  return path.isAbsolute(raw) ? raw : path.resolve(APP_ROOT, raw);
}

function seedFixtureDb(userDataDir, projectDir) {
  const store = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const now = new Date().toISOString();
  try {
    store.db.prepare(
      `INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated) VALUES(?,?,?,?,0,1,?,?)`,
    ).run('u4-conv-main', 'U4 模型与本地 Agent 接入测试', projectDir, null, now, now);
    store.db.prepare(
      `INSERT INTO sa_messages(id, conversation_id, run_id, role, content, mentions_json, metadata_json, created) VALUES(?,?,?,?,?,?,?,?)`,
    ).run('u4-m-1', 'u4-conv-main', null, 'user', '测试配置模型与本地 Agent 主链路。', '[]', '{}', now);
  } finally {
    store.db.close();
  }
}

test('U4 setup static contract: CSP, safe DOM, required IDs, honest copy, scoped CSS, and reduced-motion', async () => {
  const [html, settingsJs, appJs, styleCss] = await Promise.all([
    readFile(path.join(APP_ROOT, 'ui/index.html'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/settings-panel.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/app.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/style.css'), 'utf8'),
  ]);

  assert.match(html, /default-src 'self'/);
  assert.match(html, /connect-src 'none'/);
  for (const id of [
    'settings-back',
    'set-sec-models',
    'sm-effective-bar',
    'sm-effective-summary',
    'sm-dirty-badge',
    'sm-next-step',
    'sm-goto-agents-btn',
    'sm-return-chat-btn',
    'settings-model-form',
    'sm-provider',
    'sm-base-url',
    'sm-api-mode',
    'sm-model-select',
    'sm-refresh-models',
    'sm-model',
    'sm-advanced-details',
    'set-plan-timeout',
    'sm-status',
    'sm-test',
    'sm-clear-key',
    'sm-enter-key',
    'sm-save',
    'set-sec-agents',
    'agents-return-models-btn',
    'builtin-acp-select',
    'builtin-acp-name',
    'builtin-acp-isolation',
    'btn-add-builtin-acp',
    'set-toggle-custom-acp',
    'set-rescan-agents',
    'custom-acp-box',
    'custom-acp-form',
    'settings-agents-list',
    'settings-agent-probe',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `ui/index.html must contain #${id}`);
  }

  const unsafeDomRe = /\.(?:innerHTML|outerHTML)\s*=|\binsertAdjacentHTML\s*\(/;
  assert.equal(unsafeDomRe.test(settingsJs), false, 'ui/settings-panel.js must use safe DOM APIs only');
  assert.equal(unsafeDomRe.test(appJs), false, 'ui/app.js must use safe DOM APIs only');

  assert.equal(html.includes('选中即切换'), false, 'HTML must not contain misleading 选中即切换 copy');
  assert.equal(settingsJs.includes('选中即切换'), false, 'JS must not contain misleading 选中即切换 copy');
  assert.equal(settingsJs.includes('切换并保存'), false, 'JS must not contain misleading 切换并保存 copy');
  assert.match(styleCss, /#set-sec-models\s+\.sm-effective-bar/);
  assert.match(styleCss, /#set-sec-agents\s+\.agent-item-card/);
  assert.match(styleCss, /prefers-reduced-motion:\s*reduce/);
});

test('U4 Electron E2E: onboarding flow, keyboard nav without pass-through requests, model/agent races, delete confirm, and 920-1440 layouts', { timeout: 90_000 }, async () => {
  const tempRoot = resolveTestTempRoot();
  await mkdir(tempRoot, { recursive: true });
  const baseTmp = await mkdtemp(path.join(tempRoot, 'orca-u4-setup-e2e-'));
  const userDataDir = path.join(baseTmp, 'user-data');
  const projectDir = path.join(baseTmp, 'proj');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await writeFile(path.join(projectDir, 'README.md'), '# U4 Setup E2E Fixture\n');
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
    const target = await waitForPageTarget(port);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });

    const booted = await cdp.eval(`(async () => {
      for (let i = 0; i < 200; i++) {
        if (typeof drafts !== 'undefined' && typeof settingsPanel !== 'undefined' && Boolean(projectInfo?.rootPath)) return true;
        await new Promise(r => setTimeout(r, 100));
      }
      return false;
    })()`);
    assert.equal(booted, true, 'Electron app must boot cleanly');

    // Verify Electron default sandbox
    const sandbox = await cdp.eval(`({
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
      hasDesktop: typeof window.desktop === 'object' && window.desktop !== null,
      projectRoot: projectInfo?.rootPath || '',
    })`);
    assert.equal(sandbox.hasRequire, false);
    assert.equal(sandbox.hasProcess, false);
    assert.equal(sandbox.hasDesktop, true);
    assert.equal(sandbox.projectRoot, projectDir);

    // 1. Onboarding journey from chat composer -> models -> no executable ACP -> agents -> return to models -> return to chat preserving A2 draft & caret
    const onboarding = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const raf2 = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const ta = document.getElementById('draft');
      ta.focus();
      ta.value = '保留这条聊天草稿与光标选区';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.setSelectionRange(2, 6);

      // Force unconfigured composer pill state and click it (A2 config entry)
      renderComposerModelSelect({ groups: [], activeSourceKey: '', activeModel: '' });
      await raf2();
      const pill = document.getElementById('composer-model-pill');
      pill.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      ta.blur();
      pill.focus();
      pill.click();
      await raf2();

      const landedOnModels = currentView === 'settings' && !document.getElementById('set-sec-models').classList.contains('hidden');
      // Simulate ACP with 0 executable agents
      agents = [];
      settingsPanel.displaySettings({
        provider: 'acp',
        model: '',
        baseUrl: '',
        apiMode: 'chat',
        hasKey: false,
        providerStatuses: {
          acp: { hasKey: false, source: 'none', availableCount: 0 },
          openai: { hasKey: false, source: 'none' },
          anthropic: { hasKey: false, source: 'none' },
          deepseek: { hasKey: false, source: 'none' },
          'openai-compatible': { hasKey: false, source: 'none' },
        },
      }, { forceSyncForm: true, skipCatalogRefresh: true });
      await wait(80);
      const gotoAgentsVisible = !document.getElementById('sm-goto-agents-btn').classList.contains('hidden');
      document.getElementById('sm-goto-agents-btn').click();
      await wait(80);
      const landedOnAgents = !document.getElementById('set-sec-agents').classList.contains('hidden');
      const returnModelsBtnVisible = !document.getElementById('agents-return-models-btn').classList.contains('hidden');
      document.getElementById('agents-return-models-btn').click();
      await wait(80);
      const returnedToModels = !document.getElementById('set-sec-models').classList.contains('hidden');

      // Return to chat via #sm-return-chat-btn -> must preserve A2 draft, caret & focus!
      document.getElementById('sm-return-chat-btn').click();
      await wait(80);
      await raf2();
      return {
        landedOnModels,
        gotoAgentsVisible,
        landedOnAgents,
        returnModelsBtnVisible,
        returnedToModels,
        returnedToWorkspace: currentView === 'workspace',
        draftPreserved: ta.value === '保留这条聊天草稿与光标选区',
        caretPreserved: ta.selectionStart === 2 && ta.selectionEnd === 6,
        focusRestored: document.activeElement === ta,
      };
    })()`);
    assert.equal(onboarding.landedOnModels, true);
    assert.equal(onboarding.gotoAgentsVisible, true, 'when 0 executable ACP agents, direct button to Local Agents must show');
    assert.equal(onboarding.landedOnAgents, true);
    assert.equal(onboarding.returnModelsBtnVisible, true, 'after jumping from models, return-to-models button must show');
    assert.equal(onboarding.returnedToModels, true);
    assert.equal(onboarding.returnedToWorkspace, true);
    assert.equal(onboarding.draftPreserved, true, 'chat draft must stay intact across model/agent setup');
    assert.equal(onboarding.caretPreserved, true, 'chat caret selection must restore on return');
    assert.equal(onboarding.focusRestored, true, 'chat textarea focus must restore on return');

    // 2. Deterministic behavioral tests on isolated createSettingsPanel clone (zero network / zero real keys):
    //    - keyboard nav roving tabindex without pass-through requests
    //    - empty list / failure retry / configured list
    //    - two-provider out-of-order race + baseUrl race
    //    - user manual model & unsaved form protection across background displaySettings refresh
    //    - honest save vs testModel, duplicate save prevention, recoverable failure, zero secret echo
    //    - local agents status distinction, custom form draft + focus protection on refresh, inline delete confirm
    const setupLogic = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const host = document.createElement('div');
      host.style.position = 'fixed';
      host.style.left = '-9999px';
      host.style.top = '0';
      host.style.width = '1000px';
      const clone = document.getElementById('view-settings').cloneNode(true);
      clone.classList.remove('hidden');
      clone.querySelector('#set-sec-models')?.classList.remove('hidden');
      clone.querySelector('#set-sec-agents')?.classList.remove('hidden');
      host.append(clone);
      document.body.append(host);

      const q = id => clone.querySelector('#' + id);
      const insSummary = document.createElement('div');
      const composerPill = document.createElement('div');
      const dot = document.createElement('span');
      dot.className = 'pill-dot';
      composerPill.append(dot);
      const localEl = id => {
        if (id === 'view-settings') return clone;
        if (id === 'ins-model-summary') return insSummary;
        if (id === 'composer-model-pill') return composerPill;
        return q(id);
      };

      const calls = { listModels: [], saveModel: [], testModel: 0, deleteAgent: [], runtimeMeta: 0, plugins: 0, agyStatus: 0 };
      let listMode = 'fail';
      let saveShouldFail = false;
      let lastModel = {
        provider: 'deepseek',
        model: '',
        baseUrl: '',
        apiMode: 'chat',
        hasKey: false,
        isLoopback: false,
        providerStatuses: {
          acp: { hasKey: false, source: 'none', availableCount: 0 },
          openai: { hasKey: true, source: 'keychain' },
          anthropic: { hasKey: false, source: 'none' },
          deepseek: { hasKey: true, source: 'keychain' },
          'openai-compatible': { hasKey: false, source: 'none' },
        },
      };
      let mockAgents = [
        {
          id: 'ag-exec', name: 'Exec Agent', vendor: 'Google', driverKind: 'antigravity-acp',
          nativeAcp: true, binary: '/bin/agy', args: ['acp'], profileIsolation: 'isolated',
          profileDir: 'p/exec', authStatus: 'signed_in', accountLabel: 'user@demo.test',
          supportsLogin: true, canExecute: true, protocolVersion: 1, capabilities: { loadSession: true },
        },
        {
          id: 'ag-hs', name: 'Handshake Only', vendor: 'OpenAI', driverKind: 'codex-acp',
          nativeAcp: true, binary: '/bin/codex', args: [], profileIsolation: 'default',
          authStatus: 'unknown', canExecute: false, protocolVersion: 1, capabilities: {},
        },
        {
          id: 'ag-unlog', name: 'Unlogged Agent', vendor: 'Google', driverKind: 'antigravity-acp',
          nativeAcp: true, binary: '/bin/agy', args: ['acp'], profileIsolation: 'isolated',
          profileDir: 'p/unlog', authStatus: 'signed_out', supportsLogin: true, canExecute: false, capabilities: {},
        },
        {
          id: 'ag-miss', name: 'Missing CLI Agent', vendor: 'Custom', driverKind: 'custom-acp',
          isCustom: true, nativeAcp: true, command: 'nonexistent-cli', binary: '', args: [],
          profileIsolation: 'default', canExecute: false, capabilities: {},
        },
      ];

      // Note: settings-panel queries document.querySelectorAll('.settings-nav-item') for nav;
      // test keyboard nav directly on live view-settings nav first below, and test model/agent logic on isolated panel!
      const mockDesktop = {
        listModels: async opts => {
          calls.listModels.push(opts);
          if (opts.provider === 'openai' && listMode === 'race') {
            await wait(110);
            return { ok: true, models: [{ id: 'stale-openai-model', label: 'stale-openai-model' }] };
          }
          if (opts.provider === 'deepseek' && listMode === 'race') {
            await wait(15);
            return { ok: true, models: [{ id: 'deepseek-chat', label: 'deepseek-chat' }, { id: 'deepseek-reasoner-ultra-long-preview-identifier-2026', label: 'deepseek-reasoner-ultra-long-preview-identifier-2026' }] };
          }
          if (opts.provider === 'openai-compatible' && listMode === 'url-race') {
            if (opts.baseUrl.includes('slow-old')) {
              await wait(110);
              return { ok: true, models: [{ id: 'stale-url-model', label: 'stale-url-model' }] };
            }
            await wait(15);
            return { ok: true, models: [{ id: 'fresh-url-model', label: 'fresh-url-model' }] };
          }
          if (listMode === 'fail') return { ok: false, status: 502, error: 'UPSTREAM_502' };
          if (listMode === 'empty') return { ok: true, models: [] };
          return { ok: true, models: [{ id: 'deepseek-chat', label: 'deepseek-chat' }, { id: 'deepseek-reasoner', label: 'deepseek-reasoner' }] };
        },
        saveModel: async payload => {
          calls.saveModel.push(payload);
          await wait(55);
          if (saveShouldFail) throw new Error('KEYCHAIN_LOCKED');
          lastModel = {
            ...lastModel,
            provider: payload.provider,
            model: payload.model,
            baseUrl: payload.baseUrl,
            apiMode: payload.apiMode,
            hasKey: true,
          };
          return lastModel;
        },
        testModel: async () => {
          calls.testModel += 1;
          return { ok: true, status: 200, latencyMs: 42 };
        },
        clearModelKey: async prov => {
          lastModel = { ...lastModel, hasKey: false, providerStatuses: { ...lastModel.providerStatuses, [prov]: { hasKey: false, source: 'none' } } };
          return lastModel;
        },
        deleteCustomAgent: async id => {
          calls.deleteAgent.push(id);
          mockAgents = mockAgents.filter(a => a.id !== id);
          return { ok: true };
        },
        runtimeMeta: async () => { calls.runtimeMeta += 1; return {}; },
        getAgyCliStatus: async () => { calls.agyStatus += 1; return { installed: false }; },
        readLogs: async () => [],
        getComplianceStatus: async () => ({ agents: [] }),
      };

      const sp = window.createSettingsPanel({
        el: localEl,
        desktop: mockDesktop,
        PROVIDER_HINTS: {
          acp: { label: '本地 ACP Agent', isAcp: true, modelPlaceholder: '选择本地 ACP Agent', urlPlaceholder: '', showUrl: false, requireUrl: false, showApiMode: false, defaultApiMode: 'chat' },
          openai: { label: 'OpenAI', modelPlaceholder: 'gpt-4.1', urlPlaceholder: 'https://api.openai.com/v1', showUrl: true, requireUrl: false, showApiMode: true, defaultApiMode: 'responses' },
          anthropic: { label: 'Anthropic', modelPlaceholder: 'claude-sonnet-4', urlPlaceholder: '', showUrl: false, requireUrl: false, showApiMode: false, defaultApiMode: 'chat' },
          deepseek: { label: 'DeepSeek', modelPlaceholder: 'deepseek-chat', urlPlaceholder: 'https://api.deepseek.com/v1', showUrl: true, requireUrl: false, showApiMode: false, defaultApiMode: 'chat' },
          'openai-compatible': { label: 'OpenAI Compatible API', modelPlaceholder: 'custom-model', urlPlaceholder: 'http://127.0.0.1:11434/v1', showUrl: true, requireUrl: true, showApiMode: true, defaultApiMode: 'chat' },
        },
        ACP_PRESETS: {},
        getAppSettings: () => ({ planningTimeoutSec: 120 }),
        setAppSettings: () => {},
        getLastModelSettings: () => lastModel,
        setLastModelSettings: v => { lastModel = v; },
        getAgents: () => mockAgents,
        getInstalledPlugins: () => [],
        refreshPlugins: async () => { calls.plugins += 1; },
        populateAgentModelSelectElement: () => {},
        createTomSelectForModel: () => null,
        createTomSelectForDuo: () => null,
        syncTomSelectOptions: () => {},
        syncModelTomSelect: () => {},
        cancelFadeAnimation: () => {},
        runSubtleFadeIn: () => {},
        applyAppearance: () => {},
        renderExecutionModePill: () => {},
        refreshDuoPresets: async () => {},
        refreshComposerModels: async () => {},
        displayDrafts: () => {},
        notifyPluginViewSubscribers: () => {},
        getCurrentPluginHostContext: () => ({}),
        cleanIpcError: e => String(e?.message || ''),
        switchView: () => {},
        scan: async () => { sp.renderSettingsAgents(); },
        agentAuthFlows: new Map(),
        agentAuthDraftCodes: new Map(),
        getAgyCliInstallState: () => null,
        setAgyCliInstallState: () => {},
        getAgyCliAvailability: () => null,
        setAgyCliAvailability: () => {},
      });

      try {
        // 2.0) Keyboard pass-through across all 7 nav tabs triggers ZERO IPC requests (listModels / agyStatus / plugins / runtimeMeta)
        const cloneGenNav = clone.querySelector('.settings-nav-item[data-section="general"]');
        cloneGenNav.focus();
        for (let step = 0; step < 6; step += 1) {
          document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        }
        await wait(40);
        const requestsDuringNavArrowPass = calls.listModels.length + calls.agyStatus + calls.plugins + calls.runtimeMeta;

        // Initialize with unconfigured deepseek
        sp.displaySettings(lastModel, { forceSyncForm: true, skipCatalogRefresh: true });

        // 2a) Failure -> Retry empty -> Retry configured
        listMode = 'fail';
        q('sm-refresh-models').click();
        await wait(30);
        const failHint = q('sm-models-hint').textContent;

        listMode = 'empty';
        q('sm-refresh-models').click();
        await wait(30);
        const emptyHint = q('sm-models-hint').textContent;

        listMode = 'ok';
        q('sm-refresh-models').click();
        await wait(30);
        const okOptionCount = q('sm-model-select').options.length;
        const autoSavedOnList = calls.saveModel.length;

        // 2b) Two-provider out-of-order race: slow openai -> fast deepseek
        listMode = 'race';
        q('sm-provider').value = 'openai';
        q('sm-provider').onchange();
        await wait(10);
        q('sm-provider').value = 'deepseek';
        q('sm-provider').onchange();
        await wait(140);
        const raceProviderOptions = [...q('sm-model-select').options].map(o => o.value);

        // 2c) Base URL out-of-order race + manual typed model protection
        listMode = 'url-race';
        q('sm-provider').value = 'openai-compatible';
        q('sm-provider').onchange();
        q('sm-base-url').value = 'https://slow-old.example.test/v1';
        q('sm-base-url').onchange();
        await wait(10);
        q('sm-base-url').value = 'https://fast-new.example.test/v1';
        q('sm-base-url').oninput();
        q('sm-model').focus();
        q('sm-model').value = 'my-manual-long-custom-model-2026-v9';
        q('sm-model').oninput();
        q('sm-base-url').onchange();
        await wait(140);
        const urlRaceOptions = [...q('sm-model-select').options].map(o => o.value);
        const manualModelPreservedAfterFetch = q('sm-model').value;

        // 2d) Background displaySettings refresh while dirty must NOT overwrite unsaved fields or steal focus!
        q('sm-model').focus();
        sp.displaySettings(lastModel, { skipCatalogRefresh: true });
        const manualModelPreservedAfterRefresh = q('sm-model').value;
        const baseUrlPreservedAfterRefresh = q('sm-base-url').value;
        const focusKeptOnModelInput = document.activeElement === q('sm-model');
        const dirtyBadgeBeforeSave = q('sm-dirty-badge').textContent;

        // 2e) Selecting dropdown option must NOT silently save; clicking test while dirty must NOT save or test!
        const savesBeforeSelect = calls.saveModel.length;
        q('sm-model-select').value = 'fresh-url-model';
        q('sm-model-select').onchange();
        const savesAfterSelect = calls.saveModel.length;
        q('sm-test').click();
        await wait(20);
        const testsWhileDirty = calls.testModel;
        const statusWhileDirtyTest = q('sm-status').textContent;

        // 2f) Recoverable save failure preserves form; concurrent double-save fires ONLY ONCE!
        saveShouldFail = true;
        q('settings-model-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await wait(80);
        const modelPreservedAfterSaveFail = q('sm-model').value;
        const statusAfterSaveFail = q('sm-status').textContent;

        saveShouldFail = false;
        const savesBeforeDouble = calls.saveModel.length;
        q('settings-model-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        q('settings-model-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await wait(90);
        const savesFromDoubleSubmit = calls.saveModel.length - savesBeforeDouble;
        const dirtyBadgeAfterSave = q('sm-dirty-badge').textContent;
        const effectiveAfterSave = q('sm-effective-summary').textContent;

        // Now testModel runs cleanly on saved config!
        q('sm-test').click();
        await wait(30);
        const testsAfterSave = calls.testModel;
        const statusAfterTest = q('sm-status').textContent;

        // 2g) Local Agents: distinct statuses, custom form draft + focus protection on refresh, inline delete confirm
        sp.renderSettingsAgents();
        const cardsText = [...q('settings-agents-list').querySelectorAll('.agent-item-card')].map(c => ({
          id: c.dataset.agentId,
          pills: [...c.querySelectorAll('.agent-status-pills .pill')].map(p => p.textContent),
        }));

        // Open custom command form, type draft, focus #ca-cmd, trigger renderSettingsAgents refresh
        q('set-toggle-custom-acp').click();
        q('ca-id').value = 'custom-draft-id';
        q('ca-name').value = 'Custom Draft Agent';
        q('ca-cmd').value = '/usr/local/bin/my-acp';
        q('ca-cmd').focus();
        sp.renderSettingsAgents();
        const customDraftKept = q('ca-id').value === 'custom-draft-id' && q('ca-cmd').value === '/usr/local/bin/my-acp';
        const customFocusKept = document.activeElement === q('ca-cmd');

        // Inline delete confirm: 1st click asks confirm (0 deletes), Cancel aborts (0 deletes), Confirm deletes (1 delete)
        q('settings-agents-list').querySelector('button[data-request-delete-agent="ag-miss"]').click();
        const deleteCountAfterFirstClick = calls.deleteAgent.length;
        const hasConfirmBtn = Boolean(q('settings-agents-list').querySelector('button[data-confirm-delete-agent="ag-miss"]'));
        q('settings-agents-list').querySelector('button[data-cancel-delete-agent="ag-miss"]').click();
        const deleteCountAfterCancel = calls.deleteAgent.length;
        q('settings-agents-list').querySelector('button[data-request-delete-agent="ag-miss"]').click();
        q('settings-agents-list').querySelector('button[data-confirm-delete-agent="ag-miss"]').click();
        await wait(40);
        const deleteCountAfterConfirm = calls.deleteAgent.length;

        return {
          requestsDuringNavArrowPass,
          failHint,
          emptyHint,
          okOptionCount,
          autoSavedOnList,
          raceProviderOptions,
          urlRaceOptions,
          manualModelPreservedAfterFetch,
          manualModelPreservedAfterRefresh,
          baseUrlPreservedAfterRefresh,
          focusKeptOnModelInput,
          dirtyBadgeBeforeSave,
          savesOnSelectDelta: savesAfterSelect - savesBeforeSelect,
          testsWhileDirty,
          statusWhileDirtyTest,
          modelPreservedAfterSaveFail,
          statusAfterSaveFail,
          savesFromDoubleSubmit,
          dirtyBadgeAfterSave,
          effectiveAfterSave,
          testsAfterSave,
          statusAfterTest,
          cardsText,
          customDraftKept,
          customFocusKept,
          deleteCountAfterFirstClick,
          hasConfirmBtn,
          deleteCountAfterCancel,
          deleteCountAfterConfirm,
        };
      } finally {
        host.remove();
      }
    })()`);

    assert.equal(setupLogic.requestsDuringNavArrowPass, 0, 'arrowing past models/agents/security/plugins must trigger ZERO IPC requests');
    assert.ok(setupLogic.failHint.includes('拉取失败') && setupLogic.failHint.includes('重试'));
    assert.ok(setupLogic.emptyHint.includes('未返回模型条目'));
    assert.ok(setupLogic.okOptionCount >= 3);
    assert.equal(setupLogic.autoSavedOnList, 0, 'listing models must never auto-save silently');
    assert.ok(setupLogic.raceProviderOptions.includes('deepseek-chat') && !setupLogic.raceProviderOptions.includes('stale-openai-model'), 'stale provider response must not overwrite active provider');
    assert.ok(setupLogic.urlRaceOptions.includes('fresh-url-model') && !setupLogic.urlRaceOptions.includes('stale-url-model'), 'stale baseUrl response must not overwrite new baseUrl');
    assert.equal(setupLogic.manualModelPreservedAfterFetch, 'my-manual-long-custom-model-2026-v9', 'manual model input must survive async listModels');
    assert.equal(setupLogic.manualModelPreservedAfterRefresh, 'my-manual-long-custom-model-2026-v9', 'unsaved manual model must survive background displaySettings');
    assert.equal(setupLogic.baseUrlPreservedAfterRefresh, 'https://fast-new.example.test/v1', 'unsaved baseUrl must survive background displaySettings');
    assert.equal(setupLogic.focusKeptOnModelInput, true, 'background refresh must not steal focus');
    assert.equal(setupLogic.dirtyBadgeBeforeSave, '未保存更改');
    assert.equal(setupLogic.savesOnSelectDelta, 0, 'selecting model option must not silently save');
    assert.equal(setupLogic.testsWhileDirty, 0, 'testing while form has unsaved edits must not silently test stale config');
    assert.ok(setupLogic.statusWhileDirtyTest.includes('未保存'));
    assert.equal(setupLogic.modelPreservedAfterSaveFail, 'fresh-url-model', 'save failure must preserve form input for retry');
    assert.ok(setupLogic.statusAfterSaveFail.includes('保存失败'));
    assert.equal(setupLogic.savesFromDoubleSubmit, 1, 'concurrent duplicate submits must send saveModel only once');
    assert.equal(setupLogic.dirtyBadgeAfterSave, '已生效');
    assert.ok(setupLogic.effectiveAfterSave.includes('fresh-url-model'));
    assert.equal(setupLogic.testsAfterSave, 1);
    assert.ok(setupLogic.statusAfterTest.includes('连接成功'));
    assert.equal(setupLogic.customDraftKept, true, 'custom ACP form draft must survive status refresh');
    assert.equal(setupLogic.customFocusKept, true, 'custom ACP form focus must survive status refresh');
    assert.equal(setupLogic.deleteCountAfterFirstClick, 0, 'first remove click must only ask inline confirmation');
    assert.equal(setupLogic.hasConfirmBtn, true);
    assert.equal(setupLogic.deleteCountAfterCancel, 0, 'cancel delete must not remove agent');
    assert.equal(setupLogic.deleteCountAfterConfirm, 1, 'confirm delete must remove agent once');

    const pillMap = Object.fromEntries(setupLogic.cardsText.map(c => [c.id, c.pills]));
    assert.ok(pillMap['ag-exec'].includes('可执行') && pillMap['ag-exec'].some(p => p.includes('已登录')));
    assert.ok(pillMap['ag-hs'].includes('仅握手'));
    assert.ok(pillMap['ag-unlog'].includes('未登录'));
    assert.ok(pillMap['ag-miss'].includes('缺失 CLI'));

    // 2.5. Isolated mock regression for save/key/clear/test races, edit-version protection, replaceKey & env-key honesty
    const raceLogic = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:0;top:0;width:1040px;height:760px;opacity:0.01;pointer-events:none;z-index:-1;';
      const viewClone = document.getElementById('view-settings').cloneNode(true);
      viewClone.classList.remove('hidden');
      const modelsSec = viewClone.querySelector('#set-sec-models');
      if (modelsSec) modelsSec.classList.remove('hidden');
      host.append(viewClone);
      const insModel = document.createElement('div');
      insModel.id = 'ins-model-summary';
      host.append(insModel);
      document.body.append(host);

      const q = id => host.querySelector('#' + id);
      let saveDelayMs = 55;
      let saveError = null;
      let clearDelayMs = 60;
      let clearKeepsEnvFor = new Set();
      let testDelayMs = 80;
      let testShouldThrow = false;
      const calls = { saveModel: [], clearModelKey: [], testModel: 0, listModels: [] };

      let backendState = {
        provider: 'deepseek',
        model: 'deepseek-chat',
        baseUrl: '',
        apiMode: 'chat',
        keys: { deepseek: 'keychain', openai: 'keychain', anthropic: 'keychain' },
        envVars: { anthropic: 'ANTHROPIC_API_KEY' },
      };

      const buildDescribe = () => {
        const providerStatuses = {};
        const envMap = {
          openai: 'OPENAI_API_KEY',
          anthropic: 'ANTHROPIC_API_KEY',
          deepseek: 'DEEPSEEK_API_KEY',
          'openai-compatible': 'OPENAI_COMPATIBLE_API_KEY',
        };
        providerStatuses.acp = { label: '本地 ACP Agent', hasKey: false, source: 'none', availableCount: 0, envVar: '' };
        for (const id of ['openai', 'anthropic', 'deepseek', 'openai-compatible']) {
          const k = backendState.keys[id];
          const hasStored = k === 'keychain';
          const hasEnv = k === 'env' || Boolean(backendState.envVars[id]);
          providerStatuses[id] = {
            label: id,
            hasKey: hasStored || hasEnv,
            source: hasStored ? 'keychain' : hasEnv ? 'env' : 'none',
            envVar: envMap[id] || '',
          };
        }
        const activeInfo = providerStatuses[backendState.provider] || { hasKey: false, source: 'none' };
        return {
          provider: backendState.provider,
          model: backendState.model,
          baseUrl: backendState.baseUrl,
          apiMode: backendState.apiMode,
          hasKey: Boolean(activeInfo.hasKey),
          isLoopback: /^https?:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\])/i.test(backendState.baseUrl || ''),
          providerStatuses,
        };
      };

      let lastModel = buildDescribe();
      const mockDesktop = {
        listModels: async opts => {
          calls.listModels.push(opts);
          await wait(10);
          return { ok: true, models: [{ id: opts.provider + '-m1', label: opts.provider + '-m1' }] };
        },
        saveModel: async payload => {
          calls.saveModel.push({ ...payload });
          await wait(saveDelayMs);
          if (saveError) throw new Error(saveError);
          backendState.provider = payload.provider;
          backendState.model = payload.model;
          backendState.baseUrl = payload.baseUrl || '';
          backendState.apiMode = payload.apiMode || 'chat';
          if (payload.replaceKey) {
            backendState.keys[payload.provider] = 'keychain';
          }
          lastModel = buildDescribe();
          return lastModel;
        },
        clearModelKey: async provider => {
          calls.clearModelKey.push(provider);
          await wait(clearDelayMs);
          if (clearKeepsEnvFor.has(provider)) {
            backendState.keys[provider] = 'env';
          } else {
            delete backendState.keys[provider];
            delete backendState.envVars[provider];
          }
          lastModel = buildDescribe();
          return lastModel;
        },
        testModel: async () => {
          calls.testModel += 1;
          await wait(testDelayMs);
          if (testShouldThrow) throw new Error('NETWORK_TIMEOUT_MOCK');
          return { ok: true, status: 200, latencyMs: testDelayMs };
        },
        listAgents: async () => [],
      };

      const sp = window.createSettingsPanel({
        el: q,
        desktop: mockDesktop,
        PROVIDER_HINTS: {
          acp: { label: '本地 ACP Agent', isAcp: true, modelPlaceholder: '选择本地 ACP Agent', urlPlaceholder: '', showUrl: false, requireUrl: false, showApiMode: false, defaultApiMode: 'chat' },
          openai: { label: 'OpenAI', modelPlaceholder: 'gpt-4.1', urlPlaceholder: 'https://api.openai.com/v1', showUrl: true, requireUrl: false, showApiMode: true, defaultApiMode: 'responses' },
          anthropic: { label: 'Anthropic', modelPlaceholder: 'claude-sonnet-4', urlPlaceholder: '', showUrl: false, requireUrl: false, showApiMode: false, defaultApiMode: 'chat' },
          deepseek: { label: 'DeepSeek', modelPlaceholder: 'deepseek-chat', urlPlaceholder: 'https://api.deepseek.com/v1', showUrl: true, requireUrl: false, showApiMode: false, defaultApiMode: 'chat' },
          'openai-compatible': { label: 'OpenAI Compatible API', modelPlaceholder: 'custom-model', urlPlaceholder: 'http://127.0.0.1:11434/v1', showUrl: true, requireUrl: true, showApiMode: true, defaultApiMode: 'chat' },
        },
        ACP_PRESETS: {},
        getAppSettings: () => ({ planningTimeoutSec: 120 }),
        setAppSettings: () => {},
        getLastModelSettings: () => lastModel,
        setLastModelSettings: v => { lastModel = v; },
        getAgents: () => [],
        getInstalledPlugins: () => [],
        refreshPlugins: async () => {},
        populateAgentModelSelectElement: () => {},
        createTomSelectForModel: () => null,
        createTomSelectForDuo: () => null,
        syncTomSelectOptions: () => {},
        syncModelTomSelect: () => {},
        cancelFadeAnimation: () => {},
        runSubtleFadeIn: () => {},
        applyAppearance: () => {},
        renderExecutionModePill: () => {},
        refreshDuoPresets: async () => {},
        refreshComposerModels: async () => {},
        displayDrafts: () => {},
        notifyPluginViewSubscribers: () => {},
        getCurrentPluginHostContext: () => ({}),
        cleanIpcError: e => String(e?.message || ''),
        switchView: () => {},
        scan: async () => {},
        agentAuthFlows: new Map(),
        agentAuthDraftCodes: new Map(),
        getAgyCliInstallState: () => null,
        setAgyCliInstallState: () => {},
        getAgyCliAvailability: () => null,
        setAgyCliAvailability: () => {},
      });

      try {
        sp.displaySettings(lastModel, { forceSyncForm: true, skipCatalogRefresh: true });

        // R1) Exact save-probe repro: 55ms save of 'first-saving' while typing 'second-typing'
        q('sm-model').value = 'first-saving';
        q('sm-model').dispatchEvent(new Event('input', { bubbles: true }));
        q('settings-model-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        q('sm-model').focus();
        q('sm-model').value = 'second-typing';
        q('sm-model').dispatchEvent(new Event('input', { bubbles: true }));
        await wait(140);
        const r1 = {
          field: q('sm-model').value,
          savedModel: lastModel.model,
          summary: q('sm-effective-summary').textContent,
          badge: q('sm-dirty-badge').textContent,
          focusKept: document.activeElement === q('sm-model'),
        };

        // R2) Delayed save failure/cancel after switching provider must NOT overwrite new provider status
        saveDelayMs = 65;
        saveError = 'KEY_ENTRY_CANCELLED';
        q('sm-provider').value = 'deepseek';
        q('sm-provider').dispatchEvent(new Event('change', { bubbles: true }));
        q('sm-model').value = 'third-cancel';
        q('sm-model').dispatchEvent(new Event('input', { bubbles: true }));
        q('sm-enter-key').click();
        await wait(10);
        q('sm-provider').value = 'openai';
        q('sm-provider').dispatchEvent(new Event('change', { bubbles: true }));
        q('sm-model').value = 'gpt-4.1-new-provider';
        q('sm-model').dispatchEvent(new Event('input', { bubbles: true }));
        const r2StatusBeforeSettle = q('sm-status').textContent;
        await wait(120);
        const r2 = {
          provider: q('sm-provider').value,
          field: q('sm-model').value,
          statusBefore: r2StatusBeforeSettle,
          statusAfter: q('sm-status').textContent,
        };

        // R3) Save-in-flight success while switching provider preserves new provider + edits, summary shows real saved value
        saveError = null;
        q('sm-provider').value = 'deepseek';
        q('sm-provider').dispatchEvent(new Event('change', { bubbles: true }));
        q('sm-model').value = 'fourth-saving';
        q('sm-model').dispatchEvent(new Event('input', { bubbles: true }));
        q('settings-model-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await wait(10);
        q('sm-provider').value = 'openai';
        q('sm-provider').dispatchEvent(new Event('change', { bubbles: true }));
        q('sm-model').value = 'gpt-4.1-stay';
        q('sm-model').dispatchEvent(new Event('input', { bubbles: true }));
        await wait(120);
        const r3 = {
          provider: q('sm-provider').value,
          field: q('sm-model').value,
          summary: q('sm-effective-summary').textContent,
          badge: q('sm-dirty-badge').textContent,
        };

        // R4) replaceKey disclosure + empty model must NEVER say 已生效 + concurrent edit during replaceKey preserved
        const enterKeyTitle = q('sm-enter-key').title;
        delete backendState.keys.openai;
        lastModel = buildDescribe();
        sp.displaySettings(lastModel, { forceSyncForm: true, skipCatalogRefresh: true });
        q('sm-provider').value = 'openai';
        q('sm-provider').dispatchEvent(new Event('change', { bubbles: true }));
        q('sm-model').value = '';
        q('sm-model').dispatchEvent(new Event('input', { bubbles: true }));
        const nextStepBeforeKey = q('sm-next-step-text').textContent;
        saveDelayMs = 45;
        q('sm-enter-key').click();
        await wait(110);
        const r4Empty = {
          enterKeyTitle,
          nextStepBeforeKey,
          badge: q('sm-dirty-badge').textContent,
          summary: q('sm-effective-summary').textContent,
          status: q('sm-status').textContent,
          toast: q('settings-toast').textContent,
        };

        // Concurrent typing during replaceKey
        saveDelayMs = 60;
        q('sm-enter-key').click();
        await wait(10);
        q('sm-model').value = 'gpt-4o-typed-during-key';
        q('sm-model').dispatchEvent(new Event('input', { bubbles: true }));
        await wait(120);
        const r4Concurrent = {
          field: q('sm-model').value,
          badge: q('sm-dirty-badge').textContent,
          summary: q('sm-effective-summary').textContent,
        };

        // Saving non-empty model without key (non-loopback) must NOT claim 已生效
        delete backendState.keys.openai;
        lastModel = buildDescribe();
        sp.displaySettings(lastModel, { forceSyncForm: true, skipCatalogRefresh: true });
        q('sm-provider').value = 'openai';
        q('sm-provider').dispatchEvent(new Event('change', { bubbles: true }));
        q('sm-model').value = 'gpt-4o-no-key';
        q('sm-model').dispatchEvent(new Event('input', { bubbles: true }));
        saveDelayMs = 30;
        q('settings-model-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await wait(80);
        const r4NoKey = {
          badge: q('sm-dirty-badge').textContent,
          summary: q('sm-effective-summary').textContent,
          toast: q('settings-toast').textContent,
        };

        // R5) clearModelKey preserves unsaved edits, shows explicit target, prevents save/clear collision
        backendState.provider = 'deepseek';
        backendState.model = 'deepseek-chat';
        backendState.keys = { deepseek: 'keychain', openai: 'keychain', anthropic: 'keychain' };
        backendState.envVars = { anthropic: 'ANTHROPIC_API_KEY' };
        lastModel = buildDescribe();
        sp.displaySettings(lastModel, { forceSyncForm: true, skipCatalogRefresh: true });
        q('sm-provider').value = 'openai';
        q('sm-provider').dispatchEvent(new Event('change', { bubbles: true }));
        q('sm-model').value = 'unsaved-draft-keep-me';
        q('sm-model').dispatchEvent(new Event('input', { bubbles: true }));
        const clearBtnLabel = q('sm-clear-key').textContent;
        const clearCallsBefore = calls.clearModelKey.length;
        const saveCallsBeforeClear = calls.saveModel.length;
        clearDelayMs = 60;
        q('sm-clear-key').click();
        q('sm-clear-key').click();
        q('settings-model-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await wait(120);
        const r5Clear = {
          clearBtnLabel,
          clearCallsDelta: calls.clearModelKey.length - clearCallsBefore,
          saveCallsDuringClear: calls.saveModel.length - saveCallsBeforeClear,
          clearedTarget: calls.clearModelKey[calls.clearModelKey.length - 1],
          providerPreserved: q('sm-provider').value,
          fieldPreserved: q('sm-model').value,
          badge: q('sm-dirty-badge').textContent,
          summary: q('sm-effective-summary').textContent,
        };

        // R6) Env-var key honesty: (a) env-only disables/hides clear; (b) keychain+env fallback truthfully reports env still active
        backendState.keys.openai = 'env';
        backendState.envVars.openai = 'OPENAI_API_KEY';
        lastModel = buildDescribe();
        sp.displaySettings(lastModel, { forceSyncForm: true, skipCatalogRefresh: true });
        q('sm-provider').value = 'openai';
        q('sm-provider').dispatchEvent(new Event('change', { bubbles: true }));
        const r6EnvOnly = {
          clearHidden: q('sm-clear-key').classList.contains('hidden'),
          clearDisabled: q('sm-clear-key').disabled,
          clearTitle: q('sm-clear-key').title,
        };

        // Keychain + env fallback on anthropic
        clearKeepsEnvFor = new Set(['anthropic']);
        q('sm-provider').value = 'anthropic';
        q('sm-provider').dispatchEvent(new Event('change', { bubbles: true }));
        clearDelayMs = 30;
        q('sm-clear-key').click();
        await wait(90);
        const r6EnvFallback = {
          status: q('sm-status').textContent,
          toast: q('settings-toast').textContent,
          clearHiddenAfter: q('sm-clear-key').classList.contains('hidden'),
        };

        // R7) Delayed testModel response (success & error) ignored after provider/model edit
        backendState.provider = 'deepseek';
        backendState.model = 'deepseek-chat';
        backendState.keys = { deepseek: 'keychain', openai: 'keychain' };
        backendState.envVars = {};
        lastModel = buildDescribe();
        sp.displaySettings(lastModel, { forceSyncForm: true, skipCatalogRefresh: true });
        testDelayMs = 80;
        testShouldThrow = false;
        q('sm-test').click();
        await wait(15);
        q('sm-provider').value = 'openai';
        q('sm-provider').dispatchEvent(new Event('change', { bubbles: true }));
        const statusAfterSwitchDuringTest = q('sm-status').textContent;
        await wait(120);
        const r7SuccessRace = {
          statusBefore: statusAfterSwitchDuringTest,
          statusAfter: q('sm-status').textContent,
          testBtnDisabledAfter: q('sm-test').disabled,
        };

        // Delayed testModel error ignored after model edit
        sp.displaySettings(lastModel, { forceSyncForm: true, skipCatalogRefresh: true });
        testDelayMs = 80;
        testShouldThrow = true;
        q('sm-test').click();
        await wait(15);
        q('sm-model').value = 'edited-while-testing';
        q('sm-model').dispatchEvent(new Event('input', { bubbles: true }));
        q('sm-status').textContent = '用户已修改模型';
        await wait(120);
        const r7ErrorRace = {
          statusAfter: q('sm-status').textContent,
          field: q('sm-model').value,
        };

        // R8) Save failure -> retry succeeds cleanly and becomes 已生效
        saveError = 'KEYCHAIN_TEMP_ERROR';
        saveDelayMs = 30;
        q('settings-model-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await wait(80);
        const r8FailStatus = q('sm-status').textContent;
        const r8FailField = q('sm-model').value;
        saveError = null;
        q('settings-model-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await wait(80);
        const r8Retry = {
          failStatus: r8FailStatus,
          failField: r8FailField,
          badgeAfterRetry: q('sm-dirty-badge').textContent,
          summaryAfterRetry: q('sm-effective-summary').textContent,
          toastAfterRetry: q('settings-toast').textContent,
        };

        return { r1, r2, r3, r4Empty, r4Concurrent, r4NoKey, r5Clear, r6EnvOnly, r6EnvFallback, r7SuccessRace, r7ErrorRace, r8Retry };
      } finally {
        host.remove();
      }
    })()`);

    assert.equal(raceLogic.r1.field, 'second-typing', 'in-flight save must not clobber newer typing');
    assert.equal(raceLogic.r1.savedModel, 'first-saving', 'backend saved snapshot must be first-saving');
    assert.ok(raceLogic.r1.summary.includes('first-saving') && !raceLogic.r1.summary.includes('second-typing'), 'effective summary must reflect real saved value only');
    assert.equal(raceLogic.r1.badge, '未保存更改', 'badge must remain dirty when newer edit exists');
    assert.equal(raceLogic.r1.focusKept, true, 'in-flight save must keep focus on sm-model');

    assert.equal(raceLogic.r2.provider, 'openai', 'delayed save cancel must preserve switched provider');
    assert.equal(raceLogic.r2.field, 'gpt-4.1-new-provider', 'delayed save cancel must preserve new model edit');
    assert.equal(raceLogic.r2.statusAfter, raceLogic.r2.statusBefore, 'delayed cancel/failure must not overwrite newer provider status');

    assert.equal(raceLogic.r3.provider, 'openai', 'delayed save success must preserve switched provider');
    assert.equal(raceLogic.r3.field, 'gpt-4.1-stay', 'delayed save success must preserve switched model input');
    assert.ok(raceLogic.r3.summary.includes('fourth-saving'), 'effective summary must show real saved model');
    assert.equal(raceLogic.r3.badge, '未保存更改', 'badge must show dirty after switched provider');

    assert.ok(raceLogic.r4Empty.enterKeyTitle.includes('提供方') && raceLogic.r4Empty.enterKeyTitle.includes('Base URL'), 'enter-key tooltip must disclose form persistence');
    assert.ok(raceLogic.r4Empty.nextStepBeforeKey.includes('提供方') && raceLogic.r4Empty.nextStepBeforeKey.includes('Base URL'), 'next-step hint must disclose replaceKey saves form fields');
    assert.equal(raceLogic.r4Empty.badge, '未就绪', 'empty model after replaceKey must not show 已生效');
    assert.ok(raceLogic.r4Empty.summary.includes('未就绪'), 'summary with empty model must indicate 未就绪');
    assert.ok(!raceLogic.r4Empty.toast.includes('生效'), 'toast for empty model replaceKey must not claim 生效');
    assert.equal(raceLogic.r4Concurrent.field, 'gpt-4o-typed-during-key', 'concurrent edit during replaceKey must be preserved');
    assert.equal(raceLogic.r4Concurrent.badge, '未保存更改');
    assert.ok(raceLogic.r4Concurrent.summary.includes('未就绪'));
    assert.equal(raceLogic.r4NoKey.badge, '未就绪', 'saved config without key must not show 已生效');
    assert.ok(!raceLogic.r4NoKey.toast.includes('生效'), 'saving without key must not toast 生效');

    assert.ok(raceLogic.r5Clear.clearBtnLabel.includes('OpenAI'), 'clear button must clearly identify target provider');
    assert.equal(raceLogic.r5Clear.clearCallsDelta, 1, 'duplicate clear clicks must deduplicate');
    assert.equal(raceLogic.r5Clear.saveCallsDuringClear, 0, 'save must not collide with in-flight clearModelKey');
    assert.equal(raceLogic.r5Clear.clearedTarget, 'openai');
    assert.equal(raceLogic.r5Clear.providerPreserved, 'openai', 'clearModelKey must not reset form provider');
    assert.equal(raceLogic.r5Clear.fieldPreserved, 'unsaved-draft-keep-me', 'clearModelKey must not wipe unsaved form edits');
    assert.equal(raceLogic.r5Clear.badge, '未保存更改');

    assert.equal(raceLogic.r6EnvOnly.clearHidden, true, 'env-only key must hide clear button');
    assert.equal(raceLogic.r6EnvOnly.clearDisabled, true, 'env-only key must disable clear button');
    assert.ok(raceLogic.r6EnvOnly.clearTitle.includes('环境变量'), 'env-only tooltip must explain env var source');
    assert.ok(raceLogic.r6EnvFallback.status.includes('环境变量') && raceLogic.r6EnvFallback.status.includes('未删除'), 'clearing keychain with env fallback must report env var still active');
    assert.ok(raceLogic.r6EnvFallback.toast.includes('环境变量'), 'toast must reflect env var remains active');
    assert.equal(raceLogic.r6EnvFallback.clearHiddenAfter, true, 'after keychain cleared leaving env fallback, clear button must hide');

    assert.equal(raceLogic.r7SuccessRace.statusAfter, raceLogic.r7SuccessRace.statusBefore, 'stale testModel success must not overwrite newer provider status');
    assert.equal(raceLogic.r7SuccessRace.testBtnDisabledAfter, false, 'test button must not stay stuck disabled after edit');
    assert.equal(raceLogic.r7ErrorRace.statusAfter, '用户已修改模型', 'stale testModel error must not overwrite newer edit status');
    assert.equal(raceLogic.r7ErrorRace.field, 'edited-while-testing');

    assert.ok(raceLogic.r8Retry.failStatus.includes('保存失败'));
    assert.equal(raceLogic.r8Retry.failField, 'edited-while-testing');
    assert.equal(raceLogic.r8Retry.badgeAfterRetry, '已生效');
    assert.ok(raceLogic.r8Retry.summaryAfterRetry.includes('edited-while-testing'));
    assert.ok(raceLogic.r8Retry.toastAfterRetry.includes('已保存并生效'));

    // 3. Settings nav keyboard roving tabindex: arrows/Home/End move focus ONLY, Enter/Space activates (no pass-through switches)
    const navKb = await cdp.eval(`(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      switchView('settings', 'general');
      await wait(60);
      const genBtn = document.querySelector('.settings-nav-item[data-section="general"]');
      genBtn.focus();
      const sendKey = key => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      sendKey('ArrowDown'); // models (focus only)
      const f1 = document.activeElement?.dataset?.section;
      sendKey('ArrowDown'); // orchestration
      const f2 = document.activeElement?.dataset?.section;
      sendKey('End'); // plugins
      const fEnd = document.activeElement?.dataset?.section;
      sendKey('Home'); // general
      const fHome = document.activeElement?.dataset?.section;
      sendKey('ArrowDown'); // models
      const activeBeforeEnter = document.querySelector('.settings-nav-item.active')?.dataset?.section;
      const modelsHiddenBeforeEnter = document.getElementById('set-sec-models').classList.contains('hidden');
      sendKey('Enter');
      await wait(60);
      const activeAfterEnter = document.querySelector('.settings-nav-item.active')?.dataset?.section;
      sendKey('ArrowUp'); // general (focus only)
      sendKey(' ');
      await wait(60);
      const activeAfterSpace = document.querySelector('.settings-nav-item.active')?.dataset?.section;
      return { f1, f2, fEnd, fHome, activeBeforeEnter, modelsHiddenBeforeEnter, activeAfterEnter, activeAfterSpace };
    })()`);
    assert.equal(navKb.f1, 'models');
    assert.equal(navKb.f2, 'orchestration');
    assert.equal(navKb.fEnd, 'plugins');
    assert.equal(navKb.fHome, 'general');
    assert.equal(navKb.activeBeforeEnter, 'general', 'arrowing past models/agents/plugins must not activate or trigger requests');
    assert.equal(navKb.modelsHiddenBeforeEnter, true);
    assert.equal(navKb.activeAfterEnter, 'models', 'Enter must activate focused nav item');
    assert.equal(navKb.activeAfterSpace, 'general', 'Space must activate focused nav item');

    // 4. Responsive layout check across 920, 1100, 1280, 1440 x light & dark + optional SAVE_U4_SCREENSHOTS (setup- prefix)
    await cdp.eval(`(async () => {
      switchView('settings', 'models');
      settingsPanel.displaySettings({
        provider: 'deepseek',
        model: 'deepseek-reasoner-2026-enterprise-long-preview-identifier-v3.5',
        baseUrl: '',
        apiMode: 'chat',
        hasKey: false,
        providerStatuses: {
          acp: { hasKey: false, source: 'none', availableCount: 0 },
          openai: { hasKey: false, source: 'none' },
          anthropic: { hasKey: false, source: 'none' },
          deepseek: { hasKey: false, source: 'none' },
          'openai-compatible': { hasKey: false, source: 'none' },
        },
      }, { forceSyncForm: true, skipCatalogRefresh: true });
      agents = [
        {
          id: 'agy-work', name: 'Antigravity · 工作号', vendor: 'Google', driverKind: 'antigravity-acp',
          nativeAcp: true, binary: '/usr/local/bin/agy', args: ['acp'], profileIsolation: 'isolated',
          profileDir: 'profiles/agy-work', authStatus: 'signed_in', accountLabel: 'dev@example.test',
          supportsLogin: true, canExecute: true, protocolVersion: 1,
          selectedModel: 'gemini-3-pro-long-preview-edition', availableModels: ['gemini-3-pro-long-preview-edition'],
          capabilities: { loadSession: true },
        },
        {
          id: 'codex-hs', name: 'Codex · 仅握手', vendor: 'OpenAI', driverKind: 'codex-acp',
          nativeAcp: true, binary: '/usr/local/bin/codex-acp', args: [], profileIsolation: 'default',
          canExecute: false, protocolVersion: 1, capabilities: {},
        },
        {
          id: 'agy-out', name: 'Antigravity · 未登录', vendor: 'Google', driverKind: 'antigravity-acp',
          nativeAcp: true, binary: '/usr/local/bin/agy', args: ['acp'], profileIsolation: 'isolated',
          authStatus: 'signed_out', supportsLogin: true, canExecute: false, capabilities: {},
        },
        {
          id: 'custom-missing', name: 'Custom CLI', vendor: 'Custom', driverKind: 'custom-acp',
          isCustom: true, nativeAcp: true, command: 'missing-cli', binary: '', args: [],
          profileIsolation: 'default', canExecute: false, capabilities: {},
        },
      ];
    })()`);

    const scenes = [
      ['setup-verify-920-models-light', 920, 'models', 'light'],
      ['setup-verify-920-models-dark', 920, 'models', 'dark'],
      ['setup-verify-1100-models-light', 1100, 'models', 'light'],
      ['setup-verify-1280-models-dark', 1280, 'models', 'dark'],
      ['setup-verify-1440-models-light', 1440, 'models', 'light'],
      ['setup-verify-920-agents-light', 920, 'agents', 'light'],
      ['setup-verify-1280-agents-dark', 1280, 'agents', 'dark'],
      ['setup-verify-1440-agents-light', 1440, 'agents', 'light'],
    ];
    for (const [name, w, sec, theme] of scenes) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: 820, deviceScaleFactor: 2, mobile: false });
      const m = await cdp.eval(`(async () => {
        document.documentElement.dataset.theme = '${theme}';
        switchSettingsSection('${sec}');
        if ('${sec}' === 'agents') settingsPanel.renderSettingsAgents();
        await new Promise(r => setTimeout(r, 150));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const content = document.querySelector('.settings-content');
        const rail = document.querySelector('.settings-rail');
        const secEl = document.getElementById('set-sec-${sec}');
        const cRect = content.getBoundingClientRect();
        const rRect = rail.getBoundingClientRect();
        const clippedNav = [...document.querySelectorAll('.settings-nav-item')].filter(n => n.getBoundingClientRect().right > rRect.right + 1).length;
        const clippedControls = [...secEl.querySelectorAll('input, select, button')]
          .filter(el => !el.closest('.hidden') && el.offsetParent !== null)
          .filter(el => el.getBoundingClientRect().right > cRect.right + 1).length;
        return {
          contentOverflowPx: Math.max(0, Math.round(content.scrollWidth - content.clientWidth)),
          secOverflowPx: Math.max(0, Math.round(secEl.scrollWidth - secEl.clientWidth)),
          clippedNav,
          clippedControls,
        };
      })()`);
      assert.equal(m.contentOverflowPx, 0, `${name} content must not overflow horizontally`);
      assert.equal(m.secOverflowPx, 0, `${name} section must not overflow horizontally`);
      assert.equal(m.clippedNav, 0, `${name} nav items must not clip`);
      assert.equal(m.clippedControls, 0, `${name} controls must not clip`);
      if (screenshotDir) {
        await cdp.screenshot(path.join(screenshotDir, `${name}.png`));
      }
    }
  } finally {
    await stopElectronChild(child, cdp);
    await removeTempDir(baseTmp);
  }
});
