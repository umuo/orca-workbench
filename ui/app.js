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
let selectedDiffPath = null;
let lastDiffText = '';
let currentTreeDir = '';
let lastViewedFileContent = '';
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
let pendingDeliveryFocus = null;
const mountedPluginViews = new Map();
const pluginViewEventSubscribers = new Set();
let lastCatalog = null;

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
let setDuoLeadModelPicker = null;
let setDuoBuilderModelPicker = null;
let setDuoNewLeadModelPicker = null;
let setDuoNewBuilderModelPicker = null;
const settingsAgentModelPickers = [];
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
const liveTurnByConv = new Map();
let liveTurnRenderTimer = null;
const pendingCanvasStreamConvs = new Set();
let canvasLiveRenderTimer = null;

const STATE_LABELS = {
  CREATED: '已创建',
  BLOCKED: '等待依赖',
  READY: '待执行',
  RUNNING: '执行中',
  WAITING_APPROVAL: '待审批',
  WAITING_AGENT: '等待 Agent',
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
  CANCEL_REQUESTED: 'warn',
  SUCCEEDED: 'success',
  FAILED: 'danger',
  INTERRUPTED: 'danger',
  CANCELLED: '',
  READY: '',
  BLOCKED: '',
};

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
  maxConcurrency: 3,
  maxDelegationDepth: 1,
  maxRetriesPerTask: 2,
  maxRepairRounds: 2,
  maxTasksPerRun: 12,
  planningTimeoutSec: 120,
  taskTimeoutSec: 120,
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
  if (permBtn) {
    permBtn.dataset.mode = runtimeMode;
    permBtn.title = `权限模式：${cfg.label}（${cfg.desc}）`;
  }
  if (permLabel) permLabel.textContent = cfg.label;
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
  if (!labelEl) return;
  const sel = el('composer-model-select');
  const srcSel = el('composer-source-select');
  let chosenLabel = '';
  if (sel) {
    const opt = sel.selectedOptions?.[0];
    if (opt && opt.value) {
      chosenLabel = (opt.textContent || opt.value).trim();
    } else if (sel.value) {
      chosenLabel = sel.value;
    }
  }
  if (!chosenLabel && srcSel) {
    const srcOpt = srcSel.selectedOptions?.[0];
    chosenLabel = (srcOpt?.textContent || '').trim() || '选择模型';
  }
  if (!chosenLabel) chosenLabel = '选择模型';
  labelEl.textContent = chosenLabel.length > 28 ? `${chosenLabel.slice(0, 26)}…` : chosenLabel;

  if (knobEl) {
    const acpWrap = el('composer-acp-options');
    let knobText = '';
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
}
let lastModelSettings = null;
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
const workspaceScrollTopByConv = new Map();
const knownMessageKeysByConv = new Map();
const hydratedConversations = new Set();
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

