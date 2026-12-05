import {
  BOARD_COLUMNS,
  KIND_FILTER_OPTIONS,
  applyLiveToolEventToSnapshot,
  buildBoardViewModel,
  formatActorText,
  formatDurationMs,
  formatRelativeTime,
  parseSqliteUtc,
} from './board-model.mjs';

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
    const start = cardModel.startedAtMs ?? cardModel.createdAtMs ?? nowMs;
    const elapsed = Math.max(0, nowMs - start);
    const dur = formatDurationMs(elapsed) || '00:00';
    const lastUpd = cardModel.updatedAtMs ?? start;
    const stale = (nowMs - lastUpd) >= STALE_RUNNING_MS;
    return {
      text: stale ? `${dur} · 长时间未更新` : dur,
      tone: stale ? 'stale' : 'running',
      pulse: true,
      title: stale ? '任务超过 5 分钟无工具或状态更新，可点「详情」排查或停止' : `已运行 ${dur}`,
    };
  }
  if (cardModel.column === 'attention') {
    const since = cardModel.waitingSinceMs ?? cardModel.updatedAtMs ?? cardModel.createdAtMs;
    const rel = since ? formatRelativeTime(since, nowMs) : '';
    const dur = since && (nowMs - since) >= 60000 ? formatDurationMs(nowMs - since) : '';
    return {
      text: dur ? `已等 ${dur}` : (rel ? `触发于 ${rel}` : ''),
      tone: 'attention',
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
  let query = '';
  let agentFilter = 'all';
  let kindFilter = 'all';

  let lastSnapshot = null;
  let lastViewModel = null;
  let activeConversations = [];
  let hostContext = hostApi.getContext ? hostApi.getContext() : {};
  let autopilotEnabled = Boolean(hostContext?.autopilotMode);
  let bulkApproveConfirmPending = false;
  let bulkApproveBusy = false;
  let refreshTimer = null;
  let searchTimer = null;
  let tickTimer = null;
  let toastTimer = null;
  let refreshInFlight = false;
  let pendingRefresh = false;
  let refreshSeq = 0;
  let destroyed = false;

  // Drawer & modal state
  let openDetailCardKey = null;
  let drawerTab = 'overview'; // 'overview' | 'logs' | 'evidence'
  let drawerSeq = 0;
  let drawerDetailData = { run: null, task: null, events: [], handoffs: [], loading: false, error: '' };
  let drawerActionBusy = false;
  let drawerActionMsg = '';
  let drawerActionIsError = false;
  let drawerReworkOpen = false;
  let drawerReworkText = '';
  let drawerGuidanceText = '';
  let drawerMergeConfirmPending = false;
  let modalOpen = false;
  let modalAgents = [];
  let modalRoles = [];
  let modalBusy = false;

  const cardNodesByKey = new Map();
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
    let bulkBtn = null;
    if (colDef.id === 'attention') {
      bulkBtn = makeButton({
        cls: 'tb-col-bulk-btn hidden',
        text: '全部放行',
        action: 'bulk-approve-attention',
        title: '一键放行等我处理列中的非红线审批与待验收交付',
      });
      colHeadRight.append(bulkBtn);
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
    columnNodes.set(colDef.id, { colEl, colCount, listEl, emptyEl, colFoot, bulkBtn });
  }

  const swimlanesWrap = document.createElement('div');
  swimlanesWrap.className = 'tb-swimlanes hidden';

  const listViewWrap = document.createElement('div');
  listViewWrap.className = 'tb-list-wrap hidden';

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
  const drawerBadge = document.createElement('span');
  drawerBadge.className = 'tb-badge';
  const drawerHeadRight = document.createElement('div');
  drawerHeadRight.className = 'tb-drawer-head-actions';
  const drawerJumpBtn = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '定位原会话 →' });
  const drawerCloseBtn = makeButton({ cls: 'tb-ghost-btn tb-icon-only', icon: 'close', title: '关闭详情 (Esc)' });
  drawerCloseBtn.setAttribute('aria-label', '关闭详情');
  drawerHeadRight.append(drawerJumpBtn, drawerCloseBtn);
  drawerHeadTop.append(drawerBadge, drawerHeadRight);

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
  const tabLogsBtn = makeButton({ cls: 'tb-drawer-tab', text: '实时日志', dataset: { tab: 'logs' } });
  const tabEvidenceBtn = makeButton({ cls: 'tb-drawer-tab', text: '交付与证据', dataset: { tab: 'evidence' } });
  drawerTabs.append(tabOverviewBtn, tabLogsBtn, tabEvidenceBtn);

  const drawerBody = document.createElement('div');
  drawerBody.className = 'tb-drawer-body';

  drawerEl.append(drawerHead, drawerActionsBar, drawerTabs, drawerBody);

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

  root.append(toastEl, header, toolbar, liveChatsStrip, workspaceSplit, modalBackdrop);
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
      lbl.textContent = `${prog.succeeded}/${prog.total} 子任务`;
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
      if (cardModel.isFailure && !isDuo && ['FAILED', 'INTERRUPTED'].includes(cardModel.state) && typeof hostApi.retryTask === 'function') {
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

      const obj = document.createElement('div');
      obj.className = 'tb-card-objective';

      const signals = document.createElement('div');
      signals.className = 'tb-card-signals hidden';

      const meta = document.createElement('div');
      meta.className = 'tb-card-meta';

      const actorLine = document.createElement('div');
      actorLine.className = 'tb-card-line';
      const actorLbl = document.createElement('span');
      actorLbl.className = 'tb-meta-lbl';
      actorLbl.textContent = '执行者';
      const actorVal = document.createElement('span');
      actorVal.className = 'tb-meta-val';
      actorLine.append(actorLbl, actorVal);

      const actionLine = document.createElement('div');
      actionLine.className = 'tb-card-line';
      const actionLbl = document.createElement('span');
      actionLbl.className = 'tb-meta-lbl';
      actionLbl.textContent = '当前动作';
      const actionVal = document.createElement('span');
      actionVal.className = 'tb-meta-val tb-action-val';
      actionLine.append(actionLbl, actionVal);

      meta.append(actorLine, actionLine);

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

      card.append(topRow, obj, signals, meta, waitingList, roundsSection, foot);
      card._badgeEl = badge;
      card._projEl = projTag;
      card._convEl = convTag;
      card._timeEl = timeEl;
      card._objEl = obj;
      card._signalsEl = signals;
      card._actorLabelEl = actorLbl;
      card._actorEl = actorVal;
      card._actionLineEl = actionLine;
      card._actionLabelEl = actionLbl;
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
    card.dataset.approval = cardModel.isHumanApproval ? 'human' : (cardModel.isAgentReview ? 'agent-review' : '');
    card.dataset.acceptance = cardModel.isHumanAcceptance ? 'pending' : (cardModel.acceptanceStatus || '');

    const isSelected = openDetailCardKey === cacheKey;
    setClassIfChanged(
      card,
      `tb-card tone-${cardModel.badgeTone || 'neutral'}${cardModel.isHumanApproval ? ' is-human-approval' : ''}${cardModel.isHumanAcceptance ? ' is-human-acceptance' : ''}${cardModel.isFailure ? ' is-failure' : ''}${isSelected ? ' is-selected' : ''}`,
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
    setTextIfChanged(card._actorLabelEl, isWf ? '当前责任方' : '执行者');
    setTextIfChanged(card._actorEl, cardModel.actorText);

    const actionText = String(cardModel.actionText || '').trim();
    const isRunningCol = cardModel.column === 'running';
    if (card._actionLineEl) card._actionLineEl.classList.toggle('hidden', !actionText);
    card._actionLabelEl.classList.toggle('hidden', isRunningCol);
    setTextIfChanged(card._actionLabelEl, isWf ? '下一步' : '当前动作');
    setTextIfChanged(card._actionEl, actionText);

    syncWaitingList(card._waitingListEl, cardModel.waitingItems);
    syncRoundsSection(card, cardModel);
    syncCardQuickActions(card._quickActionsWrap, cardModel);

    const showAttentionCta = Boolean(cardModel.column === 'attention' && cardModel.primaryActionLabel);
    if (card._ctaBtn) {
      card._ctaBtn.classList.toggle('hidden', !showAttentionCta);
      setTextIfChanged(card._ctaBtn, showAttentionCta ? cardModel.primaryActionLabel : '');
    }

    const jumpText = cardModel.isHumanApproval
      ? (cardModel.isLatestRun ? '进入审批 →' : '进入该轮审批 →')
      : cardModel.isHumanAcceptance
        ? '进入验收 →'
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

  function renderListView(model) {
    const cards = model.flatCards || [];
    if (!cards.length) {
      listViewWrap.replaceChildren();
      return;
    }
    const table = document.createElement('div');
    table.className = 'tb-list-table';
    const thead = document.createElement('div');
    thead.className = 'tb-list-head';
    for (const colTitle of ['状态', '任务目标与证据', '项目 / 会话', '执行者', '时间', '操作']) {
      const cell = document.createElement('div');
      cell.className = 'tb-list-th';
      cell.textContent = colTitle;
      thead.append(cell);
    }
    table.append(thead);

    const colLabelById = Object.fromEntries(BOARD_COLUMNS.map(c => [c.id, c.label]));
    const nowMs = Date.now();
    for (const cardModel of cards) {
      const row = document.createElement('div');
      row.className = `tb-list-row${openDetailCardKey === cardModel.cardKey ? ' is-selected' : ''}`;
      row.dataset.cardKey = cardModel.cardKey;
      row.dataset.taskId = cardModel.taskId || '';
      row.dataset.column = cardModel.column;

      const cStatus = document.createElement('div');
      cStatus.className = 'tb-list-cell';
      const badge = document.createElement('span');
      badge.className = `tb-badge ${cardModel.badgeTone || 'neutral'}`;
      badge.textContent = cardModel.badgeText || colLabelById[cardModel.column] || '';
      cStatus.append(badge);

      const cObj = document.createElement('div');
      cObj.className = 'tb-list-cell tb-list-obj-col';
      const objTitle = document.createElement('div');
      objTitle.className = 'tb-list-obj';
      objTitle.textContent = cardModel.objectiveText;
      cObj.append(objTitle);
      if (cardModel.actionText) {
        const sub = document.createElement('div');
        sub.className = 'tb-list-sub';
        sub.textContent = cardModel.actionText;
        cObj.append(sub);
      }
      if (cardModel.subtaskProgress || cardModel.evidenceSignals || cardModel.branch) {
        const sigBox = document.createElement('div');
        sigBox.className = 'tb-card-signals';
        syncSignalsRow(sigBox, cardModel);
        if (!sigBox.classList.contains('hidden')) cObj.append(sigBox);
      }

      const cConv = document.createElement('div');
      cConv.className = 'tb-list-cell';
      if (cardModel.projectName && scope === 'all') {
        const pr = document.createElement('span');
        pr.className = 'tb-card-proj';
        pr.textContent = cardModel.projectName;
        cConv.append(pr);
      }
      const convSpan = document.createElement('span');
      convSpan.className = 'tb-list-conv';
      convSpan.textContent = cardModel.conversationTitle;
      cConv.append(convSpan);

      const cActor = document.createElement('div');
      cActor.className = 'tb-list-cell tb-list-actor';
      cActor.textContent = cardModel.actorText;

      const cTime = document.createElement('div');
      cTime.className = 'tb-list-cell tb-list-time';
      const tInfo = computeCardTimeBadge(cardModel, nowMs);
      cTime.textContent = tInfo.text || '—';

      const cAct = document.createElement('div');
      cAct.className = 'tb-list-cell tb-list-actions';
      const quickBox = document.createElement('div');
      quickBox.className = 'tb-card-quick-actions';
      syncCardQuickActions(quickBox, cardModel);
      const jumpBtn = makeButton({
        cls: cardModel.column === 'attention' && cardModel.primaryActionLabel ? 'tb-card-cta-btn' : 'tb-quick-btn',
        text: cardModel.primaryActionLabel || '定位',
      });
      jumpBtn.onclick = e => {
        e.stopPropagation();
        triggerCardPrimaryNavigation(cardModel);
      };
      cAct.append(quickBox, jumpBtn);

      row.append(cStatus, cObj, cConv, cActor, cTime, cAct);
      row.onclick = e => {
        if (e.target.closest('button')) return;
        openDetailDrawer(cardModel);
      };
      table.append(row);
    }
    listViewWrap.replaceChildren(table);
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

  function ensureRunningTickLoop(hasRunningCards) {
    const visible = root.isConnected && root.offsetParent !== null;
    if (visible && hasRunningCards && !tickTimer) {
      tickTimer = setInterval(() => {
        if (destroyed || root.offsetParent === null) return;
        const nowMs = Date.now();
        for (const card of cardNodesByKey.values()) {
          if (card.isConnected && card.dataset.column === 'running') {
            updateCardTimeNode(card, nowMs);
          }
        }
        if (viewMode === 'list' && lastViewModel) {
          for (const row of listViewWrap.querySelectorAll('.tb-list-row[data-column="running"]')) {
            const cardModel = lastViewModel.flatCards.find(c => c.cardKey === row.dataset.cardKey);
            const tCell = row.querySelector('.tb-list-time');
            if (cardModel && tCell) {
              setTextIfChanged(tCell, computeCardTimeBadge(cardModel, nowMs).text || '—');
            }
          }
        }
      }, 1000);
    } else if ((!visible || !hasRunningCards) && tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function syncDrawerWithLatestModel(model) {
    if (!openDetailCardKey) return;
    const updatedCard = (model.scopedCards || model.flatCards || []).find(c => c.cardKey === openDetailCardKey)
      || findLatestCardModel(openDetailCardKey);
    if (updatedCard) {
      renderDetailDrawer(updatedCard);
    }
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

  function collectAttentionBulkActionables(attentionCards = []) {
    const actionables = [];
    let redlineSkippedCount = 0;
    for (const card of attentionCards) {
      const ap = card?.pendingApproval;
      if (ap && ap.actionDigest) {
        if (ap.hardRedline) {
          redlineSkippedCount += 1;
          continue;
        }
        if (typeof hostApi.resolveApproval === 'function') {
          actionables.push({ type: 'approval', ap, card });
        }
        continue;
      }
      const del = card?.latestDelivery;
      if (!ap && del?.id && del.acceptanceStatus === 'pending' && typeof hostApi.acceptDelivery === 'function') {
        actionables.push({ type: 'delivery', delivery: del, card });
      }
    }
    return {
      actionables,
      redlineSkippedCount,
      hasGitMerge: actionables.some(item => item.type === 'approval' && item.ap.kind === 'git_merge'),
    };
  }

  async function runBulkApproveAttention() {
    if (bulkApproveBusy || !lastViewModel) return;
    const attentionCards = lastViewModel.columns?.attention || [];
    const { actionables, redlineSkippedCount, hasGitMerge } = collectAttentionBulkActionables(attentionCards);
    if (!actionables.length) {
      if (redlineSkippedCount > 0) {
        showToast(`当前仅剩 ${redlineSkippedCount} 项硬红线审批，需人工核对后单独处理`, true);
      }
      return;
    }
    if (hasGitMerge && !bulkApproveConfirmPending) {
      bulkApproveConfirmPending = true;
      renderBoard();
      return;
    }
    bulkApproveConfirmPending = false;
    bulkApproveBusy = true;
    renderBoard();

    let okCount = 0;
    let failCount = 0;
    try {
      for (const item of actionables) {
        try {
          if (item.type === 'approval') {
            await hostApi.resolveApproval({
              approvalId: item.ap.id,
              decision: 'approved',
              actionDigest: item.ap.actionDigest,
            });
            okCount += 1;
          } else if (item.type === 'delivery') {
            await hostApi.acceptDelivery({
              deliveryId: item.delivery.id,
              comment: '任务看板批量验收通过',
            });
            okCount += 1;
          }
        } catch {
          failCount += 1;
        }
      }
    } finally {
      bulkApproveBusy = false;
      await refreshSnapshot();
    }

    const parts = [];
    if (okCount > 0) parts.push(`已批量放行 ${okCount} 项`);
    if (redlineSkippedCount > 0) parts.push(`跳过 ${redlineSkippedCount} 项硬红线审批`);
    if (failCount > 0) parts.push(`${failCount} 项未成功`);
    showToast(parts.join('，') || '未执行任何放行操作', failCount > 0 && okCount === 0);
  }

  function syncScopeButtons() {
    btnScopeAll.classList.toggle('active', scope === 'all');
    btnScopeProject.classList.toggle('active', scope === 'project');
    btnScopeConv.classList.toggle('active', scope === 'conversation');
  }

  function renderBoard() {
    if (destroyed) return;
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
    renderLiveChatsStrip();

    // Remove card nodes no longer present in the scoped model
    const scopedCardKeys = new Set(model.flatCards.map(c => c.cardKey || c.taskId));
    for (const [k, node] of cardNodesByKey.entries()) {
      if (!scopedCardKeys.has(k)) {
        node.remove();
        cardNodesByKey.delete(k);
      }
    }

    const isFiltered = Boolean(query.trim() || agentFilter !== 'all' || kindFilter !== 'all' || columnFilter !== 'all' || hideDone);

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

        if (colDef.id === 'attention' && colSlot.bulkBtn) {
          const { actionables, redlineSkippedCount, hasGitMerge } = collectAttentionBulkActionables(allCards);
          if (!actionables.length) {
            bulkApproveConfirmPending = false;
            colSlot.bulkBtn.classList.add('hidden');
            colSlot.bulkBtn.classList.remove('is-confirm');
          } else {
            colSlot.bulkBtn.classList.remove('hidden');
            colSlot.bulkBtn.disabled = bulkApproveBusy;
            const confirming = hasGitMerge && bulkApproveConfirmPending;
            colSlot.bulkBtn.classList.toggle('is-confirm', confirming);
            setTextIfChanged(colSlot.bulkBtn, bulkApproveBusy ? '放行中…' : (confirming ? '确认全部放行？' : '全部放行'));
            colSlot.bulkBtn.title = confirming
              ? '再次点击确认执行批量放行（含本地合并，不执行 git push）'
              : (redlineSkippedCount > 0
                ? `一键放行 ${actionables.length} 项（将保留 ${redlineSkippedCount} 项硬红线审批单独确认）`
                : `一键放行 ${actionables.length} 项审批与交付验收`);
            colSlot.bulkBtn.onclick = () => void runBulkApproveAttention();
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

    ensureRunningTickLoop(model.summary.running > 0);
    if (openDetailCardKey) syncDrawerWithLatestModel(model);
  }

  function updateEmptyState(trulyEmpty, isFiltered) {
    if (trulyEmpty) {
      emptyTitle.textContent = scope === 'conversation' ? '当前会话暂无委派任务' : '当前范围内暂无任务记录';
      emptyDesc.textContent = '点击下方按钮直接发起委派，或返回对话让 Orca 拆解工程任务；各 Agent 的进展、审批与验收将在此实时呈现。';
      emptyCtaCreate.classList.remove('hidden');
      emptyCtaClear.classList.add('hidden');
    } else if (isFiltered) {
      emptyTitle.textContent = '没有符合筛选条件的任务';
      emptyDesc.textContent = '可调整搜索词、执行者或类型筛选，或点击清除所有筛选条件。';
      emptyCtaCreate.classList.add('hidden');
      emptyCtaClear.classList.remove('hidden');
    }
  }

  // ===== Right-Side Detail Drawer =====
  function findLatestCardModel(cardKey) {
    if (!cardKey) return null;
    const pool = lastViewModel?.scopedCards || lastViewModel?.flatCards;
    if (pool) {
      const m = pool.find(c => c.cardKey === cardKey);
      if (m) return m;
    }
    return cardNodesByKey.get(cardKey)?._cardModel || null;
  }

  async function loadDrawerDetails(cardModel) {
    if (!cardModel) return;
    const seq = ++drawerSeq;
    drawerDetailData = { ...drawerDetailData, loading: true, error: '' };
    renderDetailDrawer(cardModel);
    try {
      const [runRes, taskRes, eventsRes, handoffsRes] = await Promise.all([
        cardModel.runId && typeof hostApi.getRunDetail === 'function' ? hostApi.getRunDetail(cardModel.runId).catch(() => null) : null,
        cardModel.taskId && typeof hostApi.getTaskStatus === 'function' ? hostApi.getTaskStatus(cardModel.taskId).catch(() => null) : null,
        cardModel.runId && typeof hostApi.replayRunEvents === 'function' ? hostApi.replayRunEvents(cardModel.runId, 0, 120).catch(() => null) : null,
        cardModel.workId && typeof hostApi.listWorkHandoffs === 'function' ? hostApi.listWorkHandoffs(cardModel.workId).catch(() => []) : [],
      ]);
      if (destroyed || seq !== drawerSeq) return;
      drawerDetailData = {
        run: runRes,
        task: taskRes,
        events: Array.isArray(eventsRes?.events) ? eventsRes.events : [],
        handoffs: Array.isArray(handoffsRes) ? handoffsRes : [],
        loading: false,
        error: '',
      };
      renderDetailDrawer(findLatestCardModel(cardModel.cardKey) || cardModel);
    } catch (err) {
      if (destroyed || seq !== drawerSeq) return;
      drawerDetailData = { ...drawerDetailData, loading: false, error: cleanIpcErr(err, '加载详情失败') };
      renderDetailDrawer(findLatestCardModel(cardModel.cardKey) || cardModel);
    }
  }

  function openDetailDrawer(cardModel) {
    if (!cardModel) return;
    openDetailCardKey = cardModel.cardKey;
    drawerActionMsg = '';
    drawerActionIsError = false;
    drawerReworkOpen = false;
    drawerMergeConfirmPending = false;
    drawerEl.classList.remove('hidden');
    for (const node of cardNodesByKey.values()) {
      node.classList.toggle('is-selected', node.dataset.cardKey === openDetailCardKey);
    }
    renderDetailDrawer(cardModel);
    void loadDrawerDetails(cardModel);
  }

  function closeDetailDrawer() {
    if (!openDetailCardKey) return;
    openDetailCardKey = null;
    drawerSeq += 1;
    drawerEl.classList.add('hidden');
    for (const node of cardNodesByKey.values()) node.classList.remove('is-selected');
  }

  async function performDrawerAction(cardModel, fn, okMsg) {
    if (drawerActionBusy) return;
    drawerActionBusy = true;
    drawerActionMsg = '';
    drawerActionIsError = false;
    renderDetailDrawer(cardModel);
    try {
      await fn();
      drawerActionMsg = okMsg || '操作成功';
      drawerActionIsError = false;
      drawerReworkOpen = false;
      drawerReworkText = '';
      drawerGuidanceText = '';
      drawerMergeConfirmPending = false;
      await refreshSnapshot();
      const updated = findLatestCardModel(cardModel.cardKey) || cardModel;
      await loadDrawerDetails(updated);
    } catch (err) {
      drawerActionMsg = cleanIpcErr(err);
      drawerActionIsError = true;
    } finally {
      drawerActionBusy = false;
      if (!destroyed && openDetailCardKey) {
        renderDetailDrawer(findLatestCardModel(cardModel.cardKey) || cardModel);
      }
    }
  }

  function buildDrawerActionsBar(cardModel) {
    const run = drawerDetailData.run;
    const task = drawerDetailData.task;
    const ap = cardModel.pendingApproval
      || run?.approvals?.find(a => a.decision === 'pending' && (!cardModel.taskId || !a.taskId || a.taskId === cardModel.taskId))
      || (cardModel.isWorkCard ? run?.approvals?.find(a => a.decision === 'pending') : null)
      || null;
    const delivery = run?.delivery || cardModel.latestDelivery || null;
    const isDuo = cardModel.workflowMode === 'duo' || cardModel.workflowMode === 'agy_codex_accept';
    const wf = run?.workflowSession || null;

    const nodes = [];
    if (ap && ap.actionDigest && typeof hostApi.resolveApproval === 'function') {
      const apCard = document.createElement('div');
      apCard.className = 'tb-drawer-action-card is-warn';
      const title = document.createElement('div');
      title.className = 'tb-da-title';
      title.textContent = ap.kind === 'git_merge'
        ? `待审批合并：${ap.branch ? `${ap.branch} → ` : ''}${ap.targetBranch || 'main'}`
        : `待人工审批：${ap.title || '敏感操作'}`;
      apCard.append(title);
      if (ap.description) {
        const desc = document.createElement('div');
        desc.className = 'tb-da-desc';
        desc.textContent = ap.description;
        apCard.append(desc);
      }
      const btnRow = document.createElement('div');
      btnRow.className = 'tb-da-btns';
      if (ap.kind === 'git_merge' && drawerMergeConfirmPending) {
        const confirmBtn = makeButton({ cls: 'tb-primary-btn tb-sm-btn', text: `确认合并到 ${ap.targetBranch || 'main'}`, icon: 'check' });
        confirmBtn.disabled = drawerActionBusy;
        confirmBtn.onclick = () => performDrawerAction(cardModel, () => hostApi.resolveApproval({ approvalId: ap.id, decision: 'approved', actionDigest: ap.actionDigest }), '已批准合并分支');
        const cancelConfirm = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '取消确认' });
        cancelConfirm.disabled = drawerActionBusy;
        cancelConfirm.onclick = () => { drawerMergeConfirmPending = false; renderDetailDrawer(cardModel); };
        btnRow.append(confirmBtn, cancelConfirm);
      } else {
        const approveBtn = makeButton({ cls: 'tb-primary-btn tb-sm-btn', text: ap.kind === 'git_merge' ? '批准合并' : '批准' });
        approveBtn.disabled = drawerActionBusy;
        approveBtn.onclick = () => {
          if (ap.kind === 'git_merge') {
            drawerMergeConfirmPending = true;
            renderDetailDrawer(cardModel);
            return;
          }
          void performDrawerAction(cardModel, () => hostApi.resolveApproval({ approvalId: ap.id, decision: 'approved', actionDigest: ap.actionDigest }), '已批准操作');
        };
        const rejectBtn = makeButton({ cls: 'tb-danger-btn tb-sm-btn', text: '拒绝' });
        rejectBtn.disabled = drawerActionBusy;
        rejectBtn.onclick = () => performDrawerAction(cardModel, () => hostApi.resolveApproval({ approvalId: ap.id, decision: 'rejected', actionDigest: ap.actionDigest }), '已拒绝该审批');
        btnRow.append(approveBtn, rejectBtn);
      }
      apCard.append(btnRow);
      nodes.push(apCard);
    }

    if (delivery && delivery.acceptanceStatus === 'pending' && typeof hostApi.acceptDelivery === 'function') {
      const delCard = document.createElement('div');
      delCard.className = 'tb-drawer-action-card is-warn';
      const title = document.createElement('div');
      title.className = 'tb-da-title';
      title.textContent = `第 ${delivery.roundNo || cardModel.latestRoundNo} 轮交付待验收`;
      const btnRow = document.createElement('div');
      btnRow.className = 'tb-da-btns';
      const accBtn = makeButton({ cls: 'tb-primary-btn tb-sm-btn', text: '验收通过' });
      accBtn.disabled = drawerActionBusy;
      accBtn.onclick = () => performDrawerAction(cardModel, () => hostApi.acceptDelivery({ deliveryId: delivery.id }), '已确认验收通过');
      const reworkToggle = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: drawerReworkOpen ? '收起反馈' : '退回修改' });
      reworkToggle.disabled = drawerActionBusy;
      reworkToggle.onclick = () => { drawerReworkOpen = !drawerReworkOpen; renderDetailDrawer(cardModel); };
      btnRow.append(accBtn, reworkToggle);
      delCard.append(title, btnRow);

      if (drawerReworkOpen) {
        const ta = document.createElement('textarea');
        ta.className = 'tb-da-textarea';
        ta.rows = 2;
        ta.placeholder = '输入具体缺陷或修改要求，将自动触发下一轮修复…';
        ta.value = drawerReworkText;
        ta.oninput = () => { drawerReworkText = ta.value; };
        const submitRework = makeButton({ cls: 'tb-warn-btn tb-sm-btn', text: '提交修改要求并返工' });
        submitRework.disabled = drawerActionBusy;
        submitRework.onclick = () => {
          const fb = drawerReworkText.trim();
          if (!fb) { drawerActionMsg = '请先填写修改说明'; drawerActionIsError = true; renderDetailDrawer(cardModel); return; }
          void performDrawerAction(cardModel, () => hostApi.requestDeliveryChanges({ deliveryId: delivery.id, feedback: fb, autoDispatch: true }), '已提交返工并触发新一轮修改');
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
      gIn.placeholder = '给协作流程补充人工指导意见…';
      gIn.value = drawerGuidanceText;
      gIn.oninput = () => { drawerGuidanceText = gIn.value; };
      const gSend = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '发送引导' });
      gSend.disabled = drawerActionBusy;
      gSend.onclick = () => {
        const txt = drawerGuidanceText.trim();
        if (!txt) return;
        void performDrawerAction(cardModel, () => hostApi.addWorkflowGuidance({ workId: cardModel.workId, content: txt }), '已投递引导意见');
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

  function formatEventSummary(evt) {
    const payload = evt?.payload || {};
    switch (evt?.type) {
      case 'task.created': return '创建任务';
      case 'task.updated': return `状态更新为 ${payload.state || payload.acceptanceState || ''}${payload.waitingReason ? `（${payload.waitingReason}）` : ''}`;
      case 'tool.started': return `调用工具：${payload.toolName || '未知工具'}`;
      case 'tool.finished': return `工具完成：${payload.toolName || ''}`;
      case 'approval.requested': return `请求审批：${payload.title || ''}`;
      case 'approval.resolved': return `审批结果：${payload.decision || ''}（${payload.title || ''}）`;
      case 'artifact.created': return `产出产物：${payload.kind || ''}`;
      case 'usage.updated': return `用量更新：${payload.totalTokens ? `${payload.totalTokens} tokens` : ''}`;
      case 'delivery.updated': return `交付状态：${payload.status || ''}`;
      case 'workflow.updated': return `协作阶段：${payload.workflowSession?.nextStep || payload.workflowSession?.phase || ''}`;
      default: return evt?.type || '事件';
    }
  }

  function renderDetailDrawer(cardModel) {
    if (!openDetailCardKey || !cardModel) return;

    drawerBadge.className = `tb-badge ${cardModel.badgeTone || 'neutral'}`;
    drawerBadge.textContent = cardModel.badgeText || (BOARD_COLUMNS.find(c => c.id === cardModel.column)?.label || '任务');
    drawerTitle.textContent = cardModel.objectiveText;

    const metaParts = [];
    if (cardModel.projectName) metaParts.push(cardModel.projectName);
    if (cardModel.conversationTitle) metaParts.push(cardModel.conversationTitle);
    if (cardModel.branch) metaParts.push(`分支 ${cardModel.branch}`);
    const timeInfo = computeCardTimeBadge(cardModel, Date.now());
    if (timeInfo.text) metaParts.push(timeInfo.text);
    drawerMeta.textContent = metaParts.join(' · ');

    drawerJumpBtn.onclick = () => triggerCardPrimaryNavigation(cardModel);
    buildDrawerActionsBar(cardModel);

    for (const tabBtn of [tabOverviewBtn, tabLogsBtn, tabEvidenceBtn]) {
      const isAct = tabBtn.dataset.tab === drawerTab;
      tabBtn.classList.toggle('active', isAct);
      tabBtn.setAttribute('aria-selected', String(isAct));
    }

    const contentNodes = [];
    if (drawerDetailData.loading && !drawerDetailData.run && !drawerDetailData.task) {
      const ld = document.createElement('div');
      ld.className = 'tb-drawer-empty';
      ld.textContent = '正在加载详细数据…';
      contentNodes.push(ld);
    } else if (drawerDetailData.error) {
      const er = document.createElement('div');
      er.className = 'tb-drawer-action-msg is-error';
      er.textContent = drawerDetailData.error;
      contentNodes.push(er);
    }

    const run = drawerDetailData.run;
    const task = drawerDetailData.task;

    if (drawerTab === 'overview') {
      const addSection = (titleText, bodyText, isMono = false) => {
        if (!bodyText) return;
        const sec = document.createElement('section');
        sec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = titleText;
        const p = document.createElement(isMono ? 'pre' : 'div');
        p.className = isMono ? 'tb-drawer-pre' : 'tb-drawer-text';
        p.textContent = bodyText;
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
          objEl.textContent = st.objective || '';
          item.append(top, objEl);
          list.append(item);
        }
        tSec.append(h, list);
        contentNodes.push(tSec);
      }

      const resultText = task?.result || cardModel.roundTasks?.find(t => t.taskId === cardModel.taskId)?.result;
      addSection('执行结果摘要', resultText || '', true);
    } else if (drawerTab === 'logs') {
      const refreshLogsRow = document.createElement('div');
      refreshLogsRow.className = 'tb-drawer-logs-head';
      const rBtn = makeButton({ cls: 'tb-ghost-btn tb-sm-btn', text: '刷新日志与事件', icon: 'refresh' });
      rBtn.onclick = () => void loadDrawerDetails(cardModel);
      refreshLogsRow.append(rBtn);
      contentNodes.push(refreshLogsRow);

      const activityText = task?.activity || task?.result || '';
      if (activityText) {
        const sec = document.createElement('section');
        sec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = '实时输出流';
        const pre = document.createElement('pre');
        pre.className = 'tb-drawer-pre';
        pre.textContent = activityText;
        sec.append(h, pre);
        contentNodes.push(sec);
      }

      const events = drawerDetailData.events || [];
      const evSec = document.createElement('section');
      evSec.className = 'tb-drawer-sec';
      const evH = document.createElement('h4');
      evH.className = 'tb-drawer-sec-title';
      evH.textContent = `运行事件时间线 (${events.length})`;
      if (!events.length) {
        const empty = document.createElement('div');
        empty.className = 'tb-drawer-empty';
        empty.textContent = '暂无结构化运行事件记录';
        evSec.append(evH, empty);
      } else {
        const tl = document.createElement('div');
        tl.className = 'tb-timeline';
        for (const evt of [...events].reverse().slice(0, 60)) {
          const row = document.createElement('div');
          row.className = 'tb-timeline-row';
          const ts = document.createElement('span');
          ts.className = 'tb-timeline-ts';
          ts.textContent = formatRelativeTime(evt.timestamp) || String(evt.timestamp || '').slice(11, 19);
          const msg = document.createElement('span');
          msg.className = 'tb-timeline-msg';
          msg.textContent = formatEventSummary(evt);
          row.append(ts, msg);
          tl.append(row);
        }
        evSec.append(evH, tl);
      }
      contentNodes.push(evSec);
    } else {
      const delivery = run?.delivery || cardModel.latestDelivery || null;
      const ev = delivery?.evidence || null;
      const handoffs = drawerDetailData.handoffs || cardModel.handoffs || [];

      if (delivery) {
        const sec = document.createElement('section');
        sec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = `交付摘要（第 ${delivery.roundNo || 1} 轮 · ${delivery.acceptanceStatus || 'pending'}）`;
        const txt = document.createElement('div');
        txt.className = 'tb-drawer-text';
        txt.textContent = delivery.summary || delivery.acceptanceFeedback || delivery.title || '交付已生成';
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
        pre.textContent = String(ev.diff.content || ev.diff.summary || '已记录 Diff 产物').slice(0, 3500);
        sec.append(h, pre);
        contentNodes.push(sec);
      }

      if (ev?.test) {
        const sec = document.createElement('section');
        sec.className = 'tb-drawer-sec';
        const h = document.createElement('h4');
        h.className = 'tb-drawer-sec-title';
        h.textContent = `测试报告：${ev.test.command || ''}（${ev.test.ok ? '通过' : '失败'}）`;
        const pre = document.createElement('pre');
        pre.className = 'tb-drawer-pre';
        pre.textContent = String(ev.test.output || '无测试输出').slice(-2500);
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
            p.textContent = hf.blockingReason || hf.verdictFeedback || hf.verdictSummary;
            item.append(p);
          }
          if (Array.isArray(hf.failingCases) && hf.failingCases.length) {
            const failList = document.createElement('pre');
            failList.className = 'tb-drawer-pre';
            failList.textContent = `失败项：\n${hf.failingCases.map(f => `- ${typeof f === 'string' ? f : (f.name || f.title || JSON.stringify(f))}`).join('\n')}`;
            item.append(failList);
          }
          list.append(item);
        }
        sec.append(h, list);
        contentNodes.push(sec);
      }

      if (contentNodes.length === 0 || (contentNodes.length === 1 && drawerDetailData.loading)) {
        const empty = document.createElement('div');
        empty.className = 'tb-drawer-empty';
        empty.textContent = '当前任务暂无关联的 Diff、测试或验收产物';
        contentNodes.push(empty);
      }
    }

    drawerBody.replaceChildren(...contentNodes);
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
  async function refreshSnapshot() {
    if (destroyed) return;
    if (refreshInFlight) {
      pendingRefresh = true;
      return;
    }
    refreshInFlight = true;
    const requestedScope = scope;
    const reqSeq = ++refreshSeq;
    try {
      hostContext = hostApi.getContext ? hostApi.getContext() : hostContext;
      const snap = await hostApi.getTaskSnapshot({
        scope: requestedScope,
        conversationId: requestedScope === 'conversation' ? hostContext.activeConversationId : null,
      });
      if (destroyed) return;
      if (scope !== requestedScope || reqSeq !== refreshSeq) {
        pendingRefresh = true;
        return;
      }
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
      refreshInFlight = false;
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
      void refreshSnapshot();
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

  drawerCloseBtn.onclick = closeDetailDrawer;
  for (const tabBtn of [tabOverviewBtn, tabLogsBtn, tabEvidenceBtn]) {
    tabBtn.onclick = () => {
      drawerTab = tabBtn.dataset.tab || 'overview';
      const cardModel = findLatestCardModel(openDetailCardKey);
      if (cardModel) renderDetailDrawer(cardModel);
    };
  }

  modalCloseBtn.onclick = closeDelegationModal;
  modalCancelBtn.onclick = closeDelegationModal;
  modalSubmitBtn.onclick = () => void submitDelegationModal();
  modalBackdrop.onclick = e => {
    if (e.target === modalBackdrop) closeDelegationModal();
  };

  const onKeyDown = e => {
    if (destroyed || root.offsetParent === null) return;
    if (e.key === 'Escape') {
      if (modalOpen) { closeDelegationModal(); return; }
      if (openDetailCardKey) { closeDetailDrawer(); return; }
    }
    if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const tag = document.activeElement?.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !modalOpen) {
        e.preventDefault();
        searchInput.focus();
      }
    }
  };
  document.addEventListener('keydown', onKeyDown);

  const unsubscribe = hostApi.subscribeTaskEvents(evt => {
    if (destroyed || !evt) return;
    if (evt.type === 'host.context_changed') {
      hostContext = evt.context || (hostApi.getContext ? hostApi.getContext() : hostContext);
      if (typeof hostContext?.autopilotMode === 'boolean') {
        autopilotEnabled = hostContext.autopilotMode;
        syncAutopilotButton();
      }
      if (scope === 'conversation' || scope === 'project') void refreshSnapshot();
      else scheduleRefresh();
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
      if (applyLiveToolEventToSnapshot(lastSnapshot, evt)) {
        renderBoard();
        return;
      }
    }
    if (evt.type === 'conversation.replying' || evt.type === 'queue.updated') {
      if (typeof hostApi.getActiveConversations === 'function') {
        try { activeConversations = hostApi.getActiveConversations() || []; } catch {}
        renderLiveChatsStrip();
      }
      return;
    }
    if ([
      'task.created',
      'task.updated',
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

  await refreshSnapshot();

  return {
    onShow: ctx => {
      if (ctx) hostContext = ctx;
      void refreshSnapshot();
    },
    onHide: () => {
      clearTimeout(refreshTimer);
      refreshTimer = null;
      clearInterval(tickTimer);
      tickTimer = null;
    },
    unmount: () => {
      destroyed = true;
      document.removeEventListener('keydown', onKeyDown);
      clearTimeout(refreshTimer);
      refreshTimer = null;
      clearTimeout(searchTimer);
      searchTimer = null;
      clearTimeout(toastTimer);
      toastTimer = null;
      clearInterval(tickTimer);
      tickTimer = null;
      try { unsubscribe(); } catch {}
      cardNodesByKey.clear();
      expandedWorkIds.clear();
      columnNodes.clear();
      swimlaneNodesByConvId.clear();
      container.replaceChildren();
    },
  };
}
