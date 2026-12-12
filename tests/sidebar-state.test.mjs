import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import '../ui/sidebar-model.js';
import { TaskStore } from '../runtime/task-store.mjs';

const {
  SIDEBAR_GROUPS,
  isBlankUnsentDraft,
  deriveThreadTitle,
  deriveTaskActionLabel,
  deriveTaskActionVerb,
  deriveThreadState,
  deriveLiveRunProgress,
  partitionSubtasks,
  groupAndSortThreads,
  groupThreadsByProject,
  getConversationDeleteInfo,
} = globalThis.SuperAgentSidebar;

test('deriveThreadTitle cleans slash/@ prefixes for auto titles but preserves manually renamed titles', () => {
  assert.equal(
    deriveThreadTitle({ title: '/goal 修复批量折扣', manualTitle: false }),
    '修复批量折扣',
  );
  assert.equal(
    deriveThreadTitle({ body: '@后端工程师 修复数量边界', manualTitle: false }),
    '修复数量边界',
  );
  assert.equal(
    deriveThreadTitle({ title: '/goal 保留手动原标题', manualTitle: true }),
    '/goal 保留手动原标题',
  );
  assert.equal(
    deriveThreadTitle({ title: '  @审查官 核心协议审阅 ', manualTitle: true }),
    '@审查官 核心协议审阅',
  );
});

test('deriveThreadState prioritizes pending approval even when tasks are still running', () => {
  const mixedDraft = {
    id: 'conv-mixed',
    title: '修复批量折扣',
    plan: [
      { taskId: 't1', state: 'RUNNING', roleName: '后端工程师', objective: '继续优化边界日志', latestTool: 'npm test' },
      { taskId: 't2', state: 'WAITING_APPROVAL', kind: 'merge', waitingReason: '等待合并到 main' },
    ],
    approvals: [
      { id: 'ap1', kind: 'git_merge', decision: 'pending', title: '批准合并到 main', payload: { targetBranch: 'main' } },
    ],
  };

  const state = deriveThreadState(mixedDraft);
  assert.equal(state.group, 'attention');
  assert.equal(state.badge, '待审批');
  assert.equal(state.badgeTone, 'warn');
  assert.equal(state.dot, 'waiting');
  assert.equal(state.subtitle, '等你批准合并到 main');
});

test('deriveThreadState summarizes single, parallel, direct reply, and completed conversations accurately', () => {
  const singleRunningTest = deriveThreadState({
    id: 'c1',
    title: '修复批量折扣',
    plan: [
      { taskId: 't1', state: 'RUNNING', roleName: '后端工程师', objective: '修复数量边界', latestTool: 'runWorkspaceTests' },
    ],
    approvals: [],
  });
  assert.equal(singleRunningTest.group, 'active');
  assert.equal(singleRunningTest.dot, 'running pulse');
  assert.equal(singleRunningTest.subtitle, '后端工程师正在跑测试');

  const parallel = deriveThreadState({
    id: 'c2',
    title: '修复批量折扣',
    plan: [
      { taskId: 't1', state: 'RUNNING', roleName: '后端工程师', objective: '修复数量边界' },
      { taskId: 't2', state: 'RUNNING', roleName: '测试工程师', objective: '验证折扣测试', latestTool: 'npm test' },
      { taskId: 't3', state: 'RUNNING', roleName: '前端工程师', objective: '更新界面展示' },
    ],
    approvals: [],
  });
  assert.equal(parallel.group, 'active');
  assert.equal(parallel.subtitle, '正在跑测试 · 另有 2 项进行中');

  const directReplying = deriveThreadState(
    { id: 'c3', body: '解释一下 ACP 重连逻辑', plan: [], messages: [{ role: 'user', content: 'hi' }] },
    { replyingIds: new Set(['c3']) },
  );
  assert.equal(directReplying.group, 'active');
  assert.equal(directReplying.subtitle, '正在回复');

  const completed = deriveThreadState({
    id: 'c4',
    title: '修复批量折扣',
    runStatus: 'COMPLETED',
    plan: [
      { taskId: 't1', state: 'SUCCEEDED', roleName: '后端工程师', objective: '修复数量边界' },
      { taskId: 't2', state: 'SUCCEEDED', roleName: '审查官', objective: '独立审查' },
    ],
    approvals: [{ id: 'ap1', decision: 'approved', payload: { targetBranch: 'main' } }],
  });
  assert.equal(completed.group, 'recent');
  assert.equal(completed.badge, '');
  assert.equal(completed.subtitle, '已完成 2 项任务');
});

