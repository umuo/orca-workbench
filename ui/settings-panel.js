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
      if (el('set-default-runtime-mode')) {
        el('set-default-runtime-mode').value = normalizeRuntimeModeValue(appSettings.defaultRuntimeMode);
      }
      if (el('set-default-interaction-mode')) {
        el('set-default-interaction-mode').value = normalizeInteractionModeValue(appSettings.defaultInteractionMode);
      }
      if (el('set-autopilot-mode')) {
        el('set-autopilot-mode').checked = Boolean(appSettings.autopilotMode);
      }
      if (el('set-auto-accept-delivery')) {
        el('set-auto-accept-delivery').checked = Boolean(appSettings.autoAcceptDelivery);
      }
      syncComposerModeControls();
      el('set-wt-mode').value = appSettings.worktreeRootMode;
      el('set-wt-dir-desc').textContent = appSettings.worktreeRootMode === 'custom' && appSettings.customWorktreeDir
        ? `自定义目录：${appSettings.customWorktreeDir}`
        : '当前使用系统临时目录（tmpdir/super-agent-worktrees）';
      el('set-protect-dirty').checked = Boolean(appSettings.protectDirtyWorktree);
      el('set-require-merge-approval').checked = Boolean(appSettings.requireMergeApproval);
      el('set-preserve-failed').checked = Boolean(appSettings.preserveFailedWorktree);

      el('set-approval-ttl').value = String(appSettings.approvalTtlMin);
      el('set-cancel-grace').value = String(appSettings.cancelGraceSec);
      if (el('set-acp-max-concurrency')) el('set-acp-max-concurrency').value = String(appSettings.acpMaxConcurrencyPerAgent ?? 1);
      if (el('set-acp-min-interval')) el('set-acp-min-interval').value = String(appSettings.acpMinIntervalSec ?? 3);
      if (el('set-acp-max-rph')) el('set-acp-max-rph').value = String(appSettings.acpMaxRequestsPerHour ?? 30);
      if (el('set-acp-cooldown-min')) el('set-acp-cooldown-min').value = String(appSettings.acpCooldownOnRateLimitMin ?? 15);
      renderInspectorPolicySummary();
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
      el('sm-clear-key').classList.toggle('hidden', isAcp);
      if (el('sm-models-label')) {
        el('sm-models-label').textContent = isAcp ? '选择主 ACP Agent（免 API Key）' : '可用模型列表';
      }
      el('sm-test').textContent = isAcp ? '测试 ACP 握手' : '测试连接';
      if (!preserveValues) {
        el('sm-api-mode').value = hint.defaultApiMode;
        if (!hint.showUrl) el('sm-base-url').value = '';
      }
    }

    function syncSettingsModelForm(settings, statusText) {
      const provider = settings.provider || 'openai';
      const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
      const statuses = settings.providerStatuses || {};

      const providerSelect = el('sm-provider');
      const readyGroup = document.createElement('optgroup');
      readyGroup.label = '已就绪';
      const unconfiguredGroup = document.createElement('optgroup');
      unconfiguredGroup.label = '配置其他厂商';

      for (const [id, meta] of Object.entries(PROVIDER_HINTS)) {
        const info = statuses[id] || { hasKey: false, source: 'none' };
        const opt = document.createElement('option');
        opt.value = id;
        const isReadyProvider = info.hasKey || id === provider;
        const badge = info.source === 'acp'
          ? `免 Key · ${info.availableCount || 0} 个可用`
          : info.source === 'keychain'
            ? '✓ Keychain 已存'
            : info.source === 'env'
              ? '✓ 环境变量'
              : (id === 'acp' ? '未手动添加' : '未配置 Key');
        opt.textContent = `${meta.label}（${badge}）`;
        if (isReadyProvider) readyGroup.append(opt);
        else unconfiguredGroup.append(opt);
      }
      const groupsToMount = [];
      if (readyGroup.children.length) groupsToMount.push(readyGroup);
      if (unconfiguredGroup.children.length) groupsToMount.push(unconfiguredGroup);
      providerSelect.replaceChildren(...groupsToMount);

      providerSelect.value = provider;
      el('sm-model').value = settings.model || '';
      el('sm-base-url').value = settings.baseUrl || '';
      el('sm-api-mode').value = settings.apiMode || hint.defaultApiMode;
      syncSettingsModelFields(provider, true);
      el('sm-status').textContent = statusText;
      if (settings.model && [...el('sm-model-select').options].some(o => o.value === settings.model)) {
        el('sm-model-select').value = settings.model;
      }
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

      const statusText = isAcp
        ? (settings.hasKey
            ? `✓ 已启用本地 ACP：${settings.acpAgent?.name || settings.model}${settings.acpAgent?.model ? ` · ${settings.acpAgent.model}` : ''}（免 API Key）`
            : '请选择一个本机已安装且可执行的 ACP Agent 及模型')
        : settings.hasKey
          ? `✓ ${hint.label} API Key 已安全配置`
          : provider === 'openai-compatible' && settings.isLoopback
            ? '✓ 本机环回端点可免 Key 使用（如需鉴权可录入 API Key）'
            : `等待配置 ${hint.label} API Key（点击「录入 API Key」）`;

      syncSettingsModelForm(settings, statusText);
      if (!opts.skipCatalogRefresh) {
        void refreshComposerModels();
      }
    }

    async function saveFromSettingsModels(replaceKey) {
      if (!replaceKey && !el('settings-model-form').reportValidity()) return;
      if (replaceKey && el('sm-base-url').required && !el('sm-base-url').reportValidity()) return;
      el('sm-save').disabled = el('sm-enter-key').disabled = el('sm-test').disabled = true;
      try {
        const provider = el('sm-provider').value;
        const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
        const saved = await desktop.saveModel({
          provider,
          model: el('sm-model').value.trim(),
          baseUrl: hint.showUrl ? el('sm-base-url').value.trim() : '',
          apiMode: hint.showApiMode ? el('sm-api-mode').value : hint.defaultApiMode,
          replaceKey,
        });
        displaySettings(saved);
        showSettingsToast(replaceKey ? '✓ 密钥已保存' : '✓ 模型已保存');
        if (replaceKey) void loadProviderModels({ autoSelect: true });
      } catch (error) {
        const msg = String(error?.message || '');
        el('sm-status').textContent = msg.includes('KEY_ENTRY_CANCELLED')
          ? '已取消录入'
          : msg.includes('INSECURE_BASE_URL')
            ? 'Base URL 仅允许 https:// 或本机环回 http://127.0.0.1'
            : msg.includes('INVALID_BASE_URL')
              ? '请填写合法的 Base URL'
              : '保存失败，请核对配置或系统钥匙串。';
      } finally {
        el('sm-save').disabled = el('sm-enter-key').disabled = el('sm-test').disabled = false;
      }
    }

    async function loadProviderModels({ autoSelect = true, refresh = false } = {}) {
      const seq = ++modelFetchSeq;
      const provider = el('sm-provider').value;
      const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
      const baseUrl = hint.showUrl ? el('sm-base-url').value.trim() : '';
      const select = el('sm-model-select');
      const hintEl = el('sm-models-hint');

      el('sm-refresh-models').disabled = true;
      hintEl.textContent = provider === 'acp'
        ? '正在通过 ACP 协议探测本机可执行 Agent 及可用模型列表…'
        : `正在从 ${hint.label} 自动获取可用模型列表…`;

      try {
        const res = await desktop.listModels({ provider, baseUrl, refresh });
        if (seq !== modelFetchSeq) return;

        if (!res.ok) {
          select.replaceChildren();
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = res.error === 'SUPERVISOR_KEY_REQUIRED'
            ? '录入 API Key 后自动拉取模型列表'
            : '未能自动拉取列表（可手动填写模型 ID）';
          select.append(opt);
          hintEl.textContent = res.error === 'SUPERVISOR_KEY_REQUIRED'
            ? `请先点击「录入 API Key」保存 ${hint.label} 密钥，保存后将自动读取模型列表。`
            : `拉取失败（${res.status ? `HTTP ${res.status} · ` : ''}${res.error || '请检查地址或密钥'}），仍可手动填写模型 ID。`;
          return;
        }

        const models = res.models || [];
        const currentModel = el('sm-model').value.trim();
        select.replaceChildren();
        if (!models.length) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = '服务端返回空列表，请手动填写模型 ID';
          select.append(opt);
          hintEl.textContent = '接口已连通，但未返回模型条目，请手动输入模型 ID。';
          return;
        }

        const placeholderOpt = document.createElement('option');
        placeholderOpt.value = '';
        placeholderOpt.textContent = provider === 'acp'
          ? `请选择本地 ACP Agent（共 ${models.filter(m => m.canExecute).length} 个可执行）`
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
        } else if (autoSelect && !currentModel && models.length > 0) {
          const preferred = provider === 'acp'
            ? models.find(m => m.canExecute)
            : (models.find(m => m.id === 'deepseek-chat') || models[0]);
          if (preferred) {
            select.value = preferred.id;
            el('sm-model').value = preferred.id;
            void saveFromSettingsModels(false);
          }
        }

        hintEl.textContent = provider === 'acp'
          ? `✓ 检测到 ${models.filter(m => m.canExecute).length} 个可执行本地 ACP Agent，选中后无需 API Key 即可直接驱动 Orca。`
          : `✓ 已自动读取 ${models.length} 个可用模型，下拉选中即可切换并保存。`;
      } catch {
        if (seq !== modelFetchSeq) return;
        hintEl.textContent = '拉取模型列表失败，可重试或手动填写模型 ID。';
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
      const agyCliInstallState = getAgyCliInstallState();

      if (!agents.length) {
        const emptyCard = document.createElement('div');
        emptyCard.className = 'matrix-card';
        const title = document.createElement('strong');
        title.textContent = '尚未添加任何 ACP Agent';
        const desc = document.createElement('div');
        desc.className = 'muted';
        desc.style.marginTop = '4px';
        desc.textContent = '默认不自动启用或探测本地 ACP。请在上方选择驱动模板（如 Antigravity）并可多次添加多个独立登录实例，或点击「＋ 自定义命令」注册。';
        emptyCard.append(title, desc);
        list.replaceChildren(emptyCard);
        return;
      }

      list.replaceChildren(...agents.map(agent => {
        const card = document.createElement('div');
        card.className = 'matrix-card';
        const top = document.createElement('div');
        top.className = 'matrix-top';
        const info = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = `${agent.name} (${agent.vendor})`;
        const driverBadge = document.createElement('span');
        driverBadge.className = 'mono-tag';
        driverBadge.style.marginLeft = '6px';
        driverBadge.textContent = agent.driverKind || 'acp';
        const idBadge = document.createElement('span');
        idBadge.className = 'mono-tag';
        idBadge.style.marginLeft = '4px';
        idBadge.textContent = agent.id;
        const headRow = document.createElement('div');
        headRow.append(strong, driverBadge, idBadge);

        const sub = document.createElement('div');
        sub.className = 'muted';
        const cmdInfo = agent.binary
          ? `${agent.binary}${agent.binarySource === 'managed' && agent.managedVersion ? ` (托管 v${agent.managedVersion})` : ''}${agent.args?.length ? ' ' + agent.args.join(' ') : ''}`
          : (agent.isCustom ? `命令不可执行：${agent.command}` : '未安装 CLI');
        const profileNote = agent.profileIsolation === 'isolated' && agent.profileDir
          ? ` · 独立目录 (${agent.profileDir})`
          : ' · 默认目录';
        const accountNote = agent.authStatus === 'signed_in' && agent.accountLabel
          ? ` · 账号：${agent.accountLabel}`
          : '';
        const probeNote = agent.protocolVersion
          ? ` · 已握手 ACP v${agent.protocolVersion}${agent.agentInfo?.name ? ` (${agent.agentInfo.name})` : ''}`
          : '';
        sub.textContent = cmdInfo + profileNote + accountNote + probeNote;
        info.append(headRow, sub);

        const right = document.createElement('div');
        right.className = 'btn-row';
        const isIsolated = agent.profileIsolation === 'isolated';
        const needsAuthFirst = isIsolated && agent.authStatus !== 'signed_in';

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
          toggleLabel.title = agent.canExecute ? '点击禁用此 Agent 参与编排' : '点击启用此 Agent 参与编排';
          const toggleInput = document.createElement('input');
          toggleInput.type = 'checkbox';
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
          probeBtn.textContent = '测试 ACP 握手';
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

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'btn-danger-ghost small';
        delBtn.textContent = '移除';
        delBtn.onclick = async () => {
          delBtn.disabled = true;
          try {
            await desktop.deleteCustomAgent(agent.id);
            agentAuthFlows.delete(agent.id);
            agentAuthDraftCodes.delete(agent.id);
            cliCommandHintByAgent.delete(agent.id);
            showSettingsToast(`✓ 已移除 ${agent.name}`);
            await scan();
          } catch {
            el('settings-agent-probe').textContent = '移除失败';
          }
        };
        right.append(delBtn);

        if (!agent.binary) {
          const cliPill = document.createElement('span');
          cliPill.className = 'pill warn';
          cliPill.textContent = '未安装 CLI';
          right.append(cliPill);
        } else if (isIsolated) {
          const authPill = document.createElement('span');
          const signedIn = agent.authStatus === 'signed_in';
          authPill.className = 'pill ' + (signedIn ? 'success' : '');
          authPill.textContent = signedIn
            ? (agent.accountLabel ? `✓ 已登录 · ${agent.accountLabel}` : '✓ 已登录')
            : '未登录';
          right.append(authPill);
        }

        if (agent.binary && !needsAuthFirst) {
          const pill = document.createElement('span');
          pill.className = 'pill ' + (agent.canExecute ? 'success' : agent.nativeAcp ? 'info' : '');
          pill.textContent = agent.canExecute ? '可执行' : agent.nativeAcp ? '仅握手' : '未启用';
          right.append(pill);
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

    function switchSettingsSection(section) {
      for (const b of document.querySelectorAll('.settings-nav-item')) {
        const isCurrent = b.dataset.section === section;
        b.classList.toggle('active', isCurrent);
        b.setAttribute('aria-selected', String(isCurrent));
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
      if (section === 'models') void loadProviderModels();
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
      for (const b of document.querySelectorAll('.settings-nav-item')) {
        b.onclick = () => switchSettingsSection(b.dataset.section);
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
      if (el('set-default-runtime-mode')) el('set-default-runtime-mode').onchange = e => void updateAppSettings({ defaultRuntimeMode: e.target.value });
      if (el('set-default-interaction-mode')) el('set-default-interaction-mode').onchange = e => void updateAppSettings({ defaultInteractionMode: e.target.value });
      if (el('set-autopilot-mode')) el('set-autopilot-mode').onchange = e => void updateAppSettings({ autopilotMode: e.target.checked });
      if (el('set-auto-accept-delivery')) el('set-auto-accept-delivery').onchange = e => void updateAppSettings({ autoAcceptDelivery: e.target.checked });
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
      if (el('set-approval-ttl')) el('set-approval-ttl').onchange = e => void updateAppSettings({ approvalTtlMin: Number(e.target.value) });
      if (el('set-cancel-grace')) el('set-cancel-grace').onchange = e => void updateAppSettings({ cancelGraceSec: Number(e.target.value) });
      if (el('set-acp-max-concurrency')) el('set-acp-max-concurrency').onchange = e => void updateAppSettings({ acpMaxConcurrencyPerAgent: Number(e.target.value) });
      if (el('set-acp-min-interval')) el('set-acp-min-interval').onchange = e => void updateAppSettings({ acpMinIntervalSec: Number(e.target.value) });
      if (el('set-acp-max-rph')) el('set-acp-max-rph').onchange = e => void updateAppSettings({ acpMaxRequestsPerHour: Number(e.target.value) });
      if (el('set-acp-cooldown-min')) el('set-acp-cooldown-min').onchange = e => void updateAppSettings({ acpCooldownOnRateLimitMin: Number(e.target.value) });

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

      if (el('sm-refresh-models')) el('sm-refresh-models').onclick = () => void loadProviderModels({ autoSelect: true, refresh: true });
      if (el('sm-base-url')) {
        el('sm-base-url').onchange = () => {
          if (el('sm-base-url').value.trim()) void loadProviderModels({ autoSelect: false });
        };
      }
      if (el('sm-model-select')) {
        el('sm-model-select').onchange = () => {
          const chosen = el('sm-model-select').value;
          if (!chosen) return;
          el('sm-model').value = chosen;
          void saveFromSettingsModels(false);
        };
      }
      if (el('sm-provider')) {
        el('sm-provider').onchange = () => {
          const id = el('sm-provider').value;
          const last = getLastModelSettings();
          el('sm-model').value = id === last?.provider ? (last?.model || '') : '';
          syncSettingsModelFields(id, false);
          void loadProviderModels({ autoSelect: true });
        };
      }
      if (el('settings-model-form')) el('settings-model-form').onsubmit = e => { e.preventDefault(); void saveFromSettingsModels(false); };
      if (el('sm-enter-key')) el('sm-enter-key').onclick = () => void saveFromSettingsModels(true);
      if (el('sm-clear-key')) {
        el('sm-clear-key').onclick = async () => {
          try {
            const saved = await desktop.clearModelKey(el('sm-provider').value);
            displaySettings(saved);
            showSettingsToast('✓ 密钥已清除');
          } catch {
            el('sm-status').textContent = '清除失败';
          }
        };
      }
      if (el('sm-test')) {
        el('sm-test').onclick = async () => {
          el('sm-test').disabled = true;
          el('sm-status').textContent = '正在测试模型端点连通性…';
          try {
            if (el('settings-model-form').reportValidity()) {
              await saveFromSettingsModels(false);
            }
            const res = await desktop.testModel();
            el('sm-status').textContent = res.ok
              ? (res.protocolVersion
                  ? `✓ ACP v${res.protocolVersion} 握手成功（${res.agentInfo?.name || el('sm-model').value} · ${res.latencyMs}ms）`
                  : `✓ 连接成功（HTTP ${res.status} · ${res.latencyMs}ms）`)
              : `× 连接失败（${res.status ? `HTTP ${res.status} · ` : ''}${res.error || '请检查模型与密钥'}）`;
          } catch (err) {
            el('sm-status').textContent = `× 无法测试：${String(err?.message || '').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')}`;
          } finally {
            el('sm-test').disabled = false;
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
