import test from 'node:test';
import assert from 'node:assert/strict';
import '../ui/workspace-nav.js';
import '../ui/conversation-tree.js';

const {
  inferConversationParent,
  findFamilyRootId,
  listConversationFamilies,
  buildConversationTree,
  searchTreeNodes,
} = globalThis.OrcaConversationTree;

function makeFixtureConversations() {
  const root = {
    id: 'conv-root',
    title: '架构设计主线',
    projectRoot: '/tmp/proj',
    created: '2026-12-01T10:00:00Z',
    updated: '2026-12-01T10:05:00Z',
    messages: [
      { id: 'm1', role: 'user', content: '我们要怎么拆分权限模块？', created: '2026-12-01T10:00:00Z' },
      { id: 'm2', role: 'assistant', content: '建议拆成 **Policy** 和 **Bridge** 两层。', created: '2026-12-01T10:01:00Z' },
      { id: 'm3', role: 'user', content: '如果加上会话记忆呢？', created: '2026-12-01T10:02:00Z' },
      { id: 'm4', role: 'assistant', content: '可以引入 SessionPermissionGrants 内存表。', created: '2026-12-01T10:03:00Z' },
    ],
  };

  // Sibling branch A forked from m2 with 2 new messages
  const branchA = {
    id: 'conv-a',
    title: '分支A：RBAC 方案',
    projectRoot: '/tmp/proj',
    parentConversationId: 'conv-root',
    forkFromMessageId: 'm2',
    created: '2026-12-01T10:04:00Z',
    updated: '2026-12-01T10:07:00Z',
    messages: [
      { id: 'a-m1', role: 'user', content: '我们要怎么拆分权限模块？', metadata: { forkedFrom: { conversationId: 'conv-root', messageId: 'm1' }, originMessageId: 'm1' } },
      { id: 'a-m2', role: 'assistant', content: '建议拆成 Policy 和 Bridge 两层。', metadata: { forkedFrom: { conversationId: 'conv-root', messageId: 'm2' }, originMessageId: 'm2' } },
      { id: 'a-m3', role: 'user', content: '改用基于角色的 RBAC 模型试试', created: '2026-12-01T10:05:00Z' },
      { id: 'a-m4', role: 'assistant', content: 'RBAC 适合固定团队权限控制。', created: '2026-12-01T10:06:00Z' },
    ],
  };

  // Grandchild branch B forked from a-m4 (no new messages yet -> stub node!)
  const branchB = {
    id: 'conv-b',
    title: '分支B：ABAC 对比',
    projectRoot: '/tmp/proj',
    parentConversationId: 'conv-a',
    forkFromMessageId: 'a-m4',
    created: '2026-12-01T10:08:00Z',
    updated: '2026-12-01T10:08:00Z',
    messages: [
      { id: 'b-m1', role: 'user', content: '我们要怎么拆分权限模块？', metadata: { forkedFrom: { conversationId: 'conv-a', messageId: 'a-m1' }, originMessageId: 'm1' } },
      { id: 'b-m2', role: 'assistant', content: '建议拆成 Policy 和 Bridge 两层。', metadata: { forkedFrom: { conversationId: 'conv-a', messageId: 'a-m2' }, originMessageId: 'm2' } },
      { id: 'b-m3', role: 'user', content: '改用基于角色的 RBAC 模型试试', metadata: { forkedFrom: { conversationId: 'conv-a', messageId: 'a-m3' }, originMessageId: 'a-m3' } },
      { id: 'b-m4', role: 'assistant', content: 'RBAC 适合固定团队权限控制。', metadata: { forkedFrom: { conversationId: 'conv-a', messageId: 'a-m4' }, originMessageId: 'a-m4' } },
    ],
  };

  // Independent conversation
  const other = {
    id: 'conv-other',
    title: '独立会话',
    projectRoot: '/tmp/proj',
    created: '2026-12-01T11:00:00Z',
    updated: '2026-12-01T11:05:00Z',
    messages: [
      { id: 'o1', role: 'user', content: '检查打包脚本' },
      { id: 'o2', role: 'assistant', content: '已检查 package.json。' },
    ],
  };

  return [root, branchA, branchB, other];
}

test('inferConversationParent & findFamilyRootId support legacy metadata fallback and guard cycles', () => {
  const legacyChild = {
    id: 'c2',
    messages: [
      { id: 'x1', role: 'user', content: 'hi', metadata: { forkedFrom: { conversationId: 'c1', messageId: 'm1' } } },
    ],
  };
  const convById = new Map([
    ['c1', { id: 'c1', messages: [{ id: 'm1', role: 'user', content: 'hi' }] }],
    ['c2', legacyChild],
  ]);
  assert.deepEqual(inferConversationParent(legacyChild, convById), {
    parentConversationId: 'c1',
    forkFromMessageId: 'm1',
  });
  assert.equal(findFamilyRootId('c2', convById), 'c1');

  // Cycle guard
  const cyclicMap = new Map([
    ['a', { id: 'a', parentConversationId: 'b', messages: [] }],
    ['b', { id: 'b', parentConversationId: 'a', messages: [] }],
  ]);
  assert.doesNotThrow(() => findFamilyRootId('a', cyclicMap));
});