test('partitionSubtasks prioritizes pending/running over completed tasks cleanly', () => {
  const { priority, completed } = partitionSubtasks([
    { taskId: 'done-1', state: 'SUCCEEDED', objective: '完成底座迁移' },
    { taskId: 'run-1', state: 'RUNNING', objective: '验证折扣测试' },
    { taskId: 'wait-1', state: 'WAITING_APPROVAL', objective: '批准合并到 main' },
    { taskId: 'done-2', state: 'SUCCEEDED', objective: '修复数量边界' },
  ]);

  assert.deepEqual(priority.map(t => t.taskId), ['wait-1', 'run-1']);
  assert.deepEqual(completed.map(t => t.taskId), ['done-1', 'done-2']);
  assert.equal(deriveTaskActionLabel(completed[1]), '修复数量边界');
  assert.equal(deriveTaskActionVerb(priority[1]), '正在跑测试');
});

test('groupAndSortThreads hides empty groups, deduplicates IDs, and keeps intra-group order stable', () => {
  const prevOrder = new Map([
    ['active', ['a', 'b']],
  ]);
  const drafts = [
    { id: 'a', body: 'A 对话', orderTs: 1000, plan: [], messages: [{ role: 'user', content: 'A' }] },
    { id: 'b', body: 'B 对话', orderTs: 5000, plan: [{ taskId: 'tb', state: 'RUNNING', objective: '执行测试' }] },
    { id: 'b', body: '重复 B', orderTs: 9999, plan: [] },
    {
      id: 'c',
      body: 'C 对话',
      orderTs: 2000,
      plan: [{ taskId: 'tc', state: 'WAITING_APPROVAL', waitingReason: '合并到 main' }],
      approvals: [{ id: 'apc', kind: 'git_merge', decision: 'pending', payload: { targetBranch: 'main' } }],
    },
  ];

  const grouped = groupAndSortThreads(drafts, {
    replyingIds: new Set(['a']),
    previousGroupOrder: prevOrder,
  });

  // Only attention and active should appear; 'recent' is empty and hidden
  assert.deepEqual(grouped.map(g => g.id), ['attention', 'active']);
  assert.equal(SIDEBAR_GROUPS[0].label, '需要处理');
  assert.deepEqual(grouped[0].items.map(i => i.draft.id), ['c']);
  // Preserved ['a', 'b'] despite b having higher orderTs
  assert.deepEqual(grouped[1].items.map(i => i.draft.id), ['a', 'b']);

  const allRenderedIds = grouped.flatMap(g => g.items.map(i => i.draft.id));
  assert.equal(allRenderedIds.length, new Set(allRenderedIds).size);

  // Newly entering threads append after kept items in attention/active, and prepend in recent
  const withEntering = groupAndSortThreads(
    [
      ...drafts,
      { id: 'old-recent', body: '旧完成', orderTs: 500, plan: [], messages: [{ role: 'user', content: 'old' }] },
      { id: 'just-done', body: '刚完成', orderTs: 8000, plan: [], messages: [{ role: 'user', content: 'done' }] },
      { id: 'new-attn', body: '新审批', orderTs: 9000, plan: [{ taskId: 'tna', state: 'WAITING_APPROVAL' }], approvals: [{ id: 'ana', decision: 'pending', kind: 'git_merge', payload: { targetBranch: 'main' } }] },
      { id: 'new-active', body: '新进行中', orderTs: 9000, plan: [{ taskId: 'tact', state: 'RUNNING', objective: '跑测试' }] },
    ],
    {
      replyingIds: new Set(['a']),
      previousGroupOrder: new Map([
        ['attention', ['c']],
        ['active', ['a', 'b']],
        ['recent', ['old-recent']],
      ]),
    },
  );
  assert.deepEqual(withEntering[0].items.map(i => i.draft.id), ['c', 'new-attn']);
  assert.deepEqual(withEntering[1].items.map(i => i.draft.id), ['a', 'b', 'new-active']);
  assert.deepEqual(withEntering[2].items.map(i => i.draft.id), ['just-done', 'old-recent']);
});

