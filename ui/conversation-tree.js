(function attachConversationTree(root) {
  function stripPreview(raw, maxLen = 180) {
    if (root.OrcaWorkspaceNav && typeof root.OrcaWorkspaceNav.stripMarkdownForPreview === 'function') {
      return root.OrcaWorkspaceNav.stripMarkdownForPreview(raw, maxLen);
    }
    if (typeof raw !== 'string' || !raw) return '';
    const text = raw
      .replace(/```[^\n`]*\r?\n?([\s\S]*?)```/g, (_m, inner) => ` ${String(inner || '').replace(/\s+/g, ' ').trim().slice(0, 80)} `)
      .replace(/```[^\n`]*/g, ' ')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt) => String(alt || '').trim() || '[图片]')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/^\s{0,3}#{1,6}\s+/gm, '')
      .replace(/^\s{0,3}(?:>\s?)+/gm, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
      .replace(/\*\*|__|~~|\*/g, '')
      .replace(/\|/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return text.length > maxLen ? text.slice(0, maxLen) : text;
  }

  function cleanConvTitle(conv) {
    const raw = String(conv?.title || conv?.body || '').replace(/\s+/g, ' ').trim();
    return raw ? raw.slice(0, 80) : '新对话';
  }

  function convTimestamp(conv) {
    if (Number.isFinite(conv?.orderTs) && conv.orderTs > 0) return conv.orderTs;
    const msgs = Array.isArray(conv?.messages) ? conv.messages : [];
    const lastMsgTs = msgs.length ? Date.parse(msgs[msgs.length - 1]?.created || '') : NaN;
    if (Number.isFinite(lastMsgTs)) return lastMsgTs;
    const updTs = Date.parse(conv?.updated || conv?.created || '');
    return Number.isFinite(updTs) ? updTs : 0;
  }

  function convCreatedTs(conv) {
    const cTs = Date.parse(conv?.created || conv?.messages?.[0]?.created || '');
    if (Number.isFinite(cTs)) return cTs;
    return Number.isFinite(conv?.orderTs) ? conv.orderTs : 0;
  }

  function formatUserCardTitle(msg) {
    if (root.OrcaWorkspaceNav && typeof root.OrcaWorkspaceNav.formatUserTitle === 'function') {
      return root.OrcaWorkspaceNav.formatUserTitle(msg, 72);
    }
    const cleaned = String(msg?.content || '').replace(/\s+/g, ' ').trim();
    if (cleaned) return cleaned.slice(0, 72);
    const atts = Array.isArray(msg?.attachments) ? msg.attachments : [];
    if (atts.length === 1) return `[附件] ${atts[0]?.name || '文件'}`;
    if (atts.length > 1) return `[附件] ${atts.length} 个文件`;
    return '（空消息）';
  }

  function roleMeta(msg) {
    if (msg?.role === 'user') return { role: 'user', roleLabel: '用户' };
    const meta = msg?.metadata || {};
    if (meta.duoRole === 'lead') return { role: 'assistant', roleLabel: '主导者' };
    if (meta.duoRole === 'builder') return { role: 'assistant', roleLabel: '施工方' };
    if (meta.kind === 'plugin_result') return { role: 'assistant', roleLabel: '插件' };
    return { role: 'assistant', roleLabel: 'Orca' };
  }

  function inferConversationParent(conv, convById = null) {
    if (!conv || !conv.id) return null;
    const isValidParent = pid => (
      typeof pid === 'string' &&
      pid.length > 0 &&
      pid !== conv.id &&
      (!convById || convById.has(pid))
    );

    if (isValidParent(conv.parentConversationId)) {
      return {
        parentConversationId: conv.parentConversationId,
        forkFromMessageId: conv.forkFromMessageId || conv.forkedFrom?.messageId || null,
      };
    }

    if (isValidParent(conv.forkedFrom?.conversationId)) {
      return {
        parentConversationId: conv.forkedFrom.conversationId,
        forkFromMessageId: conv.forkedFrom.messageId || null,
      };
    }

    const msgs = Array.isArray(conv.messages) ? conv.messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const f = msgs[i]?.metadata?.forkedFrom;
      if (isValidParent(f?.conversationId)) {
        return {
          parentConversationId: f.conversationId,
          forkFromMessageId: f.messageId || null,
        };
      }
    }
    return null;
  }

  function findFamilyRootId(convId, convById) {
    let curId = convId;
    const visited = new Set();
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const conv = convById.get(curId);
      const parent = inferConversationParent(conv, convById);
      if (!parent) break;
      curId = parent.parentConversationId;
    }
    return curId;
  }

  function listConversationFamilies(conversations) {
    const list = Array.isArray(conversations) ? conversations.filter(c => c && c.id) : [];
    const convById = new Map(list.map(c => [c.id, c]));
    const hasChild = new Set();
    for (const c of list) {
      const parent = inferConversationParent(c, convById);
      if (parent) hasChild.add(parent.parentConversationId);
    }

    const groups = new Map();
    for (const c of list) {
      const hasMessages = Array.isArray(c.messages) && c.messages.length > 0;
      const hasParent = inferConversationParent(c, convById) !== null;
      if (!hasMessages && !hasParent && !hasChild.has(c.id)) continue;

      const rootId = findFamilyRootId(c.id, convById);
      let group = groups.get(rootId);
      if (!group) {
        group = [];
        groups.set(rootId, group);
      }
      group.push(c);
    }

    const families = [];
    for (const [rootId, members] of groups.entries()) {
      const rootConv = convById.get(rootId) || members[0];
      let latestTs = 0;
      let totalMsgs = 0;
      for (const m of members) {
        latestTs = Math.max(latestTs, convTimestamp(m));
        totalMsgs += Array.isArray(m.messages) ? m.messages.length : 0;
      }
      families.push({
        rootId,
        title: cleanConvTitle(rootConv),
        projectRoot: rootConv?.projectRoot || null,
        conversationIds: members.map(m => m.id),
        branchCount: members.length,
        messageCount: totalMsgs,
        updatedTs: latestTs,
      });
    }

    return families.sort((a, b) => b.updatedTs - a.updatedTs);
  }

  function makeMessageNode(conv, msg, idx, parentNode) {
    const { role, roleLabel } = roleMeta(msg);
    const fullText = String(msg?.content || '');
    const title = role === 'user' ? formatUserCardTitle(msg) : '';
    const cleaned = stripPreview(fullText, 180);
    const preview = role === 'user'
      ? (cleaned.length > title.length ? cleaned : '')
      : (cleaned || (Array.isArray(msg?.attachments) && msg.attachments.length ? `[附件] ${msg.attachments.length} 个文件` : '（空回复）'));

    return {
      id: `msg:${msg?.id || `${conv.id}:${idx}`}`,
      kind: 'message',
      role,
      roleLabel,
      title,
      preview,
      fullText,
      conversationId: conv.id,
      messageId: msg?.id || null,
      jumpMessageId: msg?.id || null,
      created: msg?.created || null,
      stepIndex: idx + 1,
      branchTitle: cleanConvTitle(conv),
      branchHeads: [],
      onActivePath: false,
      children: [],
      _parent: parentNode,
    };
  }

  function buildConversationTree(conversations, targetConvId, options = {}) {
    const viewMode = options.viewMode === 'turns' ? 'turns' : 'messages';
    const activeConvId = options.activeConvId || targetConvId;
    const collapsedSet = options.collapsedIds instanceof Set
      ? options.collapsedIds
      : new Set(Array.isArray(options.collapsedIds) ? options.collapsedIds : []);
    const replyingSet = options.replyingIds instanceof Set
      ? options.replyingIds
      : new Set(Array.isArray(options.replyingIds) ? options.replyingIds : []);
    const getLiveTurn = convId => {
      if (!options.liveTurnsByConv || !convId) return null;
      if (options.liveTurnsByConv instanceof Map) return options.liveTurnsByConv.get(convId) || null;
      return typeof options.liveTurnsByConv === 'object' ? (options.liveTurnsByConv[convId] || null) : null;
    };

    const list = Array.isArray(conversations) ? conversations.filter(c => c && c.id) : [];
    const convById = new Map(list.map(c => [c.id, c]));
    if (!targetConvId || !convById.has(targetConvId)) return null;

    const rootId = findFamilyRootId(targetConvId, convById);
    const rootConv = convById.get(rootId);
    const familyMembers = list.filter(c => findFamilyRootId(c.id, convById) === rootId);

    // Order topologically: root first, then BFS by parent -> child sorted by creation time
    const childrenByParent = new Map();
    for (const c of familyMembers) {
      if (c.id === rootId) continue;
      const p = inferConversationParent(c, convById);
      const pid = p?.parentConversationId || rootId;
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
      childrenByParent.get(pid).push(c);
    }
    for (const arr of childrenByParent.values()) {
      arr.sort((a, b) => convCreatedTs(a) - convCreatedTs(b));
    }

    const ordered = [];
    const seenConv = new Set();
    const queue = [rootConv];
    while (queue.length) {
      const cur = queue.shift();
      if (!cur || seenConv.has(cur.id)) continue;
      seenConv.add(cur.id);
      ordered.push(cur);
      const kids = childrenByParent.get(cur.id) || [];
      for (const k of kids) queue.push(k);
    }
    for (const c of familyMembers) {
      if (!seenConv.has(c.id)) ordered.push(c);
    }

    const rootNode = {
      id: `root:${rootConv.id}`,
      kind: 'root',
      role: 'root',
      roleLabel: '会话起点',
      title: cleanConvTitle(rootConv),
      preview: `${ordered.length} 个分支`,
      fullText: '',
      conversationId: rootConv.id,
      messageId: null,
      jumpMessageId: null,
      created: rootConv.created || null,
      stepIndex: 0,
      branchTitle: cleanConvTitle(rootConv),
      branchHeads: [],
      onActivePath: false,
      children: [],
      _parent: null,
    };

    const nodeByMsgId = new Map();
    const nodeByOriginId = new Map();
    const convLastNode = new Map();

    // Build root branch chain
    const rootMsgs = Array.isArray(rootConv.messages) ? rootConv.messages : [];
    let rootCursor = rootNode;
    for (let i = 0; i < rootMsgs.length; i++) {
      const m = rootMsgs[i];
      if (!m) continue;
      const node = makeMessageNode(rootConv, m, i, rootCursor);
      rootCursor.children.push(node);
      rootCursor = node;
      if (m.id) nodeByMsgId.set(m.id, node);
      const originId = m.metadata?.originMessageId || m.id;
      if (originId && !nodeByOriginId.has(originId)) nodeByOriginId.set(originId, node);
    }
    if (rootMsgs.length > 0) {
      rootCursor.branchHeads.push({
        conversationId: rootConv.id,
        title: cleanConvTitle(rootConv),
        isActive: rootConv.id === activeConvId,
      });
    } else {
      rootNode.branchHeads.push({
        conversationId: rootConv.id,
        title: cleanConvTitle(rootConv),
        isActive: rootConv.id === activeConvId,
      });
    }
    convLastNode.set(rootConv.id, rootCursor);

    // Attach child branches at their deduplicated fork point
    for (let ci = 1; ci < ordered.length; ci++) {
      const child = ordered[ci];
      const parentInfo = inferConversationParent(child, convById);
      const msgs = Array.isArray(child.messages) ? child.messages : [];

      let attachNode = null;
      const newMsgs = [];
      let inSharedPrefix = true;

      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        if (!m) continue;
        const forkedMsgId = m.metadata?.forkedFrom?.messageId || null;
        const originId = m.metadata?.originMessageId || null;
        const canonical = (forkedMsgId && (nodeByMsgId.get(forkedMsgId) || nodeByOriginId.get(forkedMsgId)))
          || (originId && (nodeByOriginId.get(originId) || nodeByMsgId.get(originId)))
          || null;
        if (inSharedPrefix && canonical) {
          attachNode = canonical;
          if (m.id) nodeByMsgId.set(m.id, canonical);
          continue;
        }
        inSharedPrefix = false;
        newMsgs.push({ msg: m, idx: i });
      }

      if (!attachNode) {
        const fId = parentInfo?.forkFromMessageId;
        attachNode = (fId && (nodeByMsgId.get(fId) || nodeByOriginId.get(fId)))
          || convLastNode.get(parentInfo?.parentConversationId)
          || rootNode;
      }

      if (newMsgs.length === 0) {
        const stubNode = {
          id: `stub:${child.id}`,
          kind: 'branch-stub',
          role: 'branch-stub',
          roleLabel: '新分支',
          title: cleanConvTitle(child),
          preview: '待继续提问，点击进入或发送首条消息',
          fullText: '',
          conversationId: child.id,
          messageId: parentInfo?.forkFromMessageId || attachNode.messageId || null,
          jumpMessageId: null,
          forkFromMessageId: parentInfo?.forkFromMessageId || attachNode.messageId || null,
          created: child.created || null,
          stepIndex: 0,
          branchTitle: cleanConvTitle(child),
          branchHeads: [{
            conversationId: child.id,
            title: cleanConvTitle(child),
            isActive: child.id === activeConvId,
          }],
          onActivePath: false,
          children: [],
          _parent: attachNode,
        };
        attachNode.children.push(stubNode);
        convLastNode.set(child.id, stubNode);
      } else {
        let cursor = attachNode;
        for (const item of newMsgs) {
          const node = makeMessageNode(child, item.msg, item.idx, cursor);
          cursor.children.push(node);
          cursor = node;
          if (item.msg.id) nodeByMsgId.set(item.msg.id, node);
          const originId = item.msg.metadata?.originMessageId || item.msg.id;
          if (originId && !nodeByOriginId.has(originId)) nodeByOriginId.set(originId, node);
        }
        cursor.branchHeads.push({
          conversationId: child.id,
          title: cleanConvTitle(child),
          isActive: child.id === activeConvId,
        });
        convLastNode.set(child.id, cursor);
      }
    }

    // Attach live streaming assistant nodes for any in-flight replies in the family
    for (const conv of ordered) {
      if (!conv) continue;
      const isReplying = Boolean(conv.isReplying || replyingSet.has(conv.id));
      if (!isReplying) continue;
      const liveState = getLiveTurn(conv.id);
      const msgs = Array.isArray(conv.messages) ? conv.messages : [];
      const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
      if (!liveState && lastMsg && lastMsg.role !== 'user') continue;
      const parentCursor = convLastNode.get(conv.id);
      if (!parentCursor) continue;

      parentCursor.branchHeads = Array.isArray(parentCursor.branchHeads)
        ? parentCursor.branchHeads.filter(bh => bh.conversationId !== conv.id)
        : [];

      const replyText = String(liveState?.replyText || '');
      const thought = String(liveState?.thought || '');
      const stageLabel = String(liveState?.stageLabel || '正在生成回复…');
      const liveNode = {
        id: `live:${conv.id}`,
        kind: 'live-reply',
        role: 'assistant',
        roleLabel: 'Orca',
        title: '',
        preview: stripPreview(replyText, 180) || stageLabel || '正在思考与生成回复…',
        fullText: replyText,
        thought,
        stageLabel,
        isStreaming: true,
        conversationId: conv.id,
        messageId: null,
        jumpMessageId: null,
        created: liveState?.startedAt ? new Date(liveState.startedAt).toISOString() : new Date().toISOString(),
        stepIndex: msgs.length + 1,
        branchTitle: cleanConvTitle(conv),
        branchHeads: [{
          conversationId: conv.id,
          title: cleanConvTitle(conv),
          isActive: conv.id === activeConvId,
        }],
        onActivePath: false,
        children: [],
        _parent: parentCursor,
      };
      parentCursor.children.push(liveNode);
      convLastNode.set(conv.id, liveNode);
    }

    // Optional turn-grouped folding: collapse 1:1 user -> assistant pairs within same conversation
    const mergedNodeMap = new Map();
    if (viewMode === 'turns') {
      let turnCounter = 0;
      const transformTurnChildren = parentNode => {
        const nextChildren = [];
        for (const child of parentNode.children) {
          if (
            child.kind === 'message' &&
            child.role === 'user' &&
            child.children.length === 1 &&
            child.children[0].kind === 'message' &&
            child.children[0].role !== 'user' &&
            child.children[0].conversationId === child.conversationId
          ) {
            const assistantChild = child.children[0];
            turnCounter += 1;
            const turnNode = {
              id: child.id,
              kind: 'turn',
              role: 'turn',
              roleLabel: `第 ${turnCounter} 轮`,
              title: child.title,
              preview: assistantChild.preview,
              fullText: `【用户】\n${child.fullText}\n\n【${assistantChild.roleLabel}】\n${assistantChild.fullText}`,
              conversationId: assistantChild.conversationId,
              messageId: assistantChild.messageId || child.messageId,
              jumpMessageId: child.messageId || assistantChild.messageId,
              created: assistantChild.created || child.created,
              stepIndex: turnCounter,
              branchTitle: assistantChild.branchTitle || child.branchTitle,
              branchHeads: [...child.branchHeads, ...assistantChild.branchHeads],
              onActivePath: false,
              children: assistantChild.children,
              _parent: parentNode,
            };
            for (const gc of turnNode.children) {
              gc._parent = turnNode;
            }
            mergedNodeMap.set(child, turnNode);
            mergedNodeMap.set(assistantChild, turnNode);
            nextChildren.push(turnNode);
            transformTurnChildren(turnNode);
          } else {
            child._parent = parentNode;
            nextChildren.push(child);
            transformTurnChildren(child);
          }
        }
        parentNode.children = nextChildren;
      };
      transformTurnChildren(rootNode);
    }

    // Mark active path from active branch leaf back to root
    const rawLeaf = convLastNode.get(activeConvId)
      || convLastNode.get(targetConvId)
      || convLastNode.get(rootConv.id)
      || rootNode;
    const activeLeaf = mergedNodeMap.get(rawLeaf) || rawLeaf;
    let pCursor = activeLeaf;
    while (pCursor) {
      pCursor.onActivePath = true;
      pCursor = pCursor._parent;
    }

    // Compute subtree descendant counts & flatten allNodes
    const allNodes = [];
    const computeCounts = node => {
      let count = 0;
      for (const ch of node.children) {
        count += 1 + computeCounts(ch);
      }
      node.totalDescendantCount = count;
      return count;
    };
    computeCounts(rootNode);

    const collectAll = node => {
      allNodes.push({
        id: node.id,
        parentId: node._parent ? node._parent.id : null,
        kind: node.kind,
        role: node.role,
        roleLabel: node.roleLabel,
        title: node.title,
        preview: node.preview,
        fullText: node.fullText,
        thought: node.thought || '',
        stageLabel: node.stageLabel || '',
        isStreaming: Boolean(node.isStreaming),
        conversationId: node.conversationId,
        messageId: node.messageId,
        jumpMessageId: node.jumpMessageId,
        forkFromMessageId: node.forkFromMessageId || null,
        created: node.created,
        stepIndex: node.stepIndex,
        branchTitle: node.branchTitle,
        branchHeads: node.branchHeads,
        onActivePath: node.onActivePath,
        totalDescendantCount: node.totalDescendantCount,
      });
      for (const ch of node.children) collectAll(ch);
    };
    collectAll(rootNode);

    // Build layout-ready clone pruned by collapsedIds
    const visibleNodes = [];
    const cloneVisible = (node, parentId) => {
      const hasKids = node.children.length > 0;
      const isCollapsed = hasKids && collapsedSet.has(node.id);
      const copy = {
        id: node.id,
        parentId,
        kind: node.kind,
        role: node.role,
        roleLabel: node.roleLabel,
        title: node.title,
        preview: node.preview,
        fullText: node.fullText,
        thought: node.thought || '',
        stageLabel: node.stageLabel || '',
        isStreaming: Boolean(node.isStreaming),
        conversationId: node.conversationId,
        messageId: node.messageId,
        jumpMessageId: node.jumpMessageId,
        forkFromMessageId: node.forkFromMessageId || null,
        created: node.created,
        stepIndex: node.stepIndex,
        branchTitle: node.branchTitle,
        branchHeads: node.branchHeads,
        onActivePath: node.onActivePath,
        hasChildren: hasKids,
        childCount: node.children.length,
        totalDescendantCount: node.totalDescendantCount,
        isCollapsed,
        hiddenCount: isCollapsed ? node.totalDescendantCount : 0,
        children: [],
      };
      visibleNodes.push(copy);
      if (!isCollapsed) {
        copy.children = node.children.map(ch => cloneVisible(ch, copy.id));
      }
      return copy;
    };
    const layoutRoot = cloneVisible(rootNode, null);

    return {
      root: layoutRoot,
      allNodes,
      visibleNodes,
      family: {
        rootId: rootConv.id,
        title: cleanConvTitle(rootConv),
        branchCount: ordered.length,
        conversationIds: ordered.map(c => c.id),
      },
      activeLeafId: activeLeaf.id,
      totalNodeCount: allNodes.length,
    };
  }

  function searchTreeNodes(visibleNodes, query) {
    const clean = String(query || '').trim().toLowerCase();
    if (!clean || !Array.isArray(visibleNodes)) return [];
    const matches = [];
    for (const node of visibleNodes) {
      const hay = [
        node.title,
        node.preview,
        node.fullText,
        node.roleLabel,
        node.branchTitle,
      ].filter(Boolean).join('\n').toLowerCase();
      if (hay.includes(clean)) matches.push(node.id);
    }
    return matches;
  }

  root.OrcaConversationTree = Object.freeze({
    inferConversationParent,
    findFamilyRootId,
    listConversationFamilies,
    buildConversationTree,
    searchTreeNodes,
  });
})(typeof globalThis !== 'undefined' ? globalThis : window);
