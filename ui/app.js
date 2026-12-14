const el = id => document.getElementById(id);

let agents = [];
let roles = [];
let excluded = [];
const replyingConversations = new Set();
const replyingStartedAt = new Map();
let projectInfo = null;
let drafts = [];
let active = null;
let activeRunDetail = null;
let inspectedRunOverride = null; // { conversationId, runId, tasks, status, goal } | null
let activeRunRefreshSeq = 0;
let eventStream = [];
let eventCursor = 0;
let editingThreadId = null;
let editingMessageId = null;
let selectedTaskId = null;
let installedSkills = [];
let installedPlugins = [];
let enabledPluginCommands = [];
let enabledPluginViews = [];
let lastPluginSnapshot = null;
let lastPluginSnapshotRevision = 0;
let skillsRefreshSeq = 0;
const pendingPluginToggleKeys = new Set();
let activePluginResultDialog = null;
let activeProjectModal = null;
let activeEditProjectModal = null;
let projectCloneInProgress = false;
let workspaceSyncSeq = 0;
let pendingApprovalFocus = null;
let pinnedComposerApprovalTarget = null;
let pendingDeliveryFocus = null;
const mountedPluginViews = new Map();
const pluginViewEventSubscribers = new Set();
let lastCatalog = null;
let composerCatalogState = 'loading'; // 'loading' | 'ready' | 'error'
let composerCatalogHasModels = false;
let pendingModelConfigReturn = null;
let preClickComposerFocusSnap = null;
let lastDraftFocusedWithinComposer = false;

function hasAnyAvailableModelInCatalog(catalog) {
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : [];
  return groups.some(g => Array.isArray(g?.models) && g.models.some(m => m && m.id && m.id !== '__settings__'));
}

function isModelCatalogEmptyConfigured() {
  return composerCatalogState === 'ready' && !composerCatalogHasModels;
}

function getActivePluginViewSubscriptionCount() {
  return pluginViewEventSubscribers.size;
}
let selectedSourceKey = '';
let chatAnchors = [];
let chatAnchorsSig = '';
let chatAnchorHoveredIndex = -1;
let chatAnchorInViewSet = new Set();
let chatAnchorRafId = 0;
let chatAnchorFlashTimer = null;
let chatAnchorFlashedEl = null;
let canvasFocusConvId = null;
let conversationCanvas = null;
let agentViewMode = localStorage.getItem('super-agent.agentViewMode') || 'split';
let executionMode = localStorage.getItem('super-agent.executionMode') || 'step';
if (executionMode === 'agy_codex_accept') {
  executionMode = 'duo';
  localStorage.setItem('super-agent.executionMode', 'duo');
}
let duoPresetsList = [
  {
    id: 'preset-agy-codex',
    name: '反重力施工 · Codex 主导验收',
    leadAgentId: 'codex',
    builderAgentId: 'antigravity',
    leadModel: '',
    builderModel: '',
    maxRounds: 4,
    acceptanceCriteria: '',
    builtin: true,
  },
];
let duoConfig = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem('super-agent.duoConfig') || 'null');
    if (raw && typeof raw === 'object') {
      return {
        leadAgentId: typeof raw.leadAgentId === 'string' ? raw.leadAgentId : '',
        builderAgentId: typeof raw.builderAgentId === 'string' ? raw.builderAgentId : '',
        leadModel: typeof raw.leadModel === 'string' ? raw.leadModel : '',
        builderModel: typeof raw.builderModel === 'string' ? raw.builderModel : '',
        maxRounds: Math.min(12, Math.max(1, Number(raw.maxRounds || 4) || 4)),
        acceptanceCriteria: typeof raw.acceptanceCriteria === 'string' ? raw.acceptanceCriteria : '',
        presetId: typeof raw.presetId === 'string' ? raw.presetId : '',
      };
    }
  } catch {}
  return { leadAgentId: '', builderAgentId: '', leadModel: '', builderModel: '', maxRounds: 4, acceptanceCriteria: '', presetId: '' };
})();
let duoLeadPicker = null;
let duoBuilderPicker = null;
let duoLeadModelPicker = null;
let duoBuilderModelPicker = null;
let duoMoreMenuOpen = false;

function isDuoModeValue(mode) {
  return mode === 'duo' || mode === 'agy_codex_accept';
}

function saveDuoConfigLocal() {
  try {
    localStorage.setItem('super-agent.duoConfig', JSON.stringify(duoConfig));
  } catch {}
}

function getAllDuoPresets() {
  const seen = new Set();
  const list = [];
  for (const p of duoPresetsList) {
    if (!p?.id || seen.has(p.id)) continue;
    seen.add(p.id);
    list.push(p);
  }
  if (Array.isArray(appSettings?.duoPresets)) {
    for (const p of appSettings.duoPresets) {
      if (!p?.id || seen.has(p.id)) continue;
      seen.add(p.id);
      list.push(p);
    }
  }
  return list;
}

async function refreshDuoPresets() {
  if (typeof window.desktop?.listDuoPresets !== 'function') return;
  try {
    const list = await window.desktop.listDuoPresets();
    if (Array.isArray(list) && list.length) {
      duoPresetsList = list;
    }
  } catch {}
  syncDuoPanelControls();
  if (currentView === 'settings') renderDuoSettingsSection();
}

function getEffectiveDuoConfig() {
  const leadAgentId = String(duoConfig.leadAgentId || appSettings?.duoDefaultLeadAgentId || '').trim();
  const builderAgentId = String(duoConfig.builderAgentId || appSettings?.duoDefaultBuilderAgentId || '').trim();
  const leadModel = String(
    duoConfig.leadModel
    || (leadAgentId && appSettings?.duoDefaultLeadAgentId === leadAgentId ? appSettings?.duoDefaultLeadModel : '')
    || '',
  ).trim();
  const builderModel = String(
    duoConfig.builderModel
    || (builderAgentId && appSettings?.duoDefaultBuilderAgentId === builderAgentId ? appSettings?.duoDefaultBuilderModel : '')
    || '',
  ).trim();
  const maxRounds = Math.min(12, Math.max(1, Number(duoConfig.maxRounds || appSettings?.duoDefaultMaxRounds || 4) || 4));
  const acceptanceCriteria = String(duoConfig.acceptanceCriteria || '').trim();
  const presetId = String(duoConfig.presetId || '').trim();
  return { leadAgentId, builderAgentId, leadModel, builderModel, maxRounds, acceptanceCriteria, presetId };
}

function describeAgentUnavailableReason(agent, agentId) {
  if (!agent) return `未检测到 Agent（${agentId}）`;
  if (agent.unavailableReason) return agent.unavailableReason;
  if (agent.authHint) return agent.authHint;
  if (!agent.binary && !agent.nativeAcp) return '未在 PATH 中检测到可执行 CLI';
  if (!agent.canExecute) return '未启用或不支持执行能力';
  return '当前不可用或未完成认证';
}

function validateDuoSelection() {
  const cfg = getEffectiveDuoConfig();
  if (!cfg.leadAgentId || !cfg.builderAgentId) {
    return {
      ok: false,
      reason: '请先在「双 Agent 协作配置」中选择主导者和施工方。',
      leadProfile: null,
      builderProfile: null,
      config: cfg,
    };
  }
  const leadProfile = agents.find(a => a.id === cfg.leadAgentId) || null;
  const builderProfile = agents.find(a => a.id === cfg.builderAgentId) || null;
  if (!leadProfile || leadProfile.available === false || !leadProfile.canExecute) {
    return {
      ok: false,
      reason: `主导者（${leadProfile?.name || cfg.leadAgentId}）不可用：${describeAgentUnavailableReason(leadProfile, cfg.leadAgentId)}`,
      leadProfile,
      builderProfile,
      config: cfg,
    };
  }
  if (!builderProfile || builderProfile.available === false || !builderProfile.canExecute) {
    return {
      ok: false,
      reason: `施工方（${builderProfile?.name || cfg.builderAgentId}）不可用：${describeAgentUnavailableReason(builderProfile, cfg.builderAgentId)}`,
      leadProfile,
      builderProfile,
      config: cfg,
    };
  }
  return { ok: true, reason: '', leadProfile, builderProfile, config: cfg };
}
let agentFilter = 'all';
const seenEventIds = new Set();
const liveStreamByTask = new Map();
const liveStreamByRunTask = new Map();
const taskConsoleScrollState = new Map();
let pipelineReturnToGrid = null;
let pendingPipelineScrollTaskId = null;
let lastPipelineControlsSig = '';
let lastExecCtaSig = '';
const liveTurnByConv = new Map();
let liveTurnRenderTimer = null;
let liveTurnScrollRaf = null;
let liveTurnScrollSeq = 0;
let liveTurnFollowConvId = null;
let liveTurnFollowMinTop = -1;

function cancelLiveTurnScrollFollow() {
  liveTurnScrollSeq += 1;
  liveTurnFollowConvId = null;
  liveTurnFollowMinTop = -1;
  if (liveTurnScrollRaf !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(liveTurnScrollRaf);
  }
  liveTurnScrollRaf = null;
}
const pendingCanvasStreamConvs = new Set();
let canvasLiveRenderTimer = null;

const STATE_LABELS = {
  CREATED: '已创建',
  BLOCKED: '等待依赖',
  READY: '待执行',
  RUNNING: '执行中',
  WAITING_APPROVAL: '待审批',
  WAITING_AGENT: '等待 Agent',
  WAITING_USER_INPUT: '待答复',
  SUCCEEDED: '已完成',
  FAILED: '执行失败',
  INTERRUPTED: '中断待核查',
  CANCEL_REQUESTED: '确认停止中',
  CANCELLED: '已取消',
};

const STATE_TONE = {
  RUNNING: 'info',
  WAITING_AGENT: 'info',
  WAITING_APPROVAL: 'warn',
  WAITING_USER_INPUT: 'warn',
  CANCEL_REQUESTED: 'warn',
  SUCCEEDED: 'success',
  FAILED: 'danger',
  INTERRUPTED: 'danger',
  CANCELLED: '',
  READY: '',
  BLOCKED: '',
};

const QUESTION_STATUS_LABELS = {
  pending: '待答复',
  answered: '已答复',
  cancelled: '已取消',
  interrupted: '已中断失效',
  expired: '已过期',
};
const taskQuestionDraftsById = new Map();
const taskQuestionErrorsById = new Map();
const submittingTaskQuestionIds = new Set();

const ACCEPTANCE_LABELS = {
  pending: '待验收',
  passed: '验收通过',
  failed: '验收未通过',
  skipped: '跳过验收',
};

const KIND_LABELS = {
  plan: '规划',
  execute: '执行',
  review: '独立审查',
  repair: '修复',
  merge: '合并',
};

const PROVIDER_HINTS = {
  acp: {
    label: '本地 ACP Agent',
    modelPlaceholder: '例如 codex / claude / opencode',
    urlPlaceholder: '',
    showUrl: false,
    requireUrl: false,
    showApiMode: false,
    defaultApiMode: 'acp',
    isAcp: true,
  },
  openai: {
    label: 'OpenAI',
    modelPlaceholder: '例如 gpt-5.2 / gpt-4.1',
    urlPlaceholder: 'https://api.openai.com/v1（留空使用官方默认）',
    showUrl: false,
    requireUrl: false,
    showApiMode: true,
    defaultApiMode: 'responses',
  },
  anthropic: {
    label: 'Anthropic',
    modelPlaceholder: '例如 claude-sonnet-4-6',
    urlPlaceholder: 'https://api.anthropic.com/v1（留空使用官方默认）',
    showUrl: false,
    requireUrl: false,
    showApiMode: false,
    defaultApiMode: 'chat',
  },
  deepseek: {
    label: 'DeepSeek',
    modelPlaceholder: '例如 deepseek-flash / deepseek-v4-pro',
    urlPlaceholder: 'https://api.deepseek.com/v1（留空使用官方默认）',
    showUrl: true,
    requireUrl: false,
    showApiMode: false,
    defaultApiMode: 'chat',
  },
  'openai-compatible': {
    label: 'OpenAI Compatible API',
    modelPlaceholder: '例如 deepseek-ai/DeepSeek-V3 或 qwen2.5-coder:32b',
    urlPlaceholder: 'https://api.example.com/v1 或 http://127.0.0.1:11434/v1',
    showUrl: true,
    requireUrl: true,
    showApiMode: true,
    defaultApiMode: 'chat',
  },
};

try { excluded = JSON.parse(localStorage.getItem('super-agent.excluded')) ?? []; } catch {}

let appSettings = {
  theme: localStorage.getItem('super-agent.theme') || 'system',
  density: 'comfortable',
  autoExpandOutput: true,
  confirmOnQuit: true,
  desktopNotifications: true,
  notifyOnlyWhenUnfocused: true,
  dockBadgeEnabled: true,
  maxConcurrency: 3,
  maxDelegationDepth: 1,
  maxRetriesPerTask: 2,
  maxRepairRounds: 2,
  maxTasksPerRun: 12,
  planningTimeoutSec: 120,
  taskTimeoutSec: 300,
  autoDispatchReady: false,
  defaultTaskMode: 'read-only',
  defaultRuntimeMode: 'auto-accept-edits',
  defaultInteractionMode: 'default',
  autopilotMode: false,
  autoAcceptDelivery: false,
  worktreeRootMode: 'tmpdir',
  customWorktreeDir: '',
  protectDirtyWorktree: true,
  requireMergeApproval: true,
  preserveFailedWorktree: true,
  approvalTtlMin: 30,
  cancelGraceSec: 5,
};

const RUNTIME_MODE_CONFIG = {
  'approval-required': {
    id: 'approval-required',
    label: '监督',
    desc: '仅安全只读操作自动放行；修改文件和执行命令均需手动审批。',
    risk: 'low',
  },
  'auto-accept-edits': {
    id: 'auto-accept-edits',
    label: '自动改文件',
    desc: '工作区内读写与编辑自动放行，执行命令前询问。',
    risk: 'medium',
  },
  auto: {
    id: 'auto',
    label: '自动',
    desc: '常规安全命令与工作区内编辑自动放行，高风险命令仍需确认。',
    risk: 'medium',
  },
  'full-access': {
    id: 'full-access',
    label: '完全放行',
    desc: '除 git push、高危删除和越界写入等硬红线外全部自动批准。',
    risk: 'high',
  },
};

const RUNTIME_MODE_ORDER = ['approval-required', 'auto-accept-edits', 'auto', 'full-access'];
const pendingDirectApprovalsByConv = new Map();
const composerAttachmentsByConv = new Map();
const sentHistoryByConv = new Map();
const draftHistoryIndexByConv = new Map();
let workspaceFilesCache = { rootPath: null, files: [], fetchedAt: 0, promise: null };

function normalizeRuntimeModeValue(mode) {
  return RUNTIME_MODE_CONFIG[mode] ? mode : 'auto-accept-edits';
}

function normalizeInteractionModeValue(mode) {
  return mode === 'plan' ? 'plan' : 'default';
}

function getEffectiveRuntimeMode(draft = currentDraft()) {
  if (draft && draft.runtimeMode && RUNTIME_MODE_CONFIG[draft.runtimeMode]) {
    return draft.runtimeMode;
  }
  return normalizeRuntimeModeValue(appSettings.defaultRuntimeMode);
}

function getEffectiveInteractionMode(draft = currentDraft()) {
  if (draft && draft.interactionMode) {
    return normalizeInteractionModeValue(draft.interactionMode);
  }
  return normalizeInteractionModeValue(appSettings.defaultInteractionMode);
}

function getEffectiveAutopilotMode(draft = currentDraft()) {
  if (draft && typeof draft.autopilotMode === 'boolean') {
    return draft.autopilotMode;
  }
  return Boolean(appSettings.autopilotMode);
}

function createRuntimeModeSvg(mode) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.4');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const p = document.createElementNS(ns, 'path');
  if (mode === 'approval-required') {
    p.setAttribute('d', 'M8 1.8 13.2 4v3.8c0 3.2-2.2 5.4-5.2 6.4-3-1-5.2-3.2-5.2-6.4V4L8 1.8Z');
    svg.appendChild(p);
    const p2 = document.createElementNS(ns, 'path');
    p2.setAttribute('d', 'M6 8h4M8 6v4');
    svg.appendChild(p2);
  } else if (mode === 'auto-accept-edits') {
    p.setAttribute('d', 'M8 1.8 13.2 4v3.8c0 3.2-2.2 5.4-5.2 6.4-3-1-5.2-3.2-5.2-6.4V4L8 1.8Z');
    svg.appendChild(p);
    const p2 = document.createElementNS(ns, 'path');
    p2.setAttribute('d', 'm5.7 8.1 1.6 1.6 3-3.1');
    svg.appendChild(p2);
  } else if (mode === 'auto') {
    p.setAttribute('d', 'M9.2 1.8 4 8.8h3.7L6.8 14.2 12 7.2H8.3l.9-5.4Z');
    svg.appendChild(p);
  } else {
    p.setAttribute('d', 'M8 2.2 13.6 12.6H2.4L8 2.2Z');
    svg.appendChild(p);
    const p2 = document.createElementNS(ns, 'path');
    p2.setAttribute('d', 'M8 6.4v2.8M8 11v.1');
    svg.appendChild(p2);
  }
  return svg;
}

function updatePermPreview(mode) {
  const cfg = RUNTIME_MODE_CONFIG[normalizeRuntimeModeValue(mode)];
  if (el('perm-preview-title')) el('perm-preview-title').textContent = cfg.label;
  if (el('perm-preview-desc')) el('perm-preview-desc').textContent = cfg.desc;
}

function syncComposerModeControls(draft = currentDraft()) {
  const effectiveAutopilot = getEffectiveAutopilotMode(draft);
  const interactionMode = getEffectiveInteractionMode(draft);
  const runtimeMode = (effectiveAutopilot && interactionMode !== 'plan')
    ? 'full-access'
    : getEffectiveRuntimeMode(draft);
  const cfg = RUNTIME_MODE_CONFIG[runtimeMode] || RUNTIME_MODE_CONFIG['auto-accept-edits'];
  const permBtn = el('composer-perm-btn');
  const permLabel = el('composer-perm-label');
  const permIcon = el('composer-perm-icon');
  const isPlan = interactionMode === 'plan';
  const isAutopilotActive = effectiveAutopilot && !isPlan;
  if (permBtn) {
    permBtn.dataset.mode = runtimeMode;
    permBtn.classList.toggle('is-plan', isPlan);
    permBtn.classList.toggle('is-autopilot', isAutopilotActive);
    permBtn.title = isPlan
      ? '执行模式：Plan 仅规划（只分析不修改文件，按 Shift+Tab 切换）'
      : (isAutopilotActive
        ? '执行模式：无人值守 ⚡（全流程免审批，绝不 push；按 Shift+Tab 切换）'
        : `执行模式：${cfg.label}（${cfg.desc}；按 Shift+Tab 切换）`);
  }
  if (permLabel) {
    permLabel.textContent = isPlan ? 'Plan 仅规划' : (isAutopilotActive ? '无人值守 ⚡' : cfg.label);
  }
  if (permIcon) permIcon.replaceChildren(createRuntimeModeSvg(runtimeMode));

  const group = el('composer-perm-radiogroup');
  if (group) {
    for (const seg of group.querySelectorAll('.perm-seg-btn')) {
      const m = seg.dataset.mode;
      const activeSeg = m === runtimeMode;
      seg.classList.toggle('active', activeSeg);
      seg.setAttribute('aria-checked', activeSeg ? 'true' : 'false');
    }
  }
  updatePermPreview(runtimeMode);

  const resetBtn = el('composer-perm-reset');
  if (resetBtn) {
    const isOverridden = Boolean(
      (draft && draft.runtimeMode && draft.runtimeMode !== normalizeRuntimeModeValue(appSettings.defaultRuntimeMode)) ||
      (draft && typeof draft.autopilotMode === 'boolean' && draft.autopilotMode !== Boolean(appSettings.autopilotMode))
    );
    resetBtn.classList.toggle('hidden', !isOverridden);
  }

  const planBtn = el('composer-plan-btn');
  if (planBtn) {
    const isPlan = interactionMode === 'plan';
    planBtn.classList.toggle('active', isPlan);
    planBtn.setAttribute('aria-pressed', isPlan ? 'true' : 'false');
  }

  const autopilotBtn = el('composer-autopilot-btn');
  if (autopilotBtn) {
    const isAutopilotActive = effectiveAutopilot && interactionMode !== 'plan';
    autopilotBtn.classList.toggle('active', isAutopilotActive);
    autopilotBtn.setAttribute('aria-pressed', isAutopilotActive ? 'true' : 'false');
    autopilotBtn.title = isAutopilotActive
      ? '无人值守已开启：自动放行权限、无冲突时自动本地合并与验收交付（禁止 git push 等硬红线仍需确认），点击关闭'
      : '无人值守（免审批托管）：仅提交任务等待完成，全流程免人工介入，点击开启';
  }
}

async function setActiveConversationModes(patch = {}) {
  const draft = currentDraft();
  if (!draft) return;
  if ('runtimeMode' in patch) {
    draft.runtimeMode = patch.runtimeMode ? normalizeRuntimeModeValue(patch.runtimeMode) : null;
  }
  if ('interactionMode' in patch) {
    draft.interactionMode = patch.interactionMode ? normalizeInteractionModeValue(patch.interactionMode) : null;
  }
  if ('autopilotMode' in patch) {
    draft.autopilotMode = typeof patch.autopilotMode === 'boolean' ? patch.autopilotMode : null;
  }
  syncComposerModeControls(draft);
  if (draft.id && window.desktop?.setConversationModes) {
    try {
      await window.desktop.setConversationModes(draft.id, {
        runtimeMode: draft.runtimeMode ?? null,
        interactionMode: draft.interactionMode ?? null,
        autopilotMode: typeof draft.autopilotMode === 'boolean' ? draft.autopilotMode : null,
      });
    } catch {}
  }
}

function syncComposerModelTrigger() {
  const labelEl = el('composer-model-trigger-label');
  const knobEl = el('composer-model-knob-chip');
  const pill = el('composer-model-pill');
  if (!labelEl) return;

  if (isModelCatalogEmptyConfigured()) {
    labelEl.textContent = '配置模型';
    labelEl.title = '尚未配置可用模型，点击进入「设置 → 模型与提供方」';
    if (pill) {
      pill.classList.add('is-config-model');
      pill.setAttribute('aria-expanded', 'false');
      pill.title = '尚未配置可用模型，点击进入「设置 → 模型与提供方」';
    }
    if (knobEl) {
      knobEl.textContent = '';
      knobEl.classList.add('hidden');
    }
    return;
  }

  if (pill) pill.classList.remove('is-config-model');

  if (!composerCatalogHasModels && composerCatalogState === 'loading') {
    labelEl.textContent = '读取中…';
    labelEl.title = '正在读取可用模型目录…';
    if (pill) pill.title = '正在读取可用模型目录…';
    if (knobEl) {
      knobEl.textContent = '';
      knobEl.classList.add('hidden');
    }
    return;
  }

  if (!composerCatalogHasModels && composerCatalogState === 'error') {
    labelEl.textContent = '读取模型失败';
    labelEl.title = '模型目录读取失败，点击查看来源或前往设置';
    if (pill) pill.title = '模型目录读取失败，点击查看来源或前往设置';
    if (knobEl) {
      knobEl.textContent = '';
      knobEl.classList.add('hidden');
    }
    return;
  }

  const sel = el('composer-model-select');
  const srcSel = el('composer-source-select');
  const srcLabel = (srcSel?.selectedOptions?.[0]?.textContent || '').trim();
  let chosenLabel = '';
  let hasSelectedModel = false;
  if (sel) {
    const opt = sel.selectedOptions?.[0];
    if (opt && opt.value && opt.value !== '__settings__') {
      chosenLabel = (opt.textContent || opt.value).trim();
      hasSelectedModel = Boolean(chosenLabel);
    } else if (sel.value && sel.value !== '__settings__') {
      chosenLabel = sel.value;
      hasSelectedModel = true;
    }
  }
  if (!chosenLabel) {
    chosenLabel = srcLabel && srcSel?.value && srcSel.value !== '__settings__'
      ? `${srcLabel} · 无模型`
      : '选择模型';
  }
  labelEl.textContent = chosenLabel;
  labelEl.title = chosenLabel;

  let knobText = '';
  if (knobEl) {
    const acpWrap = el('composer-acp-options');
    if (acpWrap && !acpWrap.classList.contains('hidden')) {
      const selects = [...acpWrap.querySelectorAll('select')];
      const parts = selects
        .map(s => (s.selectedOptions?.[0]?.textContent || s.value || '').trim())
        .filter(Boolean);
      if (parts.length > 0) knobText = parts[0];
    }
    knobEl.textContent = knobText;
    knobEl.classList.toggle('hidden', !knobText);
  }

  if (pill) {
    if (hasSelectedModel) {
      const srcSuffix = srcLabel && srcSel?.value && srcSel.value !== '__settings__' ? `（${srcLabel}）` : '';
      const knobSuffix = knobText ? ` · ${knobText}` : '';
      pill.title = `当前模型：${chosenLabel}${srcSuffix}${knobSuffix}（点击切换来源、模型与思考参数）`;
    } else {
      pill.title = '当前来源暂无可用模型，点击切换其他来源或前往配置';
    }
  }
}
let lastModelSettings = null;
const agentAuthFlows = new Map();
const agentAuthDraftCodes = new Map();
let agyCliInstallState = null;
let agyCliAvailability = null;
let currentView = 'workspace';
let prevInspectorOpen = null;
let renderedConversationId = null;
let savedWorkspaceScrollTop = 0;
let lastApprovalsSig = '';
let lastInlineAlertsSig = '';
let lastExpandedDetailSig = '';
let saveStatusTimer = null;
let activeConfirmDialog = null;
const deletingThreadIds = new Set();
const startingWorkflowRunIds = new Set();
const workspaceScrollTopByConv = new Map();
const workspaceScrollStateByConv = new Map();
const knownMessageKeysByConv = new Map();
const hydratedConversations = new Set();
const CONVERSATION_TURN_CACHE_MAX = 6;
const CONVERSATION_TURN_CACHE_MAX_NODES = 400;
const TURN_PAGE_THRESHOLD = 80;
const TURN_PAGE_SIZE = 60;
const conversationTurnCache = new Map();
const turnPageByConv = new Map();
const chatAnchorCacheByConv = new Map();
const queueRefreshSeqByConv = new Map();
let activeTurnNodesByKey = new Map();
let parkedTurnNodeCount = 0;
let lastRenderedTurnMeta = null;
let lastSidebarRenderedDraftIds = [];
let workspaceScrollRestoreSeq = 0;
let chatAnchorStyledIndices = new Set();
let turnPageScrollExpandScheduled = false;
const TIMELINE_NEAR_BOTTOM_PX = 56;
const inlineEditDrafts = new Map();
const executionExpandedByConv = new Map();
const resolvedApprovalsByRun = new Map();
const approvalEvidenceTabById = new Map();
const deliveryEvidenceTabById = new Map();
const deliveryReworkOpenById = new Map();
const deliveryReworkDraftById = new Map();
const deliveryHistoryExpandedByWork = new Map();
const workflowHandoffExpandedByWork = new Map();
const workflowGuidanceOpenByWork = new Map();
const workflowGuidanceDraftByWork = new Map();
const pendingDeliveryDecisionIds = new Set();
let lastDeliveryPanelSig = '';
const activeFadeAnimations = new WeakMap();
const steerConflictByConv = new Map();
const dismissedSteerRecoveryIds = new Set();
const editingQueueItemByConv = new Map();
const composerSteerAnchorByConv = new Map();
const composerCaretByConv = new Map();
const lastOwnerKeyByConv = new Map();
const draftVersionByConv = new Map();
const failedEnqueueByConv = new Map();
const inFlightEnqueueSubmitVersionByConv = new Map();
let saveStatusLockUntil = 0;
let saveStatusOwnerConvId = null;
let suppressWorkspaceScrollSave = false;
let pendingScrollRestoreConvId = null;

function getDraftVersion(convId) {
  return convId ? (draftVersionByConv.get(convId) || 0) : 0;
}

function bumpDraftVersion(convId) {
  if (!convId) return 0;
  const next = getDraftVersion(convId) + 1;
  draftVersionByConv.set(convId, next);
  return next;
}

function isDraftReplying(draft) {
  return Boolean(draft && (replyingConversations.has(draft.id) || draft.isReplying));
}

function clearConversationReplyingState(convId, draftObj = null) {
  if (!convId) return;
  if (convId === active) cancelLiveTurnScrollFollow();
  replyingConversations.delete(convId);
  replyingStartedAt.delete(convId);
  liveTurnByConv.delete(convId);
  liveQuotaWaitByConv.delete(convId);
  const target = draftObj || drafts.find(d => d.id === convId) || null;
  if (target) {
    target.isReplying = false;
    target.quotaWait = null;
  }
  scheduleQuotaCountdownTick();
  if (currentView === 'canvas' && conversationCanvas) {
    conversationCanvas.updateLiveStream(convId, null);
  }
}

function isConversationBusy(draft) {
  if (!draft) return false;
  if (isDraftReplying(draft)) return true;
  if (draft.execution?.isBusy) return true;
  const tasks = draft.plan || [];
  return tasks.some(t => ['RUNNING', 'WAITING_AGENT', 'WAITING_USER_INPUT', 'CANCEL_REQUESTED'].includes(t.state));
}

function usesFollowUpInput(draft) {
  return Boolean(
    draft && (
      draft.runId
      || draft.plan?.[0]?.runId
      || draft.messages?.length
      || draft.queue?.items?.length
      || isConversationBusy(draft)
    ),
  );
}

function getLatestConversationRunId(draft) {
  return draft?.runId || draft?.plan?.[0]?.runId || null;
}

function getDisplayedRunId(draft) {
  if (draft && inspectedRunOverride?.conversationId === draft.id && inspectedRunOverride.runId) {
    return inspectedRunOverride.runId;
  }
  return getLatestConversationRunId(draft);
}

function isViewingHistoricalRun(draft) {
  if (!draft || !inspectedRunOverride || inspectedRunOverride.conversationId !== draft.id || !inspectedRunOverride.runId) {
    return false;
  }
  const latestRunId = getLatestConversationRunId(draft);
  return Boolean(latestRunId && latestRunId !== inspectedRunOverride.runId);
}

function getDisplayedRunTasks(draft) {
  if (draft && inspectedRunOverride?.conversationId === draft.id && inspectedRunOverride.runId) {
    if (activeRunDetail?.runId === inspectedRunOverride.runId) {
      return activeRunDetail.tasks || [];
    }
    return Array.isArray(inspectedRunOverride.tasks) ? inspectedRunOverride.tasks : [];
  }
  return draft?.plan ?? [];
}

function mergeSteersById(existing = [], incoming = []) {
  const map = new Map();
  for (const s of Array.isArray(existing) ? existing : []) {
    if (s?.id) map.set(s.id, s);
  }
  for (const s of Array.isArray(incoming) ? incoming : []) {
    if (s?.id) map.set(s.id, s);
  }
  return [...map.values()].sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')));
}

function snapshotSteerTarget(steering) {
  if (!steering || !steering.available) return null;
  const label = steering.targetSummary
    ? String(steering.targetSummary).replace(/^发给\s*/, '')
    : (steering.targetAgentName || '协调 Agent');
  return {
    targetKey: steering.targetExecutorKey || '',
    agentId: steering.targetAgentId || '',
    agentName: steering.targetAgentName || '协调 Agent',
    phase: steering.targetPhase || '',
    roundNo: steering.targetRoundNo || 1,
    runId: steering.runId || null,
    turnId: steering.turnId || null,
    label,
    stale: false,
    latestTargetName: null,
    latestTargetSummary: null,
  };
}

function getActiveDraftInputText(draft) {
  if (!draft) return '';
  return usesFollowUpInput(draft) ? (draft.followUpText || '') : (draft.body || '');
}

function setActiveDraftInputText(draft, text) {
  if (!draft) return;
  if (usesFollowUpInput(draft)) draft.followUpText = text;
  else draft.body = text;
  bumpDraftVersion(draft.id);
  if (active === draft.id) {
    const ta = el('draft');
    if (ta) {
      ta.value = text;
      autoResizeTextarea();
    }
  }
}

function syncSteerAnchorOnDraftInput(draft, rawText) {
  if (!draft?.id) return;
  const clean = String(rawText ?? '').trim();
  if (!clean || !isConversationBusy(draft)) {
    composerSteerAnchorByConv.delete(draft.id);
    return;
  }
  const existing = composerSteerAnchorByConv.get(draft.id);
  if (!existing) {
    const snap = snapshotSteerTarget(getSteeringCapabilityInfo(draft));
    if (snap) composerSteerAnchorByConv.set(draft.id, snap);
  }
}

function reconcileSteerAnchorWithLive(draft, liveSteering) {
  if (!draft?.id) return null;
  const anchor = composerSteerAnchorByConv.get(draft.id) || null;
  if (!anchor) return null;
  const hasDraft = Boolean(getActiveDraftInputText(draft).trim());
  if (!hasDraft) {
    composerSteerAnchorByConv.delete(draft.id);
    return null;
  }
  const liveKey = liveSteering?.targetExecutorKey || '';
  if (liveSteering?.available && anchor.targetKey && liveKey && anchor.targetKey !== liveKey) {
    anchor.stale = true;
    anchor.latestTargetName = liveSteering.targetAgentName || '新执行器';
    anchor.latestTargetSummary = liveSteering.targetSummary || `发给 ${anchor.latestTargetName}`;
  }
  return anchor;
}

function getSteerButtonLabelInfo(steering) {
  const isWorkflowVerifyingCheckpoint = !steering?.supportsLiveDelivery
    && steering?.targetKind === 'workflow_stage'
    && steering?.targetPhase === 'verifying';
  return {
    isWorkflowVerifyingCheckpoint,
    label: steering?.supportsLiveDelivery
      ? '立即引导'
      : (isWorkflowVerifyingCheckpoint ? '补充下轮要求' : '下一检查点引导'),
  };
}

function getSteeringCapabilityInfo(draft) {
  const execSteering = draft?.execution?.steering;
  if (execSteering && typeof execSteering === 'object') {
    return execSteering;
  }
  return {
    available: isConversationBusy(draft),
    targetKind: 'coordinator',
    targetAgentId: 'super-agent',
    targetAgentName: '协调 Agent (Orca)',
    targetPhase: null,
    targetRoundNo: null,
    targetTaskId: null,
    targetExecutorKey: '',
    targetSummary: '',
    targetAmbiguous: false,
    driverKind: 'mastra-coordinator',
    supportsLiveDelivery: false,
    deliveryMode: 'checkpoint',
    deliveryCapabilityLabel: '待下一检查点投递（当前执行驱动不支持运行中即时注入）',
    runId: draft?.runId || null,
    turnId: null,
    activeTaskLabel: null,
  };
}

function steerDeliveryToneClass(status) {
  if (status === 'delivered_live') return ' live';
  if (status === 'applied') return ' applied';
  if (status === 'delivering' || status === 'queued_for_checkpoint') return ' delivering';
  if (status === 'unknown') return ' unknown';
  if (status === 'failed') return ' failed';
  if (status === 'rejected') return ' rejected';
  if (status === 'cancelled') return ' cancelled';
  return '';
}

function formatSteerDeliveryLabel(steerOrMeta) {
  const status = steerOrMeta?.deliveryStatus || '';
  if (status === 'delivered_live') return '已送达 · 即时';
  if (status === 'applied') return '已送达 · 检查点';
  if (status === 'delivering' || status === 'queued_for_checkpoint') return '待投递 · 下一检查点';
  if (status === 'rejected') return '投递失败（驱动拒收）';
  if (status === 'failed') return '投递失败';
  if (status === 'unknown') return '投递结果未知';
  if (status === 'cancelled') return '已取消（目标任务已停止）';
  if (status === 'rejected_target_ended') return '未投递（目标已结束）';
  if (status === 'rejected_target_changed') return '未投递（目标已变化）';
  return steerOrMeta?.supportsLiveDelivery ? '已送达 · 即时' : '待投递 · 下一检查点';
}

function formatQueuePauseReason(queue) {
  if (!queue) return '';
  if (queue.pauseDetail) return queue.pauseDetail;
  if (queue.pauseReason === 'waiting_acceptance') return '当前工程交付等待人工验收，队列中后续需求已按原顺序保留，验收通过后继续执行。';
  if (queue.pauseReason === 'rework_in_progress') return '当前工作正在返工修复中，队列中独立需求保持原顺序等待，验收通过后继续执行。';
  if (queue.pauseReason === 'manual_stop') return '已手动停止当前任务，排队消息已保留；点击「恢复队列」后逐条执行。';
  if (queue.pauseReason === 'waiting_approval') return '存在待人工审批操作，排队消息已暂停等待审批处理。';
  if (queue.pauseReason === 'task_failed') return '当前运行存在失败或中断任务，排队消息已保留；请核查后手动恢复。';
  if (queue.pauseReason === 'steer_failed') return '检查点引导执行失败，已暂停后续队列；请核查后手动重试或恢复队列。';
  if (queue.pauseReason === 'steer_unknown') return '引导投递结果未知，已暂停后续队列以免重复执行；核查后可手动重试或恢复队列。';
  if (queue.pauseReason === 'approval_rejected') return '审批已拒绝，排队消息已暂停保留；确认后可手动恢复。';
  if (queue.pauseReason === 'interrupted') return '上次应用关闭前任务被中断，排队消息已保留；确认后可点击「恢复队列」。';
  return '队列已暂停，点击「恢复队列」后逐条发送。';
}

function cleanIpcError(err, fallback = '未知错误') {
  const raw = String(err?.message || err || '').trim();
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '').trim();
  return cleaned || fallback;
}

function showSidebarError(message) {
  const box = el('sidebar-error');
  const txt = el('sidebar-error-text');
  if (!box || !txt) return;
  txt.textContent = String(message || '操作失败');
  box.classList.remove('hidden');
}

function clearSidebarError() {
  const box = el('sidebar-error');
  const txt = el('sidebar-error-text');
  if (!box || !txt) return;
  txt.textContent = '';
  box.classList.add('hidden');
}

el('sidebar-error-dismiss')?.addEventListener('click', () => {
  clearSidebarError();
});

function showSaveStatus(text, { isError = false, persist = false, duration = 1500, priority = 'normal', convId = null } = {}) {
  if (convId && convId !== active) return;
  const node = el('saved');
  if (!node) return;
  const now = Date.now();
  if (priority === 'low' && now < saveStatusLockUntil) return;
  clearTimeout(saveStatusTimer);
  saveStatusTimer = null;
  if (!text) {
    saveStatusLockUntil = 0;
    saveStatusOwnerConvId = null;
    node.textContent = '';
    node.title = '';
    node.classList.remove('visible', 'error');
    return;
  }
  saveStatusOwnerConvId = convId || active || null;
  saveStatusLockUntil = priority === 'receipt' ? now + Math.max(duration, 1600) : 0;
  node.textContent = text;
  node.title = text;
  node.classList.toggle('error', Boolean(isError));
  node.classList.add('visible');
  if (!persist) {
    saveStatusTimer = setTimeout(() => {
      node.classList.remove('visible');
      node.title = '';
      saveStatusLockUntil = 0;
      saveStatusTimer = null;
    }, duration);
  }
}

const reducedMotionMedia = window.matchMedia('(prefers-reduced-motion: reduce)');
function prefersReducedMotion() {
  return Boolean(reducedMotionMedia.matches);
}

function cancelFadeAnimation(node) {
  if (!node) return;
  const anim = activeFadeAnimations.get(node);
  if (anim) {
    try { anim.cancel(); } catch {}
    activeFadeAnimations.delete(node);
  }
  if (typeof node.getAnimations === 'function') {
    try {
      for (const running of node.getAnimations()) {
        if (running?.id === 'orca-subtle-fade') running.cancel();
      }
    } catch {}
  }
  if (node.style) {
    if (node.style.opacity) node.style.opacity = '';
    if (node.style.transform) node.style.transform = '';
  }
}

function runSubtleFadeIn(node, duration = 120) {
  if (!node) return;
  cancelFadeAnimation(node);
  if (prefersReducedMotion() || typeof node.animate !== 'function') return;
  const anim = node.animate(
    [{ opacity: 0 }, { opacity: 1 }],
    { duration, easing: 'cubic-bezier(0.2, 0, 0, 1)', fill: 'none' },
  );
  try { anim.id = 'orca-subtle-fade'; } catch {}
  activeFadeAnimations.set(node, anim);
  const clear = () => {
    if (activeFadeAnimations.get(node) === anim) activeFadeAnimations.delete(node);
  };
  anim.onfinish = clear;
  anim.oncancel = clear;
}

// ===== Theme & Density =====
const darkMedia = window.matchMedia('(prefers-color-scheme: dark)');
function applyAppearance(settings = appSettings) {
  const effectiveTheme = settings.theme === 'system'
    ? (darkMedia.matches ? 'dark' : 'light')
    : settings.theme;
  document.documentElement.dataset.theme = effectiveTheme;
  document.documentElement.dataset.density = settings.density || 'comfortable';
  localStorage.setItem('super-agent.theme', settings.theme || 'system');
}
darkMedia.addEventListener('change', () => {
  if (appSettings.theme === 'system') applyAppearance();
});
applyAppearance();

el('theme-toggle').onclick = () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  void updateAppSettings({ theme: next });
};

// ===== Navigation =====
function releaseTurnNodeRefs(nodes) {
  if (!nodes) return;
  for (const node of nodes) {
    if (!node) continue;
    node._msgRef = null;
    node._draftRef = null;
  }
}

function evictConversationTurnCacheEntry(convId) {
  const entry = conversationTurnCache.get(convId);
  if (!entry) return;
  conversationTurnCache.delete(convId);
  parkedTurnNodeCount = Math.max(0, parkedTurnNodeCount - (entry.nodeCount || 0));
  releaseTurnNodeRefs(entry.byKey?.values());
}

function invalidateConversationTurnCache(convId) {
  if (!convId) return;
  evictConversationTurnCacheEntry(convId);
  turnPageByConv.delete(convId);
  chatAnchorCacheByConv.delete(convId);
  if (lastRenderedTurnMeta?.convId === convId) {
    lastRenderedTurnMeta = null;
  }
}

function isTimelineNearBottom(scroller, thresholdPx = TIMELINE_NEAR_BOTTOM_PX) {
  if (!scroller) return false;
  return (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) <= thresholdPx;
}

function captureTimelineReadingAnchor(scroller, turnsWrap) {
  if (!scroller || !turnsWrap || !turnsWrap.childElementCount) return null;
  const scrollerRect = scroller.getBoundingClientRect();
  if (!scrollerRect || scrollerRect.height <= 0) return null;
  const children = turnsWrap.children;
  let lo = 0;
  let hi = children.length - 1;
  let firstIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const rect = children[mid].getBoundingClientRect();
    if (rect.bottom > scrollerRect.top + 1) {
      firstIdx = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (firstIdx < 0) return null;
  const card = children[firstIdx];
  const rect = card.getBoundingClientRect();
  if (rect.top >= scrollerRect.bottom - 1) return null;
  const renderKey = card.dataset?.renderKey || null;
  if (!renderKey) return null;
  return {
    renderKey,
    offsetPx: rect.top - scrollerRect.top,
  };
}

function restoreTimelineReadingAnchor(scroller, readingAnchor) {
  if (!scroller || !readingAnchor?.renderKey) return false;
  const card = activeTurnNodesByKey.get(readingAnchor.renderKey)
    || el('conversation-turns')?.querySelector(`[data-render-key="${CSS.escape(readingAnchor.renderKey)}"]`);
  if (!card || !card.isConnected) return false;
  const scrollerRect = scroller.getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  const delta = (cardRect.top - scrollerRect.top) - readingAnchor.offsetPx;
  if (Math.abs(delta) > 0.5) {
    scroller.scrollTop = Math.max(0, scroller.scrollTop + delta);
  }
  return true;
}

function saveCurrentWorkspaceScroll() {
  const scroller = el('timeline-scroll');
  if (!scroller || currentView !== 'workspace') return;
  const turnsWrap = el('conversation-turns');
  const hasTurns = Boolean(turnsWrap && turnsWrap.childElementCount > 0 && renderedConversationId === active);
  const top = scroller.scrollTop;
  savedWorkspaceScrollTop = top;
  if (active) {
    const page = turnPageByConv.get(active);
    const atBottom = hasTurns && (!page || page.mode === 'tail') ? isTimelineNearBottom(scroller) : false;
    const anchor = (!atBottom && hasTurns) ? captureTimelineReadingAnchor(scroller, turnsWrap) : null;
    workspaceScrollTopByConv.set(active, top);
    workspaceScrollStateByConv.set(active, {
      scrollTop: top,
      atBottom,
      anchorRenderKey: anchor?.renderKey || null,
      anchorOffsetPx: anchor?.offsetPx ?? 0,
    });
  }
  const ta = el('draft');
  if (active && ta) {
    const activeDraftObj = currentDraft();
    if (activeDraftObj) {
      const isFollowUp = usesFollowUpInput(activeDraftObj);
      const storedVal = isFollowUp ? (activeDraftObj.followUpText || '') : (activeDraftObj.body || '');
      if (ta.value !== storedVal) {
        if (isFollowUp) activeDraftObj.followUpText = ta.value;
        else activeDraftObj.body = ta.value;
      }
    }
    if (!pendingModelConfigReturn || pendingModelConfigReturn.convId !== active) {
      composerCaretByConv.set(active, {
        selectionStart: ta.selectionStart ?? ta.value.length,
        selectionEnd: ta.selectionEnd ?? ta.value.length,
        selectionDirection: ta.selectionDirection || 'none',
        hadFocus: document.activeElement === ta,
      });
    }
  }
}

function restoreWorkspaceScroll(convId = active) {
  const scroller = el('timeline-scroll');
  if (!scroller) return;
  const turnsWrap = el('conversation-turns');
  const hasTurns = Boolean(turnsWrap && turnsWrap.childElementCount > 0);
  const hasSavedTop = Boolean(convId && workspaceScrollTopByConv.has(convId));
  const savedTop = hasSavedTop ? workspaceScrollTopByConv.get(convId) : null;
  const savedState = convId ? workspaceScrollStateByConv.get(convId) : null;
  const explicitTopOverride = Boolean(
    hasSavedTop && (!savedState || Math.abs(savedTop - savedState.scrollTop) > 1),
  );

  const computeTargetTop = () => {
    if (!hasTurns) return 0;
    if (explicitTopOverride) return savedTop;
    if (savedState) {
      if (savedState.atBottom) return scroller.scrollHeight;
      if (savedState.anchorRenderKey) {
        const card = activeTurnNodesByKey.get(savedState.anchorRenderKey)
          || turnsWrap.querySelector(`[data-render-key="${CSS.escape(savedState.anchorRenderKey)}"]`);
        if (card && card.isConnected) {
          const scrollerRect = scroller.getBoundingClientRect();
          const cardRect = card.getBoundingClientRect();
          return Math.max(0, scroller.scrollTop + (cardRect.top - scrollerRect.top) - savedState.anchorOffsetPx);
        }
      }
      return savedState.scrollTop;
    }
    return scroller.scrollHeight;
  };

  cancelLiveTurnScrollFollow();
  const targetTop = computeTargetTop();
  if (Number.isFinite(targetTop) && targetTop >= 0) {
    const seq = ++workspaceScrollRestoreSeq;
    suppressWorkspaceScrollSave = true;
    scroller.scrollTop = targetTop;
    const appliedTop = scroller.scrollTop;
    requestAnimationFrame(() => {
      if (seq !== workspaceScrollRestoreSeq) return;
      if (currentView === 'workspace' && (!convId || active === convId)) {
        const userScrolledAway = Math.abs(scroller.scrollTop - appliedTop) > 4;
        if (!userScrolledAway) {
          const settledTop = computeTargetTop();
          if (Number.isFinite(settledTop) && settledTop >= 0 && Math.abs(scroller.scrollTop - settledTop) > 0.5) {
            scroller.scrollTop = settledTop;
          }
        }
        scheduleChatAnchorActiveSync();
      }
      suppressWorkspaceScrollSave = false;
      if (pendingScrollRestoreConvId === convId) {
        const curDraft = convId ? drafts.find(d => d.id === convId) : null;
        if (!curDraft || !getDisplayedRunId(curDraft) || (curDraft.messages && curDraft.messages.length > 0)) {
          pendingScrollRestoreConvId = null;
        }
      }
    });
  }
}

el('timeline-scroll').addEventListener('scroll', () => {
  if (currentView === 'workspace' && chatAnchors.length) scheduleChatAnchorActiveSync();
  if (currentView !== 'workspace' || suppressWorkspaceScrollSave) return;
  const scroller = el('timeline-scroll');
  const top = scroller.scrollTop;
  if (liveTurnScrollRaf !== null && liveTurnFollowMinTop >= 0 && top < liveTurnFollowMinTop - 2) {
    cancelLiveTurnScrollFollow();
  }
  if (active && pendingScrollRestoreConvId === active && top === 0 && (workspaceScrollTopByConv.get(active) || 0) > 0) {
    return;
  }
  if (active && pendingScrollRestoreConvId === active) {
    pendingScrollRestoreConvId = null;
  }
  savedWorkspaceScrollTop = top;
  if (active) {
    workspaceScrollTopByConv.set(active, top);
    const hasTurns = Boolean(el('conversation-turns')?.childElementCount > 0 && renderedConversationId === active);
    const page = turnPageByConv.get(active);
    workspaceScrollStateByConv.set(active, {
      scrollTop: top,
      atBottom: hasTurns && (!page || page.mode === 'tail') ? isTimelineNearBottom(scroller) : false,
      anchorRenderKey: null,
      anchorOffsetPx: 0,
    });
    if (hasTurns && page && (page.start > 0 || page.mode === 'anchor')) {
      const nearTopEdge = page.start > 0 && top < 360;
      const nearBottomEdge = page.mode === 'anchor' && (scroller.scrollHeight - top - scroller.clientHeight) < 240;
      if ((nearTopEdge || nearBottomEdge) && !turnPageScrollExpandScheduled) {
        turnPageScrollExpandScheduled = true;
        requestAnimationFrame(() => {
          turnPageScrollExpandScheduled = false;
          if (currentView !== 'workspace' || suppressWorkspaceScrollSave || !active) return;
          const curDraft = currentDraft();
          if (!curDraft || renderedConversationId !== curDraft.id) return;
          const total = getEffectiveMessages(curDraft).length;
          const p = turnPageByConv.get(curDraft.id);
          if (!p || total <= TURN_PAGE_THRESHOLD) return;
          let changed = false;
          if (p.start > 0 && scroller.scrollTop < 360) {
            p.start = Math.max(0, p.start - TURN_PAGE_SIZE);
            changed = true;
          } else if (p.mode === 'anchor' && p.end < total && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight) < 240) {
            p.end = Math.min(total, p.end + TURN_PAGE_SIZE);
            if (p.end >= total) p.mode = 'tail';
            changed = true;
          }
          if (changed) {
            renderConversationTurns(curDraft, { skipAnimation: true, forceReconcile: true });
          }
        });
      }
    }
  }
}, { passive: true });

let automationPanel = null;
let analyticsPanel = null;
let layoutShell = null;
let chatContext = null;
let agentThreadReader = null;

function switchView(target, settingsSection = null) {
  const prevView = currentView;
  const wasSettings = prevView === 'settings';
  if (prevView === 'workspace' && target !== 'workspace') {
    cancelPendingSidebarSubthreadNav();
    agentThreadReader?.close?.({ restoreFocus: false, restoreScroll: false });
    saveCurrentWorkspaceScroll();
  }
  if (typeof prevView === 'string' && prevView.startsWith('plugin:') && prevView !== target) {
    const prevKey = prevView.slice('plugin:'.length);
    const prevRec = mountedPluginViews.get(prevKey);
    try { prevRec?.instance?.onHide?.(); } catch {}
  }
  currentView = target;
  document.body.dataset.view = typeof target === 'string' && target.startsWith('plugin:') ? 'plugin' : target;

  // Immediate synchronous sidebar active feedback
  for (const b of document.querySelectorAll('.side-link-btn')) {
    b.classList.toggle('active', b.dataset.view === target);
  }
  el('open-settings').classList.toggle('active', target === 'settings');

  const isPluginTarget = typeof target === 'string' && target.startsWith('plugin:');

  // Cancel any in-flight animations on all views before switching (rapid switch wins cleanly)
  const panes = {
    workspace: el('view-workspace'),
    roles: el('view-roles'),
    team: el('view-team'),
    canvas: el('view-canvas'),
    automation: el('view-automation'),
    analytics: el('view-analytics'),
    pluginHost: el('view-plugin-host'),
    settings: el('view-settings'),
  };
  for (const [key, pane] of Object.entries(panes)) {
    if (!pane) continue;
    cancelFadeAnimation(pane);
    const show = isPluginTarget ? key === 'pluginHost' : key === target;
    pane.classList.toggle('hidden', !show);
  }
  layoutShell?.syncTopbarViewSwitch?.(target);

  if (target === 'settings') {
    if (!wasSettings) prevInspectorOpen = !el('inspector').hidden;
    showInspector(false, false);
    if (settingsSection) switchSettingsSection(settingsSection);
    renderSettingsPanel();
    renderSettingsAgents();
    void loadRuntimeMeta();
  } else if (wasSettings && prevInspectorOpen !== null) {
    showInspector(prevInspectorOpen, false);
    prevInspectorOpen = null;
  }

  if (target === 'roles') {
    renderRolesView();
    // Role Skills picker needs the current project's skill list.
    void refreshSkills().then(() => { if (currentView === 'roles') renderRolesView(); });
  }
  if (target === 'team') {
    rolesPanel.syncTeamBusyState?.();
    renderTeamMatrix();
  }
  if (target === 'canvas') {
    const canvasCtrl = ensureConversationCanvas();
    if (canvasCtrl) canvasCtrl.open(canvasFocusConvId || active);
  }
  if (target === 'automation') {
    void automationPanel?.refresh?.();
  }
  if (target === 'analytics') {
    void analyticsPanel?.refresh?.();
  }
  if (target === 'workspace') {
    restoreWorkspaceScroll(active);
    renderChatAnchors(currentDraft());
    const returnCtx = (wasSettings && pendingModelConfigReturn && pendingModelConfigReturn.convId === active)
      ? pendingModelConfigReturn
      : null;
    if (returnCtx) {
      const expectedConvId = returnCtx.convId;
      requestAnimationFrame(() => {
        if (pendingModelConfigReturn !== returnCtx) return;
        pendingModelConfigReturn = null;
        if (currentView !== 'workspace' || active !== expectedConvId) return;
        const ta = el('draft');
        if (!ta || ta.disabled) return;
        if (getDraftVersion(expectedConvId) !== returnCtx.draftVersion) return;
        const activeEl = document.activeElement;
        const userFocusedOtherInput = activeEl
          && activeEl !== ta
          && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable)
          && !activeEl.closest('#view-settings');
        if (userFocusedOtherInput) return;
        try {
          const len = ta.value.length;
          const start = Math.max(0, Math.min(len, Number.isInteger(returnCtx.selectionStart) ? returnCtx.selectionStart : len));
          const end = Math.max(0, Math.min(len, Number.isInteger(returnCtx.selectionEnd) ? returnCtx.selectionEnd : start));
          if (returnCtx.hadFocus) {
            ta.focus({ preventScroll: true });
          }
          ta.setSelectionRange(start, end, returnCtx.selectionDirection || 'none');
        } catch {}
      });
    } else if (wasSettings) {
      pendingModelConfigReturn = null;
    }
  } else {
    if (wasSettings && target !== 'settings') {
      pendingModelConfigReturn = null;
    }
    hideChatAnchors();
  }
  if (isPluginTarget) void activatePluginView(target.slice('plugin:'.length));

  const targetPane = isPluginTarget ? panes.pluginHost : panes[target];
  if (target !== prevView && targetPane) {
    runSubtleFadeIn(targetPane, 120);
  }
}

for (const btn of document.querySelectorAll('.side-link-btn')) {
  btn.onclick = () => {
    if (btn.dataset.view === 'canvas' && currentView !== 'canvas') {
      canvasFocusConvId = active;
    }
    switchView(currentView === btn.dataset.view ? 'workspace' : btn.dataset.view);
  };
}
el('open-canvas-btn')?.addEventListener('click', () => {
  if (currentView === 'canvas') {
    switchView('workspace');
  } else {
    canvasFocusConvId = active;
    switchView('canvas');
  }
});
el('open-settings').onclick = () => switchView(currentView === 'settings' ? 'workspace' : 'settings');
el('settings-back').onclick = () => switchView('workspace');
el('roles-back').onclick = () => switchView('workspace');
el('team-back').onclick = () => switchView('workspace');
el('ins-open-settings').onclick = () => switchView('settings', 'orchestration');
el('ins-edit-model').onclick = () => switchView('settings', 'models');
const COMPOSER_POPOVER_PAIRS = [
  { popId: 'composer-plus-popover', btnId: 'composer-plus-btn' },
  { popId: 'composer-perm-popover', btnId: 'composer-perm-btn' },
  { popId: 'composer-settings-popover', btnId: 'composer-settings-btn' },
  { popId: 'duo-config-popover', btnId: 'composer-duo-chip' },
  { popId: 'composer-model-popover', btnId: 'composer-model-pill' },
];

function closeComposerPopover(popId, btnId) {
  const pop = el(popId);
  const btn = el(btnId);
  if (!pop) return;
  cancelFadeAnimation(pop);
  pop.classList.add('hidden');
  if (btn) {
    btn.setAttribute('aria-expanded', 'false');
    btn.classList.remove('active');
  }
}

function closeAllComposerPopovers(exceptPopId = null) {
  for (const pair of COMPOSER_POPOVER_PAIRS) {
    if (pair.popId === exceptPopId) continue;
    closeComposerPopover(pair.popId, pair.btnId);
  }
}

function openComposerPopover(popId, btnId) {
  const pop = el(popId);
  const btn = el(btnId);
  if (!pop) return;
  closeAllComposerPopovers(popId);
  closeMentionPopover();
  closeSlashPopover();
  cancelFadeAnimation(pop);
  pop.classList.remove('hidden');
  if (btn) {
    btn.setAttribute('aria-expanded', 'true');
    btn.classList.add('active');
  }
  if (!prefersReducedMotion() && typeof pop.animate === 'function') {
    const anim = pop.animate(
      [
        { opacity: 0, transform: 'translateY(4px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      { duration: 120, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'none' },
    );
    activeFadeAnimations.set(pop, anim);
    const clear = () => {
      if (activeFadeAnimations.get(pop) === anim) activeFadeAnimations.delete(pop);
    };
    anim.onfinish = clear;
    anim.oncancel = clear;
  }
}

function toggleComposerPopover(popId, btnId) {
  const pop = el(popId);
  if (!pop) return;
  if (pop.classList.contains('hidden')) openComposerPopover(popId, btnId);
  else closeComposerPopover(popId, btnId);
}

function closeComposerSettingsPopover() {
  closeComposerPopover('composer-settings-popover', 'composer-settings-btn');
}

function openComposerSettingsPopover() {
  openComposerPopover('composer-settings-popover', 'composer-settings-btn');
}

function toggleComposerSettingsPopover() {
  toggleComposerPopover('composer-settings-popover', 'composer-settings-btn');
}

function captureComposerReturnContext() {
  const ta = el('draft');
  if (!active || !ta) return null;
  const freshSnap = preClickComposerFocusSnap
    && preClickComposerFocusSnap.convId === active
    && (Date.now() - preClickComposerFocusSnap.ts) < 2000
    ? preClickComposerFocusSnap
    : null;
  const hadFocus = document.activeElement === ta
    || Boolean(freshSnap?.hadFocus)
    || (lastDraftFocusedWithinComposer && document.activeElement === el('composer-model-pill'));
  const start = freshSnap ? freshSnap.selectionStart : (ta.selectionStart ?? ta.value.length);
  const end = freshSnap ? freshSnap.selectionEnd : (ta.selectionEnd ?? ta.value.length);
  const direction = freshSnap ? freshSnap.selectionDirection : (ta.selectionDirection || 'none');
  return {
    convId: active,
    draftVersion: getDraftVersion(active),
    selectionStart: start,
    selectionEnd: end,
    selectionDirection: direction,
    hadFocus,
  };
}

el('draft')?.addEventListener('focus', () => {
  lastDraftFocusedWithinComposer = true;
});
el('draft')?.addEventListener('blur', e => {
  const nextTarget = e.relatedTarget;
  const box = el('composer-box');
  lastDraftFocusedWithinComposer = Boolean(nextTarget && box && box.contains(nextTarget));
});
el('composer-model-pill')?.addEventListener('pointerdown', () => {
  const ta = el('draft');
  if (!active || !ta) return;
  preClickComposerFocusSnap = {
    convId: active,
    hadFocus: document.activeElement === ta || lastDraftFocusedWithinComposer,
    selectionStart: ta.selectionStart ?? ta.value.length,
    selectionEnd: ta.selectionEnd ?? ta.value.length,
    selectionDirection: ta.selectionDirection || 'none',
    ts: Date.now(),
  };
});

for (const pair of COMPOSER_POPOVER_PAIRS) {
  const btn = el(pair.btnId);
  if (!btn) continue;
  btn.onclick = e => {
    e.stopPropagation();
    if (pair.btnId === 'composer-model-pill' && isModelCatalogEmptyConfigured()) {
      const returnCtx = captureComposerReturnContext();
      preClickComposerFocusSnap = null;
      closeAllComposerPopovers();
      pendingModelConfigReturn = returnCtx;
      if (returnCtx) {
        composerCaretByConv.set(returnCtx.convId, {
          selectionStart: returnCtx.selectionStart,
          selectionEnd: returnCtx.selectionEnd,
          selectionDirection: returnCtx.selectionDirection,
          hadFocus: returnCtx.hadFocus,
        });
      }
      switchView('settings', 'models');
      return;
    }
    toggleComposerPopover(pair.popId, pair.btnId);
    if (pair.popId === 'composer-perm-popover') {
      syncComposerModeControls(currentDraft());
    }
  };
}

if (el('composer-perm-radiogroup')) {
  const rg = el('composer-perm-radiogroup');
  for (const seg of rg.querySelectorAll('.perm-seg-btn')) {
    const segMode = seg.dataset.mode;
    seg.addEventListener('mouseenter', () => updatePermPreview(segMode));
    seg.addEventListener('focus', () => updatePermPreview(segMode));
    seg.addEventListener('click', () => {
      const nextPatch = { runtimeMode: segMode };
      if (segMode !== 'full-access' && getEffectiveAutopilotMode(currentDraft())) {
        nextPatch.autopilotMode = false;
      }
      void setActiveConversationModes(nextPatch);
    });
  }
  rg.addEventListener('mouseleave', () => {
    const draft = currentDraft();
    const eff = (getEffectiveAutopilotMode(draft) && getEffectiveInteractionMode(draft) !== 'plan')
      ? 'full-access'
      : getEffectiveRuntimeMode(draft);
    updatePermPreview(eff);
  });
  rg.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const curMode = getEffectiveRuntimeMode(currentDraft());
    const idx = Math.max(0, RUNTIME_MODE_ORDER.indexOf(curMode));
    const delta = e.key === 'ArrowRight' ? 1 : -1;
    const nextIdx = (idx + delta + RUNTIME_MODE_ORDER.length) % RUNTIME_MODE_ORDER.length;
    const nextMode = RUNTIME_MODE_ORDER[nextIdx];
    const nextPatch = { runtimeMode: nextMode };
    if (nextMode !== 'full-access' && getEffectiveAutopilotMode(currentDraft())) {
      nextPatch.autopilotMode = false;
    }
    void setActiveConversationModes(nextPatch);
    rg.querySelector(`.perm-seg-btn[data-mode="${nextMode}"]`)?.focus();
  });
}

if (el('composer-perm-reset')) {
  el('composer-perm-reset').onclick = () => {
    void setActiveConversationModes({ runtimeMode: null, autopilotMode: null });
  };
}

if (el('composer-plan-btn')) {
  el('composer-plan-btn').onclick = () => {
    const next = getEffectiveInteractionMode(currentDraft()) === 'plan' ? 'default' : 'plan';
    void setActiveConversationModes({ interactionMode: next });
  };
}

if (el('composer-autopilot-btn')) {
  el('composer-autopilot-btn').onclick = () => {
    const nextAutopilot = !getEffectiveAutopilotMode(currentDraft());
    const patch = { autopilotMode: nextAutopilot };
    if (nextAutopilot && getEffectiveInteractionMode(currentDraft()) === 'plan') {
      patch.interactionMode = 'default';
    }
    void setActiveConversationModes(patch);
  };
}

document.addEventListener('click', e => {
  for (const pair of COMPOSER_POPOVER_PAIRS) {
    const pop = el(pair.popId);
    const btn = el(pair.btnId);
    if (!pop || pop.classList.contains('hidden')) continue;
    if (pop.contains(e.target) || (btn && btn.contains(e.target))) continue;
    if (e.target?.closest?.('.ts-dropdown')) continue;
    closeComposerPopover(pair.popId, pair.btnId);
  }
  if (duoMoreMenuOpen) {
    const menu = el('duo-more-menu');
    const moreBtn = el('duo-more-btn');
    if (menu && !menu.contains(e.target) && (!moreBtn || !moreBtn.contains(e.target))) {
      duoMoreMenuOpen = false;
      menu.classList.add('hidden');
      moreBtn?.setAttribute('aria-expanded', 'false');
    }
  }
});

// Composer popover Escape dismissal is coordinated in the ordered 1-layer-per-Escape handler below.

el('composer-team-pill').onclick = () => {
  closeComposerSettingsPopover();
  showInspector(true);
  switchInspectorTab('agents');
};

// ===== Right Inspector Tabs (Default: File Changes) =====
let activeInspectorTab = 'changes';

function syncInspectorTabRovingFocus(focusedTabId = activeInspectorTab) {
  for (const b of document.querySelectorAll('.inspector-tabs .ins-tab')) {
    b.tabIndex = b.dataset.tab === focusedTabId ? 0 : -1;
  }
}

function switchInspectorTab(tab) {
  const prevTab = activeInspectorTab;
  if (prevTab === 'files' && tab !== 'files') {
    projectFileBrowser?.onTabHidden?.();
  }
  activeInspectorTab = tab;
  for (const b of document.querySelectorAll('.ins-tab')) {
    const isCurrent = b.dataset.tab === tab;
    b.classList.toggle('active', isCurrent);
    b.setAttribute('aria-selected', String(isCurrent));
    b.tabIndex = isCurrent ? 0 : -1;
  }
  for (const id of ['changes', 'files', 'terminal', 'agents', 'events']) {
    el('ins-' + id).classList.toggle('hidden', id !== tab);
  }
  if (tab === 'terminal') {
    void terminalPanel?.onTabShown?.();
  } else {
    terminalPanel?.onTabHidden?.();
    terminalPanel?.toggleWide?.(false);
  }
  if (tab === 'files') {
    if (typeof projectFileBrowser?.onTabShown === 'function') {
      void projectFileBrowser.onTabShown();
    } else {
      void loadProjectTree();
    }
  }
}

for (const btn of document.querySelectorAll('.ins-tab')) {
  btn.onclick = () => switchInspectorTab(btn.dataset.tab);
}

const inspectorTabList = document.querySelector('.inspector-tabs');
if (inspectorTabList) {
  inspectorTabList.addEventListener('keydown', e => {
    const tabs = [...inspectorTabList.querySelectorAll('.ins-tab')];
    if (!tabs.length) return;
    const currentIdx = tabs.indexOf(document.activeElement);
    if (currentIdx < 0) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (currentIdx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const targetTab = tabs[currentIdx]?.dataset?.tab;
      if (targetTab) switchInspectorTab(targetTab);
      return;
    } else {
      return;
    }
    e.preventDefault();
    const targetBtn = tabs[nextIdx];
    if (targetBtn) {
      syncInspectorTabRovingFocus(targetBtn.dataset.tab);
      targetBtn.focus();
    }
  });
  inspectorTabList.addEventListener('focusout', e => {
    if (!inspectorTabList.contains(e.relatedTarget)) {
      syncInspectorTabRovingFocus(activeInspectorTab);
    }
  });
}

const workspaceNavApi = typeof window.OrcaWorkspaceNav === 'object' && window.OrcaWorkspaceNav
  ? window.OrcaWorkspaceNav
  : null;
const SIDEBAR_WIDTH_STORAGE_KEY = 'super-agent.sidebarWidth';
let preferredSidebarWidth = workspaceNavApi
  ? workspaceNavApi.parseSavedSidebarWidth(localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY))
  : null;

function applySidebarWidth(explicitWidth = null, { persist = false, updatePreferred = false } = {}) {
  const inspectorOpen = !document.body.classList.contains('closed');
  const winW = window.innerWidth || 1320;
  let clamped;
  let bounds = { min: 200, max: 480 };
  if (workspaceNavApi) {
    bounds = workspaceNavApi.computeSidebarBounds({ windowWidth: winW, inspectorOpen });
    const target = explicitWidth !== null
      ? explicitWidth
      : (preferredSidebarWidth ?? (winW <= 1080 ? workspaceNavApi.SIDEBAR_NARROW_DEFAULT_WIDTH : workspaceNavApi.SIDEBAR_DEFAULT_WIDTH));
    clamped = workspaceNavApi.clampSidebarWidth(target, { windowWidth: winW, inspectorOpen });
  } else {
    const raw = explicitWidth !== null ? explicitWidth : (preferredSidebarWidth ?? (winW <= 1080 ? 224 : 256));
    clamped = Math.round(Math.min(480, Math.max(200, Number(raw) || 256)));
  }

  if (updatePreferred || persist) {
    preferredSidebarWidth = clamped;
  }
  if (persist) {
    localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clamped));
  }
  document.documentElement.style.setProperty('--sidebar-w', `${clamped}px`);

  const resizer = el('sidebar-resizer');
  if (resizer) {
    resizer.setAttribute('aria-valuemin', String(bounds.min));
    resizer.setAttribute('aria-valuemax', String(bounds.max));
    resizer.setAttribute('aria-valuenow', String(clamped));
  }
  return clamped;
}

function showSidebar(open, persist = true) {
  document.body.classList.toggle('sidebar-collapsed', !open);
  if (el('toggle-sidebar')) el('toggle-sidebar').setAttribute('aria-expanded', String(open));
  if (persist) localStorage.setItem('super-agent.sidebarOpen', String(Boolean(open)));
  if (currentView === 'workspace' && chatAnchors.length) {
    requestAnimationFrame(() => scheduleChatAnchorActiveSync());
  }
}
const savedSidebarOpen = localStorage.getItem('super-agent.sidebarOpen');
showSidebar(savedSidebarOpen !== 'false', false);
if (el('collapse-sidebar')) el('collapse-sidebar').onclick = () => showSidebar(false);
if (el('toggle-sidebar')) el('toggle-sidebar').onclick = () => showSidebar(document.body.classList.contains('sidebar-collapsed'));

let terminalPanel = null;
let projectFileBrowser = null;

function showInspector(open, persist = true) {
  el('inspector').hidden = !open;
  document.body.classList.toggle('closed', !open);
  el('toggle').setAttribute('aria-expanded', String(open));
  if (persist) localStorage.setItem('super-agent.inspectorOpen', String(Boolean(open)));
  applySidebarWidth(null);
  if (!open) {
    terminalPanel?.onTabHidden?.();
    terminalPanel?.toggleWide?.(false);
    projectFileBrowser?.onTabHidden?.();
  } else if (el('ins-terminal') && !el('ins-terminal').classList.contains('hidden')) {
    void terminalPanel?.onTabShown?.();
  } else if (el('ins-files') && !el('ins-files').classList.contains('hidden')) {
    void projectFileBrowser?.onTabShown?.();
  }
  if (currentView === 'workspace' && chatAnchors.length) {
    requestAnimationFrame(() => scheduleChatAnchorActiveSync());
  }
}
el('toggle').onclick = () => showInspector(el('inspector').hidden);
// Default hidden right inspector for spacious personal-agent chat layout
const savedInspectorOpen = localStorage.getItem('super-agent.inspectorOpen');
showInspector(savedInspectorOpen === 'true', false);

(function initSidebarResizer() {
  const resizer = el('sidebar-resizer');
  const sidebarEl = document.querySelector('.sidebar');
  if (!resizer || !sidebarEl) return;

  let dragState = null;

  const finishResize = ({ persist = true } = {}) => {
    if (!dragState) return;
    const state = dragState;
    dragState = null;
    resizer.classList.remove('is-resizing');
    document.body.classList.remove('sidebar-resizing');
    if (state.pointerId != null) {
      try {
        if (resizer.hasPointerCapture?.(state.pointerId)) {
          resizer.releasePointerCapture(state.pointerId);
        }
      } catch {}
    }
    if (persist && Number.isFinite(preferredSidebarWidth)) {
      localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(preferredSidebarWidth));
    }
    scheduleChatAnchorActiveSync();
  };

  resizer.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (document.body.classList.contains('sidebar-collapsed')) return;
    const measured = sidebarEl.getBoundingClientRect().width;
    const startWidth = measured > 0 ? measured : applySidebarWidth(null);
    dragState = {
      pointerId: e.pointerId ?? null,
      startX: e.clientX,
      startWidth,
      origPreferred: preferredSidebarWidth,
    };
    e.preventDefault();
    if (dragState.pointerId != null) {
      try { resizer.setPointerCapture?.(dragState.pointerId); } catch {}
    }
    resizer.classList.add('is-resizing');
    document.body.classList.add('sidebar-resizing');
  });

  window.addEventListener('pointermove', e => {
    if (!dragState) return;
    if (dragState.pointerId != null && e.pointerId != null && e.pointerId !== dragState.pointerId) return;
    const nextWidth = dragState.startWidth + (e.clientX - dragState.startX);
    applySidebarWidth(nextWidth, { updatePreferred: true });
    scheduleChatAnchorActiveSync();
  });

  window.addEventListener('pointerup', e => {
    if (!dragState) return;
    if (dragState.pointerId != null && e.pointerId != null && e.pointerId !== dragState.pointerId) return;
    finishResize({ persist: true });
  });

  window.addEventListener('pointercancel', e => {
    if (!dragState) return;
    if (dragState.pointerId != null && e.pointerId != null && e.pointerId !== dragState.pointerId) return;
    finishResize({ persist: true });
  });

  resizer.addEventListener('lostpointercapture', () => {
    if (dragState) finishResize({ persist: true });
  });

  window.addEventListener('keydown', e => {
    if (!dragState || e.key !== 'Escape') return;
    e.preventDefault();
    const { origPreferred } = dragState;
    preferredSidebarWidth = origPreferred;
    if (origPreferred === null) localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
    else localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(origPreferred));
    applySidebarWidth(null);
    finishResize({ persist: false });
  });

  resizer.addEventListener('dblclick', e => {
    e.preventDefault();
    preferredSidebarWidth = null;
    localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
    applySidebarWidth(null);
    scheduleChatAnchorActiveSync();
  });

  resizer.addEventListener('keydown', e => {
    if (document.body.classList.contains('sidebar-collapsed')) return;
    const inspectorOpen = !document.body.classList.contains('closed');
    const bounds = workspaceNavApi
      ? workspaceNavApi.computeSidebarBounds({ windowWidth: window.innerWidth, inspectorOpen })
      : { min: 200, max: 480 };
    const step = e.shiftKey ? 48 : 16;
    const cur = sidebarEl.getBoundingClientRect().width || applySidebarWidth(null);

    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      applySidebarWidth(cur - step, { persist: true, updatePreferred: true });
      scheduleChatAnchorActiveSync();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      applySidebarWidth(cur + step, { persist: true, updatePreferred: true });
      scheduleChatAnchorActiveSync();
    } else if (e.key === 'Home') {
      e.preventDefault();
      applySidebarWidth(bounds.min, { persist: true, updatePreferred: true });
      scheduleChatAnchorActiveSync();
    } else if (e.key === 'End') {
      e.preventDefault();
      applySidebarWidth(bounds.max, { persist: true, updatePreferred: true });
      scheduleChatAnchorActiveSync();
    } else if (e.key === 'Enter' || e.key === '0') {
      e.preventDefault();
      preferredSidebarWidth = null;
      localStorage.removeItem(SIDEBAR_WIDTH_STORAGE_KEY);
      applySidebarWidth(null);
      scheduleChatAnchorActiveSync();
    }
  });
})();

window.addEventListener('resize', () => {
  applySidebarWidth(null);
  scheduleChatAnchorActiveSync();
});

const team = () => agents.filter(a => a.canExecute && !excluded.includes(a.id));
function currentDraft() { return drafts.find(d => d.id === active); }

function getProjectDisplayName(dirPath) {
  const clean = typeof dirPath === 'string' ? dirPath.trim().replace(/\/+$/, '') : '';
  if (!clean) return '工作空间';
  const alias = appSettings?.projectMeta?.[clean]?.name?.trim();
  if (alias) return alias;
  return clean.split('/').filter(Boolean).pop() || clean;
}

// ===== Project & File Changes / Diff Viewer (Right Panel Default) =====
let gitWorkbench = null;

function renderProjectInfo(info) {
  projectInfo = info;
  gitWorkbench?.setProjectRoot?.(info?.rootPath || '');
  const folderName = info?.rootPath ? getProjectDisplayName(info.rootPath) : '暂无项目';
  if (el('project-name')) el('project-name').textContent = folderName;
  if (el('crumb-project')) el('crumb-project').textContent = folderName;
  if (el('crumb-project-btn')) {
    el('crumb-project-btn').title = info?.rootPath
      ? `当前目录：${info.rootPath}（点击切换或新建项目）`
      : '设置当前对话的本地目录、新建项目或拉取远程仓库';
  }
  const crumbGit = el('crumb-project-git');
  if (crumbGit) {
    if (info?.isGit && info.branch) {
      crumbGit.textContent = `${info.branch}${info.isDirty ? '*' : ''}`;
      crumbGit.classList.remove('hidden');
    } else {
      crumbGit.textContent = '';
      crumbGit.classList.add('hidden');
    }
  }
  if (el('hero-project')) el('hero-project').textContent = folderName;
  const metaText = !info?.rootPath
    ? '未选择目录'
    : (info.isGit
      ? (info.isDirty ? `⎇ ${info.branch} · ${info.uncommittedFiles.length} 变更` : `⎇ ${info.branch} · 干净`)
      : '非 Git 目录');
  if (el('project-meta')) el('project-meta').textContent = metaText;
  if (el('proj-current-name')) el('proj-current-name').textContent = folderName;
  if (el('proj-current-path')) el('proj-current-path').textContent = info?.rootPath || '—';
  if (el('proj-current-git')) el('proj-current-git').textContent = metaText;
  if (typeof scheduleSidebarRender === 'function') scheduleSidebarRender();
}

function copyToClipboard(text, btn) {
  if (!text) return;
  const prev = btn ? btn.textContent : '';
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(() => {
      if (btn) {
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = prev; }, 1400);
      }
    }).catch(() => {});
  }
}

gitWorkbench = window.createGitWorkbench({
  el,
  desktop: window.desktop,
  copyToClipboard: (txt, btn) => copyToClipboard(txt, btn),
  renderHighlightedLines: (lines, filePath) => window.highlightLinesToNodes?.(lines, filePath),
  onAfterWorkspaceMutate: async () => {
    if (el('ins-files') && !el('ins-files').classList.contains('hidden')) {
      await loadProjectTree();
    }
  },
  onFixCiInComposer: ({ pr, logText }) => {
    switchView('workspace');
    const ta = el('draft');
    if (!ta) return;
    const failedNames = (pr?.checks || []).filter(c => c.state === 'FAIL').map(c => c.name).join('、');
    ta.value = logText
      ? `请修复 PR #${pr.number}（${failedNames || 'CI 检查'}）中的失败检查：\n\n\`\`\`text\n${logText}\n\`\`\``
      : `请排查并修复 PR #${pr.number} 中失败的 CI 检查（${failedNames || '请查看检查状态'}）。`;
    ta.dispatchEvent(new Event('input'));
    ta.focus();
  },
  onSendReviewComments: comments => {
    if (!Array.isArray(comments) || !comments.length) return;
    switchView('workspace');
    const draft = currentDraft();
    const ta = el('draft');
    if (!draft || !ta) return;
    const formatted = comments.map((c, idx) => {
      const sideNote = c.side === 'old' ? '（旧行）' : '';
      return `${idx + 1}. \`${c.filePath}#L${c.lineNumber}\`${sideNote}\n   > ${String(c.text || '').replace(/\r?\n/g, '\n   > ')}`;
    }).join('\n');
    const block = `请按以下行内审阅意见修改代码：\n\n${formatted}`;
    const nextVal = ta.value.trim() ? `${ta.value.replace(/\s+$/, '')}\n\n${block}` : block;
    ta.value = nextVal;
    if (usesFollowUpInput(draft)) draft.followUpText = nextVal;
    else draft.body = nextVal;
    bumpDraftVersion(draft.id);
    autoResizeTextarea();
    persistDrafts();
    displayDrafts({ skipAnimation: true });
    ta.focus();
    showSaveStatus(`已将 ${comments.length} 条行内审阅批注填入输入框`, { duration: 2200 });
  },
  onOpenWorktreeTerminal: wt => {
    if (!wt?.path) return;
    showInspector(true);
    switchInspectorTab('terminal');
    void terminalPanel?.createNewSession?.({
      cwd: wt.path,
      title: wt.branch || 'worktree',
    });
  },
});
if (projectInfo?.rootPath) {
  gitWorkbench.setProjectRoot?.(projectInfo.rootPath);
}

function renderUnifiedDiff(title, diffText) {
  return gitWorkbench.renderUnifiedDiff(title, diffText);
}

function openFileDiff(filePath, rowEl, scope) {
  return gitWorkbench.openFileDiff(filePath, rowEl, scope);
}

function refreshProjectChanges() {
  return gitWorkbench.refreshProjectChanges();
}

// ===== Right Panel Read-Only Project File Tree & Viewer =====
projectFileBrowser = window.createProjectFileBrowser({
  el,
  desktop: window.desktop,
  showInspector,
  switchInspectorTab,
  copyToClipboard: (txt, btn) => copyToClipboard(txt, btn),
  showSaveStatus: (msg, opts) => showSaveStatus(msg, opts),
  getProjectRoot: () => projectInfo?.rootPath || '',
  onQuoteFileRange: ({ path: relPath, startLine, endLine }) => {
    switchView('workspace');
    const ta = el('draft');
    if (!ta) return;
    const rangeRef = `@${relPath}#L${startLine}${endLine > startLine ? `-L${endLine}` : ''} `;
    const startPos = ta.selectionStart ?? ta.value.length;
    const endPos = ta.selectionEnd ?? ta.value.length;
    const prefix = startPos > 0 && !/\s$/.test(ta.value.slice(0, startPos)) ? ' ' : '';
    ta.value = ta.value.slice(0, startPos) + prefix + rangeRef + ta.value.slice(endPos);
    const caret = startPos + prefix.length + rangeRef.length;
    ta.focus();
    ta.setSelectionRange(caret, caret);
    ta.dispatchEvent(new Event('input'));
    showSaveStatus(`已引用 ${relPath}#L${startLine}${endLine > startLine ? `-L${endLine}` : ''}`, { duration: 1500 });
  },
});

function renderTreeBreadcrumb(relDir) {
  return projectFileBrowser.renderTreeBreadcrumb(relDir);
}

function resolveMarkdownFileLink(rawHref, startAttr = null, endAttr = null) {
  return projectFileBrowser.resolveMarkdownFileLink(rawHref, startAttr, endAttr);
}

function openProjectFile(relPath, opts) {
  return projectFileBrowser.openProjectFile(relPath, opts);
}

function openMarkdownFilePreview(opts) {
  return projectFileBrowser.openMarkdownFilePreview(opts);
}

function loadProjectTree(relDir = projectFileBrowser.getCurrentTreeDir()) {
  return projectFileBrowser.loadProjectTree(relDir);
}

function renderRecentProjects() {
  const wrap = el('recent-projects');
  if (!wrap) return;
  const currentRoot = projectInfo?.rootPath || '';
  const list = (appSettings.recentProjects || []).filter(p => p && p !== currentRoot).slice(0, 4);
  wrap.classList.toggle('hidden', list.length === 0);
  wrap.replaceChildren(...list.map(dirPath => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'recent-proj-chip';
    btn.title = dirPath;
    btn.textContent = dirPath.split('/').filter(Boolean).pop() || dirPath;
    btn.onclick = async () => {
      try {
        const info = await window.desktop.selectRecentProject(dirPath, {
          bindConversation: true,
          conversationId: currentDraft()?.id || null,
        });
        await applyProjectSwitchResult(info, { bindToCurrentDraft: true });
      } catch {}
    };
    return btn;
  }));
}

async function refreshSkills() {
  if (typeof window.desktop.listSkills !== 'function') return;
  const seq = ++skillsRefreshSeq;
  try {
    const list = await window.desktop.listSkills();
    if (seq !== skillsRefreshSeq) return;
    installedSkills = Array.isArray(list) ? list : [];
    refreshOpenSlashPopover();
  } catch {
    if (seq !== skillsRefreshSeq) return;
    installedSkills = [];
  }
}

function notifyPluginViewSubscribers(evt) {
  if (!evt || pluginViewEventSubscribers.size === 0) return;
  for (const fn of [...pluginViewEventSubscribers]) {
    try { fn(evt); } catch {}
  }
}

function getCurrentPluginHostContext() {
  const activeDraft = currentDraft();
  return {
    projectRoot: projectInfo?.rootPath || projectInfo?.projectRoot || null,
    projectName: projectInfo?.name || '',
    activeConversationId: active || null,
    activeConversationTitle: activeDraft ? draftDisplayTitle(activeDraft) : '',
    autopilotMode: Boolean(appSettings.autopilotMode),
  };
}

function flushPendingApprovalFocus() {
  if (!pendingApprovalFocus || pendingApprovalFocus.conversationId !== active) return;
  if (pendingApprovalFocus.runId && activeRunDetail?.runId !== pendingApprovalFocus.runId) return;

  const { approvalId, taskId, strictIdOnly = false, neutralFocus = false } = pendingApprovalFocus;
  const liveAcp = approvalId
    ? ((activeRunDetail?.approvals || []).find(a => a && a.id === approvalId && a.decision === 'pending' && a.kind === 'acp_permission')
      || (pendingDirectApprovalsByConv.get(active) || []).find(a => a && a.id === approvalId && (!a.decision || a.decision === 'pending')))
    : null;
  if (liveAcp) {
    pendingApprovalFocus = null;
    pinnedComposerApprovalTarget = {
      conversationId: active,
      runId: activeRunDetail?.runId || pendingApprovalFocus?.runId || '',
      approvalId: liveAcp.id,
    };
    const draft = currentDraft();
    if (draft) displayPlan(draft, { skipAnimation: true });
    const bar = el('composer-approval-bar');
    if (bar && !bar.classList.contains('hidden')) {
      bar.scrollIntoView({ block: 'nearest' });
      const neutralTarget = bar.querySelector('.composer-approval-title, .composer-approval-meta') || bar;
      if (!neutralTarget.hasAttribute('tabindex')) neutralTarget.setAttribute('tabindex', '-1');
      try { neutralTarget.focus({ preventScroll: true }); } catch {}
    }
    return;
  }

  const wrap = el('exec-approval-rows');
  if (!wrap || wrap.classList.contains('hidden')) return;

  const rows = [...wrap.querySelectorAll('.exec-approval-row')];
  if (!rows.length) return;

  let targetRow = null;
  if (strictIdOnly) {
    targetRow = (approvalId && rows.find(r => r.dataset.approvalKey === `ap:${approvalId}`)) || null;
    if (!targetRow) {
      pendingApprovalFocus = null;
      return;
    }
  } else {
    targetRow = (approvalId && rows.find(r => r.dataset.approvalKey === `ap:${approvalId}`))
      || (taskId && rows.find(r => r.dataset.approvalKey === `task:${taskId}`))
      || rows.find(r => r.classList.contains('is-pending'))
      || rows[0];
  }
  if (!targetRow) return;

  pendingApprovalFocus = null;
  for (const r of rows) r.classList.remove('just-focused');
  targetRow.classList.add('just-focused');
  setTimeout(() => targetRow.classList.remove('just-focused'), 1400);
  targetRow.scrollIntoView({ block: 'nearest' });
  if (neutralFocus) {
    const neutralEl = targetRow.querySelector('.exec-approval-title, .exec-approval-body, .exec-approval-main') || targetRow;
    if (neutralEl) {
      if (!neutralEl.hasAttribute('tabindex')) neutralEl.setAttribute('tabindex', '-1');
      try { neutralEl.focus({ preventScroll: true }); } catch {}
    }
    return;
  }
  const focusBtn = targetRow.querySelector('.exec-inline-btn, .approval-ev-pill, button');
  if (focusBtn && typeof focusBtn.focus === 'function') {
    focusBtn.focus({ preventScroll: true });
  }
}

function flushPendingDeliveryFocus() {
  if (!pendingDeliveryFocus || pendingDeliveryFocus.conversationId !== active) return;
  if (pendingDeliveryFocus.runId && activeRunDetail?.runId !== pendingDeliveryFocus.runId) return;
  const wrap = el('delivery-summary-panel');
  if (!wrap || wrap.classList.contains('hidden')) return;

  const { deliveryId, evidenceTab, openHandoff, targetRoundNo } = pendingDeliveryFocus;
  const workId = activeRunDetail?.workId || currentDraft()?.workId || currentDraft()?.runId || null;

  if (openHandoff && workId) {
    pendingDeliveryFocus = null;
    workflowHandoffExpandedByWork.set(workId, true);
    lastDeliveryPanelSig = '';
    const d = currentDraft();
    if (d) renderDeliverySummaryPanel(d, getDisplayedRunId(d));
    const roundSel = targetRoundNo
      ? `.handoff-round-card[data-round-no="${targetRoundNo}"]`
      : '.handoff-round-card';
    const targetRoundCard = wrap.querySelector(roundSel) || wrap.querySelector('.workflow-loop-card');
    if (targetRoundCard) {
      targetRoundCard.classList.add('just-focused');
      setTimeout(() => targetRoundCard.classList.remove('just-focused'), 1400);
      targetRoundCard.scrollIntoView({ block: 'nearest' });
    }
    return;
  }

  const cards = [...wrap.querySelectorAll('.delivery-card')];
  if (!cards.length) return;
  const targetCard = (deliveryId && cards.find(c => c.dataset.deliveryId === deliveryId)) || cards[0];
  if (!targetCard) return;

  pendingDeliveryFocus = null;
  if (deliveryId && evidenceTab) {
    deliveryEvidenceTabById.set(deliveryId, evidenceTab);
    lastDeliveryPanelSig = '';
    const d = currentDraft();
    if (d) renderDeliverySummaryPanel(d, getDisplayedRunId(d));
  }
  const refreshedCard = (deliveryId && wrap.querySelector(`.delivery-card[data-delivery-id="${deliveryId}"]`)) || targetCard;
  for (const c of wrap.querySelectorAll('.delivery-card')) c.classList.remove('just-focused');
  refreshedCard.classList.add('just-focused');
  setTimeout(() => refreshedCard.classList.remove('just-focused'), 1400);
  refreshedCard.scrollIntoView({ block: 'nearest' });
}

async function resolveDraftByConversationId(conversationId) {
  let targetDraft = drafts.find(d => d.id === conversationId) || null;
  if (!targetDraft) {
    const records = await window.desktop.history().catch(() => null);
    if (Array.isArray(records)) applyHistoryRecords(records);
    targetDraft = drafts.find(d => d.id === conversationId) || null;
  }
  return targetDraft;
}

async function navigateToConversation(conversationId) {
  if (!conversationId) return false;
  const targetDraft = await resolveDraftByConversationId(conversationId);
  if (!targetDraft) return false;
  pendingApprovalFocus = null;
  pendingDeliveryFocus = null;
  switchView('workspace');
  await openDraft(targetDraft);
  return true;
}

async function navigateToTask({ conversationId, runId = null, taskId } = {}) {
  if (!conversationId || !taskId) return false;
  const targetDraft = await resolveDraftByConversationId(conversationId);
  if (!targetDraft) return false;
  pendingApprovalFocus = null;
  pendingDeliveryFocus = null;
  switchView('workspace');
  const currentDisplayedRunId = active === targetDraft.id ? getDisplayedRunId(targetDraft) : null;
  const needsRunSwitch = Boolean(runId && runId !== currentDisplayedRunId);
  if (active === targetDraft.id && !needsRunSwitch) {
    selectAgentTask(taskId, true, true);
  } else {
    await openDraft(targetDraft, {
      targetRunId: runId || null,
      targetTaskId: taskId,
      expandExecPanel: true,
    });
  }
  return true;
}

async function navigateToSubtaskThread({ conversationId, runId = null, taskId } = {}) {
  if (!conversationId || !taskId) return false;
  const targetDraft = await resolveDraftByConversationId(conversationId);
  if (!targetDraft) return false;
  pendingApprovalFocus = null;
  pendingDeliveryFocus = null;
  return Boolean(await openSubtaskFromSidebarTree(
    targetDraft,
    { taskId, runId: runId || targetDraft.runId || null },
    null,
  ));
}

async function navigateToApproval({ conversationId, runId = null, taskId = null, approvalId = null, strictIdOnly = false, neutralFocus = true } = {}) {
  if (!conversationId) return false;
  const targetDraft = await resolveDraftByConversationId(conversationId);
  if (!targetDraft) return false;
  pendingDeliveryFocus = null;
  pendingApprovalFocus = {
    conversationId,
    runId: runId || null,
    taskId,
    approvalId,
    strictIdOnly: Boolean(strictIdOnly || approvalId),
    neutralFocus: neutralFocus !== false,
  };
  switchView('workspace');
  const currentDisplayedRunId = active === targetDraft.id ? getDisplayedRunId(targetDraft) : null;
  const needsRunSwitch = Boolean(runId && runId !== currentDisplayedRunId);
  if (active === targetDraft.id && !needsRunSwitch) {
    displayPlan(targetDraft, { skipAnimation: true });
    flushPendingApprovalFocus();
    await refreshActiveRun();
  } else {
    await openDraft(targetDraft, {
      targetRunId: runId || null,
      targetTaskId: taskId || null,
    });
  }
  return true;
}

async function navigateToDelivery({ conversationId, runId = null, deliveryId = null, evidenceTab = null, openHandoff = false, targetRoundNo = null } = {}) {
  if (!conversationId) return false;
  const targetDraft = await resolveDraftByConversationId(conversationId);
  if (!targetDraft) return false;
  pendingApprovalFocus = null;
  pendingDeliveryFocus = { conversationId, runId: runId || null, deliveryId, evidenceTab, openHandoff: Boolean(openHandoff), targetRoundNo: targetRoundNo || null };
  if (deliveryId && evidenceTab) {
    deliveryEvidenceTabById.set(deliveryId, evidenceTab);
  }
  lastDeliveryPanelSig = '';
  switchView('workspace');
  const currentDisplayedRunId = active === targetDraft.id ? getDisplayedRunId(targetDraft) : null;
  const needsRunSwitch = Boolean(runId && runId !== currentDisplayedRunId);
  if (active === targetDraft.id && !needsRunSwitch) {
    displayPlan(targetDraft, { skipAnimation: true });
    flushPendingDeliveryFocus();
    await refreshActiveRun();
  } else {
    await openDraft(targetDraft, {
      targetRunId: runId || null,
    });
  }
  return true;
}

async function createDelegatedTask({ goal, teamIds = null, mentions = [], projectRoot = null, autopilotMode = undefined } = {}) {
  const trimmed = String(goal || '').trim();
  if (!trimmed) throw new Error('请输入任务目标');
  const availableIds = team().map(a => a.id);
  const effectiveTeamIds = Array.isArray(teamIds) && teamIds.length
    ? teamIds.filter(id => availableIds.includes(id))
    : availableIds;
  if (!effectiveTeamIds.length) {
    throw new Error('没有可用的本地执行 Agent，请先在设置中启用至少一个 Agent');
  }
  await ensureComposerModelPersisted();
  const targetRoot = projectRoot || projectInfo?.rootPath || null;
  const draft = {
    id: crypto.randomUUID(),
    body: trimmed,
    mentions: Array.isArray(mentions) ? mentions : [],
    messages: [],
    projectRoot: targetRoot,
    ...(typeof autopilotMode === 'boolean' ? { autopilotMode } : {}),
    created: new Date().toISOString(),
    orderTs: Date.now(),
    isReplying: true,
  };
  drafts.unshift(draft);
  hydratedConversations.add(draft.id);
  persistDrafts();
  replyingConversations.add(draft.id);
  replyingStartedAt.set(draft.id, Date.now());
  scheduleSidebarRender();
  scheduleTaskBoardSidebarBadgeSync();
  try {
    const res = await window.desktop.allocate(
      trimmed,
      effectiveTeamIds,
      crypto.randomUUID(),
      draft.id,
      Array.isArray(mentions) ? mentions : [],
      'auto',
      { ...(typeof autopilotMode === 'boolean' ? { autopilotMode } : {}) },
    );
    if (res?.mode === 'direct') {
      draft.messages = res.messages || draft.messages || [];
      seedKnownMessageKeys(draft);
    } else {
      const plan = Array.isArray(res) ? res : (res?.tasks || []);
      draft.plan = plan;
      draft.runId = res?.runId || plan[0]?.runId || null;
      if (Array.isArray(res?.messages)) {
        draft.messages = res.messages;
        seedKnownMessageKeys(draft);
      }
    }
    persistDrafts();
    scheduleSidebarRender();
    scheduleTaskBoardSidebarBadgeSync();
    return {
      ok: true,
      conversationId: draft.id,
      runId: draft.runId || null,
      mode: res?.mode || 'orchestrate',
    };
  } catch (err) {
    draft.error = cleanIpcError(err);
    persistDrafts();
    throw err;
  } finally {
    clearConversationReplyingState(draft.id, draft);
    scheduleSidebarRender();
    scheduleTaskBoardSidebarBadgeSync();
  }
}

function createPluginViewHostApi(viewDef, viewRecord) {
  const caps = new Set(viewDef.capabilities || []);
  const requireCap = (cap, msg) => {
    if (!caps.has(cap)) throw new Error(msg || `插件未申请 ${cap} 能力`);
  };
  return {
    pluginId: viewDef.pluginId,
    viewId: viewDef.viewId,
    getContext: () => getCurrentPluginHostContext(),
    getTaskSnapshot: async (opts = {}) => {
      requireCap('tasks:read', '插件未申请 tasks:read 能力');
      if (typeof window.desktop.getTaskSnapshot !== 'function') {
        throw new Error('宿主未提供任务快照接口');
      }
      return window.desktop.getTaskSnapshot(opts);
    },
    subscribeTaskEvents: listener => {
      requireCap('events:subscribe', '插件未申请 events:subscribe 能力');
      if (typeof listener !== 'function') return () => {};
      const wrapped = evt => listener(evt);
      viewRecord.subscriptions.add(wrapped);
      pluginViewEventSubscribers.add(wrapped);
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        viewRecord.subscriptions.delete(wrapped);
        pluginViewEventSubscribers.delete(wrapped);
      };
    },
    getRunDetail: async runId => {
      requireCap('tasks:read');
      if (!runId || typeof window.desktop.getRun !== 'function') return null;
      return window.desktop.getRun(runId);
    },
    getTaskStatus: async taskId => {
      requireCap('tasks:read');
      if (!taskId || typeof window.desktop.status !== 'function') return null;
      const list = await window.desktop.status([taskId]);
      return Array.isArray(list) ? (list[0] || null) : null;
    },
    replayRunEvents: async (runId, afterSeq = 0, limit = 120, options = null) => {
      requireCap('tasks:read');
      if (!runId || typeof window.desktop.replayEvents !== 'function') return { events: [], cursor: afterSeq, hasMore: false };
      const safeOpts = options && typeof options === 'object' && typeof options.taskId === 'string' && options.taskId.trim()
        ? { taskId: options.taskId.trim() }
        : null;
      return safeOpts
        ? window.desktop.replayEvents(runId, afterSeq, limit, safeOpts)
        : window.desktop.replayEvents(runId, afterSeq, limit);
    },
    listWorkHandoffs: async workId => {
      requireCap('tasks:read');
      if (!workId || typeof window.desktop.listWorkflowHandoffs !== 'function') return [];
      return window.desktop.listWorkflowHandoffs(workId);
    },
    listAgents: async () => {
      requireCap('tasks:read');
      if (typeof window.desktop.listAgents !== 'function') return [];
      return window.desktop.listAgents();
    },
    listRoles: async () => {
      requireCap('tasks:read');
      if (typeof window.desktop.listRoles !== 'function') return [];
      return window.desktop.listRoles();
    },
    getActiveConversations: () => {
      requireCap('conversation:read');
      return drafts
        .filter(d => replyingConversations.has(d.id) || (Array.isArray(d.queue?.items) && d.queue.items.length > 0) || Boolean(d.isReplying))
        .map(d => ({
          id: d.id,
          title: d.title || d.body || '未命名会话',
          projectRoot: d.projectRoot || null,
          isReplying: replyingConversations.has(d.id) || Boolean(d.isReplying),
          startedAt: replyingStartedAt.get(d.id) || null,
          queueCount: Array.isArray(d.queue?.items) ? d.queue.items.length : 0,
          runId: d.runId || null,
          runStatus: d.runStatus || null,
          interactionMode: d.interactionMode || null,
          runtimeMode: d.runtimeMode || null,
        }));
    },
    dispatchTask: async taskId => {
      requireCap('tasks:control');
      return window.desktop.dispatch(taskId);
    },
    cancelTask: async taskId => {
      requireCap('tasks:control');
      return window.desktop.cancel(taskId);
    },
    retryTask: async (taskId, expectedVersion) => {
      requireCap('tasks:control');
      const res = await window.desktop.retry(taskId, expectedVersion);
      if (res?.dispatchError) throw new Error(res.dispatchError);
      return res;
    },
    setAutopilotMode: async enabled => {
      requireCap('tasks:control');
      const next = await updateAppSettings({ autopilotMode: Boolean(enabled) });
      return { autopilotMode: Boolean(next?.autopilotMode) };
    },
    createDelegatedTask: opts => {
      requireCap('tasks:control');
      return createDelegatedTask(opts);
    },
    openTemplatesModal: opts => {
      requireCap('tasks:control');
      taskTemplatesModal?.open(opts || {});
    },
    resolveApproval: async ({ approvalId, decision, actionDigest } = {}) => {
      requireCap('approvals:resolve');
      return window.desktop.resolveApproval(approvalId, decision, actionDigest);
    },
    acceptDelivery: async ({ deliveryId, comment = '' } = {}) => {
      requireCap('approvals:resolve');
      return window.desktop.acceptDelivery({ deliveryId, comment });
    },
    requestDeliveryChanges: async ({ deliveryId, feedback, autoDispatch = true } = {}) => {
      requireCap('approvals:resolve');
      return window.desktop.requestDeliveryChanges({ deliveryId, feedback, autoDispatch });
    },
    pauseWorkflow: async workId => {
      requireCap('workflows:control');
      return window.desktop.pauseWorkflow(workId);
    },
    resumeWorkflow: async workId => {
      requireCap('workflows:control');
      return window.desktop.resumeWorkflow(workId);
    },
    retryWorkflowVerification: async workId => {
      requireCap('workflows:control');
      return window.desktop.retryWorkflowVerification(workId);
    },
    addWorkflowGuidance: async ({ workId, content, targetRole } = {}) => {
      requireCap('workflows:control');
      return window.desktop.addWorkflowGuidance({ workId, content, targetRole });
    },
    stopWorkflow: async (workId, reason) => {
      requireCap('workflows:control');
      return window.desktop.stopWorkflow(workId, reason);
    },
    navigateToConversation: conversationId => navigateToConversation(conversationId),
    navigateToTask: opts => navigateToTask(opts),
    navigateToSubtaskThread: opts => navigateToSubtaskThread(opts),
    navigateToApproval: opts => navigateToApproval(opts),
    navigateToDelivery: opts => navigateToDelivery(opts),
    backToWorkspace: () => {
      switchView('workspace');
    },
  };
}

function unmountPluginView(viewKey) {
  const rec = mountedPluginViews.get(viewKey);
  if (!rec) return;
  rec.cancelled = true;
  try { rec.instance?.unmount?.(); } catch {}
  for (const sub of [...rec.subscriptions]) {
    pluginViewEventSubscribers.delete(sub);
  }
  rec.subscriptions.clear();
  rec.styleLink?.remove();
  rec.mountNode?.remove();
  mountedPluginViews.delete(viewKey);
  if (currentView === `plugin:${viewKey}`) {
    switchView('workspace');
  }
}

async function activatePluginView(viewKey) {
  const viewDef = (enabledPluginViews || []).find(v => v.key === viewKey);
  const hostEl = el('view-plugin-host');
  if (!hostEl || !viewDef) {
    unmountPluginView(viewKey);
    if (currentView === `plugin:${viewKey}`) switchView('workspace');
    return;
  }

  for (const [key, rec] of mountedPluginViews.entries()) {
    if (rec.mountNode) rec.mountNode.classList.toggle('hidden', key !== viewKey);
  }

  const existing = mountedPluginViews.get(viewKey);
  if (existing && existing.mountNode) {
    existing.mountNode.classList.remove('hidden');
    if (existing.ready) {
      try { existing.instance?.onShow?.(getCurrentPluginHostContext()); } catch {}
    }
    return;
  }

  const mountNode = document.createElement('div');
  mountNode.className = 'plugin-view-root';
  mountNode.dataset.pluginView = viewKey;
  mountNode.dataset.pluginId = viewDef.pluginId;
  const loading = document.createElement('div');
  loading.className = 'plugin-view-loading';
  loading.textContent = `正在加载「${viewDef.title}」…`;
  mountNode.append(loading);
  hostEl.append(mountNode);

  let styleLink = null;
  if (viewDef.styleUrl) {
    styleLink = document.createElement('link');
    styleLink.rel = 'stylesheet';
    styleLink.dataset.pluginStyle = viewKey;
    styleLink.href = `${viewDef.styleUrl}?t=${Date.now()}`;
    document.head.append(styleLink);
  }

  const rec = {
    viewKey,
    pluginId: viewDef.pluginId,
    viewId: viewDef.viewId,
    mountNode,
    styleLink,
    subscriptions: new Set(),
    instance: null,
    ready: false,
    cancelled: false,
  };
  mountedPluginViews.set(viewKey, rec);

  try {
    const entryHref = `${viewDef.entryUrl}?t=${Date.now()}`;
    const mod = await import(entryHref);
    const stillEnabled = (enabledPluginViews || []).some(v => v.key === viewKey);
    if (rec.cancelled || !stillEnabled || !mountedPluginViews.has(viewKey)) {
      unmountPluginView(viewKey);
      return;
    }
    const mountFn = typeof mod.mount === 'function' ? mod.mount : mod.default;
    if (typeof mountFn !== 'function') {
      throw new Error(`插件视图「${viewDef.title}」未导出 mount() 函数`);
    }
    mountNode.replaceChildren();
    const hostApi = createPluginViewHostApi(viewDef, rec);
    const instance = await mountFn(mountNode, hostApi);
    if (rec.cancelled || !(enabledPluginViews || []).some(v => v.key === viewKey)) {
      try { instance?.unmount?.(); } catch {}
      unmountPluginView(viewKey);
      return;
    }
    rec.instance = instance || null;
    rec.ready = true;
    if (currentView !== `plugin:${viewKey}`) {
      mountNode.classList.add('hidden');
      try { rec.instance?.onHide?.(); } catch {}
    }
  } catch (err) {
    if (rec.cancelled) return;
    const errBox = document.createElement('div');
    errBox.className = 'plugin-view-error';
    errBox.textContent = `加载插件视图失败：${cleanIpcError(err, '未知错误')}`;
    mountNode.replaceChildren(errBox);
  }
}

let boardBadgeTimer = null;
let boardBadgeInFlight = false;
let boardBadgePending = false;
let lastBoardBadgeState = { attentionCount: 0, runningCount: 0 };

function createPluginViewIconSvg(iconName) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const add = (tag, attrs) => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.append(node);
  };
  if (iconName === 'board' || iconName === '▦') {
    add('rect', { x: '1.8', y: '2.5', width: '12.4', height: '11', rx: '2' });
    add('path', { d: 'M5.9 2.5v11M10.1 2.5v11M3.2 5.5h1.4M3.2 7.9h1.4M7.3 5.5h1.4M11.4 5.5h1.4' });
  } else {
    add('rect', { x: '2', y: '2', width: '5', height: '5', rx: '1.2' });
    add('rect', { x: '9', y: '2', width: '5', height: '5', rx: '1.2' });
    add('rect', { x: '2', y: '9', width: '5', height: '5', rx: '1.2' });
    add('rect', { x: '9', y: '9', width: '5', height: '5', rx: '1.2' });
  }
  return svg;
}

function summarizeBoardCountsForBadge(snapshot) {
  let attentionCount = 0;
  let runningCount = 0;
  const consolidatedWorkIds = new Set();
  const seenWorkIds = new Set();
  for (const work of snapshot?.works || []) {
    if (!work?.workId || seenWorkIds.has(work.workId)) continue;
    seenWorkIds.add(work.workId);
    const isConsolidated = (work.roundCount || 1) > 1
      || work.hasDelivery
      || (work.rounds?.length || 0) > 1
      || work.workflowSession?.mode === 'duo'
      || work.workflowSession?.mode === 'agy_codex_accept';
    if (!isConsolidated) continue;
    consolidatedWorkIds.add(work.workId);
    const rounds = Array.isArray(work.rounds) ? work.rounds : [];
    const latestRound = rounds[rounds.length - 1] || null;
    const roundTasks = latestRound?.tasks || [];
    const currentDelivery = work.currentRoundDelivery || latestRound?.delivery || null;
    const wf = work.workflowSession || null;
    if (wf && (wf.mode === 'duo' || wf.mode === 'agy_codex_accept')) {
      if (wf.phase === 'completed' || wf.phase === 'stopped' || currentDelivery?.acceptanceStatus === 'accepted') continue;
      if (
        work.pendingApproval
        || roundTasks.some(t => t.state === 'WAITING_APPROVAL')
        || ['waiting_user_input', 'waiting_user_confirmation', 'blocked', 'aborted'].includes(wf.phase)
        || wf.paused
      ) {
        attentionCount += 1;
      } else {
        runningCount += 1;
      }
      continue;
    }
    const hasPendingApproval = Boolean(work.pendingApproval) || roundTasks.some(t => t.state === 'WAITING_APPROVAL' || t.state === 'WAITING_USER_INPUT');
    const hasFailed = roundTasks.some(t => t.state === 'FAILED' || t.state === 'INTERRUPTED');
    if (hasPendingApproval || hasFailed) {
      attentionCount += 1;
      continue;
    }
    const hasActiveTests = (work.activeTests?.length || 0) > 0;
    const hasRunning = roundTasks.some(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state));
    const hasPending = roundTasks.some(t => ['CREATED', 'READY', 'BLOCKED'].includes(t.state));
    const hasDone = roundTasks.some(t => t.state === 'SUCCEEDED');
    if (hasActiveTests || hasRunning || (hasPending && hasDone)) {
      runningCount += 1;
      continue;
    }
    if (hasPending && !hasDone) continue;
    const acc = currentDelivery?.acceptanceStatus;
    if (acc === 'pending' || acc === 'changes_requested') {
      attentionCount += 1;
    }
  }
  const seenTaskIds = new Set();
  for (const task of snapshot?.tasks || []) {
    if (!task?.taskId || seenTaskIds.has(task.taskId)) continue;
    seenTaskIds.add(task.taskId);
    if (task.workId && consolidatedWorkIds.has(task.workId)) continue;
    const st = task.state || 'CREATED';
    if (task.pendingApproval || task.pendingQuestion || st === 'WAITING_APPROVAL' || st === 'WAITING_USER_INPUT' || st === 'FAILED' || st === 'INTERRUPTED') {
      attentionCount += 1;
    } else if (['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(st) || ((task.activeTests?.length || 0) > 0 && st !== 'CANCELLED')) {
      runningCount += 1;
    }
  }
  return { attentionCount, runningCount };
}

function applyTaskBoardSidebarBadge(state = lastBoardBadgeState) {
  lastBoardBadgeState = state;
  const btn = el('sidebar-plugin-views')?.querySelector('.plugin-view-btn[data-plugin-id="task-board"]');
  const badge = btn?.querySelector('[data-board-badge="true"]');
  if (!btn || !badge) return;
  const { attentionCount, runningCount } = state;
  if (attentionCount > 0) {
    badge.textContent = attentionCount > 99 ? '99+' : String(attentionCount);
    badge.className = 'plugin-view-badge is-attention';
    btn.title = `任务看板：${attentionCount} 项等我处理${runningCount > 0 ? ` · ${runningCount} 项执行中` : ''}`;
  } else if (runningCount > 0) {
    badge.textContent = runningCount > 99 ? '99+' : String(runningCount);
    badge.className = 'plugin-view-badge is-running';
    btn.title = `任务看板：${runningCount} 项执行中`;
  } else {
    badge.textContent = '';
    badge.className = 'plugin-view-badge hidden';
    btn.title = btn.dataset.baseTitle || '任务看板';
  }
}

async function syncTaskBoardSidebarBadge() {
  if (typeof window.desktop.getTaskSnapshot !== 'function') return;
  const hasBoardBtn = Boolean(el('sidebar-plugin-views')?.querySelector('.plugin-view-btn[data-plugin-id="task-board"]'));
  if (!hasBoardBtn) return;
  if (boardBadgeInFlight) {
    boardBadgePending = true;
    return;
  }
  boardBadgeInFlight = true;
  try {
    const snap = await window.desktop.getTaskSnapshot({ scope: 'project' });
    applyTaskBoardSidebarBadge(summarizeBoardCountsForBadge(snap));
  } catch {
  } finally {
    boardBadgeInFlight = false;
    if (boardBadgePending) {
      boardBadgePending = false;
      scheduleTaskBoardSidebarBadgeSync();
    }
  }
}

function scheduleTaskBoardSidebarBadgeSync() {
  if (boardBadgeTimer) return;
  boardBadgeTimer = setTimeout(() => {
    boardBadgeTimer = null;
    void syncTaskBoardSidebarBadge();
  }, 250);
}

function renderSidebarPluginViews() {
  const wrap = el('sidebar-plugin-views');
  if (!wrap) return;
  const sidebarViews = (enabledPluginViews || []).filter(v => !v.location || v.location === 'sidebar');
  if (!sidebarViews.length) {
    wrap.replaceChildren();
    wrap.classList.add('hidden');
    return;
  }

  wrap.replaceChildren(...sidebarViews.map(v => {
    const viewTarget = `plugin:${v.key}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'side-link-btn plugin-view-btn' + (currentView === viewTarget ? ' active' : '');
    btn.dataset.view = viewTarget;
    btn.dataset.pluginId = v.pluginId;
    btn.dataset.viewId = v.viewId;
    btn.dataset.baseTitle = v.description || v.title;
    btn.title = v.description || v.title;

    const iconEl = v.pluginId === 'task-board' || v.icon === 'board' || v.icon === '▦'
      ? createPluginViewIconSvg(v.icon || 'board')
      : (() => {
          const span = document.createElement('span');
          span.setAttribute('aria-hidden', 'true');
          span.textContent = v.icon || '⊞';
          return span;
        })();
    const label = document.createElement('span');
    label.className = 'nav-label';
    label.textContent = v.title;
    btn.append(iconEl, label);
    if (v.pluginId === 'task-board') {
      const badge = document.createElement('span');
      badge.className = 'plugin-view-badge hidden';
      badge.dataset.boardBadge = 'true';
      btn.append(badge);
    }
    btn.onclick = () => switchView(currentView === viewTarget ? 'workspace' : viewTarget);
    return btn;
  }));
  wrap.classList.remove('hidden');
  applyTaskBoardSidebarBadge();
  scheduleTaskBoardSidebarBadgeSync();
}

function refreshOpenSlashPopover() {
  const pop = el('slash-popover');
  if (!pop || pop.classList.contains('hidden') || !slashQuery) return;
  const term = (slashQuery.term || '').toLowerCase();
  slashCandidates = getSlashPool().filter(
    item => item.label.toLowerCase().includes(term) || item.id.toLowerCase().includes(term) || (item.sub || '').toLowerCase().includes(term),
  );
  slashIndex = Math.min(slashIndex, Math.max(0, slashCandidates.length - 1));
  renderSlashPopover();
}

function applyPluginSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  const rev = typeof snapshot.revision === 'number' && Number.isFinite(snapshot.revision)
    ? snapshot.revision
    : null;
  if (rev !== null && rev < lastPluginSnapshotRevision) return;
  if (rev !== null) lastPluginSnapshotRevision = rev;

  lastPluginSnapshot = snapshot;
  installedPlugins = Array.isArray(snapshot.plugins) ? snapshot.plugins : [];
  enabledPluginCommands = Array.isArray(snapshot.activeCommands) ? snapshot.activeCommands : [];
  enabledPluginViews = Array.isArray(snapshot.activeWorkspaceViews) ? snapshot.activeWorkspaceViews : [];
  void refreshSkills();

  const activeViewKeys = new Set(enabledPluginViews.map(v => v.key));
  for (const key of [...mountedPluginViews.keys()]) {
    if (!activeViewKeys.has(key)) {
      unmountPluginView(key);
    }
  }
  renderSidebarPluginViews();

  refreshOpenSlashPopover();
  if (openMenuThreadId) {
    refreshOpenThreadMenu();
  }
  if (currentView === 'settings' && !el('set-sec-plugins')?.classList.contains('hidden')) {
    renderSettingsPlugins();
  }
  notifyPluginViewSubscribers({ type: 'host.context_changed', context: getCurrentPluginHostContext() });
}

async function refreshPlugins({ rescan = false } = {}) {
  const fn = rescan ? window.desktop.rescanPlugins : window.desktop.listPlugins;
  if (typeof fn !== 'function') return;
  try {
    const snap = await fn();
    applyPluginSnapshot(snap);
  } catch {
    installedPlugins = [];
    enabledPluginCommands = [];
  }
}

if (typeof window.desktop.onPluginsChanged === 'function') {
  window.desktop.onPluginsChanged(snap => {
    applyPluginSnapshot(snap);
  });
}

async function refreshProject() {
  try {
    renderProjectInfo(await window.desktop.inspectProject());
  } catch {
    renderProjectInfo(null);
  }
  await refreshProjectChanges();
  await refreshPlugins();
  await refreshSkills();
  if (typeof terminalPanel !== 'undefined') void terminalPanel?.refreshScripts?.();
  if (currentView === 'automation') void automationPanel?.refresh?.();
  if (currentView === 'analytics') void analyticsPanel?.refresh?.();
  void layoutShell?.refreshSidebarUsagePill?.();
  if (typeof commandPalette !== 'undefined') commandPalette?.onProjectChanged?.();
  notifyPluginViewSubscribers({ type: 'host.context_changed', context: getCurrentPluginHostContext() });
}

async function applyProjectSwitchResult(info, { bindToCurrentDraft = true, openNewChat = false } = {}) {
  renderProjectInfo(info);
  gitWorkbench.clearSelection();
  gitWorkbench.closeBranchPopover();
  projectFileBrowser.clearFileViewer();
  if (bindToCurrentDraft && !openNewChat) {
    const cur = currentDraft();
    if (cur && info?.rootPath) {
      cur.projectRoot = info.rootPath;
      schedulePersistDrafts();
    }
  }
  try {
    appSettings = await window.desktop.readSettings();
  } catch {}
  renderRecentProjects();
  if (activeProjectModal) renderProjectModalRecentList();
  await refreshProjectChanges();
  await refreshPlugins({ rescan: true });
  await refreshSkills();
  if (typeof terminalPanel !== 'undefined') void terminalPanel?.refreshScripts?.();
  if (currentView === 'automation') void automationPanel?.refresh?.();
  if (currentView === 'analytics') void analyticsPanel?.refresh?.();
  void layoutShell?.refreshSidebarUsagePill?.();
  if (typeof commandPalette !== 'undefined') commandPalette?.onProjectChanged?.();
  notifyPluginViewSubscribers({ type: 'host.context_changed', context: getCurrentPluginHostContext() });
  if (!el('ins-files').classList.contains('hidden')) void loadProjectTree('');
  if (openNewChat) {
    newDraft({ forceFresh: true });
  } else {
    scheduleSidebarRender();
  }
}

async function syncWorkspaceToDraft(draft) {
  const targetRoot = typeof draft?.projectRoot === 'string' ? draft.projectRoot.trim() : '';
  if (!targetRoot || targetRoot === projectInfo?.rootPath) return;
  const seq = ++workspaceSyncSeq;
  try {
    const info = await window.desktop.selectRecentProject(targetRoot);
    if (seq !== workspaceSyncSeq || active !== draft.id) return;
    await applyProjectSwitchResult(info, { bindToCurrentDraft: false });
  } catch {}
}

function previewNormalizedCloneInput(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return { normalized: '', leaf: '' };
  let normalized = trimmed;
  if (/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]+(?:\.git)?$/.test(trimmed)) {
    const withGit = trimmed.endsWith('.git') ? trimmed : `${trimmed}.git`;
    normalized = `https://github.com/${withGit}`;
  }
  const noQuery = normalized.split(/[?#]/, 1)[0] || '';
  const hasScheme = noQuery.includes('://');
  const pathPart = hasScheme ? noQuery.slice(noQuery.indexOf('://') + 3) : noQuery;
  const segments = pathPart.split(/[/\\:]+/).filter(Boolean);
  const rawLeaf = segments.at(-1) || '';
  const leaf = rawLeaf.endsWith('.git') ? rawLeaf.slice(0, -4) : rawLeaf;
  return { normalized, leaf: leaf === '.' || leaf === '..' ? '' : leaf };
}

function joinPreviewPath(parentDir, leafName) {
  const base = String(parentDir || '').trim().replace(/\/+$/, '');
  const leaf = String(leafName || '').trim();
  if (!base && !leaf) return '';
  if (!base) return leaf;
  if (!leaf) return `${base}/`;
  return `${base}/${leaf}`;
}

function setProjectModalTab(tabName) {
  const tab = ['local', 'create', 'clone'].includes(tabName) ? tabName : 'local';
  if (activeProjectModal) activeProjectModal.tab = tab;
  document.querySelectorAll('.proj-tab[data-proj-tab]').forEach(btn => {
    const isActive = btn.dataset.projTab === tab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', String(isActive));
  });
  el('proj-pane-local')?.classList.toggle('hidden', tab !== 'local');
  el('proj-pane-create')?.classList.toggle('hidden', tab !== 'create');
  el('proj-pane-clone')?.classList.toggle('hidden', tab !== 'clone');
  if (tab === 'create') {
    updateCreateProjectPreview();
    if (activeProjectModal) el('proj-create-name')?.focus({ preventScroll: true });
  } else if (tab === 'clone') {
    updateCloneProjectPreview();
    if (activeProjectModal) el('proj-clone-url')?.focus({ preventScroll: true });
  } else {
    renderProjectModalRecentList();
    if (activeProjectModal) {
      (el('proj-browse-local') || el('project-modal'))?.focus({ preventScroll: true });
    }
  }
}

function updateCreateProjectPreview() {
  const name = el('proj-create-name')?.value.trim() || '';
  const parent = el('proj-create-parent')?.value.trim() || '';
  const titleEl = el('proj-create-preview-title');
  const pathEl = el('proj-create-preview-path');
  if (titleEl) titleEl.textContent = name || '新项目';
  if (pathEl) {
    pathEl.textContent = name
      ? `将在 ${joinPreviewPath(parent || '~', name)} 创建`
      : (parent ? `保存于 ${parent}` : '请输入项目名称以预览创建路径');
  }
}

function updateCloneProjectPreview() {
  const url = el('proj-clone-url')?.value.trim() || '';
  const parent = el('proj-clone-parent')?.value.trim() || '';
  const customFolder = el('proj-clone-folder')?.value.trim() || '';
  const { normalized, leaf } = previewNormalizedCloneInput(url);
  const targetFolder = customFolder || leaf;
  const titleEl = el('proj-clone-preview-title');
  const pathEl = el('proj-clone-preview-path');
  if (titleEl) titleEl.textContent = normalized || '远程仓库';
  if (pathEl) {
    if (targetFolder) {
      pathEl.textContent = `拉取到 ${joinPreviewPath(parent || '~', targetFolder)}`;
    } else {
      pathEl.textContent = parent ? `保存于 ${parent}` : '输入地址后将自动计算本地目标路径';
    }
  }
}

function collectKnownProjectDirs() {
  const seen = new Set();
  const list = [];
  const push = raw => {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    list.push(clean);
  };
  if (projectInfo?.rootPath) push(projectInfo.rootPath);
  for (const p of appSettings.recentProjects || []) push(p);
  for (const d of drafts) {
    if (d?.projectRoot) push(d.projectRoot);
  }
  return list;
}

function renderProjectModalRecentList() {
  const wrap = el('proj-recent-list');
  if (!wrap) return;
  const currentRoot = projectInfo?.rootPath || '';
  const dirs = collectKnownProjectDirs();
  if (!dirs.length) {
    const empty = document.createElement('div');
    empty.className = 'diff-empty';
    empty.textContent = '暂无历史工作空间，点击上方「选择本地目录…」添加。';
    wrap.replaceChildren(empty);
    return;
  }
  wrap.replaceChildren(...dirs.map(dirPath => {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isActive = dirPath === currentRoot;
    btn.className = `proj-recent-item${isActive ? ' is-active' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(isActive));

    const main = document.createElement('span');
    main.className = 'proj-recent-main';
    const nameEl = document.createElement('span');
    nameEl.className = 'proj-recent-name';
    nameEl.textContent = getProjectDisplayName(dirPath);
    const pathEl = document.createElement('span');
    pathEl.className = 'proj-recent-path';
    pathEl.textContent = dirPath;
    main.append(nameEl, pathEl);

    const badge = document.createElement('span');
    badge.className = 'proj-recent-badge';
    badge.textContent = isActive ? '当前目录' : '切换并绑定';

    btn.append(main, badge);
    btn.onclick = async () => {
      if (projectCloneInProgress) return;
      try {
        const curId = currentDraft()?.id || null;
        if (curId && typeof window.desktop.setConversationProject === 'function') {
          const res = await window.desktop.setConversationProject(curId, dirPath);
          closeProjectModal({ restoreFocus: false });
          await applyProjectSwitchResult(res.repo, { bindToCurrentDraft: true });
        } else {
          const info = await window.desktop.selectRecentProject(dirPath, {
            bindConversation: true,
            conversationId: curId,
          });
          closeProjectModal({ restoreFocus: false });
          await applyProjectSwitchResult(info, { bindToCurrentDraft: true });
        }
        showSaveStatus(`✓ 已切换至 ${dirPath.split('/').filter(Boolean).pop() || dirPath}`, { duration: 1800 });
      } catch (err) {
        showSaveStatus(err?.message || '切换目录失败', { isError: true, duration: 2500 });
      }
    };
    return btn;
  }));
}

function closeProjectModal({ restoreFocus = true } = {}) {
  if (projectCloneInProgress) return;
  const backdrop = el('project-modal-backdrop');
  const prev = activeProjectModal;
  activeProjectModal = null;
  const focusWasInside = isFocusInsideOrBody(backdrop);
  if (backdrop) {
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }
  el('proj-create-error')?.classList.add('hidden');
  el('proj-clone-error')?.classList.add('hidden');
  if (restoreFocus && focusWasInside) {
    restoreModalFocusSafely(prev?.returnFocusEl);
  }
}

async function openProjectModal(initialTab = 'local', { returnFocusEl = null } = {}) {
  const backdrop = el('project-modal-backdrop');
  if (!backdrop) return;
  activeProjectModal = {
    tab: initialTab,
    returnFocusEl: returnFocusEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null),
  };
  renderProjectInfo(projectInfo);
  renderProjectModalRecentList();

  const cur = currentDraft();
  const hasExistingThreadContent = Boolean(cur && (cur.messages?.length || cur.runId));
  if (el('proj-create-new-chat')) el('proj-create-new-chat').checked = hasExistingThreadContent;
  if (el('proj-clone-new-chat')) el('proj-clone-new-chat').checked = hasExistingThreadContent;
  el('proj-create-error')?.classList.add('hidden');
  el('proj-clone-error')?.classList.add('hidden');

  if (typeof window.desktop.getDefaultParentDir === 'function') {
    try {
      const defaults = await window.desktop.getDefaultParentDir();
      const defParent = defaults?.parentDir || '';
      if (defParent) {
        if (el('proj-create-parent') && !el('proj-create-parent').value.trim()) {
          el('proj-create-parent').value = defParent;
        }
        if (el('proj-clone-parent') && !el('proj-clone-parent').value.trim()) {
          el('proj-clone-parent').value = defParent;
        }
      }
    } catch {}
  }

  if (!activeProjectModal) return;
  backdrop.classList.remove('hidden');
  backdrop.setAttribute('aria-hidden', 'false');
  setProjectModalTab(initialTab);
}

el('pick-project')?.addEventListener('click', () => void openProjectModal('local'));
el('add-project-btn')?.addEventListener('click', () => void openProjectModal('local'));
el('crumb-project-btn')?.addEventListener('click', () => void openProjectModal('local'));
el('hero-action-local')?.addEventListener('click', () => void openProjectModal('local'));
el('hero-action-create')?.addEventListener('click', () => void openProjectModal('create'));
el('hero-action-clone')?.addEventListener('click', () => void openProjectModal('clone'));

el('project-modal-close')?.addEventListener('click', () => closeProjectModal({ restoreFocus: true }));
el('proj-create-cancel')?.addEventListener('click', () => closeProjectModal({ restoreFocus: true }));
el('proj-clone-close-btn')?.addEventListener('click', () => closeProjectModal({ restoreFocus: true }));
el('project-modal-backdrop')?.addEventListener('click', event => {
  if (event.target === el('project-modal-backdrop')) {
    closeProjectModal({ restoreFocus: true });
  }
});
document.querySelectorAll('.proj-tab[data-proj-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    if (projectCloneInProgress) return;
    setProjectModalTab(btn.dataset.projTab || 'local');
  });
});

el('proj-browse-local')?.addEventListener('click', async () => {
  try {
    const curId = currentDraft()?.id || null;
    const res = await window.desktop.pickProject({ conversationId: curId });
    if (res?.canceled) return;
    closeProjectModal({ restoreFocus: false });
    await applyProjectSwitchResult(res, { bindToCurrentDraft: true });
    showSaveStatus(`✓ 已设置工作目录：${res?.rootPath?.split('/').filter(Boolean).pop() || ''}`, { duration: 1800 });
  } catch (err) {
    showSaveStatus(err?.message || '选择目录失败', { isError: true, duration: 2500 });
  }
});

async function pickParentDirInto(inputId) {
  if (typeof window.desktop.pickProjectParentDir !== 'function') return;
  const input = el(inputId);
  const res = await window.desktop.pickProjectParentDir(input?.value || '');
  if (!res?.canceled && res?.dirPath && input) {
    input.value = res.dirPath;
    updateCreateProjectPreview();
    updateCloneProjectPreview();
  }
}

el('proj-create-pick-parent')?.addEventListener('click', () => void pickParentDirInto('proj-create-parent'));
el('proj-clone-pick-parent')?.addEventListener('click', () => void pickParentDirInto('proj-clone-parent'));
el('proj-create-name')?.addEventListener('input', updateCreateProjectPreview);
el('proj-create-parent')?.addEventListener('input', updateCreateProjectPreview);
el('proj-clone-url')?.addEventListener('input', updateCloneProjectPreview);
el('proj-clone-parent')?.addEventListener('input', updateCloneProjectPreview);
el('proj-clone-folder')?.addEventListener('input', updateCloneProjectPreview);

el('proj-pane-create')?.addEventListener('submit', async event => {
  event.preventDefault();
  const errEl = el('proj-create-error');
  const submitBtn = el('proj-create-submit');
  errEl?.classList.add('hidden');
  const name = el('proj-create-name')?.value.trim() || '';
  const parentDir = el('proj-create-parent')?.value.trim() || '';
  const initGit = Boolean(el('proj-create-git')?.checked);
  const startNewConversation = Boolean(el('proj-create-new-chat')?.checked);
  if (!name) {
    if (errEl) {
      errEl.textContent = '请输入项目名称';
      errEl.classList.remove('hidden');
    }
    el('proj-create-name')?.focus();
    return;
  }
  if (!parentDir) {
    if (errEl) {
      errEl.textContent = '请选择保存父目录';
      errEl.classList.remove('hidden');
    }
    return;
  }
  if (submitBtn) submitBtn.disabled = true;
  try {
    const res = await window.desktop.createLocalProject({
      parentDir,
      name,
      initGit,
      conversationId: currentDraft()?.id || null,
      startNewConversation,
    });
    if (el('proj-create-name')) el('proj-create-name').value = '';
    closeProjectModal({ restoreFocus: false });
    await applyProjectSwitchResult(res.repo, {
      bindToCurrentDraft: !res.startNewConversation,
      openNewChat: res.startNewConversation,
    });
    showSaveStatus(`✓ 已创建项目 ${name}`, { duration: 2000 });
  } catch (err) {
    if (errEl) {
      errEl.textContent = String(err?.message || '创建项目失败').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
      errEl.classList.remove('hidden');
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

if (typeof window.desktop.onProjectCloneProgress === 'function') {
  window.desktop.onProjectCloneProgress(evt => {
    const textEl = el('proj-clone-progress-text');
    const barEl = el('proj-clone-progress-bar');
    if (textEl && evt?.line) textEl.textContent = evt.line;
    if (barEl && Number.isFinite(evt?.percent)) {
      barEl.style.width = `${Math.max(12, Math.min(100, evt.percent))}%`;
    }
  });
}

el('proj-clone-cancel')?.addEventListener('click', () => {
  void window.desktop.cancelCloneRemoteRepo?.();
});

el('proj-pane-clone')?.addEventListener('submit', async event => {
  event.preventDefault();
  if (projectCloneInProgress) return;
  const errEl = el('proj-clone-error');
  const submitBtn = el('proj-clone-submit');
  const closeBtn = el('proj-clone-close-btn');
  const progressBox = el('proj-clone-progress-box');
  const progressBar = el('proj-clone-progress-bar');
  const progressText = el('proj-clone-progress-text');
  errEl?.classList.add('hidden');

  const url = el('proj-clone-url')?.value.trim() || '';
  const parentDir = el('proj-clone-parent')?.value.trim() || '';
  const folderName = el('proj-clone-folder')?.value.trim() || '';
  const shallow = Boolean(el('proj-clone-shallow')?.checked);
  const startNewConversation = Boolean(el('proj-clone-new-chat')?.checked);
  if (!url) {
    if (errEl) {
      errEl.textContent = '请输入远程 Git 仓库地址或 owner/repo';
      errEl.classList.remove('hidden');
    }
    el('proj-clone-url')?.focus();
    return;
  }
  if (!parentDir) {
    if (errEl) {
      errEl.textContent = '请选择本地保存父目录';
      errEl.classList.remove('hidden');
    }
    return;
  }

  projectCloneInProgress = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = '拉取中…';
  }
  if (closeBtn) closeBtn.disabled = true;
  if (progressBox) progressBox.classList.remove('hidden');
  if (progressBar) progressBar.style.width = '15%';
  if (progressText) progressText.textContent = '正在连接远程仓库…';

  try {
    const res = await window.desktop.cloneRemoteRepo({
      url,
      parentDir,
      folderName,
      shallow,
      conversationId: currentDraft()?.id || null,
      startNewConversation,
    });
    if (el('proj-clone-url')) el('proj-clone-url').value = '';
    if (el('proj-clone-folder')) el('proj-clone-folder').value = '';
    projectCloneInProgress = false;
    closeProjectModal({ restoreFocus: false });
    await applyProjectSwitchResult(res.repo, {
      bindToCurrentDraft: !res.startNewConversation,
      openNewChat: res.startNewConversation,
    });
    const leaf = res?.projectRoot?.split('/').filter(Boolean).pop() || '';
    showSaveStatus(`✓ 已拉取仓库 ${leaf}`, { duration: 2200 });
  } catch (err) {
    if (errEl) {
      errEl.textContent = String(err?.message || '拉取远程仓库失败').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
      errEl.classList.remove('hidden');
    }
  } finally {
    projectCloneInProgress = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '开始拉取';
    }
    if (closeBtn) closeBtn.disabled = false;
    if (progressBox) progressBox.classList.add('hidden');
  }
});
el('refresh-changes').onclick = () => void refreshProject();

async function triggerWorkspaceTests() {
  const draft = currentDraft();
  const runId = draft?.runId || draft?.plan?.[0]?.runId || null;
  el('run-tests-btn').disabled = true;
  if (el('btn-run-tests')) el('btn-run-tests').disabled = true;
  showInspector(true);
  switchInspectorTab('changes');
  renderUnifiedDiff('项目测试运行中…', '正在执行项目测试命令，请稍候…');
  try {
    const res = await window.desktop.runWorkspaceTests({ runId });
    const title = res.skipped
      ? '测试未执行'
      : `${res.ok ? '✓ 测试通过' : '× 测试失败'} · ${res.command} (${res.durationMs}ms)`;
    renderUnifiedDiff(title, res.output || '(无输出)');
    if (runId) await refreshActiveRun();
  } catch (err) {
    renderUnifiedDiff('× 测试执行出错', String(err?.message || '未知错误'));
  } finally {
    el('run-tests-btn').disabled = false;
    if (el('btn-run-tests')) el('btn-run-tests').disabled = false;
  }
}
el('run-tests-btn').onclick = () => void triggerWorkspaceTests();
el('btn-run-tests').onclick = () => {
  closeRunControlsMenu();
  void triggerWorkspaceTests();
};

window.desktop.onWorkspaceChanged(() => {
  void refreshProject();
});

// ===== Team & Capability Matrix + Roles View =====
const rolesPanel = window.createRolesPanel({
  el,
  desktop: window.desktop,
  getAgents: () => agents,
  setAgents: val => { agents = val; },
  getRoles: () => roles,
  setRoles: val => { roles = val; },
  getExcluded: () => excluded,
  setExcluded: val => { excluded = val; },
  getTeam: () => team(),
  getReplyingCount: () => replyingConversations.size,
  isTeamBusy: () => replyingConversations.size > 0 || drafts.some(d => isConversationBusy(d)),
  getCurrentView: () => currentView,
  getInstalledSkills: () => installedSkills || [],
  scan: () => scan(),
  displayDrafts: () => displayDrafts(),
  renderSettingsAgents: () => renderSettingsAgents(),
  populateAgentModelSelectElement: (...args) => populateAgentModelSelectElement(...args),
  createTomSelectForModel: (...args) => createTomSelectForModel(...args),
  openConfirmActionDialog: (...args) => openConfirmActionDialog(...args),
  setConfirmDialogBusy: (...args) => setConfirmDialogBusy(...args),
  closeConfirmDialog: (...args) => closeConfirmDialog(...args),
  cleanIpcError: (...args) => cleanIpcError(...args),
  switchView: (...args) => switchView(...args),
});

function displayTeam() {
  const res = rolesPanel.displayTeam();
  const d = currentDraft();
  if (d && d.orchestrationError === ORCHESTRATION_NO_EXECUTORS_HINT && team().length > 0) {
    delete d.orchestrationError;
    syncOrchestrationErrorBanner(d);
  }
  return res;
}

function renderTeamMatrix() {
  return rolesPanel.renderTeamMatrix();
}

function renderRolesView() {
  return rolesPanel.renderRolesView();
}

function showRolesStatus(text, opts) {
  return rolesPanel.showRolesStatus(text, opts);
}

function destroyRolePickers(pickers) {
  return rolesPanel.destroyRolePickers(pickers);
}

async function scan() {
  el('scan').disabled = true;
  if (el('rescan-team')) el('rescan-team').disabled = true;
  try {
    agents = await window.desktop.listAgents();
    roles = await window.desktop.listRoles();
    if (currentView === 'settings' && typeof window.desktop.getProviderCliStatus === 'function') {
      try {
        agyCliAvailability = await window.desktop.getProviderCliStatus();
      } catch {}
    }
  } catch {
    agents = [];
    el('connection').textContent = '检测失败，请重试。';
  } finally {
    displayTeam();
    renderRolesView();
    renderSettingsAgents();
    syncDuoPanelControls();
    if (currentView === 'settings') renderDuoSettingsSection();
    displayDrafts();
    void refreshComposerModels();
    el('scan').disabled = false;
    if (el('rescan-team')) el('rescan-team').disabled = false;
  }
}
el('scan').onclick = scan;
el('rescan-team').onclick = scan;

// ===== @Mention Autocomplete, Fuse.js File Search & Attachments =====
let mentionQuery = null;
let mentionCandidates = [];
let mentionIndex = 0;

function filterWithFuse(pool, term, keys, limit = 18) {
  const cleanTerm = String(term || '').trim();
  if (!cleanTerm) return pool.slice(0, limit);
  const FuseCtor = typeof globalThis !== 'undefined' ? globalThis.Fuse : null;
  if (typeof FuseCtor === 'function') {
    const fuse = new FuseCtor(pool, {
      keys,
      threshold: 0.42,
      ignoreLocation: true,
      minMatchCharLength: 1,
    });
    return fuse.search(cleanTerm).slice(0, limit).map(r => r.item);
  }
  const q = cleanTerm.toLowerCase();
  return pool.filter(item =>
    keys.some(k => String(item[k] || '').toLowerCase().includes(q))
  ).slice(0, limit);
}

async function ensureWorkspaceFilesLoaded(force = false) {
  const now = Date.now();
  if (!force && workspaceFilesCache.files.length > 0 && now - workspaceFilesCache.fetchedAt < 8000) {
    return workspaceFilesCache.files;
  }
  if (workspaceFilesCache.promise) return workspaceFilesCache.promise;
  if (!window.desktop?.searchProjectFiles) return [];
  workspaceFilesCache.promise = window.desktop.searchProjectFiles('')
    .then(res => {
      workspaceFilesCache.rootPath = res?.rootPath || null;
      workspaceFilesCache.files = Array.isArray(res?.files) ? res.files : [];
      workspaceFilesCache.fetchedAt = Date.now();
      return workspaceFilesCache.files;
    })
    .catch(() => workspaceFilesCache.files)
    .finally(() => {
      workspaceFilesCache.promise = null;
    });
  return workspaceFilesCache.promise;
}

function getMentionPool() {
  const roleAndAgent = [
    ...roles.map(r => {
      const p = agents.find(a => a.id === r.profileId);
      return {
        kind: 'role',
        id: r.id,
        label: `@${r.name}`,
        searchText: `${r.name} ${p?.name || ''}`,
        sub: p ? `${p.name}${p.canExecute ? '' : ' · 不可用'}` : r.profileId,
      };
    }),
    ...agents.map(a => ({
      kind: 'agent',
      id: a.id,
      label: `@${a.name}`,
      searchText: `${a.name} ${a.id}`,
      sub: a.canExecute ? 'ACP 可执行' : '不可用',
    })),
  ];
  const fileItems = (workspaceFilesCache.files || []).map(f => ({
    kind: 'file',
    id: f.path,
    path: f.path,
    label: `@${f.path}`,
    searchText: `${f.path} ${f.name || ''}`,
    sub: f.kind === 'dir' ? '目录' : '项目文件',
  }));
  return [...roleAndAgent, ...fileItems];
}

function getDraftAttachments(draft = currentDraft()) {
  if (!draft?.id) return [];
  return composerAttachmentsByConv.get(draft.id) || [];
}

function revokeAttachmentObjectUrl(att) {
  if (att?.previewUrl && att.previewUrl.startsWith('blob:')) {
    try { URL.revokeObjectURL(att.previewUrl); } catch {}
  }
}

function clearDraftAttachments(convId, opts = {}) {
  const list = composerAttachmentsByConv.get(convId) || [];
  if (!opts.keepPreviewUrls) {
    for (const att of list) revokeAttachmentObjectUrl(att);
  }
  composerAttachmentsByConv.delete(convId);
  if (active === convId) renderAttachmentStrip(currentDraft());
}

function addStagedAttachments(draft, items) {
  if (!draft?.id || !Array.isArray(items) || !items.length) return;
  const list = [...(composerAttachmentsByConv.get(draft.id) || [])];
  for (const item of items) {
    if (!item?.id) continue;
    const dupIdx = list.findIndex(x => x.stagedPath && item.stagedPath && x.stagedPath === item.stagedPath);
    if (dupIdx >= 0) continue;
    list.push(item);
  }
  composerAttachmentsByConv.set(draft.id, list.slice(0, 12));
  if (active === draft.id) renderAttachmentStrip(draft);
}

function removeDraftAttachment(draftId, attId) {
  const list = composerAttachmentsByConv.get(draftId) || [];
  const next = [];
  for (const att of list) {
    if (att.id === attId) revokeAttachmentObjectUrl(att);
    else next.push(att);
  }
  if (next.length) composerAttachmentsByConv.set(draftId, next);
  else composerAttachmentsByConv.delete(draftId);
  if (active === draftId) renderAttachmentStrip(currentDraft());
}

function formatAttachmentBytes(size) {
  const n = Number(size || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function renderAttachmentStrip(draft = currentDraft()) {
  const strip = el('composer-attachment-strip');
  if (!strip) return;
  const list = getDraftAttachments(draft);
  if (!list.length) {
    strip.classList.add('hidden');
    strip.replaceChildren();
    return;
  }
  strip.replaceChildren(...list.map(att => {
    const chip = document.createElement('div');
    chip.className = 'attachment-chip' + (att.kind === 'image' ? ' is-image' : '');
    if (att.kind === 'image' && att.previewUrl) {
      const img = document.createElement('img');
      img.className = 'attachment-thumb';
      img.src = att.previewUrl;
      img.alt = att.name || 'image';
      chip.appendChild(img);
    } else {
      const badge = document.createElement('span');
      badge.className = 'attachment-kind-badge';
      badge.textContent = att.kind === 'image' ? 'IMG' : 'FILE';
      chip.appendChild(badge);
    }
    const meta = document.createElement('div');
    meta.className = 'attachment-meta';
    const nameEl = document.createElement('span');
    nameEl.className = 'attachment-name';
    nameEl.textContent = att.name || '附件';
    nameEl.title = att.stagedPath || att.name || '';
    const sizeEl = document.createElement('small');
    sizeEl.className = 'attachment-size';
    sizeEl.textContent = formatAttachmentBytes(att.size);
    meta.append(nameEl, sizeEl);

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'attachment-remove';
    rm.textContent = '×';
    rm.title = '移除附件';
    rm.setAttribute('aria-label', `移除 ${att.name || '附件'}`);
    rm.onclick = () => removeDraftAttachment(draft.id, att.id);

    chip.append(meta, rm);
    return chip;
  }));
  strip.classList.remove('hidden');
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const comma = res.indexOf(',');
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

async function handleLocalFilesForComposer(fileList) {
  const draft = currentDraft();
  if (!draft || !fileList?.length) return;
  const staged = [];
  for (const file of [...fileList].slice(0, 8)) {
    try {
      const bytesBase64 = await readFileAsBase64(file);
      if (!bytesBase64 || !window.desktop?.stageAttachmentBytes) continue;
      const item = await window.desktop.stageAttachmentBytes({
        name: file.name || `paste-${Date.now()}.png`,
        mimeType: file.type || 'application/octet-stream',
        bytesBase64,
      });
      if (item) {
        if (item.kind === 'image') {
          try { item.previewUrl = URL.createObjectURL(file); } catch {}
        }
        staged.push(item);
      }
    } catch {}
  }
  if (staged.length) {
    addStagedAttachments(draft, staged);
    showSaveStatus(`已添加 ${staged.length} 个附件`, { duration: 1600 });
  }
}

const composerMentions = window.createComposerMentions({
  el,
  getMentionCandidates: () => mentionCandidates,
  getMentionIndex: () => mentionIndex,
  clearMentionQuery: () => { mentionQuery = null; },
  onApplyMention: item => applyMention(item),
  getSlashCandidates: () => slashCandidates,
  getSlashIndex: () => slashIndex,
  clearSlashQuery: () => { slashQuery = null; },
  onApplySlashItem: item => applySlashItem(item),
});

function closeMentionPopover() {
  return composerMentions.closeMentionPopover();
}

function renderMentionPopover() {
  return composerMentions.renderMentionPopover();
}

function buildDuoAgentOptionLabel(agent) {
  const caps = [];
  if (agent.capabilities?.mcp) caps.push('MCP');
  if (agent.capabilities?.git) caps.push('Git');
  if (agent.capabilities?.resumeSession) caps.push('会话恢复');
  const statusText = agent.available !== false && agent.canExecute
    ? `就绪${caps.length ? ` · ${caps.join('/')}` : ''}`
    : `不可用：${describeAgentUnavailableReason(agent, agent.id)}`;
  return `${agent.name || agent.id} (${statusText})`;
}

function populateDuoSelectElement(selectEl, selectedValue, { includeEmptyOption = true, availableOnly = true } = {}) {
  if (!selectEl) return;
  const opts = [];
  if (includeEmptyOption) {
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = '请选择 Agent…';
    opts.push(empty);
  }
  const availableList = agents.filter(a => a.available !== false && a.canExecute);
  for (const a of (availableOnly ? availableList : agents)) {
    const opt = document.createElement('option');
    opt.value = a.id;
    opt.textContent = buildDuoAgentOptionLabel(a);
    opts.push(opt);
  }
  if (selectedValue && !opts.some(o => o.value === selectedValue)) {
    const missing = agents.find(a => a.id === selectedValue);
    const opt = document.createElement('option');
    opt.value = selectedValue;
    opt.textContent = missing
      ? buildDuoAgentOptionLabel(missing)
      : `${selectedValue} (未安装或不可用)`;
    opts.push(opt);
  }
  selectEl.replaceChildren(...opts);
  selectEl.value = selectedValue || '';
}

function createTomSelectForDuo(selectEl, onSelectChange) {
  if (!selectEl || typeof window.TomSelect !== 'function') return null;
  const instance = new window.TomSelect(selectEl, {
    plugins: ['dropdown_input'],
    dropdownParent: 'body',
    create: false,
    maxOptions: null,
    searchField: ['text', 'value'],
    allowEmptyOption: true,
    placeholder: '选择 Agent…',
    render: {
      option: data => {
        const div = document.createElement('div');
        div.className = 'duo-ts-option';
        div.textContent = data.text || data.value || '';
        return div;
      },
      item: data => {
        const div = document.createElement('div');
        div.className = 'duo-ts-item';
        div.textContent = data.text || data.value || '';
        return div;
      },
      no_results: () => {
        const div = document.createElement('div');
        div.className = 'no-results';
        div.textContent = '没有匹配的可用 Agent';
        return div;
      },
    },
    onChange: value => onSelectChange(String(value || '').trim()),
  });
  return instance;
}

function syncTomSelectOptions(picker, selectEl, selectedValue) {
  populateDuoSelectElement(selectEl, selectedValue, { includeEmptyOption: true, availableOnly: true });
  if (!picker || !selectEl) return;
  const entries = [...selectEl.options].map(o => ({ value: o.value, text: o.textContent }));
  picker.clearOptions();
  for (const item of entries) {
    if (item.value) picker.addOption(item);
  }
  picker.refreshOptions(false);
  picker.setValue(selectedValue || '', true);
}

function populateAgentModelSelectElement(selectEl, agent, selectedValue, { emptyLabel = '跟随 Agent 默认' } = {}) {
  if (!selectEl) return;
  const cleanVal = typeof selectedValue === 'string' ? selectedValue.trim() : '';
  const opts = [];
  const defaultHint = agent?.selectedModel || agent?.defaultModel || '';
  const emptyOpt = document.createElement('option');
  emptyOpt.value = '';
  emptyOpt.textContent = defaultHint ? `${emptyLabel}（${defaultHint}）` : emptyLabel;
  opts.push(emptyOpt);

  const seen = new Set();
  const avail = Array.isArray(agent?.availableModels) ? agent.availableModels : [];
  for (const m of avail) {
    const id = typeof m?.id === 'string' ? m.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = m.name && m.name !== id ? `${m.name} (${id})` : id;
    opts.push(opt);
  }
  if (cleanVal && !seen.has(cleanVal)) {
    const customOpt = document.createElement('option');
    customOpt.value = cleanVal;
    customOpt.textContent = `${cleanVal}（自定义）`;
    opts.push(customOpt);
  }
  selectEl.replaceChildren(...opts);
  selectEl.value = cleanVal;
}

function createTomSelectForModel(selectEl, onSelectChange, { placeholder = '跟随默认 / 搜索或输入模型…' } = {}) {
  if (!selectEl || typeof window.TomSelect !== 'function') return null;
  return new window.TomSelect(selectEl, {
    plugins: ['dropdown_input'],
    dropdownParent: 'body',
    create: input => {
      const clean = String(input || '').trim().slice(0, 120);
      return clean ? { value: clean, text: `${clean}（自定义）` } : false;
    },
    createOnBlur: false,
    maxOptions: null,
    searchField: ['text', 'value'],
    allowEmptyOption: true,
    placeholder,
    render: {
      option: data => {
        const div = document.createElement('div');
        div.className = 'duo-ts-option';
        div.textContent = data.text || data.value || '';
        return div;
      },
      item: data => {
        const div = document.createElement('div');
        div.className = 'duo-ts-item';
        div.textContent = data.text || data.value || '';
        return div;
      },
      option_create: data => {
        const div = document.createElement('div');
        div.className = 'create';
        div.textContent = `使用自定义模型：${data.input || ''}`;
        return div;
      },
      no_results: () => {
        const div = document.createElement('div');
        div.className = 'no-results';
        div.textContent = '可直接输入模型 ID 并回车使用';
        return div;
      },
    },
    onChange: value => onSelectChange(String(value || '').trim()),
  });
}

function syncModelTomSelect(picker, selectEl, agent, selectedValue, opts = {}) {
  populateAgentModelSelectElement(selectEl, agent, selectedValue, opts);
  if (!picker || !selectEl) return;
  const cleanVal = typeof selectedValue === 'string' ? selectedValue.trim() : '';
  const entries = [...selectEl.options].map(o => ({ value: o.value, text: o.textContent }));
  picker.clearOptions();
  for (const item of entries) {
    picker.addOption(item);
  }
  picker.refreshOptions(false);
  picker.setValue(cleanVal, true);
}

function ensureDuoTomSelects() {
  if (!duoLeadPicker && el('duo-lead-select')) {
    duoLeadPicker = createTomSelectForDuo(el('duo-lead-select'), val => {
      const prev = duoConfig.leadAgentId;
      duoConfig.leadAgentId = val;
      if (val !== prev) duoConfig.leadModel = '';
      duoConfig.presetId = '';
      saveDuoConfigLocal();
      renderExecutionModePill();
    });
  }
  if (!duoBuilderPicker && el('duo-builder-select')) {
    duoBuilderPicker = createTomSelectForDuo(el('duo-builder-select'), val => {
      const prev = duoConfig.builderAgentId;
      duoConfig.builderAgentId = val;
      if (val !== prev) duoConfig.builderModel = '';
      duoConfig.presetId = '';
      saveDuoConfigLocal();
      renderExecutionModePill();
    });
  }
  if (!duoLeadModelPicker && el('duo-lead-model-select')) {
    duoLeadModelPicker = createTomSelectForModel(el('duo-lead-model-select'), val => {
      duoConfig.leadModel = val;
      duoConfig.presetId = '';
      saveDuoConfigLocal();
      renderExecutionModePill();
    });
  }
  if (!duoBuilderModelPicker && el('duo-builder-model-select')) {
    duoBuilderModelPicker = createTomSelectForModel(el('duo-builder-model-select'), val => {
      duoConfig.builderModel = val;
      duoConfig.presetId = '';
      saveDuoConfigLocal();
      renderExecutionModePill();
    });
  }
}

const ORCHESTRATION_LEADING_RE = /^\/orchestration(?:\s+([\s\S]*))?$/i;
const ORCHESTRATION_EMPTY_GOAL_HINT = '请在 /orchestration 后输入明确的协作目标（例如需要完成的功能、模块分工或验收要求）。';
const ORCHESTRATION_NO_EXECUTORS_HINT = '当前没有可用的执行 Agent，无法启动 /orchestration 多智能体协作。请先在「设置 → 本地 Agent」启用可用执行器，或恢复团队成员。';

function parseOrchestrationDirective(rawText, orchestrationModeFlag = false) {
  const trimmed = String(rawText ?? '').trim();
  const match = trimmed.match(ORCHESTRATION_LEADING_RE);
  if (match) {
    const goalText = (match[1] || '').trim();
    return { isOrchestration: true, goalText, strippedSlash: true, emptyGoal: !goalText };
  }
  if (orchestrationModeFlag) {
    return { isOrchestration: true, goalText: trimmed, strippedSlash: false, emptyGoal: !trimmed };
  }
  return { isOrchestration: false, goalText: trimmed, strippedSlash: false, emptyGoal: false };
}

function isOrchestrationActiveForDraft(draft) {
  if (!draft) return false;
  if (draft.orchestrationMode) return true;
  const isFollowUp = usesFollowUpInput(draft);
  const txt = isFollowUp ? (draft.followUpText || '') : (draft.body || '');
  return parseOrchestrationDirective(txt, false).isOrchestration;
}

function isOrchestrationUnsentDraft(draft) {
  return Boolean(
    draft
    && !draft.messages?.length
    && !draft.runId
    && !draft.plan?.length
    && !draft.isReplying
    && (isOrchestrationActiveForDraft(draft) || Boolean(draft.orchestrationError))
  );
}

function ensureComposerErrorBanner() {
  let banner = el('composer-error-banner');
  if (banner) return banner;
  const composerBox = el('composer-box');
  if (!composerBox || !composerBox.parentElement) return null;
  banner = document.createElement('div');
  banner.id = 'composer-error-banner';
  banner.className = 'steer-status-bar feedback-bar error hidden';
  banner.setAttribute('role', 'alert');
  composerBox.parentElement.insertBefore(banner, composerBox);
  return banner;
}

function syncOrchestrationErrorBanner(draft) {
  const banner = ensureComposerErrorBanner();
  if (!banner) return;
  if (draft?.orchestrationError) {
    banner.textContent = draft.orchestrationError;
    banner.className = 'steer-status-bar feedback-bar error';
  } else {
    banner.textContent = '';
    banner.className = 'steer-status-bar feedback-bar error hidden';
  }
}

let lastDuoPanelSyncSig = '';

function syncDuoChipOnly(cfg, validation) {
  const chip = el('composer-duo-chip');
  const chipLabel = el('composer-duo-chip-label');
  const isDuo = isDuoModeValue(executionMode) && !isOrchestrationActiveForDraft(currentDraft());
  if (!chip || !chipLabel) return;
  chip.classList.toggle('hidden', !isDuo);
  chip.classList.toggle('is-invalid', isDuo && !validation.ok);
  if (!cfg.leadAgentId || !cfg.builderAgentId) {
    chipLabel.textContent = '双 Agent · 请配置主导者与施工方';
    chip.title = '点击配置双 Agent 协作角色、模型、预设与验收标准';
    return;
  }
  const leadName = validation.leadProfile?.name || cfg.leadAgentId;
  const builderName = validation.builderProfile?.name || cfg.builderAgentId;
  const effLeadModel = cfg.leadModel || validation.leadProfile?.selectedModel || '';
  const effBuilderModel = cfg.builderModel || validation.builderProfile?.selectedModel || '';
  const modelSuffix = cfg.leadModel || cfg.builderModel
    ? `（${cfg.leadModel || '默认'} / ${cfg.builderModel || '默认'}）`
    : '';
  chipLabel.textContent = validation.ok
    ? `双 Agent · ${leadName} 主导 → ${builderName} 施工${modelSuffix}`
    : `双 Agent · ${leadName} → ${builderName}（不可用）`;
  chip.title = `主导者：${leadName}${effLeadModel ? ` [${effLeadModel}]` : ''} | 施工方：${builderName}${effBuilderModel ? ` [${effBuilderModel}]` : ''}（点击修改）`;
}

function syncDuoPanelControls({ force = false } = {}) {
  const cfg = getEffectiveDuoConfig();
  const presets = getAllDuoPresets();
  const sig = JSON.stringify([
    cfg.leadAgentId, cfg.builderAgentId, cfg.leadModel, cfg.builderModel,
    cfg.presetId, cfg.maxRounds, cfg.acceptanceCriteria,
    agents.map(a => `${a.id}:${a.name}:${a.binary ? 1 : 0}:${a.nativeAcp ? 1 : 0}:${a.selectedModel || ''}:${(a.models || []).length}`),
    presets.map(p => `${p.id}:${p.name}:${p.builtin ? 1 : 0}`),
  ]);
  if (!force && sig === lastDuoPanelSyncSig && duoLeadPicker && duoBuilderPicker) {
    syncDuoChipOnly(cfg, validateDuoSelection());
    return;
  }
  lastDuoPanelSyncSig = sig;
  ensureDuoTomSelects();
  syncTomSelectOptions(duoLeadPicker, el('duo-lead-select'), cfg.leadAgentId);
  syncTomSelectOptions(duoBuilderPicker, el('duo-builder-select'), cfg.builderAgentId);

  const leadProfile = agents.find(a => a.id === cfg.leadAgentId) || null;
  const builderProfile = agents.find(a => a.id === cfg.builderAgentId) || null;
  syncModelTomSelect(duoLeadModelPicker, el('duo-lead-model-select'), leadProfile, cfg.leadModel);
  syncModelTomSelect(duoBuilderModelPicker, el('duo-builder-model-select'), builderProfile, cfg.builderModel);

  const leadProbeBtn = el('duo-lead-probe-btn');
  if (leadProbeBtn) {
    leadProbeBtn.disabled = !(leadProfile && leadProfile.nativeAcp && leadProfile.binary);
  }
  const builderProbeBtn = el('duo-builder-probe-btn');
  if (builderProbeBtn) {
    builderProbeBtn.disabled = !(builderProfile && builderProfile.nativeAcp && builderProfile.binary);
  }

  const presetSel = el('duo-preset-select');
  if (presetSel) {
    const pOpts = [];
    const customOpt = document.createElement('option');
    customOpt.value = '';
    customOpt.textContent = '自定义组合';
    pOpts.push(customOpt);
    for (const p of presets) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.builtin ? `${p.name}（内置）` : p.name;
      pOpts.push(opt);
    }
    presetSel.replaceChildren(...pOpts);
    presetSel.value = cfg.presetId && presets.some(p => p.id === cfg.presetId) ? cfg.presetId : '';
  }

  if (el('duo-max-rounds') && document.activeElement !== el('duo-max-rounds')) {
    el('duo-max-rounds').value = String(cfg.maxRounds);
  }
  if (el('duo-criteria') && document.activeElement !== el('duo-criteria')) {
    el('duo-criteria').value = cfg.acceptanceCriteria || '';
  }

  const validation = validateDuoSelection();
  const banner = el('duo-validation-banner');
  if (banner) {
    banner.classList.toggle('hidden', validation.ok);
    banner.textContent = validation.ok ? '' : validation.reason;
  }
  syncDuoChipOnly(cfg, validation);
}

function renderExecutionModePill(draft = currentDraft()) {
  const modeBtn = el('composer-settings-btn');
  const label = el('composer-mode-label');
  const hasOrch = isOrchestrationActiveForDraft(draft);
  const norm = isDuoModeValue(executionMode) ? 'duo' : (executionMode === 'auto' ? 'auto' : 'step');
  if (modeBtn && label) {
    modeBtn.classList.toggle('auto-mode', hasOrch || norm === 'auto' || norm === 'duo');
    label.textContent = hasOrch
      ? '本次：多智能体协作'
      : (norm === 'duo'
          ? '双 Agent 协作'
          : (norm === 'auto' ? '多 Agent 编排' : '单 Agent'));
    modeBtn.title = hasOrch
      ? '本次将通过 /orchestration 启动新多智能体协作任务（不修改默认工作模式偏好）'
      : '切换工作模式（单 Agent / 多 Agent 编排 / 双 Agent 协作）';
  }
  const seg = el('work-mode-segmented');
  if (seg) {
    for (const btn of seg.querySelectorAll('.wms-btn')) {
      const activeSeg = btn.dataset.mode === norm;
      btn.classList.toggle('active', activeSeg);
      btn.setAttribute('aria-checked', String(activeSeg));
    }
  }
  syncDuoPanelControls();
}
renderExecutionModePill();

if (el('work-mode-segmented')) {
  for (const btn of el('work-mode-segmented').querySelectorAll('.wms-btn')) {
    btn.onclick = e => {
      e.stopPropagation();
      const next = btn.dataset.mode || 'step';
      executionMode = next;
      localStorage.setItem('super-agent.executionMode', next);
      renderExecutionModePill();
      if (next === 'duo') {
        closeComposerSettingsPopover();
        openComposerPopover('duo-config-popover', 'composer-duo-chip');
      } else {
        closeComposerSettingsPopover();
      }
    };
  }
}

el('duo-swap-btn')?.addEventListener('click', () => {
  const cfg = getEffectiveDuoConfig();
  duoConfig.leadAgentId = cfg.builderAgentId;
  duoConfig.builderAgentId = cfg.leadAgentId;
  duoConfig.leadModel = cfg.builderModel || '';
  duoConfig.builderModel = cfg.leadModel || '';
  duoConfig.presetId = '';
  saveDuoConfigLocal();
  renderExecutionModePill();
});

async function probeDuoRoleAgent(role, btnEl) {
  const cfg = getEffectiveDuoConfig();
  const agentId = role === 'lead' ? cfg.leadAgentId : cfg.builderAgentId;
  const agent = agents.find(a => a.id === agentId);
  if (!agentId || !agent) {
    showSaveStatus('请先选择一个 Agent', { isError: true, duration: 1800 });
    return;
  }
  if (btnEl) btnEl.disabled = true;
  showSaveStatus(`正在探测 ${agent.name || agentId} 可用模型…`, { duration: 2200 });
  try {
    await window.desktop.probe(agentId);
    await scan();
    showSaveStatus(`✓ 已更新 ${agent.name || agentId} 模型列表`, { duration: 1800 });
  } catch (err) {
    showSaveStatus(`探测失败：${err?.message || '请检查认证与 CLI'}`, { isError: true, duration: 2400 });
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

el('duo-lead-probe-btn')?.addEventListener('click', e => {
  e.stopPropagation();
  void probeDuoRoleAgent('lead', el('duo-lead-probe-btn'));
});
el('duo-builder-probe-btn')?.addEventListener('click', e => {
  e.stopPropagation();
  void probeDuoRoleAgent('builder', el('duo-builder-probe-btn'));
});

el('duo-preset-select')?.addEventListener('change', e => {
  const presetId = String(e.target.value || '').trim();
  const preset = getAllDuoPresets().find(p => p.id === presetId);
  if (preset) {
    duoConfig = {
      leadAgentId: preset.leadAgentId,
      builderAgentId: preset.builderAgentId,
      leadModel: preset.leadModel || '',
      builderModel: preset.builderModel || '',
      maxRounds: preset.maxRounds || 4,
      acceptanceCriteria: preset.acceptanceCriteria || '',
      presetId: preset.id,
    };
  } else {
    duoConfig.presetId = '';
  }
  saveDuoConfigLocal();
  renderExecutionModePill();
});

el('duo-max-rounds')?.addEventListener('input', e => {
  const n = Math.min(12, Math.max(1, Number(e.target.value || 4) || 4));
  duoConfig.maxRounds = n;
  saveDuoConfigLocal();
});

el('duo-criteria')?.addEventListener('input', e => {
  duoConfig.acceptanceCriteria = e.target.value || '';
  saveDuoConfigLocal();
});

el('duo-save-preset-btn')?.addEventListener('click', () => {
  const row = el('duo-save-preset-row');
  if (!row) return;
  row.classList.remove('hidden');
  const nameInput = el('duo-save-preset-name');
  if (nameInput) {
    const cfg = getEffectiveDuoConfig();
    const lName = agents.find(a => a.id === cfg.leadAgentId)?.name || cfg.leadAgentId || '主导者';
    const bName = agents.find(a => a.id === cfg.builderAgentId)?.name || cfg.builderAgentId || '施工方';
    nameInput.value = `${bName} 施工 · ${lName} 主导`;
    nameInput.focus();
  }
});

el('duo-save-preset-cancel')?.addEventListener('click', () => {
  el('duo-save-preset-row')?.classList.add('hidden');
});

el('duo-save-preset-confirm')?.addEventListener('click', async () => {
  const name = String(el('duo-save-preset-name')?.value || '').trim();
  const cfg = getEffectiveDuoConfig();
  if (!name || !cfg.leadAgentId || !cfg.builderAgentId) return;
  const newPreset = {
    id: `preset-${crypto.randomUUID().slice(0, 8)}`,
    name: name.slice(0, 60),
    leadAgentId: cfg.leadAgentId,
    builderAgentId: cfg.builderAgentId,
    leadModel: cfg.leadModel || '',
    builderModel: cfg.builderModel || '',
    maxRounds: cfg.maxRounds,
    acceptanceCriteria: cfg.acceptanceCriteria,
  };
  const nextPresets = [...(Array.isArray(appSettings.duoPresets) ? appSettings.duoPresets : []), newPreset];
  duoConfig.presetId = newPreset.id;
  saveDuoConfigLocal();
  el('duo-save-preset-row')?.classList.add('hidden');
  await updateAppSettings({ duoPresets: nextPresets });
  await refreshDuoPresets();
});

el('duo-panel-done-btn')?.addEventListener('click', () => {
  closeComposerPopover('duo-config-popover', 'composer-duo-chip');
});

function applyMention(item) {
  const textarea = el('draft');
  const draft = currentDraft();
  if (!draft || !mentionQuery) return;
  const before = textarea.value.slice(0, mentionQuery.atPos);
  const after = textarea.value.slice(textarea.selectionStart);
  const inserted = item.label + ' ';
  textarea.value = before + inserted + after;
  const cursor = before.length + inserted.length;
  textarea.setSelectionRange(cursor, cursor);

  const isFollowUp = Boolean(draft.runId || draft.messages?.length);
  if (isFollowUp) {
    draft.followUpText = textarea.value;
    draft.followUpMentions = (draft.followUpMentions || []).filter(m => !(m.kind === item.kind && m.id === item.id));
    draft.followUpMentions.push({
      kind: item.kind,
      id: item.id,
      path: item.path || null,
      label: item.label,
      start: mentionQuery.atPos,
      end: mentionQuery.atPos + item.label.length,
    });
  } else {
    draft.body = textarea.value;
    draft.mentions = (draft.mentions || []).filter(m => !(m.kind === item.kind && m.id === item.id));
    draft.mentions.push({
      kind: item.kind,
      id: item.id,
      path: item.path || null,
      label: item.label,
      start: mentionQuery.atPos,
      end: mentionQuery.atPos + item.label.length,
    });
    delete draft.plan;
    delete draft.runId;
  }
  delete draft.error;
  delete draft.orchestrationError;
  bumpDraftVersion(draft.id);
  closeMentionPopover();
  autoResizeTextarea();
  persistDrafts();
  displayDrafts();
  textarea.focus();
}

function renderMentionChips(draft) {
  const wrap = el('mention-chips');
  if (!draft) { wrap.replaceChildren(); return; }
  const isFollowUp = Boolean(draft.runId || draft.messages?.length);
  const text = isFollowUp ? (draft.followUpText || '') : (draft.body || '');
  const listKey = isFollowUp ? 'followUpMentions' : 'mentions';
  const list = (draft[listKey] || []).filter(m => text.includes(m.label));
  // Also recognize directly typed @Role names in the current draft
  if (text.includes('@')) {
    for (const r of roles) {
      const label = `@${r.name}`;
      if (text.includes(label) && !list.some(m => m.kind === 'role' && m.id === r.id)) {
        list.push({ kind: 'role', id: r.id, label });
      }
    }
  }
  draft[listKey] = list;
  wrap.replaceChildren(...list.map(m => {
    const chip = document.createElement('span');
    chip.className = 'mention-chip' + (m.kind === 'file' ? ' file-chip' : '');
    chip.textContent = m.label;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = '×';
    rm.title = m.kind === 'file' ? '移除文件引用' : '移除指派';
    rm.onclick = () => {
      draft[listKey] = draft[listKey].filter(x => x !== m);
      const nextText = text.replaceAll(m.label, '').replace(/\s{2,}/g, ' ').trimStart();
      if (isFollowUp) draft.followUpText = nextText;
      else draft.body = nextText;
      bumpDraftVersion(draft.id);
      el('draft').value = nextText;
      autoResizeTextarea();
      persistDrafts({ showHint: true });
      renderMentionChips(draft);
    };
    chip.append(rm);
    return chip;
  }));
}

el('composer-at-btn').onclick = () => {
  closeAllComposerPopovers();
  void ensureWorkspaceFilesLoaded();
  const ta = el('draft');
  if (ta.readOnly) return;
  const pos = ta.selectionStart ?? ta.value.length;
  const prefix = pos > 0 && !/\s/.test(ta.value[pos - 1]) ? ' @' : '@';
  ta.value = ta.value.slice(0, pos) + prefix + ta.value.slice(pos);
  const nextPos = pos + prefix.length;
  ta.setSelectionRange(nextPos, nextPos);
  ta.focus();
  ta.dispatchEvent(new Event('input'));
};

if (el('composer-attach-btn')) {
  el('composer-attach-btn').onclick = async () => {
    closeAllComposerPopovers();
    const draft = currentDraft();
    if (!draft || !window.desktop?.pickAttachments) return;
    try {
      const items = await window.desktop.pickAttachments();
      if (Array.isArray(items) && items.length) {
        addStagedAttachments(draft, items);
        displayDrafts({ skipAnimation: true });
        showSaveStatus(`已添加 ${items.length} 个附件`, { duration: 1600 });
      }
    } catch {}
  };
}

if (el('composer-box')) {
  const box = el('composer-box');
  let dragDepth = 0;
  box.addEventListener('dragenter', e => {
    if (!e.dataTransfer?.types?.includes?.('Files')) return;
    dragDepth += 1;
    box.classList.add('is-dragover');
  });
  box.addEventListener('dragover', e => {
    if (!e.dataTransfer?.types?.includes?.('Files')) return;
    e.preventDefault();
    box.classList.add('is-dragover');
  });
  box.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) box.classList.remove('is-dragover');
  });
  box.addEventListener('drop', e => {
    dragDepth = 0;
    box.classList.remove('is-dragover');
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      void handleLocalFilesForComposer(e.dataTransfer.files);
    }
  });
}

el('draft').addEventListener('paste', e => {
  const items = [...(e.clipboardData?.items || [])];
  const imageFiles = items
    .filter(it => it.kind === 'file' && String(it.type || '').startsWith('image/'))
    .map(it => it.getAsFile())
    .filter(Boolean);
  if (!imageFiles.length) return;
  const hasPlainText = Boolean(e.clipboardData?.getData?.('text/plain'));
  if (!hasPlainText) e.preventDefault();
  void handleLocalFilesForComposer(imageFiles);
});

if (el('composer-stop-btn')) {
  el('composer-stop-btn').addEventListener('click', () => {
    el('btn-stop-turn')?.click();
  });
}

for (const chip of document.querySelectorAll('.starter-chip')) {
  chip.onclick = () => {
    const draft = currentDraft();
    if (!draft) return;
    el('draft').value = chip.dataset.prompt;
    el('draft').dispatchEvent(new Event('input'));
    el('draft').focus();
  };
}

function autoResizeTextarea() {
  const ta = el('draft');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 180) + 'px';
}

// ===== Slash Commands, /goal, /orchestration & Skills Popover =====
let slashQuery = null;
let slashCandidates = [];
let slashIndex = 0;

function getActiveCatalogGroup() {
  return (lastCatalog?.groups || []).find(g => g.sourceKey === selectedSourceKey) || (lastCatalog?.groups || [])[0] || null;
}

function getSlashPool() {
  const pool = [
    { kind: 'builtin', id: 'orchestration', label: '/orchestration', sub: '多智能体协作 · 拆分职责、并行执行与依赖审查' },
    { kind: 'builtin', id: 'goal', label: '/goal', sub: '持续自治目标 · 拆解并推进直到达成' },
    { kind: 'builtin', id: 'compact', label: '/compact', sub: '压缩较早历史消息为精炼摘要，释放上下文窗口' },
    { kind: 'builtin', id: 'status', label: '/status', sub: '向私人 Agent 询问当前手下团队与任务进度' },
    { kind: 'builtin', id: 'clear', label: '/clear', sub: '开启全新对话' },
  ];
  const activeGroup = getActiveCatalogGroup();
  const seen = new Set(pool.map(p => p.id));
  for (const cmd of activeGroup?.availableCommands || []) {
    if (!cmd?.name || seen.has(cmd.name)) continue;
    seen.add(cmd.name);
    pool.push({
      kind: 'acp',
      id: cmd.name,
      label: `/${cmd.name}`,
      sub: `ACP 原生${cmd.description ? ` · ${cmd.description}` : ''}`,
    });
  }
  for (const sk of installedSkills || []) {
    if (!sk?.id || seen.has(sk.id)) continue;
    seen.add(sk.id);
    pool.push({
      kind: 'skill',
      id: sk.id,
      name: sk.name,
      label: `/${sk.id}`,
      sub: `Skill (${sk.source === 'project' ? '项目' : sk.source === 'plugin' ? `插件·${sk.pluginName || sk.pluginId || '扩展'}` : '本机'}) · ${sk.description || ''}`,
    });
  }
  for (const cmd of enabledPluginCommands || []) {
    if (!cmd?.entryPoints?.includes('slash') || !cmd.slash) continue;
    pool.push({
      kind: 'plugin_command',
      id: cmd.slash,
      pluginId: cmd.pluginId,
      pluginName: cmd.pluginName,
      commandId: cmd.commandId,
      title: cmd.title,
      label: `/${cmd.slash}`,
      sub: `插件「${cmd.pluginName}」· ${cmd.title}`,
    });
  }
  return pool;
}

function closeSlashPopover() {
  return composerMentions.closeSlashPopover();
}

function renderSlashPopover() {
  return composerMentions.renderSlashPopover();
}

function renderDirectiveChips(draft) {
  const wrap = el('directive-chips');
  if (!wrap) return;
  if (!draft) { wrap.replaceChildren(); return; }
  const chips = [];
  if (draft.orchestrationMode) {
    const chip = document.createElement('span');
    chip.className = 'mention-chip goal-chip';
    chip.dataset.directive = 'orchestration';
    chip.textContent = '/orchestration 多智能体协作';
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = '×';
    rm.title = '取消 /orchestration 模式';
    rm.onclick = () => {
      draft.orchestrationMode = false;
      delete draft.orchestrationError;
      bumpDraftVersion(draft.id);
      persistDrafts();
      renderDirectiveChips(draft);
      renderExecutionModePill(draft);
      displayDrafts({ skipAnimation: true });
    };
    chip.append(rm);
    chips.push(chip);
  }
  if (draft.goalMode) {
    const chip = document.createElement('span');
    chip.className = 'mention-chip goal-chip';
    chip.textContent = '⚡ /goal 持续目标';
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = '×';
    rm.title = '取消 /goal 模式';
    rm.onclick = () => {
      draft.goalMode = false;
      bumpDraftVersion(draft.id);
      persistDrafts();
      renderDirectiveChips(draft);
    };
    chip.append(rm);
    chips.push(chip);
  }
  if (draft.acpCommand) {
    const chip = document.createElement('span');
    chip.className = 'mention-chip acp-cmd-chip';
    chip.textContent = `/${draft.acpCommand}`;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = '×';
    rm.onclick = () => {
      draft.acpCommand = null;
      bumpDraftVersion(draft.id);
      persistDrafts();
      renderDirectiveChips(draft);
    };
    chip.append(rm);
    chips.push(chip);
  }
  for (const sk of draft.attachedSkills || []) {
    const chip = document.createElement('span');
    chip.className = 'mention-chip skill-chip';
    chip.textContent = `✦ Skill: ${sk.name || sk.id}`;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = '×';
    rm.title = '移除技能';
    rm.onclick = () => {
      draft.attachedSkills = (draft.attachedSkills || []).filter(x => x.id !== sk.id);
      bumpDraftVersion(draft.id);
      persistDrafts();
      renderDirectiveChips(draft);
    };
    chip.append(rm);
    chips.push(chip);
  }
  wrap.replaceChildren(...chips);
}

function applySlashItem(item) {
  const ta = el('draft');
  const draft = currentDraft();
  if (!draft) return;

  // Remove the typed `/query` prefix from textarea
  if (slashQuery) {
    const before = ta.value.slice(0, slashQuery.slashPos);
    const after = ta.value.slice(ta.selectionStart);
    ta.value = (before + after).replace(/^\s+/, '');
  }
  closeSlashPopover();

  const isFollowUp = Boolean(draft.runId || draft.messages?.length);
  const syncInput = val => {
    ta.value = val;
    if (isFollowUp) draft.followUpText = val;
    else draft.body = val;
    bumpDraftVersion(draft.id);
  };

  if (item.kind === 'builtin' && item.id === 'clear') {
    newDraft();
    return;
  }
  if (item.kind === 'builtin' && item.id === 'compact') {
    const customNote = ta.value.trim();
    syncInput('');
    autoResizeTextarea();
    persistDrafts();
    displayDrafts({ skipAnimation: true });
    void triggerCompactConversation(customNote);
    return;
  }
  if (item.kind === 'builtin' && item.id === 'status') {
    syncInput('请帮我汇总一下当前手下 Agent 团队状态和任务进展。');
    autoResizeTextarea();
    persistDrafts();
    displayDrafts();
    el('assign').click();
    return;
  }
  if (item.kind === 'plugin_command') {
    const argsText = ta.value.trim();
    syncInput('');
    autoResizeTextarea();
    persistDrafts();
    displayDrafts({ skipAnimation: true });
    void runPluginCommand({
      pluginId: item.pluginId,
      commandId: item.commandId,
      entryPoint: 'slash',
      conversationId: draft.id,
      args: argsText,
      sourceTriggerEl: el('draft'),
    });
    return;
  }
  if (item.kind === 'builtin' && item.id === 'orchestration') {
    draft.orchestrationMode = true;
    draft.goalMode = false;
    draft.acpCommand = null;
    delete draft.orchestrationError;
    syncInput(ta.value);
  } else if (item.kind === 'builtin' && item.id === 'goal') {
    draft.goalMode = true;
    draft.orchestrationMode = false;
    delete draft.orchestrationError;
    syncInput(ta.value);
  } else if (item.kind === 'skill') {
    draft.attachedSkills = (draft.attachedSkills || []).filter(s => s.id !== item.id);
    draft.attachedSkills.push({ id: item.id, name: item.name || item.id });
    syncInput(ta.value);
  } else if (item.kind === 'acp') {
    draft.acpCommand = item.id;
    syncInput(ta.value);
  }

  autoResizeTextarea();
  persistDrafts();
  renderDirectiveChips(draft);
  displayDrafts();
  ta.focus();
}

if (el('composer-slash-btn')) {
  el('composer-slash-btn').onclick = () => {
    closeAllComposerPopovers();
    const ta = el('draft');
    if (ta.readOnly) return;
    if (!el('slash-popover').classList.contains('hidden')) {
      closeSlashPopover();
      return;
    }
    slashQuery = { slashPos: ta.selectionStart ?? 0, term: '' };
    slashCandidates = getSlashPool();
    slashIndex = 0;
    renderSlashPopover();
    ta.focus();
  };
}

el('draft').addEventListener('keydown', e => {
  if (isImeComposing(e)) return;
  if (el('slash-popover') && !el('slash-popover').classList.contains('hidden')) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      slashIndex = (slashIndex + 1) % slashCandidates.length;
      renderSlashPopover();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      slashIndex = (slashIndex - 1 + slashCandidates.length) % slashCandidates.length;
      renderSlashPopover();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      applySlashItem(slashCandidates[slashIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSlashPopover();
    }
    return;
  }
  if (!el('mention-popover').classList.contains('hidden')) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      mentionIndex = (mentionIndex + 1) % mentionCandidates.length;
      renderMentionPopover();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      mentionIndex = (mentionIndex - 1 + mentionCandidates.length) % mentionCandidates.length;
      renderMentionPopover();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      applyMention(mentionCandidates[mentionIndex]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMentionPopover();
    }
    return;
  }
  if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    const ta = el('draft');
    const draft = currentDraft();
    const history = draft ? (sentHistoryByConv.get(draft.id) || []) : [];
    if (draft && history.length > 0 && ta) {
      const selStart = ta.selectionStart ?? 0;
      const selEnd = ta.selectionEnd ?? 0;
      const onFirstLine = selStart === selEnd && !ta.value.slice(0, selStart).includes('\n');
      const onLastLine = selStart === selEnd && !ta.value.slice(selEnd).includes('\n');
      const state = draftHistoryIndexByConv.get(draft.id) || { index: -1, unsent: '' };

      if (e.key === 'ArrowUp' && onFirstLine) {
        if (state.index === -1 && ta.value.trim() && selStart > 0) {
          // Allow normal cursor jump to start on non-empty single-line input if not yet navigating
          return;
        }
        e.preventDefault();
        const nextIdx = Math.min(history.length - 1, state.index + 1);
        const nextState = {
          index: nextIdx,
          unsent: state.index === -1 ? ta.value : state.unsent,
        };
        draftHistoryIndexByConv.set(draft.id, nextState);
        ta.value = history[history.length - 1 - nextIdx] || '';
        const isFollowUp = usesFollowUpInput(draft);
        if (isFollowUp) draft.followUpText = ta.value;
        else draft.body = ta.value;
        autoResizeTextarea();
        renderMentionChips(draft);
        return;
      }
      if (e.key === 'ArrowDown' && onLastLine && state.index >= 0) {
        e.preventDefault();
        const nextIdx = state.index - 1;
        if (nextIdx < 0) {
          ta.value = state.unsent || '';
          draftHistoryIndexByConv.delete(draft.id);
        } else {
          draftHistoryIndexByConv.set(draft.id, { ...state, index: nextIdx });
          ta.value = history[history.length - 1 - nextIdx] || '';
        }
        const isFollowUp = usesFollowUpInput(draft);
        if (isFollowUp) draft.followUpText = ta.value;
        else draft.body = ta.value;
        autoResizeTextarea();
        renderMentionChips(draft);
        return;
      }
    }
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    if (!el('assign').disabled) void submitComposerPrimaryAction();
  }
});

// ===== Right Panel Run Details (Worktrees, Artifacts, Usage, Events) =====
const runInspector = window.createRunInspector({
  el,
  desktop: window.desktop,
  refreshActiveRun: () => refreshActiveRun(),
  renderUnifiedDiff: (title, diffText) => renderUnifiedDiff(title, diffText),
});

function renderInspectorRunDetails(runDetail) {
  return runInspector.renderInspectorRunDetails(runDetail);
}

function renderEventLog() {
  return runInspector.renderEventLog({ eventCursor, eventStream });
}

async function submitApprovalDecision(ap, decision, buttons = [], rowNode = null) {
  for (const b of buttons) if (b) b.disabled = true;
  if (rowNode) {
    rowNode.classList.add('is-resolving');
    if (rowNode._errorEl) {
      rowNode._errorEl.textContent = '';
      rowNode._errorEl.classList.add('hidden');
    }
  }
  try {
    const res = await window.desktop.resolveApproval(ap.id, decision, ap.actionDigest);
    if (pinnedComposerApprovalTarget?.approvalId === ap.id) {
      pinnedComposerApprovalTarget = null;
    }
    if (ap.isDirect && ap.conversationId) {
      const prev = pendingDirectApprovalsByConv.get(ap.conversationId) || [];
      const next = prev.filter(item => item.id !== ap.id);
      if (next.length) pendingDirectApprovalsByConv.set(ap.conversationId, next);
      else pendingDirectApprovalsByConv.delete(ap.conversationId);
    }
    if (res?.expired) {
      const cur = currentDraft();
      if (cur) renderComposerApprovalBar(cur, getDisplayedRunTasks(cur), getDisplayedRunId(cur));
      showSaveStatus('审批已随任务结束关闭', { duration: 1800 });
      await refreshActiveRun();
      return;
    }
    const runKey = ap.runId || activeRunDetail?.runId || currentDraft()?.runId || '';
    if (runKey) {
      let byId = resolvedApprovalsByRun.get(runKey);
      if (!byId) {
        byId = new Map();
        resolvedApprovalsByRun.set(runKey, byId);
      }
      byId.set(ap.id, {
        ...ap,
        decision,
        resolvedAt: Date.now(),
      });
    }
    if (rowNode) {
      applyResolvedStateToApprovalRow(rowNode, decision);
    }
    const cur = currentDraft();
    if (cur) {
      renderComposerApprovalBar(cur, getDisplayedRunTasks(cur), getDisplayedRunId(cur));
    }
    await refreshActiveRun();
    await refreshProjectChanges();
  } catch (err) {
    const rawMsg = String(err?.message || '未知错误');
    if (/已过期|expired|already resolved|not found/i.test(rawMsg)) {
      if (ap.isDirect && ap.conversationId) {
        const prev = pendingDirectApprovalsByConv.get(ap.conversationId) || [];
        const next = prev.filter(item => item.id !== ap.id);
        if (next.length) pendingDirectApprovalsByConv.set(ap.conversationId, next);
        else pendingDirectApprovalsByConv.delete(ap.conversationId);
      }
      const cur = currentDraft();
      if (cur) renderComposerApprovalBar(cur, getDisplayedRunTasks(cur), getDisplayedRunId(cur));
      showSaveStatus('该审批已随任务结束自动关闭', { duration: 2000 });
      await refreshActiveRun();
      return;
    }
    const d = currentDraft();
    const msg = `审批处理失败：${rawMsg}`;
    if (rowNode) {
      rowNode.classList.remove('is-resolving');
      for (const b of buttons) if (b) b.disabled = false;
      if (rowNode._errorEl) {
        rowNode._errorEl.textContent = msg;
        rowNode._errorEl.classList.remove('hidden');
      }
    } else if (d) {
      d.error = msg;
      displayDrafts({ skipAnimation: true });
    }
  }
}

function renderApprovals(runDetail) {
  const pending = (runDetail?.approvals || []).filter(a => a.decision === 'pending' && a.kind !== 'acp_permission');
  const dedicatedVisible = Boolean(el('exec-approval-rows') && !el('exec-approval-rows').classList.contains('hidden'));
  el('approvals-section').classList.toggle('hidden', pending.length === 0 || dedicatedVisible);
  const sig = pending.map(a => `${a.id}:${a.decision}:${a.actionDigest}`).join('|');
  if (sig === lastApprovalsSig) return;
  lastApprovalsSig = sig;
  el('approvals-list').replaceChildren(...pending.map(ap => {
    const card = document.createElement('div');
    card.className = 'approval-card';
    const h = document.createElement('h3');
    h.textContent = ap.title;
    const p = document.createElement('p');
    p.textContent = ap.description;
    const digest = document.createElement('div');
    digest.className = 'approval-digest';
    digest.textContent = `actionDigest: ${ap.actionDigest.slice(0, 24)}… · 过期时间: ${new Date(ap.expiresAt).toLocaleTimeString()}`;

    const actions = document.createElement('div');
    actions.className = 'btn-row';
    const approveBtn = document.createElement('button');
    approveBtn.type = 'button';
    approveBtn.className = 'btn-primary small';
    approveBtn.textContent = '批准并执行';
    const rejectBtn = document.createElement('button');
    rejectBtn.type = 'button';
    rejectBtn.className = 'btn-danger-ghost small';
    rejectBtn.textContent = '拒绝操作';

    approveBtn.onclick = () => void submitApprovalDecision(ap, 'approved', [approveBtn, rejectBtn]);
    rejectBtn.onclick = () => void submitApprovalDecision(ap, 'rejected', [approveBtn, rejectBtn]);

    actions.append(approveBtn, rejectBtn);
    card.append(h, p, digest, actions);
    return card;
  }));
}

// ===== Concurrent Agent Roster & Per-Agent Execution Process =====
const LIVE_TASK_PAUSE_STATE_MAX = 200;
const liveTaskPauseStateByRunTask = new Map();
const liveTaskQuotaWaitByRunTask = new Map();
const liveQuotaWaitByConv = new Map();
let quotaCountdownTimer = null;

function sanitizeQuotaWaitUi(raw) {
  if (typeof window.SuperAgentSidebar?.sanitizeQuotaWait === 'function') {
    return window.SuperAgentSidebar.sanitizeQuotaWait(raw);
  }
  return null;
}

function getEffectiveTaskQuotaWait(task) {
  if (!task || task.state !== 'RUNNING') return null;
  const liveKey = (task.runId && task.taskId) ? makeRunTaskKey(task.runId, task.taskId) : '';
  if (liveKey && liveTaskQuotaWaitByRunTask.has(liveKey)) {
    return sanitizeQuotaWaitUi(liveTaskQuotaWaitByRunTask.get(liveKey));
  }
  return sanitizeQuotaWaitUi(task.quotaWait);
}

function getEffectiveMainQuotaWait(draft) {
  if (!draft || isViewingHistoricalRun(draft)) return null;
  if (liveQuotaWaitByConv.has(draft.id)) {
    return sanitizeQuotaWaitUi(liveQuotaWaitByConv.get(draft.id));
  }
  const liveTurn = liveTurnByConv.get(draft.id);
  if (liveTurn?.quotaWait) {
    return sanitizeQuotaWaitUi(liveTurn.quotaWait);
  }
  return sanitizeQuotaWaitUi(draft.quotaWait);
}

function refreshQuotaCountdownNodes() {
  const buildPres = window.SuperAgentSidebar?.buildQuotaWaitPresentation;
  if (typeof buildPres !== 'function') return { activeCount: 0, hasSubFiveMin: false };
  const nowMs = Date.now();
  const nodes = document.querySelectorAll('[data-quota-countdown="1"]');
  let activeCount = 0;
  let hasSubFiveMin = false;
  for (const node of nodes) {
    if (!node || !node.isConnected) continue;
    const status = node.dataset.quotaStatus || '';
    if (!status) continue;
    if (node.closest('.hidden')) continue;
    activeCount += 1;
    const resetAt = node.dataset.quotaResetAt || null;
    const pres = buildPres({ provider: 'codex', resetAt, status }, nowMs);
    if (!pres) continue;
    const prefix = node.dataset.quotaPrefix || '';
    const nextText = prefix ? `${prefix}${pres.detailText}` : pres.detailText;
    if (node.textContent !== nextText) {
      node.textContent = nextText;
    }
    if (status === 'waiting' && resetAt) {
      const targetMs = Date.parse(resetAt);
      if (Number.isFinite(targetMs) && targetMs - nowMs <= 5 * 60_000 && targetMs - nowMs > -60_000) {
        hasSubFiveMin = true;
      }
    }
  }
  return { activeCount, hasSubFiveMin };
}

function scheduleQuotaCountdownTick() {
  if (quotaCountdownTimer) {
    clearTimeout(quotaCountdownTimer);
    quotaCountdownTimer = null;
  }
  const { activeCount, hasSubFiveMin } = refreshQuotaCountdownNodes();
  if (activeCount <= 0) return;
  const delayMs = hasSubFiveMin ? 1000 : 15_000;
  quotaCountdownTimer = setTimeout(() => {
    quotaCountdownTimer = null;
    scheduleQuotaCountdownTick();
  }, delayMs);
}

document.addEventListener('orca:quota-countdown-sync', () => scheduleQuotaCountdownTick());
window.addEventListener('focus', () => scheduleQuotaCountdownTick());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) scheduleQuotaCountdownTick();
});

function getEffectiveTaskPauseState(task) {
  if (!task || task.state !== 'RUNNING') return 'none';
  const liveKey = (task.runId && task.taskId) ? makeRunTaskKey(task.runId, task.taskId) : '';
  const liveRec = liveKey ? liveTaskPauseStateByRunTask.get(liveKey) : null;
  if (liveRec?.state === 'resume_waiting_slot') return 'resume_waiting_slot';
  if (task.pauseState === 'paused' || liveRec?.state === 'paused') return 'paused';
  if (getEffectiveTaskQuotaWait(task)) return 'none';
  if (task.attemptState === 'PAUSED') return 'paused';
  if (task.pauseState === 'pause_requested' || liveRec?.state === 'pause_requested') return 'pause_requested';
  if (typeof window.SuperAgentSidebar?.resolveTaskPauseState === 'function') {
    return window.SuperAgentSidebar.resolveTaskPauseState(task);
  }
  return 'none';
}

function syncLivePauseStatesIntoTasks(tasks, fallbackRunId = '') {
  if (!Array.isArray(tasks)) return tasks;
  for (const t of tasks) {
    if (!t || !t.taskId) continue;
    const rid = t.runId || fallbackRunId || '';
    const key = rid ? makeRunTaskKey(rid, t.taskId) : '';
    const liveRec = key ? liveTaskPauseStateByRunTask.get(key) : null;
    const serverQw = sanitizeQuotaWaitUi(t.quotaWait);
    if (t.state !== 'RUNNING') {
      if (key) {
        liveTaskPauseStateByRunTask.delete(key);
        liveTaskQuotaWaitByRunTask.delete(key);
      }
      t.pauseState = 'none';
      t.quotaWait = null;
      continue;
    }
    if (serverQw) {
      t.quotaWait = serverQw;
      if (key) {
        liveTaskQuotaWaitByRunTask.set(key, { ...serverQw, attemptId: t.attemptId || null, updatedAt: Date.now() });
        evictBoundedMap(liveTaskQuotaWaitByRunTask, LIVE_TASK_PAUSE_STATE_MAX);
      }
    } else if (key && liveTaskQuotaWaitByRunTask.has(key)) {
      const liveQw = liveTaskQuotaWaitByRunTask.get(key);
      if (t.attemptState !== 'PAUSED' && liveQw?.status !== 'resuming') {
        liveTaskQuotaWaitByRunTask.delete(key);
        t.quotaWait = null;
      } else {
        t.quotaWait = sanitizeQuotaWaitUi(liveQw);
      }
    } else {
      t.quotaWait = null;
    }

    if (t.attemptState === 'PAUSED' && !t.quotaWait) {
      if (liveRec?.state === 'resume_waiting_slot') {
        t.pauseState = 'resume_waiting_slot';
      } else {
        t.pauseState = 'paused';
        if (liveRec?.pausedAt) t.pausedAt = liveRec.pausedAt;
      }
    } else if (liveRec?.state === 'pause_requested') {
      t.pauseState = 'pause_requested';
    } else {
      if (key && liveRec && (liveRec.state === 'paused' || liveRec.state === 'resume_waiting_slot')) {
        liveTaskPauseStateByRunTask.delete(key);
      }
      t.pauseState = 'none';
    }
  }
  return tasks;
}

function applyLiveTaskQuotaWaitState(runId, taskId, nextQuotaWait, { attemptId = null } = {}) {
  if (!taskId) return null;
  const owner = drafts.find(d =>
    (runId && (d.runId === runId || (Array.isArray(d.plan) && d.plan.some(t => t && t.runId === runId))))
    || (Array.isArray(d.plan) && d.plan.some(t => t && t.taskId === taskId)),
  ) || null;
  const effectiveRunId = runId || owner?.plan?.find(t => t && t.taskId === taskId)?.runId || owner?.runId || '';
  const key = effectiveRunId ? makeRunTaskKey(effectiveRunId, taskId) : '';
  const cleanQw = sanitizeQuotaWaitUi(nextQuotaWait);

  if (key) {
    if (!cleanQw) {
      liveTaskQuotaWaitByRunTask.delete(key);
    } else {
      liveTaskQuotaWaitByRunTask.delete(key);
      liveTaskQuotaWaitByRunTask.set(key, {
        ...cleanQw,
        attemptId: attemptId || null,
        updatedAt: Date.now(),
      });
      evictBoundedMap(liveTaskQuotaWaitByRunTask, LIVE_TASK_PAUSE_STATE_MAX);
    }
  }

  const patchTaskList = list => {
    if (!Array.isArray(list)) return;
    const t = list.find(item => item && item.taskId === taskId);
    if (!t) return;
    if (t.state !== 'RUNNING' || !cleanQw) {
      t.quotaWait = null;
      return;
    }
    t.quotaWait = cleanQw;
    if (attemptId && !t.attemptId) t.attemptId = attemptId;
    if (cleanQw.status === 'waiting' || cleanQw.status === 'waiting_slot') {
      t.pauseState = 'none';
    }
  };

  if (inspectedRunOverride?.runId === effectiveRunId) patchTaskList(inspectedRunOverride.tasks);
  if (activeRunDetail?.runId === effectiveRunId) patchTaskList(activeRunDetail.tasks);
  if (owner?.plan) patchTaskList(owner.plan);
  scheduleQuotaCountdownTick();
  return owner;
}

function applyLiveTaskPauseState(runId, taskId, nextState, { pausedAt = null } = {}) {
  if (!taskId) return null;
  const owner = drafts.find(d =>
    (runId && (d.runId === runId || (Array.isArray(d.plan) && d.plan.some(t => t && t.runId === runId))))
    || (Array.isArray(d.plan) && d.plan.some(t => t && t.taskId === taskId)),
  ) || null;
  const effectiveRunId = runId || owner?.plan?.find(t => t && t.taskId === taskId)?.runId || owner?.runId || '';
  const key = effectiveRunId ? makeRunTaskKey(effectiveRunId, taskId) : '';

  if (key) {
    if (!nextState || nextState === 'none') {
      liveTaskPauseStateByRunTask.delete(key);
    } else {
      liveTaskPauseStateByRunTask.delete(key);
      liveTaskPauseStateByRunTask.set(key, {
        state: nextState,
        pausedAt: pausedAt || (nextState === 'paused' ? new Date().toISOString() : null),
        updatedAt: Date.now(),
      });
      evictBoundedMap(liveTaskPauseStateByRunTask, LIVE_TASK_PAUSE_STATE_MAX);
    }
  }

  const patchTaskList = list => {
    if (!Array.isArray(list)) return;
    const t = list.find(item => item && item.taskId === taskId);
    if (!t) return;
    if (t.state !== 'RUNNING') {
      t.pauseState = 'none';
      return;
    }
    t.pauseState = nextState || 'none';
    if (nextState === 'paused') {
      t.attemptState = 'PAUSED';
      if (pausedAt) t.pausedAt = pausedAt;
    } else if (nextState === 'none' && t.attemptState === 'PAUSED') {
      t.attemptState = 'RUNNING';
      delete t.pausedAt;
    }
  };

  if (inspectedRunOverride?.runId === effectiveRunId) patchTaskList(inspectedRunOverride.tasks);
  if (activeRunDetail?.runId === effectiveRunId) patchTaskList(activeRunDetail.tasks);
  if (owner?.plan) patchTaskList(owner.plan);
  return owner;
}

function taskDotInfo(stateOrTask) {
  const isObj = stateOrTask && typeof stateOrTask === 'object';
  const state = isObj ? stateOrTask.state : stateOrTask;
  if (isObj && state === 'RUNNING') {
    const ps = getEffectiveTaskPauseState(stateOrTask);
    if (ps === 'paused') return { cls: 'waiting', active: false };
    if (ps === 'resume_waiting_slot') return { cls: 'queued', active: false };
    if (ps === 'pause_requested') return { cls: 'running pulse', active: true };
    const qw = getEffectiveTaskQuotaWait(stateOrTask);
    if (qw) {
      const pres = window.SuperAgentSidebar?.buildQuotaWaitPresentation?.(qw);
      if (pres) return { cls: pres.dotCls, active: Boolean(pres.activeAnimation) };
      return { cls: 'waiting', active: false };
    }
  }
  if (state === 'RUNNING' || state === 'CANCEL_REQUESTED' || state === 'WAITING_AGENT') {
    return { cls: 'running pulse', active: true };
  }
  if (state === 'SUCCEEDED') return { cls: 'succeeded', active: false };
  if (state === 'WAITING_APPROVAL' || state === 'WAITING_USER_INPUT') return { cls: 'waiting', active: false };
  if (state === 'FAILED' || state === 'INTERRUPTED') return { cls: 'failed', active: false };
  return { cls: '', active: false };
}

function parseTimestampMs(ts) {
  if (!ts) return null;
  const normalized = typeof ts === 'string' && !ts.includes('T') ? ts.replace(' ', 'T') + 'Z' : ts;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function formatElapsed(startedAt, endedAt) {
  const startMs = parseTimestampMs(startedAt);
  if (!startMs) return '';
  const endMs = endedAt ? (parseTimestampMs(endedAt) || Date.now()) : Date.now();
  const sec = Math.max(0, (endMs - startMs) / 1000);
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < 60) return `${Math.floor(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

const TASK_CONSOLE_BOTTOM_EPSILON = 8;
const TASK_CONSOLE_SCROLL_STATE_MAX = 120;
const PIPELINE_DISCLOSURE_OPEN_MAX = 200;
const LIVE_STREAM_RUN_TASK_MAX = 80;
const TASK_UI_STATE_TTL_MS = 30 * 60 * 1000;
const pipelineDisclosureTouchedAt = new Map();

function makeTaskDomKey(convId, runId, taskId) {
  return `${convId || ''}::${runId || ''}::${taskId || ''}`;
}

function makeRunTaskKey(runId, taskId) {
  return `${runId || ''}::${taskId || ''}`;
}

function evictBoundedMap(map, maxSize, protectedToken = '') {
  if (map.size <= maxSize) return;
  for (const key of map.keys()) {
    if (map.size <= maxSize) break;
    if (protectedToken && String(key).includes(protectedToken)) continue;
    map.delete(key);
    if (map === pipelineDisclosureOpen) pipelineDisclosureTouchedAt.delete(key);
  }
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
    if (map === pipelineDisclosureOpen) pipelineDisclosureTouchedAt.delete(oldest);
  }
}

function setPipelineDisclosureOpen(key, nextOpen) {
  if (!key) return;
  pipelineDisclosureOpen.delete(key);
  pipelineDisclosureOpen.set(key, Boolean(nextOpen));
  pipelineDisclosureTouchedAt.set(key, Date.now());
  const curConvToken = active ? `::${active}::` : '';
  evictBoundedMap(pipelineDisclosureOpen, PIPELINE_DISCLOSURE_OPEN_MAX, curConvToken);
}

function setRunTaskLiveStream(rtKey, text) {
  if (!rtKey) return;
  liveStreamByRunTask.delete(rtKey);
  liveStreamByRunTask.set(rtKey, text);
  const curRunId = getDisplayedRunId(currentDraft());
  const protectedToken = curRunId ? `${curRunId}::` : '';
  evictBoundedMap(liveStreamByRunTask, LIVE_STREAM_RUN_TASK_MAX, protectedToken);
}

function extractConvIdFromUiKey(key) {
  const parts = String(key || '').split('::');
  // Keys follow `<prefix>::<convId>::<runId>::<taskId>` or `slot-ans::<convId>::<questionId>`
  return parts.length >= 3 && parts[1] ? parts[1] : '';
}

function prunePipelineUiCaches({ now = Date.now() } = {}) {
  const knownConvIds = new Set((drafts || []).map(d => d?.id).filter(Boolean));
  const curConvId = active || '';
  const curConvToken = curConvId ? `::${curConvId}::` : '';

  for (const [key, state] of [...taskConsoleScrollState.entries()]) {
    const convId = extractConvIdFromUiKey(key);
    const missingConv = Boolean(convId && knownConvIds.size > 0 && !knownConvIds.has(convId));
    const expired = Boolean(
      convId !== curConvId
      && state?.touchedAt
      && (now - state.touchedAt) > TASK_UI_STATE_TTL_MS,
    );
    if (missingConv || expired) {
      taskConsoleScrollState.delete(key);
    }
  }
  evictBoundedMap(taskConsoleScrollState, TASK_CONSOLE_SCROLL_STATE_MAX, curConvToken);

  for (const key of [...pipelineDisclosureOpen.keys()]) {
    const convId = extractConvIdFromUiKey(key);
    const missingConv = Boolean(convId && knownConvIds.size > 0 && !knownConvIds.has(convId));
    const touchedAt = pipelineDisclosureTouchedAt.get(key) || 0;
    const expired = Boolean(
      convId !== curConvId
      && touchedAt > 0
      && (now - touchedAt) > TASK_UI_STATE_TTL_MS,
    );
    if (missingConv || expired) {
      pipelineDisclosureOpen.delete(key);
      pipelineDisclosureTouchedAt.delete(key);
    }
  }
  evictBoundedMap(pipelineDisclosureOpen, PIPELINE_DISCLOSURE_OPEN_MAX, curConvToken);

  const curRunId = getDisplayedRunId(currentDraft());
  evictBoundedMap(liveStreamByRunTask, LIVE_STREAM_RUN_TASK_MAX, curRunId ? `${curRunId}::` : '');
}

function getConsoleScrollState(stateKey) {
  let state = taskConsoleScrollState.get(stateKey);
  const now = Date.now();
  if (!state) {
    state = {
      followBottom: true,
      savedScrollTop: 0,
      unreadCount: 0,
      programmaticScroll: false,
      lastTextLen: 0,
      touchedAt: now,
    };
  } else {
    state.touchedAt = now;
    taskConsoleScrollState.delete(stateKey);
  }
  taskConsoleScrollState.set(stateKey, state);
  const curConvToken = active ? `::${active}::` : '';
  evictBoundedMap(taskConsoleScrollState, TASK_CONSOLE_SCROLL_STATE_MAX, curConvToken);
  return state;
}

function isConsoleNearBottom(pre) {
  if (!pre) return true;
  const maxScroll = Math.max(0, pre.scrollHeight - pre.clientHeight);
  return maxScroll <= 1 || (maxScroll - pre.scrollTop) <= TASK_CONSOLE_BOTTOM_EPSILON;
}

function bindTaskConsoleScrollControls(pre, jumpBtn, getStateKey) {
  if (!pre || pre._u1ScrollBound) return;
  pre._u1ScrollBound = true;
  pre.addEventListener('scroll', () => {
    if (!pre.isConnected || pre.clientHeight <= 0) return;
    const stateKey = getStateKey();
    if (!stateKey) return;
    const state = getConsoleScrollState(stateKey);
    if (state.programmaticScroll) return;
    const atBottom = isConsoleNearBottom(pre);
    state.savedScrollTop = pre.scrollTop;
    if (atBottom) {
      state.followBottom = true;
      state.unreadCount = 0;
      if (jumpBtn) jumpBtn.classList.add('hidden');
    } else {
      state.followBottom = false;
      if (jumpBtn) {
        syncJumpLatestButton(jumpBtn, state.unreadCount);
        jumpBtn.classList.remove('hidden');
      }
    }
  });
  if (jumpBtn && !jumpBtn._u1JumpBound) {
    jumpBtn._u1JumpBound = true;
    jumpBtn.addEventListener('click', e => {
      e.stopPropagation();
      const stateKey = getStateKey();
      if (!stateKey) return;
      const state = getConsoleScrollState(stateKey);
      state.followBottom = true;
      state.unreadCount = 0;
      state.programmaticScroll = true;
      pre.scrollTop = Math.max(0, pre.scrollHeight - pre.clientHeight);
      state.savedScrollTop = pre.scrollTop;
      state.programmaticScroll = false;
      jumpBtn.classList.add('hidden');
      if (document.activeElement === jumpBtn) {
        try { pre.focus({ preventScroll: true }); } catch {}
      }
    });
  }
}

function syncJumpLatestButton(jumpBtn, unreadCount) {
  if (!jumpBtn) return;
  const label = jumpBtn.querySelector('.jump-latest-label');
  const nextLabel = unreadCount > 0 ? '有新输出 · 回到最新' : '回到最新';
  if (label) {
    if (label.textContent !== nextLabel) label.textContent = nextLabel;
  } else if (jumpBtn.textContent !== nextLabel) {
    jumpBtn.textContent = nextLabel;
  }
  jumpBtn.classList.toggle('has-unread', unreadCount > 0);
}

function updateTaskConsoleOutput(pre, jumpBtn, copyBtn, stateKey, nextText, { isPlaceholder = false, isStreamingDelta = false } = {}) {
  if (!pre || !stateKey) return;
  const state = getConsoleScrollState(stateKey);
  const prevText = pre.textContent || '';
  const sameText = prevText === nextText && pre.classList.contains('is-placeholder') === Boolean(isPlaceholder);
  if (copyBtn) {
    copyBtn.classList.toggle('hidden', isPlaceholder || !String(nextText || '').trim());
  }

  // Never read scrollTop=0 or overwrite savedScrollTop/followBottom while detached or hidden (clientHeight <= 0).
  const isMountedVisible = Boolean(pre.isConnected && pre.clientHeight > 0);
  if (!isMountedVisible) {
    if (!sameText) {
      const grew = nextText.length > state.lastTextLen;
      pre.textContent = nextText;
      pre.classList.toggle('is-placeholder', Boolean(isPlaceholder));
      pre.classList.toggle('empty', Boolean(isPlaceholder));
      if (!state.followBottom && !isPlaceholder && (isStreamingDelta || grew)) {
        state.unreadCount += 1;
      }
      state.lastTextLen = nextText.length;
    }
    return;
  }

  if (sameText) {
    if (!state.followBottom && jumpBtn) {
      const maxScroll = Math.max(0, pre.scrollHeight - pre.clientHeight);
      if (maxScroll > TASK_CONSOLE_BOTTOM_EPSILON && (maxScroll - pre.scrollTop) > TASK_CONSOLE_BOTTOM_EPSILON) {
        syncJumpLatestButton(jumpBtn, state.unreadCount);
        jumpBtn.classList.remove('hidden');
      } else {
        state.followBottom = true;
        state.unreadCount = 0;
        jumpBtn.classList.add('hidden');
      }
    }
    return;
  }

  const prevScrollTop = pre.scrollTop;
  const maxScrollBefore = Math.max(0, pre.scrollHeight - pre.clientHeight);
  if (maxScrollBefore > TASK_CONSOLE_BOTTOM_EPSILON) {
    if ((maxScrollBefore - prevScrollTop) > TASK_CONSOLE_BOTTOM_EPSILON) {
      state.followBottom = false;
      state.savedScrollTop = prevScrollTop;
    } else {
      state.followBottom = true;
    }
  }

  pre.textContent = nextText;
  pre.classList.toggle('is-placeholder', Boolean(isPlaceholder));
  pre.classList.toggle('empty', Boolean(isPlaceholder));

  const maxScrollAfter = Math.max(0, pre.scrollHeight - pre.clientHeight);
  const grew = nextText.length > prevText.length;

  if (state.followBottom) {
    state.programmaticScroll = true;
    pre.scrollTop = maxScrollAfter;
    state.savedScrollTop = pre.scrollTop;
    state.unreadCount = 0;
    state.programmaticScroll = false;
    if (jumpBtn) jumpBtn.classList.add('hidden');
  } else {
    state.programmaticScroll = true;
    const pinnedTop = Math.min(prevScrollTop, maxScrollAfter);
    pre.scrollTop = pinnedTop;
    state.savedScrollTop = pre.scrollTop;
    state.programmaticScroll = false;
    if (!isPlaceholder && (isStreamingDelta || grew)) {
      state.unreadCount += 1;
    }
    if (jumpBtn) {
      if (maxScrollAfter > TASK_CONSOLE_BOTTOM_EPSILON && (maxScrollAfter - pre.scrollTop) > TASK_CONSOLE_BOTTOM_EPSILON) {
        syncJumpLatestButton(jumpBtn, state.unreadCount);
        jumpBtn.classList.remove('hidden');
      } else {
        state.followBottom = true;
        state.unreadCount = 0;
        jumpBtn.classList.add('hidden');
      }
    }
  }
  state.lastTextLen = nextText.length;
}

function syncConsoleScrollAfterMount(pre, jumpBtn, stateKey) {
  if (!pre || !stateKey || !pre.isConnected || pre.clientHeight <= 0) return;
  const state = getConsoleScrollState(stateKey);
  const maxScroll = Math.max(0, pre.scrollHeight - pre.clientHeight);
  state.programmaticScroll = true;
  if (state.followBottom) {
    pre.scrollTop = maxScroll;
    state.savedScrollTop = pre.scrollTop;
    if (jumpBtn) jumpBtn.classList.add('hidden');
  } else {
    pre.scrollTop = Math.min(state.savedScrollTop, maxScroll);
    state.savedScrollTop = pre.scrollTop;
    if (jumpBtn) {
      if (maxScroll > TASK_CONSOLE_BOTTOM_EPSILON && (maxScroll - pre.scrollTop) > TASK_CONSOLE_BOTTOM_EPSILON) {
        syncJumpLatestButton(jumpBtn, state.unreadCount);
        jumpBtn.classList.remove('hidden');
      } else {
        state.followBottom = true;
        state.unreadCount = 0;
        jumpBtn.classList.add('hidden');
      }
    }
  }
  state.programmaticScroll = false;
}

function deriveRunMergeState(allTasks = [], runId = '', runDetail = null, draft = null) {
  const targetRunId = String(runId || runDetail?.runId || draft?.runId || '').trim();
  const tasks = Array.isArray(allTasks) ? allTasks : [];
  const sameRunTasks = targetRunId
    ? tasks.filter(t => t && (!t.runId || t.runId === targetRunId))
    : tasks;
  const scopedDetail = (runDetail && (!targetRunId || !runDetail.runId || runDetail.runId === targetRunId))
    ? runDetail
    : null;
  const workspaces = Array.isArray(scopedDetail?.workspaces)
    ? scopedDetail.workspaces.filter(w => w && (!targetRunId || !w.runId || w.runId === targetRunId))
    : [];
  const artifacts = Array.isArray(scopedDetail?.artifacts)
    ? scopedDetail.artifacts.filter(a => a && (!targetRunId || !a.runId || a.runId === targetRunId))
    : [];
  const candidateDelivery = scopedDetail?.delivery
    || (draft?.delivery && targetRunId && draft.delivery.runId === targetRunId ? draft.delivery : null);
  const sameRunDelivery = (candidateDelivery && (!targetRunId || !candidateDelivery.runId || candidateDelivery.runId === targetRunId))
    ? candidateDelivery
    : null;

  // Strict same-run real merge evidence ONLY (never infer from COMPLETED, approval alone, plain commitSha, or another run):
  const hasMergedWorkspace = workspaces.some(w => w.status === 'MERGED');
  const hasSucceededMergeTask = sameRunTasks.some(t => (
    t.kind === 'merge'
    && t.state === 'SUCCEEDED'
    && t.acceptanceState === 'passed'
  ));
  const hasMergeDelivery = Boolean(
    sameRunDelivery
    && typeof sameRunDelivery.commitSha === 'string' && sameRunDelivery.commitSha.trim()
    && typeof sameRunDelivery.mergeApprovalId === 'string' && sameRunDelivery.mergeApprovalId.trim(),
  );
  const hasMerged = hasMergedWorkspace || hasSucceededMergeTask || hasMergeDelivery;

  const hasWriteOrMergeTask = sameRunTasks.some(t => (
    t.kind === 'merge'
    || t.kind === 'repair'
    || t.mode === 'workspace-write'
  ));
  const hasWorkspaceBranch = workspaces.some(w => Boolean(w.branch));
  const hasDiffArtifact = artifacts.some(a => a.kind === 'git_diff' || a.kind === 'integration_diff');
  const hasMergeTarget = hasMerged || hasWriteOrMergeTask || hasWorkspaceBranch || hasDiffArtifact;

  const completedExec = sameRunTasks.filter(t => t.state === 'SUCCEEDED' && ['execute', 'repair'].includes(t.kind)).length;
  const hasMergeableBranch = !hasMerged && hasMergeTarget && (
    scopedDetail && Array.isArray(scopedDetail.workspaces)
      ? workspaces.some(w => (w.taskId && w.branch && w.status === 'COMPLETED') || w.status === 'INTEGRATED')
      : (completedExec > 0)
  );

  return {
    targetRunId,
    hasMerged,
    hasMergedWorkspace,
    hasSucceededMergeTask,
    hasMergeDelivery,
    hasMergeTarget,
    hasMergeableBranch,
  };
}

const TRAILING_VERIFIED_QUOTA_ERROR_RE =
  /(?:^|(?<=[\s。！？.!?;；）)\]]))(?:you(?:'|’)?ve\s+hit\s+your\s+usage\s+limit|usage\s+limit\s+(?:exceeded|reached)|codex\s+usage\s+limit(?:\s+(?:exceeded|reached))?)(?:[.!:]\s*(?:(?:upgrade\s+to\s+[A-Za-z0-9 _+-]{1,48}(?:\s*\(https?:\/\/[^)\s]{1,160}\))?(?:,\s*visit\s+https?:\/\/[^\s,]{1,160}(?:\s+to\s+[A-Za-z0-9 _-]{1,48})?)?(?:\s+or\s+)?|(?:please\s+)?)?(?:try\s+again|resets?|available(?:\s+again)?|wait\s+until)\s+(?:at|on|after|until|in)\s+[A-Za-z0-9:,/+_\s-]{1,64}(?:\.\d{1,3}(?:Z|[+-]\d{2}:?\d{2})?)?|upgrade\s+to\s+[A-Za-z0-9 _+-]{1,48}(?:\s*\(https?:\/\/[^)\s]{1,160}\))?(?:,\s*visit\s+https?:\/\/[^\s,]{1,160}(?:\s+to\s+[A-Za-z0-9 _-]{1,48})?)?))?[.!]?$/i;

function stripVerifiedTrailingQuotaErrorForDisplay(raw) {
  if (typeof raw !== 'string' || !raw) return { text: '', stripped: false };
  const normRight = raw.replace(/\r\n/g, '\n').replace(/[ \t\r\n]+$/, '');
  const m = normRight.match(TRAILING_VERIFIED_QUOTA_ERROR_RE);
  if (!m || typeof m.index !== 'number') return { text: raw, stripped: false };
  const before = normRight.slice(0, m.index);
  const trimmedH = before.replace(/[ \t]+$/, '');
  if (trimmedH) {
    const lastChar = trimmedH[trimmedH.length - 1];
    if (/['"`“‘”’「『《〈:：(\[A-Za-z0-9]/.test(lastChar)) {
      return { text: raw, stripped: false };
    }
    if (!/[\r\n。！？.!?;；）)\]]/.test(lastChar)) {
      return { text: raw, stripped: false };
    }
  }
  return {
    text: before.replace(/(?:\n[ \t]*)+$/, '').replace(/[ \t]+$/, ''),
    stripped: true,
  };
}

function getTaskLiveText(item) {
  if (!item) return '';
  const runScoped = item.runId
    ? liveStreamByRunTask.get(makeRunTaskKey(item.runId, item.taskId))
    : null;
  const displayedRunId = getDisplayedRunId(currentDraft());
  const fallback = (!item.runId || !displayedRunId || item.runId === displayedRunId)
    ? liveStreamByTask.get(item.taskId)
    : null;
  const streamed = runScoped ?? fallback ?? '';
  if (['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(item.state)) {
    const raw = streamed || item.activity || '';
    return item.quotaWait ? stripVerifiedTrailingQuotaErrorForDisplay(raw).text : raw;
  }
  return item.result || streamed || item.activity || '';
}

function isTaskAnsweredWaitingSlot(item, runDetail = null, draft = null) {
  if (!item || item.state !== 'WAITING_USER_INPUT') return false;
  const questions = (runDetail?.runId === item.runId && Array.isArray(runDetail.questions))
    ? runDetail.questions
    : (Array.isArray(draft?.questions) ? draft.questions : []);
  const hasPending = Boolean(item.pendingQuestion)
    || questions.some(q => q && q.taskId === item.taskId && q.status === 'pending');
  if (hasPending) return false;
  if (item.answeredWaitingSlotQuestion) return true;
  if (questions.some(q => q && q.taskId === item.taskId && q.status === 'answered')) return true;
  const reason = String(item.waitingReason || '');
  return reason.includes('空位') || reason.includes('已答复');
}

function deriveTaskVisualStatus(item, allTasks = [], runDetail = null, draft = null) {
  if (!item) {
    return { key: 'unknown', label: '', tone: '', nodeKind: 'ready', cardTone: '', dotCls: '', active: false, note: '' };
  }
  const tasks = Array.isArray(allTasks) ? allTasks : [];
  const effectiveRunId = item.runId || runDetail?.runId || getDisplayedRunId(draft) || '';
  const mergeState = deriveRunMergeState(tasks, effectiveRunId, runDetail, draft);
  const workflowMode = runDetail?.workflowMode || draft?.workflowMode || null;
  const runStatus = (runDetail && (!effectiveRunId || !runDetail.runId || runDetail.runId === effectiveRunId))
    ? (runDetail.status || null)
    : (draft?.runId === effectiveRunId ? (draft?.runStatus || null) : null);

  if (item.state === 'RUNNING' || item.state === 'WAITING_AGENT') {
    const pauseState = getEffectiveTaskPauseState(item);
    if (pauseState === 'paused') {
      return {
        key: 'paused',
        label: '已暂停',
        tone: 'warn',
        nodeKind: 'waiting',
        cardTone: 'waiting',
        dotCls: 'waiting',
        active: false,
        note: '已在轮次边界暂停，可进入会话继续或补充要求',
      };
    }
    if (pauseState === 'resume_waiting_slot') {
      return {
        key: 'resume_waiting_slot',
        label: '等待空位继续',
        tone: 'info',
        nodeKind: 'queued',
        cardTone: 'queued',
        dotCls: 'queued',
        active: false,
        note: '已请求继续，等待并发空位后沿原会话继续',
      };
    }
    if (pauseState === 'pause_requested') {
      return {
        key: 'pause_requested',
        label: '已请求暂停',
        tone: 'warn',
        nodeKind: 'running',
        cardTone: 'running',
        dotCls: 'running pulse',
        active: true,
        note: '已请求暂停，当前轮次结束后生效',
      };
    }
    const quotaWait = getEffectiveTaskQuotaWait(item);
    if (quotaWait) {
      const pres = window.SuperAgentSidebar?.buildQuotaWaitPresentation?.(quotaWait);
      return {
        key: `quota_${quotaWait.status}`,
        label: pres?.shortBadge || '等待额度',
        tone: pres?.badgeTone || 'warn',
        nodeKind: quotaWait.status === 'waiting_slot' ? 'queued' : (quotaWait.status === 'resuming' ? 'running' : 'waiting'),
        cardTone: quotaWait.status === 'waiting_slot' ? 'queued' : (quotaWait.status === 'resuming' ? 'running' : 'waiting'),
        dotCls: pres?.dotCls || 'waiting',
        active: Boolean(pres?.activeAnimation),
        note: pres?.detailText || '等待 Codex 额度恢复',
        quotaWait,
      };
    }
    const label = item.kind === 'review' ? '审查中' : (item.state === 'WAITING_AGENT' ? '等待 Agent' : '执行中');
    return { key: 'running', label, tone: 'info', nodeKind: 'running', cardTone: 'running', dotCls: 'running pulse', active: true, note: '' };
  }
  if (item.state === 'CANCEL_REQUESTED') {
    return { key: 'cancelling', label: '确认停止中', tone: 'warn', nodeKind: 'waiting', cardTone: 'waiting', dotCls: 'waiting', active: true, note: '' };
  }
  if (item.state === 'WAITING_USER_INPUT') {
    if (isTaskAnsweredWaitingSlot(item, runDetail, draft)) {
      return {
        key: 'answered_waiting_slot',
        label: '已答复 · 等待空位',
        tone: 'info',
        nodeKind: 'queued',
        cardTone: 'queued',
        dotCls: 'queued',
        active: false,
        note: item.waitingReason || '已收到答复，等待并发空位后沿原会话继续',
      };
    }
    return {
      key: 'waiting_user_input',
      label: '待答复',
      tone: 'warn',
      nodeKind: 'waiting',
      cardTone: 'waiting',
      dotCls: 'waiting',
      active: false,
      note: item.waitingReason || '等待你的答复后继续执行',
    };
  }
  if (item.state === 'WAITING_APPROVAL') {
    return {
      key: 'waiting_approval',
      label: '待审批',
      tone: 'warn',
      nodeKind: 'waiting',
      cardTone: 'waiting',
      dotCls: 'waiting',
      active: false,
      note: item.waitingReason || '等待人工审批后继续',
    };
  }
  if (item.state === 'FAILED' || item.state === 'INTERRUPTED') {
    return {
      key: item.state === 'FAILED' ? 'failed' : 'interrupted',
      label: item.state === 'FAILED' ? '执行失败' : '中断待核查',
      tone: 'danger',
      nodeKind: 'failed',
      cardTone: 'failed',
      dotCls: 'failed',
      active: false,
      note: item.waitingReason || '',
    };
  }
  if (item.state === 'CANCELLED') {
    return { key: 'cancelled', label: '已取消', tone: '', nodeKind: 'blocked', cardTone: '', dotCls: '', active: false, note: item.waitingReason || '' };
  }

  if (item.kind === 'merge' && item.state === 'SUCCEEDED' && item.acceptanceState === 'passed') {
    return {
      key: 'merged',
      label: '已合并',
      tone: 'success',
      nodeKind: 'done',
      cardTone: 'done',
      dotCls: 'succeeded',
      active: false,
      note: '已完成本地合并',
    };
  }

  if (item.kind === 'review') {
    if (item.state === 'SUCCEEDED') {
      if (item.acceptanceState === 'failed') {
        return {
          key: 'review_failed',
          label: '审查未通过',
          tone: 'danger',
          nodeKind: 'failed',
          cardTone: 'failed',
          dotCls: 'failed',
          active: false,
          note: mergeState.hasMergeTarget ? '独立审查发现需修改项，未合并' : '独立审查发现需修改项',
        };
      }
      if (item.acceptanceState === 'passed') {
        if (mergeState.hasMerged) {
          return {
            key: 'review_passed_merged',
            label: '审查通过 · 已合并',
            tone: 'success',
            nodeKind: 'done',
            cardTone: 'done',
            dotCls: 'succeeded',
            active: false,
            note: '变更已合并到目标分支',
          };
        }
        if (!mergeState.hasMergeTarget) {
          return {
            key: 'review_passed',
            label: '审查通过',
            tone: 'success',
            nodeKind: 'done',
            cardTone: 'done',
            dotCls: 'succeeded',
            active: false,
            note: '独立审查已通过',
          };
        }
        return {
          key: 'review_passed_unmerged',
          label: '审查通过（未合并）',
          tone: 'success',
          nodeKind: 'done',
          cardTone: 'done',
          dotCls: 'succeeded',
          active: false,
          note: '独立审查已通过，尚未合并到主分支',
        };
      }
      return {
        key: 'review_pending',
        label: '待审查确认',
        tone: 'warn',
        nodeKind: 'waiting',
        cardTone: 'waiting',
        dotCls: 'waiting',
        active: false,
        note: '审查输出已就绪，待应用审查结论',
      };
    }
    return {
      key: 'awaiting_review',
      label: item.state === 'BLOCKED' ? '待审查（等待前置）' : '待审查',
      tone: 'warn',
      nodeKind: item.state === 'BLOCKED' ? 'blocked' : 'waiting',
      cardTone: 'waiting',
      dotCls: 'waiting',
      active: false,
      note: item.state === 'BLOCKED' && item.dependsOn?.length ? `等待前置任务完成后审查` : '',
    };
  }

  if (item.state === 'SUCCEEDED') {
    const isWriteTask = item.mode === 'workspace-write' || item.kind === 'repair';
    const relatedReviews = tasks.filter(t => t && t.kind === 'review' && (
      (item.planKey && Array.isArray(t.dependsOn) && t.dependsOn.includes(item.planKey))
      || (item.taskId && Array.isArray(t.reviewedTaskIds) && t.reviewedTaskIds.includes(item.taskId))
    ));
    const hasPendingReviewForTask = relatedReviews.some(r => (
      ['CREATED', 'BLOCKED', 'READY', 'RUNNING', 'WAITING_AGENT'].includes(r.state)
      || (r.state === 'SUCCEEDED' && r.acceptanceState === 'pending')
    ));
    const hasPassedReviewForTask = relatedReviews.some(r => r.state === 'SUCCEEDED' && r.acceptanceState === 'passed');
    const blocker = window.SuperAgentSidebar?.getOrchestrationCompletionBlocker
      ? window.SuperAgentSidebar.getOrchestrationCompletionBlocker(tasks, { workflowMode, runStatus })
      : null;
    const isUncoveredWrite = isWriteTask && !mergeState.hasMerged && runStatus !== 'COMPLETED'
      && !hasPassedReviewForTask
      && (hasPendingReviewForTask || blocker?.kind === 'uncovered_write');
    if (isUncoveredWrite) {
      return {
        key: 'exec_done_pending_review',
        label: '执行完成 · 待审查',
        tone: 'warn',
        nodeKind: 'done',
        cardTone: 'waiting',
        dotCls: 'waiting',
        active: false,
        note: hasPendingReviewForTask ? '执行已完成，等待独立审查结论' : '已产生代码变更，待发起独立审查',
      };
    }
    return {
      key: 'exec_done',
      label: '执行完成',
      tone: 'success',
      nodeKind: 'done',
      cardTone: 'done',
      dotCls: 'succeeded',
      active: false,
      note: '',
    };
  }

  if (item.state === 'BLOCKED') {
    return {
      key: 'blocked',
      label: '等待依赖',
      tone: '',
      nodeKind: 'blocked',
      cardTone: '',
      dotCls: '',
      active: false,
      note: item.dependsOn?.length ? `等待前置任务：${item.dependsOn.join(', ')}` : '',
    };
  }
  return {
    key: 'ready',
    label: STATE_LABELS[item.state] || item.state || '待执行',
    tone: STATE_TONE[item.state] || '',
    nodeKind: 'ready',
    cardTone: '',
    dotCls: '',
    active: false,
    note: '',
  };
}

function formatTaskDisplayName(item) {
  if (!item) return '';
  return item.roleName ? `@${item.roleName}` : (item.agent || item.agentId || item.planKey || item.id || '任务');
}

function matchesAgentFilter(task, filter) {
  if (filter === 'all') return true;
  const pauseState = getEffectiveTaskPauseState(task);
  const isPausedOrQueuedResume = pauseState === 'paused' || pauseState === 'resume_waiting_slot';
  if (filter === 'running') {
    return ['RUNNING', 'CANCEL_REQUESTED', 'WAITING_AGENT'].includes(task.state) && !isPausedOrQueuedResume;
  }
  if (filter === 'pending') {
    return ['CREATED', 'READY', 'BLOCKED', 'WAITING_APPROVAL', 'WAITING_USER_INPUT'].includes(task.state)
      || isPausedOrQueuedResume
      || (task.kind === 'review' && task.state === 'SUCCEEDED' && task.acceptanceState === 'pending');
  }
  if (filter === 'done') {
    if (task.state !== 'SUCCEEDED') return false;
    if (task.kind === 'review' && (task.acceptanceState === 'failed' || task.acceptanceState === 'pending')) return false;
    return true;
  }
  if (filter === 'failed') {
    return ['FAILED', 'INTERRUPTED', 'CANCELLED'].includes(task.state)
      || (task.kind === 'review' && task.state === 'SUCCEEDED' && task.acceptanceState === 'failed');
  }
  return true;
}

let pipelineCollapsed = false;
let pipelineUiRev = 0;
const pipelineDisclosureOpen = new Map();

function makePipelineSvg(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const add = (tag, attrs) => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.append(node);
  };
  if (kind === 'play') {
    add('polygon', { points: '5,3.5 13,8 5,12.5', fill: 'currentColor', stroke: 'none' });
  } else if (kind === 'stop') {
    add('rect', { x: '4', y: '4', width: '8', height: '8', rx: '1.5', fill: 'currentColor', stroke: 'none' });
  } else if (kind === 'merge') {
    add('circle', { cx: '4.5', cy: '4', r: '1.5' });
    add('circle', { cx: '4.5', cy: '12', r: '1.5' });
    add('circle', { cx: '11.5', cy: '8', r: '1.5' });
    add('path', { d: 'M4.5 5.5v5M10 8H7.5A3 3 0 0 1 4.5 5' });
  } else if (kind === 'check') {
    add('path', { d: 'M3.5 8.5l3 3 6-6.5' });
  } else if (kind === 'chevDown') {
    add('path', { d: 'M4.5 6.25L8 9.75l3.5-3.5' });
  } else if (kind === 'chevRight') {
    add('path', { d: 'M6.25 4.5L9.75 8l-3.5 3.5' });
  } else if (kind === 'branch') {
    add('path', { d: 'M5 3v10M5 6.5c3 0 6-.5 6-3.5M11 3v4.5A2.5 2.5 0 0 1 8.5 10H5' });
  } else if (kind === 'arrowLeft') {
    add('path', { d: 'M10 3.5L5.5 8 10 12.5M6 8h7' });
  } else if (kind === 'arrowRight') {
    add('path', { d: 'M6 3.5L10.5 8 6 12.5M3 8h7' });
  } else if (kind === 'arrowDown') {
    add('path', { d: 'M8 3.5v8.5M4.75 8.75L8 12l3.25-3.25' });
  } else if (kind === 'copy') {
    add('rect', { x: '5.5', y: '5.5', width: '7', height: '7', rx: '1.2' });
    add('path', { d: 'M10.5 5.5V4.2A1.2 1.2 0 0 0 9.3 3H4.2A1.2 1.2 0 0 0 3 4.2v5.1A1.2 1.2 0 0 0 4.2 10.5h1.3' });
  }
  return svg;
}

const PIPELINE_IGNORED_TASK_EVENTS = new Set([
  'message.delta',
  'usage.updated',
  'conversation.message',
  'run.updated',
  'plan.created',
  'task.created',
]);

function extractPipelineOneliner(rawText) {
  const text = String(rawText || '').trim().replace(/\s+/g, ' ');
  if (!text) return '';
  const listStart = text.search(/(?:^|[\s：:；;。，,])\d{1,2}(?:\s*[)）]|\.(?!\d))\s+/);
  if (listStart > 0) {
    const prefix = text.slice(0, listStart).replace(/[：:；;，,\s]+$/, '').trim();
    if (prefix.length >= 12) {
      return prefix.length > 240 ? `${prefix.slice(0, 237)}…` : prefix;
    }
  }
  const firstSentence = text.split(/[。\n]/)[0].trim() || text;
  return firstSentence.length > 140 ? `${firstSentence.slice(0, 137)}…` : firstSentence;
}

function parseStructuredSpecs(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { intro: '', items: [] };
  const markerRe = /(?:^|[\s：:；;。，,])(\d{1,2})(?:\s*[)）]|\.(?!\d))\s+/g;
  const matches = [];
  let m;
  while ((m = markerRe.exec(text)) !== null) {
    const numStart = m[0].search(/\d/);
    const idx = m.index + (numStart >= 0 ? numStart : 0);
    matches.push({ idx, end: m.index + m[0].length });
  }
  if (matches.length >= 2) {
    const intro = text.slice(0, matches[0].idx).replace(/[：:；;，,\s]+$/, '').trim();
    const items = matches.map((cur, i) => {
      const nextIdx = i + 1 < matches.length ? matches[i + 1].idx : text.length;
      return text.slice(cur.end, nextIdx).replace(/[；;。\s]+$/, '').trim();
    }).filter(Boolean);
    if (items.length >= 2) return { intro, items };
  }
  const lines = text.split(/\n+/).map(s => s.replace(/^[-*•]\s+/, '').trim()).filter(Boolean);
  if (lines.length >= 2) {
    return { intro: '', items: lines };
  }
  return { intro: '', items: [text] };
}

const PIPELINE_CODE_TOKEN_RE = /`([^`]+)`|((?:GET|POST|PUT|DELETE|PATCH)(?:\/(?:GET|POST|PUT|DELETE|PATCH))*\s+\/[a-zA-Z0-9_./:-]+)|((?<=^|[\s（(，,：:、])\/(?:api|v\d+)\/[a-zA-Z0-9_./:-]+)|((?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.*-]+)|((?<=^|[\s（(，,：:、])\.[a-zA-Z][a-zA-Z0-9_-]{1,20}\b)|(\b(?:package\.json|tsconfig\.json|next\.config(?:\.\w+)?)\b)|(\b(?:npm|pnpm|yarn|npx) (?:run )?[a-zA-Z0-9:_-]+\b)/g;

function appendInlineCodeText(parent, rawText) {
  const text = String(rawText || '');
  if (!text) return;
  let lastIdx = 0;
  PIPELINE_CODE_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = PIPELINE_CODE_TOKEN_RE.exec(text)) !== null) {
    const full = match[0];
    if (match.index > lastIdx) {
      parent.append(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const codeEl = document.createElement('code');
    codeEl.textContent = match[1] !== undefined ? match[1] : full;
    parent.append(codeEl);
    lastIdx = match.index + full.length;
  }
  if (lastIdx < text.length) {
    parent.append(document.createTextNode(text.slice(lastIdx)));
  }
}

function computePipelineStages(tasks = []) {
  if (!tasks.length) return [];
  const byKey = new Map();
  for (const t of tasks) {
    const k = t.planKey || t.id;
    if (k) byKey.set(k, t);
  }
  const depthByKey = new Map();
  const visiting = new Set();
  const getDepth = key => {
    if (depthByKey.has(key)) return depthByKey.get(key);
    if (visiting.has(key)) return 0;
    visiting.add(key);
    const t = byKey.get(key);
    let maxDep = -1;
    if (t && Array.isArray(t.dependsOn)) {
      for (const d of t.dependsOn) {
        if (byKey.has(d)) maxDep = Math.max(maxDep, getDepth(d));
      }
    }
    visiting.delete(key);
    const depth = maxDep + 1;
    depthByKey.set(key, depth);
    return depth;
  };
  const groups = new Map();
  for (const t of tasks) {
    const k = t.planKey || t.id;
    const d = k ? getDepth(k) : 0;
    if (!groups.has(d)) groups.set(d, []);
    groups.get(d).push(t);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([depth, items]) => ({ depth, tasks: items, isParallel: items.length > 1 }));
}

function syncAgentViewModeButtons() {
  const switcher = el('agent-view-mode');
  if (!switcher) return;
  for (const btn of switcher.querySelectorAll('button[data-mode]')) {
    const activeMode = btn.dataset.mode === agentViewMode;
    btn.classList.toggle('active', activeMode);
    btn.setAttribute('aria-checked', String(activeMode));
    btn.tabIndex = activeMode ? 0 : -1;
  }
}

function setAgentViewMode(mode, { focusButton = false, clearReturn = true, focusTaskId = null } = {}) {
  const nextMode = mode === 'grid' ? 'grid' : 'split';
  if (clearReturn) pipelineReturnToGrid = null;
  if (agentViewMode !== nextMode) {
    agentViewMode = nextMode;
    localStorage.setItem('super-agent.agentViewMode', agentViewMode);
    pipelineUiRev++;
  }
  syncAgentViewModeButtons();
  displayDrafts({ skipAnimation: true });
  if (focusButton) {
    const activeBtn = el('agent-view-mode')?.querySelector(`button[data-mode="${agentViewMode}"]`);
    if (activeBtn) {
      try { activeBtn.focus({ preventScroll: true }); } catch {}
    }
  } else if (nextMode === 'grid' && focusTaskId) {
    requestAnimationFrame(() => {
      const card = el('plan')?.querySelector(`.task-card[data-task-id="${CSS.escape(focusTaskId)}"]`);
      if (card && !card.closest('.hidden')) {
        card.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
        const focusEl = card.querySelector('.task-inspect-btn, button:not(.hidden), .task-output');
        if (focusEl) {
          try { focusEl.focus({ preventScroll: true }); } catch {}
        }
      }
    });
  }
}

function returnFromPipelineToGrid() {
  const targetTaskId = pipelineReturnToGrid?.taskId || selectedTaskId || null;
  pipelineReturnToGrid = null;
  setAgentViewMode('grid', { clearReturn: true, focusTaskId: targetTaskId });
}

function selectAgentTask(taskId, forceSplit = false, expandPanel = false, opts = {}) {
  const draft = currentDraft();
  const runId = getDisplayedRunId(draft);
  const fromGrid = Boolean(opts?.fromGrid);
  selectedTaskId = taskId;
  pipelineCollapsed = false;
  pipelineUiRev++;
  if (fromGrid && draft?.id && runId && taskId) {
    pipelineReturnToGrid = { convId: draft.id, runId, taskId };
  } else if (forceSplit) {
    pipelineReturnToGrid = null;
  }
  if (forceSplit && agentViewMode !== 'split') {
    agentViewMode = 'split';
    localStorage.setItem('super-agent.agentViewMode', 'split');
  }
  if (expandPanel && draft) {
    executionExpandedByConv.set(draft.id, true);
  }
  const displayedTasks = getDisplayedRunTasks(draft);
  if (taskId && displayedTasks.length) {
    const targetTask = displayedTasks.find(t => t.taskId === taskId);
    if (targetTask && !matchesAgentFilter(targetTask, agentFilter)) {
      agentFilter = 'all';
    }
  }
  if ((expandPanel || fromGrid) && !opts?.skipAutoScroll) {
    pendingPipelineScrollTaskId = taskId || null;
  }
  displayDrafts({ skipAnimation: true });
  if ((expandPanel || fromGrid) && !opts?.skipAutoScroll && taskId) {
    requestAnimationFrame(() => {
      const detailEl = el('agent-detail');
      if (detailEl && !detailEl.closest('.hidden')) {
        detailEl.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
        if (fromGrid) {
          const backBtn = detailEl.querySelector('.pipeline-return-grid-btn');
          if (backBtn) {
            try { backBtn.focus({ preventScroll: true }); } catch {}
          }
        }
      }
      pendingPipelineScrollTaskId = null;
    });
  }
}

const agentViewModeGroup = el('agent-view-mode');
if (agentViewModeGroup) {
  const modeButtons = [...agentViewModeGroup.querySelectorAll('button[data-mode]')];
  for (const btn of modeButtons) {
    btn.onclick = () => {
      setAgentViewMode(btn.dataset.mode, { focusButton: false, clearReturn: true });
    };
  }
  agentViewModeGroup.addEventListener('keydown', e => {
    const btns = [...agentViewModeGroup.querySelectorAll('button[data-mode]')];
    if (!btns.length) return;
    const curIdx = Math.max(0, btns.indexOf(document.activeElement));
    let nextIdx = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIdx = (curIdx + 1) % btns.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIdx = (curIdx - 1 + btns.length) % btns.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = btns.length - 1;
    } else if (e.key === ' ' || e.key === 'Enter') {
      if (document.activeElement && btns.includes(document.activeElement)) {
        e.preventDefault();
        setAgentViewMode(document.activeElement.dataset.mode, { focusButton: true, clearReturn: true });
      }
      return;
    }
    if (nextIdx >= 0) {
      e.preventDefault();
      setAgentViewMode(btns[nextIdx].dataset.mode, { focusButton: true, clearReturn: true });
    }
  });
  syncAgentViewModeButtons();
}

async function retryTaskAndRefresh(taskId, version, draft = null) {
  liveStreamByTask.delete(taskId);
  const runId = getDisplayedRunId(draft || currentDraft());
  if (runId) liveStreamByRunTask.delete(makeRunTaskKey(runId, taskId));
  const res = await window.desktop.retry(taskId, version);
  if (res?.dispatchError) {
    if (draft) draft.error = `任务已重置为待执行，但立即派发失败：${res.dispatchError}`;
    showSaveStatus(`派发失败：${res.dispatchError}`, { duration: 3000 });
  } else {
    if (draft) delete draft.error;
    if (res?.dispatched) showSaveStatus('已重新开始执行任务', { duration: 1800 });
  }
  await refreshActiveRun();
  return res;
}

async function handleEvaluateReviewClick(evalBtn, taskId, draft = null) {
  if (!evalBtn || !taskId) return;
  evalBtn.disabled = true;
  try {
    const res = await window.desktop.evaluateReview(taskId);
    if (res?.ambiguous) {
      if (draft) draft.error = res.reason || '审查结论不明确，未自动通过或返工；请查看审查详情后人工处理。';
      evalBtn.disabled = false;
    } else if (res?.repairLimitReached) {
      if (draft) draft.error = res.reason || '已达到最大返工轮次上限，请人工核查审查意见与工作区改动。';
    } else if (res?.budgetExhausted || res?.teamViolation) {
      if (draft) draft.error = res.reason || '无法自动创建返工任务，请人工核查处理。';
      evalBtn.disabled = false;
    } else if (res?.passed) {
      if (draft) draft.error = '';
    }
  } catch (err) {
    if (draft) draft.error = `评估失败：${err.message}`;
    evalBtn.disabled = false;
  }
  await refreshActiveRun();
  render();
}

async function handleRetryButtonClick(retryBtn, taskId, version, draft = null) {
  const prevLabel = retryBtn.textContent;
  retryBtn.disabled = true;
  retryBtn.textContent = '重试中…';
  try {
    await retryTaskAndRefresh(taskId, version, draft);
  } catch (err) {
    if (draft) draft.error = `重试失败：${err.message}`;
    retryBtn.disabled = false;
    retryBtn.textContent = prevLabel;
    await refreshActiveRun();
  }
}

function openSubtaskThread(item, { returnFocusEl = null, sourceMode = agentViewMode } = {}) {
  if (!item?.taskId || !agentThreadReader) return false;
  const draft = currentDraft();
  const runId = item.runId || getDisplayedRunId(draft) || '';
  if (!runId) return false;
  return agentThreadReader.open({
    convId: draft?.id || '',
    runId,
    taskId: item.taskId,
    returnFocusEl,
    sourceMode,
    timelineScrollEl: el('timeline-scroll'),
  });
}

function reconcileTaskActions(actions, item, draft, runDetail = null, { includeInspectBtn = false, isHistorical = false } = {}) {
  if (!actions) return actions;
  const effectiveRunDetail = (runDetail?.runId === item?.runId ? runDetail : null)
    || (activeRunDetail?.runId === item?.runId ? activeRunDetail : null);
  const diffArt = (effectiveRunDetail?.artifacts || []).find(a => a.taskId === item?.taskId && a.kind === 'git_diff' && a.content) || null;
  const specs = [];

  if (!isHistorical) {
    if (item?.taskId && item.state === 'READY' && item.kind !== 'merge') {
      specs.push({
        key: 'start',
        cls: 'btn-secondary small',
        label: '执行任务',
        handler: async btn => {
          const curItem = btn._u1Item;
          const curDraft = btn._u1Draft;
          if (!curItem?.taskId || isViewingHistoricalRun(curDraft)) return;
          btn.disabled = true;
          try { await window.desktop.dispatch(curItem.taskId, `${curItem.taskId}:v${curItem.version}`); }
          catch (err) { if (curDraft) curDraft.error = `派发失败：${err.message}`; }
          await refreshActiveRun();
        },
      });
    }

    if (item?.taskId && item.state === 'RUNNING') {
      const qw = getEffectiveTaskQuotaWait(item);
      specs.push({
        key: 'stop',
        cls: 'btn-danger-ghost small',
        label: qw ? '取消自动恢复（停止任务）' : '停止任务',
        handler: async btn => {
          const curItem = btn._u1Item;
          const curDraft = btn._u1Draft;
          if (!curItem?.taskId || isViewingHistoricalRun(curDraft)) return;
          const curQw = getEffectiveTaskQuotaWait(curItem);
          btn.disabled = true;
          try {
            if (curQw) {
              if (!curItem.runId || !curItem.attemptId) {
                if (curDraft) curDraft.error = '缺少有效的任务或执行轮次标识，已拦截取消操作。';
                return;
              }
              await window.desktop.cancel({
                conversationId: curDraft?.id || '',
                runId: curItem.runId,
                taskId: curItem.taskId,
                attemptId: curItem.attemptId,
                expectedVersion: curItem.version,
                requireQuotaWait: true,
              });
            } else {
              await window.desktop.cancel(curItem.taskId);
            }
          }
          catch (err) { if (curDraft) curDraft.error = `停止失败：${cleanIpcError(err)}`; }
          await refreshActiveRun();
        },
      });
    }

    if (item?.taskId && ['FAILED', 'INTERRUPTED'].includes(item.state) && (item.retryCount ?? 0) < (item.maxRetries ?? 2)) {
      specs.push({
        key: 'retry',
        cls: 'btn-secondary small',
        label: `重试 (${(item.retryCount ?? 0) + 1}/${item.maxRetries ?? 2})`,
        handler: btn => {
          const curItem = btn._u1Item;
          const curDraft = btn._u1Draft;
          if (!curItem?.taskId || isViewingHistoricalRun(curDraft)) return;
          void handleRetryButtonClick(btn, curItem.taskId, curItem.version, curDraft);
        },
      });
    }

    if (item?.taskId && item.kind === 'review' && item.state === 'SUCCEEDED' && item.acceptanceState === 'pending') {
      specs.push({
        key: 'evaluate-review',
        cls: 'btn-primary small',
        label: '应用审查结论',
        handler: btn => {
          const curItem = btn._u1Item;
          const curDraft = btn._u1Draft;
          if (!curItem?.taskId || isViewingHistoricalRun(curDraft)) return;
          void handleEvaluateReviewClick(btn, curItem.taskId, curDraft);
        },
      });
    }
  }

  if (diffArt) {
    specs.push({
      key: 'diff',
      cls: 'btn-secondary small',
      label: '查看变更 Diff',
      diffArt,
      handler: btn => {
        const curItem = btn._u1Item;
        const art = btn._u1DiffArt;
        if (!art) return;
        showInspector(true);
        switchInspectorTab('changes');
        renderUnifiedDiff(`${curItem?.planKey || curItem?.id || 'task'} (${art.metadata?.branch || 'worktree'})`, art.content);
      },
    });
  }

  if (includeInspectBtn && item?.taskId) {
    specs.push({
      key: 'open-agent-thread',
      cls: 'btn-secondary small task-open-thread-btn',
      label: '完整会话',
      handler: btn => {
        const curItem = btn._u1Item;
        if (!curItem?.taskId) return;
        openSubtaskThread(curItem, { returnFocusEl: btn, sourceMode: 'grid' });
      },
    });
    specs.push({
      key: 'inspect-pipeline',
      cls: 'text-btn task-inspect-btn',
      label: '流水线详情',
      icon: 'arrowRight',
      handler: btn => {
        const curItem = btn._u1Item;
        if (!curItem?.taskId) return;
        selectAgentTask(curItem.taskId, true, false, { fromGrid: true });
      },
    });
  }

  const existingByKey = new Map();
  for (const child of [...actions.children]) {
    const k = child.dataset?.action;
    if (k) existingByKey.set(k, child);
  }
  const wantedKeys = new Set(specs.map(s => s.key));
  for (const child of [...actions.children]) {
    if (!wantedKeys.has(child.dataset?.action)) child.remove();
  }

  specs.forEach((spec, idx) => {
    let btn = existingByKey.get(spec.key);
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.action = spec.key;
      btn.addEventListener('click', e => {
        e.stopPropagation();
        if (typeof btn._u1Handler === 'function') btn._u1Handler(btn);
      });
    }
    btn.className = spec.cls;
    btn.disabled = false;
    btn._u1Item = item;
    btn._u1Draft = draft;
    btn._u1DiffArt = spec.diffArt || null;
    btn._u1Handler = spec.handler;
    if (spec.icon) {
      const lbl = btn.querySelector('.btn-lbl');
      if (!lbl) {
        const span = document.createElement('span');
        span.className = 'btn-lbl';
        span.textContent = spec.label;
        btn.replaceChildren(span, makePipelineSvg(spec.icon));
      } else if (lbl.textContent !== spec.label) {
        lbl.textContent = spec.label;
      }
    } else if (btn.textContent !== spec.label) {
      btn.textContent = spec.label;
    }
    const curAtIdx = actions.children[idx];
    if (curAtIdx !== btn) {
      actions.insertBefore(btn, curAtIdx || null);
    }
  });

  actions.classList.toggle('hidden', specs.length === 0);
  return actions;
}

function buildTaskActions(item, draft, includeInspectBtn = false) {
  const actions = document.createElement('div');
  actions.className = 'task-actions';
  return reconcileTaskActions(actions, item, draft, activeRunDetail, {
    includeInspectBtn,
    isHistorical: isViewingHistoricalRun(draft),
  });
}

function formatEventStep(evt) {
  const time = evt.timestamp ? new Date(evt.timestamp).toLocaleTimeString([], { hour12: false }) : '';
  if (evt.type === 'session.opened') {
    return { time, badge: 'SESSION', cls: '', desc: `已建立独立 ACP 会话 ${evt.payload?.sessionRef || ''}` };
  }
  if (evt.type === 'tool.started') {
    return { time, badge: 'TOOL ▶', cls: 'tool', desc: `调用工具 ${evt.payload?.toolName || ''}` };
  }
  if (evt.type === 'tool.finished') {
    return { time, badge: 'TOOL ✓', cls: 'tool', desc: `工具完成 ${evt.payload?.toolName || ''}` };
  }
  if (evt.type === 'artifact.created') {
    return { time, badge: 'ARTIFACT', cls: 'done', desc: `生成产物 ${evt.payload?.kind || ''} (${String(evt.payload?.sha256 || '').slice(0, 8)})` };
  }
  if (evt.type === 'approval.requested') {
    return { time, badge: 'APPROVAL', cls: '', desc: `等待人工审批：${evt.payload?.title || ''}` };
  }
  if (evt.type === 'approval.resolved') {
    return { time, badge: 'APPROVED', cls: evt.payload?.decision === 'approved' ? 'done' : 'err', desc: `审批结果：${evt.payload?.decision}` };
  }
  if (evt.type === 'task.question_requested') {
    return { time, badge: 'QUESTION', cls: '', desc: `向用户提问：${String(evt.payload?.question || '').slice(0, 80)}` };
  }
  if (evt.type === 'task.question_answered') {
    return { time, badge: 'ANSWERED', cls: 'done', desc: `用户已答复并继续：${String(evt.payload?.answerPreview || '').slice(0, 80)}` };
  }
  if (evt.type === 'task.question_resolved') {
    const st = evt.payload?.status || 'interrupted';
    return { time, badge: 'CLOSED', cls: 'err', desc: `提问状态更新（${QUESTION_STATUS_LABELS[st] || st}）：${String(evt.payload?.reason || '').slice(0, 80)}` };
  }
  if (evt.type === 'permission.auto_approved') {
    return { time, badge: 'AUTO ✓', cls: 'done', desc: `自动放行 · ${evt.payload?.toolName || evt.payload?.category || '操作'}` };
  }
  if (evt.type === 'permission.denied') {
    return { time, badge: 'DENIED', cls: 'err', desc: `已拒绝权限 · ${evt.payload?.toolName || evt.payload?.reason || '操作'}` };
  }
  if (evt.type === 'task.message_queued') {
    return { time, badge: 'MSG', cls: '', desc: `已下发补充指令：${String(evt.payload?.text || '').slice(0, 80)}` };
  }
  if (evt.type === 'task.created') {
    return { time, badge: 'CREATED', cls: '', desc: `已加入任务图（初始状态：${STATE_LABELS[evt.payload?.state] || evt.payload?.state || ''}）` };
  }
  if (evt.type === 'task.updated') {
    const st = evt.payload?.state;
    const acc = evt.payload?.acceptanceState;
    if (acc) return { time, badge: 'REVIEW', cls: acc === 'passed' ? 'done' : 'err', desc: `验收状态更新为：${ACCEPTANCE_LABELS[acc] || acc}` };
    const cls = st === 'SUCCEEDED' ? 'done' : ['FAILED', 'INTERRUPTED'].includes(st) ? 'err' : '';
    return { time, badge: st || 'UPDATE', cls, desc: `状态迁移 → ${STATE_LABELS[st] || st}${evt.payload?.attemptNo ? `（Attempt #${evt.payload.attemptNo}）` : ''}` };
  }
  return { time, badge: evt.type, cls: '', desc: JSON.stringify(evt.payload || {}).slice(0, 100) };
}

function buildPipelineDisclosure(taskId, kind, labelText, rawText, defaultOpen, { omitIntro = false } = {}) {
  const parsed = parseStructuredSpecs(rawText);
  if (!parsed.items.length) return null;
  const mapKey = `${taskId || 'draft'}:${kind}`;
  const isOpen = pipelineDisclosureOpen.has(mapKey)
    ? Boolean(pipelineDisclosureOpen.get(mapKey))
    : Boolean(defaultOpen);

  const box = document.createElement('div');
  box.className = `pipeline-disclosure${isOpen ? ' open' : ''}`;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'pipeline-disclosure-btn';
  toggle.setAttribute('aria-expanded', String(isOpen));
  const caret = makePipelineSvg('chevRight');
  caret.classList.add('pipeline-disclosure-caret');
  const titleText = parsed.items.length > 1
    ? `${labelText}（${parsed.items.length} 项）`
    : labelText;
  toggle.append(caret, document.createTextNode(titleText));
  toggle.onclick = e => {
    e.stopPropagation();
    const nextOpen = !box.classList.contains('open');
    setPipelineDisclosureOpen(mapKey, nextOpen);
    pipelineUiRev++;
    box.classList.toggle('open', nextOpen);
    toggle.setAttribute('aria-expanded', String(nextOpen));
  };
  box.append(toggle);

  const content = document.createElement('div');
  content.className = 'pipeline-disclosure-content';

  if (parsed.items.length > 1) {
    if (parsed.intro && (!omitIntro || parsed.intro.length > 240)) {
      const introEl = document.createElement('div');
      introEl.className = 'pipeline-spec-intro';
      appendInlineCodeText(introEl, parsed.intro);
      content.append(introEl);
    }
    const ol = document.createElement('ol');
    ol.className = 'pipeline-spec-list';
    parsed.items.forEach((entry, idx) => {
      const li = document.createElement('li');
      const num = document.createElement('span');
      num.className = 'pipeline-spec-num';
      num.textContent = `${idx + 1}.`;
      const body = document.createElement('span');
      appendInlineCodeText(body, entry);
      li.append(num, body);
      ol.append(li);
    });
    content.append(ol);
  } else {
    const p = document.createElement('div');
    p.className = 'pipeline-spec-single';
    appendInlineCodeText(p, parsed.items[0]);
    content.append(p);
  }

  box.append(content);
  return box;
}

function makeJumpLatestButton() {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'task-jump-latest hidden';
  btn.dataset.action = 'jump-latest';
  const lbl = document.createElement('span');
  lbl.className = 'jump-latest-label';
  lbl.textContent = '回到最新';
  btn.append(makePipelineSvg('arrowDown'), lbl);
  return btn;
}

function buildTechMetaContent(contentEl, item, ws, taskEvents, { includeFullObjective = false } = {}) {
  const rows = [];
  const addKv = (label, value, { mono = false } = {}) => {
    if (!value) return;
    const row = document.createElement('div');
    row.className = 'tech-meta-row';
    const k = document.createElement('span');
    k.className = 'tech-meta-key';
    k.textContent = label;
    const v = document.createElement('span');
    v.className = mono ? 'tech-meta-val mono' : 'tech-meta-val';
    v.textContent = value;
    row.append(k, v);
    rows.push(row);
  };

  addKv('任务标识', item.planKey || item.id || '', { mono: true });
  addKv('执行模式', item.mode === 'workspace-write' ? '隔离 Worktree（可写）' : '只读工作区');
  if (ws?.branch) addKv('工作分支', ws.branch, { mono: true });
  if (item.sessionRef) addKv('会话 ID', String(item.sessionRef), { mono: true });
  if (Array.isArray(item.dependsOn) && item.dependsOn.length) {
    addKv('前置依赖', item.dependsOn.join(', '), { mono: true });
  }
  if (includeFullObjective && (item.objective || item.task)) {
    addKv('完整目标', item.objective || item.task);
  }
  if (includeFullObjective && item.acceptance) {
    addKv('验收标准', item.acceptance);
  }

  const children = [];
  if (rows.length) {
    const grid = document.createElement('div');
    grid.className = 'tech-meta-grid';
    grid.append(...rows);
    children.push(grid);
  }

  if (taskEvents.length) {
    const stepsBox = document.createElement('div');
    stepsBox.className = 'pipeline-live-steps';
    for (const evt of taskEvents.slice(-10)) {
      const info = formatEventStep(evt);
      const row = document.createElement('div');
      row.className = `pipeline-live-row${info.cls === 'done' ? ' done' : ''}`;
      const badge = document.createElement('span');
      badge.className = `step-badge ${info.cls}`;
      badge.textContent = info.badge;
      const desc = document.createElement('span');
      desc.className = 'pipeline-live-desc';
      desc.textContent = info.desc;
      const time = document.createElement('span');
      time.className = 'pipeline-live-time';
      time.textContent = info.time;
      row.append(badge, desc, time);
      stepsBox.append(row);
    }
    children.push(stepsBox);
  }

  contentEl.replaceChildren(...children);
}

function createTechDisclosureBox(mapKey, labelPrefix = '技术信息') {
  const box = document.createElement('div');
  box.className = 'pipeline-disclosure task-tech-disclosure';
  box.dataset.techKey = mapKey;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'pipeline-disclosure-btn task-tech-toggle';
  const caret = makePipelineSvg('chevRight');
  caret.classList.add('pipeline-disclosure-caret');
  const lbl = document.createElement('span');
  lbl.className = 'task-tech-label';
  lbl.textContent = labelPrefix;
  toggle.append(caret, lbl);
  toggle.addEventListener('click', e => {
    e.stopPropagation();
    const curKey = box.dataset.techKey || mapKey;
    const nextOpen = !box.classList.contains('open');
    setPipelineDisclosureOpen(curKey, nextOpen);
    box.classList.toggle('open', nextOpen);
    toggle.setAttribute('aria-expanded', String(nextOpen));
  });

  const content = document.createElement('div');
  content.className = 'pipeline-disclosure-content task-tech-body';
  box.append(toggle, content);
  return { box, toggle, labelEl: lbl, content };
}

function renderAgentDetail(item, allTasks, draft) {
  const container = el('agent-detail');
  if (!container) return;
  const convId = draft?.id || '';
  const runId = item?.runId || getDisplayedRunId(draft) || '';
  const domKey = item?.taskId ? makeTaskDomKey(convId, runId, item.taskId) : '';
  container.dataset.taskId = item?.taskId || '';
  container.dataset.runId = runId;
  container.dataset.convId = convId;
  if (!item) {
    container.dataset.domKey = '';
    container._u1Refs = null;
    container.replaceChildren();
    return;
  }

  const runDetail = activeRunDetail?.runId === runId ? activeRunDetail : null;
  const status = deriveTaskVisualStatus(item, allTasks, runDetail, draft);
  const ws = (runDetail?.workspaces || []).find(w => w.taskId === item.taskId) || null;
  const taskEvents = eventStream.filter(
    e => e.taskId === item.taskId && (!e.runId || !runId || e.runId === runId) && !PIPELINE_IGNORED_TASK_EVENTS.has(e.type),
  );
  const liveText = getTaskLiveText(item);
  const hasLiveText = Boolean(liveText && liveText.trim());
  const hasLiveOrDone = status.active || hasLiveText || taskEvents.length > 0 || item.state === 'SUCCEEDED' || ['FAILED', 'INTERRUPTED'].includes(item.state);
  const showReturnGrid = Boolean(
    pipelineReturnToGrid
    && pipelineReturnToGrid.convId === convId
    && pipelineReturnToGrid.runId === runId,
  );

  // Keyed in-place reuse when staying on the same (convId, runId, taskId)
  let refs = container._u1Refs;
  if (!refs || container.dataset.domKey !== domKey) {
    container.dataset.domKey = domKey;

    const returnBar = document.createElement('div');
    returnBar.className = 'pipeline-return-bar hidden';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'text-btn pipeline-return-grid-btn';
    backBtn.append(makePipelineSvg('arrowLeft'), document.createTextNode('返回并行视图'));
    backBtn.addEventListener('click', e => {
      e.stopPropagation();
      returnFromPipelineToGrid();
    });
    const returnHint = document.createElement('span');
    returnHint.className = 'pipeline-return-hint';
    returnHint.textContent = '已从并行卡片定位到此任务';
    returnBar.append(backBtn, returnHint);

    const histRow = document.createElement('div');
    histRow.className = 'pipeline-meta-note hidden';

    const statusStrip = document.createElement('div');
    statusStrip.className = 'pipeline-result-strip hidden';

    const waitNote = document.createElement('div');
    waitNote.className = 'pipeline-meta-note hidden';

    const questionsHost = document.createElement('div');
    questionsHost.className = 'detail-questions-host hidden';

    const outWrap = document.createElement('div');
    outWrap.className = 'pipeline-console-wrap hidden';
    const pre = document.createElement('pre');
    pre.className = 'live-console pipeline-console';
    pre.tabIndex = 0;
    pre.setAttribute('aria-label', '任务实时输出');
    const copyOutBtn = document.createElement('button');
    copyOutBtn.type = 'button';
    copyOutBtn.className = 'text-btn pipeline-copy-btn';
    copyOutBtn.textContent = '复制输出';
    copyOutBtn.addEventListener('click', e => {
      e.stopPropagation();
      const curItem = container._u1Item;
      const textToCopy = (curItem ? getTaskLiveText(curItem) : '') || pre.textContent || '';
      if (textToCopy) copyToClipboard(textToCopy, copyOutBtn);
    });
    const jumpLatestBtn = makeJumpLatestButton();
    outWrap.append(pre, copyOutBtn, jumpLatestBtn);

    bindTaskConsoleScrollControls(pre, jumpLatestBtn, () => pre.dataset.consoleStateKey || '');

    const techKey = `detail-tech::${domKey}`;
    const tech = createTechDisclosureBox(techKey, '技术信息');

    const specsHost = document.createElement('div');
    specsHost.className = 'pipeline-specs-host';

    container.replaceChildren(returnBar, histRow, statusStrip, waitNote, questionsHost, outWrap, tech.box, specsHost);
    refs = {
      returnBar,
      histRow,
      statusStrip,
      waitNote,
      questionsHost,
      outWrap,
      pre,
      copyOutBtn,
      jumpLatestBtn,
      tech,
      specsHost,
      lastQuestionsSig: '',
      lastTechSig: '',
      lastSpecsSig: '',
    };
    container._u1Refs = refs;
  }

  container._u1Item = item;
  refs.returnBar.classList.toggle('hidden', !showReturnGrid);

  // Historical run context note
  const viewingHistorical = isViewingHistoricalRun(draft);
  const runGoal = viewingHistorical
    ? ((runDetail?.goal || inspectedRunOverride?.goal) || '')
    : '';
  if (viewingHistorical && runGoal) {
    const histText = `历史轮次只读 · 目标：${runGoal.slice(0, 90)}`;
    if (refs.histRow.textContent !== histText) refs.histRow.textContent = histText;
    refs.histRow.classList.remove('hidden');
  } else {
    refs.histRow.classList.add('hidden');
  }

  // Concise status & timing strip (no raw session/branch clutter here)
  const stripSig = JSON.stringify([status.key, status.label, status.tone, item.taskId || '', item.startedAt || '', item.endedAt || '', item.latestTool || '']);
  if (refs.statusStrip.dataset.sig !== stripSig) {
    refs.statusStrip.dataset.sig = stripSig;
    const stripNodes = [];
    const badge = document.createElement('strong');
    badge.className = status.tone === 'danger'
      ? 'tone-danger'
      : status.tone === 'success'
        ? 'tone-success'
        : status.tone === 'warn'
          ? 'tone-warn'
          : status.tone === 'info'
            ? 'tone-info'
            : 'tone-muted';
    badge.textContent = status.label;
    stripNodes.push(badge);
    if (item.startedAt && status.key !== 'paused' && status.key !== 'resume_waiting_slot') {
      const dur = document.createElement('span');
      if (status.active) dur.dataset.elapsedStart = item.startedAt;
      dur.textContent = `耗时 ${formatElapsed(item.startedAt, status.active ? null : item.endedAt)}`;
      stripNodes.push(dur);
    } else if (status.note && (status.key === 'paused' || status.key === 'resume_waiting_slot')) {
      const noteSpan = document.createElement('span');
      noteSpan.className = 'pipeline-pause-note';
      noteSpan.textContent = status.note;
      stripNodes.push(noteSpan);
    }
    if (status.active && item.latestTool) {
      const toolSpan = document.createElement('span');
      toolSpan.className = 'pipeline-tool-chip';
      toolSpan.textContent = `正在调用：${item.latestTool}`;
      stripNodes.push(toolSpan);
    }
    if (item.taskId) {
      const openThreadBtn = document.createElement('button');
      openThreadBtn.type = 'button';
      openThreadBtn.className = 'text-btn pipeline-open-thread-btn';
      openThreadBtn.dataset.action = 'open-agent-thread';
      openThreadBtn.title = '在宽幅阅读区查看此子任务的完整公开回复与工具轨迹';
      openThreadBtn.append(document.createTextNode('查看完整会话'), makePipelineSvg('arrowRight'));
      openThreadBtn.addEventListener('click', e => {
        e.stopPropagation();
        const curItem = container._u1Item;
        if (curItem?.taskId) {
          openSubtaskThread(curItem, { returnFocusEl: openThreadBtn, sourceMode: 'split' });
        }
      });
      stripNodes.push(openThreadBtn);
    }
    refs.statusStrip.replaceChildren(...stripNodes);
    refs.statusStrip.classList.toggle('hidden', stripNodes.length === 0);
  }

  // Contextual waiting / review note
  const noteText = item.waitingReason
    ? (status.key === 'answered_waiting_slot' ? item.waitingReason : `等待原因：${item.waitingReason}`)
    : status.note;
  if (noteText) {
    refs.waitNote.className = `pipeline-meta-note${status.tone === 'warn' ? ' warn' : status.tone === 'info' ? ' info' : status.tone === 'danger' ? ' danger' : ''}`;
    if (refs.waitNote.textContent !== noteText) refs.waitNote.textContent = noteText;
  } else {
    refs.waitNote.className = 'pipeline-meta-note hidden';
  }

  // Persisted Q&A block (exact .detail-questions-block preserved for E2E)
  const runQuestions = (runDetail && Array.isArray(runDetail.questions))
    ? runDetail.questions
    : (Array.isArray(draft?.questions) ? draft.questions : []);
  const taskQuestions = runQuestions.filter(q => q && q.taskId === item.taskId);
  const qSig = JSON.stringify(taskQuestions.map(q => [q.id, q.status, q.question, q.answer || '', q.resolutionReason || '']));
  if (qSig !== refs.lastQuestionsSig) {
    refs.lastQuestionsSig = qSig;
    if (taskQuestions.length > 0) {
      const qBlock = document.createElement('div');
      qBlock.className = 'detail-questions-block';
      for (const q of taskQuestions) {
        const qItem = document.createElement('div');
        qItem.className = 'detail-question-item';
        const topRow = document.createElement('div');
        topRow.className = 'detail-question-row';
        const qBadge = document.createElement('span');
        qBadge.className = `task-question-badge ${q.status || 'pending'}`;
        qBadge.textContent = QUESTION_STATUS_LABELS[q.status] || q.status || '待答复';
        const qTitle = document.createElement('span');
        qTitle.textContent = `问题：${q.question}`;
        topRow.append(qBadge, qTitle);
        qItem.append(topRow);
        if (q.answer) {
          const ansRow = document.createElement('div');
          ansRow.className = 'detail-question-answer';
          ansRow.textContent = `用户答复：${q.answer}`;
          qItem.append(ansRow);
        } else if (q.resolutionReason && q.status !== 'pending') {
          const reasonRow = document.createElement('div');
          reasonRow.className = 'detail-question-reason';
          reasonRow.textContent = `说明：${q.resolutionReason}`;
          qItem.append(reasonRow);
        }
        qBlock.append(qItem);
      }
      refs.questionsHost.replaceChildren(qBlock);
      refs.questionsHost.classList.remove('hidden');
    } else {
      refs.questionsHost.replaceChildren();
      refs.questionsHost.classList.add('hidden');
    }
  }

  // Output console (reused in-place, never wiped on update!)
  const consoleStateKey = `detail::${domKey}`;
  refs.pre.dataset.taskConsole = item.taskId || '';
  refs.pre.dataset.taskId = item.taskId || '';
  refs.pre.dataset.runId = runId;
  refs.pre.dataset.convId = convId;
  refs.pre.dataset.consoleStateKey = consoleStateKey;
  const showConsole = hasLiveOrDone || hasLiveText;
  refs.outWrap.classList.toggle('hidden', !showConsole || (!hasLiveText && !status.active));
  if (hasLiveText) {
    updateTaskConsoleOutput(refs.pre, refs.jumpLatestBtn, refs.copyOutBtn, consoleStateKey, liveText, { isPlaceholder: false });
  } else if (status.active) {
    updateTaskConsoleOutput(refs.pre, refs.jumpLatestBtn, refs.copyOutBtn, consoleStateKey, 'Agent 执行中，等待实时输出…', { isPlaceholder: true });
  }

  // On-demand technical metadata disclosure (planKey, full Session, full branch, trace events)
  const techKey = `detail-tech::${domKey}`;
  refs.tech.box.dataset.techKey = techKey;
  const techOpen = Boolean(pipelineDisclosureOpen.get(techKey));
  refs.tech.box.classList.toggle('open', techOpen);
  refs.tech.toggle.setAttribute('aria-expanded', String(techOpen));
  const techParts = ['技术信息'];
  if (taskEvents.length) techParts.push(`${taskEvents.length} 条轨迹`);
  const techLblText = techParts.join(' · ');
  if (refs.tech.labelEl.textContent !== techLblText) refs.tech.labelEl.textContent = techLblText;
  const techSig = JSON.stringify([
    item.planKey || item.id || '',
    item.mode || '',
    ws?.branch || '',
    item.sessionRef || '',
    item.dependsOn || [],
    taskEvents.length,
    taskEvents.length ? taskEvents[taskEvents.length - 1].eventId : '',
  ]);
  const hasTechInfo = Boolean(item.planKey || item.id || ws?.branch || item.sessionRef || taskEvents.length || item.dependsOn?.length);
  refs.tech.box.classList.toggle('hidden', !hasTechInfo);
  if (hasTechInfo && techSig !== refs.lastTechSig) {
    refs.lastTechSig = techSig;
    buildTechMetaContent(refs.tech.content, item, ws, taskEvents, { includeFullObjective: false });
  }

  // Task brief & acceptance disclosures (only rebuild when spec text or default open state changes)
  const defaultBriefOpen = !hasLiveOrDone;
  const specId = `${runId}:${item.taskId || item.planKey || item.id}`;
  const specsSig = JSON.stringify([specId, item.objective || item.task || '', item.acceptance || '', defaultBriefOpen]);
  if (specsSig !== refs.lastSpecsSig) {
    refs.lastSpecsSig = specsSig;
    const specNodes = [];
    const briefSection = buildPipelineDisclosure(
      specId,
      'brief',
      '任务说明',
      item.objective || item.task,
      defaultBriefOpen,
      { omitIntro: true },
    );
    if (briefSection) specNodes.push(briefSection);

    const accSection = buildPipelineDisclosure(
      specId,
      'acc',
      '验收标准',
      item.acceptance || '',
      false,
    );
    if (accSection) specNodes.push(accSection);

    refs.specsHost.replaceChildren(...specNodes);
  }
}

function getEffectiveMessages(draft) {
  if (!draft) return [];
  if (draft.messages?.length) {
    const hasRunSurface = Boolean(draft.plan?.length || draft.runId || draft.workflowSession);
    if (!hasRunSurface) return draft.messages;
    return draft.messages.filter(m => m?.metadata?.kind !== 'plan_created');
  }
  if (draft.body?.trim() && !isOrchestrationUnsentDraft(draft)) {
    return [{
      id: null,
      _syntheticPending: true,
      role: 'user',
      content: draft.body,
      mentions: draft.mentions || [],
      created: null,
    }];
  }
  return [];
}

function getMessageRenderKey(msg, index) {
  if (msg?.id) return `id:${msg.id}`;
  if (msg?._syntheticPending) return 'pending-body';
  return `legacy:${index}:${msg?.role || 'user'}:${msg?.created || ''}`;
}

function seedKnownMessageKeys(draft) {
  if (!draft?.id) return;
  const msgs = getEffectiveMessages(draft);
  const set = new Set(msgs.map((m, i) => getMessageRenderKey(m, i)));
  knownMessageKeysByConv.set(draft.id, set);
  if (draft.messages?.length) hydratedConversations.add(draft.id);
}

function getSteerLiveStatus(msg, draft) {
  if (msg?.metadata?.kind !== 'steer') return null;
  const steerId = msg.metadata?.steerId;
  const matched = steerId ? (draft?.steers || []).find(s => s.id === steerId) : null;
  return matched || {
    targetAgentName: msg.metadata?.targetAgentName || '协调 Agent (Orca)',
    deliveryStatus: msg.metadata?.deliveryStatus || 'queued_for_checkpoint',
    supportsLiveDelivery: Boolean(msg.metadata?.supportsLiveDelivery),
  };
}

function computeMessageBodySig(msg, draft = null) {
  const steerLive = getSteerLiveStatus(msg, draft);
  return JSON.stringify([
    msg.role || 'user',
    msg.content || '',
    Boolean(msg.metadata?.goalMode),
    Boolean(msg.metadata?.orchestrationMode),
    msg.metadata?.skills || [],
    msg.metadata?.kind || '',
    steerLive?.targetAgentName || '',
    steerLive?.deliveryStatus || '',
    steerLive?.deliveryDetail || '',
    (msg.mentions || []).map(m => m.label || m.roleName || m.agentName || m.id || ''),
  ]);
}

const workLogOpenStateByKey = new Map();

function buildWorkLogNode(events, { isRunning = false, key = '' } = {}) {
  return globalThis.OrcaWorkLog?.renderWorkLogNode?.(events, {
    isRunning,
    key,
    openStateMap: workLogOpenStateByKey,
  }) || null;
}

function buildUserTagsNode(msg, draft = null) {
  const hasOrchestration = Boolean(msg.metadata?.orchestrationMode);
  const hasGoal = Boolean(msg.metadata?.goalMode);
  const hasSkills = Boolean(msg.metadata?.skills?.length);
  const hasMentions = Boolean(msg.mentions?.length);
  const hasAttachments = Boolean(msg.metadata?.attachments?.length);
  const hasFileRefs = Boolean(msg.metadata?.fileReferences?.length);
  const steerLive = getSteerLiveStatus(msg, draft);
  if (!hasOrchestration && !hasGoal && !hasSkills && !hasMentions && !hasAttachments && !hasFileRefs && !steerLive) return null;
  const tags = document.createElement('div');
  tags.className = 'user-turn-tags';
  if (steerLive) {
    const sPill = document.createElement('span');
    const st = steerLive.deliveryStatus || '';
    sPill.className = `steer-delivery-tag${steerDeliveryToneClass(st)}`;
    sPill.textContent = `引导 → ${steerLive.targetAgentName || '协调 Agent'} · ${formatSteerDeliveryLabel(steerLive)}`;
    tags.append(sPill);
  }
  if (hasOrchestration) {
    const oPill = document.createElement('span');
    oPill.className = 'pill info';
    oPill.textContent = '/orchestration';
    tags.append(oPill);
  }
  if (hasGoal) {
    const gPill = document.createElement('span');
    gPill.className = 'pill info';
    gPill.textContent = '⚡ /goal';
    tags.append(gPill);
  }
  if (hasSkills) {
    for (const sid of msg.metadata.skills) {
      const sPill = document.createElement('span');
      sPill.className = 'pill role';
      sPill.textContent = `✦ ${sid}`;
      tags.append(sPill);
    }
  }
  if (hasMentions) {
    for (const m of msg.mentions) {
      const chip = document.createElement('span');
      chip.className = 'mention-chip' + (m.kind === 'file' ? ' file-chip' : '');
      chip.textContent = m.label || `@${m.roleName || m.agentName || m.id}`;
      tags.append(chip);
    }
  }
  if (hasFileRefs) {
    for (const fPath of msg.metadata.fileReferences) {
      if (msg.mentions?.some(m => m.kind === 'file' && (m.path === fPath || m.id === fPath))) continue;
      const chip = document.createElement('span');
      chip.className = 'mention-chip file-chip';
      chip.textContent = `@${fPath}`;
      tags.append(chip);
    }
  }
  if (hasAttachments) {
    for (const att of msg.metadata.attachments) {
      const chip = document.createElement('span');
      chip.className = 'pill user-att-chip';
      chip.textContent = `${att.kind === 'image' ? '🖼' : '📎'} ${att.name || '附件'}`;
      tags.append(chip);
    }
  }
  return tags;
}

function renderInlineEditorInto(card) {
  const msg = card._msgRef;
  const draft = card._draftRef;
  const saved = inlineEditDrafts.get(msg.id);
  const editWrap = document.createElement('div');
  editWrap.className = 'inline-edit-wrap';

  const ta = document.createElement('textarea');
  ta.className = 'inline-edit-box';
  ta.setAttribute('aria-label', '编辑消息内容');
  const initialVal = saved ? saved.value : (msg.content || '');
  ta.rows = Math.min(8, Math.max(2, initialVal.split('\n').length + 1));
  ta.value = initialVal;

  const syncDraft = () => {
    inlineEditDrafts.set(msg.id, {
      value: ta.value,
      selStart: ta.selectionStart ?? ta.value.length,
      selEnd: ta.selectionEnd ?? ta.value.length,
    });
  };
  ta.oninput = syncDraft;
  ta.onkeyup = syncDraft;
  ta.onmouseup = syncDraft;
  ta.onselect = syncDraft;

  const bar = document.createElement('div');
  bar.className = 'btn-row';
  bar.style.justifyContent = 'flex-end';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn-secondary small';
  cancelBtn.textContent = '取消';
  cancelBtn.onclick = () => {
    inlineEditDrafts.delete(msg.id);
    editingMessageId = null;
    renderConversationTurns(card._draftRef, { skipAnimation: true });
  };

  const resendBtn = document.createElement('button');
  resendBtn.type = 'button';
  resendBtn.className = 'btn-primary small';
  resendBtn.textContent = '回滚并重发';
  resendBtn.disabled = isDraftReplying(card._draftRef);
  resendBtn.onclick = () => void handleEditAndResend(card._draftRef, card._msgRef, ta.value);

  ta.onkeydown = e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!resendBtn.disabled) void handleEditAndResend(card._draftRef, card._msgRef, ta.value);
    } else if (e.key === 'Escape') {
      inlineEditDrafts.delete(msg.id);
      editingMessageId = null;
      renderConversationTurns(card._draftRef, { skipAnimation: true });
    }
  };

  bar.append(cancelBtn, resendBtn);
  editWrap.append(ta, bar);
  card._bodySlot.replaceChildren(editWrap);
  card._editTextarea = ta;
  card._resendBtn = resendBtn;
  card.dataset.editing = '1';
  card.classList.add('is-editing');

  const startPos = saved ? saved.selStart : ta.value.length;
  const endPos = saved ? saved.selEnd : ta.value.length;
  setTimeout(() => {
    if (document.contains(ta)) {
      ta.focus();
      try { ta.setSelectionRange(startPos, endPos); } catch {}
    }
  }, 0);
}

function renderMessageBodyInto(card, msg) {
  const isUser = msg.role === 'user';
  card._editTextarea = null;
  card._resendBtn = null;
  card.dataset.editing = '0';
  card.classList.remove('is-editing');

  if (isUser) {
    const nodes = [];
    const tags = buildUserTagsNode(msg, card._draftRef || null);
    if (tags) nodes.push(tags);
    const body = document.createElement('div');
    body.className = 'user-turn-body';
    body.textContent = msg.content || '';
    nodes.push(body);
    card._bodySlot.replaceChildren(...nodes);
  } else {
    const nodes = [];
    const meta = msg.metadata || {};
    if (meta.kind === 'duo_instruction') {
      const row = document.createElement('div');
      row.className = 'duo-instruction-row';
      const tag = document.createElement('span');
      tag.className = 'duo-inst-pill';
      tag.textContent = `指令 · 第 ${meta.roundNo || 1} 轮`;
      const route = document.createElement('span');
      route.className = 'duo-inst-route';
      route.textContent = `${meta.leadAgentName || '主导者'} → ${meta.builderAgentName || '施工方'}`;
      const text = document.createElement('span');
      text.className = 'duo-inst-text';
      text.textContent = String(meta.instruction || msg.content || '').replace(/\s+/g, ' ').trim();
      row.append(tag, route, text);
      if ((meta.instruction || msg.content || '').length > 90) {
        const det = document.createElement('details');
        det.className = 'duo-inst-details';
        const sum = document.createElement('summary');
        sum.textContent = '展开完整指令';
        const pre = document.createElement('div');
        pre.className = 'assistant-body markdown-body';
        if (typeof window.renderSafeMarkdown === 'function') {
          pre.append(window.renderSafeMarkdown(msg.content || ''));
        } else {
          pre.textContent = msg.content || '';
        }
        det.append(sum, pre);
        nodes.push(row, det);
      } else {
        nodes.push(row);
      }
      card._bodySlot.replaceChildren(...nodes);
      return;
    }

    if (meta.kind === 'duo_builder_report') {
      const details = document.createElement('details');
      details.className = 'duo-builder-worklog';
      const summary = document.createElement('summary');
      summary.className = 'duo-builder-summary';
      const filesCount = Array.isArray(meta.changedFiles) ? meta.changedFiles.length : 0;
      const toolsCount = Array.isArray(meta.tools) ? meta.tools.length : 0;
      const testBadgeText = meta.testResult
        ? (meta.testResult.ok ? ' · 测试通过' : ' · 测试未通过')
        : '';
      summary.textContent = `施工方工作日志（第 ${meta.roundNo || 1} 轮 · ${filesCount} 个改动文件 · ${toolsCount} 次工具${testBadgeText}）`;
      const inner = document.createElement('div');
      inner.className = 'duo-builder-detail-body';
      if (meta.diffSummary) {
        const diffPre = document.createElement('pre');
        diffPre.className = 'duo-diff-stat-pre';
        diffPre.textContent = meta.diffSummary;
        inner.append(diffPre);
      }
      const mdBody = document.createElement('div');
      mdBody.className = 'assistant-body markdown-body';
      if (typeof window.renderSafeMarkdown === 'function') {
        mdBody.append(window.renderSafeMarkdown(msg.content || ''));
      } else {
        mdBody.textContent = msg.content || '';
      }
      inner.append(mdBody);
      const replyBuilderBtn = document.createElement('button');
      replyBuilderBtn.type = 'button';
      replyBuilderBtn.className = 'btn-secondary small duo-reply-builder-btn';
      replyBuilderBtn.textContent = `直接指示施工方 (${meta.agentName || '施工方'})`;
      replyBuilderBtn.onclick = () => {
        const ta = el('draft');
        if (!ta) return;
        const prefix = '@施工方 ';
        if (!ta.value.startsWith(prefix)) ta.value = `${prefix}${ta.value}`;
        const d = currentDraft();
        if (d) {
          if (usesFollowUpInput(d)) d.followUpText = ta.value;
          else d.body = ta.value;
        }
        autoResizeTextarea();
        ta.focus();
      };
      inner.append(replyBuilderBtn);
      details.append(summary, inner);
      nodes.push(details);
      card._bodySlot.replaceChildren(...nodes);
      return;
    }

    if (meta.kind === 'duo_session_reset') {
      const notice = document.createElement('div');
      notice.className = 'duo-reset-notice';
      notice.textContent = msg.content || '会话不支持历史恢复，已重新开会话并注入上下文。';
      card._bodySlot.replaceChildren(notice);
      return;
    }

    if (meta.kind === 'duo_question') {
      const qBox = document.createElement('div');
      qBox.className = 'duo-question-box';
      const mdBody = document.createElement('div');
      mdBody.className = 'assistant-body markdown-body';
      if (typeof window.renderSafeMarkdown === 'function') {
        mdBody.append(window.renderSafeMarkdown(msg.content || ''));
      } else {
        mdBody.textContent = msg.content || '';
      }
      const hint = document.createElement('div');
      hint.className = 'duo-question-hint';
      hint.textContent = '请在下方输入框直接回复，主导者会基于你的答复继续协作。';
      qBox.append(mdBody, hint);
      card._bodySlot.replaceChildren(qBox);
      return;
    }

    if (Array.isArray(meta.workLogEvents) && meta.workLogEvents.length > 0) {
      const wlNode = buildWorkLogNode(meta.workLogEvents, {
        isRunning: false,
        key: msg.id ? `msg:${msg.id}` : '',
      });
      if (wlNode) nodes.push(wlNode);
    }
    const body = document.createElement('div');
    body.className = 'assistant-body markdown-body';
    if (typeof window.renderSafeMarkdown === 'function') {
      body.append(window.renderSafeMarkdown(msg.content || ''));
    } else {
      body.textContent = msg.content || '';
    }
    nodes.push(body);
    if (meta.kind === 'duo_accept') {
      const acceptBar = document.createElement('div');
      acceptBar.className = 'duo-accept-bar';
      const checks = Array.isArray(meta.checks) ? meta.checks : [];
      if (checks.length) {
        const list = document.createElement('div');
        list.className = 'duo-checks-pills';
        for (const chk of checks) {
          const pill = document.createElement('span');
          pill.className = `duo-check-pill ${chk.result === 'pass' ? 'is-pass' : 'is-fail'}`;
          pill.textContent = `${chk.result === 'pass' ? '✓' : '×'} ${chk.name || chk.command || '检查项'}`;
          list.append(pill);
        }
        acceptBar.append(list);
      }
      const btnWrap = document.createElement('div');
      btnWrap.className = 'duo-accept-actions';
      const mergeBtn = document.createElement('button');
      mergeBtn.type = 'button';
      mergeBtn.className = 'btn-primary small';
      mergeBtn.textContent = '查看交付 / 合并审批';
      mergeBtn.onclick = () => {
        if (meta.workId) workflowHandoffExpandedByWork.set(meta.workId, true);
        const d = currentDraft();
        if (d) renderDeliverySummaryPanel(d, getDisplayedRunId(d));
        el('delivery-summary-panel')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      };
      btnWrap.append(mergeBtn);
      acceptBar.append(btnWrap);
      nodes.push(acceptBar);
    }
    card._bodySlot.replaceChildren(...nodes);
  }
}

const TURN_ACTION_SVG_NS = 'http://www.w3.org/2000/svg';
const TURN_ACTION_ICON_PATHS = Object.freeze({
  edit: [{ tag: 'path', attrs: { d: 'M11.6 2.4a1.4 1.4 0 0 1 2 2l-7 7-2.6.6.6-2.6z' } }],
  rollback: [{ tag: 'path', attrs: { d: 'M5.5 4.2 2.5 7.2l3 3M3 7.2h6.2a3.3 3.3 0 1 1 0 6.6H7.2' } }],
  fork: [
    { tag: 'circle', attrs: { cx: '4.2', cy: '4', r: '1.4' } },
    { tag: 'circle', attrs: { cx: '11.8', cy: '4', r: '1.4' } },
    { tag: 'circle', attrs: { cx: '8', cy: '12.2', r: '1.4' } },
    { tag: 'path', attrs: { d: 'M4.2 5.4v1.4A2.2 2.2 0 0 0 6.4 9H8m3.8-3.6v1.4A2.2 2.2 0 0 1 9.6 9H8v1.8' } },
  ],
  copy: [
    { tag: 'rect', attrs: { x: '5.5', y: '5.5', width: '7.5', height: '7.5', rx: '1.4' } },
    { tag: 'path', attrs: { d: 'M3.5 10.5H3a1.4 1.4 0 0 1-1.4-1.4V3A1.4 1.4 0 0 1 3 1.6h6.1A1.4 1.4 0 0 1 10.5 3v.5' } },
  ],
});

function createTurnActionSvg(kind) {
  const svg = document.createElementNS(TURN_ACTION_SVG_NS, 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  for (const shape of TURN_ACTION_ICON_PATHS[kind] || []) {
    const node = document.createElementNS(TURN_ACTION_SVG_NS, shape.tag);
    for (const [k, v] of Object.entries(shape.attrs)) node.setAttribute(k, v);
    svg.append(node);
  }
  return svg;
}

function buildTurnActionButton(kind, labelText, titleText) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'turn-act-btn';
  btn.title = titleText;
  const label = document.createElement('span');
  label.textContent = labelText;
  btn.append(createTurnActionSvg(kind), label);
  btn._labelEl = label;
  return btn;
}

function createTurnNode(draft, msg, key) {
  const isUser = msg.role === 'user';
  const card = document.createElement('article');
  card.className = isUser ? 'turn-item user-turn' : 'turn-item assistant-turn';
  card.dataset.renderKey = key;
  if (msg.id) card.dataset.messageId = msg.id;
  card._msgRef = msg;
  card._draftRef = draft;

  const actions = document.createElement('div');
  actions.className = 'turn-actions';

  if (isUser) {
    const editBtn = buildTurnActionButton('edit', '编辑', '重新编辑并从此处重发');
    editBtn.onclick = () => {
      const m = card._msgRef;
      if (!m?.id || isDraftReplying(card._draftRef)) return;
      editingMessageId = m.id;
      inlineEditDrafts.set(m.id, {
        value: m.content || '',
        selStart: (m.content || '').length,
        selEnd: (m.content || '').length,
      });
      renderConversationTurns(card._draftRef, { skipAnimation: true });
    };

    const rollbackBtn = buildTurnActionButton('rollback', '回滚', '回滚到此消息之前并放回输入框');
    rollbackBtn.onclick = () => void handleRollbackMessage(card._draftRef, card._msgRef, { putInComposer: true });

    card._editBtn = editBtn;
    card._rollbackBtn = rollbackBtn;
    actions.append(editBtn, rollbackBtn);
  } else {
    const forkBtn = buildTurnActionButton('fork', '分叉', '从此条 AI 回复分叉出一条新对话');
    forkBtn.onclick = () => void handleForkFromMessage(card._draftRef, card._msgRef);
    card._forkBtn = forkBtn;
    actions.append(forkBtn);
  }

  const copyBtn = buildTurnActionButton('copy', '复制', '复制内容');
  copyBtn.onclick = () => copyToClipboard(card._msgRef?.content || '', copyBtn._labelEl || copyBtn);
  actions.append(copyBtn);

  const time = document.createElement('span');
  time.className = 'turn-time';
  card._timeEl = time;

  const bodySlot = document.createElement('div');
  bodySlot.className = isUser ? 'user-bubble' : 'assistant-content';
  card._bodySlot = bodySlot;

  if (isUser) {
    // Lightweight right-aligned user bubble with NO repeated "你" avatar/label;
    // hover/focus actions float beneath bubble with zero layout shift.
    const meta = document.createElement('div');
    meta.className = 'turn-meta-float';
    meta.append(actions, time);
    card.append(bodySlot, meta);
  } else {
    // Left-aligned frameless assistant prose directly on canvas
    const head = document.createElement('div');
    head.className = 'assistant-turn-head';
    const mark = document.createElement('span');
    mark.className = 'sa-mark';
    mark.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'turn-label';
    label.textContent = 'Orca';
    const compactedBadge = document.createElement('span');
    compactedBadge.className = 'compacted-turn-badge hidden';
    card._labelEl = label;
    card._compactedBadge = compactedBadge;
    head.append(mark, label, compactedBadge, time, actions);
    card.append(head, bodySlot);
  }

  return card;
}

function updateTurnChrome(card, msg) {
  const isUser = msg.role === 'user';
  if (!isUser && card._labelEl) {
    let nextLabel = 'Orca';
    let roleTone = '';
    const meta = msg.metadata || {};
    if (meta.kind === 'plugin_result') {
      nextLabel = `插件 · ${meta.pluginName || meta.pluginId || '本地插件'}${meta.commandTitle ? ` · ${meta.commandTitle}` : ''}`;
    } else if (meta.duoRole === 'lead') {
      nextLabel = `主导者 · ${meta.leadAgentName || meta.agentName || '主导者'}`;
      roleTone = 'is-lead';
    } else if (meta.duoRole === 'builder') {
      nextLabel = `施工方 · ${meta.builderAgentName || meta.agentName || '施工方'}`;
      roleTone = 'is-builder';
    }
    if (card._labelEl.textContent !== nextLabel) card._labelEl.textContent = nextLabel;
    card._labelEl.classList.toggle('duo-role-badge', Boolean(roleTone));
    card._labelEl.classList.toggle('is-lead', roleTone === 'is-lead');
    card._labelEl.classList.toggle('is-builder', roleTone === 'is-builder');
  }
  if (!isUser && card._compactedBadge) {
    const isCompacted = Boolean(msg.metadata?.compacted);
    card._compactedBadge.classList.toggle('hidden', !isCompacted);
    if (isCompacted) {
      const cnt = Number(msg.metadata?.compactedCount || 0);
      card._compactedBadge.textContent = cnt > 0 ? `上下文摘要 · 已压缩 ${cnt} 条` : '上下文摘要';
    }
  }
  const canMutate = Boolean(isUser && msg.id && !isDraftReplying(card._draftRef));
  if (card._editBtn) {
    card._editBtn.classList.toggle('hidden', !canMutate);
    card._editBtn.disabled = !canMutate;
  }
  if (card._rollbackBtn) {
    card._rollbackBtn.classList.toggle('hidden', !canMutate);
    card._rollbackBtn.disabled = !canMutate;
  }
  if (card._forkBtn) {
    card._forkBtn.classList.toggle('hidden', !msg.id);
    card._forkBtn.disabled = !msg.id;
  }
  if (card._timeEl) {
    const nextTime = msg.created ? new Date(msg.created).toLocaleTimeString([], { hour12: false }) : '';
    if (card._timeEl.textContent !== nextTime) card._timeEl.textContent = nextTime;
    card._timeEl.classList.toggle('hidden', !nextTime);
  }
}

async function handleRollbackMessage(draft, msg, { putInComposer = true, skipConfirm = false } = {}) {
  if (!draft || !msg?.id || isDraftReplying(draft)) return;
  if (!skipConfirm) {
    const msgs = Array.isArray(draft.messages) ? draft.messages : [];
    const idx = msgs.findIndex(m => m.id === msg.id);
    const droppedCount = idx >= 0 ? msgs.length - idx : 1;
    const dirtyCount = Number(gitWorkbench?.getLastChangesCount?.() || 0);
    if (droppedCount >= 2 || dirtyCount > 0) {
      const warningLines = [];
      if (dirtyCount > 0) {
        warningLines.push(`当前工作区仍有 ${dirtyCount} 个未提交文件改动；回滚对话消息不会自动撤销本地代码修改。`);
      }
      openConfirmActionDialog({
        title: '确认回滚对话历史',
        desc: `将移除该条及其后的共 ${droppedCount} 条消息，并恢复内容到输入框。`,
        warningLines,
        confirmLabel: '确认回滚',
        busyLabel: '回滚中…',
        tone: 'danger',
        option: {
          label: '改为分叉出新对话（保留当前完整历史，更安全）',
          checked: false,
        },
        onConfirm: async ({ optionChecked }) => {
          setConfirmDialogBusy(true, '处理中…');
          closeConfirmDialog({ restoreFocus: true });
          if (optionChecked) {
            await handleForkFromMessage(draft, msg);
          } else {
            await handleRollbackMessage(draft, msg, { putInComposer, skipConfirm: true });
          }
        },
      });
      return;
    }
  }
  try {
    const res = await window.desktop.rollbackConversation(draft.id, msg.id, true);
    draft.messages = res.messages || [];
    invalidateConversationTurnCache(draft.id);
    editingMessageId = null;
    inlineEditDrafts.clear();
    if (inspectedRunOverride?.conversationId === draft.id) {
      inspectedRunOverride = null;
    }
    if (!res.latestRunId) {
      delete draft.runId;
      delete draft.runStatus;
      delete draft.plan;
      delete draft.approvals;
      delete draft.questions;
      activeRunDetail = null;
      executionExpandedByConv.delete(draft.id);
    } else {
      draft.runId = res.latestRunId;
    }
    delete draft.error;
    // Update known keys to only surviving messages (no entrance animation on rollback)
    seedKnownMessageKeys(draft);
    if (putInComposer) {
      const hasRemaining = Boolean(draft.runId || draft.messages.length);
      if (hasRemaining) draft.followUpText = msg.content || '';
      else draft.body = msg.content || '';
      bumpDraftVersion(draft.id);
      el('draft').value = msg.content || '';
      autoResizeTextarea();
      el('draft').focus();
    }
    persistDrafts();
    displayDrafts({ skipAnimation: true });
    showSaveStatus('已回滚到此消息', { duration: 1600 });
  } catch (err) {
    draft.error = `回滚失败：${err?.message || '未知错误'}`;
    displayDrafts({ skipAnimation: true });
  }
}

async function handleEditAndResend(draft, msg, newContent) {
  const trimmed = String(newContent ?? '').trim();
  if (!draft || !msg?.id || !trimmed || isDraftReplying(draft)) return;
  editingMessageId = null;
  inlineEditDrafts.delete(msg.id);
  await handleRollbackMessage(draft, msg, { putInComposer: true, skipConfirm: true });
  const hasRemaining = Boolean(draft.runId || draft.messages?.length);
  if (hasRemaining) draft.followUpText = trimmed;
  else draft.body = trimmed;
  bumpDraftVersion(draft.id);
  el('draft').value = trimmed;
  autoResizeTextarea();
  persistDrafts();
  displayDrafts({ skipAnimation: true });
  el('assign').click();
}

async function handleForkFromMessage(draft, msg) {
  if (!draft || !msg?.id) return;
  try {
    const forked = await window.desktop.forkConversation(draft.id, msg.id);
    const newDraftObj = {
      id: forked.id,
      title: forked.title,
      manualTitle: Boolean(forked.title),
      body: forked.body || forked.title || '',
      projectRoot: forked.projectRoot ?? draft.projectRoot ?? null,
      messages: forked.messages || [],
      mentions: [],
      parentConversationId: forked.parentConversationId ?? draft.id,
      forkFromMessageId: forked.forkFromMessageId ?? msg.id,
      forkedFrom: forked.forkedFrom,
      created: new Date().toISOString(),
      orderTs: Date.now(),
    };
    drafts.unshift(newDraftObj);
    openDraft(newDraftObj);
    showSaveStatus('⑂ 已创建分叉对话', { duration: 1600 });
  } catch (err) {
    draft.error = `分叉失败：${err?.message || '未知错误'}`;
    displayDrafts({ skipAnimation: true });
  }
}

let messageJumpSeq = 0;

async function jumpToConversationMessage(conversationId, messageId = null) {
  if (!conversationId) return false;
  const jumpSeq = ++messageJumpSeq;
  const target = await resolveDraftByConversationId(conversationId);
  if (!target || jumpSeq !== messageJumpSeq) return false;

  canvasFocusConvId = conversationId;
  pendingApprovalFocus = null;
  pendingDeliveryFocus = null;
  switchView('workspace');

  if (active !== target.id) {
    await openDraft(target, { fromMessageJumpSeq: jumpSeq });
    if (jumpSeq !== messageJumpSeq || active !== target.id || currentView !== 'workspace') return false;
  }
  if (!messageId) return true;

  const findRenderKeyForMessageId = draftObj => {
    const msgs = getEffectiveMessages(draftObj);
    const idx = msgs.findIndex(m => m?.id === messageId);
    return idx >= 0 ? getMessageRenderKey(msgs[idx], idx) : null;
  };

  let currentTarget = drafts.find(d => d.id === conversationId) || target;
  let renderKey = findRenderKeyForMessageId(currentTarget);
  if (!renderKey) {
    try {
      const records = await window.desktop.history();
      if (jumpSeq !== messageJumpSeq || active !== conversationId || currentView !== 'workspace') return false;
      if (Array.isArray(records)) applyHistoryRecords(records);
    } catch {}
    currentTarget = drafts.find(d => d.id === conversationId) || currentTarget;
    renderKey = findRenderKeyForMessageId(currentTarget);
  }
  if (jumpSeq !== messageJumpSeq || active !== conversationId || currentView !== 'workspace') return false;

  const resolvedKey = renderKey || `id:${messageId}`;
  const { card: mountedCard, repaged } = mountTurnPageForKey(currentTarget, resolvedKey, 18);

  requestAnimationFrame(() => {
    if (jumpSeq !== messageJumpSeq || active !== conversationId || currentView !== 'workspace') return;
    const scroller = el('timeline-scroll');
    const turnsWrap = el('conversation-turns');
    if (!scroller || !turnsWrap) return;
    const msgEl = (mountedCard && mountedCard.isConnected ? mountedCard : null)
      || turnsWrap.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (!msgEl) return;

    const scrollerRect = scroller.getBoundingClientRect();
    const targetRect = msgEl.getBoundingClientRect();
    const targetTop = Math.max(0, scroller.scrollTop + (targetRect.top - scrollerRect.top) - 18);
    if (chatAnchorFlashTimer) {
      clearTimeout(chatAnchorFlashTimer);
      chatAnchorFlashTimer = null;
    }
    if (chatAnchorFlashedEl) {
      chatAnchorFlashedEl.classList.remove('anchor-jump-highlight');
      chatAnchorFlashedEl = null;
    }
    void msgEl.offsetWidth;
    msgEl.classList.add('anchor-jump-highlight');
    chatAnchorFlashedEl = msgEl;
    chatAnchorFlashTimer = setTimeout(() => {
      msgEl.classList.remove('anchor-jump-highlight');
      if (chatAnchorFlashedEl === msgEl) chatAnchorFlashedEl = null;
      chatAnchorFlashTimer = null;
    }, 900);

    const inView = targetRect.top >= scrollerRect.top - 2 && targetRect.bottom <= scrollerRect.bottom + 2;
    if (!inView || !repaged) {
      if (repaged || prefersReducedMotion()) {
        scroller.scrollTop = targetTop;
      } else {
        scroller.scrollTo({ top: targetTop, behavior: 'smooth' });
      }
      workspaceScrollTopByConv.set(conversationId, scroller.scrollTop);
    }
    scheduleChatAnchorActiveSync();
  });
  return true;
}

async function forkFromCanvasNode({ conversationId, messageId = null, title = null, promptText = '', openInWorkspace = false } = {}) {
  const srcDraft = drafts.find(d => d.id === conversationId);
  if (!srcDraft) return null;
  try {
    const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : null;
    const forked = await window.desktop.forkConversation(conversationId, messageId || null, cleanTitle);
    const newDraftObj = {
      id: forked.id,
      title: forked.title,
      manualTitle: Boolean(forked.title),
      body: forked.body || forked.title || '',
      projectRoot: forked.projectRoot ?? srcDraft.projectRoot ?? null,
      messages: forked.messages || [],
      mentions: [],
      parentConversationId: forked.parentConversationId ?? conversationId,
      forkFromMessageId: forked.forkFromMessageId ?? messageId ?? null,
      forkedFrom: forked.forkedFrom,
      created: forked.created || new Date().toISOString(),
      orderTs: Date.now(),
    };
    drafts.unshift(newDraftObj);
    canvasFocusConvId = newDraftObj.id;

    if (openInWorkspace) {
      openDraft(newDraftObj);
      switchView('workspace');
      const trimmedPrompt = String(promptText || '').trim();
      if (trimmedPrompt) {
        if (usesFollowUpInput(newDraftObj)) newDraftObj.followUpText = trimmedPrompt;
        else newDraftObj.body = trimmedPrompt;
        bumpDraftVersion(newDraftObj.id);
        el('draft').value = trimmedPrompt;
        autoResizeTextarea();
        persistDrafts();
        displayDrafts({ skipAnimation: true });
        el('assign').click();
      } else {
        showSaveStatus('已创建分叉对话', { duration: 1600 });
      }
    } else {
      persistDrafts();
      displayDrafts({ skipAnimation: true });
      showSaveStatus('已在画布创建分支', { duration: 1600 });
    }
    return newDraftObj;
  } catch (err) {
    showSaveStatus(`分叉失败：${cleanIpcError(err, '未知错误')}`, { isError: true, persist: true });
    return null;
  }
}

async function sendMessageFromCanvas({ conversationId, text, forkFromMessageId = null, forkTitle = null } = {}) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return { ok: false, error: '消息内容不能为空' };

  let targetDraft = null;
  if (forkFromMessageId) {
    const fallbackTitle = (typeof forkTitle === 'string' && forkTitle.trim())
      ? forkTitle.trim()
      : trimmed.slice(0, 28);
    targetDraft = await forkFromCanvasNode({
      conversationId,
      messageId: forkFromMessageId,
      title: fallbackTitle,
      openInWorkspace: false,
    });
    if (!targetDraft) return { ok: false, error: '创建分叉失败' };
  } else {
    targetDraft = (conversationId && drafts.find(d => d.id === conversationId)) || currentDraft();
    if (!targetDraft) {
      const targetRoot = projectInfo?.rootPath || null;
      targetDraft = drafts.find(d => (
        !d.body?.trim() &&
        !d.plan?.length &&
        !(d.messages?.length) &&
        (!targetRoot || !d.projectRoot || d.projectRoot === targetRoot)
      ));
      if (!targetDraft) {
        targetDraft = {
          id: crypto.randomUUID(),
          body: '',
          mentions: [],
          messages: [],
          projectRoot: targetRoot,
          created: new Date().toISOString(),
          orderTs: Date.now(),
        };
        drafts.unshift(targetDraft);
      }
    }
  }

  canvasFocusConvId = targetDraft.id;
  if (active !== targetDraft.id) {
    openDraft(targetDraft);
  }

  const runId = targetDraft.runId || targetDraft.plan?.[0]?.runId || null;
  const extraDirectives = {
    goalMode: false,
    acpCommand: null,
    skillIds: [],
    attachments: [],
    fileReferences: [],
    runtimeMode: getEffectiveRuntimeMode(targetDraft),
    interactionMode: getEffectiveInteractionMode(targetDraft),
    autopilotMode: getEffectiveAutopilotMode(targetDraft),
  };

  if (isDuoModeValue(executionMode)) {
    const activeRunWf = activeRunDetail?.runId === runId ? activeRunDetail?.workflowSession : null;
    const isActiveDuoFollowUp = Boolean(
      runId &&
      isDuoModeValue(activeRunWf?.mode) &&
      !['completed', 'aborted', 'stopped'].includes(activeRunWf.phase),
    );
    if (!isActiveDuoFollowUp) {
      const validation = validateDuoSelection();
      if (!validation.ok) {
        targetDraft.error = validation.reason;
        displayDrafts({ skipAnimation: true });
        return { ok: false, error: validation.reason };
      }
      extraDirectives.duoConfig = validation.config;
    }
  }

  if (isConversationBusy(targetDraft)) {
    try {
      const res = await window.desktop.enqueueMessage({
        conversationId: targetDraft.id,
        content: trimmed,
        mentions: [],
        directives: extraDirectives,
        executionMode,
        team: team().map(a => a.id),
      });
      if (!res || res.ok === false) {
        throw new Error(res?.message || res?.reason || '后端未确认入队');
      }
      if (res.queue) targetDraft.queue = res.queue;
      if (res.execution) targetDraft.execution = res.execution;
      delete targetDraft.error;
      persistDrafts();
      displayDrafts({ skipAnimation: true });
      const pos = res.item?.position || res.queue?.items?.length || 1;
      showSaveStatus(`已加入队列 · 第 ${pos} 条`, { duration: 2200, priority: 'receipt', convId: targetDraft.id });
      return { ok: true, queued: true, conversationId: targetDraft.id };
    } catch (err) {
      const reason = cleanIpcError(err);
      targetDraft.error = `加入队列失败：${reason}`;
      displayDrafts({ skipAnimation: true });
      return { ok: false, error: reason };
    }
  }

  await ensureComposerModelPersisted();

  const useFollowUp = Boolean(runId && !['CANCELLED', 'CANCELLING'].includes(targetDraft.runStatus));
  if (!useFollowUp) {
    if (!targetDraft.body?.trim()) targetDraft.body = trimmed;
    if (!targetDraft.created) targetDraft.created = new Date().toISOString();
    if (!Number.isFinite(targetDraft.orderTs) || !targetDraft.messages?.length) {
      targetDraft.orderTs = Date.now();
    }
    hydratedConversations.add(targetDraft.id);
  }

  if (inspectedRunOverride?.conversationId === targetDraft.id) {
    inspectedRunOverride = null;
  }
  replyingConversations.add(targetDraft.id);
  replyingStartedAt.set(targetDraft.id, Date.now());
  targetDraft.isReplying = true;
  ensureLiveTurnState(targetDraft.id);
  delete targetDraft.error;

  const optId = `opt-${crypto.randomUUID()}`;
  if (!Array.isArray(targetDraft.messages)) targetDraft.messages = [];
  targetDraft.messages.push({
    id: optId,
    role: 'user',
    content: trimmed,
    mentions: [],
    metadata: {
      optimistic: true,
      kind: useFollowUp ? 'followup' : 'direct_user',
      ...(extraDirectives.runtimeMode ? { runtimeMode: extraDirectives.runtimeMode } : {}),
      ...(extraDirectives.interactionMode ? { interactionMode: extraDirectives.interactionMode } : {}),
    },
    created: new Date().toISOString(),
  });
  displayTeam();
  displayDrafts({ skipAnimation: true });

  void (async () => {
    try {
      if (useFollowUp) {
        const res = await window.desktop.sendFollowUp(
          runId,
          trimmed,
          team().map(a => a.id),
          [],
          executionMode,
          extraDirectives,
        );
        if (res?.run) {
          if (inspectedRunOverride?.conversationId === targetDraft.id) inspectedRunOverride = null;
          targetDraft.plan = res.run.tasks;
          targetDraft.messages = res.run.messages;
          targetDraft.approvals = res.run.approvals || [];
          targetDraft.questions = res.run.questions || [];
          targetDraft.runStatus = res.run.status || null;
          if (res.run.queue) targetDraft.queue = res.run.queue;
          if (Array.isArray(res.run.steers)) targetDraft.steers = mergeSteersById(targetDraft.steers, res.run.steers);
          if (res.run.execution) targetDraft.execution = res.run.execution;
          seedKnownMessageKeys(targetDraft);
        }
      } else {
        const res = await window.desktop.allocate(
          trimmed,
          team().map(a => a.id),
          crypto.randomUUID(),
          targetDraft.id,
          [],
          executionMode,
          extraDirectives,
        );
        if (res?.mode === 'direct') {
          targetDraft.messages = res.messages || targetDraft.messages || [];
          seedKnownMessageKeys(targetDraft);
        } else if (res?.cancelled) {
          targetDraft.plan = res.tasks || [];
          if (res.runId) targetDraft.runId = res.runId;
          if (Array.isArray(res.messages)) {
            targetDraft.messages = res.messages;
            seedKnownMessageKeys(targetDraft);
          }
        } else {
          const plan = Array.isArray(res) ? res : (res?.tasks || []);
          targetDraft.plan = plan;
          targetDraft.runId = res?.runId || plan[0]?.runId || null;
          if (res?.messages) {
            targetDraft.messages = res.messages;
            seedKnownMessageKeys(targetDraft);
          }
        }
      }
    } catch (error) {
      if (Array.isArray(targetDraft.messages)) {
        targetDraft.messages = targetDraft.messages.filter(m => m.id !== optId && !m.metadata?.optimistic);
      }
      const msg = String(error?.message || '');
      if (msg.includes('MENTION_AGENT_UNAVAILABLE') || msg.includes('禁止静默替换')) {
        targetDraft.error = msg.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
      } else if (/SUPERVISOR_(MODEL|KEY)_REQUIRED/.test(msg)) {
        targetDraft.error = '请先在「⚙ 设置 → 模型与提供方」中配置模型 ID 与 API Key。';
      } else {
        const prefix = useFollowUp ? '指令失败：' : '规划失败：';
        targetDraft.error = `${prefix}${msg.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')}`;
      }
    } finally {
      clearConversationReplyingState(targetDraft.id, targetDraft);
      if (!useFollowUp && !targetDraft.runId) {
        await refreshQueueState(targetDraft.id);
      }
      persistDrafts();
      displayTeam();
      displayDrafts({ skipAnimation: currentView !== 'workspace', scrollToBottom: currentView === 'workspace' && active === targetDraft.id });
      await refreshActiveRun();
    }
  })();

  return {
    ok: true,
    conversationId: targetDraft.id,
    optimisticMessageId: optId,
    liveNodeId: `live:${targetDraft.id}`,
  };
}

function ensureConversationCanvas() {
  if (!conversationCanvas && typeof window.OrcaConversationCanvas?.createConversationCanvas === 'function') {
    conversationCanvas = window.OrcaConversationCanvas.createConversationCanvas({
      getConversations: () => drafts,
      getActiveConversationId: () => active,
      getReplyingIds: () => replyingConversations,
      getLiveTurns: () => liveTurnByConv,
      isConversationBusy: convId => isConversationBusy(drafts.find(d => d.id === convId)),
      onOpenNodeInChat: jumpToConversationMessage,
      onForkNode: forkFromCanvasNode,
      onSendMessage: sendMessageFromCanvas,
      onStopConversation: stopConversationById,
      onDeleteBranch: (convId, anchorBtn) => {
        const targetDraft = drafts.find(d => d.id === convId);
        if (targetDraft) void deleteConversationFromSidebar(targetDraft, anchorBtn);
        return false;
      },
      onCloseCanvas: () => switchView('workspace'),
      onCopyText: copyToClipboard,
      prefersReducedMotion,
    });
  }
  return conversationCanvas;
}

function hideChatAnchors() {
  if (chatAnchorRafId && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(chatAnchorRafId);
    chatAnchorRafId = 0;
  }
  const rail = el('chat-anchor-rail');
  const popover = el('chat-anchor-popover');
  const ticks = el('chat-anchor-ticks');
  const workspacePane = el('view-workspace');
  if (rail) rail.classList.add('hidden');
  if (popover) {
    popover.classList.remove('is-open');
    popover.classList.add('hidden');
    popover.setAttribute('aria-hidden', 'true');
  }
  if (ticks && ticks.childNodes.length) ticks.replaceChildren();
  if (workspacePane) workspacePane.classList.remove('has-chat-anchors');
  chatAnchors = [];
  chatAnchorsSig = '';
  chatAnchorHoveredIndex = -1;
  chatAnchorInViewSet = new Set();
  chatAnchorStyledIndices = new Set();
}

function applyChatAnchorTickStyles() {
  const ticksEl = el('chat-anchor-ticks');
  if (!ticksEl) return;
  const children = ticksEl.children;
  const total = children.length;
  if (!total) {
    chatAnchorStyledIndices.clear();
    return;
  }

  const nextStyled = new Set();
  for (const idx of chatAnchorInViewSet) {
    if (idx >= 0 && idx < total) nextStyled.add(idx);
  }
  if (chatAnchorHoveredIndex >= 0 && chatAnchorHoveredIndex < total) {
    for (let d = -2; d <= 2; d++) {
      const idx = chatAnchorHoveredIndex + d;
      if (idx >= 0 && idx < total) nextStyled.add(idx);
    }
  }

  const dirty = new Set(chatAnchorStyledIndices);
  for (const idx of nextStyled) dirty.add(idx);

  for (const i of dirty) {
    if (i < 0 || i >= total) continue;
    const btn = children[i];
    if (!btn) continue;
    const inView = chatAnchorInViewSet.has(i);
    const hovered = i === chatAnchorHoveredIndex;
    btn.classList.toggle('is-in-view', inView);
    btn.classList.toggle('is-hovered', hovered);
    if (inView) btn.setAttribute('aria-current', 'true');
    else btn.removeAttribute('aria-current');
    const widthPx = workspaceNavApi
      ? workspaceNavApi.computeTickWidth(i, chatAnchorHoveredIndex, chatAnchorInViewSet)
      : (hovered ? 24 : (inView ? 15 : 10));
    if (widthPx === 10) {
      btn.style.removeProperty('--tick-w');
    } else {
      btn.style.setProperty('--tick-w', `${widthPx}px`);
    }
  }
  chatAnchorStyledIndices = nextStyled;
}

function positionChatAnchorPopover(index) {
  const railEl = el('chat-anchor-rail');
  const ticksEl = el('chat-anchor-ticks');
  const popover = el('chat-anchor-popover');
  const wsEl = el('view-workspace');
  const titleEl = el('chat-anchor-popover-title');
  const bodyEl = el('chat-anchor-popover-body');
  const anchor = chatAnchors[index];
  const btn = ticksEl?.children?.[index];
  if (!railEl || !ticksEl || !popover || !wsEl || !anchor || !btn) return;

  if (titleEl) titleEl.textContent = anchor.title || '';
  if (bodyEl) bodyEl.textContent = anchor.preview || '';

  popover.classList.remove('hidden');
  popover.setAttribute('aria-hidden', 'false');

  const railRect = railEl.getBoundingClientRect();
  const tickRect = btn.getBoundingClientRect();
  const wsRect = wsEl.getBoundingClientRect();
  const popH = popover.offsetHeight || 96;
  const dockEl = wsEl.querySelector('.composer-dock');
  const dockReserve = dockEl ? Math.max(96, Math.min(dockEl.offsetHeight + 12, wsRect.height * 0.45)) : 96;

  const rawTop = (tickRect.top + tickRect.height / 2) - railRect.top - popH / 2;
  const minTop = (wsRect.top + 12) - railRect.top;
  const maxTop = Math.max(minTop, (wsRect.bottom - dockReserve - popH) - railRect.top);
  popover.style.top = `${Math.round(Math.max(minTop, Math.min(maxTop, rawTop)))}px`;
  popover.classList.add('is-open');
}

function setChatAnchorHover(index) {
  const next = Number.isInteger(index) && index >= 0 && index < chatAnchors.length ? index : -1;
  chatAnchorHoveredIndex = next;
  applyChatAnchorTickStyles();
  const popover = el('chat-anchor-popover');
  if (next >= 0) {
    positionChatAnchorPopover(next);
  } else if (popover) {
    popover.classList.remove('is-open');
    popover.classList.add('hidden');
    popover.setAttribute('aria-hidden', 'true');
  }
}

function syncChatAnchorActive() {
  if (currentView !== 'workspace' || !chatAnchors.length) return;
  const scroller = el('timeline-scroll');
  const turnsWrap = el('conversation-turns');
  const ticksEl = el('chat-anchor-ticks');
  if (!scroller || !turnsWrap || !ticksEl) return;

  let nodeByKey = activeTurnNodesByKey;
  if (!nodeByKey || nodeByKey.size !== turnsWrap.childElementCount) {
    nodeByKey = new Map();
    for (const child of turnsWrap.children) {
      if (child.dataset?.renderKey) {
        nodeByKey.set(child.dataset.renderKey, child);
      }
    }
    activeTurnNodesByKey = nodeByKey;
  }

  const scrollerRect = scroller.getBoundingClientRect();
  const scrollTop = scroller.scrollTop;
  const viewportBottom = scrollTop + scroller.clientHeight;
  const liveBox = el('conversation-live-turn');
  const liveVisible = Boolean(liveBox && !liveBox.classList.contains('hidden'));
  const liveBottom = liveVisible ? (scrollTop + (liveBox.getBoundingClientRect().bottom - scrollerRect.top)) : null;

  const readRange = idx => {
    const anchor = chatAnchors[idx];
    const startNode = anchor ? nodeByKey.get(anchor.renderKey) : null;
    if (!startNode) return { start: 0, end: 0 };
    const endNode = nodeByKey.get(anchor.endRenderKey) || startNode;
    const start = scrollTop + (startNode.getBoundingClientRect().top - scrollerRect.top);
    let end = scrollTop + ((endNode || startNode).getBoundingClientRect().bottom - scrollerRect.top);
    if (anchor.hasLiveTail && liveBottom !== null && liveBottom > end) {
      end = liveBottom;
    }
    return { start, end };
  };

  let inView;
  // Find contiguous slice of anchors that are currently mounted in #conversation-turns
  let mountedStart = 0;
  let mountedEnd = chatAnchors.length - 1;
  if (chatAnchors.length > 0 && (!nodeByKey.has(chatAnchors[0].renderKey) || !nodeByKey.has(chatAnchors[mountedEnd].renderKey))) {
    mountedStart = -1;
    mountedEnd = -1;
    for (let i = 0; i < chatAnchors.length; i++) {
      if (nodeByKey.has(chatAnchors[i].renderKey)) {
        if (mountedStart === -1) mountedStart = i;
        mountedEnd = i;
      } else if (mountedStart !== -1) {
        break;
      }
    }
  }
  if (mountedStart < 0 || mountedEnd < mountedStart) {
    inView = [];
  } else if ((mountedEnd - mountedStart + 1) <= 24 && mountedStart === 0 && mountedEnd === chatAnchors.length - 1) {
    const ranges = chatAnchors.map((_a, idx) => readRange(idx));
    inView = workspaceNavApi
      ? workspaceNavApi.computeInViewAnchorIndices(ranges, scrollTop, viewportBottom)
      : (ranges.length ? [0] : []);
  } else {
    // O(log N) binary search over mounted vertically-ordered conversation turns
    let lo = mountedStart;
    let hi = mountedEnd;
    let firstCandidate = mountedEnd + 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const r = readRange(mid);
      if (r.end > scrollTop + 8) {
        firstCandidate = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    inView = [];
    for (let i = firstCandidate; i <= mountedEnd; i++) {
      const r = readRange(i);
      if (r.start >= viewportBottom - 8) break;
      if (r.end > scrollTop + 8) inView.push(i);
    }
    if (!inView.length) {
      if (firstCandidate > mountedEnd) inView = [mountedEnd];
      else if (firstCandidate <= mountedStart) inView = [mountedStart];
      else {
        const midY = (scrollTop + viewportBottom) / 2;
        const prevR = readRange(firstCandidate - 1);
        const curR = readRange(firstCandidate);
        const prevDist = Math.abs((prevR.start + prevR.end) / 2 - midY);
        const curDist = Math.abs((curR.start + curR.end) / 2 - midY);
        inView = [prevDist <= curDist ? (firstCandidate - 1) : firstCandidate];
      }
    }
  }

  chatAnchorInViewSet = new Set(inView);
  applyChatAnchorTickStyles();

  if (ticksEl.scrollHeight > ticksEl.clientHeight && chatAnchorHoveredIndex < 0 && inView.length) {
    const activeBtn = ticksEl.children[inView[0]];
    if (activeBtn) {
      const btnTop = activeBtn.offsetTop;
      const btnBottom = btnTop + activeBtn.offsetHeight;
      if (btnTop < ticksEl.scrollTop + 4) {
        ticksEl.scrollTop = Math.max(0, btnTop - 8);
      } else if (btnBottom > ticksEl.scrollTop + ticksEl.clientHeight - 4) {
        ticksEl.scrollTop = btnBottom - ticksEl.clientHeight + 8;
      }
    }
  }
}

function scheduleChatAnchorActiveSync() {
  if (currentView !== 'workspace' || !chatAnchors.length) return;
  if (typeof requestAnimationFrame !== 'function') {
    syncChatAnchorActive();
    return;
  }
  if (chatAnchorRafId) return;
  chatAnchorRafId = requestAnimationFrame(() => {
    chatAnchorRafId = 0;
    syncChatAnchorActive();
  });
}

function mountTurnPageForKey(draft, renderKey, offsetPx = 18) {
  const turnsWrap = el('conversation-turns');
  const scroller = el('timeline-scroll');
  if (!draft || !turnsWrap || !renderKey) return { card: null, repaged: false };
  const existing = activeTurnNodesByKey.get(renderKey)
    || turnsWrap.querySelector(`[data-render-key="${CSS.escape(renderKey)}"]`);
  if (existing) return { card: existing, repaged: false };
  const msgs = getEffectiveMessages(draft);
  const msgIdx = msgs.findIndex((m, idx) => getMessageRenderKey(m, idx) === renderKey);
  if (msgIdx < 0) return { card: null, repaged: false };
  resolveTurnPage(draft, msgs.length, { targetIndex: msgIdx });
  workspaceScrollStateByConv.set(draft.id, { scrollTop: 0, atBottom: false, anchorRenderKey: renderKey, anchorOffsetPx: offsetPx });
  renderConversationTurns(draft, { skipAnimation: true, forceReconcile: true, suppressReadingAnchor: true });
  const mounted = activeTurnNodesByKey.get(renderKey)
    || turnsWrap.querySelector(`[data-render-key="${CSS.escape(renderKey)}"]`);
  if (mounted && scroller) {
    const computeTop = () => Math.max(
      0,
      scroller.scrollTop + (mounted.getBoundingClientRect().top - scroller.getBoundingClientRect().top) - offsetPx,
    );
    const targetTop = computeTop();
    const seq = ++workspaceScrollRestoreSeq;
    suppressWorkspaceScrollSave = true;
    scroller.scrollTop = targetTop;
    workspaceScrollTopByConv.set(draft.id, targetTop);
    workspaceScrollStateByConv.set(draft.id, { scrollTop: targetTop, atBottom: false, anchorRenderKey: renderKey, anchorOffsetPx: offsetPx });
    requestAnimationFrame(() => {
      if (seq !== workspaceScrollRestoreSeq) return;
      if (currentView === 'workspace' && active === draft.id && mounted.isConnected) {
        const settledTop = computeTop();
        if (Math.abs(scroller.scrollTop - settledTop) > 1) scroller.scrollTop = settledTop;
        workspaceScrollTopByConv.set(draft.id, scroller.scrollTop);
        scheduleChatAnchorActiveSync();
      }
      suppressWorkspaceScrollSave = false;
    });
  }
  return { card: mounted, repaged: true };
}

function jumpToChatAnchor(index) {
  const anchor = chatAnchors[index];
  const scroller = el('timeline-scroll');
  const turnsWrap = el('conversation-turns');
  const draft = currentDraft();
  if (!anchor || !scroller || !turnsWrap || !draft) return;

  const { card: targetEl, repaged } = mountTurnPageForKey(draft, anchor.renderKey, 18);
  if (!targetEl) return;

  if (chatAnchorFlashTimer) {
    clearTimeout(chatAnchorFlashTimer);
    chatAnchorFlashTimer = null;
  }
  if (chatAnchorFlashedEl) {
    chatAnchorFlashedEl.classList.remove('anchor-jump-highlight');
    chatAnchorFlashedEl = null;
  }
  void targetEl.offsetWidth;
  targetEl.classList.add('anchor-jump-highlight');
  chatAnchorFlashedEl = targetEl;
  chatAnchorFlashTimer = setTimeout(() => {
    targetEl.classList.remove('anchor-jump-highlight');
    if (chatAnchorFlashedEl === targetEl) chatAnchorFlashedEl = null;
    chatAnchorFlashTimer = null;
  }, 900);

  if (!repaged) {
    const scrollerRect = scroller.getBoundingClientRect();
    const targetRect = targetEl.getBoundingClientRect();
    const targetTop = Math.max(0, scroller.scrollTop + (targetRect.top - scrollerRect.top) - 18);
    scroller.scrollTo({ top: targetTop, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    scheduleChatAnchorActiveSync();
  }
}

function renderChatAnchors(draft) {
  const rail = el('chat-anchor-rail');
  const ticksEl = el('chat-anchor-ticks');
  const workspacePane = el('view-workspace');
  const processFeed = el('process-feed');
  if (!rail || !ticksEl || !workspacePane) return;
  if (!draft || currentView !== 'workspace' || processFeed?.classList.contains('hidden')) {
    hideChatAnchors();
    return;
  }

  const meta = buildTurnRenderMeta(draft);
  const liveTurn = isDraftReplying(draft) ? (liveTurnByConv.get(draft.id) || null) : null;
  const liveSig = liveTurn ? `${liveTurn.stageLabel || ''}\0${(liveTurn.replyText || '').slice(0, 240)}` : '';
  const cached = chatAnchorCacheByConv.get(draft.id);
  const cacheHit = Boolean(cached && cached.liveSig === liveSig && turnRenderMetaMatches(cached.meta, meta));

  let anchors;
  let sig;
  let buttons = null;
  if (cacheHit) {
    anchors = cached.anchors;
    sig = cached.sig;
    buttons = cached.buttons || null;
    chatAnchorCacheByConv.delete(draft.id);
    chatAnchorCacheByConv.set(draft.id, cached);
  } else {
    anchors = workspaceNavApi
      ? workspaceNavApi.buildChatAnchors(getEffectiveMessages(draft), getMessageRenderKey, liveTurn)
      : [];
    sig = anchors.length >= 2
      ? anchors.map(a => `${a.renderKey}\0${a.endRenderKey}\0${a.title}\0${a.preview}\0${a.hasLiveTail ? 1 : 0}`).join('\n')
      : '';
  }

  if (anchors.length < 2) {
    hideChatAnchors();
    return;
  }

  rail.classList.remove('hidden');
  workspacePane.classList.add('has-chat-anchors');

  if (sig !== chatAnchorsSig) {
    chatAnchorsSig = sig;
    chatAnchors = anchors;
    if (!buttons) {
      buttons = anchors.map(anchor => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chat-anchor-tick';
        btn.dataset.anchorIndex = String(anchor.index);
        btn.dataset.renderKey = anchor.renderKey;
        btn.setAttribute('aria-label', `跳转到第 ${anchor.index + 1} 轮：${anchor.title}`);
        const bar = document.createElement('span');
        bar.className = 'chat-anchor-bar';
        bar.setAttribute('aria-hidden', 'true');
        btn.append(bar);
        return btn;
      });
    } else {
      for (const btn of buttons) {
        if (btn.classList.contains('is-in-view') || btn.classList.contains('is-hovered')) {
          btn.classList.remove('is-in-view', 'is-hovered');
          btn.removeAttribute('aria-current');
          btn.style.removeProperty('--tick-w');
        }
      }
    }
    ticksEl.replaceChildren(...buttons);
    chatAnchorStyledIndices = new Set();
    if (meta.messagesLen > 0) {
      if (chatAnchorCacheByConv.size >= CONVERSATION_TURN_CACHE_MAX && !chatAnchorCacheByConv.has(draft.id)) {
        const oldestKey = chatAnchorCacheByConv.keys().next().value;
        if (oldestKey !== undefined) chatAnchorCacheByConv.delete(oldestKey);
      }
      chatAnchorCacheByConv.set(draft.id, { meta, liveSig, anchors, sig, buttons });
    }
    if (chatAnchorHoveredIndex >= anchors.length) {
      setChatAnchorHover(-1);
    } else if (chatAnchorHoveredIndex >= 0) {
      positionChatAnchorPopover(chatAnchorHoveredIndex);
    }
  }
  scheduleChatAnchorActiveSync();
}

(function initChatAnchorEvents() {
  const ticksEl = el('chat-anchor-ticks');
  if (!ticksEl) return;

  const findIndex = target => {
    const btn = target instanceof Element ? target.closest('.chat-anchor-tick') : null;
    if (!btn || !ticksEl.contains(btn)) return -1;
    const idx = Number(btn.dataset.anchorIndex);
    return Number.isInteger(idx) ? idx : -1;
  };

  ticksEl.addEventListener('pointermove', e => {
    const idx = findIndex(e.target);
    if (idx >= 0 && idx !== chatAnchorHoveredIndex) {
      setChatAnchorHover(idx);
    }
  });
  ticksEl.addEventListener('mouseover', e => {
    const idx = findIndex(e.target);
    if (idx >= 0 && idx !== chatAnchorHoveredIndex) {
      setChatAnchorHover(idx);
    }
  });
  ticksEl.addEventListener('pointerleave', () => {
    setChatAnchorHover(-1);
  });
  ticksEl.addEventListener('focusin', e => {
    const idx = findIndex(e.target);
    if (idx >= 0) setChatAnchorHover(idx);
  });
  ticksEl.addEventListener('focusout', e => {
    if (!ticksEl.contains(e.relatedTarget)) {
      setChatAnchorHover(-1);
    }
  });
  ticksEl.addEventListener('click', e => {
    const idx = findIndex(e.target);
    if (idx >= 0) jumpToChatAnchor(idx);
  });
})();

function buildTurnRenderMeta(draft) {
  const msgs = Array.isArray(draft?.messages) ? draft.messages : null;
  const len = msgs ? msgs.length : 0;
  const first = len > 0 ? msgs[0] : null;
  const last = len > 0 ? msgs[len - 1] : null;
  return {
    convId: draft?.id || null,
    messagesLen: len,
    firstKey: first ? getMessageRenderKey(first, 0) : '',
    lastKey: last ? getMessageRenderKey(last, len - 1) : '',
    lastBodySig: last ? computeMessageBodySig(last, draft) : '',
    hasRunSurface: Boolean(draft?.plan?.length || draft?.runId || draft?.workflowSession),
    isReplying: isDraftReplying(draft),
    steersSig: Array.isArray(draft?.steers) ? draft.steers.map(s => `${s.id}:${s.deliveryStatus || ''}`).join('|') : '',
  };
}

function turnRenderMetaMatches(a, b) {
  return Boolean(
    a && b
    && a.convId === b.convId
    && a.messagesLen > 0 && a.messagesLen === b.messagesLen
    && a.firstKey === b.firstKey
    && a.lastKey === b.lastKey
    && a.lastBodySig === b.lastBodySig
    && a.hasRunSurface === b.hasRunSurface
    && a.isReplying === b.isReplying
    && a.steersSig === b.steersSig,
  );
}

function resolveTurnPage(draft, totalLen, { targetIndex = null, resetToTail = false } = {}) {
  if (!draft?.id || totalLen <= 0) {
    return { mode: 'tail', start: 0, end: 0 };
  }
  if (totalLen <= TURN_PAGE_THRESHOLD) {
    const full = { mode: 'tail', start: 0, end: totalLen };
    turnPageByConv.set(draft.id, full);
    return full;
  }
  if (resetToTail) {
    const tail = { mode: 'tail', start: Math.max(0, totalLen - TURN_PAGE_SIZE), end: totalLen };
    turnPageByConv.set(draft.id, tail);
    return tail;
  }
  if (Number.isInteger(targetIndex) && targetIndex >= 0 && targetIndex < totalLen) {
    const start = Math.max(0, Math.min(totalLen - TURN_PAGE_SIZE, targetIndex - 10));
    const end = Math.min(totalLen, start + TURN_PAGE_SIZE);
    const anchored = { mode: end >= totalLen ? 'tail' : 'anchor', start, end };
    turnPageByConv.set(draft.id, anchored);
    return anchored;
  }
  let page = turnPageByConv.get(draft.id);
  if (!page) {
    page = { mode: 'tail', start: Math.max(0, totalLen - TURN_PAGE_SIZE), end: totalLen };
    turnPageByConv.set(draft.id, page);
    return page;
  }
  if (page.mode === 'tail') {
    page.end = totalLen;
    page.start = Math.min(page.start, Math.max(0, totalLen - TURN_PAGE_SIZE));
  } else {
    page.end = Math.min(totalLen, Math.max(page.end, Math.min(totalLen, page.start + TURN_PAGE_SIZE)));
    page.start = Math.max(0, Math.min(page.start, Math.max(0, page.end - TURN_PAGE_SIZE)));
    if (page.end >= totalLen) page.mode = 'tail';
  }
  return page;
}

function syncTurnPaginationBars(draft, page, totalLen) {
  const wrap = el('conversation-turns');
  if (!wrap || !wrap.parentElement) return;
  const start = page ? page.start : 0;
  const remainingNewer = page && totalLen > page.end ? (totalLen - page.end) : 0;

  let olderBar = el('turn-window-older-bar');
  if (!draft || start <= 0) {
    olderBar?.classList.add('hidden');
  } else {
    if (!olderBar) {
      olderBar = document.createElement('div');
      olderBar.id = 'turn-window-older-bar';
      olderBar.className = 'turn-window-older-bar';
      olderBar.style.cssText = 'display:flex;justify-content:center;padding:6px 0 10px;';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-secondary small';
      btn.onclick = () => {
        const cur = currentDraft();
        const p = cur && renderedConversationId === cur.id ? turnPageByConv.get(cur.id) : null;
        if (!p || p.start <= 0) return;
        p.start = Math.max(0, p.start - TURN_PAGE_SIZE);
        renderConversationTurns(cur, { skipAnimation: true, forceReconcile: true });
      };
      olderBar._btn = btn;
      olderBar.append(btn);
      wrap.parentElement.insertBefore(olderBar, wrap);
    }
    olderBar.classList.remove('hidden');
    setNodeTextIfChanged(olderBar._btn, `显示更早消息（还有 ${start} 条）`);
  }

  let newerBar = el('turn-window-newer-bar');
  if (!draft || remainingNewer <= 0) {
    newerBar?.classList.add('hidden');
  } else {
    if (!newerBar) {
      newerBar = document.createElement('div');
      newerBar.id = 'turn-window-newer-bar';
      newerBar.className = 'turn-window-newer-bar';
      newerBar.style.cssText = 'display:flex;justify-content:center;gap:8px;padding:10px 0 6px;';
      const loadNewerBtn = document.createElement('button');
      loadNewerBtn.type = 'button';
      loadNewerBtn.className = 'btn-secondary small';
      loadNewerBtn.dataset.action = 'load-newer';
      loadNewerBtn.onclick = () => {
        const cur = currentDraft();
        if (!cur || renderedConversationId !== cur.id) return;
        const total = getEffectiveMessages(cur).length;
        const p = turnPageByConv.get(cur.id);
        if (!p || p.end >= total) return;
        p.end = Math.min(total, p.end + TURN_PAGE_SIZE);
        if (p.end >= total) p.mode = 'tail';
        renderConversationTurns(cur, { skipAnimation: true, forceReconcile: true });
      };
      const jumpLatestBtn = document.createElement('button');
      jumpLatestBtn.type = 'button';
      jumpLatestBtn.className = 'btn-primary small';
      jumpLatestBtn.dataset.action = 'jump-latest';
      jumpLatestBtn.textContent = '回到最新';
      jumpLatestBtn.onclick = () => {
        const cur = currentDraft();
        if (!cur || renderedConversationId !== cur.id) return;
        const total = getEffectiveMessages(cur).length;
        resolveTurnPage(cur, total, { resetToTail: true });
        renderConversationTurns(cur, { skipAnimation: true, forceReconcile: true, suppressReadingAnchor: true });
        const scroller = el('timeline-scroll');
        if (scroller) {
          scroller.scrollTop = scroller.scrollHeight;
          workspaceScrollTopByConv.set(cur.id, scroller.scrollTop);
          workspaceScrollStateByConv.set(cur.id, { scrollTop: scroller.scrollTop, atBottom: true, anchorRenderKey: null, anchorOffsetPx: 0 });
          scheduleChatAnchorActiveSync();
        }
      };
      newerBar._loadBtn = loadNewerBtn;
      newerBar.append(loadNewerBtn, jumpLatestBtn);
      wrap.parentElement.insertBefore(newerBar, wrap.nextSibling);
    }
    newerBar.classList.remove('hidden');
    setNodeTextIfChanged(newerBar._loadBtn, `加载后续消息（还有 ${remainingNewer} 条）`);
  }
}

function parkCurrentConversationTurns() {
  const wrap = el('conversation-turns');
  const prevConvId = renderedConversationId;
  if (!wrap) return;
  const prevSuppress = suppressWorkspaceScrollSave;
  suppressWorkspaceScrollSave = true;
  try {
    const count = wrap.childElementCount;
    if (prevConvId && count > 0 && count <= CONVERSATION_TURN_CACHE_MAX_NODES && drafts.some(d => d.id === prevConvId)) {
      if (editingMessageId) {
        const editingCard = wrap.querySelector('.turn-item.is-editing');
        if (editingCard && editingCard._msgRef) {
          renderMessageBodyInto(editingCard, editingCard._msgRef);
        }
      }
      if (chatAnchorFlashedEl) {
        chatAnchorFlashedEl.classList.remove('anchor-jump-highlight');
        chatAnchorFlashedEl = null;
      }
      const byKey = activeTurnNodesByKey.size === count ? activeTurnNodesByKey : new Map();
      if (byKey.size !== count) {
        for (const child of wrap.children) {
          if (child.dataset?.renderKey) byKey.set(child.dataset.renderKey, child);
        }
      }
      const range = document.createRange();
      range.selectNodeContents(wrap);
      const fragment = range.extractContents();
      const meta = lastRenderedTurnMeta?.convId === prevConvId ? lastRenderedTurnMeta : null;
      const page = turnPageByConv.get(prevConvId);
      evictConversationTurnCacheEntry(prevConvId);
      while (
        conversationTurnCache.size >= CONVERSATION_TURN_CACHE_MAX
        || (parkedTurnNodeCount + count > CONVERSATION_TURN_CACHE_MAX_NODES && conversationTurnCache.size > 0)
      ) {
        const oldestKey = conversationTurnCache.keys().next().value;
        if (oldestKey === undefined) break;
        evictConversationTurnCacheEntry(oldestKey);
      }
      conversationTurnCache.set(prevConvId, {
        fragment,
        byKey,
        nodeCount: count,
        meta,
        pageMode: page ? page.mode : 'tail',
        pageStart: page ? page.start : 0,
        pageEnd: page ? page.end : count,
      });
      parkedTurnNodeCount += count;
    } else if (wrap.childNodes.length) {
      releaseTurnNodeRefs(wrap.children);
      wrap.replaceChildren();
    }
    activeTurnNodesByKey = new Map();
    lastRenderedTurnMeta = null;
  } finally {
    suppressWorkspaceScrollSave = prevSuppress;
  }
}

function renderConversationTurns(draft, opts = {}) {
  const wrap = el('conversation-turns');
  const scroller = el('timeline-scroll');
  const isThreadSwitch = renderedConversationId !== draft.id;
  const wantsExplicitTail = Boolean(opts.scrollToBottom && active === draft.id && !isViewingHistoricalRun(draft));
  const prevPageBeforeRender = turnPageByConv.get(draft.id);
  const wasNearBottom = (!isThreadSwitch && scroller && (!prevPageBeforeRender || prevPageBeforeRender.mode === 'tail'))
    ? isTimelineNearBottom(scroller)
    : false;
  const readingAnchor = (
    !isThreadSwitch
    && !opts.suppressReadingAnchor
    && scroller
    && !wasNearBottom
    && !wantsExplicitTail
    && wrap.childElementCount > 0
  )
    ? captureTimelineReadingAnchor(scroller, wrap)
    : null;
  const nextMeta = buildTurnRenderMeta(draft);

  if (isThreadSwitch) {
    parkCurrentConversationTurns();
    renderedConversationId = draft.id;
    editingMessageId = null;
    inlineEditDrafts.clear();

    const cached = conversationTurnCache.get(draft.id);
    if (cached) {
      conversationTurnCache.delete(draft.id);
      parkedTurnNodeCount = Math.max(0, parkedTurnNodeCount - (cached.nodeCount || 0));
      const prevSuppress = suppressWorkspaceScrollSave;
      suppressWorkspaceScrollSave = true;
      try {
        wrap.appendChild(cached.fragment);
      } finally {
        suppressWorkspaceScrollSave = prevSuppress;
      }
      activeTurnNodesByKey = cached.byKey || new Map();

      const totalApprox = nextMeta.hasRunSurface ? getEffectiveMessages(draft).length : nextMeta.messagesLen;
      const resetCachedToTail = Boolean(wantsExplicitTail && cached.pageMode === 'anchor');
      const expectedPage = resolveTurnPage(draft, totalApprox, { resetToTail: resetCachedToTail });
      if (
        !opts.forceReconcile
        && !resetCachedToTail
        && turnRenderMetaMatches(cached.meta, nextMeta)
        && cached.pageMode === expectedPage.mode
        && cached.pageStart === expectedPage.start
        && cached.pageEnd === expectedPage.end
      ) {
        lastRenderedTurnMeta = nextMeta;
        hydratedConversations.add(draft.id);
        syncTurnPaginationBars(draft, expectedPage, totalApprox);
        renderChatAnchors(draft);
        return;
      }
    }
  } else if (
    !opts.forceReconcile
    && !editingMessageId
    && !(wantsExplicitTail && prevPageBeforeRender?.mode === 'anchor')
    && turnRenderMetaMatches(lastRenderedTurnMeta, nextMeta)
  ) {
    const effectiveTotalLen = nextMeta.hasRunSurface ? getEffectiveMessages(draft).length : nextMeta.messagesLen;
    syncTurnPaginationBars(draft, prevPageBeforeRender, effectiveTotalLen);
    renderChatAnchors(draft);
    return;
  }

  const allMessages = getEffectiveMessages(draft);
  const resetToTail = Boolean(wantsExplicitTail && prevPageBeforeRender?.mode === 'anchor');
  const page = resolveTurnPage(draft, allMessages.length, { resetToTail });
  const messages = (page.start === 0 && page.end >= allMessages.length)
    ? allMessages
    : allMessages.slice(page.start, page.end);

  let knownKeys = knownMessageKeysByConv.get(draft.id);
  const wasHydrated = hydratedConversations.has(draft.id);
  if (!knownKeys) {
    knownKeys = new Set();
    knownMessageKeysByConv.set(draft.id, knownKeys);
  }

  const canAnimateNew = !isThreadSwitch && !opts.skipAnimation && wasHydrated && !prefersReducedMotion();

  const existingByKey = activeTurnNodesByKey.size === wrap.childElementCount
    ? new Map(activeTurnNodesByKey)
    : new Map();
  if (existingByKey.size !== wrap.childElementCount) {
    existingByKey.clear();
    for (const child of wrap.children) {
      if (child.dataset?.renderKey) {
        existingByKey.set(child.dataset.renderKey, child);
      }
    }
  }

  const pendingNode = existingByKey.get('pending-body');
  const pendingContent = pendingNode?._msgRef?.content ?? null;

  const desiredNodes = [];
  const nextKeySet = new Set();
  const nextNodeByKey = new Map();
  let addedBrandNew = false;

  messages.forEach((msg, sliceIdx) => {
    const idx = page.start + sliceIdx;
    const key = getMessageRenderKey(msg, idx);
    nextKeySet.add(key);
    const isUser = msg.role === 'user';
    const isEditingThis = Boolean(isUser && msg.id && editingMessageId === msg.id);
    const bodySig = computeMessageBodySig(msg, draft);

    let card = existingByKey.get(key);
    if (!card) {
      card = createTurnNode(draft, msg, key);
      card.dataset.bodySig = bodySig;
      if (isEditingThis) renderInlineEditorInto(card);
      else renderMessageBodyInto(card, msg);
      updateTurnChrome(card, msg);

      const promotedFromPending = Boolean(
        isUser && msg.id && pendingContent !== null && msg.content === pendingContent,
      );
      const isBrandNew = !knownKeys.has(key) && !promotedFromPending;
      if (isBrandNew) addedBrandNew = true;
      if (isBrandNew && canAnimateNew) {
        card.classList.add('turn-enter');
        const cleanup = () => card.classList.remove('turn-enter');
        card.addEventListener('animationend', cleanup, { once: true });
        setTimeout(cleanup, 260);
      }
    } else {
      card._msgRef = msg;
      card._draftRef = draft;
      if (msg.id && card.dataset.messageId !== msg.id) card.dataset.messageId = msg.id;

      if (isEditingThis) {
        if (card.dataset.editing === '1') {
          if (card._resendBtn) card._resendBtn.disabled = isDraftReplying(draft);
        } else {
          renderInlineEditorInto(card);
        }
      } else {
        if (card.dataset.editing === '1') {
          card.dataset.bodySig = bodySig;
          renderMessageBodyInto(card, msg);
        } else if (card.dataset.bodySig !== bodySig) {
          card.dataset.bodySig = bodySig;
          renderMessageBodyInto(card, msg);
        }
      }
      updateTurnChrome(card, msg);
    }

    nextNodeByKey.set(key, card);
    desiredNodes.push(card);
  });

  // Remove stale or out-of-page nodes and release object references for GC
  for (const [key, node] of existingByKey.entries()) {
    if (!nextKeySet.has(key)) {
      node._msgRef = null;
      node._draftRef = null;
      node.remove();
    }
  }

  let cursor = wrap.firstElementChild;
  for (const node of desiredNodes) {
    if (node !== cursor) {
      wrap.insertBefore(node, cursor);
    } else {
      cursor = cursor.nextElementSibling;
    }
  }

  activeTurnNodesByKey = nextNodeByKey;
  lastRenderedTurnMeta = editingMessageId ? null : nextMeta;
  syncTurnPaginationBars(draft, page, allMessages.length);

  for (const k of nextKeySet) knownKeys.add(k);
  hydratedConversations.add(draft.id);

  if (scroller && wantsExplicitTail && page.mode === 'tail') {
    const scheduledConvId = draft.id;
    const seq = ++workspaceScrollRestoreSeq;
    suppressWorkspaceScrollSave = true;
    scroller.scrollTop = scroller.scrollHeight;
    workspaceScrollTopByConv.set(scheduledConvId, scroller.scrollTop);
    workspaceScrollStateByConv.set(scheduledConvId, { scrollTop: scroller.scrollTop, atBottom: true, anchorRenderKey: null, anchorOffsetPx: 0 });
    requestAnimationFrame(() => {
      if (seq !== workspaceScrollRestoreSeq) return;
      if (currentView === 'workspace' && active === scheduledConvId) {
        scroller.scrollTop = scroller.scrollHeight;
        workspaceScrollTopByConv.set(scheduledConvId, scroller.scrollTop);
        workspaceScrollStateByConv.set(scheduledConvId, { scrollTop: scroller.scrollTop, atBottom: true, anchorRenderKey: null, anchorOffsetPx: 0 });
        scheduleChatAnchorActiveSync();
      }
      suppressWorkspaceScrollSave = false;
    });
  } else if (!isThreadSwitch && scroller) {
    if (readingAnchor) {
      restoreTimelineReadingAnchor(scroller, readingAnchor);
    } else if (page.mode === 'tail' && addedBrandNew && wasNearBottom) {
      const scheduledConvId = draft.id;
      const scheduledSeq = workspaceScrollRestoreSeq;
      const scheduledTop = scroller.scrollTop;
      requestAnimationFrame(() => {
        if (currentView !== 'workspace' || active !== scheduledConvId || workspaceScrollRestoreSeq !== scheduledSeq) return;
        if (Math.abs(scroller.scrollTop - scheduledTop) > 4) return;
        scroller.scrollTop = scroller.scrollHeight;
        scheduleChatAnchorActiveSync();
      });
    }
  }
  renderChatAnchors(draft);
}

// ===== Delegated Execution Summary Bar (Default Collapsed) + Inline Actionable Alerts =====
function isExecExpanded(draft) {
  return Boolean(draft && executionExpandedByConv.get(draft.id) === true);
}

function applyExecExpandedState(draft, expanded, { animate = false, preserveAnchor = false } = {}) {
  const agentTurn = el('agent-turn');
  const detailBody = el('exec-detail-body');
  const toggleBtn = el('btn-toggle-exec-detail');
  const toggleLabel = el('exec-toggle-label');
  const summaryBar = el('exec-summary-bar');
  const scroller = el('timeline-scroll');
  if (!agentTurn || !detailBody) return;

  const beforeTop = preserveAnchor && summaryBar ? summaryBar.getBoundingClientRect().top : null;
  cancelFadeAnimation(detailBody);
  agentTurn.classList.toggle('expanded', expanded);
  detailBody.classList.toggle('hidden', !expanded);
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(expanded));
  if (toggleLabel) toggleLabel.textContent = expanded ? '收起详情' : '查看详情';

  if (animate && expanded) {
    runSubtleFadeIn(detailBody, 120);
  }
  if (preserveAnchor && beforeTop !== null && summaryBar && scroller) {
    const afterTop = summaryBar.getBoundingClientRect().top;
    const delta = afterTop - beforeTop;
    if (Math.abs(delta) > 0.5) {
      scroller.scrollTop += delta;
    }
  }
}

if (el('btn-toggle-exec-detail')) {
  el('btn-toggle-exec-detail').onclick = () => {
    const draft = currentDraft();
    if (!draft) return;
    const next = !isExecExpanded(draft);
    executionExpandedByConv.set(draft.id, next);
    const summaryBar = el('exec-summary-bar');
    const scroller = el('timeline-scroll');
    const beforeTop = summaryBar ? summaryBar.getBoundingClientRect().top : null;
    applyExecExpandedState(draft, next, { animate: true, preserveAnchor: false });
    renderExecSummaryAndAlerts(draft, getDisplayedRunTasks(draft), getDisplayedRunId(draft));
    if (next) {
      renderExpandedExecutionDetails(draft);
    }
    if (beforeTop !== null && summaryBar && scroller) {
      const delta = summaryBar.getBoundingClientRect().top - beforeTop;
      if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
    }
  };
}

function buildApprovalActionFragment(ap) {
  const frag = document.createDocumentFragment();
  const branch = ap?.payload?.branch || ap?.payload?.integrationBranch || null;
  const target = ap?.payload?.targetBranch || 'main';
  if (branch) {
    const codeSrc = document.createElement('code');
    codeSrc.className = 'branch-code';
    codeSrc.textContent = branch;
    const codeDst = document.createElement('code');
    codeDst.className = 'branch-code';
    codeDst.textContent = target;
    frag.append(
      document.createTextNode('将 '),
      codeSrc,
      document.createTextNode(' 合并到 '),
      codeDst,
    );
    return frag;
  }
  const title = String(ap?.title || '').trim();
  const m = title.match(/^(?:合并分支|将)\s+([^\s]+)\s+合并?到\s+([^\s]+)$/);
  if (m) {
    const codeSrc = document.createElement('code');
    codeSrc.className = 'branch-code';
    codeSrc.textContent = m[1];
    const codeDst = document.createElement('code');
    codeDst.className = 'branch-code';
    codeDst.textContent = m[2];
    frag.append(
      document.createTextNode('将 '),
      codeSrc,
      document.createTextNode(' 合并到 '),
      codeDst,
    );
    return frag;
  }
  if (title) {
    if (ap?.kind === 'git_merge' || ap?.kind === 'merge') {
      const codeDst = document.createElement('code');
      codeDst.className = 'branch-code';
      codeDst.textContent = target;
      frag.append(
        document.createTextNode(`${title}（合并到 `),
        codeDst,
        document.createTextNode('）'),
      );
      return frag;
    }
    frag.append(document.createTextNode(title));
    return frag;
  }
  if (ap?.kind === 'git_merge' || ap?.kind === 'merge') {
    const codeDst = document.createElement('code');
    codeDst.className = 'branch-code';
    codeDst.textContent = target;
    frag.append(document.createTextNode('将变更合并到 '), codeDst);
    return frag;
  }
  frag.append(document.createTextNode('确认待审批操作'));
  return frag;
}

function collectApprovalEvidence(ap) {
  const payload = ap?.payload || {};
  const targetBranch = payload.integrationBranch || payload.branch || null;
  const targetCommit = payload.expectedHeadCommit || payload.headCommit || null;
  const fallbackVersionLabel = targetBranch && targetCommit
    ? `${targetBranch} (${targetCommit.slice(0, 8)})`
    : (targetBranch || (targetCommit ? targetCommit.slice(0, 8) : ''));

  const ev = ap?.evidence;
  if (!ev) {
    const isMergeLike = ap?.kind === 'git_merge' || ap?.kind === 'merge' || Boolean(targetBranch);
    return {
      versionLabel: fallbackVersionLabel,
      diff: null,
      test: null,
      review: null,
      hasAny: false,
      isMergeLike,
      sig: JSON.stringify([fallbackVersionLabel, '', '', 0, null, '', 0, '', '', '', 0]),
    };
  }

  let review = ev.review;
  if (review && !review.result && review.taskId) {
    const streamed = liveStreamByTask.get(review.taskId) || '';
    if (streamed) review = { ...review, result: streamed };
  }

  const versionLabel = ev.versionLabel || fallbackVersionLabel;
  const sig = JSON.stringify([
    versionLabel,
    ev.diff?.artifactId || '',
    ev.diff?.summary || '',
    ev.diff?.content?.length || 0,
    ev.test?.ok ?? null,
    ev.test?.command || '',
    ev.test?.output?.length || 0,
    review?.taskId || '',
    review?.state || '',
    review?.acceptanceState || '',
    review?.result?.length || 0,
  ]);

  return {
    versionLabel,
    diff: ev.diff || null,
    test: ev.test || null,
    review: review || null,
    hasAny: Boolean(ev.hasAny),
    isMergeLike: Boolean(ev.isMergeLike),
    sig,
  };
}

function renderApprovalEvidenceDrawer(drawer, activeTab, evidence, { onClose = null } = {}) {
  if (!drawer) return;
  if (!activeTab) {
    drawer.classList.add('hidden');
    if (drawer.childNodes.length) drawer.replaceChildren();
    return;
  }
  drawer.classList.remove('hidden');

  const head = document.createElement('div');
  head.className = 'approval-evidence-head';
  const title = document.createElement('span');
  title.className = 'approval-evidence-title';
  const headActions = document.createElement('div');
  headActions.className = 'approval-evidence-head-actions';

  const body = document.createElement('div');
  body.className = 'approval-evidence-content';
  const missingVersionSuffix = evidence.versionLabel ? `（待核对版本：${evidence.versionLabel}）` : '';

  if (activeTab === 'diff') {
    const d = evidence.diff;
    title.textContent = d?.summary
      ? `代码变更 Diff · ${d.summary}`
      : (d?.branch ? `代码变更 Diff · ${d.branch}` : (evidence.versionLabel ? `代码变更 Diff · ${evidence.versionLabel}` : '代码变更 Diff'));
    if (d?.content) {
      const openSideBtn = document.createElement('button');
      openSideBtn.type = 'button';
      openSideBtn.className = 'text-btn';
      openSideBtn.textContent = '在右侧面板打开 →';
      openSideBtn.onclick = () => {
        showInspector(true);
        switchInspectorTab('changes');
        renderUnifiedDiff(d.branch || '变更 Diff', d.content);
      };
      headActions.append(openSideBtn);

      const diffBox = document.createElement('div');
      diffBox.className = 'approval-diff-code';
      const lines = d.content.split('\n');
      const maxLines = 180;
      const shown = lines.slice(0, maxLines);
      for (const line of shown) {
        const div = document.createElement('div');
        div.className = 'diff-line';
        if (line.startsWith('+++') || line.startsWith('---')) div.classList.add('meta');
        else if (line.startsWith('@@')) div.classList.add('hunk');
        else if (line.startsWith('+')) div.classList.add('add');
        else if (line.startsWith('-')) div.classList.add('del');
        div.textContent = line || ' ';
        diffBox.append(div);
      }
      if (lines.length > maxLines) {
        const more = document.createElement('div');
        more.className = 'diff-line meta';
        more.textContent = `… 还有 ${lines.length - maxLines} 行，点击右上角「在右侧面板打开」查看完整 Diff`;
        diffBox.append(more);
      }
      body.append(diffBox);
    } else {
      const empty = document.createElement('div');
      empty.className = 'approval-evidence-empty';
      empty.textContent = d?.summary || `当前版本暂无证据${missingVersionSuffix}`;
      body.append(empty);
    }
  } else if (activeTab === 'test') {
    const t = evidence.test;
    if (t) {
      const dur = typeof t.durationMs === 'number' ? ` · ${(t.durationMs / 1000).toFixed(2)}s` : '';
      title.textContent = `${t.ok ? '✓ 测试通过' : '× 测试失败'}${t.command ? ` · ${t.command}` : ''}${dur}`;
      const pre = document.createElement('pre');
      pre.className = 'approval-evidence-pre';
      pre.textContent = t.output || (t.ok ? '测试通过（无输出）' : '测试失败（无输出）');
      body.append(pre);
    } else {
      title.textContent = evidence.versionLabel ? `测试结果 · ${evidence.versionLabel}` : '测试结果';
      const empty = document.createElement('div');
      empty.className = 'approval-evidence-empty';
      empty.textContent = `当前版本暂无证据${missingVersionSuffix}`;
      body.append(empty);
    }
  } else if (activeTab === 'review') {
    const r = evidence.review;
    if (r) {
      const verdictText = r.acceptanceState === 'passed'
        ? '✓ 审查通过'
        : r.acceptanceState === 'failed'
          ? '× 审查未通过'
          : (STATE_LABELS[r.state] || r.state);
      title.textContent = `${verdictText} · @${r.roleName}${r.agent ? ` (${r.agent})` : ''}`;
      const prose = document.createElement('div');
      prose.className = 'approval-evidence-prose markdown-body';
      if (r.result && typeof window.renderSafeMarkdown === 'function') {
        prose.append(window.renderSafeMarkdown(r.result));
      } else {
        prose.textContent = r.result || '审查 Agent 尚未返回审查意见。';
      }
      body.append(prose);
    } else {
      title.textContent = evidence.versionLabel ? `独立审查意见 · ${evidence.versionLabel}` : '独立审查意见';
      const empty = document.createElement('div');
      empty.className = 'approval-evidence-empty';
      empty.textContent = `当前版本暂无证据${missingVersionSuffix}`;
      body.append(empty);
    }
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'approval-drawer-close';
  closeBtn.title = '收起核对内容';
  closeBtn.textContent = '收起';
  closeBtn.onclick = () => {
    if (typeof onClose === 'function') {
      onClose();
      return;
    }
    const apId = drawer.dataset.approvalId;
    if (apId) approvalEvidenceTabById.delete(apId);
    const parentRow = drawer.closest('.exec-approval-row');
    if (parentRow?._evidenceSyncFn) parentRow._evidenceSyncFn();
  };
  headActions.append(closeBtn);
  head.append(title, headActions);
  drawer.replaceChildren(head, body);
}

function buildEvidencePillButtons(evidence, activeTab, onToggleTab) {
  const makeTabBtn = (tabKey, label, toneClass = '', hasData = true) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `approval-ev-pill${toneClass ? ' ' + toneClass : ''}${activeTab === tabKey ? ' active' : ''}${!hasData ? ' empty' : ''}`;
    btn.dataset.evidenceTab = tabKey;
    btn.setAttribute('aria-expanded', String(activeTab === tabKey));
    btn.textContent = label;
    btn.onclick = () => onToggleTab(tabKey);
    return btn;
  };

  const diffFilesCount = evidence.diff?.changedFiles?.length || 0;
  const diffShort = evidence.diff
    ? (diffFilesCount > 0
        ? `变更 Diff (${diffFilesCount} 文件)`
        : (evidence.diff.summary ? `变更 Diff · ${evidence.diff.summary.split(',')[0].trim()}` : '查看 Diff'))
    : '变更 Diff · 当前版本暂无证据';

  const testShort = evidence.test
    ? (evidence.test.ok
        ? `✓ 测试通过${evidence.test.command ? ` (${evidence.test.command})` : ''}`
        : `× 测试失败${evidence.test.command ? ` (${evidence.test.command})` : ''}`)
    : '测试 · 当前版本暂无证据';
  const testTone = evidence.test ? (evidence.test.ok ? 'success' : 'danger') : '';

  const reviewShort = evidence.review
    ? (evidence.review.acceptanceState === 'passed'
        ? `✓ 审查通过 (@${evidence.review.roleName})`
        : evidence.review.acceptanceState === 'failed'
          ? `× 审查未通过 (@${evidence.review.roleName})`
          : `审查：${STATE_LABELS[evidence.review.state] || evidence.review.state}`)
    : '审查 · 当前版本暂无证据';
  const reviewTone = evidence.review
    ? (evidence.review.acceptanceState === 'passed' ? 'success' : evidence.review.acceptanceState === 'failed' ? 'danger' : 'info')
    : '';

  return [
    makeTabBtn('diff', diffShort, evidence.diff ? 'info' : '', Boolean(evidence.diff)),
    makeTabBtn('test', testShort, testTone, Boolean(evidence.test)),
    makeTabBtn('review', reviewShort, reviewTone, Boolean(evidence.review)),
  ];
}

function syncApprovalRowEvidence(row, ap) {
  if (!row?._evidenceStrip || !row?._evidenceDrawer) return;
  row._apRef = ap;
  const evidence = collectApprovalEvidence(ap);
  const showStrip = evidence.isMergeLike || evidence.hasAny;
  row._evidenceStrip.classList.toggle('hidden', !showStrip);
  if (!showStrip) {
    row._evidenceDrawer.classList.add('hidden');
    return;
  }

  const activeTab = approvalEvidenceTabById.get(ap.id) || null;
  const renderSig = `${evidence.sig}|tab:${activeTab || ''}`;
  if (row.dataset.evidenceSig === renderSig) return;
  row.dataset.evidenceSig = renderSig;

  const toggleTab = tab => {
    const latestAp = row._apRef || ap;
    const prev = approvalEvidenceTabById.get(latestAp.id) || null;
    const opening = prev !== tab;
    if (prev === tab) approvalEvidenceTabById.delete(latestAp.id);
    else approvalEvidenceTabById.set(latestAp.id, tab);
    row.dataset.evidenceSig = '';
    syncApprovalRowEvidence(row, latestAp);
    if (opening && row._evidenceDrawer && !row._evidenceDrawer.classList.contains('hidden')) {
      requestAnimationFrame(() => {
        if (!row._evidenceDrawer || row._evidenceDrawer.classList.contains('hidden')) return;
        row._evidenceDrawer.scrollIntoView({
          behavior: 'auto',
          block: 'nearest',
        });
      });
    }
  };
  row._evidenceSyncFn = () => {
    const latestAp = row._apRef || ap;
    row.dataset.evidenceSig = '';
    syncApprovalRowEvidence(row, latestAp);
  };

  row._evidenceStrip.replaceChildren(...buildEvidencePillButtons(evidence, activeTab, toggleTab));
  row._evidenceDrawer.dataset.approvalId = ap.id;
  renderApprovalEvidenceDrawer(row._evidenceDrawer, activeTab, evidence);
}

function applyResolvedStateToApprovalRow(row, decision) {
  const isApproved = ['approved', 'accept', 'acceptForSession'].includes(decision);
  row.classList.remove('is-pending', 'is-resolving');
  row.classList.add('is-resolved', isApproved ? 'approved' : 'rejected');
  row.dataset.decision = decision;
  if (row._badgeEl) {
    row._badgeEl.className = `approval-state-tag ${isApproved ? 'approved' : 'rejected'}`;
    row._badgeEl.textContent = isApproved ? '已批准' : '已拒绝';
  }
  if (row._actionsSlot) {
    const resTag = document.createElement('span');
    resTag.className = `approval-result-badge ${isApproved ? 'approved' : 'rejected'}`;
    resTag.textContent = isApproved ? '✓ 已批准' : '× 已拒绝';
    row._actionsSlot.replaceChildren(resTag);
  }
}

function isDuoPassedMergeApproval(ap, runDetail) {
  const isMergeAp = ap?.kind === 'git_merge' || ap?.kind === 'merge';
  const wf = isDuoModeValue(runDetail?.workflowSession?.mode) ? runDetail.workflowSession : null;
  return Boolean(
    isMergeAp && wf && (
      wf.phase === 'waiting_user_confirmation'
      || wf.phase === 'completed'
      || (Array.isArray(runDetail?.workHandoffs) && runDetail.workHandoffs.some(h => h.verdict === 'passed'))
    ),
  );
}

function createDedicatedApprovalRow(ap, runDetail, tasks = []) {
  const isMergeAp = ap.kind === 'git_merge' || ap.kind === 'merge';
  const duoPassed = isDuoPassedMergeApproval(ap, runDetail);
  const row = document.createElement('div');
  row.className = 'exec-approval-row is-pending';
  row.dataset.approvalKey = `ap:${ap.id}`;
  row.dataset.decision = ap.decision || 'pending';
  row.dataset.codexPassed = String(duoPassed);

  const top = document.createElement('div');
  top.className = 'exec-approval-top';

  const body = document.createElement('div');
  body.className = 'exec-approval-body';

  let duoPassTag = null;
  if (duoPassed) {
    const wf = runDetail?.workflowSession;
    const leadName = wf?.leadAgentName || wf?.leadAgentId || '主导者';
    duoPassTag = document.createElement('span');
    duoPassTag.className = 'approval-codex-pass-tag';
    duoPassTag.textContent = `✓ 主导者 (${leadName}) 验收通过`;
  }

  const badge = document.createElement('span');
  badge.className = 'approval-state-tag pending';
  badge.textContent = isMergeAp ? '等待人工审批合并' : '待审批';
  row._badgeEl = badge;

  let kindTag = null;
  if (isMergeAp && !duoPassed) {
    kindTag = document.createElement('span');
    kindTag.className = 'approval-kind-tag';
    kindTag.textContent = 'Git 合并审批';
  }

  const textWrap = document.createElement('span');
  textWrap.className = 'exec-approval-text';
  textWrap.append(buildApprovalActionFragment(ap));
  row._textEl = textWrap;

  const errEl = document.createElement('div');
  errEl.className = 'exec-approval-err hidden';
  row._errorEl = errEl;

  if (duoPassTag) body.append(duoPassTag);
  if (kindTag) body.append(badge, kindTag, textWrap, errEl);
  else body.append(badge, textWrap, errEl);

  const actions = document.createElement('div');
  actions.className = 'exec-approval-actions';
  row._actionsSlot = actions;

  const evidenceStrip = document.createElement('div');
  evidenceStrip.className = 'approval-evidence-strip hidden';
  row._evidenceStrip = evidenceStrip;

  const evidenceDrawer = document.createElement('div');
  evidenceDrawer.className = 'approval-evidence-drawer hidden';
  row._evidenceDrawer = evidenceDrawer;

  if (ap.decision && ap.decision !== 'pending') {
    top.append(body, actions);
    row.append(top, evidenceStrip, evidenceDrawer);
    applyResolvedStateToApprovalRow(row, ap.decision);
    syncApprovalRowEvidence(row, ap, runDetail, tasks);
    return row;
  }

  const approveBtn = document.createElement('button');
  approveBtn.type = 'button';
  approveBtn.className = 'exec-inline-btn approve';
  approveBtn.textContent = isMergeAp ? '批准合并' : '批准';

  const rejectBtn = document.createElement('button');
  rejectBtn.type = 'button';
  rejectBtn.className = 'exec-inline-btn reject';
  rejectBtn.textContent = '拒绝';

  const isAcpPerm = ap.kind === 'acp_permission';
  const allowSessionBtn = (isAcpPerm && !ap.payload?.hardRedline)
    ? (() => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'exec-inline-btn allow-session';
        b.textContent = '本会话允许';
        return b;
      })()
    : null;

  const rowButtons = [approveBtn, allowSessionBtn, rejectBtn].filter(Boolean);
  approveBtn.onclick = () => void submitApprovalDecision(ap, isAcpPerm ? 'accept' : 'approved', rowButtons, row);
  if (allowSessionBtn) {
    allowSessionBtn.onclick = () => void submitApprovalDecision(ap, 'acceptForSession', rowButtons, row);
  }
  rejectBtn.onclick = () => void submitApprovalDecision(ap, isAcpPerm ? 'decline' : 'rejected', rowButtons, row);

  if (allowSessionBtn) actions.append(approveBtn, allowSessionBtn, rejectBtn);
  else actions.append(approveBtn, rejectBtn);
  top.append(body, actions);
  row.append(top, evidenceStrip, evidenceDrawer);
  syncApprovalRowEvidence(row, ap, runDetail, tasks);
  return row;
}

function renderComposerApprovalBar(draft, tasks = [], runId = null) {
  const bar = el('composer-approval-bar');
  if (!bar) return;
  if (!draft) {
    pinnedComposerApprovalTarget = null;
    bar.dataset.approvalId = '';
    bar.dataset.taskId = '';
    bar.dataset.runId = '';
    bar.classList.add('hidden');
    if (bar.childNodes.length) bar.replaceChildren();
    return;
  }
  const runDetail = activeRunDetail?.runId === runId ? activeRunDetail : null;
  const runPending = (runDetail?.approvals || []).filter(a => a.decision === 'pending');
  const directPending = (pendingDirectApprovalsByConv.get(draft.id) || []).filter(a => !a.decision || a.decision === 'pending');
  const seen = new Set();
  const pending = [];
  for (const ap of [...directPending, ...runPending]) {
    if (!ap?.id || seen.has(ap.id)) continue;
    seen.add(ap.id);
    pending.push(ap);
  }
  if (!pending.length) {
    pinnedComposerApprovalTarget = null;
    bar.dataset.approvalId = '';
    bar.dataset.taskId = '';
    bar.dataset.runId = '';
    bar.classList.add('hidden');
    if (bar.childNodes.length) bar.replaceChildren();
    return;
  }

  let ap = pending[0];
  if (pinnedComposerApprovalTarget) {
    const sameConv = pinnedComposerApprovalTarget.conversationId === draft.id;
    const sameRun = !pinnedComposerApprovalTarget.runId || !runId || pinnedComposerApprovalTarget.runId === runId;
    const matched = sameConv && sameRun
      ? pending.find(item => item.id === pinnedComposerApprovalTarget.approvalId) || null
      : null;
    if (matched) {
      ap = matched;
    } else {
      // Target approval expired, resolved, or conversation/run changed -> clear pin and fall back cleanly
      pinnedComposerApprovalTarget = null;
    }
  }
  const isMergeAp = ap.kind === 'git_merge' || ap.kind === 'merge';
  const isAcpPerm = ap.kind === 'acp_permission' || ap.isDirect;
  const isRedline = Boolean(ap.payload?.hardRedline);

  bar.dataset.approvalId = ap.id || '';
  bar.dataset.taskId = ap.taskId || ap.payload?.taskId || '';
  bar.dataset.runId = ap.runId || runId || '';
  if (!bar.hasAttribute('tabindex')) bar.setAttribute('tabindex', '-1');
  bar.classList.toggle('is-redline', isRedline);

  const left = document.createElement('div');
  left.className = 'cab-info';
  left.tabIndex = -1;
  const badge = document.createElement('span');
  badge.className = 'cab-badge' + (isRedline ? ' redline' : '');
  badge.textContent = isRedline ? '安全红线拦截' : (isMergeAp ? '合并确认' : '需要审批');

  const summary = document.createElement('span');
  summary.className = 'cab-summary';
  summary.textContent = ap.payload?.summary || ap.title || ap.description || 'Agent 请求执行操作';
  summary.title = ap.description || summary.textContent;

  left.append(badge, summary);
  if (pending.length > 1) {
    const more = document.createElement('span');
    more.className = 'cab-count';
    more.textContent = `+${pending.length - 1}`;
    left.append(more);
  }

  const actions = document.createElement('div');
  actions.className = 'cab-actions';
  const approveBtn = document.createElement('button');
  approveBtn.type = 'button';
  approveBtn.className = 'cab-btn approve';
  approveBtn.textContent = isMergeAp ? '批准合并' : '批准';

  const rejectBtn = document.createElement('button');
  rejectBtn.type = 'button';
  rejectBtn.className = 'cab-btn reject';
  rejectBtn.textContent = '拒绝';

  const sessionBtn = (isAcpPerm && !isRedline)
    ? (() => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'cab-btn allow-session';
        b.textContent = '本会话允许';
        return b;
      })()
    : null;

  const btns = [approveBtn, sessionBtn, rejectBtn].filter(Boolean);
  approveBtn.onclick = () => void submitApprovalDecision(ap, isAcpPerm ? 'accept' : 'approved', btns);
  if (sessionBtn) {
    sessionBtn.onclick = () => void submitApprovalDecision(ap, 'acceptForSession', btns);
  }
  rejectBtn.onclick = () => void submitApprovalDecision(ap, isAcpPerm ? 'decline' : 'rejected', btns);

  if (sessionBtn) actions.append(approveBtn, sessionBtn, rejectBtn);
  else actions.append(approveBtn, rejectBtn);

  bar.replaceChildren(left, actions);
  bar.classList.remove('hidden');
}

function renderDedicatedApprovalRows(draft, tasks, runId) {
  const wrap = el('exec-approval-rows');
  if (!wrap) return;

  const resolvedMap = runId ? resolvedApprovalsByRun.get(runId) : null;
  const runDetail = activeRunDetail?.runId === runId ? activeRunDetail : null;
  const pendingApprovalTasks = tasks.filter(
    t => t.state === 'WAITING_APPROVAL'
      && !(runDetail?.approvals || []).some(a => a.taskId === t.taskId && a.decision === 'pending' && a.kind === 'acp_permission'),
  );

  // ACP permission prompts render strictly in the bottom #composer-approval-bar (never duplicated inline).
  // #exec-approval-rows renders only merge/git approvals (plus any WAITING_APPROVAL task without an ACP record).
  const items = [];
  const seenIds = new Set();
  for (const ap of runDetail?.approvals || []) {
    if (ap.kind === 'acp_permission') continue;
    if (ap.decision === 'pending') {
      items.push(ap);
      seenIds.add(ap.id);
    } else if (resolvedMap?.has(ap.id)) {
      items.push({ ...ap, decision: ap.decision });
      seenIds.add(ap.id);
    }
  }
  if (resolvedMap) {
    for (const [id, rec] of resolvedMap.entries()) {
      if (rec?.kind === 'acp_permission') continue;
      if (!seenIds.has(id)) {
        items.push(rec);
        seenIds.add(id);
      }
    }
  }

  // Fallback when task entered WAITING_APPROVAL before approval record hydrated
  const fallbackTasks = items.length === 0 ? pendingApprovalTasks : [];

  const hasRows = items.length > 0 || fallbackTasks.length > 0;
  wrap.classList.toggle('hidden', !hasRows);
  if (!hasRows) {
    if (wrap.childNodes.length) wrap.replaceChildren();
    return;
  }

  const existingByKey = new Map();
  for (const child of wrap.children) {
    if (child.dataset?.approvalKey) existingByKey.set(child.dataset.approvalKey, child);
  }

  const desired = [];
  const nextKeys = new Set();

  for (const ap of items) {
    const key = `ap:${ap.id}`;
    nextKeys.add(key);
    const duoPassed = isDuoPassedMergeApproval(ap, runDetail);
    let row = existingByKey.get(key);
    if (!row || ((ap.decision || 'pending') === 'pending' && row.dataset.codexPassed !== String(duoPassed))) {
      row = createDedicatedApprovalRow(ap, runDetail, tasks);
    } else {
      if (row.dataset.decision !== (ap.decision || 'pending') && ap.decision && ap.decision !== 'pending') {
        // Transition existing row in-place without rebuilding or flashing text!
        applyResolvedStateToApprovalRow(row, ap.decision);
      }
      syncApprovalRowEvidence(row, ap, runDetail, tasks);
    }
    desired.push(row);
  }

  for (const t of fallbackTasks) {
    const key = `task:${t.taskId}`;
    nextKeys.add(key);
    let row = existingByKey.get(key);
    if (!row) {
      row = document.createElement('div');
      row.className = 'exec-approval-row is-pending';
      row.dataset.approvalKey = key;
      const top = document.createElement('div');
      top.className = 'exec-approval-top';
      const body = document.createElement('div');
      body.className = 'exec-approval-body';
      const badge = document.createElement('span');
      badge.className = 'approval-state-tag pending';
      badge.textContent = '待审批';
      const textWrap = document.createElement('span');
      textWrap.className = 'exec-approval-text';
      textWrap.append(buildApprovalActionFragment({ title: t.waitingReason || t.roleName || t.planKey || '子任务操作' }));
      body.append(badge, textWrap);

      const actions = document.createElement('div');
      actions.className = 'exec-approval-actions';
      const viewBtn = document.createElement('button');
      viewBtn.type = 'button';
      viewBtn.className = 'exec-inline-btn approve';
      viewBtn.textContent = '去处理';
      viewBtn.onclick = () => selectAgentTask(t.taskId, true, true);
      actions.append(viewBtn);
      top.append(body, actions);
      row.append(top);
    }
    desired.push(row);
  }

  for (const [k, node] of existingByKey.entries()) {
    if (!nextKeys.has(k)) node.remove();
  }
  let cursor = wrap.firstElementChild;
  for (const node of desired) {
    if (node !== cursor) wrap.insertBefore(node, cursor);
    else cursor = cursor.nextElementSibling;
  }
  flushPendingApprovalFocus();
}

function getPendingTaskQuestionsForRun(draft, tasks, runId) {
  if (!draft?.id || !runId) return [];
  const runDetail = activeRunDetail?.runId === runId ? activeRunDetail : null;
  const source = Array.isArray(runDetail?.questions)
    ? runDetail.questions
    : (Array.isArray(draft.questions) ? draft.questions : []);
  const byId = new Map();
  for (const q of source) {
    if (!q?.id || q.status !== 'pending') continue;
    if (q.runId && q.runId !== runId) continue;
    if (q.conversationId && q.conversationId !== draft.id) continue;
    byId.set(q.id, q);
  }
  for (const t of tasks || []) {
    const pq = t?.pendingQuestion;
    if (!pq?.id || pq.status !== 'pending') continue;
    if (pq.runId && pq.runId !== runId) continue;
    if (pq.conversationId && pq.conversationId !== draft.id) continue;
    if (!byId.has(pq.id)) byId.set(pq.id, pq);
  }
  return [...byId.values()];
}

function formatQuestionTaskLabel(question, tasks) {
  const task = (tasks || []).find(t => t.taskId === question.taskId) || null;
  if (!task) return '协作子任务';
  const roleOrAgent = task.roleName
    ? `@${task.roleName}`
    : (task.agent || task.agentId || '');
  const rawObj = String(task.objective || task.task || '').replace(/\s+/g, ' ').trim();
  const cleanObj = rawObj.length > 44 ? `${rawObj.slice(0, 43)}…` : rawObj;
  const isGenericObj = !cleanObj || /^(?:子任务|execute|review|plan|repair)$/i.test(cleanObj);
  if (roleOrAgent && !isGenericObj) {
    return `${roleOrAgent} · ${cleanObj}`;
  }
  if (!isGenericObj) {
    return cleanObj;
  }
  const fallbackKey = task.planKey || task.id || '协作子任务';
  return roleOrAgent ? `${roleOrAgent} · ${fallbackKey}` : fallbackKey;
}

function formatQuestionAgentMeta(question, tasks) {
  const task = (tasks || []).find(t => t.taskId === question.taskId) || null;
  if (!task) return '';
  const agentName = String(task.agent || task.agentId || '').trim();
  if (!agentName) return '';
  if (!task.roleName) return '';
  return agentName;
}

function getQueuedAnsweredSlotTasksForRun(draft, tasks, runId, pendingQuestions) {
  if (!draft?.id || !runId) return [];
  const pendingTaskIds = new Set((pendingQuestions || []).map(q => q.taskId));
  const runDetail = activeRunDetail?.runId === runId ? activeRunDetail : null;
  const allQuestions = Array.isArray(runDetail?.questions)
    ? runDetail.questions
    : (Array.isArray(draft.questions) ? draft.questions : []);
  const queued = [];
  for (const t of tasks || []) {
    if (t?.state !== 'WAITING_USER_INPUT') continue;
    if (pendingTaskIds.has(t.taskId)) continue;
    const answeredQ = t.answeredWaitingSlotQuestion
      || [...allQuestions].reverse().find(q => q && q.taskId === t.taskId && q.status === 'answered')
      || null;
    if (!answeredQ) continue;
    if (answeredQ.conversationId && answeredQ.conversationId !== draft.id) continue;
    queued.push({ task: t, question: answeredQ });
  }
  return queued;
}

async function submitTaskQuestionAnswer(question, draft, card) {
  if (!question?.id || !draft?.id) return;
  if (submittingTaskQuestionIds.has(question.id)) return;
  const input = card?.querySelector('.task-question-input');
  const submitBtn = card?.querySelector('.task-question-submit');
  const errEl = card?.querySelector('.exec-question-error');
  const rawAnswer = String(input?.value ?? taskQuestionDraftsById.get(question.id) ?? '');
  const trimmed = rawAnswer.trim();
  if (!trimmed) {
    const msg = '请输入有效的答复内容后再继续。';
    taskQuestionErrorsById.set(question.id, msg);
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
    }
    input?.focus();
    return;
  }

  submittingTaskQuestionIds.add(question.id);
  taskQuestionErrorsById.delete(question.id);
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
  card?.classList.add('is-submitting');
  if (input) input.disabled = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = '提交中…';
  }

  try {
    await window.desktop.answerTaskQuestion({
      questionId: question.id,
      answer: rawAnswer,
      conversationId: draft.id,
      runId: question.runId,
      taskId: question.taskId,
    });
    taskQuestionDraftsById.delete(question.id);
    taskQuestionErrorsById.delete(question.id);
    await refreshActiveRun();
  } catch (err) {
    const msg = friendlyError(err);
    taskQuestionErrorsById.set(question.id, msg);
    if (errEl) {
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
    }
    const code = err?.code || '';
    if (['TASK_QUESTION_ALREADY_ANSWERED', 'TASK_QUESTION_EXPIRED', 'TASK_QUESTION_NOT_FOUND'].includes(code)) {
      void refreshActiveRun();
    }
  } finally {
    submittingTaskQuestionIds.delete(question.id);
    if (card?.isConnected) {
      card.classList.remove('is-submitting');
      if (input) input.disabled = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = '回复并继续';
      }
    }
  }
}

function createDedicatedQuestionCard(question, draft, tasks) {
  const card = document.createElement('div');
  card.className = 'exec-question-card is-pending';
  card.dataset.questionKey = `q:${question.id}`;
  card.dataset.questionId = question.id;
  card.dataset.taskId = question.taskId || '';
  card.dataset.runId = question.runId || '';
  card.dataset.conversationId = draft.id || '';

  const head = document.createElement('div');
  head.className = 'exec-question-head';
  const headLeft = document.createElement('div');
  headLeft.className = 'exec-question-head-left';
  const badge = document.createElement('span');
  badge.className = 'task-question-badge pending';
  badge.textContent = '待答复';
  const taskLabel = document.createElement('span');
  taskLabel.className = 'exec-question-task';
  taskLabel.textContent = `任务：${formatQuestionTaskLabel(question, tasks)}`;
  headLeft.append(badge, taskLabel);

  const agentMetaText = formatQuestionAgentMeta(question, tasks);
  if (agentMetaText) {
    const meta = document.createElement('span');
    meta.className = 'exec-question-meta';
    meta.textContent = agentMetaText;
    head.append(headLeft, meta);
  } else {
    head.append(headLeft);
  }

  const body = document.createElement('div');
  body.className = 'exec-question-body';
  const promptEl = document.createElement('div');
  promptEl.className = 'exec-question-prompt';
  promptEl.textContent = `问题：${question.question}`;
  body.append(promptEl);
  if (question.context) {
    const ctxEl = document.createElement('div');
    ctxEl.className = 'exec-question-context';
    ctxEl.textContent = `背景：${question.context}`;
    body.append(ctxEl);
  }

  const form = document.createElement('div');
  form.className = 'exec-question-form';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'task-question-input';
  input.setAttribute('aria-label', `回复任务 ${formatQuestionTaskLabel(question, tasks)} 的问题`);
  input.placeholder = question.placeholder || '输入回复内容后继续执行当前任务…';
  input.value = taskQuestionDraftsById.get(question.id) || '';

  const submitBtn = document.createElement('button');
  submitBtn.type = 'button';
  submitBtn.className = 'btn-primary small task-question-submit';
  submitBtn.textContent = submittingTaskQuestionIds.has(question.id) ? '提交中…' : '回复并继续';
  submitBtn.disabled = submittingTaskQuestionIds.has(question.id);
  input.disabled = submittingTaskQuestionIds.has(question.id);

  const errEl = document.createElement('div');
  errEl.className = 'exec-question-error hidden';
  errEl.setAttribute('role', 'alert');
  const savedErr = taskQuestionErrorsById.get(question.id);
  if (savedErr) {
    errEl.textContent = savedErr;
    errEl.classList.remove('hidden');
  }

  input.addEventListener('input', () => {
    taskQuestionDraftsById.set(question.id, input.value);
    if (taskQuestionErrorsById.has(question.id)) {
      taskQuestionErrorsById.delete(question.id);
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      void submitTaskQuestionAnswer(question, draft, card);
    }
  });
  submitBtn.addEventListener('click', () => {
    void submitTaskQuestionAnswer(question, draft, card);
  });

  form.append(input, submitBtn);
  card.append(head, body, form, errEl);
  return card;
}

function createQueuedSlotQuestionCard(question, task, draft, tasks) {
  const card = document.createElement('div');
  card.className = 'exec-question-card is-queued-slot';
  card.dataset.questionKey = `slot:${question.id}`;
  card.dataset.questionId = question.id;
  card.dataset.taskId = question.taskId || '';
  card.dataset.runId = question.runId || '';
  card.dataset.conversationId = draft.id || '';

  const compactRow = document.createElement('div');
  compactRow.className = 'exec-queued-row';

  const left = document.createElement('div');
  left.className = 'exec-queued-left';
  const badge = document.createElement('span');
  badge.className = 'task-question-badge queued';
  badge.textContent = '已答复 · 等待空位';

  const taskSummary = task ? formatTaskDisplayName(task) : formatQuestionTaskLabel(question, tasks);
  const fullTaskTitle = formatQuestionTaskLabel(question, tasks);
  const taskLabel = document.createElement('span');
  taskLabel.className = 'exec-question-task is-compact-single';
  taskLabel.textContent = taskSummary;
  taskLabel.title = fullTaskTitle;
  left.append(badge, taskLabel);

  compactRow.append(left);

  const hasDetail = Boolean(question.answer || question.question);
  let detailBox = null;
  if (hasDetail) {
    const discKey = `slot-ans::${draft.id || ''}::${question.id}`;
    const isOpen = Boolean(pipelineDisclosureOpen.get(discKey));
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'text-btn exec-queued-answer-toggle';
    toggleBtn.setAttribute('aria-expanded', String(isOpen));
    const toggleLabel = document.createElement('span');
    toggleLabel.textContent = isOpen ? '收起答复' : '查看答复';
    const caret = makePipelineSvg('chevRight');
    caret.classList.add('pipeline-disclosure-caret');
    toggleBtn.append(toggleLabel, caret);

    detailBox = document.createElement('div');
    detailBox.className = `exec-queued-answer-detail${isOpen ? ' open' : ''}`;
    if (question.question) {
      const qLine = document.createElement('div');
      qLine.className = 'exec-question-context';
      qLine.textContent = `问题：${String(question.question).slice(0, 180)}`;
      detailBox.append(qLine);
    }
    if (question.answer) {
      const ansLine = document.createElement('div');
      ansLine.className = 'exec-question-answer-preview';
      ansLine.textContent = `已提交答复：${String(question.answer).slice(0, 220)}`;
      detailBox.append(ansLine);
    }
    const customReason = String(task?.waitingReason || '').trim();
    if (customReason && !customReason.includes('等待并发空位')) {
      const reasonLine = document.createElement('div');
      reasonLine.className = 'exec-question-context';
      reasonLine.textContent = customReason;
      detailBox.append(reasonLine);
    }

    card.classList.toggle('is-expanded', isOpen);
    toggleBtn.addEventListener('click', e => {
      e.stopPropagation();
      const nextOpen = !detailBox.classList.contains('open');
      setPipelineDisclosureOpen(discKey, nextOpen);
      detailBox.classList.toggle('open', nextOpen);
      card.classList.toggle('is-expanded', nextOpen);
      toggleBtn.setAttribute('aria-expanded', String(nextOpen));
      toggleLabel.textContent = nextOpen ? '收起答复' : '查看答复';
    });

    compactRow.append(toggleBtn);
  }

  card.append(compactRow);
  if (detailBox) card.append(detailBox);
  return card;
}

function renderDedicatedQuestionRows(draft, tasks, runId) {
  const wrap = el('exec-question-rows');
  if (!wrap) return;
  const pending = getPendingTaskQuestionsForRun(draft, tasks, runId);
  const queuedSlots = getQueuedAnsweredSlotTasksForRun(draft, tasks, runId, pending);
  const hasRows = pending.length > 0 || queuedSlots.length > 0;
  wrap.classList.toggle('hidden', !hasRows);
  if (!hasRows) {
    if (wrap.childNodes.length) wrap.replaceChildren();
    return;
  }

  const existingByKey = new Map();
  for (const child of wrap.children) {
    if (child.dataset?.questionKey) existingByKey.set(child.dataset.questionKey, child);
  }

  const desired = [];
  for (const q of pending) {
    const key = `q:${q.id}`;
    let card = existingByKey.get(key);
    if (!card || card.dataset.conversationId !== (draft.id || '')) {
      card = createDedicatedQuestionCard(q, draft, tasks);
    } else {
      const taskLabel = card.querySelector('.exec-question-task');
      const nextLabel = `任务：${formatQuestionTaskLabel(q, tasks)}`;
      if (taskLabel && taskLabel.textContent !== nextLabel) taskLabel.textContent = nextLabel;
      const errEl = card.querySelector('.exec-question-error');
      const savedErr = taskQuestionErrorsById.get(q.id) || '';
      if (errEl) {
        if (savedErr) {
          errEl.textContent = savedErr;
          errEl.classList.remove('hidden');
        } else if (!errEl.classList.contains('hidden')) {
          errEl.textContent = '';
          errEl.classList.add('hidden');
        }
      }
      const isSubmitting = submittingTaskQuestionIds.has(q.id);
      card.classList.toggle('is-submitting', isSubmitting);
      const input = card.querySelector('.task-question-input');
      const submitBtn = card.querySelector('.task-question-submit');
      if (input && input.disabled !== isSubmitting) input.disabled = isSubmitting;
      if (submitBtn) {
        submitBtn.disabled = isSubmitting;
        submitBtn.textContent = isSubmitting ? '提交中…' : '回复并继续';
      }
    }
    desired.push(card);
  }

  for (const { task, question } of queuedSlots) {
    const key = `slot:${question.id}`;
    let card = existingByKey.get(key);
    if (!card || card.dataset.conversationId !== (draft.id || '')) {
      card = createQueuedSlotQuestionCard(question, task, draft, tasks);
    }
    desired.push(card);
  }

  reconcileContainerChildren(wrap, desired, { preserveFocused: true });
}

function formatTaskOwnerShort(t) {
  if (t.roleName && t.agent) return `@${t.roleName}(${t.agent})`;
  if (t.roleName) return `@${t.roleName}`;
  return t.agent || t.agentId || t.planKey || t.id;
}

function collectDeliveryCardActionButtons(deliveryId, extraBtns = []) {
  const set = new Set(extraBtns.filter(Boolean));
  const card = document.querySelector(`#delivery-summary-panel .delivery-card[data-delivery-id="${deliveryId}"]`);
  if (card) {
    for (const b of card.querySelectorAll('.delivery-btn')) set.add(b);
  }
  return [...set];
}

async function submitAcceptDelivery(delivery, btns = [], errEl = null) {
  if (!delivery?.id || pendingDeliveryDecisionIds.has(delivery.id)) return;
  pendingDeliveryDecisionIds.add(delivery.id);
  const allBtns = collectDeliveryCardActionButtons(delivery.id, btns);
  for (const b of allBtns) b.disabled = true;
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  try {
    await window.desktop.acceptDelivery({ deliveryId: delivery.id });
    lastDeliveryPanelSig = '';
    const d = currentDraft();
    if (d) {
      await refreshActiveRun();
      await refreshQueueState(d.id);
    }
  } catch (err) {
    if (errEl) {
      errEl.textContent = `验收提交失败：${cleanIpcError(err)}`;
      errEl.classList.remove('hidden');
    }
    for (const b of allBtns) b.disabled = false;
  } finally {
    pendingDeliveryDecisionIds.delete(delivery.id);
  }
}

async function submitRequestDeliveryChanges(delivery, feedback, btns = [], errEl = null) {
  if (!delivery?.id || pendingDeliveryDecisionIds.has(delivery.id)) return;
  const clean = String(feedback ?? '').trim();
  if (!clean) {
    if (errEl) {
      errEl.textContent = '请填写需要修改的具体缺陷或反馈说明';
      errEl.classList.remove('hidden');
    }
    return;
  }
  pendingDeliveryDecisionIds.add(delivery.id);
  const allBtns = collectDeliveryCardActionButtons(delivery.id, btns);
  for (const b of allBtns) b.disabled = true;
  if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
  try {
    const res = await window.desktop.requestDeliveryChanges({
      deliveryId: delivery.id,
      feedback: clean,
      autoDispatch: true,
    });
    deliveryReworkOpenById.delete(delivery.id);
    deliveryReworkDraftById.delete(delivery.id);
    lastDeliveryPanelSig = '';

    const d = currentDraft();
    if (d) {
      if (res?.followupRunId) {
        inspectedRunOverride = null;
        d.runId = res.followupRunId;
        d.plan = res.followupRun?.tasks || d.plan;
        d.runStatus = res.followupRun?.status || 'ACTIVE';
      }
      await refreshActiveRun();
      await refreshQueueState(d.id);
    }
  } catch (err) {
    if (errEl) {
      errEl.textContent = `提交修改意见失败：${cleanIpcError(err)}`;
      errEl.classList.remove('hidden');
    }
    for (const b of allBtns) b.disabled = false;
  } finally {
    pendingDeliveryDecisionIds.delete(delivery.id);
  }
}

function buildDeliveryCardNode(delivery, { isPrimary = true, hasUnfinishedWork = false, waitingText = '' } = {}) {
  const card = document.createElement('div');
  const statusCls = delivery.acceptanceStatus || 'pending';
  card.className = `delivery-card status-${statusCls}`;
  card.dataset.deliveryId = delivery.id;
  card.dataset.roundNo = String(delivery.roundNo || 1);
  card.dataset.workId = delivery.workId || '';
  card.dataset.runId = delivery.runId || '';
  card.dataset.acceptanceStatus = statusCls;

  const head = document.createElement('div');
  head.className = 'delivery-head';

  const badges = document.createElement('div');
  badges.className = 'delivery-badges';

  const roundTag = document.createElement('span');
  roundTag.className = 'delivery-round-tag';
  roundTag.textContent = `第 ${delivery.roundNo || 1} 轮交付`;
  badges.append(roundTag);

  const acceptBadge = document.createElement('span');
  acceptBadge.className = `delivery-accept-badge ${statusCls}`;
  acceptBadge.textContent = statusCls === 'accepted'
    ? '人工验收：已通过'
    : statusCls === 'changes_requested'
      ? '人工验收：需要修改'
      : '人工验收：待验收';
  badges.append(acceptBadge);

  if (delivery.legacyAudit) {
    const legacyTag = document.createElement('span');
    legacyTag.className = 'delivery-merge-tag';
    legacyTag.textContent = delivery.legacyAudit.resolution === 'unresolved_ambiguous'
      ? '旧库重复轮次（归属待核查）'
      : '旧库重复轮次（已保留证据）';
    badges.append(legacyTag);
  }

  const mergeAp = delivery.mergeApproval || delivery.evidence?.mergeApproval || null;
  if (mergeAp) {
    const mergeTag = document.createElement('span');
    mergeTag.className = 'delivery-merge-tag';
    mergeTag.textContent = mergeAp.decision === 'approved'
      ? `Git 合并审批：已批准合并到 ${mergeAp.targetBranch || 'main'}`
      : `Git 合并审批：${mergeAp.decision || 'pending'}`;
    badges.append(mergeTag);
  }

  const commitRef = delivery.commitSha || delivery.evidence?.diff?.headCommit || null;
  const branchRef = delivery.branch || delivery.evidence?.diff?.branch || null;
  if (branchRef || commitRef) {
    const commitTag = document.createElement('code');
    commitTag.className = 'delivery-commit-tag';
    commitTag.textContent = branchRef && commitRef
      ? `${branchRef} @ ${commitRef.slice(0, 8)}`
      : (commitRef ? commitRef.slice(0, 8) : branchRef);
    badges.append(commitTag);
  }

  const actions = document.createElement('div');
  actions.className = 'delivery-actions';
  const errEl = document.createElement('div');
  errEl.className = 'exec-approval-err hidden';

  const isDecisionPending = pendingDeliveryDecisionIds.has(delivery.id);
  if (isPrimary && statusCls === 'pending') {
    const acceptBtn = document.createElement('button');
    acceptBtn.type = 'button';
    acceptBtn.className = 'delivery-btn accept';
    acceptBtn.dataset.action = 'delivery-accept';
    acceptBtn.textContent = '验收通过';
    acceptBtn.disabled = hasUnfinishedWork || isDecisionPending;
    if (hasUnfinishedWork) acceptBtn.title = waitingText || '仍有测试或子任务运行中，请稍候';

    const reworkBtn = document.createElement('button');
    reworkBtn.type = 'button';
    reworkBtn.className = 'delivery-btn rework';
    reworkBtn.dataset.action = 'delivery-request-changes';
    reworkBtn.textContent = '需要修改';
    reworkBtn.disabled = isDecisionPending;

    acceptBtn.onclick = () => void submitAcceptDelivery(delivery, [acceptBtn, reworkBtn], errEl);
    reworkBtn.onclick = () => {
      const nextOpen = !deliveryReworkOpenById.get(delivery.id);
      deliveryReworkOpenById.set(delivery.id, nextOpen);
      lastDeliveryPanelSig = '';
      const d = currentDraft();
      if (d) renderDeliverySummaryPanel(d, getDisplayedRunId(d));
    };
    actions.append(acceptBtn, reworkBtn);
  } else if (!isPrimary && delivery.runId) {
    const openRoundBtn = document.createElement('button');
    openRoundBtn.type = 'button';
    openRoundBtn.className = 'text-btn';
    openRoundBtn.dataset.action = 'open-round-run';
    openRoundBtn.textContent = '查看该轮详情 →';
    openRoundBtn.onclick = () => {
      const d = currentDraft();
      if (d) {
        void openDraft(d, { targetRunId: delivery.runId });
      }
    };
    actions.append(openRoundBtn);
  }

  head.append(badges, actions);
  card.append(head);

  if (delivery.summary) {
    const sumEl = document.createElement('div');
    sumEl.className = 'delivery-summary-text';
    sumEl.textContent = delivery.summary;
    card.append(sumEl);
  }

  if (isPrimary && hasUnfinishedWork && waitingText) {
    const waitEl = document.createElement('div');
    waitEl.className = 'delivery-waiting-note';
    waitEl.textContent = waitingText;
    card.append(waitEl);
  }

  // Per-round immutable evidence strip + drawer (keyed by this delivery's own ID)
  const rawEv = delivery.evidence || {
    versionLabel: branchRef && commitRef ? `${branchRef} (${commitRef.slice(0, 8)})` : `第 ${delivery.roundNo || 1} 轮`,
    isMergeLike: true,
    hasAny: false,
    diff: null,
    test: null,
    review: null,
  };
  const evStrip = document.createElement('div');
  evStrip.className = 'approval-evidence-strip';
  const evDrawer = document.createElement('div');
  evDrawer.className = 'approval-evidence-drawer hidden';
  const activeTab = deliveryEvidenceTabById.get(delivery.id) || null;
  const toggleEvTab = tab => {
    const prev = deliveryEvidenceTabById.get(delivery.id) || null;
    if (prev === tab) deliveryEvidenceTabById.delete(delivery.id);
    else deliveryEvidenceTabById.set(delivery.id, tab);
    lastDeliveryPanelSig = '';
    const d = currentDraft();
    if (d) renderDeliverySummaryPanel(d, getDisplayedRunId(d));
  };
  evStrip.replaceChildren(...buildEvidencePillButtons(rawEv, activeTab, toggleEvTab));
  renderApprovalEvidenceDrawer(evDrawer, activeTab, rawEv, {
    onClose: () => {
      deliveryEvidenceTabById.delete(delivery.id);
      lastDeliveryPanelSig = '';
      const d = currentDraft();
      if (d) renderDeliverySummaryPanel(d, getDisplayedRunId(d));
    },
  });
  card.append(evStrip, evDrawer);

  if (isPrimary && statusCls === 'pending' && deliveryReworkOpenById.get(delivery.id)) {
    const form = document.createElement('div');
    form.className = 'delivery-rework-form';
    const ta = document.createElement('textarea');
    ta.className = 'delivery-rework-input';
    ta.dataset.deliveryId = delivery.id;
    ta.placeholder = '描述本轮交付存在的具体缺陷或修改要求，提交后将在同一件工作下启动下一轮修复…';
    ta.value = deliveryReworkDraftById.get(delivery.id) || '';
    ta.oninput = () => {
      deliveryReworkDraftById.set(delivery.id, ta.value);
    };
    const formActions = document.createElement('div');
    formActions.className = 'delivery-rework-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'delivery-btn';
    cancelBtn.textContent = '取消';
    cancelBtn.disabled = isDecisionPending;
    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'delivery-btn submit';
    submitBtn.dataset.action = 'delivery-submit-changes';
    submitBtn.textContent = `提交反馈并启动第 ${(delivery.roundNo || 1) + 1} 轮`;
    submitBtn.disabled = isDecisionPending;

    cancelBtn.onclick = () => {
      deliveryReworkOpenById.delete(delivery.id);
      lastDeliveryPanelSig = '';
      const d = currentDraft();
      if (d) renderDeliverySummaryPanel(d, getDisplayedRunId(d));
    };
    submitBtn.onclick = () => void submitRequestDeliveryChanges(delivery, ta.value, [submitBtn, cancelBtn], errEl);

    formActions.append(cancelBtn, submitBtn);
    form.append(ta, formActions);
    card.append(form);
    requestAnimationFrame(() => {
      if (document.contains(ta) && document.activeElement !== ta && pendingDeliveryFocus === null) {
        ta.focus();
      }
    });
  }

  if (statusCls === 'changes_requested' && delivery.acceptanceFeedback) {
    const fb = document.createElement('div');
    fb.className = 'delivery-feedback-box changes_requested';
    fb.textContent = `验收反馈（需要修改）：${delivery.acceptanceFeedback}`;
    card.append(fb);
  } else if (statusCls === 'accepted') {
    const fb = document.createElement('div');
    fb.className = 'delivery-feedback-box accepted';
    fb.textContent = delivery.acceptanceFeedback
      ? `✓ 人工验收已通过（${delivery.acceptanceFeedback}）`
      : '✓ 人工验收已通过，工作已完成交付';
    card.append(fb);
  }

  card.append(errEl);
  return card;
}

function formatWorkflowPhaseLabel(wf) {
  if (!wf) return '';
  if (wf.paused) {
    if (wf.phase === 'waiting_user_input') return '等待你回复';
    if (wf.phase === 'max_rounds_reached') return `已达最大轮次 (${wf.maxRounds || wf.currentRoundNo || 1})`;
    return '已暂停';
  }
  const leadName = wf.leadAgentName || wf.leadAgentId || '主导者';
  const builderName = wf.builderAgentName || wf.builderAgentId || '施工方';
  switch (wf.phase) {
    case 'starting':
    case 'lead_planning':
      return `主导者 (${leadName}) 规划中`;
    case 'building':
    case 'developing':
      return `施工方 (${builderName}) 施工中`;
    case 'handoff_ready':
      return '交接已就绪';
    case 'lead_reviewing':
    case 'verifying':
      return `主导者 (${leadName}) 检查中`;
    case 'reworking':
      return `施工方 (${builderName}) 返工中`;
    case 'rework_pending':
      return '待启动返工';
    case 'waiting_user_input':
      return `主导者 (${leadName}) 等待你回复`;
    case 'waiting_user_confirmation':
      return `主导者 (${leadName}) 通过 · 等待你确认`;
    case 'max_rounds_reached':
      return '已达最大轮次';
    case 'blocked':
      return '验收受阻';
    case 'aborted':
      return '已中止';
    case 'stopped':
      return '已停止';
    case 'completed':
      return '已完成验收';
    default:
      return wf.phase || '';
  }
}

function formatHandoffVerdictLabel(verdict, leadName = '主导者') {
  if (verdict === 'passed' || verdict === 'pass') return { text: `${leadName}: 通过`, cls: 'accepted' };
  if (verdict === 'changes_requested' || verdict === 'fail') return { text: `${leadName}: 需要修改`, cls: 'changes_requested' };
  if (verdict === 'blocked') return { text: `${leadName}: 验收受阻`, cls: 'blocked' };
  return { text: `${leadName}: 待检查`, cls: 'pending' };
}

function buildHandoffInspectorNode(handoffs = [], leadName = '主导者') {
  const wrap = document.createElement('div');
  wrap.className = 'handoff-inspector';

  if (!handoffs.length) {
    const empty = document.createElement('div');
    empty.className = 'handoff-empty';
    empty.textContent = '尚无交接记录；施工方完成本轮提交后将自动生成交接摘要与证据。';
    wrap.append(empty);
    return wrap;
  }

  for (const h of handoffs) {
    const roundBox = document.createElement('div');
    roundBox.className = 'handoff-round-card';
    roundBox.dataset.roundNo = String(h.roundNo || 1);
    roundBox.dataset.handoffRunId = h.runId || '';
    roundBox.dataset.verdict = h.verdict || 'pending';

    const rHead = document.createElement('div');
    rHead.className = 'handoff-round-head';
    const rTag = document.createElement('span');
    rTag.className = 'delivery-round-tag';
    rTag.textContent = `第 ${h.roundNo || 1} 轮交接`;
    const vMeta = formatHandoffVerdictLabel(h.verdict, leadName);
    const vBadge = document.createElement('span');
    vBadge.className = `delivery-accept-badge ${vMeta.cls}`;
    vBadge.textContent = vMeta.text;
    rHead.append(rTag, vBadge);

    if (h.candidateCommit) {
      const shaCode = document.createElement('code');
      shaCode.className = 'delivery-commit-tag';
      shaCode.textContent = `${h.baseCommit ? `${h.baseCommit.slice(0, 8)} → ` : ''}${h.candidateCommit.slice(0, 8)}`;
      shaCode.title = `基线 ${h.baseCommit || 'N/A'} · 待验收提交 ${h.candidateCommit}`;
      rHead.append(shaCode);
    }
    if (h.verifierCheckedOutCommit) {
      const verSha = document.createElement('code');
      verSha.className = 'delivery-commit-tag';
      verSha.textContent = `Codex 独立检出 @ ${h.verifierCheckedOutCommit.slice(0, 8)}`;
      rHead.append(verSha);
    }
    roundBox.append(rHead);

    const metaGrid = document.createElement('div');
    metaGrid.className = 'handoff-meta-grid';
    const addMetaRow = (label, val) => {
      if (!val) return;
      const row = document.createElement('div');
      row.className = 'handoff-meta-row';
      const lbl = document.createElement('span');
      lbl.className = 'handoff-meta-lbl';
      lbl.textContent = label;
      const txt = document.createElement('span');
      txt.className = 'handoff-meta-val';
      txt.textContent = val;
      row.append(lbl, txt);
      metaGrid.append(row);
    };
    addMetaRow('工作 ID', h.workId);
    addMetaRow('原始需求', h.originalGoal);
    addMetaRow('验收标准', h.acceptanceCriteria);
    addMetaRow('变更摘要', h.diffSummary);
    if (h.executorTest) {
      addMetaRow(
        '执行者自测',
        `${h.executorTest.ok ? '✓ 通过' : '× 未通过'}${h.executorTest.command ? ` (${h.executorTest.command})` : ''}`,
      );
    }
    roundBox.append(metaGrid);

    if (h.diffContent) {
      const diffPre = document.createElement('pre');
      diffPre.className = 'handoff-repro-pre';
      diffPre.textContent = h.diffContent.slice(0, 2400);
      roundBox.append(diffPre);
    }

    if (Array.isArray(h.executedChecks) && h.executedChecks.length > 0) {
      const checksTitle = document.createElement('div');
      checksTitle.className = 'handoff-section-title';
      checksTitle.textContent = 'Codex 独立实测检查';
      const checksList = document.createElement('div');
      checksList.className = 'handoff-checks-list';
      for (const chk of h.executedChecks) {
        const item = document.createElement('div');
        item.className = `handoff-check-item ${chk.ok ? 'ok' : 'fail'}`;
        const prefix = document.createElement('span');
        prefix.textContent = `${chk.ok ? '✓' : '×'} ${chk.name || chk.command || '检查'}`;
        item.append(prefix);
        if (chk.isPriorFailureRerun) {
          const rerunTag = document.createElement('span');
          rerunTag.className = 'handoff-rerun-tag';
          rerunTag.textContent = '优先复验';
          item.append(rerunTag);
        }
        if (chk.command) {
          const cmdCode = document.createElement('code');
          cmdCode.className = 'delivery-commit-tag';
          cmdCode.textContent = chk.command;
          item.append(cmdCode);
        }
        if (chk.summary) {
          const sumSpan = document.createElement('span');
          sumSpan.className = 'handoff-check-summary';
          sumSpan.textContent = chk.summary;
          item.append(sumSpan);
        }
        checksList.append(item);
      }
      roundBox.append(checksTitle, checksList);
    }

    if (Array.isArray(h.failingCases) && h.failingCases.length > 0) {
      const failTitle = document.createElement('div');
      failTitle.className = 'handoff-section-title';
      failTitle.textContent = `Codex 失败用例 (${h.failingCases.length})`;
      const failList = document.createElement('div');
      failList.className = 'handoff-checks-list';
      for (const fc of h.failingCases) {
        const item = document.createElement('div');
        item.className = 'handoff-check-item fail';
        const prefix = document.createElement('span');
        prefix.textContent = `× ${fc?.name || '失败用例'}`;
        item.append(prefix);
        if (fc?.command) {
          const cmdCode = document.createElement('code');
          cmdCode.className = 'delivery-commit-tag';
          cmdCode.textContent = fc.command;
          item.append(cmdCode);
        }
        const detailParts = [];
        if (fc?.expected) detailParts.push(`预期：${fc.expected}`);
        if (fc?.actual) detailParts.push(`实际：${fc.actual}`);
        if (fc?.reproSteps) detailParts.push(fc.reproSteps);
        if (detailParts.length > 0) {
          const detailSpan = document.createElement('span');
          detailSpan.className = 'handoff-check-summary';
          detailSpan.textContent = detailParts.join(' · ');
          item.append(detailSpan);
        }
        failList.append(item);
      }
      roundBox.append(failTitle, failList);
    }

    if (h.verdictFeedback) {
      const fb = document.createElement('div');
      fb.className = `delivery-feedback-box ${h.verdict === 'passed' || h.verdict === 'pass' ? 'accepted' : 'changes_requested'}`;
      fb.textContent = `主导者验收意见：${h.verdictFeedback}`;
      roundBox.append(fb);
    }

    if (h.blockingReason) {
      const blk = document.createElement('div');
      blk.className = 'delivery-feedback-box blocked';
      blk.textContent = `验收受阻原因：${h.blockingReason}`;
      roundBox.append(blk);
    }

    if (h.reproEvidence) {
      const reproTitle = document.createElement('div');
      reproTitle.className = 'handoff-section-title';
      reproTitle.textContent = '主导者复现证据';
      const reproPre = document.createElement('pre');
      reproPre.className = 'handoff-repro-pre';
      reproPre.textContent = h.reproEvidence;
      roundBox.append(reproTitle, reproPre);
    }

    wrap.append(roundBox);
  }
  return wrap;
}

function buildWorkflowLoopNode(wf, runDetail, workHandoffs = [], opts = {}) {
  const workId = wf.workId;
  const leadName = wf.leadAgentName || wf.leadAgentId || '主导者';
  const builderName = wf.builderAgentName || wf.builderAgentId || '施工方';
  const isActivelyRunningWf = !wf.paused && !['completed', 'blocked', 'aborted', 'stopped', 'waiting_user_confirmation', 'waiting_user_input', 'max_rounds_reached'].includes(wf.phase);
  const hasPendingMergeApproval = Boolean(opts.hasPendingMergeApproval);

  const card = document.createElement('div');
  card.className = `delivery-card workflow-loop-card phase-${wf.phase || 'building'}${wf.paused ? ' is-paused' : ''}${isActivelyRunningWf ? ' is-compact-running' : ''}`;
  card.dataset.workId = workId;
  card.dataset.workflowMode = wf.mode;
  card.dataset.workflowPhase = wf.phase;
  card.dataset.roundNo = String(wf.currentRoundNo || 1);

  const head = document.createElement('div');
  head.className = 'delivery-head';

  const badges = document.createElement('div');
  badges.className = 'delivery-badges';

  const modeTag = document.createElement('span');
  modeTag.className = 'delivery-round-tag';
  modeTag.textContent = `双 Agent · ${leadName} 主导 → ${builderName} 施工`;

  const roundTag = document.createElement('span');
  roundTag.className = 'delivery-round-tag';
  roundTag.textContent = `第 ${wf.currentRoundNo || 1} 轮`;

  const phaseBadge = document.createElement('span');
  const badgeTone = wf.phase === 'completed'
    ? 'accepted'
    : (wf.phase === 'blocked' ? 'blocked' : (wf.paused || wf.phase === 'waiting_user_confirmation' ? 'changes_requested' : 'pending'));
  phaseBadge.className = `delivery-accept-badge ${badgeTone}`;
  phaseBadge.textContent = formatWorkflowPhaseLabel(wf);

  badges.append(modeTag);
  if (!isActivelyRunningWf) {
    badges.append(roundTag);
    if (!(wf.phase === 'waiting_user_confirmation' && hasPendingMergeApproval)) {
      badges.append(phaseBadge);
    }
  }

  const actions = document.createElement('div');
  actions.className = 'delivery-actions';
  const errEl = document.createElement('div');
  errEl.className = 'exec-approval-err hidden';

  const handoffExpanded = Boolean(workflowHandoffExpandedByWork.get(workId));
  const btnHandoffs = document.createElement('button');
  btnHandoffs.type = 'button';
  btnHandoffs.className = 'delivery-btn';
  btnHandoffs.dataset.action = 'toggle-handoff-inspector';
  btnHandoffs.textContent = `${handoffExpanded ? '收起交接记录与证据' : '查看完整交接记录与证据'} (${workHandoffs.length})`;
  btnHandoffs.onclick = () => {
    workflowHandoffExpandedByWork.set(workId, !handoffExpanded);
    lastDeliveryPanelSig = '';
    const d = currentDraft();
    if (d) renderDeliverySummaryPanel(d, getDisplayedRunId(d));
  };
  actions.append(btnHandoffs);

  if (wf.phase !== 'completed' && !isActivelyRunningWf) {
    const guidanceOpen = Boolean(workflowGuidanceOpenByWork.get(workId));
    const btnGuidance = document.createElement('button');
    btnGuidance.type = 'button';
    btnGuidance.className = 'delivery-btn';
    btnGuidance.dataset.action = 'toggle-workflow-guidance';
    btnGuidance.textContent = '补充下轮要求';
    btnGuidance.onclick = () => {
      workflowGuidanceOpenByWork.set(workId, !guidanceOpen);
      lastDeliveryPanelSig = '';
      const d = currentDraft();
      if (d) renderDeliverySummaryPanel(d, getDisplayedRunId(d));
    };
    actions.append(btnGuidance);
  }

  if (wf.phase === 'blocked') {
    const btnRetry = document.createElement('button');
    btnRetry.type = 'button';
    btnRetry.className = 'delivery-btn accept';
    btnRetry.dataset.action = 'retry-workflow-verification';
    btnRetry.textContent = '重试验收';
    btnRetry.onclick = async () => {
      btnRetry.disabled = true;
      try {
        await window.desktop.retryWorkflowVerification(workId);
        lastDeliveryPanelSig = '';
        await refreshActiveRun();
      } catch (err) {
        errEl.textContent = `重试验收失败：${cleanIpcError(err)}`;
        errEl.classList.remove('hidden');
        btnRetry.disabled = false;
      }
    };
    actions.append(btnRetry);
  } else if (wf.paused && !['completed', 'waiting_user_confirmation'].includes(wf.phase)) {
    const btnResume = document.createElement('button');
    btnResume.type = 'button';
    btnResume.className = 'delivery-btn accept';
    btnResume.dataset.action = 'resume-workflow';
    btnResume.textContent = '继续流程';
    btnResume.onclick = async () => {
      btnResume.disabled = true;
      try {
        await window.desktop.resumeWorkflow(workId);
        lastDeliveryPanelSig = '';
        await refreshActiveRun();
      } catch (err) {
        errEl.textContent = `继续流程失败：${cleanIpcError(err)}`;
        errEl.classList.remove('hidden');
        btnResume.disabled = false;
      }
    };
    actions.append(btnResume);
  } else if (!['completed', 'waiting_user_confirmation'].includes(wf.phase)) {
    const btnPause = document.createElement('button');
    btnPause.type = 'button';
    btnPause.className = 'delivery-btn';
    btnPause.dataset.action = 'pause-workflow';
    btnPause.textContent = '暂停';
    btnPause.onclick = async () => {
      btnPause.disabled = true;
      try {
        await window.desktop.pauseWorkflow(workId);
        lastDeliveryPanelSig = '';
        await refreshActiveRun();
      } catch (err) {
        errEl.textContent = `暂停失败：${cleanIpcError(err)}`;
        errEl.classList.remove('hidden');
        btnPause.disabled = false;
      }
    };
    actions.append(btnPause);
  }

  head.append(badges, actions);
  card.append(head);

  if (!isActivelyRunningWf && !(wf.phase === 'waiting_user_confirmation' && hasPendingMergeApproval)) {
    const statusBody = document.createElement('div');
    statusBody.className = 'workflow-status-lines';
    const ownerLine = document.createElement('div');
    ownerLine.className = 'workflow-status-line';
    const ownerLbl = document.createElement('strong');
    ownerLbl.textContent = '当前责任方：';
    const ownerVal = document.createElement('span');
    ownerVal.textContent = wf.ownerLabel || 'Orca';
    ownerLine.append(ownerLbl, ownerVal);

    const nextLine = document.createElement('div');
    nextLine.className = 'workflow-status-line';
    const nextLbl = document.createElement('strong');
    nextLbl.textContent = '下一步：';
    const nextVal = document.createElement('span');
    nextVal.textContent = wf.nextStep || '';
    nextLine.append(nextLbl, nextVal);
    statusBody.append(ownerLine, nextLine);
    card.append(statusBody);
  }

  if (wf.blockingReason) {
    const blkBox = document.createElement('div');
    blkBox.className = 'delivery-feedback-box blocked';
    blkBox.textContent = `阻塞原因：${wf.blockingReason}`;
    card.append(blkBox);
  } else if (wf.paused && wf.pauseReason) {
    const pauseBox = document.createElement('div');
    pauseBox.className = 'delivery-waiting-note';
    pauseBox.textContent = wf.pauseReason;
    card.append(pauseBox);
  }

  if (workflowGuidanceOpenByWork.get(workId) && wf.phase !== 'completed') {
    const gForm = document.createElement('div');
    gForm.className = 'delivery-rework-form';
    const gInput = document.createElement('textarea');
    gInput.className = 'delivery-rework-input workflow-guidance-input';
    gInput.placeholder = '输入给主导者或施工方的补充约束（加 @施工方 前缀可直接发给施工方）…';
    gInput.value = workflowGuidanceDraftByWork.get(workId) || '';
    gInput.oninput = () => workflowGuidanceDraftByWork.set(workId, gInput.value);
    const gActs = document.createElement('div');
    gActs.className = 'delivery-rework-actions';
    const gCancel = document.createElement('button');
    gCancel.type = 'button';
    gCancel.className = 'delivery-btn';
    gCancel.textContent = '取消';
    gCancel.onclick = () => {
      workflowGuidanceOpenByWork.delete(workId);
      lastDeliveryPanelSig = '';
      const d = currentDraft();
      if (d) renderDeliverySummaryPanel(d, getDisplayedRunId(d));
    };
    const gSend = document.createElement('button');
    gSend.type = 'button';
    gSend.className = 'delivery-btn submit';
    gSend.dataset.action = 'submit-workflow-guidance';
    gSend.textContent = '保存引导';
    gSend.onclick = async () => {
      const txt = gInput.value.trim();
      if (!txt) return;
      gSend.disabled = true;
      try {
        await window.desktop.addWorkflowGuidance({ workId, content: txt });
        workflowGuidanceDraftByWork.delete(workId);
        workflowGuidanceOpenByWork.delete(workId);
        lastDeliveryPanelSig = '';
        await refreshActiveRun();
      } catch (err) {
        errEl.textContent = `补充引导失败：${cleanIpcError(err)}`;
        errEl.classList.remove('hidden');
        gSend.disabled = false;
      }
    };
    gActs.append(gCancel, gSend);
    gForm.append(gInput, gActs);
    card.append(gForm);
  }

  if (handoffExpanded) {
    card.append(buildHandoffInspectorNode(workHandoffs, wf.leadAgentName || wf.leadAgentId || '主导者'));
    const deferredDeliveries = Array.isArray(opts.deferredDeliveries) ? opts.deferredDeliveries : [];
    if (deferredDeliveries.length > 0) {
      const defWrap = document.createElement('div');
      defWrap.className = 'workflow-deferred-deliveries';
      deferredDeliveries.forEach((d, idx) => {
        const isCur = Boolean(opts.currentDeliveryId && d.id === opts.currentDeliveryId);
        defWrap.append(buildDeliveryCardNode(d, {
          isPrimary: isCur || (!opts.currentDeliveryId && idx === 0),
          hasUnfinishedWork: isCur && Boolean(opts.hasUnfinishedWork),
          waitingText: isCur ? (opts.waitingText || '') : '',
        }));
      });
      card.append(defWrap);
    }
  }

  card.append(errEl);
  return card;
}

function renderDeliverySummaryPanel(draft, runId) {
  const wrap = el('delivery-summary-panel');
  if (!wrap) return;
  const runDetail = activeRunDetail?.runId === runId ? activeRunDetail : null;
  if (!runDetail) {
    if (lastDeliveryPanelSig !== '' || !wrap.classList.contains('hidden') || wrap.childNodes.length) {
      lastDeliveryPanelSig = '';
      wrap.classList.add('hidden');
      if (wrap.childNodes.length) wrap.replaceChildren();
    }
    return;
  }

  const wf = isDuoModeValue(runDetail.workflowSession?.mode) ? runDetail.workflowSession : null;
  const workHandoffs = Array.isArray(runDetail.workHandoffs) ? runDetail.workHandoffs : [];
  const currentDelivery = runDetail.delivery || null;
  const allWorkDeliveries = Array.isArray(runDetail.workDeliveries)
    ? runDetail.workDeliveries
    : (currentDelivery ? [currentDelivery] : []);
  const otherDeliveries = allWorkDeliveries.filter(d => !currentDelivery || d.id !== currentDelivery.id);
  const workId = runDetail.workId || runDetail.runId;
  const isReworkInProgress = !currentDelivery && otherDeliveries.length > 0;

  if (!wf && !currentDelivery && otherDeliveries.length === 0) {
    if (lastDeliveryPanelSig !== '' || !wrap.classList.contains('hidden') || wrap.childNodes.length) {
      lastDeliveryPanelSig = '';
      wrap.classList.add('hidden');
      if (wrap.childNodes.length) wrap.replaceChildren();
    }
    return;
  }

  // Never blow away an actively focused rework/guidance textarea while typing
  if (wrap.contains(document.activeElement) && document.activeElement.classList?.contains('delivery-rework-input')) {
    return;
  }

  const activeTests = Array.isArray(runDetail.activeTests) ? runDetail.activeTests : [];
  const pendingTasks = (runDetail.tasks || []).filter(t =>
    ['RUNNING', 'WAITING_AGENT', 'WAITING_USER_INPUT', 'CANCEL_REQUESTED', 'READY', 'BLOCKED', 'CREATED', 'WAITING_APPROVAL'].includes(t.state),
  );
  const hasUnfinishedWork = activeTests.length > 0 || pendingTasks.length > 0;
  const waitingPieces = [
    ...activeTests.map(t => `运行测试：${t.command || '项目测试'}`),
    ...pendingTasks.map(t => `${formatTaskOwnerShort(t)}（${STATE_LABELS[t.state] || t.state}）`),
  ];
  const waitingText = waitingPieces.length ? `当前等待项：${waitingPieces.join('；')}` : '';

  const isActivelyRunningWf = Boolean(wf && !wf.paused && !['completed', 'blocked', 'aborted', 'stopped', 'waiting_user_confirmation', 'waiting_user_input', 'max_rounds_reached'].includes(wf.phase));
  const hasPendingMergeApproval = (runDetail.approvals || []).some(
    a => a.decision === 'pending' && (a.kind === 'git_merge' || a.kind === 'merge'),
  );
  const handoffOpen = Boolean(wf && workflowHandoffExpandedByWork.get(workId));
  const guidanceOpen = Boolean(wf && workflowGuidanceOpenByWork.get(workId));
  if (wf && isActivelyRunningWf && !handoffOpen && !guidanceOpen) {
    if (lastDeliveryPanelSig !== '' || !wrap.classList.contains('hidden') || wrap.childNodes.length) {
      lastDeliveryPanelSig = '';
      wrap.classList.add('hidden');
      if (wrap.childNodes.length) wrap.replaceChildren();
    }
    return;
  }
  const deferDeliveryCardsToHandoffDrawer = Boolean(
    wf && (isActivelyRunningWf || (wf.phase === 'waiting_user_confirmation' && hasPendingMergeApproval)),
  );

  if (pendingDeliveryFocus?.deliveryId && deferDeliveryCardsToHandoffDrawer) {
    workflowHandoffExpandedByWork.set(workId, true);
  }
  if (pendingDeliveryFocus?.deliveryId && otherDeliveries.some(d => d.id === pendingDeliveryFocus.deliveryId)) {
    deliveryHistoryExpandedByWork.set(workId, true);
  }
  const historyExpanded = deliveryHistoryExpandedByWork.has(workId)
    ? deliveryHistoryExpandedByWork.get(workId)
    : isReworkInProgress;

  const panelSig = JSON.stringify([
    runId,
    workId,
    isReworkInProgress,
    runDetail.deliveryRound || 1,
    hasUnfinishedWork,
    waitingText,
    historyExpanded,
    hasPendingMergeApproval,
    deferDeliveryCardsToHandoffDrawer,
    wf ? [
      wf.phase,
      wf.paused,
      wf.currentRoundNo,
      wf.currentRunId,
      wf.ownerLabel,
      wf.nextStep,
      wf.blockingReason || '',
      wf.updated,
      Boolean(workflowHandoffExpandedByWork.get(workId)),
      Boolean(workflowGuidanceOpenByWork.get(workId)),
      workHandoffs.map(h => [h.id, h.verdict, h.candidateCommit, h.attemptCount, h.updated]),
    ] : null,
    allWorkDeliveries.map(d => [
      d.id,
      d.acceptanceStatus,
      d.acceptanceFeedback || '',
      d.evidence?.sig || '',
      deliveryEvidenceTabById.get(d.id) || '',
      Boolean(deliveryReworkOpenById.get(d.id)),
    ]),
  ]);

  if (lastDeliveryPanelSig === panelSig) {
    flushPendingDeliveryFocus();
    return;
  }
  lastDeliveryPanelSig = panelSig;

  wrap.classList.remove('hidden');
  const nodes = [];

  if (wf) {
    const orderedDeferred = deferDeliveryCardsToHandoffDrawer
      ? [...(currentDelivery ? [currentDelivery] : []), ...otherDeliveries]
      : [];
    nodes.push(buildWorkflowLoopNode(wf, runDetail, workHandoffs, {
      hasPendingMergeApproval,
      deferredDeliveries: orderedDeferred,
      currentDeliveryId: currentDelivery?.id || null,
      hasUnfinishedWork,
      waitingText,
    }));
  }

  if (!deferDeliveryCardsToHandoffDrawer) {
    if (currentDelivery) {
      nodes.push(buildDeliveryCardNode(currentDelivery, { isPrimary: true, hasUnfinishedWork, waitingText }));
    } else if (isReworkInProgress && !wf) {
      const reworkStatusCard = document.createElement('div');
      reworkStatusCard.className = 'delivery-card status-reworking';
      reworkStatusCard.dataset.workId = workId;
      reworkStatusCard.dataset.roundNo = String(runDetail.deliveryRound || (otherDeliveries.length + 1));

      const head = document.createElement('div');
      head.className = 'delivery-head';
      const badges = document.createElement('div');
      badges.className = 'delivery-badges';
      const roundTag = document.createElement('span');
      roundTag.className = 'delivery-round-tag';
      roundTag.textContent = `第 ${runDetail.deliveryRound || (otherDeliveries.length + 1)} 轮返工进行中`;
      badges.append(roundTag);
      head.append(badges);
      reworkStatusCard.append(head);

      if (waitingText) {
        const waitEl = document.createElement('div');
        waitEl.className = 'delivery-waiting-note';
        waitEl.textContent = waitingText;
        reworkStatusCard.append(waitEl);
      }
      nodes.push(reworkStatusCard);
    }

    if (otherDeliveries.length > 0) {
      const histSec = document.createElement('div');
      histSec.className = 'delivery-history-section';
      const histToggle = document.createElement('button');
      histToggle.type = 'button';
      histToggle.className = 'delivery-history-toggle';
      histToggle.dataset.action = 'toggle-delivery-history';
      histToggle.setAttribute('aria-expanded', String(Boolean(historyExpanded)));
      histToggle.textContent = `历史交付轮次 (${otherDeliveries.length})${historyExpanded ? ' ▴' : ' ▾'}`;
      histToggle.onclick = () => {
        deliveryHistoryExpandedByWork.set(workId, !historyExpanded);
        lastDeliveryPanelSig = '';
        renderDeliverySummaryPanel(draft, runId);
      };
      histSec.append(histToggle);

      if (historyExpanded) {
        const histList = document.createElement('div');
        histList.className = 'delivery-history-list';
        for (const oldD of otherDeliveries) {
          histList.append(buildDeliveryCardNode(oldD, { isPrimary: false }));
        }
        histSec.append(histList);
      }
      nodes.push(histSec);
    }
  }

  wrap.replaceChildren(...nodes);
  flushPendingDeliveryFocus();
}

function handleExecSummaryCtaClick(btn) {
  const ctx = btn?._u1Ctx;
  if (!ctx || !ctx.cta) return;
  const curCta = ctx.cta;
  if (curCta.kind === 'approve_merge') {
    const wrap = el('exec-approval-rows');
    const targetRow = (curCta.approvalId && wrap?.querySelector(`.exec-approval-row[data-approval-key="ap:${curCta.approvalId}"]`))
      || wrap?.querySelector('.exec-approval-row.is-pending')
      || wrap?.querySelector('.exec-approval-row');
    if (targetRow) {
      targetRow.classList.remove('just-focused');
      void targetRow.offsetWidth;
      targetRow.classList.add('just-focused');
      setTimeout(() => targetRow.classList.remove('just-focused'), 1400);
      targetRow.scrollIntoView({ block: 'nearest' });
      const focusTarget = targetRow.querySelector('.exec-inline-btn.approve, .approval-ev-pill, button');
      if (focusTarget) focusTarget.focus({ preventScroll: true });
    }
    return;
  }
  if (curCta.kind === 'handoff_failures') {
    const workId = ctx.runDetail?.workflowSession?.workId
      || ctx.runDetail?.workId
      || ctx.draft?.workflowSession?.workId
      || ctx.draft?.workId
      || ctx.runId
      || null;
    if (workId) {
      workflowHandoffExpandedByWork.set(workId, true);
      lastDeliveryPanelSig = '';
      renderDeliverySummaryPanel(ctx.draft, ctx.runId);
    }
    const wrap = el('delivery-summary-panel');
    const roundCard = curCta.roundNo
      ? wrap?.querySelector(`.handoff-round-card[data-round-no="${curCta.roundNo}"]`)
      : wrap?.querySelector('.handoff-round-card');
    const target = roundCard || wrap?.querySelector('.workflow-loop-card') || wrap;
    if (target) {
      target.classList.remove('just-focused');
      void target.offsetWidth;
      target.classList.add('just-focused');
      setTimeout(() => target.classList.remove('just-focused'), 1400);
      target.scrollIntoView({ block: 'nearest' });
    }
    return;
  }
  if (curCta.kind === 'open_review_task') {
    const rev = (ctx.tasks || []).find(t => t.taskId === curCta.taskId)
      || (ctx.tasks || []).find(t => t.kind === 'review' && t.acceptanceState === 'failed')
      || (ctx.tasks || []).find(t => t.kind === 'review');
    if (rev?.taskId) selectAgentTask(rev.taskId, true, true);
    return;
  }
  if (curCta.kind === 'open_failed_task' || curCta.kind === 'failed_task') {
    const failed = (ctx.tasks || []).find(t => t.taskId === curCta.taskId)
      || (ctx.tasks || []).find(t => ['FAILED', 'INTERRUPTED'].includes(t.state));
    if (failed?.taskId) selectAgentTask(failed.taskId, true, true);
    return;
  }
  if (curCta.kind === 'open_delivery' || curCta.kind === 'acceptance') {
    const wrap = el('delivery-summary-panel');
    if (wrap && !wrap.classList.contains('hidden')) {
      wrap.classList.remove('just-focused');
      void wrap.offsetWidth;
      wrap.classList.add('just-focused');
      setTimeout(() => wrap.classList.remove('just-focused'), 1400);
      wrap.scrollIntoView({ block: 'nearest' });
      const focusTarget = wrap.querySelector('.delivery-btn.accept, .delivery-btn, button');
      if (focusTarget) focusTarget.focus({ preventScroll: true });
    }
  }
}

function renderExecSummaryCta(draft, runId, runDetail, tasks, cta) {
  const slot = el('exec-cta-slot');
  if (!slot) return;
  if (!cta || !cta.label) {
    lastExecCtaSig = '';
    slot.classList.add('hidden');
    if (slot.childNodes.length) slot.replaceChildren();
    return;
  }
  const ctaSig = JSON.stringify([runId || '', cta.kind || '', cta.label || '', cta.taskId || '', cta.approvalId || '', cta.roundNo || '']);
  const existingBtn = slot.firstElementChild;
  if (ctaSig === lastExecCtaSig && existingBtn) {
    slot.classList.remove('hidden');
    existingBtn._u1Ctx = { draft, runId, runDetail, tasks, cta };
    return;
  }
  lastExecCtaSig = ctaSig;
  if (existingBtn && existingBtn.tagName === 'BUTTON' && existingBtn.dataset.ctaKind === (cta.kind || '')) {
    const nextCls = `exec-cta-btn kind-${cta.kind || 'default'}`;
    if (existingBtn.className !== nextCls) existingBtn.className = nextCls;
    if (existingBtn.textContent !== cta.label) existingBtn.textContent = cta.label;
    existingBtn.title = cta.title || cta.label;
    existingBtn._u1Ctx = { draft, runId, runDetail, tasks, cta };
    slot.classList.remove('hidden');
    return;
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `exec-cta-btn kind-${cta.kind || 'default'}`;
  btn.dataset.ctaKind = cta.kind || '';
  btn.textContent = cta.label;
  btn.title = cta.title || cta.label;
  btn._u1Ctx = { draft, runId, runDetail, tasks, cta };
  btn.onclick = () => handleExecSummaryCtaClick(btn);
  slot.classList.remove('hidden');
  slot.replaceChildren(btn);
}

function formatSummaryStopLabel(progress, tasks, runDetail) {
  const raw = String(progress?.stopLabel || '停止').trim();
  if (raw === '停止中') return '停止中';
  const wf = runDetail?.workflowSession || null;
  if (wf && isDuoModeValue(wf.mode)) return '停止协作';
  return '停止';
}

function formatSummaryTaskLabel(task) {
  if (!task) return '执行任务';
  const owner = task.roleName || task.agent || task.agentId || '执行 Agent';
  const cleanObj = String(task.objective || '').replace(/\s+/g, ' ').trim();
  if (cleanObj && !/^(?:子任务|execute|verify|repair|review)$/i.test(cleanObj)) {
    return `${owner} · ${cleanObj}`;
  }
  const cleanTool = String(task.latestTool || '').replace(/\s+/g, ' ').trim();
  if (cleanTool) return `${owner} · ${cleanTool}`;
  return `${owner}执行中`;
}

function deriveExecSummaryPresentation({ draft, tasks, runId, runDetail, progress, expanded, viewingHistorical }) {
  const total = tasks.length;
  const defaultHeadline = String(progress?.headline || '').trim();
  if (!total) {
    return {
      headline: defaultHeadline,
      title: defaultHeadline,
      dotCls: progress?.dotCls || 'roster-dot',
      compactExpanded: false,
      cta: progress?.cta || null,
      tone: 'neutral',
    };
  }

  const runningTasks = tasks.filter(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t?.state));
  const quotaWaitingTasks = runningTasks.filter(t => {
    const qw = getEffectiveTaskQuotaWait(t);
    return Boolean(qw && (qw.status === 'waiting' || qw.status === 'waiting_slot'));
  });
  const activeRunningTasks = runningTasks.filter(t => {
    const ps = getEffectiveTaskPauseState(t);
    if (ps === 'paused' || ps === 'resume_waiting_slot') return false;
    const qw = getEffectiveTaskQuotaWait(t);
    if (qw && (qw.status === 'waiting' || qw.status === 'waiting_slot')) return false;
    return true;
  });
  const pausedTasks = runningTasks.filter(t => getEffectiveTaskPauseState(t) === 'paused');
  const resumeWaitingTasks = runningTasks.filter(t => getEffectiveTaskPauseState(t) === 'resume_waiting_slot');
  const failedTasks = tasks.filter(t => ['FAILED', 'INTERRUPTED'].includes(t?.state));
  const doneTasks = tasks.filter(t => t?.state === 'SUCCEEDED');
  const pendingQuestions = getPendingTaskQuestionsForRun(draft, tasks, runId);
  const queuedSlotEntries = getQueuedAnsweredSlotTasksForRun(draft, tasks, runId, pendingQuestions);
  const queuedSlotTasks = queuedSlotEntries.length
    ? queuedSlotEntries.map(x => x.task)
    : tasks.filter(t => isTaskAnsweredWaitingSlot(t, runDetail || {}, draft));
  const approvals = (runDetail && (!runId || !runDetail.runId || runDetail.runId === runId) && Array.isArray(runDetail.approvals))
    ? runDetail.approvals
    : (!viewingHistorical && Array.isArray(draft?.approvals) ? draft.approvals : []);
  const pendingApprovals = approvals.filter(a => a?.decision === 'pending');
  const pendingApprovalTasks = tasks.filter(t => t?.state === 'WAITING_APPROVAL');
  const approvalCnt = Math.max(pendingApprovals.length, pendingApprovalTasks.length);
  const mergeState = deriveRunMergeState(tasks, runId, runDetail, viewingHistorical ? null : draft);
  const wf = runDetail?.workflowSession && isDuoModeValue(runDetail.workflowSession.mode)
    ? runDetail.workflowSession
    : (!viewingHistorical && draft?.workflowSession && isDuoModeValue(draft.workflowSession.mode) ? draft.workflowSession : null);
  const activeTests = Array.isArray(runDetail?.activeTests) ? runDetail.activeTests : [];
  const runStatus = (runDetail && (!runId || !runDetail.runId || runDetail.runId === runId))
    ? (runDetail.status || null)
    : (!viewingHistorical ? (draft?.runStatus || null) : null);
  const delivery = (runDetail && (!runId || !runDetail.runId || runDetail.runId === runId) && runDetail.delivery)
    ? runDetail.delivery
    : (!viewingHistorical && draft?.delivery && (!runId || !draft.delivery.runId || draft.delivery.runId === runId) ? draft.delivery : null);
  const deliveryStatus = delivery?.acceptanceStatus || null;
  const completionBlocker = window.SuperAgentSidebar?.getOrchestrationCompletionBlocker
    ? window.SuperAgentSidebar.getOrchestrationCompletionBlocker(tasks, {
      workflowMode: runDetail?.workflowMode || draft?.workflowMode || null,
      runStatus,
    })
    : null;
  const hasPassedReview = tasks.some(t => t?.kind === 'review' && t?.state === 'SUCCEEDED' && t?.acceptanceState === 'passed');
  const allSucceeded = total > 0 && doneTasks.length === total;

  // Historical run: strictly scoped to displayed historical tasks, read-only semantics
  if (viewingHistorical) {
    let fullHeadline;
    let dotCls = 'roster-dot';
    let tone = 'neutral';
    if (failedTasks.length > 0) {
      const f = failedTasks[0];
      const owner = f.roleName || f.agent || f.agentId || '任务';
      fullHeadline = failedTasks.length > 1
        ? `历史只读 · ${failedTasks.length} 项异常 · ${total} 个任务`
        : `历史只读 · ${owner}${f.state === 'INTERRUPTED' ? '已中断' : '执行失败'} · ${total} 个任务`;
      dotCls = 'roster-dot failed';
      tone = 'danger';
    } else if (completionBlocker?.kind === 'review_failed') {
      fullHeadline = `历史只读 · 审查未通过 · ${total} 个任务`;
      dotCls = 'roster-dot failed';
      tone = 'danger';
    } else if (mergeState.hasMerged) {
      fullHeadline = total > 1 ? `历史只读 · 已完成并合并 · ${total} 个任务` : '历史只读 · 已完成并合并';
      dotCls = 'roster-dot succeeded';
      tone = 'success';
    } else if (allSucceeded && hasPassedReview) {
      const revText = mergeState.hasMergeTarget ? '审查通过（未合并）' : '审查通过';
      fullHeadline = total > 1 ? `历史只读 · ${revText} · ${total} 个任务` : `历史只读 · ${revText}`;
      dotCls = 'roster-dot succeeded';
      tone = 'success';
    } else {
      fullHeadline = `历史只读 · 已完成 ${doneTasks.length}/${total}`;
      dotCls = allSucceeded ? 'roster-dot succeeded' : 'roster-dot';
      tone = allSucceeded ? 'success' : 'neutral';
    }
    return {
      headline: expanded ? `历史摘要 · ${total} 个任务` : fullHeadline,
      title: fullHeadline,
      dotCls,
      compactExpanded: expanded,
      cta: null,
      tone,
    };
  }

  let fullHeadline = defaultHeadline;
  let fullTitle = defaultHeadline;
  let dotCls = progress?.dotCls || 'roster-dot';
  let cta = progress?.cta || null;
  let tone = 'neutral';
  let expandedLabel = `执行摘要 · ${total} 个任务`;

  if (approvalCnt > 0) {
    const mergeAp = pendingApprovals.find(a => a.kind === 'git_merge' || a.kind === 'merge');
    const anyPendingAp = mergeAp || pendingApprovals[0] || null;
    const mergeTarget = anyPendingAp?.payload?.targetBranch || anyPendingAp?.targetBranch || 'main';
    const isMergeAp = anyPendingAp?.kind === 'git_merge' || anyPendingAp?.kind === 'merge';
    const apTitle = isMergeAp
      ? `等待审批合并到 ${mergeTarget}`
      : `存在 ${approvalCnt} 项待审批`;
    const failNote = failedTasks.length > 0 ? ` · ${failedTasks.length} 项异常` : '';
    const countNote = (!wf && total > 1) ? ` · ${total} 个任务` : '';
    fullHeadline = wf?.phase === 'waiting_user_confirmation'
      ? defaultHeadline
      : `${apTitle}${failNote}${countNote}`;
    fullTitle = fullHeadline;
    dotCls = 'roster-dot waiting';
    tone = 'warn';
    expandedLabel = total > 1 ? `执行摘要 · 待审批 · ${total} 个任务` : '执行摘要 · 待审批';
  } else if (!wf && pendingQuestions.length > 0) {
    const firstQ = pendingQuestions[0];
    const firstQTask = tasks.find(t => t.taskId === firstQ.taskId)
      || tasks.find(t => t.state === 'WAITING_USER_INPUT');
    const actor = firstQTask?.roleName ? `@${firstQTask.roleName}` : (firstQTask?.agent || '执行任务');
    const runNote = activeRunningTasks.length > 0 ? ` · ${activeRunningTasks.length} 项运行中` : '';
    const pauseNote = pausedTasks.length > 0 ? ` · ${pausedTasks.length} 项已暂停` : '';
    const failNote = failedTasks.length > 0 ? ` · ${failedTasks.length} 项异常` : '';
    const countNote = total > 1 ? ` · ${doneTasks.length}/${total} 已完成` : '';
    fullHeadline = pendingQuestions.length > 1
      ? `${pendingQuestions.length} 项任务待你答复${runNote}${pauseNote}${failNote}${countNote}`
      : `${actor} 待你答复${runNote}${pauseNote}${failNote}${countNote}`;
    fullTitle = firstQ.question ? `${fullHeadline}：${String(firstQ.question).replace(/\s+/g, ' ').trim()}` : fullHeadline;
    dotCls = 'roster-dot waiting';
    tone = 'warn';
    cta = null;
    expandedLabel = total > 1 ? `执行摘要 · 待答复 · ${total} 个任务` : '执行摘要 · 待答复';
  } else if (activeRunningTasks.length > 0 || activeTests.length > 0) {
    let isPauseReqOnly = false;
    if (!wf && activeRunningTasks.length === 1 && activeTests.length === 0) {
      const activeTask = activeRunningTasks[0];
      const ps = getEffectiveTaskPauseState(activeTask);
      const slotNote = queuedSlotTasks.length > 0 ? ` · ${queuedSlotTasks.length} 项等空位` : '';
      const pauseNote = pausedTasks.length > 0 ? ` · ${pausedTasks.length} 项已暂停` : '';
      const failNote = failedTasks.length > 0 ? ` · ${failedTasks.length} 项异常` : '';
      const countNote = total > 1 ? ` · ${total} 个任务` : '';
      if (ps === 'pause_requested') {
        isPauseReqOnly = true;
        const actor = activeTask.roleName ? `@${activeTask.roleName}` : (activeTask.agent || '执行任务');
        fullHeadline = `${actor} 已请求暂停，本轮结束后生效${slotNote}${pauseNote}${failNote}${countNote}`;
        fullTitle = fullHeadline;
      } else {
        const baseLabel = formatSummaryTaskLabel(activeTask);
        fullHeadline = `${baseLabel}${slotNote}${pauseNote}${failNote}${countNote}`;
        const toolName = String(activeTask.latestTool || '').trim();
        fullTitle = toolName ? `${fullHeadline}（当前操作：${toolName}）` : fullHeadline;
      }
    } else if (!wf && activeRunningTasks.length > 1) {
      const roleNames = activeRunningTasks.slice(0, 2).map(t => (t.roleName ? `@${t.roleName}` : (t.agent || 'Agent')));
      const extraRun = activeRunningTasks.length > 2 ? ` 等 ${activeRunningTasks.length} 项` : '';
      const slotNote = queuedSlotTasks.length > 0 ? ` · ${queuedSlotTasks.length} 项等空位` : '';
      const pauseNote = pausedTasks.length > 0 ? ` · ${pausedTasks.length} 项已暂停` : '';
      const failNote = failedTasks.length > 0 ? ` · ${failedTasks.length} 项异常` : '';
      fullHeadline = `${activeRunningTasks.length} 项运行中（${roleNames.join('、')}${extraRun}）${slotNote}${pauseNote}${failNote} · 共 ${total} 个任务`;
      fullTitle = defaultHeadline ? `${fullHeadline}｜${defaultHeadline}` : fullHeadline;
    }
    dotCls = 'roster-dot running pulse';
    tone = failedTasks.length > 0 ? 'danger' : (isPauseReqOnly ? 'warn' : 'info');
    expandedLabel = isPauseReqOnly
      ? (total > 1 ? `执行摘要 · 已请求暂停 · ${total} 个任务` : '执行摘要 · 已请求暂停')
      : (total > 1 ? `执行摘要 · ${total} 个任务` : '执行摘要 · 运行中');
  } else if (!wf && quotaWaitingTasks.length > 0) {
    const firstQwTask = quotaWaitingTasks[0];
    const firstQw = getEffectiveTaskQuotaWait(firstQwTask);
    const isSlot = firstQw?.status === 'waiting_slot';
    const actor = firstQwTask?.roleName ? `@${firstQwTask.roleName}` : (firstQwTask?.agent || '执行任务');
    const localTime = firstQw?.resetAt ? (window.SuperAgentSidebar?.formatQuotaResetLocalDateTime?.(firstQw.resetAt) || '') : '';
    const failNote = failedTasks.length > 0 ? ` · ${failedTasks.length} 项异常` : '';
    const countNote = total > 1 ? ` · ${total} 个任务` : '';
    fullHeadline = quotaWaitingTasks.length > 1
      ? `${quotaWaitingTasks.length} 项任务等待 Codex 额度恢复${failNote}${countNote}`
      : (isSlot
        ? `${actor} 已到重置时间，等待并发空位${failNote}${countNote}`
        : `${actor} 等待 Codex 额度恢复${localTime ? `（预计 ${localTime}）` : ''}${failNote}${countNote}`);
    fullTitle = fullHeadline;
    dotCls = isSlot ? 'roster-dot queued' : 'roster-dot waiting';
    tone = isSlot ? 'info' : 'warn';
    cta = null;
    expandedLabel = total > 1 ? `执行摘要 · ${isSlot ? '等待空位' : '等待额度'} · ${total} 个任务` : `执行摘要 · ${isSlot ? '等待空位' : '等待额度'}`;
  } else if (!wf && pausedTasks.length > 0) {
    const firstPaused = pausedTasks[0];
    const actor = firstPaused?.roleName ? `@${firstPaused.roleName}` : (firstPaused?.agent || '执行任务');
    const failNote = failedTasks.length > 0 ? ` · ${failedTasks.length} 项异常` : '';
    const countNote = total > 1 ? ` · ${total} 个任务` : '';
    fullHeadline = pausedTasks.length > 1
      ? `${pausedTasks.length} 项任务已暂停（轮次边界）${failNote}${countNote}`
      : `${actor} 已暂停（轮次边界）${failNote}${countNote}`;
    fullTitle = fullHeadline;
    dotCls = 'roster-dot waiting';
    tone = 'warn';
    cta = null;
    expandedLabel = total > 1 ? `执行摘要 · 已暂停 · ${total} 个任务` : '执行摘要 · 已暂停';
  } else if (!wf && resumeWaitingTasks.length > 0) {
    const firstRes = resumeWaitingTasks[0];
    const actor = firstRes?.roleName ? `@${firstRes.roleName}` : (firstRes?.agent || '执行任务');
    const countNote = total > 1 ? ` · ${total} 个任务` : '';
    fullHeadline = `${actor} 已请求继续，等待并发空位${countNote}`;
    fullTitle = fullHeadline;
    dotCls = 'roster-dot queued';
    tone = 'info';
    cta = null;
    expandedLabel = total > 1 ? `执行摘要 · 等待空位 · ${total} 个任务` : '执行摘要 · 等待空位';
  } else if (!wf && queuedSlotTasks.length > 0) {
    const firstSlot = queuedSlotTasks[0];
    const actor = firstSlot?.roleName ? `@${firstSlot.roleName}` : (firstSlot?.agent || '执行任务');
    const failNote = failedTasks.length > 0 ? ` · ${failedTasks.length} 项异常` : '';
    const countNote = total > 1 ? ` · ${doneTasks.length}/${total} 已完成` : '';
    fullHeadline = `${actor} 已答复，等待并发空位${failNote}${countNote}`;
    fullTitle = fullHeadline;
    dotCls = 'roster-dot running pulse';
    tone = 'info';
    cta = null;
    expandedLabel = total > 1 ? `执行摘要 · ${total} 个任务` : '执行摘要 · 等待空位';
  } else if (failedTasks.length > 0) {
    const f = failedTasks[0];
    const owner = f.roleName || f.agent || f.agentId || '任务';
    fullHeadline = failedTasks.length > 1
      ? `${owner}${f.state === 'INTERRUPTED' ? '已中断' : '执行失败'} 等 ${failedTasks.length} 项异常${total > 1 ? ` · ${total} 个任务` : ''}`
      : `${owner}${f.state === 'INTERRUPTED' ? '已中断' : '执行失败'}${total > 1 ? ` · ${total} 个任务` : ''}`;
    fullTitle = f.objective ? `${fullHeadline}：${String(f.objective).replace(/\s+/g, ' ').trim()}` : fullHeadline;
    dotCls = 'roster-dot failed';
    tone = 'danger';
    expandedLabel = total > 1 ? `执行摘要 · ${total} 个任务` : '执行摘要 · 需处理';
  } else if (deliveryStatus === 'pending') {
    const prefix = mergeState.hasMerged ? '已合并 · 待人工验收' : '交付已就绪 · 待人工验收';
    fullHeadline = total > 1 ? `${prefix} · ${total} 个任务` : prefix;
    fullTitle = fullHeadline;
    dotCls = 'roster-dot waiting';
    tone = 'warn';
    if (!cta && delivery?.id) {
      cta = { kind: 'acceptance', deliveryId: delivery.id, label: '去验收确认' };
    }
    expandedLabel = total > 1
      ? `执行摘要 · ${mergeState.hasMerged ? '已合并待验收' : '待验收'} · ${total} 个任务`
      : `执行摘要 · ${mergeState.hasMerged ? '已合并待验收' : '待验收'}`;
  } else if (completionBlocker && runningTasks.length === 0) {
    const isRevFailed = completionBlocker.kind === 'review_failed';
    const isUncovered = completionBlocker.kind === 'uncovered_write';
    fullHeadline = isRevFailed
      ? `审查未通过 · 请查看审查意见${total > 1 ? ` · ${total} 个任务` : ''}`
      : (isUncovered
        ? `待独立审查 · 请核查写入改动${total > 1 ? ` · ${total} 个任务` : ''}`
        : `审查待确认 · 请查看审查详情${total > 1 ? ` · ${total} 个任务` : ''}`);
    fullTitle = fullHeadline;
    dotCls = isRevFailed ? 'roster-dot failed' : 'roster-dot waiting';
    tone = isRevFailed ? 'danger' : 'warn';
    if (isRevFailed && !expanded) {
      const revTask = completionBlocker.task
        || tasks.find(t => t.kind === 'review' && t.acceptanceState === 'failed')
        || tasks.find(t => t.kind === 'review');
      if (revTask?.taskId) {
        cta = { kind: 'open_review_task', taskId: revTask.taskId, label: '查看审查', title: '展开并定位未通过的审查任务' };
      }
    }
    expandedLabel = total > 1
      ? `执行摘要 · ${isRevFailed ? '审查未通过' : '待审查'} · ${total} 个任务`
      : `执行摘要 · ${isRevFailed ? '审查未通过' : '待审查'}`;
  } else if (deliveryStatus === 'accepted' || runStatus === 'COMPLETED' || allSucceeded) {
    if (mergeState.hasMerged) {
      fullHeadline = total > 1 ? `已完成并合并 · ${total} 个任务` : '已完成并合并';
      expandedLabel = total > 1 ? `执行摘要 · 已合并 · ${total} 个任务` : '执行摘要 · 已合并';
    } else if (allSucceeded && hasPassedReview) {
      const revText = mergeState.hasMergeTarget ? '审查通过（未合并）' : '审查通过';
      fullHeadline = total > 1 ? `${revText} · ${total} 个任务` : revText;
      expandedLabel = total > 1 ? `执行摘要 · ${revText} · ${total} 个任务` : `执行摘要 · ${revText}`;
    } else {
      expandedLabel = total > 1 ? `执行摘要 · ${total} 个任务` : '执行摘要 · 已完成';
    }
    fullTitle = fullHeadline;
    dotCls = 'roster-dot succeeded';
    tone = 'success';
  }

  return {
    headline: expanded ? expandedLabel : fullHeadline,
    title: fullTitle || fullHeadline,
    dotCls,
    compactExpanded: expanded,
    cta,
    tone,
  };
}

function reconcileExecInlineAlerts(alertsWrap, failedTasks, draft, viewingHistorical) {
  if (!alertsWrap) return;
  const hasFailed = failedTasks.length > 0;
  alertsWrap.classList.toggle('hidden', !hasFailed);
  if (!hasFailed) {
    if (lastInlineAlertsSig !== '' || alertsWrap.childNodes.length) {
      lastInlineAlertsSig = '';
      alertsWrap.replaceChildren();
    }
    return;
  }

  const alertSig = JSON.stringify([
    draft?.id || '',
    viewingHistorical,
    failedTasks.map(t => [t.taskId || t.id, t.state, t.version, t.retryCount || 0, t.roleName || '', t.objective || '']),
  ]);
  const existingByKey = new Map();
  for (const child of alertsWrap.children) {
    if (child.dataset?.alertKey) existingByKey.set(child.dataset.alertKey, child);
  }
  if (alertSig === lastInlineAlertsSig && existingByKey.size > 0) {
    for (const ft of failedTasks.slice(0, 2)) {
      const key = `task:${ft.taskId || ft.id}`;
      const pill = existingByKey.get(key);
      if (pill) pill._u2AlertCtx = { task: ft, draft, viewingHistorical };
    }
    return;
  }
  lastInlineAlertsSig = alertSig;

  const desired = [];
  for (const ft of failedTasks.slice(0, 2)) {
    const key = `task:${ft.taskId || ft.id}`;
    const name = ft.roleName ? `@${ft.roleName}` : (ft.planKey || ft.id);
    const statusWord = ft.state === 'INTERRUPTED' ? '已中断' : '失败';
    const nextText = `${name} ${statusWord}`;
    const nextTitle = ft.objective ? `${nextText}：${String(ft.objective).replace(/\s+/g, ' ').trim()}` : nextText;
    const canRetry = Boolean(!viewingHistorical && ft.taskId && (ft.retryCount ?? 0) < (ft.maxRetries ?? 2));

    let pill = existingByKey.get(key);
    if (!pill || pill.dataset.conversationId !== (draft?.id || '')) {
      pill = document.createElement('div');
      pill.className = 'exec-alert-pill danger';
      pill.dataset.alertKey = key;
      pill.dataset.taskId = ft.taskId || ft.id || '';
      pill.dataset.conversationId = draft?.id || '';

      const label = document.createElement('span');
      label.className = 'exec-alert-text';
      label.textContent = nextText;
      label.title = nextTitle;

      const actions = document.createElement('span');
      actions.className = 'exec-alert-actions';

      const inspectBtn = document.createElement('button');
      inspectBtn.type = 'button';
      inspectBtn.className = 'exec-inline-btn neutral';
      inspectBtn.dataset.alertAction = 'inspect';
      inspectBtn.textContent = '排查';
      inspectBtn.onclick = () => {
        const cur = pill._u2AlertCtx;
        if (cur?.task?.taskId) selectAgentTask(cur.task.taskId, true, true);
      };

      actions.append(inspectBtn);
      pill.append(label, actions);
    }

    pill._u2AlertCtx = { task: ft, draft, viewingHistorical };
    const labelEl = pill.querySelector('.exec-alert-text');
    if (labelEl) {
      if (labelEl.textContent !== nextText) labelEl.textContent = nextText;
      if (labelEl.title !== nextTitle) labelEl.title = nextTitle;
    }

    const actionsEl = pill.querySelector('.exec-alert-actions');
    if (actionsEl) {
      const existingRetry = actionsEl.querySelector('[data-alert-action="retry"]');
      const inspectBtn = actionsEl.querySelector('[data-alert-action="inspect"]');
      if (canRetry && !existingRetry) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'exec-inline-btn neutral';
        retryBtn.dataset.alertAction = 'retry';
        retryBtn.textContent = '重试';
        retryBtn.onclick = () => {
          const cur = pill._u2AlertCtx;
          if (cur?.task?.taskId) void handleRetryButtonClick(retryBtn, cur.task.taskId, cur.task.version, cur.draft);
        };
        actionsEl.insertBefore(retryBtn, inspectBtn || null);
      } else if (!canRetry && existingRetry) {
        existingRetry.remove();
      }
    }
    desired.push(pill);
  }

  if (failedTasks.length > 2) {
    const moreCnt = failedTasks.length - 2;
    const moreKey = 'overflow';
    const moreLabel = `+${moreCnt} 项异常`;
    let moreBtn = existingByKey.get(moreKey);
    if (!moreBtn) {
      moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'exec-alert-overflow';
      moreBtn.dataset.alertKey = moreKey;
      moreBtn.onclick = () => {
        const d = currentDraft();
        if (!d) return;
        executionExpandedByConv.set(d.id, true);
        agentFilter = 'failed';
        applyExecExpandedState(d, true, { animate: true, preserveAnchor: true });
        renderExecSummaryAndAlerts(d, getDisplayedRunTasks(d), getDisplayedRunId(d));
        renderExpandedExecutionDetails(d);
      };
    }
    if (moreBtn.textContent !== moreLabel) moreBtn.textContent = moreLabel;
    moreBtn.title = `展开查看全部 ${failedTasks.length} 项异常任务`;
    desired.push(moreBtn);
  }

  reconcileContainerChildren(alertsWrap, desired, { preserveFocused: true });
}

function renderExecSummaryAndAlerts(draft, tasks, runId) {
  const runDetail = activeRunDetail?.runId === runId ? activeRunDetail : null;
  const viewingHistorical = isViewingHistoricalRun(draft);
  const expanded = Boolean(tasks.length > 0 && isExecExpanded(draft));
  const failedTasks = tasks.filter(t => ['FAILED', 'INTERRUPTED'].includes(t.state));
  const replying = isDraftReplying(draft);
  const busy = isConversationBusy(draft);
  const progress = window.SuperAgentSidebar?.deriveLiveRunProgress
    ? window.SuperAgentSidebar.deriveLiveRunProgress(draft, runDetail, {
      replying,
      workflowStarting: Boolean(runId && startingWorkflowRunIds.has(runId)),
    })
    : {
      ownerKey: 'fallback',
      headline: tasks.length ? `${tasks.length} 个任务` : '处理中',
      dotCls: busy ? 'roster-dot running pulse' : 'roster-dot',
      pillText: busy ? '处理中' : '',
      pillTone: 'info',
      stopLabel: '停止',
      stopTitle: '停止当前运行（保留队列）',
      canStop: busy,
      cta: null,
    };

  const presentation = deriveExecSummaryPresentation({
    draft,
    tasks,
    runId,
    runDetail,
    progress,
    expanded,
    viewingHistorical,
  });

  const planSummaryEl = el('plan-summary');
  if (planSummaryEl) {
    if (planSummaryEl.textContent !== presentation.headline) {
      planSummaryEl.textContent = presentation.headline;
    }
    if (planSummaryEl.title !== presentation.title) {
      planSummaryEl.title = presentation.title;
    }
  }

  const summaryBar = document.getElementById('exec-summary-bar');
  if (summaryBar) {
    summaryBar.classList.toggle('is-expanded-compact', Boolean(presentation.compactExpanded));
    summaryBar.classList.toggle('has-inline-alerts', failedTasks.length > 0);
    const nextMode = presentation.compactExpanded ? 'expanded' : 'collapsed';
    if (summaryBar.dataset.mode !== nextMode) summaryBar.dataset.mode = nextMode;
    if (summaryBar.dataset.tone !== presentation.tone) summaryBar.dataset.tone = presentation.tone;
    if (draft?.id) {
      const prevKey = lastOwnerKeyByConv.get(draft.id);
      if (prevKey && progress.ownerKey && prevKey !== progress.ownerKey && !prefersReducedMotion()) {
        summaryBar.classList.remove('handoff-flash');
        void summaryBar.offsetWidth;
        summaryBar.classList.add('handoff-flash');
        clearTimeout(summaryBar._handoffFlashTimer);
        summaryBar._handoffFlashTimer = setTimeout(() => summaryBar.classList.remove('handoff-flash'), 680);
      }
      if (progress.ownerKey) lastOwnerKeyByConv.set(draft.id, progress.ownerKey);
    }
  }

  const dot = el('exec-summary-dot');
  if (dot && dot.className !== presentation.dotCls) {
    dot.className = presentation.dotCls;
  }

  const runPill = el('run-status-pill');
  if (runPill) {
    if (progress.pillText) {
      if (runPill.textContent !== progress.pillText) runPill.textContent = progress.pillText;
      const nextPillCls = `pill ${progress.pillTone || 'info'}`;
      if (runPill.className !== nextPillCls) runPill.className = nextPillCls;
    } else if (!runPill.classList.contains('hidden') || runPill.textContent !== '') {
      runPill.textContent = '';
      runPill.classList.add('hidden');
    }
  }

  const stopBtn = el('btn-stop-turn');
  const showStop = !viewingHistorical && Boolean(progress.canStop || busy);
  const stopLabel = formatSummaryStopLabel(progress, tasks, runDetail);
  const stopTitle = progress.stopTitle || (progress.stopLabel && progress.stopLabel !== '停止' ? `${progress.stopLabel}（保留队列）` : '停止当前运行（保留队列）');
  if (stopBtn) {
    stopBtn.classList.toggle('hidden', !showStop);
    if (stopBtn.disabled !== !showStop) stopBtn.disabled = !showStop;
    if (stopBtn.textContent !== stopLabel) stopBtn.textContent = stopLabel;
    if (stopBtn.title !== stopTitle) stopBtn.title = stopTitle;
    if (stopBtn.getAttribute('aria-label') !== stopTitle) stopBtn.setAttribute('aria-label', stopTitle);
  }
  const composerStopBtn = el('composer-stop-btn');
  if (composerStopBtn) {
    composerStopBtn.classList.toggle('hidden', !showStop);
    if (composerStopBtn.disabled !== !showStop) composerStopBtn.disabled = !showStop;
    const composerStopTitle = progress.stopTitle || '停止当前运行';
    if (composerStopBtn.title !== composerStopTitle) composerStopBtn.title = composerStopTitle;
  }

  if (!tasks.length) {
    renderExecSummaryCta(draft, runId, runDetail, tasks, null);
    if (el('exec-approval-rows')) {
      el('exec-approval-rows').classList.add('hidden');
      if (el('exec-approval-rows').childNodes.length) el('exec-approval-rows').replaceChildren();
    }
    if (el('exec-question-rows')) {
      el('exec-question-rows').classList.add('hidden');
      if (el('exec-question-rows').childNodes.length) el('exec-question-rows').replaceChildren();
    }
    if (el('delivery-summary-panel')) {
      el('delivery-summary-panel').classList.add('hidden');
      if (el('delivery-summary-panel').childNodes.length) el('delivery-summary-panel').replaceChildren();
    }
    if (el('exec-inline-alerts')) {
      el('exec-inline-alerts').classList.add('hidden');
      if (el('exec-inline-alerts').childNodes.length) el('exec-inline-alerts').replaceChildren();
      lastInlineAlertsSig = '';
    }
    lastDeliveryPanelSig = '';
    return;
  }

  // Dedicated approval row(s) directly below the summary bar (keeps summary row clean & branch names fully readable!)
  renderDedicatedApprovalRows(draft, tasks, runId);

  // Compact in-place task question card(s) strictly scoped to the current conversation & run
  renderDedicatedQuestionRows(draft, tasks, runId);

  // Engineering delivery summary & human acceptance actions (separate from Git merge approval)
  renderDeliverySummaryPanel(draft, runId);

  const hasFailed = failedTasks.length > 0;
  // Single contextual CTA next to the summary controls (omit redundant approve, failed-task, or already-visible primary acceptance CTAs)
  const candidateCta = presentation.cta;
  const redundantApprovalCta = (
    candidateCta?.kind === 'approve_merge'
    && Boolean(el('exec-approval-rows')?.querySelector('.exec-approval-row.is-pending'))
  );
  const redundantFailedCta = (
    (candidateCta?.kind === 'failed_task' || candidateCta?.kind === 'open_failed_task')
    && hasFailed
  );
  const deliveryPanelEl = el('delivery-summary-panel');
  const hasVisibleAcceptAction = Boolean(
    deliveryPanelEl
    && !deliveryPanelEl.classList.contains('hidden')
    && deliveryPanelEl.querySelector('.delivery-card.status-pending .delivery-btn.accept'),
  );
  const redundantAcceptanceCta = (
    (candidateCta?.kind === 'acceptance' || candidateCta?.kind === 'open_delivery')
    && hasVisibleAcceptAction
  );
  const effectiveCta = (redundantApprovalCta || redundantFailedCta || redundantAcceptanceCta)
    ? null
    : candidateCta;
  renderExecSummaryCta(draft, runId, runDetail, tasks, effectiveCta);

  // Inline alerts on summary bar are reserved for failed/interrupted tasks, reconciled in-place to preserve focus
  reconcileExecInlineAlerts(el('exec-inline-alerts'), failedTasks, draft, viewingHistorical);
}

function formatSupervisorDisplayName() {
  if (!lastModelSettings) return '';
  if (lastModelSettings.provider === 'acp') {
    const name = lastModelSettings.acpAgent?.name || lastModelSettings.model || 'ACP';
    const sub = lastModelSettings.acpAgent?.model ? ` · ${lastModelSettings.acpAgent.model}` : '';
    return `${name}${sub}`;
  }
  const prov = PROVIDER_HINTS[lastModelSettings.provider]?.label || lastModelSettings.provider || '';
  const mod = lastModelSettings.model || '';
  return [prov, mod].filter(Boolean).join(' · ');
}

function buildBusyFeedbackText(runId, startedAtMs = null) {
  const sup = formatSupervisorDisplayName();
  const who = sup ? `Orca（${sup}）` : 'Orca';
  const elapsedSec = startedAtMs ? Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)) : 0;
  const timerStr = elapsedSec > 0 ? `（已等待 ${elapsedSec}s）` : '';
  return runId
    ? `${who} 正在响应指令并协调手下 Agent…${timerStr}`
    : `${who} 正在分析任务并安排分工…${timerStr}`;
}

function handleSteerRpcResponse(draft, res) {
  if (!draft || !res) return false;
  if (res.queue) draft.queue = res.queue;
  if (Array.isArray(res.steers)) draft.steers = mergeSteersById(draft.steers, res.steers);
  if (res.execution) draft.execution = res.execution;
  if (['STEER_TARGET_ENDED', 'STEER_TARGET_CHANGED', 'STEER_REJECTED', 'STEER_DELIVERY_UNKNOWN'].includes(res.code)) {
    steerConflictByConv.set(draft.id, res);
    if (res.steer?.id) dismissedSteerRecoveryIds.delete(res.steer.id);
    return false;
  }
  steerConflictByConv.delete(draft.id);
  if (res.message && typeof res.message === 'object') {
    draft.messages = Array.isArray(draft.messages) ? draft.messages : [];
    if (!draft.messages.some(m => m.id === res.message.id)) {
      draft.messages.push(res.message);
    }
  }
  return Boolean(res.ok);
}

function clearMatchingDraftInput(draft, text) {
  if (!draft || !text) return;
  if (getActiveDraftInputText(draft).trim() === String(text).trim()) {
    setActiveDraftInputText(draft, '');
    draft.followUpMentions = [];
    draft.goalMode = false;
    draft.orchestrationMode = false;
    draft.acpCommand = null;
    draft.attachedSkills = [];
    composerSteerAnchorByConv.delete(draft.id);
  }
}

function buildSteerRecoveryButtons(draft, {
  text = '',
  code = '',
  restoredToQueue = false,
  sourceQueueItemId = null,
  steerId = null,
  busy = false,
  currentTargetName = '',
} = {}) {
  const buttons = [];
  const markDismissed = () => {
    steerConflictByConv.delete(draft.id);
    if (steerId) dismissedSteerRecoveryIds.add(steerId);
    delete draft.error;
  };

  if (busy && text && code === 'STEER_TARGET_CHANGED') {
    const confirmNewBtn = document.createElement('button');
    confirmNewBtn.type = 'button';
    confirmNewBtn.className = 'btn-primary small';
    confirmNewBtn.dataset.steerConflictAction = 'confirm-new-target';
    const nextLabel = currentTargetName || getSteeringCapabilityInfo(draft).targetAgentName || '当前执行器';
    confirmNewBtn.textContent = `改发给 ${nextLabel}`;
    confirmNewBtn.onclick = async () => {
      confirmNewBtn.disabled = true;
      try {
        const live = getSteeringCapabilityInfo(draft);
        const expectedRunId = draft.execution ? (draft.execution.activeRunId ?? null) : null;
        const expectedTurnId = draft.execution ? (draft.execution.activeTurnId ?? null) : null;
        const payload = {
          conversationId: draft.id,
          expectedRunId,
          expectedTurnId,
          expectedTargetKey: live.targetExecutorKey || null,
          expectedAgentId: live.targetAgentId || null,
          expectedPhase: live.targetPhase || null,
          expectedTargetLabel: live.targetAgentName || null,
        };
        const useQueueItem = Boolean(
          restoredToQueue
          && sourceQueueItemId
          && (draft.queue?.items || []).some(i => i.id === sourceQueueItemId),
        );
        const res = useQueueItem
          ? await window.desktop.promoteQueuedToSteer({ ...payload, itemId: sourceQueueItemId })
          : await window.desktop.steerConversation({ ...payload, content: text });
        const ok = handleSteerRpcResponse(draft, res);
        if (ok) {
          delete draft.error;
          clearMatchingDraftInput(draft, text);
          const deliveredNow = ['delivered_live', 'applied'].includes(res?.steer?.deliveryStatus);
          showSaveStatus(
            deliveredNow
              ? `已送达 · ${res?.steer?.targetAgentName || nextLabel}`
              : `待投递 · ${res?.steer?.targetAgentName || nextLabel}`,
            { duration: 1600 },
          );
        }
      } catch (err) {
        draft.error = `改发引导失败：${cleanIpcError(err)}`;
      } finally {
        persistDrafts();
        displayDrafts({ skipAnimation: true });
      }
    };
    buttons.push(confirmNewBtn);
  }

  if (busy && text && ['STEER_REJECTED', 'STEER_DELIVERY_UNKNOWN'].includes(code)) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn-primary small';
    retryBtn.dataset.steerConflictAction = 'retry';
    retryBtn.textContent = '重试引导';
    retryBtn.onclick = async () => {
      retryBtn.disabled = true;
      try {
        const live = getSteeringCapabilityInfo(draft);
        const expectedRunId = draft.execution ? (draft.execution.activeRunId ?? null) : null;
        const expectedTurnId = draft.execution ? (draft.execution.activeTurnId ?? null) : null;
        const useQueueItem = Boolean(
          restoredToQueue
          && sourceQueueItemId
          && (draft.queue?.items || []).some(i => i.id === sourceQueueItemId),
        );
        const res = useQueueItem
          ? await window.desktop.promoteQueuedToSteer({
              conversationId: draft.id,
              itemId: sourceQueueItemId,
              expectedRunId,
              expectedTurnId,
              expectedTargetKey: live.targetExecutorKey || null,
              expectedAgentId: live.targetAgentId || null,
              expectedPhase: live.targetPhase || null,
              expectedTargetLabel: live.targetAgentName || null,
            })
          : await window.desktop.steerConversation({
              conversationId: draft.id,
              content: text,
              expectedRunId,
              expectedTurnId,
              expectedTargetKey: live.targetExecutorKey || null,
              expectedAgentId: live.targetAgentId || null,
              expectedPhase: live.targetPhase || null,
              expectedTargetLabel: live.targetAgentName || null,
            });
        const ok = handleSteerRpcResponse(draft, res);
        if (ok && steerId) dismissedSteerRecoveryIds.add(steerId);
        if (ok) {
          delete draft.error;
          clearMatchingDraftInput(draft, text);
          const deliveredNow = ['delivered_live', 'applied'].includes(res?.steer?.deliveryStatus);
          showSaveStatus(
            deliveredNow
              ? `已送达 · ${res?.steer?.targetAgentName || live.targetAgentName}`
              : '待投递 · 下一检查点',
            { duration: 1500 },
          );
        }
      } catch (err) {
        draft.error = `重试引导失败：${cleanIpcError(err)}`;
      } finally {
        persistDrafts();
        displayDrafts({ skipAnimation: true });
      }
    };
    buttons.push(retryBtn);
  }

  if (!restoredToQueue && text) {
    const enqueueBtn = document.createElement('button');
    enqueueBtn.type = 'button';
    enqueueBtn.className = code === 'STEER_TARGET_CHANGED' ? 'btn-secondary small' : 'btn-primary small';
    enqueueBtn.dataset.steerConflictAction = 'enqueue';
    enqueueBtn.textContent = '加入队列';
    enqueueBtn.onclick = async () => {
      enqueueBtn.disabled = true;
      try {
        const res = await window.desktop.enqueueMessage({
          conversationId: draft.id,
          content: text,
          mentions: [],
          directives: {},
          executionMode,
          team: team().map(a => a.id),
        });
        markDismissed();
        clearMatchingDraftInput(draft, text);
        if (res?.queue) draft.queue = res.queue;
        if (res?.execution) draft.execution = res.execution;
        const pos = res?.item?.position || res?.queue?.items?.length || 1;
        showSaveStatus(`已加入队列 · 第 ${pos} 条`, { duration: 1500 });
      } catch (err) {
        draft.error = `加入队列失败：${cleanIpcError(err)}`;
      } finally {
        persistDrafts();
        displayDrafts({ skipAnimation: true });
      }
    };
    buttons.push(enqueueBtn);
  }

  if (text) {
    const restoreInputBtn = document.createElement('button');
    restoreInputBtn.type = 'button';
    restoreInputBtn.className = 'btn-secondary small';
    restoreInputBtn.dataset.steerConflictAction = code === 'STEER_TARGET_CHANGED' ? 'keep-draft' : 'restore-input';
    restoreInputBtn.textContent = code === 'STEER_TARGET_CHANGED' ? '留在输入框' : '放回输入框';
    restoreInputBtn.onclick = () => {
      markDismissed();
      setActiveDraftInputText(draft, text);
      if (code === 'STEER_TARGET_CHANGED') {
        const snap = snapshotSteerTarget(getSteeringCapabilityInfo(draft));
        if (snap) composerSteerAnchorByConv.set(draft.id, snap);
        else composerSteerAnchorByConv.delete(draft.id);
      }
      if (active === draft.id) {
        el('draft').focus();
      }
      persistDrafts();
      displayDrafts({ skipAnimation: true });
    };
    buttons.push(restoreInputBtn);
  }

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'btn-secondary small';
  dismissBtn.dataset.steerConflictAction = code === 'STEER_TARGET_ENDED' ? 'discard' : 'dismiss';
  dismissBtn.textContent = code === 'STEER_TARGET_ENDED' ? '丢弃' : '关闭';
  dismissBtn.onclick = () => {
    markDismissed();
    if (code === 'STEER_TARGET_ENDED' && text) {
      clearMatchingDraftInput(draft, text);
    }
    persistDrafts();
    displayDrafts({ skipAnimation: true });
  };
  buttons.push(dismissBtn);
  return buttons;
}

function clearDraftAfterSubmittedVersion(draft, submittedVersion) {
  if (!draft || getDraftVersion(draft.id) !== submittedVersion) return false;
  if (usesFollowUpInput(draft)) draft.followUpText = '';
  else draft.body = '';
  draft.followUpMentions = [];
  draft.goalMode = false;
  draft.orchestrationMode = false;
  draft.acpCommand = null;
  draft.attachedSkills = [];
  composerSteerAnchorByConv.delete(draft.id);
  bumpDraftVersion(draft.id);
  if (active === draft.id) {
    const ta = el('draft');
    if (ta) {
      ta.value = '';
      autoResizeTextarea();
    }
  }
  return true;
}

function renderFailedEnqueueBar(draft) {
  const barEl = el('enqueue-failed-bar');
  if (!barEl || !draft) return;
  const entries = failedEnqueueByConv.get(draft.id) || [];
  if (!entries.length) {
    barEl.classList.add('hidden');
    if (barEl.childNodes.length) barEl.replaceChildren();
    return;
  }

  barEl.classList.remove('hidden');
  const latest = entries[entries.length - 1];

  const head = document.createElement('div');
  head.className = 'steer-conflict-head';
  const title = document.createElement('strong');
  title.textContent = entries.length > 1
    ? `⚠ ${entries.length} 条排队消息发送失败（已保留你当前正在输入的草稿）`
    : '⚠ 上一条排队消息发送失败（已保留你当前正在输入的草稿）';
  const meta = document.createElement('span');
  meta.className = 'steer-status-detail';
  meta.textContent = latest.reason ? `原因：${latest.reason}` : '';
  head.append(title, meta);

  const preview = document.createElement('div');
  preview.className = 'steer-conflict-preview';
  preview.textContent = latest.content || '';

  const actions = document.createElement('div');
  actions.className = 'steer-conflict-actions';

  const removeEntry = () => {
    const cur = (failedEnqueueByConv.get(draft.id) || []).filter(item => item.id !== latest.id);
    if (cur.length) failedEnqueueByConv.set(draft.id, cur);
    else failedEnqueueByConv.delete(draft.id);
  };

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'btn-primary small';
  retryBtn.dataset.enqueueFailedAction = 'retry';
  retryBtn.textContent = '重试加入队列';
  retryBtn.onclick = async () => {
    retryBtn.disabled = true;
    const convId = draft.id;
    try {
      const res = await window.desktop.enqueueMessage({
        conversationId: convId,
        content: latest.trimmed || String(latest.content || '').trim(),
        mentions: latest.mentions || [],
        directives: latest.directives || {},
        executionMode: latest.executionMode || executionMode,
        team: latest.team || team().map(a => a.id),
      });
      if (!res || res.ok === false) {
        throw new Error(res?.message || res?.reason || '后端未确认入队');
      }
      removeEntry();
      if (res.queue) draft.queue = res.queue;
      if (res.execution) draft.execution = res.execution;
      delete draft.error;
      const pos = res.item?.position || res.queue?.items?.length || 1;
      persistDrafts();
      if (active === convId) {
        displayDrafts({ skipAnimation: true, scrollToBottom: true });
        showSaveStatus(`已加入队列 · 第 ${pos} 条`, { duration: 2200, priority: 'receipt', convId });
      } else {
        scheduleSidebarRender();
      }
    } catch (err) {
      latest.reason = cleanIpcError(err);
      if (active === convId) displayDrafts({ skipAnimation: true });
      else scheduleSidebarRender();
    }
  };

  const restoreBtn = document.createElement('button');
  restoreBtn.type = 'button';
  restoreBtn.className = 'btn-secondary small';
  restoreBtn.dataset.enqueueFailedAction = 'restore';
  restoreBtn.textContent = '放回输入框';
  restoreBtn.onclick = () => {
    removeEntry();
    const restoreSkills = Array.isArray(latest.attachedSkills)
      ? latest.attachedSkills
      : (Array.isArray(latest.directives?.skillIds) ? latest.directives.skillIds.map(id => ({ id, name: id })) : []);
    if (restoreSkills.length) {
      const existing = new Map((draft.attachedSkills || []).map(s => [s.id, s]));
      for (const sk of restoreSkills) {
        if (sk?.id && !existing.has(sk.id)) existing.set(sk.id, { ...sk });
      }
      draft.attachedSkills = [...existing.values()];
    }
    const restoreMentions = Array.isArray(latest.mentions) ? latest.mentions : [];
    if (restoreMentions.length) {
      const mentionKey = usesFollowUpInput(draft) ? 'followUpMentions' : 'mentions';
      const existing = new Map((draft[mentionKey] || []).map(m => [m.id, m]));
      for (const m of restoreMentions) {
        if (m?.id && !existing.has(m.id)) existing.set(m.id, { ...m });
      }
      draft[mentionKey] = [...existing.values()];
    }
    if (latest.directives?.goalMode) draft.goalMode = true;
    if (latest.directives?.orchestrationMode) draft.orchestrationMode = true;
    if (latest.directives?.acpCommand && !draft.acpCommand) draft.acpCommand = latest.directives.acpCommand;
    const curText = getActiveDraftInputText(draft);
    const merged = curText.trim()
      ? `${curText}\n${latest.content || ''}`
      : (latest.content || '');
    setActiveDraftInputText(draft, merged);
    if (active === draft.id) {
      const ta = el('draft');
      ta?.focus();
    }
    persistDrafts();
    displayDrafts({ skipAnimation: true });
  };

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'btn-secondary small';
  dismissBtn.dataset.enqueueFailedAction = 'dismiss';
  dismissBtn.textContent = '忽略';
  dismissBtn.onclick = () => {
    removeEntry();
    displayDrafts({ skipAnimation: true });
  };

  actions.append(retryBtn, restoreBtn, dismissBtn);
  barEl.replaceChildren(head, preview, actions);
}

function renderQueueAndSteerPanels(draft) {
  const conflictEl = el('steer-conflict-bar');
  const statusEl = el('steer-status-bar');
  const queuePanel = el('queue-panel');
  if (!conflictEl || !statusEl || !queuePanel || !draft) return;

  renderFailedEnqueueBar(draft);

  const busy = isConversationBusy(draft);
  const steering = getSteeringCapabilityInfo(draft);
  const anchor = reconcileSteerAnchorWithLive(draft, steering);

  // 1. Steer failure / unknown / stale-target recovery banner (originalText preserved; never auto-repeated)
  const conflict = steerConflictByConv.get(draft.id) || null;
  if (conflict) {
    conflictEl.classList.remove('hidden');
    const head = document.createElement('div');
    head.className = 'steer-conflict-head';
    const title = document.createElement('strong');
    if (conflict.code === 'STEER_TARGET_CHANGED') {
      title.textContent = `⚠ 目标已变化：原为 ${conflict.previousTargetLabel || '原执行目标'}，当前已切换至 ${conflict.currentTargetName || steering.targetAgentName || '新执行器'}（已保留草稿，未自动发送）`;
    } else if (conflict.code === 'STEER_DELIVERY_UNKNOWN') {
      title.textContent = '⚠ 连接中断，引导投递结果未知（已保留原文，未自动重发或加入下轮）';
    } else if (conflict.code === 'STEER_REJECTED') {
      title.textContent = conflict.restoredToQueue
        ? `⚠ 驱动拒收引导，已恢复到队列第 #${conflict.originalPosition || '?'} 位（可重试）`
        : '⚠ 驱动明确拒收此引导（已保留原文，可重试）';
    } else {
      title.textContent = conflict.restoredToQueue
        ? `⚠ 目标运行在投递前已结束，已保留原文并恢复到队列第 #${conflict.originalPosition || '?'} 位`
        : '⚠ 目标运行在投递前已结束（已保留原文，未误投给下一轮）';
    }
    const meta = document.createElement('span');
    meta.className = 'steer-status-detail';
    const metaParts = [];
    if (conflict.code === 'STEER_TARGET_CHANGED') {
      metaParts.push(conflict.currentTargetSummary || steering.targetSummary || `当前：${steering.targetAgentName}`);
    } else if (conflict.targetAgentName) {
      metaParts.push(`原目标：${conflict.targetAgentName}`);
    }
    if (conflict.reason) metaParts.push(`原因：${conflict.reason}`);
    meta.textContent = metaParts.join(' · ');
    head.append(title, meta);

    const preview = document.createElement('div');
    preview.className = 'steer-conflict-preview';
    preview.textContent = conflict.originalText || '';

    const actions = document.createElement('div');
    actions.className = 'steer-conflict-actions';
    actions.append(...buildSteerRecoveryButtons(draft, {
      text: conflict.originalText || '',
      code: conflict.code || '',
      restoredToQueue: Boolean(conflict.restoredToQueue),
      sourceQueueItemId: conflict.sourceQueueItemId || null,
      steerId: conflict.steer?.id || null,
      busy,
      currentTargetName: conflict.currentTargetName || steering.targetAgentName || '',
    }));
    conflictEl.replaceChildren(head, preview, actions);
  } else {
    conflictEl.classList.add('hidden');
    if (conflictEl.childNodes.length) conflictEl.replaceChildren();
  }

  // 2. Steer receipt & ambiguous/stale target hint (only when receipt exists or target is ambiguous/changed)
  const steers = Array.isArray(draft.steers) ? draft.steers : [];
  const latestSteer = steers.length ? steers[steers.length - 1] : null;
  const targetSummaryText = steering.targetSummary || (steering.targetAgentName ? `发给 ${steering.targetAgentName}` : '');
  const showTargetHint = Boolean(busy && (anchor?.stale || steering.targetAmbiguous));
  const showStatusBar = Boolean(latestSteer || showTargetHint);

  if (showStatusBar) {
    statusEl.classList.remove('hidden');
    const main = document.createElement('div');
    main.className = 'steer-status-main';

    if (latestSteer) {
      const tag = document.createElement('span');
      const st = latestSteer.deliveryStatus || '';
      tag.className = `steer-delivery-tag${steerDeliveryToneClass(st)}`;
      tag.textContent = `${formatSteerDeliveryLabel(latestSteer)} · ${latestSteer.targetAgentName || steering.targetAgentName}`;

      const snippet = document.createElement('span');
      snippet.className = 'steer-status-text';
      snippet.title = latestSteer.content || '';
      snippet.textContent = latestSteer.content || '';

      main.append(tag, snippet);
      if (st !== 'queued_for_checkpoint' && latestSteer.deliveryDetail) {
        const detail = document.createElement('span');
        detail.className = 'steer-status-detail';
        detail.textContent = latestSteer.deliveryDetail;
        main.append(detail);
      }
    } else if (anchor?.stale) {
      const capTag = document.createElement('span');
      capTag.className = 'steer-delivery-tag warn';
      capTag.textContent = '目标已变化';
      const capDetail = document.createElement('span');
      capDetail.className = 'steer-status-detail';
      capDetail.textContent = `原为 ${anchor.label} · 当前${anchor.latestTargetSummary || targetSummaryText}`;
      main.append(capTag, capDetail);
    } else {
      const steerLabelInfo = getSteerButtonLabelInfo(steering);
      const capTag = document.createElement('span');
      capTag.className = `steer-delivery-tag${steering.supportsLiveDelivery ? ' live' : ''}`;
      capTag.textContent = targetSummaryText || `发给 ${steering.targetAgentName}`;
      const capDetail = document.createElement('span');
      capDetail.className = 'steer-status-detail';
      capDetail.textContent = steering.supportsLiveDelivery
        ? '可即时引导'
        : (steerLabelInfo.isWorkflowVerifyingCheckpoint ? '记录到下一轮/检查点，不中断当前验收' : '下一检查点生效');
      main.append(capTag, capDetail);
    }

    const latestNeedsRecovery = Boolean(
      latestSteer
      && ['unknown', 'failed', 'rejected'].includes(latestSteer.deliveryStatus)
      && (!conflict || conflict.steer?.id !== latestSteer.id)
      && !dismissedSteerRecoveryIds.has(latestSteer.id),
    );
    if (latestNeedsRecovery) {
      const rightActions = document.createElement('div');
      rightActions.className = 'steer-status-actions';
      rightActions.append(...buildSteerRecoveryButtons(draft, {
        text: latestSteer.content || '',
        code: latestSteer.deliveryStatus === 'unknown' ? 'STEER_DELIVERY_UNKNOWN' : 'STEER_REJECTED',
        restoredToQueue: false,
        sourceQueueItemId: latestSteer.sourceQueueItemId || null,
        steerId: latestSteer.id,
        busy,
      }));
      statusEl.replaceChildren(main, rightActions);
    } else if (latestSteer && busy && (anchor?.stale || (steering.targetAmbiguous && steering.targetAgentName && steering.targetAgentName !== (latestSteer.targetAgentName || '')))) {
      const rightHint = document.createElement('span');
      rightHint.className = 'steer-status-detail';
      rightHint.textContent = anchor?.stale
        ? `目标已变化 · 当前${anchor.latestTargetSummary || targetSummaryText}`
        : targetSummaryText;
      statusEl.replaceChildren(main, rightHint);
    } else {
      statusEl.replaceChildren(main);
    }
  } else {
    statusEl.classList.add('hidden');
    if (statusEl.childNodes.length) statusEl.replaceChildren();
  }

  // 3. Per-conversation persistent message queue panel
  const queue = draft.queue || { items: [], paused: false, pauseReason: null, pauseDetail: null };
  const items = Array.isArray(queue.items) ? queue.items : [];
  queuePanel.classList.toggle('hidden', items.length === 0);
  if (items.length === 0) {
    editingQueueItemByConv.delete(draft.id);
    if (el('queue-list')?.childNodes.length) el('queue-list').replaceChildren();
    return;
  }

  el('queue-panel-title').textContent = `待发送队列 (${items.length})`;
  const pausePill = el('queue-pause-pill');
  const resumeBtn = el('btn-resume-queue');
  const pauseReasonEl = el('queue-pause-reason');
  const blockedByApproval = (draft.execution?.pendingApprovalCount || 0) > 0;

  if (pausePill) pausePill.classList.toggle('hidden', !queue.paused);
  if (resumeBtn) {
    resumeBtn.classList.toggle('hidden', !queue.paused);
    resumeBtn.disabled = blockedByApproval;
    resumeBtn.title = blockedByApproval ? '存在待人工审批操作，请先处理审批后再恢复队列' : '恢复顺序消费队列消息';
  }
  if (pauseReasonEl) {
    if (queue.paused) {
      pauseReasonEl.textContent = formatQueuePauseReason(queue);
      pauseReasonEl.classList.remove('hidden');
    } else {
      pauseReasonEl.textContent = '';
      pauseReasonEl.classList.add('hidden');
    }
  }

  const listEl = el('queue-list');
  if (!listEl) return;

  const activeEdit = editingQueueItemByConv.get(draft.id) || null;
  const activeDomInput = listEl.querySelector('.queue-edit-input');
  if (
    activeEdit
    && activeDomInput
    && activeDomInput.dataset.convId === draft.id
    && activeDomInput.dataset.itemId === activeEdit.itemId
    && items.some(i => i.id === activeEdit.itemId)
  ) {
    // Keep live inline edit DOM/focus intact during background status ticks.
    return;
  }

  listEl.replaceChildren(...items.map((item, idx) => {
    const li = document.createElement('li');
    li.className = 'queue-item';
    li.dataset.queueItemId = item.id;

    if (activeEdit && activeEdit.itemId === item.id) {
      const editRow = document.createElement('div');
      editRow.className = 'queue-edit-row';

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'queue-edit-input';
      input.dataset.convId = draft.id;
      input.dataset.itemId = item.id;
      input.setAttribute('aria-label', '编辑排队消息');
      input.value = activeEdit.value ?? item.content ?? '';
      input.oninput = () => {
        editingQueueItemByConv.set(draft.id, { itemId: item.id, value: input.value });
      };

      const commitEdit = async () => {
        const nextText = String(input.value || '').trim();
        if (!nextText) return;
        saveBtn.disabled = true;
        try {
          const res = await window.desktop.updateQueuedMessage(draft.id, item.id, nextText);
          editingQueueItemByConv.delete(draft.id);
          if (res?.queue) draft.queue = res.queue;
          if (res?.execution) draft.execution = res.execution;
          persistDrafts();
          displayDrafts({ skipAnimation: true });
        } catch (err) {
          draft.error = `编辑排队消息失败：${cleanIpcError(err)}`;
          displayDrafts({ skipAnimation: true });
        }
      };

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'btn-primary small';
      saveBtn.dataset.queueAction = 'save-edit';
      saveBtn.textContent = '保存';
      saveBtn.onclick = () => void commitEdit();

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn-secondary small';
      cancelBtn.dataset.queueAction = 'cancel-edit';
      cancelBtn.textContent = '取消';
      cancelBtn.onclick = () => {
        editingQueueItemByConv.delete(draft.id);
        displayDrafts({ skipAnimation: true });
      };

      input.onkeydown = e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void commitEdit();
        } else if (e.key === 'Escape') {
          editingQueueItemByConv.delete(draft.id);
          displayDrafts({ skipAnimation: true });
        }
      };

      editRow.append(input, saveBtn, cancelBtn);
      li.append(editRow);
      setTimeout(() => {
        if (document.contains(input) && document.activeElement !== input) {
          input.focus();
          try { input.setSelectionRange(input.value.length, input.value.length); } catch {}
        }
      }, 0);
      return li;
    }

    const body = document.createElement('div');
    body.className = 'queue-item-body';
    const indexBadge = document.createElement('span');
    indexBadge.className = 'queue-item-index';
    indexBadge.textContent = `#${idx + 1}`;
    const textEl = document.createElement('span');
    textEl.className = 'queue-item-text';
    textEl.textContent = item.content || '';
    body.append(indexBadge, textEl);

    const actions = document.createElement('div');
    actions.className = 'queue-item-actions';

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'queue-act-btn';
    upBtn.dataset.queueAction = 'move-up';
    upBtn.textContent = '↑';
    upBtn.title = '上移';
    upBtn.disabled = idx === 0;
    upBtn.onclick = async () => {
      upBtn.disabled = true;
      try {
        const res = await window.desktop.reorderQueuedMessage(draft.id, item.id, { direction: 'up' });
        if (res?.queue) draft.queue = res.queue;
        if (res?.execution) draft.execution = res.execution;
        persistDrafts();
        displayDrafts({ skipAnimation: true });
      } catch (err) {
        draft.error = `调整顺序失败：${cleanIpcError(err)}`;
        displayDrafts({ skipAnimation: true });
      }
    };

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'queue-act-btn';
    downBtn.dataset.queueAction = 'move-down';
    downBtn.textContent = '↓';
    downBtn.title = '下移';
    downBtn.disabled = idx === items.length - 1;
    downBtn.onclick = async () => {
      downBtn.disabled = true;
      try {
        const res = await window.desktop.reorderQueuedMessage(draft.id, item.id, { direction: 'down' });
        if (res?.queue) draft.queue = res.queue;
        if (res?.execution) draft.execution = res.execution;
        persistDrafts();
        displayDrafts({ skipAnimation: true });
      } catch (err) {
        draft.error = `调整顺序失败：${cleanIpcError(err)}`;
        displayDrafts({ skipAnimation: true });
      }
    };

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'queue-act-btn';
    editBtn.dataset.queueAction = 'edit';
    editBtn.textContent = '编辑';
    editBtn.onclick = () => {
      editingQueueItemByConv.set(draft.id, { itemId: item.id, value: item.content || '' });
      displayDrafts({ skipAnimation: true });
    };

    const promoteBtn = document.createElement('button');
    promoteBtn.type = 'button';
    promoteBtn.className = 'queue-act-btn steer';
    promoteBtn.dataset.queueAction = 'promote';
    promoteBtn.textContent = '转为引导';
    promoteBtn.disabled = !busy;
    promoteBtn.title = busy ? `转为引导当前任务（目标：${steering.targetAgentName}）` : '仅在当前会话运行中可转为引导';
    promoteBtn.onclick = async () => {
      promoteBtn.disabled = true;
      try {
        const live = getSteeringCapabilityInfo(draft);
        const expectedRunId = draft.execution ? (draft.execution.activeRunId ?? null) : null;
        const expectedTurnId = draft.execution ? (draft.execution.activeTurnId ?? null) : null;
        const res = await window.desktop.promoteQueuedToSteer({
          conversationId: draft.id,
          itemId: item.id,
          expectedRunId,
          expectedTurnId,
          expectedTargetKey: live.targetExecutorKey || null,
          expectedAgentId: live.targetAgentId || null,
          expectedPhase: live.targetPhase || null,
          expectedTargetLabel: live.targetAgentName || null,
        });
        const ok = handleSteerRpcResponse(draft, res);
        if (!ok && res?.code !== 'STEER_TARGET_CHANGED' && res?.reason) {
          draft.error = `转为引导未成功：${res.reason}`;
        }
        persistDrafts();
        displayDrafts({ scrollToBottom: active === draft.id });
      } catch (err) {
        draft.error = `转为引导失败：${cleanIpcError(err)}`;
        displayDrafts({ skipAnimation: true });
      }
    };

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'queue-act-btn danger';
    removeBtn.dataset.queueAction = 'remove';
    removeBtn.textContent = '撤回';
    removeBtn.onclick = async () => {
      removeBtn.disabled = true;
      try {
        const res = await window.desktop.removeQueuedMessage(draft.id, item.id);
        if (res?.queue) draft.queue = res.queue;
        if (res?.execution) draft.execution = res.execution;
        persistDrafts();
        displayDrafts({ skipAnimation: true });
      } catch (err) {
        draft.error = `撤回失败：${cleanIpcError(err)}`;
        displayDrafts({ skipAnimation: true });
      }
    };

    actions.append(upBtn, downBtn, editBtn, promoteBtn, removeBtn);
    li.append(body, actions);
    return li;
  }));
}

// ===== Center Processing Feed Rendering =====
function displayPlan(draft, opts = {}) {
  const scroller = el('timeline-scroll');
  const isSameRenderedConv = renderedConversationId === draft.id;
  const pageBeforePlan = turnPageByConv.get(draft.id);
  const wasTimelineNearBottom = Boolean(
    isSameRenderedConv && scroller && (!pageBeforePlan || pageBeforePlan.mode === 'tail') && isTimelineNearBottom(scroller),
  );
  const feedReadingAnchor = (isSameRenderedConv && scroller && !wasTimelineNearBottom && !opts.scrollToBottom && !pendingScrollRestoreConvId)
    ? captureTimelineReadingAnchor(scroller, el('conversation-turns'))
    : null;
  const pinBottomIfNeeded = () => {
    if (!scroller) return;
    if (feedReadingAnchor) {
      restoreTimelineReadingAnchor(scroller, feedReadingAnchor);
      return;
    }
    if (pendingScrollRestoreConvId || isViewingHistoricalRun(draft)) return;
    if (!opts.scrollToBottom && (!wasTimelineNearBottom || turnPageByConv.get(draft.id)?.mode === 'anchor')) return;
    const scheduledConvId = draft.id;
    const scheduledSeq = workspaceScrollRestoreSeq;
    const scheduledTop = scroller.scrollTop;
    requestAnimationFrame(() => {
      if (currentView === 'workspace' && active === scheduledConvId && !pendingScrollRestoreConvId && workspaceScrollRestoreSeq === scheduledSeq) {
        if (!opts.scrollToBottom && Math.abs(scroller.scrollTop - scheduledTop) > 4) return;
        scroller.scrollTop = scroller.scrollHeight;
        scheduleChatAnchorActiveSync();
      }
    });
  };
  const tasks = getDisplayedRunTasks(draft);
  const hasTasks = tasks.length > 0;
  const runId = getDisplayedRunId(draft);
  const viewingHistorical = isViewingHistoricalRun(draft);
  const isBusy = isConversationBusy(draft);
  const hasQueue = Boolean(draft.queue?.items?.length);
  const hasSteers = Boolean(draft.steers?.length);
  const showFeed = hasTasks || viewingHistorical || isBusy || hasQueue || hasSteers || Boolean(draft.error) || Boolean(draft.messages?.length);

  el('hero').classList.toggle('hidden', showFeed);
  el('process-feed').classList.toggle('hidden', !showFeed);

  if (showFeed) {
    renderConversationTurns(draft, opts);
  } else {
    if (renderedConversationId !== draft.id) {
      parkCurrentConversationTurns();
    } else if (el('conversation-turns').childNodes.length) {
      el('conversation-turns').replaceChildren();
      activeTurnNodesByKey = new Map();
      lastRenderedTurnMeta = null;
    }
    renderedConversationId = draft.id;
    editingMessageId = null;
    inlineEditDrafts.clear();
    syncTurnPaginationBars(draft, null, 0);
    hideChatAnchors();
  }
  renderLiveConversationTurn(draft);
  syncComposerModeControls(draft);
  chatContext?.updateContextPill?.(draft);
  renderAttachmentStrip(draft);

function renderDuoProgressBar(draft, runDetailForBar) {
  const bar = el('duo-progress-bar');
  if (!bar) return;
  const wf = isDuoModeValue(runDetailForBar?.workflowSession?.mode) ? runDetailForBar.workflowSession : null;
  if (!wf) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');

  const leadName = wf.leadAgentName || wf.leadAgentId || '主导者';
  const builderName = wf.builderAgentName || wf.builderAgentId || '施工方';
  const roundNo = Number(wf.currentRoundNo || 1);
  const maxRounds = Number(wf.maxRounds || 4);
  const phaseLabel = formatWorkflowPhaseLabel(wf);
  const isRunningPhase = !wf.paused && ['starting', 'lead_planning', 'building', 'lead_reviewing', 'developing', 'handoff_ready', 'verifying', 'reworking'].includes(wf.phase);

  const dot = el('duo-progress-dot');
  if (dot) {
    dot.className = isRunningPhase
      ? 'roster-dot running pulse'
      : (wf.phase === 'completed' ? 'roster-dot done' : (['blocked', 'aborted'].includes(wf.phase) ? 'roster-dot failed' : 'roster-dot waiting'));
  }

  const textEl = el('duo-progress-text');
  if (textEl) {
    textEl.textContent = `第 ${roundNo}/${maxRounds} 轮 · ${phaseLabel}`;
  }

  const rolesEl = el('duo-progress-roles');
  if (rolesEl) {
    const leadTag = document.createElement('span');
    leadTag.className = 'duo-role-badge is-lead';
    leadTag.textContent = `主导者 · ${leadName}`;
    const arrow = document.createElement('span');
    arrow.className = 'duo-progress-arrow';
    arrow.textContent = '→';
    const builderTag = document.createElement('span');
    builderTag.className = 'duo-role-badge is-builder';
    builderTag.textContent = `施工方 · ${builderName}`;
    rolesEl.replaceChildren(leadTag, arrow, builderTag);
  }

  const tokEl = el('duo-progress-tokens');
  if (tokEl) {
    const totalTok = Number(wf.tokenUsage?.totalTokens || 0);
    tokEl.classList.toggle('hidden', totalTok <= 0);
    if (totalTok > 0) {
      tokEl.textContent = `${totalTok.toLocaleString()} tokens`;
    }
  }

  const moreBtn = el('duo-more-btn');
  const moreMenu = el('duo-more-menu');
  if (moreBtn && moreMenu) {
    moreBtn.onclick = e => {
      e.stopPropagation();
      duoMoreMenuOpen = !duoMoreMenuOpen;
      moreMenu.classList.toggle('hidden', !duoMoreMenuOpen);
      moreBtn.setAttribute('aria-expanded', String(duoMoreMenuOpen));
    };

    const items = [];
    if (wf.paused && !['completed', 'aborted', 'stopped'].includes(wf.phase)) {
      items.push({
        label: '继续协作',
        onClick: async () => {
          await window.desktop.resumeWorkflow(wf.workId);
          await refreshActiveRun();
        },
      });
    } else if (!['completed', 'aborted', 'stopped', 'waiting_user_confirmation'].includes(wf.phase)) {
      items.push({
        label: '暂停协作',
        onClick: async () => {
          await window.desktop.pauseWorkflow(wf.workId);
          await refreshActiveRun();
        },
      });
    }
    if (['blocked', 'aborted', 'paused', 'max_rounds_reached'].includes(wf.phase)) {
      items.push({
        label: '重试验收',
        onClick: async () => {
          await window.desktop.retryWorkflowVerification(wf.workId);
          await refreshActiveRun();
        },
      });
    }
    items.push({
      label: workflowHandoffExpandedByWork.get(wf.workId) ? '收起交接证据' : '查看交接证据',
      onClick: () => {
        const cur = Boolean(workflowHandoffExpandedByWork.get(wf.workId));
        workflowHandoffExpandedByWork.set(wf.workId, !cur);
        lastDeliveryPanelSig = '';
        const d = currentDraft();
        if (d) renderDeliverySummaryPanel(d, getDisplayedRunId(d));
      },
    });
    if (wf.phase === 'waiting_user_confirmation' || runDetailForBar?.delivery) {
      items.push({
        label: '申请合并审批',
        onClick: async () => {
          await window.desktop.requestMerge(runDetailForBar.runId);
          await refreshActiveRun();
        },
      });
    }
    if (!['completed', 'aborted', 'stopped'].includes(wf.phase)) {
      items.push({
        label: '停止协作',
        danger: true,
        onClick: async () => {
          await window.desktop.stopWorkflow(wf.workId, '用户手动停止双 Agent 协作');
          await refreshActiveRun();
        },
      });
    }

    moreMenu.replaceChildren(...items.map(item => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `duo-more-item${item.danger ? ' danger' : ''}`;
      btn.role = 'menuitem';
      btn.textContent = item.label;
      btn.onclick = async () => {
        duoMoreMenuOpen = false;
        moreMenu.classList.add('hidden');
        moreBtn.setAttribute('aria-expanded', 'false');
        try {
          await item.onClick();
        } catch (err) {
          draft.error = cleanIpcError(err, '操作失败');
          displayDrafts({ skipAnimation: true });
        }
      };
      return btn;
    }));
  }
}

  const runDetailForBar = activeRunDetail?.runId === runId ? activeRunDetail : null;
  const isDuoRun = isDuoModeValue(runDetailForBar?.workflowSession?.mode);
  renderDuoProgressBar(draft, runDetailForBar);
  const hasPendingApproval = Boolean(
    (runDetailForBar?.approvals || []).some(a => a.decision === 'pending')
    || (pendingDirectApprovalsByConv.get(draft.id) || []).length > 0
    || tasks.some(t => t.state === 'WAITING_APPROVAL')
  );
  const hasPendingQuestion = Boolean(
    getPendingTaskQuestionsForRun(draft, tasks, runId).length > 0
    || tasks.some(t => t.state === 'WAITING_USER_INPUT')
  );
  const isSettledSimpleRun = (
    tasks.length === 1
    && tasks[0].kind === 'execute'
    && tasks[0].state === 'SUCCEEDED'
    && !viewingHistorical
    && !isDuoRun
    && !hasPendingApproval
    && !hasPendingQuestion
    && !runDetailForBar?.delivery
    && !executionExpandedByConv.get(draft.id)
    && Boolean(draft.messages?.some(m => m.metadata?.kind === 'task_result' || m.metadata?.taskId === tasks[0].taskId))
  );

  // Direct T3-Code runs & Duo Collaboration mode never show the heavy 6-button #exec-detail-body panel.
  // For Duo, keep #agent-turn visible with .is-duo-minimal so #exec-approval-rows and #delivery-summary-panel remain visible.
  const showProgressBar = !isSettledSimpleRun && (hasTasks || hasPendingQuestion || viewingHistorical || isDuoRun);
  const agentTurn = el('agent-turn');
  if (agentTurn) {
    agentTurn.classList.toggle('hidden', !showProgressBar);
    agentTurn.classList.toggle('is-duo-minimal', isDuoRun);
    agentTurn.dataset.runId = runId || '';
    agentTurn.dataset.historicalRun = viewingHistorical ? 'true' : 'false';
  }
  const toggleDetailBtn = el('btn-toggle-exec-detail');
  if (toggleDetailBtn) {
    toggleDetailBtn.classList.toggle('hidden', !hasTasks && !viewingHistorical);
  }

  const histBanner = el('historical-run-banner');
  const histLabel = el('historical-run-label');
  if (histBanner && histLabel) {
    histBanner.classList.toggle('hidden', !viewingHistorical);
    if (viewingHistorical) {
      const histGoal = (activeRunDetail?.runId === runId ? activeRunDetail?.goal : inspectedRunOverride?.goal) || '';
      const cleanGoal = histGoal ? String(histGoal).replace(/\s+/g, ' ').trim().slice(0, 80) : '';
      histLabel.textContent = cleanGoal ? `正在查看历史轮次：${cleanGoal}` : '正在查看该会话的历史轮次任务';
    } else {
      histLabel.textContent = '';
    }
  }

  // Orchestration-only nearby error banner (never hijacks normal draft.error / #direct-feedback)
  syncOrchestrationErrorBanner(draft);
  // Non-task or collapsed-drawer error banner (live coordinator status is unified into #exec-summary-bar)
  const directFb = el('direct-feedback');
  if (directFb) {
    if (draft.error && (!hasTasks || !isExecExpanded(draft))) {
      directFb.textContent = draft.error;
      directFb.className = 'feedback-bar error';
    } else {
      directFb.className = 'feedback-bar hidden';
    }
  }

  // Composer ALWAYS remains unlocked: idle -> normal send; busy -> queue (default) OR explicit steer
  const isFollowUpMode = usesFollowUpInput(draft);
  const activeInputText = isFollowUpMode ? (draft.followUpText || '') : (draft.body || '');
  const hasInput = Boolean(activeInputText.trim());
  const hasAttachments = getDraftAttachments(draft).length > 0;
  const steering = getSteeringCapabilityInfo(draft);
  const steerActionLabel = getSteerButtonLabelInfo(steering).label;

  const hasOrchestrationDirective = Boolean(draft.orchestrationMode)
    || parseOrchestrationDirective(activeInputText, false).isOrchestration;

  el('draft').readOnly = false;
  el('draft').placeholder = draft.orchestrationMode
    ? '请输入 /orchestration 多智能体协作目标（例如拆分模块并行开发并安排独立审查，⌘↵ 启动新协作任务）…'
    : (isBusy
        ? `任务运行中：输入消息加入队列（⌘↵），或点击「${steerActionLabel}」…`
        : '输入消息…（/ 技能，@ 引用文件或 Agent，⌘↵ 发送）');
  el('assign-label').textContent = hasOrchestrationDirective ? '启动协作' : (isBusy ? '加入队列' : '发送');
  el('assign').title = hasOrchestrationDirective
    ? '启动全新 /orchestration 多智能体协作任务 (⌘↵)'
    : (isBusy ? '加入当前会话待发送队列 (⌘↵)' : '发送 (⌘↵)');
  el('assign').disabled = !hasInput && !hasAttachments && !draft.orchestrationMode;
  el('assign').classList.toggle('is-queue', isBusy && !hasOrchestrationDirective);
  el('composer-box')?.classList.toggle('is-busy', isBusy);

  const steerBtn = el('btn-steer');
  if (steerBtn) {
    steerBtn.classList.toggle('hidden', !isBusy);
    steerBtn.disabled = !isBusy || !hasInput;
    steerBtn.textContent = steerActionLabel;
    steerBtn.title = `${steering.targetAgentName} · ${steering.deliveryCapabilityLabel || steerActionLabel}`;
  }

  renderDirectiveChips(draft);
  renderExecutionModePill(draft);
  renderMentionChips(draft);
  renderQueueAndSteerPanels(draft);
  renderComposerApprovalBar(draft, tasks, runId);

  // Always drive the unified progress bar (and #btn-stop-turn) whenever visible
  renderExecSummaryAndAlerts(draft, tasks, runId);

  if (!hasTasks) {
    const detailEl = el('agent-detail');
    const splitEl = el('agents-split');
    if (detailEl && splitEl && detailEl.parentNode !== splitEl) {
      splitEl.append(detailEl);
    }
    el('run-controls').classList.add('hidden');
    el('concurrent-bar').classList.add('hidden');
    el('agents-split').classList.add('hidden');
    el('plan').classList.add('hidden');
    el('feedback-bar').className = 'feedback-bar hidden';
    closeRunControlsMenu();
    if (!showProgressBar && el('exec-approval-rows')) {
      el('exec-approval-rows').classList.add('hidden');
    }
    if (!showProgressBar && el('exec-question-rows')) {
      el('exec-question-rows').classList.add('hidden');
    }
    lastExpandedDetailSig = '';
    lastPipelineControlsSig = '';
    pipelineReturnToGrid = null;
    pinBottomIfNeeded();
    return;
  }

  // Preserve the user's expanded/collapsed choice across background refreshes (default collapsed)
  const expanded = isExecExpanded(draft);
  applyExecExpandedState(draft, expanded, { animate: false, preserveAnchor: false });

  if (expanded) {
    renderExpandedExecutionDetails(draft);
  }
  agentThreadReader?.syncTaskSnapshot?.();
  pinBottomIfNeeded();
}

function closeRunControlsMenu() {
  const menu = el('run-controls-menu');
  const btn = el('btn-run-more');
  if (menu) menu.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function makePipelineStateChip(tone, label, iconKind = null) {
  const chip = document.createElement('span');
  chip.className = `pipeline-state-chip ${tone || 'muted'}`;
  if (iconKind) chip.append(makePipelineSvg(iconKind));
  const txt = document.createElement('span');
  txt.textContent = label;
  chip.append(txt);
  return chip;
}

function syncPipelineHeaderAndControls(tasks, runId, runDetail, draft = null) {
  const orb = el('pipeline-status-orb');
  const titleEl = el('pipeline-head-title');
  const metaEl = el('pipeline-head-meta');

  const viewingHistorical = isViewingHistoricalRun(draft);
  const runStatus = runDetail?.status || draft?.runStatus || null;
  const deliveryStatus = runDetail?.delivery?.acceptanceStatus || draft?.delivery?.acceptanceStatus || null;
  const isRunCompleted = runStatus === 'COMPLETED' || deliveryStatus === 'accepted';
  const isRunCancelled = runStatus === 'CANCELLED' || runStatus === 'CANCELLING';
  const pendingApprovals = (runDetail?.approvals || draft?.approvals || []).filter(a => a?.decision === 'pending');
  const pendingQuestions = (runDetail?.questions || draft?.questions || []).filter(q => q?.status === 'pending');
  const queuedSlotTasks = tasks.filter(t => isTaskAnsweredWaitingSlot(t, runDetail, draft));
  const pendingQuestionTasks = tasks.filter(t => t.state === 'WAITING_USER_INPUT' && !isTaskAnsweredWaitingSlot(t, runDetail, draft));
  const hasPendingApproval = pendingApprovals.length > 0 || tasks.some(t => t.state === 'WAITING_APPROVAL');
  const hasPendingQuestion = pendingQuestions.length > 0 || pendingQuestionTasks.length > 0;
  const hasQueuedSlot = queuedSlotTasks.length > 0;
  const workflowRunning = !viewingHistorical && !isRunCompleted && !isRunCancelled && Boolean(
    startingWorkflowRunIds.has(runId)
    || runDetail?.workflowRunning
    || (draft?.execution?.workflowRunning && (draft.execution.activeRunId === runId || (!draft.execution.activeRunId && draft.runId === runId))),
  );

  const readyCount = tasks.filter(t => t.state === 'READY' && t.kind !== 'merge').length;
  const blockedCount = tasks.filter(t => t.state === 'BLOCKED').length;
  const runningTasks = tasks.filter(t => ['RUNNING', 'CANCEL_REQUESTED', 'WAITING_AGENT'].includes(t.state));
  const quotaWaitingTasks = runningTasks.filter(t => {
    const qw = getEffectiveTaskQuotaWait(t);
    return Boolean(qw && (qw.status === 'waiting' || qw.status === 'waiting_slot'));
  });
  const activeRunningTasks = runningTasks.filter(t => {
    const ps = getEffectiveTaskPauseState(t);
    if (ps === 'paused' || ps === 'resume_waiting_slot') return false;
    const qw = getEffectiveTaskQuotaWait(t);
    if (qw && (qw.status === 'waiting' || qw.status === 'waiting_slot')) return false;
    return true;
  });
  const pausedTasks = runningTasks.filter(t => getEffectiveTaskPauseState(t) === 'paused');
  const resumeWaitingTasks = runningTasks.filter(t => getEffectiveTaskPauseState(t) === 'resume_waiting_slot');
  const activeRunningCount = activeRunningTasks.length;
  const quotaWaitingCount = quotaWaitingTasks.length;
  const pausedCount = pausedTasks.length;
  const resumeWaitingCount = resumeWaitingTasks.length;
  const runningCount = runningTasks.length;
  const doneCount = tasks.filter(t => matchesAgentFilter(t, 'done')).length;
  const failedCount = tasks.filter(t => ['FAILED', 'INTERRUPTED'].includes(t.state)).length;
  const cancelledCount = tasks.filter(t => t.state === 'CANCELLED').length;
  const completedExec = tasks.filter(t => t.state === 'SUCCEEDED' && ['execute', 'repair'].includes(t.kind)).length;
  const passedReviewTasks = tasks.filter(t => t.kind === 'review' && t.state === 'SUCCEEDED' && t.acceptanceState === 'passed');
  const activeAny = !viewingHistorical && (workflowRunning || tasks.some(t => ['RUNNING', 'CANCEL_REQUESTED', 'WAITING_AGENT', 'WAITING_USER_INPUT', 'READY', 'BLOCKED'].includes(t.state)));
  const mergeState = deriveRunMergeState(tasks, runId, runDetail, draft);
  const hasMerged = mergeState.hasMerged;
  const hasMergeTarget = mergeState.hasMergeTarget;
  const hasMergeableBranch = mergeState.hasMergeableBranch;
  const allTasksDone = tasks.length > 0 && doneCount === tasks.length;
  const workflowMode = runDetail?.workflowMode || currentDraft()?.workflowMode || null;
  const completionBlocker = window.SuperAgentSidebar?.getOrchestrationCompletionBlocker
    ? window.SuperAgentSidebar.getOrchestrationCompletionBlocker(tasks, { workflowMode, runStatus })
    : null;
  const isRepairLimitReached = runStatus === 'REPAIR_LIMIT_REACHED';
  const hasNoRunnableWork = readyCount === 0 && blockedCount === 0 && runningCount === 0;
  const isPartialCancelled = !workflowRunning && hasNoRunnableWork && failedCount === 0 && cancelledCount > 0;

  const stages = computePipelineStages(tasks);
  const flowLabel = stages.some(s => s.isParallel)
    ? (stages.length > 1 ? '并行与汇合' : '并行执行')
    : (tasks.length > 1 ? '顺序流水线' : '单任务');

  if (orb) {
    orb.className = 'pipeline-orb';
    if (activeRunningCount > 0 || workflowRunning) orb.classList.add('running');
    else if (quotaWaitingCount > 0 || pausedCount > 0 || hasPendingApproval || hasPendingQuestion || isRepairLimitReached) orb.classList.add('waiting');
    else if (resumeWaitingCount > 0 || hasQueuedSlot) orb.classList.add('waiting');
    else if (completionBlocker && hasNoRunnableWork) orb.classList.add(completionBlocker.kind === 'review_failed' ? 'failed' : 'waiting');
    else if (isRunCompleted || allTasksDone) orb.classList.add('done');
    else if (failedCount > 0) orb.classList.add('failed');
    else if (isPartialCancelled || isRunCancelled) orb.classList.add(doneCount > 0 ? 'waiting' : 'muted');
  }

  if (titleEl) {
    if (activeRunningCount > 0) {
      const allPauseReq = activeRunningTasks.every(t => getEffectiveTaskPauseState(t) === 'pause_requested');
      titleEl.textContent = allPauseReq
        ? `已请求暂停 · 已完成 ${doneCount}/${tasks.length}`
        : `执行中 · 已完成 ${doneCount}/${tasks.length}`;
    } else if (quotaWaitingCount > 0) {
      const allSlot = quotaWaitingTasks.every(t => getEffectiveTaskQuotaWait(t)?.status === 'waiting_slot');
      titleEl.textContent = allSlot
        ? `等待空位继续 · 已完成 ${doneCount}/${tasks.length}`
        : `等待 Codex 额度恢复 · 已完成 ${doneCount}/${tasks.length}`;
    } else if (pausedCount > 0) {
      titleEl.textContent = `已暂停 · 已完成 ${doneCount}/${tasks.length}`;
    } else if (resumeWaitingCount > 0) {
      titleEl.textContent = `等待空位继续 · ${doneCount}/${tasks.length}`;
    } else if (workflowRunning) {
      titleEl.textContent = `监督调度中 · ${doneCount}/${tasks.length}`;
    } else if (hasPendingQuestion) {
      titleEl.textContent = `等待用户答复 · ${doneCount}/${tasks.length}`;
    } else if (hasQueuedSlot) {
      titleEl.textContent = `已答复等待空位 · ${doneCount}/${tasks.length}`;
    } else if (hasPendingApproval) {
      titleEl.textContent = `等待人工审批 · ${doneCount}/${tasks.length}`;
    } else if (isRepairLimitReached) {
      titleEl.textContent = `已达返工上限 · 待人工处理`;
    } else if (completionBlocker && hasNoRunnableWork) {
      titleEl.textContent = completionBlocker.kind === 'review_failed'
        ? `独立审查未通过 · 待处理`
        : (completionBlocker.kind === 'uncovered_write'
            ? `改动待独立审查 · ${doneCount}/${tasks.length}`
            : `审查结论待确认 · ${doneCount}/${tasks.length}`);
    } else if (isRunCompleted || allTasksDone) {
      if (allTasksDone) {
        if (hasMerged) {
          titleEl.textContent = `已完成并合并 · ${tasks.length}/${tasks.length}`;
        } else if (passedReviewTasks.length > 0) {
          titleEl.textContent = hasMergeTarget
            ? `审查通过（未合并）· ${tasks.length}/${tasks.length}`
            : `审查通过 · ${tasks.length}/${tasks.length}`;
        } else if (hasMergeTarget) {
          titleEl.textContent = `执行完成（未合并）· ${tasks.length}/${tasks.length}`;
        } else {
          titleEl.textContent = `执行完成 · ${tasks.length}/${tasks.length}`;
        }
      } else {
        titleEl.textContent = hasMerged
          ? `已完成并合并 · ${doneCount}/${tasks.length}`
          : `运行已结束 · ${doneCount}/${tasks.length}`;
      }
    } else if (failedCount > 0) {
      titleEl.textContent = `${failedCount} 个异常 · 已完成 ${doneCount}/${tasks.length}`;
    } else if (isPartialCancelled || isRunCancelled) {
      titleEl.textContent = doneCount > 0
        ? `部分完成 · ${doneCount}/${tasks.length}`
        : `已取消 · 0/${tasks.length}`;
    } else {
      titleEl.textContent = doneCount > 0
        ? `待继续 · 已完成 ${doneCount}/${tasks.length}`
        : `${tasks.length} 个任务 · 待执行`;
    }
  }

  if (metaEl) {
    if (activeRunningCount > 0) {
      const activeNames = activeRunningTasks.map(t => formatTaskDisplayName(t)).slice(0, 2).join('、');
      const allPauseReq = activeRunningTasks.every(t => getEffectiveTaskPauseState(t) === 'pause_requested');
      const parts = [
        flowLabel,
        allPauseReq
          ? `${activeNames || `${activeRunningCount} 个任务`} 已请求暂停，本轮结束后生效`
          : (activeNames ? `正在运行 ${activeNames}` : `${activeRunningCount} 个执行中`),
      ];
      if (quotaWaitingCount > 0) parts.push(`${quotaWaitingCount} 个等待额度`);
      if (pausedCount > 0) parts.push(`${pausedCount} 个已暂停`);
      if (hasQueuedSlot) parts.push(`${queuedSlotTasks.length} 个已答复等待空位`);
      if (workflowRunning) parts.push('监督循环运行中');
      metaEl.textContent = parts.join(' · ');
    } else if (quotaWaitingCount > 0) {
      const qNames = quotaWaitingTasks.map(t => formatTaskDisplayName(t)).slice(0, 2).join('、');
      metaEl.textContent = `${flowLabel} · ${qNames || `${quotaWaitingCount} 个任务`} 正在等待 Codex 额度重置，可点击对应任务查看详情或取消自动恢复`;
    } else if (pausedCount > 0) {
      const pausedNames = pausedTasks.map(t => formatTaskDisplayName(t)).slice(0, 2).join('、');
      metaEl.textContent = `${flowLabel} · ${pausedNames || `${pausedCount} 个任务`} 已在轮次边界暂停，可进入会话继续或补充要求`;
    } else if (resumeWaitingCount > 0) {
      metaEl.textContent = `${flowLabel} · 已请求继续，等待并发空位后沿原会话恢复`;
    } else if (workflowRunning) {
      metaEl.textContent = `${flowLabel} · 主 Agent 正在分析进展并决定下一步…`;
    } else if (hasPendingQuestion) {
      metaEl.textContent = `${flowLabel} · 请先在上方答复提问以继续执行`;
    } else if (hasQueuedSlot) {
      metaEl.textContent = `${flowLabel} · 已收到答复，等待并发空位后沿原会话继续`;
    } else if (hasPendingApproval) {
      metaEl.textContent = `${flowLabel} · 请先在上方审批单确认后再继续`;
    } else if (isRepairLimitReached) {
      metaEl.textContent = `${flowLabel} · 自动返工已达上限，请核查审查意见后人工处理`;
    } else if (completionBlocker && hasNoRunnableWork) {
      metaEl.textContent = completionBlocker.kind === 'review_failed'
        ? `${flowLabel} · 审查发现需修改项，未自动合并，请查看详情`
        : (completionBlocker.kind === 'uncovered_write'
            ? `${flowLabel} · 存在尚未通过独立审查的写入改动，请发起审查后核对`
            : `${flowLabel} · 审查未给出明确结论，请查看详情后决定下一步`);
    } else if (isRunCompleted || allTasksDone) {
      if (hasMerged) {
        metaEl.textContent = deliveryStatus === 'accepted'
          ? `${flowLabel} · 已完成本地合并并验收通过`
          : `${flowLabel} · 已完成本地合并`;
      } else if (passedReviewTasks.length > 0 && hasMergeTarget) {
        metaEl.textContent = `${flowLabel} · 审查已通过，尚未合并到主分支`;
      } else if (passedReviewTasks.length > 0) {
        metaEl.textContent = `${flowLabel} · 独立审查已通过`;
      } else if (hasMergeTarget) {
        metaEl.textContent = `${flowLabel} · 已产生代码变更，尚未合并到主分支`;
      } else if (deliveryStatus === 'accepted') {
        metaEl.textContent = `${flowLabel} · 已验收通过`;
      } else {
        metaEl.textContent = `${flowLabel} · 所有任务已执行完毕`;
      }
    } else if (failedCount > 0) {
      const parts = [flowLabel, `${failedCount} 个失败/中断`];
      if (readyCount > 0) parts.push(`${readyCount} 个就绪`);
      if (blockedCount > 0) parts.push(`${blockedCount} 个等待依赖`);
      if (cancelledCount > 0) parts.push(`${cancelledCount} 个已取消`);
      metaEl.textContent = parts.join(' · ');
    } else if (isPartialCancelled || isRunCancelled) {
      const parts = [flowLabel];
      if (cancelledCount > 0) parts.push(`${cancelledCount} 个已取消`);
      else if (runStatus === 'CANCELLING') parts.push('正在停止');
      else parts.push('运行已手动停止');
      if (hasMergeableBranch && projectInfo?.isGit && doneCount > 0) {
        parts.push('已完成分支可审核合入');
      }
      metaEl.textContent = parts.join(' · ');
    } else {
      const parts = [flowLabel];
      if (readyCount > 0) parts.push(`${readyCount} 个就绪`);
      if (blockedCount > 0) parts.push(`${blockedCount} 个等待依赖`);
      metaEl.textContent = parts.join(' · ');
    }
  }

  const controls = el('run-controls');
  controls.classList.toggle('hidden', !runId);
  if (!runId) return;

  const btnAuto = el('btn-run-auto');
  const btnParallel = el('btn-run-parallel');
  const btnTests = el('btn-run-tests');
  const btnReview = el('btn-request-review');
  const btnMerge = el('btn-request-merge');
  const btnCancel = el('btn-cancel-run');
  const btnToggleGrid = el('btn-toggle-grid-view');
  const primarySlot = el('run-primary-slot');
  const menu = el('run-controls-menu');
  const sep = menu?.querySelector('.run-menu-sep');

  let canAutoRun = false;
  let autoDisabledReason = '';
  if (viewingHistorical) {
    autoDisabledReason = '正在查看历史轮次（只读），不可修改执行状态';
  } else if (workflowRunning || runningCount > 0) {
    autoDisabledReason = '监督全流程正在运行中';
  } else if (hasMerged) {
    autoDisabledReason = '当前运行已完成本地合并，无需再次执行';
  } else if (isRunCompleted) {
    autoDisabledReason = '当前运行已结束，无需再次执行';
  } else if (isRunCancelled) {
    autoDisabledReason = '当前运行已取消';
  } else if (isRepairLimitReached) {
    autoDisabledReason = '已达到自动修复轮次上限，请人工核查审查结论';
  } else if (hasPendingApproval) {
    autoDisabledReason = '存在待人工审批事项，请先处理审批';
  } else if (readyCount === 0 && failedCount > 0) {
    autoDisabledReason = '存在失败/中断任务且无就绪任务，请先重试或排查';
  } else if (readyCount === 0 && cancelledCount > 0) {
    autoDisabledReason = '剩余任务已取消，无待执行任务';
  } else if (allTasksDone && (!hasMergeableBranch || !projectInfo?.isGit)) {
    autoDisabledReason = '所有任务已完成，无需再次执行';
  } else if (readyCount === 0 && completedExec === 0) {
    autoDisabledReason = '当前没有可执行的任务';
  } else {
    canAutoRun = readyCount > 0 || (allTasksDone && hasMergeableBranch && Boolean(projectInfo?.isGit));
    if (!canAutoRun) autoDisabledReason = '当前没有需要自动监督执行的步骤';
  }

  btnAuto.disabled = !canAutoRun;
  btnAuto.title = canAutoRun
    ? '唤醒常驻 Orca 监督循环：执行 → 跑测试 → 独立审查 → 定向修复 → 合并审批'
    : autoDisabledReason;
  btnParallel.disabled = viewingHistorical || workflowRunning || readyCount === 0 || isRunCompleted || isRunCancelled;
  btnTests.disabled = viewingHistorical || workflowRunning || isRunCancelled;
  btnReview.disabled = viewingHistorical || workflowRunning || runningCount > 0 || completedExec === 0 || isRunCompleted || hasMerged;
  btnMerge.disabled = viewingHistorical || workflowRunning || runningCount > 0 || hasMerged || !hasMergeableBranch || !projectInfo?.isGit || hasPendingApproval || isRunCompleted || completionBlocker?.kind === 'review_failed';
  if (viewingHistorical) {
    btnMerge.title = '历史轮次为只读视图，请返回最新轮次后操作';
  } else if (hasMerged) {
    btnMerge.title = '当前运行已完成本地合并';
  } else if (completionBlocker?.kind === 'review_failed') {
    btnMerge.title = '独立审查未通过，请先修复并重新审查后再合入';
  } else if (!projectInfo?.isGit) {
    btnMerge.title = '当前目录不是 Git 仓库，无法发起分支合并';
  } else if (!hasMergeableBranch) {
    btnMerge.title = '当前运行尚无产生代码变更的可合并分支（只读任务或无工作树变更）';
  } else if (hasPendingApproval) {
    btnMerge.title = '已有待处理的合并审批，请在上方审批单中确认';
  } else if (isRunCompleted) {
    btnMerge.title = '当前运行已结束，尚未合并到主分支';
  } else {
    btnMerge.title = '申请将已完成工作的 Git 分支合并至主分支';
  }
  btnCancel.disabled = !activeAny;

  const summaryStopVisible = Boolean(el('btn-stop-turn') && !el('btn-stop-turn').classList.contains('hidden'));
  let primaryId = null;
  let primaryChipSpec = null;
  if (viewingHistorical) {
    primaryChipSpec = { tone: 'muted', label: '历史只读', icon: null };
  } else if (workflowRunning || activeRunningCount > 0) {
    if (summaryStopVisible) {
      const allPauseReq = activeRunningCount > 0 && activeRunningTasks.every(t => getEffectiveTaskPauseState(t) === 'pause_requested');
      primaryChipSpec = allPauseReq
        ? { tone: 'waiting', label: '已请求暂停', icon: null }
        : {
          tone: 'info',
          label: activeRunningCount > 1 ? `${activeRunningCount} 项并行中` : '执行中',
          icon: null,
        };
    } else {
      primaryId = 'btn-cancel-run';
    }
  } else if (pausedCount > 0) {
    if (summaryStopVisible) {
      primaryChipSpec = {
        tone: 'waiting',
        label: pausedCount > 1 ? `${pausedCount} 项已暂停` : '已暂停',
        icon: null,
      };
    } else {
      primaryId = 'btn-cancel-run';
    }
  } else if (resumeWaitingCount > 0) {
    if (summaryStopVisible) {
      primaryChipSpec = { tone: 'info', label: '等待空位', icon: null };
    } else {
      primaryId = 'btn-cancel-run';
    }
  } else if (hasPendingApproval) {
    primaryChipSpec = { tone: 'waiting', label: '待人工审批', icon: null };
  } else if (hasPendingQuestion) {
    primaryChipSpec = { tone: 'waiting', label: '待答复', icon: null };
  } else if (hasQueuedSlot) {
    primaryChipSpec = { tone: 'info', label: '等待并发空位', icon: null };
  } else if (completionBlocker && hasNoRunnableWork) {
    if (completionBlocker.kind === 'review_failed') {
      primaryChipSpec = { tone: 'failed', label: '审查未通过', icon: null };
    } else if (completionBlocker.kind === 'uncovered_write' && !btnReview.disabled) {
      primaryId = 'btn-request-review';
    } else {
      primaryChipSpec = { tone: 'waiting', label: '待审查确认', icon: null };
    }
  } else if (hasMerged) {
    const mergedLabel = deliveryStatus === 'accepted' ? '已合并并验收' : '已合并';
    primaryChipSpec = { tone: 'done', label: mergedLabel, icon: 'check' };
  } else if (isRunCompleted || (allTasksDone && (!hasMergeableBranch || !projectInfo?.isGit))) {
    let doneLabel;
    if (passedReviewTasks.length > 0) {
      doneLabel = hasMergeTarget ? '审查通过（未合并）' : '审查通过';
    } else if (hasMergeTarget) {
      doneLabel = '执行完成（未合并）';
    } else {
      doneLabel = deliveryStatus === 'accepted' ? '已验收通过' : '执行完成';
    }
    primaryChipSpec = { tone: 'done', label: doneLabel, icon: 'check' };
  } else if (readyCount === 0 && completedExec > 0 && hasMergeableBranch && projectInfo?.isGit) {
    primaryId = 'btn-request-merge';
  } else if (readyCount > 0) {
    primaryId = 'btn-run-auto';
  } else if (failedCount > 0) {
    primaryChipSpec = { tone: 'failed', label: '需重试 / 排查', icon: null };
  } else if (cancelledCount > 0 || isRunCancelled) {
    primaryChipSpec = { tone: doneCount > 0 ? 'waiting' : 'muted', label: doneCount > 0 ? '部分完成' : '已取消', icon: null };
  } else {
    primaryChipSpec = { tone: 'muted', label: '暂无可执行项', icon: null };
  }

  let autoLabel = '开始执行全流程';
  if (workflowRunning) {
    autoLabel = '监督全流程运行中…';
  } else if (allTasksDone && canAutoRun) {
    autoLabel = '自动测试审查并合入';
  } else if (doneCount > 0 && readyCount > 0) {
    autoLabel = '继续执行全流程';
  }

  const toggleGridLabel = agentViewMode === 'grid' ? '返回流水线视图' : '切换到并行多窗视图';
  const parallelLabel = readyCount > 1 ? `并行执行 ${readyCount} 个就绪任务` : '执行就绪任务';
  const controlsSig = JSON.stringify([
    runId,
    viewingHistorical,
    hasMerged,
    hasMergeTarget,
    hasMergeableBranch,
    primaryId || '',
    primaryChipSpec?.tone || '',
    primaryChipSpec?.label || '',
    autoLabel,
    parallelLabel,
    tasks.length > 1,
    toggleGridLabel,
  ]);
  if (controlsSig === lastPipelineControlsSig) return;
  lastPipelineControlsSig = controlsSig;

  const menuDefs = [
    { id: 'btn-run-auto', btn: btnAuto, label: autoLabel, icon: 'play', primaryCls: 'btn-primary small pipeline-primary-btn', danger: false },
    { id: 'btn-run-parallel', btn: btnParallel, label: parallelLabel, icon: 'play', primaryCls: 'btn-secondary small pipeline-primary-btn', danger: false },
    { id: 'btn-run-tests', btn: btnTests, label: '运行项目测试', icon: null, primaryCls: 'btn-secondary small pipeline-primary-btn', danger: false },
    { id: 'btn-request-review', btn: btnReview, label: '发起独立审查', icon: null, primaryCls: 'btn-secondary small pipeline-primary-btn', danger: false },
    { id: 'btn-request-merge', btn: btnMerge, label: '审核并合入主分支', icon: 'merge', primaryCls: 'btn-primary small pipeline-primary-btn', danger: false },
  ];

  const primaryNodes = primaryChipSpec ? [makePipelineStateChip(primaryChipSpec.tone, primaryChipSpec.label, primaryChipSpec.icon)] : [];
  const menuNodes = [];

  for (const def of menuDefs) {
    if (!def.btn) continue;
    if (def.id === primaryId) {
      def.btn.removeAttribute('role');
      def.btn.className = def.primaryCls;
      def.btn.replaceChildren(
        ...(def.icon ? [makePipelineSvg(def.icon), document.createTextNode(` ${def.label}`)] : [document.createTextNode(def.label)]),
      );
      primaryNodes.push(def.btn);
    } else {
      def.btn.setAttribute('role', 'menuitem');
      def.btn.className = 'run-menu-item';
      def.btn.textContent = def.label;
      menuNodes.push(def.btn);
    }
  }

  if (btnToggleGrid) {
    btnToggleGrid.classList.toggle('hidden', tasks.length <= 1);
    btnToggleGrid.textContent = toggleGridLabel;
    menuNodes.push(btnToggleGrid);
  }

  if (btnCancel) {
    if (primaryId === 'btn-cancel-run') {
      btnCancel.removeAttribute('role');
      btnCancel.className = 'btn-danger-ghost small pipeline-primary-btn';
      btnCancel.replaceChildren(makePipelineSvg('stop'), document.createTextNode(' 停止运行'));
      primaryNodes.push(btnCancel);
      if (sep) sep.classList.add('hidden');
    } else {
      btnCancel.setAttribute('role', 'menuitem');
      btnCancel.className = 'run-menu-item danger';
      btnCancel.textContent = '停止 Run';
      if (sep) {
        sep.classList.remove('hidden');
        menuNodes.push(sep);
      }
      menuNodes.push(btnCancel);
    }
  }

  if (primarySlot) primarySlot.replaceChildren(...primaryNodes);
  if (menu) menu.replaceChildren(...menuNodes);
}

function getRowQuickActionSpec(item, draft, runDetail, isHistorical = false) {
  if (!isHistorical) {
    if (item.taskId && item.state === 'READY' && item.kind !== 'merge') {
      return {
        key: 'start',
        cls: 'btn-secondary small pipeline-row-action',
        label: '单独执行',
        handler: async btn => {
          const curItem = btn._u1Item;
          const curDraft = btn._u1Draft;
          if (!curItem?.taskId || isViewingHistoricalRun(curDraft)) return;
          btn.disabled = true;
          try { await window.desktop.dispatch(curItem.taskId, `${curItem.taskId}:v${curItem.version}`); }
          catch (err) { if (curDraft) curDraft.error = `派发失败：${err.message}`; }
          await refreshActiveRun();
        },
      };
    }
    if (item.taskId && item.state === 'RUNNING') {
      const qw = getEffectiveTaskQuotaWait(item);
      return {
        key: 'stop',
        cls: 'btn-danger-ghost small pipeline-row-action',
        label: qw ? '取消恢复并停止' : '停止',
        title: qw ? '取消自动恢复并停止该子任务（不影响同轮其他子任务）' : '停止该子任务',
        handler: async btn => {
          const curItem = btn._u1Item;
          const curDraft = btn._u1Draft;
          if (!curItem?.taskId || isViewingHistoricalRun(curDraft)) return;
          const curQw = getEffectiveTaskQuotaWait(curItem);
          btn.disabled = true;
          try {
            if (curQw) {
              if (!curItem.runId || !curItem.attemptId) {
                if (curDraft) curDraft.error = '缺少有效的任务或执行轮次标识，已拦截取消操作。';
                return;
              }
              await window.desktop.cancel({
                conversationId: curDraft?.id || '',
                runId: curItem.runId,
                taskId: curItem.taskId,
                attemptId: curItem.attemptId,
                expectedVersion: curItem.version,
                requireQuotaWait: true,
              });
            } else {
              await window.desktop.cancel(curItem.taskId);
            }
          }
          catch (err) { if (curDraft) curDraft.error = `停止失败：${cleanIpcError(err)}`; }
          await refreshActiveRun();
        },
      };
    }
    if (item.taskId && ['FAILED', 'INTERRUPTED'].includes(item.state) && (item.retryCount ?? 0) < (item.maxRetries ?? 2)) {
      return {
        key: 'retry',
        cls: 'btn-secondary small pipeline-row-action',
        label: '重试',
        handler: btn => {
          const curItem = btn._u1Item;
          const curDraft = btn._u1Draft;
          if (!curItem?.taskId || isViewingHistoricalRun(curDraft)) return;
          void handleRetryButtonClick(btn, curItem.taskId, curItem.version, curDraft);
        },
      };
    }
    if (item.taskId && item.kind === 'review' && item.state === 'SUCCEEDED' && item.acceptanceState === 'pending') {
      return {
        key: 'evaluate-review',
        cls: 'btn-primary small pipeline-row-action',
        label: '应用审查',
        handler: btn => {
          const curItem = btn._u1Item;
          const curDraft = btn._u1Draft;
          if (!curItem?.taskId || isViewingHistoricalRun(curDraft)) return;
          void handleEvaluateReviewClick(btn, curItem.taskId, curDraft);
        },
      };
    }
  }
  const diffArt = (runDetail?.artifacts || []).find(a => a.taskId === item.taskId && a.kind === 'git_diff' && a.content);
  if (diffArt && item.state === 'SUCCEEDED') {
    return {
      key: 'diff',
      cls: 'btn-secondary small pipeline-row-action',
      label: 'Diff',
      diffArt,
      handler: btn => {
        const curItem = btn._u1Item;
        const art = btn._u1DiffArt;
        if (!art) return;
        showInspector(true);
        switchInspectorTab('changes');
        renderUnifiedDiff(`${curItem?.planKey || curItem?.id || 'task'} (${art.metadata?.branch || 'worktree'})`, art.content);
      },
    };
  }
  return null;
}

function reconcileRowQuickAction(slotEl, item, draft, runDetail, isHistorical) {
  const spec = getRowQuickActionSpec(item, draft, runDetail, isHistorical);
  if (!spec) {
    if (slotEl.childNodes.length) slotEl.replaceChildren();
    slotEl.classList.add('hidden');
    return;
  }
  slotEl.classList.remove('hidden');
  let btn = slotEl.firstElementChild;
  if (!btn || btn.dataset.action !== spec.key) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.action = spec.key;
    btn.addEventListener('click', e => {
      e.stopPropagation();
      if (typeof btn._u1Handler === 'function') btn._u1Handler(btn);
    });
    slotEl.replaceChildren(btn);
  }
  btn.className = spec.cls;
  btn.disabled = false;
  if (btn.textContent !== spec.label) btn.textContent = spec.label;
  btn._u1Item = item;
  btn._u1Draft = draft;
  btn._u1DiffArt = spec.diffArt || null;
  btn._u1Handler = spec.handler;
}

function buildRowQuickAction(item, draft, runDetail) {
  const host = document.createElement('span');
  reconcileRowQuickAction(host, item, draft, runDetail, isViewingHistoricalRun(draft));
  return host.firstElementChild || null;
}

function createPipelineItemElement(domKey) {
  const wrap = document.createElement('div');
  wrap.className = 'pipeline-item';
  wrap.dataset.domKey = domKey;
  wrap.setAttribute('role', 'option');

  const connector = document.createElement('span');
  connector.className = 'pipeline-connector hidden';
  connector.setAttribute('aria-hidden', 'true');

  const row = document.createElement('div');
  row.className = 'pipeline-row';
  row.tabIndex = 0;

  const railCol = document.createElement('div');
  railCol.className = 'pipeline-rail-col';
  const nodeDot = document.createElement('span');
  nodeDot.className = 'pipeline-node ready';
  railCol.append(nodeDot);

  const mainCol = document.createElement('div');
  mainCol.className = 'pipeline-main';
  const topLine = document.createElement('div');
  topLine.className = 'pipeline-top';
  const roleEl = document.createElement('span');
  roleEl.className = 'pipeline-role';
  const agentMeta = document.createElement('span');
  agentMeta.className = 'pipeline-inline-meta';
  const depsSlot = document.createElement('span');
  depsSlot.className = 'pipeline-deps-slot';
  const histTag = document.createElement('span');
  histTag.className = 'pipeline-hist-tag hidden';
  histTag.textContent = '历史只读';
  topLine.append(roleEl, agentMeta, depsSlot, histTag);

  const oneliner = document.createElement('div');
  oneliner.className = 'pipeline-oneliner';
  mainCol.append(topLine, oneliner);

  const rightCol = document.createElement('div');
  rightCol.className = 'pipeline-right';
  const stateEl = document.createElement('span');
  stateEl.className = 'pipeline-state';
  const actionSlot = document.createElement('span');
  actionSlot.className = 'pipeline-action-slot hidden';
  const chev = makePipelineSvg('chevDown');
  chev.classList.add('pipeline-caret');
  rightCol.append(stateEl, actionSlot, chev);

  row.append(railCol, mainCol, rightCol);
  wrap.append(connector, row);

  const handleToggle = () => {
    const taskId = wrap.dataset.taskId;
    if (!taskId) return;
    if (!pipelineCollapsed && selectedTaskId === taskId) {
      pipelineCollapsed = true;
      pipelineUiRev++;
      displayDrafts({ skipAnimation: true });
    } else {
      selectAgentTask(taskId);
    }
  };
  row.addEventListener('click', handleToggle);
  row.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleToggle();
    }
  });

  wrap._u1Refs = {
    connector,
    row,
    nodeDot,
    roleEl,
    agentMeta,
    depsSlot,
    histTag,
    oneliner,
    stateEl,
    actionSlot,
    lastNodeKind: '',
    lastDepsSig: '',
    lastStateSig: '',
  };
  return wrap;
}

function patchPipelineItemElement(wrap, item, { allTasks, draft, runDetail, isExpanded, isLastInStage, isParallelStage, isHistorical, convId, runId }) {
  const refs = wrap._u1Refs;
  const status = deriveTaskVisualStatus(item, allTasks, runDetail, draft);

  wrap.dataset.taskId = item.taskId || '';
  wrap.dataset.runId = runId;
  wrap.dataset.convId = convId;
  wrap.className = `pipeline-item${isExpanded ? ' expanded' : ''}${status.active ? ' running' : ''}`;
  wrap.setAttribute('aria-selected', String(isExpanded));
  refs.row.setAttribute('aria-expanded', String(isExpanded));

  refs.connector.className = `pipeline-connector${isParallelStage ? ' parallel' : ''}${isLastInStage ? ' hidden' : ''}`;

  if (refs.lastNodeKind !== status.nodeKind) {
    refs.lastNodeKind = status.nodeKind;
    refs.nodeDot.className = `pipeline-node ${status.nodeKind}`;
    if (status.nodeKind === 'done') {
      refs.nodeDot.replaceChildren(makePipelineSvg('check'));
    } else {
      refs.nodeDot.replaceChildren();
    }
  }

  const roleText = formatTaskDisplayName(item);
  if (refs.roleEl.textContent !== roleText) refs.roleEl.textContent = roleText;

  const agentLabel = item.roleName ? (item.agent || item.agentId || '') : '';
  if (refs.agentMeta.textContent !== agentLabel) refs.agentMeta.textContent = agentLabel;
  refs.agentMeta.classList.toggle('hidden', !agentLabel);

  const deps = Array.isArray(item.dependsOn) ? item.dependsOn : [];
  const depsSig = deps.join(',');
  if (refs.lastDepsSig !== depsSig) {
    refs.lastDepsSig = depsSig;
    if (deps.length) {
      refs.depsSlot.replaceChildren(...deps.map(depKey => {
        const depTask = allTasks.find(t => (t.planKey || t.id) === depKey);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'pipeline-dep-chip';
        chip.title = `跳转到前置任务 ${depKey}`;
        chip.textContent = `← ${depTask ? formatTaskDisplayName(depTask) : depKey}`;
        chip.addEventListener('click', e => {
          e.stopPropagation();
          if (depTask?.taskId) selectAgentTask(depTask.taskId, true);
        });
        return chip;
      }));
      refs.depsSlot.classList.remove('hidden');
    } else {
      refs.depsSlot.replaceChildren();
      refs.depsSlot.classList.add('hidden');
    }
  }

  refs.histTag.classList.toggle('hidden', !isHistorical);

  refs.oneliner.dataset.taskSnippet = item.taskId || '';
  refs.oneliner.dataset.runId = runId;
  refs.oneliner.dataset.convId = convId;
  const rowQuotaWait = !isHistorical ? getEffectiveTaskQuotaWait(item) : null;
  if (rowQuotaWait) {
    const pres = window.SuperAgentSidebar?.buildQuotaWaitPresentation?.(rowQuotaWait);
    refs.oneliner.dataset.quotaCountdown = '1';
    refs.oneliner.dataset.quotaResetAt = rowQuotaWait.resetAt || '';
    refs.oneliner.dataset.quotaStatus = rowQuotaWait.status;
    const nextText = pres?.detailText || '等待 Codex 额度恢复';
    if (refs.oneliner.textContent !== nextText) refs.oneliner.textContent = nextText;
  } else {
    delete refs.oneliner.dataset.quotaCountdown;
    delete refs.oneliner.dataset.quotaResetAt;
    delete refs.oneliner.dataset.quotaStatus;
    const liveSummary = getTaskLiveText(item).trim().split('\n').pop();
    const nextSnippet = status.active && liveSummary
      ? liveSummary.slice(0, 110)
      : (status.active && item.latestTool
        ? `正在执行：${item.latestTool}`.slice(0, 110)
        : (status.key === 'answered_waiting_slot'
          ? (status.note || '已答复，等待并发空位继续')
          : extractPipelineOneliner(item.objective || item.task || '')));
    if (refs.oneliner.textContent !== nextSnippet) refs.oneliner.textContent = nextSnippet;
  }

  const stateSig = JSON.stringify([status.key, status.label, status.nodeKind, item.startedAt || '', item.endedAt || '', status.active]);
  if (refs.lastStateSig !== stateSig) {
    refs.lastStateSig = stateSig;
    refs.stateEl.className = `pipeline-state ${status.nodeKind}`;
    if (status.active && item.startedAt) {
      const elapsedSpan = document.createElement('span');
      elapsedSpan.dataset.elapsedStart = item.startedAt;
      elapsedSpan.textContent = formatElapsed(item.startedAt);
      refs.stateEl.replaceChildren(document.createTextNode(`${status.label} · `), elapsedSpan);
    } else if (item.state === 'SUCCEEDED' && item.startedAt && !['review_failed', 'review_pending'].includes(status.key)) {
      refs.stateEl.textContent = `${status.label} · ${formatElapsed(item.startedAt, item.endedAt)}`;
    } else {
      refs.stateEl.textContent = status.label;
    }
  }

  reconcileRowQuickAction(refs.actionSlot, item, draft, runDetail, isHistorical);
}

function createParallelTaskCard(domKey) {
  const li = document.createElement('li');
  li.className = 'task-card';
  li.dataset.domKey = domKey;

  const header = document.createElement('div');
  header.className = 'task-header';

  const left = document.createElement('div');
  left.className = 'task-meta-left';
  const dot = document.createElement('span');
  dot.className = 'roster-dot';
  const roleTitle = document.createElement('span');
  roleTitle.className = 'task-role-title';
  const agentTag = document.createElement('span');
  agentTag.className = 'task-agent-tag';
  left.append(dot, roleTitle, agentTag);

  const right = document.createElement('div');
  right.className = 'task-meta-right';
  const elapsedSpan = document.createElement('span');
  elapsedSpan.className = 'roster-elapsed hidden';
  const statePill = document.createElement('span');
  statePill.className = 'pill';
  right.append(elapsedSpan, statePill);

  header.append(left, right);

  const objectiveEl = document.createElement('div');
  objectiveEl.className = 'task-objective';

  const statusNoteEl = document.createElement('div');
  statusNoteEl.className = 'task-status-note hidden';

  const consoleWrap = document.createElement('div');
  consoleWrap.className = 'task-console-wrap';
  const pre = document.createElement('pre');
  pre.className = 'task-output';
  pre.tabIndex = 0;
  pre.setAttribute('aria-label', '任务实时输出');
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'text-btn task-copy-btn hidden';
  copyBtn.title = '复制输出';
  copyBtn.textContent = '复制';
  copyBtn.addEventListener('click', e => {
    e.stopPropagation();
    const curItem = li._u1Item;
    const textToCopy = (curItem ? getTaskLiveText(curItem) : '') || pre.textContent || '';
    if (textToCopy) copyToClipboard(textToCopy, copyBtn);
  });
  const jumpLatestBtn = makeJumpLatestButton();
  consoleWrap.append(pre, copyBtn, jumpLatestBtn);

  bindTaskConsoleScrollControls(pre, jumpLatestBtn, () => pre.dataset.consoleStateKey || '');

  const techKey = `grid-tech::${domKey}`;
  const tech = createTechDisclosureBox(techKey, '技术信息');

  const actions = document.createElement('div');
  actions.className = 'task-actions';

  li.append(header, objectiveEl, statusNoteEl, consoleWrap, tech.box, actions);

  li._u1Refs = {
    dot,
    roleTitle,
    agentTag,
    elapsedSpan,
    statePill,
    objectiveEl,
    statusNoteEl,
    pre,
    copyBtn,
    jumpLatestBtn,
    tech,
    actions,
    lastTechSig: '',
  };
  return li;
}

function patchParallelTaskCard(li, item, { allTasks, draft, runDetail, isHistorical, convId, runId }) {
  const refs = li._u1Refs;
  const domKey = li.dataset.domKey;
  const status = deriveTaskVisualStatus(item, allTasks, runDetail, draft);
  const ws = (runDetail?.workspaces || []).find(w => w.taskId === item.taskId) || null;
  const taskEvents = eventStream.filter(
    e => e.taskId === item.taskId && (!e.runId || !runId || e.runId === runId) && !PIPELINE_IGNORED_TASK_EVENTS.has(e.type),
  );

  li._u1Item = item;
  li.dataset.taskId = item.taskId || '';
  li.dataset.runId = runId;
  li.dataset.convId = convId;
  li.dataset.statusKey = status.key;
  const nextCardCls = `task-card${status.cardTone ? ` ${status.cardTone}` : ''}${isHistorical ? ' is-historical' : ''}`;
  if (li.className !== nextCardCls) li.className = nextCardCls;

  const nextDotCls = `roster-dot${status.dotCls ? ` ${status.dotCls}` : ''}`;
  if (refs.dot.className !== nextDotCls) refs.dot.className = nextDotCls;

  const roleText = formatTaskDisplayName(item);
  if (refs.roleTitle.textContent !== roleText) refs.roleTitle.textContent = roleText;

  const agentText = item.roleName ? (item.agent || item.agentId || '') : '';
  if (refs.agentTag.textContent !== agentText) refs.agentTag.textContent = agentText;
  refs.agentTag.classList.toggle('hidden', !agentText);

  if (item.startedAt && status.key !== 'paused' && status.key !== 'resume_waiting_slot') {
    refs.elapsedSpan.classList.remove('hidden');
    if (status.active) {
      refs.elapsedSpan.dataset.elapsedStart = item.startedAt;
    } else {
      delete refs.elapsedSpan.dataset.elapsedStart;
    }
    const elapsedText = formatElapsed(item.startedAt, status.active ? null : item.endedAt);
    if (refs.elapsedSpan.textContent !== elapsedText) refs.elapsedSpan.textContent = elapsedText;
  } else {
    refs.elapsedSpan.classList.add('hidden');
    delete refs.elapsedSpan.dataset.elapsedStart;
  }

  const nextPillCls = `pill${status.tone ? ` ${status.tone}` : ''}`;
  if (refs.statePill.className !== nextPillCls) refs.statePill.className = nextPillCls;
  if (refs.statePill.textContent !== status.label) refs.statePill.textContent = status.label;

  const objText = item.objective || item.task || '';
  if (refs.objectiveEl.textContent !== objText) {
    refs.objectiveEl.textContent = objText;
    refs.objectiveEl.title = objText;
  }

  let noteText = '';
  let noteTone = '';
  if (status.active && item.latestTool) {
    noteText = `正在调用：${item.latestTool}`;
    noteTone = 'info';
  } else if (status.note) {
    noteText = status.note;
    noteTone = status.tone;
  } else if (isHistorical) {
    noteText = '历史轮次 · 只读查看';
    noteTone = 'muted';
  }
  if (noteText) {
    refs.statusNoteEl.className = `task-status-note${noteTone ? ` tone-${noteTone}` : ''}`;
    if (refs.statusNoteEl.textContent !== noteText) refs.statusNoteEl.textContent = noteText;
  } else {
    refs.statusNoteEl.className = 'task-status-note hidden';
  }

  const liveText = getTaskLiveText(item);
  const hasLiveText = Boolean(liveText && liveText.trim());
  const consoleStateKey = `grid::${domKey}`;
  refs.pre.dataset.taskConsole = item.taskId || '';
  refs.pre.dataset.taskId = item.taskId || '';
  refs.pre.dataset.runId = runId;
  refs.pre.dataset.convId = convId;
  refs.pre.dataset.consoleStateKey = consoleStateKey;
  const displayOutput = hasLiveText
    ? liveText
    : (status.active
      ? 'Agent 执行中，等待实时输出…'
      : (status.key === 'answered_waiting_slot'
        ? '已提交答复，等待并发空位恢复输出…'
        : (status.key === 'waiting_user_input'
          ? '等待你的答复后继续输出…'
          : '等待启动执行')));
  updateTaskConsoleOutput(refs.pre, refs.jumpLatestBtn, refs.copyBtn, consoleStateKey, displayOutput, {
    isPlaceholder: !hasLiveText,
  });

  const techKey = `grid-tech::${domKey}`;
  refs.tech.box.dataset.techKey = techKey;
  const techOpen = Boolean(pipelineDisclosureOpen.get(techKey));
  refs.tech.box.classList.toggle('open', techOpen);
  refs.tech.toggle.setAttribute('aria-expanded', String(techOpen));
  const techLabel = taskEvents.length ? `技术信息 · ${taskEvents.length} 条轨迹` : '技术信息';
  if (refs.tech.labelEl.textContent !== techLabel) refs.tech.labelEl.textContent = techLabel;
  const techSig = JSON.stringify([
    item.planKey || item.id || '',
    item.mode || '',
    ws?.branch || '',
    item.sessionRef || '',
    item.dependsOn || [],
    item.objective || item.task || '',
    item.acceptance || '',
    taskEvents.length,
    taskEvents.length ? taskEvents[taskEvents.length - 1].eventId : '',
  ]);
  if (techSig !== refs.lastTechSig) {
    refs.lastTechSig = techSig;
    buildTechMetaContent(refs.tech.content, item, ws, taskEvents, { includeFullObjective: true });
  }

  reconcileTaskActions(refs.actions, item, draft, runDetail, {
    includeInspectBtn: true,
    isHistorical,
  });
}

function reconcileAgentFilters(tasks) {
  const filtersEl = el('agent-filters');
  if (!filtersEl) return;

  const runningCnt = tasks.filter(t => matchesAgentFilter(t, 'running')).length;
  const pendingCnt = tasks.filter(t => matchesAgentFilter(t, 'pending')).length;
  const doneCnt = tasks.filter(t => matchesAgentFilter(t, 'done')).length;
  const failedCnt = tasks.filter(t => matchesAgentFilter(t, 'failed')).length;

  const defs = [{ id: 'all', label: `全部 (${tasks.length})`, live: false }];
  if (runningCnt > 0 || agentFilter === 'running') defs.push({ id: 'running', label: `执行中 (${runningCnt})`, live: runningCnt > 0 });
  if (pendingCnt > 0 || agentFilter === 'pending') defs.push({ id: 'pending', label: `等待中 (${pendingCnt})`, live: false });
  if (doneCnt > 0 || agentFilter === 'done') defs.push({ id: 'done', label: `已完成 (${doneCnt})`, live: false });
  if (failedCnt > 0 || agentFilter === 'failed') defs.push({ id: 'failed', label: `异常 (${failedCnt})`, live: false });

  const existingById = new Map();
  for (const child of [...filtersEl.children]) {
    if (child.dataset?.filterId) existingById.set(child.dataset.filterId, child);
  }
  const wantedIds = new Set(defs.map(d => d.id));
  for (const child of [...filtersEl.children]) {
    if (!wantedIds.has(child.dataset?.filterId)) child.remove();
  }

  defs.forEach((f, idx) => {
    let btn = existingById.get(f.id);
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.dataset.filterId = f.id;
      const dot = document.createElement('span');
      dot.className = 'dot-sm pulse hidden';
      const lbl = document.createElement('span');
      lbl.className = 'filter-chip-label';
      btn.append(dot, lbl);
      btn.addEventListener('click', () => {
        agentFilter = f.id;
        displayDrafts({ skipAnimation: true });
      });
    }
    const isActive = agentFilter === f.id;
    btn.className = `filter-chip${isActive ? ' active' : ''}`;
    btn.setAttribute('aria-selected', String(isActive));
    const dot = btn.querySelector('.dot-sm');
    if (dot) dot.classList.toggle('hidden', !f.live);
    const lbl = btn.querySelector('.filter-chip-label');
    if (lbl && lbl.textContent !== f.label) lbl.textContent = f.label;
    const curAtIdx = filtersEl.children[idx];
    if (curAtIdx !== btn) filtersEl.insertBefore(btn, curAtIdx || null);
  });
}

function renderExpandedExecutionDetails(draft) {
  const tasks = getDisplayedRunTasks(draft);
  const hasTasks = tasks.length > 0;
  const runId = getDisplayedRunId(draft);
  const convId = draft?.id || '';
  const runDetail = activeRunDetail?.runId === runId ? activeRunDetail : null;
  const isHistorical = isViewingHistoricalRun(draft);

  // Delegated board feedback bar
  const fb = el('feedback-bar');
  if (hasTasks && draft.error) {
    fb.textContent = draft.error;
    fb.className = 'feedback-bar error';
  } else {
    fb.className = 'feedback-bar hidden';
  }

  // Context-aware pipeline header & overflow menu
  syncPipelineHeaderAndControls(tasks, runId, runDetail, draft);

  renderApprovals(runDetail);

  // Show the view switcher / filter bar whenever >= 2 tasks (or filter/grid active)
  const showConcurrentBar = hasTasks && (tasks.length >= 2 || agentFilter !== 'all' || agentViewMode === 'grid');
  el('concurrent-bar').classList.toggle('hidden', !showConcurrentBar);
  const detailEl = el('agent-detail');
  const splitContainer = el('agents-split');
  if (!hasTasks) {
    if (detailEl && splitContainer && detailEl.parentNode !== splitContainer) {
      splitContainer.append(detailEl);
    }
    el('agents-split').classList.add('hidden');
    el('plan').classList.add('hidden');
    closeRunControlsMenu();
    return;
  }

  if (agentFilter !== 'all' && !tasks.some(t => matchesAgentFilter(t, agentFilter))) {
    agentFilter = 'all';
  }

  const mergeStateForSig = deriveRunMergeState(tasks, runId, runDetail, draft);
  const detailSig = JSON.stringify([
    convId,
    runId,
    isHistorical,
    mergeStateForSig.hasMerged,
    mergeStateForSig.hasMergeTarget,
    mergeStateForSig.hasMergeableBranch,
    runDetail?.status || draft?.runStatus || '',
    agentViewMode,
    agentFilter,
    selectedTaskId,
    pipelineCollapsed,
    pipelineUiRev,
    pipelineReturnToGrid?.taskId || '',
    eventCursor,
    tasks.map(t => [
      t.taskId,
      t.state,
      t.acceptanceState,
      t.version,
      t.retryCount || 0,
      t.waitingReason || '',
      t.latestTool || '',
      (t.result || '').length,
      (t.activity || '').length,
    ]),
    (runDetail?.questions || draft?.questions || []).map(q => [q.id, q.status, (q.answer || '').length]),
  ]);
  if (detailSig === lastExpandedDetailSig && el('agents-roster').childNodes.length + el('plan').childNodes.length > 0) {
    return;
  }
  lastExpandedDetailSig = detailSig;

  reconcileAgentFilters(tasks);
  syncAgentViewModeButtons();

  const filtered = tasks.filter(t => matchesAgentFilter(t, agentFilter));
  if (!filtered.some(t => t.taskId === selectedTaskId)) {
    const preferred =
      filtered.find(t => ['RUNNING', 'WAITING_AGENT'].includes(t.state))
      || filtered.find(t => t.state === 'WAITING_USER_INPUT')
      || filtered.find(t => t.state === 'READY')
      || filtered.find(t => t.state === 'WAITING_APPROVAL')
      || filtered.find(t => ['FAILED', 'INTERRUPTED'].includes(t.state))
      || filtered[0]
      || tasks[0];
    selectedTaskId = preferred?.taskId || null;
  }

  if (agentViewMode === 'split') {
    splitContainer.classList.remove('hidden');
    el('plan').classList.add('hidden');

    const roster = el('agents-roster');
    if (!filtered.length) {
      if (detailEl && splitContainer && detailEl.parentNode !== splitContainer) {
        splitContainer.append(detailEl);
      }
      const msg = document.createElement('div');
      msg.className = 'diff-empty';
      msg.textContent = '当前筛选条件下暂无任务';
      roster.replaceChildren(msg);
      renderAgentDetail(null, tasks, draft);
      if (detailEl) detailEl.classList.add('hidden');
    } else {
      const stages = computePipelineStages(filtered);
      const showStageDividers = stages.length > 1 && stages.some(s => s.isParallel);

      const existingByKey = new Map();
      for (const child of [...roster.children]) {
        if (child.dataset?.domKey) existingByKey.set(child.dataset.domKey, child);
      }

      const desiredNodes = [];
      let expandedItemEl = null;

      stages.forEach(stage => {
        if (showStageDividers) {
          const divKey = `stage::${convId}::${runId}::${stage.depth}`;
          let divider = existingByKey.get(divKey);
          if (!divider) {
            divider = document.createElement('div');
            divider.className = 'pipeline-stage-divider';
            divider.dataset.domKey = divKey;
          }
          const divText = stage.isParallel
            ? `阶段 ${stage.depth + 1} · 并行执行（${stage.tasks.length} 项任务）`
            : `阶段 ${stage.depth + 1} · 顺序推进`;
          if (divider.textContent !== divText) divider.textContent = divText;
          desiredNodes.push(divider);
        }

        stage.tasks.forEach((item, idx) => {
          const domKey = makeTaskDomKey(convId, runId, item.taskId);
          const isExpanded = !pipelineCollapsed && item.taskId === selectedTaskId;
          const isLastInStage = idx === stage.tasks.length - 1;
          let wrap = existingByKey.get(domKey);
          if (!wrap) {
            wrap = createPipelineItemElement(domKey);
          }
          patchPipelineItemElement(wrap, item, {
            allTasks: tasks,
            draft,
            runDetail,
            isExpanded,
            isLastInStage,
            isParallelStage: stage.isParallel,
            isHistorical,
            convId,
            runId,
          });
          if (isExpanded) expandedItemEl = wrap;
          desiredNodes.push(wrap);
        });
      });

      // Preserve #agent-detail only if its current parent is being removed
      const desiredSet = new Set(desiredNodes);
      for (const child of [...roster.children]) {
        if (!desiredSet.has(child)) {
          if (detailEl && child.contains(detailEl) && splitContainer) {
            splitContainer.append(detailEl);
          }
          child.remove();
        }
      }
      desiredNodes.forEach((node, idx) => {
        const curAtIdx = roster.children[idx];
        if (curAtIdx !== node) {
          roster.insertBefore(node, curAtIdx || null);
        }
      });

      const selected = filtered.find(t => t.taskId === selectedTaskId) || filtered[0];
      renderAgentDetail(selected, tasks, draft);
      if (detailEl) {
        if (!pipelineCollapsed && expandedItemEl) {
          const wasHiddenOrDetached = detailEl.classList.contains('hidden') || detailEl.parentNode !== expandedItemEl;
          detailEl.classList.remove('hidden');
          if (detailEl.parentNode !== expandedItemEl) {
            expandedItemEl.append(detailEl);
          }
          if (wasHiddenOrDetached && detailEl._u1Refs?.pre) {
            syncConsoleScrollAfterMount(
              detailEl._u1Refs.pre,
              detailEl._u1Refs.jumpLatestBtn,
              detailEl._u1Refs.pre.dataset.consoleStateKey || '',
            );
          }
        } else {
          detailEl.classList.add('hidden');
          if (detailEl.parentNode !== splitContainer) {
            splitContainer.append(detailEl);
          }
        }
      }
    }
    return;
  }

  // Side-by-Side Concurrent Grid View ('grid') — keyed in-place node reuse!
  el('agents-split').classList.add('hidden');
  const planEl = el('plan');
  const gridWasHidden = planEl.classList.contains('hidden');
  planEl.classList.remove('hidden');

  if (!filtered.length) {
    let emptyEl = planEl.querySelector('.diff-empty');
    if (!emptyEl || planEl.children.length !== 1) {
      emptyEl = document.createElement('li');
      emptyEl.className = 'diff-empty';
      emptyEl.textContent = '当前筛选条件下暂无任务';
      planEl.replaceChildren(emptyEl);
    }
    return;
  }

  const existingCards = new Map();
  for (const child of [...planEl.children]) {
    if (child.dataset?.domKey) existingCards.set(child.dataset.domKey, child);
  }

  const newlyMountedCards = [];
  const desiredCards = filtered.map(item => {
    const domKey = makeTaskDomKey(convId, runId, item.taskId);
    let card = existingCards.get(domKey);
    const isNew = !card;
    if (!card) {
      card = createParallelTaskCard(domKey);
    }
    if (isNew || gridWasHidden) newlyMountedCards.push(card);
    patchParallelTaskCard(card, item, {
      allTasks: tasks,
      draft,
      runDetail,
      isHistorical,
      convId,
      runId,
    });
    return card;
  });

  const desiredCardSet = new Set(desiredCards);
  for (const child of [...planEl.children]) {
    if (!desiredCardSet.has(child)) child.remove();
  }
  desiredCards.forEach((card, idx) => {
    const curAtIdx = planEl.children[idx];
    if (curAtIdx !== card) {
      planEl.insertBefore(card, curAtIdx || null);
    }
  });
  for (const card of newlyMountedCards) {
    if (card._u1Refs?.pre) {
      syncConsoleScrollAfterMount(
        card._u1Refs.pre,
        card._u1Refs.jumpLatestBtn,
        card._u1Refs.pre.dataset.consoleStateKey || '',
      );
    }
  }
}

// Run toolbar actions
el('btn-return-latest-run')?.addEventListener('click', () => {
  const draft = currentDraft();
  if (!draft) return;
  cancelPendingSidebarSubthreadNav();
  agentThreadReader?.close?.({ restoreFocus: false, restoreScroll: false });
  pinnedComposerApprovalTarget = null;
  inspectedRunOverride = null;
  activeRunDetail = null;
  selectedTaskId = null;
  pipelineReturnToGrid = null;
  pendingPipelineScrollTaskId = null;
  eventStream = [];
  eventCursor = 0;
  seenEventIds.clear();
  liveStreamByTask.clear();
  liveStreamByRunTask.clear();
  prunePipelineUiCaches();
  lastExpandedDetailSig = '';
  lastPipelineControlsSig = '';
  displayDrafts({ skipAnimation: true });
  void refreshActiveRun();
});

el('btn-run-more')?.addEventListener('click', e => {
  e.stopPropagation();
  const menu = el('run-controls-menu');
  const btn = el('btn-run-more');
  if (!menu || !btn) return;
  const hiddenNow = menu.classList.toggle('hidden');
  btn.setAttribute('aria-expanded', String(!hiddenNow));
});

el('btn-toggle-grid-view')?.addEventListener('click', () => {
  closeRunControlsMenu();
  setAgentViewMode(agentViewMode === 'grid' ? 'split' : 'grid', { focusButton: false, clearReturn: true });
});

document.addEventListener('click', e => {
  if (!e.target?.closest?.('.run-more-wrap')) {
    closeRunControlsMenu();
  }
});

el('btn-run-auto').onclick = async () => {
  closeRunControlsMenu();
  const draft = currentDraft();
  const runId = getDisplayedRunId(draft);
  if (!runId || startingWorkflowRunIds.has(runId)) return;
  startingWorkflowRunIds.add(runId);
  el('btn-run-auto').disabled = true;
  displayPlan(draft, { skipAnimation: true });
  try {
    const res = await window.desktop.startAutoWorkflow(runId, team().map(a => a.id));
    if (res?.alreadyRunning) {
      showSaveStatus('监督全流程已在后台运行中', { duration: 2200 });
    } else if (res && res.started === false) {
      startingWorkflowRunIds.delete(runId);
      const reasonMessages = {
        waiting_approval: '存在待人工审批事项，请先处理审批',
        run_settled: '当前运行已结束，无需再次启动',
        needs_intervention: '当前无可就绪任务，请先重试或排查异常任务',
        no_actionable_tasks: '当前没有可执行的任务',
      };
      showSaveStatus(reasonMessages[res.reason] || '当前状态无法启动监督全流程', { duration: 2400 });
    }
  } catch (err) {
    startingWorkflowRunIds.delete(runId);
    draft.error = `启动监督全流程失败：${err.message}`;
  } finally {
    await refreshActiveRun();
    startingWorkflowRunIds.delete(runId);
    const cur = currentDraft();
    if (cur && getDisplayedRunId(cur) === runId) {
      displayPlan(cur, { skipAnimation: true });
    }
  }
};

el('btn-run-parallel').onclick = async () => {
  closeRunControlsMenu();
  const draft = currentDraft();
  const runId = getDisplayedRunId(draft);
  if (!runId) return;
  el('btn-run-parallel').disabled = true;
  try { await window.desktop.dispatchParallel(runId); }
  catch (err) { draft.error = `并行派发失败：${err.message}`; }
  await refreshActiveRun();
};

el('btn-request-review').onclick = async () => {
  closeRunControlsMenu();
  const draft = currentDraft();
  const runId = getDisplayedRunId(draft);
  if (!runId) return;
  el('btn-request-review').disabled = true;
  try { await window.desktop.requestReview(runId, {}); }
  catch (err) { draft.error = `发起审查失败：${err.message}`; }
  await refreshActiveRun();
};

el('btn-request-merge').onclick = async () => {
  closeRunControlsMenu();
  const draft = currentDraft();
  const runId = getDisplayedRunId(draft);
  if (!runId) return;
  el('btn-request-merge').disabled = true;
  try { await window.desktop.requestMerge(runId); }
  catch (err) { draft.error = `申请合并失败：${err.message}`; }
  await refreshActiveRun();
};

el('btn-cancel-run').onclick = async () => {
  closeRunControlsMenu();
  const draft = currentDraft();
  const runId = getDisplayedRunId(draft);
  if (!runId) return;
  el('btn-cancel-run').disabled = true;
  try { await window.desktop.cancelRun(runId); }
  catch (err) { draft.error = `取消 Run 失败：${err.message}`; }
  finally { startingWorkflowRunIds.delete(runId); }
  await refreshActiveRun();
};

// Explicit Steer, Independent Stop & Queue Resume Actions
el('btn-steer')?.addEventListener('click', async () => {
  const draft = currentDraft();
  if (!draft || !isConversationBusy(draft)) return;
  const convId = draft.id;
  const text = getActiveDraftInputText(draft).trim();
  if (!text) return;
  const submittedVersion = getDraftVersion(convId);

  const liveSteering = getSteeringCapabilityInfo(draft);
  const anchor = reconcileSteerAnchorWithLive(draft, liveSteering);
  if (anchor?.stale) {
    steerConflictByConv.set(convId, {
      ok: false,
      code: 'STEER_TARGET_CHANGED',
      originalText: text,
      conversationId: convId,
      previousTargetLabel: anchor.label,
      currentTargetKey: liveSteering.targetExecutorKey || null,
      currentTargetName: liveSteering.targetAgentName || '新执行器',
      currentTargetSummary: liveSteering.targetSummary || `发给 ${liveSteering.targetAgentName || '新执行器'}`,
    });
    persistDrafts();
    if (active === convId) displayDrafts({ skipAnimation: true });
    return;
  }

  const expectedRunId = draft.execution ? (draft.execution.activeRunId ?? null) : null;
  const expectedTurnId = draft.execution ? (draft.execution.activeTurnId ?? null) : null;
  const steerBtn = el('btn-steer');
  if (steerBtn) steerBtn.disabled = true;

  try {
    const res = await window.desktop.steerConversation({
      conversationId: convId,
      content: text,
      expectedRunId,
      expectedTurnId,
      expectedTargetKey: anchor?.targetKey || liveSteering.targetExecutorKey || null,
      expectedAgentId: anchor?.agentId || liveSteering.targetAgentId || null,
      expectedPhase: anchor?.phase || liveSteering.targetPhase || null,
      expectedTargetLabel: anchor?.label || liveSteering.targetAgentName || null,
    });
    const ok = handleSteerRpcResponse(draft, res);
    if (ok) {
      delete draft.error;
      clearDraftAfterSubmittedVersion(draft, submittedVersion);
      const deliveredNow = ['delivered_live', 'applied'].includes(res?.steer?.deliveryStatus);
      const targetName = res?.steer?.targetAgentName || liveSteering.targetAgentName || '当前任务';
      showSaveStatus(
        deliveredNow ? `已送达 · ${targetName}` : '待投递 · 下一检查点',
        { duration: 1800, priority: 'receipt', convId },
      );
    } else if (res?.code !== 'STEER_TARGET_CHANGED' && typeof res?.message === 'string') {
      draft.error = res.message;
    }
  } catch (err) {
    draft.error = `引导失败：${cleanIpcError(err)}`;
  } finally {
    persistDrafts();
    if (active === convId) {
      displayDrafts({ scrollToBottom: true });
    } else {
      scheduleSidebarRender();
    }
  }
});

async function stopConversationById(convId) {
  const draft = drafts.find(d => d.id === convId);
  if (!draft) return false;
  const stopBtn = el('btn-stop-turn');
  if (stopBtn && active === draft.id) stopBtn.disabled = true;
  try {
    const res = await window.desktop.stopConversation(draft.id);
    clearConversationReplyingState(draft.id, draft);
    if (res?.queue) draft.queue = res.queue;
    if (Array.isArray(res?.steers)) draft.steers = mergeSteersById(draft.steers, res.steers);
    if (res?.execution) draft.execution = res.execution;
    showSaveStatus(
      draft.queue?.items?.length ? '已停止当前任务，队列已保留' : '已停止当前任务',
      { duration: 1800 },
    );
    return true;
  } catch (err) {
    draft.error = `停止失败：${cleanIpcError(err)}`;
    return false;
  } finally {
    persistDrafts();
    displayDrafts({ skipAnimation: true });
    await refreshActiveRun();
  }
}

el('btn-stop-turn')?.addEventListener('click', () => {
  const draft = currentDraft();
  if (draft) void stopConversationById(draft.id);
});

el('btn-resume-queue')?.addEventListener('click', async () => {
  const draft = currentDraft();
  if (!draft) return;
  const resumeBtn = el('btn-resume-queue');
  if (resumeBtn) resumeBtn.disabled = true;
  delete draft.error;
  try {
    const res = await window.desktop.resumeQueue(draft.id);
    if (res?.queue) draft.queue = res.queue;
    if (res?.execution) draft.execution = res.execution;
    showSaveStatus('队列已恢复，正在按顺序逐条执行', { duration: 1800 });
  } catch (err) {
    draft.error = cleanIpcError(err, '恢复队列失败');
  } finally {
    persistDrafts();
    displayDrafts({ skipAnimation: true });
    await refreshActiveRun();
  }
});

// Allocate (Direct OR Orchestrate) + Multi-Turn Follow-Up + Busy Enqueue (Zero Intent Guessing)
async function submitComposerPrimaryAction() {
  const draft = currentDraft();
  if (!draft) return;
  flushPersistDrafts();
  const convId = draft.id;
  const busy = isConversationBusy(draft);
  const runId = draft.runId || draft.plan?.[0]?.runId || null;
  const isFollowUpField = usesFollowUpInput(draft);
  const prevRawText = isFollowUpField ? (draft.followUpText || '') : (draft.body || '');
  const rawTrimmed = prevRawText.trim();
  const draftAttachments = getDraftAttachments(draft).map(att => ({
    id: att.id,
    name: att.name,
    mimeType: att.mimeType,
    size: att.size,
    kind: att.kind,
    stagedPath: att.stagedPath,
    textExcerpt: att.textExcerpt || null,
  }));
  const parsedOrch = parseOrchestrationDirective(rawTrimmed, Boolean(draft.orchestrationMode));
  if (parsedOrch.isOrchestration) {
    if (parsedOrch.emptyGoal) {
      draft.orchestrationError = ORCHESTRATION_EMPTY_GOAL_HINT;
      persistDrafts();
      displayDrafts({ skipAnimation: true });
      el('draft')?.focus();
      return;
    }
    const orchTeamIds = team().map(a => a.id);
    if (orchTeamIds.length === 0) {
      draft.orchestrationError = ORCHESTRATION_NO_EXECUTORS_HINT;
      persistDrafts();
      displayDrafts({ skipAnimation: true });
      return;
    }

    const orchGoalText = parsedOrch.goalText;
    const orchMentions = [...(isFollowUpField ? (draft.followUpMentions || []) : (draft.mentions || []))];
    const orchFileRefs = [...new Set(
      orchMentions
        .filter(m => m.kind === 'file')
        .map(m => m.path || m.id)
        .filter(Boolean)
    )];
    const prevOrchSkills = (draft.attachedSkills || [])
      .filter(s => s?.id && s.id !== 'orchestration')
      .map(s => ({ ...s }));
    const orchSkillIds = prevOrchSkills.map(s => s.id);
    const prevOrchAttachmentsWithUrls = [...getDraftAttachments(draft)];
    const orchRuntimeMode = getEffectiveRuntimeMode(draft);
    const orchInteractionMode = getEffectiveInteractionMode(draft);
    const orchAutopilotMode = getEffectiveAutopilotMode(draft);
    const orchExecutionMode = (orchInteractionMode === 'plan' || isDuoModeValue(executionMode))
      ? 'step'
      : (executionMode === 'auto' ? 'auto' : 'step');

    const hist = sentHistoryByConv.get(convId) || [];
    const histEntry = rawTrimmed || `/orchestration ${orchGoalText}`;
    if (histEntry && hist[hist.length - 1] !== histEntry) {
      hist.push(histEntry);
      if (hist.length > 30) hist.shift();
      sentHistoryByConv.set(convId, hist);
    }
    draftHistoryIndexByConv.delete(convId);

    const needsFreshConversation = Boolean(
      runId || draft.messages?.length || draft.plan?.length || draft.queue?.items?.length || busy,
    );

    // Clear composer inputs on the source draft without disturbing the old session's run/messages/queue
    if (isFollowUpField) {
      draft.followUpText = '';
      draft.followUpMentions = [];
    } else {
      draft.body = '';
      draft.mentions = [];
    }
    draft.orchestrationMode = false;
    draft.goalMode = false;
    draft.acpCommand = null;
    draft.attachedSkills = [];
    clearDraftAttachments(draft.id, { keepPreviewUrls: true });
    delete draft.orchestrationError;
    bumpDraftVersion(draft.id);

    let targetDraft = draft;
    if (needsFreshConversation) {
      targetDraft = {
        id: crypto.randomUUID(),
        body: '',
        mentions: [],
        messages: [],
        projectRoot: draft.projectRoot || projectInfo?.rootPath || null,
        created: new Date().toISOString(),
        orderTs: Date.now(),
        ...(draft.runtimeMode !== undefined ? { runtimeMode: draft.runtimeMode } : {}),
        ...(draft.interactionMode !== undefined ? { interactionMode: draft.interactionMode } : {}),
        ...(typeof draft.autopilotMode === 'boolean' ? { autopilotMode: draft.autopilotMode } : {}),
      };
      drafts.unshift(targetDraft);
      openDraft(targetDraft);
    }

    targetDraft.body = orchGoalText;
    if (!targetDraft.created) targetDraft.created = new Date().toISOString();
    if (!Number.isFinite(targetDraft.orderTs) || !targetDraft.messages?.length) targetDraft.orderTs = Date.now();
    if (active === targetDraft.id) {
      el('draft').value = '';
      autoResizeTextarea();
    }

    const orchExtraDirectives = {
      goalMode: false,
      orchestrationMode: true,
      acpCommand: null,
      skillIds: orchSkillIds,
      attachments: draftAttachments,
      fileReferences: orchFileRefs,
      runtimeMode: orchRuntimeMode,
      interactionMode: orchInteractionMode,
      autopilotMode: orchAutopilotMode,
    };

    await ensureComposerModelPersisted();

    hydratedConversations.add(targetDraft.id);
    replyingConversations.add(targetDraft.id);
    replyingStartedAt.set(targetDraft.id, Date.now());
    targetDraft.isReplying = true;
    if (inspectedRunOverride?.conversationId === targetDraft.id) {
      inspectedRunOverride = null;
    }
    delete targetDraft.orchestrationError;
    const optOrchId = `opt-${crypto.randomUUID()}`;
    if (!Array.isArray(targetDraft.messages)) targetDraft.messages = [];
    targetDraft.messages.push({
      id: optOrchId,
      role: 'user',
      content: orchGoalText,
      mentions: orchMentions,
      metadata: {
        optimistic: true,
        kind: 'direct_user',
        orchestrationMode: true,
        goalMode: false,
        skills: orchSkillIds,
        ...(draftAttachments.length ? { attachments: draftAttachments } : {}),
        ...(orchFileRefs.length ? { fileReferences: orchFileRefs } : {}),
      },
      created: new Date().toISOString(),
    });
    displayTeam();
    displayDrafts({ scrollToBottom: true });
    let allocFailed = false;
    try {
      const res = await window.desktop.allocate(
        orchGoalText,
        orchTeamIds,
        crypto.randomUUID(),
        targetDraft.id,
        orchMentions,
        orchExecutionMode,
        orchExtraDirectives,
      );
      for (const att of prevOrchAttachmentsWithUrls) revokeAttachmentObjectUrl(att);
      if (res?.cancelled) {
        targetDraft.plan = res.tasks || [];
        if (res.runId) targetDraft.runId = res.runId;
        if (Array.isArray(res.messages)) {
          targetDraft.messages = res.messages;
          seedKnownMessageKeys(targetDraft);
        }
      } else {
        const plan = Array.isArray(res) ? res : (res?.tasks || []);
        targetDraft.plan = plan;
        targetDraft.runId = res?.runId || plan[0]?.runId || null;
        if (res?.messages) {
          targetDraft.messages = res.messages;
          seedKnownMessageKeys(targetDraft);
        }
      }
    } catch (error) {
      allocFailed = true;
      if (Array.isArray(targetDraft.messages)) {
        targetDraft.messages = targetDraft.messages.filter(m => m.id !== optOrchId && !m.metadata?.optimistic);
      }
      // Restore retryable goal content, /orchestration mode, mentions, skills, and attachments
      targetDraft.body = orchGoalText;
      targetDraft.orchestrationMode = true;
      targetDraft.mentions = orchMentions.map(m => ({ ...m }));
      targetDraft.attachedSkills = prevOrchSkills.map(s => ({ ...s }));
      if (prevOrchAttachmentsWithUrls.length) {
        composerAttachmentsByConv.set(targetDraft.id, prevOrchAttachmentsWithUrls);
      }
      bumpDraftVersion(targetDraft.id);
      if (active === targetDraft.id) {
        el('draft').value = orchGoalText;
        autoResizeTextarea();
        renderAttachmentStrip(targetDraft);
      }
      const msg = String(error?.message || '').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
      if (
        msg.includes('MENTION_AGENT_UNAVAILABLE') ||
        msg.includes('禁止静默替换') ||
        msg.includes('/orchestration') ||
        msg.includes('Plan 仅规划模式') ||
        msg.includes('协作计划校验失败')
      ) {
        targetDraft.orchestrationError = msg;
      } else if (/SUPERVISOR_(MODEL|KEY)_REQUIRED/.test(msg)) {
        targetDraft.orchestrationError = '请先在「设置 → 模型与提供方」中配置模型 ID 与 API Key。';
      } else {
        targetDraft.orchestrationError = `协作规划失败：${msg}`;
      }
    } finally {
      clearConversationReplyingState(targetDraft.id, targetDraft);
      if (!targetDraft.runId) {
        await refreshQueueState(targetDraft.id);
      }
      persistDrafts();
      displayTeam();
      if (active === targetDraft.id) {
        displayDrafts({
          skipAnimation: allocFailed,
          scrollToBottom: !allocFailed && Boolean(targetDraft.messages?.length),
        });
        await refreshActiveRun();
      } else {
        scheduleSidebarRender();
      }
    }
    return;
  }

  delete draft.orchestrationError;

  if (!rawTrimmed && draftAttachments.length === 0) return;
  const currentText = rawTrimmed || '请查看附加的文件和上下文。';
  const activeMentions = [...(isFollowUpField ? (draft.followUpMentions || []) : (draft.mentions || []))];
  const fileReferences = [...new Set(
    activeMentions
      .filter(m => m.kind === 'file')
      .map(m => m.path || m.id)
      .filter(Boolean)
  )];

  const hist = sentHistoryByConv.get(convId) || [];
  if (rawTrimmed && hist[hist.length - 1] !== rawTrimmed) {
    hist.push(rawTrimmed);
    if (hist.length > 30) hist.shift();
    sentHistoryByConv.set(convId, hist);
  }
  draftHistoryIndexByConv.delete(convId);

  const extraDirectives = {
    goalMode: Boolean(draft.goalMode),
    acpCommand: draft.acpCommand || null,
    skillIds: (draft.attachedSkills || []).map(s => s.id),
    attachments: draftAttachments,
    fileReferences,
    runtimeMode: getEffectiveRuntimeMode(draft),
    interactionMode: getEffectiveInteractionMode(draft),
    autopilotMode: getEffectiveAutopilotMode(draft),
  };

  if (isDuoModeValue(executionMode)) {
    const activeRunWf = activeRunDetail?.runId === runId ? activeRunDetail?.workflowSession : null;
    const isActiveDuoFollowUp = Boolean(
      runId &&
      isDuoModeValue(activeRunWf?.mode) &&
      !['completed', 'aborted', 'stopped'].includes(activeRunWf.phase),
    );
    if (!isActiveDuoFollowUp) {
      const validation = validateDuoSelection();
      if (!validation.ok) {
        draft.error = validation.reason;
        syncDuoPanelControls();
        openComposerPopover('duo-config-popover', 'composer-duo-chip');
        displayDrafts({ skipAnimation: true });
        return;
      }
      extraDirectives.duoConfig = validation.config;
    }
  }

  // Busy -> ALWAYS enqueue explicitly, bound strictly to (conversationId, draftVersion)
  if (busy) {
    const submittedVersion = getDraftVersion(convId);
    if (inFlightEnqueueSubmitVersionByConv.get(convId) === submittedVersion) return;
    inFlightEnqueueSubmitVersionByConv.set(convId, submittedVersion);

    const prevMentions = [...activeMentions];
    const prevAttachedSkills = (draft.attachedSkills || []).map(s => ({ ...s }));
    const prevAttachmentsWithUrls = [...getDraftAttachments(draft)];
    const snapshotMode = executionMode;
    const snapshotTeam = team().map(a => a.id);

    // Optimistically clear so the user can immediately type the next message B cleanly
    if (isFollowUpField) draft.followUpText = '';
    else draft.body = '';
    if (isFollowUpField) draft.followUpMentions = [];
    else draft.mentions = [];
    draft.goalMode = false;
    draft.acpCommand = null;
    draft.attachedSkills = [];
    clearDraftAttachments(convId, { keepPreviewUrls: true });
    composerSteerAnchorByConv.delete(convId);
    delete draft.error;
    const postSubmitVersion = bumpDraftVersion(convId);

    if (active === convId) {
      el('draft').value = '';
      autoResizeTextarea();
      displayDrafts({ skipAnimation: true });
    }
    persistDrafts();

    try {
      const res = await window.desktop.enqueueMessage({
        conversationId: convId,
        content: currentText,
        mentions: prevMentions,
        directives: extraDirectives,
        executionMode: snapshotMode,
        team: snapshotTeam,
      });
      if (!res || res.ok === false) {
        throw new Error(res?.message || res?.reason || '后端未确认入队');
      }
      for (const att of prevAttachmentsWithUrls) revokeAttachmentObjectUrl(att);
      if (res.queue) draft.queue = res.queue;
      if (res.execution) draft.execution = res.execution;
      delete draft.error;
      if (getDraftVersion(convId) === postSubmitVersion) {
        composerSteerAnchorByConv.delete(convId);
      }
      persistDrafts();
      const pos = res.item?.position || res.queue?.items?.length || 1;
      if (active === convId) {
        displayDrafts({ skipAnimation: true, scrollToBottom: true });
        showSaveStatus(`已加入队列 · 第 ${pos} 条`, { duration: 2200, priority: 'receipt', convId });
      } else {
        scheduleSidebarRender();
      }
    } catch (err) {
      const reason = cleanIpcError(err);
      const untouchedSinceSubmit = getDraftVersion(convId) === postSubmitVersion;
      if (untouchedSinceSubmit) {
        if (isFollowUpField) draft.followUpText = prevRawText;
        else draft.body = prevRawText;
        if (isFollowUpField) draft.followUpMentions = prevMentions;
        else draft.mentions = prevMentions;
        draft.goalMode = extraDirectives.goalMode;
        draft.acpCommand = extraDirectives.acpCommand;
        draft.attachedSkills = prevAttachedSkills.map(s => ({ ...s }));
        if (prevAttachmentsWithUrls.length) {
          composerAttachmentsByConv.set(convId, prevAttachmentsWithUrls);
          if (active === convId) renderAttachmentStrip(draft);
        }
        bumpDraftVersion(convId);
        if (active === convId) {
          el('draft').value = prevRawText;
          autoResizeTextarea();
        }
        draft.error = `加入队列失败：${reason}`;
      } else {
        for (const att of prevAttachmentsWithUrls) revokeAttachmentObjectUrl(att);
        const list = failedEnqueueByConv.get(convId) || [];
        list.push({
          id: crypto.randomUUID(),
          content: prevRawText,
          trimmed: currentText,
          mentions: prevMentions,
          attachedSkills: prevAttachedSkills.map(s => ({ ...s })),
          directives: extraDirectives,
          executionMode: snapshotMode,
          team: snapshotTeam,
          reason,
        });
        failedEnqueueByConv.set(convId, list);
      }
      persistDrafts();
      if (active === convId) {
        displayDrafts({ skipAnimation: true });
        if (untouchedSinceSubmit) {
          showSaveStatus(`加入队列失败：${reason}`, { isError: true, duration: 3500, priority: 'receipt', convId });
        }
      } else {
        scheduleSidebarRender();
      }
    } finally {
      if (inFlightEnqueueSubmitVersionByConv.get(convId) === submittedVersion) {
        inFlightEnqueueSubmitVersionByConv.delete(convId);
      }
    }
    return;
  }

  const pluginCmdMatch = currentText.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (pluginCmdMatch) {
    const cmdSlug = pluginCmdMatch[1].toLowerCase();
    const matchedPluginCmd = (enabledPluginCommands || []).find(
      c => c.entryPoints?.includes('slash') && String(c.slash || '').toLowerCase() === cmdSlug,
    );
    if (matchedPluginCmd) {
      if (isFollowUpField) draft.followUpText = '';
      else draft.body = '';
      bumpDraftVersion(convId);
      if (active === convId) {
        el('draft').value = '';
        autoResizeTextarea();
      }
      persistDrafts();
      displayDrafts({ skipAnimation: true });
      await runPluginCommand({
        pluginId: matchedPluginCmd.pluginId,
        commandId: matchedPluginCmd.commandId,
        entryPoint: 'slash',
        conversationId: convId,
        args: (pluginCmdMatch[2] || '').trim(),
        sourceTriggerEl: el('draft'),
      });
      return;
    }
  }

  const prePersistDraftVersion = getDraftVersion(convId);
  await ensureComposerModelPersisted();
  if (active !== convId || getDraftVersion(convId) !== prePersistDraftVersion) {
    return;
  }

  if (runId && !['CANCELLED', 'CANCELLING'].includes(draft.runStatus)) {
    if (inspectedRunOverride?.conversationId === draft.id) {
      inspectedRunOverride = null;
    }
    const text = (draft.followUpText || '').trim() || (draftAttachments.length > 0 ? currentText : '');
    const followMentions = [...(draft.followUpMentions || [])];
    if (!text && draftAttachments.length === 0) return;
    if (!Number.isFinite(draft.orderTs)) draft.orderTs = Date.now();
    draft.followUpText = '';
    draft.followUpMentions = [];
    draft.goalMode = false;
    draft.orchestrationMode = false;
    draft.acpCommand = null;
    draft.attachedSkills = [];
    clearDraftAttachments(draft.id);
    if (active === draft.id) {
      el('draft').value = '';
      autoResizeTextarea();
    }
    replyingConversations.add(draft.id);
    replyingStartedAt.set(draft.id, Date.now());
    draft.isReplying = true;
    delete draft.error;
    const optFollowId = `opt-${crypto.randomUUID()}`;
    if (!Array.isArray(draft.messages)) draft.messages = [];
    draft.messages.push({
      id: optFollowId,
      role: 'user',
      content: text,
      mentions: followMentions,
      metadata: {
        optimistic: true,
        kind: 'followup',
        goalMode: extraDirectives.goalMode,
        skills: extraDirectives.skillIds,
        ...(extraDirectives.attachments?.length ? { attachments: extraDirectives.attachments } : {}),
        ...(extraDirectives.fileReferences?.length ? { fileReferences: extraDirectives.fileReferences } : {}),
      },
      created: new Date().toISOString(),
    });
    displayTeam();
    displayDrafts({ scrollToBottom: active === draft.id });
    try {
      const res = await window.desktop.sendFollowUp(
        runId,
        text,
        team().map(a => a.id),
        followMentions,
        executionMode,
        extraDirectives,
      );
      if (res?.run) {
        if (inspectedRunOverride?.conversationId === draft.id) inspectedRunOverride = null;
        draft.plan = res.run.tasks;
        draft.messages = res.run.messages;
        draft.approvals = res.run.approvals || [];
        draft.questions = res.run.questions || [];
        draft.runStatus = res.run.status || null;
        if (res.run.queue) draft.queue = res.run.queue;
        if (Array.isArray(res.run.steers)) draft.steers = mergeSteersById(draft.steers, res.run.steers);
        if (res.run.execution) draft.execution = res.run.execution;
        seedKnownMessageKeys(draft);
      }
    } catch (error) {
      if (Array.isArray(draft.messages)) {
        draft.messages = draft.messages.filter(m => m.id !== optFollowId && !m.metadata?.optimistic);
      }
      const msg = String(error?.message || '');
      draft.error = msg.includes('MENTION_AGENT_UNAVAILABLE') || msg.includes('禁止静默替换')
        ? msg.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')
        : `指令失败：${msg.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')}`;
    } finally {
      clearConversationReplyingState(draft.id, draft);
      persistDrafts();
      displayTeam();
      if (active === draft.id) {
        const scroller = el('timeline-scroll');
        const curPage = turnPageByConv.get(draft.id);
        const shouldFollowBottom = Boolean(
          scroller
          && (!curPage || curPage.mode === 'tail')
          && !isViewingHistoricalRun(draft)
          && isTimelineNearBottom(scroller)
        );
        displayDrafts({ scrollToBottom: shouldFollowBottom });
        await refreshActiveRun();
      } else {
        scheduleSidebarRender();
      }
    }
    return;
  }

  const isFollowUpInput = Boolean(draft.messages?.length || draft.queue?.items?.length);
  const promptText = (isFollowUpInput ? (draft.followUpText || '').trim() : (draft.body || '').trim())
    || (draftAttachments.length > 0 ? currentText : '');
  const promptMentions = [...(isFollowUpInput ? (draft.followUpMentions || []) : (draft.mentions || []))];
  if (!promptText && draftAttachments.length === 0) return;
  if (!draft.body.trim()) draft.body = promptText;
  if (!draft.created) draft.created = new Date().toISOString();
  if (!Number.isFinite(draft.orderTs) || !draft.messages?.length) draft.orderTs = Date.now();

  draft.followUpText = '';
  draft.followUpMentions = [];
  draft.goalMode = false;
  draft.orchestrationMode = false;
  draft.acpCommand = null;
  draft.attachedSkills = [];
  clearDraftAttachments(draft.id);
  if (active === draft.id) {
    el('draft').value = '';
    autoResizeTextarea();
  }

  hydratedConversations.add(draft.id);
  replyingConversations.add(draft.id);
  replyingStartedAt.set(draft.id, Date.now());
  draft.isReplying = true;
  if (inspectedRunOverride?.conversationId === draft.id) {
    inspectedRunOverride = null;
  }
  delete draft.error;
  const optAllocId = `opt-${crypto.randomUUID()}`;
  if (!Array.isArray(draft.messages)) draft.messages = [];
  draft.messages.push({
    id: optAllocId,
    role: 'user',
    content: promptText,
    mentions: promptMentions,
    metadata: {
      optimistic: true,
      kind: 'direct_user',
      goalMode: extraDirectives.goalMode,
      skills: extraDirectives.skillIds,
      ...(extraDirectives.attachments?.length ? { attachments: extraDirectives.attachments } : {}),
      ...(extraDirectives.fileReferences?.length ? { fileReferences: extraDirectives.fileReferences } : {}),
    },
    created: new Date().toISOString(),
  });
  displayTeam();
  if (active === draft.id) {
    displayDrafts({ scrollToBottom: true });
  } else {
    scheduleSidebarRender();
  }
  try {
    const res = await window.desktop.allocate(
      promptText,
      team().map(a => a.id),
      crypto.randomUUID(),
      draft.id,
      promptMentions,
      executionMode,
      extraDirectives,
    );
    if (res?.mode === 'direct') {
      draft.messages = res.messages || draft.messages || [];
      seedKnownMessageKeys(draft);
    } else if (res?.cancelled) {
      draft.plan = res.tasks || [];
      if (res.runId) draft.runId = res.runId;
      if (Array.isArray(res.messages)) {
        draft.messages = res.messages;
        seedKnownMessageKeys(draft);
      }
    } else {
      const plan = Array.isArray(res) ? res : (res?.tasks || []);
      draft.plan = plan;
      draft.runId = res?.runId || plan[0]?.runId || null;
      if (res?.messages) {
        draft.messages = res.messages;
        seedKnownMessageKeys(draft);
      }
    }
  } catch (error) {
    if (Array.isArray(draft.messages)) {
      draft.messages = draft.messages.filter(m => m.id !== optAllocId && !m.metadata?.optimistic);
    }
    const msg = String(error?.message || '');
    if (msg.includes('MENTION_AGENT_UNAVAILABLE') || msg.includes('禁止静默替换')) {
      draft.error = msg.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
    } else if (/SUPERVISOR_(MODEL|KEY)_REQUIRED/.test(msg)) {
      draft.error = '请先在「⚙ 设置 → 模型与提供方」中配置模型 ID 与 API Key。';
    } else {
      draft.error = `规划失败：${msg.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '')}`;
    }
  } finally {
    clearConversationReplyingState(draft.id, draft);
    if (!draft.runId) {
      await refreshQueueState(draft.id);
    }
    persistDrafts();
    displayTeam();
    if (active === draft.id) {
      const scroller = el('timeline-scroll');
      const curPage = turnPageByConv.get(draft.id);
      const shouldFollowBottom = Boolean(
        scroller
        && (!curPage || curPage.mode === 'tail')
        && !isViewingHistoricalRun(draft)
        && isTimelineNearBottom(scroller)
      );
      displayDrafts({ scrollToBottom: shouldFollowBottom });
      await refreshActiveRun();
    } else {
      scheduleSidebarRender();
    }
  }
}

el('assign').onclick = () => void submitComposerPrimaryAction();

// ===== Left Sidebar Conversation Threads =====
const draftsKey = 'super-agent.drafts.v2';
try {
  const stored = JSON.parse(localStorage.getItem(draftsKey));
  if (Array.isArray(stored?.drafts)) {
    drafts = stored.drafts
      .filter(d => typeof d.id === 'string' && typeof d.body === 'string')
      .map(d => ({ ...d, isReplying: false }));
    active = stored.active;
  }
} catch {}

let persistDraftsTimer = null;
let persistDraftsPendingShowHint = false;

/** Strip SQLite-backed conversation blobs before saving drafts metadata to localStorage. */
function toPersistableDraftSnapshot(d) {
  if (!d || typeof d.id !== 'string') return null;
  const snap = {
    id: d.id,
    body: typeof d.body === 'string' ? d.body : '',
    isReplying: false,
    execution: null,
  };
  if (typeof d.title === 'string' && d.title) snap.title = d.title;
  if (d.manualTitle) snap.manualTitle = true;
  if (typeof d.followUpText === 'string' && d.followUpText) snap.followUpText = d.followUpText;
  if (Array.isArray(d.mentions) && d.mentions.length) snap.mentions = d.mentions;
  if (Array.isArray(d.followUpMentions) && d.followUpMentions.length) snap.followUpMentions = d.followUpMentions;
  if (d.projectRoot !== undefined) snap.projectRoot = d.projectRoot;
  if (d.runId !== undefined) snap.runId = d.runId;
  if (d.runStatus !== undefined) snap.runStatus = d.runStatus;
  if (d.goalMode) snap.goalMode = true;
  if (d.orchestrationMode) snap.orchestrationMode = true;
  if (d.acpCommand !== undefined) snap.acpCommand = d.acpCommand;
  if (Array.isArray(d.attachedSkills) && d.attachedSkills.length) snap.attachedSkills = d.attachedSkills;
  if (d.runtimeMode !== undefined) snap.runtimeMode = d.runtimeMode;
  if (d.interactionMode !== undefined) snap.interactionMode = d.interactionMode;
  if (typeof d.autopilotMode === 'boolean') snap.autopilotMode = d.autopilotMode;
  if (d.parentConversationId !== undefined) snap.parentConversationId = d.parentConversationId;
  if (d.forkFromMessageId !== undefined) snap.forkFromMessageId = d.forkFromMessageId;
  if (d.forkedFrom !== undefined) snap.forkedFrom = d.forkedFrom;
  if (d.workId !== undefined) snap.workId = d.workId;
  if (d.workflowMode !== undefined) snap.workflowMode = d.workflowMode;
  if (d.created !== undefined) snap.created = d.created;
  if (Number.isFinite(d.orderTs)) snap.orderTs = d.orderTs;
  if (typeof d.error === 'string' && d.error) snap.error = d.error;
  return snap;
}

function persistDrafts({ showHint = false } = {}) {
  if (persistDraftsTimer) {
    clearTimeout(persistDraftsTimer);
    persistDraftsTimer = null;
  }
  persistDraftsPendingShowHint = false;
  try {
    const snapshot = drafts.map(toPersistableDraftSnapshot).filter(Boolean);
    localStorage.setItem(draftsKey, JSON.stringify({ drafts: snapshot, active }));
    if (showHint) {
      showSaveStatus('已保存', { isError: false, persist: false, duration: 1400, priority: 'low', convId: active });
    } else if (el('saved')?.classList.contains('error')) {
      showSaveStatus('');
    }
  } catch {
    showSaveStatus('保存失败', { isError: true, persist: true });
  }
}

function schedulePersistDrafts({ showHint = false } = {}) {
  persistDraftsPendingShowHint = persistDraftsPendingShowHint || showHint;
  if (persistDraftsTimer) clearTimeout(persistDraftsTimer);
  persistDraftsTimer = setTimeout(() => {
    const hint = persistDraftsPendingShowHint;
    persistDraftsTimer = null;
    persistDraftsPendingShowHint = false;
    persistDrafts({ showHint: hint });
  }, 260);
}

function flushPersistDrafts() {
  if (!persistDraftsTimer) return;
  const hint = persistDraftsPendingShowHint;
  clearTimeout(persistDraftsTimer);
  persistDraftsTimer = null;
  persistDraftsPendingShowHint = false;
  persistDrafts({ showHint: hint });
}

window.addEventListener('beforeunload', flushPersistDrafts);

function syncComposerInputControls(draft) {
  if (!draft || active !== draft.id) return;
  const isBusy = isConversationBusy(draft);
  const isFollowUpMode = usesFollowUpInput(draft);
  const activeInputText = isFollowUpMode ? (draft.followUpText || '') : (draft.body || '');
  const hasInput = Boolean(activeInputText.trim());
  const hasAttachments = getDraftAttachments(draft).length > 0;
  const hasOrchestrationDirective = isOrchestrationActiveForDraft(draft);
  const assignBtn = el('assign');
  const assignLabel = el('assign-label');
  if (assignLabel) {
    assignLabel.textContent = hasOrchestrationDirective ? '启动协作' : (isBusy ? '加入队列' : '发送');
  }
  if (assignBtn) {
    assignBtn.title = hasOrchestrationDirective
      ? '启动全新 /orchestration 多智能体协作任务 (⌘↵)'
      : (isBusy ? '加入当前会话待发送队列 (⌘↵)' : '发送 (⌘↵)');
    assignBtn.disabled = !hasInput && !hasAttachments && !draft.orchestrationMode;
    assignBtn.classList.toggle('is-queue', isBusy && !hasOrchestrationDirective);
  }
  const steerBtn = el('btn-steer');
  if (steerBtn) steerBtn.disabled = !isBusy || !hasInput;
  const directFb = el('direct-feedback');
  if (directFb && !draft.error) directFb.className = 'feedback-bar hidden';
  syncOrchestrationErrorBanner(draft);
  renderExecutionModePill(draft);
  renderMentionChips(draft);

  if (!isFollowUpMode && !draft.manualTitle && !draft.messages?.length) {
    const nextTitle = draftDisplayTitle(draft);
    setNodeTextIfChanged(el('title'), nextTitle);
    const entry = sidebarThreadNodes.get(draft.id);
    if (entry?._title) setNodeTextIfChanged(entry._title, nextTitle);
  }
}

const expandedThreadsKey = 'super-agent.expandedThreads.v1';
let expandedThreads = new Set();
try {
  const rawExp = JSON.parse(localStorage.getItem(expandedThreadsKey) || '[]');
  if (Array.isArray(rawExp)) expandedThreads = new Set(rawExp.filter(x => typeof x === 'string'));
} catch {}

function persistExpandedThreads() {
  try { localStorage.setItem(expandedThreadsKey, JSON.stringify([...expandedThreads])); } catch {}
}

const expandedCompletedThreads = new Set();
const collapsedProjectsKey = 'orca.collapsedProjects';
let collapsedProjects = new Set();
const filteredCollapsedProjects = new Set();
try {
  const rawCollapsedProj = JSON.parse(localStorage.getItem(collapsedProjectsKey) || '[]');
  if (Array.isArray(rawCollapsedProj)) collapsedProjects = new Set(rawCollapsedProj.filter(x => typeof x === 'string'));
} catch {}

function persistCollapsedProjects() {
  try { localStorage.setItem(collapsedProjectsKey, JSON.stringify([...collapsedProjects])); } catch {}
}

const sidebarProjectNodes = new Map();
const sidebarThreadNodes = new Map();
let openProjectMenuRoot = null;
let openProjectMenuAnchorBtn = null;
let renameDraftValue = '';
let openMenuThreadId = null;
let openMenuAnchorBtn = null;
let isMovingThreadNode = false;
let suppressSidebarScrollClose = false;
let sidebarRenderScheduled = false;
let sidebarAttentionOnly = false;
let wasSidebarFiltered = false;
let lastSidebarFilterSignature = '';
let savedUnfilteredSidebarScrollTop = 0;

// U7 Sidebar Conversation Tree: unread store, reader lifecycle mirror, and async subthread nav guard
const sidebarTreeUnread = typeof window.SuperAgentSidebar?.createSidebarTreeUnreadStore === 'function'
  ? window.SuperAgentSidebar.createSidebarTreeUnreadStore({ maxEntries: 400, maxSeenEvents: 1200 })
  : null;
const activeAgentThreadReadState = {
  isOpen: false,
  convId: '',
  runId: '',
  taskId: '',
  atBottom: false,
  followBottom: false,
  loading: false,
};
let sidebarSubthreadNavSeq = 0;
let sidebarSubthreadNavPending = false;

function cancelPendingSidebarSubthreadNav() {
  sidebarSubthreadNavSeq += 1;
  sidebarSubthreadNavPending = false;
}

function refreshSingleSidebarEntryById(convId) {
  if (!convId || !window.SuperAgentSidebar) return;
  const entry = sidebarThreadNodes.get(convId);
  if (!entry || !entry.isConnected) return;
  const draft = drafts.find(d => d.id === convId);
  if (!draft) return;
  const status = window.SuperAgentSidebar.deriveThreadState(draft, {
    replyingIds: replyingConversations,
    activeId: active,
  });
  updateSidebarThreadEntry(draft, status);
}

function resolveDraftForRuntimeEvent(evt) {
  if (!evt || typeof evt !== 'object') return null;
  if (evt.conversationId) {
    const byConv = drafts.find(d => d.id === evt.conversationId);
    if (byConv) return byConv;
  }
  if (evt.runId) {
    const byRun = drafts.find(d =>
      d.runId === evt.runId
      || (Array.isArray(d.plan) && d.plan.some(t => t && t.runId === evt.runId)),
    );
    if (byRun) return byRun;
  }
  if (evt.taskId) {
    const byTask = drafts.find(d => Array.isArray(d.plan) && d.plan.some(t => t && t.taskId === evt.taskId));
    if (byTask) return byTask;
  }
  return null;
}

function recordSidebarTreeUnreadFromLiveEvent(evt) {
  if (!sidebarTreeUnread || !evt || typeof evt !== 'object' || !evt.taskId) return false;
  const owner = resolveDraftForRuntimeEvent(evt);
  if (!owner) return false;
  const ownerConvId = owner.id;
  const resolvedRunId = evt.runId
    || owner.plan?.find(t => t && t.taskId === evt.taskId)?.runId
    || owner.runId
    || '';
  if (!resolvedRunId) return false;
  const isReadingAtBottom = Boolean(
    activeAgentThreadReadState.isOpen
    && !activeAgentThreadReadState.loading
    && activeAgentThreadReadState.atBottom
    && activeAgentThreadReadState.convId === ownerConvId
    && activeAgentThreadReadState.runId === resolvedRunId
    && activeAgentThreadReadState.taskId === evt.taskId,
  );
  const changed = sidebarTreeUnread.recordLiveEvent(evt, {
    convId: ownerConvId,
    runId: resolvedRunId,
    isReadingAtBottom,
    isReplay: false,
  });
  if (changed) {
    refreshSingleSidebarEntryById(ownerConvId);
  }
  return changed;
}

async function openSubtaskFromSidebarTree(targetDraft, targetTask, triggerBtn = null) {
  if (!targetDraft || !targetTask?.taskId) return false;
  switchView('workspace');

  const navSeq = ++sidebarSubthreadNavSeq;
  const targetConvId = targetDraft.id;
  const targetTaskId = targetTask.taskId;
  const targetRunId = targetTask.runId || targetDraft.runId || '';
  const displayedRunId = getDisplayedRunId(targetDraft) || '';
  const needsRunSwitch = Boolean(targetRunId && targetRunId !== displayedRunId);

  if (active === targetConvId && !needsRunSwitch) {
    sidebarSubthreadNavPending = false;
    selectAgentTask(targetTaskId, true, true, { skipAutoScroll: true });
    const liveTasks = getDisplayedRunTasks(targetDraft);
    const resolvedTask = liveTasks.find(t => t && t.taskId === targetTaskId) || targetTask;
    return Boolean(openSubtaskThread(resolvedTask, {
      returnFocusEl: triggerBtn,
      sourceMode: 'sidebar-tree',
    }));
  }

  sidebarSubthreadNavPending = true;
  const runPromise = openDraft(targetDraft, {
    targetRunId: targetRunId || null,
    targetTaskId,
    expandExecPanel: true,
    skipPipelineAutoScroll: true,
    keepSubthreadNavPending: true,
  });

  try {
    await runPromise;
  } catch {}

  if (navSeq !== sidebarSubthreadNavSeq) return false;
  sidebarSubthreadNavPending = false;
  if (currentView !== 'workspace' || active !== targetConvId) return false;
  const latestDraft = drafts.find(d => d.id === targetConvId);
  if (!latestDraft) return false;
  const latestDisplayedRunId = getDisplayedRunId(latestDraft) || '';
  if (targetRunId && latestDisplayedRunId && latestDisplayedRunId !== targetRunId) return false;

  const liveTasks = getDisplayedRunTasks(latestDraft);
  const resolvedTask = liveTasks.find(t => t && t.taskId === targetTaskId)
    || (latestDraft.plan || []).find(t => t && t.taskId === targetTaskId)
    || targetTask;
  if (!resolvedTask?.taskId) return false;

  selectAgentTask(resolvedTask.taskId, true, true, { skipAutoScroll: true });
  const effectiveReturnBtn = (triggerBtn && triggerBtn.isConnected)
    ? triggerBtn
    : (sidebarThreadNodes.get(targetConvId)?._subTaskNodes?.get(resolvedTask.taskId) || null);
  return Boolean(openSubtaskThread(resolvedTask, {
    returnFocusEl: effectiveReturnBtn,
    sourceMode: 'sidebar-tree',
  }));
}

document.addEventListener('orca:agent-thread-state', event => {
  const detail = event?.detail;
  if (!detail || typeof detail !== 'object') return;
  const prevConvId = activeAgentThreadReadState.convId;
  activeAgentThreadReadState.isOpen = Boolean(detail.isOpen);
  activeAgentThreadReadState.convId = detail.isOpen ? String(detail.convId || '') : '';
  activeAgentThreadReadState.runId = detail.isOpen ? String(detail.runId || '') : '';
  activeAgentThreadReadState.taskId = detail.isOpen ? String(detail.taskId || '') : '';
  activeAgentThreadReadState.atBottom = Boolean(detail.isOpen && detail.atBottom);
  activeAgentThreadReadState.followBottom = Boolean(detail.isOpen && detail.followBottom);
  activeAgentThreadReadState.loading = Boolean(detail.isOpen && detail.loading);

  if (
    sidebarTreeUnread
    && detail.isOpen
    && !detail.loading
    && detail.atBottom
    && (detail.phase === 'settled' || detail.phase === 'scroll-state')
    && detail.convId
    && detail.runId
    && detail.taskId
  ) {
    sidebarTreeUnread.markTaskRead(detail.convId, detail.runId, detail.taskId, { atBottom: true });
  }

  const affected = new Set();
  if (prevConvId) affected.add(prevConvId);
  if (detail.convId) affected.add(detail.convId);
  for (const cid of affected) {
    refreshSingleSidebarEntryById(cid);
  }
});
let searchThreadsComposing = false;

function isSidebarFilterActive() {
  return Boolean((el('search-threads')?.value || '').trim() || sidebarAttentionOnly);
}
let pendingHistorySync = false;
const pendingRunSyncIds = new Set();
let runSyncBatchTimer = null;

const SIDEBAR_SVG_NS = 'http://www.w3.org/2000/svg';
const SIDEBAR_ICON_SHAPES = Object.freeze({
  more: [
    { tag: 'circle', attrs: { cx: '3.5', cy: '8', r: '1.15', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '1.15', fill: 'currentColor', stroke: 'none' } },
    { tag: 'circle', attrs: { cx: '12.5', cy: '8', r: '1.15', fill: 'currentColor', stroke: 'none' } },
  ],
  chevronRight: [
    { tag: 'path', attrs: { d: 'm6.2 4.5 3.6 3.5-3.6 3.5' } },
  ],
  rename: [
    { tag: 'path', attrs: { d: 'M11.6 2.4a1.4 1.4 0 0 1 2 2l-7 7-2.6.6.6-2.6z' } },
  ],
  plugin: [
    { tag: 'rect', attrs: { x: '2.5', y: '2.5', width: '4.5', height: '4.5', rx: '1' } },
    { tag: 'rect', attrs: { x: '9', y: '2.5', width: '4.5', height: '4.5', rx: '1' } },
    { tag: 'rect', attrs: { x: '2.5', y: '9', width: '4.5', height: '4.5', rx: '1' } },
    { tag: 'rect', attrs: { x: '9', y: '9', width: '4.5', height: '4.5', rx: '1' } },
  ],
  trash: [
    { tag: 'path', attrs: { d: 'M3.5 4.5h9M6 4.5V3.2a.7.7 0 0 1 .7-.7h2.6a.7.7 0 0 1 .7.7v1.3M5 4.5l.6 8.2a1 1 0 0 0 1 .8h2.8a1 1 0 0 0 1-.8l.6-8.2' } },
  ],
  running: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5', class: 'cue-track' } },
    { tag: 'path', attrs: { d: 'M8 3a5 5 0 0 1 4.6 7', class: 'cue-arc' } },
  ],
  question: [
    { tag: 'path', attrs: { d: 'M3 4.1A1.6 1.6 0 0 1 4.6 2.5h6.8A1.6 1.6 0 0 1 13 4.1v5.2a1.6 1.6 0 0 1-1.6 1.6H7L4.2 13.4v-2.5H4a1 1 0 0 1-1-1z' } },
    { tag: 'path', attrs: { d: 'M6.8 5.5a1.25 1.25 0 1 1 1.55 1.2c-.3.14-.35.34-.35.6' } },
    { tag: 'circle', attrs: { cx: '8', cy: '8.9', r: '0.55', fill: 'currentColor', stroke: 'none' } },
  ],
  approval: [
    { tag: 'path', attrs: { d: 'M8 2.2 12.8 4v3.8c0 2.9-2 4.8-4.8 6-2.8-1.2-4.8-3.1-4.8-6V4z' } },
    { tag: 'path', attrs: { d: 'm5.9 8.1 1.4 1.4 2.8-2.9' } },
  ],
  failed: [
    { tag: 'path', attrs: { d: 'M8 2.4 14 13H2z' } },
    { tag: 'path', attrs: { d: 'M8 6.2v3.1' } },
    { tag: 'circle', attrs: { cx: '8', cy: '11.1', r: '0.6', fill: 'currentColor', stroke: 'none' } },
  ],
  paused: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.5' } },
    { tag: 'path', attrs: { d: 'M6.4 5.7v4.6M9.6 5.7v4.6' } },
  ],
  attention: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.5' } },
    { tag: 'path', attrs: { d: 'M8 5v3.4' } },
    { tag: 'circle', attrs: { cx: '8', cy: '10.6', r: '0.6', fill: 'currentColor', stroke: 'none' } },
  ],
});

function createSidebarSvg(iconKey, cls = 'ico') {
  const shapes = SIDEBAR_ICON_SHAPES[iconKey] || [];
  const svg = document.createElementNS(SIDEBAR_SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  for (const shape of shapes) {
    const node = document.createElementNS(SIDEBAR_SVG_NS, shape.tag);
    for (const [k, v] of Object.entries(shape.attrs || {})) {
      node.setAttribute(k, v);
    }
    svg.append(node);
  }
  return svg;
}

function getThreadCueKind(status) {
  if (!status) return 'none';
  const dot = String(status.dot || '');
  const badge = String(status.badge || '');
  if (dot.includes('failed') || status.badgeTone === 'danger') return 'failed';
  if (badge === '待答复' || badge === '待回复') return 'question';
  if (badge === '待审批' || badge === '待确认' || badge === '待验收' || badge === '待审查') return 'approval';
  if (badge === '已暂停') return 'paused';
  if (dot.includes('running')) return 'running';
  if (dot.includes('waiting') || status.group === 'attention') return 'attention';
  return 'none';
}

function getThreadCueLabel(cueKind, status) {
  if (status?.badge) return status.badge;
  switch (cueKind) {
    case 'running': return '进行中';
    case 'question': return '待答复';
    case 'approval': return '待审批';
    case 'failed': return '执行异常';
    case 'paused': return '已暂停';
    case 'attention': return '待处理';
    default: return '';
  }
}

function setSidebarCueIcon(container, cueKind) {
  if (!container) return;
  const nextKind = cueKind || 'none';
  if (container.dataset.cueKind === nextKind) return;
  container.dataset.cueKind = nextKind;
  if (nextKind === 'none' || !SIDEBAR_ICON_SHAPES[nextKind]) {
    container.replaceChildren();
    return;
  }
  const svgCls = nextKind === 'running' ? 'ico cue-ico cue-spinner' : 'ico cue-ico';
  container.replaceChildren(createSidebarSvg(nextKind, svgCls));
}

function draftDisplayTitle(draft) {
  return window.SuperAgentSidebar
    ? window.SuperAgentSidebar.deriveThreadTitle(draft)
    : ((draft?.title || draft?.body || '').trim().split('\n')[0] || '新对话');
}

function setNodeTextIfChanged(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

function setNodeClassIfChanged(node, cls) {
  if (node && node.className !== cls) node.className = cls;
}

function triggerMoveHighlight(entry) {
  if (!entry || prefersReducedMotion()) return;
  entry.classList.remove('just-moved');
  void entry.offsetWidth;
  entry.classList.add('just-moved');
  clearTimeout(entry._moveTimer);
  entry._moveTimer = setTimeout(() => entry.classList.remove('just-moved'), 320);
}

function closeThreadMenu({ restoreFocus = false } = {}) {
  const menu = el('thread-action-menu');
  const prevThreadId = openMenuThreadId;
  const prevAnchor = openMenuAnchorBtn;
  openMenuThreadId = null;
  openMenuAnchorBtn = null;
  if (prevThreadId) {
    const entry = sidebarThreadNodes.get(prevThreadId);
    entry?._row?.classList.remove('menu-open');
    entry?._menuBtn?.setAttribute('aria-expanded', 'false');
  }
  if (menu) {
    menu.classList.add('hidden');
    delete menu.dataset.threadId;
    delete menu.dataset.pluginRevision;
    delete menu.dataset.pluginCommandsSig;
    menu.replaceChildren();
  }
  if (restoreFocus && prevAnchor?.isConnected) {
    prevAnchor.focus({ preventScroll: true });
  }
}

function resetConfirmDialogOption() {
  const optionWrap = el('confirm-dialog-option');
  const optionInput = el('confirm-dialog-option-input');
  if (optionInput) {
    optionInput.checked = false;
    optionInput.disabled = false;
    optionInput.onchange = null;
  }
  optionWrap?.classList.add('hidden');
}

function closeConfirmDialog({ restoreFocus = true } = {}) {
  const backdrop = el('confirm-dialog-backdrop');
  const state = activeConfirmDialog;
  activeConfirmDialog = null;
  const focusWasInside = isFocusInsideOrBody(backdrop);
  if (backdrop) {
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }
  const cancelBtn = el('confirm-dialog-cancel');
  const confirmBtn = el('confirm-dialog-confirm');
  if (cancelBtn) {
    cancelBtn.disabled = false;
    cancelBtn.onclick = null;
  }
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = '删除对话';
    confirmBtn.className = 'danger-btn';
    confirmBtn.onclick = null;
  }
  resetConfirmDialogOption();
  if (backdrop) backdrop.onclick = null;
  if (restoreFocus && focusWasInside) {
    restoreModalFocusSafely(state?.returnFocusEl);
  }
}

function setConfirmDialogBusy(busy, confirmLabel = '正在删除…') {
  if (!activeConfirmDialog) return;
  activeConfirmDialog.busy = Boolean(busy);
  const cancelBtn = el('confirm-dialog-cancel');
  const confirmBtn = el('confirm-dialog-confirm');
  if (cancelBtn) cancelBtn.disabled = Boolean(busy);
  const optionInput = el('confirm-dialog-option-input');
  if (optionInput) optionInput.disabled = Boolean(busy);
  if (confirmBtn) {
    confirmBtn.disabled = Boolean(busy);
    confirmBtn.textContent = busy ? confirmLabel : (activeConfirmDialog.confirmLabel || '删除对话');
  }
  if (busy) {
    try { el('confirm-dialog')?.focus({ preventScroll: true }); } catch {}
  }
}

function openConfirmActionDialog({
  title,
  desc,
  warningLines = [],
  confirmLabel = '确认',
  cancelLabel = '取消',
  busyLabel = '处理中…',
  returnFocusEl = null,
  tone = 'danger',
  // Optional checkbox: { label, checked = false, onChange(checked) }. Its value is passed to onConfirm.
  option = null,
  onConfirm,
  onCancel,
}) {
  const backdrop = el('confirm-dialog-backdrop');
  const titleEl = el('confirm-dialog-title');
  const descEl = el('confirm-dialog-desc');
  const warnEl = el('confirm-dialog-warning');
  const cancelBtn = el('confirm-dialog-cancel');
  const confirmBtn = el('confirm-dialog-confirm');
  if (!backdrop || !titleEl || !descEl || !warnEl || !cancelBtn || !confirmBtn) return;

  if (activeConfirmDialog) closeConfirmDialog({ restoreFocus: false });

  titleEl.textContent = title || '确认操作';
  descEl.textContent = desc || '';

  warnEl.replaceChildren();
  const lines = Array.isArray(warningLines) ? warningLines.filter(Boolean) : [];
  if (lines.length > 0) {
    for (const line of lines) {
      const item = document.createElement('div');
      item.className = 'confirm-dialog-warning-item';
      item.textContent = line;
      warnEl.append(item);
    }
    warnEl.classList.remove('hidden');
  } else {
    warnEl.classList.add('hidden');
  }

  cancelBtn.disabled = false;
  cancelBtn.textContent = cancelLabel;
  confirmBtn.disabled = false;
  confirmBtn.textContent = confirmLabel;
  // Non-destructive confirmations (e.g. import) use the primary style instead of red.
  confirmBtn.className = tone === 'primary' ? 'btn-primary' : 'danger-btn';
  const optionWrap = el('confirm-dialog-option');
  const optionInput = el('confirm-dialog-option-input');
  const optionLabel = el('confirm-dialog-option-label');
  resetConfirmDialogOption();
  if (option && optionWrap && optionInput && optionLabel) {
    optionLabel.textContent = option.label || '';
    optionInput.checked = Boolean(option.checked);
    optionInput.onchange = () => { if (typeof option.onChange === 'function') option.onChange(optionInput.checked); };
    optionWrap.classList.remove('hidden');
  }

  const handleCancel = () => {
    if (!activeConfirmDialog || activeConfirmDialog.busy) return;
    closeConfirmDialog({ restoreFocus: true });
    if (typeof onCancel === 'function') onCancel();
  };

  const effectiveReturnFocus = returnFocusEl
    || (document.activeElement instanceof HTMLElement ? document.activeElement : null);

  activeConfirmDialog = {
    busy: false,
    busyLabel,
    confirmLabel,
    returnFocusEl: effectiveReturnFocus,
    onCancel: handleCancel,
    onConfirm,
  };

  cancelBtn.onclick = handleCancel;
  confirmBtn.onclick = () => {
    if (!activeConfirmDialog || activeConfirmDialog.busy) return;
    const optionChecked = Boolean(option && el('confirm-dialog-option-input')?.checked);
    if (typeof onConfirm === 'function') void onConfirm({ optionChecked });
  };
  backdrop.onclick = e => {
    if (e.target === backdrop) handleCancel();
  };

  if (option && typeof option.onChange === 'function') option.onChange(Boolean(optionInput?.checked));
  backdrop.classList.remove('hidden');
  backdrop.setAttribute('aria-hidden', 'false');
  cancelBtn.focus({ preventScroll: true });
}

function openDeleteConfirmDialog({ info, returnFocusEl = null, onConfirm, onCancel }) {
  const backdrop = el('confirm-dialog-backdrop');
  const titleEl = el('confirm-dialog-title');
  const descEl = el('confirm-dialog-desc');
  const warnEl = el('confirm-dialog-warning');
  const cancelBtn = el('confirm-dialog-cancel');
  const confirmBtn = el('confirm-dialog-confirm');
  if (confirmBtn) confirmBtn.className = 'danger-btn';
  resetConfirmDialogOption();
  if (!backdrop || !titleEl || !descEl || !warnEl || !cancelBtn || !confirmBtn) return;

  if (activeConfirmDialog) closeConfirmDialog({ restoreFocus: false });

  titleEl.textContent = '确认删除对话';
  descEl.textContent = `确定要删除对话「${info.title}」吗？此操作无法撤销。`;

  warnEl.replaceChildren();
  if (info.hasActiveWork) {
    const headline = document.createElement('div');
    if (info.runningTaskCount > 0) {
      headline.textContent = `该对话当前有 ${info.runningTaskCount} 个关联任务正在执行，删除时会先尝试停止这些任务，再移除会话记录。`;
    } else if (info.isReplying) {
      headline.textContent = '该对话当前有正在进行的回复或规划任务，删除时会先尝试停止相关任务，再移除会话记录。';
    } else {
      headline.textContent = '该对话当前仍有未结束的关联任务，删除时会先尝试停止这些任务，再移除会话记录。';
    }
    warnEl.append(headline);

    if (Array.isArray(info.runningTaskLabels) && info.runningTaskLabels.length > 0) {
      const list = document.createElement('div');
      list.className = 'confirm-dialog-warning-list';
      for (const label of info.runningTaskLabels.slice(0, 3)) {
        const item = document.createElement('div');
        item.className = 'confirm-dialog-warning-item';
        item.textContent = `· ${label}`;
        list.append(item);
      }
      if (info.runningTaskLabels.length > 3) {
        const extra = document.createElement('div');
        extra.className = 'confirm-dialog-warning-item';
        extra.textContent = `· 另有 ${info.runningTaskLabels.length - 3} 项正在执行`;
        list.append(extra);
      }
      warnEl.append(list);
    }
    warnEl.classList.remove('hidden');
  } else {
    warnEl.classList.add('hidden');
  }

  cancelBtn.disabled = false;
  cancelBtn.textContent = '取消';
  confirmBtn.disabled = false;
  confirmBtn.textContent = '删除对话';

  const handleCancel = () => {
    if (!activeConfirmDialog || activeConfirmDialog.busy) return;
    closeConfirmDialog({ restoreFocus: true });
    if (typeof onCancel === 'function') onCancel();
  };

  const effectiveReturnFocus = returnFocusEl
    || (document.activeElement instanceof HTMLElement ? document.activeElement : null);

  activeConfirmDialog = {
    busy: false,
    returnFocusEl: effectiveReturnFocus,
    onCancel: handleCancel,
    onConfirm,
  };

  cancelBtn.onclick = handleCancel;
  confirmBtn.onclick = () => {
    if (!activeConfirmDialog || activeConfirmDialog.busy) return;
    if (typeof onConfirm === 'function') void onConfirm();
  };
  backdrop.onclick = e => {
    if (e.target === backdrop) handleCancel();
  };

  backdrop.classList.remove('hidden');
  backdrop.setAttribute('aria-hidden', 'false');
  cancelBtn.focus({ preventScroll: true });
}

function restoreSidebarScrollTop(scrollTop) {
  const nav = el('threads');
  if (!nav || !Number.isFinite(scrollTop)) return;
  if (Math.abs(nav.scrollTop - scrollTop) <= 1) return;
  suppressSidebarScrollClose = true;
  nav.scrollTop = scrollTop;
  setTimeout(() => { suppressSidebarScrollClose = false; }, 50);
}

async function refreshAfterDeleteFailure(targetDraft, savedNavScrollTop) {
  if (!targetDraft) return;
  const runId = targetDraft.runId || targetDraft.plan?.[0]?.runId || null;
  let updatedFromDetail = null;

  if (runId) {
    updatedFromDetail = await window.desktop.getRun(runId).catch(() => null);
    if (updatedFromDetail?.runId) {
      targetDraft.runId = updatedFromDetail.runId;
      targetDraft.plan = updatedFromDetail.tasks || [];
      targetDraft.approvals = updatedFromDetail.approvals || [];
      targetDraft.questions = updatedFromDetail.questions || [];
      targetDraft.runStatus = updatedFromDetail.status || null;
      if (Array.isArray(updatedFromDetail.messages)) {
        targetDraft.messages = updatedFromDetail.messages;
      }
    }
  }

  // Sync replying flag and fallback run state for the target thread in-place
  // without reordering drafts or overwriting unsent composer text.
  const historyRecords = await window.desktop.history().catch(() => null);
  if (Array.isArray(historyRecords)) {
    const rec = historyRecords.find(r => r.id === targetDraft.id);
    if (rec) {
      if (typeof rec.isReplying === 'boolean') {
        if (rec.isReplying) {
          targetDraft.isReplying = true;
          replyingConversations.add(targetDraft.id);
          if (!replyingStartedAt.has(targetDraft.id)) replyingStartedAt.set(targetDraft.id, Date.now());
        } else {
          clearConversationReplyingState(targetDraft.id, targetDraft);
        }
      }
      if (!updatedFromDetail) {
        if (rec.runId) targetDraft.runId = rec.runId;
        if (rec.runStatus) targetDraft.runStatus = rec.runStatus;
        if (Array.isArray(rec.plan)) targetDraft.plan = rec.plan;
        if (Array.isArray(rec.approvals)) targetDraft.approvals = rec.approvals;
        if (Array.isArray(rec.questions)) targetDraft.questions = rec.questions;
        if (Array.isArray(rec.messages)) targetDraft.messages = rec.messages;
      }
    }
  }

  if (active === targetDraft.id) {
    if (updatedFromDetail?.runId) {
      activeRunDetail = updatedFromDetail;
      const replay = await window.desktop.replayEvents(updatedFromDetail.runId, eventCursor, 200).catch(() => null);
      if (replay?.events) {
        for (const evt of replay.events) ingestEvent(evt);
        if (replay.cursor > eventCursor) eventCursor = replay.cursor;
      }
      displayPlan(targetDraft, { skipAnimation: true });
      el('title').textContent = draftDisplayTitle(targetDraft);
      renderApprovals(updatedFromDetail);
      renderInspectorRunDetails(updatedFromDetail);
      renderEventLog();
    } else {
      displayPlan(targetDraft, { skipAnimation: true });
      el('title').textContent = draftDisplayTitle(targetDraft);
    }
  } else {
    const activeDraft = currentDraft();
    const activeRunId = activeDraft?.runId || activeDraft?.plan?.[0]?.runId;
    if (activeRunId) await refreshActiveRun();
  }

  renderSidebarThreads();
  persistDrafts();
  restoreSidebarScrollTop(savedNavScrollTop);
}

async function deleteConversationFromSidebar(draft, anchorBtn = null) {
  if (!draft || deletingThreadIds.has(draft.id)) return;
  closeThreadMenu({ restoreFocus: false });

  const nav = el('threads');
  const savedNavScrollTop = nav ? nav.scrollTop : 0;
  const info = window.SuperAgentSidebar
    ? window.SuperAgentSidebar.getConversationDeleteInfo(draft, { replyingIds: replyingConversations })
    : {
      title: draftDisplayTitle(draft),
      runningTaskCount: 0,
      runningTaskLabels: [],
      isReplying: isDraftReplying(draft),
      hasActiveWork: isDraftReplying(draft),
    };
  const fallbackAnchor = anchorBtn?.isConnected ? anchorBtn : (sidebarThreadNodes.get(draft.id)?._menuBtn || null);

  openDeleteConfirmDialog({
    info,
    returnFocusEl: fallbackAnchor,
    onCancel: () => {
      restoreSidebarScrollTop(savedNavScrollTop);
    },
    onConfirm: async () => {
      if (deletingThreadIds.has(draft.id)) return;
      deletingThreadIds.add(draft.id);
      const confirmNavScrollTop = nav ? nav.scrollTop : savedNavScrollTop;
      setConfirmDialogBusy(true, info.hasActiveWork ? '正在停止任务并删除…' : '正在删除…');
      try {
        const res = await window.desktop.deleteConversation(draft.id);
        if (!res || res.deleted !== true) {
          throw new Error(res?.error || '后端未确认删除成功');
        }
        closeConfirmDialog({ restoreFocus: false });
        clearSidebarError();

        if (editingThreadId === draft.id) {
          editingThreadId = null;
          renameDraftValue = '';
        }
        expandedThreads.delete(draft.id);
        expandedCompletedThreads.delete(draft.id);
        persistExpandedThreads();
        sidebarTreeUnread?.pruneConversation?.(draft.id);
        agentThreadReader?.clearReadingAnchorsFor?.({ convId: draft.id });
        if (active === draft.id || activeAgentThreadReadState.convId === draft.id) {
          cancelPendingSidebarSubthreadNav();
          if (activeAgentThreadReadState.convId === draft.id) {
            agentThreadReader?.close?.({ restoreFocus: false, restoreScroll: false });
          }
        }

        workspaceScrollTopByConv.delete(draft.id);
        workspaceScrollStateByConv.delete(draft.id);
        invalidateConversationTurnCache(draft.id);
        queueRefreshSeqByConv.delete(draft.id);
        knownMessageKeysByConv.delete(draft.id);
        hydratedConversations.delete(draft.id);
        executionExpandedByConv.delete(draft.id);
        composerSteerAnchorByConv.delete(draft.id);
        composerCaretByConv.delete(draft.id);
        lastOwnerKeyByConv.delete(draft.id);
        draftVersionByConv.delete(draft.id);
        failedEnqueueByConv.delete(draft.id);
        inFlightEnqueueSubmitVersionByConv.delete(draft.id);
        clearConversationReplyingState(draft.id, draft);
        steerConflictByConv.delete(draft.id);
        editingQueueItemByConv.delete(draft.id);
        if (inspectedRunOverride?.conversationId === draft.id) {
          inspectedRunOverride = null;
        }
        const oldRunId = draft.runId || draft.plan?.[0]?.runId || null;
        if (oldRunId) {
          pendingRunSyncIds.delete(oldRunId);
          resolvedApprovalsByRun.delete(oldRunId);
          const prefix = `${oldRunId}::`;
          for (const k of [...liveTaskPauseStateByRunTask.keys()]) {
            if (k.startsWith(prefix)) liveTaskPauseStateByRunTask.delete(k);
          }
          for (const k of [...liveTaskQuotaWaitByRunTask.keys()]) {
            if (k.startsWith(prefix)) liveTaskQuotaWaitByRunTask.delete(k);
          }
        }
        liveQuotaWaitByConv.delete(draft.id);

        for (const item of drafts) {
          if (item.parentConversationId === draft.id) {
            item.parentConversationId = null;
            item.forkFromMessageId = null;
            if (item.forkedFrom?.conversationId === draft.id) item.forkedFrom = null;
          }
        }
        drafts = drafts.filter(d => d.id !== draft.id);
        if (canvasFocusConvId === draft.id) {
          canvasFocusConvId = active !== draft.id ? active : (drafts[0]?.id || null);
        }
        if (active === draft.id) {
          if (drafts.length) openDraft(drafts[0]);
          else newDraft();
        } else {
          persistDrafts();
          displayDrafts({ skipAnimation: true });
        }
      } catch (err) {
        const reason = cleanIpcError(err, '后端删除失败');
        closeConfirmDialog({ restoreFocus: false });
        showSidebarError(`删除「${info.title}」失败：${reason}`);
        await refreshAfterDeleteFailure(draft, confirmNavScrollTop);
        const retryFocusEl = sidebarThreadNodes.get(draft.id)?._menuBtn || fallbackAnchor;
        if (retryFocusEl?.isConnected) {
          retryFocusEl.focus({ preventScroll: true });
        }
        restoreSidebarScrollTop(confirmNavScrollTop);
      } finally {
        deletingThreadIds.delete(draft.id);
      }
    },
  });
}

function startThreadRename(draft) {
  if (!draft) return;
  closeThreadMenu({ restoreFocus: false });
  editingThreadId = draft.id;
  renameDraftValue = draftDisplayTitle(draft);
  renderSidebarThreads();
  const entry = sidebarThreadNodes.get(draft.id);
  if (entry?._renameInput) {
    entry._renameInput.focus({ preventScroll: true });
    entry._renameInput.select();
  }
}

function closePluginResultDialog({ restoreFocus = true } = {}) {
  const backdrop = el('plugin-result-backdrop');
  const state = activePluginResultDialog;
  activePluginResultDialog = null;
  const focusWasInside = isFocusInsideOrBody(backdrop);
  if (backdrop) {
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }
  el('plugin-result-body')?.replaceChildren();
  if (restoreFocus && focusWasInside) {
    restoreModalFocusSafely(state?.returnFocusEl);
  }
}

function openPluginResultDialog({ title, meta, markdown, targetDraft = null, returnFocusEl = null }) {
  const backdrop = el('plugin-result-backdrop');
  const titleEl = el('plugin-result-title');
  const metaEl = el('plugin-result-meta');
  const bodyEl = el('plugin-result-body');
  const openBtn = el('plugin-result-open-thread');
  const copyBtn = el('plugin-result-copy');
  const closeBtn = el('plugin-result-close');
  const topCloseBtn = el('plugin-result-close-top');
  if (!backdrop || !titleEl || !metaEl || !bodyEl) return;

  if (activePluginResultDialog) closePluginResultDialog({ restoreFocus: false });

  titleEl.textContent = title || '插件执行结果';
  metaEl.textContent = meta || '';
  bodyEl.replaceChildren();
  if (typeof window.renderSafeMarkdown === 'function') {
    bodyEl.append(window.renderSafeMarkdown(markdown || ''));
  } else {
    bodyEl.textContent = markdown || '';
  }

  activePluginResultDialog = {
    markdown: markdown || '',
    targetDraft,
    returnFocusEl: returnFocusEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null),
  };

  if (openBtn) {
    openBtn.classList.toggle('hidden', !targetDraft);
    openBtn.onclick = () => {
      const target = activePluginResultDialog?.targetDraft;
      closePluginResultDialog({ restoreFocus: false });
      if (target) {
        switchView('workspace');
        openDraft(target);
      }
    };
  }
  if (copyBtn) {
    copyBtn.onclick = () => copyToClipboard(activePluginResultDialog?.markdown || '', copyBtn);
  }
  const onDismiss = () => closePluginResultDialog({ restoreFocus: true });
  if (closeBtn) closeBtn.onclick = onDismiss;
  if (topCloseBtn) topCloseBtn.onclick = onDismiss;
  backdrop.onclick = e => {
    if (e.target === backdrop) onDismiss();
  };

  backdrop.classList.remove('hidden');
  backdrop.setAttribute('aria-hidden', 'false');
  closeBtn?.focus({ preventScroll: true });
}

async function runPluginCommand({
  pluginId,
  commandId,
  entryPoint = 'slash',
  conversationId = null,
  args = '',
  sourceTriggerEl = null,
}) {
  const targetId = conversationId || active || null;
  clearSidebarError();
  showSaveStatus('正在运行插件…', { persist: true });
  try {
    const res = await window.desktop.executePluginCommand({
      pluginId,
      commandId,
      entryPoint,
      conversationId: targetId,
      args,
    });
    const targetDraft = drafts.find(d => d.id === (res.conversationId || targetId)) || null;
    if (res.message && targetDraft) {
      targetDraft.messages = Array.isArray(targetDraft.messages) ? targetDraft.messages : [];
      if (!targetDraft.messages.some(m => m.id === res.message.id)) {
        targetDraft.messages.push(res.message);
      }
      if (!targetDraft.created && res.message.created) targetDraft.created = res.message.created;
      if (!Number.isFinite(targetDraft.orderTs)) targetDraft.orderTs = Date.now();
    } else if (res.message && !targetDraft) {
      const records = await window.desktop.history().catch(() => null);
      if (Array.isArray(records)) applyHistoryRecords(records);
    }

    persistDrafts();
    showSaveStatus(`✓ ${res.pluginName} 已完成`, { duration: 1600 });

    if (res.conversationId && res.conversationId === active && targetDraft) {
      delete targetDraft.error;
      displayDrafts({ scrollToBottom: true });
    } else {
      renderSidebarThreads();
      const targetTitle = targetDraft ? draftDisplayTitle(targetDraft) : (res.conversationId || '未命名会话');
      openPluginResultDialog({
        title: res.title || `${res.pluginName} · ${res.commandTitle}`,
        meta: `插件：${res.pluginName} v${res.pluginVersion || '1.0.0'} · 目标会话：${targetTitle} · 耗时 ${res.durationMs ?? 0}ms`,
        markdown: res.markdown || '',
        targetDraft,
        returnFocusEl: sourceTriggerEl,
      });
    }
    return res;
  } catch (err) {
    const reason = cleanIpcError(err, '插件执行失败');
    showSaveStatus('');
    if (entryPoint === 'thread_menu') {
      showSidebarError(`插件执行失败：${reason}`);
    } else {
      const cur = currentDraft();
      if (cur) {
        cur.error = `插件执行失败：${reason}`;
        displayDrafts({ skipAnimation: true });
      } else {
        showSidebarError(`插件执行失败：${reason}`);
      }
    }
    void refreshPlugins();
    return null;
  }
}

function getThreadMenuPluginCommands() {
  return (enabledPluginCommands || []).filter(cmd => cmd?.entryPoints?.includes('thread_menu'));
}

function getThreadMenuCommandsSignature(cmds) {
  return cmds.map(c => `${c.pluginId}:${c.commandId}:${c.title}`).join('|');
}

function renderThreadMenu(draft, anchorBtn, { focusFirst = false } = {}) {
  const menu = el('thread-action-menu');
  if (!menu || !draft || !anchorBtn) return;

  const focusedEl = document.activeElement;
  const hadFocusInMenu = menu.contains(focusedEl);
  const focusedPluginId = focusedEl?.dataset?.pluginId || null;
  const focusedCmdId = focusedEl?.dataset?.commandId || null;
  const focusedRole = focusedEl?.dataset?.menuAction || null;

  const renameItem = document.createElement('button');
  renameItem.type = 'button';
  renameItem.className = 'thread-menu-item';
  renameItem.dataset.menuAction = 'rename';
  renameItem.setAttribute('role', 'menuitem');
  const renameLabel = document.createElement('span');
  renameLabel.textContent = '重命名对话';
  renameItem.append(createSidebarSvg('rename'), renameLabel);
  renameItem.onclick = e => {
    e.stopPropagation();
    startThreadRename(draft);
  };

  const canvasItem = document.createElement('button');
  canvasItem.type = 'button';
  canvasItem.className = 'thread-menu-item';
  canvasItem.dataset.menuAction = 'canvas';
  canvasItem.setAttribute('role', 'menuitem');
  const svgNs = 'http://www.w3.org/2000/svg';
  const branchSvg = document.createElementNS(svgNs, 'svg');
  branchSvg.setAttribute('class', 'ico');
  branchSvg.setAttribute('viewBox', '0 0 16 16');
  branchSvg.setAttribute('aria-hidden', 'true');
  for (const [cx, cy] of [['3.5', '8'], ['12.5', '4.2'], ['12.5', '11.8']]) {
    const circle = document.createElementNS(svgNs, 'circle');
    circle.setAttribute('cx', cx);
    circle.setAttribute('cy', cy);
    circle.setAttribute('r', '1.6');
    branchSvg.append(circle);
  }
  const branchPath = document.createElementNS(svgNs, 'path');
  branchPath.setAttribute('d', 'M5.1 8H8a2 2 0 0 0 2-2V4.2h.9M5.1 8H8a2 2 0 0 1 2 2v1.8h.9');
  branchSvg.append(branchPath);
  const canvasLabel = document.createElement('span');
  canvasLabel.textContent = '查看分支图谱';
  canvasItem.append(branchSvg, canvasLabel);
  canvasItem.onclick = e => {
    e.stopPropagation();
    closeThreadMenu({ restoreFocus: false });
    canvasFocusConvId = draft.id;
    switchView('canvas');
  };

  const pluginCommands = getThreadMenuPluginCommands();
  const menuNodes = [renameItem, canvasItem];
  const focusableItems = [renameItem, canvasItem];

  if (pluginCommands.length > 0) {
    const sep = document.createElement('div');
    sep.className = 'thread-menu-sep';
    sep.setAttribute('role', 'separator');
    menuNodes.push(sep);

    for (const cmd of pluginCommands) {
      const pBtn = document.createElement('button');
      pBtn.type = 'button';
      pBtn.className = 'thread-menu-item thread-menu-plugin-item';
      pBtn.setAttribute('role', 'menuitem');
      pBtn.dataset.pluginId = cmd.pluginId;
      pBtn.dataset.commandId = cmd.commandId;
      const pLabel = document.createElement('span');
      pLabel.textContent = cmd.title;
      pBtn.append(createSidebarSvg('plugin'), pLabel);
      pBtn.title = `插件「${cmd.pluginName}」：${cmd.description || cmd.title}`;
      pBtn.onclick = e => {
        e.stopPropagation();
        closeThreadMenu({ restoreFocus: false });
        void runPluginCommand({
          pluginId: cmd.pluginId,
          commandId: cmd.commandId,
          entryPoint: 'thread_menu',
          conversationId: draft.id,
          args: '',
          sourceTriggerEl: anchorBtn,
        });
      };
      menuNodes.push(pBtn);
      focusableItems.push(pBtn);
    }
  }

  const delItem = document.createElement('button');
  delItem.type = 'button';
  delItem.className = 'thread-menu-item danger';
  delItem.dataset.menuAction = 'delete';
  delItem.setAttribute('role', 'menuitem');
  const delLabel = document.createElement('span');
  delLabel.textContent = '删除对话';
  delItem.append(createSidebarSvg('trash'), delLabel);
  delItem.onclick = e => {
    e.stopPropagation();
    void deleteConversationFromSidebar(draft, anchorBtn);
  };
  menuNodes.push(delItem);
  focusableItems.push(delItem);

  menu.replaceChildren(...menuNodes);
  menu.dataset.threadId = draft.id;
  menu.dataset.pluginRevision = String(lastPluginSnapshotRevision);
  menu.dataset.pluginCommandsSig = getThreadMenuCommandsSignature(pluginCommands);
  menu.classList.remove('hidden');

  const rect = anchorBtn.getBoundingClientRect();
  const menuWidth = Math.max(menu.offsetWidth || 0, 152);
  const menuHeight = Math.max(menu.offsetHeight || 0, 76);
  const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
  const top = rect.bottom + menuHeight + 8 <= window.innerHeight
    ? rect.bottom + 4
    : Math.max(8, rect.top - menuHeight - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  menu.onkeydown = e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeThreadMenu({ restoreFocus: true });
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const idx = focusableItems.indexOf(document.activeElement);
      const nextIdx = e.key === 'ArrowDown'
        ? (idx + 1) % focusableItems.length
        : (idx - 1 + focusableItems.length) % focusableItems.length;
      focusableItems[nextIdx].focus();
    }
  };

  if (focusFirst) {
    renameItem.focus({ preventScroll: true });
  } else if (hadFocusInMenu) {
    const match = focusableItems.find(item => (
      (focusedPluginId && item.dataset.pluginId === focusedPluginId && item.dataset.commandId === focusedCmdId)
      || (focusedRole && item.dataset.menuAction === focusedRole)
    ));
    (match || renameItem).focus({ preventScroll: true });
  }
}

function refreshOpenThreadMenu() {
  if (!openMenuThreadId) return;
  const menu = el('thread-action-menu');
  const draft = drafts.find(d => d.id === openMenuThreadId);
  if (!menu || menu.classList.contains('hidden') || !draft || !openMenuAnchorBtn?.isConnected) {
    closeThreadMenu({ restoreFocus: false });
    return;
  }
  const nextSig = getThreadMenuCommandsSignature(getThreadMenuPluginCommands());
  if (menu.dataset.pluginCommandsSig === nextSig) {
    menu.dataset.pluginRevision = String(lastPluginSnapshotRevision);
    return;
  }
  renderThreadMenu(draft, openMenuAnchorBtn, { focusFirst: false });
}

function openThreadMenu(draft, anchorBtn) {
  const menu = el('thread-action-menu');
  if (!menu || !draft || !anchorBtn) return;
  if (openMenuThreadId === draft.id && !menu.classList.contains('hidden')) {
    closeThreadMenu({ restoreFocus: false });
    return;
  }
  closeThreadMenu({ restoreFocus: false });
  openMenuThreadId = draft.id;
  openMenuAnchorBtn = anchorBtn;

  const entry = sidebarThreadNodes.get(draft.id);
  entry?._row?.classList.add('menu-open');
  anchorBtn.setAttribute('aria-expanded', 'true');

  renderThreadMenu(draft, anchorBtn, { focusFirst: true });
}

function closeProjectActionMenu({ restoreFocus = false } = {}) {
  const menu = el('project-action-menu');
  const prevRoot = openProjectMenuRoot;
  const prevAnchor = openProjectMenuAnchorBtn;
  openProjectMenuRoot = null;
  openProjectMenuAnchorBtn = null;
  if (prevRoot) {
    const folderEl = sidebarProjectNodes.get(prevRoot);
    folderEl?._row?.classList.remove('menu-open');
    folderEl?._menuBtn?.setAttribute('aria-expanded', 'false');
  }
  if (menu) {
    menu.classList.add('hidden');
    delete menu.dataset.projectRoot;
    menu.replaceChildren();
  }
  if (restoreFocus && prevAnchor?.isConnected) {
    prevAnchor.focus({ preventScroll: true });
  }
}

function collectSidebarProjectList() {
  const seen = new Set();
  const list = [];
  const push = raw => {
    const clean = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    list.push(clean);
  };
  for (const p of appSettings.recentProjects || []) push(p);
  if (projectInfo?.rootPath) push(projectInfo.rootPath);
  for (const d of drafts) {
    if (d?.projectRoot) push(d.projectRoot);
  }
  return list;
}

async function startNewThreadInProject(projectRoot) {
  const targetRoot = typeof projectRoot === 'string' && projectRoot.trim()
    ? projectRoot.trim()
    : (projectInfo?.rootPath || null);
  if (targetRoot) {
    filteredCollapsedProjects.delete(targetRoot);
    if (!isSidebarFilterActive()) {
      collapsedProjects.delete(targetRoot);
      persistCollapsedProjects();
    }
  }
  if (targetRoot && targetRoot !== projectInfo?.rootPath) {
    try {
      const info = await window.desktop.selectRecentProject(targetRoot, { bindConversation: false });
      await applyProjectSwitchResult(info, { bindToCurrentDraft: false });
    } catch {}
  }
  newDraft({ forceFresh: true, projectRoot: targetRoot });
}

function closeEditProjectModal({ restoreFocus = true } = {}) {
  const backdrop = el('project-edit-backdrop');
  const prev = activeEditProjectModal;
  activeEditProjectModal = null;
  const focusWasInside = isFocusInsideOrBody(backdrop);
  if (backdrop) {
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }
  el('proj-edit-error')?.classList.add('hidden');
  if (restoreFocus && focusWasInside) {
    restoreModalFocusSafely(prev?.returnFocusEl);
  }
}

async function openEditProjectModal(projectGroup, returnFocusEl = null) {
  const backdrop = el('project-edit-backdrop');
  if (!backdrop || !projectGroup?.projectRoot) return;
  activeEditProjectModal = {
    oldPath: projectGroup.projectRoot,
    newPath: projectGroup.projectRoot,
    group: projectGroup,
    returnFocusEl: returnFocusEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null),
  };
  if (el('proj-edit-name')) el('proj-edit-name').value = projectGroup.customName || '';
  if (el('proj-edit-path')) el('proj-edit-path').value = projectGroup.projectRoot;
  el('proj-edit-error')?.classList.add('hidden');

  const trashBtn = el('proj-edit-trash-btn');
  if (trashBtn) {
    trashBtn.disabled = false;
    trashBtn.title = '将该本地文件夹移到系统废纸篓';
    if (typeof window.desktop.canTrashProject === 'function') {
      try {
        const res = await window.desktop.canTrashProject(projectGroup.projectRoot);
        if (activeEditProjectModal?.oldPath === projectGroup.projectRoot && !res?.canTrash) {
          trashBtn.disabled = true;
          trashBtn.title = res?.reason || '受保护目录不允许移到废纸篓';
        }
      } catch {}
    }
  }

  if (!activeEditProjectModal || activeEditProjectModal.oldPath !== projectGroup.projectRoot) return;
  backdrop.classList.remove('hidden');
  backdrop.setAttribute('aria-hidden', 'false');
  el('proj-edit-name')?.focus({ preventScroll: true });
}

el('project-edit-close')?.addEventListener('click', () => closeEditProjectModal({ restoreFocus: true }));
el('proj-edit-cancel')?.addEventListener('click', () => closeEditProjectModal({ restoreFocus: true }));
el('project-edit-backdrop')?.addEventListener('click', e => {
  if (e.target === el('project-edit-backdrop')) closeEditProjectModal({ restoreFocus: true });
});
el('proj-edit-pick-dir')?.addEventListener('click', async () => {
  if (!activeEditProjectModal || typeof window.desktop.pickProjectParentDir !== 'function') return;
  const currentPath = el('proj-edit-path')?.value || activeEditProjectModal.oldPath;
  const res = await window.desktop.pickProjectParentDir(currentPath);
  if (!res?.canceled && res?.dirPath) {
    activeEditProjectModal.newPath = res.dirPath;
    if (el('proj-edit-path')) el('proj-edit-path').value = res.dirPath;
  }
});
el('proj-edit-open-finder')?.addEventListener('click', async () => {
  const dir = el('proj-edit-path')?.value || activeEditProjectModal?.oldPath;
  if (dir && typeof window.desktop.openProjectInFinder === 'function') {
    try { await window.desktop.openProjectInFinder(dir); } catch (err) {
      showSaveStatus(err?.message || '打开文件夹失败', { isError: true, duration: 2200 });
    }
  }
});
el('proj-edit-remove-btn')?.addEventListener('click', () => {
  const grp = activeEditProjectModal?.group;
  if (!grp) return;
  void confirmRemoveProject(grp, {
    moveToTrash: false,
    returnFocusEl: el('proj-edit-remove-btn'),
    onRemoved: () => closeEditProjectModal({ restoreFocus: false }),
  });
});
el('proj-edit-trash-btn')?.addEventListener('click', () => {
  const grp = activeEditProjectModal?.group;
  if (!grp) return;
  void confirmRemoveProject(grp, {
    moveToTrash: true,
    returnFocusEl: el('proj-edit-trash-btn'),
    onRemoved: () => closeEditProjectModal({ restoreFocus: false }),
  });
});
el('project-edit-form')?.addEventListener('submit', async e => {
  e.preventDefault();
  if (!activeEditProjectModal) return;
  const errEl = el('proj-edit-error');
  const submitBtn = el('proj-edit-submit');
  errEl?.classList.add('hidden');
  if (submitBtn) submitBtn.disabled = true;
  try {
    const oldPath = activeEditProjectModal.oldPath;
    const newPath = (el('proj-edit-path')?.value || oldPath).trim();
    const displayName = el('proj-edit-name')?.value ?? '';
    const res = await window.desktop.updateProject({
      oldPath,
      newPath,
      displayName,
    });
    appSettings = {
      ...appSettings,
      recentProjects: res.recentProjects,
      lastProjectRoot: res.lastProjectRoot,
      projectMeta: res.projectMeta || {},
    };
    if (res.projectRoot && res.projectRoot !== oldPath) {
      for (const d of drafts) {
        if (d.projectRoot === oldPath) d.projectRoot = res.projectRoot;
      }
      if (collapsedProjects.has(oldPath)) {
        collapsedProjects.delete(oldPath);
        collapsedProjects.add(res.projectRoot);
        persistCollapsedProjects();
      }
      if (filteredCollapsedProjects.has(oldPath)) {
        filteredCollapsedProjects.delete(oldPath);
        filteredCollapsedProjects.add(res.projectRoot);
      }
      persistDrafts();
    }
    closeEditProjectModal({ restoreFocus: false });
    await applyProjectSwitchResult(res.repo, { bindToCurrentDraft: false });
    showSaveStatus('✓ 已保存项目设置', { duration: 1800 });
  } catch (err) {
    if (errEl) {
      errEl.textContent = cleanIpcError(err, '保存项目设置失败');
      errEl.classList.remove('hidden');
    }
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

async function confirmRemoveProject(projectGroup, { moveToTrash = false, returnFocusEl = null, onRemoved = null } = {}) {
  if (!projectGroup?.projectRoot) return;
  const threadCount = drafts.filter(d => d?.projectRoot === projectGroup.projectRoot && !(window.SuperAgentSidebar?.isBlankUnsentDraft(d) && d.id !== active)).length;

  if (moveToTrash && typeof window.desktop.canTrashProject === 'function') {
    try {
      const check = await window.desktop.canTrashProject(projectGroup.projectRoot);
      if (!check?.canTrash) {
        showSaveStatus(check?.reason || '受保护目录不允许移到废纸篓', { isError: true, duration: 3000 });
        return;
      }
    } catch {}
  }

  const warningLines = [];
  if (moveToTrash) {
    warningLines.push(`本地目录路径：${projectGroup.projectRoot}`);
    warningLines.push('该目录将被移到系统废纸篓（可在系统废纸篓中恢复）。');
  } else {
    warningLines.push('仅从 Orca 左侧列表中移除，不会删除电脑硬盘上的文件夹和代码。');
  }
  if (threadCount > 0) {
    warningLines.push(`将同时清理 Orca 中属于该项目的 ${threadCount} 条历史对话；如有运行中任务会先停止。`);
  }

  openConfirmActionDialog({
    title: moveToTrash ? '确认将项目移到废纸篓' : '确认从左侧移除项目',
    desc: moveToTrash
      ? `确定要删除项目「${projectGroup.name}」并将其本地目录移到系统废纸篓吗？`
      : `确定要将项目「${projectGroup.name}」从左侧列表移除吗？`,
    warningLines,
    confirmLabel: moveToTrash ? '移到废纸篓' : '移除项目',
    busyLabel: moveToTrash ? '正在移到废纸篓…' : '正在移除…',
    returnFocusEl: returnFocusEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null),
    onConfirm: async () => {
      setConfirmDialogBusy(true, moveToTrash ? '正在移到废纸篓…' : '正在移除…');
      try {
        const res = await window.desktop.removeProject({
          dirPath: projectGroup.projectRoot,
          deleteConversations: true,
          moveToTrash,
        });
        const deletedIds = new Set(res?.deletedConversationIds || []);
        for (let i = drafts.length - 1; i >= 0; i--) {
          if (deletedIds.has(drafts[i].id) || drafts[i].projectRoot === projectGroup.projectRoot) {
            clearConversationReplyingState(drafts[i].id, drafts[i]);
            drafts.splice(i, 1);
          }
        }
        collapsedProjects.delete(projectGroup.projectRoot);
        filteredCollapsedProjects.delete(projectGroup.projectRoot);
        persistCollapsedProjects();

        appSettings = {
          ...appSettings,
          recentProjects: res.recentProjects || [],
          lastProjectRoot: res.lastProjectRoot || '',
          projectMeta: res.projectMeta || {},
        };

        closeConfirmDialog({ restoreFocus: false });
        if (typeof onRemoved === 'function') onRemoved();
        renderProjectInfo(res.activeRepo || null);
        renderRecentProjects();
        await refreshProjectChanges();
        await refreshPlugins({ rescan: true });
        await refreshSkills();

        if (!drafts.some(d => d.id === active)) {
          const nextProj = res.activeRepo?.rootPath || appSettings.recentProjects?.[0] || null;
          const fallbackDraft = (nextProj && drafts.find(d => d.projectRoot === nextProj)) || drafts[0];
          if (fallbackDraft) openDraft(fallbackDraft);
          else newDraft({ forceFresh: true, projectRoot: nextProj });
        } else {
          persistDrafts();
          displayDrafts({ skipAnimation: true });
        }

        showSaveStatus(
          moveToTrash ? `✓ 已将 ${projectGroup.name} 移到废纸篓` : `✓ 已从左侧移除 ${projectGroup.name}`,
          { duration: 2200 },
        );
      } catch (err) {
        closeConfirmDialog({ restoreFocus: true });
        showSaveStatus(cleanIpcError(err, moveToTrash ? '移到废纸篓失败' : '移除项目失败'), {
          isError: true,
          duration: 3000,
        });
      }
    },
  });
}

function openProjectActionMenu(projectGroup, anchorBtn) {
  const menu = el('project-action-menu');
  if (!menu || !projectGroup?.projectRoot || !anchorBtn) return;
  if (openMenuThreadId) closeThreadMenu({ restoreFocus: false });
  if (openProjectMenuRoot === projectGroup.projectRoot && !menu.classList.contains('hidden')) {
    closeProjectActionMenu({ restoreFocus: true });
    return;
  }
  closeProjectActionMenu({ restoreFocus: false });

  openProjectMenuRoot = projectGroup.projectRoot;
  openProjectMenuAnchorBtn = anchorBtn;
  const folderNode = sidebarProjectNodes.get(projectGroup.projectRoot);
  folderNode?._row?.classList.add('menu-open');
  anchorBtn.setAttribute('aria-expanded', 'true');
  menu.dataset.projectRoot = projectGroup.projectRoot;

  const actions = [
    {
      label: '在此项目新建对话',
      onClick: () => {
        closeProjectActionMenu({ restoreFocus: false });
        void startNewThreadInProject(projectGroup.projectRoot);
      },
    },
    {
      label: '编辑项目…',
      onClick: () => {
        closeProjectActionMenu({ restoreFocus: false });
        void openEditProjectModal(projectGroup, anchorBtn);
      },
    },
    ...(projectGroup.projectRoot !== projectInfo?.rootPath
      ? [{
          label: '设为当前工作区',
          onClick: async () => {
            closeProjectActionMenu({ restoreFocus: false });
            try {
              const info = await window.desktop.selectRecentProject(projectGroup.projectRoot, { bindConversation: false });
              await applyProjectSwitchResult(info, { bindToCurrentDraft: false });
            } catch (err) {
              showSaveStatus(err?.message || '切换工作区失败', { isError: true, duration: 2400 });
            }
          },
        }]
      : []),
    {
      label: '在访达中打开',
      onClick: async () => {
        closeProjectActionMenu({ restoreFocus: true });
        try {
          if (typeof window.desktop.openProjectInFinder === 'function') {
            await window.desktop.openProjectInFinder(projectGroup.projectRoot);
          }
        } catch (err) {
          showSaveStatus(err?.message || '打开目录失败', { isError: true, duration: 2200 });
        }
      },
    },
    {
      label: '复制目录路径',
      onClick: () => {
        closeProjectActionMenu({ restoreFocus: true });
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(projectGroup.projectRoot).then(() => {
            showSaveStatus(`已复制：${projectGroup.name}`, { duration: 1500 });
          }).catch(() => {});
        }
      },
    },
    { divider: true },
    {
      label: '从左侧移除项目…',
      onClick: () => {
        closeProjectActionMenu({ restoreFocus: false });
        void confirmRemoveProject(projectGroup, { moveToTrash: false });
      },
    },
    {
      label: '移到废纸篓…',
      danger: true,
      onClick: () => {
        closeProjectActionMenu({ restoreFocus: false });
        void confirmRemoveProject(projectGroup, { moveToTrash: true });
      },
    },
  ];

  menu.replaceChildren(...actions.map(act => {
    if (act.divider) {
      const sep = document.createElement('div');
      sep.className = 'thread-menu-sep';
      sep.setAttribute('role', 'separator');
      return sep;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `thread-menu-item${act.danger ? ' danger' : ''}`;
    btn.setAttribute('role', 'menuitem');
    btn.textContent = act.label;
    btn.onclick = () => void act.onClick();
    return btn;
  }));

  menu.classList.remove('hidden');
  const rect = anchorBtn.getBoundingClientRect();
  const menuW = 180;
  const menuH = menu.offsetHeight || 220;
  const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.left));
  const top = rect.bottom + menuH + 8 <= window.innerHeight ? rect.bottom + 4 : Math.max(8, rect.top - menuH - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  const focusableProjectItems = [...menu.querySelectorAll('.thread-menu-item')];
  menu.onkeydown = e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeProjectActionMenu({ restoreFocus: true });
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && focusableProjectItems.length > 0) {
      e.preventDefault();
      const idx = focusableProjectItems.indexOf(document.activeElement);
      const nextIdx = e.key === 'ArrowDown'
        ? (idx + 1) % focusableProjectItems.length
        : (idx - 1 + focusableProjectItems.length) % focusableProjectItems.length;
      focusableProjectItems[nextIdx].focus({ preventScroll: true });
    }
  };
  focusableProjectItems[0]?.focus({ preventScroll: true });
}

document.addEventListener('pointerdown', e => {
  if (openProjectMenuRoot) {
    const pMenu = el('project-action-menu');
    if (pMenu && !pMenu.contains(e.target) && !(openProjectMenuAnchorBtn && openProjectMenuAnchorBtn.contains(e.target))) {
      closeProjectActionMenu({ restoreFocus: false });
    }
  }
  if (!openMenuThreadId) return;
  const menu = el('thread-action-menu');
  if (menu && menu.contains(e.target)) return;
  if (openMenuAnchorBtn && openMenuAnchorBtn.contains(e.target)) return;
  closeThreadMenu({ restoreFocus: false });
});

el('threads').addEventListener('scroll', () => {
  if (suppressSidebarScrollClose) {
    suppressSidebarScrollClose = false;
    return;
  }
  if (openMenuThreadId) closeThreadMenu({ restoreFocus: false });
  if (openProjectMenuRoot) closeProjectActionMenu({ restoreFocus: false });
}, { passive: true });

function createSidebarProjectFolder(folderDef) {
  const section = document.createElement('section');
  section.className = 'project-folder';
  section.dataset.projectRoot = folderDef.projectRoot;

  const row = document.createElement('div');
  row.className = 'project-folder-row';

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'project-folder-toggle';
  toggleBtn.setAttribute('aria-expanded', 'true');

  const chev = document.createElement('span');
  chev.className = 'project-folder-chevron';
  chev.setAttribute('aria-hidden', 'true');
  const chevSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chevSvg.setAttribute('class', 'ico');
  chevSvg.setAttribute('viewBox', '0 0 16 16');
  const chevPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  chevPath.setAttribute('d', 'm4.5 6.2 3.5 3.6 3.5-3.6');
  chevSvg.append(chevPath);
  chev.append(chevSvg);

  const iconWrap = document.createElement('span');
  iconWrap.className = 'project-folder-icon';
  iconWrap.setAttribute('aria-hidden', 'true');
  const folderSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  folderSvg.setAttribute('class', 'ico');
  folderSvg.setAttribute('viewBox', '0 0 16 16');
  const folderPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  folderPath.setAttribute('d', 'M2 5a1.5 1.5 0 0 1 1.5-1.5h2.7l1.5 1.6h4.8A1.5 1.5 0 0 1 14 6.6v4.9A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5z');
  folderSvg.append(folderPath);
  iconWrap.append(folderSvg);

  const nameEl = document.createElement('span');
  nameEl.className = 'project-folder-name';

  const dotEl = document.createElement('span');
  dotEl.className = 'project-folder-dot hidden';
  dotEl.setAttribute('aria-hidden', 'true');

  const countEl = document.createElement('span');
  countEl.className = 'project-folder-count hidden';

  toggleBtn.append(chev, iconWrap, nameEl, dotEl, countEl);
  toggleBtn.onclick = () => {
    const f = section._folderRef || folderDef;
    if (isSidebarFilterActive()) {
      if (filteredCollapsedProjects.has(f.projectRoot)) filteredCollapsedProjects.delete(f.projectRoot);
      else filteredCollapsedProjects.add(f.projectRoot);
      renderSidebarThreads();
      return;
    }
    if (collapsedProjects.has(f.projectRoot)) collapsedProjects.delete(f.projectRoot);
    else collapsedProjects.add(f.projectRoot);
    persistCollapsedProjects();
    renderSidebarThreads();
  };

  const actions = document.createElement('span');
  actions.className = 'project-folder-actions';

  const newBtn = document.createElement('button');
  newBtn.type = 'button';
  newBtn.className = 'project-folder-action-btn project-folder-new-btn';
  newBtn.title = '在此项目新建对话';
  newBtn.setAttribute('aria-label', '在此项目新建对话');
  const penSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  penSvg.setAttribute('class', 'ico');
  penSvg.setAttribute('viewBox', '0 0 16 16');
  const penPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  penPath.setAttribute('d', 'M12.2 2.4 13.6 3.8 6.4 11H5V9.6zM3.5 4.2h3.4M12 8.2v3.3a1.5 1.5 0 0 1-1.5 1.5h-6A1.5 1.5 0 0 1 3 11.5v-6');
  penSvg.append(penPath);
  newBtn.append(penSvg);
  newBtn.onclick = e => {
    e.stopPropagation();
    const f = section._folderRef || folderDef;
    void startNewThreadInProject(f.projectRoot);
  };

  const menuBtn = document.createElement('button');
  menuBtn.type = 'button';
  menuBtn.className = 'project-folder-action-btn project-folder-menu-btn';
  menuBtn.title = '项目操作';
  menuBtn.setAttribute('aria-label', '项目操作菜单');
  menuBtn.setAttribute('aria-haspopup', 'menu');
  menuBtn.setAttribute('aria-expanded', 'false');
  menuBtn.append(createSidebarSvg('more'));
  menuBtn.onclick = e => {
    e.stopPropagation();
    const f = section._folderRef || folderDef;
    openProjectActionMenu(f, menuBtn);
  };

  actions.append(newBtn, menuBtn);
  row.append(toggleBtn, actions);

  const list = document.createElement('div');
  list.className = 'project-folder-list';
  list.setAttribute('role', 'list');

  const emptyRow = document.createElement('button');
  emptyRow.type = 'button';
  emptyRow.className = 'project-empty-row hidden';
  emptyRow.textContent = '暂无对话 · 点击新建';
  emptyRow.onclick = () => {
    const f = section._folderRef || folderDef;
    void startNewThreadInProject(f.projectRoot);
  };

  section.append(row, list, emptyRow);
  section._folderRef = folderDef;
  section._row = row;
  section._toggleBtn = toggleBtn;
  section._nameEl = nameEl;
  section._dotEl = dotEl;
  section._countEl = countEl;
  section._newBtn = newBtn;
  section._menuBtn = menuBtn;
  section._list = list;
  section._emptyRow = emptyRow;
  return section;
}

function buildSubtaskButton(draft, task, taskNodesMap) {
  let btn = taskNodesMap.get(task.taskId);
  if (!btn) {
    btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'subthread-item';
    btn.dataset.taskId = task.taskId;
    btn.setAttribute('aria-current', 'false');

    const sDot = document.createElement('span');
    sDot.className = 'roster-dot';
    sDot.setAttribute('aria-hidden', 'true');
    const sMain = document.createElement('span');
    sMain.className = 'subthread-main';
    const sAction = document.createElement('span');
    sAction.className = 'subthread-action';
    const sRole = document.createElement('span');
    sRole.className = 'subthread-role';
    sMain.append(sAction, sRole);

    const sMeta = document.createElement('span');
    sMeta.className = 'subthread-meta';
    const sUnread = document.createElement('span');
    sUnread.className = 'subthread-unread-pill hidden';

    btn.append(sDot, sMain, sMeta, sUnread);
    btn._dot = sDot;
    btn._action = sAction;
    btn._role = sRole;
    btn._meta = sMeta;
    btn._unread = sUnread;
    btn.onclick = e => {
      e.stopPropagation();
      const targetDraft = btn._draftRef || draft;
      const targetTask = btn._taskRef || task;
      void openSubtaskFromSidebarTree(targetDraft, targetTask, btn);
    };
    taskNodesMap.set(task.taskId, btn);
  }

  btn._draftRef = draft;
  btn._taskRef = task;

  const taskRunId = task.runId || draft.runId || '';
  const unreadInfo = sidebarTreeUnread
    ? sidebarTreeUnread.getTaskUnread(draft.id, taskRunId, task.taskId)
    : { count: 0, hasQuestion: false, hasApproval: false, hasImportantState: false, lastReason: null };
  const isReading = Boolean(
    activeAgentThreadReadState.isOpen
    && activeAgentThreadReadState.convId === draft.id
    && activeAgentThreadReadState.taskId === task.taskId
    && (!taskRunId || !activeAgentThreadReadState.runId || activeAgentThreadReadState.runId === taskRunId),
  );
  const meta = typeof window.SuperAgentSidebar?.deriveSubtaskDisplayMeta === 'function'
    ? window.SuperAgentSidebar.deriveSubtaskDisplayMeta(task, { unreadInfo, isReading })
    : null;

  const pauseState = getEffectiveTaskPauseState(task);
  const dInfo = taskDotInfo(task);
  const isDone = task.state === 'SUCCEEDED' || task.state === 'CANCELLED';
  const isSelected = isReading || (active === draft.id && task.taskId === selectedTaskId);
  const nextCls = `subthread-item${isSelected ? ' selected' : ''}${isReading ? ' is-reading' : ''}${isDone ? ' is-done' : ''}${pauseState === 'paused' ? ' is-paused' : ''}${unreadInfo.count > 0 ? ' has-unread' : ''}`;
  setNodeClassIfChanged(btn, nextCls);
  btn.setAttribute('aria-current', isReading ? 'true' : 'false');
  btn.dataset.reading = isReading ? 'true' : 'false';
  btn.dataset.unread = String(unreadInfo.count || 0);
  btn.dataset.stateTone = meta?.stateTone || 'muted';
  btn.dataset.pauseState = pauseState;
  setNodeClassIfChanged(btn._dot, `roster-dot ${dInfo.cls}`);

  const actionLabel = window.SuperAgentSidebar.deriveTaskActionLabel(task);
  setNodeTextIfChanged(btn._action, actionLabel);

  const actorLabel = meta?.actorLabel || task.roleName || task.agent || task.agentId || '';
  const stateLabel = meta?.stateLabel || (
    pauseState === 'paused'
      ? '已暂停'
      : pauseState === 'pause_requested'
        ? '已请求暂停'
        : pauseState === 'resume_waiting_slot'
          ? '等待空位'
          : task.state === 'WAITING_APPROVAL'
            ? '待审批'
            : task.state === 'WAITING_USER_INPUT'
              ? '待答复'
              : (STATE_LABELS[task.state] || task.state)
  );
  const secondaryText = dInfo.active && task.startedAt
    ? (pauseState === 'pause_requested'
      ? (actorLabel ? `${actorLabel} · 已请求暂停` : '已请求暂停')
      : (actorLabel ? `${actorLabel} · 进行中` : '进行中'))
    : actorLabel;
  setNodeTextIfChanged(btn._role, secondaryText);
  btn._role.classList.toggle('hidden', !secondaryText);

  const sMeta = btn._meta;
  sMeta.dataset.tone = meta?.stateTone || 'muted';
  if (dInfo.active && task.startedAt) {
    if (sMeta.dataset.elapsedStart !== task.startedAt) {
      sMeta.dataset.elapsedStart = task.startedAt;
      sMeta.textContent = formatElapsed(task.startedAt, null);
    }
  } else {
    delete sMeta.dataset.elapsedStart;
    setNodeTextIfChanged(sMeta, stateLabel);
  }

  const sUnread = btn._unread;
  if (unreadInfo.count > 0) {
    const unreadText = unreadInfo.hasQuestion
      ? '新提问'
      : (unreadInfo.hasApproval
        ? '待审批'
        : (unreadInfo.count > 1 ? `${unreadInfo.count} 未读` : '未读'));
    const unreadTone = unreadInfo.hasQuestion || unreadInfo.hasApproval || unreadInfo.lastKind === 'paused'
      ? 'warn'
      : ((task.state === 'FAILED' || task.state === 'INTERRUPTED') ? 'danger' : 'info');
    setNodeTextIfChanged(sUnread, unreadText);
    setNodeClassIfChanged(sUnread, `subthread-unread-pill ${unreadTone}`);
  } else {
    setNodeClassIfChanged(sUnread, 'subthread-unread-pill hidden');
  }

  const titleParts = [actorLabel, actionLabel, stateLabel];
  if (unreadInfo.count > 0) titleParts.push(`${unreadInfo.count} 条未读更新`);
  titleParts.push(isReading ? '正在阅读该子会话' : '点击打开子会话');
  const fullLabel = titleParts.filter(Boolean).join(' · ');
  btn.title = fullLabel;
  btn.setAttribute('aria-label', fullLabel);
  return btn;
}

function reconcileContainerChildren(container, desiredNodes, { preserveFocused = false } = {}) {
  const activeEl = preserveFocused ? document.activeElement : null;
  const desiredSet = new Set(desiredNodes);
  for (const child of [...container.children]) {
    if (!desiredSet.has(child)) child.remove();
  }
  for (let i = 0; i < desiredNodes.length; i++) {
    const node = desiredNodes[i];
    const ref = container.children[i] || null;
    if (node !== ref) {
      const hadFocus = Boolean(activeEl && (activeEl === node || node.contains(activeEl)));
      container.insertBefore(node, ref);
      if (hadFocus && activeEl.isConnected) {
        activeEl.focus({ preventScroll: true });
      }
    }
  }
}

function createSidebarThreadEntry(threadId) {
  const entry = document.createElement('div');
  entry.className = 'thread-entry';
  entry.dataset.threadId = threadId;
  entry.setAttribute('role', 'listitem');

  const row = document.createElement('div');
  row.className = 'thread-row';

  const expandBtn = document.createElement('button');
  expandBtn.type = 'button';
  expandBtn.className = 'thread-expand-btn';
  expandBtn.title = '展开/收起子任务';
  expandBtn.setAttribute('aria-label', '展开或收起子任务');
  expandBtn.setAttribute('aria-expanded', 'false');
  const caret = document.createElement('span');
  caret.className = 'thread-expand-caret';
  caret.setAttribute('aria-hidden', 'true');
  caret.append(createSidebarSvg('chevronRight'));
  expandBtn.append(caret);
  expandBtn.onclick = e => {
    e.stopPropagation();
    const d = entry._draftRef;
    if (!d) return;
    if (expandedThreads.has(d.id)) expandedThreads.delete(d.id);
    else expandedThreads.add(d.id);
    persistExpandedThreads();
    renderSidebarThreads();
  };

  const expandSpacer = document.createElement('span');
  expandSpacer.className = 'thread-expand-spacer hidden';
  expandSpacer.setAttribute('aria-hidden', 'true');

  const itemBtn = document.createElement('button');
  itemBtn.type = 'button';
  itemBtn.className = 'thread-item';
  itemBtn.setAttribute('aria-current', 'false');

  const topLine = document.createElement('span');
  topLine.className = 'thread-top-line';
  const dot = document.createElement('span');
  dot.className = 'thread-dot hidden';
  const title = document.createElement('span');
  title.className = 'thread-title';
  const badge = document.createElement('span');
  badge.className = 'thread-badge hidden';
  const unreadPill = document.createElement('span');
  unreadPill.className = 'thread-unread-pill hidden';
  const projTag = document.createElement('span');
  projTag.className = 'thread-proj-tag hidden';
  topLine.append(dot, title, badge, unreadPill, projTag);

  const sub = document.createElement('span');
  sub.className = 'thread-sub';
  itemBtn.append(topLine, sub);

  itemBtn.onclick = () => {
    const d = entry._draftRef;
    if (!d) return;
    switchView('workspace');
    if (active === d.id && agentThreadReader?.isOpen?.()) {
      cancelPendingSidebarSubthreadNav();
      agentThreadReader.close({ restoreFocus: false, restoreScroll: true });
      return;
    }
    openDraft(d);
  };

  const menuBtn = document.createElement('button');
  menuBtn.type = 'button';
  menuBtn.className = 'thread-menu-btn';
  menuBtn.title = '更多操作';
  menuBtn.setAttribute('aria-label', '对话操作菜单');
  menuBtn.setAttribute('aria-haspopup', 'menu');
  menuBtn.setAttribute('aria-expanded', 'false');
  menuBtn.append(createSidebarSvg('more'));
  menuBtn.onclick = e => {
    e.stopPropagation();
    const d = entry._draftRef;
    if (d) openThreadMenu(d, menuBtn);
  };

  row.oncontextmenu = e => {
    const d = entry._draftRef;
    if (!d || editingThreadId === d.id) return;
    e.preventDefault();
    openThreadMenu(d, menuBtn);
  };

  const renameForm = document.createElement('form');
  renameForm.className = 'thread-rename-form hidden';
  const renameInput = document.createElement('input');
  renameInput.type = 'text';
  renameInput.className = 'thread-rename-input';
  renameInput.maxLength = 120;
  renameInput.setAttribute('aria-label', '输入新的对话标题');
  renameForm.append(renameInput);

  let renameComposing = false;
  renameInput.addEventListener('compositionstart', () => { renameComposing = true; });
  renameInput.addEventListener('compositionend', () => {
    renameComposing = false;
    renameDraftValue = renameInput.value;
  });

  const commitRename = async ({ refocusItem = false } = {}) => {
    const d = entry._draftRef;
    if (!d || editingThreadId !== d.id) return;
    const nextTitle = renameInput.value.trim();
    const prevTitle = draftDisplayTitle(d);
    editingThreadId = null;
    renameDraftValue = '';
    if (nextTitle && nextTitle !== prevTitle) {
      d.title = nextTitle;
      d.manualTitle = true;
      try { await window.desktop.renameConversation(d.id, nextTitle); } catch {}
      persistDrafts();
    }
    displayDrafts({ skipAnimation: true });
    if (refocusItem && itemBtn.isConnected) {
      itemBtn.focus({ preventScroll: true });
    }
  };

  renameForm.onsubmit = e => {
    e.preventDefault();
    if (renameComposing) return;
    void commitRename({ refocusItem: true });
  };
  renameInput.oninput = () => {
    renameDraftValue = renameInput.value;
  };
  renameInput.onkeydown = e => {
    const isIme = renameComposing || e.isComposing || e.keyCode === 229;
    if (e.key === 'Enter' && isIme) {
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape') {
      if (isIme) return;
      e.preventDefault();
      editingThreadId = null;
      renameDraftValue = '';
      renderSidebarThreads();
      if (itemBtn.isConnected) itemBtn.focus({ preventScroll: true });
    }
  };
  renameInput.onblur = () => {
    if (isMovingThreadNode) return;
    const d = entry._draftRef;
    if (d && editingThreadId === d.id) {
      void commitRename({ refocusItem: false });
    }
  };

  row.append(expandBtn, expandSpacer, itemBtn, menuBtn, renameForm);

  const subList = document.createElement('div');
  subList.className = 'subthread-list hidden';

  const priorityList = document.createElement('div');
  priorityList.className = 'subthread-priority-list';

  const doneToggle = document.createElement('button');
  doneToggle.type = 'button';
  doneToggle.className = 'subthread-done-toggle hidden';
  doneToggle.setAttribute('aria-expanded', 'false');
  const doneCaret = document.createElement('span');
  doneCaret.className = 'subthread-done-caret';
  doneCaret.setAttribute('aria-hidden', 'true');
  doneCaret.append(createSidebarSvg('chevronRight'));
  const doneToggleLabel = document.createElement('span');
  doneToggleLabel.className = 'subthread-done-label';
  const doneUnread = document.createElement('span');
  doneUnread.className = 'subthread-done-unread hidden';
  doneToggle.append(doneCaret, doneToggleLabel, doneUnread);
  doneToggle.onclick = e => {
    e.stopPropagation();
    const d = entry._draftRef;
    if (!d) return;
    if (expandedCompletedThreads.has(d.id)) expandedCompletedThreads.delete(d.id);
    else expandedCompletedThreads.add(d.id);
    renderSidebarThreads();
  };

  const doneList = document.createElement('div');
  doneList.className = 'subthread-done-list hidden';

  subList.append(priorityList, doneToggle, doneList);
  entry.append(row, subList);

  entry._row = row;
  entry._expandBtn = expandBtn;
  entry._expandSpacer = expandSpacer;
  entry._itemBtn = itemBtn;
  entry._dot = dot;
  entry._title = title;
  entry._badge = badge;
  entry._unreadPill = unreadPill;
  entry._projTag = projTag;
  entry._sub = sub;
  entry._menuBtn = menuBtn;
  entry._renameForm = renameForm;
  entry._renameInput = renameInput;
  entry._subList = subList;
  entry._priorityList = priorityList;
  entry._doneToggle = doneToggle;
  entry._doneToggleLabel = doneToggleLabel;
  entry._doneUnread = doneUnread;
  entry._doneList = doneList;
  entry._subTaskNodes = new Map();
  return entry;
}

function updateSidebarThreadEntry(draft, status) {
  let entry = sidebarThreadNodes.get(draft.id);
  if (!entry) {
    entry = createSidebarThreadEntry(draft.id);
    sidebarThreadNodes.set(draft.id, entry);
  }
  entry._draftRef = draft;

  const isCurrent = draft.id === active;
  const isEditing = editingThreadId === draft.id;
  const wasEditing = !entry._renameForm.classList.contains('hidden');
  const plan = Array.isArray(draft.plan) ? draft.plan : [];
  const hasTasks = status.hasTasks || plan.length > 0;
  const isExpanded = hasTasks && expandedThreads.has(draft.id);
  const hasActiveChild = Boolean(
    isCurrent
    && activeAgentThreadReadState.isOpen
    && activeAgentThreadReadState.convId === draft.id
    && activeAgentThreadReadState.taskId,
  );
  const unreadSummary = (hasTasks && sidebarTreeUnread)
    ? sidebarTreeUnread.summarizeConversationUnread(draft.id, plan, draft.runId || '')
    : { total: 0, priorityUnread: 0, completedUnread: 0, unreadTaskCount: 0, hasQuestion: false, hasApproval: false, hasImportantState: false };

  entry._row.dataset.group = status.group;
  entry._row.dataset.tone = status.badgeTone || '';
  entry._row.dataset.hasActiveChild = hasActiveChild ? 'true' : 'false';
  entry._row.dataset.unreadTotal = String(unreadSummary.total || 0);
  entry._row.classList.toggle('active', isCurrent);
  entry._row.classList.toggle('has-active-child', hasActiveChild);
  entry._itemBtn.setAttribute('aria-current', String(isCurrent && !hasActiveChild));
  entry._itemBtn.dataset.activeAncestor = hasActiveChild ? 'true' : 'false';

  if (isEditing) {
    entry._expandBtn.classList.add('hidden');
    entry._expandSpacer.classList.add('hidden');
    entry._itemBtn.classList.add('hidden');
    entry._menuBtn.classList.add('hidden');
    entry._renameForm.classList.remove('hidden');
    if (!wasEditing) {
      entry._renameInput.value = renameDraftValue || status.title;
      setTimeout(() => {
        if (editingThreadId === draft.id && entry._renameInput.isConnected) {
          entry._renameInput.focus({ preventScroll: true });
          entry._renameInput.select();
        }
      }, 0);
    }
  } else {
    entry._renameForm.classList.add('hidden');
    entry._itemBtn.classList.remove('hidden');
    entry._menuBtn.classList.remove('hidden');

    const cueKind = getThreadCueKind(status);
    const cueLabel = getThreadCueLabel(cueKind, status);
    entry._row.classList.toggle('has-tasks', Boolean(hasTasks));
    entry._row.dataset.cue = cueKind;
    entry._expandBtn.classList.toggle('hidden', !hasTasks);
    entry._expandSpacer.classList.toggle('hidden', hasTasks);
    entry._expandBtn.setAttribute('aria-expanded', String(isExpanded));

    if (cueKind !== 'none') {
      const dotClasses = status.dot ? `thread-dot ${status.dot}` : 'thread-dot waiting';
      setNodeClassIfChanged(entry._dot, dotClasses);
      setSidebarCueIcon(entry._dot, cueKind);
      entry._dot.setAttribute('aria-hidden', 'true');
    } else {
      setNodeClassIfChanged(entry._dot, 'thread-dot hidden');
      setSidebarCueIcon(entry._dot, 'none');
    }
    setNodeTextIfChanged(entry._title, status.title);
    if (status.badge) {
      setNodeTextIfChanged(entry._badge, status.badge);
      setNodeClassIfChanged(entry._badge, `thread-badge ${status.badgeTone || 'warn'}`);
    } else {
      setNodeClassIfChanged(entry._badge, 'thread-badge hidden');
    }
    if (entry._unreadPill) {
      if (!isExpanded && unreadSummary.total > 0) {
        const rolledText = unreadSummary.total > 1 ? `${unreadSummary.total} 未读` : '未读';
        const rolledTone = (unreadSummary.hasQuestion || unreadSummary.hasApproval) ? 'warn' : 'info';
        setNodeTextIfChanged(entry._unreadPill, rolledText);
        setNodeClassIfChanged(entry._unreadPill, `thread-unread-pill ${rolledTone}`);
      } else {
        setNodeClassIfChanged(entry._unreadPill, 'thread-unread-pill hidden');
      }
    }
    if (entry._projTag) {
      setNodeClassIfChanged(entry._projTag, 'thread-proj-tag hidden');
    }
    const titleLines = [status.title];
    if (hasActiveChild) {
      titleLines.push('当前正在查看子任务，点击返回主会话');
    }
    if (!isExpanded && unreadSummary.total > 0) {
      titleLines.push(`子任务共有 ${unreadSummary.total} 条未读更新`);
    }
    if (status.group !== 'recent' && status.subtitle) {
      titleLines.push(status.subtitle);
    }
    if (draft.projectRoot) {
      titleLines.push(`目录：${draft.projectRoot}`);
    }
    entry._itemBtn.title = titleLines.join('\n');
    const ariaParts = [status.title];
    if (cueLabel) ariaParts.push(cueLabel);
    if (hasActiveChild) ariaParts.push('点击返回主会话');
    if (!isExpanded && unreadSummary.total > 0) ariaParts.push(`${unreadSummary.total} 条子任务未读`);
    if (status.group !== 'recent' && status.subtitle) ariaParts.push(status.subtitle);
    entry._itemBtn.setAttribute('aria-label', ariaParts.join(' · '));
    setNodeTextIfChanged(entry._sub, status.subtitle);
  }

  // Reconcile expanded subtask tree independently of active conversation
  const showSubList = plan.length > 0 && expandedThreads.has(draft.id);
  entry._subList.classList.toggle('hidden', !showSubList);

  if (showSubList) {
    const { priority, completed } = window.SuperAgentSidebar.partitionSubtasks(plan);
    const activeIds = new Set(plan.map(t => t.taskId).filter(Boolean));
    for (const [tid, node] of entry._subTaskNodes.entries()) {
      if (!activeIds.has(tid)) {
        node.remove();
        entry._subTaskNodes.delete(tid);
      }
    }

    const activeEl = document.activeElement;
    const focusedSubBtn = activeEl?.closest?.('.subthread-item') || null;
    const focusedTaskWasActive = Boolean(focusedSubBtn && entry._subList.contains(focusedSubBtn));
    const focusedTaskId = focusedTaskWasActive ? focusedSubBtn.dataset.taskId : null;

    const priorityNodes = priority.map(t => buildSubtaskButton(draft, t, entry._subTaskNodes));
    const doneNodes = completed.map(t => buildSubtaskButton(draft, t, entry._subTaskNodes));

    reconcileContainerChildren(entry._priorityList, priorityNodes, { preserveFocused: true });

    const hasDone = doneNodes.length > 0;
    const doneExpanded = hasDone && expandedCompletedThreads.has(draft.id);
    entry._doneToggle.classList.toggle('hidden', !hasDone);
    entry._doneToggle.setAttribute('aria-expanded', String(doneExpanded));
    setNodeTextIfChanged(entry._doneToggleLabel, `已完成 ${doneNodes.length} 项`);
    if (entry._doneUnread) {
      if (hasDone && !doneExpanded && unreadSummary.completedUnread > 0) {
        setNodeTextIfChanged(entry._doneUnread, `${unreadSummary.completedUnread} 未读`);
        setNodeClassIfChanged(entry._doneUnread, 'subthread-done-unread');
      } else {
        setNodeClassIfChanged(entry._doneUnread, 'subthread-done-unread hidden');
      }
    }
    entry._doneList.classList.toggle('hidden', !doneExpanded);
    if (hasDone) {
      reconcileContainerChildren(entry._doneList, doneNodes, { preserveFocused: true });
    } else if (entry._doneList.childNodes.length) {
      entry._doneList.replaceChildren();
    }

    // If a focused priority subtask completed and collapsed into doneList, defer focus fallback until tree attaches
    if (
      focusedTaskId &&
      !doneExpanded &&
      completed.some(t => t.taskId === focusedTaskId) &&
      hasDone
    ) {
      entry._fallbackFocusTarget = entry._doneToggle;
    }
  }

  return entry;
}

function updateSidebarAttentionFilterButton(attentionTotal, { visibleCount = attentionTotal, hasQuery = false } = {}) {
  const btn = el('toggle-attention-filter-btn');
  const countEl = el('attention-filter-count');
  if (!btn) return;
  const count = Math.max(0, Number(attentionTotal || 0));
  const matched = Math.max(0, Number(visibleCount || 0));
  btn.setAttribute('aria-pressed', String(sidebarAttentionOnly));
  btn.classList.toggle('active', sidebarAttentionOnly);
  btn.classList.toggle('has-attention', count > 0);
  btn.title = sidebarAttentionOnly
    ? (hasQuery
        ? `当前匹配 ${matched}/${count} 条待处理会话，点击恢复全部`
        : `当前仅显示待处理会话（共 ${matched} 条），点击恢复全部`)
    : (count > 0 ? `仅查看待处理会话（${count} 条）` : '仅查看待处理会话（当前暂无）');
  if (countEl) {
    const label = sidebarAttentionOnly && hasQuery
      ? `${matched}/${count}`
      : String(sidebarAttentionOnly ? matched : count);
    setNodeTextIfChanged(countEl, label);
  }
}

function clearSidebarFilters({ restoreFocus = false } = {}) {
  const input = el('search-threads');
  const filterRow = el('sidebar-filter-row');
  const filterToggleBtn = el('toggle-thread-filter-btn');
  sidebarAttentionOnly = false;
  filteredCollapsedProjects.clear();
  if (input && input.value) {
    input.value = '';
  }
  filterRow?.classList.add('hidden');
  filterToggleBtn?.setAttribute('aria-expanded', 'false');
  filterToggleBtn?.classList.remove('active');
  renderSidebarThreads();
  if (restoreFocus) {
    const target = el('toggle-attention-filter-btn') || el('threads');
    target?.focus?.({ preventScroll: true });
  }
}

function renderSidebarThreads() {
  const nav = el('threads');
  if (!nav || !window.SuperAgentSidebar) return;

  const prevScrollTop = nav.scrollTop;
  const preFocusedEl = nav.contains(document.activeElement) ? document.activeElement : null;
  let preSelStart = null;
  let preSelEnd = null;
  if (preFocusedEl && preFocusedEl.tagName === 'INPUT') {
    preSelStart = preFocusedEl.selectionStart;
    preSelEnd = preFocusedEl.selectionEnd;
  }

  const query = (el('search-threads').value || '').trim();
  const isFiltered = Boolean(query || sidebarAttentionOnly);
  const filterSignature = isFiltered ? `${sidebarAttentionOnly ? '1' : '0'}|${query}` : '';
  const enteringFilter = !wasSidebarFiltered && isFiltered;
  const leavingFilter = wasSidebarFiltered && !isFiltered;
  if (enteringFilter) {
    savedUnfilteredSidebarScrollTop = prevScrollTop;
  }
  if (!isFiltered) {
    filteredCollapsedProjects.clear();
    lastSidebarFilterSignature = '';
  } else if (filterSignature !== lastSidebarFilterSignature) {
    filteredCollapsedProjects.clear();
    lastSidebarFilterSignature = filterSignature;
  }
  wasSidebarFiltered = isFiltered;

  const attentionTotal = typeof window.SuperAgentSidebar.countAttentionThreads === 'function'
    ? window.SuperAgentSidebar.countAttentionThreads(drafts, {
      replyingIds: replyingConversations,
      activeId: active,
    })
    : 0;

  const projectList = collectSidebarProjectList();
  const folders = window.SuperAgentSidebar.groupThreadsByProject(drafts, {
    projects: projectList,
    projectMeta: appSettings.projectMeta || {},
    activeProjectRoot: projectInfo?.rootPath || null,
    query,
    attentionOnly: sidebarAttentionOnly,
    replyingIds: replyingConversations,
    activeId: active,
  });

  const visibleThreadIds = new Set();
  const desiredFolders = [];
  const activeFolderIds = new Set(folders.map(f => f.id));
  let focusMovedToFallback = null;

  isMovingThreadNode = true;
  try {
    for (const folder of folders) {
      let section = sidebarProjectNodes.get(folder.id);
      if (!section) {
        section = createSidebarProjectFolder(folder);
        sidebarProjectNodes.set(folder.id, section);
      }
      section._folderRef = folder;

      const isCollapsed = isFiltered
        ? filteredCollapsedProjects.has(folder.projectRoot)
        : collapsedProjects.has(folder.projectRoot);
      section._row.classList.toggle('is-active-project', folder.isActiveProject);
      section._row.classList.toggle('has-attention', folder.attentionCount > 0);
      section._toggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
      section._toggleBtn.title = `${folder.name}\n${folder.projectRoot}`;
      setNodeTextIfChanged(section._nameEl, folder.name);

      if (isCollapsed && folder.dot) {
        const firstAttn = folder.items.find(it => it.state.group === 'attention');
        const folderCueKind = folder.dot === 'failed'
          ? 'failed'
          : (firstAttn ? getThreadCueKind(firstAttn.state) : (folder.dot.includes('running') ? 'running' : 'attention'));
        setNodeClassIfChanged(section._dotEl, `project-folder-dot ${folder.dot}`);
        setSidebarCueIcon(section._dotEl, folderCueKind);
      } else {
        setNodeClassIfChanged(section._dotEl, 'project-folder-dot hidden');
        setSidebarCueIcon(section._dotEl, 'none');
      }

      setNodeTextIfChanged(section._countEl, String(folder.totalCount));
      if (isCollapsed && folder.totalCount > 0) {
        setNodeClassIfChanged(section._countEl, 'project-folder-count');
      } else {
        setNodeClassIfChanged(section._countEl, 'project-folder-count hidden');
      }

      const folderList = section._list;
      const desiredEntries = [];

      for (const item of folder.items) {
        visibleThreadIds.add(item.draft.id);
        const entry = updateSidebarThreadEntry(item.draft, item.state);
        if (entry._fallbackFocusTarget) {
          focusMovedToFallback = entry._fallbackFocusTarget;
          delete entry._fallbackFocusTarget;
        }
        desiredEntries.push(entry);
      }

      if (isCollapsed) {
        folderList.classList.add('hidden');
        section._emptyRow.classList.add('hidden');
      } else {
        folderList.classList.toggle('hidden', desiredEntries.length === 0);
        section._emptyRow.classList.toggle('hidden', desiredEntries.length > 0 || isFiltered);

        const desiredEntrySet = new Set(desiredEntries);
        for (const child of [...folderList.children]) {
          if (!desiredEntrySet.has(child) && !visibleThreadIds.has(child.dataset.threadId)) {
            child.remove();
          }
        }
        for (let i = 0; i < desiredEntries.length; i++) {
          const entry = desiredEntries[i];
          const refNode = folderList.children[i] || null;
          if (entry.parentNode !== folderList || entry !== refNode) {
            const prevParent = entry.parentNode;
            const movedAcross = Boolean(prevParent && prevParent !== folderList);
            folderList.insertBefore(entry, refNode);
            if (movedAcross) triggerMoveHighlight(entry);
          }
        }
      }

      desiredFolders.push(section);
    }

    const visibleCount = visibleThreadIds.size;
    updateSidebarAttentionFilterButton(attentionTotal, {
      visibleCount,
      hasQuery: Boolean(query),
    });
    const threadCountEl = el('thread-count');
    if (threadCountEl) {
      setNodeTextIfChanged(threadCountEl, String(visibleCount));
      threadCountEl.classList.toggle('hidden', sidebarAttentionOnly);
      threadCountEl.title = query
        ? `当前搜索匹配 ${visibleCount} 条会话`
        : `当前共 ${visibleCount} 条会话`;
    }

    for (const [pid, section] of sidebarProjectNodes.entries()) {
      if (!activeFolderIds.has(pid)) {
        section.remove();
        sidebarProjectNodes.delete(pid);
        if (openProjectMenuRoot === pid) closeProjectActionMenu({ restoreFocus: false });
      }
    }

    // Clean up entries for deleted or filtered-out threads
    const existingDraftIds = new Set(drafts.map(d => d.id));
    for (const [tid, entry] of sidebarThreadNodes.entries()) {
      if (!existingDraftIds.has(tid)) {
        entry.remove();
        sidebarThreadNodes.delete(tid);
        if (openMenuThreadId === tid) closeThreadMenu({ restoreFocus: false });
      } else if (!visibleThreadIds.has(tid)) {
        entry.remove();
      }
    }

    if (desiredFolders.length === 0 && isFiltered) {
      const emptyBox = document.createElement('div');
      emptyBox.className = 'sidebar-empty-projects sidebar-empty-filter';
      emptyBox.setAttribute('role', 'status');
      const emptyLabel = document.createElement('span');
      emptyLabel.className = 'sidebar-empty-filter-text';
      emptyLabel.textContent = sidebarAttentionOnly && query
        ? '没有匹配的待处理会话'
        : (sidebarAttentionOnly ? '当前没有待处理会话' : '没有匹配的项目或会话');
      const clearBtn = document.createElement('button');
      clearBtn.id = 'clear-sidebar-filter-btn';
      clearBtn.type = 'button';
      clearBtn.className = 'btn-secondary small sidebar-clear-filter-btn';
      clearBtn.textContent = '清除筛选';
      clearBtn.onclick = () => clearSidebarFilters({ restoreFocus: true });
      emptyBox.append(emptyLabel, clearBtn);
      nav.replaceChildren(emptyBox);
    } else if (desiredFolders.length === 0 && !isFiltered) {
      const emptyBox = document.createElement('div');
      emptyBox.className = 'sidebar-empty-projects';
      const emptyLabel = document.createElement('span');
      emptyLabel.textContent = '还没有打开任何项目';
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'btn-secondary small';
      addBtn.textContent = '添加项目';
      addBtn.onclick = () => void openProjectModal('local');
      emptyBox.append(emptyLabel, addBtn);
      nav.replaceChildren(emptyBox);
    } else {
      reconcileContainerChildren(nav, desiredFolders, { preserveFocused: false });
    }

    const focusTarget = focusMovedToFallback || preFocusedEl;
    if (focusTarget && focusTarget.isConnected && !focusTarget.closest('.hidden') && document.activeElement !== focusTarget) {
      focusTarget.focus({ preventScroll: true });
      if (focusTarget === preFocusedEl && preFocusedEl.tagName === 'INPUT' && Number.isInteger(preSelStart) && Number.isInteger(preSelEnd)) {
        try { focusTarget.setSelectionRange(preSelStart, preSelEnd); } catch {}
      }
    }
  } finally {
    isMovingThreadNode = false;
  }

  const targetScrollTop = enteringFilter
    ? 0
    : (leavingFilter ? savedUnfilteredSidebarScrollTop : prevScrollTop);
  if (Math.abs(nav.scrollTop - targetScrollTop) > 1) {
    suppressSidebarScrollClose = true;
    nav.scrollTop = targetScrollTop;
    setTimeout(() => { suppressSidebarScrollClose = false; }, 50);
  }
  lastSidebarRenderedDraftIds = drafts.map(d => d.id);
}

function scheduleSidebarRender() {
  if (sidebarRenderScheduled) return;
  sidebarRenderScheduled = true;
  requestAnimationFrame(() => {
    sidebarRenderScheduled = false;
    renderSidebarThreads();
  });
}

function tryFastSwitchSidebarActive(prevActiveId, nextActiveId, prevDraft, nextDraft, { hasTargetTask = false } = {}) {
  if (!nextActiveId || prevActiveId === nextActiveId || !nextDraft) return false;
  if (prevActiveId && !prevDraft) return false;
  if (editingThreadId || hasTargetTask) return false;
  if ((el('search-threads')?.value || '').trim()) return false;
  if (sidebarAttentionOnly) return false;
  if (drafts.length !== lastSidebarRenderedDraftIds.length) return false;
  for (let i = 0; i < drafts.length; i++) {
    if (drafts[i].id !== lastSidebarRenderedDraftIds[i]) return false;
  }
  const nextEntry = sidebarThreadNodes.get(nextActiveId);
  if (!nextEntry || !nextEntry.isConnected) return false;
  const prevEntry = prevActiveId ? sidebarThreadNodes.get(prevActiveId) : null;
  if (prevActiveId && (!prevEntry || !prevEntry.isConnected)) return false;
  const isBlankFn = window.SuperAgentSidebar?.isBlankUnsentDraft;
  if (typeof isBlankFn === 'function') {
    if ((prevDraft && isBlankFn(prevDraft)) || isBlankFn(nextDraft)) return false;
  }
  if ((prevActiveId && expandedThreads.has(prevActiveId)) || expandedThreads.has(nextActiveId)) {
    return false;
  }
  if (prevEntry) {
    prevEntry._row.classList.remove('active', 'has-active-child');
    prevEntry._row.dataset.hasActiveChild = 'false';
    prevEntry._itemBtn.setAttribute('aria-current', 'false');
    prevEntry._itemBtn.dataset.activeAncestor = 'false';
  }
  nextEntry._row.classList.add('active');
  nextEntry._row.classList.remove('has-active-child');
  nextEntry._row.dataset.hasActiveChild = 'false';
  nextEntry._itemBtn.setAttribute('aria-current', 'true');
  nextEntry._itemBtn.dataset.activeAncestor = 'false';
  return true;
}

function displayDrafts(opts = {}) {
  const current = currentDraft();
  if (!current) return;
  el('title').textContent = draftDisplayTitle(current);
  if (!opts.skipSidebarRender) {
    renderSidebarThreads();
  }
  displayPlan(current, opts);
  if (currentView === 'canvas' && conversationCanvas) {
    conversationCanvas.refresh({ preserveViewport: true });
  }
  rolesPanel.syncTeamBusyState?.();
}

el('search-threads').addEventListener('compositionstart', () => {
  searchThreadsComposing = true;
});
el('search-threads').addEventListener('compositionend', () => {
  searchThreadsComposing = false;
  renderSidebarThreads();
});
el('search-threads').addEventListener('keydown', e => {
  if (e.key === 'Escape' && (searchThreadsComposing || e.isComposing || e.keyCode === 229)) {
    e.stopImmediatePropagation();
  }
}, true);
el('search-threads').oninput = () => {
  if (searchThreadsComposing) return;
  renderSidebarThreads();
};
el('toggle-attention-filter-btn')?.addEventListener('click', () => {
  sidebarAttentionOnly = !sidebarAttentionOnly;
  renderSidebarThreads();
});
el('threads')?.addEventListener('keydown', e => {
  const target = e.target;
  if (!target || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return;
  const nav = el('threads');
  if (!nav) return;

  if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
    const items = [...nav.querySelectorAll('.project-folder-toggle, .thread-item, .subthread-item, .subthread-done-toggle')]
      .filter(node => !node.closest('.hidden') && node.offsetParent !== null);
    if (items.length === 0) return;
    const current = target.closest('.project-folder-toggle, .thread-item, .subthread-item, .subthread-done-toggle');
    const idx = current ? items.indexOf(current) : -1;
    let nextIdx = idx;
    if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = items.length - 1;
    else if (e.key === 'ArrowDown') nextIdx = idx < 0 ? 0 : Math.min(items.length - 1, idx + 1);
    else if (e.key === 'ArrowUp') nextIdx = idx < 0 ? items.length - 1 : Math.max(0, idx - 1);
    if (nextIdx >= 0 && items[nextIdx]) {
      e.preventDefault();
      items[nextIdx].focus({ preventScroll: false });
    }
    return;
  }

  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    const folderBtn = target.closest('.project-folder-toggle');
    if (folderBtn) {
      const expanded = folderBtn.getAttribute('aria-expanded') === 'true';
      if ((e.key === 'ArrowRight' && !expanded) || (e.key === 'ArrowLeft' && expanded)) {
        e.preventDefault();
        folderBtn.click();
      }
      return;
    }
    const threadBtn = target.closest('.thread-item');
    if (threadBtn) {
      const entryNode = threadBtn.closest('.thread-entry');
      const expandBtn = threadBtn.closest('.thread-row')?.querySelector('.thread-expand-btn:not(.hidden)');
      if (expandBtn) {
        const expanded = expandBtn.getAttribute('aria-expanded') === 'true';
        if (e.key === 'ArrowRight' && !expanded) {
          e.preventDefault();
          expandBtn.click();
          return;
        }
        if (e.key === 'ArrowRight' && expanded) {
          const firstChild = entryNode?.querySelector('.subthread-list:not(.hidden) .subthread-item, .subthread-list:not(.hidden) .subthread-done-toggle:not(.hidden)');
          if (firstChild) {
            e.preventDefault();
            firstChild.focus({ preventScroll: false });
          }
          return;
        }
        if (e.key === 'ArrowLeft' && expanded) {
          e.preventDefault();
          expandBtn.click();
          return;
        }
      }
      if (e.key === 'ArrowLeft') {
        const folderToggle = threadBtn.closest('.project-folder')?.querySelector('.project-folder-toggle');
        if (folderToggle) {
          e.preventDefault();
          folderToggle.focus({ preventScroll: false });
        }
      }
      return;
    }
    const doneToggleBtn = target.closest('.subthread-done-toggle');
    if (doneToggleBtn) {
      const expanded = doneToggleBtn.getAttribute('aria-expanded') === 'true';
      if (e.key === 'ArrowRight' && !expanded) {
        e.preventDefault();
        doneToggleBtn.click();
        return;
      }
      if (e.key === 'ArrowRight' && expanded) {
        const firstDone = doneToggleBtn.closest('.subthread-list')?.querySelector('.subthread-done-list:not(.hidden) .subthread-item');
        if (firstDone) {
          e.preventDefault();
          firstDone.focus({ preventScroll: false });
        }
        return;
      }
      if (e.key === 'ArrowLeft' && expanded) {
        e.preventDefault();
        doneToggleBtn.click();
        return;
      }
      if (e.key === 'ArrowLeft') {
        const parentThread = doneToggleBtn.closest('.thread-entry')?.querySelector('.thread-item');
        if (parentThread) {
          e.preventDefault();
          parentThread.focus({ preventScroll: false });
        }
      }
      return;
    }
    const subBtn = target.closest('.subthread-item');
    if (subBtn && e.key === 'ArrowLeft') {
      const inDoneList = Boolean(subBtn.closest('.subthread-done-list'));
      const fallbackDoneToggle = inDoneList
        ? subBtn.closest('.subthread-list')?.querySelector('.subthread-done-toggle:not(.hidden)')
        : null;
      const parentTarget = fallbackDoneToggle || subBtn.closest('.thread-entry')?.querySelector('.thread-item');
      if (parentTarget) {
        e.preventDefault();
        parentTarget.focus({ preventScroll: false });
      }
    }
  }
});

function openDraft(draft, opts = {}) {
  if (opts?.fromMessageJumpSeq !== messageJumpSeq) {
    messageJumpSeq += 1;
  }
  if (!opts?.keepSubthreadNavPending) {
    cancelPendingSidebarSubthreadNav();
  }
  flushPersistDrafts();
  let suppressCaretFocusOnSwitch = false;
  if (pendingModelConfigReturn && draft.id !== pendingModelConfigReturn.convId) {
    pendingModelConfigReturn = null;
    suppressCaretFocusOnSwitch = true;
  }
  const prevActiveId = active;
  const prevDraftObj = prevActiveId ? drafts.find(d => d.id === prevActiveId) : null;
  const targetRunId = opts?.targetRunId || null;
  const targetTaskId = opts?.targetTaskId || null;
  const expandExecPanel = Boolean(opts?.expandExecPanel);
  saveCurrentWorkspaceScroll();
  agentThreadReader?.close?.({ restoreFocus: false, restoreScroll: false });
  if (pinnedComposerApprovalTarget && pinnedComposerApprovalTarget.conversationId !== draft.id) {
    pinnedComposerApprovalTarget = null;
  }
  chatContext?.closeFindBar?.({ clear: false });
  if (saveStatusOwnerConvId && saveStatusOwnerConvId !== draft.id) {
    showSaveStatus('');
  }
  active = draft.id;
  // Immediate selection & title feedback before any heavy timeline work
  el('title').textContent = draftDisplayTitle(draft);
  const sidebarSwitchedFast = tryFastSwitchSidebarActive(prevActiveId, draft.id, prevDraftObj, draft, {
    hasTargetTask: Boolean(targetTaskId),
  });
  if (!sidebarSwitchedFast) {
    const prevEntry = prevActiveId && prevActiveId !== draft.id ? sidebarThreadNodes.get(prevActiveId) : null;
    const nextEntry = sidebarThreadNodes.get(draft.id);
    if (prevEntry) {
      prevEntry._row.classList.remove('active', 'has-active-child');
      prevEntry._row.dataset.hasActiveChild = 'false';
      prevEntry._itemBtn.setAttribute('aria-current', 'false');
      prevEntry._itemBtn.dataset.activeAncestor = 'false';
    }
    if (nextEntry) {
      nextEntry._row.classList.add('active');
      nextEntry._row.classList.remove('has-active-child');
      nextEntry._row.dataset.hasActiveChild = 'false';
      nextEntry._itemBtn.setAttribute('aria-current', 'true');
      nextEntry._itemBtn.dataset.activeAncestor = 'false';
    }
  }
  pendingScrollRestoreConvId = draft.id;
  inspectedRunOverride = targetRunId
    ? { conversationId: draft.id, runId: targetRunId, tasks: null, status: null, goal: null }
    : null;
  const hasRun = usesFollowUpInput(draft);
  const nextInputVal = hasRun ? (draft.followUpText || '') : (draft.body || '');
  const draftTa = el('draft');
  if (draftTa.value !== nextInputVal) {
    draftTa.value = nextInputVal;
  }
  autoResizeTextarea();
  syncSteerAnchorOnDraftInput(draft, nextInputVal);
  const savedCaret = composerCaretByConv.get(draft.id);
  const managedByModelConfigReturn = Boolean(pendingModelConfigReturn && pendingModelConfigReturn.convId === draft.id);
  if (!suppressCaretFocusOnSwitch && !managedByModelConfigReturn && savedCaret?.hadFocus) {
    const caretDraftVersion = getDraftVersion(draft.id);
    const caretTa = el('draft');
    const preRafStart = caretTa ? caretTa.selectionStart : null;
    const preRafEnd = caretTa ? caretTa.selectionEnd : null;
    requestAnimationFrame(() => {
      if (active !== draft.id || currentView !== 'workspace') return;
      const ta = el('draft');
      if (!ta || ta.disabled) return;
      if (getDraftVersion(draft.id) !== caretDraftVersion) return;
      if (ta.selectionStart !== preRafStart || ta.selectionEnd !== preRafEnd) return;
      try {
        ta.focus({ preventScroll: true });
        if (Number.isInteger(savedCaret.selectionStart) && Number.isInteger(savedCaret.selectionEnd)) {
          const maxLen = ta.value.length;
          ta.setSelectionRange(
            Math.max(0, Math.min(maxLen, savedCaret.selectionStart)),
            Math.max(0, Math.min(maxLen, savedCaret.selectionEnd)),
            savedCaret.selectionDirection || 'none',
          );
        }
      } catch {}
    });
  } else if (
    !managedByModelConfigReturn
    && draftTa
    && savedCaret
    && Number.isInteger(savedCaret.selectionStart)
    && Number.isInteger(savedCaret.selectionEnd)
  ) {
    const prevActiveEl = document.activeElement;
    const maxLen = draftTa.value.length;
    try {
      draftTa.setSelectionRange(
        Math.max(0, Math.min(maxLen, savedCaret.selectionStart)),
        Math.max(0, Math.min(maxLen, savedCaret.selectionEnd)),
        savedCaret.selectionDirection || 'none',
      );
      if (prevActiveEl && prevActiveEl !== draftTa && document.activeElement === draftTa && typeof prevActiveEl.focus === 'function') {
        prevActiveEl.focus({ preventScroll: true });
      }
    } catch {}
  }
  activeRunDetail = null;
  selectedTaskId = targetTaskId;
  agentFilter = 'all';
  pipelineReturnToGrid = null;
  const skipPipelineAutoScroll = Boolean(opts?.skipPipelineAutoScroll);
  pendingPipelineScrollTaskId = (expandExecPanel && targetTaskId && !skipPipelineAutoScroll) ? targetTaskId : null;
  if (expandExecPanel) {
    executionExpandedByConv.set(draft.id, true);
    if (agentViewMode !== 'split') {
      agentViewMode = 'split';
      localStorage.setItem('super-agent.agentViewMode', 'split');
    }
  }
  lastApprovalsSig = '';
  lastInlineAlertsSig = '';
  lastExpandedDetailSig = '';
  lastPipelineControlsSig = '';
  lastExecCtaSig = '';
  lastDeliveryPanelSig = '';
  closeAllComposerPopovers();
  closeSlashPopover();
  closeMentionPopover();
  syncComposerModeControls(draft);
  renderAttachmentStrip(draft);
  eventStream = [];
  eventCursor = 0;
  seenEventIds.clear();
  liveStreamByTask.clear();
  liveStreamByRunTask.clear();
  prunePipelineUiCaches();
  // Seed existing messages as known so switching to history never replays entrance animation
  const existingKnown = knownMessageKeysByConv.get(draft.id);
  const alreadySeeded = Boolean(
    hydratedConversations.has(draft.id)
    && existingKnown
    && Array.isArray(draft.messages)
    && existingKnown.size >= draft.messages.length,
  );
  if (!alreadySeeded) {
    seedKnownMessageKeys(draft);
  }
  persistDrafts();
  displayDrafts({ skipAnimation: true, skipSidebarRender: sidebarSwitchedFast });
  renderEventLog();
  renderInspectorRunDetails(null);
  renderApprovals(null);
  restoreWorkspaceScroll(draft.id);
  if (expandExecPanel && targetTaskId && !skipPipelineAutoScroll) {
    const targetConvId = draft.id;
    requestAnimationFrame(() => {
      if (active !== targetConvId || currentView !== 'workspace') return;
      const detailEl = el('agent-detail');
      if (detailEl && !detailEl.closest('.hidden')) {
        detailEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    });
  }
  const runPromise = refreshActiveRun();
  void syncWorkspaceToDraft(draft);
  notifyPluginViewSubscribers({ type: 'host.context_changed', context: getCurrentPluginHostContext() });
  return runPromise;
}

function newDraft(opts = {}) {
  const forceFresh = Boolean(opts?.forceFresh);
  const targetRoot = opts?.projectRoot || projectInfo?.rootPath || null;
  let draft = forceFresh
    ? null
    : drafts.find(d => (
        !d.body.trim() &&
        !d.plan?.length &&
        !(d.messages?.length) &&
        (!targetRoot || !d.projectRoot || d.projectRoot === targetRoot)
      ));
  if (!draft) {
    draft = {
      id: crypto.randomUUID(),
      body: '',
      mentions: [],
      messages: [],
      projectRoot: targetRoot,
      created: new Date().toISOString(),
      orderTs: Date.now(),
    };
    drafts.unshift(draft);
  } else if (targetRoot) {
    draft.projectRoot = targetRoot;
  }
  switchView('workspace');
  openDraft(draft);
  el('draft').focus();
}

el('draft').oninput = () => {
  const draft = currentDraft();
  if (!draft) return;
  const isFollowUp = usesFollowUpInput(draft);
  if (isFollowUp) {
    draft.followUpText = el('draft').value;
  } else {
    draft.body = el('draft').value;
    delete draft.plan;
    delete draft.runId;
  }
  delete draft.error;
  delete draft.orchestrationError;
  bumpDraftVersion(draft.id);
  autoResizeTextarea();

  const currentVal = el('draft').value;
  syncSteerAnchorOnDraftInput(draft, currentVal);
  const pos = el('draft').selectionStart;
  const before = currentVal.slice(0, pos);
  const slashMatch = before.match(/^\/([^\s/]{0,28})$/);
  if (slashMatch) {
    closeMentionPopover();
    const term = slashMatch[1].toLowerCase();
    slashQuery = { slashPos: 0, term };
    slashCandidates = filterWithFuse(getSlashPool(), term, ['label', 'id', 'sub'], 16);
    slashIndex = 0;
    renderSlashPopover();
  } else {
    closeSlashPopover();
    const match = before.match(/(?:^|\s)@([^\s@]{0,40})$/);
    if (match) {
      const term = match[1].toLowerCase();
      const capturedAtPos = pos - match[1].length - 1;
      mentionQuery = { atPos: capturedAtPos, term };
      mentionCandidates = filterWithFuse(getMentionPool(), term, ['label', 'searchText', 'id'], 18);
      mentionIndex = 0;
      renderMentionPopover();
      void ensureWorkspaceFilesLoaded().then(() => {
        if (!mentionQuery || mentionQuery.atPos !== capturedAtPos || mentionQuery.term !== term) return;
        mentionCandidates = filterWithFuse(getMentionPool(), term, ['label', 'searchText', 'id'], 18);
        mentionIndex = 0;
        renderMentionPopover();
      });
    } else {
      closeMentionPopover();
    }
  }

  schedulePersistDrafts({ showHint: true });
  syncComposerInputControls(draft);
};

el('new').onclick = newDraft;

// ===== Modal Focus Guard, Global Keyboard & Menu Command Coordination =====
const IS_MAC_PLATFORM = /mac|iphone|ipad|ipod/i.test(
  String(navigator.platform || navigator.userAgent || ''),
);

function isPrimaryModifier(event) {
  if (IS_MAC_PLATFORM) return Boolean(event.metaKey && !event.ctrlKey && !event.altKey);
  return Boolean(event.ctrlKey && !event.metaKey && !event.altKey);
}

function isImeComposing(event) {
  return Boolean(event?.isComposing || event?.keyCode === 229);
}

function isElementVisibleForFocus(node) {
  return Boolean(
    node
    && node.isConnected
    && !node.closest?.('.hidden')
    && node.getClientRects?.().length > 0,
  );
}

function isFocusInsideOrBody(container) {
  const activeEl = document.activeElement;
  return Boolean(
    !activeEl
    || activeEl === document.body
    || activeEl === document.documentElement
    || (container && container.contains(activeEl)),
  );
}

function restoreModalFocusSafely(returnFocusEl) {
  if (!isElementVisibleForFocus(returnFocusEl)) return;
  try { returnFocusEl.focus({ preventScroll: true }); } catch {}
}

function getModalFocusables(container) {
  if (!container) return [];
  const selector = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  return [...container.querySelectorAll(selector)].filter(isElementVisibleForFocus);
}

function trapFocusInModal(container, event, { busy = false } = {}) {
  if (!container) return;
  const focusables = busy ? [] : getModalFocusables(container);
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  if (!focusables.length) {
    try { container.focus({ preventScroll: true }); } catch {}
    return;
  }
  const activeEl = document.activeElement;
  const idx = focusables.indexOf(activeEl);
  const nextIdx = event.shiftKey
    ? (idx <= 0 ? focusables.length - 1 : idx - 1)
    : (idx < 0 || idx >= focusables.length - 1 ? 0 : idx + 1);
  try { focusables[nextIdx].focus({ preventScroll: true }); } catch {}
}

function isBackdropVisible(id) {
  const node = el(id);
  return Boolean(node && !node.classList.contains('hidden'));
}

function isCommandPaletteOpen() {
  return isBackdropVisible('cmd-palette-backdrop');
}

function hasOtherModalOpen() {
  return Boolean(
    activeConfirmDialog
    || isBackdropVisible('confirm-dialog-backdrop')
    || isBackdropVisible('shortcuts-modal-backdrop')
    || activePluginResultDialog
    || isBackdropVisible('plugin-result-backdrop')
    || activeEditProjectModal
    || isBackdropVisible('project-edit-backdrop')
    || activeProjectModal
    || isBackdropVisible('project-modal-backdrop')
    || isBackdropVisible('templates-modal-backdrop'),
  );
}

function isTerminalTarget(target) {
  return Boolean(
    target?.closest?.('#ins-terminal, .xterm')
    || document.activeElement?.closest?.('#ins-terminal, .xterm'),
  );
}

function isEditableInputTarget(target) {
  const node = target instanceof Element ? target : document.activeElement;
  if (!node) return false;
  const tag = node.tagName;
  return Boolean(
    tag === 'INPUT'
    || tag === 'TEXTAREA'
    || tag === 'SELECT'
    || node.isContentEditable
    || node.closest?.('[contenteditable="true"]'),
  );
}

function isAppGlobalShortcutCombo(event) {
  if (event.shiftKey && event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
    return true;
  }
  if (!isPrimaryModifier(event) || event.shiftKey) return false;
  const k = String(event.key || '').toLowerCase();
  return k === 'n' || k === 'o' || k === 'b' || k === 'i' || k === 'j' || k === ',' || k === '/' || k === 'f';
}

function executeGlobalCommand(cmd) {
  if (!cmd) return false;
  if (hasOtherModalOpen()) {
    // Only Cmd/Ctrl+/ may close the shortcuts modal when it is the topmost open modal.
    if (
      cmd === 'toggle-shortcuts'
      && isBackdropVisible('shortcuts-modal-backdrop')
      && !activeConfirmDialog
      && !isBackdropVisible('confirm-dialog-backdrop')
    ) {
      layoutShell?.closeShortcutsModal({ restoreFocus: true });
      return true;
    }
    return false;
  }
  if (isCommandPaletteOpen()) {
    if (cmd === 'open-command-palette') {
      commandPalette.toggle();
      return true;
    }
    return false;
  }

  if (cmd === 'open-command-palette') {
    commandPalette.toggle();
    return true;
  }
  if (cmd === 'open-settings') {
    switchView(currentView === 'settings' ? 'workspace' : 'settings');
    return true;
  }
  if (cmd === 'new-thread') {
    newDraft();
    return true;
  }
  if (cmd === 'pick-project') {
    void openProjectModal('local');
    return true;
  }
  if (cmd === 'toggle-sidebar') {
    showSidebar(document.body.classList.contains('sidebar-collapsed'));
    return true;
  }
  if (cmd === 'toggle-inspector') {
    if (currentView !== 'settings') {
      showInspector(el('inspector').hidden);
      return true;
    }
    return false;
  }
  if (cmd === 'toggle-terminal') {
    if (currentView !== 'settings') {
      const insp = el('inspector');
      const termOpen = insp && !insp.hidden && !el('ins-terminal')?.classList.contains('hidden');
      if (termOpen) {
        showInspector(false);
      } else {
        showInspector(true);
        switchInspectorTab('terminal');
      }
      return true;
    }
    return false;
  }
  if (cmd === 'toggle-shortcuts') {
    layoutShell?.openShortcutsModal();
    return true;
  }
  return false;
}

// Capture-phase coordinator registered BEFORE createCommandPalette so modal/palette boundaries stay airtight
// without modifying ui/command-palette.js.
window.addEventListener('keydown', event => {
  if (isImeComposing(event)) return;
  const keyLower = String(event.key || '').toLowerCase();
  const isCmdOrCtrlK = (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && keyLower === 'k';

  // Protect macOS Ctrl+K inside terminal or editable inputs from being hijacked by command-palette.js
  if (!isCommandPaletteOpen() && IS_MAC_PLATFORM && event.ctrlKey && !event.metaKey && !event.altKey && keyLower === 'k') {
    if (isTerminalTarget(event.target) || isEditableInputTarget(event.target)) {
      event.stopImmediatePropagation();
      return;
    }
  }

  // When ANY modal other than Command Palette is open:
  // 1) Block Cmd/Ctrl+K from opening Command Palette
  // 2) Handle Escape (strictly topmost layer only) and Tab focus trapping
  // 3) Block other app global shortcuts from bleeding through
  if (hasOtherModalOpen()) {
    if (isCmdOrCtrlK) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      return;
    }

    // Strict topmost modal stack order: confirm > shortcuts > plugin-result > project-edit > project-modal > templates
    if (activeConfirmDialog || isBackdropVisible('confirm-dialog-backdrop')) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (activeConfirmDialog && !activeConfirmDialog.busy && typeof activeConfirmDialog.onCancel === 'function') {
          activeConfirmDialog.onCancel();
        }
        return;
      }
      if (event.key === 'Tab') {
        trapFocusInModal(el('confirm-dialog'), event, { busy: Boolean(activeConfirmDialog?.busy) });
        return;
      }
      if (isAppGlobalShortcutCombo(event)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
      return;
    }

    if (isBackdropVisible('shortcuts-modal-backdrop')) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        layoutShell?.closeShortcutsModal({ restoreFocus: true });
        return;
      }
      if (event.key === 'Tab') {
        trapFocusInModal(el('shortcuts-modal-backdrop')?.querySelector('.shortcuts-modal'), event);
        return;
      }
      if (isPrimaryModifier(event) && !event.shiftKey && event.key === '/') {
        if (!event.repeat) layoutShell?.closeShortcutsModal({ restoreFocus: true });
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        return;
      }
      if (isAppGlobalShortcutCombo(event)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
      return;
    }

    if (activePluginResultDialog || isBackdropVisible('plugin-result-backdrop')) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closePluginResultDialog({ restoreFocus: true });
        return;
      }
      if (event.key === 'Tab') {
        trapFocusInModal(el('plugin-result-dialog'), event);
        return;
      }
      if (isAppGlobalShortcutCombo(event)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
      return;
    }

    if (activeEditProjectModal || isBackdropVisible('project-edit-backdrop')) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeEditProjectModal({ restoreFocus: true });
        return;
      }
      if (event.key === 'Tab') {
        trapFocusInModal(el('project-edit-modal'), event);
        return;
      }
      if (isAppGlobalShortcutCombo(event)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
      return;
    }

    if (activeProjectModal || isBackdropVisible('project-modal-backdrop')) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (!projectCloneInProgress) closeProjectModal({ restoreFocus: true });
        return;
      }
      if (event.key === 'Tab') {
        trapFocusInModal(el('project-modal'), event, { busy: Boolean(projectCloneInProgress) });
        return;
      }
      if (isAppGlobalShortcutCombo(event)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
      return;
    }

    // Templates / Batch modal is open: block other app global shortcuts (keep its own Esc/inputs intact)
    if (isBackdropVisible('templates-modal-backdrop')) {
      if (isAppGlobalShortcutCombo(event)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
      return;
    }
  }

  // When Command Palette is open: allow Cmd/Ctrl+K (toggle closed), Tab/Shift+Tab (palette focus loop),
  // Ctrl+N/P (palette list navigation), and Esc; block all OTHER app global shortcuts from bleeding through!
  if (isCommandPaletteOpen()) {
    const isPaletteFocusTab = event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey;
    const isPaletteNavCtrlNP = event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
      && (keyLower === 'n' || keyLower === 'p');
    if (!isCmdOrCtrlK && !isPaletteFocusTab && !isPaletteNavCtrlNP && isAppGlobalShortcutCombo(event)) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    }
  }
}, true);

document.addEventListener('keydown', event => {
  if (isImeComposing(event)) return;
  if (hasOtherModalOpen() || isCommandPaletteOpen()) return;
  if (agentThreadReader?.isOpen?.() && event.shiftKey && event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.stopImmediatePropagation();
    return;
  }

  const inTerminal = isTerminalTarget(event.target);

  if (event.key === 'Escape') {
    if (inTerminal) return;
    // Let Tom Select close its own open dropdown first before touching any outer layer
    if (document.querySelector('.ts-wrapper.dropdown-active')) return;
    if (layoutShell?.isMoreMenuOpen?.()) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      layoutShell.closeMoreMenu({ restoreFocus: true });
      return;
    }
    if (openProjectMenuRoot) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeProjectActionMenu({ restoreFocus: true });
      return;
    }
    if (openMenuThreadId) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeThreadMenu({ restoreFocus: true });
      return;
    }
    for (const pair of COMPOSER_POPOVER_PAIRS) {
      const pop = el(pair.popId);
      if (pop && !pop.classList.contains('hidden')) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        closeComposerPopover(pair.popId, pair.btnId);
        const btn = el(pair.btnId);
        if (isElementVisibleForFocus(btn)) {
          try { btn.focus({ preventScroll: true }); } catch {}
        }
        return;
      }
    }
    if (isBackdropVisible('thread-find-bar')) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      const wasInFind = el('thread-find-bar')?.contains(document.activeElement);
      chatContext?.closeFindBar?.({ clear: true });
      if (wasInFind) {
        try { el('draft')?.focus({ preventScroll: true }); } catch {}
      }
      return;
    }
    if (layoutShell?.isThreadFilterOpen?.()) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      layoutShell.closeThreadFilter({ clear: true });
      return;
    }
    if (agentThreadReader?.isOpen?.()) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      cancelPendingSidebarSubthreadNav();
      agentThreadReader.close({ restoreFocus: true, restoreScroll: true });
      return;
    }
    if (sidebarSubthreadNavPending) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      cancelPendingSidebarSubthreadNav();
      return;
    }
    if (currentView === 'settings') {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      switchView('workspace');
    }
    return;
  }

  if (event.repeat) return;
  if (!isPrimaryModifier(event) || event.shiftKey) return;

  const keyLower = String(event.key || '').toLowerCase();
  const cmdMap = {
    n: 'new-thread',
    o: 'pick-project',
    b: 'toggle-sidebar',
    i: 'toggle-inspector',
    j: 'toggle-terminal',
    ',': 'open-settings',
  };
  const cmd = cmdMap[keyLower];
  if (!cmd) return;
  event.preventDefault();
  event.stopPropagation();
  executeGlobalCommand(cmd);
});

// ===== Event Replay + Live Push =====
function ingestEvent(evt) {
  if (!evt || seenEventIds.has(evt.eventId)) return;
  seenEventIds.add(evt.eventId);
  eventStream.push(evt);
  if (evt.seq > eventCursor) eventCursor = evt.seq;
  agentThreadReader?.ingestLiveEvent?.(evt);

  const curDraft = currentDraft();
  const curConvId = curDraft?.id || '';
  const curRunId = getDisplayedRunId(curDraft) || '';
  const evtRunId = evt.runId || curRunId || '';
  const matchesCurrentRun = Boolean(evtRunId && curRunId && evtRunId === curRunId);

  if (evt.type === 'task.updated' && evt.taskId && evt.payload?.state === 'RUNNING') {
    if (evtRunId) liveStreamByRunTask.delete(makeRunTaskKey(evtRunId, evt.taskId));
    if (matchesCurrentRun) {
      liveStreamByTask.delete(evt.taskId);
      for (const pre of document.querySelectorAll(`[data-task-console="${CSS.escape(evt.taskId)}"]`)) {
        if ((pre.dataset.runId || '') !== curRunId || (pre.dataset.convId || '') !== curConvId) continue;
        const wrap = pre.closest('.task-console-wrap, .pipeline-console-wrap');
        const jumpBtn = wrap?.querySelector('.task-jump-latest') || null;
        const copyBtn = wrap?.querySelector('.task-copy-btn, .pipeline-copy-btn') || null;
        const stateKey = pre.dataset.consoleStateKey || '';
        if (stateKey) {
          updateTaskConsoleOutput(pre, jumpBtn, copyBtn, stateKey, 'Agent 执行中，等待实时输出…', { isPlaceholder: true });
        } else {
          pre.textContent = '';
        }
        if (pre.closest('.pipeline-console-wrap')) {
          pre.closest('.pipeline-console-wrap').classList.add('hidden');
        }
      }
    }
  }

  if (evt.type === 'message.delta' && evt.taskId && typeof evt.payload?.text === 'string') {
    const rtKey = makeRunTaskKey(evtRunId, evt.taskId);
    const prevStream = liveStreamByRunTask.get(rtKey)
      ?? (matchesCurrentRun ? (liveStreamByTask.get(evt.taskId) || '') : '');
    const nextText = (prevStream + evt.payload.text).slice(-60000);
    if (evtRunId) setRunTaskLiveStream(rtKey, nextText);
    if (matchesCurrentRun) {
      liveStreamByTask.set(evt.taskId, nextText);
      // Stream smoothly into active console & roster snippet without full DOM rebuild (strictly run+conv scoped!)
      let updatedVisibleGrid = false;
      for (const pre of document.querySelectorAll(`[data-task-console="${CSS.escape(evt.taskId)}"]`)) {
        if ((pre.dataset.runId || '') !== curRunId || (pre.dataset.convId || '') !== curConvId) continue;
        if (nextText.trim()) pre.closest('.pipeline-console-wrap')?.classList.remove('hidden');
        const wrap = pre.closest('.task-console-wrap, .pipeline-console-wrap');
        const jumpBtn = wrap?.querySelector('.task-jump-latest') || null;
        const copyBtn = wrap?.querySelector('.task-copy-btn, .pipeline-copy-btn') || null;
        const stateKey = pre.dataset.consoleStateKey || '';
        if (stateKey) {
          if (stateKey.startsWith('grid::')) updatedVisibleGrid = true;
          updateTaskConsoleOutput(pre, jumpBtn, copyBtn, stateKey, nextText, {
            isPlaceholder: false,
            isStreamingDelta: true,
          });
        } else {
          const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 48;
          pre.classList.remove('empty');
          pre.textContent = nextText;
          if (nearBottom) pre.scrollTop = pre.scrollHeight;
        }
      }
      // If the parallel card is currently hidden by a filter, preserve its detached reading state & track unread deltas
      if (!updatedVisibleGrid && curConvId && curRunId) {
        const hiddenGridKey = `grid::${makeTaskDomKey(curConvId, curRunId, evt.taskId)}`;
        const hiddenState = taskConsoleScrollState.get(hiddenGridKey);
        if (hiddenState && !hiddenState.followBottom) {
          hiddenState.unreadCount += 1;
          hiddenState.lastTextLen = nextText.length;
          hiddenState.touchedAt = Date.now();
        }
      }
      const lastLine = nextText.trim().split('\n').pop() || '';
      for (const sn of document.querySelectorAll(`[data-task-snippet="${CSS.escape(evt.taskId)}"]`)) {
        if ((sn.dataset.runId || '') !== curRunId || (sn.dataset.convId || '') !== curConvId) continue;
        sn.textContent = lastLine.slice(0, 110);
      }
    }
  }
}

function ensureLiveTurnState(conversationId) {
  let state = liveTurnByConv.get(conversationId);
  if (!state) {
    state = {
      startedAt: replyingStartedAt.get(conversationId) || Date.now(),
      stageLabel: '正在连接主 Agent…',
      action: null,
      steps: [],
      workLogEvents: [],
      thought: '',
      replyText: '',
      thoughtOpen: true,
      quotaWait: null,
      quotaWaitLabel: '',
    };
    liveTurnByConv.set(conversationId, state);
  }
  return state;
}

function makeQuotaSvgIcon(kind) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const add = (tag, attrs) => {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    svg.append(n);
  };
  if (kind === 'clock') {
    add('circle', { cx: 8, cy: 8, r: 5.5 });
    add('path', { d: 'M8 4.8v3.4l2.3 1.4' });
  } else if (kind === 'stop') {
    add('rect', { x: 4.2, y: 4.2, width: 7.6, height: 7.6, rx: 1.4 });
  }
  return svg;
}

async function syncLiveMainQuotaWaitStatesOnce() {
  if (typeof window.desktop?.getMainQuotaWaitStates !== 'function') return [];
  try {
    const entries = await window.desktop.getMainQuotaWaitStates();
    if (!Array.isArray(entries)) return [];
    const seenConvIds = new Set();
    for (const item of entries) {
      if (!item || typeof item !== 'object' || !item.conversationId) continue;
      const cleanQw = sanitizeQuotaWaitUi(item);
      if (!cleanQw || !cleanQw.waitId) continue;
      seenConvIds.add(item.conversationId);
      const existing = liveQuotaWaitByConv.get(item.conversationId) || null;
      if (existing?.seq && cleanQw.seq && cleanQw.seq < existing.seq) continue;
      liveQuotaWaitByConv.set(item.conversationId, {
        ...cleanQw,
        runId: item.runId || cleanQw.runId || null,
        label: typeof item.label === 'string' ? item.label : '',
        updatedAt: Date.now(),
      });
      const st = ensureLiveTurnState(item.conversationId);
      st.quotaWait = cleanQw;
      st.quotaWaitLabel = typeof item.label === 'string' ? item.label : '';
      const targetDraft = drafts.find(d => d.id === item.conversationId);
      if (targetDraft) targetDraft.quotaWait = cleanQw;
    }
    for (const [convId, prev] of [...liveQuotaWaitByConv.entries()]) {
      if (!seenConvIds.has(convId) && prev?.waitId) {
        liveQuotaWaitByConv.delete(convId);
        const st = liveTurnByConv.get(convId);
        if (st) {
          st.quotaWait = null;
          st.quotaWaitLabel = '';
        }
        const targetDraft = drafts.find(d => d.id === convId);
        if (targetDraft) targetDraft.quotaWait = null;
      }
    }
    const cur = currentDraft();
    if (cur) {
      renderLiveConversationTurn(cur);
      renderExecSummaryAndAlerts(cur, getDisplayedRunTasks(cur), getDisplayedRunId(cur));
    }
    scheduleSidebarRender();
    scheduleQuotaCountdownTick();
    return entries;
  } catch {
    return [];
  }
}

function applyLiveStreamEvent(evt) {
  const state = ensureLiveTurnState(evt.conversationId);
  if (evt.kind === 'reset') {
    state.thought = '';
    state.replyText = '';
    state.action = null;
    state.steps = [];
    state.workLogEvents = [];
    state.stageLabel = '正在重新整理响应…';
    return;
  }
  if (evt.kind === 'stage') {
    if ('quotaWait' in evt) {
      const targetDraft = drafts.find(d => d.id === evt.conversationId);
      const existing = liveQuotaWaitByConv.get(evt.conversationId) || null;
      const cleanQw = sanitizeQuotaWaitUi(evt.quotaWait);

      if (cleanQw) {
        // Reject stale or out-of-order active quotaWait events (old seq or non-latest historical run)
        if (existing?.seq && cleanQw.seq && cleanQw.seq < existing.seq) {
          return;
        }
        const incomingRunId = evt.runId || cleanQw.runId || null;
        const latestRunId = targetDraft ? getLatestConversationRunId(targetDraft) : null;
        if (incomingRunId && latestRunId && incomingRunId !== latestRunId && existing?.runId === latestRunId) {
          return;
        }
        const mergedQw = {
          ...cleanQw,
          runId: incomingRunId,
        };
        state.quotaWait = mergedQw;
        state.quotaWaitLabel = typeof evt.label === 'string' ? evt.label.trim() : '';
        state.quotaWaitError = '';
        liveQuotaWaitByConv.set(evt.conversationId, {
          ...mergedQw,
          label: state.quotaWaitLabel,
          updatedAt: Date.now(),
        });
        if (targetDraft) targetDraft.quotaWait = mergedQw;
      } else {
        // Reject late-arriving old clear events whose clearedWaitId or turnId does NOT match the active wait!
        const clearedWaitId = typeof evt.clearedWaitId === 'string' && evt.clearedWaitId.trim() ? evt.clearedWaitId.trim() : null;
        const clearedTurnId = typeof evt.turnId === 'string' && evt.turnId.trim() ? evt.turnId.trim() : null;
        if (existing) {
          if (clearedWaitId && existing.waitId && clearedWaitId !== existing.waitId) {
            return;
          }
          if (clearedTurnId && existing.turnId && clearedTurnId !== existing.turnId) {
            return;
          }
          if (!clearedWaitId && !clearedTurnId && existing.waitId && evt.runId && existing.runId && evt.runId !== existing.runId) {
            return;
          }
        }
        state.quotaWait = null;
        state.quotaWaitLabel = '';
        state.quotaWaitError = '';
        liveQuotaWaitByConv.delete(evt.conversationId);
        if (targetDraft) targetDraft.quotaWait = null;
      }
      scheduleSidebarRender();
      scheduleQuotaCountdownTick();
      if (targetDraft && currentDraft()?.id === targetDraft.id) {
        renderExecSummaryAndAlerts(targetDraft, getDisplayedRunTasks(targetDraft), getDisplayedRunId(targetDraft));
      }
    }
    if (typeof evt.label === 'string' && evt.label.trim()) {
      state.stageLabel = evt.label.trim();
    }
    return;
  }
  if (evt.kind === 'thought' && typeof evt.delta === 'string') {
    state.thought = (state.thought + evt.delta).slice(-20000);
    return;
  }
  if (evt.kind === 'tool') {
    const label = String(evt.toolName || 'tool');
    const stepId = evt.toolCallId || label;
    const status = evt.phase === 'started' ? 'active' : evt.phase === 'failed' ? 'failed' : 'done';
    const existing = state.steps.find(s => s.id === stepId);
    if (existing) {
      existing.status = status;
      existing.label = label;
    } else {
      state.steps.push({ id: stepId, label, status });
      if (state.steps.length > 8) state.steps = state.steps.slice(-8);
    }
    if (!Array.isArray(state.workLogEvents)) state.workLogEvents = [];
    state.workLogEvents.push({
      kind: 'tool',
      phase: evt.phase || 'started',
      toolCallId: evt.toolCallId || null,
      toolName: label,
      toolKind: evt.toolKind || null,
      locations: Array.isArray(evt.locations) ? evt.locations : [],
      ts: Date.now(),
    });
    if (state.workLogEvents.length > 80) state.workLogEvents = state.workLogEvents.slice(-80);
    return;
  }
  if (evt.kind === 'permission') {
    if (!Array.isArray(state.workLogEvents)) state.workLogEvents = [];
    const permStatus = evt.status || evt.phase || 'auto_approved';
    state.workLogEvents.push({
      kind: 'permission',
      phase: evt.phase || permStatus,
      status: permStatus,
      toolName: evt.toolName || evt.summary || '权限检查',
      summary: evt.summary || '',
      actionKind: evt.actionKind || evt.kindLabel || null,
      reason: evt.reason || '',
      ts: Date.now(),
    });
    if (state.workLogEvents.length > 80) state.workLogEvents = state.workLogEvents.slice(-80);
    return;
  }
  if (evt.kind === 'plan' && Array.isArray(evt.entries)) {
    state.steps = evt.entries.slice(0, 8).map((entry, idx) => ({
      id: `plan-${idx}`,
      label: String(entry.content || ''),
      status: entry.status === 'completed' ? 'done' : entry.status === 'in_progress' ? 'active' : 'pending',
    }));
    return;
  }
  if (evt.kind === 'reply') {
    if (typeof evt.text === 'string') state.replyText = evt.text;
    if (evt.action) state.action = evt.action;
    return;
  }
  if (evt.kind === 'reply_delta' && typeof evt.delta === 'string') {
    state.replyText = (state.replyText + evt.delta).slice(-60000);
  }
}

function scheduleLiveTurnRender() {
  if (liveTurnRenderTimer) return;
  const useRaf = typeof requestAnimationFrame === 'function';
  if (useRaf) {
    liveTurnRenderTimer = requestAnimationFrame(() => {
      liveTurnRenderTimer = null;
      const cur = currentDraft();
      if (cur) renderLiveConversationTurn(cur);
    });
  } else {
    liveTurnRenderTimer = setTimeout(() => {
      liveTurnRenderTimer = null;
      const cur = currentDraft();
      if (cur) renderLiveConversationTurn(cur);
    }, 16);
  }
}

function scheduleCanvasLiveStreamUpdate(conversationId) {
  if (!conversationId) return;
  pendingCanvasStreamConvs.add(conversationId);
  if (canvasLiveRenderTimer) return;
  const flush = () => {
    canvasLiveRenderTimer = null;
    if (currentView !== 'canvas' || !conversationCanvas) {
      pendingCanvasStreamConvs.clear();
      return;
    }
    const ids = [...pendingCanvasStreamConvs];
    pendingCanvasStreamConvs.clear();
    for (const cid of ids) {
      conversationCanvas.updateLiveStream(cid, liveTurnByConv.get(cid) || null);
    }
  };
  if (typeof requestAnimationFrame === 'function') {
    canvasLiveRenderTimer = requestAnimationFrame(flush);
  } else {
    canvasLiveRenderTimer = setTimeout(flush, 16);
  }
}

function ensureLiveTurnDomSkeleton(box) {
  if (box._liveInit) return box;
  box._liveInit = true;

  const head = document.createElement('div');
  head.className = 'live-turn-head';
  const dot = document.createElement('span');
  dot.className = 'live-turn-dot';
  dot.setAttribute('aria-hidden', 'true');
  const stage = document.createElement('span');
  stage.className = 'live-turn-stage';
  const elapsed = document.createElement('span');
  elapsed.className = 'live-turn-elapsed';
  head.append(dot, stage, elapsed);

  // Restrained main-session Codex Quota-Wait Card (local-clock text-only countdown)
  const quotaCard = document.createElement('div');
  quotaCard.id = 'live-turn-quota-card';
  quotaCard.className = 'quota-wait-banner live-quota-card hidden';
  quotaCard.setAttribute('role', 'status');
  quotaCard.setAttribute('aria-live', 'polite');

  const quotaMain = document.createElement('div');
  quotaMain.className = 'quota-wait-main';
  const quotaIconWrap = document.createElement('span');
  quotaIconWrap.className = 'quota-wait-icon';
  quotaIconWrap.append(makeQuotaSvgIcon('clock'));
  const quotaTextWrap = document.createElement('div');
  quotaTextWrap.className = 'quota-wait-text';
  const quotaTitle = document.createElement('div');
  quotaTitle.className = 'quota-wait-title';
  const quotaDetail = document.createElement('div');
  quotaDetail.className = 'quota-wait-detail';
  quotaDetail.dataset.quotaCountdown = '1';
  const quotaError = document.createElement('div');
  quotaError.id = 'live-turn-quota-error';
  quotaError.className = 'quota-wait-inline-err hidden';
  quotaTextWrap.append(quotaTitle, quotaDetail, quotaError);
  quotaMain.append(quotaIconWrap, quotaTextWrap);

  const quotaActions = document.createElement('div');
  quotaActions.className = 'quota-wait-actions';
  const quotaCancelBtn = document.createElement('button');
  quotaCancelBtn.type = 'button';
  quotaCancelBtn.id = 'live-quota-cancel-btn';
  quotaCancelBtn.className = 'btn-danger-ghost small quota-wait-cancel-btn';
  quotaCancelBtn.title = '取消自动恢复并停止当前主会话任务';
  quotaCancelBtn.append(makeQuotaSvgIcon('stop'), document.createTextNode('取消自动恢复（停止当前任务）'));
  const quotaAnalyticsBtn = document.createElement('button');
  quotaAnalyticsBtn.type = 'button';
  quotaAnalyticsBtn.id = 'live-quota-analytics-btn';
  quotaAnalyticsBtn.className = 'btn-ghost small quota-wait-stats-btn';
  quotaAnalyticsBtn.title = '前往统计页查看（不会自动查询额度）';
  quotaAnalyticsBtn.textContent = '查看额度统计';
  quotaAnalyticsBtn.addEventListener('click', () => {
    switchView('analytics');
  });
  quotaActions.append(quotaCancelBtn, quotaAnalyticsBtn);
  quotaCard.append(quotaMain, quotaActions);

  const worklogSlot = document.createElement('div');
  worklogSlot.className = 'live-worklog-slot hidden';

  const stepsSlot = document.createElement('div');
  stepsSlot.className = 'live-turn-steps hidden';

  const thoughtDetails = document.createElement('details');
  thoughtDetails.className = 'live-thought-box hidden';
  thoughtDetails.open = true;
  const thoughtSummary = document.createElement('summary');
  thoughtSummary.textContent = '思考过程';
  const thoughtPre = document.createElement('pre');
  thoughtPre.className = 'live-thought-body';
  thoughtDetails.append(thoughtSummary, thoughtPre);
  thoughtDetails.ontoggle = () => {
    const cur = currentDraft();
    const st = cur ? liveTurnByConv.get(cur.id) : null;
    if (st) st.thoughtOpen = thoughtDetails.open;
  };

  const bodyWrap = document.createElement('div');
  bodyWrap.className = 'live-turn-body assistant-body markdown-body hidden';
  const bodyMd = document.createElement('div');
  bodyMd.className = 'live-turn-md';
  const placeholder = document.createElement('span');
  placeholder.className = 'live-turn-placeholder hidden';
  placeholder.textContent = '正在生成子任务执行计划…';
  const cursor = document.createElement('span');
  cursor.className = 'live-stream-cursor hidden';
  cursor.setAttribute('aria-hidden', 'true');
  bodyWrap.append(bodyMd, placeholder, cursor);

  box.replaceChildren(head, quotaCard, worklogSlot, stepsSlot, thoughtDetails, bodyWrap);
  box._dotEl = dot;
  box._stageEl = stage;
  box._elapsedEl = elapsed;
  box._quotaCard = quotaCard;
  box._quotaTitleEl = quotaTitle;
  box._quotaDetailEl = quotaDetail;
  box._quotaErrorEl = quotaError;
  box._quotaCancelBtn = quotaCancelBtn;
  box._lastQuotaSig = '';
  box._worklogSlot = worklogSlot;
  box._stepsSlot = stepsSlot;
  box._thoughtDetails = thoughtDetails;
  box._thoughtPre = thoughtPre;
  box._bodyWrap = bodyWrap;
  box._bodyMd = bodyMd;
  box._placeholderEl = placeholder;
  box._cursorEl = cursor;
  box._lastWorklogSig = '';
  box._lastStepsSig = '';
  box._lastThoughtText = '';
  box._lastReplyText = null;
  box._lastElapsedStart = '';
  return box;
}

function resetLiveTurnDomSkeleton(box) {
  cancelLiveTurnScrollFollow();
  if (!box) return;
  box.classList.add('hidden');
  box.classList.remove('has-quota-wait', 'is-quota-waiting', 'is-quota-slot', 'is-quota-resuming');
  if (box._quotaCard) {
    box._quotaCard.classList.add('hidden');
    box._quotaCard.classList.remove('is-waiting', 'is-waiting-slot', 'is-resuming');
  }
  if (box._quotaDetailEl) {
    delete box._quotaDetailEl.dataset.quotaResetAt;
    delete box._quotaDetailEl.dataset.quotaStatus;
    box._quotaDetailEl.textContent = '';
  }
  if (box._quotaErrorEl) {
    box._quotaErrorEl.textContent = '';
    box._quotaErrorEl.classList.add('hidden');
  }
  if (box._quotaCancelBtn) {
    box._quotaCancelBtn.onclick = null;
    box._quotaCancelBtn.disabled = false;
  }
  box._lastQuotaSig = '';
  if (box._worklogSlot) {
    box._worklogSlot.classList.add('hidden');
    if (box._worklogSlot.childNodes.length) box._worklogSlot.replaceChildren();
  }
  if (box._stepsSlot) {
    box._stepsSlot.classList.add('hidden');
    if (box._stepsSlot.childNodes.length) box._stepsSlot.replaceChildren();
  }
  if (box._thoughtDetails) box._thoughtDetails.classList.add('hidden');
  if (box._thoughtPre && box._thoughtPre.textContent) box._thoughtPre.textContent = '';
  if (box._bodyWrap) box._bodyWrap.classList.add('hidden');
  if (box._bodyMd) {
    delete box._bodyMd._mdLastRaw;
    delete box._bodyMd._mdLastStreaming;
    if (box._bodyMd.childNodes.length) box._bodyMd.replaceChildren();
  }
  if (box._placeholderEl) box._placeholderEl.classList.add('hidden');
  if (box._cursorEl) box._cursorEl.classList.add('hidden');
  if (box._elapsedEl) {
    delete box._elapsedEl.dataset.elapsedStart;
    box._elapsedEl.textContent = '';
  }
  box._lastWorklogSig = '';
  box._lastStepsSig = '';
  box._lastThoughtText = '';
  box._lastReplyText = null;
  box._lastElapsedStart = '';
  box._lastAnchorLiveSig = '';
  box._lastConvId = null;
}

function renderLiveConversationTurn(draft) {
  const box = el('conversation-live-turn');
  if (!box) return;
  if (!draft) {
    resetLiveTurnDomSkeleton(box);
    return;
  }

  const replying = isDraftReplying(draft);
  const mainQuotaWait = getEffectiveMainQuotaWait(draft);
  if (!replying && !mainQuotaWait) {
    liveTurnByConv.delete(draft.id);
    const wasVisible = !box.classList.contains('hidden');
    resetLiveTurnDomSkeleton(box);
    scheduleQuotaCountdownTick();
    if (wasVisible && currentView === 'workspace' && active === draft.id) {
      renderChatAnchors(draft);
    }
    return;
  }

  const state = liveTurnByConv.get(draft.id);
  const effective = state || ensureLiveTurnState(draft.id);
  const activeQuotaWait = mainQuotaWait || sanitizeQuotaWaitUi(effective.quotaWait);
  const scroller = el('timeline-scroll');
  const page = turnPageByConv.get(draft.id);
  const onTailPage = !page || page.mode === 'tail';
  if (!onTailPage || isViewingHistoricalRun(draft)) {
    cancelLiveTurnScrollFollow();
    box.classList.add('hidden');
    scheduleQuotaCountdownTick();
    return;
  }
  const canAutoFollow = Boolean(
    scroller
    && !pendingScrollRestoreConvId
    && currentView === 'workspace'
    && active === draft.id
  );
  const followAlreadyArmed = Boolean(
    canAutoFollow
    && liveTurnScrollRaf !== null
    && liveTurnFollowConvId === draft.id
  );
  const wasNearBottom = followAlreadyArmed || (canAutoFollow && isTimelineNearBottom(scroller));

  ensureLiveTurnDomSkeleton(box);
  let anyDomChanged = false;
  if (box._lastConvId !== draft.id) {
    cancelLiveTurnScrollFollow();
    box._lastWorklogSig = '';
    box._lastStepsSig = '';
    box._lastThoughtText = '';
    box._lastReplyText = null;
    box._lastElapsedStart = '';
    box._lastAnchorLiveSig = '';
    box._lastConvId = draft.id;
    delete box._bodyMd._mdLastRaw;
    delete box._bodyMd._mdLastStreaming;
    anyDomChanged = true;
  }

  const quotaPres = activeQuotaWait
    ? (window.SuperAgentSidebar?.buildQuotaWaitPresentation?.(activeQuotaWait) || null)
    : null;
  const isWaitingWithoutPulse = Boolean(activeQuotaWait && (activeQuotaWait.status === 'waiting' || activeQuotaWait.status === 'waiting_slot'));
  box.classList.toggle('has-quota-wait', Boolean(activeQuotaWait && quotaPres));
  box.classList.toggle('is-quota-waiting', Boolean(activeQuotaWait?.status === 'waiting'));
  box.classList.toggle('is-quota-slot', Boolean(activeQuotaWait?.status === 'waiting_slot'));
  box.classList.toggle('is-quota-resuming', Boolean(activeQuotaWait?.status === 'resuming'));

  const nextStage = quotaPres
    ? quotaPres.title
    : (effective.stageLabel || '正在思考…');
  if (box._stageEl.textContent !== nextStage) {
    box._stageEl.textContent = nextStage;
    anyDomChanged = true;
  }
  const startedIso = new Date(effective.startedAt || Date.now()).toISOString();
  if (box._lastElapsedStart !== startedIso) {
    box._lastElapsedStart = startedIso;
    box._elapsedEl.dataset.elapsedStart = startedIso;
    box._elapsedEl.textContent = formatElapsed(startedIso, null);
    anyDomChanged = true;
  }

  const quotaInlineErr = String(effective.quotaWaitError || '');
  const quotaSig = activeQuotaWait
    ? JSON.stringify([
      draft.id,
      activeQuotaWait.waitId || '',
      activeQuotaWait.status,
      activeQuotaWait.resetAt || '',
      Boolean(activeQuotaWait.affectsRunTasks),
      quotaInlineErr,
    ])
    : '';
  if (box._lastQuotaSig !== quotaSig) {
    box._lastQuotaSig = quotaSig;
    anyDomChanged = true;
    if (!activeQuotaWait || !quotaPres) {
      box._quotaCard.classList.add('hidden');
      box._quotaCard.classList.remove('is-waiting', 'is-waiting-slot', 'is-resuming');
      delete box._quotaDetailEl.dataset.quotaResetAt;
      delete box._quotaDetailEl.dataset.quotaStatus;
      box._quotaDetailEl.textContent = '';
      if (box._quotaErrorEl) {
        box._quotaErrorEl.textContent = '';
        box._quotaErrorEl.classList.add('hidden');
      }
      box._quotaCancelBtn.onclick = null;
      box._quotaCancelBtn.disabled = false;
    } else {
      box._quotaCard.classList.remove('hidden', 'is-waiting', 'is-waiting-slot', 'is-resuming');
      box._quotaCard.classList.add(
        activeQuotaWait.status === 'waiting_slot'
          ? 'is-waiting-slot'
          : (activeQuotaWait.status === 'resuming' ? 'is-resuming' : 'is-waiting'),
      );
      box._quotaTitleEl.textContent = quotaPres.title;
      box._quotaDetailEl.dataset.quotaResetAt = activeQuotaWait.resetAt || '';
      box._quotaDetailEl.dataset.quotaStatus = activeQuotaWait.status;
      box._quotaDetailEl.textContent = quotaPres.detailText;
      if (box._quotaErrorEl) {
        box._quotaErrorEl.textContent = quotaInlineErr;
        box._quotaErrorEl.classList.toggle('hidden', !quotaInlineErr);
      }
      const affectsRunTasks = Boolean(activeQuotaWait.affectsRunTasks);
      const cancelBtnLabel = affectsRunTasks
        ? '取消自动恢复（将停止本轮全部任务）'
        : '取消自动恢复（停止当前任务）';
      box._quotaCancelBtn.title = affectsRunTasks
        ? '取消自动恢复并将停止当前运行轮次中的全部活动任务'
        : '取消自动恢复并停止当前主会话任务';
      const btnLast = box._quotaCancelBtn.lastChild;
      if (btnLast && btnLast.nodeType === 3 && btnLast.nodeValue !== cancelBtnLabel) {
        btnLast.nodeValue = cancelBtnLabel;
      }
      box._quotaCancelBtn.disabled = false;
      const capturedConvId = draft.id;
      const capturedWaitId = activeQuotaWait.waitId || '';
      const capturedRunId = activeQuotaWait.runId || null;
      const capturedTurnId = activeQuotaWait.turnId || null;
      box._quotaCancelBtn.onclick = async () => {
        const cur = currentDraft();
        const curQw = getEffectiveMainQuotaWait(cur);
        if (
          !cur
          || cur.id !== capturedConvId
          || !capturedWaitId
          || !curQw
          || curQw.waitId !== capturedWaitId
          || (capturedTurnId && curQw.turnId && curQw.turnId !== capturedTurnId)
        ) {
          const stNow = liveTurnByConv.get(capturedConvId);
          if (stNow) {
            stNow.quotaWaitError = '当前额度等待已变化或已结束，已拦截过期操作。';
            box._lastQuotaSig = '';
            renderLiveConversationTurn(cur);
          }
          showSaveStatus('当前额度等待已变化或已结束，已忽略过期操作', { duration: 2200 });
          return;
        }
        box._quotaCancelBtn.disabled = true;
        try {
          const res = await window.desktop.cancelMainQuotaWait({
            conversationId: capturedConvId,
            waitId: capturedWaitId,
            runId: capturedRunId,
            turnId: capturedTurnId,
          });
          clearConversationReplyingState(capturedConvId, cur);
          if (res?.queue) cur.queue = res.queue;
          if (Array.isArray(res?.steers)) cur.steers = mergeSteersById(cur.steers, res.steers);
          if (res?.execution) cur.execution = res.execution;
          showSaveStatus(
            res?.affectsRunTasks ? '已取消自动恢复并停止本轮任务' : '已取消自动恢复并停止当前任务',
            { duration: 2000 },
          );
          persistDrafts();
          displayDrafts({ skipAnimation: true });
          await refreshActiveRun();
        } catch (err) {
          const msg = cleanIpcError(err, '取消自动恢复失败');
          const stNow = liveTurnByConv.get(capturedConvId);
          if (stNow) {
            stNow.quotaWaitError = msg;
            box._lastQuotaSig = '';
            renderLiveConversationTurn(currentDraft());
          }
          showSaveStatus(msg, { duration: 2600 });
          void syncLiveMainQuotaWaitStatesOnce();
        } finally {
          if (box._quotaCancelBtn) box._quotaCancelBtn.disabled = false;
        }
      };
    }
    scheduleQuotaCountdownTick();
  }

  const workLogEvents = Array.isArray(effective.workLogEvents) ? effective.workLogEvents : [];
  const hasWorkLog = workLogEvents.length > 0;
  if (hasWorkLog) {
    const lastEv = workLogEvents[workLogEvents.length - 1];
    const wlSig = `${workLogEvents.length}:${lastEv?.kind || ''}:${lastEv?.phase || ''}:${lastEv?.status || ''}:${lastEv?.toolName || ''}`;
    if (wlSig !== box._lastWorklogSig) {
      box._lastWorklogSig = wlSig;
      anyDomChanged = true;
      const wlNode = buildWorkLogNode(workLogEvents, {
        isRunning: true,
        key: `live:${draft.id}`,
      });
      if (wlNode) {
        box._worklogSlot.replaceChildren(wlNode);
        box._worklogSlot.classList.remove('hidden');
      } else {
        box._worklogSlot.classList.add('hidden');
        box._worklogSlot.replaceChildren();
      }
    }
  } else if (box._lastWorklogSig) {
    box._lastWorklogSig = '';
    anyDomChanged = true;
    box._worklogSlot.classList.add('hidden');
    if (box._worklogSlot.childNodes.length) box._worklogSlot.replaceChildren();
  }

  if (!hasWorkLog && effective.steps.length > 0) {
    const stepsSig = effective.steps.map(s => `${s.id}:${s.status}:${s.label}`).join('|');
    if (stepsSig !== box._lastStepsSig) {
      box._lastStepsSig = stepsSig;
      anyDomChanged = true;
      box._stepsSlot.replaceChildren(...effective.steps.map(s => {
        const chip = document.createElement('span');
        chip.className = `live-step-chip ${s.status || ''}`.trim();
        const statusDot = document.createElement('span');
        statusDot.className = 'live-step-dot';
        statusDot.setAttribute('aria-hidden', 'true');
        const text = document.createElement('span');
        text.textContent = s.label;
        chip.append(statusDot, text);
        return chip;
      }));
    }
    if (box._stepsSlot.classList.contains('hidden')) {
      box._stepsSlot.classList.remove('hidden');
      anyDomChanged = true;
    }
  } else if (box._lastStepsSig || !box._stepsSlot.classList.contains('hidden')) {
    box._lastStepsSig = '';
    anyDomChanged = true;
    box._stepsSlot.classList.add('hidden');
    if (box._stepsSlot.childNodes.length) box._stepsSlot.replaceChildren();
  }

  let thoughtChanged = false;
  if (effective.thought) {
    if (box._thoughtDetails.classList.contains('hidden')) {
      box._thoughtDetails.classList.remove('hidden');
      anyDomChanged = true;
    }
    const wantOpen = effective.thoughtOpen !== false;
    if (box._thoughtDetails.open !== wantOpen) {
      box._thoughtDetails.open = wantOpen;
      anyDomChanged = true;
    }
    if (box._lastThoughtText !== effective.thought) {
      box._lastThoughtText = effective.thought;
      box._thoughtPre.textContent = effective.thought;
      thoughtChanged = true;
      anyDomChanged = true;
    }
  } else if (!box._thoughtDetails.classList.contains('hidden')) {
    box._lastThoughtText = '';
    box._thoughtDetails.classList.add('hidden');
    if (box._thoughtPre.textContent) box._thoughtPre.textContent = '';
    anyDomChanged = true;
  }

  if (effective.replyText) {
    if (box._bodyWrap.classList.contains('hidden')) {
      box._bodyWrap.classList.remove('hidden');
      anyDomChanged = true;
    }
    box._placeholderEl.classList.add('hidden');
    box._cursorEl.classList.toggle('hidden', isWaitingWithoutPulse);
    if (box._lastReplyText !== effective.replyText) {
      box._lastReplyText = effective.replyText;
      anyDomChanged = true;
      if (typeof window.renderSafeMarkdownInto === 'function') {
        window.renderSafeMarkdownInto(box._bodyMd, effective.replyText, { streaming: true });
      } else if (typeof window.renderSafeMarkdown === 'function') {
        box._bodyMd.replaceChildren(window.renderSafeMarkdown(effective.replyText));
      } else {
        box._bodyMd.textContent = effective.replyText;
      }
    }
  } else if (effective.action === 'create_plan' || effective.action === 'add_tasks') {
    if (box._bodyWrap.classList.contains('hidden')) {
      box._bodyWrap.classList.remove('hidden');
      anyDomChanged = true;
    }
    if (box._lastReplyText !== '') {
      box._lastReplyText = '';
      anyDomChanged = true;
      delete box._bodyMd._mdLastRaw;
      delete box._bodyMd._mdLastStreaming;
      if (box._bodyMd.childNodes.length) box._bodyMd.replaceChildren();
    }
    box._placeholderEl.classList.remove('hidden');
    box._cursorEl.classList.remove('hidden');
  } else {
    if (!box._bodyWrap.classList.contains('hidden')) {
      box._bodyWrap.classList.add('hidden');
      anyDomChanged = true;
    }
    if (box._lastReplyText !== '') {
      box._lastReplyText = '';
      anyDomChanged = true;
      delete box._bodyMd._mdLastRaw;
      delete box._bodyMd._mdLastStreaming;
      if (box._bodyMd.childNodes.length) box._bodyMd.replaceChildren();
    }
  }

  if (box.classList.contains('hidden')) {
    box.classList.remove('hidden');
    anyDomChanged = true;
  }

  if (!anyDomChanged) return;

  if (thoughtChanged && box._thoughtPre) {
    box._thoughtPre.scrollTop = box._thoughtPre.scrollHeight;
  }
  if (wasNearBottom && scroller) {
    if (!followAlreadyArmed) {
      cancelLiveTurnScrollFollow();
      const scheduledConvId = draft.id;
      const scheduledSeq = liveTurnScrollSeq;
      const scheduledRestoreSeq = workspaceScrollRestoreSeq;
      const scheduledMinTop = scroller.scrollTop;
      liveTurnFollowConvId = scheduledConvId;
      liveTurnFollowMinTop = scheduledMinTop;
      liveTurnScrollRaf = requestAnimationFrame(() => {
        liveTurnScrollRaf = null;
        liveTurnFollowConvId = null;
        liveTurnFollowMinTop = -1;
        if (scheduledSeq !== liveTurnScrollSeq) return;
        if (currentView !== 'workspace' || active !== scheduledConvId) return;
        if (pendingScrollRestoreConvId || workspaceScrollRestoreSeq !== scheduledRestoreSeq) return;
        const latestPage = turnPageByConv.get(scheduledConvId);
        if (latestPage && latestPage.mode !== 'tail') return;
        if (isViewingHistoricalRun(currentDraft())) return;
        if (scroller.scrollTop < scheduledMinTop - 2) return;
        scroller.scrollTop = scroller.scrollHeight;
        scheduleChatAnchorActiveSync();
      });
    }
  } else if (!wasNearBottom) {
    cancelLiveTurnScrollFollow();
  }

  const nextAnchorLiveSig = `${nextStage}\0${(effective.replyText || '').slice(0, 240)}`;
  if (currentView === 'workspace' && draft && active === draft.id && box._lastAnchorLiveSig !== nextAnchorLiveSig) {
    box._lastAnchorLiveSig = nextAnchorLiveSig;
    renderChatAnchors(draft);
  }
}

// Smooth 1-second live elapsed timer tick for all running agents & busy supervisor banner
setInterval(() => {
  for (const node of document.querySelectorAll('[data-elapsed-start]')) {
    const started = node.dataset.elapsedStart;
    if (!started) continue;
    const prefix = node.textContent.startsWith('耗时 ') ? '耗时 ' : '';
    node.textContent = prefix + formatElapsed(started, null);
  }
  const cur = currentDraft();
  if (cur && replyingConversations.has(cur.id)) {
    const directFb = el('direct-feedback');
    if (directFb && !directFb.classList.contains('hidden')) {
      const runId = cur.runId || cur.plan?.[0]?.runId || null;
      directFb.textContent = buildBusyFeedbackText(runId, replyingStartedAt.get(cur.id) || null);
    }
  }
}, 1000);

function applyHistoryRecords(records = []) {
  for (const record of records) {
    let draft = drafts.find(item => item.id === record.id);
    if (!draft) {
      draft = {
        id: record.id,
        body: record.body || '',
        title: record.title || record.body || '',
        mentions: [],
      };
      drafts.unshift(draft);
    }
    if (record.title) draft.title = record.title;
    draft.manualTitle = Boolean(record.manualTitle);
    if (record.projectRoot !== undefined) draft.projectRoot = record.projectRoot;
    if (record.runId) draft.runId = record.runId;
    if (record.runStatus) draft.runStatus = record.runStatus;
    if (record.runtimeMode !== undefined) draft.runtimeMode = record.runtimeMode;
    if (record.interactionMode !== undefined) draft.interactionMode = record.interactionMode;
    if (record.autopilotMode !== undefined) draft.autopilotMode = record.autopilotMode;
    if (Array.isArray(record.approvals)) draft.approvals = record.approvals;
    if (Array.isArray(record.questions)) draft.questions = record.questions;
    if (Array.isArray(record.messages)) draft.messages = record.messages;
    if (Array.isArray(record.plan)) {
      draft.plan = syncLivePauseStatesIntoTasks(record.plan, record.runId || draft.runId || '');
    }
    if (typeof record.isReplying === 'boolean') {
      if (record.isReplying) {
        draft.isReplying = true;
        replyingConversations.add(draft.id);
        if (!replyingStartedAt.has(draft.id)) replyingStartedAt.set(draft.id, Date.now());
      } else {
        clearConversationReplyingState(draft.id, draft);
      }
    }
    if (record.queue && typeof record.queue === 'object') draft.queue = record.queue;
    if (Array.isArray(record.steers)) draft.steers = mergeSteersById(draft.steers, record.steers);
    if (record.execution && typeof record.execution === 'object') draft.execution = record.execution;
    if (record.workflowSession !== undefined) draft.workflowSession = record.workflowSession;
    if (record.delivery !== undefined) draft.delivery = record.delivery;
    if (record.workId !== undefined) draft.workId = record.workId;
    if (record.workflowMode !== undefined) draft.workflowMode = record.workflowMode;
    if (record.parentConversationId !== undefined) draft.parentConversationId = record.parentConversationId;
    if (record.forkFromMessageId !== undefined) draft.forkFromMessageId = record.forkFromMessageId;
    if (record.forkedFrom !== undefined) draft.forkedFrom = record.forkedFrom;
    if (record.created && !draft.created) draft.created = record.created;
    if (!Number.isFinite(draft.orderTs)) {
      const ts = Date.parse(record.created || record.messages?.[0]?.created || '');
      if (Number.isFinite(ts) && ts > 0) draft.orderTs = ts;
    }
    if (record.state === 'INTERRUPTED') draft.error = '上次规划因应用中断未完成，请核查后重新提交。';
    seedKnownMessageKeys(draft);
  }
  if (currentView === 'canvas' && conversationCanvas) {
    conversationCanvas.refresh({ preserveViewport: true });
  }
  rolesPanel.syncTeamBusyState?.();
}

function computeQueueStateSig(draft) {
  if (!draft) return '';
  const qItems = Array.isArray(draft.queue?.items) ? draft.queue.items : [];
  const steers = Array.isArray(draft.steers) ? draft.steers : [];
  const ex = draft.execution || null;
  return JSON.stringify([
    Boolean(draft.queue?.paused),
    qItems.map(i => `${i.id}:${i.status || ''}:${i.content || ''}`),
    steers.map(s => `${s.id}:${s.deliveryStatus || ''}:${s.deliveryDetail || ''}`),
    ex ? [
      Boolean(ex.busy),
      Boolean(ex.workflowRunning),
      ex.activeRunId || null,
      ex.activeTurnId || null,
      ex.phase || null,
      ex.targetAgentId || null,
    ] : null,
  ]);
}

async function refreshQueueState(conversationId) {
  if (!conversationId || typeof window.desktop.getQueueState !== 'function') return;
  const seq = (queueRefreshSeqByConv.get(conversationId) || 0) + 1;
  queueRefreshSeqByConv.set(conversationId, seq);
  try {
    const res = await window.desktop.getQueueState(conversationId);
    if (queueRefreshSeqByConv.get(conversationId) !== seq) return;
    const targetDraft = drafts.find(d => d.id === conversationId);
    if (!targetDraft || !res) return;
    const prevSig = computeQueueStateSig(targetDraft);
    if (res.queue) targetDraft.queue = res.queue;
    if (Array.isArray(res.steers)) targetDraft.steers = mergeSteersById(targetDraft.steers, res.steers);
    if (res.execution) targetDraft.execution = res.execution;
    const nextSig = computeQueueStateSig(targetDraft);
    if (pendingScrollRestoreConvId === conversationId && !getDisplayedRunId(targetDraft)) {
      pendingScrollRestoreConvId = null;
    }
    if (nextSig === prevSig) return;
    if (active === conversationId) {
      displayDrafts({ skipAnimation: true });
    } else {
      scheduleSidebarRender();
    }
    persistDrafts();
  } catch {}
}

async function refreshActiveRun() {
  const draft = currentDraft();
  const seq = ++activeRunRefreshSeq;
  const runId = getDisplayedRunId(draft);
  if (!runId) {
    if (draft?.id) await refreshQueueState(draft.id);
    return null;
  }
  try {
    const detail = await window.desktop.getRun(runId);
    if (seq !== activeRunRefreshSeq || draft.id !== active || getDisplayedRunId(draft) !== runId) {
      return null;
    }
    syncLivePauseStatesIntoTasks(detail?.tasks, detail?.runId || runId);
    const wasEmptyHistory = !(draft.messages && draft.messages.length);
    activeRunDetail = detail;
    if (inspectedRunOverride?.conversationId === draft.id && inspectedRunOverride.runId === detail.runId) {
      inspectedRunOverride.tasks = detail.tasks || [];
      inspectedRunOverride.status = detail.status || null;
      inspectedRunOverride.goal = detail.goal || null;
    }
    const viewingHistorical = isViewingHistoricalRun(draft);
    if (!viewingHistorical) {
      draft.plan = detail.tasks;
      draft.approvals = detail.approvals || [];
      draft.questions = detail.questions || [];
      draft.runStatus = detail.status || null;
      draft.runId = detail.runId;
      if (detail.workflowSession !== undefined) draft.workflowSession = detail.workflowSession;
      if (detail.runtimeMode !== undefined) draft.runtimeMode = detail.runtimeMode;
      if (detail.interactionMode !== undefined) draft.interactionMode = detail.interactionMode;
      if (detail.autopilotMode !== undefined) draft.autopilotMode = detail.autopilotMode;
      if (detail.delivery !== undefined) draft.delivery = detail.delivery;
      if (detail.workId !== undefined) draft.workId = detail.workId;
      if (detail.workflowMode !== undefined) draft.workflowMode = detail.workflowMode;
      if (Array.isArray(detail.steers)) draft.steers = mergeSteersById(draft.steers, detail.steers);
    }
    draft.messages = detail.messages || draft.messages || [];
    if (detail.queue) draft.queue = detail.queue;
    if (detail.execution) draft.execution = detail.execution;

    const replay = await window.desktop.replayEvents(runId, eventCursor, 200);
    if (seq !== activeRunRefreshSeq || draft.id !== active || getDisplayedRunId(draft) !== runId) {
      return detail;
    }
    for (const evt of replay.events) ingestEvent(evt);
    if (replay.cursor > eventCursor) eventCursor = replay.cursor;

    if (wasEmptyHistory && draft.messages.length) {
      seedKnownMessageKeys(draft);
    }
    // Background refreshes skip animation for existing messages and only animate brand-new ones
    displayDrafts({ skipAnimation: wasEmptyHistory || viewingHistorical });
    if (pendingScrollRestoreConvId === draft.id) {
      if (wasEmptyHistory && draft.messages.length) {
        restoreWorkspaceScroll(draft.id);
      }
      pendingScrollRestoreConvId = null;
    }
    renderApprovals(detail);
    renderInspectorRunDetails(detail);
    renderEventLog();
    flushPendingApprovalFocus();
    flushPendingDeliveryFocus();
    if (pendingPipelineScrollTaskId && selectedTaskId === pendingPipelineScrollTaskId && isExecExpanded(draft)) {
      const targetConvId = draft.id;
      pendingPipelineScrollTaskId = null;
      requestAnimationFrame(() => {
        if (active !== targetConvId || currentView !== 'workspace') return;
        const detailEl = el('agent-detail');
        if (detailEl && !detailEl.closest('.hidden')) {
          detailEl.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
        }
      });
    }
    persistDrafts();
    void layoutShell?.refreshSidebarUsagePill?.();
    return detail;
  } catch {
    return null;
  }
}

async function flushPendingRunSyncs() {
  const runIds = [...pendingRunSyncIds];
  pendingRunSyncIds.clear();
  const needHistory = pendingHistorySync;
  pendingHistorySync = false;

  if (!runIds.length && !needHistory) return;

  try {
    const [details, historyRecords] = await Promise.all([
      Promise.all(runIds.map(id => window.desktop.getRun(id).catch(() => null))),
      needHistory ? window.desktop.history().catch(() => null) : Promise.resolve(null),
    ]);

    if (Array.isArray(historyRecords)) {
      applyHistoryRecords(historyRecords);
    }

    const activeDraft = currentDraft();
    let activeUpdatedDetail = null;

    for (const detail of details) {
      if (!detail?.runId) continue;
      syncLivePauseStatesIntoTasks(detail.tasks, detail.runId);

      if (inspectedRunOverride && inspectedRunOverride.runId === detail.runId) {
        inspectedRunOverride.tasks = detail.tasks || [];
        inspectedRunOverride.status = detail.status || null;
        inspectedRunOverride.goal = detail.goal || null;
        if (activeDraft && activeDraft.id === inspectedRunOverride.conversationId) {
          activeUpdatedDetail = detail;
        }
      }

      const targetDraft = drafts.find(d =>
        d.runId === detail.runId
        || d.plan?.[0]?.runId === detail.runId
        || (detail.conversationId && d.id === detail.conversationId)
      );
      if (!targetDraft) {
        if (!inspectedRunOverride || inspectedRunOverride.runId !== detail.runId) {
          // Discovered a newly created run via background event; pull history next tick
          pendingHistorySync = true;
          scheduleRunSyncBatch();
        }
        continue;
      }
      const isCurrentDraftRun = !targetDraft.runId || targetDraft.runId === detail.runId || !detail.delivery?.followupRunId;
      const wasEmpty = !(targetDraft.messages && targetDraft.messages.length);
      if (isCurrentDraftRun) {
        targetDraft.runId = detail.runId;
        targetDraft.plan = detail.tasks || [];
        targetDraft.approvals = detail.approvals || [];
        targetDraft.questions = detail.questions || [];
        targetDraft.runStatus = detail.status || null;
        if (detail.workflowSession !== undefined) targetDraft.workflowSession = detail.workflowSession;
        if (detail.delivery !== undefined) targetDraft.delivery = detail.delivery;
        if (detail.workId !== undefined) targetDraft.workId = detail.workId;
        if (detail.workflowMode !== undefined) targetDraft.workflowMode = detail.workflowMode;
      }
      if (Array.isArray(detail.messages)) targetDraft.messages = detail.messages;
      if (detail.queue) targetDraft.queue = detail.queue;
      if (Array.isArray(detail.steers)) targetDraft.steers = mergeSteersById(targetDraft.steers, detail.steers);
      if (detail.execution) targetDraft.execution = detail.execution;
      if (wasEmpty && targetDraft.messages?.length) seedKnownMessageKeys(targetDraft);

      if (activeDraft && targetDraft.id === activeDraft.id && !isViewingHistoricalRun(activeDraft)) {
        const displayedId = getDisplayedRunId(activeDraft);
        if (!displayedId || displayedId === detail.runId) {
          activeUpdatedDetail = detail;
        } else if (detail.workId && activeRunDetail?.workId === detail.workId) {
          pendingRunSyncIds.add(displayedId);
          scheduleRunSyncBatch();
        }
      }
    }

    if (activeUpdatedDetail && activeDraft && active === activeDraft.id && getDisplayedRunId(activeDraft) === activeUpdatedDetail.runId) {
      const capturedConvId = activeDraft.id;
      const capturedRunId = activeUpdatedDetail.runId;
      const replay = await window.desktop.replayEvents(capturedRunId, eventCursor, 200).catch(() => null);
      // Guard against conversation/run switch while replayEvents IPC was in flight
      if (active === capturedConvId && getDisplayedRunId(activeDraft) === capturedRunId) {
        activeRunDetail = activeUpdatedDetail;
        if (replay?.events) {
          for (const evt of replay.events) ingestEvent(evt);
          if (replay.cursor > eventCursor) eventCursor = replay.cursor;
        }
        displayPlan(activeDraft, { skipAnimation: false });
        el('title').textContent = draftDisplayTitle(activeDraft);
        renderApprovals(activeUpdatedDetail);
        renderInspectorRunDetails(activeUpdatedDetail);
        renderEventLog();
      }
    } else if (Array.isArray(historyRecords)) {
      const liveActive = currentDraft();
      if (liveActive) {
        displayPlan(liveActive, { skipAnimation: false });
        el('title').textContent = draftDisplayTitle(liveActive);
      }
    }

    renderSidebarThreads();
    rolesPanel.syncTeamBusyState?.();
    if (currentView === 'canvas' && conversationCanvas) {
      conversationCanvas.refresh({ preserveViewport: true });
    }
    persistDrafts();
  } catch {}
}

function scheduleRunSyncBatch() {
  if (runSyncBatchTimer) return;
  runSyncBatchTimer = setTimeout(() => {
    runSyncBatchTimer = null;
    void flushPendingRunSyncs();
  }, 120);
}

function onRuntimeEventMessage(evt) {
  if (!evt || typeof evt !== 'object') return;
  notifyPluginViewSubscribers(evt);
  if (
    evt.type === 'task.created'
    || evt.type === 'task.updated'
    || evt.type === 'approval.requested'
    || evt.type === 'approval.resolved'
    || evt.type === 'task.question_requested'
    || evt.type === 'task.question_answered'
    || evt.type === 'task.question_resolved'
    || evt.type === 'delivery.updated'
    || evt.type === 'workflow.updated'
    || evt.type === 'handoff.updated'
    || evt.type === 'test.started'
    || evt.type === 'test.finished'
    || evt.type === 'run.updated'
    || evt.type === 'conversation.deleted'
  ) {
    scheduleTaskBoardSidebarBadgeSync();
  }

  if (evt.type === 'queue.updated' && evt.conversationId) {
    const targetDraft = drafts.find(d => d.id === evt.conversationId);
    if (targetDraft && evt.payload) {
      targetDraft.queue = evt.payload;
      if (currentDraft()?.id === targetDraft.id) {
        displayPlan(targetDraft, { skipAnimation: true });
      }
      persistDrafts();
    } else if (!targetDraft && evt.payload?.items?.length) {
      pendingHistorySync = true;
      scheduleRunSyncBatch();
    }
    if (currentView === 'canvas' && conversationCanvas) {
      conversationCanvas.refresh({ preserveViewport: true });
    }
    scheduleSidebarRender();
    return;
  }

  if (evt.type === 'steer.updated' && evt.conversationId) {
    const targetDraft = drafts.find(d => d.id === evt.conversationId);
    if (targetDraft && evt.payload) {
      const incomingSteers = Array.isArray(evt.payload.steers)
        ? evt.payload.steers
        : (evt.payload.steer ? [evt.payload.steer] : [evt.payload]);
      targetDraft.steers = mergeSteersById(targetDraft.steers, incomingSteers);
      if (currentDraft()?.id === targetDraft.id) {
        displayPlan(targetDraft, { skipAnimation: true });
      }
      persistDrafts();
    }
    return;
  }

  if (evt.type === 'execution.updated' && evt.conversationId) {
    const targetDraft = drafts.find(d => d.id === evt.conversationId);
    const wasWorkflowRunning = Boolean(targetDraft?.execution?.workflowRunning);
    const nowWorkflowRunning = Boolean(evt.payload?.workflowRunning);
    if (targetDraft && evt.payload) {
      targetDraft.execution = evt.payload;
      if (activeRunDetail && activeRunDetail.conversationId === evt.conversationId) {
        activeRunDetail.execution = evt.payload;
        if (!nowWorkflowRunning || evt.payload.activeRunId === activeRunDetail.runId) {
          activeRunDetail.workflowRunning = nowWorkflowRunning;
        }
      }
      if (currentDraft()?.id === targetDraft.id) {
        displayPlan(targetDraft, { skipAnimation: true });
      }
    }
    if (wasWorkflowRunning && !nowWorkflowRunning) {
      const syncRunId = evt.runId || activeRunDetail?.runId || targetDraft?.runId || null;
      if (syncRunId) pendingRunSyncIds.add(syncRunId);
      else pendingHistorySync = true;
      scheduleRunSyncBatch();
    }
    if (currentView === 'canvas' && conversationCanvas) {
      conversationCanvas.refresh({ preserveViewport: true });
    }
    scheduleSidebarRender();
    rolesPanel.syncTeamBusyState?.();
    return;
  }

  if (evt.type === 'conversation.stream' && evt.conversationId) {
    const targetDraft = drafts.find(d => d.id === evt.conversationId);
    const hasQuotaField = evt.kind === 'stage' && 'quotaWait' in evt;
    if (!hasQuotaField && !replyingConversations.has(evt.conversationId) && !targetDraft?.isReplying) {
      return;
    }
    applyLiveStreamEvent(evt);
    if (currentDraft()?.id === evt.conversationId) {
      scheduleLiveTurnRender();
    }
    if (currentView === 'canvas' && conversationCanvas) {
      scheduleCanvasLiveStreamUpdate(evt.conversationId);
    }
    return;
  }

  if (evt.type === 'direct.approval_requested' && evt.conversationId && evt.payload?.approval) {
    const list = pendingDirectApprovalsByConv.get(evt.conversationId) || [];
    const ap = evt.payload.approval;
    const next = list.filter(x => x.id !== ap.id);
    next.push(ap);
    pendingDirectApprovalsByConv.set(evt.conversationId, next);
    const cur = currentDraft();
    if (cur && cur.id === evt.conversationId) {
      renderComposerApprovalBar(cur, getDisplayedRunTasks(cur), getDisplayedRunId(cur));
    }
    return;
  }

  if (evt.type === 'direct.approval_resolved' && evt.conversationId && evt.payload?.approvalId) {
    const list = pendingDirectApprovalsByConv.get(evt.conversationId) || [];
    const next = list.filter(x => x.id !== evt.payload.approvalId);
    if (next.length) pendingDirectApprovalsByConv.set(evt.conversationId, next);
    else pendingDirectApprovalsByConv.delete(evt.conversationId);
    const cur = currentDraft();
    if (cur && cur.id === evt.conversationId) {
      renderComposerApprovalBar(cur, getDisplayedRunTasks(cur), getDisplayedRunId(cur));
    }
    return;
  }

  if (evt.type === 'provider.auth_flow' && evt.payload?.instanceId) {
    const flow = evt.payload;
    if (flow.phase === 'cancelled') {
      agentAuthFlows.delete(flow.instanceId);
      agentAuthDraftCodes.delete(flow.instanceId);
    } else if (flow.phase === 'succeeded') {
      agentAuthFlows.delete(flow.instanceId);
      agentAuthDraftCodes.delete(flow.instanceId);
      const labelNote = flow.accountLabel ? `（${flow.accountLabel}）` : '';
      showSettingsToast(`✓ ${flow.name || flow.instanceId} 登录成功${labelNote}`);
      if (el('settings-agent-probe')) {
        el('settings-agent-probe').textContent = `✓ ${flow.name || flow.instanceId} 已登录${labelNote}，正在刷新模型列表…`;
      }
      void scan();
    } else {
      agentAuthFlows.set(flow.instanceId, flow);
    }
    renderSettingsAgents();
    return;
  }

  if (evt.type === 'provider.install' && evt.payload) {
    agyCliInstallState = evt.payload;
    renderAgyCliBanner();
    if (evt.payload.phase === 'installed') {
      showSettingsToast(`✓ agy CLI v${evt.payload.installedVersion || ''} 安装完成`);
      if (el('settings-agent-probe')) {
        el('settings-agent-probe').textContent = evt.payload.message || '✓ agy CLI 安装完成';
      }
      void refreshAgyCliStatus().then(() => scan());
    } else if (evt.payload.phase === 'failed') {
      if (el('settings-agent-probe')) {
        el('settings-agent-probe').textContent = evt.payload.message || 'agy CLI 安装失败';
      }
      renderSettingsAgents();
    }
    return;
  }

  if (evt.type === 'provider.updated') {
    void scan().then(() => {
      const noteEl = el('settings-agent-probe');
      if (evt.probed && noteEl && noteEl.textContent.includes('正在刷新模型列表')) {
        const labelNote = evt.accountLabel ? `（${evt.accountLabel}）` : '';
        noteEl.textContent = `✓ 已登录${labelNote}，模型列表与 ACP 握手已就绪`;
      }
    });
    return;
  }

  if (evt.type === 'conversation.replying' && evt.conversationId) {
    if (evt.replying) {
      if (!replyingConversations.has(evt.conversationId)) {
        liveQuotaWaitByConv.delete(evt.conversationId);
        const existingTurn = liveTurnByConv.get(evt.conversationId);
        if (existingTurn) {
          existingTurn.quotaWait = null;
          existingTurn.quotaWaitLabel = '';
        }
        const existingDraft = drafts.find(d => d.id === evt.conversationId);
        if (existingDraft) existingDraft.quotaWait = null;
      }
      replyingConversations.add(evt.conversationId);
      if (!replyingStartedAt.has(evt.conversationId)) replyingStartedAt.set(evt.conversationId, Date.now());
      ensureLiveTurnState(evt.conversationId);
    } else {
      clearConversationReplyingState(evt.conversationId);
    }
    const targetDraft = drafts.find(d => d.id === evt.conversationId);
    if (targetDraft) {
      targetDraft.isReplying = Boolean(evt.replying);
      if (!evt.replying && (!evt.runId || (!targetDraft.messages?.length && !targetDraft.plan?.length))) {
        pendingHistorySync = true;
        scheduleRunSyncBatch();
      }
      if (currentDraft()?.id === targetDraft.id) {
        displayPlan(targetDraft, { skipAnimation: true });
      }
    } else if (evt.replying) {
      pendingHistorySync = true;
      scheduleRunSyncBatch();
    }
    if (currentView === 'canvas' && conversationCanvas) {
      conversationCanvas.refresh({ preserveViewport: true });
    }
    scheduleSidebarRender();
    return;
  }

  recordSidebarTreeUnreadFromLiveEvent(evt);

  const activeDraft = currentDraft();
  const activeRunId = getDisplayedRunId(activeDraft);
  if (activeRunId && evt.runId === activeRunId) {
    ingestEvent(evt);
    renderEventLog();
  }

  if (
    evt.taskId
    && (
      evt.type === 'task.quota_waiting'
      || evt.type === 'task.quota_resuming'
      || evt.type === 'task.quota_wait_cleared'
      || (evt.type === 'task.updated' && evt.payload?.state && evt.payload.state !== 'RUNNING')
    )
  ) {
    let nextQw = null;
    if (evt.type === 'task.quota_waiting') {
      nextQw = {
        provider: evt.payload?.provider || 'codex',
        resetAt: evt.payload?.resetAt || null,
        status: evt.payload?.status === 'waiting_slot' ? 'waiting_slot' : 'waiting',
      };
      // Strictly at verified provider task.quota_waiting boundary: clean any already-streamed
      // trailing Codex provider error echo from live preview buffers without touching raw audit logs.
      const rtKey = makeRunTaskKey(evt.runId || '', evt.taskId);
      let cleanedText = null;
      if (evt.runId && liveStreamByRunTask.has(rtKey)) {
        const cleaned = stripVerifiedTrailingQuotaErrorForDisplay(liveStreamByRunTask.get(rtKey));
        if (cleaned.stripped) {
          setRunTaskLiveStream(rtKey, cleaned.text);
          cleanedText = cleaned.text;
        }
      }
      if (activeRunId && evt.runId === activeRunId && liveStreamByTask.has(evt.taskId)) {
        const cleaned = stripVerifiedTrailingQuotaErrorForDisplay(liveStreamByTask.get(evt.taskId));
        if (cleaned.stripped) {
          liveStreamByTask.set(evt.taskId, cleaned.text);
          if (cleanedText === null) cleanedText = cleaned.text;
        }
      }
      if (cleanedText !== null && activeDraft && activeRunId && evt.runId === activeRunId) {
        for (const pre of document.querySelectorAll(`[data-task-console="${CSS.escape(evt.taskId)}"]`)) {
          if ((pre.dataset.runId || '') !== activeRunId || (pre.dataset.convId || '') !== activeDraft.id) continue;
          const wrap = pre.closest('.task-console-wrap, .pipeline-console-wrap');
          const jumpBtn = wrap?.querySelector('.task-jump-latest') || null;
          const copyBtn = wrap?.querySelector('.task-copy-btn, .pipeline-copy-btn') || null;
          const stateKey = pre.dataset.consoleStateKey || '';
          if (!cleanedText.trim()) {
            pre.closest('.pipeline-console-wrap')?.classList.add('hidden');
          }
          if (stateKey) {
            updateTaskConsoleOutput(pre, jumpBtn, copyBtn, stateKey, cleanedText, {
              isPlaceholder: !cleanedText.trim(),
              isStreamingDelta: false,
            });
          } else {
            pre.textContent = cleanedText;
          }
        }
        const lastLine = cleanedText.trim().split('\n').pop() || '';
        for (const sn of document.querySelectorAll(`[data-task-snippet="${CSS.escape(evt.taskId)}"]`)) {
          if ((sn.dataset.runId || '') !== activeRunId || (sn.dataset.convId || '') !== activeDraft.id) continue;
          sn.textContent = lastLine.slice(0, 110);
        }
      }
    } else if (evt.type === 'task.quota_resuming') {
      nextQw = {
        provider: evt.payload?.provider || 'codex',
        resetAt: evt.payload?.resetAt || null,
        status: 'resuming',
      };
    }
    applyLiveTaskQuotaWaitState(evt.runId, evt.taskId, nextQw, {
      attemptId: evt.attemptId || evt.payload?.attemptId || null,
    });
    if (evt.type !== 'task.updated') {
      if (activeDraft && activeRunId && evt.runId === activeRunId) {
        renderExecSummaryAndAlerts(activeDraft, getDisplayedRunTasks(activeDraft), activeRunId);
        if (isExecExpanded(activeDraft)) {
          renderExpandedExecutionDetails(activeDraft);
        }
        agentThreadReader?.onLiveEvent?.(evt);
        agentThreadReader?.syncTaskSnapshot?.();
      }
      scheduleSidebarRender();
      scheduleQuotaCountdownTick();
      if (evt.runId && (evt.type === 'task.quota_wait_cleared' || evt.type === 'task.quota_resuming')) {
        pendingRunSyncIds.add(evt.runId);
        scheduleRunSyncBatch();
      }
      return;
    }
  }

  if (
    evt.taskId
    && (
      evt.type === 'task.control_pause_requested'
      || evt.type === 'task.control_paused'
      || evt.type === 'task.control_resumed'
      || (evt.type === 'task.updated' && evt.payload?.state && evt.payload.state !== 'RUNNING')
    )
  ) {
    let nextPause = 'none';
    if (evt.type === 'task.control_pause_requested') nextPause = 'pause_requested';
    else if (evt.type === 'task.control_paused') nextPause = 'paused';
    else if (evt.type === 'task.control_resumed') nextPause = evt.payload?.queuedForSlot ? 'resume_waiting_slot' : 'none';
    applyLiveTaskPauseState(evt.runId, evt.taskId, nextPause, {
      pausedAt: evt.type === 'task.control_paused' ? (evt.timestamp || new Date().toISOString()) : null,
    });
    if (evt.type !== 'task.updated') {
      if (activeDraft && activeRunId && evt.runId === activeRunId) {
        renderExecSummaryAndAlerts(activeDraft, getDisplayedRunTasks(activeDraft), activeRunId);
        if (isExecExpanded(activeDraft)) {
          renderExpandedExecutionDetails(activeDraft);
        }
        agentThreadReader?.syncTaskSnapshot?.();
      }
      scheduleSidebarRender();
      if (evt.runId && (evt.type === 'task.control_paused' || evt.type === 'task.control_resumed')) {
        pendingRunSyncIds.add(evt.runId);
        scheduleRunSyncBatch();
      }
      return;
    }
  }

  if ((evt.type === 'tool.started' || evt.type === 'tool.finished') && evt.taskId) {
    const toolVal = evt.type === 'tool.started' ? (evt.payload?.toolName || null) : null;
    if (inspectedRunOverride?.runId === evt.runId && Array.isArray(inspectedRunOverride.tasks)) {
      const ovTask = inspectedRunOverride.tasks.find(t => t.taskId === evt.taskId);
      if (ovTask) ovTask.latestTool = toolVal;
    }
    if (activeRunDetail?.runId === evt.runId && Array.isArray(activeRunDetail.tasks)) {
      const detTask = activeRunDetail.tasks.find(t => t.taskId === evt.taskId);
      if (detTask) detTask.latestTool = toolVal;
    }
    const owner = drafts.find(d => (d.runId && d.runId === evt.runId) || (d.plan || []).some(t => t.taskId === evt.taskId));
    const task = owner?.plan?.find(t => t.taskId === evt.taskId);
    if (task) {
      task.latestTool = toolVal;
    }
    if (activeDraft && activeRunId && evt.runId === activeRunId) {
      renderExecSummaryAndAlerts(activeDraft, getDisplayedRunTasks(activeDraft), activeRunId);
      if (isExecExpanded(activeDraft)) {
        renderExpandedExecutionDetails(activeDraft);
      }
      scheduleSidebarRender();
    } else if (task) {
      scheduleSidebarRender();
    }
    return;
  }

  if (evt.type === 'workflow.updated' && evt.payload?.workflowSession) {
    const wf = evt.payload.workflowSession;
    const owner = (evt.conversationId && drafts.find(d => d.id === evt.conversationId))
      || drafts.find(d => (d.workId && d.workId === wf.workId) || (d.runId && (d.runId === evt.runId || d.runId === wf.currentRunId)));
    if (owner) {
      owner.workflowSession = wf;
      owner.workId = wf.workId;
      owner.workflowMode = wf.mode;
      if (wf.currentRunId && !isViewingHistoricalRun(owner)) {
        owner.runId = wf.currentRunId;
      }
      if (owner.id === activeDraft?.id) {
        if (activeRunDetail && (!activeRunId || activeRunDetail.workId === wf.workId)) {
          activeRunDetail.workflowSession = wf;
        }
        renderExecSummaryAndAlerts(activeDraft, getDisplayedRunTasks(activeDraft), getDisplayedRunId(activeDraft));
        renderQueueAndSteerPanels(activeDraft);
      }
      scheduleSidebarRender();
    }
  }

  if (evt.type === 'message.delta' || evt.type === 'usage.updated') {
    return;
  }

  if (['session.opened', 'permission.auto_approved', 'permission.denied'].includes(evt.type)) {
    if (activeDraft && activeRunId && evt.runId === activeRunId && isExecExpanded(activeDraft)) {
      renderExpandedExecutionDetails(activeDraft);
    }
    return;
  }

  if ([
    'task.updated',
    'task.created',
    'approval.requested',
    'approval.resolved',
    'task.question_requested',
    'task.question_answered',
    'task.question_resolved',
    'delivery.updated',
    'workflow.updated',
    'handoff.updated',
    'test.started',
    'test.finished',
    'run.updated',
    'conversation.message',
  ].includes(evt.type)) {
    if (evt.runId) {
      const hasDraft = (inspectedRunOverride?.runId === evt.runId)
        || drafts.some(d => d.runId === evt.runId || d.plan?.[0]?.runId === evt.runId);
      if (!hasDraft) pendingHistorySync = true;
      pendingRunSyncIds.add(evt.runId);
    } else {
      pendingHistorySync = true;
    }
    scheduleRunSyncBatch();
    scheduleTaskBoardSidebarBadgeSync();
    if (activeRunId && evt.runId === activeRunId && (evt.type === 'task.updated' || evt.type === 'artifact.created')) {
      void refreshProjectChanges();
    }
  }
}
window.desktop.onRuntimeEvent(onRuntimeEventMessage);

// ===== Two-Stage Linked Composer Picker (Source/ACP -> Linked Models + ACP ConfigOptions) =====
let composerCatalogSeq = 0;

function renderLinkedAcpOptions(group) {
  const wrap = el('composer-acp-options');
  if (!wrap) return;
  if (!group || group.provider !== 'acp' || !Array.isArray(group.configOptions) || !group.configOptions.length) {
    wrap.replaceChildren();
    wrap.classList.add('hidden');
    return;
  }

  // Surface the most useful ACP runtime knobs (reasoning_effort / thought_level, fast-mode / speed, collaboration_mode)
  const prioritized = group.configOptions.filter(c =>
    ['thought_level', 'speed', 'collaboration_mode'].includes(c.category) ||
    ['reasoning_effort', 'fast-mode', 'collaboration_mode'].includes(c.id),
  ).slice(0, 2);

  if (!prioritized.length) {
    wrap.replaceChildren();
    wrap.classList.add('hidden');
    return;
  }

  const labelMap = {
    reasoning_effort: '思考',
    'fast-mode': '加速',
    collaboration_mode: '协作',
  };

  wrap.replaceChildren(...prioritized.map(cfg => {
    const row = document.createElement('div');
    row.className = 'csp-row';
    row.title = cfg.description || cfg.name || cfg.id;

    const tag = document.createElement('label');
    tag.className = 'csp-label';
    const selId = `csp-opt-${cfg.id}`;
    tag.htmlFor = selId;
    tag.textContent = labelMap[cfg.id] || cfg.name || cfg.id;

    const sel = document.createElement('select');
    sel.id = selId;
    sel.className = 'csp-select';
    sel.setAttribute('aria-label', cfg.name || cfg.id);
    const currentVal = group.selectedConfig?.[cfg.id] || cfg.currentValue || '';
    for (const optDef of cfg.options || []) {
      const opt = document.createElement('option');
      opt.value = optDef.value;
      opt.textContent = optDef.name || optDef.value;
      if (optDef.value === currentVal) opt.selected = true;
      sel.append(opt);
    }
    sel.onchange = async () => {
      sel.disabled = true;
      try {
        await window.desktop.setProviderConfig(group.agentId, cfg.id, sel.value);
        group.selectedConfig = { ...(group.selectedConfig || {}), [cfg.id]: sel.value };
        syncComposerModelTrigger();
        showSaveStatus(`${tag.textContent}: ${sel.value}`, { duration: 1500 });
      } catch {
        showSaveStatus('选项保存失败', { isError: true, persist: true });
      } finally {
        sel.disabled = false;
      }
    };
    row.append(tag, sel);
    return row;
  }));
  wrap.classList.remove('hidden');
  syncComposerModelTrigger();
}

function renderLinkedModelsForGroup(group, activeModel) {
  const modelSel = el('composer-model-select');
  const modelPill = el('composer-model-pill');
  if (!modelSel) return;

  if (!group || !group.models?.length) {
    const opt = document.createElement('option');
    opt.value = '__settings__';
    opt.textContent = composerCatalogHasModels ? '当前来源暂无模型…' : '未配置模型…';
    modelSel.replaceChildren(opt);
    if (modelPill) modelPill.classList.remove('hidden');
    syncComposerModelPicker();
    syncComposerModelTrigger();
    return;
  }

  if (modelPill) modelPill.classList.remove('hidden');
  modelSel.replaceChildren(...group.models.map(m => {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.label || m.id;
    return opt;
  }));

  const targetModel = group.models.some(m => m.id === activeModel)
    ? activeModel
    : (group.rememberedModel || group.models[0].id);
  modelSel.value = targetModel;
  syncComposerModelPicker();
  syncComposerModelTrigger();
}

function renderComposerModelSelect(catalog) {
  lastCatalog = catalog;
  composerCatalogState = 'ready';
  composerCatalogHasModels = hasAnyAvailableModelInCatalog(catalog);
  if (isModelCatalogEmptyConfigured()) {
    closeComposerPopover('composer-model-popover', 'composer-model-pill');
  }
  const sourceSel = el('composer-source-select');
  if (!sourceSel) return;
  const groups = catalog?.groups || [];

  const sourceNodes = groups.map(g => {
    const opt = document.createElement('option');
    opt.value = g.sourceKey;
    opt.textContent = g.label;
    return opt;
  });

  if (!sourceNodes.length) {
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = '未配置厂商';
    sourceNodes.push(emptyOpt);
  }

  const manageOpt = document.createElement('option');
  manageOpt.value = '__settings__';
  manageOpt.textContent = '⚙ 添加 / 管理厂商…';
  sourceNodes.push(manageOpt);

  sourceSel.replaceChildren(...sourceNodes);

  let activeGroup = groups.find(g => g.sourceKey === catalog?.activeSourceKey) || null;
  let needsAutoPersist = false;
  if (!activeGroup && groups.length > 0) {
    activeGroup = groups[0];
    needsAutoPersist = true;
  } else if (activeGroup && !catalog?.activeModel) {
    needsAutoPersist = true;
  }

  if (activeGroup) {
    selectedSourceKey = activeGroup.sourceKey;
    sourceSel.value = activeGroup.sourceKey;
    const chosenModel = activeGroup.models.some(m => m.id === catalog?.activeModel)
      ? catalog.activeModel
      : (activeGroup.rememberedModel || activeGroup.models[0]?.id || '');
    if (
      activeGroup.provider === 'acp'
      && !activeGroup.models.some(m => m.id === catalog?.activeModel)
      && chosenModel.includes('/')
    ) {
      needsAutoPersist = true;
    }
    renderLinkedModelsForGroup(activeGroup, chosenModel);
    renderLinkedAcpOptions(activeGroup);
    if (needsAutoPersist && chosenModel) {
      void applyComposerModelSelection(activeGroup.provider, chosenModel, { silent: true });
    }
  } else {
    selectedSourceKey = '';
    sourceSel.value = '';
    renderLinkedModelsForGroup(null, '');
    renderLinkedAcpOptions(null);
  }
}

async function applyComposerModelSelection(provider, model, { silent = false } = {}) {
  if (!provider || !model) return false;
  const sourceSel = el('composer-source-select');
  const modelSel = el('composer-model-select');
  if (!silent) {
    if (sourceSel) sourceSel.disabled = true;
    if (modelSel) modelSel.disabled = true;
    syncComposerModelPicker();
  }
  try {
    const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
    const preserveUrl = lastModelSettings?.provider === provider ? (lastModelSettings?.baseUrl || '') : '';
    const saved = await window.desktop.saveModel({
      provider,
      model,
      baseUrl: hint.showUrl ? preserveUrl : '',
      apiMode: hint.defaultApiMode,
      replaceKey: false,
    });
    if (provider === 'acp' && model.includes('/') && typeof window.desktop.setProviderModel === 'function') {
      const slashIdx = model.indexOf('/');
      const agentId = model.slice(0, slashIdx);
      const acpModel = model.slice(slashIdx + 1);
      if (agentId && acpModel) {
        await window.desktop.setProviderModel(agentId, acpModel).catch(() => {});
      }
    }
    const activeGroup = getActiveCatalogGroup();
    if (activeGroup) activeGroup.rememberedModel = model;
    displaySettings(saved, { skipCatalogRefresh: true });
    if (!silent) {
      const displayLabel = provider === 'acp'
        ? `${saved.acpAgent?.name || model}${saved.acpAgent?.model ? ` · ${saved.acpAgent.model}` : ''}`
        : model;
      showSaveStatus(`已切换至 ${displayLabel}`, { duration: 1600 });
    }
    return true;
  } catch {
    if (!silent) showSaveStatus('切换模型失败', { isError: true, persist: true });
    return false;
  } finally {
    if (!silent) {
      if (sourceSel) sourceSel.disabled = false;
      if (modelSel) modelSel.disabled = false;
      syncComposerModelPicker();
    }
  }
}

async function ensureComposerModelPersisted() {
  const group = getActiveCatalogGroup();
  const model = el('composer-model-select')?.value || '';
  if (!group || !model) return;
  if (lastModelSettings?.provider === group.provider && lastModelSettings?.model === model) return;
  await applyComposerModelSelection(group.provider, model, { silent: true });
}

async function refreshComposerModels({ refresh = false } = {}) {
  if (typeof window.desktop.modelCatalog !== 'function') return;
  const seq = ++composerCatalogSeq;
  if (!composerCatalogHasModels) {
    composerCatalogState = 'loading';
    syncComposerModelTrigger();
  }
  try {
    const catalog = await window.desktop.modelCatalog({ refresh });
    if (seq !== composerCatalogSeq) return;
    if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.groups)) {
      if (!composerCatalogHasModels) {
        composerCatalogState = 'error';
        syncComposerModelTrigger();
      }
      return;
    }
    renderComposerModelSelect(catalog);
  } catch {
    if (seq !== composerCatalogSeq) return;
    if (!composerCatalogHasModels) {
      composerCatalogState = 'error';
      syncComposerModelTrigger();
    }
  }
}

el('composer-source-select').onchange = async () => {
  const sourceSel = el('composer-source-select');
  const val = sourceSel.value;
  if (!val || val === '__settings__') {
    sourceSel.value = selectedSourceKey;
    switchView('settings', 'models');
    return;
  }
  const group = (lastCatalog?.groups || []).find(g => g.sourceKey === val);
  if (!group) return;
  selectedSourceKey = group.sourceKey;
  const targetModel = group.rememberedModel || group.models[0]?.id || '';
  renderLinkedModelsForGroup(group, targetModel);
  renderLinkedAcpOptions(group);
  if (targetModel) {
    await applyComposerModelSelection(group.provider, targetModel, { silent: false });
  }
};

el('composer-model-select').onchange = async () => {
  const model = el('composer-model-select').value;
  if (model === '__settings__') {
    switchView('settings', 'models');
    return;
  }
  const group = getActiveCatalogGroup();
  if (!group || !model) return;
  await applyComposerModelSelection(group.provider, model, { silent: false });
};

// Searchable, height-capped model dropdown via Tom Select (node_modules/tom-select).
// The native <select> stays the source of truth; Tom Select mirrors it and re-fires `change`.
var composerModelPicker = null; // `var`: sync may run before this line executes (no TDZ)
var composerModelOptionNodes = [];
function restoreNativeModelOptions() {
  const modelSel = el('composer-model-select');
  if (!modelSel || !composerModelOptionNodes.length) return;
  const value = composerModelPicker ? composerModelPicker.getValue() : modelSel.value;
  const current = [...modelSel.options];
  const same = current.length === composerModelOptionNodes.length && current.every((o, i) => o === composerModelOptionNodes[i]);
  if (!same) modelSel.replaceChildren(...composerModelOptionNodes);
  if (value && composerModelOptionNodes.some(o => o.value === value)) modelSel.value = value;
}
function initComposerModelPicker() {
  const modelSel = el('composer-model-select');
  if (!modelSel || composerModelPicker || typeof window.TomSelect !== 'function') return;
  composerModelPicker = new window.TomSelect(modelSel, {
    plugins: ['dropdown_input'],
    create: false,
    maxOptions: null,
    searchField: ['text', 'value'],
    sortField: [{ field: '$order' }],
    allowEmptyOption: false,
    hidePlaceholder: true,
    render: {
      no_results: () => '<div class="no-results">没有匹配的模型</div>',
    },
    onDropdownOpen: dropdown => {
      const modelSel = el('composer-model-select');
      if (modelSel && modelSel.value === '__settings__' && modelSel.options.length <= 1) {
        composerModelPicker.close();
        switchView('settings', 'models');
        return;
      }
      const input = dropdown.querySelector('.dropdown-input');
      if (input) input.placeholder = '搜索模型…';
    },
    onChange: () => restoreNativeModelOptions(),
    onDropdownClose: () => {
      composerModelPicker?.setTextboxValue?.('');
    },
  });
  composerModelPicker.wrapper.classList.add('composer-model-picker');
}
function syncComposerModelPicker() {
  if (!composerModelPicker) return;
  const modelSel = el('composer-model-select');
  // Snapshot the options app.js rendered; Tom Select mutates the native <select>
  // (prepends an empty option, moves the selected one to the end), so restore afterwards.
  composerModelOptionNodes = [...(modelSel?.options || [])];
  const present = new Set(composerModelOptionNodes.map(o => o.value));
  composerModelPicker.clearOptions((_opt, key) => present.has(key) || composerModelPicker.items.includes(key));
  composerModelPicker.sync();
  composerModelPicker.clearOptions((_opt, key) => present.has(key));
  restoreNativeModelOptions();
  if (modelSel?.disabled) composerModelPicker.disable();
  else composerModelPicker.enable();
  syncComposerModelTrigger();
}
initComposerModelPicker();

// ===== Model Display & Codex Desktop Settings Panel =====
const settingsPanel = window.createSettingsPanel({
  el,
  desktop: window.desktop,
  PROVIDER_HINTS,
  getAppSettings: () => appSettings,
  setAppSettings: val => { appSettings = val; },
  getLastModelSettings: () => lastModelSettings,
  setLastModelSettings: val => { lastModelSettings = val; },
  getAgents: () => agents,
  getInstalledPlugins: () => installedPlugins,
  getPendingPluginToggleKeys: () => pendingPluginToggleKeys,
  applyPluginSnapshot: (...args) => applyPluginSnapshot(...args),
  refreshPlugins: (...args) => refreshPlugins(...args),
  applyAppearance: (...args) => applyAppearance(...args),
  cancelFadeAnimation,
  runSubtleFadeIn,
  renderRecentProjects: () => renderRecentProjects(),
  normalizeRuntimeModeValue,
  normalizeInteractionModeValue,
  syncComposerModeControls: () => syncComposerModeControls(),
  createTomSelectForModel: (...args) => createTomSelectForModel(...args),
  populateAgentModelSelectElement: (...args) => populateAgentModelSelectElement(...args),
  syncModelTomSelect: (...args) => syncModelTomSelect(...args),
  populateDuoSelectElement: (...args) => populateDuoSelectElement(...args),
  getAllDuoPresets: () => getAllDuoPresets(),
  setDuoConfig: val => { duoConfig = val; },
  saveDuoConfigLocal: () => saveDuoConfigLocal(),
  setExecutionMode: val => { executionMode = val; },
  renderExecutionModePill: () => renderExecutionModePill(),
  refreshDuoPresets: () => refreshDuoPresets(),
  refreshComposerModels: () => refreshComposerModels(),
  displayDrafts: (...args) => displayDrafts(...args),
  notifyPluginViewSubscribers: (...args) => notifyPluginViewSubscribers(...args),
  getCurrentPluginHostContext: () => getCurrentPluginHostContext(),
  cleanIpcError: (...args) => cleanIpcError(...args),
  switchView: (...args) => switchView(...args),
  scan: () => scan(),
  agentAuthFlows,
  agentAuthDraftCodes,
  getAgyCliInstallState: () => agyCliInstallState,
  setAgyCliInstallState: val => { agyCliInstallState = val; },
  getAgyCliAvailability: () => agyCliAvailability,
  setAgyCliAvailability: val => { agyCliAvailability = val; },
});

function displaySettings(settings, opts) { return settingsPanel.displaySettings(settings, opts); }
function switchSettingsSection(section) { return settingsPanel.switchSettingsSection(section); }
function showSettingsToast(text) { return settingsPanel.showSettingsToast(text); }
function renderInspectorPolicySummary() { return settingsPanel.renderInspectorPolicySummary(); }
function renderSettingsPanel() { return settingsPanel.renderSettingsPanel(); }
function renderDuoSettingsSection() { return settingsPanel.renderDuoSettingsSection(); }
function updateAppSettings(patch) { return settingsPanel.updateAppSettings(patch); }
function loadRuntimeMeta() { return settingsPanel.loadRuntimeMeta(); }
function loadComplianceStatus() { return settingsPanel.loadComplianceStatus(); }
function loadDiagnosticLogs() { return settingsPanel.loadDiagnosticLogs(); }
function renderAgyCliBanner() { return settingsPanel.renderAgyCliBanner(); }
function refreshAgyCliStatus() { return settingsPanel.refreshAgyCliStatus(); }
function renderSettingsAgents() { return settingsPanel.renderSettingsAgents(); }
function renderSettingsPlugins() { return settingsPanel.renderSettingsPlugins(); }

// ===== Task Templates & Batch Delegation Modal (Stage 4) =====
const taskTemplatesModal = window.createTaskTemplatesModal({
  el,
  desktop: window.desktop,
  getRoles: () => roles || [],
  getAutopilotDefault: () => Boolean(getEffectiveAutopilotMode?.(currentDraft()) ?? appSettings?.autopilotMode),
  onFillComposer: ({ goal, autopilotMode }) => {
    switchView('workspace');
    if (typeof autopilotMode === 'boolean' && typeof setActiveConversationModes === 'function') {
      void setActiveConversationModes({ autopilotMode });
    }
    const ta = el('draft');
    if (ta) {
      ta.value = goal || '';
      ta.dispatchEvent(new Event('input'));
      ta.focus();
    }
  },
  onCreateDelegatedTask: opts => createDelegatedTask(opts),
  onOpenTaskBoard: () => {
    const tbView = (enabledPluginViews || []).find(v => v.pluginId === 'task-board');
    if (tbView) switchView(`plugin:${tbView.key}`);
  },
});
el('composer-templates-btn')?.addEventListener('click', () => {
  closeComposerPopover('composer-plus-popover', 'composer-plus-btn');
  taskTemplatesModal.open({ tab: 'templates' });
});

// ===== Global Command Palette & Cross-Conversation Search (Stage 3) =====
const commandPalette = window.createCommandPalette({
  el,
  desktop: window.desktop,
  getRecentProjects: () => (appSettings?.recentProjects || []).filter(Boolean),
  getProjectRoot: () => projectInfo?.rootPath || null,
  getCommands: () => {
    const apOn = Boolean(getEffectiveAutopilotMode?.(currentDraft()) ?? appSettings?.autopilotMode);
    const isDark = document.documentElement.dataset.theme === 'dark';
    return [
      {
        id: 'cmd-new-chat',
        title: '新建对话线程',
        subtitle: '开启一个空白会话并重置上下文',
        shortcut: '⌘N',
        keywords: 'new thread chat xinjian duihua',
        run: () => newDraft(),
      },
      {
        id: 'cmd-task-board',
        title: '打开任务看板',
        subtitle: '全局实时追踪待办、执行中、待处理审批与交付',
        keywords: 'task board kanban renwu',
        run: () => {
          const tbView = (enabledPluginViews || []).find(v => v.pluginId === 'task-board');
          if (tbView) switchView(`plugin:${tbView.key}`);
        },
      },
      {
        id: 'cmd-canvas',
        title: '打开会话分支画布（脑图）',
        subtitle: '可视化查看会话分支演化与任意节点 fork 分支',
        keywords: 'canvas mindmap tree branch huabu',
        run: () => {
          canvasFocusConvId = active;
          switchView(currentView === 'canvas' ? 'workspace' : 'canvas');
        },
      },
      {
        id: 'cmd-templates',
        title: '任务模板与批量派发',
        subtitle: '套用参数化提示词模板或批量导入队列并发委派',
        keywords: 'template batch queue moban piliang',
        run: () => taskTemplatesModal.open({ tab: 'templates' }),
      },
      {
        id: 'cmd-batch',
        title: '批量派发多条任务',
        subtitle: '直接打开批量派发队列，支持并发波次与无人值守',
        keywords: 'batch queue delegation piliang',
        run: () => taskTemplatesModal.open({ tab: 'batch' }),
      },
      {
        id: 'cmd-autopilot',
        title: '切换无人值守（免审批托管）',
        subtitle: apOn ? '当前：已开启 · 点击关闭（硬红线仍需人工确认）' : '当前：未开启 · 点击开启自动放行与本地交付',
        keywords: 'autopilot auto wurenzhishou',
        run: () => el('composer-autopilot-btn')?.click(),
      },
      {
        id: 'cmd-changes',
        title: '打开文件变更与 Git 工作台',
        subtitle: '查看工作区 Diff、切换分支、暂存、本地提交与显式推送',
        shortcut: '⌘I',
        keywords: 'git diff commit branch changes wenjian',
        run: () => {
          switchView('workspace');
          showInspector(true);
          switchInspectorTab('changes');
          void refreshProjectChanges();
        },
      },
      {
        id: 'cmd-terminal',
        title: '切换嵌入式项目终端',
        subtitle: '在右侧面板打开项目 PTY 终端与快捷脚本栏',
        shortcut: '⌘J',
        keywords: 'terminal pty shell npm script zhongduan',
        run: () => {
          switchView('workspace');
          const insp = el('inspector');
          const termOpen = insp && !insp.hidden && !el('ins-terminal')?.classList.contains('hidden');
          if (termOpen) {
            showInspector(false);
          } else {
            showInspector(true);
            switchInspectorTab('terminal');
          }
        },
      },
      {
        id: 'cmd-run-tests',
        title: '运行当前项目测试',
        subtitle: '在右侧检查器展示项目测试实时输出',
        keywords: 'test runner ceshi',
        run: () => void triggerWorkspaceTests(),
      },
      {
        id: 'cmd-theme',
        title: isDark ? '切换为浅色主题' : '切换为深色主题',
        subtitle: `当前外观：${isDark ? '深色模式' : '浅色模式'}`,
        keywords: 'theme light dark appearance zhuti',
        run: () => el('theme-toggle')?.click(),
      },
      {
        id: 'cmd-automation',
        title: '打开自动化与定时任务',
        subtitle: '配置 Cron 周期自治任务、查看上次触发结果与下一次执行',
        keywords: 'automation cron schedule dingshi zidonghua',
        run: () => {
          switchView('automation');
          automationPanel?.switchSubTab?.('schedules');
        },
      },
      {
        id: 'cmd-memory',
        title: '打开项目记忆与规则库',
        subtitle: '管理 AGENTS.md 与跨对话持久记忆条目',
        keywords: 'memory rules agents jiyi guize',
        run: () => {
          switchView('automation');
          automationPanel?.switchSubTab?.('memory');
        },
      },
      {
        id: 'cmd-analytics',
        title: '打开用量与成本统计',
        subtitle: '查看 Token 消耗趋势、估算成本、预算预警与成功率',
        keywords: 'analytics usage cost token tongji chengben',
        run: () => switchView('analytics'),
      },
      {
        id: 'cmd-compact',
        title: '压缩对话历史上下文 (/compact)',
        subtitle: '将较早回合折叠为精炼交接摘要，保留最近对话继续运行',
        keywords: 'compact context summary yasuo duihua',
        run: () => void triggerCompactConversation(),
      },
      {
        id: 'cmd-export-md',
        title: '导出当前对话为 Markdown 报告',
        subtitle: '自动脱敏凭证密钥，导出完整对话与 Run 执行记录',
        keywords: 'export markdown report daochu baogao',
        run: () => void triggerExportConversationMarkdown(),
      },
      {
        id: 'cmd-shortcuts',
        title: '查看快捷键速查表',
        subtitle: '浏览 Shift+Tab、⌘K、⌘J、⌘I 等全局快捷键',
        shortcut: '⌘/',
        keywords: 'shortcuts keyboard help kuaijiejian',
        run: () => layoutShell?.openShortcutsModal?.(),
      },
      {
        id: 'cmd-settings',
        title: '打开应用设置',
        subtitle: '桌面通知、Dock 角标、模型配置、安全策略与插件管理',
        shortcut: '⌘,',
        keywords: 'settings preferences shezhi tongzhi',
        run: () => switchView(currentView === 'settings' ? 'workspace' : 'settings'),
      },
    ];
  },
  onExecuteAction: async item => {
    if (!item || typeof item !== 'object') return;
    if (item.kind === 'approval') {
      await navigateToApproval(item);
      return;
    }
    if (item.kind === 'delivery') {
      await navigateToDelivery(item);
      return;
    }
    if (item.kind === 'task' && item.conversationId && item.taskId) {
      await navigateToTask(item);
      return;
    }
    if (item.kind === 'artifact') {
      if (item.conversationId && item.taskId) {
        await navigateToTask(item);
      } else if (item.conversationId) {
        await navigateToConversation(item.conversationId);
      }
      return;
    }
    if (item.kind === 'message' && item.conversationId) {
      await jumpToConversationMessage(item.conversationId, item.messageId);
      return;
    }
    if (item.kind === 'conversation' && item.conversationId) {
      await navigateToConversation(item.conversationId);
      return;
    }
    if (item.kind === 'file' && item.filePath) {
      switchView('workspace');
      showInspector(true);
      switchInspectorTab('files');
      await openProjectFile(item.filePath);
      return;
    }
    if (item.kind === 'project' && item.projectRoot) {
      const info = await window.desktop.selectRecentProject(item.projectRoot, {
        bindConversation: true,
        conversationId: currentDraft()?.id || null,
      });
      await applyProjectSwitchResult(info, { bindToCurrentDraft: true });
    }
  },
});

// ===== Native macOS Menu Bridge =====
terminalPanel = window.createTerminalPanel({
  el,
  desktop: window.desktop,
  getProjectRoot: () => projectInfo?.rootPath || '',
  onSendToComposer: tailText => {
    switchView('workspace');
    const ta = el('draft');
    if (ta) {
      ta.value = `请帮我排查以下项目终端输出中的问题：\n\n\`\`\`text\n${tailText}\n\`\`\``;
      ta.dispatchEvent(new Event('input'));
      ta.focus();
    }
  },
});

automationPanel = window.createAutomationPanel({
  el,
  desktop: window.desktop,
  getProjectRoot: () => projectInfo?.rootPath || '',
});

analyticsPanel = window.createAnalyticsPanel({
  el,
  desktop: window.desktop,
  getProjectRoot: () => projectInfo?.rootPath || '',
  onOpenConversation: convId => {
    switchView('workspace');
    if (convId) void navigateToConversation(convId);
  },
  onSettingsUpdated: saved => {
    appSettings = saved;
    void layoutShell?.refreshSidebarUsagePill?.();
    showSaveStatus('✓ 已保存每日预算预警阈值', { duration: 1800 });
  },
});

layoutShell = window.createLayoutShell({
  el,
  desktop: window.desktop,
  getProjectRoot: () => projectInfo?.rootPath || '',
  getCurrentView: () => currentView,
  switchView: (target, sec) => switchView(target, sec),
  getCurrentDraft: () => currentDraft(),
  setActiveConversationModes: patch => setActiveConversationModes(patch),
  getEffectiveAutopilotMode: d => getEffectiveAutopilotMode(d),
  getEffectiveInteractionMode: d => getEffectiveInteractionMode(d),
  getEffectiveRuntimeMode: d => getEffectiveRuntimeMode(d),
  showSaveStatus: (msg, opts) => showSaveStatus(msg, opts),
  openInspectorTerminal: () => {
    switchView('workspace');
    const insp = el('inspector');
    const termOpen = insp && !insp.hidden && !el('ins-terminal')?.classList.contains('hidden');
    if (termOpen) {
      showInspector(false);
    } else {
      showInspector(true);
      switchInspectorTab('terminal');
    }
  },
  cancelWideTerminal: () => terminalPanel?.toggleWide?.(false),
  refreshDraftsList: () => displayDrafts({ skipAnimation: true }),
});

async function triggerCompactConversation(customNote = '') {
  const draft = currentDraft();
  if (!draft) return;
  if (isDraftReplying(draft) || isConversationBusy(draft)) {
    showSaveStatus('当前对话正在执行中，请稍后再压缩上下文', { duration: 2200 });
    return;
  }
  const msgs = Array.isArray(draft.messages) ? draft.messages : [];
  if (msgs.length <= 2) {
    showSaveStatus('当前对话消息较少，无需压缩上下文', { duration: 2000 });
    return;
  }
  if (typeof window.desktop.compactConversation !== 'function') return;
  try {
    const res = await window.desktop.compactConversation(draft.id, { keepRecent: 2, customNote });
    draft.messages = res.messages || [];
    invalidateConversationTurnCache(draft.id);
    seedKnownMessageKeys(draft);
    persistDrafts();
    displayDrafts({ skipAnimation: true });
    showSaveStatus(
      `✓ 已压缩 ${res.compactedCount} 条历史消息，节省约 ${res.savedChars || 0} 字符上下文`,
      { duration: 2600 },
    );
  } catch (err) {
    showSaveStatus(`压缩失败：${cleanIpcError(err, '未知错误')}`, { isError: true, duration: 2600 });
  }
}

chatContext = window.createChatContextTools({
  el,
  getCurrentView: () => currentView,
  onRequestCompact: () => void triggerCompactConversation(),
  findMatchKeys: query => {
    const draft = currentDraft();
    if (!draft) return [];
    const msgs = getEffectiveMessages(draft);
    const keys = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (String(m?.content || '').toLowerCase().includes(query)) {
        keys.push(getMessageRenderKey(m, i));
      }
    }
    return keys;
  },
  revealMatchKey: key => {
    const draft = currentDraft();
    if (!draft) return null;
    return mountTurnPageForKey(draft, key).card;
  },
});

agentThreadReader = typeof window.createAgentThreadReader === 'function'
  ? window.createAgentThreadReader({
    el,
    desktop: window.desktop,
    getContext: () => {
      const draft = currentDraft();
      const displayedRunId = getDisplayedRunId(draft) || '';
      const runDetail = (activeRunDetail && activeRunDetail.runId === displayedRunId) ? activeRunDetail : null;
      return {
        draft,
        displayedRunId,
        runDetail,
        isHistorical: isViewingHistoricalRun(draft),
        projectRoot: projectInfo?.rootPath || draft?.projectRoot || '',
      };
    },
    onAnswerQuestion: async (questionId, answer) => {
      if (!questionId || !answer) return;
      await window.desktop.answerTaskQuestion({ questionId, answer });
      await refreshActiveRun();
    },
    onNavigateToApproval: (ap, item, targetCtx = null) => {
      const draft = currentDraft();
      if (!draft || !ap?.id) return;
      const displayedRunId = getDisplayedRunId(draft) || '';
      const expectedConvId = targetCtx?.convId || draft.id;
      const expectedRunId = targetCtx?.runId || ap.runId || item?.runId || displayedRunId;
      if (expectedConvId !== draft.id || (expectedRunId && displayedRunId && expectedRunId !== displayedRunId)) {
        pinnedComposerApprovalTarget = null;
        pendingApprovalFocus = null;
        return;
      }

      // Verify the exact target approval is still pending for this (conversation, run) before navigating
      const runDetail = activeRunDetail?.runId === displayedRunId ? activeRunDetail : null;
      const liveRunPending = (runDetail?.approvals || []).find(
        a => a && a.id === ap.id && a.decision === 'pending',
      ) || null;
      const liveDirectPending = (pendingDirectApprovalsByConv.get(draft.id) || []).find(
        a => a && a.id === ap.id && (!a.decision || a.decision === 'pending'),
      ) || null;
      const verifiedAp = liveRunPending || liveDirectPending;
      if (!verifiedAp) {
        if (pinnedComposerApprovalTarget?.approvalId === ap.id) pinnedComposerApprovalTarget = null;
        pendingApprovalFocus = null;
        showSaveStatus('该审批已过期或已处理', { duration: 2000 });
        return;
      }

      const isAcpTarget = verifiedAp.kind === 'acp_permission' || verifiedAp.isDirect;
      if (isAcpTarget) {
        pinnedComposerApprovalTarget = {
          conversationId: draft.id,
          runId: displayedRunId,
          approvalId: verifiedAp.id,
        };
        displayPlan(draft, { skipAnimation: true });
        const bar = el('composer-approval-bar');
        if (bar && !bar.classList.contains('hidden') && bar.dataset.approvalId === verifiedAp.id) {
          bar.scrollIntoView({ block: 'nearest' });
          const neutralTarget = bar.querySelector('.cab-info') || bar;
          if (neutralTarget) {
            if (!neutralTarget.hasAttribute('tabindex')) neutralTarget.setAttribute('tabindex', '-1');
            try { neutralTarget.focus({ preventScroll: true }); } catch {}
          }
        }
        return;
      }

      pendingApprovalFocus = {
        conversationId: draft.id,
        runId: displayedRunId,
        approvalId: verifiedAp.id,
        taskId: item?.taskId || verifiedAp.taskId || null,
        strictIdOnly: true,
        neutralFocus: true,
      };
      displayPlan(draft, { skipAnimation: true });
      flushPendingApprovalFocus();
      const wrap = el('exec-approval-rows');
      const matchedRow = wrap && !wrap.classList.contains('hidden')
        ? wrap.querySelector(`.exec-approval-row[data-approval-key="${CSS.escape(`ap:${verifiedAp.id}`)}"]`)
        : null;
      if (!matchedRow) {
        pendingApprovalFocus = null;
      }
    },
    onNavigateToTaskActions: item => {
      const draft = currentDraft();
      if (!draft || !item?.taskId) return;
      if (!isExecExpanded(draft)) {
        executionExpandedByConv.set(draft.id, true);
        applyExecExpandedState(draft, true, { animate: false, preserveAnchor: false });
      }
      displayPlan(draft, { skipAnimation: true });
      const escId = CSS.escape(item.taskId);
      if (agentViewMode === 'grid') {
        const card = el('plan')?.querySelector(`.task-card[data-task-id="${escId}"]`);
        if (card) {
          if (!card.hasAttribute('tabindex')) card.setAttribute('tabindex', '-1');
          card.scrollIntoView({ block: 'nearest' });
          try { card.focus({ preventScroll: true }); } catch {}
        }
      } else {
        selectAgentTask(item.taskId, true, false);
        const row = el('agents-roster')?.querySelector(`[data-task-id="${escId}"]`);
        if (row) {
          if (!row.hasAttribute('tabindex')) row.setAttribute('tabindex', '-1');
          row.scrollIntoView({ block: 'nearest' });
          try { row.focus({ preventScroll: true }); } catch {}
        }
      }
    },
    onViewDiff: (item, diffArt) => {
      if (!item || !diffArt) return;
      showInspector(true);
      switchInspectorTab('changes');
      renderUnifiedDiff(`${item.planKey || item.id || 'task'} (${diffArt.metadata?.branch || 'worktree'})`, diffArt.content);
    },
    onCancelTaskQuotaWait: async payload => {
      const res = await window.desktop.cancel(payload);
      await refreshActiveRun();
      return res;
    },
    onOpenAnalytics: () => {
      switchView('analytics');
    },
    formatElapsed,
    deriveTaskVisualStatus,
    formatTaskDisplayName,
    copyToClipboard,
  })
  : null;

document.addEventListener('orca:send-to-terminal', async e => {
  if (e.target?.closest?.('#agent-thread-reader')) return;
  const command = typeof e?.detail?.command === 'string' ? e.detail.command : '';
  if (!command.trim()) return;
  showInspector(true);
  switchInspectorTab('terminal');
  const res = await terminalPanel?.prefillCommand?.(command);
  if (res?.status === 'prefilled') {
    showSaveStatus('已填入项目终端，确认后按回车执行', { duration: 2200 });
  } else if (res?.status === 'preview_multiline') {
    showSaveStatus('多行脚本已在终端区展示原文，未写入终端', { duration: 2800 });
  } else if (res?.status === 'blocked_control') {
    showSaveStatus('命令含控制字符，已阻止写入终端', { duration: 2800 });
  } else if (res?.status === 'failed') {
    showSaveStatus('填入项目终端失败，请重试', { duration: 2400 });
  }
});

async function triggerExportConversationMarkdown() {
  if (!active || typeof window.desktop.exportConversationMarkdown !== 'function') return;
  try {
    const res = await window.desktop.exportConversationMarkdown({ conversationId: active, saveDialog: true });
    if (res?.ok && !res.canceled) {
      showSaveStatus(`✓ 已导出 Markdown：${res.filePath}`, { duration: 2600 });
    }
  } catch (err) {
    showSaveStatus(`导出失败：${err?.message || '未知错误'}`, { duration: 2600 });
  }
}
el('topbar-export-md-btn')?.addEventListener('click', () => void triggerExportConversationMarkdown());

if (typeof window.desktop.onMenuCommand === 'function') {
  window.desktop.onMenuCommand(cmd => {
    executeGlobalCommand(cmd);
  });
}

if (typeof window.desktop.onNotificationNavigate === 'function') {
  window.desktop.onNotificationNavigate(target => {
    if (!target || typeof target !== 'object') return;
    if (target.kind === 'approval') void navigateToApproval(target);
    else if (target.kind === 'delivery') void navigateToDelivery(target);
    else if (target.kind === 'task') void navigateToTask(target);
    else if (target.conversationId) void navigateToConversation(target.conversationId);
  });
}

// ===== Boot Sequence =====
window.desktop.readSettings().then(loaded => {
  appSettings = loaded;
  applyAppearance(appSettings);
  renderSettingsPanel();
  renderExecutionModePill();
  void refreshDuoPresets();
}).catch(() => {});

window.desktop.modelSettings().then(displaySettings).catch(() => {
  el('ins-model-summary').textContent = '读取设置失败';
});

const initial = drafts.find(d => d.id === active) ?? drafts[0];
if (initial) openDraft(initial);
else newDraft();

void refreshProject();
void scan();
void refreshPlugins();

window.desktop.history().then(records => {
  applyHistoryRecords(records);
  displayDrafts({ skipAnimation: true });
  void refreshActiveRun();
  void syncLiveMainQuotaWaitStatesOnce();
  const cur = currentDraft();
  if (cur?.id) void refreshQueueState(cur.id);
  notifyPluginViewSubscribers({ type: 'host.context_changed', context: getCurrentPluginHostContext() });
  scheduleTaskBoardSidebarBadgeSync();
  void layoutShell?.refreshSidebarUsagePill?.();
}).catch(() => {});