test('TaskStore tracks manual_title, latestTool, runStatus, and emits run.updated', () => {
  const store = new TaskStore(':memory:');
  try {
    const convId = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, convId, '原始自动标题', ['codex']);
    const [task] = store.record(
      '原始自动标题',
      [{ id: 'exec-1', agentId: 'codex', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '修复数量边界', acceptance: 'ok', dependsOn: [] }],
      reqId,
      { conversation: convId },
    );

    store.renameConversation(convId, '手动自定义标题');
    // Upserting later without overwriteTitle must preserve manual_title and renamed title
    store.upsertConversation({ id: convId, title: '新自动覆盖尝试', latestRunId: task.runId });

    store.startAttempt(task.taskId);
    store.event(task.taskId, null, 'tool.started', { toolName: 'npm test' }, { runId: task.runId });

    const updatedEvents = [];
    const unsub = store.subscribe(evt => {
      if (evt.type === 'run.updated') updatedEvents.push(evt);
    });
    store.setRunStatus(task.runId, 'WAITING_APPROVAL');
    unsub();

    assert.equal(updatedEvents.length, 1);
    assert.equal(updatedEvents[0].runId, task.runId);
    assert.equal(updatedEvents[0].payload.status, 'WAITING_APPROVAL');

    const hist = store.history();
    const rec = hist.find(h => h.id === convId);
    assert.ok(rec);
    assert.equal(rec.title, '手动自定义标题');
    assert.equal(rec.manualTitle, true);
    assert.equal(rec.runStatus, 'WAITING_APPROVAL');
    assert.equal(rec.plan[0].latestTool, 'npm test');

    store.event(task.taskId, null, 'tool.finished', { toolName: 'npm test' }, { runId: task.runId });
    assert.equal(store.get(task.taskId).latestTool, null);
  } finally {
    store.db.close();
  }
});

test('getConversationDeleteInfo reports running tasks and active replies accurately', () => {
  const withRunning = getConversationDeleteInfo({
    id: 'conv-run',
    title: '/goal 重构删除流程',
    manualTitle: false,
    runStatus: 'RUNNING',
    plan: [
      { taskId: 't1', state: 'RUNNING', roleName: '前端工程师', objective: '增加删除确认弹窗' },
      { taskId: 't2', state: 'WAITING_AGENT', roleName: '后端工程师', objective: '等待事务结束' },
      { taskId: 't3', state: 'SUCCEEDED', roleName: '测试工程师', objective: '补充单测' },
    ],
  });
  assert.equal(withRunning.title, '重构删除流程');
  assert.equal(withRunning.hasActiveWork, true);
  assert.equal(withRunning.runningTaskCount, 2);
  assert.deepEqual(withRunning.runningTaskLabels, [
    '前端工程师：增加删除确认弹窗',
    '后端工程师：等待事务结束',
  ]);

  const withReply = getConversationDeleteInfo(
    { id: 'conv-reply', title: '即时问答', manualTitle: true, plan: [] },
    { replyingIds: new Set(['conv-reply']) },
  );
  assert.equal(withReply.title, '即时问答');
  assert.equal(withReply.hasActiveWork, true);
  assert.equal(withReply.isReplying, true);
  assert.equal(withReply.runningTaskCount, 0);

  const idle = getConversationDeleteInfo({
    id: 'conv-idle',
    title: '已归档会话',
    runStatus: 'COMPLETED',
    plan: [{ taskId: 'td', state: 'SUCCEEDED', objective: '已完成项' }],
  });
  assert.equal(idle.hasActiveWork, false);
  assert.equal(idle.runningTaskCount, 0);
});

