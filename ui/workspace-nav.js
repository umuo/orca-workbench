(function attachWorkspaceNav(root) {
  const SIDEBAR_MIN_WIDTH = 200;
  const SIDEBAR_DEFAULT_WIDTH = 256;
  const SIDEBAR_NARROW_DEFAULT_WIDTH = 224;
  const SIDEBAR_HARD_MAX_WIDTH = 480;
  const SIDEBAR_MIN_MAIN_WIDTH = 420;
  const SIDEBAR_INSPECTOR_WIDTH = 380;

  function computeSidebarBounds({ windowWidth, inspectorOpen } = {}) {
    const winW = Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 1320;
    const inspectorW = inspectorOpen && winW > 1080 ? SIDEBAR_INSPECTOR_WIDTH : 0;
    const availableMax = Math.floor(winW - inspectorW - SIDEBAR_MIN_MAIN_WIDTH);
    const ratioMax = Math.floor(winW * 0.45);
    const max = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_HARD_MAX_WIDTH, ratioMax, availableMax));
    return { min: SIDEBAR_MIN_WIDTH, max };
  }

  function clampSidebarWidth(rawWidth, { windowWidth, inspectorOpen } = {}) {
    const { min, max } = computeSidebarBounds({ windowWidth, inspectorOpen });
    const hasFinite = rawWidth !== null && rawWidth !== undefined && rawWidth !== '' && Number.isFinite(Number(rawWidth));
    const winW = Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 1320;
    const target = hasFinite
      ? Number(rawWidth)
      : (winW <= 1080 ? SIDEBAR_NARROW_DEFAULT_WIDTH : SIDEBAR_DEFAULT_WIDTH);
    return Math.round(Math.min(max, Math.max(min, target)));
  }

  function parseSavedSidebarWidth(raw) {
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) return null;
    const rounded = Math.round(n);
    if (rounded < SIDEBAR_MIN_WIDTH || rounded > SIDEBAR_HARD_MAX_WIDTH) return null;
    return rounded;
  }

  function stripMarkdownForPreview(raw, maxLen = 220) {
    if (typeof raw !== 'string' || !raw) return '';
    let text = raw
      .replace(/```[^\n`]*\r?\n?([\s\S]*?)```/g, (_m, inner) => {
        const collapsed = String(inner || '').replace(/\s+/g, ' ').trim();
        return collapsed ? ` ${collapsed.slice(0, 80)} ` : ' ';
      })
      .replace(/```[^\n`]*/g, ' ')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt) => String(alt || '').trim() || '[图片]')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s*(?:[-*_]\s*){3,}$/gm, '')
      .replace(/^\s{0,3}(?:>\s?)+/gm, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
      .replace(/\*\*|__|~~|\*/g, '')
      .replace(/\|/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return '';
    return text.length > maxLen ? text.slice(0, maxLen) : text;
  }

  function formatUserTitle(msg, maxLen = 80) {
    const cleaned = String(msg?.content || '').replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
    const atts = Array.isArray(msg?.attachments) ? msg.attachments : [];
    if (atts.length === 1) {
      return `[附件] ${String(atts[0]?.name || '文件').trim() || '文件'}`.slice(0, maxLen);
    }
    if (atts.length > 1) {
      return `[附件] ${atts.length} 个文件`.slice(0, maxLen);
    }
    return '（空消息）';
  }

  function defaultRenderKey(msg, index) {
    if (msg?.id) return `id:${msg.id}`;
    if (msg?._syntheticPending) return 'pending-body';
    return `legacy:${index}:${msg?.role || 'user'}:${msg?.created || ''}`;
  }

  function buildChatAnchors(messages, getRenderKey = defaultRenderKey, liveTurn = null) {
    const list = Array.isArray(messages) ? messages : [];
    const keyFn = typeof getRenderKey === 'function' ? getRenderKey : defaultRenderKey;
    const turns = [];
    for (let idx = 0; idx < list.length; idx++) {
      const msg = list[idx];
      if (!msg) continue;
      const key = keyFn(msg, idx);
      if (msg.role === 'user') {
        turns.push({
          renderKey: key,
          endRenderKey: key,
          messageId: msg.id || null,
          title: formatUserTitle(msg),
          assistantMessages: [],
          role: 'user',
        });
      } else {
        const activeTurn = turns[turns.length - 1];
        if (activeTurn) {
          activeTurn.endRenderKey = key;
          activeTurn.assistantMessages.push(msg);
        } else {
          const duoRole = msg?.metadata?.duoRole;
          const title = duoRole === 'lead'
            ? '主导者'
            : (duoRole === 'builder' ? '施工方' : 'Orca');
          turns.push({
            renderKey: key,
            endRenderKey: key,
            messageId: msg.id || null,
            title,
            assistantMessages: [msg],
            role: msg.role || 'assistant',
          });
        }
      }
    }

    return turns.map((turn, index) => {
      let preview = '';
      for (let i = turn.assistantMessages.length - 1; i >= 0; i--) {
        const candidate = stripMarkdownForPreview(turn.assistantMessages[i]?.content, 220);
        if (candidate) {
          preview = candidate;
          break;
        }
      }
      let hasLiveTail = false;
      if (index === turns.length - 1 && !preview && liveTurn && typeof liveTurn === 'object') {
        preview = stripMarkdownForPreview(liveTurn.replyText, 220)
          || String(liveTurn.stageLabel || '').trim()
          || '正在回复…';
        hasLiveTail = true;
      }
      return {
        index,
        renderKey: turn.renderKey,
        endRenderKey: turn.endRenderKey,
        messageId: turn.messageId,
        title: turn.title,
        preview,
        hasLiveTail,
      };
    });
  }

  function computeInViewAnchorIndices(ranges, viewportTop, viewportBottom) {
    if (!Array.isArray(ranges) || ranges.length === 0) return [];
    const inView = [];
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i];
      if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end)) continue;
      if (r.end > viewportTop + 8 && r.start < viewportBottom - 8) {
        inView.push(i);
      }
    }
    if (inView.length > 0) return inView;

    const first = ranges[0];
    const last = ranges[ranges.length - 1];
    if (last && Number.isFinite(last.end) && viewportTop >= last.end) {
      return [ranges.length - 1];
    }
    if (first && Number.isFinite(first.start) && viewportBottom <= first.start) {
      return [0];
    }

    const mid = (viewportTop + viewportBottom) / 2;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i];
      if (!r || !Number.isFinite(r.start) || !Number.isFinite(r.end)) continue;
      const dist = Math.abs((r.start + r.end) / 2 - mid);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return [bestIdx];
  }

  function computeTickWidth(index, hoveredIndex, inViewSet) {
    if (Number.isInteger(hoveredIndex) && hoveredIndex >= 0) {
      const dist = Math.abs(index - hoveredIndex);
      if (dist === 0) return 24;
      if (dist === 1) return 18;
      if (dist === 2) return 14;
      return inViewSet && inViewSet.has(index) ? 13 : 10;
    }
    return inViewSet && inViewSet.has(index) ? 15 : 10;
  }

  root.OrcaWorkspaceNav = Object.freeze({
    SIDEBAR_MIN_WIDTH,
    SIDEBAR_DEFAULT_WIDTH,
    SIDEBAR_NARROW_DEFAULT_WIDTH,
    SIDEBAR_HARD_MAX_WIDTH,
    SIDEBAR_MIN_MAIN_WIDTH,
    SIDEBAR_INSPECTOR_WIDTH,
    computeSidebarBounds,
    clampSidebarWidth,
    parseSavedSidebarWidth,
    stripMarkdownForPreview,
    formatUserTitle,
    buildChatAnchors,
    computeInViewAnchorIndices,
    computeTickWidth,
  });
})(typeof globalThis !== 'undefined' ? globalThis : window);
