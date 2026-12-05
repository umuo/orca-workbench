(function attachConversationCanvas(root) {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const CARD_W = 248;
  const CARD_H = 96;
  const ROOT_W = 216;
  const ROOT_H = 74;
  const STUB_W = 228;
  const STUB_H = 82;
  const COL_GAP = 328;
  const ROW_GAP = 132;
  const MIN_ZOOM = 0.22;
  const MAX_ZOOM = 1.85;

  function nodeWidth(data) {
    if (!data) return CARD_W;
    if (data.kind === 'root') return ROOT_W;
    if (data.kind === 'branch-stub') return STUB_W;
    return CARD_W;
  }

  function nodeHeight(data) {
    if (!data) return CARD_H;
    if (data.kind === 'root') return ROOT_H;
    if (data.kind === 'branch-stub') return STUB_H;
    return CARD_H;
  }

  function formatNodeTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString([], {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }

  function createSvgEl(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
    return node;
  }

  function createBranchSvgIcon() {
    const svg = createSvgEl('svg', { class: 'ico', viewBox: '0 0 16 16', 'aria-hidden': 'true' });
    svg.append(
      createSvgEl('circle', { cx: '4', cy: '8', r: '1.6' }),
      createSvgEl('circle', { cx: '12', cy: '4.5', r: '1.6' }),
      createSvgEl('circle', { cx: '12', cy: '11.5', r: '1.6' }),
      createSvgEl('path', { d: 'M5.6 8H8a2 2 0 0 0 2-2V4.5h.4M5.6 8H8a2 2 0 0 1 2 2v1.5h.4' }),
    );
    return svg;
  }

  function createReplySvgIcon() {
    const svg = createSvgEl('svg', { class: 'ico', viewBox: '0 0 16 16', 'aria-hidden': 'true' });
    svg.append(
      createSvgEl('path', { d: 'M6.2 4.3 3.2 7.2l3 2.9' }),
      createSvgEl('path', { d: 'M3.4 7.2h5.9a3.5 3.5 0 0 1 3.5 3.5v1.3' }),
    );
    return svg;
  }

  function createStopSvgIcon() {
    const svg = createSvgEl('svg', { class: 'ico', viewBox: '0 0 16 16', 'aria-hidden': 'true' });
    svg.append(createSvgEl('rect', { x: '4', y: '4', width: '8', height: '8', rx: '1.4' }));
    return svg;
  }

  function createConversationCanvas(opts = {}) {
    const getConversations = opts.getConversations || (() => []);
    const getActiveConversationId = opts.getActiveConversationId || (() => null);
    const getReplyingIds = opts.getReplyingIds || (() => new Set());
    const getLiveTurns = opts.getLiveTurns || (() => new Map());
    const isConversationBusy = opts.isConversationBusy || (convId => Boolean(getReplyingIds()?.has?.(convId)));
    const onOpenNodeInChat = opts.onOpenNodeInChat || (() => {});
    const onForkNode = opts.onForkNode || (async () => null);
    const onSendMessage = opts.onSendMessage || (async () => ({ ok: false, error: '未配置画布发送处理器' }));
    const onStopConversation = opts.onStopConversation || (async () => false);
    const onDeleteBranch = opts.onDeleteBranch || (async () => false);
    const onCloseCanvas = opts.onCloseCanvas || (() => {});
    const onCopyText = opts.onCopyText || null;
    const prefersReducedMotion = opts.prefersReducedMotion || (() => false);

    const viewEl = document.getElementById('view-canvas');
    const familySel = document.getElementById('canvas-family-select');
    const modeSeg = document.getElementById('canvas-mode-seg');
    const searchInput = document.getElementById('canvas-search-input');
    const searchNav = document.getElementById('canvas-search-nav');
    const searchCount = document.getElementById('canvas-search-count');
    const searchPrev = document.getElementById('canvas-search-prev');
    const searchNext = document.getElementById('canvas-search-next');
    const statsEl = document.getElementById('canvas-stats');
    const backBtn = document.getElementById('canvas-back');
    const stageEl = document.getElementById('canvas-stage');
    const linksLayer = document.getElementById('canvas-links-layer');
    const nodesLayer = document.getElementById('canvas-nodes-layer');
    const emptyEl = document.getElementById('canvas-empty');
    const zoomOutBtn = document.getElementById('canvas-zoom-out');
    const zoomPctBtn = document.getElementById('canvas-zoom-pct');
    const zoomInBtn = document.getElementById('canvas-zoom-in');
    const fitBtn = document.getElementById('canvas-fit-btn');
    const centerActiveBtn = document.getElementById('canvas-center-active');
    const expandAllBtn = document.getElementById('canvas-expand-all');
    const minimapEl = document.getElementById('canvas-minimap');
    const minimapSvg = document.getElementById('canvas-minimap-svg');

    const inspectorEl = document.getElementById('canvas-inspector');
    const insBadge = document.getElementById('canvas-ins-badge');
    const insBranch = document.getElementById('canvas-ins-branch');
    const insTime = document.getElementById('canvas-ins-time');
    const insClose = document.getElementById('canvas-ins-close');
    const insBody = document.getElementById('canvas-ins-body');
    const forkBox = document.getElementById('canvas-fork-box');
    const forkTitleInput = document.getElementById('canvas-fork-title');
    const forkPromptInput = document.getElementById('canvas-fork-prompt');
    const forkOnlyBtn = document.getElementById('canvas-fork-only');
    const forkSendBtn = document.getElementById('canvas-fork-send');
    const jumpChatBtn = document.getElementById('canvas-jump-chat');
    const copyNodeBtn = document.getElementById('canvas-copy-node');
    const deleteBranchBtn = document.getElementById('canvas-delete-branch');

    const composerEl = document.getElementById('canvas-composer');
    const composerTargetText = document.getElementById('canvas-composer-target-text');
    const composerModeSeg = document.getElementById('canvas-composer-mode');
    const composerJumpTip = document.getElementById('canvas-composer-jump-tip');
    const composerStatus = document.getElementById('canvas-composer-status');
    const composerError = document.getElementById('canvas-composer-error');
    const composerForkRow = document.getElementById('canvas-composer-fork-row');
    const composerForkTitle = document.getElementById('canvas-composer-fork-title');
    const composerInput = document.getElementById('canvas-composer-input');
    const composerStopBtn = document.getElementById('canvas-composer-stop');
    const composerSendBtn = document.getElementById('canvas-composer-send');
    const composerSendLabel = document.getElementById('canvas-composer-send-label');

    let targetConvId = null;
    let viewMode = 'messages';
    let collapsedIds = new Set();
    let selectedNodeId = null;
    let searchQuery = '';
    let searchMatches = [];
    let searchMatchIdx = 0;

    let currentTree = null;
    let layoutNodes = [];
    let layoutLinks = [];
    let layoutById = new Map();
    let currentTransform = typeof window.d3?.zoomIdentity === 'object'
      ? window.d3.zoomIdentity
      : { x: 40, y: 80, k: 1 };
    let minimapBounds = null;
    let minimapViewportRect = null;
    let zoomBehavior = null;
    let stageSel = null;
    let isForkBusy = false;
    let composerPreferredMode = 'continue';
    let isSendBusy = false;
    let localSendError = '';

    function getTreeApi() {
      return root.OrcaConversationTree;
    }

    function getD3() {
      return root.d3 || window.d3;
    }

    function applyTransformToDom(t) {
      currentTransform = t;
      if (linksLayer) {
        linksLayer.setAttribute('transform', `translate(${t.x}, ${t.y}) scale(${t.k})`);
      }
      if (nodesLayer) {
        nodesLayer.style.transform = `translate(${t.x}px, ${t.y}px) scale(${t.k})`;
      }
      if (stageEl) {
        const gridSize = Math.max(12, Math.min(48, 24 * t.k));
        const gx = ((t.x % gridSize) + gridSize) % gridSize;
        const gy = ((t.y % gridSize) + gridSize) % gridSize;
        stageEl.style.setProperty('--grid-x', `${gx.toFixed(1)}px`);
        stageEl.style.setProperty('--grid-y', `${gy.toFixed(1)}px`);
        stageEl.style.setProperty('--grid-size', `${gridSize.toFixed(1)}px`);
      }
      if (zoomPctBtn) {
        zoomPctBtn.textContent = `${Math.round(t.k * 100)}%`;
      }
      updateMinimapViewport();
    }

    function initZoom() {
      const d3 = getD3();
      if (!d3 || !stageEl || zoomBehavior) return;
      stageSel = d3.select(stageEl);
      zoomBehavior = d3.zoom()
        .scaleExtent([MIN_ZOOM, MAX_ZOOM])
        .filter(event => {
          if (event.type === 'wheel') return true;
          if (event.button && event.button !== 0) return false;
          const target = event.target;
          if (target instanceof Element) {
            if (target.closest('button, input, textarea, select, a, .canvas-node-actions, .canvas-fold-btn, .canvas-controls, .canvas-minimap')) {
              return false;
            }
          }
          return true;
        })
        .on('zoom', event => {
          applyTransformToDom(event.transform);
        });
      stageSel.call(zoomBehavior).on('dblclick.zoom', null);
    }

    function setZoomTransform(transform, { animate = false } = {}) {
      const d3 = getD3();
      if (!d3 || !stageSel || !zoomBehavior) {
        applyTransformToDom(transform);
        return;
      }
      const duration = animate && !prefersReducedMotion() ? 220 : 0;
      if (duration > 0) {
        stageSel.transition().duration(duration).ease(d3.easeCubicOut).call(zoomBehavior.transform, transform);
      } else {
        stageSel.call(zoomBehavior.transform, transform);
      }
    }

    function computeBounds(nodes) {
      if (!nodes.length) return { x0: 0, y0: 0, x1: CARD_W, y1: CARD_H };
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const n of nodes) {
        const nx = n.y;
        const ny = n.x;
        const nw = nodeWidth(n.data);
        const nh = nodeHeight(n.data);
        if (nx < x0) x0 = nx;
        if (ny < y0) y0 = ny;
        if (nx + nw > x1) x1 = nx + nw;
        if (ny + nh > y1) y1 = ny + nh;
      }
      return { x0, y0, x1, y1 };
    }

    function fitView({ animate = false, maxScale = 1 } = {}) {
      const d3 = getD3();
      if (!d3 || !stageEl || !layoutNodes.length) return;
      const rect = stageEl.getBoundingClientRect();
      const sw = rect.width || 800;
      const sh = rect.height || 560;
      const b = computeBounds(layoutNodes);
      const pad = 56;
      const bw = Math.max(1, b.x1 - b.x0);
      const bh = Math.max(1, b.y1 - b.y0);
      const k = Math.max(MIN_ZOOM, Math.min(maxScale, (sw - pad * 2) / bw, (sh - pad * 2) / bh));
      const tx = (sw - bw * k) / 2 - b.x0 * k;
      const ty = (sh - bh * k) / 2 - b.y0 * k;
      setZoomTransform(d3.zoomIdentity.translate(tx, ty).scale(k), { animate });
    }

    function pickInitialAnchorNode() {
      const activeFork = layoutNodes.find(n => n.data.onActivePath && (n.data.childCount || 0) >= 2);
      if (activeFork) return activeFork;
      const anyFork = layoutNodes.find(n => (n.data.childCount || 0) >= 2);
      if (anyFork) return anyFork;
      if (currentTree?.activeLeafId && layoutById.has(currentTree.activeLeafId)) {
        return layoutById.get(currentTree.activeLeafId);
      }
      return layoutNodes[0] || null;
    }

    function fitInitialView({ animate = false } = {}) {
      const d3 = getD3();
      if (!d3 || !stageEl || !layoutNodes.length) return;
      const rect = stageEl.getBoundingClientRect();
      const sw = rect.width || 800;
      const sh = rect.height || 560;
      const b = computeBounds(layoutNodes);
      const pad = 56;
      const bw = Math.max(1, b.x1 - b.x0);
      const bh = Math.max(1, b.y1 - b.y0);
      const rawK = Math.min(1, (sw - pad * 2) / bw, (sh - pad * 2) / bh);
      if (rawK >= 0.72) {
        fitView({ animate, maxScale: 1 });
        return;
      }

      const k = 0.78;
      const anchor = pickInitialAnchorNode();
      const anchorCx = anchor ? anchor.y + nodeWidth(anchor.data) / 2 : (b.x0 + b.x1) / 2;
      const anchorCy = anchor ? anchor.x + nodeHeight(anchor.data) / 2 : (b.y0 + b.y1) / 2;

      let tx;
      if (bw * k <= sw - pad * 2) {
        tx = (sw - bw * k) / 2 - b.x0 * k;
      } else {
        const maxTx = pad - b.x0 * k;
        const minTx = sw - pad - b.x1 * k;
        tx = Math.max(minTx, Math.min(maxTx, sw * 0.36 - anchorCx * k));
      }

      const ty = bh * k <= sh - pad * 2
        ? (sh - bh * k) / 2 - b.y0 * k
        : sh / 2 - anchorCy * k;

      setZoomTransform(d3.zoomIdentity.translate(tx, ty).scale(k), { animate });
    }

    function focusNode(nodeId, { animate = true, ensureScale = null, minScale = null } = {}) {
      const d3 = getD3();
      const dNode = layoutById.get(nodeId);
      if (!d3 || !stageEl || !dNode) return;
      const rect = stageEl.getBoundingClientRect();
      const sw = rect.width || 800;
      const sh = rect.height || 560;
      const cx = dNode.y + nodeWidth(dNode.data) / 2;
      const cy = dNode.x + nodeHeight(dNode.data) / 2;
      const curK = currentTransform?.k || 1;
      let k = curK;
      if (ensureScale !== null) {
        k = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, ensureScale));
      } else if (minScale !== null) {
        k = Math.max(curK, Math.min(MAX_ZOOM, minScale));
      }
      const tx = sw / 2 - cx * k;
      const ty = sh / 2 - cy * k;
      setZoomTransform(d3.zoomIdentity.translate(tx, ty).scale(k), { animate });
    }

    function centerCanvasPoint(cx, cy, { animate = true } = {}) {
      const d3 = getD3();
      if (!d3 || !stageEl) return;
      const rect = stageEl.getBoundingClientRect();
      const sw = rect.width || 800;
      const sh = rect.height || 560;
      const k = currentTransform?.k || 1;
      setZoomTransform(d3.zoomIdentity.translate(sw / 2 - cx * k, sh / 2 - cy * k).scale(k), { animate });
    }

    function updateSearchState() {
      const treeApi = getTreeApi();
      const visible = currentTree?.visibleNodes || [];
      searchMatches = treeApi ? treeApi.searchTreeNodes(visible, searchQuery) : [];
      if (searchMatchIdx >= searchMatches.length) searchMatchIdx = 0;

      const hasQuery = Boolean(searchQuery.trim());
      if (searchNav) searchNav.classList.toggle('hidden', !hasQuery);
      if (searchCount) {
        searchCount.textContent = searchMatches.length
          ? `${searchMatchIdx + 1}/${searchMatches.length}`
          : '0/0';
      }
      applyNodeSearchAndSelectionClasses();
    }

    function applyNodeSearchAndSelectionClasses() {
      if (!nodesLayer || !linksLayer) return;
      const hasQuery = Boolean(searchQuery.trim());
      const matchSet = new Set(searchMatches);
      const currentMatchId = searchMatches.length ? searchMatches[searchMatchIdx] : null;

      for (const el of nodesLayer.children) {
        const id = el.dataset.nodeId;
        const isSelected = id === selectedNodeId;
        const isMatch = matchSet.has(id);
        const isCurMatch = id === currentMatchId;
        el.classList.toggle('is-selected', isSelected);
        el.classList.toggle('is-search-match', isMatch);
        el.classList.toggle('is-search-current', isCurMatch);
        el.classList.toggle('is-dimmed', hasQuery && !isMatch && !isSelected);
      }

      for (const pathEl of linksLayer.children) {
        const srcId = pathEl.dataset.sourceId;
        const tgtId = pathEl.dataset.targetId;
        const linkMatched = matchSet.has(srcId) || matchSet.has(tgtId);
        pathEl.classList.toggle('is-dimmed', hasQuery && !linkMatched);
      }
    }

    function updateMinimap() {
      if (!minimapEl || !minimapSvg || !stageEl) return;
      const sw = stageEl.getBoundingClientRect().width || 800;
      if (layoutNodes.length < 4 || sw < 640) {
        minimapEl.classList.add('hidden');
        minimapBounds = null;
        minimapViewportRect = null;
        return;
      }

      minimapEl.classList.remove('hidden');
      const W = 164;
      const H = 108;
      minimapSvg.setAttribute('viewBox', `0 0 ${W} ${H}`);

      const b = computeBounds(layoutNodes);
      const bx0 = b.x0 - 40;
      const by0 = b.y0 - 40;
      const bw = Math.max(1, (b.x1 + 40) - bx0);
      const bh = Math.max(1, (b.y1 + 40) - by0);
      const ms = Math.min((W - 12) / bw, (H - 12) / bh);
      const ox = (W - bw * ms) / 2 - bx0 * ms;
      const oy = (H - bh * ms) / 2 - by0 * ms;
      minimapBounds = { ms, ox, oy, width: W, height: H };

      const children = [];
      for (const l of layoutLinks) {
        const sx = (l.source.y + nodeWidth(l.source.data)) * ms + ox;
        const sy = (l.source.x + nodeHeight(l.source.data) / 2) * ms + oy;
        const tx = l.target.y * ms + ox;
        const ty = (l.target.x + nodeHeight(l.target.data) / 2) * ms + oy;
        children.push(createSvgEl('line', {
          x1: sx.toFixed(1),
          y1: sy.toFixed(1),
          x2: tx.toFixed(1),
          y2: ty.toFixed(1),
          class: l.source.data.onActivePath && l.target.data.onActivePath ? 'mm-edge is-active' : 'mm-edge',
        }));
      }

      for (const n of layoutNodes) {
        const rx = n.y * ms + ox;
        const ry = n.x * ms + oy;
        const rw = Math.max(4, nodeWidth(n.data) * ms);
        const rh = Math.max(2.5, nodeHeight(n.data) * ms);
        const cls = [
          'mm-node',
          `role-${n.data.role}`,
          n.data.onActivePath ? 'is-active' : '',
          n.data.id === selectedNodeId ? 'is-selected' : '',
        ].filter(Boolean).join(' ');
        children.push(createSvgEl('rect', {
          x: rx.toFixed(1),
          y: ry.toFixed(1),
          width: rw.toFixed(1),
          height: rh.toFixed(1),
          rx: '1.5',
          class: cls,
        }));
      }

      const vpRect = createSvgEl('rect', {
        x: '0',
        y: '0',
        width: '20',
        height: '20',
        rx: '2',
        class: 'mm-viewport',
      });
      minimapViewportRect = vpRect;
      children.push(vpRect);
      minimapSvg.replaceChildren(...children);
      updateMinimapViewport();
    }

    function updateMinimapViewport() {
      if (!minimapViewportRect || !minimapBounds || !stageEl) return;
      const rect = stageEl.getBoundingClientRect();
      const sw = rect.width || 800;
      const sh = rect.height || 560;
      const t = currentTransform || { x: 0, y: 0, k: 1 };
      const { ms, ox, oy } = minimapBounds;
      const vx = (-t.x / t.k) * ms + ox;
      const vy = (-t.y / t.k) * ms + oy;
      const vw = Math.max(8, (sw / t.k) * ms);
      const vh = Math.max(8, (sh / t.k) * ms);
      minimapViewportRect.setAttribute('x', vx.toFixed(1));
      minimapViewportRect.setAttribute('y', vy.toFixed(1));
      minimapViewportRect.setAttribute('width', vw.toFixed(1));
      minimapViewportRect.setAttribute('height', vh.toFixed(1));
    }

    function findBranchTipNodeId(convId) {
      if (!convId) return null;
      for (const dNode of layoutNodes) {
        if (Array.isArray(dNode.data.branchHeads) && dNode.data.branchHeads.some(h => h.conversationId === convId)) {
          return dNode.data.id;
        }
      }
      const allNodes = currentTree?.allNodes || [];
      for (const n of allNodes) {
        if (Array.isArray(n.branchHeads) && n.branchHeads.some(h => h.conversationId === convId)) {
          return n.id;
        }
      }
      return null;
    }

    function expandAncestorsForNode(nodeId) {
      const allNodes = currentTree?.allNodes || [];
      if (!nodeId || !allNodes.length) return false;
      const byId = new Map(allNodes.map(n => [n.id, n]));
      let cur = byId.get(nodeId);
      let changed = false;
      while (cur && cur.parentId) {
        if (collapsedIds.delete(cur.parentId)) changed = true;
        cur = byId.get(cur.parentId);
      }
      return changed;
    }

    function syncComposerInputHeight() {
      if (!composerInput) return;
      composerInput.style.height = 'auto';
      const nextH = Math.max(32, Math.min(132, composerInput.scrollHeight || 32));
      composerInput.style.height = `${nextH}px`;
    }

    function resolveComposerTarget() {
      const conversations = getConversations();
      const convById = new Map(conversations.map(c => [c.id, c]));
      const activeConvId = getActiveConversationId();

      if (!currentTree) {
        const fallbackConv = (targetConvId && convById.get(targetConvId))
          || (activeConvId && convById.get(activeConvId))
          || conversations[0]
          || null;
        const cid = fallbackConv?.id || activeConvId || null;
        return {
          mode: 'continue',
          showModeToggle: false,
          node: null,
          conversationId: cid,
          conv: fallbackConv,
          forkFromMessageId: null,
          jumpTipId: null,
          label: fallbackConv ? `新对话：${fallbackConv.title || '工作区'}` : '发送首条消息以开启会话图谱',
          placeholder: '输入第一条消息，开启会话并生成图谱…（Enter 换行，⌘Enter 发送）',
        };
      }

      const selNode = selectedNodeId ? layoutById.get(selectedNodeId)?.data : null;
      const tipNode = (currentTree.activeLeafId && layoutById.get(currentTree.activeLeafId)?.data)
        || layoutNodes[layoutNodes.length - 1]?.data
        || currentTree.root;
      const refNode = selNode || tipNode;

      if (refNode.kind === 'branch-stub') {
        const conv = convById.get(refNode.conversationId) || null;
        return {
          mode: 'continue',
          showModeToggle: false,
          node: refNode,
          conversationId: refNode.conversationId,
          conv,
          forkFromMessageId: null,
          jumpTipId: null,
          label: `新分支首条消息 · ${refNode.branchTitle || conv?.title || '未命名分支'}`,
          placeholder: '输入此分支的首条提问…（Enter 换行，⌘Enter 发送）',
        };
      }

      if (refNode.kind === 'live-reply') {
        const conv = convById.get(refNode.conversationId) || null;
        return {
          mode: 'continue',
          showModeToggle: false,
          node: refNode,
          conversationId: refNode.conversationId,
          conv,
          forkFromMessageId: null,
          jumpTipId: null,
          label: `当前分支 · ${refNode.branchTitle || conv?.title || '对话'}（生成中）`,
          placeholder: '输入下一条消息将自动加入待发送队列…（Enter 换行，⌘Enter 发送）',
        };
      }

      if (refNode.kind === 'root') {
        const rootCid = currentTree.family?.rootId || refNode.conversationId;
        const conv = convById.get(rootCid) || null;
        return {
          mode: 'continue',
          showModeToggle: false,
          node: refNode,
          conversationId: rootCid,
          conv,
          forkFromMessageId: null,
          jumpTipId: null,
          label: `继续主线 · ${refNode.title || conv?.title || '主分支'}`,
          placeholder: '在主线继续发送消息…（Enter 换行，⌘Enter 发送）',
        };
      }

      const heads = Array.isArray(refNode.branchHeads) ? refNode.branchHeads : [];
      if (heads.length > 0) {
        const chosenHead = heads.find(h => h.conversationId === activeConvId)
          || heads.find(h => h.isActive)
          || heads[0];
        const convId = chosenHead?.conversationId || refNode.conversationId;
        const conv = convById.get(convId) || null;
        const mode = composerPreferredMode === 'fork' && refNode.messageId ? 'fork' : 'continue';
        const branchName = chosenHead?.title || refNode.branchTitle || conv?.title || '当前分支';
        return {
          mode,
          showModeToggle: Boolean(refNode.messageId),
          node: refNode,
          conversationId: convId,
          conv,
          forkFromMessageId: refNode.messageId || null,
          jumpTipId: null,
          label: mode === 'fork'
            ? `从 #${refNode.stepIndex || ''} 分叉并发送 · ${branchName}`
            : `继续分支 · ${branchName}`,
          placeholder: mode === 'fork'
            ? '输入新分支的首条提问并发送…（Enter 换行，⌘Enter 发送）'
            : '在此分支继续发送消息…（Enter 换行，⌘Enter 发送）',
        };
      }

      const conv = convById.get(refNode.conversationId) || null;
      const tipId = findBranchTipNodeId(refNode.conversationId);
      const stepTag = refNode.stepIndex > 0 ? `#${refNode.stepIndex}` : '当前位置';
      return {
        mode: 'fork',
        showModeToggle: false,
        node: refNode,
        conversationId: refNode.conversationId,
        conv,
        forkFromMessageId: refNode.messageId || null,
        jumpTipId: tipId && tipId !== refNode.id ? tipId : null,
        label: `从 ${stepTag} 分叉并发送 · ${refNode.branchTitle || conv?.title || '分支'}`,
        placeholder: `从 ${stepTag} 创建新分支并发送提问…（Enter 换行，⌘Enter 发送）`,
      };
    }

    function renderComposer() {
      if (!composerEl) return;
      const target = resolveComposerTarget();
      const conv = target.conv;
      const busy = target.conversationId ? Boolean(isConversationBusy(target.conversationId)) : false;
      const queuedCount = Array.isArray(conv?.queue?.items) ? conv.queue.items.length : 0;

      if (composerTargetText) {
        composerTargetText.textContent = target.label;
        composerTargetText.title = target.label;
      }

      if (composerModeSeg) {
        composerModeSeg.classList.toggle('hidden', !target.showModeToggle);
        if (target.showModeToggle) {
          for (const btn of composerModeSeg.querySelectorAll('button[data-send-mode]')) {
            const activeMode = btn.dataset.sendMode === target.mode;
            btn.classList.toggle('active', activeMode);
            btn.setAttribute('aria-pressed', String(activeMode));
          }
        }
      }

      if (composerForkRow) {
        composerForkRow.classList.toggle('hidden', target.mode !== 'fork');
      }

      if (composerJumpTip) {
        composerJumpTip.classList.toggle('hidden', !target.jumpTipId);
        composerJumpTip.dataset.tipId = target.jumpTipId || '';
      }

      if (composerStatus) {
        const statusParts = [];
        if (busy && target.mode === 'continue') statusParts.push('生成中…');
        if (queuedCount > 0 && target.mode === 'continue') statusParts.push(`队列 ${queuedCount} 条`);
        const statusText = statusParts.join(' · ');
        composerStatus.textContent = statusText;
        composerStatus.classList.toggle('hidden', !statusText);
      }

      const errText = localSendError || (target.mode === 'continue' ? (conv?.error || '') : '');
      if (composerError) {
        composerError.textContent = errText;
        composerError.classList.toggle('hidden', !errText);
      }

      if (composerInput && composerInput.placeholder !== target.placeholder) {
        composerInput.placeholder = target.placeholder;
      }

      if (composerStopBtn) {
        composerStopBtn.classList.toggle('hidden', !(busy && target.mode === 'continue'));
        composerStopBtn.disabled = isSendBusy;
        composerStopBtn.dataset.convId = target.conversationId || '';
      }

      const hasText = Boolean(composerInput?.value?.trim());
      if (composerSendLabel) {
        if (target.mode === 'fork') {
          composerSendLabel.textContent = '分叉并发送';
        } else if (busy) {
          composerSendLabel.textContent = '入队';
        } else {
          composerSendLabel.textContent = '发送';
        }
      }
      if (composerSendBtn) {
        composerSendBtn.disabled = isSendBusy || !hasText;
      }
    }

    async function submitCanvasComposer() {
      if (isSendBusy || !composerInput) return;
      const text = composerInput.value.trim();
      if (!text) return;
      const target = resolveComposerTarget();
      if (!target) return;

      const forkTitle = target.mode === 'fork' && composerForkTitle ? composerForkTitle.value.trim() : '';
      isSendBusy = true;
      localSendError = '';
      renderComposer();

      try {
        const res = await onSendMessage({
          conversationId: target.conversationId,
          text,
          forkFromMessageId: target.mode === 'fork' ? target.forkFromMessageId : null,
          forkTitle,
        });
        if (res?.ok) {
          composerInput.value = '';
          if (composerForkTitle) composerForkTitle.value = '';
          syncComposerInputHeight();
          composerPreferredMode = 'continue';
          if (target.node?.id) collapsedIds.delete(target.node.id);
          if (res.conversationId) targetConvId = res.conversationId;
          render({ preserveViewport: true });

          const liveId = res.liveNodeId || (res.conversationId ? `live:${res.conversationId}` : null);
          const optId = res.optimisticMessageId ? `msg:${res.optimisticMessageId}` : null;
          const focusId = (liveId && layoutById.has(liveId) && liveId)
            || (optId && layoutById.has(optId) && optId)
            || findBranchTipNodeId(res.conversationId || targetConvId);
          if (focusId && layoutById.has(focusId)) {
            selectNode(focusId, { openDrawer: Boolean(selectedNodeId) || Boolean(liveId && focusId === liveId) });
            focusNode(focusId, { animate: true, minScale: 0.8 });
          }
        } else {
          localSendError = res?.error || '发送失败';
          renderComposer();
        }
      } catch (err) {
        localSendError = String(err?.message || err || '发送失败');
        renderComposer();
      } finally {
        isSendBusy = false;
        renderComposer();
      }
    }

    function renderInspector() {
      if (!inspectorEl) return;
      const dNode = selectedNodeId ? layoutById.get(selectedNodeId) : null;
      if (!dNode) {
        inspectorEl.classList.add('hidden');
        return;
      }
      const data = dNode.data;
      inspectorEl.classList.remove('hidden');

      if (insBadge) {
        insBadge.textContent = data.kind === 'live-reply' ? 'Orca · 生成中' : (data.roleLabel || data.role);
        insBadge.className = `canvas-ins-badge role-${data.role}`;
      }
      if (insBranch) {
        insBranch.textContent = data.branchTitle ? `分支：${data.branchTitle}` : '';
      }
      if (insTime) {
        insTime.textContent = formatNodeTime(data.created);
      }

      if (insBody) {
        if (data.kind === 'live-reply') {
          const nodesToRender = [];
          if (data.stageLabel) {
            const st = document.createElement('div');
            st.className = 'canvas-ins-live-stage';
            st.textContent = data.stageLabel;
            nodesToRender.push(st);
          }
          if (data.thought) {
            const det = document.createElement('details');
            det.className = 'canvas-ins-thought';
            det.open = true;
            const sum = document.createElement('summary');
            sum.textContent = '思考过程';
            const pre = document.createElement('pre');
            pre.textContent = data.thought;
            det.append(sum, pre);
            nodesToRender.push(det);
          }
          const mdWrap = document.createElement('div');
          const text = data.fullText || '';
          if (text) {
            if (typeof window.renderSafeMarkdownInto === 'function') {
              window.renderSafeMarkdownInto(mdWrap, text, { streaming: true });
            } else if (typeof window.renderSafeMarkdown === 'function') {
              mdWrap.replaceChildren(window.renderSafeMarkdown(text));
            } else {
              mdWrap.textContent = text;
            }
          } else {
            const p = document.createElement('p');
            p.className = 'canvas-ins-plain';
            p.textContent = data.stageLabel || '正在生成回复…';
            mdWrap.replaceChildren(p);
          }
          nodesToRender.push(mdWrap);
          insBody.replaceChildren(...nodesToRender);
        } else {
          const text = data.fullText || data.preview || data.title || '';
          if (data.kind !== 'root' && data.kind !== 'branch-stub' && typeof window.renderSafeMarkdown === 'function' && text) {
            insBody.replaceChildren(window.renderSafeMarkdown(text));
          } else {
            const p = document.createElement('p');
            p.className = 'canvas-ins-plain';
            p.textContent = text || '暂无正文内容';
            insBody.replaceChildren(p);
          }
        }
      }

      const canFork = (data.kind === 'message' || data.kind === 'turn') && Boolean(data.messageId);
      if (forkBox) {
        forkBox.classList.toggle('hidden', !canFork);
        if (forkTitleInput && !isForkBusy) {
          forkTitleInput.placeholder = `${data.branchTitle || '对话'}（分叉）`;
        }
      }

      if (jumpChatBtn) {
        jumpChatBtn.textContent = data.kind === 'branch-stub' ? '进入分支继续对话' : '跳转到对话位置';
        jumpChatBtn.disabled = !data.conversationId;
      }

      if (copyNodeBtn) {
        const copyable = Boolean(data.fullText || data.title);
        copyNodeBtn.classList.toggle('hidden', !copyable);
      }

      if (deleteBranchBtn) {
        const isRootConv = data.conversationId === currentTree?.family?.rootId;
        const canDeleteBranch = data.kind === 'branch-stub'
          || (data.kind !== 'live-reply' && !isRootConv && Array.isArray(data.branchHeads) && data.branchHeads.some(h => h.conversationId === data.conversationId));
        deleteBranchBtn.classList.toggle('hidden', !canDeleteBranch);
        deleteBranchBtn.dataset.convId = data.conversationId || '';
      }
    }

    function selectNode(nodeId, { openDrawer = true, preferredSendMode = null } = {}) {
      const nextId = nodeId || null;
      if (preferredSendMode === 'continue' || preferredSendMode === 'fork') {
        composerPreferredMode = preferredSendMode;
      } else if (nextId !== selectedNodeId) {
        composerPreferredMode = 'continue';
      }
      if (nextId !== selectedNodeId) {
        localSendError = '';
      }
      selectedNodeId = nextId;
      applyNodeSearchAndSelectionClasses();
      if (openDrawer) {
        renderInspector();
      } else if (!selectedNodeId && inspectorEl) {
        inspectorEl.classList.add('hidden');
      }
      updateMinimap();
      renderComposer();
    }

    async function triggerFork({ openInWorkspace = false, nodeOverride = null } = {}) {
      if (isForkBusy) return;
      const dNode = nodeOverride || (selectedNodeId ? layoutById.get(selectedNodeId) : null);
      const data = dNode?.data;
      if (!data || !data.conversationId || !data.messageId) return;

      const customTitle = !nodeOverride && forkTitleInput ? forkTitleInput.value.trim() : '';
      const promptText = !nodeOverride && forkPromptInput ? forkPromptInput.value.trim() : '';

      isForkBusy = true;
      if (forkOnlyBtn) forkOnlyBtn.disabled = true;
      if (forkSendBtn) forkSendBtn.disabled = true;
      try {
        const created = await onForkNode({
          conversationId: data.conversationId,
          messageId: data.messageId,
          title: customTitle || null,
          promptText: openInWorkspace ? promptText : '',
          openInWorkspace,
        });
        if (!openInWorkspace && created?.id) {
          if (forkTitleInput) forkTitleInput.value = '';
          if (forkPromptInput) forkPromptInput.value = '';
          // Ensure the fork source node is expanded so the new stub branch is visible
          collapsedIds.delete(data.id);
          render({ preserveViewport: true });
          const stubId = `stub:${created.id}`;
          if (layoutById.has(stubId)) {
            selectNode(stubId, { openDrawer: true });
            focusNode(stubId, { animate: true });
          }
        }
      } finally {
        isForkBusy = false;
        if (forkOnlyBtn) forkOnlyBtn.disabled = false;
        if (forkSendBtn) forkSendBtn.disabled = false;
      }
    }

    function buildCardNode(dNode) {
      const data = dNode.data;
      const w = nodeWidth(data);
      const h = nodeHeight(data);

      const card = document.createElement('div');
      card.className = [
        'canvas-node',
        `kind-${data.kind}`,
        `role-${data.role}`,
        data.onActivePath ? 'is-active-path' : '',
        data.id === selectedNodeId ? 'is-selected' : '',
      ].filter(Boolean).join(' ');
      card.style.left = `${Math.round(dNode.y)}px`;
      card.style.top = `${Math.round(dNode.x)}px`;
      card.style.width = `${w}px`;
      card.style.minHeight = `${h}px`;
      card.dataset.nodeId = data.id;
      card.dataset.conversationId = data.conversationId || '';
      if (data.messageId) card.dataset.messageId = data.messageId;
      card.setAttribute('tabindex', '0');

      const header = document.createElement('div');
      header.className = 'canvas-node-head';

      const roleWrap = document.createElement('span');
      roleWrap.className = 'canvas-node-role';
      const dot = document.createElement('span');
      dot.className = `canvas-role-dot role-${data.role}${data.kind === 'live-reply' ? ' is-streaming' : ''}`;
      dot.setAttribute('aria-hidden', 'true');
      const roleText = document.createElement('span');
      roleText.textContent = data.roleLabel;
      roleWrap.append(dot, roleText);

      const metaRight = document.createElement('div');
      metaRight.className = 'canvas-node-meta';
      if (data.kind === 'live-reply' && data.stageLabel) {
        const stageTag = document.createElement('span');
        stageTag.className = 'canvas-live-stage';
        stageTag.textContent = data.stageLabel;
        stageTag.title = data.stageLabel;
        metaRight.append(stageTag);
      } else if (data.stepIndex > 0) {
        const step = document.createElement('span');
        step.className = 'canvas-step-tag';
        step.textContent = `#${data.stepIndex}`;
        metaRight.append(step);
      }
      if (Array.isArray(data.branchHeads) && data.branchHeads.length > 0 && data.kind !== 'live-reply') {
        const primaryHead = data.branchHeads.find(bh => bh.isActive) || data.branchHeads[0];
        const bTag = document.createElement('span');
        bTag.className = primaryHead.isActive ? 'canvas-branch-pill is-active' : 'canvas-branch-pill';
        bTag.textContent = primaryHead.isActive ? '当前分支' : (primaryHead.title || '分支').slice(0, 12);
        bTag.title = primaryHead.title || '';
        metaRight.append(bTag);
      }
      header.append(roleWrap, metaRight);

      const body = document.createElement('div');
      body.className = 'canvas-node-body';
      if (data.title) {
        const titleEl = document.createElement('div');
        titleEl.className = 'canvas-node-title';
        titleEl.textContent = data.title;
        body.append(titleEl);
      }
      if (data.preview) {
        const prevEl = document.createElement('div');
        prevEl.className = data.title ? 'canvas-node-preview compact' : 'canvas-node-preview';
        prevEl.textContent = data.preview;
        body.append(prevEl);
      }

      const actions = document.createElement('div');
      actions.className = 'canvas-node-actions';
      if ((data.kind === 'message' || data.kind === 'turn') && data.messageId) {
        const hasHead = Array.isArray(data.branchHeads) && data.branchHeads.length > 0;
        const replyBtn = document.createElement('button');
        replyBtn.type = 'button';
        replyBtn.className = 'canvas-node-act is-fork';
        replyBtn.title = hasHead ? '在画布继续此分支对话' : '从此节点分叉并直接发消息';
        replyBtn.append(createReplySvgIcon());
        const replyLbl = document.createElement('span');
        replyLbl.textContent = '回复';
        replyBtn.append(replyLbl);
        replyBtn.onclick = e => {
          e.stopPropagation();
          selectNode(data.id, { openDrawer: true, preferredSendMode: hasHead ? 'continue' : 'fork' });
          composerInput?.focus();
        };

        const forkBtn = document.createElement('button');
        forkBtn.type = 'button';
        forkBtn.className = 'canvas-node-act is-fork';
        forkBtn.title = '从此节点分叉新分支';
        forkBtn.append(createBranchSvgIcon());
        const lbl = document.createElement('span');
        lbl.textContent = '分叉';
        forkBtn.append(lbl);
        forkBtn.onclick = e => {
          e.stopPropagation();
          void triggerFork({ openInWorkspace: false, nodeOverride: dNode });
        };

        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'canvas-node-act';
        openBtn.title = '跳转到对话位置';
        openBtn.textContent = '打开';
        openBtn.onclick = e => {
          e.stopPropagation();
          onOpenNodeInChat(data.conversationId, data.jumpMessageId || data.messageId);
        };
        actions.append(replyBtn, forkBtn, openBtn);
      } else if (data.kind === 'branch-stub') {
        const sendStubBtn = document.createElement('button');
        sendStubBtn.type = 'button';
        sendStubBtn.className = 'canvas-node-act is-fork';
        sendStubBtn.title = '在画布输入此分支首条消息';
        sendStubBtn.append(createReplySvgIcon());
        const sendStubLbl = document.createElement('span');
        sendStubLbl.textContent = '发消息';
        sendStubBtn.append(sendStubLbl);
        sendStubBtn.onclick = e => {
          e.stopPropagation();
          selectNode(data.id, { openDrawer: true, preferredSendMode: 'continue' });
          composerInput?.focus();
        };

        const enterBtn = document.createElement('button');
        enterBtn.type = 'button';
        enterBtn.className = 'canvas-node-act';
        enterBtn.textContent = '进入对话';
        enterBtn.onclick = e => {
          e.stopPropagation();
          onOpenNodeInChat(data.conversationId, null);
        };
        actions.append(sendStubBtn, enterBtn);
      } else if (data.kind === 'live-reply') {
        const stopBtn = document.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'canvas-node-act';
        stopBtn.title = '停止当前分支生成';
        stopBtn.append(createStopSvgIcon());
        const stopLbl = document.createElement('span');
        stopLbl.textContent = '停止';
        stopBtn.append(stopLbl);
        stopBtn.onclick = e => {
          e.stopPropagation();
          void onStopConversation(data.conversationId);
        };

        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'canvas-node-act';
        openBtn.title = '跳转到对话位置';
        openBtn.textContent = '打开';
        openBtn.onclick = e => {
          e.stopPropagation();
          onOpenNodeInChat(data.conversationId, null);
        };
        actions.append(stopBtn, openBtn);
      }

      card.append(header, body);
      if (actions.childNodes.length) card.append(actions);

      if (data.hasChildren || data.isCollapsed) {
        const foldBtn = document.createElement('button');
        foldBtn.type = 'button';
        foldBtn.className = data.isCollapsed ? 'canvas-fold-btn is-collapsed' : 'canvas-fold-btn';
        foldBtn.title = data.isCollapsed ? `展开后续 ${data.hiddenCount} 个节点` : '折叠后续分支';
        foldBtn.setAttribute('aria-label', foldBtn.title);
        foldBtn.textContent = data.isCollapsed ? `+${data.hiddenCount}` : '−';
        foldBtn.onclick = e => {
          e.stopPropagation();
          if (collapsedIds.has(data.id)) collapsedIds.delete(data.id);
          else collapsedIds.add(data.id);
          render({ preserveViewport: true });
        };
        card.append(foldBtn);
      }

      if (!data.isCollapsed && data.childCount >= 2) {
        const forkBadge = document.createElement('span');
        forkBadge.className = 'canvas-fork-badge';
        forkBadge.title = `此处分出 ${data.childCount} 条分支`;
        forkBadge.append(createBranchSvgIcon(), document.createTextNode(String(data.childCount)));
        card.append(forkBadge);
      }

      card.addEventListener('click', e => {
        if (e.target instanceof Element && e.target.closest('button')) return;
        e.stopPropagation();
        selectNode(data.id, { openDrawer: true });
      });

      card.addEventListener('dblclick', e => {
        if (e.target instanceof Element && e.target.closest('button')) return;
        e.stopPropagation();
        if (data.conversationId) {
          onOpenNodeInChat(data.conversationId, data.jumpMessageId || data.messageId || null);
        }
      });

      return card;
    }

    function renderFamilySelect(families, activeRootId) {
      if (!familySel) return;
      const optsList = families.map(f => {
        const opt = document.createElement('option');
        opt.value = f.rootId;
        const branchNote = f.branchCount > 1 ? ` · ${f.branchCount} 个分支` : '';
        opt.textContent = `${f.title}${branchNote}`;
        opt.selected = f.rootId === activeRootId;
        return opt;
      });
      familySel.replaceChildren(...optsList);
      familySel.disabled = families.length === 0;
    }

    function render({ preserveViewport = true, fitOnRender = false } = {}) {
      const treeApi = getTreeApi();
      const d3 = getD3();
      if (!treeApi || !d3 || !stageEl || !linksLayer || !nodesLayer) return;

      initZoom();

      const conversations = getConversations();
      const activeConvId = getActiveConversationId();
      const families = treeApi.listConversationFamilies(conversations);

      if (!targetConvId || !conversations.some(c => c.id === targetConvId)) {
        targetConvId = activeConvId || families[0]?.rootId || null;
      }

      const replyingIds = getReplyingIds();
      const liveTurnsByConv = getLiveTurns();
      let tree = targetConvId
        ? treeApi.buildConversationTree(conversations, targetConvId, {
            viewMode,
            activeConvId,
            collapsedIds,
            replyingIds,
            liveTurnsByConv,
          })
        : null;

      if (!tree && families.length > 0) {
        targetConvId = families[0].rootId;
        tree = treeApi.buildConversationTree(conversations, targetConvId, {
          viewMode,
          activeConvId,
          collapsedIds,
          replyingIds,
          liveTurnsByConv,
        });
      }

      currentTree = tree;
      renderFamilySelect(families, tree?.family?.rootId || null);

      if (modeSeg) {
        for (const btn of modeSeg.querySelectorAll('button[data-mode]')) {
          const isCur = btn.dataset.mode === viewMode;
          btn.classList.toggle('active', isCur);
          btn.setAttribute('aria-pressed', String(isCur));
        }
      }

      if (!tree) {
        layoutNodes = [];
        layoutLinks = [];
        layoutById = new Map();
        linksLayer.replaceChildren();
        nodesLayer.replaceChildren();
        if (emptyEl) emptyEl.classList.remove('hidden');
        if (statsEl) statsEl.textContent = '暂无对话';
        if (minimapEl) minimapEl.classList.add('hidden');
        if (inspectorEl) inspectorEl.classList.add('hidden');
        renderComposer();
        return;
      }

      if (emptyEl) emptyEl.classList.add('hidden');
      if (statsEl) {
        const hiddenCnt = tree.totalNodeCount - tree.visibleNodes.length;
        statsEl.textContent = hiddenCnt > 0
          ? `${tree.family.branchCount} 条分支 · ${tree.visibleNodes.length}/${tree.totalNodeCount} 节点`
          : `${tree.family.branchCount} 条分支 · ${tree.totalNodeCount} 节点`;
      }

      const hierarchy = d3.hierarchy(tree.root, d => d.children);
      const treeLayout = d3.tree()
        .nodeSize([ROW_GAP, COL_GAP])
        .separation((a, b) => (a.parent === b.parent ? 1 : 1.24));
      treeLayout(hierarchy);

      layoutNodes = hierarchy.descendants();
      layoutLinks = hierarchy.links();
      layoutById = new Map(layoutNodes.map(d => [d.data.id, d]));

      const linkGen = d3.linkHorizontal()
        .x(p => p[0])
        .y(p => p[1]);

      const pathNodes = layoutLinks.map(link => {
        const sx = link.source.y + nodeWidth(link.source.data);
        const sy = link.source.x + nodeHeight(link.source.data) / 2;
        const tx = link.target.y;
        const ty = link.target.x + nodeHeight(link.target.data) / 2;
        const dPath = linkGen({ source: [sx, sy], target: [tx, ty] }) || '';
        const isActive = Boolean(link.source.data.onActivePath && link.target.data.onActivePath);
        const isStub = link.target.data.kind === 'branch-stub';
        const cls = [
          'canvas-link',
          isActive ? 'is-active-path' : '',
          isStub ? 'is-stub-link' : '',
        ].filter(Boolean).join(' ');
        return createSvgEl('path', {
          d: dPath,
          class: cls,
          'data-source-id': link.source.data.id,
          'data-target-id': link.target.data.id,
        });
      });
      linksLayer.replaceChildren(...pathNodes);

      const cardNodes = layoutNodes.map(buildCardNode);
      nodesLayer.replaceChildren(...cardNodes);

      if (selectedNodeId && !layoutById.has(selectedNodeId)) {
        let migratedId = null;
        if (selectedNodeId.startsWith('stub:') || selectedNodeId.startsWith('live:')) {
          const cid = selectedNodeId.slice(5);
          const liveFallback = `live:${cid}`;
          if (layoutById.has(liveFallback)) {
            migratedId = liveFallback;
          } else {
            const tipId = findBranchTipNodeId(cid);
            if (tipId && layoutById.has(tipId)) migratedId = tipId;
          }
        }
        selectedNodeId = migratedId;
      }

      updateSearchState();
      renderInspector();
      updateMinimap();
      renderComposer();

      if (fitOnRender || !preserveViewport) {
        requestAnimationFrame(() => fitInitialView({ animate: false }));
      } else {
        applyTransformToDom(currentTransform);
      }
    }

    function open(convId = null) {
      if (convId) targetConvId = convId;
      else targetConvId = getActiveConversationId() || targetConvId;
      selectedNodeId = null;
      composerPreferredMode = 'continue';
      localSendError = '';
      render({ preserveViewport: false, fitOnRender: true });
    }

    function refresh({ preserveViewport = true } = {}) {
      if (!viewEl || viewEl.classList.contains('hidden')) return;
      render({ preserveViewport });
    }

    function updateLiveStream(convId, liveState = null) {
      if (!viewEl || viewEl.classList.contains('hidden') || !convId) return;
      const liveId = `live:${convId}`;
      const dNode = layoutById.get(liveId);
      if (!dNode) {
        render({ preserveViewport: true });
        return;
      }
      const replyText = String(liveState?.replyText || '');
      const stageLabel = String(liveState?.stageLabel || '正在生成回复…');
      const thought = String(liveState?.thought || '');
      const stripFn = window.OrcaWorkspaceNav?.stripMarkdownForPreview;
      const preview = replyText
        ? (typeof stripFn === 'function' ? stripFn(replyText, 180) : replyText.replace(/\s+/g, ' ').trim().slice(0, 180))
        : stageLabel;
      dNode.data.fullText = replyText;
      dNode.data.thought = thought;
      dNode.data.stageLabel = stageLabel;
      dNode.data.preview = preview || '正在思考与生成回复…';

      const cardEl = nodesLayer?.querySelector(`.canvas-node[data-node-id="${CSS.escape(liveId)}"]`);
      if (cardEl) {
        const prevEl = cardEl.querySelector('.canvas-node-preview');
        if (prevEl) prevEl.textContent = dNode.data.preview;
        const stageElDom = cardEl.querySelector('.canvas-live-stage');
        if (stageElDom) stageElDom.textContent = stageLabel;
      }
      if (selectedNodeId === liveId) {
        renderInspector();
      }
      renderComposer();
    }

    // Event wiring
    if (familySel) {
      familySel.addEventListener('change', () => {
        targetConvId = familySel.value || null;
        collapsedIds.clear();
        selectedNodeId = null;
        render({ preserveViewport: false, fitOnRender: true });
      });
    }

    if (modeSeg) {
      modeSeg.addEventListener('click', e => {
        const btn = e.target instanceof Element ? e.target.closest('button[data-mode]') : null;
        if (!btn) return;
        const nextMode = btn.dataset.mode === 'turns' ? 'turns' : 'messages';
        if (nextMode === viewMode) return;
        viewMode = nextMode;
        collapsedIds.clear();
        selectedNodeId = null;
        render({ preserveViewport: false, fitOnRender: true });
      });
    }

    if (searchInput) {
      searchInput.addEventListener('input', () => {
        searchQuery = searchInput.value;
        searchMatchIdx = 0;
        updateSearchState();
        if (searchMatches.length) {
          selectNode(searchMatches[0], { openDrawer: true });
          focusNode(searchMatches[0], { animate: true, minScale: 0.8 });
        }
      });
      searchInput.addEventListener('keydown', e => {
        if (e.key === 'Enter' && searchMatches.length) {
          e.preventDefault();
          searchMatchIdx = (searchMatchIdx + (e.shiftKey ? -1 : 1) + searchMatches.length) % searchMatches.length;
          updateSearchState();
          selectNode(searchMatches[searchMatchIdx], { openDrawer: true });
          focusNode(searchMatches[searchMatchIdx], { animate: true, minScale: 0.8 });
        } else if (e.key === 'Escape') {
          searchInput.value = '';
          searchQuery = '';
          updateSearchState();
          searchInput.blur();
        }
      });
    }

    if (searchPrev) {
      searchPrev.addEventListener('click', () => {
        if (!searchMatches.length) return;
        searchMatchIdx = (searchMatchIdx - 1 + searchMatches.length) % searchMatches.length;
        updateSearchState();
        selectNode(searchMatches[searchMatchIdx], { openDrawer: true });
        focusNode(searchMatches[searchMatchIdx], { animate: true, minScale: 0.8 });
      });
    }

    if (searchNext) {
      searchNext.addEventListener('click', () => {
        if (!searchMatches.length) return;
        searchMatchIdx = (searchMatchIdx + 1) % searchMatches.length;
        updateSearchState();
        selectNode(searchMatches[searchMatchIdx], { openDrawer: true });
        focusNode(searchMatches[searchMatchIdx], { animate: true, minScale: 0.8 });
      });
    }

    if (backBtn) backBtn.addEventListener('click', () => onCloseCanvas());
    if (insClose) insClose.addEventListener('click', () => selectNode(null, { openDrawer: false }));

    if (stageEl) {
      stageEl.addEventListener('click', e => {
        if (e.target instanceof Element && e.target.closest('.canvas-node, .canvas-controls, .canvas-minimap')) return;
        selectNode(null, { openDrawer: false });
      });
    }

    if (zoomInBtn) {
      zoomInBtn.addEventListener('click', () => {
        const d3 = getD3();
        if (!d3 || !stageSel || !zoomBehavior) return;
        stageSel.transition().duration(prefersReducedMotion() ? 0 : 160).call(zoomBehavior.scaleBy, 1.25);
      });
    }
    if (zoomOutBtn) {
      zoomOutBtn.addEventListener('click', () => {
        const d3 = getD3();
        if (!d3 || !stageSel || !zoomBehavior) return;
        stageSel.transition().duration(prefersReducedMotion() ? 0 : 160).call(zoomBehavior.scaleBy, 0.8);
      });
    }
    if (zoomPctBtn) {
      zoomPctBtn.addEventListener('click', () => {
        const focusId = selectedNodeId || currentTree?.activeLeafId || currentTree?.root?.id;
        if (focusId) focusNode(focusId, { animate: true, ensureScale: 1 });
      });
    }
    if (fitBtn) fitBtn.addEventListener('click', () => fitView({ animate: true, maxScale: 1.05 }));
    if (centerActiveBtn) {
      centerActiveBtn.addEventListener('click', () => {
        const targetId = currentTree?.activeLeafId || currentTree?.root?.id;
        if (targetId && layoutById.has(targetId)) {
          selectNode(targetId, { openDrawer: false });
          focusNode(targetId, { animate: true, minScale: 0.8 });
        }
      });
    }
    if (expandAllBtn) {
      expandAllBtn.addEventListener('click', () => {
        collapsedIds.clear();
        render({ preserveViewport: true });
      });
    }

    if (minimapSvg) {
      minimapSvg.addEventListener('click', e => {
        if (!minimapBounds) return;
        const rect = minimapSvg.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const mx = ((e.clientX - rect.left) / rect.width) * minimapBounds.width;
        const my = ((e.clientY - rect.top) / rect.height) * minimapBounds.height;
        const cx = (mx - minimapBounds.ox) / minimapBounds.ms;
        const cy = (my - minimapBounds.oy) / minimapBounds.ms;
        centerCanvasPoint(cx, cy, { animate: true });
      });
    }

    if (forkOnlyBtn) forkOnlyBtn.addEventListener('click', () => void triggerFork({ openInWorkspace: false }));
    if (forkSendBtn) forkSendBtn.addEventListener('click', () => void triggerFork({ openInWorkspace: true }));

    if (jumpChatBtn) {
      jumpChatBtn.addEventListener('click', () => {
        const data = selectedNodeId ? layoutById.get(selectedNodeId)?.data : null;
        if (data?.conversationId) {
          onOpenNodeInChat(data.conversationId, data.jumpMessageId || data.messageId || null);
        }
      });
    }

    if (copyNodeBtn) {
      copyNodeBtn.addEventListener('click', () => {
        const data = selectedNodeId ? layoutById.get(selectedNodeId)?.data : null;
        const text = data?.fullText || data?.title || '';
        if (!text) return;
        if (typeof onCopyText === 'function') {
          onCopyText(text, copyNodeBtn);
        } else if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(text);
        }
      });
    }

    if (deleteBranchBtn) {
      deleteBranchBtn.addEventListener('click', async () => {
        const convId = deleteBranchBtn.dataset.convId;
        if (!convId) return;
        const deleted = await onDeleteBranch(convId, deleteBranchBtn);
        if (deleted) {
          if (targetConvId === convId) targetConvId = currentTree?.family?.rootId || null;
          selectedNodeId = null;
          render({ preserveViewport: true });
        }
      });
    }

    if (composerInput) {
      composerInput.addEventListener('input', () => {
        syncComposerInputHeight();
        if (composerSendBtn) {
          composerSendBtn.disabled = isSendBusy || !composerInput.value.trim();
        }
      });
      composerInput.addEventListener('keydown', e => {
        if (e.isComposing) return;
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          void submitCanvasComposer();
        } else if (e.key === 'Escape') {
          composerInput.blur();
        }
      });
    }

    if (composerSendBtn) {
      composerSendBtn.addEventListener('click', () => {
        void submitCanvasComposer();
      });
    }

    if (composerStopBtn) {
      composerStopBtn.addEventListener('click', () => {
        const convId = composerStopBtn.dataset.convId || resolveComposerTarget().conversationId;
        if (convId) void onStopConversation(convId);
      });
    }

    if (composerModeSeg) {
      composerModeSeg.addEventListener('click', e => {
        const btn = e.target instanceof Element ? e.target.closest('button[data-send-mode]') : null;
        if (!btn) return;
        const nextMode = btn.dataset.sendMode === 'fork' ? 'fork' : 'continue';
        if (nextMode === composerPreferredMode) return;
        composerPreferredMode = nextMode;
        localSendError = '';
        renderComposer();
        composerInput?.focus();
      });
    }

    if (composerJumpTip) {
      composerJumpTip.addEventListener('click', () => {
        const target = resolveComposerTarget();
        const tipId = composerJumpTip.dataset.tipId || findBranchTipNodeId(target.conversationId);
        if (!tipId) return;
        if (!layoutById.has(tipId) && expandAncestorsForNode(tipId)) {
          render({ preserveViewport: true });
        }
        if (layoutById.has(tipId)) {
          selectNode(tipId, { openDrawer: Boolean(selectedNodeId), preferredSendMode: 'continue' });
          focusNode(tipId, { animate: true, minScale: 0.8 });
          composerInput?.focus();
        }
      });
    }

    window.addEventListener('keydown', e => {
      if (!viewEl || viewEl.classList.contains('hidden')) return;
      const activeEl = document.activeElement;
      if (activeEl && (['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName) || activeEl.isContentEditable)) {
        return;
      }
      if (document.querySelector('.confirm-dialog-backdrop:not(.hidden), .modal-backdrop:not(.hidden)')) {
        return;
      }

      if (e.key === 'Escape') {
        if (selectedNodeId) {
          e.preventDefault();
          selectNode(null, { openDrawer: false });
        } else if (searchQuery) {
          e.preventDefault();
          if (searchInput) searchInput.value = '';
          searchQuery = '';
          updateSearchState();
        }
        return;
      }

      if (e.key === '0') {
        e.preventDefault();
        fitView({ animate: true, maxScale: 1 });
        return;
      }

      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomInBtn?.click();
        return;
      }

      if (e.key === '-') {
        e.preventDefault();
        zoomOutBtn?.click();
        return;
      }

      if ((e.key === 'r' || e.key === 'R') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        composerInput?.focus();
        return;
      }

      const cur = (selectedNodeId && layoutById.get(selectedNodeId))
        || (currentTree?.activeLeafId && layoutById.get(currentTree.activeLeafId))
        || layoutNodes[0];
      if (!cur) return;

      if ((e.key === 'f' || e.key === 'F') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if ((cur.data.kind === 'message' || cur.data.kind === 'turn') && cur.data.messageId) {
          e.preventDefault();
          selectNode(cur.data.id, { openDrawer: true });
          forkTitleInput?.focus();
        }
        return;
      }

      if (e.key === ' ') {
        if (cur.data.hasChildren || cur.data.isCollapsed) {
          e.preventDefault();
          if (collapsedIds.has(cur.data.id)) collapsedIds.delete(cur.data.id);
          else collapsedIds.add(cur.data.id);
          render({ preserveViewport: true });
        }
        return;
      }

      if (e.key === 'ArrowLeft' && cur.parent) {
        e.preventDefault();
        selectNode(cur.parent.data.id, { openDrawer: true });
        focusNode(cur.parent.data.id, { animate: true, minScale: 0.8 });
      } else if (e.key === 'ArrowRight') {
        if (cur.data.isCollapsed) {
          e.preventDefault();
          collapsedIds.delete(cur.data.id);
          render({ preserveViewport: true });
          const refreshed = layoutById.get(cur.data.id);
          const firstKid = refreshed?.children?.[0];
          if (firstKid) {
            selectNode(firstKid.data.id, { openDrawer: true });
            focusNode(firstKid.data.id, { animate: true, minScale: 0.8 });
          }
        } else if (cur.children && cur.children.length > 0) {
          e.preventDefault();
          selectNode(cur.children[0].data.id, { openDrawer: true });
          focusNode(cur.children[0].data.id, { animate: true, minScale: 0.8 });
        }
      } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && cur.parent?.children?.length > 1) {
        e.preventDefault();
        const siblings = cur.parent.children;
        const idx = siblings.indexOf(cur);
        const nextIdx = (idx + (e.key === 'ArrowDown' ? 1 : -1) + siblings.length) % siblings.length;
        const target = siblings[nextIdx];
        if (target) {
          selectNode(target.data.id, { openDrawer: true });
          focusNode(target.data.id, { animate: true, minScale: 0.8 });
        }
      }
    });

    window.addEventListener('resize', () => {
      if (viewEl && !viewEl.classList.contains('hidden')) {
        updateMinimap();
      }
    });

    return {
      open,
      refresh,
      updateLiveStream,
      fitView,
      focusNode,
      selectNode,
      focusComposer: () => composerInput?.focus(),
      getState: () => ({
        targetConvId,
        viewMode,
        selectedNodeId,
        composerMode: resolveComposerTarget().mode,
        nodeCount: layoutNodes.length,
        linkCount: layoutLinks.length,
        family: currentTree?.family || null,
      }),
    };
  }

  root.OrcaConversationCanvas = Object.freeze({
    createConversationCanvas,
    CARD_W,
    CARD_H,
  });
})(typeof globalThis !== 'undefined' ? globalThis : window);