test('TaskStore.listConversationRunIds and transactional deleteConversation roll back cleanly on failure', () => {
  const store = new TaskStore(':memory:');
  try {
    const convId = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, convId, '可回滚测试会话', ['codex']);
    const tasks = store.record(
      '可回滚测试会话',
      [{ id: 't1', agentId: 'codex', kind: 'execute', mode: 'workspace-write', objective: 'run job', acceptance: 'ok', dependsOn: [] }],
      reqId,
      { conversation: convId },
    );
    const runId = tasks[0].runId;
    assert.deepEqual(store.listConversationRunIds(convId), [runId]);

    // Protect row with BEFORE DELETE trigger to test rollback atomicity
    store.db.exec(`
      CREATE TRIGGER protect_conv_delete
      BEFORE DELETE ON sa_conversations
      WHEN OLD.id = '${convId}'
      BEGIN
        SELECT RAISE(ABORT, '触发器阻断删除');
      END;
    `);
    assert.throws(() => store.deleteConversation(convId), /触发器阻断删除/);

    // Verify transaction rolled back completely (messages, tasks, runs, and conversation still intact)
    assert.equal(store.getRun(runId).tasks.length, 1);
    assert.ok(store.history().some(h => h.id === convId));

    store.db.exec('DROP TRIGGER protect_conv_delete');
    const deleted = store.deleteConversation(convId);
    assert.equal(deleted.deleted, true);
    assert.deepEqual(deleted.deletedRunIds, [runId]);
    assert.equal(store.history().some(h => h.id === convId), false);
  } finally {
    store.db.close();
  }
});

