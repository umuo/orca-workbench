import { BOARD_COLUMNS, buildBoardViewModel } from './board-model.mjs';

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

export async function mount(container, hostApi) {
  let scope = 'project'; // 'project' | 'conversation'
  let swimlane = false;
  let lastSnapshot = null;
  let hostContext = hostApi.getContext ? hostApi.getContext() : {};
  let refreshTimer = null;
  let refreshInFlight = false;
  let pendingRefresh = false;
  let destroyed = false;

  const cardNodesByTaskId = new Map();
  const columnNodes = new Map();
  const swimlaneNodesByConvId = new Map();

  // Build static chrome once (ZERO innerHTML)
  const root = document.createElement('div');
  root.className = 'tb-root';
  root.dataset.boardPlugin = hostApi.pluginId || 'task-board';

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
  liveTag.textContent = '实时同步';
  titleRow.append(heading, liveTag);

  const subline = document.createElement('div');
  subline.className = 'tb-subline';
  titleWrap.append(titleRow, subline);

  const controls = document.createElement('div');
  controls.className = 'tb-controls';

  const scopeGroup = document.createElement('div');
  scopeGroup.className = 'tb-segmented';
  scopeGroup.setAttribute('role', 'group');
  scopeGroup.setAttribute('aria-label', '看板范围');

  const btnScopeProject = document.createElement('button');
  btnScopeProject.type = 'button';
  btnScopeProject.className = 'tb-seg-btn active';
  btnScopeProject.dataset.scope = 'project';
  btnScopeProject.textContent = '当前项目';

  const btnScopeConv = document.createElement('button');
  btnScopeConv.type = 'button';
  btnScopeConv.className = 'tb-seg-btn';
  btnScopeConv.dataset.scope = 'conversation';
  btnScopeConv.textContent = '当前会话';

  scopeGroup.append(btnScopeProject, btnScopeConv);

  const btnSwimlane = document.createElement('button');
  btnSwimlane.type = 'button';
  btnSwimlane.className = 'tb-toggle-btn';
  btnSwimlane.dataset.action = 'toggle-swimlane';
  btnSwimlane.setAttribute('aria-pressed', 'false');
  btnSwimlane.textContent = '按会话分泳道';

  const btnRefresh = document.createElement('button');
  btnRefresh.type = 'button';
  btnRefresh.className = 'tb-ghost-btn';
  btnRefresh.textContent = '↻ 刷新';

  const btnBack = document.createElement('button');
  btnBack.type = 'button';
  btnBack.className = 'tb-ghost-btn';
  btnBack.textContent = '← 返回对话';

  controls.append(scopeGroup, btnSwimlane, btnRefresh, btnBack);
  header.append(titleWrap, controls);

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
    const colCount = document.createElement('span');
    colCount.className = 'tb-column-count';
    colCount.textContent = '0';
    colHead.append(colLabel, colCount);

    const listEl = document.createElement('div');
    listEl.className = 'tb-column-list';
    listEl.dataset.columnList = colDef.id;

    const emptyEl = document.createElement('div');
    emptyEl.className = 'tb-column-empty';
    emptyEl.textContent = colDef.emptyText;

    colEl.append(colHead, emptyEl, listEl);
    columnsGrid.append(colEl);
    columnNodes.set(colDef.id, { colEl, colCount, listEl, emptyEl });
  }

  const swimlanesWrap = document.createElement('div');
  swimlanesWrap.className = 'tb-swimlanes hidden';

  const boardEmptyEl = document.createElement('div');
  boardEmptyEl.className = 'tb-board-empty hidden';
  boardEmptyEl.textContent = '当前范围内暂无任务记录。发起工程委派后，任务卡片将按状态实时呈现。';

  body.append(columnsGrid, swimlanesWrap, boardEmptyEl);
  root.append(header, body);
  container.replaceChildren(root);

  function getOrCreateCardNode(cardModel) {
    let card = cardNodesByTaskId.get(cardModel.taskId);
    if (!card) {
      card = document.createElement('button');
      card.type = 'button';
      card.className = 'tb-card';
      card.dataset.taskId = cardModel.taskId;

      const topRow = document.createElement('div');
      topRow.className = 'tb-card-top';
      const badge = document.createElement('span');
      badge.className = 'tb-badge';
      const convTag = document.createElement('span');
      convTag.className = 'tb-card-conv';
      topRow.append(badge, convTag);

      const obj = document.createElement('div');
      obj.className = 'tb-card-objective';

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

      const foot = document.createElement('div');
      foot.className = 'tb-card-foot';
      const jumpHint = document.createElement('span');
      jumpHint.className = 'tb-card-jump';
      foot.append(jumpHint);

      card.append(topRow, obj, meta, foot);
      card._badgeEl = badge;
      card._convEl = convTag;
      card._objEl = obj;
      card._actorEl = actorVal;
      card._actionEl = actionVal;
      card._jumpEl = jumpHint;

      card.onclick = () => {
        const m = card._cardModel;
        if (!m) return;
        if (m.isHumanApproval) {
          void hostApi.navigateToApproval({
            conversationId: m.conversationId,
            runId: m.runId,
            taskId: m.taskId,
            approvalId: m.pendingApprovalId,
          });
        } else {
          void hostApi.navigateToTask({
            conversationId: m.conversationId,
            runId: m.runId,
            taskId: m.taskId,
          });
        }
      };

      cardNodesByTaskId.set(cardModel.taskId, card);
    }

    card._cardModel = cardModel;
    card.dataset.conversationId = cardModel.conversationId || '';
    card.dataset.runId = cardModel.runId || '';
    card.dataset.historicalRun = cardModel.isLatestRun ? 'false' : 'true';
    card.dataset.column = cardModel.column;
    card.dataset.state = cardModel.state;
    card.dataset.approval = cardModel.isHumanApproval ? 'human' : (cardModel.isAgentReview ? 'agent-review' : '');

    setClassIfChanged(
      card,
      `tb-card tone-${cardModel.badgeTone || 'neutral'}${cardModel.isHumanApproval ? ' is-human-approval' : ''}${cardModel.isFailure ? ' is-failure' : ''}`,
    );
    setClassIfChanged(card._badgeEl, `tb-badge ${cardModel.badgeTone || 'neutral'}`);
    setTextIfChanged(card._badgeEl, cardModel.badgeText);
    setTextIfChanged(card._convEl, cardModel.conversationTitle);
    setTextIfChanged(card._objEl, cardModel.objectiveText);
    setTextIfChanged(card._actorEl, cardModel.actorText);
    setTextIfChanged(card._actionEl, cardModel.actionText);
    const jumpText = cardModel.isHumanApproval
      ? (cardModel.isLatestRun ? '进入审批 →' : '进入该轮审批 →')
      : (cardModel.isLatestRun ? '定位原任务 →' : '查看该轮任务 →');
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
      const laneTitle = document.createElement('strong');
      laneTitle.className = 'tb-swimlane-title';
      const laneCount = document.createElement('span');
      laneCount.className = 'tb-column-count';
      laneHead.append(laneTitle, laneCount);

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
      laneEl._countEl = laneCount;
      laneEl._cols = laneCols;
      swimlaneNodesByConvId.set(laneModel.conversationId, laneEl);
    }

    setTextIfChanged(laneEl._titleEl, laneModel.conversationTitle);
    setTextIfChanged(laneEl._countEl, `${laneModel.totalCount} 项`);
    return laneEl;
  }

  function renderBoard() {
    if (destroyed) return;
    hostContext = hostApi.getContext ? hostApi.getContext() : hostContext;

    btnScopeProject.classList.toggle('active', scope === 'project');
    btnScopeConv.classList.toggle('active', scope === 'conversation');
    btnSwimlane.classList.toggle('active', swimlane);
    btnSwimlane.setAttribute('aria-pressed', String(swimlane));

    const model = buildBoardViewModel(lastSnapshot, {
      scope,
      activeConversationId: hostContext.activeConversationId || null,
      swimlane,
    });

    const projLabel = lastSnapshot?.projectName || hostContext.projectName || '当前项目';
    const activeTitle = hostContext.activeConversationTitle || '未选择会话';
    const scopeSummary = scope === 'conversation'
      ? `会话视图：${activeTitle}`
      : `项目：${projLabel}${hostContext.activeConversationId ? ` · 当前会话：${activeTitle}` : ''}`;
    setTextIfChanged(subline, `${scopeSummary} · 共 ${model.totalCount} 项任务`);

    // Remove card nodes no longer present in the rendered view
    const liveTaskIds = new Set();
    for (const colDef of BOARD_COLUMNS) {
      for (const c of model.columns[colDef.id]) liveTaskIds.add(c.taskId);
    }
    for (const [tid, node] of cardNodesByTaskId.entries()) {
      if (!liveTaskIds.has(tid)) {
        node.remove();
        cardNodesByTaskId.delete(tid);
      }
    }

    if (!swimlane) {
      columnsGrid.classList.remove('hidden');
      swimlanesWrap.classList.add('hidden');
      boardEmptyEl.classList.add('hidden');

      for (const colDef of BOARD_COLUMNS) {
        const colSlot = columnNodes.get(colDef.id);
        const cards = model.columns[colDef.id] || [];
        setTextIfChanged(colSlot.colCount, String(cards.length));
        colSlot.emptyEl.classList.toggle('hidden', cards.length > 0);
        const nodes = cards.map(c => getOrCreateCardNode(c));
        reconcileChildren(colSlot.listEl, nodes);
      }
    } else {
      columnsGrid.classList.add('hidden');
      swimlanesWrap.classList.toggle('hidden', model.swimlanes.length === 0);
      boardEmptyEl.classList.toggle('hidden', model.swimlanes.length > 0);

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
    }
  }

  async function refreshSnapshot() {
    if (destroyed) return;
    if (refreshInFlight) {
      pendingRefresh = true;
      return;
    }
    refreshInFlight = true;
    try {
      hostContext = hostApi.getContext ? hostApi.getContext() : hostContext;
      const snap = await hostApi.getTaskSnapshot({
        scope,
        conversationId: scope === 'conversation' ? hostContext.activeConversationId : null,
      });
      if (destroyed) return;
      lastSnapshot = snap;
      renderBoard();
    } catch {
      // Keep last known snapshot intact cleanly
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

  btnScopeProject.onclick = () => {
    if (scope === 'project') return;
    scope = 'project';
    void refreshSnapshot();
  };
  btnScopeConv.onclick = () => {
    if (scope === 'conversation') return;
    scope = 'conversation';
    void refreshSnapshot();
  };
  btnSwimlane.onclick = () => {
    swimlane = !swimlane;
    renderBoard();
  };
  btnRefresh.onclick = () => void refreshSnapshot();
  btnBack.onclick = () => hostApi.backToWorkspace?.();

  const unsubscribe = hostApi.subscribeTaskEvents(evt => {
    if (destroyed || !evt) return;
    if (evt.type === 'host.context_changed') {
      hostContext = evt.context || (hostApi.getContext ? hostApi.getContext() : hostContext);
      if (scope === 'conversation') void refreshSnapshot();
      else scheduleRefresh();
      return;
    }
    if ((evt.type === 'tool.started' || evt.type === 'tool.finished') && evt.taskId && lastSnapshot?.tasks) {
      const target = lastSnapshot.tasks.find(t => t.taskId === evt.taskId);
      if (target) {
        target.latestTool = evt.type === 'tool.started' ? (evt.payload?.toolName || null) : null;
        renderBoard();
        return;
      }
    }
    if ([
      'task.created',
      'task.updated',
      'approval.requested',
      'approval.resolved',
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
    },
    unmount: () => {
      destroyed = true;
      clearTimeout(refreshTimer);
      refreshTimer = null;
      try { unsubscribe(); } catch {}
      cardNodesByTaskId.clear();
      columnNodes.clear();
      swimlaneNodesByConvId.clear();
      container.replaceChildren();
    },
  };
}
