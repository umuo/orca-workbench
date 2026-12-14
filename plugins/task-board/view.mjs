import {
  ATTENTION_CATEGORIES,
  BOARD_COLUMNS,
  KIND_FILTER_OPTIONS,
  applyLiveControlEventToSnapshot,
  applyLiveToolEventToSnapshot,
  buildBoardViewModel,
  deriveQuotaWaitCopy,
  formatActorText,
  formatDurationMs,
  formatRelativeTime,
  parseSqliteUtc,
} from './board-model.mjs';
import {
  buildCollaborationTimeline,
  buildDrawerBriefSummary,
  deriveMergeFact,
  eventMatchesDrawerScope,
  filterAndDedupEvents,
  formatEventClock,
  getSameRunDelivery,
  redactPublicText,
  resolveSameRunPendingApproval,
  resolveSameRunPendingDelivery,
} from './drawer-activity.mjs';

const DRAWER_EVENT_PAGE_LIMIT = 200;
const DRAWER_INITIAL_MAX_PAGES = 4;
const DRAWER_LOAD_MORE_MAX_PAGES = 2;
const DRAWER_NEAR_BOTTOM_PX = 28;

const PREFS_STORAGE_KEY = 'orca.task-board.prefs.v1';
const DONE_FOLD_LIMIT = 15;
const STALE_RUNNING_MS = 5 * 60 * 1000;