test('sidebar filters untouched blank drafts unless active, adds workflow/queue subtitles, and derives unified live progress', () => {
  const blankOther = { id: 'draft-blank-other', body: '', messages: [], plan: [] };
  const blankActive = { id: 'draft-blank-active', body: '', messages: [], plan: [] };
  const activeWfDraft = {
    id: 'conv-wf',
    title: '边界检查修复',
    orderTs: 200,
    runId: 'run-r2',
    workflowSession: {
      workId: 'work-1',
      mode: 'duo',
      leadAgentId: 'codex',
      leadAgentName: 'Codex',
      builderAgentId: 'antigravity',
      builderAgentName: 'Antigravity',
      phase: 'lead_reviewing',
      currentRoundNo: 2,
      priorFailedCount: 2,
      ownerRole: 'lead',
      ownerLabel: 'Codex',
      nextStep: 'Codex 正在第 2 轮检查（优先复检 2 个失败用例）',
      paused: false,
    },
    queue: { items: [{ id: 'q1', content: '补日志' }, { id: 'q2', content: '补单测' }], paused: false },
    plan: [{ taskId: 'tv2', runId: 'run-r2', kind: 'review', state: 'RUNNING', agent: 'codex', roleName: 'Codex', latestTool: 'npm test' }],
  };

  assert.equal(isBlankUnsentDraft(blankOther), true);
  assert.equal(isBlankUnsentDraft(activeWfDraft), false);

  const grouped = groupAndSortThreads([blankOther, blankActive, activeWfDraft], { activeId: blankActive.id });
  const allGroupedIds = grouped.flatMap(g => g.items.map(it => it.draft.id));
  assert.ok(!allGroupedIds.includes('draft-blank-other'), 'Untouched background blank draft must be hidden');
  assert.ok(allGroupedIds.includes('draft-blank-active'), 'Active blank draft remains visible while selected');
  assert.ok(allGroupedIds.includes('conv-wf'));

  const wfState = deriveThreadState(activeWfDraft);
  assert.equal(wfState.group, 'active');
  assert.equal(wfState.subtitle, '主导者 (Codex) 检查中 · 2 条排队');

  const wfCodingState = deriveThreadState({
    id: 'conv-coding',
    workflowSession: {
      workId: 'w2',
      mode: 'duo',
      leadAgentId: 'codex',
      leadAgentName: 'Codex',
      builderAgentId: 'antigravity',
      builderAgentName: 'Antigravity',
      phase: 'building',
      currentRoundNo: 1,
      paused: false,
    },
    queue: { items: [{ id: 'q1', content: 'x' }, { id: 'q2', content: 'y' }], paused: false },
    plan: [{ taskId: 'te1', state: 'RUNNING', roleName: 'Antigravity' }],
  });
  assert.equal(wfCodingState.subtitle, '施工方 (Antigravity) 施工中 · 2 条排队');

  const mergeApprovalState = deriveThreadState({
    id: 'conv-merge',
    approvals: [{ id: 'ap1', kind: 'git_merge', decision: 'pending' }],
    workflowSession: {
      workId: 'w3',
      mode: 'duo',
      leadAgentId: 'codex',
      leadAgentName: 'Codex',
      builderAgentId: 'antigravity',
      builderAgentName: 'Antigravity',
      phase: 'waiting_user_confirmation',
      currentRoundNo: 2,
      paused: false,
    },
    plan: [{ taskId: 'tm1', state: 'WAITING_APPROVAL' }],
  });
  assert.equal(mergeApprovalState.group, 'attention');
  assert.equal(mergeApprovalState.subtitle, '等你批准合并到 main');

  const singleTaskProgress = deriveLiveRunProgress(
    { id: 'c-single', runId: 'r-single', plan: [{ taskId: 't1', state: 'RUNNING', roleName: '后端工程师', latestTool: 'bash: pytest' }] },
    null,
    { replying: true },
  );
  assert.ok(!singleTaskProgress.headline.includes('1 个任务 · 1 个运行中'));
  assert.match(singleTaskProgress.headline, /后端工程师/);
  assert.equal(singleTaskProgress.stopLabel, '停止后端工程师');

  const multiTasks = [
    { taskId: 't1', state: 'SUCCEEDED', roleName: '后端' },
    { taskId: 't2', state: 'RUNNING', roleName: '前端', latestTool: 'edit ui.js' },
    { taskId: 't3', state: 'WAITING_APPROVAL', roleName: '合并' },
  ];
  const multiTaskProgress = deriveLiveRunProgress(
    { id: 'c-multi', runId: 'r-multi', plan: multiTasks },
    { runId: 'r-multi', approvals: [{ id: 'ap-m', kind: 'git_merge', decision: 'pending', targetBranch: 'main' }], tasks: multiTasks },
    { replying: true },
  );
  assert.ok(multiTaskProgress.headline.includes('3 个任务'), 'Multi-task progress preserves task count context');
  assert.equal(multiTaskProgress.cta?.kind, 'approve_merge');
  assert.equal(multiTaskProgress.cta?.label, '审批合并');

  const wfVerifyProgress = deriveLiveRunProgress(activeWfDraft, { runId: 'run-r2', workId: 'work-1', workflowSession: activeWfDraft.workflowSession, tasks: activeWfDraft.plan }, { replying: true });
  assert.match(wfVerifyProgress.headline, /主导者 · Codex 正在复检 2 个失败项.*第 2 轮/);
  assert.equal(wfVerifyProgress.stopLabel, '停止协作');
});

