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

  const cardNodesByKey = new Map();
  const expandedWorkIds = new Set();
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
    setTextIfChanged(
      toggleBtn,
      `历史轮次 (${rounds.length})${isExpanded ? ' ▴' : ' ▾'}`,
    );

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
      if (rActions.childNodes.length > 0) {
        item.append(rActions);
      }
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
      foot.append(ctaBtn, jumpHint);

      card.append(topRow, obj, meta, waitingList, roundsSection, foot);
      card._badgeEl = badge;
      card._convEl = convTag;
      card._objEl = obj;
      card._actorLabelEl = actorLbl;
      card._actorEl = actorVal;
      card._actionLineEl = actionLine;
      card._actionLabelEl = actionLbl;
      card._actionEl = actionVal;
      card._waitingListEl = waitingList;
      card._roundsSection = roundsSection;
      card._roundsToggleEl = roundsToggle;
      card._roundsDrawerEl = roundsDrawer;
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

    setClassIfChanged(
      card,
      `tb-card tone-${cardModel.badgeTone || 'neutral'}${cardModel.isHumanApproval ? ' is-human-approval' : ''}${cardModel.isHumanAcceptance ? ' is-human-acceptance' : ''}${cardModel.isFailure ? ' is-failure' : ''}`,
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
    setTextIfChanged(card._convEl, cardModel.conversationTitle);
    setTextIfChanged(card._objEl, cardModel.objectiveText);
    const isWf = cardModel.workflowMode === 'duo' || cardModel.workflowMode === 'agy_codex_accept';
    setTextIfChanged(card._actorLabelEl, isWf ? '当前责任方' : '执行者');
    setTextIfChanged(card._actorEl, cardModel.actorText);

    const actionText = String(cardModel.actionText || '').trim();
    const isRunningCol = cardModel.column === 'running';
    if (card._actionLineEl) {
      card._actionLineEl.classList.toggle('hidden', !actionText);
    }
    card._actionLabelEl.classList.toggle('hidden', isRunningCol);
    setTextIfChanged(card._actionLabelEl, isWf ? '下一步' : '当前动作');
    setTextIfChanged(card._actionEl, actionText);
    syncWaitingList(card._waitingListEl, cardModel.waitingItems);
    syncRoundsSection(card, cardModel);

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
    const liveCardKeys = new Set();
    for (const colDef of BOARD_COLUMNS) {
      for (const c of model.columns[colDef.id]) liveCardKeys.add(c.cardKey || c.taskId);
    }
    for (const [k, node] of cardNodesByKey.entries()) {
      if (!liveCardKeys.has(k)) {
        node.remove();
        cardNodesByKey.delete(k);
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
    },
    unmount: () => {
      destroyed = true;
      clearTimeout(refreshTimer);
      refreshTimer = null;
      try { unsubscribe(); } catch {}
      cardNodesByKey.clear();
      expandedWorkIds.clear();
      columnNodes.clear();
      swimlaneNodesByConvId.clear();
      container.replaceChildren();
    },
  };
}
