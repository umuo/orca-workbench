import test from 'node:test';
import assert from 'node:assert/strict';
import '../ui/workspace-nav.js';

const {
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_NARROW_DEFAULT_WIDTH,
  SIDEBAR_HARD_MAX_WIDTH,
  computeSidebarBounds,
  clampSidebarWidth,
  parseSavedSidebarWidth,
  stripMarkdownForPreview,
  formatUserTitle,
  buildChatAnchors,
  computeInViewAnchorIndices,
  computeTickWidth,
} = globalThis.OrcaWorkspaceNav;

test('sidebar bounds & clamping enforce min 200px and dynamic max with/without inspector', () => {
  assert.deepEqual(
    computeSidebarBounds({ windowWidth: 1440, inspectorOpen: false }),
    { min: SIDEBAR_MIN_WIDTH, max: SIDEBAR_HARD_MAX_WIDTH },
  );
  // With inspector open (380px) and min main (420px): 1200 - 380 - 420 = 400
  assert.deepEqual(
    computeSidebarBounds({ windowWidth: 1200, inspectorOpen: true }),
    { min: SIDEBAR_MIN_WIDTH, max: 400 },
  );
  // Narrow window <= 1080 ignores inline inspector because inspector becomes fixed overlay
  assert.deepEqual(
    computeSidebarBounds({ windowWidth: 960, inspectorOpen: true }),
    { min: SIDEBAR_MIN_WIDTH, max: 432 }, // floor(960 * 0.45) = 432 < 960 - 420 = 540
  );
  // Very narrow window still honors min width 200px
  assert.deepEqual(
    computeSidebarBounds({ windowWidth: 500, inspectorOpen: false }),
    { min: SIDEBAR_MIN_WIDTH, max: SIDEBAR_MIN_WIDTH },
  );

  assert.equal(clampSidebarWidth(80, { windowWidth: 1440, inspectorOpen: false }), SIDEBAR_MIN_WIDTH);
  assert.equal(clampSidebarWidth(700, { windowWidth: 1440, inspectorOpen: false }), SIDEBAR_HARD_MAX_WIDTH);
  assert.equal(clampSidebarWidth(460, { windowWidth: 1200, inspectorOpen: true }), 400);
  assert.equal(clampSidebarWidth(null, { windowWidth: 1320, inspectorOpen: false }), SIDEBAR_DEFAULT_WIDTH);
  assert.equal(clampSidebarWidth(undefined, { windowWidth: 1000, inspectorOpen: false }), SIDEBAR_NARROW_DEFAULT_WIDTH);
  assert.equal(clampSidebarWidth('312.6', { windowWidth: 1320, inspectorOpen: false }), 313);

  assert.equal(parseSavedSidebarWidth(null), null);
  assert.equal(parseSavedSidebarWidth(''), null);
  assert.equal(parseSavedSidebarWidth('abc'), null);
  assert.equal(parseSavedSidebarWidth('150'), null);
  assert.equal(parseSavedSidebarWidth('999'), null);
  assert.equal(parseSavedSidebarWidth('280.4'), 280);
});

test('stripMarkdownForPreview cleans markdown syntax while preserving snake_case identifiers', () => {
  const md = [
    '## 实现 `role_id` 校验',
    '',
    '> 注意 **不要** 破坏 ~~旧逻辑~~ 和 *斜体*。',
    '- 查看 [角色文件](file:///tmp/roles.mjs) 与 ![示意图](https://x/img.png)',
    '',
    '| 列1 | 列2 |',
    '| --- | --- |',
    '| `user_name` | OK |',
    '',
    '```js',
    'const role_id = "qa";',
    'return role_id;',
    '```',
  ].join('\n');

  const out = stripMarkdownForPreview(md, 220);
  assert.ok(out.includes('role_id'), `must keep snake_case: ${out}`);
  assert.ok(out.includes('user_name'), `must keep snake_case in table: ${out}`);
  assert.ok(out.includes('角色文件'));
  assert.ok(out.includes('示意图'));
  assert.ok(out.includes('const role_id = "qa";'));
  assert.ok(!out.includes('##'));
  assert.ok(!out.includes('**'));
  assert.ok(!out.includes('~~'));
  assert.ok(!out.includes('```'));
  assert.ok(!out.includes('file:///'));
  assert.equal(stripMarkdownForPreview('![alt](x)', 50), 'alt');
  assert.equal(stripMarkdownForPreview('![](x)', 50), '[图片]');
  assert.equal(stripMarkdownForPreview(null), '');
});