test('groupThreadsByProject organizes threads under projects, preserves order, and filters cleanly', () => {
  const projA = '/tmp/work/orca-workbench';
  const projB = '/tmp/work/demo-api';
  const projEmpty = '/tmp/work/empty-notes';

  const drafts = [
    { id: 'c1', title: '修复样式', projectRoot: projA, orderTs: 100, messages: [{ role: 'user', content: 'hi' }] },
    {
      id: 'c2',
      title: '合并主分支',
      projectRoot: projA,
      orderTs: 50,
      plan: [{ taskId: 't1', state: 'WAITING_APPROVAL' }],
      approvals: [{ id: 'ap1', kind: 'git_merge', decision: 'pending', payload: { targetBranch: 'main' } }],
    },
    { id: 'c3', title: '开发接口', projectRoot: projB, orderTs: 300, messages: [{ role: 'user', content: 'api' }] },
    { id: 'c-legacy', title: '无绑定旧对话', orderTs: 200, messages: [{ role: 'user', content: 'legacy' }] },
    { id: 'c-blank-inactive', body: '', messages: [], projectRoot: projB, orderTs: 500 },
    { id: 'c-blank-active', body: '', messages: [], projectRoot: projB, orderTs: 600 },
  ];

  const folders = groupThreadsByProject(drafts, {
    projects: [projA, projB, projEmpty],
    activeProjectRoot: projA,
    activeId: 'c-blank-active',
  });

  assert.deepEqual(folders.map(f => f.projectRoot), [projA, projB, projEmpty]);
  assert.equal(folders[0].name, 'orca-workbench');
  assert.equal(folders[0].isActiveProject, true);
  assert.equal(folders[0].dot, 'waiting');
  // c2 (attention) sorts ahead of c-legacy (200) and c1 (100) inside projA
  assert.deepEqual(folders[0].items.map(i => i.draft.id), ['c2', 'c-legacy', 'c1']);
  // blank inactive hidden, blank active kept
  assert.deepEqual(folders[1].items.map(i => i.draft.id), ['c-blank-active', 'c3']);
  assert.equal(folders[2].totalCount, 0);

  // Query matching project folder name shows all threads inside that folder
  const filteredByFolder = groupThreadsByProject(drafts, {
    projects: [projA, projB, projEmpty],
    activeProjectRoot: projA,
    query: 'demo-api',
    activeId: 'c-blank-active',
  });
  assert.deepEqual(filteredByFolder.map(f => f.projectRoot), [projB]);
  assert.equal(filteredByFolder[0].items.length, 2);

  // Query matching thread title narrows to matching folder + matching thread
  const filteredByThread = groupThreadsByProject(drafts, {
    projects: [projA, projB, projEmpty],
    activeProjectRoot: projA,
    query: '合并主分支',
    activeId: 'c-blank-active',
  });
  assert.equal(filteredByThread.length, 1);
  assert.deepEqual(filteredByThread[0].items.map(i => i.draft.id), ['c2']);

  // Custom display names from projectMeta take precedence and remain searchable
  const aliased = groupThreadsByProject(drafts, {
    projects: [projA, projB],
    projectMeta: { [projA]: { name: '核心工作台' } },
    activeProjectRoot: projA,
    query: '核心工作台',
    activeId: 'c-blank-active',
  });
  assert.equal(aliased.length, 1);
  assert.equal(aliased[0].name, '核心工作台');
  assert.equal(aliased[0].folderName, 'orca-workbench');
});