test('listConversationFamilies groups branch families and skips isolated blank drafts', () => {
  const convs = [
    ...makeFixtureConversations(),
    { id: 'blank-draft', title: '新对话', messages: [] },
  ];
  const families = listConversationFamilies(convs);
  assert.equal(families.length, 2);
  assert.equal(families[0].rootId, 'conv-other');
  assert.equal(families[0].branchCount, 1);
  assert.equal(families[1].rootId, 'conv-root');
  assert.equal(families[1].branchCount, 3);
});

test('buildConversationTree deduplicates prefixes across multi-hop forks and creates stub for empty fork', () => {
  const convs = makeFixtureConversations();
  const tree = buildConversationTree(convs, 'conv-b', { viewMode: 'messages', activeConvId: 'conv-b' });
  assert.ok(tree);
  assert.equal(tree.family.rootId, 'conv-root');
  assert.equal(tree.family.branchCount, 3);

  // Total nodes: 1 root + 4 root msgs + 2 new msgs in branchA + 1 stub in branchB = 8 (no duplicated prefix!)
  assert.equal(tree.totalNodeCount, 8);

  const byId = new Map(tree.allNodes.map(n => [n.id, n]));
  // m2 must branch into m3 (main) and a-m3 (branchA)
  const m2Node = tree.root.children[0].children[0];
  assert.equal(m2Node.messageId, 'm2');
  assert.equal(m2Node.children.length, 2);
  assert.deepEqual(m2Node.children.map(c => c.messageId), ['m3', 'a-m3']);

  // a-m4 must have stub:conv-b attached
  const am4Node = byId.get('msg:a-m4');
  assert.ok(am4Node);
  const stub = tree.allNodes.find(n => n.id === 'stub:conv-b');
  assert.ok(stub);
  assert.equal(stub.parentId, 'msg:a-m4');
  assert.equal(stub.kind, 'branch-stub');

  // Active path runs root -> m1 -> m2 -> a-m3 -> a-m4 -> stub:conv-b, while m3/m4 are off active path
  assert.equal(byId.get('root:conv-root').onActivePath, true);
  assert.equal(byId.get('msg:m2').onActivePath, true);
  assert.equal(byId.get('msg:a-m4').onActivePath, true);
  assert.equal(stub.onActivePath, true);
  assert.equal(byId.get('msg:m3').onActivePath, false);
  assert.equal(byId.get('msg:m4').onActivePath, false);
});

test('buildConversationTree supports turns mode, fork-from-user preservation, subtree collapse, and search', () => {
  const convs = makeFixtureConversations();
  // Add a fork directly from a user message (m3) -> m3 must NOT collapse with m4 in turns mode
  convs.push({
    id: 'conv-user-fork',
    title: '用户节点分叉',
    parentConversationId: 'conv-root',
    forkFromMessageId: 'm3',
    created: '2026-12-01T10:09:00Z',
    messages: [
      { id: 'uf-m1', role: 'user', content: 'x1', metadata: { forkedFrom: { conversationId: 'conv-root', messageId: 'm1' }, originMessageId: 'm1' } },
      { id: 'uf-m2', role: 'assistant', content: 'x2', metadata: { forkedFrom: { conversationId: 'conv-root', messageId: 'm2' }, originMessageId: 'm2' } },
      { id: 'uf-m3', role: 'user', content: 'x3', metadata: { forkedFrom: { conversationId: 'conv-root', messageId: 'm3' }, originMessageId: 'm3' } },
      { id: 'uf-m4', role: 'assistant', content: '改用另一种内存表实现。', created: '2026-12-01T10:10:00Z' },
    ],
  });

  const turnsTree = buildConversationTree(convs, 'conv-root', { viewMode: 'turns', activeConvId: 'conv-root' });
  const turnIds = turnsTree.allNodes.map(n => `${n.kind}:${n.id}`);
  // m1+m2 pair has 1 child chain? Wait: m2 has 2 children (m3 and a-m3), and m1 has 1 child (m2),
  // so m1+m2 merges into a single turn node whose children are m3 and a-m3!
  assert.ok(turnIds.includes('turn:msg:m1'));
  // m3 has 2 children (m4 and uf-m4), so m3 stays an unmerged message node!
  assert.ok(turnIds.includes('message:msg:m3'));
  assert.ok(turnIds.includes('message:msg:m4'));
  // a-m3 + a-m4 merges into turn:msg:a-m3
  assert.ok(turnIds.includes('turn:msg:a-m3'));

  // Subtree collapse hides descendants and sets hiddenCount accurately
  const collapsed = buildConversationTree(convs, 'conv-root', {
    viewMode: 'messages',
    collapsedIds: new Set(['msg:m2']),
  });
  const m2Vis = collapsed.visibleNodes.find(n => n.id === 'msg:m2');
  assert.equal(m2Vis.isCollapsed, true);
  assert.equal(m2Vis.hiddenCount, m2Vis.totalDescendantCount);
  assert.ok(m2Vis.hiddenCount >= 6);
  assert.equal(collapsed.visibleNodes.some(n => n.id === 'msg:a-m3'), false);

  // Search finds matching nodes across title/preview/fullText
  const fullTree = buildConversationTree(convs, 'conv-root', { viewMode: 'messages' });
  const hits = searchTreeNodes(fullTree.visibleNodes, 'RBAC');
  assert.ok(hits.includes('msg:a-m3'));
  assert.ok(hits.includes('msg:a-m4'));
  assert.equal(searchTreeNodes(fullTree.visibleNodes, '').length, 0);
});