function isConversationBusy(draft) {
  if (!draft) return false;
  if (isDraftReplying(draft)) return true;
  if (draft.execution?.isBusy) return true;
  const tasks = draft.plan || [];
  return tasks.some(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state));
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
    node.classList.remove('visible', 'error');
    return;
  }
  saveStatusOwnerConvId = convId || active || null;
  saveStatusLockUntil = priority === 'receipt' ? now + Math.max(duration, 1600) : 0;
  node.textContent = text;
  node.classList.toggle('error', Boolean(isError));
  node.classList.add('visible');
  if (!persist) {
    saveStatusTimer = setTimeout(() => {
      node.classList.remove('visible');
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
}

function runSubtleFadeIn(node, duration = 120) {
  if (!node) return;
  cancelFadeAnimation(node);
  if (prefersReducedMotion() || typeof node.animate !== 'function') return;
  const anim = node.animate(
    [{ opacity: 0 }, { opacity: 1 }],
    { duration, easing: 'cubic-bezier(0.2, 0, 0, 1)', fill: 'none' },
  );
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
function saveCurrentWorkspaceScroll() {
  const scroller = el('timeline-scroll');
  if (!scroller || currentView !== 'workspace') return;
  savedWorkspaceScrollTop = scroller.scrollTop;
  if (active) workspaceScrollTopByConv.set(active, scroller.scrollTop);
  const ta = el('draft');
  if (active && ta) {
    composerCaretByConv.set(active, {
      selectionStart: ta.selectionStart ?? ta.value.length,
      selectionEnd: ta.selectionEnd ?? ta.value.length,
      hadFocus: document.activeElement === ta,
    });
  }
}

function restoreWorkspaceScroll(convId = active) {
  const scroller = el('timeline-scroll');
  if (!scroller) return;
  const hasSaved = Boolean(convId && workspaceScrollTopByConv.has(convId));
  const targetTop = hasSaved
    ? workspaceScrollTopByConv.get(convId)
    : (el('conversation-turns')?.childNodes?.length ? scroller.scrollHeight : savedWorkspaceScrollTop);
  if (Number.isFinite(targetTop) && targetTop >= 0) {
    suppressWorkspaceScrollSave = true;
    scroller.scrollTop = targetTop;
    requestAnimationFrame(() => {
      if (currentView === 'workspace' && (!convId || active === convId)) {
        scroller.scrollTop = targetTop;
        scheduleChatAnchorActiveSync();
      }
      suppressWorkspaceScrollSave = false;
    });
  }
}

el('timeline-scroll').addEventListener('scroll', () => {
  if (currentView === 'workspace' && chatAnchors.length) scheduleChatAnchorActiveSync();
  if (currentView !== 'workspace' || suppressWorkspaceScrollSave) return;
  const top = el('timeline-scroll').scrollTop;
  if (active && pendingScrollRestoreConvId === active && top === 0 && (workspaceScrollTopByConv.get(active) || 0) > 0) {
    return;
  }
  if (active && pendingScrollRestoreConvId === active) {
    pendingScrollRestoreConvId = null;
  }
  savedWorkspaceScrollTop = top;
  if (active) workspaceScrollTopByConv.set(active, top);
}, { passive: true });

function switchView(target, settingsSection = null) {
  const prevView = currentView;
  const wasSettings = prevView === 'settings';
  if (prevView === 'workspace' && target !== 'workspace') {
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
    pluginHost: el('view-plugin-host'),
    settings: el('view-settings'),
  };
  for (const [key, pane] of Object.entries(panes)) {
    if (!pane) continue;
    cancelFadeAnimation(pane);
    const show = isPluginTarget ? key === 'pluginHost' : key === target;
    pane.classList.toggle('hidden', !show);
  }
  const openCanvasBtn = el('open-canvas-btn');
  if (openCanvasBtn) {
    openCanvasBtn.classList.toggle('active', target === 'canvas');
    openCanvasBtn.setAttribute('aria-pressed', String(target === 'canvas'));
  }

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
  if (target === 'team') renderTeamMatrix();
  if (target === 'canvas') {
    const canvasCtrl = ensureConversationCanvas();
    if (canvasCtrl) canvasCtrl.open(canvasFocusConvId || active);
  }
  if (target === 'workspace') {
    restoreWorkspaceScroll(active);
    renderChatAnchors(currentDraft());
  } else {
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

for (const pair of COMPOSER_POPOVER_PAIRS) {
  const btn = el(pair.btnId);
  if (!btn) continue;
  btn.onclick = e => {
    e.stopPropagation();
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

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    for (const pair of COMPOSER_POPOVER_PAIRS) {
      const pop = el(pair.popId);
      if (pop && !pop.classList.contains('hidden')) {
        e.preventDefault();
        closeComposerPopover(pair.popId, pair.btnId);
        el(pair.btnId)?.focus();
      }
    }
  }
});

el('composer-team-pill').onclick = () => {
  closeComposerSettingsPopover();
  showInspector(true);
  switchInspectorTab('agents');
};

// ===== Right Inspector Tabs (Default: File Changes) =====
function switchInspectorTab(tab) {
  for (const b of document.querySelectorAll('.ins-tab')) {
    const isCurrent = b.dataset.tab === tab;
    b.classList.toggle('active', isCurrent);
    b.setAttribute('aria-selected', String(isCurrent));
  }
  for (const id of ['changes', 'files', 'agents', 'events']) {
    el('ins-' + id).classList.toggle('hidden', id !== tab);
  }
  if (tab === 'files') void loadProjectTree(currentTreeDir);
}

for (const btn of document.querySelectorAll('.ins-tab')) {
  btn.onclick = () => switchInspectorTab(btn.dataset.tab);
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

function showInspector(open, persist = true) {
  el('inspector').hidden = !open;
  document.body.classList.toggle('closed', !open);
  el('toggle').setAttribute('aria-expanded', String(open));
  if (persist) localStorage.setItem('super-agent.inspectorOpen', String(Boolean(open)));
  applySidebarWidth(null);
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
function renderProjectInfo(info) {
  projectInfo = info;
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

function renderUnifiedDiff(title, diffText) {
  lastDiffText = diffText || '';
  el('diff-viewer-path').textContent = title;
  const body = el('diff-viewer-body');
  const lines = lastDiffText.split('\n');
  if (!lastDiffText.trim()) {
    const empty = document.createElement('div');
    empty.className = 'diff-empty';
    empty.textContent = '暂无可展示的文本差异';
    body.replaceChildren(empty);
  } else {
    body.replaceChildren(...lines.map(line => {
      const div = document.createElement('div');
      let cls = 'diff-line';
      if (line.startsWith('@@')) cls += ' hunk';
      else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) cls += ' meta';
      else if (line.startsWith('+')) cls += ' add';
      else if (line.startsWith('-')) cls += ' del';
      div.className = cls;
      div.textContent = line || ' ';
      return div;
    }));
  }
  el('diff-viewer-box').classList.remove('hidden');
}

el('diff-viewer-copy').onclick = () => copyToClipboard(lastDiffText, el('diff-viewer-copy'));
el('diff-viewer-close').onclick = () => {
  selectedDiffPath = null;
  lastDiffText = '';
  el('diff-viewer-box').classList.add('hidden');
  for (const row of el('changed-files-list').children) row.classList.remove('selected');
};

// ===== Right Panel Read-Only Project File Tree & Viewer =====
function renderTreeBreadcrumb(relDir) {
  const wrap = el('file-tree-breadcrumb');
  if (!wrap) return;
  const rootBtn = document.createElement('button');
  rootBtn.type = 'button';
  rootBtn.className = 'crumb-btn';
  rootBtn.textContent = projectInfo?.rootPath ? projectInfo.rootPath.split('/').filter(Boolean).pop() : '根目录';
  rootBtn.onclick = () => void loadProjectTree('');
  const nodes = [rootBtn];

  if (relDir) {
    const parts = relDir.split('/').filter(Boolean);
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.textContent = '/';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crumb-btn';
      btn.textContent = part;
      const targetDir = acc;
      btn.onclick = () => void loadProjectTree(targetDir);
      nodes.push(sep, btn);
    }
  }
  wrap.replaceChildren(...nodes);
}

function resolveMarkdownFileLink(rawHref, startAttr = null, endAttr = null) {
  let href = String(rawHref || '').trim();
  let startLine = startAttr ? Number(startAttr) : null;
  let endLine = endAttr ? Number(endAttr) : null;

  const hashIdx = href.indexOf('#');
  if (hashIdx >= 0) {
    const hash = href.slice(hashIdx + 1);
    href = href.slice(0, hashIdx);
    const m = hash.match(/^L(\d+)(?:-L?(\d+))?$/i);
    if (m && !Number.isInteger(startLine)) {
      startLine = Number(m[1]);
      endLine = Number(m[2] || m[1]);
    }
  }

  let fsPath = href;
  if (fsPath.startsWith('file://')) {
    fsPath = fsPath.slice('file://'.length);
    try { fsPath = decodeURIComponent(fsPath); } catch {}
    fsPath = fsPath.replace(/^\/([A-Za-z]:\/)/, '$1');
  } else {
    try { fsPath = decodeURIComponent(fsPath); } catch {}
  }

  const isDirHint = fsPath.endsWith('/');
  let relPath = fsPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const rootNorm = String(projectInfo?.rootPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (rootNorm) {
    if (relPath === rootNorm || relPath === `${rootNorm}/`) {
      relPath = '';
    } else if (relPath.startsWith(`${rootNorm}/`)) {
      relPath = relPath.slice(rootNorm.length + 1);
    }
  }
  if (!isDirHint) {
    relPath = relPath.replace(/\/+$/, '');
  }
  return {
    relPath,
    isDirHint,
    startLine: Number.isInteger(startLine) && startLine > 0 ? startLine : null,
    endLine: Number.isInteger(endLine) && endLine > 0 ? endLine : null,
  };
}

async function openProjectFile(relPath, { startLine = null, endLine = null } = {}) {
  try {
    const res = await window.desktop.projectReadFile(relPath);
    const lineTag = Number.isInteger(startLine)
      ? `#L${startLine}${Number.isInteger(endLine) && endLine !== startLine ? `-L${endLine}` : ''}`
      : '';
    el('file-viewer-path').textContent = `${res.path || relPath}${lineTag}`;
    const bodyEl = el('file-viewer-body');
    if (res.binary) {
      lastViewedFileContent = '';
      bodyEl.textContent = `二进制文件（${res.sizeBytes} 字节），暂不支持文本预览。`;
    } else {
      lastViewedFileContent = res.content || '';
      const displayText = lastViewedFileContent + (res.truncated ? '\n\n…（文件超过 200 KB，已截断显示）' : '');
      if (typeof window.renderHighlightedCodeLinesInto === 'function') {
        const firstHl = window.renderHighlightedCodeLinesInto(bodyEl, displayText, res.path || relPath, { startLine, endLine });
        el('file-viewer-box').classList.remove('hidden');
        if (firstHl) {
          requestAnimationFrame(() => firstHl.scrollIntoView({ block: 'center', behavior: 'smooth' }));
        }
        return;
      }
      bodyEl.textContent = displayText;
    }
    el('file-viewer-box').classList.remove('hidden');
  } catch (err) {
    const msg = String(err?.message || '未知错误');
    if (msg.includes('NOT_A_FILE')) {
      el('file-viewer-box').classList.add('hidden');
      await loadProjectTree(String(relPath || '').replace(/\/+$/, ''));
      return;
    }
    el('file-viewer-path').textContent = relPath;
    lastViewedFileContent = '';
    el('file-viewer-body').textContent = `读取失败：${msg}`;
    el('file-viewer-box').classList.remove('hidden');
  }
}

async function openMarkdownFilePreview({ href, startLine = null, endLine = null }) {
  const target = resolveMarkdownFileLink(href, startLine, endLine);
  showInspector(true);
  switchInspectorTab('files');
  const cleanRel = String(target.relPath || '').replace(/\/+$/, '');
  if (target.isDirHint || !cleanRel) {
    el('file-viewer-box')?.classList.add('hidden');
    await loadProjectTree(cleanRel);
    return;
  }
  const slashIdx = cleanRel.lastIndexOf('/');
  const parentDir = slashIdx > 0 && !cleanRel.startsWith('/') ? cleanRel.slice(0, slashIdx) : '';
  if (parentDir && parentDir !== currentTreeDir) {
    void loadProjectTree(parentDir);
  }
  await openProjectFile(cleanRel, { startLine: target.startLine, endLine: target.endLine });
}

async function loadProjectTree(relDir = '') {
  currentTreeDir = relDir;
  renderTreeBreadcrumb(relDir);
  const listEl = el('file-tree-list');
  if (!listEl) return;
  try {
    const data = await window.desktop.projectTree(relDir);
    const items = [];
    if (relDir) {
      const parentDir = relDir.split('/').slice(0, -1).join('/');
      const upBtn = document.createElement('button');
      upBtn.type = 'button';
      upBtn.className = 'file-change-row';
      const icon = document.createElement('span');
      icon.className = 'file-kind-icon';
      icon.textContent = '↩';
      const name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = '..（返回上级）';
      upBtn.append(icon, name);
      upBtn.onclick = () => void loadProjectTree(parentDir);
      items.push(upBtn);
    }
    for (const entry of data.entries || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'file-change-row';
      const icon = document.createElement('span');
      icon.className = 'file-kind-icon';
      icon.textContent = entry.kind === 'dir' ? '▸' : '·';
      const name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = entry.kind === 'dir' ? `${entry.name}/` : entry.name;
      btn.append(icon, name);
      btn.onclick = () => {
        if (entry.kind === 'dir') void loadProjectTree(entry.path);
        else void openProjectFile(entry.path);
      };
      items.push(btn);
    }
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'diff-empty';
      empty.textContent = '空目录';
      listEl.replaceChildren(empty);
    } else {
      listEl.replaceChildren(...items);
    }
  } catch {
    const errEl = document.createElement('div');
    errEl.className = 'diff-empty';
    errEl.textContent = '读取工作空间目录失败';
    listEl.replaceChildren(errEl);
  }
}

el('refresh-tree').onclick = () => void loadProjectTree(currentTreeDir);
el('file-viewer-copy').onclick = () => copyToClipboard(lastViewedFileContent, el('file-viewer-copy'));
el('file-viewer-close').onclick = () => {
  lastViewedFileContent = '';
  el('file-viewer-box').classList.add('hidden');
};

document.addEventListener('click', e => {
  const fileBtn = e.target?.closest?.('.md-file-link');
  if (fileBtn) {
    e.preventDefault();
    const href = fileBtn.dataset.fileHref || '';
    const startLine = fileBtn.dataset.fileStartLine ? Number(fileBtn.dataset.fileStartLine) : null;
    const endLine = fileBtn.dataset.fileEndLine ? Number(fileBtn.dataset.fileEndLine) : null;
    if (href) void openMarkdownFilePreview({ href, startLine, endLine });
    return;
  }
  const extBtn = e.target?.closest?.('.md-ext-link');
  if (extBtn) {
    e.preventDefault();
    const href = extBtn.dataset.extHref || '';
    if (href && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(href).then(() => {
        showSaveStatus(`已复制链接：${href.slice(0, 48)}`, { duration: 1800 });
      }).catch(() => {});
    }
  }
});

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

async function openFileDiff(filePath, rowEl) {
  selectedDiffPath = filePath;
  for (const r of el('changed-files-list').children) r.classList.remove('selected');
  if (rowEl) rowEl.classList.add('selected');
  try {
    const res = await window.desktop.projectFileDiff(filePath);
    renderUnifiedDiff(res.path || filePath, res.diff);
  } catch {
    renderUnifiedDiff(filePath, '读取差异失败');
  }
}

async function refreshProjectChanges() {
  try {
    const data = await window.desktop.projectChanges();
    el('diff-branch').textContent = data.isGit ? `⎇ ${data.branch}` : '非 Git 目录';
    const count = data.files?.length || 0;
    el('changed-file-count').textContent = `${count} 个文件`;

    const badge = el('topbar-diff-count');
    badge.textContent = String(count);
    badge.classList.toggle('hidden', count === 0);

    const statsWrap = el('diff-stats');
    statsWrap.replaceChildren();
    if (data.totalAdditions > 0 || data.totalDeletions > 0) {
      const addSpan = document.createElement('span');
      addSpan.className = 'stat-add';
      addSpan.textContent = `+${data.totalAdditions}`;
      const delSpan = document.createElement('span');
      delSpan.className = 'stat-del';
      delSpan.textContent = `-${data.totalDeletions}`;
      statsWrap.append(addSpan, delSpan);
    }

    const listEl = el('changed-files-list');
    if (!data.isGit) {
      const msg = document.createElement('div');
      msg.className = 'diff-empty';
      msg.textContent = '当前目录不是 Git 仓库，切换至 Git 项目即可实时查看文件变更与 Diff。';
      listEl.replaceChildren(msg);
      return;
    }
    if (!count) {
      const msg = document.createElement('div');
      msg.className = 'diff-empty';
      msg.textContent = '当前工作区干净，暂无文件变更。';
      listEl.replaceChildren(msg);
      return;
    }

    listEl.replaceChildren(...data.files.map(file => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'file-change-row' + (file.path === selectedDiffPath ? ' selected' : '');

      const st = document.createElement('span');
      st.className = `file-status ${file.status}`;
      st.textContent = file.status;

      const parts = file.path.split('/');
      const name = parts.pop();
      const dir = parts.join('/');

      const pWrap = document.createElement('span');
      pWrap.className = 'file-path-wrap';
      const nEl = document.createElement('span');
      nEl.className = 'file-name';
      nEl.textContent = name;
      pWrap.append(nEl);
      if (dir) {
        const dEl = document.createElement('span');
        dEl.className = 'file-dir';
        dEl.textContent = dir;
        pWrap.append(dEl);
      }

      const fStat = document.createElement('span');
      fStat.className = 'file-stat';
      if (file.additions > 0) {
        const a = document.createElement('span');
        a.className = 'stat-add';
        a.textContent = `+${file.additions}`;
        fStat.append(a);
      }
      if (file.deletions > 0) {
        const d = document.createElement('span');
        d.className = 'stat-del';
        d.textContent = `-${file.deletions}`;
        fStat.append(d);
      }

      btn.append(st, pWrap, fStat);
      btn.onclick = () => void openFileDiff(file.path, btn);
      return btn;
    }));
  } catch {}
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
  const wrap = el('exec-approval-rows');
  if (!wrap || wrap.classList.contains('hidden')) return;

  const { approvalId, taskId } = pendingApprovalFocus;
  const rows = [...wrap.querySelectorAll('.exec-approval-row')];
  if (!rows.length) return;

  const targetRow = (approvalId && rows.find(r => r.dataset.approvalKey === `ap:${approvalId}`))
    || (taskId && rows.find(r => r.dataset.approvalKey === `task:${taskId}`))
    || rows.find(r => r.classList.contains('is-pending'))
    || rows[0];
  if (!targetRow) return;

  pendingApprovalFocus = null;
  for (const r of rows) r.classList.remove('just-focused');
  targetRow.classList.add('just-focused');
  setTimeout(() => targetRow.classList.remove('just-focused'), 1400);
  targetRow.scrollIntoView({ block: 'nearest' });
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
    replayRunEvents: async (runId, afterSeq = 0, limit = 120) => {
      requireCap('tasks:read');
      if (!runId || typeof window.desktop.replayEvents !== 'function') return { events: [], cursor: afterSeq };
      return window.desktop.replayEvents(runId, afterSeq, limit);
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
      return window.desktop.retry(taskId, expectedVersion);
    },
    setAutopilotMode: async enabled => {
      requireCap('tasks:control');
      const next = await updateAppSettings({ autopilotMode: Boolean(enabled) });
      return { autopilotMode: Boolean(next?.autopilotMode) };
    },
    createDelegatedTask: async ({ goal, teamIds = null, mentions = [], projectRoot = null, autopilotMode = undefined } = {}) => {
      requireCap('tasks:control');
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
        replyingConversations.delete(draft.id);
        replyingStartedAt.delete(draft.id);
        draft.isReplying = false;
        scheduleSidebarRender();
        scheduleTaskBoardSidebarBadgeSync();
      }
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
    navigateToConversation: async conversationId => {
      if (!conversationId) return false;
      const targetDraft = await resolveDraftByConversationId(conversationId);
      if (!targetDraft) return false;
      pendingApprovalFocus = null;
      pendingDeliveryFocus = null;
      switchView('workspace');
      await openDraft(targetDraft);
      return true;
    },
    navigateToTask: async ({ conversationId, runId = null, taskId } = {}) => {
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
    },
    navigateToApproval: async ({ conversationId, runId = null, taskId = null, approvalId = null } = {}) => {
      if (!conversationId) return false;
      const targetDraft = await resolveDraftByConversationId(conversationId);
      if (!targetDraft) return false;
      pendingDeliveryFocus = null;
      pendingApprovalFocus = { conversationId, runId: runId || null, taskId, approvalId };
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
    },
    navigateToDelivery: async ({ conversationId, runId = null, deliveryId = null, evidenceTab = null, openHandoff = false, targetRoundNo = null } = {}) => {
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
    },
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
    const hasPendingApproval = Boolean(work.pendingApproval) || roundTasks.some(t => t.state === 'WAITING_APPROVAL');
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
    if (task.pendingApproval || st === 'WAITING_APPROVAL' || st === 'FAILED' || st === 'INTERRUPTED') {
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
  notifyPluginViewSubscribers({ type: 'host.context_changed', context: getCurrentPluginHostContext() });
}

async function applyProjectSwitchResult(info, { bindToCurrentDraft = true, openNewChat = false } = {}) {
  renderProjectInfo(info);
  selectedDiffPath = null;
  currentTreeDir = '';
  el('diff-viewer-box').classList.add('hidden');
  el('file-viewer-box').classList.add('hidden');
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
    setTimeout(() => el('proj-create-name')?.focus({ preventScroll: true }), 0);
  } else if (tab === 'clone') {
    updateCloneProjectPreview();
    setTimeout(() => el('proj-clone-url')?.focus({ preventScroll: true }), 0);
  } else {
    renderProjectModalRecentList();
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
  if (backdrop) {
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }
  el('proj-create-error')?.classList.add('hidden');
  el('proj-clone-error')?.classList.add('hidden');
  if (restoreFocus && prev?.returnFocusEl?.isConnected) {
    prev.returnFocusEl.focus({ preventScroll: true });
  }
}

async function openProjectModal(initialTab = 'local') {
  const backdrop = el('project-modal-backdrop');
  if (!backdrop) return;
  activeProjectModal = {
    tab: initialTab,
    returnFocusEl: document.activeElement instanceof HTMLElement ? document.activeElement : null,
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
el('btn-run-tests').onclick = () => void triggerWorkspaceTests();

window.desktop.onWorkspaceChanged(() => {
  void refreshProject();
});

// ===== Team & Capability Matrix =====
function displayTeam() {
  if (!agents.length) {
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.style.fontSize = '12px';
    empty.textContent = '尚未添加 ACP Agent（请在 ⚙ 设置 → Agent 手动添加）';
    el('agents').replaceChildren(empty);
    return;
  }
  el('agents').replaceChildren(...agents.map(agent => {
    const row = document.createElement('div');
    row.className = 'member ' + agent.id;

    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = { codex: '›_', antigravity: '✦', claude: '✳', opencode: '[]' }[agent.driverId || agent.id] || '●';

    const label = document.createElement('label');
    label.textContent = agent.name;
    const sub = document.createElement('small');
    sub.textContent = agent.canExecute
      ? 'ACP · 可参与编排执行'
      : agent.nativeAcp
      ? 'ACP · 仅连接测试'
      : agent.binary
      ? '已安装 · 缺少 ACP 适配器'
      : '未检测到本机 CLI';
    label.append(sub);

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.id = 'allow-' + agent.id;
    label.htmlFor = checkbox.id;
    checkbox.checked = team().some(a => a.id === agent.id);
    checkbox.disabled = !agent.canExecute || replyingConversations.size > 0;
    checkbox.onchange = () => {
      excluded = excluded.filter(id => id !== agent.id);
      if (!checkbox.checked) excluded.push(agent.id);
      localStorage.setItem('super-agent.excluded', JSON.stringify(excluded));
      displayTeam();
      displayDrafts();
    };

    row.append(badge, label, checkbox);

    if (agent.nativeAcp) {
      const test = document.createElement('button');
      test.className = 'test';
      test.textContent = '测试 ACP 连接';
      test.onclick = async () => {
        test.disabled = true;
        el('connection').textContent = `正在测试 ${agent.name} ACP 握手…`;
        try {
          const res = await window.desktop.probe(agent.id);
          const ver = typeof res === 'object' ? res.protocolVersion : res;
          el('connection').textContent = `${agent.name} · ACP v${ver} 握手成功`;
          await scan();
        } catch {
          el('connection').textContent = `${agent.name} 连接失败，请检查官方 CLI 及认证状态。`;
        } finally {
          test.disabled = false;
        }
      };
      row.append(test);
    }
    return row;
  }));

  const count = team().length;
  el('status').textContent = `${count} 位手下已启用`;
  el('composer-team-label').textContent = `${count} 位手下`;
  renderTeamMatrix();
  if (currentView === 'settings') renderSettingsAgents();
}

function renderTeamMatrix() {
  const container = el('team-matrix');
  if (!container) return;
  container.replaceChildren(...agents.map(agent => {
    const card = document.createElement('div');
    card.className = 'matrix-card';

    const top = document.createElement('div');
    top.className = 'matrix-top';
    const info = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = `${agent.name} (${agent.vendor})`;
    const pathLine = document.createElement('div');
    pathLine.className = 'muted';
    pathLine.textContent = agent.binary ? `CLI: ${agent.binary}` : '未在本机 PATH 中检测到 CLI';
    info.append(title, pathLine);

    const pill = document.createElement('span');
    pill.className = 'pill ' + (agent.canExecute ? 'success' : agent.nativeAcp ? 'info' : '');
    pill.textContent = agent.canExecute ? 'ACP 可执行' : agent.nativeAcp ? 'ACP 仅握手' : '已禁用';
    top.append(info, pill);

    const capsRow = document.createElement('div');
    capsRow.className = 'caps-row';
    for (const [key, supported] of Object.entries(agent.capabilities || {})) {
      const c = document.createElement('span');
      c.className = 'pill ' + (supported ? 'info' : '');
      c.textContent = `${key}: ${supported ? '支持' : '不支持'}`;
      capsRow.append(c);
    }

    card.append(top, capsRow);
    return card;
  }));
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

// ===== Roles View =====
// Fallback mirrors runtime/roles.mjs ROLE_CAPABILITIES; replaced by `roles:meta` when available.
let roleCapabilities = [
  { id: 'plan', label: '规划设计' },
  { id: 'implement', label: '编码实现' },
  { id: 'review', label: '审查验收' },
  { id: 'test', label: '测试验证' },
];
let roleCapabilitiesLoaded = false;
// Unsaved "新建职位" form values; kept outside the DOM so rescans don't wipe user input.
let roleDraft = null;
// Unsaved edits of existing roles (roleId -> edited values), same reason as roleDraft.
const roleEdits = new Map();
// Tom Select instances created inside role cards; destroyed before every re-render.
const rolePickers = new Set();

function destroyRolePickers(pickers = rolePickers) {
  for (const picker of [...pickers]) {
    try { picker.destroy(); } catch {}
    pickers.delete(picker);
    rolePickers.delete(picker);
  }
}

function emptyRoleConfig() {
  return { capabilities: [], model: null, agentConfig: {}, skills: [] };
}

function cloneRoleForEdit(role) {
  const config = role.config || {};
  return {
    ...role,
    config: {
      ...emptyRoleConfig(),
      capabilities: [...(config.capabilities || [])],
      model: config.model || null,
      agentConfig: { ...(config.agentConfig || {}) },
      skills: [...(config.skills || [])],
    },
  };
}

async function ensureRoleCapabilities() {
  if (roleCapabilitiesLoaded || typeof window.desktop.getRoleMeta !== 'function') return;
  try {
    const meta = await window.desktop.getRoleMeta();
    if (Array.isArray(meta?.capabilities) && meta.capabilities.length) roleCapabilities = meta.capabilities;
    roleCapabilitiesLoaded = true;
  } catch {}
}

function openNewRoleDraft() {
  const defaultAgent = agents.find(a => a.canExecute) || agents[0];
  roleDraft = {
    id: '',
    name: '',
    description: '',
    profileId: defaultAgent?.id || '',
    mode: 'read-only',
    instructions: '',
    config: emptyRoleConfig(),
  };
  renderRolesView();
  const firstInput = el('roles-grid')?.querySelector('.role-card.is-new input');
  firstInput?.focus();
}
el('roles-new').onclick = () => {
  if (!roleDraft) openNewRoleDraft();
};

let rolesStatusTimer = null;
function showRolesStatus(text, { error = false, persist = false } = {}) {
  const node = el('roles-status');
  if (!node) return;
  clearTimeout(rolesStatusTimer);
  node.textContent = text || '';
  node.classList.toggle('is-error', error);
  node.classList.toggle('hidden', !text);
  if (text && !persist && !error) {
    rolesStatusTimer = setTimeout(() => node.classList.add('hidden'), 4000);
  }
}

el('roles-export').onclick = async () => {
  const btn = el('roles-export');
  btn.disabled = true;
  try {
    const res = await window.desktop.exportRoles(null);
    if (!res?.canceled) showRolesStatus(`✓ 已导出 ${res.count} 个职位到 ${res.filePath}`);
  } catch (err) {
    showRolesStatus(cleanIpcError(err, '导出失败'), { error: true });
  } finally {
    btn.disabled = false;
  }
};

el('roles-import').onclick = async () => {
  const btn = el('roles-import');
  btn.disabled = true;
  showRolesStatus('');
  let preview;
  try {
    preview = await window.desktop.pickRoleImport();
  } catch (err) {
    showRolesStatus(cleanIpcError(err, '导入失败'), { error: true });
    return;
  } finally {
    btn.disabled = false;
  }
  if (!preview || preview.canceled) return;
  const listNames = names => names.map(n => `@${n}`).join('、');
  const importCount = preview.created.length + preview.revived.length;
  const canOverwrite = preview.replaceable.length > 0;
  if (!importCount && !canOverwrite) {
    const reason = preview.overwriteError ? `；无法覆盖：${preview.overwriteError}` : '';
    showRolesStatus(`「${preview.fileName}」中的 ${preview.total} 个职位均已存在，未导入任何内容${reason}`, { error: true });
    return;
  }
  const missingAgents = preview.unknownAgents.filter(u => !u.existing);
  const missingIfOverwrite = preview.unknownAgents.filter(u => u.existing);
  const describe = overwrite => {
    const n = importCount + (overwrite ? preview.replaceable.length : 0);
    return `将从「${preview.fileName}」导入 ${n} 个职位（共 ${preview.total} 个）。`;
  };
  openConfirmActionDialog({
    title: '导入职位模板',
    desc: describe(false),
    warningLines: [
      preview.created.length ? `新建：${listNames(preview.created)}` : '',
      preview.revived.length ? `恢复已删除的职位：${listNames(preview.revived)}` : '',
      preview.skipped.length
        ? (canOverwrite
          ? `同 ID 已存在：${listNames(preview.skipped)}（默认保留本地版本，可勾选下方选项用模板覆盖）`
          : `同 ID 已存在，保留本地版本：${listNames(preview.skipped)}${preview.overwriteError ? `（无法覆盖：${preview.overwriteError}）` : ''}`)
        : '',
      missingAgents.length
        ? `未检测到绑定的 Agent：${missingAgents.map(u => `@${u.name}（${u.profileId}）`).join('、')}，导入后请重新绑定`
        : '',
      canOverwrite && missingIfOverwrite.length
        ? `覆盖后以下职位绑定的 Agent 未检测到：${missingIfOverwrite.map(u => `@${u.name}（${u.profileId}）`).join('、')}`
        : '',
    ],
    option: canOverwrite
      ? {
          label: `用模板覆盖同 ID 的 ${preview.replaceable.length} 个本地职位（模板中提供的字段会替换本地值）`,
          checked: !importCount,
          onChange: checked => {
            const descEl = el('confirm-dialog-desc');
            if (descEl) descEl.textContent = describe(checked);
            const confirmBtn = el('confirm-dialog-confirm');
            if (confirmBtn) confirmBtn.disabled = !checked && !importCount;
          },
        }
      : null,
    confirmLabel: '导入',
    busyLabel: '正在导入…',
    tone: 'primary',
    returnFocusEl: btn,
    onConfirm: async ({ optionChecked } = {}) => {
      setConfirmDialogBusy(true, '正在导入…');
      try {
        const res = await window.desktop.applyRoleImport(preview.token, { overwrite: optionChecked === true });
        roles = res.roles;
        // Overwritten roles must not keep stale unsaved edits from the old version.
        for (const id of res.replacedIds || []) roleEdits.delete(id);
        closeConfirmDialog({ restoreFocus: true });
        renderRolesView();
        const parts = [];
        if (res.created) parts.push(`新建 ${res.created} 个`);
        if (res.revived) parts.push(`恢复 ${res.revived} 个`);
        if (res.replaced) parts.push(`覆盖 ${res.replaced} 个`);
        if (res.skipped) parts.push(`跳过 ${res.skipped} 个`);
        showRolesStatus(`✓ 导入完成：${parts.join('，') || '无变更'}`);
      } catch (err) {
        closeConfirmDialog({ restoreFocus: true });
        showRolesStatus(cleanIpcError(err, '导入失败'), { error: true });
      }
    },
  });
};

/**
 * "个性化执行" section of a role card: model override, ACP config overrides and role Skills.
 * Returns the element plus the Tom Select instances it created (so they can be destroyed).
 */
function buildRoleExecSection(values) {
  const pickers = new Set();
  const track = picker => {
    if (!picker) return;
    pickers.add(picker);
    rolePickers.add(picker);
  };
  const agent = agents.find(a => a.id === values.profileId) || null;

  const section = document.createElement('fieldset');
  section.className = 'role-exec';
  const legend = document.createElement('legend');
  legend.textContent = '个性化执行';
  const hint = document.createElement('p');
  hint.className = 'role-exec-hint';
  hint.textContent = '仅对该职位的新任务生效，留空则跟随 Agent 默认；已创建的任务沿用创建时的配置。';
  section.append(legend, hint);

  // Model override (Tom Select: searchable + custom model ids).
  const modelSel = document.createElement('select');
  modelSel.className = 'role-model-select';
  populateAgentModelSelectElement(modelSel, agent, values.config.model || '', { emptyLabel: '跟随 Agent 默认' });
  const modelWrap = document.createElement('div');
  modelWrap.className = 'role-picker-wrap';
  modelWrap.append(modelSel);
  const modelLabel = document.createElement('label');
  modelLabel.append('模型', modelWrap);
  section.append(modelLabel);
  const modelPicker = createTomSelectForModel(modelSel, val => {
    values.config.model = val || null;
  }, { placeholder: '跟随 Agent 默认 / 搜索或输入模型 ID…' });
  if (modelPicker) {
    modelPicker.setValue(values.config.model || '', true);
    track(modelPicker);
  } else {
    modelSel.onchange = () => { values.config.model = modelSel.value || null; };
  }

  // ACP session config overrides (e.g. reasoning effort), only those the Agent advertises.
  const configOptions = (Array.isArray(agent?.configOptions) ? agent.configOptions : [])
    .filter(cfg => cfg?.id && Array.isArray(cfg.options) && cfg.options.length)
    .slice(0, 6);
  if (configOptions.length) {
    const grid = document.createElement('div');
    grid.className = 'role-exec-grid';
    for (const cfg of configOptions) {
      const sel = document.createElement('select');
      const inherited = agent.selectedConfig?.[cfg.id] || cfg.currentValue || '';
      const inheritOpt = document.createElement('option');
      inheritOpt.value = '';
      inheritOpt.textContent = inherited ? `跟随 Agent 默认（${inherited}）` : '跟随 Agent 默认';
      sel.append(inheritOpt);
      const current = values.config.agentConfig?.[cfg.id] || '';
      let hasCurrent = !current;
      for (const optDef of cfg.options) {
        const opt = document.createElement('option');
        opt.value = String(optDef.value ?? '');
        opt.textContent = optDef.name || String(optDef.value ?? '');
        if (opt.value === current) hasCurrent = true;
        sel.append(opt);
      }
      if (!hasCurrent) {
        const stale = document.createElement('option');
        stale.value = current;
        stale.textContent = `${current}（Agent 未提供）`;
        sel.append(stale);
      }
      sel.value = current;
      sel.onchange = () => {
        const next = { ...(values.config.agentConfig || {}) };
        if (sel.value) next[cfg.id] = sel.value;
        else delete next[cfg.id];
        values.config.agentConfig = next;
      };
      const label = document.createElement('label');
      label.title = cfg.description || cfg.name || cfg.id;
      label.append(cfg.name || cfg.id, sel);
      grid.append(label);
    }
    section.append(grid);
  }

  // Role Skills (multi-select). Unknown ids (skill removed / other project) stay visible.
  const skillSel = document.createElement('select');
  skillSel.multiple = true;
  skillSel.className = 'role-skills-select';
  const selectedSkills = new Set(values.config.skills || []);
  const known = new Set();
  for (const sk of installedSkills || []) {
    if (!sk?.id || known.has(sk.id)) continue;
    known.add(sk.id);
    const opt = document.createElement('option');
    opt.value = sk.id;
    opt.textContent = sk.name && sk.name !== sk.id ? `${sk.name} (${sk.id})` : sk.id;
    opt.selected = selectedSkills.has(sk.id);
    skillSel.append(opt);
  }
  for (const id of selectedSkills) {
    if (known.has(id)) continue;
    const opt = document.createElement('option');
    opt.value = id;
    opt.textContent = `${id}（当前项目未找到）`;
    opt.selected = true;
    skillSel.append(opt);
  }
  const skillWrap = document.createElement('div');
  skillWrap.className = 'role-picker-wrap';
  skillWrap.append(skillSel);
  const skillLabel = document.createElement('label');
  skillLabel.append('职位 Skills（自动注入该职位的每个任务，最多 12 个）', skillWrap);
  section.append(skillLabel);
  const readSkills = raw => (Array.isArray(raw) ? raw : String(raw || '').split(',')).map(s => s.trim()).filter(Boolean);
  if (typeof window.TomSelect === 'function') {
    const skillPicker = new window.TomSelect(skillSel, {
      plugins: ['remove_button'],
      dropdownParent: 'body',
      maxItems: 12,
      maxOptions: null,
      create: false,
      hideSelected: true,
      searchField: ['text', 'value'],
      placeholder: known.size ? '搜索并添加 Skill…' : '未发现本地 Skill（.agents/skills 等）',
      render: {
        option: data => {
          const div = document.createElement('div');
          div.className = 'duo-ts-option';
          div.textContent = data.text || data.value || '';
          return div;
        },
        item: data => {
          const div = document.createElement('div');
          div.className = 'role-skill-item';
          div.textContent = data.text || data.value || '';
          return div;
        },
        no_results: () => {
          const div = document.createElement('div');
          div.className = 'no-results';
          div.textContent = '没有匹配的 Skill';
          return div;
        },
      },
      onChange: raw => { values.config.skills = readSkills(raw); },
    });
    // Keep the saved order (Tom Select would otherwise follow <option> order).
    skillPicker.setValue([...(values.config.skills || [])], true);
    track(skillPicker);
  } else {
    skillSel.onchange = () => {
      values.config.skills = [...skillSel.selectedOptions].map(o => o.value);
    };
  }

  return { el: section, pickers };
}

function buildRoleCard(role, { isNew = false } = {}) {
  // Edits write into roleDraft / roleEdits so re-renders (e.g. agent rescans) keep them.
  const values = isNew ? role : (roleEdits.get(role.id) || cloneRoleForEdit(role));
  const hadUnsavedEdits = !isNew && roleEdits.has(role.id);

  const card = document.createElement('form');
  card.className = isNew ? 'role-card is-new' : 'role-card';
  card.dataset.roleId = role.id || '';
  if (!isNew) {
    const markDirty = () => {
      roleEdits.set(role.id, values);
      card.classList.add('is-dirty');
    };
    card.addEventListener('input', markDirty);
    card.addEventListener('change', markDirty);
    if (hadUnsavedEdits) card.classList.add('is-dirty');
  }

  const head = document.createElement('div');
  head.className = 'role-card-head';
  const h = document.createElement('strong');
  h.textContent = isNew ? '新建职位' : `@${role.name}`;
  const tags = document.createElement('div');
  tags.className = 'role-card-tags';
  if (!isNew) {
    if (role.builtin) {
      const builtinTag = document.createElement('span');
      builtinTag.className = 'role-tag';
      builtinTag.textContent = '内置';
      tags.append(builtinTag);
    }
    const idTag = document.createElement('span');
    idTag.className = 'mono-tag';
    idTag.textContent = role.id;
    tags.append(idTag);
  }
  head.append(h, tags);

  const fields = [];

  const nameInput = document.createElement('input');
  nameInput.value = values.name || '';
  nameInput.required = true;
  nameInput.maxLength = 64;
  nameInput.pattern = '[^\\s@]+';
  nameInput.title = '职位名称不能包含空格或 @';
  nameInput.placeholder = '例如：测试工程师';
  nameInput.oninput = () => { values.name = nameInput.value; };
  const nameLabel = document.createElement('label');
  nameLabel.append('职位名称（用于 @ 指派，不含空格）', nameInput);

  if (isNew) {
    const idInput = document.createElement('input');
    idInput.value = values.id || '';
    idInput.required = true;
    idInput.maxLength = 40;
    idInput.pattern = '[a-z][a-z0-9_\\-]{0,39}';
    idInput.placeholder = '例如：qa';
    idInput.className = 'mono-input';
    idInput.oninput = () => { values.id = idInput.value.trim(); };
    const idLabel = document.createElement('label');
    idLabel.append('职位 ID（创建后不可修改）', idInput);
    const row = document.createElement('div');
    row.className = 'role-card-row';
    row.append(nameLabel, idLabel);
    fields.push(row);
  } else {
    fields.push(nameLabel);
  }

  const descInput = document.createElement('textarea');
  descInput.rows = 2;
  descInput.maxLength = 400;
  descInput.value = values.description || '';
  descInput.placeholder = '职责说明，主控会据此决定把任务派给谁';
  descInput.oninput = () => { values.description = descInput.value; };
  const descLabel = document.createElement('label');
  descLabel.append('职责描述', descInput);
  fields.push(descLabel);

  const profileSelect = document.createElement('select');
  const knownAgent = agents.some(a => a.id === values.profileId);
  if (values.profileId && !knownAgent) {
    const opt = document.createElement('option');
    opt.value = values.profileId;
    opt.textContent = `${values.profileId}（未检测到）`;
    opt.selected = true;
    profileSelect.append(opt);
  }
  for (const a of agents) {
    const opt = document.createElement('option');
    opt.value = a.id;
    opt.textContent = `${a.name}${a.canExecute ? '' : '（不可用）'}`;
    opt.selected = a.id === values.profileId;
    profileSelect.append(opt);
  }
  const profileLabel = document.createElement('label');
  profileLabel.append('绑定执行 Agent', profileSelect);

  const modeSelect = document.createElement('select');
  for (const [val, text] of [['read-only', '只读模式（read-only）'], ['workspace-write', '隔离 Worktree 写模式（workspace-write）']]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = text;
    opt.selected = val === values.mode;
    modeSelect.append(opt);
  }
  modeSelect.onchange = () => { values.mode = modeSelect.value; };
  const modeLabel = document.createElement('label');
  modeLabel.append('默认工作模式', modeSelect);
  fields.push(profileLabel, modeLabel);

  // Model / ACP options depend on the bound Agent, so the section is rebuilt when it changes.
  let execSection = buildRoleExecSection(values);
  fields.push(execSection.el);
  profileSelect.onchange = () => {
    values.profileId = profileSelect.value;
    // Model ids and config options are Agent-specific; drop overrides made for the old Agent.
    values.config.model = null;
    values.config.agentConfig = {};
    destroyRolePickers(execSection.pickers);
    const next = buildRoleExecSection(values);
    execSection.el.replaceWith(next.el);
    execSection = next;
  };

  const capsField = document.createElement('fieldset');
  capsField.className = 'role-caps';
  const capsLegend = document.createElement('legend');
  capsLegend.textContent = '职位能力（用于自动选择审查 / 返工职位）';
  const capsList = document.createElement('div');
  capsList.className = 'role-caps-list';
  for (const cap of roleCapabilities) {
    const chip = document.createElement('label');
    chip.className = 'role-cap-chip';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = cap.id;
    box.checked = values.config.capabilities.includes(cap.id);
    box.onchange = () => {
      const set = new Set(values.config.capabilities);
      if (box.checked) set.add(cap.id);
      else set.delete(cap.id);
      values.config.capabilities = roleCapabilities.map(c => c.id).filter(id => set.has(id));
    };
    const text = document.createElement('span');
    text.textContent = cap.label;
    chip.append(box, text);
    capsList.append(chip);
  }
  capsField.append(capsLegend, capsList);
  fields.push(capsField);

  const instrInput = document.createElement('textarea');
  instrInput.rows = 3;
  instrInput.maxLength = 4000;
  instrInput.value = values.instructions || '';
  instrInput.placeholder = '执行该职位任务时注入给 Agent 的固定指令';
  instrInput.oninput = () => { values.instructions = instrInput.value; };
  const instrLabel = document.createElement('label');
  instrLabel.append('职位指令', instrInput);
  fields.push(instrLabel);

  const status = document.createElement('span');
  status.className = 'muted role-card-status';
  const setStatus = (text, { error = false, transient = false } = {}) => {
    status.textContent = text;
    status.classList.toggle('is-error', error);
    if (transient) setTimeout(() => { if (status.textContent === text) status.textContent = ''; }, 1500);
  };

  const actions = document.createElement('div');
  actions.className = 'btn-row';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'submit';
  saveBtn.className = isNew ? 'btn-primary small' : 'btn-secondary small';
  saveBtn.textContent = isNew ? '创建职位' : '保存职位绑定';

  if (isNew) {
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn-secondary small';
    cancelBtn.textContent = '取消';
    cancelBtn.onclick = () => {
      roleDraft = null;
      renderRolesView();
    };
    actions.append(cancelBtn);
  } else {
    if (role.builtin) {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'btn-secondary small';
      resetBtn.textContent = '恢复默认';
      resetBtn.title = '恢复内置的名称、描述、指令、模式与能力（保留绑定的 Agent）';
      resetBtn.onclick = async () => {
        resetBtn.disabled = true;
        try {
          roles = await window.desktop.resetRole(role.id);
          roleEdits.delete(role.id);
          renderRolesView();
        } catch (err) {
          setStatus(cleanIpcError(err, '恢复失败'), { error: true });
          resetBtn.disabled = false;
        }
      };
      actions.append(resetBtn);
    }
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn-danger-ghost small';
    deleteBtn.textContent = '删除';
    deleteBtn.onclick = () => {
      openConfirmActionDialog({
        title: '确认删除职位',
        desc: `确定要删除职位「@${role.name}」吗？`,
        warningLines: [
          '删除后无法再通过 @ 指派该职位，主控也不会再向它派发任务。',
          '历史任务的执行者与职位名称保持不变。',
          role.builtin ? '内置职位可通过重新创建同 ID 职位恢复。' : '',
        ],
        confirmLabel: '删除职位',
        busyLabel: '正在删除…',
        returnFocusEl: deleteBtn,
        onConfirm: async () => {
          setConfirmDialogBusy(true, '正在删除…');
          try {
            roles = await window.desktop.deleteRole(role.id);
            roleEdits.delete(role.id);
            closeConfirmDialog({ restoreFocus: false });
            renderRolesView();
          } catch (err) {
            closeConfirmDialog({ restoreFocus: true });
            setStatus(cleanIpcError(err, '删除失败'), { error: true });
          }
        },
      });
    };
    actions.append(deleteBtn);
  }
  actions.append(saveBtn);

  const foot = document.createElement('div');
  foot.className = 'role-card-foot';
  foot.append(status, actions);

  card.onsubmit = async e => {
    e.preventDefault();
    saveBtn.disabled = true;
    const payload = {
      id: isNew ? String(values.id || '').trim() : role.id,
      name: String(values.name || '').trim(),
      description: String(values.description || '').trim(),
      profileId: values.profileId,
      mode: values.mode,
      instructions: String(values.instructions || '').trim(),
      config: {
        capabilities: [...values.config.capabilities],
        model: values.config.model || null,
        agentConfig: { ...(values.config.agentConfig || {}) },
        skills: [...(values.config.skills || [])],
      },
    };
    try {
      if (isNew) {
        roles = await window.desktop.createRole(payload);
        roleDraft = null;
      } else {
        roles = await window.desktop.saveRole(payload);
        roleEdits.delete(role.id);
      }
      renderRolesView();
      if (!isNew) {
        const refreshed = el('roles-grid')?.querySelector(`.role-card[data-role-id="${CSS.escape(role.id)}"] .role-card-status`);
        if (refreshed) {
          refreshed.textContent = '已保存';
          setTimeout(() => { if (refreshed.textContent === '已保存') refreshed.textContent = ''; }, 1500);
        }
      }
    } catch (err) {
      setStatus(cleanIpcError(err, isNew ? '创建失败' : '保存失败'), { error: true });
    } finally {
      saveBtn.disabled = false;
    }
  };

  card.append(head, ...fields, foot);
  return card;
}

function renderRolesView() {
  const grid = el('roles-grid');
  if (!grid) return;
  if (!roleCapabilitiesLoaded) {
    void ensureRoleCapabilities().then(() => { if (roleCapabilitiesLoaded) renderRolesView(); });
  }
  const newBtn = el('roles-new');
  if (newBtn) newBtn.disabled = Boolean(roleDraft);
  destroyRolePickers();
  for (const id of [...roleEdits.keys()]) {
    if (!roles.some(r => r.id === id)) roleEdits.delete(id);
  }
  const cards = roles.map(role => buildRoleCard(role));
  if (roleDraft) cards.unshift(buildRoleCard(roleDraft, { isNew: true }));
  if (!cards.length) {
    const empty = document.createElement('p');
    empty.className = 'muted roles-empty';
    empty.textContent = '暂无职位，点击右上角「新建职位」添加。';
    cards.push(empty);
  }
  grid.replaceChildren(...cards);
}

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

function closeMentionPopover() {
  mentionQuery = null;
  el('mention-popover').classList.add('hidden');
}

function renderMentionPopover() {
  const pop = el('mention-popover');
  if (!mentionCandidates.length) {
    closeMentionPopover();
    return;
  }
  const kindLabelMap = { role: '职位', agent: 'Agent', file: '文件' };
  pop.replaceChildren(...mentionCandidates.map((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mention-option' + (idx === mentionIndex ? ' selected' : '');
    const left = document.createElement('strong');
    left.textContent = item.label;
    const right = document.createElement('small');
    const tag = item.kind === 'file' && item.sub === '目录' ? '目录' : (kindLabelMap[item.kind] || '');
    right.textContent = tag && item.sub && item.sub !== tag ? `${tag} · ${item.sub}` : (item.sub || tag);
    btn.append(left, right);
    btn.onmousedown = e => {
      e.preventDefault();
      applyMention(item);
    };
    return btn;
  }));
  pop.classList.remove('hidden');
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

function syncDuoPanelControls() {
  const cfg = getEffectiveDuoConfig();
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
    const presets = getAllDuoPresets();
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

  const chip = el('composer-duo-chip');
  const chipLabel = el('composer-duo-chip-label');
  const isDuo = isDuoModeValue(executionMode);
  if (chip && chipLabel) {
    chip.classList.toggle('hidden', !isDuo);
    chip.classList.toggle('is-invalid', isDuo && !validation.ok);
    if (!cfg.leadAgentId || !cfg.builderAgentId) {
      chipLabel.textContent = '双 Agent · 请配置主导者与施工方';
      chip.title = '点击配置双 Agent 协作角色、模型、预设与验收标准';
    } else {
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
  }
}

function renderExecutionModePill() {
  const modeBtn = el('composer-settings-btn');
  const label = el('composer-mode-label');
  const norm = isDuoModeValue(executionMode) ? 'duo' : (executionMode === 'auto' ? 'auto' : 'step');
  if (modeBtn && label) {
    modeBtn.classList.toggle('auto-mode', norm === 'auto' || norm === 'duo');
    label.textContent = norm === 'duo'
      ? '双 Agent 协作'
      : (norm === 'auto' ? '多 Agent 编排' : '单 Agent');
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

// ===== Slash Commands, /goal & Skills Popover =====
let slashQuery = null;
let slashCandidates = [];
let slashIndex = 0;

function getActiveCatalogGroup() {
  return (lastCatalog?.groups || []).find(g => g.sourceKey === selectedSourceKey) || (lastCatalog?.groups || [])[0] || null;
}

function getSlashPool() {
  const pool = [
    { kind: 'builtin', id: 'goal', label: '/goal', sub: '持续自治目标 · 拆解并推进直到达成' },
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
    if (!sk?.id) continue;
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
  slashQuery = null;
  if (el('slash-popover')) el('slash-popover').classList.add('hidden');
}

function renderSlashPopover() {
  const pop = el('slash-popover');
  if (!pop) return;
  if (!slashCandidates.length) {
    closeSlashPopover();
    return;
  }
  pop.replaceChildren(...slashCandidates.map((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mention-option' + (idx === slashIndex ? ' selected' : '');
    const left = document.createElement('strong');
    left.textContent = item.label;
    const right = document.createElement('small');
    right.textContent = item.sub;
    btn.append(left, right);
    btn.onmousedown = e => {
      e.preventDefault();
      applySlashItem(item);
    };
    return btn;
  }));
  pop.classList.remove('hidden');
}

function renderDirectiveChips(draft) {
  const wrap = el('directive-chips');
  if (!wrap) return;
  if (!draft) { wrap.replaceChildren(); return; }
  const chips = [];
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
  if (item.kind === 'builtin' && item.id === 'goal') {
    draft.goalMode = true;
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
function renderInspectorRunDetails(runDetail) {
  const wtBox = el('run-worktrees-box');
  const wsList = el('ws-list');
  const worktrees = runDetail?.workspaces || [];
  const diffArtifacts = (runDetail?.artifacts || []).filter(a => ['git_diff', 'integration_diff', 'merge_conflict'].includes(a.kind));

  wtBox.classList.toggle('hidden', worktrees.length === 0);
  const hasCleanable = worktrees.some(ws => ['COMPLETED', 'MERGED', 'INTEGRATED'].includes(ws.status));
  const cleanupBtn = el('btn-cleanup-worktrees');
  if (cleanupBtn) {
    cleanupBtn.classList.toggle('hidden', !hasCleanable);
    cleanupBtn.onclick = async () => {
      if (!runDetail?.runId) return;
      cleanupBtn.disabled = true;
      try {
        await window.desktop.cleanupWorktrees(runDetail.runId);
        await refreshActiveRun();
      } finally {
        cleanupBtn.disabled = false;
      }
    };
  }
  if (worktrees.length) {
    wsList.replaceChildren(...worktrees.map(ws => {
      const item = document.createElement('div');
      item.className = 'ws-item';
      const head = document.createElement('strong');
      head.textContent = `${ws.branch || 'isolated-dir'} · ${ws.status}`;
      const meta = document.createElement('div');
      meta.className = 'mono-block';
      meta.textContent = `base: ${ws.baseCommit?.slice(0, 8) || '-'} → head: ${ws.headCommit?.slice(0, 8) || '-'}\n${ws.diffSummary || ''}`;
      item.append(head, meta);

      const matchingArt = diffArtifacts.find(a => a.uri === ws.rootPath || a.metadata?.branch === ws.branch);
      if (matchingArt?.content) {
        const viewBtn = document.createElement('button');
        viewBtn.type = 'button';
        viewBtn.className = 'text-btn';
        viewBtn.style.marginTop = '4px';
        viewBtn.textContent = '查看 Worktree Diff →';
        viewBtn.onclick = () => renderUnifiedDiff(`${ws.branch} (${matchingArt.kind})`, matchingArt.content);
        item.append(viewBtn);
      }

      if (ws.conflicts?.length) {
        const conf = document.createElement('div');
        conf.className = 'pill danger';
        conf.style.marginTop = '5px';
        conf.textContent = `冲突文件: ${ws.conflicts.join(', ')}`;
        item.append(conf);
      }
      return item;
    }));
  }

  // Artifacts in Events tab
  const artList = el('artifact-list');
  if (!runDetail?.artifacts?.length) {
    artList.textContent = '暂无产物记录';
  } else {
    artList.replaceChildren(...runDetail.artifacts.map(art => {
      const item = document.createElement('div');
      item.className = 'ws-item';
      const head = document.createElement('strong');
      head.textContent = `${art.kind} · sha256:${art.sha256.slice(0, 10)}`;
      const meta = document.createElement('div');
      meta.className = 'muted';
      meta.textContent = art.uri || `taskId: ${art.taskId.slice(0, 8)}`;
      item.append(head, meta);
      return item;
    }));
  }

  // Usage (T12)
  const usage = runDetail?.usage;
  el('usage-kv').replaceChildren();
  const rows = [
    ['总 Tokens', usage && typeof usage.totalTokens === 'number' ? String(usage.totalTokens) : '未知'],
    ['估算成本', usage && typeof usage.costUsd === 'number' ? `$${usage.costUsd.toFixed(4)}` : '未知'],
    ['数据来源', usage?.entries?.length ? (usage.hasUnknown ? '部分/外部 ACP 未回报' : '官方 API 回报') : '暂无记录'],
  ];
  for (const [k, v] of rows) {
    const row = document.createElement('div');
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    row.append(dt, dd);
    el('usage-kv').append(row);
  }
}

function renderEventLog() {
  el('event-cursor').textContent = `seq ${eventCursor}`;
  const container = el('event-log');
  const recent = eventStream.slice(-60).reverse();
  container.replaceChildren(...recent.map(evt => {
    const row = document.createElement('div');
    row.className = 'event-row';
    const seq = document.createElement('span');
    seq.className = 'event-seq';
    seq.textContent = `#${evt.seq}`;
    const type = document.createElement('span');
    type.className = 'event-type';
    type.textContent = evt.type;
    const extra = document.createElement('span');
    extra.textContent = evt.payload?.state ? ` → ${evt.payload.state}` : evt.payload?.text ? ` "${evt.payload.text.slice(0, 40)}"` : '';
    row.append(seq, type, extra);
    return row;
  }));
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
function taskDotInfo(state) {
  if (state === 'RUNNING' || state === 'CANCEL_REQUESTED' || state === 'WAITING_AGENT') {
    return { cls: 'running pulse', active: true };
  }
  if (state === 'SUCCEEDED') return { cls: 'succeeded', active: false };
  if (state === 'WAITING_APPROVAL') return { cls: 'waiting', active: false };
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

function getTaskLiveText(item) {
  return item.result || liveStreamByTask.get(item.taskId) || item.activity || '';
}

function matchesAgentFilter(task, filter) {
  if (filter === 'all') return true;
  if (filter === 'running') return ['RUNNING', 'CANCEL_REQUESTED', 'WAITING_AGENT'].includes(task.state);
  if (filter === 'pending') return ['CREATED', 'READY', 'BLOCKED', 'WAITING_APPROVAL'].includes(task.state);
  if (filter === 'done') return task.state === 'SUCCEEDED';
  if (filter === 'failed') return ['FAILED', 'INTERRUPTED', 'CANCELLED'].includes(task.state);
  return true;
}

function selectAgentTask(taskId, forceSplit = false, expandPanel = false) {
  selectedTaskId = taskId;
  if (forceSplit && agentViewMode !== 'split') {
    agentViewMode = 'split';
    localStorage.setItem('super-agent.agentViewMode', 'split');
  }
  const draft = currentDraft();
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
  displayDrafts({ skipAnimation: true });
  if (expandPanel && taskId) {
    requestAnimationFrame(() => {
      const detailEl = el('agent-detail');
      if (detailEl && !detailEl.closest('.hidden')) {
        detailEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    });
  }
}

for (const btn of el('agent-view-mode').querySelectorAll('button')) {
  btn.onclick = () => {
    agentViewMode = btn.dataset.mode;
    localStorage.setItem('super-agent.agentViewMode', agentViewMode);
    displayDrafts();
  };
}

function buildTaskActions(item, draft, includeInspectBtn = false) {
  const actions = document.createElement('div');
  actions.className = 'task-actions';

  if (item.taskId && item.state === 'READY' && item.kind !== 'merge') {
    const startBtn = document.createElement('button');
    startBtn.className = 'btn-secondary small';
    startBtn.textContent = '执行任务';
    startBtn.onclick = async () => {
      startBtn.disabled = true;
      try { await window.desktop.dispatch(item.taskId, `${item.taskId}:v${item.version}`); }
      catch (err) { draft.error = `派发失败：${err.message}`; }
      await refreshActiveRun();
    };
    actions.append(startBtn);
  }

  if (item.taskId && item.state === 'RUNNING') {
    const stopBtn = document.createElement('button');
    stopBtn.className = 'btn-danger-ghost small';
    stopBtn.textContent = '停止任务';
    stopBtn.onclick = async () => {
      stopBtn.disabled = true;
      try { await window.desktop.cancel(item.taskId); }
      catch (err) { draft.error = `停止失败：${err.message}`; }
      await refreshActiveRun();
    };
    actions.append(stopBtn);
  }

  if (item.taskId && ['FAILED', 'INTERRUPTED'].includes(item.state) && (item.retryCount ?? 0) < (item.maxRetries ?? 2)) {
    const retryBtn = document.createElement('button');
    retryBtn.className = 'btn-secondary small';
    retryBtn.textContent = `重试 (${(item.retryCount ?? 0) + 1}/${item.maxRetries ?? 2})`;
    retryBtn.onclick = async () => {
      retryBtn.disabled = true;
      try { await window.desktop.retry(item.taskId, item.version); }
      catch (err) { draft.error = `重试失败：${err.message}`; }
      await refreshActiveRun();
    };
    actions.append(retryBtn);
  }

  if (item.taskId && item.kind === 'review' && item.state === 'SUCCEEDED' && item.acceptanceState === 'pending') {
    const evalBtn = document.createElement('button');
    evalBtn.className = 'btn-primary small';
    evalBtn.textContent = '应用审查结论';
    evalBtn.onclick = async () => {
      evalBtn.disabled = true;
      try { await window.desktop.evaluateReview(item.taskId); }
      catch (err) { draft.error = `评估失败：${err.message}`; }
      await refreshActiveRun();
    };
    actions.append(evalBtn);
  }

  // Worktree Diff shortcut if this task produced a git_diff artifact
  const diffArt = (activeRunDetail?.artifacts || []).find(a => a.taskId === item.taskId && a.kind === 'git_diff' && a.content);
  if (diffArt) {
    const diffBtn = document.createElement('button');
    diffBtn.className = 'btn-secondary small';
    diffBtn.textContent = '查看变更 Diff';
    diffBtn.onclick = () => {
      showInspector(true);
      switchInspectorTab('changes');
      renderUnifiedDiff(`${item.planKey} (${diffArt.metadata?.branch || 'worktree'})`, diffArt.content);
    };
    actions.append(diffBtn);
  }

  if (includeInspectBtn && item.taskId) {
    const focusBtn = document.createElement('button');
    focusBtn.className = 'text-btn';
    focusBtn.textContent = '聚焦执行过程 →';
    focusBtn.onclick = () => selectAgentTask(item.taskId, true);
    actions.append(focusBtn);
  }

  return actions;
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

function renderAgentDetail(item, allTasks, draft) {
  const container = el('agent-detail');
  container.dataset.taskId = item?.taskId || '';
  container.dataset.runId = item?.runId || '';
  if (!item) {
    const empty = document.createElement('div');
    empty.className = 'diff-empty';
    empty.textContent = '在左侧列表选择任意 Agent，查看它的独立执行步骤、工具调用与实时流式输出。';
    container.replaceChildren(empty);
    return;
  }

  const dotInfo = taskDotInfo(item.state);
  const head = document.createElement('div');
  head.className = 'detail-head';

  const titleGroup = document.createElement('div');
  titleGroup.className = 'detail-title-group';

  const titleRow = document.createElement('div');
  titleRow.className = 'detail-title-row';

  const dot = document.createElement('span');
  dot.className = `roster-dot ${dotInfo.cls}`;
  const h3 = document.createElement('h3');
  h3.textContent = item.roleName ? `@${item.roleName} · ${item.planKey || item.id}` : (item.planKey || item.id);
  titleRow.append(dot, h3);

  const ownerPill = document.createElement('span');
  ownerPill.className = 'pill';
  ownerPill.textContent = item.agent || item.agentId;
  const kindPill = document.createElement('span');
  kindPill.className = 'pill';
  kindPill.textContent = KIND_LABELS[item.kind] || item.kind || '执行';
  const modePill = document.createElement('span');
  modePill.className = 'pill';
  modePill.textContent = item.mode === 'workspace-write' ? '隔离 Worktree' : '只读';
  const statePill = document.createElement('span');
  statePill.className = 'pill ' + (STATE_TONE[item.state] || '');
  statePill.textContent = STATE_LABELS[item.state] || item.state;
  titleRow.append(ownerPill, kindPill, modePill, statePill);

  if (isViewingHistoricalRun(draft)) {
    const histPill = document.createElement('span');
    histPill.className = 'pill warn';
    histPill.textContent = '历史轮次';
    titleRow.append(histPill);
  }

  if (item.state === 'SUCCEEDED' || (item.acceptanceState && item.acceptanceState !== 'pending')) {
    const accPill = document.createElement('span');
    const accTone = item.acceptanceState === 'passed' ? 'success' : item.acceptanceState === 'failed' ? 'danger' : 'warn';
    accPill.className = `pill ${accTone}`;
    accPill.textContent = ACCEPTANCE_LABELS[item.acceptanceState] || item.acceptanceState;
    titleRow.append(accPill);
  }

  const metaStrip = document.createElement('div');
  metaStrip.className = 'detail-meta-strip';
  if (isViewingHistoricalRun(draft)) {
    const runGoal = (activeRunDetail?.runId === item.runId ? activeRunDetail?.goal : inspectedRunOverride?.goal) || '';
    if (runGoal) {
      const gEl = document.createElement('span');
      gEl.textContent = `轮次目标：${runGoal.slice(0, 60)}`;
      metaStrip.append(gEl);
    }
  }
  if (item.startedAt) {
    const elapsedEl = document.createElement('span');
    if (dotInfo.active) elapsedEl.dataset.elapsedStart = item.startedAt;
    elapsedEl.textContent = `耗时 ${formatElapsed(item.startedAt, dotInfo.active ? null : item.endedAt)}`;
    metaStrip.append(elapsedEl);
  }
  if (item.sessionRef) {
    const sEl = document.createElement('span');
    sEl.textContent = `Session ${item.sessionRef}`;
    metaStrip.append(sEl);
  }
  if (item.attemptNo) {
    const aEl = document.createElement('span');
    aEl.textContent = `Attempt #${item.attemptNo}`;
    metaStrip.append(aEl);
  }
  const ws = (activeRunDetail?.workspaces || []).find(w => w.taskId === item.taskId);
  if (ws?.branch) {
    const bEl = document.createElement('span');
    bEl.textContent = `⎇ ${ws.branch}`;
    metaStrip.append(bEl);
  }
  if (item.dependsOn?.length) {
    const depLabel = document.createElement('span');
    depLabel.textContent = '依赖:';
    metaStrip.append(depLabel);
    for (const depKey of item.dependsOn) {
      const depTask = allTasks.find(t => (t.planKey || t.id) === depKey);
      const jump = document.createElement('button');
      jump.type = 'button';
      jump.className = 'dep-jump';
      jump.textContent = `← ${depKey}`;
      if (depTask?.taskId) jump.onclick = () => selectAgentTask(depTask.taskId, true);
      metaStrip.append(jump);
    }
  }

  titleGroup.append(titleRow, metaStrip);
  const actions = buildTaskActions(item, draft, false);
  actions.style.marginTop = '0';
  head.append(titleGroup, actions);

  // Brief (Objective + Acceptance)
  const brief = document.createElement('div');
  brief.className = 'detail-brief';
  const objText = document.createElement('div');
  objText.textContent = item.objective || item.task;
  brief.append(objText);
  if (item.acceptance) {
    const accText = document.createElement('div');
    accText.className = 'brief-acc';
    accText.textContent = `验收标准 · ${item.acceptance}`;
    brief.append(accText);
  }
  if (item.waitingReason) {
    const waitText = document.createElement('div');
    waitText.className = 'brief-acc';
    waitText.textContent = `等待原因 · ${item.waitingReason}`;
    brief.append(waitText);
  }

  // Per-Agent Step / Event Timeline
  const taskEvents = eventStream.filter(e => e.taskId === item.taskId && e.type !== 'message.delta' && e.type !== 'usage.updated');
  const stepBlock = document.createElement('div');
  const stepLabel = document.createElement('div');
  stepLabel.className = 'detail-section-label';
  const stepTitle = document.createElement('span');
  stepTitle.textContent = '执行步骤与事件轨迹';
  const stepCount = document.createElement('span');
  stepCount.textContent = `${taskEvents.length} 条`;
  stepLabel.append(stepTitle, stepCount);
  stepBlock.append(stepLabel);

  const timeline = document.createElement('div');
  timeline.className = 'step-timeline';
  if (!taskEvents.length) {
    const row = document.createElement('div');
    row.className = 'step-row';
    const desc = document.createElement('span');
    desc.className = 'step-desc';
    desc.textContent = '尚未开始执行，点击上方「执行任务」或「并行执行就绪任务」启动。';
    row.append(desc);
    timeline.append(row);
  } else {
    timeline.replaceChildren(...taskEvents.map(evt => {
      const info = formatEventStep(evt);
      const row = document.createElement('div');
      row.className = 'step-row';
      const t = document.createElement('span');
      t.className = 'step-time';
      t.textContent = info.time;
      const b = document.createElement('span');
      b.className = `step-badge ${info.cls}`;
      b.textContent = info.badge;
      const d = document.createElement('span');
      d.className = 'step-desc';
      d.textContent = info.desc;
      row.append(t, b, d);
      return row;
    }));
  }
  stepBlock.append(timeline);

  // Per-Agent Live Streaming Output Console
  const outBlock = document.createElement('div');
  const outLabel = document.createElement('div');
  outLabel.className = 'detail-section-label';
  const liveText = getTaskLiveText(item);
  const outTitle = document.createElement('span');
  outTitle.textContent = dotInfo.active ? '实时流式输出' : '执行输出';
  const outRight = document.createElement('span');
  outRight.className = 'btn-row';
  const outMeta = document.createElement('span');
  outMeta.textContent = liveText ? `${liveText.length} 字符` : '等待输出';
  outRight.append(outMeta);
  if (liveText) {
    const copyOutBtn = document.createElement('button');
    copyOutBtn.type = 'button';
    copyOutBtn.className = 'text-btn';
    copyOutBtn.textContent = '复制输出';
    copyOutBtn.onclick = () => copyToClipboard(liveText, copyOutBtn);
    outRight.append(copyOutBtn);
  }
  outLabel.append(outTitle, outRight);
  const pre = document.createElement('pre');
  pre.className = 'live-console' + (liveText ? '' : ' empty');
  pre.dataset.taskConsole = item.taskId || '';
  pre.textContent = liveText || (dotInfo.active ? 'Agent 已启动，正在等待流式输出…' : '暂无执行输出');
  outBlock.append(outLabel, pre);

  container.replaceChildren(head, brief, stepBlock, outBlock);
}

function getEffectiveMessages(draft) {
  if (!draft) return [];
  if (draft.messages?.length) {
    const hasRunSurface = Boolean(draft.plan?.length || draft.runId || draft.workflowSession);
    if (!hasRunSurface) return draft.messages;
    return draft.messages.filter(m => m?.metadata?.kind !== 'plan_created');
  }
  if (draft.body?.trim()) {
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
  const api = globalThis.OrcaWorkLog;
  if (!api || !Array.isArray(events) || !events.length) return null;
  const entries = api.buildWorkLogEntries(events);
  if (!entries.length) return null;
  const summary = api.summarizeWorkLog(entries, { isRunning });

  const details = document.createElement('details');
  details.className = 'worklog-group' + (isRunning ? ' is-running' : '');
  const stateKey = key ? String(key) : '';
  if (stateKey && workLogOpenStateByKey.has(stateKey)) {
    details.open = Boolean(workLogOpenStateByKey.get(stateKey));
  } else {
    details.open = false;
  }
  if (stateKey) {
    details.addEventListener('toggle', () => {
      workLogOpenStateByKey.set(stateKey, details.open);
    });
  }

  const sumEl = document.createElement('summary');
  sumEl.className = 'worklog-summary';
  const indicator = document.createElement('span');
  indicator.className = 'worklog-indicator' + (isRunning ? ' spinning' : '');
  indicator.setAttribute('aria-hidden', 'true');
  indicator.textContent = isRunning ? '◌' : '▸';
  const titleEl = document.createElement('span');
  titleEl.className = 'worklog-headline';
  titleEl.textContent = summary.headline;
  sumEl.append(indicator, titleEl);

  const listEl = document.createElement('div');
  listEl.className = 'worklog-list';
  const badgeMap = {
    command: '命令',
    edit: '文件',
    read: '读取',
    other: '工具',
  };
  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = `worklog-row is-${entry.status || 'done'}`;

    const badge = document.createElement('span');
    badge.className = `worklog-badge status-${entry.status || 'done'}`;
    if (entry.kind === 'approval') {
      badge.textContent = entry.status === 'auto_approved'
        ? '已自动放行'
        : entry.status === 'approved'
          ? '已批准'
          : '已拒绝';
    } else if (entry.status === 'running') {
      badge.textContent = '执行中';
    } else if (entry.status === 'failed') {
      badge.textContent = '失败';
    } else {
      badge.textContent = badgeMap[entry.kind] || '操作';
    }

    const label = document.createElement('span');
    label.className = 'worklog-row-label';
    label.textContent = entry.label || '操作';

    row.append(badge, label);
    if (Array.isArray(entry.files) && entry.files.length > 0) {
      const filesEl = document.createElement('span');
      filesEl.className = 'worklog-row-files';
      filesEl.textContent = entry.files.slice(0, 2).join(', ');
      row.append(filesEl);
    }
    const dur = api.formatDurationLabel(entry.durationMs);
    if (dur) {
      const durEl = document.createElement('span');
      durEl.className = 'worklog-row-dur';
      durEl.textContent = dur;
      row.append(durEl);
    }
    listEl.append(row);
  }

  details.append(sumEl, listEl);
  return details;
}

function buildUserTagsNode(msg, draft = null) {
  const hasGoal = Boolean(msg.metadata?.goalMode);
  const hasSkills = Boolean(msg.metadata?.skills?.length);
  const hasMentions = Boolean(msg.mentions?.length);
  const hasAttachments = Boolean(msg.metadata?.attachments?.length);
  const hasFileRefs = Boolean(msg.metadata?.fileReferences?.length);
  const steerLive = getSteerLiveStatus(msg, draft);
  if (!hasGoal && !hasSkills && !hasMentions && !hasAttachments && !hasFileRefs && !steerLive) return null;
  const tags = document.createElement('div');
  tags.className = 'user-turn-tags';
  if (steerLive) {
    const sPill = document.createElement('span');
    const st = steerLive.deliveryStatus || '';
    sPill.className = `steer-delivery-tag${steerDeliveryToneClass(st)}`;
    sPill.textContent = `引导 → ${steerLive.targetAgentName || '协调 Agent'} · ${formatSteerDeliveryLabel(steerLive)}`;
    tags.append(sPill);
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
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'turn-act-btn';
    editBtn.title = '重新编辑并从此处重发';
    editBtn.textContent = '✎ 编辑';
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

    const rollbackBtn = document.createElement('button');
    rollbackBtn.type = 'button';
    rollbackBtn.className = 'turn-act-btn';
    rollbackBtn.title = '回滚到此消息之前并放回输入框';
    rollbackBtn.textContent = '↶ 回滚';
    rollbackBtn.onclick = () => void handleRollbackMessage(card._draftRef, card._msgRef, { putInComposer: true });

    card._editBtn = editBtn;
    card._rollbackBtn = rollbackBtn;
    actions.append(editBtn, rollbackBtn);
  } else {
    const forkBtn = document.createElement('button');
    forkBtn.type = 'button';
    forkBtn.className = 'turn-act-btn';
    forkBtn.title = '从此条 AI 回复分叉出一条新对话';
    forkBtn.textContent = '⑂ 分叉';
    forkBtn.onclick = () => void handleForkFromMessage(card._draftRef, card._msgRef);
    card._forkBtn = forkBtn;
    actions.append(forkBtn);
  }

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'turn-act-btn';
  copyBtn.title = '复制内容';
  copyBtn.textContent = '复制';
  copyBtn.onclick = () => copyToClipboard(card._msgRef?.content || '', copyBtn);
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
    card._labelEl = label;
    head.append(mark, label, time, actions);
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

async function handleRollbackMessage(draft, msg, { putInComposer = true } = {}) {
  if (!draft || !msg?.id || isDraftReplying(draft)) return;
  try {
    const res = await window.desktop.rollbackConversation(draft.id, msg.id, true);
    draft.messages = res.messages || [];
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
  await handleRollbackMessage(draft, msg, { putInComposer: true });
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

function jumpToConversationMessage(conversationId, messageId = null) {
  const target = drafts.find(d => d.id === conversationId);
  if (!target) return;
  canvasFocusConvId = conversationId;
  if (active !== target.id) {
    openDraft(target);
  }
  switchView('workspace');
  if (!messageId) return;

  requestAnimationFrame(() => {
    const scroller = el('timeline-scroll');
    const turnsWrap = el('conversation-turns');
    if (!scroller || !turnsWrap) return;
    const msgEl = turnsWrap.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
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
    scroller.scrollTo({ top: targetTop, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    scheduleChatAnchorActiveSync();
  });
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
      replyingConversations.delete(targetDraft.id);
      replyingStartedAt.delete(targetDraft.id);
      liveTurnByConv.delete(targetDraft.id);
      targetDraft.isReplying = false;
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
}

function applyChatAnchorTickStyles() {
  const ticksEl = el('chat-anchor-ticks');
  if (!ticksEl) return;
  const children = ticksEl.children;
  for (let i = 0; i < children.length; i++) {
    const btn = children[i];
    const inView = chatAnchorInViewSet.has(i);
    const hovered = i === chatAnchorHoveredIndex;
    btn.classList.toggle('is-in-view', inView);
    btn.classList.toggle('is-hovered', hovered);
    if (inView) btn.setAttribute('aria-current', 'true');
    else btn.removeAttribute('aria-current');
    const widthPx = workspaceNavApi
      ? workspaceNavApi.computeTickWidth(i, chatAnchorHoveredIndex, chatAnchorInViewSet)
      : (hovered ? 24 : (inView ? 15 : 10));
    btn.style.setProperty('--tick-w', `${widthPx}px`);
  }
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

  const nodeByKey = new Map();
  for (const child of turnsWrap.children) {
    if (child.dataset?.renderKey) {
      nodeByKey.set(child.dataset.renderKey, child);
    }
  }

  const scrollerRect = scroller.getBoundingClientRect();
  const scrollTop = scroller.scrollTop;
  const viewportBottom = scrollTop + scroller.clientHeight;
  const liveBox = el('conversation-live-turn');
  const liveVisible = Boolean(liveBox && !liveBox.classList.contains('hidden'));
  const liveBottom = liveVisible ? (scrollTop + (liveBox.getBoundingClientRect().bottom - scrollerRect.top)) : null;

  const ranges = chatAnchors.map(anchor => {
    const startNode = nodeByKey.get(anchor.renderKey);
    const endNode = nodeByKey.get(anchor.endRenderKey) || startNode;
    if (!startNode) return { start: 0, end: 0 };
    const start = scrollTop + (startNode.getBoundingClientRect().top - scrollerRect.top);
    let end = scrollTop + ((endNode || startNode).getBoundingClientRect().bottom - scrollerRect.top);
    if (anchor.hasLiveTail && liveBottom !== null && liveBottom > end) {
      end = liveBottom;
    }
    return { start, end };
  });

  const inView = workspaceNavApi
    ? workspaceNavApi.computeInViewAnchorIndices(ranges, scrollTop, viewportBottom)
    : (ranges.length ? [0] : []);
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

function jumpToChatAnchor(index) {
  const anchor = chatAnchors[index];
  const scroller = el('timeline-scroll');
  const turnsWrap = el('conversation-turns');
  if (!anchor || !scroller || !turnsWrap) return;

  const targetEl = turnsWrap.querySelector(`[data-render-key="${CSS.escape(anchor.renderKey)}"]`);
  if (!targetEl) return;

  const scrollerRect = scroller.getBoundingClientRect();
  const targetRect = targetEl.getBoundingClientRect();
  const targetTop = Math.max(0, scroller.scrollTop + (targetRect.top - scrollerRect.top) - 18);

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

  scroller.scrollTo({ top: targetTop, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  scheduleChatAnchorActiveSync();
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

  const anchors = workspaceNavApi
    ? workspaceNavApi.buildChatAnchors(getEffectiveMessages(draft), getMessageRenderKey, liveTurnByConv.get(draft.id) || null)
    : [];
  if (anchors.length < 2) {
    hideChatAnchors();
    return;
  }

  rail.classList.remove('hidden');
  workspacePane.classList.add('has-chat-anchors');

  const sig = anchors
    .map(a => `${a.renderKey}\0${a.endRenderKey}\0${a.title}\0${a.preview}\0${a.hasLiveTail ? 1 : 0}`)
    .join('\n');
  if (sig !== chatAnchorsSig) {
    chatAnchorsSig = sig;
    chatAnchors = anchors;
    const buttons = anchors.map(anchor => {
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
    ticksEl.replaceChildren(...buttons);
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

function renderConversationTurns(draft, opts = {}) {
  const wrap = el('conversation-turns');
  const scroller = el('timeline-scroll');
  const wasNearBottom = scroller
    ? (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 56)
    : false;

  const isThreadSwitch = renderedConversationId !== draft.id;
  if (isThreadSwitch) {
    wrap.replaceChildren();
    renderedConversationId = draft.id;
    editingMessageId = null;
    inlineEditDrafts.clear();
    hideChatAnchors();
  }

  const messages = getEffectiveMessages(draft);
  let knownKeys = knownMessageKeysByConv.get(draft.id);
  const wasHydrated = hydratedConversations.has(draft.id);
  if (!knownKeys) {
    knownKeys = new Set();
    knownMessageKeysByConv.set(draft.id, knownKeys);
  }

  // Only animate genuinely brand-new messages on an already-hydrated active thread
  const canAnimateNew = !isThreadSwitch && !opts.skipAnimation && wasHydrated && !prefersReducedMotion();

  const existingByKey = new Map();
  for (const child of wrap.children) {
    if (child.dataset?.renderKey) {
      existingByKey.set(child.dataset.renderKey, child);
    }
  }

  // Avoid double-animating a user's first message when synthetic `pending-body` promotes to persisted `id:...`
  const pendingNode = existingByKey.get('pending-body');
  const pendingContent = pendingNode?._msgRef?.content ?? null;

  const desiredNodes = [];
  const nextKeySet = new Set();
  let addedBrandNew = false;

  messages.forEach((msg, idx) => {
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
          // Preserve live textarea, focus, draft text & cursor during background refreshes!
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

    desiredNodes.push(card);
  });

  // Remove stale nodes (e.g. rolled-back messages or replaced pending-body)
  for (const [key, node] of existingByKey.entries()) {
    if (!nextKeySet.has(key)) {
      node.remove();
    }
  }

  // Reconcile order WITHOUT moving already-in-order nodes (preserves browser text selection!)
  let cursor = wrap.firstElementChild;
  for (const node of desiredNodes) {
    if (node !== cursor) {
      wrap.insertBefore(node, cursor);
    } else {
      cursor = cursor.nextElementSibling;
    }
  }

  // Record current keys as known & mark conversation hydrated once we have rendered it
  for (const k of nextKeySet) knownKeys.add(k);
  hydratedConversations.add(draft.id);

  // Follow new content ONLY when the user was already near bottom (or explicitly requested)
  if (scroller && addedBrandNew && (wasNearBottom || opts.scrollToBottom)) {
    requestAnimationFrame(() => {
      scroller.scrollTop = scroller.scrollHeight;
      scheduleChatAnchorActiveSync();
    });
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
    applyExecExpandedState(draft, next, { animate: true, preserveAnchor: true });
    if (next) {
      // Populate expanded details immediately while keeping summary bar anchored
      const summaryBar = el('exec-summary-bar');
      const scroller = el('timeline-scroll');
      const beforeTop = summaryBar ? summaryBar.getBoundingClientRect().top : null;
      renderExpandedExecutionDetails(draft);
      if (beforeTop !== null && summaryBar && scroller) {
        const delta = summaryBar.getBoundingClientRect().top - beforeTop;
        if (Math.abs(delta) > 0.5) scroller.scrollTop += delta;
      }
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
    bar.classList.add('hidden');
    if (bar.childNodes.length) bar.replaceChildren();
    return;
  }

  const ap = pending[0];
  const isMergeAp = ap.kind === 'git_merge' || ap.kind === 'merge';
  const isAcpPerm = ap.kind === 'acp_permission' || ap.isDirect;
  const isRedline = Boolean(ap.payload?.hardRedline);

  bar.classList.toggle('is-redline', isRedline);

  const left = document.createElement('div');
  left.className = 'cab-info';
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
    if (lastDeliveryPanelSig !== '') {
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
    if (lastDeliveryPanelSig !== '') {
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
    ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED', 'READY', 'BLOCKED', 'CREATED', 'WAITING_APPROVAL'].includes(t.state),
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
    if (lastDeliveryPanelSig !== '') {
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

function renderExecSummaryCta(draft, runId, runDetail, tasks, cta) {
  const slot = el('exec-cta-slot');
  if (!slot) return;
  if (!cta || !cta.label) {
    slot.classList.add('hidden');
    if (slot.childNodes.length) slot.replaceChildren();
    return;
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `exec-cta-btn kind-${cta.kind || 'default'}`;
  btn.dataset.ctaKind = cta.kind || '';
  btn.textContent = cta.label;
  btn.onclick = () => {
    if (cta.kind === 'approve_merge') {
      const wrap = el('exec-approval-rows');
      const targetRow = (cta.approvalId && wrap?.querySelector(`.exec-approval-row[data-approval-key="ap:${cta.approvalId}"]`))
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
    if (cta.kind === 'handoff_failures') {
      const workId = runDetail?.workflowSession?.workId
        || runDetail?.workId
        || draft?.workflowSession?.workId
        || draft?.workId
        || runId
        || null;
      if (workId) {
        workflowHandoffExpandedByWork.set(workId, true);
        lastDeliveryPanelSig = '';
        renderDeliverySummaryPanel(draft, runId);
      }
      const wrap = el('delivery-summary-panel');
      const roundCard = cta.roundNo
        ? wrap?.querySelector(`.handoff-round-card[data-round-no="${cta.roundNo}"]`)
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
    if (cta.kind === 'open_failed_task') {
      const failed = tasks.find(t => t.taskId === cta.taskId) || tasks.find(t => ['FAILED', 'INTERRUPTED'].includes(t.state));
      if (failed?.taskId) selectAgentTask(failed.taskId, true, true);
      return;
    }
    if (cta.kind === 'open_delivery') {
      const wrap = el('delivery-summary-panel');
      if (wrap && !wrap.classList.contains('hidden')) {
        wrap.classList.remove('just-focused');
        void wrap.offsetWidth;
        wrap.classList.add('just-focused');
        setTimeout(() => wrap.classList.remove('just-focused'), 1400);
        wrap.scrollIntoView({ block: 'nearest' });
      }
    }
  };
  slot.classList.remove('hidden');
  slot.replaceChildren(btn);
}

function renderExecSummaryAndAlerts(draft, tasks, runId) {
  const runDetail = activeRunDetail?.runId === runId ? activeRunDetail : null;
  const failedTasks = tasks.filter(t => ['FAILED', 'INTERRUPTED'].includes(t.state));
  const replying = isDraftReplying(draft);
  const busy = isConversationBusy(draft);
  const progress = window.SuperAgentSidebar?.deriveLiveRunProgress
    ? window.SuperAgentSidebar.deriveLiveRunProgress(draft, runDetail, { replying })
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

  el('plan-summary').textContent = progress.headline || '';

  const summaryBar = document.getElementById('exec-summary-bar');
  if (summaryBar && draft?.id) {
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

  const dot = el('exec-summary-dot');
  if (dot) {
    dot.className = progress.dotCls || 'roster-dot';
  }

  const runPill = el('run-status-pill');
  if (runPill) {
    if (progress.pillText) {
      runPill.textContent = progress.pillText;
      runPill.className = `pill ${progress.pillTone || 'info'}`;
    } else {
      runPill.textContent = '';
      runPill.classList.add('hidden');
    }
  }

  const stopBtn = el('btn-stop-turn');
  const showStop = Boolean(progress.canStop || busy);
  if (stopBtn) {
    stopBtn.classList.toggle('hidden', !showStop);
    stopBtn.disabled = !showStop;
    stopBtn.textContent = progress.stopLabel || '停止';
    stopBtn.title = progress.stopTitle || '停止当前运行（保留队列）';
  }
  const composerStopBtn = el('composer-stop-btn');
  if (composerStopBtn) {
    composerStopBtn.classList.toggle('hidden', !showStop);
    composerStopBtn.disabled = !showStop;
    composerStopBtn.title = progress.stopTitle || '停止当前运行';
  }

  if (!tasks.length) {
    renderExecSummaryCta(draft, runId, runDetail, tasks, null);
    if (el('exec-approval-rows')) {
      el('exec-approval-rows').classList.add('hidden');
      if (el('exec-approval-rows').childNodes.length) el('exec-approval-rows').replaceChildren();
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

  // Engineering delivery summary & human acceptance actions (separate from Git merge approval)
  renderDeliverySummaryPanel(draft, runId);

  // Single contextual CTA next to the summary controls (omit redundant approve CTA when inline row is already visible)
  const effectiveCta = (
    progress.cta?.kind === 'approve_merge'
    && el('exec-approval-rows')?.querySelector('.exec-approval-row.is-pending')
  )
    ? null
    : progress.cta;
  renderExecSummaryCta(draft, runId, runDetail, tasks, effectiveCta);

  // Inline alerts on summary bar are now reserved ONLY for failed/interrupted tasks
  const alertsWrap = el('exec-inline-alerts');
  if (!alertsWrap) return;

  const hasFailed = failedTasks.length > 0;
  alertsWrap.classList.toggle('hidden', !hasFailed);
  if (!hasFailed) {
    if (lastInlineAlertsSig !== '') {
      lastInlineAlertsSig = '';
      alertsWrap.replaceChildren();
    }
    return;
  }

  const alertSig = JSON.stringify(
    failedTasks.map(t => [t.taskId, t.state, t.version, t.retryCount || 0]),
  );
  if (alertSig === lastInlineAlertsSig) return;
  lastInlineAlertsSig = alertSig;

  const nodes = [];
  for (const ft of failedTasks.slice(0, 2)) {
    const pill = document.createElement('div');
    pill.className = 'exec-alert-pill danger';
    const label = document.createElement('span');
    label.className = 'exec-alert-text';
    const name = ft.roleName ? `@${ft.roleName}` : (ft.planKey || ft.id);
    label.title = ft.objective || name;
    label.textContent = `${name} ${ft.state === 'INTERRUPTED' ? '已中断' : '失败'}`;
    pill.append(label);

    if (ft.taskId && (ft.retryCount ?? 0) < (ft.maxRetries ?? 2)) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'exec-inline-btn neutral';
      retryBtn.textContent = '重试';
      retryBtn.onclick = async () => {
        retryBtn.disabled = true;
        try { await window.desktop.retry(ft.taskId, ft.version); }
        catch (err) { draft.error = `重试失败：${err.message}`; }
        await refreshActiveRun();
      };
      pill.append(retryBtn);
    }

    const inspectBtn = document.createElement('button');
    inspectBtn.type = 'button';
    inspectBtn.className = 'exec-inline-btn neutral';
    inspectBtn.textContent = '排查';
    inspectBtn.onclick = () => selectAgentTask(ft.taskId, true, true);
    pill.append(inspectBtn);
    nodes.push(pill);
  }

  alertsWrap.replaceChildren(...nodes);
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
  const wasTimelineNearBottom = Boolean(
    scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120),
  );
  const pinBottomIfNeeded = () => {
    if (!scroller || pendingScrollRestoreConvId || isViewingHistoricalRun(draft)) return;
    if (!opts.scrollToBottom && !wasTimelineNearBottom) return;
    const scheduledTop = scroller.scrollTop;
    requestAnimationFrame(() => {
      if (currentView === 'workspace' && active === draft.id && !pendingScrollRestoreConvId) {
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
    if (el('conversation-turns').childNodes.length) {
      el('conversation-turns').replaceChildren();
    }
    renderedConversationId = draft.id;
    editingMessageId = null;
    inlineEditDrafts.clear();
    hideChatAnchors();
  }
  renderLiveConversationTurn(draft);
  syncComposerModeControls(draft);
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
  const isSettledSimpleRun = (
    tasks.length === 1
    && tasks[0].kind === 'execute'
    && tasks[0].state === 'SUCCEEDED'
    && !viewingHistorical
    && !isDuoRun
    && !hasPendingApproval
    && !runDetailForBar?.delivery
    && !executionExpandedByConv.get(draft.id)
    && Boolean(draft.messages?.some(m => m.metadata?.kind === 'task_result' || m.metadata?.taskId === tasks[0].taskId))
  );

  // Direct T3-Code runs & Duo Collaboration mode never show the heavy 6-button #exec-detail-body panel.
  // For Duo, keep #agent-turn visible with .is-duo-minimal so #exec-approval-rows and #delivery-summary-panel remain visible.
  const showProgressBar = !isSettledSimpleRun && (hasTasks || viewingHistorical || isDuoRun);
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

  el('draft').readOnly = false;
  el('draft').placeholder = isBusy
    ? `任务运行中：输入消息加入队列（⌘↵），或点击「${steerActionLabel}」…`
    : '输入消息…（/ 技能，@ 引用文件或 Agent，⌘↵ 发送）';
  el('assign-label').textContent = isBusy ? '加入队列' : '发送';
  el('assign').title = isBusy ? '加入当前会话待发送队列 (⌘↵)' : '发送 (⌘↵)';
  el('assign').disabled = !hasInput && !hasAttachments;
  el('assign').classList.toggle('is-queue', isBusy);

  const steerBtn = el('btn-steer');
  if (steerBtn) {
    steerBtn.classList.toggle('hidden', !isBusy);
    steerBtn.disabled = !isBusy || !hasInput;
    steerBtn.textContent = steerActionLabel;
    steerBtn.title = `${steering.targetAgentName} · ${steering.deliveryCapabilityLabel || steerActionLabel}`;
  }

  renderDirectiveChips(draft);
  renderMentionChips(draft);
  renderQueueAndSteerPanels(draft);
  renderComposerApprovalBar(draft, tasks, runId);

  // Always drive the unified progress bar (and #btn-stop-turn) whenever visible
  renderExecSummaryAndAlerts(draft, tasks, runId);

  if (!hasTasks) {
    el('run-controls').classList.add('hidden');
    el('concurrent-bar').classList.add('hidden');
    el('agents-split').classList.add('hidden');
    el('plan').classList.add('hidden');
    el('feedback-bar').className = 'feedback-bar hidden';
    if (!showProgressBar && el('exec-approval-rows')) {
      el('exec-approval-rows').classList.add('hidden');
    }
    lastExpandedDetailSig = '';
    pinBottomIfNeeded();
    return;
  }

  // Preserve the user's expanded/collapsed choice across background refreshes (default collapsed)
  const expanded = isExecExpanded(draft);
  applyExecExpandedState(draft, expanded, { animate: false, preserveAnchor: false });

  if (expanded) {
    renderExpandedExecutionDetails(draft);
  }
  pinBottomIfNeeded();
}

function renderExpandedExecutionDetails(draft) {
  const tasks = getDisplayedRunTasks(draft);
  const hasTasks = tasks.length > 0;
  const runId = getDisplayedRunId(draft);
  const runDetail = activeRunDetail?.runId === runId ? activeRunDetail : null;

  // Delegated board feedback bar
  const fb = el('feedback-bar');
  if (hasTasks && draft.error) {
    fb.textContent = draft.error;
    fb.className = 'feedback-bar error';
  } else {
    fb.className = 'feedback-bar hidden';
  }

  // Run controls
  const controls = el('run-controls');
  controls.classList.toggle('hidden', !runId);
  if (runId) {
    const readyCount = tasks.filter(t => t.state === 'READY' && t.kind !== 'merge').length;
    const completedExec = tasks.filter(t => t.state === 'SUCCEEDED' && ['execute', 'repair'].includes(t.kind)).length;
    const activeAny = tasks.some(t => ['RUNNING', 'CANCEL_REQUESTED', 'WAITING_AGENT', 'READY', 'BLOCKED'].includes(t.state));
    const workspaces = Array.isArray(runDetail?.workspaces) ? runDetail.workspaces : null;
    const hasMergeableBranch = workspaces
      ? workspaces.some(w => (w.taskId && w.branch && w.status === 'COMPLETED') || w.status === 'INTEGRATED')
      : completedExec > 0;
    el('btn-run-auto').disabled = readyCount === 0 && completedExec === 0;
    el('btn-run-parallel').disabled = readyCount === 0;
    el('btn-run-parallel').textContent = readyCount > 1 ? `并行执行 ${readyCount} 个就绪任务` : '执行就绪任务';
    el('btn-request-review').disabled = completedExec === 0;
    const mergeBtn = el('btn-request-merge');
    mergeBtn.disabled = !hasMergeableBranch || !projectInfo?.isGit;
    if (!projectInfo?.isGit) {
      mergeBtn.title = '当前目录不是 Git 仓库，无法发起分支合并';
    } else if (!hasMergeableBranch) {
      mergeBtn.title = '当前运行尚无产生代码变更的可合并分支（只读任务或无工作树变更）';
    } else {
      mergeBtn.title = '申请将已完成工作的 Git 分支合并至主分支';
    }
    el('btn-cancel-run').disabled = !activeAny;
  }

  renderApprovals(runDetail);

  // Concurrent Filter Bar + View Mode
  el('concurrent-bar').classList.toggle('hidden', !hasTasks);
  if (!hasTasks) {
    el('agents-split').classList.add('hidden');
    el('plan').classList.add('hidden');
    return;
  }

  // Auto-reset empty active filter back to 'all' (prevents empty split panes when tasks finish)
  if (agentFilter !== 'all' && hasTasks && !tasks.some(t => matchesAgentFilter(t, agentFilter))) {
    agentFilter = 'all';
  }

  const detailSig = JSON.stringify([
    draft.id,
    runId,
    isViewingHistoricalRun(draft),
    agentViewMode,
    agentFilter,
    selectedTaskId,
    eventCursor,
    tasks.map(t => [t.taskId, t.state, t.acceptanceState, t.version, t.retryCount || 0, (t.result || '').length]),
  ]);
  if (detailSig === lastExpandedDetailSig && el('agents-roster').childNodes.length + el('plan').childNodes.length > 0) {
    return;
  }
  lastExpandedDetailSig = detailSig;

  const runningCnt = tasks.filter(t => matchesAgentFilter(t, 'running')).length;
  const pendingCnt = tasks.filter(t => matchesAgentFilter(t, 'pending')).length;
  const doneCnt = tasks.filter(t => matchesAgentFilter(t, 'done')).length;
  const failedCnt = tasks.filter(t => matchesAgentFilter(t, 'failed')).length;

  const filterDefs = [
    { id: 'all', label: `全部 Agent (${tasks.length})` },
    { id: 'running', label: `并发执行中 (${runningCnt})`, live: runningCnt > 0 },
    { id: 'pending', label: `待执行 / 等待 (${pendingCnt})` },
    { id: 'done', label: `已完成 (${doneCnt})` },
  ];
  if (failedCnt > 0) filterDefs.push({ id: 'failed', label: `失败 / 中断 (${failedCnt})` });

  el('agent-filters').replaceChildren(...filterDefs.map(f => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'filter-chip' + (agentFilter === f.id ? ' active' : '');
    if (f.live) {
      const dot = document.createElement('span');
      dot.className = 'dot-sm pulse';
      btn.append(dot);
    }
    btn.append(document.createTextNode(f.label));
    btn.onclick = () => {
      agentFilter = f.id;
      displayDrafts();
    };
    return btn;
  }));

  for (const btn of el('agent-view-mode').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.mode === agentViewMode);
  }

  const filtered = tasks.filter(t => matchesAgentFilter(t, agentFilter));
  if (!filtered.some(t => t.taskId === selectedTaskId)) {
    const preferred = filtered.find(t => t.state === 'RUNNING') || filtered[filtered.length - 1] || tasks[tasks.length - 1];
    selectedTaskId = preferred?.taskId || null;
  }

  if (agentViewMode === 'split') {
    el('agents-split').classList.remove('hidden');
    el('plan').classList.add('hidden');

    // Left Concurrent Agent Roster
    const roster = el('agents-roster');
    if (!filtered.length) {
      const msg = document.createElement('div');
      msg.className = 'diff-empty';
      msg.textContent = '当前筛选条件下暂无 Agent';
      roster.replaceChildren(msg);
      renderAgentDetail(null, tasks, draft);
    } else {
      roster.replaceChildren(...filtered.map(item => {
        const dotInfo = taskDotInfo(item.state);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `roster-item${item.taskId === selectedTaskId ? ' selected' : ''}${dotInfo.active ? ' running' : ''}`;
        btn.setAttribute('aria-selected', String(item.taskId === selectedTaskId));

        const top = document.createElement('div');
        top.className = 'roster-top';
        const title = document.createElement('span');
        title.className = 'roster-title';
        const dot = document.createElement('span');
        dot.className = `roster-dot ${dotInfo.cls}`;
        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = item.roleName ? `@${item.roleName}` : (item.planKey || item.id);
        title.append(dot, name);

        const elapsed = document.createElement('span');
        elapsed.className = 'roster-elapsed';
        if (item.startedAt) {
          if (dotInfo.active) elapsed.dataset.elapsedStart = item.startedAt;
          elapsed.textContent = formatElapsed(item.startedAt, dotInfo.active ? null : item.endedAt);
        }
        top.append(title, elapsed);

        const sub = document.createElement('div');
        sub.className = 'roster-sub';
        const subLeft = document.createElement('span');
        subLeft.textContent = `${item.agent || item.agentId} · ${item.planKey || item.id}`;
        const subRight = document.createElement('span');
        subRight.textContent = STATE_LABELS[item.state] || item.state;
        sub.append(subLeft, subRight);

        btn.append(top, sub);

        const liveSnippet = getTaskLiveText(item).trim().split('\n').pop() || item.objective || '';
        const snippet = document.createElement('div');
        snippet.className = 'roster-snippet';
        snippet.dataset.taskSnippet = item.taskId || '';
        snippet.textContent = liveSnippet.slice(0, 60);
        btn.append(snippet);

        btn.onclick = () => selectAgentTask(item.taskId);
        return btn;
      }));

      const selected = filtered.find(t => t.taskId === selectedTaskId) || filtered[0];
      renderAgentDetail(selected, tasks, draft);
    }
    return;
  }

  // Side-by-Side Concurrent Grid View ('grid')
  el('agents-split').classList.add('hidden');
  el('plan').classList.remove('hidden');

  el('plan').replaceChildren(...filtered.map(item => {
    const li = document.createElement('li');
    const dotInfo = taskDotInfo(item.state);
    const toneClass = dotInfo.active ? 'running' : item.state === 'WAITING_APPROVAL' ? 'waiting' : ['FAILED', 'INTERRUPTED'].includes(item.state) ? 'failed' : '';
    li.className = `task-card ${toneClass}`;

    const header = document.createElement('div');
    header.className = 'task-header';

    const left = document.createElement('div');
    left.className = 'task-meta-left';
    const dot = document.createElement('span');
    dot.className = `roster-dot ${dotInfo.cls}`;
    left.append(dot);

    if (item.roleName) {
      const rolePill = document.createElement('span');
      rolePill.className = 'pill role';
      rolePill.textContent = `@${item.roleName}`;
      left.append(rolePill);
    }

    const ownerPill = document.createElement('span');
    ownerPill.className = 'pill';
    ownerPill.textContent = `${item.agent || item.agentId} · ${item.planKey || item.id}`;
    left.append(ownerPill);

    const right = document.createElement('div');
    right.className = 'task-meta-right';
    if (item.startedAt) {
      const elSpan = document.createElement('span');
      elSpan.className = 'roster-elapsed';
      if (dotInfo.active) elSpan.dataset.elapsedStart = item.startedAt;
      elSpan.textContent = formatElapsed(item.startedAt, dotInfo.active ? null : item.endedAt);
      right.append(elSpan);
    }
    const statePill = document.createElement('span');
    statePill.className = 'pill ' + (STATE_TONE[item.state] || '');
    statePill.textContent = STATE_LABELS[item.state] || item.state;
    right.append(statePill);

    header.append(left, right);
    li.append(header);

    const obj = document.createElement('div');
    obj.className = 'task-objective';
    obj.textContent = item.objective || item.task;
    li.append(obj);

    const stepCount = eventStream.filter(e => e.taskId === item.taskId && e.type !== 'message.delta').length;
    const sub = document.createElement('div');
    sub.className = 'task-subline';
    const metaParts = [item.mode === 'workspace-write' ? '隔离 Worktree' : '只读', `${stepCount} 条轨迹`];
    if (item.dependsOn?.length) metaParts.push(`依赖: ${item.dependsOn.join(', ')}`);
    if (item.sessionRef) metaParts.push(`Session: ${item.sessionRef}`);
    sub.textContent = metaParts.join(' · ');
    li.append(sub);

    const liveText = getTaskLiveText(item);
    const pre = document.createElement('pre');
    pre.className = 'task-output';
    pre.dataset.taskConsole = item.taskId || '';
    pre.textContent = liveText || (dotInfo.active ? 'Agent 执行中，等待流式输出…' : '等待启动执行');
    li.append(pre);

    const actions = buildTaskActions(item, draft, true);
    if (actions.childNodes.length) li.append(actions);
    return li;
  }));
}

// Run toolbar actions
el('btn-return-latest-run')?.addEventListener('click', () => {
  const draft = currentDraft();
  if (!draft) return;
  inspectedRunOverride = null;
  activeRunDetail = null;
  selectedTaskId = null;
  eventStream = [];
  eventCursor = 0;
  seenEventIds.clear();
  liveStreamByTask.clear();
  lastExpandedDetailSig = '';
  displayDrafts({ skipAnimation: true });
  void refreshActiveRun();
});

el('btn-run-auto').onclick = async () => {
  const draft = currentDraft();
  const runId = getDisplayedRunId(draft);
  if (!runId) return;
  el('btn-run-auto').disabled = true;
  try {
    await window.desktop.startAutoWorkflow(runId, team().map(a => a.id));
  } catch (err) {
    draft.error = `启动监督全流程失败：${err.message}`;
  }
  await refreshActiveRun();
};

el('btn-run-parallel').onclick = async () => {
  const draft = currentDraft();
  const runId = getDisplayedRunId(draft);
  if (!runId) return;
  el('btn-run-parallel').disabled = true;
  try { await window.desktop.dispatchParallel(runId); }
  catch (err) { draft.error = `并行派发失败：${err.message}`; }
  await refreshActiveRun();
};

el('btn-request-review').onclick = async () => {
  const draft = currentDraft();
  const runId = getDisplayedRunId(draft);
  if (!runId) return;
  el('btn-request-review').disabled = true;
  try { await window.desktop.requestReview(runId, {}); }
  catch (err) { draft.error = `发起审查失败：${err.message}`; }
  await refreshActiveRun();
};

el('btn-request-merge').onclick = async () => {
  const draft = currentDraft();
  const runId = getDisplayedRunId(draft);
  if (!runId) return;
  el('btn-request-merge').disabled = true;
  try { await window.desktop.requestMerge(runId); }
  catch (err) { draft.error = `申请合并失败：${err.message}`; }
  await refreshActiveRun();
};

el('btn-cancel-run').onclick = async () => {
  const draft = currentDraft();
  const runId = getDisplayedRunId(draft);
  if (!runId) return;
  el('btn-cancel-run').disabled = true;
  try { await window.desktop.cancelRun(runId); }
  catch (err) { draft.error = `取消 Run 失败：${err.message}`; }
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
    replyingConversations.delete(draft.id);
    replyingStartedAt.delete(draft.id);
    liveTurnByConv.delete(draft.id);
    draft.isReplying = false;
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

  await ensureComposerModelPersisted();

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
      replyingConversations.delete(draft.id);
      replyingStartedAt.delete(draft.id);
      draft.isReplying = false;
      persistDrafts();
      displayTeam();
      displayDrafts({ scrollToBottom: active === draft.id });
      await refreshActiveRun();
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
  displayDrafts({ scrollToBottom: true });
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
    replyingConversations.delete(draft.id);
    replyingStartedAt.delete(draft.id);
    draft.isReplying = false;
    if (!draft.runId) {
      await refreshQueueState(draft.id);
    }
    persistDrafts();
    displayTeam();
    displayDrafts({ scrollToBottom: active === draft.id });
    await refreshActiveRun();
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
  const assignBtn = el('assign');
  if (assignBtn) assignBtn.disabled = !hasInput && !hasAttachments;
  const steerBtn = el('btn-steer');
  if (steerBtn) steerBtn.disabled = !isBusy || !hasInput;
  const directFb = el('direct-feedback');
  if (directFb && !draft.error) directFb.className = 'feedback-bar hidden';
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
let pendingHistorySync = false;
const pendingRunSyncIds = new Set();
let runSyncBatchTimer = null;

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
  if (restoreFocus && state?.returnFocusEl?.isConnected) {
    state.returnFocusEl.focus({ preventScroll: true });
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

  activeConfirmDialog = {
    busy: false,
    busyLabel,
    confirmLabel,
    returnFocusEl,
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

  activeConfirmDialog = {
    busy: false,
    returnFocusEl,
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
        targetDraft.isReplying = rec.isReplying;
        if (rec.isReplying) {
          replyingConversations.add(targetDraft.id);
          if (!replyingStartedAt.has(targetDraft.id)) replyingStartedAt.set(targetDraft.id, Date.now());
        } else {
          replyingConversations.delete(targetDraft.id);
          replyingStartedAt.delete(targetDraft.id);
        }
      }
      if (!updatedFromDetail) {
        if (rec.runId) targetDraft.runId = rec.runId;
        if (rec.runStatus) targetDraft.runStatus = rec.runStatus;
        if (Array.isArray(rec.plan)) targetDraft.plan = rec.plan;
        if (Array.isArray(rec.approvals)) targetDraft.approvals = rec.approvals;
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

        workspaceScrollTopByConv.delete(draft.id);
        knownMessageKeysByConv.delete(draft.id);
        hydratedConversations.delete(draft.id);
        executionExpandedByConv.delete(draft.id);
        composerSteerAnchorByConv.delete(draft.id);
        composerCaretByConv.delete(draft.id);
        lastOwnerKeyByConv.delete(draft.id);
        draftVersionByConv.delete(draft.id);
        failedEnqueueByConv.delete(draft.id);
        inFlightEnqueueSubmitVersionByConv.delete(draft.id);
        replyingConversations.delete(draft.id);
        replyingStartedAt.delete(draft.id);
        steerConflictByConv.delete(draft.id);
        editingQueueItemByConv.delete(draft.id);
        if (inspectedRunOverride?.conversationId === draft.id) {
          inspectedRunOverride = null;
        }
        const oldRunId = draft.runId || draft.plan?.[0]?.runId || null;
        if (oldRunId) {
          pendingRunSyncIds.delete(oldRunId);
          resolvedApprovalsByRun.delete(oldRunId);
        }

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
  if (backdrop) {
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }
  el('plugin-result-body')?.replaceChildren();
  if (restoreFocus && state?.returnFocusEl?.isConnected) {
    state.returnFocusEl.focus({ preventScroll: true });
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
    returnFocusEl,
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
  renameItem.textContent = '✎ 重命名对话';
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
      pBtn.textContent = `⊞ ${cmd.title}`;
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
  delItem.textContent = '× 删除对话';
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
    collapsedProjects.delete(targetRoot);
    persistCollapsedProjects();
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
  if (backdrop) {
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }
  el('proj-edit-error')?.classList.add('hidden');
  if (restoreFocus && prev?.returnFocusEl?.isConnected) {
    prev.returnFocusEl.focus({ preventScroll: true });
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

  backdrop.classList.remove('hidden');
  backdrop.setAttribute('aria-hidden', 'false');
  setTimeout(() => el('proj-edit-name')?.focus({ preventScroll: true }), 0);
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
  closeEditProjectModal({ restoreFocus: false });
  void confirmRemoveProject(grp, { moveToTrash: false });
});
el('proj-edit-trash-btn')?.addEventListener('click', () => {
  const grp = activeEditProjectModal?.group;
  if (!grp) return;
  closeEditProjectModal({ restoreFocus: false });
  void confirmRemoveProject(grp, { moveToTrash: true });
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

async function confirmRemoveProject(projectGroup, { moveToTrash = false } = {}) {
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
    returnFocusEl: document.activeElement instanceof HTMLElement ? document.activeElement : null,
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
            replyingConversations.delete(drafts[i].id);
            replyingStartedAt.delete(drafts[i].id);
            drafts.splice(i, 1);
          }
        }
        collapsedProjects.delete(projectGroup.projectRoot);
        persistCollapsedProjects();

        appSettings = {
          ...appSettings,
          recentProjects: res.recentProjects || [],
          lastProjectRoot: res.lastProjectRoot || '',
          projectMeta: res.projectMeta || {},
        };

        closeConfirmDialog({ restoreFocus: false });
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
  menu.querySelector('.thread-menu-item')?.focus({ preventScroll: true });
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
  menuBtn.textContent = '⋯';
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

    const sDot = document.createElement('span');
    sDot.className = 'roster-dot';
    const sMain = document.createElement('span');
    sMain.className = 'subthread-main';
    const sAction = document.createElement('span');
    sAction.className = 'subthread-action';
    const sRole = document.createElement('span');
    sRole.className = 'subthread-role';
    sMain.append(sAction, sRole);

    const sMeta = document.createElement('span');
    sMeta.className = 'subthread-meta';

    btn.append(sDot, sMain, sMeta);
    btn.onclick = e => {
      e.stopPropagation();
      const targetDraft = btn._draftRef || draft;
      const targetTask = btn._taskRef || task;
      switchView('workspace');
      const needsRunSwitch = Boolean(targetTask?.runId && targetTask.runId !== getDisplayedRunId(targetDraft));
      if (active !== targetDraft.id || needsRunSwitch) {
        void openDraft(targetDraft, {
          targetRunId: targetTask?.runId || null,
          targetTaskId: targetTask.taskId,
          expandExecPanel: true,
        });
      } else {
        selectAgentTask(targetTask.taskId, true, true);
      }
    };
    taskNodesMap.set(task.taskId, btn);
  }

  btn._draftRef = draft;
  btn._taskRef = task;

  const dInfo = taskDotInfo(task.state);
  const isDone = task.state === 'SUCCEEDED' || task.state === 'CANCELLED';
  const isSelected = active === draft.id && task.taskId === selectedTaskId;
  const nextCls = `subthread-item${isSelected ? ' selected' : ''}${isDone ? ' is-done' : ''}`;
  setNodeClassIfChanged(btn, nextCls);
  setNodeClassIfChanged(btn.firstChild, `roster-dot ${dInfo.cls}`);

  const actionLabel = window.SuperAgentSidebar.deriveTaskActionLabel(task);
  const sMain = btn.children[1];
  const sAction = sMain.children[0];
  const sRole = sMain.children[1];
  setNodeTextIfChanged(sAction, actionLabel);

  const actorLabel = task.roleName || task.agent || task.agentId || '';
  const stateNote = task.state === 'WAITING_APPROVAL'
    ? '等待审批'
    : (['FAILED', 'INTERRUPTED'].includes(task.state) ? STATE_LABELS[task.state] : '');
  const secondaryText = stateNote
    ? (actorLabel ? `${actorLabel} · ${stateNote}` : stateNote)
    : actorLabel;
  setNodeTextIfChanged(sRole, secondaryText);
  sRole.classList.toggle('hidden', !secondaryText);

  const sMeta = btn.children[2];
  if (dInfo.active && task.startedAt) {
    if (sMeta.dataset.elapsedStart !== task.startedAt) {
      sMeta.dataset.elapsedStart = task.startedAt;
      sMeta.textContent = formatElapsed(task.startedAt, null);
    }
  } else {
    delete sMeta.dataset.elapsedStart;
    const label = task.state === 'WAITING_APPROVAL'
      ? '待审批'
      : (STATE_LABELS[task.state] || task.state);
    setNodeTextIfChanged(sMeta, label);
  }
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
  caret.textContent = '▸';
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
  const projTag = document.createElement('span');
  projTag.className = 'thread-proj-tag hidden';
  topLine.append(dot, title, badge, projTag);

  const sub = document.createElement('span');
  sub.className = 'thread-sub';
  itemBtn.append(topLine, sub);

  itemBtn.onclick = () => {
    const d = entry._draftRef;
    if (!d) return;
    switchView('workspace');
    openDraft(d);
  };

  const menuBtn = document.createElement('button');
  menuBtn.type = 'button';
  menuBtn.className = 'thread-menu-btn';
  menuBtn.title = '更多操作';
  menuBtn.setAttribute('aria-label', '对话操作菜单');
  menuBtn.setAttribute('aria-haspopup', 'menu');
  menuBtn.setAttribute('aria-expanded', 'false');
  menuBtn.textContent = '⋯';
  menuBtn.onclick = e => {
    e.stopPropagation();
    const d = entry._draftRef;
    if (d) openThreadMenu(d, menuBtn);
  };

  const renameForm = document.createElement('form');
  renameForm.className = 'thread-rename-form hidden';
  const renameInput = document.createElement('input');
  renameInput.type = 'text';
  renameInput.className = 'thread-rename-input';
  renameInput.maxLength = 120;
  renameInput.setAttribute('aria-label', '输入新的对话标题');
  renameForm.append(renameInput);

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
    void commitRename({ refocusItem: true });
  };
  renameInput.oninput = () => {
    renameDraftValue = renameInput.value;
  };
  renameInput.onkeydown = e => {
    if (e.key === 'Escape') {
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
  doneCaret.textContent = '▸';
  const doneToggleLabel = document.createElement('span');
  doneToggleLabel.className = 'subthread-done-label';
  doneToggle.append(doneCaret, doneToggleLabel);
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
  entry._projTag = projTag;
  entry._sub = sub;
  entry._menuBtn = menuBtn;
  entry._renameForm = renameForm;
  entry._renameInput = renameInput;
  entry._subList = subList;
  entry._priorityList = priorityList;
  entry._doneToggle = doneToggle;
  entry._doneToggleLabel = doneToggleLabel;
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

  entry._row.dataset.group = status.group;
  entry._row.dataset.tone = status.badgeTone || '';
  entry._row.classList.toggle('active', isCurrent);
  entry._itemBtn.setAttribute('aria-current', String(isCurrent));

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

    const hasTasks = status.hasTasks;
    const isExpanded = hasTasks && expandedThreads.has(draft.id);
    entry._expandBtn.classList.toggle('hidden', !hasTasks);
    entry._expandSpacer.classList.toggle('hidden', hasTasks);
    entry._expandBtn.setAttribute('aria-expanded', String(isExpanded));

    if (status.dot) {
      setNodeClassIfChanged(entry._dot, `thread-dot ${status.dot}`);
    } else {
      setNodeClassIfChanged(entry._dot, 'thread-dot hidden');
    }
    setNodeTextIfChanged(entry._title, status.title);
    if (status.badge) {
      setNodeTextIfChanged(entry._badge, status.badge);
      setNodeClassIfChanged(entry._badge, `thread-badge ${status.badgeTone || 'warn'}`);
    } else {
      setNodeClassIfChanged(entry._badge, 'thread-badge hidden');
    }
    if (entry._projTag) {
      setNodeClassIfChanged(entry._projTag, 'thread-proj-tag hidden');
    }
    entry._itemBtn.title = draft.projectRoot ? `${status.title}\n目录：${draft.projectRoot}` : status.title;
    setNodeTextIfChanged(entry._sub, status.subtitle);
  }

  // Reconcile expanded subtask tree independently of active conversation
  const plan = Array.isArray(draft.plan) ? draft.plan : [];
  const isExpanded = plan.length > 0 && expandedThreads.has(draft.id);
  entry._subList.classList.toggle('hidden', !isExpanded);

  if (isExpanded) {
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
  const projectList = collectSidebarProjectList();
  const folders = window.SuperAgentSidebar.groupThreadsByProject(drafts, {
    projects: projectList,
    projectMeta: appSettings.projectMeta || {},
    activeProjectRoot: projectInfo?.rootPath || null,
    query,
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

      const isCollapsed = !query && collapsedProjects.has(folder.projectRoot);
      section._row.classList.toggle('is-active-project', folder.isActiveProject);
      section._toggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
      section._toggleBtn.title = folder.projectRoot;
      setNodeTextIfChanged(section._nameEl, folder.name);

      if (isCollapsed && folder.dot) {
        setNodeClassIfChanged(section._dotEl, `project-folder-dot ${folder.dot}`);
      } else {
        setNodeClassIfChanged(section._dotEl, 'project-folder-dot hidden');
      }

      if (isCollapsed && folder.totalCount > 0) {
        setNodeTextIfChanged(section._countEl, String(folder.totalCount));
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
        section._emptyRow.classList.toggle('hidden', desiredEntries.length > 0 || Boolean(query));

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

    if (el('thread-count')) el('thread-count').textContent = String(visibleThreadIds.size);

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

    if (desiredFolders.length === 0 && !query) {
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

  if (Math.abs(nav.scrollTop - prevScrollTop) > 1) {
    suppressSidebarScrollClose = true;
    nav.scrollTop = prevScrollTop;
    setTimeout(() => { suppressSidebarScrollClose = false; }, 50);
  }
}

function scheduleSidebarRender() {
  if (sidebarRenderScheduled) return;
  sidebarRenderScheduled = true;
  requestAnimationFrame(() => {
    sidebarRenderScheduled = false;
    renderSidebarThreads();
  });
}

function displayDrafts(opts = {}) {
  const current = currentDraft();
  if (!current) return;
  displayPlan(current, opts);
  el('title').textContent = draftDisplayTitle(current);
  renderSidebarThreads();
  if (currentView === 'canvas' && conversationCanvas) {
    conversationCanvas.refresh({ preserveViewport: true });
  }
}

el('search-threads').oninput = () => displayDrafts({ skipAnimation: true });

function openDraft(draft, opts = {}) {
  flushPersistDrafts();
  const targetRunId = opts?.targetRunId || null;
  const targetTaskId = opts?.targetTaskId || null;
  const expandExecPanel = Boolean(opts?.expandExecPanel);
  saveCurrentWorkspaceScroll();
  if (saveStatusOwnerConvId && saveStatusOwnerConvId !== draft.id) {
    showSaveStatus('');
  }
  active = draft.id;
  pendingScrollRestoreConvId = draft.id;
  inspectedRunOverride = targetRunId
    ? { conversationId: draft.id, runId: targetRunId, tasks: null, status: null, goal: null }
    : null;
  const hasRun = usesFollowUpInput(draft);
  const nextInputVal = hasRun ? (draft.followUpText || '') : (draft.body || '');
  el('draft').value = nextInputVal;
  autoResizeTextarea();
  syncSteerAnchorOnDraftInput(draft, nextInputVal);
  const savedCaret = composerCaretByConv.get(draft.id);
  if (savedCaret?.hadFocus) {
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
          ta.setSelectionRange(savedCaret.selectionStart, savedCaret.selectionEnd);
        }
      } catch {}
    });
  }
  activeRunDetail = null;
  selectedTaskId = targetTaskId;
  agentFilter = 'all';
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
  lastDeliveryPanelSig = '';
  closeAllComposerPopovers();
  syncComposerModeControls(draft);
  renderAttachmentStrip(draft);
  eventStream = [];
  eventCursor = 0;
  seenEventIds.clear();
  liveStreamByTask.clear();
  // Seed existing messages as known so switching to history never replays entrance animation
  seedKnownMessageKeys(draft);
  persistDrafts();
  displayDrafts({ skipAnimation: true });
  renderEventLog();
  renderInspectorRunDetails(null);
  renderApprovals(null);
  restoreWorkspaceScroll(draft.id);
  if (expandExecPanel && targetTaskId) {
    requestAnimationFrame(() => {
      const detailEl = el('agent-detail');
      if (detailEl && !detailEl.closest('.hidden')) {
        detailEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    });
  }
  const runPromise = refreshActiveRun();
  void refreshQueueState(draft.id);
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

document.addEventListener('keydown', event => {
  if (activeEditProjectModal) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeEditProjectModal({ restoreFocus: true });
    }
    return;
  }
  if (activeProjectModal) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeProjectModal({ restoreFocus: true });
    }
    return;
  }
  if (openProjectMenuRoot && event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeProjectActionMenu({ restoreFocus: true });
    return;
  }
  if (activePluginResultDialog) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePluginResultDialog({ restoreFocus: true });
    }
    return;
  }
  if (activeConfirmDialog) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!activeConfirmDialog.busy && typeof activeConfirmDialog.onCancel === 'function') {
        activeConfirmDialog.onCancel();
      }
      return;
    }
    if (event.key === 'Tab') {
      const cancelBtn = el('confirm-dialog-cancel');
      const confirmBtn = el('confirm-dialog-confirm');
      const focusables = [cancelBtn, confirmBtn].filter(btn => btn && !btn.disabled);
      if (focusables.length > 0) {
        event.preventDefault();
        const idx = focusables.indexOf(document.activeElement);
        const nextIdx = event.shiftKey
          ? (idx <= 0 ? focusables.length - 1 : idx - 1)
          : (idx + 1) % focusables.length;
        focusables[nextIdx].focus({ preventScroll: true });
      }
      return;
    }
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n') {
    event.preventDefault();
    newDraft();
  } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b') {
    event.preventDefault();
    showSidebar(document.body.classList.contains('sidebar-collapsed'));
  } else if ((event.metaKey || event.ctrlKey) && event.key === ',') {
    event.preventDefault();
    switchView(currentView === 'settings' ? 'workspace' : 'settings');
  } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'i') {
    event.preventDefault();
    if (currentView !== 'settings') showInspector(el('inspector').hidden);
  } else if (event.key === 'Escape' && currentView === 'settings') {
    event.preventDefault();
    switchView('workspace');
  }
});

// ===== Event Replay + Live Push =====
function ingestEvent(evt) {
  if (!evt || seenEventIds.has(evt.eventId)) return;
  seenEventIds.add(evt.eventId);
  eventStream.push(evt);
  if (evt.seq > eventCursor) eventCursor = evt.seq;

  if (evt.type === 'message.delta' && evt.taskId && typeof evt.payload?.text === 'string') {
    const nextText = ((liveStreamByTask.get(evt.taskId) || '') + evt.payload.text).slice(-60000);
    liveStreamByTask.set(evt.taskId, nextText);

    // Stream smoothly into active console & roster snippet without full DOM rebuild
    for (const pre of document.querySelectorAll(`[data-task-console="${CSS.escape(evt.taskId)}"]`)) {
      const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 48;
      pre.classList.remove('empty');
      pre.textContent = nextText;
      if (nearBottom) pre.scrollTop = pre.scrollHeight;
    }
    const lastLine = nextText.trim().split('\n').pop() || '';
    for (const sn of document.querySelectorAll(`[data-task-snippet="${CSS.escape(evt.taskId)}"]`)) {
      sn.textContent = lastLine.slice(0, 60);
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
    };
    liveTurnByConv.set(conversationId, state);
  }
  return state;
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
  if (evt.kind === 'stage' && typeof evt.label === 'string' && evt.label.trim()) {
    state.stageLabel = evt.label.trim();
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

  box.replaceChildren(head, worklogSlot, stepsSlot, thoughtDetails, bodyWrap);
  box._stageEl = stage;
  box._elapsedEl = elapsed;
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
  if (!box) return;
  box.classList.add('hidden');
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
  if (box._bodyMd && box._bodyMd.childNodes.length) box._bodyMd.replaceChildren();
  if (box._placeholderEl) box._placeholderEl.classList.add('hidden');
  if (box._cursorEl) box._cursorEl.classList.add('hidden');
  box._lastWorklogSig = '';
  box._lastStepsSig = '';
  box._lastThoughtText = '';
  box._lastReplyText = null;
  box._lastElapsedStart = '';
  box._lastConvId = null;
}

function renderLiveConversationTurn(draft) {
  const box = el('conversation-live-turn');
  if (!box) return;
  if (!draft) {
    resetLiveTurnDomSkeleton(box);
    return;
  }

  const state = liveTurnByConv.get(draft.id);
  const replying = isDraftReplying(draft);
  if (!state && !replying) {
    const wasVisible = !box.classList.contains('hidden');
    resetLiveTurnDomSkeleton(box);
    if (wasVisible && currentView === 'workspace' && active === draft.id) {
      renderChatAnchors(draft);
    }
    return;
  }

  const effective = state || ensureLiveTurnState(draft.id);
  const scroller = el('timeline-scroll');
  const wasNearBottom = Boolean(
    scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120),
  );

  ensureLiveTurnDomSkeleton(box);
  if (box._lastConvId !== draft.id) {
    box._lastWorklogSig = '';
    box._lastStepsSig = '';
    box._lastThoughtText = '';
    box._lastReplyText = null;
    box._lastElapsedStart = '';
    box._lastConvId = draft.id;
  }

  setNodeTextIfChanged(box._stageEl, effective.stageLabel || '正在思考…');
  const startedIso = new Date(effective.startedAt || Date.now()).toISOString();
  if (box._lastElapsedStart !== startedIso) {
    box._lastElapsedStart = startedIso;
    box._elapsedEl.dataset.elapsedStart = startedIso;
    box._elapsedEl.textContent = formatElapsed(startedIso, null);
  }

  const workLogEvents = Array.isArray(effective.workLogEvents) ? effective.workLogEvents : [];
  const hasWorkLog = workLogEvents.length > 0;
  if (hasWorkLog) {
    const lastEv = workLogEvents[workLogEvents.length - 1];
    const wlSig = `${workLogEvents.length}:${lastEv?.kind || ''}:${lastEv?.phase || ''}:${lastEv?.status || ''}:${lastEv?.toolName || ''}`;
    if (wlSig !== box._lastWorklogSig) {
      box._lastWorklogSig = wlSig;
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
    box._worklogSlot.classList.add('hidden');
    if (box._worklogSlot.childNodes.length) box._worklogSlot.replaceChildren();
  }

  if (!hasWorkLog && effective.steps.length > 0) {
    const stepsSig = effective.steps.map(s => `${s.id}:${s.status}:${s.label}`).join('|');
    if (stepsSig !== box._lastStepsSig) {
      box._lastStepsSig = stepsSig;
      box._stepsSlot.replaceChildren(...effective.steps.map(s => {
        const chip = document.createElement('span');
        chip.className = `live-step-chip ${s.status || ''}`.trim();
        const icon = s.status === 'done' ? '✓ ' : s.status === 'failed' ? '× ' : s.status === 'active' ? '⋯ ' : '';
        chip.textContent = `${icon}${s.label}`;
        return chip;
      }));
    }
    box._stepsSlot.classList.remove('hidden');
  } else if (box._lastStepsSig || !box._stepsSlot.classList.contains('hidden')) {
    box._lastStepsSig = '';
    box._stepsSlot.classList.add('hidden');
    if (box._stepsSlot.childNodes.length) box._stepsSlot.replaceChildren();
  }

  let thoughtChanged = false;
  if (effective.thought) {
    box._thoughtDetails.classList.remove('hidden');
    box._thoughtDetails.open = effective.thoughtOpen !== false;
    if (box._lastThoughtText !== effective.thought) {
      box._lastThoughtText = effective.thought;
      box._thoughtPre.textContent = effective.thought;
      thoughtChanged = true;
    }
  } else if (!box._thoughtDetails.classList.contains('hidden')) {
    box._lastThoughtText = '';
    box._thoughtDetails.classList.add('hidden');
    if (box._thoughtPre.textContent) box._thoughtPre.textContent = '';
  }

  if (effective.replyText) {
    box._bodyWrap.classList.remove('hidden');
    box._placeholderEl.classList.add('hidden');
    box._cursorEl.classList.remove('hidden');
    if (box._lastReplyText !== effective.replyText) {
      box._lastReplyText = effective.replyText;
      if (typeof window.renderSafeMarkdownInto === 'function') {
        window.renderSafeMarkdownInto(box._bodyMd, effective.replyText, { streaming: true });
      } else if (typeof window.renderSafeMarkdown === 'function') {
        box._bodyMd.replaceChildren(window.renderSafeMarkdown(effective.replyText));
      } else {
        box._bodyMd.textContent = effective.replyText;
      }
    }
  } else if (effective.action === 'create_plan' || effective.action === 'add_tasks') {
    box._bodyWrap.classList.remove('hidden');
    if (box._lastReplyText !== '') {
      box._lastReplyText = '';
      if (box._bodyMd.childNodes.length) box._bodyMd.replaceChildren();
    }
    box._placeholderEl.classList.remove('hidden');
    box._cursorEl.classList.remove('hidden');
  } else {
    box._bodyWrap.classList.add('hidden');
    if (box._lastReplyText !== '') {
      box._lastReplyText = '';
      if (box._bodyMd.childNodes.length) box._bodyMd.replaceChildren();
    }
  }

  box.classList.remove('hidden');

  if (thoughtChanged && box._thoughtPre) {
    box._thoughtPre.scrollTop = box._thoughtPre.scrollHeight;
  }
  if (wasNearBottom && scroller) {
    requestAnimationFrame(() => {
      if (currentView === 'workspace' && active === draft.id) {
        scroller.scrollTop = scroller.scrollHeight;
        scheduleChatAnchorActiveSync();
      }
    });
  }
  if (currentView === 'workspace' && draft && active === draft.id) {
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
    if (Array.isArray(record.messages)) draft.messages = record.messages;
    if (Array.isArray(record.plan)) draft.plan = record.plan;
    if (typeof record.isReplying === 'boolean') {
      draft.isReplying = record.isReplying;
      if (record.isReplying) {
        replyingConversations.add(draft.id);
        if (!replyingStartedAt.has(draft.id)) replyingStartedAt.set(draft.id, Date.now());
      } else {
        replyingConversations.delete(draft.id);
        replyingStartedAt.delete(draft.id);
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
}

async function refreshQueueState(conversationId) {
  if (!conversationId || typeof window.desktop.getQueueState !== 'function') return;
  try {
    const res = await window.desktop.getQueueState(conversationId);
    const targetDraft = drafts.find(d => d.id === conversationId);
    if (!targetDraft || !res) return;
    if (res.queue) targetDraft.queue = res.queue;
    if (Array.isArray(res.steers)) targetDraft.steers = mergeSteersById(targetDraft.steers, res.steers);
    if (res.execution) targetDraft.execution = res.execution;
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
      restoreWorkspaceScroll(draft.id);
      pendingScrollRestoreConvId = null;
    }
    renderApprovals(detail);
    renderInspectorRunDetails(detail);
    renderEventLog();
    flushPendingApprovalFocus();
    flushPendingDeliveryFocus();
    if (selectedTaskId && isExecExpanded(draft)) {
      requestAnimationFrame(() => {
        const detailEl = el('agent-detail');
        if (detailEl && !detailEl.closest('.hidden')) {
          detailEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      });
    }
    persistDrafts();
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

    if (activeUpdatedDetail && activeDraft) {
      activeRunDetail = activeUpdatedDetail;
      const replay = await window.desktop.replayEvents(activeUpdatedDetail.runId, eventCursor, 200).catch(() => null);
      if (replay?.events) {
        for (const evt of replay.events) ingestEvent(evt);
        if (replay.cursor > eventCursor) eventCursor = replay.cursor;
      }
      displayPlan(activeDraft, { skipAnimation: false });
      el('title').textContent = draftDisplayTitle(activeDraft);
      renderApprovals(activeUpdatedDetail);
      renderInspectorRunDetails(activeUpdatedDetail);
      renderEventLog();
    } else if (Array.isArray(historyRecords) && activeDraft) {
      displayPlan(activeDraft, { skipAnimation: false });
      el('title').textContent = draftDisplayTitle(activeDraft);
    }

    renderSidebarThreads();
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

window.desktop.onRuntimeEvent(evt => {
  if (!evt || typeof evt !== 'object') return;
  notifyPluginViewSubscribers(evt);
  if (
    evt.type === 'task.created'
    || evt.type === 'task.updated'
    || evt.type === 'approval.requested'
    || evt.type === 'approval.resolved'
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
    if (targetDraft && evt.payload) {
      targetDraft.execution = evt.payload;
      if (currentDraft()?.id === targetDraft.id) {
        displayPlan(targetDraft, { skipAnimation: true });
      }
    }
    if (currentView === 'canvas' && conversationCanvas) {
      conversationCanvas.refresh({ preserveViewport: true });
    }
    scheduleSidebarRender();
    return;
  }

  if (evt.type === 'conversation.stream' && evt.conversationId) {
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
      replyingConversations.add(evt.conversationId);
      if (!replyingStartedAt.has(evt.conversationId)) replyingStartedAt.set(evt.conversationId, Date.now());
      ensureLiveTurnState(evt.conversationId);
    } else {
      replyingConversations.delete(evt.conversationId);
      replyingStartedAt.delete(evt.conversationId);
      liveTurnByConv.delete(evt.conversationId);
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

  const activeDraft = currentDraft();
  const activeRunId = getDisplayedRunId(activeDraft);
  if (activeRunId && evt.runId === activeRunId) {
    ingestEvent(evt);
    renderEventLog();
  }

  if ((evt.type === 'tool.started' || evt.type === 'tool.finished') && evt.taskId) {
    const toolVal = evt.type === 'tool.started' ? (evt.payload?.toolName || null) : null;
    if (inspectedRunOverride?.runId === evt.runId && Array.isArray(inspectedRunOverride.tasks)) {
      const ovTask = inspectedRunOverride.tasks.find(t => t.taskId === evt.taskId);
      if (ovTask) ovTask.latestTool = toolVal;
    }
    const owner = drafts.find(d => (d.runId && d.runId === evt.runId) || (d.plan || []).some(t => t.taskId === evt.taskId));
    const task = owner?.plan?.find(t => t.taskId === evt.taskId);
    if (task) {
      task.latestTool = toolVal;
      if (owner?.id === activeDraft?.id) {
        renderExecSummaryAndAlerts(activeDraft, getDisplayedRunTasks(activeDraft), activeRunId);
      }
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

  if ([
    'task.updated',
    'task.created',
    'approval.requested',
    'approval.resolved',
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
});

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
    opt.textContent = '未配置模型…';
    modelSel.replaceChildren(opt);
    if (modelPill) modelPill.classList.remove('hidden');
    syncComposerModelPicker();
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
  try {
    const catalog = await window.desktop.modelCatalog({ refresh });
    if (seq !== composerCatalogSeq) return;
    renderComposerModelSelect(catalog);
  } catch {}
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
function displaySettings(settings, opts = {}) {
  lastModelSettings = settings;
  const provider = settings.provider || 'openai';
  const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
  const isAcp = provider === 'acp';
  const isReady = Boolean(settings.model) && (settings.hasKey || (provider === 'openai-compatible' && settings.isLoopback));

  // Composer bottom pill dot + Right panel summary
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

for (const b of document.querySelectorAll('.settings-nav-item')) {
  b.onclick = () => switchSettingsSection(b.dataset.section);
}

let toastTimer = null;
function showSettingsToast(text = '✓ 已保存') {
  el('settings-toast').textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el('settings-toast').textContent = ''; }, 1800);
}

function renderInspectorPolicySummary() {
  const kv = el('ins-policy-kv');
  if (!kv) return;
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

function renderSettingsPanel() {
  for (const btn of el('seg-theme').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.val === appSettings.theme);
  }
  for (const btn of el('seg-density').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.val === appSettings.density);
  }
  el('set-auto-expand').checked = Boolean(appSettings.autoExpandOutput);
  el('set-confirm-quit').checked = Boolean(appSettings.confirmOnQuit);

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
      duoConfig = {
        leadAgentId: preset.leadAgentId,
        builderAgentId: preset.builderAgentId,
        leadModel: preset.leadModel || '',
        builderModel: preset.builderModel || '',
        maxRounds: preset.maxRounds || 4,
        acceptanceCriteria: preset.acceptanceCriteria || '',
        presetId: preset.id,
      };
      saveDuoConfigLocal();
      executionMode = 'duo';
      localStorage.setItem('super-agent.executionMode', 'duo');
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

async function updateAppSettings(patch) {
  try {
    appSettings = await window.desktop.saveSettings(patch);
    applyAppearance(appSettings);
    renderSettingsPanel();
    displayDrafts();
    notifyPluginViewSubscribers({ type: 'host.context_changed', context: getCurrentPluginHostContext() });
    showSettingsToast('✓ 已保存');
    return appSettings;
  } catch {
    showSettingsToast('保存失败');
    return appSettings;
  }
}

for (const btn of el('seg-theme').querySelectorAll('button')) {
  btn.onclick = () => void updateAppSettings({ theme: btn.dataset.val });
}
for (const btn of el('seg-density').querySelectorAll('button')) {
  btn.onclick = () => void updateAppSettings({ density: btn.dataset.val });
}
el('set-auto-expand').onchange = e => void updateAppSettings({ autoExpandOutput: e.target.checked });
el('set-confirm-quit').onchange = e => void updateAppSettings({ confirmOnQuit: e.target.checked });
el('set-plan-timeout').onchange = e => void updateAppSettings({ planningTimeoutSec: Number(e.target.value) });
el('set-max-concurrency').onchange = e => void updateAppSettings({ maxConcurrency: Number(e.target.value) });
el('set-max-depth').onchange = e => void updateAppSettings({ maxDelegationDepth: Number(e.target.value) });
el('set-max-retries').onchange = e => void updateAppSettings({ maxRetriesPerTask: Number(e.target.value) });
el('set-max-repairs').onchange = e => void updateAppSettings({ maxRepairRounds: Number(e.target.value) });
el('set-max-tasks').onchange = e => void updateAppSettings({ maxTasksPerRun: Number(e.target.value) });
el('set-task-timeout').onchange = e => void updateAppSettings({ taskTimeoutSec: Number(e.target.value) });
el('set-auto-dispatch').onchange = e => void updateAppSettings({ autoDispatchReady: e.target.checked });
el('set-duo-lead')?.addEventListener('change', e => void updateAppSettings({ duoDefaultLeadAgentId: e.target.value, duoDefaultLeadModel: '' }));
el('set-duo-builder')?.addEventListener('change', e => void updateAppSettings({ duoDefaultBuilderAgentId: e.target.value, duoDefaultBuilderModel: '' }));
el('set-duo-new-lead')?.addEventListener('change', e => {
  ensureDuoSettingsModelPickers();
  const profile = agents.find(a => a.id === e.target.value) || null;
  syncModelTomSelect(setDuoNewLeadModelPicker, el('set-duo-new-lead-model'), profile, '');
});
el('set-duo-new-builder')?.addEventListener('change', e => {
  ensureDuoSettingsModelPickers();
  const profile = agents.find(a => a.id === e.target.value) || null;
  syncModelTomSelect(setDuoNewBuilderModelPicker, el('set-duo-new-builder-model'), profile, '');
});
el('set-duo-max-rounds')?.addEventListener('change', e => void updateAppSettings({ duoDefaultMaxRounds: Number(e.target.value) }));
el('set-duo-add-preset-btn')?.addEventListener('click', async () => {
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
    nextPresets = [...existing, { id: `preset-${crypto.randomUUID().slice(0, 8)}`, name, leadAgentId, builderAgentId, leadModel, builderModel, maxRounds, acceptanceCriteria: '' }];
  }
  if (el('set-duo-new-name')) el('set-duo-new-name').value = '';
  syncModelTomSelect(setDuoNewLeadModelPicker, el('set-duo-new-lead-model'), agents.find(a => a.id === leadAgentId) || null, '');
  syncModelTomSelect(setDuoNewBuilderModelPicker, el('set-duo-new-builder-model'), agents.find(a => a.id === builderAgentId) || null, '');
  await updateAppSettings({ duoPresets: nextPresets });
  await refreshDuoPresets();
});
el('set-default-mode').onchange = e => void updateAppSettings({ defaultTaskMode: e.target.value });
if (el('set-default-runtime-mode')) {
  el('set-default-runtime-mode').onchange = e => void updateAppSettings({ defaultRuntimeMode: e.target.value });
}
if (el('set-default-interaction-mode')) {
  el('set-default-interaction-mode').onchange = e => void updateAppSettings({ defaultInteractionMode: e.target.value });
}
if (el('set-autopilot-mode')) {
  el('set-autopilot-mode').onchange = e => void updateAppSettings({ autopilotMode: e.target.checked });
}
if (el('set-auto-accept-delivery')) {
  el('set-auto-accept-delivery').onchange = e => void updateAppSettings({ autoAcceptDelivery: e.target.checked });
}
el('set-wt-mode').onchange = e => void updateAppSettings({ worktreeRootMode: e.target.value });
el('set-pick-wt').onclick = async () => {
  try {
    appSettings = await window.desktop.pickWorktreeDir();
    renderSettingsPanel();
    showSettingsToast('✓ 目录已更新');
  } catch {}
};
el('set-protect-dirty').onchange = e => void updateAppSettings({ protectDirtyWorktree: e.target.checked });
el('set-require-merge-approval').onchange = e => void updateAppSettings({ requireMergeApproval: e.target.checked });
el('set-preserve-failed').onchange = e => void updateAppSettings({ preserveFailedWorktree: e.target.checked });
el('set-approval-ttl').onchange = e => void updateAppSettings({ approvalTtlMin: Number(e.target.value) });
el('set-cancel-grace').onchange = e => void updateAppSettings({ cancelGraceSec: Number(e.target.value) });
if (el('set-acp-max-concurrency')) {
  el('set-acp-max-concurrency').onchange = e => void updateAppSettings({ acpMaxConcurrencyPerAgent: Number(e.target.value) });
}
if (el('set-acp-min-interval')) {
  el('set-acp-min-interval').onchange = e => void updateAppSettings({ acpMinIntervalSec: Number(e.target.value) });
}
if (el('set-acp-max-rph')) {
  el('set-acp-max-rph').onchange = e => void updateAppSettings({ acpMaxRequestsPerHour: Number(e.target.value) });
}
if (el('set-acp-cooldown-min')) {
  el('set-acp-cooldown-min').onchange = e => void updateAppSettings({ acpCooldownOnRateLimitMin: Number(e.target.value) });
}

el('settings-reset').onclick = async () => {
  try {
    appSettings = await window.desktop.resetSettings();
    applyAppearance(appSettings);
    renderSettingsPanel();
    displayDrafts();
    showSettingsToast('✓ 已恢复默认');
  } catch {}
};

// Settings → Models & Provider Cards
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

let modelFetchSeq = 0;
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
    const res = await window.desktop.listModels({ provider, baseUrl, refresh });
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

el('sm-refresh-models').onclick = () => void loadProviderModels({ autoSelect: true, refresh: true });
el('sm-base-url').onchange = () => {
  if (el('sm-base-url').value.trim()) void loadProviderModels({ autoSelect: false });
};
el('sm-model-select').onchange = () => {
  const chosen = el('sm-model-select').value;
  if (!chosen) return;
  el('sm-model').value = chosen;
  void saveFromSettingsModels(false);
};

function syncSettingsModelForm(settings, statusText) {
  const provider = settings.provider || 'openai';
  const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
  const statuses = settings.providerStatuses || {};

  // Populate compact vendor dropdown grouped by ready vs add-other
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

el('sm-provider').onchange = () => {
  const id = el('sm-provider').value;
  el('sm-model').value = id === lastModelSettings?.provider ? (lastModelSettings?.model || '') : '';
  syncSettingsModelFields(id, false);
  void loadProviderModels({ autoSelect: true });
};

async function saveFromSettingsModels(replaceKey) {
  if (!replaceKey && !el('settings-model-form').reportValidity()) return;
  if (replaceKey && el('sm-base-url').required && !el('sm-base-url').reportValidity()) return;
  el('sm-save').disabled = el('sm-enter-key').disabled = el('sm-test').disabled = true;
  try {
    const provider = el('sm-provider').value;
    const hint = PROVIDER_HINTS[provider] || PROVIDER_HINTS.openai;
    const saved = await window.desktop.saveModel({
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

el('settings-model-form').onsubmit = e => { e.preventDefault(); void saveFromSettingsModels(false); };
el('sm-enter-key').onclick = () => void saveFromSettingsModels(true);
el('sm-clear-key').onclick = async () => {
  try {
    const saved = await window.desktop.clearModelKey(el('sm-provider').value);
    displaySettings(saved);
    showSettingsToast('✓ 密钥已清除');
  } catch {
    el('sm-status').textContent = '清除失败';
  }
};
el('sm-test').onclick = async () => {
  el('sm-test').disabled = true;
  el('sm-status').textContent = '正在测试模型端点连通性…';
  try {
    if (el('settings-model-form').reportValidity()) {
      await saveFromSettingsModels(false);
    }
    const res = await window.desktop.testModel();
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

async function loadRuntimeMeta() {
  const wrap = el('settings-runtime-meta');
  if (!wrap) return;
  try {
    const meta = await window.desktop.runtimeMeta();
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
  if (typeof window.desktop.getComplianceStatus !== 'function') return;
  try {
    const snapshot = await window.desktop.getComplianceStatus();
    renderComplianceStatus(snapshot);
  } catch {}
}

if (el('refresh-compliance')) {
  el('refresh-compliance').onclick = () => void loadComplianceStatus();
}
if (el('reset-compliance-circuit')) {
  el('reset-compliance-circuit').onclick = async () => {
    if (typeof window.desktop.resetComplianceCircuit !== 'function') return;
    try {
      const snapshot = await window.desktop.resetComplianceCircuit(null);
      renderComplianceStatus(snapshot);
      showSettingsToast('✓ 已解除熔断状态');
    } catch {
      showSettingsToast('解除熔断失败');
    }
  };
}

async function loadDiagnosticLogs() {
  const viewer = el('logs-viewer');
  if (!viewer) return;
  try {
    const entries = await window.desktop.readLogs(80);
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
el('refresh-logs').onclick = () => void loadDiagnosticLogs();

const ACP_PRESETS = {
  codex: { id: 'codex-custom', name: 'Codex ACP (Custom)', vendor: 'OpenAI', cmd: 'codex-acp', args: '', mode: 'read-only' },
  claude: { id: 'claude-custom', name: 'Claude Code ACP', vendor: 'Anthropic', cmd: 'claude-code-acp', args: '', mode: 'read-only' },
  antigravity: { id: 'antigravity-custom', name: 'Antigravity ACP', vendor: 'Google', cmd: 'agy', args: 'acp', mode: 'read-only' },
  opencode: { id: 'opencode-custom', name: 'OpenCode ACP', vendor: 'OpenCode', cmd: 'opencode', args: 'acp', mode: 'read-only' },
};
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

function syncBuiltInAcpSelect() {
  const sel = el('builtin-acp-select');
  if (!sel) return;
  const countsByDriver = new Map();
  for (const a of agents) {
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

const agentAuthFlows = new Map();
const agentAuthDraftCodes = new Map();
const cliCommandHintByAgent = new Map();
let agyCliInstallState = null;
let agyCliAvailability = null;

async function refreshAgyCliStatus() {
  if (typeof window.desktop.getProviderCliStatus !== 'function') return;
  try {
    agyCliAvailability = await window.desktop.getProviderCliStatus();
    if (agyCliAvailability?.phase && agyCliAvailability.phase !== 'idle') {
      agyCliInstallState = agyCliAvailability;
    }
  } catch {
    agyCliAvailability = null;
  }
  renderAgyCliBanner();
  renderSettingsAgents();
}

async function triggerInstallAgyCli() {
  if (typeof window.desktop.installProviderCli !== 'function') return;
  agyCliInstallState = {
    phase: 'fetching_manifest',
    percent: 0,
    message: '正在启动 agy CLI 一键安装…',
  };
  renderAgyCliBanner();
  renderSettingsAgents();
  if (el('settings-agent-probe')) {
    el('settings-agent-probe').textContent = '正在准备下载 Google 官方 agy CLI…';
  }
  try {
    const res = await window.desktop.installProviderCli('antigravity');
    agyCliInstallState = res;
    if (res?.phase === 'installed') {
      showSettingsToast(`✓ agy CLI v${res.installedVersion || ''} 安装完成`);
      await refreshAgyCliStatus();
      await scan();
    } else if (res?.phase === 'failed') {
      el('settings-agent-probe').textContent = res.message || '安装失败';
    }
  } catch (err) {
    agyCliInstallState = {
      phase: 'failed',
      message: `安装失败：${err?.message || '未知错误'}`,
      error: err?.message || '未知错误',
    };
    if (el('settings-agent-probe')) {
      el('settings-agent-probe').textContent = agyCliInstallState.message;
    }
  } finally {
    renderAgyCliBanner();
    renderSettingsAgents();
  }
}

function renderAgyCliBanner() {
  const banner = el('agy-cli-banner');
  if (!banner) return;
  const st = agyCliInstallState;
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
    if (typeof window.desktop.cancelProviderCliInstall === 'function') {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn-secondary small';
      cancelBtn.textContent = '取消安装';
      cancelBtn.onclick = async () => {
        cancelBtn.disabled = true;
        try { await window.desktop.cancelProviderCliInstall(); } catch {}
      };
      actions.append(cancelBtn);
    }
  } else if (typeof window.desktop.installProviderCli === 'function') {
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

    if (typeof window.desktop.openExternalAuthUrl === 'function') {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn-secondary small';
      openBtn.textContent = '打开 Google 登录页';
      openBtn.onclick = async () => {
        try {
          await window.desktop.openExternalAuthUrl(flow.authorizationUrl);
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
        await navigator.clipboard.writeText(flow.authorizationUrl);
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
        const nextFlow = await window.desktop.submitAgentLoginCode(agent.id, code);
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
      try { await window.desktop.cancelAgentLogin(agent.id); } catch {}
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
      try { await window.desktop.cancelAgentLogin(agent.id); } catch {}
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

async function beginInAppAgentLogin(agent) {
  if (typeof window.desktop.startAgentLogin !== 'function') return;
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
    const flow = await window.desktop.startAgentLogin(agent.id);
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

    if (!agent.binary && agent.driverKind === 'antigravity-acp' && typeof window.desktop.installProviderCli === 'function') {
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
          await window.desktop.setProviderEnabled(agent.id, toggleInput.checked);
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
            const res = await window.desktop.loginAgent(agent.id);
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
          const res = await window.desktop.probe(agent.id);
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

    if (isIsolated && agent.authStatus === 'signed_in' && typeof window.desktop.logoutAgent === 'function') {
      const logoutBtn = document.createElement('button');
      logoutBtn.type = 'button';
      logoutBtn.className = 'btn-secondary small';
      logoutBtn.textContent = '退出登录';
      logoutBtn.title = '仅清除当前独立实例的登录凭据，不影响其他账号';
      logoutBtn.onclick = async () => {
        logoutBtn.disabled = true;
        try {
          await window.desktop.logoutAgent(agent.id);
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
    {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn-danger-ghost small';
      delBtn.textContent = '移除';
      delBtn.onclick = async () => {
        delBtn.disabled = true;
        try {
          await window.desktop.deleteCustomAgent(agent.id);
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
    }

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
            await window.desktop.probe(agent.id);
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
          await window.desktop.setProviderModel(agent.id, val);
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
            await window.desktop.setProviderModel(agent.id, modelSel.value);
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
          await navigator.clipboard.writeText(cliCmd);
          copyCmdBtn.textContent = '✓ 已复制';
        } catch {}
      };
      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = 'btn-primary small';
      doneBtn.textContent = '刷新登录状态';
      doneBtn.onclick = async () => {
        await scan();
      };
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
      const added = typeof window.desktop.addDriverAgent === 'function'
        ? await window.desktop.addDriverAgent({ driverId, name, profileIsolation })
        : await window.desktop.addBuiltInAgent(driverId);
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

el('set-toggle-custom-acp').onclick = () => {
  el('custom-acp-box').classList.toggle('hidden');
  el('ca-status').textContent = '';
};
el('ca-cancel').onclick = () => el('custom-acp-box').classList.add('hidden');
el('custom-acp-form').onsubmit = async e => {
  e.preventDefault();
  el('ca-save').disabled = true;
  el('ca-status').textContent = '正在校验并注册…';
  try {
    const rawArgs = el('ca-args').value.trim();
    const args = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [];
    const saved = await window.desktop.saveCustomAgent({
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

el('set-rescan-agents').onclick = scan;
el('set-goto-roles').onclick = () => switchView('roles');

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

function renderSettingsPlugins() {
  const list = el('settings-plugins-list');
  const summary = el('settings-plugins-summary');
  if (!list) return;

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
        const res = await window.desktop.setPluginEnabled(plugin.id, toggleInput.checked, plugin.sourcePath);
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

el('set-rescan-plugins')?.addEventListener('click', async () => {
  const statusNote = el('settings-plugin-status');
  if (statusNote) statusNote.textContent = '正在扫描本地插件目录…';
  await refreshPlugins({ rescan: true });
  renderSettingsPlugins();
  if (statusNote) {
    statusNote.textContent = `✓ 已完成扫描，共 ${installedPlugins.length} 个插件`;
  }
});

// ===== Native macOS Menu Bridge =====
if (typeof window.desktop.onMenuCommand === 'function') {
  window.desktop.onMenuCommand(cmd => {
    if (cmd === 'open-settings') switchView(currentView === 'settings' ? 'workspace' : 'settings');
    else if (cmd === 'new-thread') newDraft();
    else if (cmd === 'pick-project') void openProjectModal('local');
    else if (cmd === 'toggle-sidebar') showSidebar(document.body.classList.contains('sidebar-collapsed'));
    else if (cmd === 'toggle-inspector' && currentView !== 'settings') showInspector(el('inspector').hidden);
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
  const cur = currentDraft();
  if (cur?.id) void refreshQueueState(cur.id);
  notifyPluginViewSubscribers({ type: 'host.context_changed', context: getCurrentPluginHostContext() });
  scheduleTaskBoardSidebarBadgeSync();
}).catch(() => {});