test('deriveLiveRunProgress and deriveThreadState distinguish running supervisor, partial cancellation, cancelled, and completed states', () => {
  // 1. Supervisor workflow running while zero sub-tasks are running yet
  const supDraft = {
    id: 'conv-sup',
    runId: 'run-sup',
    runStatus: 'ACTIVE',
    execution: {
      isBusy: true,
      workflowRunning: true,
      activeRunId: 'run-sup',
    },
    plan: [
      { taskId: 't1', state: 'SUCCEEDED', roleName: '后端工程师' },
      { taskId: 't2', state: 'READY', roleName: '前端工程师' },
    ],
  };
  const supThreadState = deriveThreadState(supDraft);
  assert.equal(supThreadState.group, 'active');
  assert.equal(supThreadState.dot, 'running pulse');
  assert.equal(supThreadState.subtitle, 'Orca 正在监督调度');

  const supProgress = deriveLiveRunProgress(
    supDraft,
    { runId: 'run-sup', status: 'ACTIVE', workflowRunning: true, tasks: supDraft.plan },
    { replying: false },
  );
  assert.equal(supProgress.dotCls, 'roster-dot running pulse');
  assert.equal(supProgress.pillText, '监督调度中');
  assert.equal(supProgress.pillTone, 'info');
  assert.equal(supProgress.canStop, true);
  assert.equal(supProgress.stopLabel, '停止运行');
  assert.match(supProgress.headline, /Orca 正在监督调度.*1\/2/);

  // 2. Partial completion with downstream cancelled (t1 SUCCEEDED, t2 CANCELLED, runStatus ACTIVE)
  const partialDraft = {
    id: 'conv-partial',
    runId: 'run-partial',
    runStatus: 'ACTIVE',
    execution: { isBusy: false, workflowRunning: false, activeRunId: null },
    plan: [
      { taskId: 't1', state: 'SUCCEEDED', roleName: '后端工程师' },
      { taskId: 't2', state: 'CANCELLED', roleName: '前端工程师' },
    ],
  };
  const partialThreadState = deriveThreadState(partialDraft);
  assert.equal(partialThreadState.group, 'recent');
  assert.equal(partialThreadState.subtitle, '已完成 1/2 · 1 项已取消');

  const partialProgress = deriveLiveRunProgress(
    partialDraft,
    { runId: 'run-partial', status: 'ACTIVE', workflowRunning: false, tasks: partialDraft.plan },
    { replying: false },
  );
  assert.equal(partialProgress.pillText, '部分完成');
  assert.equal(partialProgress.pillTone, 'warn');
  assert.equal(partialProgress.dotCls, 'roster-dot waiting');
  assert.equal(partialProgress.canStop, false);
  assert.equal(partialProgress.headline, '已完成 1/2 · 1 个已取消');

  // 3. Explicit runStatus COMPLETED (even if one non-essential task was cancelled) & all-cancelled
  const completedSettled = deriveLiveRunProgress(
    partialDraft,
    { runId: 'run-partial', status: 'COMPLETED', workflowRunning: false, tasks: partialDraft.plan },
    { replying: false },
  );
  assert.equal(completedSettled.pillText, '已完成');
  assert.equal(completedSettled.pillTone, 'success');
  assert.equal(completedSettled.dotCls, 'roster-dot succeeded');
  assert.equal(completedSettled.headline, '运行已结束 · 已完成 1/2');

  const allCancelled = deriveLiveRunProgress(
    {
      id: 'conv-cancel',
      runId: 'run-cancel',
      runStatus: 'CANCELLED',
      plan: [
        { taskId: 't1', state: 'CANCELLED' },
        { taskId: 't2', state: 'CANCELLED' },
      ],
    },
    {
      runId: 'run-cancel',
      status: 'CANCELLED',
      tasks: [
        { taskId: 't1', state: 'CANCELLED' },
        { taskId: 't2', state: 'CANCELLED' },
      ],
    },
  );
  assert.equal(allCancelled.pillText, '已取消');
  assert.equal(allCancelled.pillTone, 'warn');
  assert.equal(allCancelled.canStop, false);
  assert.equal(allCancelled.headline, '已停止 · 共 2 个任务');

  // 4. Stale workflowRunning flag must NOT mask explicit CANCELLED runStatus
  const cancelledWithStaleWorkflow = deriveLiveRunProgress(
    {
      ...partialDraft,
      runStatus: 'CANCELLED',
      execution: { isBusy: true, workflowRunning: true, activeRunId: 'run-partial' },
    },
    { runId: 'run-partial', status: 'CANCELLED', workflowRunning: true, tasks: partialDraft.plan },
    { replying: false, workflowStarting: true },
  );
  assert.equal(cancelledWithStaleWorkflow.pillText, '部分完成');
  assert.equal(cancelledWithStaleWorkflow.canStop, false);
});
