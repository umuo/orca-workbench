(function initSettingsPanel(root) {
  'use strict';

  const ACP_PRESETS = {
    codex: { id: 'codex-custom', name: 'Codex ACP (Custom)', vendor: 'OpenAI', cmd: 'codex-acp', args: '', mode: 'read-only' },
    claude: { id: 'claude-custom', name: 'Claude Code ACP', vendor: 'Anthropic', cmd: 'claude-code-acp', args: '', mode: 'read-only' },
    antigravity: { id: 'antigravity-custom', name: 'Antigravity ACP', vendor: 'Google', cmd: 'agy', args: 'acp', mode: 'read-only' },
    opencode: { id: 'opencode-custom', name: 'OpenCode ACP', vendor: 'OpenCode', cmd: 'opencode', args: 'acp', mode: 'read-only' },
  };

  const PLUGIN_KIND_LABELS = {
    code: '代码插件',
    'skill-pack': 'SKILL.md 插件包',
    view: '工作区视图插件',
    hybrid: '混合插件',
  };

  const PLUGIN_STATUS_META = {
    enabled: { label: '已启用', cls: 'pill success' },
    disabled: { label: '已禁用', cls: 'pill' },
    ready: { label: '已禁用', cls: 'pill' },
    incompatible: { label: '版本不兼容', cls: 'pill danger' },
    duplicate: { label: '重复 ID', cls: 'pill danger' },
    invalid: { label: '配置无效', cls: 'pill danger' },
  };

  function createSettingsPanel({
    el,
    desktop,
    PROVIDER_HINTS,
    getAppSettings,
    setAppSettings,
    getLastModelSettings,
    setLastModelSettings,
    getAgents,
    getInstalledPlugins,
    getPendingPluginToggleKeys,
    applyPluginSnapshot,
    refreshPlugins,
    applyAppearance,
    cancelFadeAnimation,
    runSubtleFadeIn,
    renderRecentProjects,
    normalizeRuntimeModeValue,
    normalizeInteractionModeValue,
    syncComposerModeControls,
    createTomSelectForModel,
    populateAgentModelSelectElement,
    syncModelTomSelect,
    populateDuoSelectElement,
    getAllDuoPresets,
    setDuoConfig,
    saveDuoConfigLocal,
    setExecutionMode,
    renderExecutionModePill,
    refreshDuoPresets,
    refreshComposerModels,
    displayDrafts,
    notifyPluginViewSubscribers,
    getCurrentPluginHostContext,
    cleanIpcError,
    switchView,
    scan,
    agentAuthFlows,
    agentAuthDraftCodes,
    getAgyCliInstallState,
    setAgyCliInstallState,
    getAgyCliAvailability,
    setAgyCliAvailability,
  }) {
    let toastTimer = null;
    let modelFetchSeq = 0;
    let modelTestSeq = 0;
    let activeTestSeq = 0;
    let modelFormEditVersion = 0;
    let hasLoadedModelForm = false;
    let isSavingModel = false;
    let isClearingKey = false;
    let modelFormDirty = false;
    let modelInputUserDirty = false;
    let activeSettingsSection = 'general';
    let returnToModelsFromAgents = false;
    let lastAcpExecutableCount = null;
    let pendingDeleteAgentId = null;
    let securitySaveSeq = 0;
    let securityPendingCount = 0;
    let securitySaveQueue = Promise.resolve();
    const pendingSecurityValues = new Map();
    const cliCommandHintByAgent = new Map();
    const settingsAgentModelPickers = [];
    let setDuoLeadModelPicker = null;
    let setDuoBuilderModelPicker = null;
    let setDuoNewLeadModelPicker = null;
    let setDuoNewBuilderModelPicker = null;

    function showSettingsToast(text = '✓ 已保存') {
      const node = el('settings-toast');
      if (!node) return;
      node.textContent = text;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { node.textContent = ''; }, 1800);
    }

    function renderInspectorPolicySummary() {
      const kv = el('ins-policy-kv');
      if (!kv) return;
      const appSettings = getAppSettings();
      const rows = [
        ['并发上限', `${appSettings.maxConcurrency} 个活动子任务`],
        ['最大委派深度', `${appSettings.maxDelegationDepth} 层`],
        ['自动重试 / 修复', `最多 ${appSettings.maxRetriesPerTask} 次 / ${appSettings.maxRepairRounds} 轮`],
        ['默认执行模式', appSettings.defaultTaskMode === 'workspace-write' ? '隔离 Worktree' : '只读'],
        ['Git 自动推送', '禁止（需人工合并审批）'],
        ['ACP 合规保护', `单账号并发 ${appSettings.acpMaxConcurrencyPerAgent ?? 1} · ≤${appSettings.acpMaxRequestsPerHour ?? 30}次/时 · 熔断 ${appSettings.acpCooldownOnRateLimitMin ?? 15}m`],
      ];
      kv.replaceChildren();
      for (const [k, v] of rows) {
        const div = document.createElement('div');
        const dt = document.createElement('dt');
        dt.textContent = k;
        const dd = document.createElement('dd');
        dd.textContent = v;
        div.append(dt, dd);
        kv.append(div);
      }
    }

    const SECURITY_RUNTIME_MODE_LABELS = {
      'approval-required': '监督（只读放行，其余逐条确认）',
      'auto-accept-edits': '自动改文件（改文件放行，命令确认）',
      auto: '自动（常规命令放行，高危确认）',
      'full-access': '完全放行（硬红线仍需确认）',
    };

    const SECURITY_CONTROL_BINDINGS = [
      { id: 'set-default-runtime-mode', key: 'defaultRuntimeMode', kind: 'select', read: s => normalizeRuntimeModeValue(s.defaultRuntimeMode) },
      { id: 'set-default-interaction-mode', key: 'defaultInteractionMode', kind: 'select', read: s => normalizeInteractionModeValue(s.defaultInteractionMode) },
      { id: 'set-autopilot-mode', key: 'autopilotMode', kind: 'checkbox', read: s => Boolean(s.autopilotMode) },
      { id: 'set-auto-accept-delivery', key: 'autoAcceptDelivery', kind: 'checkbox', read: s => Boolean(s.autoAcceptDelivery) },
      { id: 'set-approval-ttl', key: 'approvalTtlMin', kind: 'input', read: s => String(s.approvalTtlMin) },
      { id: 'set-cancel-grace', key: 'cancelGraceSec', kind: 'input', read: s => String(s.cancelGraceSec) },
      { id: 'set-acp-max-concurrency', key: 'acpMaxConcurrencyPerAgent', kind: 'input', read: s => String(s.acpMaxConcurrencyPerAgent ?? 1) },
      { id: 'set-acp-min-interval', key: 'acpMinIntervalSec', kind: 'input', read: s => String(s.acpMinIntervalSec ?? 3) },
      { id: 'set-acp-max-rph', key: 'acpMaxRequestsPerHour', kind: 'input', read: s => String(s.acpMaxRequestsPerHour ?? 30) },
      { id: 'set-acp-cooldown-min', key: 'acpCooldownOnRateLimitMin', kind: 'input', read: s => String(s.acpCooldownOnRateLimitMin ?? 15) },
    ];

    function showSecurityPolicyStatus(text = '', { error = false } = {}) {
      const node = el('security-policy-status');
      if (!node) return;
      node.textContent = text;
      node.classList.toggle('is-error', Boolean(error && text));
      node.classList.toggle('hidden', !text);
    }

    function syncSecurityControlsLockState() {
      const locked = securityPendingCount > 0;
      for (const spec of SECURITY_CONTROL_BINDINGS) {
        const node = el(spec.id);
        if (node) node.disabled = locked;
      }
    }

    function syncSecurityPolicyControls({ respectPending = true } = {}) {
      const appSettings = getAppSettings();
      for (const spec of SECURITY_CONTROL_BINDINGS) {
        const node = el(spec.id);
        if (!node) continue;
        const pending = respectPending ? pendingSecurityValues.get(spec.key) : null;
        if (spec.kind === 'checkbox') {
          node.checked = pending ? Boolean(pending.value) : Boolean(spec.read(appSettings));
        } else {
          node.value = pending ? String(pending.value) : String(spec.read(appSettings));
        }
      }
      syncSecurityControlsLockState();
    }

    function renderSecurityPolicySummary() {
      const appSettings = getAppSettings();
      const runtimeMode = normalizeRuntimeModeValue(appSettings.defaultRuntimeMode);
      const interactionMode = normalizeInteractionModeValue(appSettings.defaultInteractionMode);
      const autopilot = Boolean(appSettings.autopilotMode);
      const autoAccept = Boolean(appSettings.autoAcceptDelivery);
      const requireMerge = appSettings.requireMergeApproval !== false;

      const mergePill = el('security-merge-approval-pill');
      if (mergePill) {
        if (requireMerge && !autopilot) {
          mergePill.textContent = '配置：开启 · 生效：需人工审批';
          mergePill.className = 'pill info';
        } else if (requireMerge && autopilot) {
          mergePill.textContent = '配置：开启 · 无人值守时普通任务自动合并（/orchestration 仍审批）';
          mergePill.className = 'pill warn';
        } else {
          mergePill.textContent = '配置：关闭 · 生效：普通任务自动合并（/orchestration 仍审批）';
          mergePill.className = 'pill warn';
        }
      }

      const relationNote = el('security-policy-relation-note');
      if (relationNote) {
        let noteText = '';
        let tone = '';
        if (autopilot && interactionMode === 'plan') {
          noteText = 'Plan 优先：尽管开启了无人值守，默认交互模式为「仅规划（Plan）」时仍阻止写文件与命令，不会提升为完全放行。';
          tone = 'info';
        } else if (autopilot) {
          noteText = '无人值守已开启：新建非 Plan 会话、普通委派与 Duo 将提升为完全放行、无冲突自动本地合并并隐含自动验收；原生 /orchestration 与硬红线仍强制人工确认。';
          tone = 'warn';
        } else if (autoAccept) {
          noteText = '自动验收已开启：普通委派通过审查且无待审批后自动归档，合并审批仍遵循「工作区与 Git」设置；原生 /orchestration 仍需人工验收。';
          tone = 'info';
        }
        relationNote.textContent = noteText;
        relationNote.className = `security-inline-note${tone ? ` is-${tone}` : ''}${noteText ? '' : ' hidden'}`;
      }

      const overview = el('security-policy-overview');
      if (!overview) return;

      const effectivePerm = interactionMode === 'plan'
        ? '仅规划（Plan 优先，阻止改文件与命令）'
        : (autopilot
            ? `无人值守提升 → 完全放行（原默认：${SECURITY_RUNTIME_MODE_LABELS[runtimeMode] || runtimeMode}）`
            : (SECURITY_RUNTIME_MODE_LABELS[runtimeMode] || runtimeMode));
      const permTone = interactionMode === 'plan'
        ? 'info'
        : (autopilot || runtimeMode === 'full-access' ? 'warn' : 'ok');

      const effectiveMerge = autopilot
        ? '普通任务自动本地合并（脏工作区/冲突降级审批）'
        : (requireMerge ? '需人工确认合并' : '普通任务自动本地合并（冲突降级审批）');
      const mergeTone = (!autopilot && requireMerge) ? 'ok' : 'warn';

      const effectiveAccept = (autopilot || autoAccept)
        ? (autopilot && !autoAccept ? '由无人值守自动验收（检查通过后）' : '通过检查后自动验收归档')
        : '需人工验收确认';
      const acceptTone = (autopilot || autoAccept) ? 'warn' : 'ok';

      const items = [
        { k: '当前默认权限', v: effectivePerm, tone: permTone },
        { k: '本地合并审批', v: effectiveMerge, tone: mergeTone },
        { k: '工程交付验收', v: effectiveAccept, tone: acceptTone },
        {
          k: '作用范围与 /orchestration 例外',
          v: '默认作用于新会话、普通委派与 Duo（会话底部可临时覆盖）。原生 /orchestration 强制禁用无人值守，合并与验收始终人工确认；git push / 越界写入 / 破坏性清除永不自动放行。',
          tone: 'scope',
          wide: true,
        },
      ];

      overview.replaceChildren(...items.map(item => {
        const cell = document.createElement('div');
        cell.className = `security-overview-cell${item.wide ? ' is-wide' : ''}`;
        const labelEl = document.createElement('span');
        labelEl.className = 'security-overview-label';
        labelEl.textContent = item.k;
        const valEl = document.createElement('span');
        valEl.className = `security-overview-value is-${item.tone}`;
        valEl.textContent = item.v;
        cell.append(labelEl, valEl);
        return cell;
      }));
    }

    function updateSecurityPolicySetting(patch, { label = '安全策略' } = {}) {
      const reqSeq = ++securitySaveSeq;
      const patchKeys = Object.keys(patch || {});
      const startingFreshBurst = securityPendingCount === 0;
      securityPendingCount += 1;
      for (const key of patchKeys) {
        pendingSecurityValues.set(key, { value: patch[key], seq: reqSeq });
      }
      syncSecurityControlsLockState();
      if (startingFreshBurst || !el('security-policy-status')?.classList.contains('is-error')) {
        showSecurityPolicyStatus(`正在保存「${label}」…`);
      }

      const runTask = async () => {
        try {
          const saved = await desktop.saveSettings(patch);
          setAppSettings(saved);
          for (const key of patchKeys) {
            if (pendingSecurityValues.get(key)?.seq === reqSeq) {
              pendingSecurityValues.delete(key);
            }
          }
          applyAppearance(saved);
          renderSettingsPanel();
          displayDrafts();
          notifyPluginViewSubscribers({ type: 'host.context_changed', context: getCurrentPluginHostContext() });
          if (securityPendingCount <= 1) {
            if (!el('security-policy-status')?.classList.contains('is-error')) {
              showSecurityPolicyStatus('');
            }
            showSettingsToast('✓ 已保存');
          }
          return saved;
        } catch (err) {
          for (const key of patchKeys) {
            if (pendingSecurityValues.get(key)?.seq === reqSeq) {
              pendingSecurityValues.delete(key);
            }
          }
          syncSecurityPolicyControls();
          renderSecurityPolicySummary();
          syncComposerModeControls();
          const detail = cleanIpcError(err, '写入配置失败');
          showSecurityPolicyStatus(`保存「${label}」失败（${detail}），已恢复为当前生效策略。`, { error: true });
          showSettingsToast('保存失败，已恢复原值');
          return getAppSettings();
        } finally {
          securityPendingCount = Math.max(0, securityPendingCount - 1);
          if (securityPendingCount === 0) {
            syncSecurityPolicyControls({ respectPending: false });
            renderSecurityPolicySummary();
            syncComposerModeControls();
            const statusEl = el('security-policy-status');
            if (statusEl && !statusEl.classList.contains('is-error') && !statusEl.classList.contains('hidden')) {
              showSecurityPolicyStatus('');
            }
          } else {
            syncSecurityControlsLockState();
          }
        }
      };

      const nextPromise = securitySaveQueue.then(runTask, runTask);
      securitySaveQueue = nextPromise.catch(() => {});
      return nextPromise;
    }

    function ensureDuoSettingsModelPickers() {
      if (!setDuoLeadModelPicker && el('set-duo-lead-model')) {
        setDuoLeadModelPicker = createTomSelectForModel(el('set-duo-lead-model'), val => {
          void updateAppSettings({ duoDefaultLeadModel: val });
        });
      }
      if (!setDuoBuilderModelPicker && el('set-duo-builder-model')) {
        setDuoBuilderModelPicker = createTomSelectForModel(el('set-duo-builder-model'), val => {
          void updateAppSettings({ duoDefaultBuilderModel: val });
        });
      }
      if (!setDuoNewLeadModelPicker && el('set-duo-new-lead-model')) {
        setDuoNewLeadModelPicker = createTomSelectForModel(el('set-duo-new-lead-model'), () => {}, {
          placeholder: '主导者模型（可选）',
        });
      }
      if (!setDuoNewBuilderModelPicker && el('set-duo-new-builder-model')) {
        setDuoNewBuilderModelPicker = createTomSelectForModel(el('set-duo-new-builder-model'), () => {}, {
          placeholder: '施工方模型（可选）',
        });
      }
    }

    function renderDuoSettingsSection() {
      const appSettings = getAppSettings();
      const agents = getAgents() || [];
      populateDuoSelectElement(el('set-duo-lead'), appSettings.duoDefaultLeadAgentId || '', {
        includeEmptyOption: true,
        availableOnly: false,
      });
      populateDuoSelectElement(el('set-duo-builder'), appSettings.duoDefaultBuilderAgentId || '', {
        includeEmptyOption: true,
        availableOnly: false,
      });
      const prevNewLead = el('set-duo-new-lead')?.value || '';
      const prevNewBuilder = el('set-duo-new-builder')?.value || '';
      populateDuoSelectElement(el('set-duo-new-lead'), prevNewLead, {
        includeEmptyOption: true,
        availableOnly: true,
      });
      populateDuoSelectElement(el('set-duo-new-builder'), prevNewBuilder, {
        includeEmptyOption: true,
        availableOnly: true,
      });
      ensureDuoSettingsModelPickers();

      const defaultLeadProfile = agents.find(a => a.id === (appSettings.duoDefaultLeadAgentId || '')) || null;
      const defaultBuilderProfile = agents.find(a => a.id === (appSettings.duoDefaultBuilderAgentId || '')) || null;
      syncModelTomSelect(setDuoLeadModelPicker, el('set-duo-lead-model'), defaultLeadProfile, appSettings.duoDefaultLeadModel || '');
      syncModelTomSelect(setDuoBuilderModelPicker, el('set-duo-builder-model'), defaultBuilderProfile, appSettings.duoDefaultBuilderModel || '');

      const newLeadProfile = agents.find(a => a.id === (el('set-duo-new-lead')?.value || '')) || null;
      const newBuilderProfile = agents.find(a => a.id === (el('set-duo-new-builder')?.value || '')) || null;
      syncModelTomSelect(setDuoNewLeadModelPicker, el('set-duo-new-lead-model'), newLeadProfile, el('set-duo-new-lead-model')?.value || '');
      syncModelTomSelect(setDuoNewBuilderModelPicker, el('set-duo-new-builder-model'), newBuilderProfile, el('set-duo-new-builder-model')?.value || '');

      if (el('set-duo-max-rounds')) {
        el('set-duo-max-rounds').value = String(appSettings.duoDefaultMaxRounds || 4);
      }

      const listEl = el('set-duo-presets-list');
      if (!listEl) return;
      const presets = getAllDuoPresets();
      if (!presets.length) {
        const empty = document.createElement('div');
        empty.className = 'muted';
        empty.textContent = '暂无预设';
        listEl.replaceChildren(empty);
        return;
      }

      listEl.replaceChildren(...presets.map(preset => {
        const row = document.createElement('div');
        row.className = 'set-duo-preset-item';
        const info = document.createElement('div');
        info.className = 'set-duo-preset-info';
        const title = document.createElement('strong');
        title.textContent = preset.name + (preset.builtin ? '（内置）' : '');
        const leadLabel = agents.find(a => a.id === preset.leadAgentId)?.name || preset.leadAgentId;
        const builderLabel = agents.find(a => a.id === preset.builderAgentId)?.name || preset.builderAgentId;
        const leadModelNote = preset.leadModel ? ` (${preset.leadModel})` : '';
        const builderModelNote = preset.builderModel ? ` (${preset.builderModel})` : '';
        const sub = document.createElement('span');
        sub.textContent = `主导者：${leadLabel}${leadModelNote} · 施工方：${builderLabel}${builderModelNote} · 最多 ${preset.maxRounds || 4} 轮`;
        info.append(title, sub);
        row.append(info);

        const acts = document.createElement('div');
        acts.className = 'set-duo-preset-actions';
        const applyBtn = document.createElement('button');
        applyBtn.type = 'button';
        applyBtn.className = 'btn-secondary small';
        applyBtn.textContent = '设为当前';
        applyBtn.onclick = () => {
          setDuoConfig({
            leadAgentId: preset.leadAgentId,
            builderAgentId: preset.builderAgentId,
            leadModel: preset.leadModel || '',
            builderModel: preset.builderModel || '',
            maxRounds: preset.maxRounds || 4,
            acceptanceCriteria: preset.acceptanceCriteria || '',
            presetId: preset.id,
          });
          saveDuoConfigLocal();
          setExecutionMode('duo');
          try { root.localStorage?.setItem('super-agent.executionMode', 'duo'); } catch {}
          renderExecutionModePill();
          showSettingsToast(`已应用预设「${preset.name}」`);
        };
        acts.append(applyBtn);

        if (!preset.builtin) {
          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'btn-secondary small';
          editBtn.textContent = '编辑';
          editBtn.onclick = () => {
            if (el('set-duo-new-name')) el('set-duo-new-name').value = preset.name;
            if (el('set-duo-new-lead')) el('set-duo-new-lead').value = preset.leadAgentId;
            if (el('set-duo-new-builder')) el('set-duo-new-builder').value = preset.builderAgentId;
            ensureDuoSettingsModelPickers();
            const lProfile = agents.find(a => a.id === preset.leadAgentId) || null;
            const bProfile = agents.find(a => a.id === preset.builderAgentId) || null;
            syncModelTomSelect(setDuoNewLeadModelPicker, el('set-duo-new-lead-model'), lProfile, preset.leadModel || '');
            syncModelTomSelect(setDuoNewBuilderModelPicker, el('set-duo-new-builder-model'), bProfile, preset.builderModel || '');
            if (el('set-duo-new-rounds')) el('set-duo-new-rounds').value = String(preset.maxRounds || 4);
            const addBtn = el('set-duo-add-preset-btn');
            if (addBtn) {
              addBtn.dataset.editingPresetId = preset.id;
              addBtn.textContent = '保存修改';
            }
          };

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn-danger-ghost small';
          delBtn.textContent = '删除';
          delBtn.onclick = async () => {
            const nextPresets = (appSettings.duoPresets || []).filter(p => p.id !== preset.id);
            await updateAppSettings({ duoPresets: nextPresets });
            await refreshDuoPresets();
          };
          acts.append(editBtn, delBtn);
        }

        row.append(acts);
        return row;
      }));
    }

    function renderSettingsPanel() {
      const appSettings = getAppSettings();
      for (const btn of el('seg-theme').querySelectorAll('button')) {
        btn.classList.toggle('active', btn.dataset.val === appSettings.theme);
      }
      for (const btn of el('seg-density').querySelectorAll('button')) {
        btn.classList.toggle('active', btn.dataset.val === appSettings.density);
      }
      el('set-auto-expand').checked = Boolean(appSettings.autoExpandOutput);
      el('set-confirm-quit').checked = Boolean(appSettings.confirmOnQuit);
      if (el('set-desktop-notifications')) {
        el('set-desktop-notifications').checked = appSettings.desktopNotifications !== false;
      }
      if (el('set-notify-unfocused')) {
        el('set-notify-unfocused').checked = appSettings.notifyOnlyWhenUnfocused !== false;
        el('set-notify-unfocused').disabled = appSettings.desktopNotifications === false;
      }
      if (el('set-dock-badge')) {
        el('set-dock-badge').checked = appSettings.dockBadgeEnabled !== false;
      }

      el('set-plan-timeout').value = String(appSettings.planningTimeoutSec);
      el('set-max-concurrency').value = String(appSettings.maxConcurrency);
      el('set-max-depth').value = String(appSettings.maxDelegationDepth);
      el('set-max-retries').value = String(appSettings.maxRetriesPerTask);
      el('set-max-repairs').value = String(appSettings.maxRepairRounds);
      el('set-max-tasks').value = String(appSettings.maxTasksPerRun);
      el('set-task-timeout').value = String(appSettings.taskTimeoutSec);
      el('set-auto-dispatch').checked = Boolean(appSettings.autoDispatchReady);

      el('set-default-mode').value = appSettings.defaultTaskMode;
      syncComposerModeControls();
      el('set-wt-mode').value = appSettings.worktreeRootMode;
      el('set-wt-dir-desc').textContent = appSettings.worktreeRootMode === 'custom' && appSettings.customWorktreeDir
        ? `自定义目录：${appSettings.customWorktreeDir}`
        : '当前使用系统临时目录（tmpdir/super-agent-worktrees）';
      el('set-protect-dirty').checked = Boolean(appSettings.protectDirtyWorktree);
      el('set-require-merge-approval').checked = Boolean(appSettings.requireMergeApproval);
      el('set-preserve-failed').checked = Boolean(appSettings.preserveFailedWorktree);

      syncSecurityPolicyControls();
      renderInspectorPolicySummary();
      renderSecurityPolicySummary();
      renderRecentProjects();
      renderDuoSettingsSection();
    }

    async function updateAppSettings(patch) {
      try {
        const saved = await desktop.saveSettings(patch);
        setAppSettings(saved);
        applyAppearance(saved);
        renderSettingsPanel();
        displayDrafts();
        notifyPluginViewSubscribers({ type: 'host.context_changed', context: getCurrentPluginHostContext() });
        showSettingsToast('✓ 已保存');
        return saved;
      } catch {
        showSettingsToast('保存失败');
        return getAppSettings();
      }
    }

    function getCurrentFormSnapshot() {
      const provider = el('sm-provider')?.value || 'openai';
      const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
      return {
        provider,
        model: String(el('sm-model')?.value || '').trim(),
        baseUrl: hint.showUrl ? String(el('sm-base-url')?.value || '').trim() : '',
        apiMode: hint.showApiMode ? (el('sm-api-mode')?.value || hint.defaultApiMode) : hint.defaultApiMode,
      };
    }

    function isModelFormDirtyAgainstSaved(settings = getLastModelSettings()) {
      if (!settings) return false;
      const cur = getCurrentFormSnapshot();
      const savedProvider = settings.provider || 'openai';
      const savedHint = PROVIDER_HINTS[savedProvider] || PROVIDER_HINTS.openai;
      const savedModel = String(settings.model || '').trim();
      const savedBaseUrl = savedHint.showUrl ? String(settings.baseUrl || '').trim() : '';
      const savedApiMode = savedHint.showApiMode ? (settings.apiMode || savedHint.defaultApiMode) : savedHint.defaultApiMode;
      return cur.provider !== savedProvider
        || cur.model !== savedModel
        || cur.baseUrl !== savedBaseUrl
        || cur.apiMode !== savedApiMode;
    }

    function getProviderKeyReady(settings, provider) {
      const statuses = settings?.providerStatuses || {};
      const info = statuses[provider] || null;
      if (provider === 'acp') {
        const avail = info?.availableCount ?? lastAcpExecutableCount ?? 0;
        return Boolean((settings?.provider === 'acp' && settings?.hasKey) || avail > 0);
      }
      if (info && typeof info.hasKey === 'boolean') return info.hasKey;
      if (settings?.provider === provider) return Boolean(settings.hasKey);
      return false;
    }

    const SHORT_PROVIDER_LABELS = {
      openai: 'OpenAI',
      anthropic: 'Anthropic',
      deepseek: 'DeepSeek',
      'openai-compatible': '兼容 API',
    };

    function isSavedModelConfigReady(settings = getLastModelSettings()) {
      const s = settings || {};
      const provider = s.provider || 'openai';
      return Boolean(String(s.model || '').trim())
        && (Boolean(s.hasKey) || (provider === 'openai-compatible' && Boolean(s.isLoopback)));
    }

    function syncModelActionButtons(settings = getLastModelSettings()) {
      const s = settings || {};
      const mutating = isSavingModel || isClearingKey;
      const testing = activeTestSeq > 0 && activeTestSeq === modelTestSeq;
      const formProvider = el('sm-provider')?.value || s.provider || 'openai';
      const formHint = PROVIDER_HINTS[formProvider] || PROVIDER_HINTS.openai;
      const formIsAcp = formProvider === 'acp';
      const providerInfo = s.providerStatuses?.[formProvider] || null;
      const formKeySource = providerInfo?.source
        || ((s.provider === formProvider && s.hasKey) ? 'keychain' : 'none');

      if (el('sm-save')) el('sm-save').disabled = mutating;
      if (el('sm-enter-key')) {
        const enterTitle = `录入或更新 ${formHint.label} API Key（将同时保存当前表单中的提供方、模型与 Base URL）`;
        el('sm-enter-key').disabled = mutating;
        el('sm-enter-key').title = enterTitle;
        el('sm-enter-key').setAttribute('aria-label', enterTitle);
      }
      if (el('sm-test')) el('sm-test').disabled = mutating || testing;

      const clearBtn = el('sm-clear-key');
      if (clearBtn) {
        const shortLabel = SHORT_PROVIDER_LABELS[formProvider] || formHint.label;
        const hasKeychainKey = !formIsAcp && formKeySource === 'keychain';
        clearBtn.textContent = `清除 ${shortLabel} 密钥`;
        clearBtn.classList.toggle('hidden', !hasKeychainKey);
        clearBtn.disabled = mutating || !hasKeychainKey;
        const clearTitle = formKeySource === 'env'
          ? `当前 ${formHint.label} 密钥由环境变量${providerInfo?.envVar ? `（${providerInfo.envVar}）` : ''}提供，应用内无法删除`
          : `仅清除 ${formHint.label} 保存在本机钥匙串中的 API Key，不影响环境变量与其他未保存表单项`;
        clearBtn.title = clearTitle;
        clearBtn.setAttribute('aria-label', clearTitle);
      }
    }

    function markModelFormEdited() {
      modelFormEditVersion += 1;
      modelTestSeq += 1;
      syncModelActionButtons();
    }

    function syncModelEffectiveAndNextStep(settings = getLastModelSettings()) {
      const s = settings || {};
      const savedProvider = s.provider || 'openai';
      const savedHint = PROVIDER_HINTS[savedProvider] || PROVIDER_HINTS.openai;
      const savedIsAcp = savedProvider === 'acp';
      const savedModel = String(s.model || '').trim();
      const savedReady = isSavedModelConfigReady(s);
      const savedProviderInfo = s.providerStatuses?.[savedProvider] || null;

      const dot = el('sm-effective-dot');
      const summary = el('sm-effective-summary');
      const dirtyBadge = el('sm-dirty-badge');
      const dirty = isModelFormDirtyAgainstSaved(s);
      modelFormDirty = dirty;

      if (dot) {
        dot.classList.toggle('is-ready', savedReady);
        dot.classList.toggle('is-pending', !savedReady);
      }
      if (summary) {
        let text;
        if (!savedReady) {
          if (savedIsAcp) {
            text = savedModel
              ? `当前生效：本地 ACP · ${s.acpAgent?.name || savedModel}（尚未检测到可执行 CLI · 未就绪）`
              : '当前生效：本地 ACP（尚未选择主 Agent · 未就绪）';
          } else if (!savedModel && s.hasKey) {
            const keyNote = savedProviderInfo?.source === 'env' ? '环境变量密钥' : '密钥已存';
            text = `当前生效：${savedHint.label}（${keyNote}，尚未填写模型 · 未就绪）`;
          } else if (savedModel && !s.hasKey) {
            text = `当前生效：${savedHint.label} · ${savedModel}（缺少密钥 · 未就绪）`;
          } else {
            text = '当前生效：尚未完成模型配置（未就绪）';
          }
        } else if (savedIsAcp) {
          const acpLabel = s.acpAgent?.name || savedModel;
          const acpModel = s.acpAgent?.model ? ` · ${s.acpAgent.model}` : '';
          text = `当前生效：本地 ACP · ${acpLabel}${acpModel}（免 Key）`;
        } else {
          const keyNote = s.hasKey
            ? (savedProviderInfo?.source === 'env' ? '环境变量密钥' : '密钥已存')
            : '本机环回免 Key';
          text = `当前生效：${savedHint.label} · ${savedModel}（${keyNote}）`;
        }
        summary.textContent = text;
        summary.title = text;
      }
      if (dirtyBadge) {
        dirtyBadge.textContent = dirty ? '未保存更改' : (savedReady ? '已生效' : '未就绪');
        dirtyBadge.className = 'pill sm-dirty-badge ' + (dirty ? 'warn' : (savedReady ? 'success' : ''));
      }

      const formProvider = el('sm-provider')?.value || savedProvider;
      const formHint = PROVIDER_HINTS[formProvider] || PROVIDER_HINTS.openai;
      const formIsAcp = formProvider === 'acp';
      const formModel = String(el('sm-model')?.value || '').trim();
      const formUrl = String(el('sm-base-url')?.value || '').trim();
      const formUrlLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(formUrl);
      const formHasKey = getProviderKeyReady(s, formProvider);
      const acpCount = lastAcpExecutableCount !== null
        ? lastAcpExecutableCount
        : (s.providerStatuses?.acp?.availableCount ?? (getAgents() || []).filter(a => a.nativeAcp && a.canExecute).length);

      syncModelActionButtons(s);

      const nextBox = el('sm-next-step');
      const nextText = el('sm-next-step-text');
      const gotoAgentsBtn = el('sm-goto-agents-btn');
      if (nextBox && nextText && gotoAgentsBtn) {
        if (formIsAcp && acpCount === 0) {
          nextText.textContent = '本机尚无可执行 ACP Agent：请先前往「本地 Agent」添加并检测/登录 CLI，再返回此处完成保存。';
          gotoAgentsBtn.classList.remove('hidden');
          nextBox.classList.remove('hidden');
        } else if (!formIsAcp && !formHasKey && !(formProvider === 'openai-compatible' && formUrlLoopback)) {
          nextText.textContent = `下一步：点击下方「录入 API Key」保存 ${formHint.label} 密钥（会同时保存当前表单中的提供方、模型与 Base URL）；若未填写模型，请随后补全并保存。`;
          gotoAgentsBtn.classList.add('hidden');
          nextBox.classList.remove('hidden');
        } else if (!formModel) {
          nextText.textContent = formIsAcp
            ? '下一步：从可用列表中选择一个可执行 ACP Agent，然后点击「保存配置」。'
            : '下一步：从下拉列表选择或手动输入模型 ID，然后点击「保存配置」。';
          gotoAgentsBtn.classList.add('hidden');
          nextBox.classList.remove('hidden');
        } else if (dirty) {
          nextText.textContent = '当前表单包含未保存修改，点击「保存配置」后生效并用于对话与连接测试。';
          gotoAgentsBtn.classList.add('hidden');
          nextBox.classList.remove('hidden');
        } else {
          gotoAgentsBtn.classList.add('hidden');
          nextBox.classList.add('hidden');
        }
      }

      const modelInput = el('sm-model');
      if (modelInput) modelInput.title = modelInput.value || '';
      const modelSelect = el('sm-model-select');
      if (modelSelect) {
        const selOpt = modelSelect.options?.[modelSelect.selectedIndex];
        modelSelect.title = selOpt?.textContent || '';
      }
    }

    function syncSettingsModelFields(provider, preserveValues = true) {
      const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
      const isAcp = Boolean(hint.isAcp);
      el('sm-model').placeholder = hint.modelPlaceholder;
      el('sm-base-url').placeholder = hint.urlPlaceholder;
      el('sm-base-url').required = hint.requireUrl;
      el('sm-url-row').classList.toggle('hidden', !hint.showUrl);
      el('sm-api-row').classList.toggle('hidden', !hint.showApiMode);
      if (el('sm-model-id-row')) el('sm-model-id-row').classList.toggle('hidden', isAcp);
      el('sm-enter-key').classList.toggle('hidden', isAcp);
      if (el('sm-models-label')) {
        el('sm-models-label').textContent = isAcp ? '选择主 ACP Agent（免 API Key）' : '可用模型列表';
      }
      el('sm-test').textContent = isAcp ? '测试已生效握手' : '测试已生效连接';
      if (!preserveValues) {
        el('sm-api-mode').value = hint.defaultApiMode;
        if (!hint.showUrl) el('sm-base-url').value = '';
      }
      syncModelEffectiveAndNextStep();
    }

    function renderProviderSelectOptions(settings, selectedProvider) {
      const statuses = settings?.providerStatuses || {};
      const providerSelect = el('sm-provider');
      if (!providerSelect) return;
      const readyGroup = document.createElement('optgroup');
      readyGroup.label = '已就绪';
      const unconfiguredGroup = document.createElement('optgroup');
      unconfiguredGroup.label = '配置其他厂商';

      for (const [id, meta] of Object.entries(PROVIDER_HINTS)) {
        const info = statuses[id] || { hasKey: false, source: 'none' };
        const opt = document.createElement('option');
        opt.value = id;
        const isReadyProvider = info.hasKey || id === selectedProvider;
        const badge = info.source === 'acp'
          ? `免 Key · ${info.availableCount || 0} 个可用`
          : info.source === 'keychain'
            ? '已存 Keychain'
            : info.source === 'env'
              ? '环境变量'
              : (id === 'acp' ? '未添加可执行实例' : '未配置 Key');
        opt.textContent = `${meta.label}（${badge}）`;
        if (isReadyProvider) readyGroup.append(opt);
        else unconfiguredGroup.append(opt);
      }
      const groupsToMount = [];
      if (readyGroup.children.length) groupsToMount.push(readyGroup);
      if (unconfiguredGroup.children.length) groupsToMount.push(unconfiguredGroup);
      providerSelect.replaceChildren(...groupsToMount);
      providerSelect.value = selectedProvider;
    }

    function syncSettingsModelForm(settings, statusText) {
      const provider = settings.provider || 'openai';
      const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
      renderProviderSelectOptions(settings, provider);

      el('sm-model').value = settings.model || '';
      el('sm-base-url').value = settings.baseUrl || '';
      el('sm-api-mode').value = settings.apiMode || hint.defaultApiMode;
      modelInputUserDirty = false;
      modelFormDirty = false;
      syncSettingsModelFields(provider, true);
      el('sm-status').textContent = statusText;
      if (settings.model && [...el('sm-model-select').options].some(o => o.value === settings.model)) {
        el('sm-model-select').value = settings.model;
      }
      syncModelEffectiveAndNextStep(settings);
    }

    function displaySettings(settings, opts = {}) {
      setLastModelSettings(settings);
      const provider = settings.provider || 'openai';
      const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
      const isAcp = provider === 'acp';
      const isReady = Boolean(settings.model) && (settings.hasKey || (provider === 'openai-compatible' && settings.isLoopback));

      const dot = (el('composer-model-pill') || el('composer-source-pill'))?.querySelector('.pill-dot');
      if (dot) dot.classList.toggle('ready', isReady);
      if (isAcp) {
        const acpName = settings.acpAgent?.name || settings.model || '未选择';
        const acpModelLabel = settings.acpAgent?.model ? ` · ${settings.acpAgent.model}` : '';
        el('ins-model-summary').textContent =
          `驱动方式: 本地 ACP Agent（免 API Key）\n主 Agent: ${acpName}${acpModelLabel}\n状态: ${settings.hasKey ? '✓ 已就绪（复用本机 CLI 登录态）' : '未检测到可执行 ACP CLI'}`;
      } else {
        el('ins-model-summary').textContent =
          `提供方: ${hint.label}\n模型: ${settings.model || '未配置'}\n密钥: ${settings.hasKey ? '已安全配置' : (provider === 'openai-compatible' && settings.isLoopback ? '本机环回免 Key' : '未配置')}`;
      }

      const activeProviderInfo = settings.providerStatuses?.[provider] || null;
      const activeEnvName = activeProviderInfo?.envVar ? ` ${activeProviderInfo.envVar}` : '';
      const statusText = isAcp
        ? (isReady
            ? `已生效本地 ACP：${settings.acpAgent?.name || settings.model}${settings.acpAgent?.model ? ` · ${settings.acpAgent.model}` : ''}（免 API Key）`
            : '尚未启用可执行本地 ACP Agent（未就绪）')
        : settings.hasKey
          ? (!String(settings.model || '').trim()
              ? `${hint.label} 密钥已就绪，但尚未填写模型 ID（未就绪）`
              : activeProviderInfo?.source === 'env'
                ? `${hint.label} 正在使用环境变量${activeEnvName}提供的 API Key（应用内无法删除环境变量）`
                : `${hint.label} API Key 已安全保存（不回显明文）`)
          : provider === 'openai-compatible' && settings.isLoopback
            ? (String(settings.model || '').trim()
                ? '本机环回端点可免 Key 使用（如需鉴权可录入 API Key）'
                : '本机环回端点免 Key，请填写模型 ID 后保存生效（未就绪）')
            : `尚未配置 ${hint.label} API Key（未就绪）`;

      const shouldSyncForm = opts.forceSyncForm === true
        || (opts.preserveForm !== true && (!hasLoadedModelForm || !modelFormDirty));
      if (shouldSyncForm) {
        hasLoadedModelForm = true;
        modelTestSeq += 1;
        syncSettingsModelForm(settings, statusText);
      } else {
        const currentFormProvider = el('sm-provider')?.value || provider;
        renderProviderSelectOptions(settings, currentFormProvider);
        syncModelEffectiveAndNextStep(settings);
      }
      if (!opts.skipCatalogRefresh) {
        void refreshComposerModels();
      }
    }

    async function saveFromSettingsModels(replaceKey) {
      if (isSavingModel || isClearingKey) return null;
      if (!replaceKey && !el('settings-model-form').reportValidity()) return null;
      if (replaceKey && el('sm-base-url').required && !el('sm-base-url').reportValidity()) return null;
      const submitSnapshot = getCurrentFormSnapshot();
      const submitProvider = submitSnapshot.provider;
      const submitHint = PROVIDER_HINTS[submitProvider] || PROVIDER_HINTS.openai;
      if (!replaceKey && !submitSnapshot.model) {
        el('sm-status').textContent = '请先选择或填写模型 ID 后再保存配置（当前未就绪）。';
        return null;
      }

      const submitVersion = modelFormEditVersion;
      isSavingModel = true;
      modelTestSeq += 1;
      syncModelActionButtons();
      try {
        const saved = await desktop.saveModel({
          provider: submitSnapshot.provider,
          model: submitSnapshot.model,
          baseUrl: submitSnapshot.baseUrl,
          apiMode: submitSnapshot.apiMode,
          replaceKey,
        });
        const editedDuringSave = modelFormEditVersion !== submitVersion;
        const savedReady = isSavedModelConfigReady(saved);
        const savedHint = PROVIDER_HINTS[saved?.provider || submitProvider] || submitHint;
        const savedModel = String(saved?.model || '').trim();

        if (!editedDuringSave) {
          modelFormDirty = false;
          modelInputUserDirty = false;
          displaySettings(saved, { forceSyncForm: true });
          if (savedReady) {
            showSettingsToast(replaceKey ? '✓ 密钥与配置已保存并生效' : '✓ 配置已保存并生效');
          } else {
            const notReadyReason = saved?.provider === 'acp'
              ? '已保存本地 ACP 选择，但未检测到可执行 CLI（未就绪）'
              : !savedModel
                ? `${savedHint.label} 密钥及提供方已保存，但模型 ID 为空（未就绪）；请补全模型后保存。`
                : `已保存 ${savedHint.label} · ${savedModel}，但缺少 API Key（未就绪）；请先录入 API Key。`;
            el('sm-status').textContent = notReadyReason;
            showSettingsToast(replaceKey ? '✓ 密钥已保存（未就绪，请补全模型）' : '已保存配置（未就绪）');
          }
        } else {
          displaySettings(saved, { preserveForm: true });
          showSettingsToast(savedReady
            ? (replaceKey ? '✓ 上一次密钥与配置已保存（表单含新修改）' : '✓ 上一次提交已保存（表单含新修改）')
            : (replaceKey ? '✓ 上一次密钥已保存（未就绪，表单含新修改）' : '上一次提交已保存（未就绪，表单含新修改）'));
        }

        const stillSameProviderAndUrl = el('sm-provider')?.value === submitProvider
          && (submitHint.showUrl ? String(el('sm-base-url')?.value || '').trim() : '') === submitSnapshot.baseUrl;
        if (replaceKey && stillSameProviderAndUrl) {
          void loadProviderModels({ autoSelect: false });
        }
        return saved;
      } catch (error) {
        if (modelFormEditVersion === submitVersion) {
          const msg = String(error?.message || '');
          el('sm-status').textContent = msg.includes('KEY_ENTRY_CANCELLED')
            ? '已取消密钥录入，原有表单内容已保留'
            : msg.includes('INSECURE_BASE_URL')
              ? 'Base URL 仅允许 https:// 或本机环回 http://127.0.0.1'
              : msg.includes('INVALID_BASE_URL')
                ? '请填写合法的 Base URL'
                : '保存失败，请核对配置或系统钥匙串后重试（表单内容已保留）。';
        }
        return null;
      } finally {
        isSavingModel = false;
        syncModelActionButtons();
        syncModelEffectiveAndNextStep();
      }
    }

    async function loadProviderModels({ autoSelect = false, refresh = false } = {}) {
      const seq = ++modelFetchSeq;
      const provider = el('sm-provider').value;
      const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
      const baseUrl = hint.showUrl ? el('sm-base-url').value.trim() : '';
      const select = el('sm-model-select');
      const hintEl = el('sm-models-hint');

      el('sm-refresh-models').disabled = true;
      hintEl.textContent = provider === 'acp'
        ? '正在检测本机可执行 ACP Agent 列表…'
        : `正在从 ${hint.label} 获取可用模型列表…`;

      const isRequestStillCurrent = () => {
        if (seq !== modelFetchSeq) return false;
        if (el('sm-provider')?.value !== provider) return false;
        const currentBaseUrl = hint.showUrl ? String(el('sm-base-url')?.value || '').trim() : '';
        return currentBaseUrl === baseUrl;
      };

      try {
        const res = await desktop.listModels({ provider, baseUrl, refresh });
        if (!isRequestStillCurrent()) return;

        if (!res.ok) {
          if (provider === 'acp') lastAcpExecutableCount = 0;
          select.replaceChildren();
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = res.error === 'SUPERVISOR_KEY_REQUIRED'
            ? '请先录入 API Key 后拉取模型列表'
            : '拉取失败（可点击刷新重试或手动填写）';
          select.append(opt);
          hintEl.textContent = res.error === 'SUPERVISOR_KEY_REQUIRED'
            ? `尚未配置 ${hint.label} API Key：请先点击「录入 API Key」，保存后可自动获取列表，或直接手动填写模型 ID。`
            : `拉取失败（${res.status ? `HTTP ${res.status} · ` : ''}${res.error || '请检查地址或密钥'}），可点击「刷新」重试或手动填写模型 ID。`;
          syncModelEffectiveAndNextStep();
          return;
        }

        const models = res.models || [];
        const executableCount = provider === 'acp' ? models.filter(m => m.canExecute).length : models.length;
        if (provider === 'acp') lastAcpExecutableCount = executableCount;
        const currentModel = el('sm-model').value.trim();
        select.replaceChildren();
        if (!models.length) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = provider === 'acp'
            ? '本机暂未添加可执行 ACP Agent'
            : '接口返回空列表，可手动填写模型 ID';
          select.append(opt);
          hintEl.textContent = provider === 'acp'
            ? '未检测到可执行本地 ACP Agent，可点击上方「前往本地 Agent」添加或检测。'
            : '接口已连通但未返回模型条目，请直接在下方手动输入模型 ID，或点击「刷新」重试。';
          syncModelEffectiveAndNextStep();
          return;
        }

        const placeholderOpt = document.createElement('option');
        placeholderOpt.value = '';
        placeholderOpt.textContent = provider === 'acp'
          ? `请选择本地 ACP Agent（共 ${executableCount} 个可执行）`
          : `请选择模型（共 ${models.length} 个）`;
        select.append(placeholderOpt);

        for (const m of models) {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.label || m.id;
          if (provider === 'acp' && m.canExecute === false) opt.disabled = true;
          if (m.id === currentModel) opt.selected = true;
          select.append(opt);
        }

        if (currentModel && models.some(m => m.id === currentModel)) {
          select.value = currentModel;
        } else if (autoSelect && !modelInputUserDirty && !currentModel && models.length > 0) {
          const preferred = provider === 'acp'
            ? models.find(m => m.canExecute)
            : (models.find(m => m.id === 'deepseek-chat') || models[0]);
          if (preferred) {
            select.value = preferred.id;
            el('sm-model').value = preferred.id;
          }
        }

        hintEl.textContent = provider === 'acp'
          ? (executableCount > 0
              ? `检测到 ${executableCount} 个可执行本地 ACP Agent；选择后点击「保存配置」生效。`
              : '列表中的本地 ACP Agent 尚未就绪（缺失 CLI / 未登录 / 仅握手），请前往「本地 Agent」处理。')
          : `已获取 ${models.length} 个可用模型；选择后会填入模型 ID，点击「保存配置」后生效。`;
        syncModelEffectiveAndNextStep();
      } catch {
        if (!isRequestStillCurrent()) return;
        hintEl.textContent = '拉取模型列表失败，可点击「刷新」重试或手动填写模型 ID。';
      } finally {
        if (seq === modelFetchSeq) el('sm-refresh-models').disabled = false;
      }
    }

    async function loadRuntimeMeta() {
      const wrap = el('settings-runtime-meta');
      if (!wrap) return;
      try {
        const meta = await desktop.runtimeMeta();
        const pairs = [
          ['Electron / Node', `Electron ${meta.electronVersion} · Node ${meta.nodeVersion}`],
          ['运行平台', `${meta.platform} (${meta.arch})`],
          ['进程隔离', `sandbox=${meta.sandbox} · contextIsolation=${meta.contextIsolation}`],
          ['本地数据库', meta.sqlitePath],
        ];
        wrap.replaceChildren(...pairs.map(([k, v]) => {
          const dl = document.createElement('dl');
          dl.className = 'meta-cell';
          const dt = document.createElement('dt');
          dt.textContent = k;
          const dd = document.createElement('dd');
          dd.textContent = v;
          dl.append(dt, dd);
          return dl;
        }));
      } catch {}
    }

    function renderComplianceStatus(snapshot) {
      const wrap = el('acp-compliance-status');
      if (!wrap) return;
      const list = Array.isArray(snapshot?.agents) ? snapshot.agents : [];
      if (!list.length) {
        const empty = document.createElement('dl');
        empty.className = 'meta-cell';
        const dt = document.createElement('dt');
        dt.textContent = 'ACP 合规监控';
        const dd = document.createElement('dd');
        dd.textContent = '尚无本轮 ACP 调用记录（所有入口均已受全球合规护栏保护）';
        empty.append(dt, dd);
        wrap.replaceChildren(empty);
        return;
      }
      wrap.replaceChildren(...list.map(item => {
        const dl = document.createElement('dl');
        dl.className = 'meta-cell';
        const dt = document.createElement('dt');
        dt.textContent = item.agentId;
        const dd = document.createElement('dd');
        if (item.circuitOpen) {
          const mins = Math.ceil((item.circuitRemainingSec || 0) / 60);
          dd.textContent = `已熔断（剩 ${mins} 分钟 / ${item.circuitRemainingSec}s）：${item.circuitReason || '风控保护'}`;
        } else {
          dd.textContent = `活跃 ${item.active} · 近 1 小时 ${item.requestsLastHour}/${item.hourlyLimit} 次 · 正常`;
        }
        dl.append(dt, dd);
        return dl;
      }));
    }

    async function loadComplianceStatus() {
      if (typeof desktop.getComplianceStatus !== 'function') return;
      try {
        renderComplianceStatus(await desktop.getComplianceStatus());
      } catch {}
    }

    async function loadDiagnosticLogs() {
      const viewer = el('logs-viewer');
      if (!viewer) return;
      try {
        const entries = await desktop.readLogs(80);
        if (!entries?.length) {
          viewer.textContent = '暂无运行日志记录。';
          return;
        }
        viewer.textContent = entries
          .map(e => `[${(e.timestamp || '').slice(11, 19)}] [${String(e.level || 'info').toUpperCase()}] [${e.category || 'app'}] ${e.message || ''}${e.error ? ` (${e.error})` : ''}`)
          .join('\n');
        viewer.scrollTop = viewer.scrollHeight;
      } catch {
        viewer.textContent = '读取运行日志失败。';
      }
    }

    function syncBuiltInAcpSelect() {
      const sel = el('builtin-acp-select');
      if (!sel) return;
      const countsByDriver = new Map();
      for (const a of getAgents() || []) {
        const key = a.driverKind || a.id;
        countsByDriver.set(key, (countsByDriver.get(key) || 0) + 1);
      }
      const baseMeta = {
        antigravity: { driverKind: 'antigravity-acp', label: 'Antigravity (agy acp)' },
        codex: { driverKind: 'codex-acp', label: 'Codex (codex-acp)' },
        claude: { driverKind: 'claude-acp', label: 'Claude Code' },
        opencode: { driverKind: 'opencode-acp', label: 'OpenCode' },
      };
      for (const opt of sel.options) {
        if (!opt.value) continue;
        const meta = baseMeta[opt.value] || { driverKind: opt.value, label: opt.value };
        const count = countsByDriver.get(meta.driverKind) || 0;
        opt.disabled = false;
        opt.textContent = count > 0 ? `${meta.label} · 已添 ${count} 个` : meta.label;
      }
    }

    function renderAgyCliBanner() {
      const banner = el('agy-cli-banner');
      if (!banner) return;
      const st = getAgyCliInstallState();
      const agyCliAvailability = getAgyCliAvailability();
      const agents = getAgents() || [];
      const isRunning = st && ['fetching_manifest', 'downloading', 'verifying', 'extracting'].includes(st.phase);
      const hasAgyBinary = Boolean(
        agyCliAvailability?.systemBinary ||
        agyCliAvailability?.managed?.binaryPath ||
        agents.some(a => a.driverKind === 'antigravity-acp' && a.binary),
      );
      const missingCli = (agyCliAvailability && !hasAgyBinary) || agents.some(a => a.driverKind === 'antigravity-acp' && !a.binary);

      if (!isRunning && !missingCli && st?.phase !== 'failed') {
        banner.classList.add('hidden');
        banner.replaceChildren();
        return;
      }

      banner.classList.remove('hidden');
      const top = document.createElement('div');
      top.className = 'cli-install-banner-top';

      const info = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = isRunning
        ? '正在安装 Google Antigravity CLI (agy)'
        : st?.phase === 'failed'
          ? 'agy CLI 安装未完成'
          : '本机尚未安装 agy CLI';
      const desc = document.createElement('div');
      desc.className = 'muted';
      desc.style.marginTop = '3px';
      desc.textContent = isRunning
        ? (st.message || '正在下载并校验官方安装包…')
        : st?.phase === 'failed'
          ? (st.message || st.error || '下载或校验失败，请重试。')
          : '使用 agy acp 需先安装 Google 官方 CLI；点击右侧即可直接下载、校验 SHA-512 并安装，无需手动操作终端。';
      info.append(title, desc);

      const actions = document.createElement('div');
      actions.className = 'btn-row';
      if (isRunning) {
        const pill = document.createElement('span');
        pill.className = 'pill info';
        pill.textContent = typeof st.percent === 'number' && st.percent > 0 ? `${st.percent}%` : '安装中…';
        actions.append(pill);
        if (typeof desktop.cancelProviderCliInstall === 'function') {
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'btn-secondary small';
          cancelBtn.textContent = '取消安装';
          cancelBtn.onclick = async () => {
            cancelBtn.disabled = true;
            try { await desktop.cancelProviderCliInstall(); } catch {}
          };
          actions.append(cancelBtn);
        }
      } else if (typeof desktop.installProviderCli === 'function') {
        const installBtn = document.createElement('button');
        installBtn.type = 'button';
        installBtn.className = 'btn-primary small';
        installBtn.textContent = st?.phase === 'failed' ? '重试安装 agy CLI' : '一键安装 agy CLI';
        installBtn.onclick = () => void triggerInstallAgyCli();
        actions.append(installBtn);
      }

      top.append(info, actions);
      const children = [top];

      if (isRunning) {
        const bar = document.createElement('div');
        bar.className = 'cli-install-bar';
        const fill = document.createElement('div');
        fill.className = 'cli-install-progress';
        fill.style.width = `${Math.max(4, Math.min(100, Number(st.percent) || 8))}%`;
        bar.append(fill);
        children.push(bar);
      }

      banner.replaceChildren(...children);
    }

    async function refreshAgyCliStatus() {
      if (typeof desktop.getProviderCliStatus !== 'function') return;
      try {
        const avail = await desktop.getProviderCliStatus();
        setAgyCliAvailability(avail);
        if (avail?.phase && avail.phase !== 'idle') {
          setAgyCliInstallState(avail);
        }
      } catch {
        setAgyCliAvailability(null);
      }
      renderAgyCliBanner();
      renderSettingsAgents();
    }

    async function triggerInstallAgyCli() {
      if (typeof desktop.installProviderCli !== 'function') return;
      setAgyCliInstallState({
        phase: 'fetching_manifest',
        percent: 0,
        message: '正在启动 agy CLI 一键安装…',
      });
      renderAgyCliBanner();
      renderSettingsAgents();
      if (el('settings-agent-probe')) {
        el('settings-agent-probe').textContent = '正在准备下载 Google 官方 agy CLI…';
      }
      try {
        const res = await desktop.installProviderCli('antigravity');
        setAgyCliInstallState(res);
        if (res?.phase === 'installed') {
          showSettingsToast(`✓ agy CLI v${res.installedVersion || ''} 安装完成`);
          await refreshAgyCliStatus();
          await scan();
        } else if (res?.phase === 'failed' && el('settings-agent-probe')) {
          el('settings-agent-probe').textContent = res.message || '安装失败';
        }
      } catch (err) {
        const errState = {
          phase: 'failed',
          message: `安装失败：${err?.message || '未知错误'}`,
          error: err?.message || '未知错误',
        };
        setAgyCliInstallState(errState);
        if (el('settings-agent-probe')) {
          el('settings-agent-probe').textContent = errState.message;
        }
      } finally {
        renderAgyCliBanner();
        renderSettingsAgents();
      }
    }

    async function beginInAppAgentLogin(agent) {
      if (typeof desktop.startAgentLogin !== 'function') return;
      agentAuthDraftCodes.delete(agent.id);
      agentAuthFlows.set(agent.id, {
        instanceId: agent.id,
        name: agent.name,
        phase: 'starting',
        authorizationUrl: null,
        message: '正在启动 Google 登录流程并获取授权链接…',
        error: null,
      });
      renderSettingsAgents();
      try {
        const flow = await desktop.startAgentLogin(agent.id);
        if (flow) agentAuthFlows.set(agent.id, flow);
        renderSettingsAgents();
      } catch (err) {
        agentAuthFlows.set(agent.id, {
          instanceId: agent.id,
          name: agent.name,
          phase: 'failed',
          message: err?.message || '启动登录失败',
          error: err?.message || '启动登录失败',
        });
        renderSettingsAgents();
      }
    }

    function buildAgentAuthPanel(agent, flow) {
      const panel = document.createElement('div');
      panel.className = 'agent-auth-panel' + (flow.phase === 'failed' ? ' is-error' : '');

      const status = document.createElement('div');
      status.className = 'agent-auth-status';
      status.textContent = flow.phase === 'failed'
        ? (flow.error || flow.message || '登录失败，请重试。')
        : (flow.message || '正在处理 Google 授权…');
      panel.append(status);

      if (flow.phase === 'awaiting_code' && flow.authorizationUrl) {
        const urlRow = document.createElement('div');
        urlRow.className = 'agent-auth-url-row';

        if (typeof desktop.openExternalAuthUrl === 'function') {
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'btn-secondary small';
          openBtn.textContent = '打开 Google 登录页';
          openBtn.onclick = async () => {
            try {
              await desktop.openExternalAuthUrl(flow.authorizationUrl);
            } catch (err) {
              el('settings-agent-probe').textContent = `无法打开登录链接：${err?.message || '未知错误'}`;
            }
          };
          urlRow.append(openBtn);
        }

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn-secondary small';
        copyBtn.textContent = '复制登录链接';
        copyBtn.onclick = async () => {
          try {
            await root.navigator.clipboard.writeText(flow.authorizationUrl);
            copyBtn.textContent = '✓ 已复制';
            setTimeout(() => { copyBtn.textContent = '复制登录链接'; }, 1400);
          } catch {}
        };
        urlRow.append(copyBtn);

        const urlText = document.createElement('span');
        urlText.className = 'agent-auth-url-text';
        urlText.title = flow.authorizationUrl;
        urlText.textContent = flow.authorizationUrl;
        urlRow.append(urlText);
        panel.append(urlRow);

        const codeRow = document.createElement('div');
        codeRow.className = 'agent-auth-code-row';

        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'setting-control agent-auth-code-input';
        input.dataset.authCodeInstance = agent.id;
        input.placeholder = '粘贴授权码或完整回调链接（https://antigravity.google/oauth-callback?...）';
        input.value = agentAuthDraftCodes.get(agent.id) || '';
        input.oninput = () => {
          agentAuthDraftCodes.set(agent.id, input.value);
        };

        const submitBtn = document.createElement('button');
        submitBtn.type = 'button';
        submitBtn.className = 'btn-primary small';
        submitBtn.textContent = '提交授权码';

        const submitAction = async () => {
          const code = input.value.trim();
          if (!code) {
            el('settings-agent-probe').textContent = '请先粘贴 Google 页面显示的授权码或完整回调链接。';
            input.focus();
            return;
          }
          submitBtn.disabled = true;
          input.disabled = true;
          try {
            const nextFlow = await desktop.submitAgentLoginCode(agent.id, code);
            agentAuthFlows.set(agent.id, nextFlow);
            renderSettingsAgents();
          } catch (err) {
            submitBtn.disabled = false;
            input.disabled = false;
            el('settings-agent-probe').textContent = `提交失败：${err?.message || '未知错误'}`;
          }
        };

        submitBtn.onclick = () => void submitAction();
        input.onkeydown = e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void submitAction();
          }
        };

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn-secondary small';
        cancelBtn.textContent = '取消';
        cancelBtn.onclick = async () => {
          try { await desktop.cancelAgentLogin(agent.id); } catch {}
          agentAuthFlows.delete(agent.id);
          agentAuthDraftCodes.delete(agent.id);
          renderSettingsAgents();
        };

        codeRow.append(input, submitBtn, cancelBtn);
        panel.append(codeRow);
      } else if (flow.phase === 'starting' || flow.phase === 'verifying') {
        const row = document.createElement('div');
        row.className = 'btn-row';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn-secondary small';
        cancelBtn.textContent = '取消登录';
        cancelBtn.onclick = async () => {
          try { await desktop.cancelAgentLogin(agent.id); } catch {}
          agentAuthFlows.delete(agent.id);
          agentAuthDraftCodes.delete(agent.id);
          renderSettingsAgents();
        };
        row.append(cancelBtn);
        panel.append(row);
      } else if (flow.phase === 'failed') {
        const row = document.createElement('div');
        row.className = 'btn-row';
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn-primary small';
        retryBtn.textContent = '重新登录';
        retryBtn.onclick = () => void beginInAppAgentLogin(agent);
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'btn-secondary small';
        closeBtn.textContent = '关闭';
        closeBtn.onclick = () => {
          agentAuthFlows.delete(agent.id);
          agentAuthDraftCodes.delete(agent.id);
          renderSettingsAgents();
        };
        row.append(retryBtn, closeBtn);
        panel.append(row);
      }

      return panel;
    }

    function renderSettingsAgents() {
      syncBuiltInAcpSelect();
      renderAgyCliBanner();
      while (settingsAgentModelPickers.length) {
        const picker = settingsAgentModelPickers.pop();
        try { picker?.destroy?.(); } catch {}
      }
      const list = el('settings-agents-list');
      if (!list) return;

      const focusedEl = document.activeElement;
      const focusedAuthId = focusedEl?.dataset?.authCodeInstance || null;
      const focusedSelStart = focusedAuthId ? focusedEl.selectionStart : null;
      const focusedSelEnd = focusedAuthId ? focusedEl.selectionEnd : null;
      const agents = getAgents() || [];
      lastAcpExecutableCount = agents.filter(a => a.nativeAcp && a.canExecute).length;
      if (pendingDeleteAgentId && !agents.some(a => a.id === pendingDeleteAgentId)) {
        pendingDeleteAgentId = null;
      }
      const agyCliInstallState = getAgyCliInstallState();

      if (!agents.length) {
        const emptyCard = document.createElement('div');
        emptyCard.className = 'matrix-card agent-item-card';
        const title = document.createElement('strong');
        title.textContent = '尚未添加任何本地 ACP Agent';
        const desc = document.createElement('div');
        desc.className = 'muted';
        desc.textContent = '默认不自动启用或探测本机 CLI。可在上方选择官方模板添加实例，或点击「自定义命令」注册本地 ACP 命令。';
        emptyCard.append(title, desc);
        list.replaceChildren(emptyCard);
        return;
      }

      list.replaceChildren(...agents.map(agent => {
        const card = document.createElement('div');
        card.className = 'matrix-card agent-item-card';
        card.dataset.agentId = agent.id;
        const isIsolated = agent.profileIsolation === 'isolated';
        const needsAuthFirst = isIsolated && agent.authStatus !== 'signed_in';

        const top = document.createElement('div');
        top.className = 'matrix-top agent-item-top';

        const info = document.createElement('div');
        info.className = 'agent-head-meta';

        const headRow = document.createElement('div');
        headRow.className = 'agent-identity-row';
        const strong = document.createElement('strong');
        strong.className = 'agent-title';
        strong.textContent = `${agent.name} (${agent.vendor})`;
        const driverBadge = document.createElement('span');
        driverBadge.className = 'mono-tag';
        driverBadge.textContent = agent.driverKind || 'acp';
        const idBadge = document.createElement('span');
        idBadge.className = 'mono-tag';
        idBadge.textContent = agent.id;
        headRow.append(strong, driverBadge, idBadge);

        const statusRow = document.createElement('div');
        statusRow.className = 'agent-status-pills';
        if (!agent.binary) {
          const cliPill = document.createElement('span');
          cliPill.className = 'pill warn';
          cliPill.textContent = '缺失 CLI';
          statusRow.append(cliPill);
        } else {
          if (isIsolated) {
            const authPill = document.createElement('span');
            const signedIn = agent.authStatus === 'signed_in';
            authPill.className = 'pill ' + (signedIn ? 'success' : 'warn');
            authPill.textContent = signedIn
              ? (agent.accountLabel ? `已登录 · ${agent.accountLabel}` : '已登录')
              : '未登录';
            statusRow.append(authPill);
          }
          if (!needsAuthFirst) {
            const execPill = document.createElement('span');
            if (agent.canExecute) {
              execPill.className = 'pill success';
              execPill.textContent = '可执行';
            } else if (agent.nativeAcp && agent.protocolVersion) {
              execPill.className = 'pill info';
              execPill.textContent = '仅握手';
            } else {
              execPill.className = 'pill';
              execPill.textContent = '未启用';
            }
            statusRow.append(execPill);
          }
        }
        const profilePill = document.createElement('span');
        profilePill.className = 'pill agent-profile-pill';
        profilePill.textContent = isIsolated ? '独立目录' : '默认目录';
        if (isIsolated && agent.profileDir) profilePill.title = agent.profileDir;
        statusRow.append(profilePill);

        const sub = document.createElement('div');
        sub.className = 'muted agent-sub-line';
        const cmdInfo = agent.binary
          ? `${agent.binary}${agent.binarySource === 'managed' && agent.managedVersion ? ` (托管 v${agent.managedVersion})` : ''}${agent.args?.length ? ' ' + agent.args.join(' ') : ''}`
          : (agent.isCustom ? `命令不可执行：${agent.command}` : '本机未检测到 CLI');
        const probeNote = agent.protocolVersion
          ? ` · ACP v${agent.protocolVersion}${agent.agentInfo?.name ? ` (${agent.agentInfo.name})` : ''}`
          : '';
        sub.textContent = cmdInfo + probeNote;
        sub.title = cmdInfo + (isIsolated && agent.profileDir ? ` · ${agent.profileDir}` : '') + probeNote;
        info.append(headRow, statusRow, sub);

        const right = document.createElement('div');
        right.className = 'btn-row agent-action-bar';

        if (!agent.binary && agent.driverKind === 'antigravity-acp' && typeof desktop.installProviderCli === 'function') {
          const installRunning = agyCliInstallState && ['fetching_manifest', 'downloading', 'verifying', 'extracting'].includes(agyCliInstallState.phase);
          const installBtn = document.createElement('button');
          installBtn.type = 'button';
          installBtn.className = 'btn-primary small';
          installBtn.disabled = Boolean(installRunning);
          installBtn.textContent = installRunning ? '正在安装 agy CLI…' : '一键安装 agy CLI';
          installBtn.onclick = () => void triggerInstallAgyCli();
          right.append(installBtn);
        }

        if (agent.nativeAcp && agent.binary && !needsAuthFirst) {
          const toggleLabel = document.createElement('label');
          toggleLabel.className = 'switch';
          toggleLabel.title = agent.canExecute ? '禁用此 Agent 参与编排' : '启用此 Agent 参与编排';
          const toggleInput = document.createElement('input');
          toggleInput.type = 'checkbox';
          toggleInput.setAttribute('aria-label', `启用 ${agent.name}`);
          toggleInput.checked = Boolean(agent.canExecute);
          toggleInput.onchange = async () => {
            toggleInput.disabled = true;
            try {
              await desktop.setProviderEnabled(agent.id, toggleInput.checked);
              showSettingsToast(toggleInput.checked ? `✓ 已启用 ${agent.name}` : `已停用 ${agent.name}`);
              await scan();
            } catch (err) {
              toggleInput.checked = !toggleInput.checked;
              el('settings-agent-probe').textContent = `切换失败：${err?.message || '未知错误'}`;
            } finally {
              toggleInput.disabled = false;
            }
          };
          const slider = document.createElement('span');
          toggleLabel.append(toggleInput, slider);
          right.append(toggleLabel);
        }

        if (agent.supportsLogin && agent.binary) {
          const activeFlow = agentAuthFlows.get(agent.id);
          const inFlight = activeFlow && ['starting', 'awaiting_code', 'verifying'].includes(activeFlow.phase);
          if (agent.authStatus !== 'signed_in') {
            const loginBtn = document.createElement('button');
            loginBtn.type = 'button';
            loginBtn.className = 'btn-primary small';
            loginBtn.disabled = Boolean(inFlight);
            loginBtn.textContent = inFlight ? '登录中…' : '登录账号';
            loginBtn.onclick = async () => {
              if (agent.loginMode === 'in_app_oauth') {
                await beginInAppAgentLogin(agent);
                return;
              }
              loginBtn.disabled = true;
              try {
                const res = await desktop.loginAgent(agent.id);
                cliCommandHintByAgent.set(agent.id, res?.displayCommand || '');
                renderSettingsAgents();
              } catch (err) {
                el('settings-agent-probe').textContent = `获取登录命令失败：${err?.message || '未知错误'}`;
              } finally {
                loginBtn.disabled = false;
              }
            };
            right.append(loginBtn);
          }
        }

        if (agent.nativeAcp && agent.binary && !needsAuthFirst) {
          const probeBtn = document.createElement('button');
          probeBtn.type = 'button';
          probeBtn.className = 'btn-secondary small';
          probeBtn.textContent = '测试握手';
          probeBtn.onclick = async () => {
            probeBtn.disabled = true;
            el('settings-agent-probe').textContent = `正在测试 ${agent.name} ACP 握手并协商能力…`;
            try {
              const res = await desktop.probe(agent.id);
              const ver = typeof res === 'object' ? res.protocolVersion : res;
              const infoLabel = res?.agentInfo?.name ? ` (${res.agentInfo.name} ${res.agentInfo.version || ''})` : '';
              el('settings-agent-probe').textContent = `✓ ${agent.name} · ACP v${ver}${infoLabel} 握手成功，能力矩阵已更新`;
              await scan();
            } catch {
              el('settings-agent-probe').textContent = `× ${agent.name} 握手失败，请检查 CLI 命令及官方认证。`;
            } finally {
              probeBtn.disabled = false;
            }
          };
          right.append(probeBtn);
        }

        if (isIsolated && agent.authStatus === 'signed_in' && typeof desktop.logoutAgent === 'function') {
          const logoutBtn = document.createElement('button');
          logoutBtn.type = 'button';
          logoutBtn.className = 'btn-secondary small';
          logoutBtn.textContent = '退出登录';
          logoutBtn.title = '仅清除当前独立实例的登录凭据，不影响其他账号';
          logoutBtn.onclick = async () => {
            logoutBtn.disabled = true;
            try {
              await desktop.logoutAgent(agent.id);
              agentAuthFlows.delete(agent.id);
              agentAuthDraftCodes.delete(agent.id);
              el('settings-agent-probe').textContent = `✓ 已退出 ${agent.name} 的独立账号登录，其他实例不受影响`;
              showSettingsToast(`✓ 已退出 ${agent.name}`);
              await scan();
            } catch (err) {
              el('settings-agent-probe').textContent = `退出登录失败：${err?.message || '未知错误'}`;
            } finally {
              logoutBtn.disabled = false;
            }
          };
          right.append(logoutBtn);
        }

        if (pendingDeleteAgentId === agent.id) {
          const confirmWrap = document.createElement('span');
          confirmWrap.className = 'agent-delete-confirm';
          confirmWrap.setAttribute('role', 'group');
          confirmWrap.setAttribute('aria-label', `确认移除 ${agent.name}`);
          const confirmBtn = document.createElement('button');
          confirmBtn.type = 'button';
          confirmBtn.className = 'btn-danger-ghost small is-confirm';
          confirmBtn.dataset.confirmDeleteAgent = agent.id;
          confirmBtn.textContent = '确认移除';
          confirmBtn.onclick = async () => {
            confirmBtn.disabled = true;
            try {
              await desktop.deleteCustomAgent(agent.id);
              pendingDeleteAgentId = null;
              agentAuthFlows.delete(agent.id);
              agentAuthDraftCodes.delete(agent.id);
              cliCommandHintByAgent.delete(agent.id);
              showSettingsToast(`✓ 已移除 ${agent.name}`);
              await scan();
            } catch {
              confirmBtn.disabled = false;
              el('settings-agent-probe').textContent = '移除失败，请重试';
            }
          };
          const cancelDelBtn = document.createElement('button');
          cancelDelBtn.type = 'button';
          cancelDelBtn.className = 'btn-secondary small';
          cancelDelBtn.dataset.cancelDeleteAgent = agent.id;
          cancelDelBtn.textContent = '取消';
          cancelDelBtn.onclick = () => {
            pendingDeleteAgentId = null;
            renderSettingsAgents();
          };
          confirmWrap.append(confirmBtn, cancelDelBtn);
          right.append(confirmWrap);
        } else {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn-danger-ghost small';
          delBtn.dataset.requestDeleteAgent = agent.id;
          delBtn.textContent = '移除';
          delBtn.onclick = () => {
            pendingDeleteAgentId = agent.id;
            renderSettingsAgents();
            list.querySelector(`button[data-confirm-delete-agent="${agent.id}"]`)?.focus();
          };
          right.append(delBtn);
        }
        top.append(info, right);

        const capsRow = document.createElement('div');
        capsRow.className = 'caps-row';
        for (const [k, v] of Object.entries(agent.capabilities || {})) {
          if (!v) continue;
          const chip = document.createElement('span');
          chip.className = 'pill info';
          chip.textContent = k;
          capsRow.append(chip);
        }

        card.append(top);
        if (agent.canExecute) {
          const modelRow = document.createElement('div');
          modelRow.className = 'agent-model-row';
          const modelLabel = document.createElement('span');
          modelLabel.className = 'agent-model-label';
          modelLabel.textContent = '默认模型';
          const modelWrap = document.createElement('div');
          modelWrap.className = 'agent-model-select-wrap';
          const modelSel = document.createElement('select');
          modelSel.className = 'setting-control agent-model-select';
          modelSel.setAttribute('aria-label', `${agent.name} 默认模型`);
          const currentSelected = agent.selectedModel || agent.defaultModel || '';
          populateAgentModelSelectElement(modelSel, agent, currentSelected, { emptyLabel: '跟随 CLI 默认' });
          modelWrap.append(modelSel);
          modelRow.append(modelLabel, modelWrap);

          if (agent.nativeAcp && agent.binary && !needsAuthFirst) {
            const refreshModelsBtn = document.createElement('button');
            refreshModelsBtn.type = 'button';
            refreshModelsBtn.className = 'btn-secondary small';
            refreshModelsBtn.textContent = '刷新模型';
            refreshModelsBtn.onclick = async () => {
              refreshModelsBtn.disabled = true;
              el('settings-agent-probe').textContent = `正在探测 ${agent.name} 可用模型列表…`;
              try {
                await desktop.probe(agent.id);
                await scan();
                el('settings-agent-probe').textContent = `✓ 已刷新 ${agent.name} 可用模型列表`;
              } catch {
                el('settings-agent-probe').textContent = `刷新 ${agent.name} 模型失败，请检查 CLI 及认证`;
              } finally {
                refreshModelsBtn.disabled = false;
              }
            };
            modelRow.append(refreshModelsBtn);
          }
          if (!Array.isArray(agent.availableModels) || agent.availableModels.length === 0) {
            const hint = document.createElement('span');
            hint.className = 'agent-model-hint';
            hint.textContent = '可手填模型 ID 后回车，或先点击“刷新模型”';
            modelRow.append(hint);
          }

          card.append(modelRow);

          const picker = createTomSelectForModel(modelSel, async val => {
            try {
              await desktop.setProviderModel(agent.id, val);
              showSettingsToast(val ? `✓ ${agent.name} 模型已设为 ${val}` : `✓ ${agent.name} 已恢复 CLI 默认模型`);
              await scan();
            } catch {
              el('settings-agent-probe').textContent = `切换 ${agent.name} 模型失败`;
            }
          }, { placeholder: '跟随 CLI 默认 / 搜索或输入模型 ID…' });
          if (picker) {
            picker.setValue(currentSelected || '', true);
            settingsAgentModelPickers.push(picker);
          } else {
            modelSel.onchange = async () => {
              modelSel.disabled = true;
              try {
                await desktop.setProviderModel(agent.id, modelSel.value);
                showSettingsToast(modelSel.value ? `✓ ${agent.name} 模型已设为 ${modelSel.value}` : `✓ ${agent.name} 已恢复 CLI 默认模型`);
                await scan();
              } catch {
                el('settings-agent-probe').textContent = `切换 ${agent.name} 模型失败`;
              } finally {
                modelSel.disabled = false;
              }
            };
          }
        }
        const activeFlow = agentAuthFlows.get(agent.id);
        if (activeFlow && activeFlow.phase !== 'succeeded' && activeFlow.phase !== 'cancelled') {
          card.append(buildAgentAuthPanel(agent, activeFlow));
        }
        const cliCmd = cliCommandHintByAgent.get(agent.id);
        if (cliCmd && agent.authStatus !== 'signed_in') {
          const hintBox = document.createElement('div');
          hintBox.className = 'agent-auth-panel';
          const hintText = document.createElement('div');
          hintText.className = 'agent-auth-status';
          hintText.textContent = `请在外部终端或环境中运行以下命令完成 ${agent.name} 登录（完成后点击刷新状态）：`;
          const cmdRow = document.createElement('div');
          cmdRow.className = 'agent-auth-url-row';
          const codeEl = document.createElement('code');
          codeEl.className = 'agent-auth-url-text';
          codeEl.textContent = cliCmd;
          const copyCmdBtn = document.createElement('button');
          copyCmdBtn.type = 'button';
          copyCmdBtn.className = 'btn-secondary small';
          copyCmdBtn.textContent = '复制命令';
          copyCmdBtn.onclick = async () => {
            try {
              await root.navigator.clipboard.writeText(cliCmd);
              copyCmdBtn.textContent = '✓ 已复制';
            } catch {}
          };
          const doneBtn = document.createElement('button');
          doneBtn.type = 'button';
          doneBtn.className = 'btn-primary small';
          doneBtn.textContent = '刷新登录状态';
          doneBtn.onclick = async () => { await scan(); };
          cmdRow.append(codeEl, copyCmdBtn, doneBtn);
          hintBox.append(hintText, cmdRow);
          card.append(hintBox);
        }
        if (capsRow.childNodes.length) card.append(capsRow);
        return card;
      }));

      if (focusedAuthId) {
        const nextInput = list.querySelector(`input[data-auth-code-instance="${focusedAuthId}"]`);
        if (nextInput) {
          nextInput.focus();
          if (typeof focusedSelStart === 'number' && typeof focusedSelEnd === 'number') {
            try { nextInput.setSelectionRange(focusedSelStart, focusedSelEnd); } catch {}
          }
        }
      }
    }

    function renderSettingsPlugins() {
      const list = el('settings-plugins-list');
      const summary = el('settings-plugins-summary');
      if (!list) return;
      const installedPlugins = getInstalledPlugins() || [];
      const pendingPluginToggleKeys = getPendingPluginToggleKeys();

      const total = installedPlugins.length;
      const enabledCount = installedPlugins.filter(p => p.enabled).length;
      const errorCount = installedPlugins.filter(p => !p.compatible || Boolean(p.lastError)).length;
      if (summary) {
        summary.textContent = total
          ? `共发现 ${total} 个插件 · ${enabledCount} 个已启用${errorCount ? ` · ${errorCount} 项需关注` : ''}`
          : '未发现本地插件';
      }

      if (!total) {
        const empty = document.createElement('div');
        empty.className = 'matrix-card muted';
        empty.textContent = '当前工作区与用户目录未发现插件。可在工作区 `.super-agent/plugins/` 或 `plugins/` 目录放置含 `plugin.json` 或 `SKILL.md` 的文件夹。';
        list.replaceChildren(empty);
        return;
      }

      list.replaceChildren(...installedPlugins.map(plugin => {
        const card = document.createElement('div');
        card.className = `matrix-card plugin-card${plugin.lastError ? ' has-error' : ''}`;
        card.dataset.pluginId = plugin.id;
        card.dataset.pluginStatus = plugin.status;
        card.dataset.pluginSourcePath = plugin.normalizedSourcePath || plugin.sourcePath || '';
        card.dataset.pluginEnabled = String(Boolean(plugin.enabled));
        const isPending = pendingPluginToggleKeys.has(plugin.key);
        card.dataset.pluginPending = String(isPending);

        const top = document.createElement('div');
        top.className = 'matrix-top';
        const info = document.createElement('div');
        const titleRow = document.createElement('div');
        titleRow.className = 'plugin-title-row';

        const nameEl = document.createElement('strong');
        nameEl.textContent = plugin.name || plugin.id;
        const verEl = document.createElement('span');
        verEl.className = 'mono-tag';
        verEl.textContent = `v${plugin.version || '0.0.0'}`;
        const idEl = document.createElement('span');
        idEl.className = 'mono-tag';
        idEl.textContent = plugin.id;
        const kindEl = document.createElement('span');
        kindEl.className = 'pill info';
        kindEl.textContent = PLUGIN_KIND_LABELS[plugin.kind] || plugin.kind;
        titleRow.append(nameEl, verEl, idEl, kindEl);
        info.append(titleRow);

        const right = document.createElement('div');
        right.className = 'btn-row';
        right.style.alignItems = 'center';

        const toggleLabel = document.createElement('label');
        toggleLabel.className = 'switch';
        toggleLabel.title = !plugin.compatible
          ? (plugin.lastError || '插件不兼容或重复，无法启用')
          : (plugin.enabled ? '点击禁用此插件' : '点击启用此插件');

        const toggleInput = document.createElement('input');
        toggleInput.type = 'checkbox';
        toggleInput.checked = Boolean(plugin.enabled);
        toggleInput.disabled = !plugin.compatible || isPending;
        toggleInput.setAttribute('aria-label', `${plugin.enabled ? '禁用' : '启用'}插件 ${plugin.name || plugin.id}`);
        toggleInput.onchange = async () => {
          pendingPluginToggleKeys.add(plugin.key);
          card.dataset.pluginPending = 'true';
          toggleInput.disabled = true;
          const statusNote = el('settings-plugin-status');
          if (statusNote) statusNote.textContent = '';
          try {
            const res = await desktop.setPluginEnabled(plugin.id, toggleInput.checked, plugin.sourcePath);
            pendingPluginToggleKeys.delete(plugin.key);
            applyPluginSnapshot(res);
            showSettingsToast(toggleInput.checked ? `✓ 已启用「${plugin.name}」` : `已禁用「${plugin.name}」`);
          } catch (err) {
            pendingPluginToggleKeys.delete(plugin.key);
            card.dataset.pluginPending = 'false';
            toggleInput.checked = !toggleInput.checked;
            if (statusNote) {
              statusNote.textContent = `切换插件失败：${cleanIpcError(err, '未知错误')}`;
            }
          } finally {
            pendingPluginToggleKeys.delete(plugin.key);
            if (card.isConnected) card.dataset.pluginPending = 'false';
            toggleInput.disabled = !plugin.compatible;
          }
        };
        const slider = document.createElement('span');
        toggleLabel.append(toggleInput, slider);

        const statusMeta = PLUGIN_STATUS_META[plugin.status] || (plugin.enabled ? PLUGIN_STATUS_META.enabled : PLUGIN_STATUS_META.disabled);
        const pill = document.createElement('span');
        pill.className = statusMeta.cls;
        pill.textContent = statusMeta.label;

        right.append(toggleLabel, pill);
        top.append(info, right);
        card.append(top);

        if (plugin.description) {
          const desc = document.createElement('p');
          desc.className = 'plugin-desc';
          desc.textContent = plugin.description;
          card.append(desc);
        }

        const metaRows = document.createElement('div');
        metaRows.className = 'plugin-meta-rows';

        const srcLine = document.createElement('div');
        srcLine.className = 'plugin-meta-line';
        const srcLabel = document.createElement('span');
        srcLabel.className = 'plugin-meta-label';
        srcLabel.textContent = '来源路径';
        const srcVal = document.createElement('span');
        srcVal.className = 'plugin-path';
        srcVal.textContent = `${plugin.sourcePath} (${plugin.source === 'project' ? '项目' : plugin.source === 'user' ? '用户目录' : '内置示例'})`;
        srcLine.append(srcLabel, srcVal);
        metaRows.append(srcLine);

        const capLine = document.createElement('div');
        capLine.className = 'plugin-meta-line';
        const capLabel = document.createElement('span');
        capLabel.className = 'plugin-meta-label';
        capLabel.textContent = '申请的能力';
        const capList = document.createElement('div');
        capList.className = 'plugin-cap-list';
        const labels = plugin.capabilityLabels?.length ? plugin.capabilityLabels : (plugin.capabilities || []);
        if (labels.length === 0) {
          const noneCap = document.createElement('span');
          noneCap.className = 'muted';
          noneCap.textContent = '无额外权限';
          capList.append(noneCap);
        } else {
          for (const lbl of labels) {
            const chip = document.createElement('span');
            chip.className = 'plugin-cap-chip';
            chip.textContent = lbl;
            capList.append(chip);
          }
        }
        capLine.append(capLabel, capList);
        metaRows.append(capLine);

        const entries = [];
        for (const cmd of plugin.commands || []) {
          const pts = [];
          if (cmd.entryPoints?.includes('slash')) pts.push(`/${cmd.slash}`);
          if (cmd.entryPoints?.includes('thread_menu')) pts.push(`会话 ⋯ 菜单「${cmd.title}」`);
          entries.push(pts.join(' · '));
        }
        for (const sk of plugin.skills || []) {
          entries.push(`/${sk.id}（Skill 指令）`);
        }
        for (const v of plugin.workspaceViews || []) {
          entries.push(`左侧工作区入口「${v.title}」`);
        }
        if (entries.length > 0) {
          const entryLine = document.createElement('div');
          entryLine.className = 'plugin-meta-line';
          const entryLabel = document.createElement('span');
          entryLabel.className = 'plugin-meta-label';
          entryLabel.textContent = '提供入口';
          const entryList = document.createElement('div');
          entryList.className = 'plugin-entry-list';
          for (const eText of entries) {
            const chip = document.createElement('span');
            chip.className = 'mono-tag';
            chip.textContent = eText;
            entryList.append(chip);
          }
          entryLine.append(entryLabel, entryList);
          metaRows.append(entryLine);
        }

        card.append(metaRows);

        if (plugin.lastError) {
          const errBox = document.createElement('div');
          errBox.className = 'plugin-error-box';
          errBox.textContent = `最近错误：${plugin.lastError}`;
          card.append(errBox);
        }

        return card;
      }));
    }

    function getSettingsNavRoot() {
      const settingsView = el('view-settings');
      return settingsView?.querySelector?.('.settings-nav') || document.querySelector('.settings-nav');
    }

    function syncSettingsNavRovingFocus(focusedSection = activeSettingsSection) {
      const navRoot = getSettingsNavRoot();
      if (!navRoot) return;
      for (const b of navRoot.querySelectorAll('.settings-nav-item')) {
        b.tabIndex = b.dataset.section === focusedSection ? 0 : -1;
      }
    }

    function switchSettingsSection(section) {
      activeSettingsSection = section;
      if (section !== 'agents') {
        returnToModelsFromAgents = false;
      }
      if (el('agents-return-models-btn')) {
        el('agents-return-models-btn').classList.toggle('hidden', !(section === 'agents' && returnToModelsFromAgents));
      }
      const navRoot = getSettingsNavRoot();
      for (const b of (navRoot ? navRoot.querySelectorAll('.settings-nav-item') : document.querySelectorAll('.settings-nav-item'))) {
        const isCurrent = b.dataset.section === section;
        b.classList.toggle('active', isCurrent);
        b.setAttribute('aria-selected', String(isCurrent));
        b.tabIndex = isCurrent ? 0 : -1;
      }
      let targetSec = null;
      for (const id of ['general', 'models', 'orchestration', 'workspace', 'security', 'agents', 'plugins']) {
        const node = el('set-sec-' + id);
        cancelFadeAnimation(node);
        const show = id === section;
        node.classList.toggle('hidden', !show);
        if (show) targetSec = node;
      }
      if (targetSec) runSubtleFadeIn(targetSec, 100);
      if (section === 'models') {
        syncModelEffectiveAndNextStep();
        void loadProviderModels({ autoSelect: false });
      }
      if (section === 'agents') {
        void refreshAgyCliStatus();
        renderSettingsAgents();
      }
      if (section === 'plugins') {
        renderSettingsPlugins();
        void refreshPlugins();
      }
      if (section === 'security') {
        void loadRuntimeMeta();
        void loadComplianceStatus();
        void loadDiagnosticLogs();
      }
    }

    function wireEvents() {
      const navEl = getSettingsNavRoot();
      for (const b of (navEl ? navEl.querySelectorAll('.settings-nav-item') : document.querySelectorAll('.settings-nav-item'))) {
        b.onclick = () => switchSettingsSection(b.dataset.section);
      }
      if (navEl && !navEl._orcaNavKeyBound) {
        navEl._orcaNavKeyBound = true;
        navEl.addEventListener('keydown', e => {
          const items = [...navEl.querySelectorAll('.settings-nav-item')];
          if (!items.length) return;
          const idx = items.indexOf(document.activeElement);
          if (idx < 0) return;
          let nextIdx = -1;
          if (e.key === 'ArrowDown' || e.key === 'ArrowRight') nextIdx = (idx + 1) % items.length;
          else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') nextIdx = (idx - 1 + items.length) % items.length;
          else if (e.key === 'Home') nextIdx = 0;
          else if (e.key === 'End') nextIdx = items.length - 1;
          else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            const sec = items[idx]?.dataset?.section;
            if (sec) switchSettingsSection(sec);
            return;
          } else {
            return;
          }
          e.preventDefault();
          const target = items[nextIdx];
          if (target) {
            syncSettingsNavRovingFocus(target.dataset.section);
            target.focus();
          }
        });
        navEl.addEventListener('focusout', e => {
          if (!navEl.contains(e.relatedTarget)) {
            syncSettingsNavRovingFocus(activeSettingsSection);
          }
        });
      }

      for (const btn of el('seg-theme')?.querySelectorAll('button') || []) {
        btn.onclick = () => void updateAppSettings({ theme: btn.dataset.val });
      }
      for (const btn of el('seg-density')?.querySelectorAll('button') || []) {
        btn.onclick = () => void updateAppSettings({ density: btn.dataset.val });
      }
      if (el('set-auto-expand')) el('set-auto-expand').onchange = e => void updateAppSettings({ autoExpandOutput: e.target.checked });
      if (el('set-confirm-quit')) el('set-confirm-quit').onchange = e => void updateAppSettings({ confirmOnQuit: e.target.checked });
      el('set-desktop-notifications')?.addEventListener('change', e => void updateAppSettings({ desktopNotifications: e.target.checked }));
      el('set-notify-unfocused')?.addEventListener('change', e => void updateAppSettings({ notifyOnlyWhenUnfocused: e.target.checked }));
      el('set-dock-badge')?.addEventListener('change', e => void updateAppSettings({ dockBadgeEnabled: e.target.checked }));
      if (el('set-plan-timeout')) el('set-plan-timeout').onchange = e => void updateAppSettings({ planningTimeoutSec: Number(e.target.value) });
      if (el('set-max-concurrency')) el('set-max-concurrency').onchange = e => void updateAppSettings({ maxConcurrency: Number(e.target.value) });
      if (el('set-max-depth')) el('set-max-depth').onchange = e => void updateAppSettings({ maxDelegationDepth: Number(e.target.value) });
      if (el('set-max-retries')) el('set-max-retries').onchange = e => void updateAppSettings({ maxRetriesPerTask: Number(e.target.value) });
      if (el('set-max-repairs')) el('set-max-repairs').onchange = e => void updateAppSettings({ maxRepairRounds: Number(e.target.value) });
      if (el('set-max-tasks')) el('set-max-tasks').onchange = e => void updateAppSettings({ maxTasksPerRun: Number(e.target.value) });
      if (el('set-task-timeout')) el('set-task-timeout').onchange = e => void updateAppSettings({ taskTimeoutSec: Number(e.target.value) });
      if (el('set-auto-dispatch')) el('set-auto-dispatch').onchange = e => void updateAppSettings({ autoDispatchReady: e.target.checked });

      el('set-duo-lead')?.addEventListener('change', e => void updateAppSettings({ duoDefaultLeadAgentId: e.target.value, duoDefaultLeadModel: '' }));
      el('set-duo-builder')?.addEventListener('change', e => void updateAppSettings({ duoDefaultBuilderAgentId: e.target.value, duoDefaultBuilderModel: '' }));
      el('set-duo-new-lead')?.addEventListener('change', e => {
        ensureDuoSettingsModelPickers();
        const profile = (getAgents() || []).find(a => a.id === e.target.value) || null;
        syncModelTomSelect(setDuoNewLeadModelPicker, el('set-duo-new-lead-model'), profile, '');
      });
      el('set-duo-new-builder')?.addEventListener('change', e => {
        ensureDuoSettingsModelPickers();
        const profile = (getAgents() || []).find(a => a.id === e.target.value) || null;
        syncModelTomSelect(setDuoNewBuilderModelPicker, el('set-duo-new-builder-model'), profile, '');
      });
      el('set-duo-max-rounds')?.addEventListener('change', e => void updateAppSettings({ duoDefaultMaxRounds: Number(e.target.value) }));
      el('set-duo-add-preset-btn')?.addEventListener('click', async () => {
        const appSettings = getAppSettings();
        const agents = getAgents() || [];
        const addBtn = el('set-duo-add-preset-btn');
        const editingId = addBtn?.dataset.editingPresetId || '';
        const name = String(el('set-duo-new-name')?.value || '').trim();
        const leadAgentId = String(el('set-duo-new-lead')?.value || '').trim();
        const builderAgentId = String(el('set-duo-new-builder')?.value || '').trim();
        const leadModel = String(el('set-duo-new-lead-model')?.value || '').trim();
        const builderModel = String(el('set-duo-new-builder-model')?.value || '').trim();
        const maxRounds = Math.min(12, Math.max(1, Number(el('set-duo-new-rounds')?.value || 4) || 4));
        if (!name || !leadAgentId || !builderAgentId) {
          showSettingsToast('请填写预设名称并选择主导者与施工方');
          return;
        }
        const existing = Array.isArray(appSettings.duoPresets) ? appSettings.duoPresets : [];
        let nextPresets;
        if (editingId) {
          nextPresets = existing.map(p => (p.id === editingId ? { ...p, name, leadAgentId, builderAgentId, leadModel, builderModel, maxRounds } : p));
          delete addBtn.dataset.editingPresetId;
          addBtn.textContent = '新增预设';
        } else {
          nextPresets = [...existing, { id: `preset-${root.crypto.randomUUID().slice(0, 8)}`, name, leadAgentId, builderAgentId, leadModel, builderModel, maxRounds, acceptanceCriteria: '' }];
        }
        if (el('set-duo-new-name')) el('set-duo-new-name').value = '';
        syncModelTomSelect(setDuoNewLeadModelPicker, el('set-duo-new-lead-model'), agents.find(a => a.id === leadAgentId) || null, '');
        syncModelTomSelect(setDuoNewBuilderModelPicker, el('set-duo-new-builder-model'), agents.find(a => a.id === builderAgentId) || null, '');
        await updateAppSettings({ duoPresets: nextPresets });
        await refreshDuoPresets();
      });

      if (el('set-default-mode')) el('set-default-mode').onchange = e => void updateAppSettings({ defaultTaskMode: e.target.value });
      if (el('set-default-runtime-mode')) {
        el('set-default-runtime-mode').onchange = e => void updateSecurityPolicySetting(
          { defaultRuntimeMode: e.target.value },
          { controlEl: e.target, label: '默认 Agent 权限模式' },
        );
      }
      if (el('set-default-interaction-mode')) {
        el('set-default-interaction-mode').onchange = e => void updateSecurityPolicySetting(
          { defaultInteractionMode: e.target.value },
          { controlEl: e.target, label: '默认交互模式' },
        );
      }
      if (el('set-autopilot-mode')) {
        el('set-autopilot-mode').onchange = e => void updateSecurityPolicySetting(
          { autopilotMode: e.target.checked },
          { label: '新会话默认启用无人值守' },
        );
      }
      if (el('set-auto-accept-delivery')) {
        el('set-auto-accept-delivery').onchange = e => void updateSecurityPolicySetting(
          { autoAcceptDelivery: e.target.checked },
          { controlEl: e.target, label: '自动验收交付' },
        );
      }
      if (el('set-wt-mode')) el('set-wt-mode').onchange = e => void updateAppSettings({ worktreeRootMode: e.target.value });
      if (el('set-pick-wt')) {
        el('set-pick-wt').onclick = async () => {
          try {
            setAppSettings(await desktop.pickWorktreeDir());
            renderSettingsPanel();
            showSettingsToast('✓ 目录已更新');
          } catch {}
        };
      }
      if (el('set-protect-dirty')) el('set-protect-dirty').onchange = e => void updateAppSettings({ protectDirtyWorktree: e.target.checked });
      if (el('set-require-merge-approval')) el('set-require-merge-approval').onchange = e => void updateAppSettings({ requireMergeApproval: e.target.checked });
      if (el('set-preserve-failed')) el('set-preserve-failed').onchange = e => void updateAppSettings({ preserveFailedWorktree: e.target.checked });
      if (el('set-approval-ttl')) {
        el('set-approval-ttl').onchange = e => void updateSecurityPolicySetting(
          { approvalTtlMin: Number(e.target.value) },
          { controlEl: e.target, label: '审批单有效期' },
        );
      }
      if (el('set-cancel-grace')) {
        el('set-cancel-grace').onchange = e => void updateSecurityPolicySetting(
          { cancelGraceSec: Number(e.target.value) },
          { controlEl: e.target, label: 'ACP 取消宽限期' },
        );
      }
      if (el('set-acp-max-concurrency')) {
        el('set-acp-max-concurrency').onchange = e => void updateSecurityPolicySetting(
          { acpMaxConcurrencyPerAgent: Number(e.target.value) },
          { controlEl: e.target, label: '单 ACP 账号最大并发数' },
        );
      }
      if (el('set-acp-min-interval')) {
        el('set-acp-min-interval').onchange = e => void updateSecurityPolicySetting(
          { acpMinIntervalSec: Number(e.target.value) },
          { controlEl: e.target, label: '单 ACP 账号最小请求间隔' },
        );
      }
      if (el('set-acp-max-rph')) {
        el('set-acp-max-rph').onchange = e => void updateSecurityPolicySetting(
          { acpMaxRequestsPerHour: Number(e.target.value) },
          { controlEl: e.target, label: '单 ACP 账号每小时调用上限' },
        );
      }
      if (el('set-acp-cooldown-min')) {
        el('set-acp-cooldown-min').onchange = e => void updateSecurityPolicySetting(
          { acpCooldownOnRateLimitMin: Number(e.target.value) },
          { controlEl: e.target, label: '限流熔断冷却时间' },
        );
      }

      if (el('settings-reset')) {
        el('settings-reset').onclick = async () => {
          try {
            const next = await desktop.resetSettings();
            setAppSettings(next);
            applyAppearance(next);
            renderSettingsPanel();
            displayDrafts();
            showSettingsToast('✓ 已恢复默认');
          } catch {}
        };
      }

      if (el('sm-refresh-models')) el('sm-refresh-models').onclick = () => void loadProviderModels({ autoSelect: false, refresh: true });
      if (el('sm-return-chat-btn')) {
        el('sm-return-chat-btn').onclick = () => {
          const backBtn = el('settings-back');
          if (backBtn) backBtn.click();
          else switchView('workspace');
        };
      }
      if (el('sm-goto-agents-btn')) {
        el('sm-goto-agents-btn').onclick = () => {
          returnToModelsFromAgents = true;
          switchSettingsSection('agents');
        };
      }
      if (el('agents-return-models-btn')) {
        el('agents-return-models-btn').onclick = () => {
          returnToModelsFromAgents = false;
          switchSettingsSection('models');
        };
      }
      if (el('sm-base-url')) {
        el('sm-base-url').oninput = () => {
          modelFetchSeq += 1;
          markModelFormEdited();
          syncModelEffectiveAndNextStep();
        };
        el('sm-base-url').onchange = () => {
          syncModelEffectiveAndNextStep();
          if (el('sm-base-url').value.trim()) void loadProviderModels({ autoSelect: false });
        };
      }
      if (el('sm-api-mode')) {
        el('sm-api-mode').onchange = () => {
          markModelFormEdited();
          syncModelEffectiveAndNextStep();
        };
      }
      if (el('sm-model')) {
        el('sm-model').oninput = () => {
          modelInputUserDirty = true;
          markModelFormEdited();
          const typed = el('sm-model').value.trim();
          const sel = el('sm-model-select');
          if (sel) {
            const hasOpt = typed && [...sel.options].some(o => o.value === typed);
            sel.value = hasOpt ? typed : '';
          }
          syncModelEffectiveAndNextStep();
        };
      }
      if (el('sm-model-select')) {
        el('sm-model-select').onchange = () => {
          const chosen = el('sm-model-select').value;
          if (!chosen) return;
          el('sm-model').value = chosen;
          modelInputUserDirty = false;
          markModelFormEdited();
          syncModelEffectiveAndNextStep();
          if (isModelFormDirtyAgainstSaved()) {
            el('sm-status').textContent = '已选择模型，请点击「保存配置」使其生效';
          }
        };
      }
      if (el('sm-provider')) {
        el('sm-provider').onchange = () => {
          modelFetchSeq += 1;
          markModelFormEdited();
          const id = el('sm-provider').value;
          const last = getLastModelSettings();
          const hint = PROVIDER_HINTS[id] || PROVIDER_HINTS.openai;
          const info = last?.providerStatuses?.[id] || null;
          modelInputUserDirty = false;
          el('sm-model').value = id === last?.provider ? (last?.model || '') : '';
          syncSettingsModelFields(id, false);
          syncModelEffectiveAndNextStep();
          if (id === 'acp') {
            el('sm-status').textContent = '已切换表单至本地 ACP，选择主 Agent 后点击「保存配置」生效';
          } else if (info?.source === 'env') {
            el('sm-status').textContent = `${hint.label} 已检测到环境变量${info.envVar ? ` ${info.envVar}` : ''} 密钥（应用内无法删除），确认模型后点击「保存配置」生效`;
          } else if (info?.source === 'keychain') {
            el('sm-status').textContent = `${hint.label} 已存本机钥匙串密钥，确认模型后点击「保存配置」生效`;
          } else {
            el('sm-status').textContent = `已切换表单至 ${hint.label}；点击「录入 API Key」将同时保存当前表单中的提供方、模型与 Base URL`;
          }
          void loadProviderModels({ autoSelect: false });
        };
      }
      if (el('settings-model-form')) el('settings-model-form').onsubmit = e => { e.preventDefault(); void saveFromSettingsModels(false); };
      if (el('sm-enter-key')) el('sm-enter-key').onclick = () => void saveFromSettingsModels(true);
      if (el('sm-clear-key')) {
        el('sm-clear-key').onclick = async () => {
          if (isSavingModel || isClearingKey) return;
          const targetProvider = el('sm-provider')?.value || '';
          if (!targetProvider || targetProvider === 'acp') return;
          const targetHint = PROVIDER_HINTS[targetProvider] || PROVIDER_HINTS.openai;
          const preInfo = getLastModelSettings()?.providerStatuses?.[targetProvider] || null;
          if (preInfo?.source === 'env') {
            const envName = preInfo.envVar ? `（${preInfo.envVar}）` : '';
            el('sm-status').textContent = `${targetHint.label} 当前密钥由环境变量${envName}提供，应用无法删除环境变量。`;
            showSettingsToast('环境变量密钥无法在此删除');
            return;
          }

          const clearVersion = modelFormEditVersion;
          isClearingKey = true;
          modelTestSeq += 1;
          syncModelActionButtons();
          try {
            const saved = await desktop.clearModelKey(targetProvider);
            displaySettings(saved, { preserveForm: true });
            const postInfo = saved?.providerStatuses?.[targetProvider] || null;
            const stillEnv = postInfo?.source === 'env';
            const envName = postInfo?.envVar ? `（${postInfo.envVar}）` : '';
            if (stillEnv) {
              if (modelFormEditVersion === clearVersion) {
                el('sm-status').textContent = `已清除 ${targetHint.label} 本机钥匙串密钥，但环境变量${envName}仍提供密钥（未删除）。`;
              }
              showSettingsToast('已清本地密钥（环境变量仍生效）');
            } else {
              if (modelFormEditVersion === clearVersion) {
                el('sm-status').textContent = `已清除 ${targetHint.label} 本机钥匙串密钥（未改动其他表单项）。`;
              }
              showSettingsToast(`✓ 已清除 ${targetHint.label} 本地密钥`);
            }
          } catch {
            if (modelFormEditVersion === clearVersion) {
              el('sm-status').textContent = `清除 ${targetHint.label} 密钥失败，请重试（表单内容已保留）。`;
            }
          } finally {
            isClearingKey = false;
            syncModelActionButtons();
            syncModelEffectiveAndNextStep();
          }
        };
      }
      if (el('sm-test')) {
        el('sm-test').onclick = async () => {
          if (isSavingModel || isClearingKey || (activeTestSeq > 0 && activeTestSeq === modelTestSeq)) return;
          if (isModelFormDirtyAgainstSaved()) {
            el('sm-status').textContent = '表单有未保存更改，请先点击「保存配置」后再测试当前生效端点。';
            return;
          }
          const testSeq = ++modelTestSeq;
          activeTestSeq = testSeq;
          const testVersion = modelFormEditVersion;
          const testSavedRef = getLastModelSettings();
          const testSavedModel = el('sm-model')?.value || testSavedRef?.model || '';
          syncModelActionButtons();
          el('sm-status').textContent = '正在测试当前已生效模型端点连通性…';
          const isTestStillCurrent = () => (
            testSeq === modelTestSeq
            && modelFormEditVersion === testVersion
            && getLastModelSettings() === testSavedRef
          );
          try {
            const res = await desktop.testModel();
            if (!isTestStillCurrent()) return;
            el('sm-status').textContent = res.ok
              ? (res.protocolVersion
                  ? `✓ ACP v${res.protocolVersion} 握手成功（${res.agentInfo?.name || testSavedModel} · ${res.latencyMs}ms）`
                  : `✓ 连接成功（HTTP ${res.status} · ${res.latencyMs}ms）`)
              : `× 连接失败（${res.status ? `HTTP ${res.status} · ` : ''}${res.error || '请检查模型与密钥'}）`;
          } catch (err) {
            if (!isTestStillCurrent()) return;
            el('sm-status').textContent = `× 无法测试：${String(err?.message || '').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')}`;
          } finally {
            if (activeTestSeq === testSeq) activeTestSeq = 0;
            syncModelActionButtons();
          }
        };
      }

      if (el('refresh-compliance')) el('refresh-compliance').onclick = () => void loadComplianceStatus();
      if (el('reset-compliance-circuit')) {
        el('reset-compliance-circuit').onclick = async () => {
          if (typeof desktop.resetComplianceCircuit !== 'function') return;
          try {
            renderComplianceStatus(await desktop.resetComplianceCircuit(null));
            showSettingsToast('✓ 已解除熔断状态');
          } catch {
            showSettingsToast('解除熔断失败');
          }
        };
      }
      if (el('refresh-logs')) el('refresh-logs').onclick = () => void loadDiagnosticLogs();

      const acpPresetSelect = el('acp-preset-select');
      if (acpPresetSelect) {
        acpPresetSelect.onchange = () => {
          const p = ACP_PRESETS[acpPresetSelect.value];
          if (!p) return;
          el('ca-id').value = p.id;
          el('ca-name').value = p.name;
          el('ca-vendor').value = p.vendor;
          el('ca-cmd').value = p.cmd;
          el('ca-args').value = p.args;
          el('ca-mode').value = p.mode;
          acpPresetSelect.value = '';
        };
      }

      if (el('btn-add-builtin-acp')) {
        el('btn-add-builtin-acp').onclick = async () => {
          const sel = el('builtin-acp-select');
          const nameInput = el('builtin-acp-name');
          const isoSel = el('builtin-acp-isolation');
          const driverId = sel?.value;
          if (!driverId) {
            el('settings-agent-probe').textContent = '请先从下拉框选择一个 ACP 驱动模板。';
            return;
          }
          const name = nameInput?.value?.trim() || '';
          const profileIsolation = isoSel?.value === 'default' ? 'default' : 'isolated';
          el('btn-add-builtin-acp').disabled = true;
          el('settings-agent-probe').textContent = `正在添加 ${name || driverId}…`;
          try {
            const added = typeof desktop.addDriverAgent === 'function'
              ? await desktop.addDriverAgent({ driverId, name, profileIsolation })
              : await desktop.addBuiltInAgent(driverId);
            if (nameInput) nameInput.value = '';
            if (!added?.binary) {
              el('settings-agent-probe').textContent = added?.driverKind === 'antigravity-acp'
                ? `已添加 ${added.name}，尚未安装 agy CLI，可直接点击「一键安装 agy CLI」。`
                : `⚠ 已添加 ${added?.name || driverId}，但未检测到本机 CLI`;
            } else if (added?.profileIsolation === 'isolated' && added?.authStatus === 'signed_out') {
              el('settings-agent-probe').textContent = `✓ 已添加 ${added.name}（默认未登录），请点击卡片中的「登录账号」在页面内完成登录。`;
            } else {
              el('settings-agent-probe').textContent = `✓ 已添加 ${added.name} (${added.id})（可执行）`;
            }
            showSettingsToast(`✓ 已添加 ${added?.name || driverId}`);
            await scan();
          } catch (err) {
            el('settings-agent-probe').textContent = `添加失败：${err?.message || '未知错误'}`;
          } finally {
            el('btn-add-builtin-acp').disabled = false;
          }
        };
      }

      if (el('set-toggle-custom-acp')) {
        el('set-toggle-custom-acp').onclick = () => {
          el('custom-acp-box').classList.toggle('hidden');
          el('ca-status').textContent = '';
        };
      }
      if (el('ca-cancel')) el('ca-cancel').onclick = () => el('custom-acp-box').classList.add('hidden');
      if (el('custom-acp-form')) {
        el('custom-acp-form').onsubmit = async e => {
          e.preventDefault();
          el('ca-save').disabled = true;
          el('ca-status').textContent = '正在校验并注册…';
          try {
            const rawArgs = el('ca-args').value.trim();
            const args = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [];
            const saved = await desktop.saveCustomAgent({
              id: el('ca-id').value.trim(),
              name: el('ca-name').value.trim(),
              vendor: el('ca-vendor').value.trim() || 'Custom',
              command: el('ca-cmd').value.trim(),
              args,
              defaultMode: el('ca-mode').value,
              enabled: true,
            });
            el('ca-status').textContent = saved.canExecute
              ? `✓ 已注册 ${saved.name}，已加入执行团队`
              : `⚠ 已保存配置，但未在 PATH 中找到可执行命令：${saved.command}`;
            el('custom-acp-form').reset();
            el('ca-vendor').value = 'Custom';
            showSettingsToast('✓ 已注册 ACP Agent');
            await scan();
          } catch (err) {
            el('ca-status').textContent = `注册失败：${String(err?.message || '').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')}`;
          } finally {
            el('ca-save').disabled = false;
          }
        };
      }

      if (el('set-rescan-agents')) el('set-rescan-agents').onclick = scan;
      if (el('set-goto-roles')) el('set-goto-roles').onclick = () => switchView('roles');

      el('set-rescan-plugins')?.addEventListener('click', async () => {
        const statusNote = el('settings-plugin-status');
        if (statusNote) statusNote.textContent = '正在扫描本地插件目录…';
        await refreshPlugins({ rescan: true });
        renderSettingsPlugins();
        if (statusNote) {
          statusNote.textContent = `✓ 已完成扫描，共 ${(getInstalledPlugins() || []).length} 个插件`;
        }
      });
    }

    wireEvents();

    return {
      displaySettings,
      switchSettingsSection,
      showSettingsToast,
      renderInspectorPolicySummary,
      renderSettingsPanel,
      renderDuoSettingsSection,
      updateAppSettings,
      loadRuntimeMeta,
      loadComplianceStatus,
      loadDiagnosticLogs,
      renderAgyCliBanner,
      refreshAgyCliStatus,
      renderSettingsAgents,
      renderSettingsPlugins,
    };
  }

  root.createSettingsPanel = createSettingsPanel;
})(globalThis);