test('buildConversationTree handles rolled-back fork point gracefully via ancestor/parent fallback', () => {
  const convs = [
    {
      id: 'parent',
      title: '父会话',
      messages: [
        { id: 'p1', role: 'user', content: '问题1' },
        // p2 was rolled back!
      ],
    },
    {
      id: 'child',
      title: '子会话',
      parentConversationId: 'parent',
      forkFromMessageId: 'p2',
      messages: [
        { id: 'c1', role: 'user', content: '问题1', metadata: { forkedFrom: { conversationId: 'parent', messageId: 'p1' }, originMessageId: 'p1' } },
        { id: 'c2', role: 'assistant', content: '回复1', metadata: { forkedFrom: { conversationId: 'parent', messageId: 'p2' }, originMessageId: 'p2' } },
        { id: 'c3', role: 'user', content: '子会话新问题' },
      ],
    },
  ];

  const tree = buildConversationTree(convs, 'child', { viewMode: 'messages' });
  assert.ok(tree);
  // c1 deduplicated against p1; c2 (since p2 was rolled back) becomes part of child's chain under p1!
  const p1Node = tree.root.children[0];
  assert.equal(p1Node.messageId, 'p1');
  assert.equal(p1Node.children[0].messageId, 'c2');
  assert.equal(p1Node.children[0].children[0].messageId, 'c3');
});

test('buildConversationTree attaches live-reply streaming node, transfers activeLeaf/branchHeads, and avoids duplicates', () => {
  const convs = makeFixtureConversations();
  // Simulate optimistic user follow-up sent on branchA while assistant is streaming
  convs[1].messages.push({ id: 'opt-a5', role: 'user', content: '补充测试要点？', created: '2026-12-01T10:11:00Z' });
  const liveMap = new Map([
    ['conv-a', { stageLabel: '正在生成回复…', replyText: '可以先补 **RBAC 权限矩阵** 测试。', thought: '分析分支A上下文', startedAt: Date.now() }],
  ]);

  const msgTree = buildConversationTree(convs, 'conv-a', {
    viewMode: 'messages',
    activeConvId: 'conv-a',
    replyingIds: new Set(['conv-a']),
    liveTurnsByConv: liveMap,
  });

  const liveNode = msgTree.allNodes.find(n => n.id === 'live:conv-a');
  assert.ok(liveNode);
  assert.equal(liveNode.kind, 'live-reply');
  assert.equal(liveNode.isStreaming, true);
  assert.equal(liveNode.parentId, 'msg:opt-a5');
  assert.equal(liveNode.stageLabel, '正在生成回复…');
  assert.equal(liveNode.thought, '分析分支A上下文');
  assert.ok(liveNode.preview.includes('RBAC 权限矩阵'));
  assert.equal(msgTree.activeLeafId, 'live:conv-a');
  assert.equal(liveNode.onActivePath, true);

  // Parent opt-a5 transferred conv-a branchHead to liveNode
  const optParent = msgTree.allNodes.find(n => n.id === 'msg:opt-a5');
  assert.equal(optParent.branchHeads.some(h => h.conversationId === 'conv-a'), false);
  assert.equal(liveNode.branchHeads.some(h => h.conversationId === 'conv-a' && h.isActive), true);

  // Turns mode preserves [opt-a5 (message)] -> [live:conv-a (live-reply)] without folding yet
  const turnsTree = buildConversationTree(convs, 'conv-a', {
    viewMode: 'turns',
    activeConvId: 'conv-a',
    replyingIds: new Set(['conv-a']),
    liveTurnsByConv: liveMap,
  });
  const liveInTurns = turnsTree.allNodes.find(n => n.id === 'live:conv-a');
  assert.ok(liveInTurns);
  assert.equal(liveInTurns.parentId, 'msg:opt-a5');

  // Once finalized (assistant message persisted, no liveMap entry even if isReplying hasn't flushed), no duplicate live node
  convs[1].messages.push({ id: 'a5-reply', role: 'assistant', content: '已完成回复。' });
  const settledTree = buildConversationTree(convs, 'conv-a', {
    viewMode: 'messages',
    activeConvId: 'conv-a',
    replyingIds: new Set(['conv-a']),
  });
  assert.equal(settledTree.allNodes.some(n => n.kind === 'live-reply'), false);
});