test('formatUserTitle and buildChatAnchors group user + assistant turns and live tail', () => {
  assert.equal(formatUserTitle({ content: '  第一行\n  第二行  ' }), '第一行 第二行');
  assert.equal(formatUserTitle({ content: '', attachments: [{ name: 'spec.md' }] }), '[附件] spec.md');
  assert.equal(formatUserTitle({ content: '', attachments: [{ name: 'a' }, { name: 'b' }] }), '[附件] 2 个文件');
  assert.equal(formatUserTitle({ content: '' }), '（空消息）');

  const msgs = [
    { id: 'm0', role: 'assistant', content: '欢迎使用', metadata: { duoRole: 'lead' } },
    { id: 'm1', role: 'user', content: '改造职位配置' },
    { id: 'm2', role: 'assistant', content: '先分析 `roles.mjs`' },
    { id: 'm3', role: 'assistant', content: '已完成 **P1 改造**' },
    { id: 'm4', role: 'user', content: 'continue' },
  ];
  const anchors = buildChatAnchors(msgs, (m, i) => `id:${m.id || i}`, {
    replyText: '### P2 进度\n已支持按职位覆盖模型',
    stageLabel: '正在生成…',
  });

  assert.equal(anchors.length, 3);
  assert.deepEqual(anchors[0], {
    index: 0,
    renderKey: 'id:m0',
    endRenderKey: 'id:m0',
    messageId: 'm0',
    title: '主导者',
    preview: '欢迎使用',
    hasLiveTail: false,
  });
  assert.deepEqual(anchors[1], {
    index: 1,
    renderKey: 'id:m1',
    endRenderKey: 'id:m3',
    messageId: 'm1',
    title: '改造职位配置',
    preview: '已完成 P1 改造',
    hasLiveTail: false,
  });
  assert.deepEqual(anchors[2], {
    index: 2,
    renderKey: 'id:m4',
    endRenderKey: 'id:m4',
    messageId: 'm4',
    title: 'continue',
    preview: 'P2 进度 已支持按职位覆盖模型',
    hasLiveTail: true,
  });

  // Fallback to stageLabel when replyText is empty during streaming
  const stageOnly = buildChatAnchors(
    [{ id: 'u1', role: 'user', content: '你好' }],
    m => `id:${m.id}`,
    { replyText: '', stageLabel: '正在思考…' },
  );
  assert.equal(stageOnly[0].preview, '正在思考…');
  assert.equal(stageOnly[0].hasLiveTail, true);
});

test('computeInViewAnchorIndices and computeTickWidth handle viewport ranges and fisheye hover', () => {
  const ranges = [
    { start: 0, end: 200 },
    { start: 220, end: 520 },
    { start: 540, end: 900 },
  ];
  assert.deepEqual(computeInViewAnchorIndices([], 0, 400), []);
  assert.deepEqual(computeInViewAnchorIndices(ranges, 100, 400), [0, 1]);
  assert.deepEqual(computeInViewAnchorIndices(ranges, 950, 1300), [2]);
  assert.deepEqual(computeInViewAnchorIndices(ranges, -200, -10), [0]);
  // Gap between turns 0 and 1 (201..219) falls back to closest midpoint
  assert.deepEqual(computeInViewAnchorIndices(ranges, 202, 218), [0]);

  const inView = new Set([1]);
  assert.equal(computeTickWidth(1, -1, inView), 15);
  assert.equal(computeTickWidth(0, -1, inView), 10);

  // Hovering index 2 produces fisheye wave 24 / 18 / 14 and keeps in-view at 13
  assert.equal(computeTickWidth(2, 2, inView), 24);
  assert.equal(computeTickWidth(1, 2, inView), 18);
  assert.equal(computeTickWidth(3, 2, inView), 18);
  assert.equal(computeTickWidth(0, 2, inView), 14);
  assert.equal(computeTickWidth(4, 2, inView), 14);
  assert.equal(computeTickWidth(1, 5, inView), 13);
  assert.equal(computeTickWidth(0, 5, inView), 10);
});
