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

test('Static contract: U4 team/roles/security IDs, fine-line SVG, CSP, safe DOM, scoped CSS, and runtime policy defaults', async () => {
  const [html, rolesJs, settingsJs, css, appSettingsJs, permPolicyJs, orchestratorJs] = await Promise.all([
    readFile(path.join(repoRoot, 'ui/index.html'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/roles-panel.js'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/settings-panel.js'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/style.css'), 'utf8'),
    readFile(path.join(repoRoot, 'runtime/app-settings.mjs'), 'utf8'),
    readFile(path.join(repoRoot, 'runtime/permission-policy.mjs'), 'utf8'),
    readFile(path.join(repoRoot, 'runtime/orchestrator.mjs'), 'utf8'),
  ]);

  assert.match(html, /script-src 'self'(?: sa-plugin:)?; style-src 'self'(?: sa-plugin:)?; connect-src 'none'/);

  // Preserve every existing ID in #view-roles, #view-team, #set-sec-security
  for (const id of [
    'view-roles', 'roles-status', 'roles-import', 'roles-export', 'roles-new', 'roles-back', 'roles-summary-bar', 'roles-grid',
    'view-team', 'rescan-team', 'team-back', 'team-summary-bar', 'team-matrix',
    'set-sec-security', 'security-policy-status', 'security-policy-overview', 'security-policy-relation-note',
    'set-default-runtime-mode', 'set-default-interaction-mode', 'set-autopilot-mode', 'set-auto-accept-delivery',
    'security-merge-approval-pill', 'set-approval-ttl', 'set-cancel-grace',
    'set-acp-max-concurrency', 'set-acp-min-interval', 'set-acp-max-rph', 'set-acp-cooldown-min',
    'refresh-compliance', 'reset-compliance-circuit', 'acp-compliance-status',
    'settings-runtime-meta', 'refresh-logs', 'logs-viewer',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing required element id="${id}" in ui/index.html`);
  }

  // Extract U4 HTML sections and verify no raw glyph icons remain in those buttons
  const rolesSec = html.slice(html.indexOf('id="view-roles"'), html.indexOf('id="view-team"'));
  const teamSec = html.slice(html.indexOf('id="view-team"'), html.indexOf('id="view-canvas"'));
  const secSec = html.slice(html.indexOf('id="set-sec-security"'), html.indexOf('id="set-sec-agents"'));

  for (const [name, chunk] of [['#view-roles', rolesSec], ['#view-team', teamSec], ['#set-sec-security', secSec]]) {
    assert.ok(chunk.includes('<svg class="ico"'), `${name} should use fine-line SVG icons`);
    assert.ok(!/[↻←⚙◧⎇]/.test(chunk), `${name} must not use raw text glyphs as button icons`);
  }

  // Unambiguous autopilot label (must not claim default-enabled when default is false)
  assert.ok(!secSec.includes('无人值守（免审批托管）默认开启'), 'Switch label must not ambiguously imply autopilot is enabled by default');
  assert.ok(secSec.includes('新会话默认启用无人值守'), 'Switch label must unambiguously describe enabling autopilot for new sessions');

  // Risk & frequency ordering in #set-sec-security: overview -> default runtime mode -> autopilot -> compliance -> diagnostics
  assert.ok(secSec.indexOf('id="security-policy-overview"') < secSec.indexOf('id="set-default-runtime-mode"'));
  assert.ok(secSec.indexOf('id="set-default-runtime-mode"') < secSec.indexOf('id="set-autopilot-mode"'));
  assert.ok(secSec.indexOf('id="set-autopilot-mode"') < secSec.indexOf('id="set-approval-ttl"'));
  assert.ok(secSec.indexOf('id="set-approval-ttl"') < secSec.indexOf('id="set-acp-max-concurrency"'));
  assert.ok(secSec.indexOf('id="set-acp-max-concurrency"') < secSec.indexOf('id="settings-runtime-meta"'));

  // Zero unsafe DOM sinks in modified JS files
  for (const [name, src] of [['ui/roles-panel.js', rolesJs], ['ui/settings-panel.js', settingsJs]]) {
    assert.ok(!/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), `Forbidden unsafe DOM sink in ${name}`);
  }

  // Scoped CSS & reduced motion & focus-visible
  assert.ok(css.includes('#view-roles .role-core-grid'));
  assert.ok(css.includes('#view-team .u4-empty-state'));
  assert.ok(css.includes('#set-sec-security .security-policy-overview'));
  assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'));
  assert.ok(css.includes('#set-sec-security input:focus-visible'));

  // Runtime policy defaults & /orchestration exception intact
  assert.match(appSettingsJs, /autopilotMode:\s*false/);
  assert.match(appSettingsJs, /autoAcceptDelivery:\s*false/);
  assert.match(appSettingsJs, /requireMergeApproval:\s*true/);
  assert.match(permPolicyJs, /DEFAULT_RUNTIME_MODE\s*=\s*'auto-accept-edits'/);
  assert.match(permPolicyJs, /DEFAULT_INTERACTION_MODE\s*=\s*'default'/);
  assert.match(orchestratorJs, /ORCHESTRATION_MANUAL_DELIVERY_REQUIRED/);
});

test('Real Electron U4: team matrix, roles scannability & async edit preservation, security grouping & rollback, and responsive widths', async () => {
  const screenshotDir = String(process.env.SAVE_U4_SCREENSHOTS || '').trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const runTmpDir = await mkdtemp(path.join(resolveTestTempRoot(), 'orca-u4-e2e-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const projectDir = path.join(runTmpDir, 'project');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  // Seed 10 local fixture skills (purely local metadata, no secrets)
  for (let i = 1; i <= 10; i++) {
    const skillId = `u4-fixture-skill-${String(i).padStart(2, '0')}`;
    const dir = path.join(projectDir, '.agents', 'skills', skillId);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${skillId}\ndescription: U4 本地测试技能 ${i}\n---\n# 技能模块 ${i}\n用于 U4 职位与技能视图验证。\n`,
      'utf8',
    );
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot: projectDir });
  const child = spawnElectron(port, env, repoRoot);
  let cdp;

  try {
    const page = await waitForPageTarget(port);
    cdp = new CdpClient(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const ready = await waitForBootReady(
      cdp,
      `Boolean(document.getElementById('view-team') && document.getElementById('view-roles') && document.getElementById('set-sec-security') && typeof displayTeam === 'function' && typeof switchView === 'function' && typeof renderRolesView === 'function')`,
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

    const measureVisiblePane = async (paneSelector) => cdp.eval(`(() => {
      const pane = document.querySelector(${JSON.stringify(paneSelector)});
      if (!pane) return null;
      const paneRect = pane.getBoundingClientRect();
      const horizontalOverflow = pane.scrollWidth > pane.clientWidth + 2;
      const controls = [...pane.querySelectorAll('button, input, select, textarea')].filter(el => el.getClientRects().length > 0);
      const clipped = controls.filter(el => {
        const r = el.getBoundingClientRect();
        return r.right > paneRect.right + 2 || r.left < paneRect.left - 2;
      }).map(el => ({ id: el.id || '', cls: el.className || '', text: (el.textContent || '').trim().slice(0, 24) }));
      return {
        width: Math.round(paneRect.width),
        height: Math.round(paneRect.height),
        scrollHeight: Math.round(pane.scrollHeight),
        horizontalOverflow,
        visibleControlCount: controls.length,
        clippedControls: clipped,
      };
    })()`);

    const metrics = {};

    // 1. Empty Team (1100, light): direct 1-click jump to Settings -> Local Agents + inspector empty state
    await setViewport(1100, 800, 'light');
    const emptyTeamCheck = await cdp.eval(`(() => {
      agents = [];
      excluded = [];
      displayTeam();
      switchView('team');
      const statusText = document.getElementById('status')?.textContent?.trim() || '';
      const emptyBtn = document.getElementById('team-empty-add-agent');
      const emptyText = (document.getElementById('team-matrix')?.textContent || '').trim();
      const inspectorEmptyBtn = document.querySelector('#agents .inspector-team-empty button');
      return {
        statusText,
        hasEmptyBtn: Boolean(emptyBtn && emptyBtn.getClientRects().length > 0),
        emptyTextLen: emptyText.length,
        hasInspectorEmptyBtn: Boolean(inspectorEmptyBtn),
      };
    })()`);
    assert.equal(emptyTeamCheck.statusText, '0 位手下已启用');
    assert.equal(emptyTeamCheck.hasEmptyBtn, true, 'Empty team view must provide a direct CTA to Settings -> Local Agents');
    assert.ok(emptyTeamCheck.emptyTextLen > 20);
    assert.equal(emptyTeamCheck.hasInspectorEmptyBtn, true);
    await new Promise(r => setTimeout(r, 180));

    metrics['team-1100-team-empty-light'] = {
      ...(await measureVisiblePane('#view-team')),
      emptyActionButtonCount: await cdp.eval(`document.querySelectorAll('#team-matrix button').length`),
      emptyTextLen: emptyTeamCheck.emptyTextLen,
    };
    assert.equal(metrics['team-1100-team-empty-light'].horizontalOverflow, false);
    assert.deepEqual(metrics['team-1100-team-empty-light'].clippedControls, []);
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'team-1100-team-empty-light.png'));
    }

    // Verify 1-click navigation from empty team CTA -> Settings -> Local Agents, then back
    const emptyNav = await cdp.eval(`(() => {
      document.getElementById('team-empty-add-agent').click();
      const inSettings = !document.getElementById('view-settings')?.classList.contains('hidden');
      const inAgentsSec = !document.getElementById('set-sec-agents')?.classList.contains('hidden');
      document.getElementById('settings-back').click();
      const backInWorkspace = !document.getElementById('view-workspace')?.classList.contains('hidden');
      return { inSettings, inAgentsSec, backInWorkspace };
    })()`);
    assert.equal(emptyNav.inSettings, true);
    assert.equal(emptyNav.inAgentsSec, true, 'Empty team CTA must navigate directly to Settings -> Local Agents');
    assert.equal(emptyNav.backInWorkspace, true);

    // 2. Mixed Team (executable enabled + paused, handshake-only, unavailable) + Long Role & 8 Skills
    await cdp.eval(`(async () => {
      await window.desktop.selectRecentProject(${JSON.stringify(projectDir)});
      agents = [
        {
          id: 'codex-exec',
          driverId: 'codex',
          name: 'Codex 主执行器',
          vendor: 'OpenAI',
          binary: '/usr/local/bin/codex-acp',
          canExecute: true,
          nativeAcp: true,
          capabilities: { fileRead: true, fileWrite: true, shell: true, mcp: true, streaming: true, vision: false },
          models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }, { id: 'o4-mini', name: 'o4-mini' }],
        },
        {
          id: 'claude-paused',
          driverId: 'claude',
          name: 'Claude 备用执行器',
          vendor: 'Anthropic',
          binary: '/opt/homebrew/bin/claude-code-acp',
          canExecute: true,
          nativeAcp: true,
          capabilities: { fileRead: true, fileWrite: true, shell: true, mcp: false, streaming: true, vision: true },
          models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
        },
        {
          id: 'agy-handshake',
          driverId: 'antigravity',
          name: 'Antigravity 仅握手探针',
          vendor: 'Google',
          binary: '/Applications/Antigravity/bin/agy',
          canExecute: false,
          nativeAcp: true,
          capabilities: { fileRead: true, fileWrite: false, shell: false, mcp: false, streaming: true, vision: false },
          models: [],
        },
        {
          id: 'custom-missing',
          driverId: 'opencode',
          name: '自定义离线 CLI',
          vendor: 'Custom',
          binary: null,
          canExecute: false,
          nativeAcp: false,
          capabilities: { fileRead: false, fileWrite: false, shell: false, mcp: false, streaming: false, vision: false },
          models: [],
        },
      ];
      excluded = ['claude-paused'];
      roles = [
        {
          id: 'lead-qa-long',
          name: '资深前端架构与多智能体流水线质量验收负责人',
          builtin: false,
          description: '负责端到端流水线质量验收、回归边界核查与多技能协同编排评估',
          profileId: 'codex-exec',
          mode: 'workspace-write',
          instructions: '先运行全部关键回归测试，再逐项核对边界条件并输出结构化验收结论。',
          config: {
            capabilities: ['plan', 'implement', 'review', 'test'],
            model: 'gpt-5-codex',
            agentConfig: {},
            skills: [
              'u4-fixture-skill-01', 'u4-fixture-skill-02', 'u4-fixture-skill-03', 'u4-fixture-skill-04',
              'u4-fixture-skill-05', 'u4-fixture-skill-06', 'u4-fixture-skill-07', 'u4-fixture-skill-08',
            ],
          },
        },
        {
          id: 'planner',
          name: '架构规划师',
          builtin: true,
          description: '负责方案拆解、风险识别与任务依赖设计',
          profileId: 'codex-exec',
          mode: 'read-only',
          instructions: '只读分析项目上下文并输出清晰计划。',
          config: { capabilities: ['plan'], model: null, agentConfig: {}, skills: ['u4-fixture-skill-01'] },
        },
        {
          id: 'reviewer',
          name: '独立审查员',
          builtin: true,
          description: '审查代码改动、安全边界与测试覆盖度',
          profileId: 'claude-paused',
          mode: 'read-only',
          instructions: '核查 diff 改动与安全策略。',
          config: { capabilities: ['review', 'test'], model: 'claude-sonnet-4', agentConfig: {}, skills: ['u4-fixture-skill-02', 'u4-fixture-skill-03'] },
        },
        {
          id: 'missing-runner',
          name: '离线构建助手',
          builtin: false,
          description: '测试缺失 Agent 提示',
          profileId: 'removed-agent-id',
          mode: 'workspace-write',
          instructions: '',
          config: { capabilities: ['implement'], model: null, agentConfig: {}, skills: [] },
        },
      ];
      await refreshSkills();
      displayTeam();
      return true;
    })()`);

    await setViewport(920, 760, 'dark');
    await cdp.eval(`switchView('team')`);
    await new Promise(r => setTimeout(r, 150));

    const mixedTeamCheck = await cdp.eval(`(() => {
      const cards = [...document.querySelectorAll('#team-matrix .matrix-card')];
      const codexCard = cards.find(c => c.dataset.agentId === 'codex-exec');
      const handshakeCard = cards.find(c => c.dataset.agentId === 'agy-handshake');
      const missingCard = cards.find(c => c.dataset.agentId === 'custom-missing');
      const techDetailsCollapsedByDefault = cards.every(c => !c.querySelector('.team-tech-details')?.open);
      const codexDetails = codexCard?.querySelector('.team-tech-details');
      const hasRawPathInsideDetails = (codexDetails?.textContent || '').includes('/usr/local/bin/codex-acp');
      const hasBoundRoleChip = Boolean(codexCard?.querySelector('.matrix-role-chip'));

      // Toggle claude-paused ON via matrix toggle, verify synced to inspector #allow-claude-paused
      const claudeToggle = document.querySelector('#team-matrix [data-team-toggle="claude-paused"]');
      claudeToggle.checked = true;
      claudeToggle.dispatchEvent(new Event('change', { bubbles: true }));
      const syncedInspectorChecked = Boolean(document.getElementById('allow-claude-paused')?.checked);
      const statusAfterEnable = document.getElementById('status')?.textContent?.trim() || '';

      // Restore claude-paused to paused before busy test & screenshot
      const claudeToggle2 = document.querySelector('#team-matrix [data-team-toggle="claude-paused"]');
      claudeToggle2.checked = false;
      claudeToggle2.dispatchEvent(new Event('change', { bubbles: true }));

      // Simulate busy state: both inspector & matrix toggles must be disabled
      replyingConversations.add('u4-busy-conv');
      displayTeam();
      const inspectorDisabledWhenBusy = Boolean(document.getElementById('allow-codex-exec')?.disabled);
      const matrixDisabledWhenBusy = Boolean(document.querySelector('#team-matrix [data-team-toggle="codex-exec"]')?.disabled);
      const busyChipVisible = (document.getElementById('team-summary-bar')?.textContent || '').includes('运行中');

      // Clear busy state
      replyingConversations.delete('u4-busy-conv');
      displayTeam();
      const inspectorEnabledAfterBusy = !document.getElementById('allow-codex-exec')?.disabled;
      const matrixEnabledAfterBusy = !document.querySelector('#team-matrix [data-team-toggle="codex-exec"]')?.disabled;

      // Background task RUNNING / WAITING_USER_INPUT lock even when replyingConversations.size === 0 (via isConversationBusy)
      const bgDraft = drafts[0];
      const prevBgPlan = bgDraft ? bgDraft.plan : null;
      let bgRunningLocked = false;
      let bgWaitingLocked = false;
      let bgDoneUnlocked = false;
      if (bgDraft) {
        bgDraft.plan = [{ id: 'u4-bg-task-1', state: 'RUNNING', title: '后台执行中任务' }];
        displayDrafts();
        bgRunningLocked = replyingConversations.size === 0
          && Boolean(document.getElementById('allow-codex-exec')?.disabled)
          && Boolean(document.querySelector('#team-matrix [data-team-toggle="codex-exec"]')?.disabled);

        bgDraft.plan = [{ id: 'u4-bg-task-1', state: 'WAITING_USER_INPUT', title: '后台待答复任务' }];
        displayDrafts();
        bgWaitingLocked = replyingConversations.size === 0
          && Boolean(document.getElementById('allow-codex-exec')?.disabled)
          && Boolean(document.querySelector('#team-matrix [data-team-toggle="codex-exec"]')?.disabled);

        bgDraft.plan = [{ id: 'u4-bg-task-1', state: 'SUCCEEDED', title: '已完成任务' }];
        displayDrafts();
        bgDoneUnlocked = replyingConversations.size === 0
          && !document.getElementById('allow-codex-exec')?.disabled
          && !document.querySelector('#team-matrix [data-team-toggle="codex-exec"]')?.disabled;

        bgDraft.plan = prevBgPlan || [];
        displayDrafts();
      }

      // Repeated renderTeamMatrix with identical state must preserve DOM node & focus
      const probeBtnBefore = codexCard ? document.querySelector('#team-matrix [data-focus-key="probe:codex-exec"]') : null;
      probeBtnBefore?.focus();
      renderTeamMatrix();
      const probeBtnAfter = document.querySelector('#team-matrix [data-focus-key="probe:codex-exec"]');
      const teamDomReused = probeBtnBefore === probeBtnAfter && document.activeElement === probeBtnAfter;

      return {
        cardCount: cards.length,
        techDetailsCollapsedByDefault,
        hasRawPathInsideDetails,
        hasBoundRoleChip,
        handshakeHasNoToggle: !handshakeCard?.querySelector('[data-team-toggle]'),
        missingHasSetupBtn: (missingCard?.textContent || '').includes('前往设置'),
        syncedInspectorChecked,
        statusAfterEnable,
        inspectorDisabledWhenBusy,
        matrixDisabledWhenBusy,
        busyChipVisible,
        inspectorEnabledAfterBusy,
        matrixEnabledAfterBusy,
        bgRunningLocked,
        bgWaitingLocked,
        bgDoneUnlocked,
        teamDomReused,
      };
    })()`);

    assert.equal(mixedTeamCheck.cardCount, 4);
    assert.equal(mixedTeamCheck.techDetailsCollapsedByDefault, true, 'CLI paths & raw capability matrices should be collapsed on demand');
    assert.equal(mixedTeamCheck.hasRawPathInsideDetails, true);
    assert.equal(mixedTeamCheck.hasBoundRoleChip, true);
    assert.equal(mixedTeamCheck.handshakeHasNoToggle, true);
    assert.equal(mixedTeamCheck.missingHasSetupBtn, true);
    assert.equal(mixedTeamCheck.syncedInspectorChecked, true);
    assert.equal(mixedTeamCheck.statusAfterEnable, '2 位手下已启用');
    assert.equal(mixedTeamCheck.inspectorDisabledWhenBusy, true);
    assert.equal(mixedTeamCheck.matrixDisabledWhenBusy, true);
    assert.equal(mixedTeamCheck.busyChipVisible, true);
    assert.equal(mixedTeamCheck.inspectorEnabledAfterBusy, true);
    assert.equal(mixedTeamCheck.matrixEnabledAfterBusy, true);
    assert.equal(mixedTeamCheck.bgRunningLocked, true, 'Background RUNNING task must lock both inspector and team toggles even when replyingConversations is empty');
    assert.equal(mixedTeamCheck.bgWaitingLocked, true, 'Background WAITING_USER_INPUT task must lock both inspector and team toggles even when replyingConversations is empty');
    assert.equal(mixedTeamCheck.bgDoneUnlocked, true, 'Completing background tasks must immediately unlock both inspector and team toggles');
    assert.equal(mixedTeamCheck.teamDomReused, true, 'Identical renderTeamMatrix refresh must reuse DOM nodes and preserve focus');

    metrics['team-920-team-mixed-dark'] = {
      ...(await measureVisiblePane('#view-team')),
      matrixCardsVisibleInViewport: await cdp.eval(`(() => {
        const vp = document.getElementById('view-team').getBoundingClientRect();
        return [...document.querySelectorAll('#team-matrix .matrix-card')].filter(c => {
          const r = c.getBoundingClientRect();
          return r.top >= vp.top && r.top < vp.bottom - 20;
        }).length;
      })()`),
    };
    assert.equal(metrics['team-920-team-mixed-dark'].horizontalOverflow, false);
    assert.deepEqual(metrics['team-920-team-mixed-dark'].clippedControls, []);
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'team-920-team-mixed-dark.png'));
    }

    // 3. Roles scannable list (920 light & 1280 dark) + cross-view jump from Team -> Roles -> Workspace
    await setViewport(920, 760, 'light');
    await cdp.eval(`switchView('roles')`);
    await new Promise(r => setTimeout(r, 180));

    metrics['team-920-roles-narrow-light'] = {
      ...(await measureVisiblePane('#view-roles')),
      rolesCardsVisibleInViewport: await cdp.eval(`(() => {
        const vp = document.getElementById('view-roles').getBoundingClientRect();
        return [...document.querySelectorAll('#roles-grid .role-card')].filter(c => {
          const r = c.getBoundingClientRect();
          return r.top >= vp.top && r.top < vp.bottom - 20;
        }).length;
      })()`),
      firstCardHeight: await cdp.eval(`Math.round(document.querySelector('#roles-grid .role-card')?.getBoundingClientRect().height || 0)`),
    };
    assert.equal(metrics['team-920-roles-narrow-light'].horizontalOverflow, false);
    assert.deepEqual(metrics['team-920-roles-narrow-light'].clippedControls, []);
    assert.ok(metrics['team-920-roles-narrow-light'].rolesCardsVisibleInViewport >= 3, 'Scannable roles list must show at least 3 roles in 920px viewport');
    assert.ok(metrics['team-920-roles-narrow-light'].firstCardHeight < 200, 'Collapsed scannable role card must stay compact');
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'team-920-roles-narrow-light.png'));
    }

    // Expand long-name + 8-skill role at 1280 dark and verify clean Tom Select rendering & zero overflow
    await setViewport(1280, 860, 'dark');
    const rolesExpandCheck = await cdp.eval(`(async () => {
      document.querySelector('#roles-grid [data-role-toggle="lead-qa-long"]')?.click();
      await new Promise(r => requestAnimationFrame(r));
      await new Promise(r => setTimeout(r, 60));
      const card = document.querySelector('#roles-grid .role-card[data-role-id="lead-qa-long"]');
      const skillItems = card ? card.querySelectorAll('.role-skill-item').length : 0;
      const hasModelPicker = Boolean(card?.querySelector('.role-model-select'));
      const hasCoreGrid = Boolean(card?.querySelector('.role-core-grid'));
      return {
        expanded: Boolean(card?.classList.contains('is-expanded')),
        skillItems,
        hasModelPicker,
        hasCoreGrid,
      };
    })()`);
    assert.equal(rolesExpandCheck.expanded, true);
    assert.equal(rolesExpandCheck.skillItems, 8, 'All 8 bound skills must render in Tom Select without truncation');
    assert.equal(rolesExpandCheck.hasModelPicker, true);
    assert.equal(rolesExpandCheck.hasCoreGrid, true);

    metrics['team-1280-roles-dark'] = {
      ...(await measureVisiblePane('#view-roles')),
      rolesCardsVisibleInViewport: await cdp.eval(`(() => {
        const vp = document.getElementById('view-roles').getBoundingClientRect();
        return [...document.querySelectorAll('#roles-grid .role-card')].filter(c => {
          const r = c.getBoundingClientRect();
          return r.top >= vp.top && r.top < vp.bottom - 20;
        }).length;
      })()`),
      expandedCardHeight: await cdp.eval(`Math.round(document.querySelector('#roles-grid .role-card[data-role-id="lead-qa-long"]')?.getBoundingClientRect().height || 0)`),
    };
    assert.equal(metrics['team-1280-roles-dark'].horizontalOverflow, false);
    assert.deepEqual(metrics['team-1280-roles-dark'].clippedControls, []);
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'team-1280-roles-dark.png'));
    }

    // Cross-page navigation: Team role chip -> Roles expanded -> Back to Workspace -> Return to Roles
    const crossPageReturn = await cdp.eval(`(async () => {
      switchView('team');
      await new Promise(r => requestAnimationFrame(r));
      const plannerChip = document.querySelector('#team-matrix [data-focus-key="role:codex-exec:planner"]');
      plannerChip?.click();
      await new Promise(r => requestAnimationFrame(r));
      await new Promise(r => setTimeout(r, 40));
      const plannerExpanded = Boolean(document.querySelector('#roles-grid .role-card[data-role-id="planner"]')?.classList.contains('is-expanded'));
      document.getElementById('roles-back').click();
      const inWorkspace = !document.getElementById('view-workspace')?.classList.contains('hidden');
      switchView('roles');
      const stillExpandedAfterReturn = Boolean(document.querySelector('#roles-grid .role-card[data-role-id="planner"]')?.classList.contains('is-expanded'));
      return { plannerExpanded, inWorkspace, stillExpandedAfterReturn };
    })()`);
    assert.equal(crossPageReturn.plannerExpanded, true);
    assert.equal(crossPageReturn.inWorkspace, true);
    assert.equal(crossPageReturn.stillExpandedAfterReturn, true);

    // 4. Security & Approvals (920 dark & 1440 light): default policy accuracy, grouping, /orchestration exception, narrow layout
    await setViewport(920, 760, 'dark');
    await cdp.eval(`switchView('settings', 'security')`);
    await new Promise(r => setTimeout(r, 180));

    const securityDefaultCheck = await cdp.eval(`(() => {
      const overviewText = document.getElementById('security-policy-overview')?.textContent || '';
      const diagDetails = document.querySelector('#set-sec-security .security-diag-details');
      return {
        autopilotChecked: Boolean(document.getElementById('set-autopilot-mode')?.checked),
        autoAcceptChecked: Boolean(document.getElementById('set-auto-accept-delivery')?.checked),
        runtimeMode: document.getElementById('set-default-runtime-mode')?.value || '',
        interactionMode: document.getElementById('set-default-interaction-mode')?.value || '',
        overviewHasRuntime: overviewText.includes('自动改文件'),
        overviewHasMerge: overviewText.includes('需人工确认合并'),
        overviewHasAccept: overviewText.includes('需人工验收确认'),
        overviewHasOrchestrationException: overviewText.includes('/orchestration'),
        overviewHasHardRedline: overviewText.includes('git push'),
        diagCollapsedByDefault: Boolean(diagDetails && !diagDetails.open),
      };
    })()`);
    assert.equal(securityDefaultCheck.autopilotChecked, false, 'Default autopilotMode must stay false');
    assert.equal(securityDefaultCheck.autoAcceptChecked, false, 'Default autoAcceptDelivery must stay false');
    assert.equal(securityDefaultCheck.runtimeMode, 'auto-accept-edits');
    assert.equal(securityDefaultCheck.interactionMode, 'default');
    assert.equal(securityDefaultCheck.overviewHasRuntime, true);
    assert.equal(securityDefaultCheck.overviewHasMerge, true);
    assert.equal(securityDefaultCheck.overviewHasAccept, true);
    assert.equal(securityDefaultCheck.overviewHasOrchestrationException, true);
    assert.equal(securityDefaultCheck.overviewHasHardRedline, true);
    assert.equal(securityDefaultCheck.diagCollapsedByDefault, true);

    metrics['team-920-security-narrow-dark'] = await measureVisiblePane('#set-sec-security');
    assert.equal(metrics['team-920-security-narrow-dark'].horizontalOverflow, false);
    assert.deepEqual(metrics['team-920-security-narrow-dark'].clippedControls, []);
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'team-920-security-narrow-dark.png'));
    }

    await setViewport(1440, 900, 'light');
    await new Promise(r => setTimeout(r, 140));
    metrics['team-1440-security-wide-light'] = await measureVisiblePane('#set-sec-security');
    assert.equal(metrics['team-1440-security-wide-light'].horizontalOverflow, false);
    assert.deepEqual(metrics['team-1440-security-wide-light'].clippedControls, []);
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'team-1440-security-wide-light.png'));
    }

    // 5. Async edit preservation (refreshSkills + late getRoleMeta + repeated renders + Tom Select open + confirm dialog) & Save failure retry
    const rolesAsyncAndRetry = await cdp.eval(`(async () => {
      switchView('roles');
      await new Promise(r => setTimeout(r, 180));

      let localRoles = roles.map(r => ({ ...r, config: { ...r.config, capabilities: [...r.config.capabilities], skills: [...r.config.skills], agentConfig: { ...r.config.agentConfig } } }));
      let localSkills = (installedSkills || []).slice();
      let resolveRoleMeta;
      const roleMetaPromise = new Promise(res => { resolveRoleMeta = res; });
      let saveAttempt = 0;

      const proxyDesktop = Object.assign({}, window.desktop, {
        getRoleMeta: () => roleMetaPromise,
        saveRole: async payload => {
          saveAttempt += 1;
          if (saveAttempt === 1) {
            throw new Error('Simulated role save disk error');
          }
          localRoles = localRoles.map(r => (r.id === payload.id ? { ...r, ...payload } : r));
          return localRoles;
        },
      });

      const testPanel = window.createRolesPanel({
        el,
        desktop: proxyDesktop,
        getAgents: () => agents,
        setAgents: val => { agents = val; },
        getRoles: () => localRoles,
        setRoles: val => { localRoles = val; },
        getExcluded: () => excluded,
        setExcluded: val => { excluded = val; },
        getTeam: () => team(),
        getReplyingCount: () => replyingConversations.size,
        getCurrentView: () => 'roles',
        getInstalledSkills: () => localSkills,
        scan: async () => {},
        displayDrafts: () => {},
        renderSettingsAgents: () => {},
        populateAgentModelSelectElement,
        createTomSelectForModel,
        openConfirmActionDialog,
        setConfirmDialogBusy,
        closeConfirmDialog,
        cleanIpcError,
        switchView,
      });

      // Fresh mount via testPanel
      document.getElementById('roles-grid').replaceChildren();
      testPanel.renderRolesView();

      // Expand planner role
      document.querySelector('#roles-grid [data-role-toggle="planner"]')?.click();
      await new Promise(r => requestAnimationFrame(r));
      const cardBefore = document.querySelector('#roles-grid .role-card[data-role-id="planner"]');
      const nameInput = cardBefore.querySelector('input');
      nameInput.focus();
      nameInput.value = '架构规划师_未保存编辑';
      nameInput.setSelectionRange(2, 6);
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));

      // Also verify Tom Select skill picker preserves open state & new skills added in-place
      const skillSel = cardBefore.querySelector('.role-skills-select');
      const ts = skillSel?.tomselect || null;
      if (ts) {
        ts.addItem('u4-fixture-skill-02', false);
        ts.open();
      }
      const tsOpenBefore = Boolean(ts?.isOpen);

      // Re-focus nameInput with selection before async disruptions
      nameInput.focus();
      nameInput.setSelectionRange(2, 6);

      // Disrupt 1: refreshSkills adds a late skill & triggers renderRolesView()
      localSkills = [...localSkills, { id: 'u4-late-skill-99', name: '晚到技能 99' }];
      testPanel.renderRolesView();

      // Disrupt 2: late getRoleMeta resolves with extra capability 'audit'
      resolveRoleMeta({
        capabilities: [
          { id: 'plan', label: '规划设计' },
          { id: 'implement', label: '编码实现' },
          { id: 'review', label: '审查验收' },
          { id: 'test', label: '测试验证' },
          { id: 'audit', label: '安全审计' },
        ],
      });
      await new Promise(r => setTimeout(r, 40));

      // Disrupt 3: 5 repeated renderRolesView calls
      for (let i = 0; i < 5; i++) testPanel.renderRolesView();

      const cardAfter = document.querySelector('#roles-grid .role-card[data-role-id="planner"]');
      const sameCardNode = cardBefore === cardAfter;
      const unsavedTextKept = nameInput.value === '架构规划师_未保存编辑';
      const focusAndSelectionKept = document.activeElement === nameInput && nameInput.selectionStart === 2 && nameInput.selectionEnd === 6;
      const lateSkillOptionAdded = Boolean(ts ? ts.options['u4-late-skill-99'] : [...skillSel.options].some(o => o.value === 'u4-late-skill-99'));
      const pickedSkillKept = Boolean(ts ? ts.getValue().includes('u4-fixture-skill-02') : true);
      const lateCapAdded = Boolean(cardAfter.querySelector('.role-caps-list input[value="audit"]'));
      const dirtyMarked = cardAfter.classList.contains('is-dirty');

      // Also verify Tom Select stays open when open during a refreshSkills re-render
      let tsStaysOpenAcrossRefresh = true;
      if (ts) {
        ts.open();
        localSkills = [...localSkills, { id: 'u4-late-skill-100', name: '晚到技能 100' }];
        testPanel.renderRolesView();
        tsStaysOpenAcrossRefresh = Boolean(ts.isOpen && ts.options['u4-late-skill-100']);
        ts.close();
      }

      // Verify confirm dialog stays open if renderRolesView fires while delete confirmation modal is open
      const delBtn = cardAfter.querySelector('.btn-danger-ghost');
      delBtn.click();
      await new Promise(r => requestAnimationFrame(r));
      testPanel.renderRolesView();
      const confirmDialogPreserved = !document.getElementById('confirm-action-dialog')?.classList.contains('hidden');
      closeConfirmDialog({ restoreFocus: false });

      // Save Failure -> must keep unsaved edits, show error, allow retry
      const submitBtn = cardAfter.querySelector('button[type="submit"]');
      submitBtn.click();
      await new Promise(r => setTimeout(r, 40));
      const errorStatusAfterFail = cardAfter.querySelector('.role-card-status')?.textContent?.trim() || '';
      const errorClassAfterFail = Boolean(cardAfter.querySelector('.role-card-status')?.classList.contains('is-error'));
      const editKeptAfterFail = cardAfter.querySelector('input')?.value === '架构规划师_未保存编辑';
      const retryBtnLabel = submitBtn.textContent?.trim() || '';
      const retryBtnEnabled = !submitBtn.disabled;

      // Retry Save -> must succeed & clear dirty state
      submitBtn.click();
      await new Promise(r => setTimeout(r, 40));
      const cardAfterRetry = document.querySelector('#roles-grid .role-card[data-role-id="planner"]');
      const savedStatusAfterRetry = cardAfterRetry?.querySelector('.role-card-status')?.textContent?.trim() || '';
      const dirtyClearedAfterRetry = !cardAfterRetry?.classList.contains('is-dirty');
      const persistedNameAfterRetry = localRoles.find(r => r.id === 'planner')?.name || '';

      testPanel.destroyRolePickers();
      return {
        tsOpenBefore,
        sameCardNode,
        unsavedTextKept,
        focusAndSelectionKept,
        lateSkillOptionAdded,
        pickedSkillKept,
        lateCapAdded,
        dirtyMarked,
        tsStaysOpenAcrossRefresh,
        confirmDialogPreserved,
        errorStatusAfterFail,
        errorClassAfterFail,
        editKeptAfterFail,
        retryBtnLabel,
        retryBtnEnabled,
        savedStatusAfterRetry,
        dirtyClearedAfterRetry,
        persistedNameAfterRetry,
      };
    })()`);

    assert.equal(rolesAsyncAndRetry.sameCardNode, true, 'Background skills/meta refresh must NOT rebuild active role card');
    assert.equal(rolesAsyncAndRetry.unsavedTextKept, true);
    assert.equal(rolesAsyncAndRetry.focusAndSelectionKept, true, 'Input focus and text selection range must survive refreshSkills & late getRoleMeta');
    assert.equal(rolesAsyncAndRetry.lateSkillOptionAdded, true);
    assert.equal(rolesAsyncAndRetry.pickedSkillKept, true);
    assert.equal(rolesAsyncAndRetry.lateCapAdded, true);
    assert.equal(rolesAsyncAndRetry.dirtyMarked, true);
    assert.equal(rolesAsyncAndRetry.tsStaysOpenAcrossRefresh, true, 'Open Tom Select dropdown must stay open across refreshSkills');
    assert.equal(rolesAsyncAndRetry.confirmDialogPreserved, true, 'Open confirm dialog must not be dismissed by background renderRolesView');
    assert.equal(rolesAsyncAndRetry.errorClassAfterFail, true);
    assert.match(rolesAsyncAndRetry.errorStatusAfterFail, /Simulated role save disk error/);
    assert.equal(rolesAsyncAndRetry.editKeptAfterFail, true);
    assert.equal(rolesAsyncAndRetry.retryBtnLabel, '重试保存');
    assert.equal(rolesAsyncAndRetry.retryBtnEnabled, true);
    assert.equal(rolesAsyncAndRetry.savedStatusAfterRetry, '已保存');
    assert.equal(rolesAsyncAndRetry.dirtyClearedAfterRetry, true);
    assert.equal(rolesAsyncAndRetry.persistedNameAfterRetry, '架构规划师_未保存编辑');

    // 6. Security policy save-failure rollback, mixed success/failure serialization, mid-flight generic redraw lock,
    // double-success adjacent writes, and merge-approval pill config vs effective distinction (isolated mock — never touches real settings!)
    const securityRollbackCheck = await cdp.eval(`(async () => {
      switchView('settings', 'security');
      await new Promise(r => requestAnimationFrame(r));

      // Clone security controls cleanly to attach isolated proxy settingsPanel without mutating persisted settings
      const securityIds = [
        'set-autopilot-mode', 'set-auto-accept-delivery', 'set-default-runtime-mode',
        'set-default-interaction-mode', 'set-approval-ttl', 'set-cancel-grace',
        'set-acp-max-concurrency', 'set-acp-min-interval', 'set-acp-max-rph', 'set-acp-cooldown-min',
      ];
      for (const id of securityIds) {
        const node = document.getElementById(id);
        if (node && node.parentNode) {
          const clone = node.cloneNode(true);
          node.parentNode.replaceChild(clone, node);
        }
      }

      const baseSafeSettings = {
        ...appSettings,
        defaultRuntimeMode: 'auto-accept-edits',
        defaultInteractionMode: 'default',
        autopilotMode: false,
        autoAcceptDelivery: false,
        requireMergeApproval: true,
        approvalTtlMin: 30,
        cancelGraceSec: 5,
      };
      // Separate persistedStore (simulated backend) from localSettings (renderer cache) to test true desync safety!
      let persistedStore = { ...baseSafeSettings };
      let localSettings = { ...baseSafeSettings };
      let saveHandler = async patch => {
        persistedStore = { ...persistedStore, ...patch };
        return { ...persistedStore };
      };

      const secDesktop = Object.assign({}, window.desktop, {
        saveSettings: async patch => saveHandler(patch),
      });

      const secPanel = window.createSettingsPanel({
        el,
        desktop: secDesktop,
        PROVIDER_HINTS,
        getAppSettings: () => localSettings,
        setAppSettings: val => { localSettings = { ...val }; },
        getLastModelSettings: () => null,
        setLastModelSettings: () => {},
        getAgents: () => agents,
        getInstalledPlugins: () => [],
        getPendingPluginToggleKeys: () => new Set(),
        applyPluginSnapshot: () => {},
        refreshPlugins: async () => {},
        applyAppearance: () => {},
        cancelFadeAnimation: () => {},
        runSubtleFadeIn: () => {},
        renderRecentProjects: () => {},
        normalizeRuntimeModeValue,
        normalizeInteractionModeValue,
        syncComposerModeControls: () => {},
        createTomSelectForModel: () => null,
        populateAgentModelSelectElement: () => {},
        syncModelTomSelect: () => {},
        populateDuoSelectElement: () => {},
        getAllDuoPresets: () => [],
        setDuoConfig: () => {},
        saveDuoConfigLocal: () => {},
        setExecutionMode: () => {},
        renderExecutionModePill: () => {},
        refreshDuoPresets: async () => {},
        refreshComposerModels: () => {},
        displayDrafts: () => {},
        notifyPluginViewSubscribers: () => {},
        getCurrentPluginHostContext: () => ({}),
        cleanIpcError,
        switchView,
        scan: async () => {},
        agentAuthFlows: new Map(),
        agentAuthDraftCodes: new Map(),
        getAgyCliInstallState: () => null,
        setAgyCliInstallState: () => {},
        getAgyCliAvailability: () => null,
        setAgyCliAvailability: () => {},
      });
      secPanel.renderSettingsPanel();

      const mergePillDefault = document.getElementById('security-merge-approval-pill')?.textContent?.trim() || '';

      // 6A. Single failure rollback (autopilot & runtime mode)
      saveHandler = async () => { throw new Error('EACCES mock settings write denied'); };
      const autopilotEl = document.getElementById('set-autopilot-mode');
      autopilotEl.checked = true;
      autopilotEl.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 40));

      const autopilotReverted = autopilotEl.checked === false;
      const autopilotEnabledAgain = autopilotEl.disabled === false;
      const errBannerVisible = !document.getElementById('security-policy-status')?.classList.contains('hidden');
      const errBannerText = document.getElementById('security-policy-status')?.textContent?.trim() || '';
      const overviewStillSafe = (document.getElementById('security-policy-overview')?.textContent || '').includes('需人工确认合并')
        && !(document.getElementById('security-policy-overview')?.textContent || '').includes('无人值守提升');

      const rtEl = document.getElementById('set-default-runtime-mode');
      rtEl.value = 'full-access';
      rtEl.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 40));
      const rtReverted = rtEl.value === 'auto-accept-edits';

      // 6B. Mixed success + failure (exact policy-probe scenario):
      // Item 1 (autopilotMode=true) delays 60ms and SUCCEEDS in persistedStore;
      // Item 2 (autoAcceptDelivery=true) is triggered immediately and FAILS!
      // Mid-flight generic renderSettingsPanel() must NOT unlock or overwrite pending controls.
      let mixedCall = 0;
      saveHandler = async patch => {
        mixedCall += 1;
        if (mixedCall === 1) {
          await new Promise(r => setTimeout(r, 60));
          persistedStore = { ...persistedStore, ...patch };
          return { ...persistedStore };
        }
        throw new Error('Second write failed');
      };

      const autoAcceptEl = document.getElementById('set-auto-accept-delivery');
      autopilotEl.checked = true;
      autopilotEl.dispatchEvent(new Event('change', { bubbles: true }));
      autoAcceptEl.checked = true;
      autoAcceptEl.dispatchEvent(new Event('change', { bubbles: true }));

      // Mid-flight check (~15ms): controls locked + saving status + generic renderSettingsPanel must not unlock or overwrite!
      await new Promise(r => setTimeout(r, 15));
      secPanel.renderSettingsPanel();
      const midFlightLocked = Boolean(autopilotEl.disabled && autoAcceptEl.disabled && rtEl.disabled);
      const midFlightPreservedPending = Boolean(autopilotEl.checked && autoAcceptEl.checked);
      const midFlightSavingText = document.getElementById('security-policy-status')?.textContent?.trim() || '';

      // Wait for serialized queue to settle
      await new Promise(r => setTimeout(r, 120));
      const mixedResult = {
        savedAutopilot: persistedStore.autopilotMode,
        localAutopilot: localSettings.autopilotMode,
        uiAutopilot: autopilotEl.checked,
        savedAutoAccept: persistedStore.autoAcceptDelivery,
        localAutoAccept: localSettings.autoAcceptDelivery,
        uiAutoAccept: autoAcceptEl.checked,
        unlockedAfterMixed: !autopilotEl.disabled && !autoAcceptEl.disabled && !rtEl.disabled,
        errAfterMixed: document.getElementById('security-policy-status')?.textContent?.trim() || '',
        overviewReflectsAutopilot: (document.getElementById('security-policy-overview')?.textContent || '').includes('无人值守提升'),
        mergePillAutopilot: document.getElementById('security-merge-approval-pill')?.textContent?.trim() || '',
      };

      // 6C. Double-success adjacent writes (60ms + 10ms) — both must persist & remain reflected in UI!
      persistedStore = { ...baseSafeSettings };
      localSettings = { ...baseSafeSettings };
      secPanel.renderSettingsPanel();
      let doubleCall = 0;
      saveHandler = async patch => {
        doubleCall += 1;
        await new Promise(r => setTimeout(r, doubleCall === 1 ? 60 : 10));
        persistedStore = { ...persistedStore, ...patch };
        return { ...persistedStore };
      };
      const interEl = document.getElementById('set-default-interaction-mode');
      const ttlEl = document.getElementById('set-approval-ttl');
      interEl.value = 'plan';
      interEl.dispatchEvent(new Event('change', { bubbles: true }));
      ttlEl.value = '45';
      ttlEl.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 140));
      const doubleSuccess = {
        savedInter: persistedStore.defaultInteractionMode,
        localInter: localSettings.defaultInteractionMode,
        uiInter: interEl.value,
        savedTtl: persistedStore.approvalTtlMin,
        localTtl: localSettings.approvalTtlMin,
        uiTtl: ttlEl.value,
        unlocked: !interEl.disabled && !ttlEl.disabled,
        planOverviewUpdated: (document.getElementById('security-policy-overview')?.textContent || '').includes('仅规划（Plan 优先'),
        errClearedAfterSuccess: Boolean(document.getElementById('security-policy-status')?.classList.contains('hidden')),
      };

      // 6D. Display-only checks: Plan + Autopilot precedence note, and merge-approval pill when requireMergeApproval=false
      localSettings = { ...baseSafeSettings, autopilotMode: true, defaultInteractionMode: 'plan' };
      secPanel.renderSettingsPanel();
      const planPrecedenceNote = document.getElementById('security-policy-relation-note')?.textContent?.trim() || '';

      localSettings = { ...baseSafeSettings, requireMergeApproval: false, autopilotMode: false };
      secPanel.renderSettingsPanel();
      const mergePillDisabled = document.getElementById('security-merge-approval-pill')?.textContent?.trim() || '';

      return {
        mergePillDefault,
        autopilotReverted,
        autopilotEnabledAgain,
        errBannerVisible,
        errBannerText,
        overviewStillSafe,
        rtReverted,
        midFlightLocked,
        midFlightPreservedPending,
        midFlightSavingText,
        mixedResult,
        doubleSuccess,
        planPrecedenceNote,
        mergePillDisabled,
      };
    })()`);

    assert.match(securityRollbackCheck.mergePillDefault, /配置：开启.*生效：需人工审批/);
    assert.equal(securityRollbackCheck.autopilotReverted, true, 'Failed autopilot save must revert checkbox to false');
    assert.equal(securityRollbackCheck.autopilotEnabledAgain, true);
    assert.equal(securityRollbackCheck.errBannerVisible, true);
    assert.match(securityRollbackCheck.errBannerText, /EACCES mock settings write denied/);
    assert.equal(securityRollbackCheck.overviewStillSafe, true, 'Failed save must NEVER show elevated policy as active');
    assert.equal(securityRollbackCheck.rtReverted, true, 'Failed runtime mode save must revert select value');

    assert.equal(securityRollbackCheck.midFlightLocked, true, 'In-flight security save must keep all security controls locked even after generic renderSettingsPanel');
    assert.equal(securityRollbackCheck.midFlightPreservedPending, true, 'Generic renderSettingsPanel must not overwrite pending security control values mid-flight');
    assert.match(securityRollbackCheck.midFlightSavingText, /正在保存/);

    assert.equal(securityRollbackCheck.mixedResult.savedAutopilot, true);
    assert.equal(securityRollbackCheck.mixedResult.localAutopilot, true, 'Succeeded first save must NEVER be dropped when second adjacent save fails');
    assert.equal(securityRollbackCheck.mixedResult.uiAutopilot, true, 'UI checkbox must reflect persisted autopilotMode=true');
    assert.equal(securityRollbackCheck.mixedResult.savedAutoAccept, false);
    assert.equal(securityRollbackCheck.mixedResult.localAutoAccept, false);
    assert.equal(securityRollbackCheck.mixedResult.uiAutoAccept, false, 'Failed second save must roll back cleanly');
    assert.equal(securityRollbackCheck.mixedResult.unlockedAfterMixed, true);
    assert.match(securityRollbackCheck.mixedResult.errAfterMixed, /Second write failed/);
    assert.equal(securityRollbackCheck.mixedResult.overviewReflectsAutopilot, true);
    assert.match(securityRollbackCheck.mixedResult.mergePillAutopilot, /配置：开启.*无人值守时普通任务自动合并/);

    assert.equal(securityRollbackCheck.doubleSuccess.savedInter, 'plan');
    assert.equal(securityRollbackCheck.doubleSuccess.localInter, 'plan');
    assert.equal(securityRollbackCheck.doubleSuccess.uiInter, 'plan');
    assert.equal(securityRollbackCheck.doubleSuccess.savedTtl, 45);
    assert.equal(securityRollbackCheck.doubleSuccess.localTtl, 45);
    assert.equal(securityRollbackCheck.doubleSuccess.uiTtl, '45');
    assert.equal(securityRollbackCheck.doubleSuccess.unlocked, true);
    assert.equal(securityRollbackCheck.doubleSuccess.planOverviewUpdated, true);
    assert.equal(securityRollbackCheck.doubleSuccess.errClearedAfterSuccess, true);

    assert.match(securityRollbackCheck.planPrecedenceNote, /Plan 优先/);
    assert.match(securityRollbackCheck.mergePillDisabled, /配置：关闭.*生效：普通任务自动合并/);

    metrics.checks = {
      emptyTeamDirectNav: true,
      busyToggleLocked: true,
      teamDomReused: true,
      rolesAsyncFocusSelectionPreserved: true,
      tomSelectStaysOpenAcrossRefresh: true,
      confirmDialogPreserved: true,
      roleSaveFailRetrySucceeded: true,
      securitySaveFailRollback: true,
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