function setTextIfChanged(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

function setClassIfChanged(node, cls) {
  if (node && node.className !== cls) node.className = cls;
}

function reconcileChildren(container, desiredNodes) {
  const desiredSet = new Set(desiredNodes);
  for (const child of [...container.children]) {
    if (!desiredSet.has(child)) child.remove();
  }
  let cursor = container.firstElementChild;
  for (const node of desiredNodes) {
    if (node !== cursor) {
      container.insertBefore(node, cursor);
    } else {
      cursor = cursor.nextElementSibling;
    }
  }
}

/** Create crisp 16x16 inline stroke SVG icon (strictly no innerHTML). */
function createSvgIcon(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const add = (tag, attrs) => {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  };

  switch (kind) {
    case 'board':
      add('rect', { x: '1.8', y: '2.5', width: '12.4', height: '11', rx: '2' });
      add('path', { d: 'M5.9 2.5v11M10.1 2.5v11M3.2 5.4h1.4M7.3 5.4h1.4M11.4 5.4h1.4' });
      break;
    case 'swimlane':
      add('rect', { x: '2', y: '2.5', width: '12', height: '11', rx: '2' });
      add('path', { d: 'M2 8h12M6.8 2.5v11' });
      break;
    case 'list':
      add('path', { d: 'M3 4.2h10M3 8h10M3 11.8h10' });
      break;
    case 'plus':
      add('path', { d: 'M8 3.2v9.6M3.2 8h9.6' });
      break;
    case 'refresh':
      add('path', { d: 'M13.3 8a5.3 5.3 0 1 1-1.4-3.6M13.5 2.7v2.6h-2.6' });
      break;
    case 'back':
      add('path', { d: 'M9.8 3.5 5.2 8l4.6 4.5' });
      break;
    case 'search':
      add('circle', { cx: '7.1', cy: '7.1', r: '4.3' });
      add('path', { d: 'm10.4 10.4 3 3' });
      break;
    case 'close':
      add('path', { d: 'm4 4 8 8M12 4l-8 8' });
      break;
    case 'clock':
      add('circle', { cx: '8', cy: '8', r: '5.5' });
      add('path', { d: 'M8 5v3.2l2.1 1.4' });
      break;
    case 'branch':
      add('circle', { cx: '4.8', cy: '4', r: '1.3' });
      add('circle', { cx: '4.8', cy: '12', r: '1.3' });
      add('circle', { cx: '11.4', cy: '6.2', r: '1.3' });
      add('path', { d: 'M4.8 5.3v5.4M6.1 10.2c2.2 0 3.4-.9 4.5-2.8' });
      break;
    case 'detail':
      add('rect', { x: '2.2', y: '2.5', width: '11.6', height: '11', rx: '2' });
      add('path', { d: 'M9.5 2.5v11M4.3 6h3M4.3 9h2.2' });
      break;
    case 'play':
      add('path', { d: 'M5 3.6 12 8l-7 4.4z' });
      break;
    case 'stop':
      add('rect', { x: '4.2', y: '4.2', width: '7.6', height: '7.6', rx: '1.2' });
      break;
    case 'retry':
      add('path', { d: 'M3.2 8a4.8 4.8 0 1 1 1.4 3.4M2.7 13v-2.7h2.7' });
      break;
    case 'pause':
      add('path', { d: 'M5.6 4v8M10.4 4v8' });
      break;
    case 'bolt':
      add('path', { d: 'M9.2 1.8 4 8.8h3.7L6.8 14.2 12 7.2H8.3l.9-5.4Z' });
      break;
    case 'chat':
      add('path', { d: 'M2.5 4a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 13.5 4v5.5A1.5 1.5 0 0 1 12 11H6.4L3.5 13.5V11A1.5 1.5 0 0 1 2.5 9.5z' });
      break;
    default:
      add('circle', { cx: '8', cy: '8', r: '4.5' });
      break;
  }
  return svg;
}

function makeButton({ cls = '', text = '', icon = null, title = '', action = '', dataset = {} } = {}) {
  const btn = document.createElement('button');
  btn.type = 'button';
  if (cls) btn.className = cls;
  if (title) btn.title = title;
  if (action) btn.dataset.action = action;
  for (const [k, v] of Object.entries(dataset)) {
    if (v !== undefined && v !== null) btn.dataset[k] = String(v);
  }
  if (icon) btn.append(createSvgIcon(icon));
  if (text) {
    const sp = document.createElement('span');
    sp.textContent = text;
    btn.append(sp);
  }
  return btn;
}

function loadSavedPrefs() {
  try {
    const raw = JSON.parse(window.localStorage?.getItem(PREFS_STORAGE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return {};
    return {
      scope: ['all', 'project', 'conversation'].includes(raw.scope) ? raw.scope : null,
      viewMode: ['board', 'swimlane', 'list'].includes(raw.viewMode) ? raw.viewMode : null,
      hideDone: typeof raw.hideDone === 'boolean' ? raw.hideDone : null,
      showLiveChats: typeof raw.showLiveChats === 'boolean' ? raw.showLiveChats : null,
    };
  } catch {
    return {};
  }
}

function savePrefs(prefs) {
  try {
    window.localStorage?.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {}
}

function computeCardTimeBadge(cardModel, nowMs) {
  if (cardModel.column === 'running') {
    if (cardModel.isTickingRunning === false) {
      if (cardModel.quotaWait) {
        const qCopy = deriveQuotaWaitCopy(cardModel.quotaWait, nowMs);
        return {
          text: qCopy?.timeBadgeText || '等待额度',
          tone: 'waiting',
          pulse: false,
          title: cardModel.actionText || qCopy?.actionText || '等待 Codex 额度恢复',
        };
      }
      const waitLabel = cardModel.isAnsweredWaitingSlot
        ? '等执行槽位'
        : (cardModel.pauseState === 'resume_waiting_slot' ? '排队继续' : '等待空位');
      return {
        text: waitLabel,
        tone: 'waiting',
        pulse: false,
        title: cardModel.actionText || waitLabel,
      };
    }
    const start = cardModel.startedAtMs ?? cardModel.createdAtMs ?? nowMs;
    const elapsed = Math.max(0, nowMs - start);
    const dur = formatDurationMs(elapsed) || '00:00';
    const lastUpd = cardModel.updatedAtMs ?? start;
    const stale = (nowMs - lastUpd) >= STALE_RUNNING_MS;
    const isPauseReq = cardModel.pauseState === 'pause_requested';
    return {
      text: stale ? `${dur} · 长时间未更新` : dur,
      tone: stale ? 'stale' : 'running',
      pulse: true,
      title: stale
        ? '任务超过 5 分钟无工具或状态更新，可点「详情」排查或停止'
        : (isPauseReq ? `已运行 ${dur}，已请求在安全点暂停` : `已运行 ${dur}`),
    };
  }
  if (cardModel.column === 'attention') {
    const since = cardModel.waitingSinceMs ?? cardModel.updatedAtMs ?? cardModel.createdAtMs;
    const rel = since ? formatRelativeTime(since, nowMs) : '';
    const dur = since && (nowMs - since) >= 60000 ? formatDurationMs(nowMs - since) : '';
    return {
      text: dur ? `已等 ${dur}` : (rel ? `触发于 ${rel}` : ''),
      tone: cardModel.isFailure ? 'danger' : 'attention',
      pulse: false,
      title: since ? new Date(since).toLocaleString() : '',
    };
  }
  if (cardModel.column === 'done') {
    const end = cardModel.endedAtMs ?? cardModel.updatedAtMs ?? cardModel.createdAtMs;
    const start = cardModel.startedAtMs ?? cardModel.createdAtMs;
    const rel = end ? formatRelativeTime(end, nowMs) : '';
    const dur = (start && end && end > start) ? formatDurationMs(end - start) : '';
    const text = dur && rel ? `耗时 ${dur} · ${rel}` : (rel || dur);
    return {
      text,
      tone: 'done',
      pulse: false,
      title: end ? new Date(end).toLocaleString() : '',
    };
  }
  const created = cardModel.createdAtMs ?? cardModel.updatedAtMs;
  const rel = created ? formatRelativeTime(created, nowMs) : '';
  return {
    text: rel ? `创建于 ${rel}` : '',
    tone: 'todo',
    pulse: false,
    title: created ? new Date(created).toLocaleString() : '',
  };
}

function cleanIpcErr(err, fallback = '操作失败') {
  const raw = String(err?.message || err || '').replace(/^Error invoking remote method '[^']+':\s*/i, '').trim();
  return raw || fallback;
}

export async function mount(container, hostApi) {
  const saved = loadSavedPrefs();
  let scope = saved.scope || 'project'; // 'all' | 'project' | 'conversation'
  let viewMode = saved.viewMode || 'board'; // 'board' | 'swimlane' | 'list'
  let hideDone = Boolean(saved.hideDone);
  let showLiveChats = Boolean(saved.showLiveChats);
  let showAllDone = false;
  let columnFilter = 'all'; // 'all' | 'todo' | 'running' | 'attention' | 'done'
  let attentionFilter = 'all'; // 'all' | 'question' | 'approval' | 'failed' | 'paused' | 'acceptance'
  let query = '';
  let agentFilter = 'all';
  let kindFilter = 'all';

  let lastSnapshot = null;
  let lastViewModel = null;
  let activeConversations = [];
  let hostContext = hostApi.getContext ? hostApi.getContext() : {};
  let autopilotEnabled = Boolean(hostContext?.autopilotMode);
  let reviewCursorCardKey = null;
  let reviewReturnCardKey = null;
  let drawerOpenedFromReview = false;
  let reviewContextSig = '';
  let refreshTimer = null;
  let searchTimer = null;
  let tickTimer = null;
  let toastTimer = null;
  let liveRenderRaf = null;
  let toolPatchRaf = null;
  let refreshInFlight = false;
  let inFlightContextKey = '';
  let pendingRefresh = false;
  let refreshSeq = 0;
  let destroyed = false;

  // Drawer & modal state
  let openDetailCardKey = null;
  let openDetailRunId = null;
  let openDetailTaskId = null;
  let openDetailWorkId = null;
  let openDetailIsWorkCard = false;
  let openDetailRoundNo = 1;
  let openDetailRetryCount = 0;
  let drawerTab = 'overview'; // 'overview' | 'logs' | 'evidence'
  let drawerSeq = 0;
  let drawerDetailData = {
    cardKey: null,
    runId: null,
    taskId: null,
    run: null,
    task: null,
    events: [],
    handoffs: [],
    cursor: 0,
    hasMore: false,
    loadingMore: false,
    pagesLoaded: 0,
    loading: false,
    error: '',
    eventsError: '',
    hasUnloadedLive: false,
  };
  let drawerActionBusy = false;
  let drawerActionMsg = '';
  let drawerActionIsError = false;
  let drawerReworkOpen = false;
  let drawerMergeConfirmTarget = null;
  let drawerReturnFocusEl = null;
  let drawerFollowBottom = true;
  let drawerUnreadCount = 0;
  let lastRenderedDrawerCardKey = null;
  let lastRenderedDrawerTab = null;
  let drawerSilentRefreshTimer = null;
  let drawerLiveRenderTimer = null;
  const drawerReworkDrafts = new Map();
  const drawerGuidanceDrafts = new Map();
  const drawerExpandedKeys = new Set();
  let modalOpen = false;
  let modalAgents = [];
  let modalRoles = [];
  let modalBusy = false;

  const cardNodesByKey = new Map();
  const listRowNodesByKey = new Map();
  const attentionPillNodes = new Map();
  const pendingToolPatchIds = new Set();
  const expandedWorkIds = new Set();
  const columnNodes = new Map();
  const swimlaneNodesByConvId = new Map();
  const actionBusyCards = new Set();

  function persistUserPrefs() {
    savePrefs({ scope, viewMode, hideDone, showLiveChats });
  }

  // ===== Static Chrome (ZERO innerHTML) =====
  const root = document.createElement('div');
  root.className = 'tb-root';
  root.dataset.boardPlugin = hostApi.pluginId || 'task-board';

  // Toast bar
  const toastEl = document.createElement('div');
  toastEl.className = 'tb-toast hidden';
  toastEl.setAttribute('role', 'status');

  // Header
  const header = document.createElement('header');
  header.className = 'tb-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'tb-title-wrap';
  const titleRow = document.createElement('div');
  titleRow.className = 'tb-title-row';
  const heading = document.createElement('h2');
  heading.className = 'tb-heading';
  heading.textContent = '任务看板';
  const liveTag = document.createElement('span');
  liveTag.className = 'tb-live-pill';
  const liveDot = document.createElement('span');
  liveDot.className = 'tb-live-dot';
  const liveTxt = document.createElement('span');
  liveTxt.textContent = '实时同步';
  liveTag.append(liveDot, liveTxt);
  const todayBadge = document.createElement('span');
  todayBadge.className = 'tb-today-stat hidden';
  titleRow.append(heading, liveTag, todayBadge);

  const subline = document.createElement('div');
  subline.className = 'tb-subline';
  titleWrap.append(titleRow, subline);

  const controls = document.createElement('div');
  controls.className = 'tb-controls';

  const scopeGroup = document.createElement('div');
  scopeGroup.className = 'tb-segmented';
  scopeGroup.setAttribute('role', 'group');
  scopeGroup.setAttribute('aria-label', '看板范围');

  const btnScopeAll = makeButton({ cls: 'tb-seg-btn', text: '全部项目', dataset: { scope: 'all' } });
  const btnScopeProject = makeButton({ cls: 'tb-seg-btn', text: '当前项目', dataset: { scope: 'project' } });
  const btnScopeConv = makeButton({ cls: 'tb-seg-btn', text: '当前会话', dataset: { scope: 'conversation' } });
  scopeGroup.append(btnScopeAll, btnScopeProject, btnScopeConv);

  const viewGroup = document.createElement('div');
  viewGroup.className = 'tb-segmented';
  viewGroup.setAttribute('role', 'group');
  viewGroup.setAttribute('aria-label', '视图模式');

  const btnViewBoard = makeButton({ cls: 'tb-seg-btn', text: '看板', icon: 'board', dataset: { viewMode: 'board' } });
  const btnSwimlane = makeButton({
    cls: 'tb-seg-btn tb-toggle-btn',
    text: '泳道',
    icon: 'swimlane',
    action: 'toggle-swimlane',
    dataset: { viewMode: 'swimlane' },
  });
  btnSwimlane.setAttribute('aria-pressed', 'false');
  const btnViewList = makeButton({ cls: 'tb-seg-btn', text: '列表', icon: 'list', dataset: { viewMode: 'list' } });
  viewGroup.append(btnViewBoard, btnSwimlane, btnViewList);

  const btnAutopilot = makeButton({
    cls: 'tb-ghost-btn tb-autopilot-btn',
    text: '无人值守',
    icon: 'bolt',
    action: 'toggle-autopilot',
    title: '无人值守（免审批托管）：自动放行工具权限、本地合并无冲突分支并自动验收交付',
  });
  btnAutopilot.setAttribute('aria-pressed', autopilotEnabled ? 'true' : 'false');

  const btnTemplates = makeButton({
    cls: 'tb-ghost-btn',
    text: '模板 / 批量',
    icon: 'list',
    action: 'open-templates',
    title: '打开可复用任务模板与批量派发队列',
  });
  const btnNewTask = makeButton({
    cls: 'tb-primary-btn',
    text: '新建委派',
    icon: 'plus',
    action: 'new-delegation',
    title: '发起新的委派任务',
  });
  const btnRefresh = makeButton({
    cls: 'tb-ghost-btn tb-icon-btn',
    icon: 'refresh',
    text: '刷新',
    action: 'refresh',
    title: '立即刷新任务快照',
  });
  const btnBack = makeButton({
    cls: 'tb-ghost-btn',
    icon: 'back',
    text: '返回对话',
    action: 'back',
  });

  controls.append(scopeGroup, viewGroup, btnAutopilot, btnTemplates, btnNewTask, btnRefresh, btnBack);
  header.append(titleWrap, controls);

  // KPI + Filter Toolbar
  const toolbar = document.createElement('div');
  toolbar.className = 'tb-toolbar';

  const kpiRow = document.createElement('div');
  kpiRow.className = 'tb-kpi-row';
  kpiRow.setAttribute('role', 'group');
  kpiRow.setAttribute('aria-label', '状态筛选指标');

  const kpiButtons = new Map();
  for (const item of [
    { id: 'running', label: '执行中' },
    { id: 'attention', label: '等我处理' },
    { id: 'todo', label: '待办' },
    { id: 'done', label: '已完成' },
  ]) {
    const kBtn = document.createElement('button');
    kBtn.type = 'button';
    kBtn.className = `tb-kpi-pill col-${item.id}`;
    kBtn.dataset.kpi = item.id;
    const kLbl = document.createElement('span');
    kLbl.className = 'tb-kpi-lbl';
    kLbl.textContent = item.label;
    const kNum = document.createElement('span');
    kNum.className = 'tb-kpi-num';
    kNum.textContent = '0';
    kBtn.append(kLbl, kNum);
    kBtn._numEl = kNum;
    kBtn.onclick = () => {
      columnFilter = columnFilter === item.id ? 'all' : item.id;
      if (columnFilter !== 'all' && columnFilter !== 'attention') {
        attentionFilter = 'all';
      }
      renderBoard();
    };
    kpiRow.append(kBtn);
    kpiButtons.set(item.id, kBtn);
  }

  const filterRow = document.createElement('div');
  filterRow.className = 'tb-filter-row';

  const searchWrap = document.createElement('label');
  searchWrap.className = 'tb-search-wrap';
  const searchIco = createSvgIcon('search');
  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'tb-search-input';
  searchInput.dataset.role = 'search';
  searchInput.placeholder = '搜索目标、会话、分支、执行者… ( / )';
  searchInput.setAttribute('aria-label', '搜索看板任务');
  const searchClearBtn = makeButton({
    cls: 'tb-search-clear hidden',
    icon: 'close',
    title: '清空搜索',
  });
  searchClearBtn.setAttribute('aria-label', '清空搜索');
  searchWrap.append(searchIco, searchInput, searchClearBtn);

  const agentSelect = document.createElement('select');
  agentSelect.className = 'tb-select';
  agentSelect.dataset.role = 'agent-filter';
  agentSelect.setAttribute('aria-label', '按执行者筛选');
  const defaultAgentOpt = document.createElement('option');
  defaultAgentOpt.value = 'all';
  defaultAgentOpt.textContent = '全部执行者';
  agentSelect.append(defaultAgentOpt);

  const kindSelect = document.createElement('select');
  kindSelect.className = 'tb-select';
  kindSelect.dataset.role = 'kind-filter';
  kindSelect.setAttribute('aria-label', '按任务类型筛选');
  for (const optDef of KIND_FILTER_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = optDef.id;
    opt.textContent = optDef.label;
    kindSelect.append(opt);
  }

  const btnHideDone = makeButton({
    cls: 'tb-chip-toggle',
    text: '隐藏已完成',
    action: 'toggle-hide-done',
  });
  btnHideDone.setAttribute('aria-pressed', 'false');

  const btnLiveChats = makeButton({
    cls: 'tb-chip-toggle',
    text: '活跃主会话',
    icon: 'chat',
    action: 'toggle-live-chats',
    title: '显示正在直连回复或排队中的主会话',
  });
  const liveChatCountPill = document.createElement('span');
  liveChatCountPill.className = 'tb-inline-count hidden';
  btnLiveChats.append(liveChatCountPill);
  btnLiveChats.setAttribute('aria-pressed', 'false');

  filterRow.append(searchWrap, agentSelect, kindSelect, btnHideDone, btnLiveChats);
  toolbar.append(kpiRow, filterRow);

  // Compact top "需要我处理的事" attention summary & category filter bar
  const attentionBar = document.createElement('div');
  attentionBar.className = 'tb-attention-bar hidden';
  attentionBar.setAttribute('role', 'region');
  attentionBar.setAttribute('aria-label', '需要我处理的事');
  const attentionBarTitle = document.createElement('span');
  attentionBarTitle.className = 'tb-attention-bar-title';
  attentionBarTitle.textContent = '需要我处理';
  const attentionBarPills = document.createElement('div');
  attentionBarPills.className = 'tb-attention-pills';
  const attentionQuietEl = document.createElement('span');
  attentionQuietEl.className = 'tb-attention-quiet hidden';
  attentionQuietEl.textContent = '当前范围暂无待我处理事项';
  const attentionClearBtn = makeButton({
    cls: 'tb-attn-clear hidden',
    text: '清除待处理筛选',
    action: 'clear-attention-filter',
  });
  attentionClearBtn.onclick = () => {
    if (attentionFilter === 'all') return;
    attentionFilter = 'all';
    renderBoard();
  };
  attentionBar.append(attentionBarTitle, attentionBarPills, attentionQuietEl, attentionClearBtn);

  // Live direct conversations strip
  const liveChatsStrip = document.createElement('div');
  liveChatsStrip.className = 'tb-live-chats hidden';

  // Main workspace container (columns/swimlanes/list + optional right drawer)
  const workspaceSplit = document.createElement('div');
  workspaceSplit.className = 'tb-workspace-split';

  const body = document.createElement('div');
  body.className = 'tb-body';

  const columnsGrid = document.createElement('div');
  columnsGrid.className = 'tb-columns-grid';

  for (const colDef of BOARD_COLUMNS) {
    const colEl = document.createElement('section');
    colEl.className = 'tb-column';
    colEl.dataset.column = colDef.id;

    const colHead = document.createElement('div');
    colHead.className = 'tb-column-head';
    const colLabel = document.createElement('span');
    colLabel.className = 'tb-column-label';
    colLabel.textContent = colDef.label;
    const colHeadRight = document.createElement('div');
    colHeadRight.className = 'tb-column-head-right';
    let reviewBtn = null;
    if (colDef.id === 'attention') {
      reviewBtn = makeButton({
        cls: 'tb-col-review-btn hidden',
        text: '逐项查看',
        action: 'review-attention-next',
        title: '按当前列表逐项打开待处理详情（仅查看，不自动审批或执行）',
      });
      colHeadRight.append(reviewBtn);
    }
    const colCount = document.createElement('span');
    colCount.className = 'tb-column-count';
    colCount.textContent = '0';
    colHeadRight.append(colCount);
    colHead.append(colLabel, colHeadRight);

    const listEl = document.createElement('div');
    listEl.className = 'tb-column-list';
    listEl.dataset.columnList = colDef.id;

    const emptyEl = document.createElement('div');
    emptyEl.className = 'tb-column-empty';
    emptyEl.textContent = colDef.emptyText;

    const colFoot = document.createElement('div');
    colFoot.className = 'tb-column-foot hidden';

    colEl.append(colHead, listEl, colFoot);
    listEl.append(emptyEl);
    columnsGrid.append(colEl);
    columnNodes.set(colDef.id, { colEl, colCount, listEl, emptyEl, colFoot, reviewBtn });
  }

  const swimlanesWrap = document.createElement('div');
  swimlanesWrap.className = 'tb-swimlanes hidden';

  const listViewWrap = document.createElement('div');
  listViewWrap.className = 'tb-list-wrap hidden';
  const listTableEl = document.createElement('div');
  listTableEl.className = 'tb-list-table';
  const listHeadEl = document.createElement('div');
  listHeadEl.className = 'tb-list-head';
  for (const colTitle of ['状态', '任务目标与证据', '项目 / 会话', '执行者', '时间', '操作']) {
    const cell = document.createElement('div');
    cell.className = 'tb-list-th';
    cell.textContent = colTitle;
    listHeadEl.append(cell);
  }
  const listRowsWrap = document.createElement('div');
  listRowsWrap.className = 'tb-list-rows';
  listTableEl.append(listHeadEl, listRowsWrap);
  listViewWrap.append(listTableEl);

  const boardEmptyEl = document.createElement('div');
  boardEmptyEl.className = 'tb-board-empty hidden';
  const emptyTitle = document.createElement('div');
  emptyTitle.className = 'tb-empty-title';
  const emptyDesc = document.createElement('div');
  emptyDesc.className = 'tb-empty-desc';
  const emptyActions = document.createElement('div');
  emptyActions.className = 'tb-empty-actions';
  const emptyCtaCreate = makeButton({ cls: 'tb-primary-btn', text: '发起第一个委派任务', icon: 'plus' });
  const emptyCtaClear = makeButton({ cls: 'tb-ghost-btn hidden', text: '清除筛选条件' });
  const emptyCtaBack = makeButton({ cls: 'tb-ghost-btn', text: '返回对话', icon: 'back' });
  emptyActions.append(emptyCtaCreate, emptyCtaClear, emptyCtaBack);
  boardEmptyEl.append(createSvgIcon('board'), emptyTitle, emptyDesc, emptyActions);

  body.append(columnsGrid, swimlanesWrap, listViewWrap, boardEmptyEl);

  // Right Slide-over Detail Drawer
  const drawerEl = document.createElement('aside');
  drawerEl.className = 'tb-drawer hidden';
  drawerEl.setAttribute('aria-label', '任务详情抽屉');

  const drawerHead = document.createElement('div');
  drawerHead.className = 'tb-drawer-head';
  const drawerHeadTop = document.createElement('div');
  drawerHeadTop.className = 'tb-drawer-head-top';
  const drawerBadgeRow = document.createElement('div');
  drawerBadgeRow.className = 'tb-drawer-badge-row';
  const drawerBadge = document.createElement('span');
  drawerBadge.className = 'tb-badge';
  const drawerHistPill = document.createElement('span');
  drawerHistPill.className = 'tb-drawer-hist-pill hidden';
  drawerHistPill.textContent = '历史只读';
  drawerBadgeRow.append(drawerBadge, drawerHistPill);
  const drawerHeadRight = document.createElement('div');
  drawerHeadRight.className = 'tb-drawer-head-actions';
  const drawerJumpBtn = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '定位原会话 →' });
  const drawerCloseBtn = makeButton({ cls: 'tb-ghost-btn tb-icon-only', icon: 'close', title: '关闭详情 (Esc)' });
  drawerCloseBtn.setAttribute('aria-label', '关闭详情');
  drawerHeadRight.append(drawerJumpBtn, drawerCloseBtn);
  drawerHeadTop.append(drawerBadgeRow, drawerHeadRight);

  const drawerTitle = document.createElement('h3');
  drawerTitle.className = 'tb-drawer-title';
  const drawerMeta = document.createElement('div');
  drawerMeta.className = 'tb-drawer-meta';
  drawerHead.append(drawerHeadTop, drawerTitle, drawerMeta);

  const drawerActionsBar = document.createElement('div');
  drawerActionsBar.className = 'tb-drawer-actions hidden';

  const drawerTabs = document.createElement('div');
  drawerTabs.className = 'tb-drawer-tabs';
  drawerTabs.setAttribute('role', 'tablist');
  const tabOverviewBtn = makeButton({ cls: 'tb-drawer-tab active', text: '概览与子任务', dataset: { tab: 'overview' } });
  const tabLogsBtn = makeButton({ cls: 'tb-drawer-tab', text: '协作动态', dataset: { tab: 'logs' } });
  const tabEvidenceBtn = makeButton({ cls: 'tb-drawer-tab', text: '交付与证据', dataset: { tab: 'evidence' } });
  for (const tb of [tabOverviewBtn, tabLogsBtn, tabEvidenceBtn]) {
    tb.setAttribute('role', 'tab');
  }
  drawerTabs.append(tabOverviewBtn, tabLogsBtn, tabEvidenceBtn);

  const drawerBody = document.createElement('div');
  drawerBody.className = 'tb-drawer-body';

  const drawerScrollFoot = document.createElement('div');
  drawerScrollFoot.className = 'tb-drawer-scroll-foot hidden';
  const drawerJumpBottomBtn = makeButton({
    cls: 'tb-drawer-jump-bottom',
    text: '回到底部',
    action: 'drawer-jump-bottom',
  });
  drawerScrollFoot.append(drawerJumpBottomBtn);

  drawerEl.append(drawerHead, drawerActionsBar, drawerTabs, drawerBody, drawerScrollFoot);

  workspaceSplit.append(body, drawerEl);

  // New Delegation Modal
  const modalBackdrop = document.createElement('div');
  modalBackdrop.className = 'tb-modal-backdrop hidden';
  const modalCard = document.createElement('div');
  modalCard.className = 'tb-modal';
  modalCard.setAttribute('role', 'dialog');
  modalCard.setAttribute('aria-modal', 'true');
  modalCard.setAttribute('aria-label', '新建委派任务');

  const modalHead = document.createElement('div');
  modalHead.className = 'tb-modal-head';
  const modalTitleEl = document.createElement('h3');
  modalTitleEl.className = 'tb-modal-title';
  modalTitleEl.textContent = '新建委派任务';
  const modalCloseBtn = makeButton({ cls: 'tb-ghost-btn tb-icon-only', icon: 'close', title: '关闭 (Esc)' });
  modalHead.append(modalTitleEl, modalCloseBtn);

  const modalBody = document.createElement('div');
  modalBody.className = 'tb-modal-body';
  const modalProjectInfo = document.createElement('div');
  modalProjectInfo.className = 'tb-modal-proj';

  const modalGoalLbl = document.createElement('label');
  modalGoalLbl.className = 'tb-field-lbl';
  modalGoalLbl.textContent = '任务目标';
  const modalGoalInput = document.createElement('textarea');
  modalGoalInput.className = 'tb-modal-textarea';
  modalGoalInput.rows = 4;
  modalGoalInput.placeholder = '输入需要团队协作完成的开发、修复或审查目标…';

  const modalRoleRow = document.createElement('div');
  modalRoleRow.className = 'tb-field-row';
  const modalRoleLbl = document.createElement('label');
  modalRoleLbl.className = 'tb-field-lbl';
  modalRoleLbl.textContent = '指定主导职位（可选）';
  const modalRoleSelect = document.createElement('select');
  modalRoleSelect.className = 'tb-select tb-full-select';
  modalRoleRow.append(modalRoleLbl, modalRoleSelect);

  const modalAgentWrap = document.createElement('div');
  modalAgentWrap.className = 'tb-field-row';
  const modalAgentLbl = document.createElement('span');
  modalAgentLbl.className = 'tb-field-lbl';
  modalAgentLbl.textContent = '授权执行 Agent';
  const modalAgentChips = document.createElement('div');
  modalAgentChips.className = 'tb-agent-chips';
  modalAgentWrap.append(modalAgentLbl, modalAgentChips);

  const modalAutopilotRow = document.createElement('label');
  modalAutopilotRow.className = 'tb-modal-check-row';
  const modalAutopilotCb = document.createElement('input');
  modalAutopilotCb.type = 'checkbox';
  modalAutopilotCb.dataset.role = 'modal-autopilot';
  const modalAutopilotText = document.createElement('span');
  modalAutopilotText.textContent = '无人值守自动完成（自动放行权限、本地合并并验收交付，永不 git push）';
  modalAutopilotRow.append(modalAutopilotCb, modalAutopilotText);

  const modalErrEl = document.createElement('div');
  modalErrEl.className = 'tb-modal-error hidden';
  modalBody.append(modalProjectInfo, modalGoalLbl, modalGoalInput, modalRoleRow, modalAgentWrap, modalAutopilotRow, modalErrEl);

  const modalFoot = document.createElement('div');
  modalFoot.className = 'tb-modal-foot';
  const modalCancelBtn = makeButton({ cls: 'tb-ghost-btn', text: '取消' });
  const modalSubmitBtn = makeButton({ cls: 'tb-primary-btn', text: '派发给 Orca 规划执行', icon: 'play' });
  modalFoot.append(modalCancelBtn, modalSubmitBtn);

  modalCard.append(modalHead, modalBody, modalFoot);
  modalBackdrop.append(modalCard);

  root.append(toastEl, header, toolbar, attentionBar, liveChatsStrip, workspaceSplit, modalBackdrop);
  container.replaceChildren(root);

  function showToast(msg, isError = false) {
    if (destroyed || !msg) return;
    clearTimeout(toastTimer);
    toastEl.textContent = msg;
    toastEl.className = `tb-toast ${isError ? 'is-error' : 'is-ok'}`;
    toastTimer = setTimeout(() => {
      toastEl.classList.add('hidden');
    }, isError ? 4500 : 2400);
  }

  function roundStatusMeta(round) {
    const h = round?.handoff;
    if (h?.verdict === 'changes_requested') return { text: '主导者: 需要修改', tone: 'warn' };
    if (h?.verdict === 'blocked') return { text: '主导者: 验收受阻', tone: 'danger' };
    if (h?.verdict === 'passed') {
      return round?.delivery?.acceptanceStatus === 'accepted'
        ? { text: '已验收通过', tone: 'success' }
        : { text: '主导者: 通过', tone: 'success' };
    }
    const d = round?.delivery;
    const tasks = round?.tasks || [];
    if (round?.pendingApproval) return { text: 'Git 合并审批中', tone: 'warn' };
    if (tasks.some(t => t.state === 'FAILED' || t.state === 'INTERRUPTED')) return { text: '失败 / 中断', tone: 'danger' };
    if ((round?.activeTests?.length || 0) > 0 || tasks.some(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state))) {
      return { text: '执行中', tone: 'info' };
    }
    if (d?.acceptanceStatus === 'changes_requested') return { text: '需要修改', tone: 'warn' };
    if (d?.acceptanceStatus === 'accepted') return { text: '已验收通过', tone: 'success' };
    if (d?.acceptanceStatus === 'pending') return { text: '待人工验收', tone: 'warn' };
    if (tasks.some(t => ['READY', 'BLOCKED', 'CREATED'].includes(t.state))) return { text: '待执行', tone: 'neutral' };
    return { text: round?.status === 'CANCELLED' ? '已取消' : '已完成', tone: 'neutral' };
  }

  function syncWaitingList(listEl, waitingItems) {
    const items = Array.isArray(waitingItems) ? waitingItems : [];
    const sig = JSON.stringify(items.map(i => [i.kind, i.id || i.taskId || '', i.label]));
    if (listEl.dataset.sig === sig) return;
    listEl.dataset.sig = sig;
    if (!items.length) {
      listEl.classList.add('hidden');
      if (listEl.childNodes.length) listEl.replaceChildren();
      return;
    }
    listEl.classList.remove('hidden');
    const nodes = items.slice(0, 4).map(item => {
      const row = document.createElement('div');
      row.className = `tb-waiting-item kind-${item.kind || 'task'}`;
      const tag = document.createElement('span');
      tag.className = 'tb-waiting-tag';
      tag.textContent = item.kind === 'test' ? '测试等待' : (item.kind === 'approval' ? '审批等待' : '子任务');
      const txt = document.createElement('span');
      txt.className = 'tb-waiting-text';
      txt.textContent = item.label || '';
      row.append(tag, txt);
      return row;
    });
    if (items.length > 4) {
      const more = document.createElement('div');
      more.className = 'tb-waiting-more';
      more.textContent = `另有 ${items.length - 4} 项等待中…`;
      nodes.push(more);
    }
    listEl.replaceChildren(...nodes);
  }

  function syncSignalsRow(signalsEl, cardModel) {
    const prog = cardModel.subtaskProgress;
    const ev = cardModel.evidenceSignals;
    const usage = cardModel.usage;
    const branch = cardModel.branch;
    const sig = JSON.stringify({ prog, ev, branch, tokens: usage?.totalTokens ?? null, cost: usage?.costUsd ?? null });
    if (signalsEl.dataset.sig === sig) return;
    signalsEl.dataset.sig = sig;

    if (!prog && !ev && !branch && !(usage && (usage.totalTokens || usage.costUsd))) {
      signalsEl.classList.add('hidden');
      if (signalsEl.childNodes.length) signalsEl.replaceChildren();
      return;
    }

    const parts = [];
    if (prog) {
      const wrap = document.createElement('div');
      wrap.className = 'tb-progress-wrap';
      const bar = document.createElement('div');
      bar.className = 'tb-progress-bar';
      const fill = document.createElement('div');
      fill.className = `tb-progress-fill${prog.failed > 0 ? ' has-warn' : ''}`;
      fill.style.width = `${prog.pct}%`;
      bar.append(fill);
      const lbl = document.createElement('span');
      lbl.className = 'tb-progress-text';
      lbl.textContent = prog.cancelled > 0
        ? `${prog.succeeded}/${prog.total} 完成 · ${prog.cancelled} 取消`
        : `${prog.succeeded}/${prog.total} 子任务`;
      wrap.append(bar, lbl);
      parts.push(wrap);
    }

    const chips = document.createElement('div');
    chips.className = 'tb-ev-chips';
    const addChip = (text, tone = 'neutral') => {
      const sp = document.createElement('span');
      sp.className = `tb-ev-chip tone-${tone}`;
      sp.textContent = text;
      chips.append(sp);
    };
    if (prog?.waitingInput > 0) addChip(`${prog.waitingInput} 待答复`, 'warn');
    if (prog?.paused > 0) addChip(`${prog.paused} 已暂停`, 'warn');
    if (prog?.quotaWaiting > 0) addChip(`${prog.quotaWaiting} 等额度`, 'info');
    if (ev?.hasDiff) addChip('Diff', 'neutral');
    if (ev?.hasTest) {
      addChip(ev.testOk === true ? '测试 ✓' : (ev.testOk === false ? '测试 ✗' : '已测试'), ev.testOk === true ? 'success' : (ev.testOk === false ? 'danger' : 'neutral'));
    }
    if (ev?.hasReview) {
      const v = ev.reviewVerdict;
      if (v === 'passed') addChip('审查 ✓', 'success');
      else if (v === 'changes_requested' || v === 'failed') addChip(ev.failingCount ? `需修改 (${ev.failingCount})` : '审查未通过', 'warn');
      else if (v === 'blocked') addChip('验收受阻', 'danger');
      else addChip('已审查', 'neutral');
    }
    if (branch) addChip(branch, 'branch');
    if (usage?.totalTokens) {
      const tok = usage.totalTokens >= 1000 ? `${(usage.totalTokens / 1000).toFixed(1)}k tok` : `${usage.totalTokens} tok`;
      addChip(usage.costUsd ? `${tok} · $${usage.costUsd.toFixed(3)}` : tok, 'neutral');
    }
    if (chips.childNodes.length) parts.push(chips);

    if (!parts.length) {
      signalsEl.classList.add('hidden');
      if (signalsEl.childNodes.length) signalsEl.replaceChildren();
      return;
    }
    signalsEl.classList.remove('hidden');
    signalsEl.replaceChildren(...parts);
  }

  function syncRoundsSection(card, cardModel) {
    const section = card._roundsSection;
    const toggleBtn = card._roundsToggleEl;
    const drawer = card._roundsDrawerEl;
    const rounds = Array.isArray(cardModel.rounds) ? cardModel.rounds : [];
    if (!cardModel.isWorkCard || !rounds.length) {
      section.classList.add('hidden');
      drawer.classList.add('hidden');
      return;
    }

    section.classList.remove('hidden');
    const isExpanded = expandedWorkIds.has(cardModel.workId);
    const sig = JSON.stringify([
      isExpanded,
      cardModel.workId,
      cardModel.conversationId || '',
      rounds.map(r => [
        r.runId,
        r.roundNo,
        r.status,
        r.commitSha || '',
        r.handoff?.verdict || '',
        r.handoff?.candidateCommit || '',
        r.delivery?.id || '',
        r.delivery?.acceptanceStatus || '',
        r.delivery?.acceptanceFeedback || '',
        r.delivery?.mergeApproval?.decision || '',
        r.activeTests?.length || 0,
      ]),
    ]);
    if (section.dataset.sig === sig) return;
    section.dataset.sig = sig;

    toggleBtn.setAttribute('aria-expanded', String(isExpanded));
    setTextIfChanged(toggleBtn, `历史轮次 (${rounds.length})${isExpanded ? ' ▴' : ' ▾'}`);

    drawer.classList.toggle('hidden', !isExpanded);
    if (!isExpanded) {
      if (drawer.childNodes.length) drawer.replaceChildren();
      return;
    }

    const roundNodes = rounds.map(round => {
      const item = document.createElement('div');
      item.className = 'tb-round-item';
      item.dataset.roundNo = String(round.roundNo);
      item.dataset.runId = round.runId;

      const rHead = document.createElement('div');
      rHead.className = 'tb-round-head';
      const rNum = document.createElement('span');
      rNum.className = 'tb-round-num';
      rNum.textContent = `第 ${round.roundNo} 轮`;
      const st = roundStatusMeta(round);
      const rBadge = document.createElement('span');
      rBadge.className = `tb-badge tb-round-badge ${st.tone}`;
      rBadge.textContent = st.text;
      rHead.append(rNum, rBadge);

      const commitSha = round.delivery?.commitSha || round.commitSha || null;
      if (commitSha) {
        const shaEl = document.createElement('code');
        shaEl.className = 'tb-round-sha';
        shaEl.textContent = commitSha.slice(0, 8);
        rHead.append(shaEl);
      }
      if (round.delivery?.mergeApproval?.decision === 'approved') {
        const mergeTag = document.createElement('span');
        mergeTag.className = 'tb-round-merge-tag';
        mergeTag.textContent = `已合并到 ${round.delivery.mergeApproval.targetBranch || 'main'}`;
        rHead.append(mergeTag);
      }
      item.append(rHead);

      if (round.delivery?.acceptanceFeedback) {
        const fb = document.createElement('div');
        fb.className = 'tb-round-feedback';
        fb.textContent = `${round.delivery.acceptanceStatus === 'changes_requested' ? '修改意见' : '验收说明'}：${round.delivery.acceptanceFeedback}`;
        item.append(fb);
      } else if (round.delivery?.summary) {
        const sumEl = document.createElement('div');
        sumEl.className = 'tb-round-meta';
        sumEl.textContent = round.delivery.summary;
        item.append(sumEl);
      }

      const rActions = document.createElement('div');
      rActions.className = 'tb-round-actions';
      if (round.delivery) {
        const evBtn = document.createElement('button');
        evBtn.type = 'button';
        evBtn.className = 'tb-round-btn primary';
        evBtn.dataset.action = 'open-round-evidence';
        evBtn.dataset.roundNo = String(round.roundNo);
        evBtn.dataset.deliveryId = round.delivery.id;
        evBtn.textContent = '查看证据 →';
        evBtn.onclick = e => {
          e.stopPropagation();
          if (typeof hostApi.navigateToDelivery === 'function') {
            void hostApi.navigateToDelivery({
              conversationId: cardModel.conversationId,
              runId: round.runId,
              deliveryId: round.delivery.id,
              evidenceTab: 'diff',
            });
          } else {
            void hostApi.navigateToTask({
              conversationId: cardModel.conversationId,
              runId: round.runId,
              taskId: round.primaryTaskId,
            });
          }
        };
        rActions.append(evBtn);
      }
      if (round.primaryTaskId) {
        const taskBtn = document.createElement('button');
        taskBtn.type = 'button';
        taskBtn.className = 'tb-round-btn';
        taskBtn.dataset.action = 'open-round-task';
        taskBtn.dataset.roundNo = String(round.roundNo);
        taskBtn.textContent = '查看任务';
        taskBtn.onclick = e => {
          e.stopPropagation();
          void hostApi.navigateToTask({
            conversationId: cardModel.conversationId,
            runId: round.runId,
            taskId: round.primaryTaskId,
          });
        };
        rActions.append(taskBtn);
      }
      if (rActions.childNodes.length > 0) item.append(rActions);
      return item;
    });
    drawer.replaceChildren(...roundNodes);
  }

  function triggerCardPrimaryNavigation(cardModel) {
    if (!cardModel) return;
    if ((cardModel.isPendingQuestion || cardModel.isPaused) && (cardModel.targetSubtaskId || cardModel.taskId)) {
      const targetTaskId = cardModel.targetSubtaskId || cardModel.taskId;
      if (typeof hostApi.navigateToSubtaskThread === 'function') {
        void hostApi.navigateToSubtaskThread({
          conversationId: cardModel.conversationId,
          runId: cardModel.runId,
          taskId: targetTaskId,
        });
        return;
      }
      void hostApi.navigateToTask({
        conversationId: cardModel.conversationId,
        runId: cardModel.runId,
        taskId: targetTaskId,
      });
      return;
    }
    if (cardModel.openHandoff && typeof hostApi.navigateToDelivery === 'function') {
      void hostApi.navigateToDelivery({
        conversationId: cardModel.conversationId,
        runId: cardModel.runId,
        deliveryId: cardModel.latestDeliveryId || null,
        openHandoff: true,
        targetRoundNo: cardModel.targetRoundNo || cardModel.latestRoundNo || null,
      });
    } else if (cardModel.isHumanApproval) {
      void hostApi.navigateToApproval({
        conversationId: cardModel.conversationId,
        runId: cardModel.runId,
        taskId: cardModel.taskId,
        approvalId: cardModel.pendingApprovalId,
        strictIdOnly: Boolean(cardModel.pendingApprovalId),
        neutralFocus: true,
      });
    } else if ((cardModel.isHumanAcceptance || (cardModel.isWorkCard && cardModel.latestDeliveryId)) && typeof hostApi.navigateToDelivery === 'function') {
      void hostApi.navigateToDelivery({
        conversationId: cardModel.conversationId,
        runId: cardModel.runId,
        deliveryId: cardModel.latestDeliveryId,
        targetRoundNo: cardModel.targetRoundNo || cardModel.latestRoundNo || null,
      });
    } else {
      void hostApi.navigateToTask({
        conversationId: cardModel.conversationId,
        runId: cardModel.runId,
        taskId: cardModel.taskId,
      });
    }
  }

  async function runQuickControl(cardKey, fn, successText) {
    if (!cardKey || actionBusyCards.has(cardKey)) return;
    actionBusyCards.add(cardKey);
    renderBoard();
    try {
      await fn();
      if (successText) showToast(successText);
      await refreshSnapshot();
    } catch (err) {
      showToast(cleanIpcErr(err, '执行操作失败'), true);
    } finally {
      actionBusyCards.delete(cardKey);
      if (!destroyed) renderBoard();
    }
  }

  function buildCardQuickActionDefs(cardModel) {
    const defs = [{ action: 'open-detail', label: '详情', icon: 'detail', tone: 'neutral', title: '展开右侧详情与快捷操作' }];
    if (cardModel.isLatestRun === false) return defs;
    const isBusy = actionBusyCards.has(cardModel.cardKey);
    const isDuo = cardModel.workflowMode === 'duo' || cardModel.workflowMode === 'agy_codex_accept';
    if (cardModel.column === 'todo' && !cardModel.isWorkCard && cardModel.state === 'READY' && typeof hostApi.dispatchTask === 'function') {
      defs.push({
        action: 'quick-dispatch',
        label: isBusy ? '调度中…' : '执行',
        icon: 'play',
        tone: 'info',
        disabled: isBusy,
        run: () => runQuickControl(cardModel.cardKey, () => hostApi.dispatchTask(cardModel.taskId), '已调度任务开始执行'),
      });
    }
    if (cardModel.column === 'todo' && !cardModel.isWorkCard && ['CREATED', 'READY', 'BLOCKED'].includes(cardModel.state) && typeof hostApi.cancelTask === 'function') {
      defs.push({
        action: 'quick-cancel',
        label: '取消',
        icon: 'stop',
        tone: 'neutral',
        disabled: isBusy,
        run: () => runQuickControl(cardModel.cardKey, () => hostApi.cancelTask(cardModel.taskId), '已取消待办任务'),
      });
    }
    if (cardModel.column === 'running') {
      if (isDuo && !cardModel.workflowPaused && typeof hostApi.pauseWorkflow === 'function') {
        defs.push({
          action: 'quick-pause-wf',
          label: isBusy ? '暂停中…' : '暂停',
          icon: 'pause',
          tone: 'neutral',
          disabled: isBusy,
          run: () => runQuickControl(cardModel.cardKey, () => hostApi.pauseWorkflow(cardModel.workId), '已请求暂停双 Agent 协作'),
        });
      } else if (!cardModel.isWorkCard && cardModel.state !== 'CANCEL_REQUESTED' && typeof hostApi.cancelTask === 'function') {
        defs.push({
          action: 'quick-stop',
          label: isBusy ? '停止中…' : '停止',
          icon: 'stop',
          tone: 'danger',
          disabled: isBusy,
          run: () => runQuickControl(cardModel.cardKey, () => hostApi.cancelTask(cardModel.taskId), '已发送停止指令'),
        });
      }
    }
    if (cardModel.column === 'attention') {
      if (cardModel.isPaused && !cardModel.isWorkCard && typeof hostApi.cancelTask === 'function') {
        defs.push({
          action: 'quick-stop',
          label: isBusy ? '停止中…' : '停止',
          icon: 'stop',
          tone: 'danger',
          disabled: isBusy,
          run: () => runQuickControl(cardModel.cardKey, () => hostApi.cancelTask(cardModel.taskId), '已发送停止指令'),
        });
      } else if (cardModel.isFailure && !isDuo && ['FAILED', 'INTERRUPTED'].includes(cardModel.state) && typeof hostApi.retryTask === 'function') {
        defs.push({
          action: 'quick-retry',
          label: isBusy ? '重试中…' : '重试',
          icon: 'retry',
          tone: 'info',
          disabled: isBusy,
          run: () => runQuickControl(cardModel.cardKey, () => hostApi.retryTask(cardModel.taskId, cardModel.version), '已提交重新执行'),
        });
      } else if (isDuo && cardModel.workflowPaused && typeof hostApi.resumeWorkflow === 'function') {
        defs.push({
          action: 'quick-resume-wf',
          label: isBusy ? '恢复中…' : '恢复',
          icon: 'play',
          tone: 'info',
          disabled: isBusy,
          run: () => runQuickControl(cardModel.cardKey, () => hostApi.resumeWorkflow(cardModel.workId), '已恢复协作流程'),
        });
      } else if (isDuo && cardModel.workflowPhase === 'blocked' && typeof hostApi.retryWorkflowVerification === 'function') {
        defs.push({
          action: 'quick-retry-wf',
          label: isBusy ? '重试中…' : '重试验收',
          icon: 'retry',
          tone: 'info',
          disabled: isBusy,
          run: () => runQuickControl(cardModel.cardKey, () => hostApi.retryWorkflowVerification(cardModel.workId), '已触发重新验收'),
        });
      }
    }
    return defs;
  }

  function syncCardQuickActions(wrapEl, cardModel) {
    const defs = buildCardQuickActionDefs(cardModel);
    const sig = defs.map(d => `${d.action}:${d.label}:${d.disabled ? 1 : 0}`).join('|');
    if (wrapEl.dataset.sig === sig && wrapEl._defs) {
      wrapEl._cardModel = cardModel;
      return;
    }
    wrapEl.dataset.sig = sig;
    wrapEl._cardModel = cardModel;
    const btns = defs.map(def => {
      const b = makeButton({
        cls: `tb-quick-btn tone-${def.tone || 'neutral'}`,
        text: def.label,
        icon: def.icon,
        action: def.action,
        title: def.title || def.label,
      });
      b.disabled = Boolean(def.disabled);
      b.onclick = e => {
        e.stopPropagation();
        if (def.action === 'open-detail') {
          openDetailDrawer(wrapEl._cardModel || cardModel);
        } else if (def.run) {
          def.run();
        }
      };
      return b;
    });
    wrapEl.replaceChildren(...btns);
  }

  function updateCardTimeNode(card, nowMs = Date.now()) {
    const cardModel = card._cardModel;
    const timeEl = card._timeEl;
    if (!cardModel || !timeEl) return;
    const info = computeCardTimeBadge(cardModel, nowMs);
    if (!info.text) {
      timeEl.className = 'tb-card-time hidden';
      setTextIfChanged(timeEl, '');
      return;
    }
    setClassIfChanged(timeEl, `tb-card-time tone-${info.tone}`);
    timeEl.title = info.title || '';
    if (info.pulse) {
      if (!timeEl._dot) {
        const dot = document.createElement('span');
        dot.className = 'tb-time-dot';
        const span = document.createElement('span');
        timeEl.replaceChildren(dot, span);
        timeEl._dot = dot;
        timeEl._lbl = span;
      }
      setTextIfChanged(timeEl._lbl, info.text);
    } else {
      timeEl._dot = null;
      timeEl._lbl = null;
      setTextIfChanged(timeEl, info.text);
    }
  }

  function getOrCreateCardNode(cardModel) {
    const cacheKey = cardModel.cardKey || cardModel.taskId;
    let card = cardNodesByKey.get(cacheKey);
    if (!card) {
      card = document.createElement('div');
      card.className = 'tb-card';
      card.setAttribute('role', 'button');
      card.tabIndex = 0;

      const topRow = document.createElement('div');
      topRow.className = 'tb-card-top';
      const topLeft = document.createElement('div');
      topLeft.className = 'tb-card-top-left';
      const badge = document.createElement('span');
      badge.className = 'tb-badge';
      const projTag = document.createElement('span');
      projTag.className = 'tb-card-proj hidden';
      const convTag = document.createElement('span');
      convTag.className = 'tb-card-conv';
      topLeft.append(badge, projTag, convTag);
      const timeEl = document.createElement('span');
      timeEl.className = 'tb-card-time hidden';
      topRow.append(topLeft, timeEl);

      const headLine = document.createElement('div');
      headLine.className = 'tb-card-head-line';
      const obj = document.createElement('div');
      obj.className = 'tb-card-objective';
      const actorVal = document.createElement('span');
      actorVal.className = 'tb-card-actor';
      headLine.append(obj, actorVal);

      const actionLine = document.createElement('div');
      actionLine.className = 'tb-card-action-line';
      const actionVal = document.createElement('span');
      actionVal.className = 'tb-action-val';
      actionLine.append(actionVal);

      const signals = document.createElement('div');
      signals.className = 'tb-card-signals hidden';

      const waitingList = document.createElement('div');
      waitingList.className = 'tb-waiting-list hidden';

      const roundsSection = document.createElement('div');
      roundsSection.className = 'tb-rounds-section hidden';
      const roundsToggle = document.createElement('button');
      roundsToggle.type = 'button';
      roundsToggle.className = 'tb-rounds-toggle';
      roundsToggle.dataset.action = 'toggle-rounds';
      const roundsDrawer = document.createElement('div');
      roundsDrawer.className = 'tb-rounds-drawer hidden';
      roundsSection.append(roundsToggle, roundsDrawer);

      roundsToggle.onclick = e => {
        e.stopPropagation();
        const m = card._cardModel;
        if (!m?.workId) return;
        if (expandedWorkIds.has(m.workId)) expandedWorkIds.delete(m.workId);
        else expandedWorkIds.add(m.workId);
        syncRoundsSection(card, m);
      };

      const foot = document.createElement('div');
      foot.className = 'tb-card-foot';
      const quickActionsWrap = document.createElement('div');
      quickActionsWrap.className = 'tb-card-quick-actions';
      const footRight = document.createElement('div');
      footRight.className = 'tb-card-foot-right';
      const jumpHint = document.createElement('span');
      jumpHint.className = 'tb-card-jump';
      const ctaBtn = document.createElement('button');
      ctaBtn.type = 'button';
      ctaBtn.className = 'tb-card-cta-btn hidden';
      ctaBtn.dataset.action = 'card-primary-cta';
      ctaBtn.onclick = e => {
        e.stopPropagation();
        triggerCardPrimaryNavigation(card._cardModel);
      };
      footRight.append(ctaBtn, jumpHint);
      foot.append(quickActionsWrap, footRight);

      card.append(topRow, headLine, actionLine, signals, waitingList, roundsSection, foot);
      card._badgeEl = badge;
      card._projEl = projTag;
      card._convEl = convTag;
      card._timeEl = timeEl;
      card._objEl = obj;
      card._signalsEl = signals;
      card._actorEl = actorVal;
      card._actionLineEl = actionLine;
      card._actionEl = actionVal;
      card._waitingListEl = waitingList;
      card._roundsSection = roundsSection;
      card._roundsToggleEl = roundsToggle;
      card._roundsDrawerEl = roundsDrawer;
      card._quickActionsWrap = quickActionsWrap;
      card._ctaBtn = ctaBtn;
      card._jumpEl = jumpHint;

      card.onclick = e => {
        if (e.target.closest('button')) return;
        triggerCardPrimaryNavigation(card._cardModel);
      };
      card.onkeydown = e => {
        if (e.target !== card) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          triggerCardPrimaryNavigation(card._cardModel);
        }
      };

      cardNodesByKey.set(cacheKey, card);
    }

    const prevColumn = card.dataset.column || '';
    const movedColumn = Boolean(prevColumn && prevColumn !== cardModel.column);

    card._cardModel = cardModel;
    card.dataset.cardKey = cacheKey;
    card.dataset.taskId = cardModel.taskId || '';
    card.dataset.workId = cardModel.workId || '';
    card.dataset.roundCount = String(cardModel.roundCount || 1);
    card.dataset.conversationId = cardModel.conversationId || '';
    card.dataset.runId = cardModel.runId || '';
    card.dataset.historicalRun = cardModel.isLatestRun ? 'false' : 'true';
    card.dataset.column = cardModel.column;
    card.dataset.state = cardModel.state || '';
    card.dataset.attentionCategory = cardModel.attentionCategory || '';
    card.dataset.pauseState = cardModel.pauseState || 'none';
    card.dataset.quotaStatus = cardModel.quotaWait?.status || 'none';
    card.dataset.cancelled = cardModel.isCancelled ? 'true' : 'false';
    card.dataset.approval = cardModel.isHumanApproval ? 'human' : (cardModel.isAgentReview ? 'agent-review' : '');
    card.dataset.acceptance = cardModel.isHumanAcceptance ? 'pending' : (cardModel.acceptanceStatus || '');

    const isSelected = openDetailCardKey === cacheKey;
    setClassIfChanged(
      card,
      `tb-card tone-${cardModel.badgeTone || 'neutral'}${cardModel.isHumanApproval ? ' is-human-approval' : ''}${cardModel.isHumanAcceptance ? ' is-human-acceptance' : ''}${cardModel.isPendingQuestion ? ' is-question' : ''}${cardModel.isPaused ? ' is-paused' : ''}${cardModel.isFailure ? ' is-failure' : ''}${cardModel.isCancelled ? ' is-cancelled' : ''}${cardModel.isLatestRun === false ? ' is-historical' : ''}${isSelected ? ' is-selected' : ''}`,
    );
    if (movedColumn && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      card.classList.remove('tb-card-moved');
      void card.offsetWidth;
      card.classList.add('tb-card-moved');
      clearTimeout(card._moveTimer);
      card._moveTimer = setTimeout(() => card.classList.remove('tb-card-moved'), 450);
    }

    const badgeText = cardModel.badgeText || '';
    setClassIfChanged(card._badgeEl, `tb-badge ${cardModel.badgeTone || 'neutral'}${badgeText ? '' : ' hidden'}`);
    setTextIfChanged(card._badgeEl, badgeText);

    const showProj = scope === 'all' && Boolean(cardModel.projectName);
    card._projEl.classList.toggle('hidden', !showProj);
    setTextIfChanged(card._projEl, showProj ? cardModel.projectName : '');

    setTextIfChanged(card._convEl, cardModel.conversationTitle);
    updateCardTimeNode(card);
    setTextIfChanged(card._objEl, cardModel.objectiveText);
    syncSignalsRow(card._signalsEl, cardModel);

    const isWf = cardModel.workflowMode === 'duo' || cardModel.workflowMode === 'agy_codex_accept';
    const rawActorText = String(cardModel.actorText || '').trim();
    const actorText = rawActorText ? (isWf ? `当前责任方 · ${rawActorText}` : rawActorText) : '';
    card._actorEl.classList.toggle('hidden', !actorText);
    setTextIfChanged(card._actorEl, actorText);
    if (card._actorEl.title !== actorText) card._actorEl.title = actorText;

    const actionText = String(cardModel.actionText || '').trim();
    if (card._actionLineEl) card._actionLineEl.classList.toggle('hidden', !actionText);
    setTextIfChanged(card._actionEl, actionText);
    if (card._actionEl.title !== actionText) card._actionEl.title = actionText;

    syncWaitingList(card._waitingListEl, cardModel.waitingItems);
    syncRoundsSection(card, cardModel);
    syncCardQuickActions(card._quickActionsWrap, cardModel);

    const showAttentionCta = Boolean(cardModel.column === 'attention' && cardModel.primaryActionLabel);
    if (card._ctaBtn) {
      card._ctaBtn.classList.toggle('hidden', !showAttentionCta);
      setTextIfChanged(card._ctaBtn, showAttentionCta ? cardModel.primaryActionLabel : '');
    }

    const jumpText = cardModel.isPendingQuestion
      ? '前往答复 →'
      : cardModel.isPaused
        ? '去继续 →'
        : cardModel.isHumanApproval
          ? (cardModel.isLatestRun ? '进入审批 →' : '进入该轮审批 →')
          : cardModel.isHumanAcceptance
            ? '进入验收 →'
            : cardModel.isCancelled
              ? '查看记录 →'
              : (cardModel.isWorkCard && cardModel.latestDeliveryId)
                ? '查看交付摘要 →'
                : (cardModel.isLatestRun ? '定位原任务 →' : '查看该轮任务 →');
    card._jumpEl.classList.toggle('hidden', showAttentionCta);
    setTextIfChanged(card._jumpEl, jumpText);
    return card;
  }

  function getOrCreateSwimlaneNode(laneModel) {
    let laneEl = swimlaneNodesByConvId.get(laneModel.conversationId);
    if (!laneEl) {
      laneEl = document.createElement('section');
      laneEl.className = 'tb-swimlane';
      laneEl.dataset.conversationId = laneModel.conversationId;

      const laneHead = document.createElement('div');
      laneHead.className = 'tb-swimlane-head';
      const laneHeadLeft = document.createElement('div');
      laneHeadLeft.className = 'tb-swimlane-head-left';
      const laneTitle = document.createElement('strong');
      laneTitle.className = 'tb-swimlane-title';
      const laneProj = document.createElement('span');
      laneProj.className = 'tb-card-proj hidden';
      laneHeadLeft.append(laneTitle, laneProj);
      const laneCount = document.createElement('span');
      laneCount.className = 'tb-column-count';
      laneHead.append(laneHeadLeft, laneCount);

      const laneColsGrid = document.createElement('div');
      laneColsGrid.className = 'tb-swimlane-cols';
      const laneCols = new Map();
      for (const colDef of BOARD_COLUMNS) {
        const colBox = document.createElement('div');
        colBox.className = 'tb-lane-col';
        colBox.dataset.column = colDef.id;
        const cHead = document.createElement('div');
        cHead.className = 'tb-lane-col-head';
        const cLbl = document.createElement('span');
        cLbl.textContent = colDef.label;
        const cNum = document.createElement('span');
        cNum.className = 'tb-lane-col-num';
        cHead.append(cLbl, cNum);
        const cList = document.createElement('div');
        cList.className = 'tb-column-list';
        cList.dataset.columnList = colDef.id;
        colBox.append(cHead, cList);
        laneColsGrid.append(colBox);
        laneCols.set(colDef.id, { colBox, cNum, cList });
      }

      laneEl.append(laneHead, laneColsGrid);
      laneEl._titleEl = laneTitle;
      laneEl._projEl = laneProj;
      laneEl._countEl = laneCount;
      laneEl._cols = laneCols;
      swimlaneNodesByConvId.set(laneModel.conversationId, laneEl);
    }

    setTextIfChanged(laneEl._titleEl, laneModel.conversationTitle);
    const showProj = scope === 'all' && Boolean(laneModel.projectName);
    laneEl._projEl.classList.toggle('hidden', !showProj);
    setTextIfChanged(laneEl._projEl, showProj ? laneModel.projectName : '');
    setTextIfChanged(laneEl._countEl, `${laneModel.totalCount} 项`);
    return laneEl;
  }

  const COL_LABEL_BY_ID = Object.fromEntries(BOARD_COLUMNS.map(c => [c.id, c.label]));

  function getOrCreateListRowNode(cardModel, nowMs) {
    const cacheKey = cardModel.cardKey || cardModel.taskId;
    let row = listRowNodesByKey.get(cacheKey);
    if (!row) {
      row = document.createElement('div');
      row.className = 'tb-list-row';
      row.setAttribute('role', 'row');
      row.tabIndex = 0;

      const cStatus = document.createElement('div');
      cStatus.className = 'tb-list-cell';
      const badge = document.createElement('span');
      badge.className = 'tb-badge';
      cStatus.append(badge);

      const cObj = document.createElement('div');
      cObj.className = 'tb-list-cell tb-list-obj-col';
      const objTitle = document.createElement('div');
      objTitle.className = 'tb-list-obj';
      const sub = document.createElement('div');
      sub.className = 'tb-list-sub hidden';
      const sigBox = document.createElement('div');
      sigBox.className = 'tb-card-signals hidden';
      cObj.append(objTitle, sub, sigBox);

      const cConv = document.createElement('div');
      cConv.className = 'tb-list-cell';
      const pr = document.createElement('span');
      pr.className = 'tb-card-proj hidden';
      const convSpan = document.createElement('span');
      convSpan.className = 'tb-list-conv';
      cConv.append(pr, convSpan);

      const cActor = document.createElement('div');
      cActor.className = 'tb-list-cell tb-list-actor';

      const cTime = document.createElement('div');
      cTime.className = 'tb-list-cell tb-list-time';

      const cAct = document.createElement('div');
      cAct.className = 'tb-list-cell tb-list-actions';
      const quickBox = document.createElement('div');
      quickBox.className = 'tb-card-quick-actions';
      const jumpBtn = makeButton({ cls: 'tb-quick-btn', text: '定位', action: 'list-primary-cta' });
      jumpBtn.onclick = e => {
        e.stopPropagation();
        triggerCardPrimaryNavigation(row._cardModel);
      };
      cAct.append(quickBox, jumpBtn);

      row.append(cStatus, cObj, cConv, cActor, cTime, cAct);
      row._badgeEl = badge;
      row._objEl = objTitle;
      row._subEl = sub;
      row._sigEl = sigBox;
      row._projEl = pr;
      row._convEl = convSpan;
      row._actorEl = cActor;
      row._timeEl = cTime;
      row._quickBox = quickBox;
      row._jumpBtn = jumpBtn;

      row.onclick = e => {
        if (e.target.closest('button')) return;
        openDetailDrawer(row._cardModel);
      };
      row.onkeydown = e => {
        if (e.target !== row) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDetailDrawer(row._cardModel);
        }
      };
      listRowNodesByKey.set(cacheKey, row);
    }

    row._cardModel = cardModel;
    row.dataset.cardKey = cacheKey;
    row.dataset.taskId = cardModel.taskId || '';
    row.dataset.column = cardModel.column;
    row.dataset.attentionCategory = cardModel.attentionCategory || '';
    row.dataset.cancelled = cardModel.isCancelled ? 'true' : 'false';
    setClassIfChanged(
      row,
      `tb-list-row${openDetailCardKey === cacheKey ? ' is-selected' : ''}${cardModel.isCancelled ? ' is-cancelled' : ''}`,
    );

    setClassIfChanged(row._badgeEl, `tb-badge ${cardModel.badgeTone || 'neutral'}`);
    setTextIfChanged(row._badgeEl, cardModel.badgeText || COL_LABEL_BY_ID[cardModel.column] || '');
    setTextIfChanged(row._objEl, cardModel.objectiveText);

    const actionText = String(cardModel.actionText || '').trim();
    row._subEl.classList.toggle('hidden', !actionText);
    setTextIfChanged(row._subEl, actionText);
    syncSignalsRow(row._sigEl, cardModel);

    const showProj = scope === 'all' && Boolean(cardModel.projectName);
    row._projEl.classList.toggle('hidden', !showProj);
    setTextIfChanged(row._projEl, showProj ? cardModel.projectName : '');
    setTextIfChanged(row._convEl, cardModel.conversationTitle);
    setTextIfChanged(row._actorEl, cardModel.actorText);

    const tInfo = computeCardTimeBadge(cardModel, nowMs);
    setTextIfChanged(row._timeEl, tInfo.text || '—');

    syncCardQuickActions(row._quickBox, cardModel);
    const isAttnCta = Boolean(cardModel.column === 'attention' && cardModel.primaryActionLabel);
    setClassIfChanged(row._jumpBtn, isAttnCta ? 'tb-card-cta-btn' : 'tb-quick-btn');
    const jumpSpan = row._jumpBtn.querySelector('span');
    setTextIfChanged(jumpSpan || row._jumpBtn, cardModel.primaryActionLabel || '定位');
    return row;
  }

  function renderListView(model) {
    const cards = model.flatCards || [];
    const liveKeys = new Set(cards.map(c => c.cardKey || c.taskId));
    for (const [k, node] of listRowNodesByKey.entries()) {
      if (!liveKeys.has(k)) {
        node.remove();
        listRowNodesByKey.delete(k);
      }
    }
    if (!cards.length) {
      reconcileChildren(listRowsWrap, []);
      return;
    }
    const nowMs = Date.now();
    const desiredRows = cards.map(c => getOrCreateListRowNode(c, nowMs));
    reconcileChildren(listRowsWrap, desiredRows);
  }

  function renderAttentionBar(model) {
    const breakdown = model.summary?.attentionBreakdown || {};
    const totalAttn = model.summary?.attention || 0;
    attentionBar.classList.remove('hidden');

    const visibleCats = ATTENTION_CATEGORIES.filter(cat => (breakdown[cat.id] || 0) > 0 || attentionFilter === cat.id);
    const isQuiet = totalAttn === 0 && attentionFilter === 'all';
    attentionBar.classList.toggle('is-quiet', isQuiet);
    attentionBarTitle.classList.toggle('hidden', isQuiet);
    attentionQuietEl.classList.toggle('hidden', !isQuiet);
    attentionBarPills.classList.toggle('hidden', isQuiet);
    attentionClearBtn.classList.toggle('hidden', attentionFilter === 'all');

    if (!isQuiet) {
      setTextIfChanged(attentionBarTitle, totalAttn > 0 ? `需要我处理 (${totalAttn})` : '需要我处理');
    }

    if (isQuiet) {
      reconcileChildren(attentionBarPills, []);
      return;
    }

    const desiredPills = visibleCats.map(cat => {
      let pill = attentionPillNodes.get(cat.id);
      if (!pill) {
        pill = document.createElement('button');
        pill.type = 'button';
        pill.dataset.attentionFilter = cat.id;
        const lbl = document.createElement('span');
        lbl.className = 'tb-attn-pill-lbl';
        const cnt = document.createElement('span');
        cnt.className = 'tb-attn-pill-num';
        pill.append(lbl, cnt);
        pill._lblEl = lbl;
        pill._numEl = cnt;
        pill.onclick = () => {
          attentionFilter = attentionFilter === cat.id ? 'all' : cat.id;
          if (attentionFilter !== 'all' && columnFilter !== 'all' && columnFilter !== 'attention') {
            columnFilter = 'all';
          }
          renderBoard();
        };
        attentionPillNodes.set(cat.id, pill);
      }
      const n = breakdown[cat.id] || 0;
      const isActive = attentionFilter === cat.id;
      setClassIfChanged(pill, `tb-attn-pill tone-${cat.tone || 'warn'}${isActive ? ' active' : ''}`);
      pill.setAttribute('aria-pressed', String(isActive));
      setTextIfChanged(pill._lblEl, cat.label);
      setTextIfChanged(pill._numEl, String(n));
      return pill;
    });
    reconcileChildren(attentionBarPills, desiredPills);
  }

  function renderLiveChatsStrip() {
    const activeCount = activeConversations.length;
    liveChatCountPill.textContent = activeCount > 0 ? String(activeCount) : '';
    liveChatCountPill.classList.toggle('hidden', activeCount === 0);
    btnLiveChats.classList.toggle('active', showLiveChats);
    btnLiveChats.setAttribute('aria-pressed', String(showLiveChats));

    if (!showLiveChats) {
      liveChatsStrip.classList.add('hidden');
      return;
    }
    liveChatsStrip.classList.remove('hidden');
    if (!activeCount) {
      const emptyNote = document.createElement('div');
      emptyNote.className = 'tb-live-chats-empty';
      emptyNote.textContent = '当前没有正在回复或排队的直连主会话';
      liveChatsStrip.replaceChildren(emptyNote);
      return;
    }

    const head = document.createElement('div');
    head.className = 'tb-live-chats-head';
    head.textContent = `活跃主会话（${activeCount}）`;
    const list = document.createElement('div');
    list.className = 'tb-live-chats-list';
    for (const c of activeConversations) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'tb-live-chat-chip';
      const dot = document.createElement('span');
      dot.className = `tb-live-dot${c.isReplying ? '' : ' is-queued'}`;
      const title = document.createElement('span');
      title.className = 'tb-live-chat-title';
      title.textContent = c.title;
      const meta = document.createElement('span');
      meta.className = 'tb-live-chat-meta';
      const statusParts = [];
      if (c.isReplying) {
        statusParts.push(c.startedAt ? `回复中 ${formatDurationMs(Date.now() - c.startedAt)}` : '回复中');
      }
      if (c.queueCount > 0) statusParts.push(`${c.queueCount} 条排队`);
      meta.textContent = statusParts.join(' · ') || '活跃';
      chip.append(dot, title, meta);
      chip.onclick = () => hostApi.navigateToConversation?.(c.id);
      list.append(chip);
    }
    liveChatsStrip.replaceChildren(head, list);
  }

  function syncAgentFilterOptions(agents) {
    const prev = agentFilter;
    const sig = agents.map(a => `${a.id}:${a.label}`).join('|');
    if (agentSelect.dataset.sig === sig) return;
    agentSelect.dataset.sig = sig;
    const opts = [];
    const allOpt = document.createElement('option');
    allOpt.value = 'all';
    allOpt.textContent = '全部执行者';
    opts.push(allOpt);
    for (const a of agents) {
      const opt = document.createElement('option');
      opt.value = a.id;
      opt.textContent = a.label;
      opts.push(opt);
    }
    agentSelect.replaceChildren(...opts);
    if (agents.some(a => a.id === prev)) {
      agentSelect.value = prev;
    } else {
      agentFilter = 'all';
      agentSelect.value = 'all';
    }
  }

  function ensureRunningTickLoop(hasTickingRunning) {
    const visible = root.isConnected && root.offsetParent !== null;
    if (visible && hasTickingRunning && !tickTimer) {
      tickTimer = setInterval(() => {
        if (destroyed || root.offsetParent === null) return;
        const nowMs = Date.now();
        for (const card of cardNodesByKey.values()) {
          if (card.isConnected && card.dataset.column === 'running' && card._cardModel?.isTickingRunning !== false) {
            updateCardTimeNode(card, nowMs);
          }
        }
        if (viewMode === 'list') {
          for (const row of listRowNodesByKey.values()) {
            if (row.isConnected && row._cardModel?.column === 'running' && row._cardModel?.isTickingRunning !== false && row._timeEl) {
              setTextIfChanged(row._timeEl, computeCardTimeBadge(row._cardModel, nowMs).text || '—');
            }
          }
        }
      }, 1000);
    } else if ((!visible || !hasTickingRunning) && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function syncDrawerWithLatestModel(model) {
    if (!openDetailCardKey) return;
    const pool = model?.scopedCards || model?.flatCards || [];
    const updatedCard = pool.find(c => c.cardKey === openDetailCardKey) || null;
    if (!updatedCard) {
      closeDetailDrawer({ restoreFocus: false });
      return;
    }
    const nextRunId = updatedCard.runId || null;
    const nextTaskId = updatedCard.isWorkCard ? null : (updatedCard.taskId || null);
    const nextRoundNo = Number(updatedCard.latestRoundNo || 1);
    const nextRetryCount = Number(updatedCard.retryCount || 0);

    if (nextRunId !== openDetailRunId || nextTaskId !== openDetailTaskId) {
      openDetailRunId = nextRunId;
      openDetailTaskId = nextTaskId;
      openDetailWorkId = updatedCard.workId || null;
      openDetailIsWorkCard = Boolean(updatedCard.isWorkCard);
      openDetailRoundNo = nextRoundNo;
      openDetailRetryCount = nextRetryCount;
      void loadDrawerDetails(updatedCard, { reset: true });
      return;
    }

    if (nextRoundNo !== openDetailRoundNo || nextRetryCount !== openDetailRetryCount) {
      openDetailRoundNo = nextRoundNo;
      openDetailRetryCount = nextRetryCount;
      void loadDrawerDetails(updatedCard, { reset: false, silent: true });
      return;
    }

    renderDetailDrawer(updatedCard);
  }

  function buildFuzzyMatcher() {
    if (!query || typeof window.Fuse !== 'function' || !lastSnapshot) return null;
    return (card, q) => {
      const hay = [
        { text: card.objectiveText },
        { text: card.conversationTitle },
        { text: card.projectName },
        { text: card.actorText },
        { text: card.branch },
        { text: card.badgeText },
        { text: card.actionText },
      ].filter(x => x.text);
      const fuse = new window.Fuse(hay, { keys: ['text'], threshold: 0.35, ignoreLocation: true });
      return fuse.search(q).length > 0;
    };
  }

  function syncAutopilotButton() {
    btnAutopilot.classList.toggle('active', autopilotEnabled);
    btnAutopilot.setAttribute('aria-pressed', autopilotEnabled ? 'true' : 'false');
    btnAutopilot.title = autopilotEnabled
      ? '无人值守已开启：自动放行权限、无冲突时自动本地合并并自动验收交付（永不 git push），点击关闭'
      : '无人值守（免审批托管）：仅负责发起任务等待完成，点击开启';
  }

  function getReviewContextSig() {
    return JSON.stringify({
      scopeKey: getContextKey(hostContext, scope),
      viewMode,
      query: String(query || '').trim(),
      agentFilter,
      kindFilter,
      columnFilter,
      attentionFilter,
      hideDone,
    });
  }

  function collectReviewableAttentionCards(attentionCards = []) {
    return (Array.isArray(attentionCards) ? attentionCards : []).filter(
      card => card && card.column === 'attention' && card.isLatestRun !== false && Boolean(card.cardKey || card.taskId),
    );
  }

  function openNextReviewableAttentionCard() {
    if (!lastViewModel || viewMode !== 'board') return;
    const attentionColHidden = columnFilter !== 'all' && columnFilter !== 'attention';
    const attentionCards = attentionColHidden ? [] : (lastViewModel.columns?.attention || []);
    const reviewables = collectReviewableAttentionCards(attentionCards);
    const currentSig = getReviewContextSig();
    if (reviewContextSig !== currentSig) {
      reviewCursorCardKey = null;
      reviewContextSig = currentSig;
    }
    if (!reviewables.length) {
      reviewCursorCardKey = null;
      reviewReturnCardKey = null;
      renderBoard();
      return;
    }
    const prevIdx = reviewCursorCardKey
      ? reviewables.findIndex(c => (c.cardKey || c.taskId) === reviewCursorCardKey)
      : -1;
    const nextIdx = prevIdx >= 0 ? (prevIdx + 1) % reviewables.length : 0;
    const targetCard = reviewables[nextIdx];
    const targetKey = targetCard.cardKey || targetCard.taskId;
    reviewCursorCardKey = targetKey;
    reviewContextSig = currentSig;
    const cardEl = cardNodesByKey.get(targetKey);
    if (cardEl && cardEl.isConnected) {
      try { cardEl.scrollIntoView({ block: 'nearest' }); } catch {}
    }
    openDetailDrawer(targetCard, { fromReview: true });
    renderBoard();
  }

  function closeDrawerAndRestorePosition() {
    closeDetailDrawer({ restoreFocus: true });
  }

  function syncScopeButtons() {
    btnScopeAll.classList.toggle('active', scope === 'all');
    btnScopeProject.classList.toggle('active', scope === 'project');
    btnScopeConv.classList.toggle('active', scope === 'conversation');
  }

  function captureFocusAndScroll() {
    const scrollSnapshot = {
      body: body.scrollTop,
      swimlanes: swimlanesWrap.scrollTop,
      list: listViewWrap.scrollTop,
      cols: new Map(),
    };
    for (const [id, slot] of columnNodes.entries()) {
      scrollSnapshot.cols.set(id, slot.listEl.scrollTop);
    }

    let focusSnapshot = null;
    const ae = document.activeElement;
    if (ae && root.contains(ae) && !drawerEl.contains(ae) && !modalBackdrop.contains(ae)) {
      if (ae.classList.contains('tb-card') && ae.dataset.cardKey) {
        focusSnapshot = { kind: 'card', key: ae.dataset.cardKey };
      } else if (ae.classList.contains('tb-list-row') && ae.dataset.cardKey) {
        focusSnapshot = { kind: 'list-row', key: ae.dataset.cardKey };
      } else if (ae.dataset.attentionFilter) {
        focusSnapshot = { kind: 'attn-pill', id: ae.dataset.attentionFilter };
      } else if (ae.closest('.tb-card') && ae.dataset.action) {
        focusSnapshot = { kind: 'card-btn', key: ae.closest('.tb-card').dataset.cardKey, action: ae.dataset.action };
      }
    }
    return { scrollSnapshot, focusSnapshot };
  }

  function restoreFocusAndScroll(savedState) {
    if (!savedState) return;
    const { scrollSnapshot, focusSnapshot } = savedState;
    if (scrollSnapshot) {
      if (body.scrollTop !== scrollSnapshot.body) body.scrollTop = scrollSnapshot.body;
      if (swimlanesWrap.scrollTop !== scrollSnapshot.swimlanes) swimlanesWrap.scrollTop = scrollSnapshot.swimlanes;
      if (listViewWrap.scrollTop !== scrollSnapshot.list) listViewWrap.scrollTop = scrollSnapshot.list;
      for (const [id, top] of scrollSnapshot.cols.entries()) {
        const slot = columnNodes.get(id);
        if (slot && slot.listEl.scrollTop !== top) slot.listEl.scrollTop = top;
      }
    }
    if (focusSnapshot && (!root.contains(document.activeElement) || document.activeElement === document.body)) {
      let target = null;
      if (focusSnapshot.kind === 'card') {
        target = cardNodesByKey.get(focusSnapshot.key);
      } else if (focusSnapshot.kind === 'list-row') {
        target = listRowNodesByKey.get(focusSnapshot.key);
      } else if (focusSnapshot.kind === 'attn-pill') {
        target = attentionPillNodes.get(focusSnapshot.id);
      } else if (focusSnapshot.kind === 'card-btn') {
        const c = cardNodesByKey.get(focusSnapshot.key);
        target = c?.querySelector(`button[data-action="${focusSnapshot.action}"]`) || c;
      }
      if (target && target.isConnected && typeof target.focus === 'function') {
        try { target.focus({ preventScroll: true }); } catch {}
      }
    }
  }

  function renderBoard() {
    if (destroyed) return;
    const savedUiState = captureFocusAndScroll();
    hostContext = hostApi.getContext ? hostApi.getContext() : hostContext;
    if (typeof hostContext?.autopilotMode === 'boolean') {
      autopilotEnabled = hostContext.autopilotMode;
    }
    syncAutopilotButton();

    syncScopeButtons();

    btnViewBoard.classList.toggle('active', viewMode === 'board');
    btnSwimlane.classList.toggle('active', viewMode === 'swimlane');
    btnSwimlane.setAttribute('aria-pressed', String(viewMode === 'swimlane'));
    btnViewList.classList.toggle('active', viewMode === 'list');

    btnHideDone.classList.toggle('active', hideDone);
    btnHideDone.setAttribute('aria-pressed', String(hideDone));
    searchClearBtn.classList.toggle('hidden', !query);

    const model = buildBoardViewModel(lastSnapshot, {
      scope,
      activeConversationId: hostContext.activeConversationId || null,
      swimlane: viewMode === 'swimlane',
      query,
      agentFilter,
      kindFilter,
      hideDone,
      columnFilter,
      attentionFilter,
      fuzzyMatch: buildFuzzyMatcher(),
    });
    lastViewModel = model;

    // Header subline & KPI pills
    const projLabel = lastSnapshot?.projectName || hostContext.projectName || '当前项目';
    const activeTitle = hostContext.activeConversationTitle || '未选择会话';
    const scopeSummary = scope === 'all'
      ? '全部项目总览'
      : (scope === 'conversation'
          ? `会话视图：${activeTitle}`
          : `项目：${projLabel}${hostContext.activeConversationId ? ` · 当前会话：${activeTitle}` : ''}`);
    const countText = model.filteredCount !== model.totalCount
      ? `显示 ${model.filteredCount} / ${model.totalCount} 项任务`
      : `共 ${model.totalCount} 项任务`;
    const sublineText = `${scopeSummary} · ${countText}`;
    setTextIfChanged(subline, sublineText);
    if (subline.title !== sublineText) subline.title = sublineText;

    for (const [colId, btn] of kpiButtons.entries()) {
      const cnt = model.summary[colId] ?? 0;
      setTextIfChanged(btn._numEl, String(cnt));
      btn.classList.toggle('active', columnFilter === colId);
      if (colId === 'attention') btn.classList.toggle('has-attention', cnt > 0);
    }
    if (model.summary.todayDone > 0) {
      todayBadge.textContent = `今日完成 ${model.summary.todayDone}`;
      todayBadge.classList.remove('hidden');
    } else {
      todayBadge.classList.add('hidden');
    }

    syncAgentFilterOptions(model.filterOptions.agents);
    renderAttentionBar(model);
    renderLiveChatsStrip();

    // Remove card nodes no longer present in the scoped model
    const scopedCardKeys = new Set(model.flatCards.map(c => c.cardKey || c.taskId));
    for (const [k, node] of cardNodesByKey.entries()) {
      if (!scopedCardKeys.has(k)) {
        node.remove();
        cardNodesByKey.delete(k);
      }
    }

    const isFiltered = Boolean(
      query.trim()
      || agentFilter !== 'all'
      || kindFilter !== 'all'
      || columnFilter !== 'all'
      || attentionFilter !== 'all'
      || hideDone,
    );

    const currentReviewSig = getReviewContextSig();
    if (reviewContextSig !== currentReviewSig) {
      reviewCursorCardKey = null;
      reviewReturnCardKey = null;
      drawerOpenedFromReview = false;
      reviewContextSig = currentReviewSig;
    }

    if (viewMode === 'list') {
      columnsGrid.classList.add('hidden');
      columnsGrid.classList.remove('is-empty-backdrop');
      boardEmptyEl.classList.remove('is-overlay');
      swimlanesWrap.classList.add('hidden');
      const hasRows = model.flatCards.length > 0;
      listViewWrap.classList.toggle('hidden', !hasRows);
      boardEmptyEl.classList.toggle('hidden', hasRows);
      if (hasRows) renderListView(model);
      else updateEmptyState(model.totalCount === 0, isFiltered);
    } else if (viewMode === 'swimlane') {
      columnsGrid.classList.add('hidden');
      columnsGrid.classList.remove('is-empty-backdrop');
      boardEmptyEl.classList.remove('is-overlay');
      listViewWrap.classList.add('hidden');
      swimlanesWrap.classList.toggle('hidden', model.swimlanes.length === 0);
      boardEmptyEl.classList.toggle('hidden', model.swimlanes.length > 0);
      if (model.swimlanes.length === 0) updateEmptyState(model.totalCount === 0, isFiltered);

      const liveConvIds = new Set(model.swimlanes.map(l => l.conversationId));
      for (const [cid, lNode] of swimlaneNodesByConvId.entries()) {
        if (!liveConvIds.has(cid)) {
          lNode.remove();
          swimlaneNodesByConvId.delete(cid);
        }
      }

      const desiredLanes = model.swimlanes.map(lane => {
        const laneEl = getOrCreateSwimlaneNode(lane);
        for (const colDef of BOARD_COLUMNS) {
          const laneCol = laneEl._cols.get(colDef.id);
          const cards = lane.columns[colDef.id] || [];
          setTextIfChanged(laneCol.cNum, String(cards.length));
          const nodes = cards.map(c => getOrCreateCardNode(c));
          reconcileChildren(laneCol.cList, nodes);
        }
        return laneEl;
      });
      reconcileChildren(swimlanesWrap, desiredLanes);
    } else {
      swimlanesWrap.classList.add('hidden');
      listViewWrap.classList.add('hidden');
      columnsGrid.classList.remove('hidden');

      const isBoardEmpty = model.totalCount === 0 || model.filteredCount === 0;
      columnsGrid.classList.toggle('is-empty-backdrop', isBoardEmpty);
      boardEmptyEl.classList.toggle('is-overlay', isBoardEmpty);
      boardEmptyEl.classList.toggle('hidden', !isBoardEmpty);
      if (isBoardEmpty) {
        updateEmptyState(model.totalCount === 0, model.totalCount > 0 && model.filteredCount === 0);
      }

      for (const colDef of BOARD_COLUMNS) {
        const colSlot = columnNodes.get(colDef.id);
        const hiddenCol = (hideDone && colDef.id === 'done' && columnFilter !== 'done')
          || (columnFilter !== 'all' && columnFilter !== colDef.id);
        colSlot.colEl.classList.toggle('hidden', hiddenCol);
        if (hiddenCol) continue;

        const allCards = isBoardEmpty ? [] : (model.columns[colDef.id] || []);
        setTextIfChanged(colSlot.colCount, String(allCards.length));

        if (colDef.id === 'attention' && colSlot.reviewBtn) {
          const reviewables = collectReviewableAttentionCards(allCards);
          if (!reviewables.length) {
            reviewCursorCardKey = null;
            colSlot.reviewBtn.classList.add('hidden');
            delete colSlot.reviewBtn.dataset.reviewCount;
            delete colSlot.reviewBtn.dataset.reviewCursor;
          } else {
            const curIdx = reviewCursorCardKey
              ? reviewables.findIndex(c => (c.cardKey || c.taskId) === reviewCursorCardKey)
              : -1;
            if (curIdx < 0 && reviewCursorCardKey) {
              // Previously reviewed card was removed by live refresh — clear cursor safely without jumping or stealing focus
              reviewCursorCardKey = null;
            }
            colSlot.reviewBtn.classList.remove('hidden');
            colSlot.reviewBtn.dataset.reviewCount = String(reviewables.length);
            colSlot.reviewBtn.dataset.reviewCursor = reviewCursorCardKey || '';
            const btnLabel = curIdx >= 0
              ? `逐项查看 (${curIdx + 1}/${reviewables.length})`
              : `逐项查看 (${reviewables.length})`;
            setTextIfChanged(colSlot.reviewBtn, btnLabel);
            colSlot.reviewBtn.title = curIdx >= 0
              ? `当前第 ${curIdx + 1}/${reviewables.length} 项，点击查看下一条待处理详情`
              : `按当前顺序逐项查看 ${reviewables.length} 条待处理详情（不自动执行）`;
            colSlot.reviewBtn.onclick = () => openNextReviewableAttentionCard();
          }
        }

        let visibleCards = allCards;
        let foldedCount = 0;
        if (colDef.id === 'done' && !showAllDone && allCards.length > DONE_FOLD_LIMIT) {
          visibleCards = allCards.slice(0, DONE_FOLD_LIMIT);
          foldedCount = allCards.length - DONE_FOLD_LIMIT;
        }

        const cardNodes = visibleCards.map(c => getOrCreateCardNode(c));
        if (cardNodes.length > 0) {
          colSlot.emptyEl.classList.add('hidden');
          reconcileChildren(colSlot.listEl, cardNodes);
        } else if (isBoardEmpty) {
          colSlot.emptyEl.classList.add('hidden');
          reconcileChildren(colSlot.listEl, []);
        } else {
          colSlot.emptyEl.classList.remove('hidden');
          reconcileChildren(colSlot.listEl, [colSlot.emptyEl]);
        }

        if (colDef.id === 'done' && allCards.length > DONE_FOLD_LIMIT) {
          colSlot.colFoot.classList.remove('hidden');
          const toggleFoldBtn = makeButton({
            cls: 'tb-fold-btn',
            text: showAllDone ? `收起更早已完成 (保留最新 ${DONE_FOLD_LIMIT} 条)` : `展开更早已完成 (+${foldedCount})`,
            action: 'toggle-all-done',
          });
          toggleFoldBtn.onclick = () => {
            showAllDone = !showAllDone;
            renderBoard();
          };
          colSlot.colFoot.replaceChildren(toggleFoldBtn);
        } else {
          colSlot.colFoot.classList.add('hidden');
          if (colSlot.colFoot.childNodes.length) colSlot.colFoot.replaceChildren();
        }
      }
    }

    ensureRunningTickLoop((model.summary.tickingRunning ?? model.summary.running) > 0);
    if (openDetailCardKey) syncDrawerWithLatestModel(model);
    restoreFocusAndScroll(savedUiState);
  }

  function updateEmptyState(trulyEmpty, isFiltered) {
    if (trulyEmpty) {
      emptyTitle.textContent = scope === 'conversation' ? '当前会话暂无委派任务' : '当前范围内暂无任务记录';
      emptyDesc.textContent = '点击下方按钮直接发起委派，或返回对话让 Orca 拆解工程任务；各 Agent 的进展、审批与验收将在此实时呈现。';
      emptyCtaCreate.classList.remove('hidden');
      emptyCtaClear.classList.add('hidden');
    } else if (isFiltered) {
      const catMeta = ATTENTION_CATEGORIES.find(c => c.id === attentionFilter);
      emptyTitle.textContent = catMeta ? `当前没有「${catMeta.label}」任务` : '没有符合筛选条件的任务';
      emptyDesc.textContent = catMeta
        ? '点击清除筛选条件即可返回全部任务视图。'
        : '可调整搜索词、执行者、待处理分类或类型筛选，或点击清除所有筛选条件。';
      emptyCtaCreate.classList.add('hidden');
      emptyCtaClear.classList.remove('hidden');
    }
  }

  // ===== Right-Side Detail Drawer =====
  function createEmptyDrawerData(cardModel = null) {
    return {
      cardKey: cardModel?.cardKey || null,
      runId: cardModel?.runId || null,
      taskId: cardModel && !cardModel.isWorkCard ? (cardModel.taskId || null) : null,
      run: null,
      task: null,
      events: [],
      handoffs: [],
      cursor: 0,
      hasMore: false,
      loadingMore: false,
      pagesLoaded: 0,
      loading: false,
      error: '',
      eventsError: '',
      hasUnloadedLive: false,
    };
  }

  function findLatestCardModel(cardKey) {
    if (!cardKey) return null;
    const pool = lastViewModel?.scopedCards || lastViewModel?.flatCards;
    if (pool) {
      const m = pool.find(c => c.cardKey === cardKey);
      if (m) return m;
    }
    return cardNodesByKey.get(cardKey)?._cardModel || null;
  }

  function updateDrawerJumpBottomButton() {
    if (!openDetailCardKey || drawerTab !== 'logs') {
      drawerScrollFoot.classList.add('hidden');
      return;
    }
    const scrollable = drawerBody.scrollHeight - drawerBody.clientHeight > 40;
    const shouldShow = !drawerFollowBottom && (drawerUnreadCount > 0 || scrollable);
    drawerScrollFoot.classList.toggle('hidden', !shouldShow);
    if (shouldShow) {
      const label = drawerUnreadCount > 0
        ? `回到底部（+${drawerUnreadCount} 条新动态）`
        : '回到底部';
      setTextIfChanged(drawerJumpBottomBtn, label);
    }
  }

  async function fetchDrawerEventPages({ runId, taskId, isWorkCard, startCursor = 0, maxPages = DRAWER_INITIAL_MAX_PAGES, seq }) {
    if (!runId || typeof hostApi.replayRunEvents !== 'function') {
      return { events: [], cursor: startCursor, hasMore: false, pagesLoaded: 0, error: '' };
    }
    const collected = [];
    let cursor = Number(startCursor) || 0;
    let hasMore = false;
    let pagesLoaded = 0;
    const replayOpts = (!isWorkCard && taskId) ? { taskId } : null;

    for (let p = 0; p < maxPages; p += 1) {
      if (destroyed || seq !== drawerSeq) {
        return { aborted: true, events: [], cursor, hasMore: false, pagesLoaded, error: '' };
      }
      let res;
      try {
        res = replayOpts
          ? await hostApi.replayRunEvents(runId, cursor, DRAWER_EVENT_PAGE_LIMIT, replayOpts)
          : await hostApi.replayRunEvents(runId, cursor, DRAWER_EVENT_PAGE_LIMIT);
      } catch (err) {
        return {
          events: collected,
          cursor,
          hasMore: false,
          pagesLoaded,
          error: cleanIpcErr(err, '协作动态加载失败'),
        };
      }
      if (destroyed || seq !== drawerSeq) {
        return { aborted: true, events: [], cursor, hasMore: false, pagesLoaded, error: '' };
      }
      pagesLoaded += 1;
      const pageEvents = Array.isArray(res?.events) ? res.events : [];
      if (pageEvents.length > 0) collected.push(...pageEvents);
      const lastSeq = pageEvents.reduce((acc, ev) => {
        const s = Number(ev?.seq);
        return Number.isFinite(s) && s > acc ? s : acc;
      }, cursor);
      const resCursor = Number(res?.cursor);
      const nextCursor = Number.isFinite(resCursor) && resCursor > cursor ? resCursor : lastSeq;
      const pageHasMore = typeof res?.hasMore === 'boolean'
        ? res.hasMore
        : (pageEvents.length >= DRAWER_EVENT_PAGE_LIMIT);

      if (!pageHasMore || pageEvents.length === 0 || nextCursor <= cursor) {
        cursor = nextCursor;
        hasMore = false;
        break;
      }
      cursor = nextCursor;
      hasMore = true;
    }

    return { events: collected, cursor, hasMore, pagesLoaded, error: '' };
  }

  async function loadDrawerDetails(cardModel, { reset = true, silent = false } = {}) {
    if (!cardModel) return;
    const seq = ++drawerSeq;
    const targetKey = cardModel.cardKey;
    const targetRunId = cardModel.runId || null;
    const targetTaskId = cardModel.isWorkCard ? null : (cardModel.taskId || null);
    const isWorkCard = Boolean(cardModel.isWorkCard);

    if (reset) {
      drawerDetailData = { ...createEmptyDrawerData(cardModel), loading: true };
      drawerActionsBar.replaceChildren();
      drawerActionsBar.classList.add('hidden');
      renderDetailDrawer(cardModel);
    } else if (!silent) {
      drawerDetailData = { ...drawerDetailData, loading: true, error: '', eventsError: '' };
      renderDetailDrawer(cardModel);
    }

    const startCursor = reset ? 0 : (drawerDetailData.cardKey === targetKey ? drawerDetailData.cursor : 0);
    const maxPages = reset ? DRAWER_INITIAL_MAX_PAGES : DRAWER_LOAD_MORE_MAX_PAGES;
    let loadErr = '';

    try {
      const [runRes, taskRes, eventsOut, handoffsRes] = await Promise.all([
        targetRunId && typeof hostApi.getRunDetail === 'function'
          ? hostApi.getRunDetail(targetRunId).catch(err => { loadErr = cleanIpcErr(err, '加载运行详情失败'); return null; })
          : null,
        cardModel.taskId && typeof hostApi.getTaskStatus === 'function'
          ? hostApi.getTaskStatus(cardModel.taskId).catch(() => null)
          : null,
        fetchDrawerEventPages({ runId: targetRunId, taskId: targetTaskId, isWorkCard, startCursor, maxPages, seq }),
        cardModel.workId && typeof hostApi.listWorkHandoffs === 'function'
          ? hostApi.listWorkHandoffs(cardModel.workId).catch(() => [])
          : [],
      ]);

      if (
        destroyed
        || seq !== drawerSeq
        || eventsOut?.aborted
        || openDetailCardKey !== targetKey
        || openDetailRunId !== targetRunId
      ) {
        return;
      }

      const scopeFilter = { runId: targetRunId, taskId: targetTaskId, isWorkCard };
      const prevEvents = (!reset && drawerDetailData.cardKey === targetKey) ? drawerDetailData.events : [];
      const mergedEvents = filterAndDedupEvents(prevEvents, eventsOut?.events || [], scopeFilter);
      const nextCursor = Math.max(startCursor, Number(eventsOut?.cursor) || 0);

      drawerDetailData = {
        cardKey: targetKey,
        runId: targetRunId,
        taskId: targetTaskId,
        run: runRes || (!reset ? drawerDetailData.run : null),
        task: taskRes || (!reset ? drawerDetailData.task : null),
        events: mergedEvents,
        handoffs: Array.isArray(handoffsRes) ? handoffsRes : (!reset ? drawerDetailData.handoffs : []),
        cursor: nextCursor,
        hasMore: Boolean(eventsOut?.hasMore),
        loadingMore: false,
        pagesLoaded: (reset ? 0 : drawerDetailData.pagesLoaded) + (eventsOut?.pagesLoaded || 0),
        loading: false,
        error: loadErr,
        eventsError: eventsOut?.error || '',
        hasUnloadedLive: false,
      };
      renderDetailDrawer(findLatestCardModel(targetKey) || cardModel);
    } catch (err) {
      if (destroyed || seq !== drawerSeq || openDetailCardKey !== targetKey || openDetailRunId !== targetRunId) return;
      drawerDetailData = {
        ...drawerDetailData,
        loading: false,
        loadingMore: false,
        error: cleanIpcErr(err, '加载详情失败'),
      };
      renderDetailDrawer(findLatestCardModel(targetKey) || cardModel);
    }
  }

  async function loadMoreDrawerEvents() {
    if (!openDetailCardKey || drawerDetailData.loading || drawerDetailData.loadingMore || !drawerDetailData.hasMore) return;
    const cardModel = findLatestCardModel(openDetailCardKey);
    if (!cardModel) return;
    const seq = drawerSeq;
    const targetKey = cardModel.cardKey;
    const targetRunId = cardModel.runId || null;
    const targetTaskId = cardModel.isWorkCard ? null : (cardModel.taskId || null);
    const isWorkCard = Boolean(cardModel.isWorkCard);

    drawerDetailData = { ...drawerDetailData, loadingMore: true, eventsError: '' };
    renderDetailDrawer(cardModel);

    const out = await fetchDrawerEventPages({
      runId: targetRunId,
      taskId: targetTaskId,
      isWorkCard,
      startCursor: drawerDetailData.cursor,
      maxPages: DRAWER_LOAD_MORE_MAX_PAGES,
      seq,
    });
    if (destroyed || seq !== drawerSeq || out?.aborted || openDetailCardKey !== targetKey || openDetailRunId !== targetRunId) {
      return;
    }
    const merged = filterAndDedupEvents(drawerDetailData.events, out.events || [], {
      runId: targetRunId,
      taskId: targetTaskId,
      isWorkCard,
    });
    drawerDetailData = {
      ...drawerDetailData,
      events: merged,
      cursor: Math.max(drawerDetailData.cursor, Number(out.cursor) || 0),
      hasMore: Boolean(out.hasMore),
      loadingMore: false,
      pagesLoaded: drawerDetailData.pagesLoaded + (out.pagesLoaded || 0),
      eventsError: out.error || '',
      hasUnloadedLive: Boolean(out.hasMore && drawerDetailData.hasUnloadedLive),
    };
    renderDetailDrawer(findLatestCardModel(targetKey) || cardModel, { preserveScroll: true });
  }

  function scheduleDrawerSilentRefresh() {
    if (destroyed || !openDetailCardKey || drawerSilentRefreshTimer) return;
    drawerSilentRefreshTimer = setTimeout(() => {
      drawerSilentRefreshTimer = null;
      if (destroyed || !openDetailCardKey || drawerDetailData.loading) return;
      const cm = findLatestCardModel(openDetailCardKey);
      if (cm) void loadDrawerDetails(cm, { reset: false, silent: true });
    }, 180);
  }

  function scheduleDrawerLiveRender() {
    if (destroyed || !openDetailCardKey || drawerLiveRenderTimer) return;
    drawerLiveRenderTimer = setTimeout(() => {
      drawerLiveRenderTimer = null;
      if (destroyed || !openDetailCardKey) return;
      const cm = findLatestCardModel(openDetailCardKey);
      if (cm) renderDetailDrawer(cm);
    }, 60);
  }

  function handleDrawerLiveEvent(evt) {
    if (destroyed || !openDetailCardKey || !evt) return;
    const scopeFilter = {
      runId: openDetailRunId,
      taskId: openDetailTaskId,
      isWorkCard: openDetailIsWorkCard,
    };
    if (!eventMatchesDrawerScope(evt, scopeFilter)) return;

    const isLifecycle = [
      'task.updated',
      'task.question_requested',
      'task.question_answered',
      'task.question_resolved',
      'task.control_followup_queued',
      'task.control_followup_delivered',
      'task.control_followup_failed',
      'task.control_pause_requested',
      'task.control_paused',
      'task.control_resumed',
      'task.quota_waiting',
      'task.quota_resuming',
      'task.quota_wait_cleared',
      'approval.requested',
      'approval.resolved',
      'delivery.updated',
      'handoff.updated',
      'workflow.updated',
      'test.finished',
    ].includes(evt.type);

    if (!drawerDetailData.loading) {
      if (drawerDetailData.hasMore) {
        drawerDetailData = { ...drawerDetailData, hasUnloadedLive: true };
        if (drawerTab === 'logs') scheduleDrawerLiveRender();
      } else {
        const beforeLen = drawerDetailData.events.length;
        const merged = filterAndDedupEvents(drawerDetailData.events, [evt], scopeFilter);
        if (merged.length > beforeLen) {
          const evSeq = Number(evt.seq);
          const nextCursor = Number.isFinite(evSeq) && evSeq > drawerDetailData.cursor ? evSeq : drawerDetailData.cursor;
          drawerDetailData = {
            ...drawerDetailData,
            events: merged,
            cursor: nextCursor,
          };
          if (drawerTab === 'logs' && !drawerFollowBottom) {
            drawerUnreadCount += 1;
          }
          if (evt.type === 'message.delta') {
            scheduleDrawerLiveRender();
          } else {
            const cm = findLatestCardModel(openDetailCardKey);
            if (cm) renderDetailDrawer(cm);
          }
        }
      }
    }

    if (isLifecycle) {
      scheduleDrawerSilentRefresh();
    }
  }

  function openDetailDrawer(cardModel, { fromReview = false } = {}) {
    if (!cardModel) return;
    const isSameCard = openDetailCardKey === cardModel.cardKey && openDetailRunId === (cardModel.runId || null);

    // Strictly isolate review-entry return target vs normal detail-entry return target
    if (fromReview) {
      reviewReturnCardKey = cardModel.cardKey || cardModel.taskId || null;
      drawerOpenedFromReview = true;
      drawerReturnFocusEl = cardNodesByKey.get(reviewReturnCardKey) || listRowNodesByKey.get(reviewReturnCardKey) || null;
    } else {
      reviewReturnCardKey = null;
      drawerOpenedFromReview = false;
      const activeEl = document.activeElement;
      if (activeEl && root.contains(activeEl) && !drawerEl.contains(activeEl)) {
        drawerReturnFocusEl = activeEl;
      } else {
        drawerReturnFocusEl = cardNodesByKey.get(cardModel.cardKey) || listRowNodesByKey.get(cardModel.cardKey) || null;
      }
    }

    openDetailCardKey = cardModel.cardKey;
    openDetailRunId = cardModel.runId || null;
    openDetailTaskId = cardModel.isWorkCard ? null : (cardModel.taskId || null);
    openDetailWorkId = cardModel.workId || null;
    openDetailIsWorkCard = Boolean(cardModel.isWorkCard);
    openDetailRoundNo = Number(cardModel.latestRoundNo || 1);
    openDetailRetryCount = Number(cardModel.retryCount || 0);

    if (!isSameCard) {
      clearTimeout(drawerSilentRefreshTimer);
      drawerSilentRefreshTimer = null;
      clearTimeout(drawerLiveRenderTimer);
      drawerLiveRenderTimer = null;
      drawerActionMsg = '';
      drawerActionIsError = false;
      drawerReworkOpen = false;
      drawerMergeConfirmTarget = null;
      drawerFollowBottom = true;
      drawerUnreadCount = 0;
      drawerExpandedKeys.clear();
      drawerDetailData = { ...createEmptyDrawerData(cardModel), loading: true };
      drawerActionsBar.replaceChildren();
      drawerActionsBar.classList.add('hidden');
    }

    drawerEl.classList.remove('hidden');
    for (const node of cardNodesByKey.values()) {
      node.classList.toggle('is-selected', node.dataset.cardKey === openDetailCardKey);
    }
    for (const row of listRowNodesByKey.values()) {
      row.classList.toggle('is-selected', row.dataset.cardKey === openDetailCardKey);
    }
    renderDetailDrawer(cardModel);
    void loadDrawerDetails(cardModel, { reset: !isSameCard, silent: isSameCard });
  }

  function closeDetailDrawer({ restoreFocus = true } = {}) {
    if (!openDetailCardKey) return;
    const prevCardKey = openDetailCardKey;
    const wasFromReview = drawerOpenedFromReview;
    const prevReviewKey = reviewReturnCardKey;
    const prevFocusEl = drawerReturnFocusEl;
    openDetailCardKey = null;
    openDetailRunId = null;
    openDetailTaskId = null;
    openDetailWorkId = null;
    openDetailIsWorkCard = false;
    openDetailRoundNo = 1;
    openDetailRetryCount = 0;
    reviewReturnCardKey = null;
    drawerOpenedFromReview = false;
    drawerReturnFocusEl = null;
    drawerSeq += 1;
    clearTimeout(drawerSilentRefreshTimer);
    drawerSilentRefreshTimer = null;
    clearTimeout(drawerLiveRenderTimer);
    drawerLiveRenderTimer = null;
    drawerDetailData = createEmptyDrawerData(null);
    drawerActionMsg = '';
    drawerActionIsError = false;
    drawerReworkOpen = false;
    drawerMergeConfirmTarget = null;
    drawerUnreadCount = 0;
    drawerExpandedKeys.clear();
    lastRenderedDrawerCardKey = null;
    lastRenderedDrawerTab = null;

    drawerActionsBar.replaceChildren();
    drawerActionsBar.classList.add('hidden');
    drawerBody.replaceChildren();
    drawerScrollFoot.classList.add('hidden');
    drawerEl.classList.add('hidden');
    for (const node of cardNodesByKey.values()) node.classList.remove('is-selected');
    for (const row of listRowNodesByKey.values()) row.classList.remove('is-selected');

    if (restoreFocus && !destroyed) {
      if (wasFromReview && prevReviewKey) {
        const reviewNode = cardNodesByKey.get(prevReviewKey) || listRowNodesByKey.get(prevReviewKey);
        if (reviewNode && reviewNode.isConnected) {
          try { reviewNode.scrollIntoView({ block: 'nearest' }); } catch {}
          try { reviewNode.focus({ preventScroll: true }); } catch {}
          return;
        }
        const fallbackBtn = columnNodes.get('attention')?.reviewBtn;
        if (fallbackBtn && !fallbackBtn.classList.contains('hidden')) {
          try { fallbackBtn.focus({ preventScroll: true }); } catch {}
        }
        return;
      }

      let target = null;
      if (prevFocusEl && prevFocusEl.isConnected && root.contains(prevFocusEl) && typeof prevFocusEl.focus === 'function') {
        target = prevFocusEl;
      } else if (prevCardKey) {
        const cardNode = cardNodesByKey.get(prevCardKey) || listRowNodesByKey.get(prevCardKey);
        target = cardNode?.querySelector('[data-action="open-detail"]') || cardNode || null;
      }
      if (target && typeof target.focus === 'function') {
        if (target.tabIndex < 0 && !/^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/.test(target.tagName)) {
          const fallbackBtn = target.querySelector?.('[data-action="open-detail"], button');
          if (fallbackBtn) target = fallbackBtn;
        }
        const scrollAnchor = target.closest?.('.tb-card, .tb-list-row') || target;
        if (scrollAnchor && scrollAnchor.isConnected) {
          try { scrollAnchor.scrollIntoView({ block: 'nearest' }); } catch {}
        }
        try { target.focus({ preventScroll: true }); } catch {}
      }
    }
  }

  async function performDrawerAction(cardModel, fn, okMsg, { clearDraft = null } = {}) {
    if (drawerActionBusy || !cardModel) return;
    const actionCardKey = cardModel.cardKey;
    const actionRunId = cardModel.runId || null;
    if (openDetailCardKey !== actionCardKey || openDetailRunId !== actionRunId) return;

    drawerActionBusy = true;
    drawerActionMsg = '';
    drawerActionIsError = false;
    renderDetailDrawer(cardModel);
    try {
      await fn();
      if (destroyed || openDetailCardKey !== actionCardKey || openDetailRunId !== actionRunId) return;
      drawerActionMsg = okMsg || '操作成功';
      drawerActionIsError = false;
      drawerReworkOpen = false;
      drawerMergeConfirmTarget = null;
      if (clearDraft === 'rework') drawerReworkDrafts.delete(actionCardKey);
      if (clearDraft === 'guidance') drawerGuidanceDrafts.delete(actionCardKey);
      await refreshSnapshot();
      if (destroyed || openDetailCardKey !== actionCardKey || openDetailRunId !== actionRunId) return;
      const updated = findLatestCardModel(actionCardKey) || cardModel;
      await loadDrawerDetails(updated, { reset: false, silent: true });
    } catch (err) {
      if (destroyed || openDetailCardKey !== actionCardKey || openDetailRunId !== actionRunId) return;
      drawerActionMsg = cleanIpcErr(err);
      drawerActionIsError = true;
    } finally {
      drawerActionBusy = false;
      if (!destroyed && openDetailCardKey === actionCardKey && openDetailRunId === actionRunId) {
        renderDetailDrawer(findLatestCardModel(actionCardKey) || cardModel);
      }
    }
  }

  function makeMergeConfirmKey(cardModel, approvalCheck) {
    const ap = approvalCheck?.approval;
    if (!cardModel || !ap || !approvalCheck?.isMergeLike) return null;
    return {
      cardKey: cardModel.cardKey || null,
      runId: cardModel.runId || null,
      cardTaskId: cardModel.isWorkCard ? null : (cardModel.taskId || null),
      approvalTaskId: (typeof ap.taskId === 'string' && ap.taskId.trim()) ? ap.taskId.trim() : null,
      approvalId: ap.id || null,
      actionDigest: approvalCheck.actionDigest || ap.actionDigest || null,
      targetBranch: approvalCheck.targetBranch || '',
    };
  }

  function isMergeConfirmTargetValid(cardModel, approvalCheck) {
    if (!drawerMergeConfirmTarget || !approvalCheck?.canApprove || !approvalCheck?.isMergeLike || !approvalCheck.approval) return false;
    const cur = makeMergeConfirmKey(cardModel, approvalCheck);
    return Boolean(
      cur
      && cur.cardKey === drawerMergeConfirmTarget.cardKey
      && cur.runId === drawerMergeConfirmTarget.runId
      && cur.cardTaskId === drawerMergeConfirmTarget.cardTaskId
      && cur.approvalTaskId === drawerMergeConfirmTarget.approvalTaskId
      && cur.approvalId === drawerMergeConfirmTarget.approvalId
      && cur.actionDigest === drawerMergeConfirmTarget.actionDigest
      && cur.targetBranch === drawerMergeConfirmTarget.targetBranch
    );
  }

  function buildDrawerActionsBar(cardModel, brief) {
    const run = drawerDetailData.run;
    const task = drawerDetailData.task;
    const cardKey = cardModel.cardKey;

    // Never expose mutation buttons before target details are verified loaded
    if (drawerDetailData.loading && !run && !task) {
      drawerMergeConfirmTarget = null;
      drawerActionsBar.classList.add('hidden');
      drawerActionsBar.replaceChildren();
      return;
    }

    // Historical runs are strictly read-only
    if (brief.isHistorical) {
      drawerMergeConfirmTarget = null;
      const roBanner = document.createElement('div');
      roBanner.className = 'tb-drawer-readonly-bar';
      roBanner.dataset.readonly = 'historical';
      roBanner.textContent = `历史轮次只读：${brief.historicalReason || '不支持在此修改历史记录'}`;
      drawerActionsBar.classList.remove('hidden');
      drawerActionsBar.replaceChildren(roBanner);
      return;
    }

    const approvalCheck = brief.approvalCheck || resolveSameRunPendingApproval(cardModel, run, { snapshot: lastSnapshot });
    const deliveryCheck = brief.deliveryCheck || resolveSameRunPendingDelivery(cardModel, run, { snapshot: lastSnapshot });
    const isDuo = cardModel.workflowMode === 'duo' || cardModel.workflowMode === 'agy_codex_accept';
    const wf = run?.workflowSession || null;

    if (!isMergeConfirmTargetValid(cardModel, approvalCheck)) {
      drawerMergeConfirmTarget = null;
    }

    const nodes = [];
    const blockedApprovalStatuses = new Set([
      'hard_redline',
      'ambiguous',
      'expired',
      'missing_digest',
      'missing_target',
      'missing_evidence',
      'failed_test',
      'mismatch',
      'run_mismatch',
    ]);

    if (approvalCheck.canApprove && approvalCheck.approval && typeof hostApi.resolveApproval === 'function') {
      const ap = approvalCheck.approval;
      const isMergeLike = approvalCheck.isMergeLike === true;
      const apBranch = approvalCheck.sourceBranch || '';
      const apTargetBranch = approvalCheck.targetBranch || '';
      const apDigest = approvalCheck.actionDigest;
      const opSummary = approvalCheck.operationSummary || '';
      const apCard = document.createElement('div');
      apCard.className = 'tb-drawer-action-card is-warn';
      apCard.dataset.approvalId = ap.id || '';
      apCard.dataset.mergeLike = isMergeLike ? 'true' : 'false';
      const title = document.createElement('div');
      title.className = 'tb-da-title';
      title.textContent = isMergeLike
        ? `待审批合并：${apBranch ? `${apBranch} → ` : ''}${apTargetBranch}`
        : `待人工审批：${redactPublicText(ap.title || '敏感操作')}`;
      apCard.append(title);
      if (opSummary) {
        const desc = document.createElement('div');
        desc.className = 'tb-da-desc';
        desc.dataset.approvalSummary = 'true';
        desc.textContent = opSummary;
        apCard.append(desc);
      }
      const btnRow = document.createElement('div');
      btnRow.className = 'tb-da-btns';
      const mergeConfirmActive = isMergeLike && isMergeConfirmTargetValid(cardModel, approvalCheck);
      if (mergeConfirmActive) {
        const bound = { ...drawerMergeConfirmTarget };
        const confirmBtn = makeButton({ cls: 'tb-primary-btn tb-sm-btn', text: `确认合并到 ${apTargetBranch}`, icon: 'check', action: 'drawer-confirm-merge' });
        confirmBtn.disabled = drawerActionBusy;
        confirmBtn.onclick = () => {
          const latestCard = findLatestCardModel(cardKey) || cardModel;
          const liveRun = drawerDetailData.run;
          const liveCheck = resolveSameRunPendingApproval(latestCard, liveRun, { snapshot: lastSnapshot });
          const liveTaskId = (typeof liveCheck.approval?.taskId === 'string' && liveCheck.approval.taskId.trim()) ? liveCheck.approval.taskId.trim() : null;
          if (
            !isMergeConfirmTargetValid(latestCard, liveCheck)
            || bound.approvalId !== liveCheck.approval?.id
            || bound.actionDigest !== liveCheck.actionDigest
            || bound.approvalTaskId !== liveTaskId
            || bound.targetBranch !== liveCheck.targetBranch
          ) {
            drawerMergeConfirmTarget = null;
            drawerActionMsg = '审批目标或摘要已变更，原确认已失效，请重新核对';
            drawerActionIsError = true;
            renderDetailDrawer(latestCard);
            return;
          }
          void performDrawerAction(
            cardModel,
            () => hostApi.resolveApproval({ approvalId: bound.approvalId, decision: 'approved', actionDigest: bound.actionDigest }),
            '已批准合并分支'
          );
        };
        const cancelConfirm = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '取消确认' });
        cancelConfirm.disabled = drawerActionBusy;
        cancelConfirm.onclick = () => { drawerMergeConfirmTarget = null; renderDetailDrawer(cardModel); };
        btnRow.append(confirmBtn, cancelConfirm);
      } else {
        const approveBtn = makeButton({ cls: 'tb-primary-btn tb-sm-btn', text: isMergeLike ? '批准合并' : '批准', action: 'drawer-approve' });
        approveBtn.disabled = drawerActionBusy;
        approveBtn.onclick = () => {
          if (isMergeLike) {
            drawerMergeConfirmTarget = makeMergeConfirmKey(cardModel, approvalCheck);
            renderDetailDrawer(cardModel);
            return;
          }
          if (!opSummary) {
            drawerActionMsg = '缺少可核验的实际操作摘要，禁止盲批';
            drawerActionIsError = true;
            renderDetailDrawer(cardModel);
            return;
          }
          void performDrawerAction(cardModel, () => hostApi.resolveApproval({ approvalId: ap.id, decision: 'approved', actionDigest: apDigest }), '已批准操作');
        };
        const rejectBtn = makeButton({ cls: 'tb-danger-btn tb-sm-btn', text: '拒绝', action: 'drawer-reject' });
        rejectBtn.disabled = drawerActionBusy;
        rejectBtn.onclick = () => performDrawerAction(cardModel, () => hostApi.resolveApproval({ approvalId: ap.id, decision: 'rejected', actionDigest: apDigest }), '已拒绝该审批');
        btnRow.append(approveBtn, rejectBtn);
      }
      apCard.append(btnRow);
      nodes.push(apCard);
    } else if (blockedApprovalStatuses.has(approvalCheck.status)) {
      const ap = approvalCheck.approval;
      const isMergeLike = approvalCheck.isMergeLike === true;
      const apCard = document.createElement('div');
      apCard.className = 'tb-drawer-action-card is-blocked';
      apCard.dataset.approvalBlocked = approvalCheck.status;
      const title = document.createElement('div');
      title.className = 'tb-da-title';
      title.textContent = approvalCheck.status === 'hard_redline'
        ? `硬红线保护：${redactPublicText(ap?.title || '敏感操作')}（需原会话核对）`
        : (approvalCheck.status === 'ambiguous'
          ? `存在 ${approvalCheck.candidates?.length || 2} 条并发待审批项（不可直接放行）`
          : (approvalCheck.status === 'expired'
            ? '审批已过期（不可直接批准）'
            : (isMergeLike
              ? `合并审批受限${approvalCheck.targetBranch ? `：${approvalCheck.sourceBranch ? `${approvalCheck.sourceBranch} → ` : ''}${approvalCheck.targetBranch}` : '（目标分支未明确）'}`
              : `待审批项受限：${redactPublicText(ap?.title || '敏感操作')}`)));
      apCard.append(title);
      if (approvalCheck.operationSummary) {
        const desc = document.createElement('div');
        desc.className = 'tb-da-desc';
        desc.dataset.approvalSummary = 'true';
        desc.textContent = approvalCheck.operationSummary;
        apCard.append(desc);
      }
      const evWarn = document.createElement('div');
      evWarn.className = 'tb-da-evidence-warn';
      evWarn.textContent = approvalCheck.reason || '当前审批条件未满足，禁止直接批准';
      apCard.append(evWarn);
      const btnRow = document.createElement('div');
      btnRow.className = 'tb-da-btns';
      if (approvalCheck.status === 'hard_redline' || approvalCheck.status === 'mismatch' || approvalCheck.status === 'ambiguous') {
        const navBtn = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '定位原会话核对 →', action: 'drawer-goto-session' });
        navBtn.onclick = () => triggerCardPrimaryNavigation(cardModel);
        btnRow.append(navBtn);
      }
      if (
        ap
        && approvalCheck.actionDigest
        && ['missing_evidence', 'failed_test', 'missing_target'].includes(approvalCheck.status)
        && typeof hostApi.resolveApproval === 'function'
      ) {
        const rejectBtn = makeButton({ cls: 'tb-danger-btn tb-sm-btn', text: '拒绝', action: 'drawer-reject' });
        rejectBtn.disabled = drawerActionBusy;
        rejectBtn.onclick = () => performDrawerAction(cardModel, () => hostApi.resolveApproval({ approvalId: ap.id, decision: 'rejected', actionDigest: approvalCheck.actionDigest }), '已拒绝该审批');
        btnRow.append(rejectBtn);
      }
      if (btnRow.childNodes.length) apCard.append(btnRow);
      nodes.push(apCard);
    }

    if (deliveryCheck.delivery && deliveryCheck.delivery.acceptanceStatus === 'pending') {
      const delivery = deliveryCheck.delivery;
      const delCard = document.createElement('div');
      delCard.className = `tb-drawer-action-card ${deliveryCheck.canAccept ? 'is-warn' : 'is-blocked'}`;
      if (!deliveryCheck.canAccept) delCard.dataset.acceptanceBlocked = deliveryCheck.status;
      const title = document.createElement('div');
      title.className = 'tb-da-title';
      title.textContent = `第 ${delivery.roundNo || cardModel.latestRoundNo} 轮交付待验收`;
      delCard.append(title);

      if (!deliveryCheck.canAccept) {
        const evWarn = document.createElement('div');
        evWarn.className = 'tb-da-evidence-warn';
        evWarn.textContent = deliveryCheck.reason || '缺少同轮可核验的证据，禁止直接验收通过';
        delCard.append(evWarn);
      } else if (brief.missingEvidenceNotes.length > 0) {
        const evWarn = document.createElement('div');
        evWarn.className = 'tb-da-evidence-warn';
        evWarn.textContent = `证据提示：${brief.missingEvidenceNotes.slice(0, 2).join('；')}`;
        delCard.append(evWarn);
      }

      const btnRow = document.createElement('div');
      btnRow.className = 'tb-da-btns';
      if (deliveryCheck.canAccept && typeof hostApi.acceptDelivery === 'function') {
        const accBtn = makeButton({ cls: 'tb-primary-btn tb-sm-btn', text: '验收通过', action: 'drawer-accept-delivery' });
        accBtn.disabled = drawerActionBusy;
        accBtn.onclick = () => performDrawerAction(cardModel, () => hostApi.acceptDelivery({ deliveryId: delivery.id }), '已确认验收通过');
        btnRow.append(accBtn);
      }
      if (typeof hostApi.requestDeliveryChanges === 'function') {
        const reworkToggle = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: drawerReworkOpen ? '收起反馈' : '退回修改' });
        reworkToggle.disabled = drawerActionBusy;
        reworkToggle.onclick = () => { drawerReworkOpen = !drawerReworkOpen; renderDetailDrawer(cardModel); };
        btnRow.append(reworkToggle);
      }
      if (btnRow.childNodes.length) delCard.append(btnRow);

      if (drawerReworkOpen && typeof hostApi.requestDeliveryChanges === 'function') {
        const ta = document.createElement('textarea');
        ta.className = 'tb-da-textarea';
        ta.dataset.drawerField = 'rework';
        ta.rows = 2;
        ta.placeholder = '输入具体缺陷或修改要求，将触发下一轮修复…';
        ta.value = drawerReworkDrafts.get(cardKey) || '';
        ta.oninput = () => { drawerReworkDrafts.set(cardKey, ta.value); };
        const submitRework = makeButton({ cls: 'tb-warn-btn tb-sm-btn', text: '提交修改要求并返工' });
        submitRework.disabled = drawerActionBusy;
        submitRework.onclick = () => {
          const fb = (drawerReworkDrafts.get(cardKey) || '').trim();
          if (!fb) { drawerActionMsg = '请先填写修改说明'; drawerActionIsError = true; renderDetailDrawer(cardModel); return; }
          void performDrawerAction(
            cardModel,
            () => hostApi.requestDeliveryChanges({ deliveryId: delivery.id, feedback: fb, autoDispatch: true }),
            '已提交返工并触发新一轮修改',
            { clearDraft: 'rework' }
          );
        };
        delCard.append(ta, submitRework);
      }
      nodes.push(delCard);
    }

    // Task & Workflow controls row
    const ctrlRow = document.createElement('div');
    ctrlRow.className = 'tb-da-btns';
    const taskState = task?.state || cardModel.state;
    const taskVer = task?.version ?? cardModel.version;

    if (!cardModel.isWorkCard && taskState === 'READY' && typeof hostApi.dispatchTask === 'function') {
      const b = makeButton({ cls: 'tb-primary-btn tb-sm-btn', text: '立即执行', icon: 'play' });
      b.disabled = drawerActionBusy;
      b.onclick = () => performDrawerAction(cardModel, () => hostApi.dispatchTask(cardModel.taskId), '已调度任务开始执行');
      ctrlRow.append(b);
    }
    if (!cardModel.isWorkCard && ['RUNNING', 'WAITING_AGENT', 'CREATED', 'READY', 'BLOCKED'].includes(taskState) && typeof hostApi.cancelTask === 'function') {
      const b = makeButton({ cls: 'tb-danger-btn tb-sm-btn', text: taskState === 'RUNNING' || taskState === 'WAITING_AGENT' ? '停止任务' : '取消任务', icon: 'stop' });
      b.disabled = drawerActionBusy;
      b.onclick = () => performDrawerAction(cardModel, () => hostApi.cancelTask(cardModel.taskId), '已请求停止任务');
      ctrlRow.append(b);
    }
    if ((taskState === 'FAILED' || taskState === 'INTERRUPTED') && typeof hostApi.retryTask === 'function') {
      const b = makeButton({ cls: 'tb-primary-btn tb-sm-btn', text: '一键重试', icon: 'retry' });
      b.disabled = drawerActionBusy;
      b.onclick = () => performDrawerAction(cardModel, () => hostApi.retryTask(cardModel.taskId, taskVer), '已重新调度任务');
      ctrlRow.append(b);
    }
    if (isDuo && wf && wf.phase !== 'completed' && wf.phase !== 'stopped') {
      if (wf.paused && typeof hostApi.resumeWorkflow === 'function') {
        const b = makeButton({ cls: 'tb-primary-btn tb-sm-btn', text: '恢复协作', icon: 'play' });
        b.disabled = drawerActionBusy;
        b.onclick = () => performDrawerAction(cardModel, () => hostApi.resumeWorkflow(cardModel.workId), '已恢复双 Agent 协作');
        ctrlRow.append(b);
      } else if (!wf.paused && typeof hostApi.pauseWorkflow === 'function') {
        const b = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '暂停协作', icon: 'pause' });
        b.disabled = drawerActionBusy;
        b.onclick = () => performDrawerAction(cardModel, () => hostApi.pauseWorkflow(cardModel.workId), '已请求暂停协作');
        ctrlRow.append(b);
      }
      if (wf.phase === 'blocked' && typeof hostApi.retryWorkflowVerification === 'function') {
        const b = makeButton({ cls: 'tb-primary-btn tb-sm-btn', text: '重试验收', icon: 'retry' });
        b.disabled = drawerActionBusy;
        b.onclick = () => performDrawerAction(cardModel, () => hostApi.retryWorkflowVerification(cardModel.workId), '已重新发起验收');
        ctrlRow.append(b);
      }
      if (typeof hostApi.stopWorkflow === 'function') {
        const b = makeButton({ cls: 'tb-danger-btn tb-sm-btn', text: '停止协作', icon: 'stop' });
        b.disabled = drawerActionBusy;
        b.onclick = () => performDrawerAction(cardModel, () => hostApi.stopWorkflow(cardModel.workId, '用户在任务看板中停止'), '已停止协作');
        ctrlRow.append(b);
      }
    }

    if (ctrlRow.childNodes.length) nodes.push(ctrlRow);

    if (isDuo && wf && wf.phase !== 'completed' && wf.phase !== 'stopped' && typeof hostApi.addWorkflowGuidance === 'function') {
      const gRow = document.createElement('div');
      gRow.className = 'tb-da-guidance-row';
      const gIn = document.createElement('input');
      gIn.type = 'text';
      gIn.className = 'tb-da-input';
      gIn.dataset.drawerField = 'guidance';
      gIn.placeholder = '给协作流程补充人工指导意见…';
      gIn.value = drawerGuidanceDrafts.get(cardKey) || '';
      gIn.oninput = () => { drawerGuidanceDrafts.set(cardKey, gIn.value); };
      const gSend = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '发送引导' });
      gSend.disabled = drawerActionBusy;
      gSend.onclick = () => {
        const txt = (drawerGuidanceDrafts.get(cardKey) || '').trim();
        if (!txt) return;
        void performDrawerAction(
          cardModel,
          () => hostApi.addWorkflowGuidance({ workId: cardModel.workId, content: txt }),
          '已投递引导意见',
          { clearDraft: 'guidance' }
        );
      };
      gRow.append(gIn, gSend);
      nodes.push(gRow);
    }

    if (drawerActionMsg) {
      const msgEl = document.createElement('div');
      msgEl.className = `tb-drawer-action-msg ${drawerActionIsError ? 'is-error' : 'is-ok'}`;
      msgEl.textContent = drawerActionMsg;
      nodes.push(msgEl);
    }

    drawerActionsBar.classList.toggle('hidden', nodes.length === 0);
    drawerActionsBar.replaceChildren(...nodes);
  }

  function renderTimelineEntry(item, cardModel) {
    if (item.kind === 'attempt_divider') {
      const div = document.createElement('div');
      div.className = 'tb-tl-divider';
      const pill = document.createElement('span');
      pill.className = 'tb-tl-divider-label';
      pill.textContent = item.title;
      div.append(pill);
      if (item.detail) {
        const sub = document.createElement('span');
        sub.className = 'tb-tl-divider-detail';
        sub.textContent = item.detail;
        div.append(sub);
      }
      return div;
    }

    const row = document.createElement('div');
    row.className = `tb-timeline-row is-kind-${item.kind} tone-${item.tone || 'neutral'}`;
    row.dataset.timelineKind = item.kind;
    if (item.receiptStatus) row.dataset.receiptStatus = item.receiptStatus;

    const top = document.createElement('div');
    top.className = 'tb-tl-top';
    const badge = document.createElement('span');
    badge.className = `tb-tl-badge tone-${item.tone || 'neutral'}`;
    badge.textContent = item.badge || '动态';

    const title = document.createElement('span');
    title.className = 'tb-timeline-msg tb-tl-title';
    title.textContent = item.title || '';

    const ts = document.createElement('span');
    ts.className = 'tb-timeline-ts';
    ts.textContent = formatEventClock(item.timestamp) || formatRelativeTime(item.timestamp);

    top.append(badge, title, ts);
    row.append(top);

    if (item.kind === 'tool_group') {
      const expanded = drawerExpandedKeys.has(item.key);
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'tb-tl-disclosure';
      toggleBtn.dataset.toggleKey = item.key;
      toggleBtn.setAttribute('aria-expanded', String(expanded));
      toggleBtn.textContent = expanded
        ? `收起工具明细（${item.detail || item.tools.length}）`
        : `展开工具明细：${item.detail || `${item.tools.length} 项`}`;
      toggleBtn.onclick = () => {
        if (drawerExpandedKeys.has(item.key)) drawerExpandedKeys.delete(item.key);
        else drawerExpandedKeys.add(item.key);
        renderDetailDrawer(findLatestCardModel(cardModel.cardKey) || cardModel);
      };
      row.append(toggleBtn);

      if (expanded) {
        const list = document.createElement('div');
        list.className = 'tb-tl-tool-list';
        for (const t of item.tools) {
          const tRow = document.createElement('div');
          tRow.className = `tb-tl-tool-item is-${t.status || 'done'}`;
          const tName = document.createElement('span');
          tName.className = 'tb-tl-tool-name';
          tName.textContent = t.name;
          const tState = document.createElement('span');
          tState.className = 'tb-tl-tool-status';
          tState.textContent = t.status === 'running' ? '执行中' : (t.status === 'failed' ? '异常' : '完成');
          tRow.append(tName, tState);
          if (t.summary || t.error) {
            const tSub = document.createElement('div');
            tSub.className = 'tb-tl-tool-sub';
            tSub.textContent = t.error || t.summary;
            tRow.append(tSub);
          }
          list.append(tRow);
        }
        row.append(list);
      }
      return row;
    }

    if (item.kind === 'reply_summary') {
      const expanded = drawerExpandedKeys.has(item.key);
      if (item.detail && !expanded) {
        const preview = document.createElement('div');
        preview.className = 'tb-tl-detail';
        preview.textContent = item.detail;
        row.append(preview);
      }
      const toggleBtn = document.createElement('button');
      toggleBtn.type = 'button';
      toggleBtn.className = 'tb-tl-disclosure';
      toggleBtn.dataset.toggleKey = item.key;
      toggleBtn.setAttribute('aria-expanded', String(expanded));
      toggleBtn.textContent = expanded ? '收起完整输出' : '展开脱敏输出';
      toggleBtn.onclick = () => {
        if (drawerExpandedKeys.has(item.key)) drawerExpandedKeys.delete(item.key);
        else drawerExpandedKeys.add(item.key);
        renderDetailDrawer(findLatestCardModel(cardModel.cardKey) || cardModel);
      };
      row.append(toggleBtn);
      if (expanded) {
        const pre = document.createElement('pre');
        pre.className = 'tb-drawer-pre tb-tl-pre';
        pre.textContent = item.fullText + (item.truncatedText ? '\n…（超长内容已截断）' : '');
        row.append(pre);
      }
      return row;
    }

    if (item.detail) {
      const detailEl = document.createElement('div');
      detailEl.className = 'tb-tl-detail';
      detailEl.textContent = item.detail;
      row.append(detailEl);
    }

    return row;
  }

  function renderDetailDrawer(cardModel, { preserveScroll = false } = {}) {
    if (!openDetailCardKey || !cardModel) return;

    // Capture focus & scroll before DOM update so same-target refreshes stay rock-steady
    const prevScrollTop = drawerBody.scrollTop;
    const isSameRenderedView = lastRenderedDrawerCardKey === cardModel.cardKey && lastRenderedDrawerTab === drawerTab;
    let activeFieldInfo = null;
    const activeEl = document.activeElement;
    if (activeEl && drawerActionsBar.contains(activeEl) && activeEl.dataset?.drawerField) {
      activeFieldInfo = {
        field: activeEl.dataset.drawerField,
        start: typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null,
        end: typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null,
      };
    }

    const run = drawerDetailData.run;
    const task = drawerDetailData.task;
    const handoffs = drawerDetailData.handoffs || cardModel.handoffs || [];
    const brief = buildDrawerBriefSummary({
      cardModel,
      run,
      task,
      handoffs,
      snapshot: lastSnapshot,
    });

    drawerEl.dataset.cardKey = cardModel.cardKey || '';
    drawerEl.dataset.runId = cardModel.runId || '';
    drawerEl.dataset.historical = brief.isHistorical ? 'true' : 'false';

    drawerBadge.className = `tb-badge ${cardModel.badgeTone || 'neutral'}`;
    drawerBadge.textContent = cardModel.badgeText || (BOARD_COLUMNS.find(c => c.id === cardModel.column)?.label || '任务');
    drawerHistPill.classList.toggle('hidden', !brief.isHistorical);
    drawerTitle.textContent = redactPublicText(cardModel.objectiveText || '');

    const metaParts = [];
    if (cardModel.projectName) metaParts.push(cardModel.projectName);
    if (cardModel.conversationTitle) metaParts.push(cardModel.conversationTitle);
    if (cardModel.branch) metaParts.push(`分支 ${cardModel.branch}`);
    const timeInfo = computeCardTimeBadge(cardModel, Date.now());
    if (timeInfo.text) metaParts.push(timeInfo.text);
    drawerMeta.textContent = redactPublicText(metaParts.join(' · '));

    drawerJumpBtn.onclick = () => triggerCardPrimaryNavigation(cardModel);
    buildDrawerActionsBar(cardModel, brief);

    for (const tabBtn of [tabOverviewBtn, tabLogsBtn, tabEvidenceBtn]) {
      const isAct = tabBtn.dataset.tab === drawerTab;
      tabBtn.classList.toggle('active', isAct);
      tabBtn.setAttribute('aria-selected', String(isAct));
      tabBtn.tabIndex = isAct ? 0 : -1;
    }

    const contentNodes = [];
    if (drawerDetailData.loading && !run && !task) {
      const ld = document.createElement('div');
      ld.className = 'tb-drawer-empty tb-drawer-loading';
      ld.textContent = '正在加载详细数据与协作动态…';
      contentNodes.push(ld);
    } else if (drawerDetailData.error) {
      const erBox = document.createElement('div');
      erBox.className = 'tb-drawer-error-box';
      const erTxt = document.createElement('div');
      erTxt.className = 'tb-drawer-action-msg is-error';
      erTxt.textContent = drawerDetailData.error;
      const retryBtn = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '重试加载', icon: 'refresh', action: 'retry-drawer-load' });
      retryBtn.onclick = () => void loadDrawerDetails(cardModel, { reset: true });
      erBox.append(erTxt, retryBtn);
      contentNodes.push(erBox);
    }

    if (drawerTab === 'overview') {
      // 3-question structured brief: 谁在等什么 / 执行到哪一轮 / 凭什么交付
      const briefCard = document.createElement('section');
      briefCard.className = 'tb-drawer-brief';
      briefCard.setAttribute('aria-label', '任务协作速览');

      const addBriefRow = (label, primary, secondary, tone = 'neutral') => {
        const row = document.createElement('div');
        row.className = 'tb-brief-row';
        const lbl = document.createElement('span');
        lbl.className = 'tb-brief-lbl';
        lbl.textContent = label;
        const val = document.createElement('div');
        val.className = 'tb-brief-val';
        const head = document.createElement('div');
        head.className = `tb-brief-primary tone-${tone}`;
        head.textContent = primary;
        val.append(head);
        if (secondary) {
          const sub = document.createElement('div');
          sub.className = 'tb-brief-sub';
          sub.textContent = secondary;
          val.append(sub);
        }
        row.append(lbl, val);
        briefCard.append(row);
      };

      addBriefRow('谁在等什么', brief.waitingWho, brief.waitingDetail, brief.waitingTone);
      addBriefRow('执行到哪一轮', `${brief.roundLabel} · ${brief.phaseLabel}`, brief.attemptLabel, 'neutral');

      const evRow = document.createElement('div');
      evRow.className = 'tb-brief-row';
      const evLbl = document.createElement('span');
      evLbl.className = 'tb-brief-lbl';
      evLbl.textContent = '凭什么交付';
      const evVal = document.createElement('div');
      evVal.className = 'tb-brief-val';
      const chipWrap = document.createElement('div');
      chipWrap.className = 'tb-ev-chips';
      for (const item of brief.deliveryBasisItems) {
        const chip = document.createElement('span');
        chip.className = `tb-ev-chip tone-${item.tone || 'neutral'}`;
        chip.textContent = item.label;
        chipWrap.append(chip);
      }
      evVal.append(chipWrap);
      if (brief.missingEvidenceNotes.length > 0 && (getSameRunDelivery(cardModel, run) || brief.approvalCheck?.approval)) {
        const warnNote = document.createElement('div');
        warnNote.className = 'tb-brief-sub is-warn';
        warnNote.textContent = brief.missingEvidenceNotes[0];
        evVal.append(warnNote);
      }
      evRow.append(evLbl, evVal);
      briefCard.append(evRow);

      contentNodes.push(briefCard);

      const addSection = (titleText, bodyText, isMono = false) => {
        const safeBody = redactPublicText(String(bodyText || '')).trim();
        if (!safeBody) return;
        const sec = document.createElement('section');
        sec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = titleText;
        const p = document.createElement(isMono ? 'pre' : 'div');
        p.className = isMono ? 'tb-drawer-pre' : 'tb-drawer-text';
        p.textContent = safeBody;
        sec.append(h, p);
        contentNodes.push(sec);
      };

      addSection('执行者与类型', `${cardModel.actorText} · ${cardModel.kindLabel}${cardModel.retryCount ? `（已重试 ${cardModel.retryCount}/${cardModel.maxRetries} 次）` : ''}`);
      addSection('验收标准', task?.acceptance || cardModel.acceptance || '');
      addSection('当前状态说明', task?.waitingReason || cardModel.actionText || '');
      if (cardModel.dependsOn?.length) {
        const depSec = document.createElement('section');
        depSec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = '前置依赖';
        const depWrap = document.createElement('div');
        depWrap.className = 'tb-ev-chips';
        for (const depKey of cardModel.dependsOn) {
          const sibling = run?.tasks?.find(st => st.planKey === depKey);
          const chip = document.createElement('span');
          chip.className = `tb-ev-chip tone-${sibling?.state === 'SUCCEEDED' ? 'success' : (sibling?.state === 'FAILED' ? 'danger' : 'neutral')}`;
          chip.textContent = `#${depKey}${sibling ? ` (${sibling.state})` : ''}`;
          depWrap.append(chip);
        }
        depSec.append(h, depWrap);
        contentNodes.push(depSec);
      }

      const siblingTasks = run?.tasks || cardModel.roundTasks || [];
      if (siblingTasks.length > 0) {
        const tSec = document.createElement('section');
        tSec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = `同轮子任务 (${siblingTasks.length})`;
        const list = document.createElement('div');
        list.className = 'tb-drawer-subtasks';
        for (const st of siblingTasks) {
          const item = document.createElement('div');
          item.className = `tb-subtask-item${st.taskId === cardModel.taskId ? ' is-current' : ''}`;
          const top = document.createElement('div');
          top.className = 'tb-subtask-top';
          const keyEl = document.createElement('span');
          keyEl.className = 'tb-subtask-key';
          keyEl.textContent = `#${st.planKey || st.taskId.slice(0, 6)} · ${formatActorText(st)}`;
          const stBadge = document.createElement('span');
          stBadge.className = `tb-ev-chip tone-${st.state === 'SUCCEEDED' ? 'success' : (st.state === 'FAILED' || st.state === 'INTERRUPTED' ? 'danger' : (st.state === 'RUNNING' ? 'info' : 'neutral'))}`;
          stBadge.textContent = st.state;
          top.append(keyEl, stBadge);
          const objEl = document.createElement('div');
          objEl.className = 'tb-subtask-obj';
          objEl.textContent = redactPublicText(st.objective || '');
          item.append(top, objEl);
          list.append(item);
        }
        tSec.append(h, list);
        contentNodes.push(tSec);
      }

      const resultText = task?.result || cardModel.roundTasks?.find(t => t.taskId === cardModel.taskId)?.result;
      addSection('执行结果摘要', resultText || '', true);
    } else if (drawerTab === 'logs') {
      const timelineItems = buildCollaborationTimeline(drawerDetailData.events || [], {
        cardModel,
        run,
        task,
        handoffs,
        isWorkCard: Boolean(cardModel.isWorkCard),
        projectRoot: hostContext.projectRoot || lastSnapshot?.projectRoot || '',
      });

      const refreshLogsRow = document.createElement('div');
      refreshLogsRow.className = 'tb-drawer-logs-head';
      const metaSpan = document.createElement('span');
      metaSpan.className = 'tb-drawer-logs-meta';
      const rawCount = (drawerDetailData.events || []).length;
      if (drawerDetailData.loading && !rawCount) {
        metaSpan.textContent = '正在加载协作动态…';
      } else if (drawerDetailData.hasMore) {
        metaSpan.textContent = `已加载前 ${rawCount} 条原始事件（仍有更晚记录）`;
      } else {
        metaSpan.textContent = `共 ${timelineItems.length} 条动态（原始事件 ${rawCount} 条）`;
      }
      const rBtn = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '刷新动态', icon: 'refresh', action: 'refresh-drawer-logs' });
      rBtn.disabled = drawerDetailData.loading || drawerDetailData.loadingMore;
      rBtn.onclick = () => void loadDrawerDetails(cardModel, { reset: true });
      refreshLogsRow.append(metaSpan, rBtn);
      contentNodes.push(refreshLogsRow);

      if (drawerDetailData.eventsError) {
        const errBox = document.createElement('div');
        errBox.className = 'tb-drawer-error-box';
        const errTxt = document.createElement('div');
        errTxt.className = 'tb-drawer-action-msg is-error';
        errTxt.textContent = drawerDetailData.eventsError;
        const retryEvBtn = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '重试加载动态', icon: 'refresh', action: 'retry-drawer-load' });
        retryEvBtn.onclick = () => void loadDrawerDetails(cardModel, { reset: true });
        errBox.append(errTxt, retryEvBtn);
        contentNodes.push(errBox);
      }

      const evSec = document.createElement('section');
      evSec.className = 'tb-drawer-sec';
      const evH = document.createElement('h4');
      evH.className = 'tb-drawer-sec-title';
      evH.textContent = cardModel.isWorkCard ? '协作时间线（本轮聚合）' : '协作时间线（当前任务隔离）';

      if (drawerDetailData.loading && !timelineItems.length) {
        const loadingBox = document.createElement('div');
        loadingBox.className = 'tb-drawer-empty';
        loadingBox.textContent = '正在按任务范围加载协作动态…';
        evSec.append(evH, loadingBox);
      } else if (!timelineItems.length && !drawerDetailData.eventsError) {
        const empty = document.createElement('div');
        empty.className = 'tb-drawer-empty';
        empty.textContent = '暂无该任务的结构化协作动态记录';
        evSec.append(evH, empty);
      } else if (timelineItems.length) {
        const tl = document.createElement('div');
        tl.className = 'tb-timeline';
        for (const item of timelineItems) {
          tl.append(renderTimelineEntry(item, cardModel));
        }
        evSec.append(evH, tl);
      }

      if (drawerDetailData.hasMore) {
        const truncBox = document.createElement('div');
        truncBox.className = 'tb-drawer-trunc-banner';
        truncBox.dataset.truncated = 'true';
        const truncTxt = document.createElement('div');
        truncTxt.className = 'tb-drawer-trunc-text';
        truncTxt.textContent = drawerDetailData.hasUnloadedLive
          ? `已加载前 ${rawCount} 条事件，后续还有历史记录与新到达动态（当前非最新末尾）`
          : `已加载前 ${rawCount} 条事件，存在更晚记录未展示（当前非最新末尾）`;
        const loadMoreBtn = makeButton({
          cls: 'tb-ghost-btn tb-sm-btn',
          text: drawerDetailData.loadingMore ? '加载中…' : '继续加载后续动态',
          action: 'load-more-events',
        });
        loadMoreBtn.disabled = drawerDetailData.loadingMore;
        loadMoreBtn.onclick = () => void loadMoreDrawerEvents();
        truncBox.append(truncTxt, loadMoreBtn);
        evSec.append(truncBox);
      }

      contentNodes.push(evSec);

      const hasReplyItem = timelineItems.some(i => i.kind === 'reply_summary');
      const fallbackText = redactPublicText(String(task?.activity || task?.result || '')).trim();
      if (!hasReplyItem && fallbackText) {
        const sec = document.createElement('section');
        sec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = '最近结果摘要（已脱敏）';
        const pre = document.createElement('pre');
        pre.className = 'tb-drawer-pre';
        pre.textContent = fallbackText.slice(0, 4000);
        sec.append(h, pre);
        contentNodes.push(sec);
      }
    } else {
      const delivery = getSameRunDelivery(cardModel, run);
      const ev = delivery?.evidence || null;
      const mergeFact = deriveMergeFact({ cardModel, run, delivery });

      const mergeSec = document.createElement('section');
      mergeSec.className = 'tb-drawer-sec';
      const mergeH = document.createElement('h4');
      mergeH.className = 'tb-drawer-sec-title';
      mergeH.textContent = '分支合并事实核验';
      const mergeCard = document.createElement('div');
      mergeCard.className = `tb-evidence-merge-card tone-${mergeFact.tone}`;
      mergeCard.dataset.merged = mergeFact.merged ? 'true' : 'false';
      const mergeLbl = document.createElement('div');
      mergeLbl.className = 'tb-evidence-merge-label';
      mergeLbl.textContent = mergeFact.label;
      const mergeSub = document.createElement('div');
      mergeSub.className = 'tb-evidence-merge-detail';
      mergeSub.textContent = redactPublicText(mergeFact.detail);
      mergeCard.append(mergeLbl, mergeSub);
      mergeSec.append(mergeH, mergeCard);
      contentNodes.push(mergeSec);

      if (brief.missingEvidenceNotes.length > 0 && (delivery || brief.approvalCheck?.approval)) {
        const warnSec = document.createElement('div');
        warnSec.className = 'tb-drawer-missing-ev';
        warnSec.textContent = `同轮证据缺口提醒：${brief.missingEvidenceNotes.join('；')}`;
        contentNodes.push(warnSec);
      }

      if (delivery) {
        const sec = document.createElement('section');
        sec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = `交付摘要（第 ${delivery.roundNo || 1} 轮 · ${delivery.acceptanceStatus || 'pending'}）`;
        const txt = document.createElement('div');
        txt.className = 'tb-drawer-text';
        txt.textContent = redactPublicText(delivery.summary || delivery.acceptanceFeedback || delivery.title || '交付已生成');
        sec.append(h, txt);
        contentNodes.push(sec);
      }

      if (ev?.diff) {
        const sec = document.createElement('section');
        sec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = `代码 Diff 证据${ev.diff.branch ? ` (${ev.diff.branch})` : ''}`;
        const pre = document.createElement('pre');
        pre.className = 'tb-drawer-pre';
        pre.textContent = redactPublicText(String(ev.diff.content || ev.diff.summary || '已记录 Diff 产物')).slice(0, 3500);
        sec.append(h, pre);
        contentNodes.push(sec);
      }

      if (ev?.test) {
        const sec = document.createElement('section');
        sec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = `测试报告：${redactPublicText(ev.test.command || '')}（${ev.test.ok ? '通过' : '失败'}）`;
        const pre = document.createElement('pre');
        pre.className = 'tb-drawer-pre';
        pre.textContent = redactPublicText(String(ev.test.output || '无测试输出')).slice(-2500);
        sec.append(h, pre);
        contentNodes.push(sec);
      }

      if (handoffs.length > 0) {
        const sec = document.createElement('section');
        sec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = `交接与独立验证 (${handoffs.length} 轮)`;
        const list = document.createElement('div');
        list.className = 'tb-drawer-subtasks';
        for (const hf of handoffs) {
          const item = document.createElement('div');
          item.className = 'tb-subtask-item';
          const top = document.createElement('div');
          top.className = 'tb-subtask-top';
          const lbl = document.createElement('span');
          lbl.className = 'tb-subtask-key';
          lbl.textContent = `第 ${hf.roundNo} 轮${hf.candidateCommit ? ` · ${hf.candidateCommit.slice(0, 8)}` : ''}`;
          const v = document.createElement('span');
          v.className = `tb-ev-chip tone-${hf.verdict === 'passed' ? 'success' : (hf.verdict === 'blocked' ? 'danger' : 'warn')}`;
          v.textContent = hf.verdict || '待验证';
          top.append(lbl, v);
          item.append(top);
          if (hf.verdictSummary || hf.verdictFeedback || hf.blockingReason) {
            const p = document.createElement('div');
            p.className = 'tb-drawer-text';
            p.textContent = redactPublicText(hf.blockingReason || hf.verdictFeedback || hf.verdictSummary);
            item.append(p);
          }
          if (Array.isArray(hf.failingCases) && hf.failingCases.length) {
            const failList = document.createElement('pre');
            failList.className = 'tb-drawer-pre';
            failList.textContent = redactPublicText(`失败项：\n${hf.failingCases.map(f => `- ${typeof f === 'string' ? f : (f.name || f.title || JSON.stringify(f))}`).join('\n')}`);
            item.append(failList);
          }
          list.append(item);
        }
        sec.append(h, list);
        contentNodes.push(sec);
      }

      if (!delivery && !ev?.diff && !ev?.test && handoffs.length === 0 && !drawerDetailData.loading) {
        const empty = document.createElement('div');
        empty.className = 'tb-drawer-empty';
        empty.textContent = '当前任务暂无关联的同轮 Diff、测试或验收产物';
        contentNodes.push(empty);
      }
    }

    drawerBody.replaceChildren(...contentNodes);
    lastRenderedDrawerCardKey = cardModel.cardKey;
    lastRenderedDrawerTab = drawerTab;

    // Preserve scroll position on same-target refresh; follow bottom only when user is at bottom and not truncated
    if (preserveScroll) {
      drawerBody.scrollTop = prevScrollTop;
      const dist = drawerBody.scrollHeight - drawerBody.scrollTop - drawerBody.clientHeight;
      drawerFollowBottom = dist <= DRAWER_NEAR_BOTTOM_PX;
    } else if (isSameRenderedView) {
      if (drawerTab === 'logs' && drawerFollowBottom && !drawerDetailData.hasMore) {
        drawerBody.scrollTop = drawerBody.scrollHeight;
      } else {
        drawerBody.scrollTop = prevScrollTop;
      }
    } else if (drawerTab === 'logs' && !drawerDetailData.hasMore && !drawerDetailData.loading) {
      drawerFollowBottom = true;
      drawerUnreadCount = 0;
      drawerBody.scrollTop = drawerBody.scrollHeight;
    } else {
      drawerBody.scrollTop = 0;
    }

    updateDrawerJumpBottomButton();

    // Restore focus and caret inside rework/guidance draft input after same-target refresh
    if (activeFieldInfo) {
      const nextInput = drawerActionsBar.querySelector(`[data-drawer-field="${activeFieldInfo.field}"]`);
      if (nextInput && typeof nextInput.focus === 'function') {
        try {
          nextInput.focus({ preventScroll: true });
          if (activeFieldInfo.start !== null && typeof nextInput.setSelectionRange === 'function') {
            nextInput.setSelectionRange(activeFieldInfo.start, activeFieldInfo.end ?? activeFieldInfo.start);
          }
        } catch {}
      }
    }
  }

  // ===== Quick Delegation Modal =====
  async function openDelegationModal() {
    modalOpen = true;
    modalErrEl.classList.add('hidden');
    modalErrEl.textContent = '';
    modalGoalInput.value = '';
    modalAutopilotCb.checked = autopilotEnabled;
    const projName = hostContext.projectName || lastSnapshot?.projectName || '默认项目';
    modalProjectInfo.textContent = `所属项目：${projName}`;
    modalBackdrop.classList.remove('hidden');
    modalGoalInput.focus();

    try {
      const [agentsList, rolesList] = await Promise.all([
        typeof hostApi.listAgents === 'function' ? hostApi.listAgents().catch(() => []) : [],
        typeof hostApi.listRoles === 'function' ? hostApi.listRoles().catch(() => []) : [],
      ]);
      if (!modalOpen || destroyed) return;
      modalAgents = (agentsList || []).filter(a => a.canExecute && a.enabled !== false);
      modalRoles = Array.isArray(rolesList) ? rolesList : [];

      const roleOpts = [];
      const noneOpt = document.createElement('option');
      noneOpt.value = '';
      noneOpt.textContent = '自动按任务分配职位 / 执行者';
      roleOpts.push(noneOpt);
      for (const r of modalRoles) {
        const o = document.createElement('option');
        o.value = r.id;
        o.textContent = `@${r.name}${r.description ? ` — ${r.description.slice(0, 32)}` : ''}`;
        roleOpts.push(o);
      }
      modalRoleSelect.replaceChildren(...roleOpts);

      const chipNodes = modalAgents.map(a => {
        const lbl = document.createElement('label');
        lbl.className = 'tb-agent-chip is-checked';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = a.id;
        cb.checked = true;
        cb.onchange = () => lbl.classList.toggle('is-checked', cb.checked);
        const span = document.createElement('span');
        span.textContent = a.name || a.id;
        lbl.append(cb, span);
        return lbl;
      });
      if (!chipNodes.length) {
        const warn = document.createElement('div');
        warn.className = 'tb-modal-warn';
        warn.textContent = '当前没有可用的执行 Agent，请先到「设置 → 本地 Agent」启用。';
        modalAgentChips.replaceChildren(warn);
      } else {
        modalAgentChips.replaceChildren(...chipNodes);
      }
    } catch {}
  }

  function closeDelegationModal() {
    if (!modalOpen) return;
    modalOpen = false;
    modalBackdrop.classList.add('hidden');
  }

  async function submitDelegationModal() {
    if (modalBusy) return;
    const goal = modalGoalInput.value.trim();
    if (!goal) {
      modalErrEl.textContent = '请先填写需要委派的任务目标';
      modalErrEl.classList.remove('hidden');
      modalGoalInput.focus();
      return;
    }
    const selectedTeam = [...modalAgentChips.querySelectorAll('input[type="checkbox"]:checked')].map(cb => cb.value);
    if (!selectedTeam.length) {
      modalErrEl.textContent = '请至少勾选一个执行 Agent';
      modalErrEl.classList.remove('hidden');
      return;
    }
    const roleId = modalRoleSelect.value;
    const selectedRole = roleId ? modalRoles.find(r => r.id === roleId) : null;
    const mentions = selectedRole
      ? [{ kind: 'role', id: selectedRole.id, label: `@${selectedRole.name}`, start: 0, end: 0 }]
      : [];

    modalBusy = true;
    modalSubmitBtn.disabled = true;
    const btnSpan = modalSubmitBtn.querySelector('span');
    if (btnSpan) btnSpan.textContent = '正在由 Orca 规划派发…';
    modalErrEl.classList.add('hidden');

    try {
      await hostApi.createDelegatedTask({
        goal,
        teamIds: selectedTeam,
        mentions,
        projectRoot: hostContext.projectRoot || null,
        autopilotMode: modalAutopilotCb.checked,
      });
      closeDelegationModal();
      showToast('已派发委派任务');
      await refreshSnapshot();
    } catch (err) {
      modalErrEl.textContent = cleanIpcErr(err, '创建委派任务失败');
      modalErrEl.classList.remove('hidden');
    } finally {
      modalBusy = false;
      modalSubmitBtn.disabled = false;
      const sp = modalSubmitBtn.querySelector('span');
      if (sp) sp.textContent = '派发给 Orca 规划执行';
    }
  }

  // ===== Snapshot & Event Loop =====
  function getContextKey(ctx, targetScope = scope) {
    return `${targetScope}|${ctx?.projectRoot || ''}|${ctx?.activeConversationId || ''}`;
  }

  function scheduleLiveRender() {
    if (destroyed || liveRenderRaf !== null) return;
    liveRenderRaf = requestAnimationFrame(() => {
      liveRenderRaf = null;
      if (!destroyed) renderBoard();
    });
  }

  function patchMountedCardToolText(taskId) {
    if (!lastSnapshot) return false;
    let taskObj = null;
    for (const w of lastSnapshot.works || []) {
      for (const r of w.rounds || []) {
        const hit = (r.tasks || []).find(t => (t.taskId || t.id) === taskId);
        if (hit) { taskObj = hit; break; }
      }
      if (taskObj) break;
    }
    if (!taskObj) {
      taskObj = (lastSnapshot.tasks || []).find(t => (t.taskId || t.id) === taskId) || null;
    }
    if (!taskObj) return false;

    const latestTool = String(taskObj.latestTool || '').trim();
    const liveAction = latestTool ? `正在调用工具：${latestTool}` : '';
    const updatedMs = parseSqliteUtc(taskObj.updated || taskObj.updatedAt) ?? Date.now();
    let patchedAny = false;

    for (const card of cardNodesByKey.values()) {
      const m = card._cardModel;
      if (!m) continue;
      const matchesSingle = m.taskId === taskId;
      const matchesWork = Boolean(
        m.isWorkCard
        && Array.isArray(m.rounds)
        && m.rounds.some(r => (r.tasks || []).some(t => (t.taskId || t.id) === taskId)),
      );
      if (!matchesSingle && !matchesWork) continue;
      m.updatedAtMs = updatedMs;
      if (m.column === 'running') {
        m.actionText = liveAction;
        if (card._actionLineEl) card._actionLineEl.classList.toggle('hidden', !liveAction);
        setTextIfChanged(card._actionEl, liveAction);
        if (card._actionEl && card._actionEl.title !== liveAction) card._actionEl.title = liveAction;
      }
      if (card.isConnected) updateCardTimeNode(card);
      patchedAny = true;
    }

    for (const row of listRowNodesByKey.values()) {
      const m = row._cardModel;
      if (!m) continue;
      const matchesSingle = m.taskId === taskId;
      const matchesWork = Boolean(
        m.isWorkCard
        && Array.isArray(m.rounds)
        && m.rounds.some(r => (r.tasks || []).some(t => (t.taskId || t.id) === taskId)),
      );
      if (!matchesSingle && !matchesWork) continue;
      m.updatedAtMs = updatedMs;
      if (m.column === 'running') {
        m.actionText = liveAction;
        if (row._subEl) {
          row._subEl.classList.toggle('hidden', !liveAction);
          setTextIfChanged(row._subEl, liveAction);
        }
      }
      if (row.isConnected && row._timeEl) {
        setTextIfChanged(row._timeEl, computeCardTimeBadge(m, Date.now()).text || '—');
      }
      patchedAny = true;
    }
    return patchedAny;
  }

  function scheduleToolPatch(taskId) {
    if (destroyed || !taskId) return;
    pendingToolPatchIds.add(taskId);
    if (toolPatchRaf !== null) return;
    toolPatchRaf = requestAnimationFrame(() => {
      toolPatchRaf = null;
      if (destroyed) return;
      const ids = [...pendingToolPatchIds];
      pendingToolPatchIds.clear();
      let needFullRender = false;
      for (const tid of ids) {
        if (!patchMountedCardToolText(tid)) needFullRender = true;
      }
      if (needFullRender) renderBoard();
    });
  }

  async function refreshSnapshot(forceImmediate = false) {
    if (destroyed) return;
    hostContext = hostApi.getContext ? hostApi.getContext() : hostContext;
    const requestedScope = scope;
    const requestedProjectRoot = hostContext?.projectRoot || '';
    const requestedConvId = hostContext?.activeConversationId || '';
    const ctxKey = getContextKey(hostContext, requestedScope);

    if (!forceImmediate && refreshInFlight && inFlightContextKey === ctxKey) {
      pendingRefresh = true;
      return;
    }

    refreshInFlight = true;
    inFlightContextKey = ctxKey;
    const reqSeq = ++refreshSeq;
    try {
      const snap = await hostApi.getTaskSnapshot({
        scope: requestedScope,
        conversationId: requestedScope === 'conversation' ? requestedConvId : null,
      });
      if (destroyed) return;
      const latestCtx = hostApi.getContext ? hostApi.getContext() : hostContext;
      const latestProjectRoot = latestCtx?.projectRoot || '';
      const latestConvId = latestCtx?.activeConversationId || '';
      const staleSeq = reqSeq !== refreshSeq;
      const staleScope = scope !== requestedScope;
      const staleProject = requestedScope === 'project' && (
        latestProjectRoot !== requestedProjectRoot
        || (latestProjectRoot && snap?.projectRoot && snap.projectRoot !== latestProjectRoot)
      );
      const staleConv = requestedScope === 'conversation' && (
        latestConvId !== requestedConvId
        || latestProjectRoot !== requestedProjectRoot
      );
      if (staleSeq || staleScope || staleProject || staleConv) {
        if (!staleSeq && (staleScope || staleProject || staleConv)) {
          pendingRefresh = true;
        }
        return;
      }
      hostContext = latestCtx;
      lastSnapshot = snap;
      if (typeof hostApi.getActiveConversations === 'function') {
        try {
          activeConversations = hostApi.getActiveConversations() || [];
        } catch {
          activeConversations = [];
        }
      }
      renderBoard();
    } catch {
    } finally {
      if (reqSeq === refreshSeq) {
        refreshInFlight = false;
        inFlightContextKey = '';
      }
      if (pendingRefresh && !destroyed) {
        pendingRefresh = false;
        scheduleRefresh();
      }
    }
  }

  function scheduleRefresh() {
    if (destroyed || refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refreshSnapshot();
    }, 50);
  }

  // ===== Control Wiring =====
  for (const [targetScope, btn] of [['all', btnScopeAll], ['project', btnScopeProject], ['conversation', btnScopeConv]]) {
    btn.onclick = () => {
      if (scope === targetScope) return;
      scope = targetScope;
      syncScopeButtons();
      persistUserPrefs();
      void refreshSnapshot(true);
    };
  }

  btnViewBoard.onclick = () => {
    if (viewMode === 'board') return;
    viewMode = 'board';
    persistUserPrefs();
    renderBoard();
  };
  btnSwimlane.onclick = () => {
    viewMode = viewMode === 'swimlane' ? 'board' : 'swimlane';
    persistUserPrefs();
    renderBoard();
  };
  btnViewList.onclick = () => {
    if (viewMode === 'list') return;
    viewMode = 'list';
    persistUserPrefs();
    renderBoard();
  };

  btnRefresh.onclick = () => void refreshSnapshot();
  btnBack.onclick = () => hostApi.backToWorkspace?.();
  btnAutopilot.onclick = async () => {
    if (typeof hostApi.setAutopilotMode !== 'function') return;
    btnAutopilot.disabled = true;
    try {
      const res = await hostApi.setAutopilotMode(!autopilotEnabled);
      autopilotEnabled = Boolean(res?.autopilotMode);
      syncAutopilotButton();
      showToast(autopilotEnabled ? '已开启无人值守托管' : '已关闭无人值守托管');
    } catch (err) {
      showToast(cleanIpcErr(err, '切换无人值守失败'), true);
    } finally {
      btnAutopilot.disabled = false;
    }
  };
  btnTemplates.onclick = () => hostApi.openTemplatesModal?.({ tab: 'batch' });
  btnNewTask.onclick = () => void openDelegationModal();
  emptyCtaCreate.onclick = () => void openDelegationModal();
  emptyCtaBack.onclick = () => hostApi.backToWorkspace?.();
  emptyCtaClear.onclick = () => {
    query = '';
    searchInput.value = '';
    agentFilter = 'all';
    agentSelect.value = 'all';
    kindFilter = 'all';
    kindSelect.value = 'all';
    columnFilter = 'all';
    attentionFilter = 'all';
    hideDone = false;
    persistUserPrefs();
    renderBoard();
  };

  searchInput.oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      query = searchInput.value || '';
      renderBoard();
    }, 90);
  };
  searchClearBtn.onclick = () => {
    query = '';
    searchInput.value = '';
    renderBoard();
    searchInput.focus();
  };
  agentSelect.onchange = () => {
    agentFilter = agentSelect.value || 'all';
    renderBoard();
  };
  kindSelect.onchange = () => {
    kindFilter = kindSelect.value || 'all';
    renderBoard();
  };
  btnHideDone.onclick = () => {
    hideDone = !hideDone;
    persistUserPrefs();
    renderBoard();
  };
  btnLiveChats.onclick = () => {
    showLiveChats = !showLiveChats;
    persistUserPrefs();
    if (typeof hostApi.getActiveConversations === 'function') {
      try { activeConversations = hostApi.getActiveConversations() || []; } catch {}
    }
    renderLiveChatsStrip();
  };

  drawerCloseBtn.onclick = closeDrawerAndRestorePosition;
  const drawerTabBtns = [tabOverviewBtn, tabLogsBtn, tabEvidenceBtn];
  for (const tabBtn of drawerTabBtns) {
    tabBtn.onclick = () => {
      drawerTab = tabBtn.dataset.tab || 'overview';
      const cardModel = findLatestCardModel(openDetailCardKey);
      if (cardModel) renderDetailDrawer(cardModel);
    };
  }
  drawerTabs.addEventListener('keydown', e => {
    const idx = drawerTabBtns.indexOf(document.activeElement);
    if (idx < 0) return;
    let nextIdx = -1;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % drawerTabBtns.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + drawerTabBtns.length) % drawerTabBtns.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = drawerTabBtns.length - 1;
    if (nextIdx >= 0) {
      e.preventDefault();
      const targetBtn = drawerTabBtns[nextIdx];
      drawerTab = targetBtn.dataset.tab || 'overview';
      const cardModel = findLatestCardModel(openDetailCardKey);
      if (cardModel) renderDetailDrawer(cardModel);
      targetBtn.focus();
    }
  });
  drawerBody.addEventListener('scroll', () => {
    if (!openDetailCardKey || drawerTab !== 'logs') return;
    const distFromBottom = drawerBody.scrollHeight - drawerBody.scrollTop - drawerBody.clientHeight;
    drawerFollowBottom = distFromBottom <= DRAWER_NEAR_BOTTOM_PX;
    if (drawerFollowBottom) drawerUnreadCount = 0;
    updateDrawerJumpBottomButton();
  });
  drawerJumpBottomBtn.onclick = () => {
    drawerFollowBottom = true;
    drawerUnreadCount = 0;
    drawerBody.scrollTop = drawerBody.scrollHeight;
    updateDrawerJumpBottomButton();
  };

  modalCloseBtn.onclick = closeDelegationModal;
  modalCancelBtn.onclick = closeDelegationModal;
  modalSubmitBtn.onclick = () => void submitDelegationModal();
  modalBackdrop.onclick = e => {
    if (e.target === modalBackdrop) closeDelegationModal();
  };

  const onKeyDown = e => {
    if (destroyed || root.offsetParent === null) return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      if (modalOpen) {
        e.preventDefault();
        closeDelegationModal();
        return;
      }
      if (openDetailCardKey) {
        e.preventDefault();
        closeDrawerAndRestorePosition();
        return;
      }
      if (attentionFilter !== 'all') {
        e.preventDefault();
        attentionFilter = 'all';
        renderBoard();
        return;
      }
    }
    const ae = document.activeElement;
    const tag = ae?.tagName;
    if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !modalOpen) {
        e.preventDefault();
        searchInput.focus();
      }
      return;
    }
    if (modalOpen || (ae && drawerEl.contains(ae)) || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (ae?.classList?.contains('tb-card')) {
        const listEl = ae.closest('.tb-column-list');
        if (!listEl) return;
        const cards = [...listEl.querySelectorAll('.tb-card')];
        const idx = cards.indexOf(ae);
        if (idx < 0) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          const next = cards[idx + (e.key === 'ArrowDown' ? 1 : -1)];
          if (next) {
            e.preventDefault();
            next.focus();
          }
          return;
        }
        const colEl = ae.closest('.tb-column, .tb-lane-col');
        const colContainer = colEl?.parentElement;
        if (!colEl || !colContainer) return;
        const visibleCols = [...colContainer.children].filter(
          c => !c.classList.contains('hidden') && c.querySelector('.tb-card'),
        );
        const cIdx = visibleCols.indexOf(colEl);
        if (cIdx < 0) return;
        const nextCol = visibleCols[cIdx + (e.key === 'ArrowRight' ? 1 : -1)];
        if (nextCol) {
          const targetCards = [...nextCol.querySelectorAll('.tb-card')];
          const target = targetCards[Math.min(idx, targetCards.length - 1)];
          if (target) {
            e.preventDefault();
            target.focus();
          }
        }
        return;
      }
      if (ae?.classList?.contains('tb-list-row') && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        const rows = [...listRowsWrap.querySelectorAll('.tb-list-row')];
        const idx = rows.indexOf(ae);
        const next = idx >= 0 ? rows[idx + (e.key === 'ArrowDown' ? 1 : -1)] : null;
        if (next) {
          e.preventDefault();
          next.focus();
        }
      }
    }
  };
  document.addEventListener('keydown', onKeyDown);

  const unsubscribe = hostApi.subscribeTaskEvents(evt => {
    if (destroyed || !evt) return;
    if (evt.type === 'host.context_changed') {
      const prevProjectRoot = hostContext?.projectRoot || '';
      const prevConvId = hostContext?.activeConversationId || '';
      hostContext = evt.context || (hostApi.getContext ? hostApi.getContext() : hostContext);
      if (typeof hostContext?.autopilotMode === 'boolean') {
        autopilotEnabled = hostContext.autopilotMode;
        syncAutopilotButton();
      }
      const projectChanged = (hostContext?.projectRoot || '') !== prevProjectRoot;
      const convChanged = (hostContext?.activeConversationId || '') !== prevConvId;
      if ((scope === 'project' && projectChanged) || (scope === 'conversation' && (projectChanged || convChanged))) {
        refreshSeq += 1;
        void refreshSnapshot(true);
      } else if (scope === 'conversation' || scope === 'project') {
        void refreshSnapshot();
      } else {
        scheduleRefresh();
      }
      return;
    }
    if (evt.type === 'settings.updated') {
      if (typeof evt.payload?.autopilotMode === 'boolean') {
        autopilotEnabled = evt.payload.autopilotMode;
        syncAutopilotButton();
      }
      return;
    }
    if ((evt.type === 'tool.started' || evt.type === 'tool.finished') && evt.taskId && lastSnapshot) {
      handleDrawerLiveEvent(evt);
      if (applyLiveToolEventToSnapshot(lastSnapshot, evt)) {
        scheduleToolPatch(evt.taskId);
        return;
      }
    }
    if ([
      'task.control_pause_requested',
      'task.control_paused',
      'task.control_resumed',
      'task.question_requested',
      'task.question_answered',
      'task.quota_waiting',
      'task.quota_resuming',
      'task.quota_wait_cleared',
    ].includes(evt.type)) {
      handleDrawerLiveEvent(evt);
      if (lastSnapshot && applyLiveControlEventToSnapshot(lastSnapshot, evt)) {
        scheduleLiveRender();
      }
      scheduleRefresh();
      return;
    }
    if (evt.type === 'conversation.replying' || evt.type === 'queue.updated') {
      if (typeof hostApi.getActiveConversations === 'function') {
        try { activeConversations = hostApi.getActiveConversations() || []; } catch {}
        renderLiveChatsStrip();
      }
      return;
    }
    handleDrawerLiveEvent(evt);
    if ([
      'task.created',
      'task.updated',
      'task.question_requested',
      'task.question_answered',
      'task.question_resolved',
      'task.control_followup_queued',
      'task.control_followup_delivered',
      'task.control_followup_failed',
      'task.control_pause_requested',
      'task.control_paused',
      'task.control_resumed',
      'task.quota_waiting',
      'task.quota_resuming',
      'task.quota_wait_cleared',
      'approval.requested',
      'approval.resolved',
      'delivery.updated',
      'workflow.updated',
      'handoff.updated',
      'test.started',
      'test.finished',
      'run.updated',
      'conversation.updated',
      'conversation.deleted',
    ].includes(evt.type)) {
      scheduleRefresh();
    }
  });

  await refreshSnapshot(true);

  return {
    onShow: ctx => {
      if (ctx) hostContext = ctx;
      void refreshSnapshot(true);
    },
    onHide: () => {
      clearTimeout(refreshTimer);
      refreshTimer = null;
      if (liveRenderRaf !== null) { cancelAnimationFrame(liveRenderRaf); liveRenderRaf = null; }
      if (toolPatchRaf !== null) { cancelAnimationFrame(toolPatchRaf); toolPatchRaf = null; }
      pendingToolPatchIds.clear();
      clearTimeout(drawerSilentRefreshTimer);
      drawerSilentRefreshTimer = null;
      clearTimeout(drawerLiveRenderTimer);
      drawerLiveRenderTimer = null;
      clearInterval(tickTimer);
      tickTimer = null;
    },
    unmount: () => {
      destroyed = true;
      document.removeEventListener('keydown', onKeyDown);
      clearTimeout(refreshTimer);
      refreshTimer = null;
      clearTimeout(drawerSilentRefreshTimer);
      drawerSilentRefreshTimer = null;
      clearTimeout(drawerLiveRenderTimer);
      drawerLiveRenderTimer = null;
      clearTimeout(searchTimer);
      searchTimer = null;
      clearTimeout(toastTimer);
      toastTimer = null;
      if (liveRenderRaf !== null) { cancelAnimationFrame(liveRenderRaf); liveRenderRaf = null; }
      if (toolPatchRaf !== null) { cancelAnimationFrame(toolPatchRaf); toolPatchRaf = null; }
      pendingToolPatchIds.clear();
      clearInterval(tickTimer);
      tickTimer = null;
      for (const cardNode of cardNodesByKey.values()) {
        if (cardNode._moveTimer) {
          clearTimeout(cardNode._moveTimer);
          cardNode._moveTimer = null;
        }
      }
      try { unsubscribe(); } catch {}
      drawerReworkDrafts.clear();
      drawerGuidanceDrafts.clear();
      drawerExpandedKeys.clear();
      cardNodesByKey.clear();
      listRowNodesByKey.clear();
      attentionPillNodes.clear();
      expandedWorkIds.clear();
      columnNodes.clear();
      swimlaneNodesByConvId.clear();
      container.replaceChildren();
    },
  };
}
