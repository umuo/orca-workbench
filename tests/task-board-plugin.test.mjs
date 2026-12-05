import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TaskStore } from '../runtime/task-store.mjs';
import { PluginRegistry } from '../runtime/plugins/registry.mjs';
import {
  BOARD_COLUMNS,
  classifyTaskCard,
  classifyWorkCard,
  buildBoardViewModel,
  applyLiveToolEventToSnapshot,
  parseSqliteUtc,
  formatDurationMs,
  formatRelativeTime,
} from '../plugins/task-board/board-model.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const bundledPluginsDir = path.join(repoRoot, 'plugins');

test('task-board model maps columns, distinguishes Agent Review vs Human Approval and FAILED vs INTERRUPTED, and deduplicates tasks', () => {
  assert.deepEqual(BOARD_COLUMNS.map(c => c.id), ['todo', 'running', 'attention', 'done']);

  const reviewRunning = classifyTaskCard({
    taskId: 't-rev-run',
    runId: 'r1',
    conversationId: 'c1',
    conversationTitle: '/goal 修复订单并发扣款',
    kind: 'review',
    state: 'RUNNING',
    roleName: '独立审查官',
    agent: 'codex',
    objective: '独立审查分支修复与测试覆盖',
  });
  assert.equal(reviewRunning.column, 'running');
  assert.equal(reviewRunning.badgeText, 'Agent 审查');
  assert.equal(reviewRunning.isAgentReview, true);
  assert.equal(reviewRunning.isHumanApproval, false);
  assert.equal(reviewRunning.conversationTitle, '修复订单并发扣款');
  assert.equal(reviewRunning.actorText, '@独立审查官 · codex');

  const humanApproval = classifyTaskCard({
    taskId: 't-merge-wait',
    runId: 'r2',
    conversationId: 'c2',
    conversationTitle: '支付网关重构',
    kind: 'merge',
    state: 'WAITING_APPROVAL',
    agentId: 'super-agent',
    objective: '合并修复分支',
    pendingApproval: {
      id: 'ap-1',
      kind: 'git_merge',
      title: '批准合并到 main',
      branch: 'feat/pay-fix',
      targetBranch: 'main',
    },
  });
  assert.equal(humanApproval.column, 'attention');
  assert.equal(humanApproval.badgeText, '人工审批');
  assert.equal(humanApproval.isHumanApproval, true);
  assert.equal(humanApproval.isAgentReview, false);
  assert.match(humanApproval.actionText, /等你人工批准.*feat\/pay-fix.*main/);

  const failedCard = classifyTaskCard({
    taskId: 't-fail',
    conversationId: 'c1',
    conversationTitle: '修复订单',
    state: 'FAILED',
    objective: '运行集成测试',
    result: 'exit code 1',
  });
  assert.equal(failedCard.column, 'attention');
  assert.equal(failedCard.badgeText, '执行失败');
  assert.equal(failedCard.badgeTone, 'danger');
  assert.match(failedCard.actionText, /执行失败：exit code 1/);

  const interruptedCard = classifyTaskCard({
    taskId: 't-int',
    conversationId: 'c1',
    conversationTitle: '修复订单',
    state: 'INTERRUPTED',
    objective: '同步仓库分支',
    result: '应用中断，请核查',
  });
  assert.equal(interruptedCard.column, 'attention');
  assert.equal(interruptedCard.badgeText, '中断待核查');
  assert.equal(interruptedCard.badgeTone, 'danger');
  assert.match(interruptedCard.actionText, /中断/);

  const todoBlocked = classifyTaskCard({
    taskId: 't-blk',
    conversationId: 'c1',
    conversationTitle: '修复订单',
    state: 'BLOCKED',
    kind: 'review',
    objective: '审查变更',
  });
  assert.equal(todoBlocked.column, 'todo');
  assert.match(todoBlocked.badgeText, /Agent 审查/);

  const reviewDoneFailed = classifyTaskCard({
    taskId: 't-rev-fail',
    conversationId: 'c1',
    conversationTitle: '修复订单',
    state: 'SUCCEEDED',
    kind: 'review',
    acceptanceState: 'failed',
    objective: '审查变更',
    result: '发现边界条件遗漏',
  });
  assert.equal(reviewDoneFailed.column, 'done');
  assert.equal(reviewDoneFailed.badgeText, 'Agent 审查未通过');
  assert.equal(reviewDoneFailed.badgeTone, 'danger');

  // Deduplication + swimlane grouping + conversation scope filter
  const snapshot = {
    conversations: [
      { id: 'c1', title: '修复订单' },
      { id: 'c2', title: '支付网关重构' },
    ],
    tasks: [
      { taskId: 't1', conversationId: 'c1', conversationTitle: '修复订单', state: 'RUNNING', objective: '任务1' },
      { taskId: 't1', conversationId: 'c1', conversationTitle: '修复订单', state: 'RUNNING', objective: '重复副本' },
      { taskId: 't2', conversationId: 'c2', conversationTitle: '支付网关重构', state: 'WAITING_APPROVAL', objective: '审批2', pendingApproval: { id: 'ap2', title: '合并到 main' } },
    ],
  };

  const projSwim = buildBoardViewModel(snapshot, { scope: 'project', swimlane: true });
  assert.equal(projSwim.totalCount, 2);
  assert.equal(projSwim.swimlanes.length, 2);
  assert.equal(projSwim.swimlanes[0].columns.running.length, 1);
  assert.equal(projSwim.swimlanes[1].columns.attention.length, 1);

  const convOnly = buildBoardViewModel(snapshot, { scope: 'conversation', activeConversationId: 'c1', swimlane: false });
  assert.equal(convOnly.totalCount, 1);
  assert.equal(convOnly.columns.running.length, 1);
  assert.equal(convOnly.columns.attention.length, 0);
});

test('Bundled task-board defaults enabled, persists disabled state across restarts, enforces view asset isolation, and scopes TaskStore.getTaskSnapshot by projectRoot', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'sa-tb-unit-'));
  const projA = path.join(workDir, 'proj-a');
  const projB = path.join(workDir, 'proj-b');
  await mkdir(projA, { recursive: true });
  await mkdir(projB, { recursive: true });
  const storageFile = path.join(workDir, 'plugins.json');
  const store = new TaskStore(':memory:');

  try {
    // Non-bundled plugin claiming defaultEnabled: true must STILL stay disabled by default
    const thirdPartyDir = path.join(projA, '.super-agent', 'plugins', 'third-party-view');
    await mkdir(thirdPartyDir, { recursive: true });
    await writeFile(path.join(thirdPartyDir, 'plugin.json'), JSON.stringify({
      manifestVersion: 1,
      id: 'third-party-view',
      name: '第三方视图',
      version: '1.0.0',
      defaultEnabled: true,
      capabilities: ['workspace:view'],
      workspaceViews: [{ id: 'v', title: '第三方', entry: './v.mjs' }],
    }));
    await writeFile(path.join(thirdPartyDir, 'v.mjs'), 'export async function mount() { return {}; }');

    // Seed tasks across two different projectRoots
    const convA = randomUUID();
    const reqA = randomUUID();
    store.reserve(reqA, convA, '项目 A 会话', ['codex']);
    store.record(
      '项目 A 会话',
      [{ id: 'a1', agentId: 'codex', roleName: '开发', kind: 'execute', mode: 'read-only', objective: 'ProjA task', acceptance: 'ok', dependsOn: [] }],
      reqA,
      { conversation: convA, projectRoot: projA },
    );

    const convOther = randomUUID();
    const reqOther = randomUUID();
    store.reserve(reqOther, convOther, '项目 B 会话', ['codex']);
    store.record(
      '项目 B 会话',
      [{ id: 'b1', agentId: 'codex', roleName: '开发', kind: 'execute', mode: 'read-only', objective: 'ProjB task', acceptance: 'ok', dependsOn: [] }],
      reqOther,
      { conversation: convOther, projectRoot: projB },
    );

    const snapA = store.getTaskSnapshot({ projectRoot: projA });
    assert.equal(snapA.tasks.length, 1);
    assert.equal(snapA.tasks[0].objective, 'ProjA task');

    const reg1 = new PluginRegistry({
      storageFile,
      hostVersion: '0.1.0',
      bundledPluginsDir,
      includeHomePlugins: false,
      store,
    });
    const scan1 = await reg1.scan(projA);
    const tb1 = scan1.plugins.find(p => p.id === 'task-board');
    const tp1 = scan1.plugins.find(p => p.id === 'third-party-view');
    assert.equal(tb1?.enabled, true, 'Bundled task-board must start enabled by default');
    assert.equal(tp1?.enabled, false, 'Non-bundled plugin must ignore defaultEnabled and start disabled');
    assert.equal(scan1.activeWorkspaceViews.some(v => v.pluginId === 'task-board'), true);
    assert.ok(reg1.resolvePluginViewAsset('task-board', 'view.mjs'));
    assert.equal(reg1.resolvePluginViewAsset('task-board', '../package.json'), null);

    // Disable bundled task-board -> asset access revoked immediately & persists disabled across restart
    await reg1.setEnabled('task-board', false, projA);
    assert.equal(reg1.resolvePluginViewAsset('task-board', 'view.mjs'), null);

    const reg2 = new PluginRegistry({
      storageFile,
      hostVersion: '0.1.0',
      bundledPluginsDir,
      includeHomePlugins: false,
      store,
    });
    const scan2 = await reg2.scan(projA);
    assert.equal(scan2.plugins.find(p => p.id === 'task-board')?.enabled, false);
    assert.equal(scan2.activeWorkspaceViews.some(v => v.pluginId === 'task-board'), false);
  } finally {
    store.db.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('TaskStore.getTaskSnapshot attributes tasks by owning run, preserves multi-round tasks in same conversation, and excludes other-project and unbound tasks in project view', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'sa-tb-scope-'));
  const projA = path.join(workDir, 'project-a');
  const projB = path.join(workDir, 'project-b');
  await mkdir(projA, { recursive: true });
  await mkdir(projB, { recursive: true });
  const store = new TaskStore(':memory:');

  try {
    // Project A: same conversation convA has 2 rounds of todo (READY) tasks
    const convA = randomUUID();
    const reqA1 = randomUUID();
    store.reserve(reqA1, convA, '项目 A 会话', ['codex']);
    const [taskA1] = store.record(
      '项目 A 第一轮',
      [{ id: 'a-round-1', agentId: 'codex', roleName: '开发1', kind: 'execute', mode: 'read-only', objective: '项目 A 第一轮旧待办', acceptance: 'ok1', dependsOn: [] }],
      reqA1,
      { conversation: convA, projectRoot: projA },
    );

    const reqA2 = randomUUID();
    store.reserve(reqA2, convA, '项目 A 会话', ['codex']);
    const [taskA2] = store.record(
      '项目 A 第二轮',
      [{ id: 'a-round-2', agentId: 'codex', roleName: '开发2', kind: 'execute', mode: 'read-only', objective: '项目 A 第二轮新待办', acceptance: 'ok2', dependsOn: [] }],
      reqA2,
      { conversation: convA, projectRoot: projA },
    );

    // Project B: 1 todo task
    const convB = randomUUID();
    const reqB = randomUUID();
    store.reserve(reqB, convB, '项目 B 会话', ['codex']);
    const [taskB1] = store.record(
      '项目 B 第一轮',
      [{ id: 'b-1', agentId: 'codex', roleName: '开发B', kind: 'execute', mode: 'read-only', objective: '项目 B 待办', acceptance: 'okB', dependsOn: [] }],
      reqB,
      { conversation: convB, projectRoot: projB },
    );

    // Unbound project (projectRoot: null): 1 todo task
    const convUnbound = randomUUID();
    const reqUnbound = randomUUID();
    store.reserve(reqUnbound, convUnbound, '未绑定项目会话', ['codex']);
    store.record(
      '未绑定项目任务',
      [{ id: 'u-1', agentId: 'codex', roleName: '开发U', kind: 'execute', mode: 'read-only', objective: '未绑定项目待办', acceptance: 'okU', dependsOn: [] }],
      reqUnbound,
      { conversation: convUnbound, projectRoot: null },
    );

    // Opening Project A MUST show exact 2 tasks of A (each strictly once), excluding B and unbound
    const snapA = store.getTaskSnapshot({ scope: 'project', projectRoot: projA });
    assert.equal(snapA.tasks.length, 2, 'Project A must show both old and new round tasks without leaking B or unbound tasks');
    assert.equal(new Set(snapA.tasks.map(t => t.taskId)).size, 2);
    const snapA1 = snapA.tasks.find(t => t.taskId === taskA1.taskId);
    const snapA2 = snapA.tasks.find(t => t.taskId === taskA2.taskId);
    assert.ok(snapA1, 'Old round task A1 must stay visible after round 2 starts');
    assert.ok(snapA2, 'New round task A2 must be visible');
    assert.equal(snapA1.runId, taskA1.runId);
    assert.equal(snapA1.isLatestRun, false);
    assert.equal(snapA1.conversationId, convA);
    assert.equal(snapA2.runId, taskA2.runId);
    assert.equal(snapA2.isLatestRun, true);
    assert.equal(snapA2.conversationId, convA);

    const modelA = buildBoardViewModel(snapA, { scope: 'project', swimlane: false });
    assert.equal(modelA.totalCount, 2);
    assert.equal(modelA.columns.todo.length, 2);
    assert.equal(new Set(modelA.columns.todo.map(c => c.taskId)).size, 2);

    const snapB = store.getTaskSnapshot({ scope: 'project', projectRoot: projB });
    assert.equal(snapB.tasks.length, 1);
    assert.equal(snapB.tasks[0].taskId, taskB1.taskId);

    const snapNull = store.getTaskSnapshot({ scope: 'project', projectRoot: null });
    assert.equal(snapNull.tasks.length, 0);

    // Run-level attribution check: add round 3 on convA bound to projB and round 4 on convA unbound (plus orphan run)
    const reqA3B = randomUUID();
    store.reserve(reqA3B, convA, '项目 A 会话', ['codex']);
    const [taskA3B] = store.record(
      'convA 在项目 B 的轮次',
      [{ id: 'a-on-b', agentId: 'codex', roleName: '开发AB', kind: 'execute', mode: 'read-only', objective: 'convA 归属 B 的待办', acceptance: 'ok', dependsOn: [] }],
      reqA3B,
      { conversation: convA, projectRoot: projB },
    );

    const reqA4Unbound = randomUUID();
    store.reserve(reqA4Unbound, convA, '项目 A 会话', ['codex']);
    store.record(
      'convA 未绑定项目的轮次',
      [{ id: 'a-unbound', agentId: 'codex', roleName: '开发AU', kind: 'execute', mode: 'read-only', objective: 'convA 未绑定待办', acceptance: 'ok', dependsOn: [] }],
      reqA4Unbound,
      { conversation: convA, projectRoot: null },
    );

    // Orphan run (no conversation, no projectRoot) must also never leak into project view
    store.record(
      '孤儿未绑定运行',
      [{ id: 'orphan-u', agentId: 'codex', roleName: '孤儿', kind: 'execute', mode: 'read-only', objective: '孤儿未绑定待办', acceptance: 'ok', dependsOn: [] }],
      null,
      { conversation: null, projectRoot: null },
    );

    // Project A still sees strictly [taskA1, taskA2] even though convA.latest_run_id is now unbound!
    const snapAAfter = store.getTaskSnapshot({ scope: 'project', projectRoot: projA });
    assert.deepEqual(snapAAfter.tasks.map(t => t.taskId).sort(), [taskA1.taskId, taskA2.taskId].sort());

    // Project B now sees [taskB1, taskA3B] based on owning runs, excluding convA's A/unbound runs
    const snapBAfter = store.getTaskSnapshot({ scope: 'project', projectRoot: projB });
    assert.deepEqual(snapBAfter.tasks.map(t => t.taskId).sort(), [taskB1.taskId, taskA3B.taskId].sort());

    // Conversation scope for convA sees all 4 runs of convA
    const snapConvA = store.getTaskSnapshot({ scope: 'conversation', conversationId: convA });
    assert.equal(snapConvA.tasks.length, 4);
  } finally {
    store.db.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('board-model drops duplicate 执行中 badge/generic actions and attaches concrete attention CTAs', () => {
  const plainRunningTask = classifyTaskCard({
    taskId: 't-plain-run',
    runId: 'r-plain',
    conversationId: 'c1',
    conversationTitle: '实现接口鉴权',
    kind: 'execute',
    state: 'RUNNING',
    roleName: '后端工程师',
    objective: '重构用户账单导出模块并清理历史冗余字段与注释以提升整体性能',
  });
  assert.equal(plainRunningTask.column, 'running');
  assert.equal(plainRunningTask.badgeText, '', 'Plain running task omits redundant 执行中 badge');
  assert.equal(plainRunningTask.actionText, '', 'Generic fallback omits 正在执行任务 filler');

  const wfVerifyWork = classifyWorkCard({
    workId: 'w-verify',
    latestRunId: 'r2',
    conversationId: 'c-wf',
    conversationTitle: '折扣计算边界修复',
    goal: '折扣计算边界修复',
    roundCount: 2,
    latestRoundNo: 2,
    rounds: [{
      roundNo: 2,
      runId: 'r2',
      status: 'ACTIVE',
      tasks: [{ taskId: 'tv2', runId: 'r2', kind: 'verify', state: 'RUNNING', agent: 'codex', roleName: 'Codex', latestTool: 'npm test' }],
    }],
    workflowSession: {
      workId: 'w-verify',
      mode: 'duo',
      leadAgentId: 'codex',
      leadAgentName: 'Codex',
      builderAgentId: 'antigravity',
      builderAgentName: 'Antigravity',
      phase: 'lead_reviewing',
      currentRoundNo: 2,
      priorFailedCount: 2,
      ownerLabel: 'Codex',
      nextStep: '主导者独立检查',
      paused: false,
    },
  });
  assert.equal(wfVerifyWork.column, 'running');
  assert.equal(wfVerifyWork.badgeText, '第 2 轮 · 主导者 (Codex) 检查');
  assert.match(wfVerifyWork.actionText, /正在复验 2 个失败用例/);

  const wfBlocked = classifyWorkCard({
    workId: 'w-blk',
    latestRunId: 'r1',
    conversationId: 'c-blk',
    conversationTitle: '阻塞工作流',
    goal: '阻塞工作流',
    roundCount: 1,
    latestRoundNo: 1,
    rounds: [{ roundNo: 1, runId: 'r1', status: 'COMPLETED', tasks: [{ taskId: 'tv1', state: 'SUCCEEDED' }] }],
    workflowSession: {
      workId: 'w-blk',
      mode: 'agy_codex_accept',
      phase: 'blocked',
      currentRoundNo: 1,
      blockingReason: '测试环境端口被占用',
      ownerLabel: 'Orca',
      nextStep: '排查环境后重试验收',
    },
  });
  assert.equal(wfBlocked.column, 'attention');
  assert.equal(wfBlocked.primaryActionLabel, '查看阻塞并重试');
  assert.equal(wfBlocked.openHandoff, true);
  assert.equal(wfBlocked.targetRoundNo, 1);

  const wfMerge = classifyWorkCard({
    workId: 'w-merge',
    latestRunId: 'r2',
    conversationId: 'c-mrg',
    conversationTitle: '合并就绪',
    goal: '合并就绪',
    roundCount: 2,
    latestRoundNo: 2,
    pendingApproval: { id: 'ap-merge', kind: 'git_merge', targetBranch: 'main', branch: 'feat/x' },
    rounds: [{ roundNo: 2, runId: 'r2', status: 'WAITING_APPROVAL', tasks: [{ taskId: 'tm2', state: 'WAITING_APPROVAL' }] }],
    workflowSession: {
      workId: 'w-merge',
      mode: 'agy_codex_accept',
      phase: 'waiting_user_confirmation',
      currentRoundNo: 2,
      ownerLabel: '用户确认',
      nextStep: '等待批准合并到 main',
    },
  });
  assert.equal(wfMerge.column, 'attention');
  assert.equal(wfMerge.primaryActionLabel, '审批合并');
  assert.equal(wfMerge.openHandoff, false);
});


test('TaskStore.getTaskSnapshot(scope=all) batches across projects and enriches dependsOn, branch, usage, and pendingApproval.actionDigest', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'sa-tb-all-'));
  const alphaDir = path.join(workDir, 'alpha-repo');
  const betaDir = path.join(workDir, 'beta-repo');
  await mkdir(alphaDir, { recursive: true });
  await mkdir(betaDir, { recursive: true });
  const store = new TaskStore(':memory:');

  try {
    const convA = randomUUID();
    const reqA = randomUUID();
    store.reserve(reqA, convA, 'Alpha 多步开发', ['codex']);
    const [tSchema, tApi] = store.record(
      'Alpha 多步开发',
      [
        { id: 'schema', agentId: 'codex', agent: 'Codex', roleName: '架构师', kind: 'plan', mode: 'read-only', objective: '定义 Schema', acceptance: 'ok', dependsOn: [] },
        { id: 'api', agentId: 'codex', agent: 'Codex', roleName: '后端', kind: 'execute', mode: 'workspace-write', objective: '实现接口', acceptance: 'tests pass', dependsOn: ['schema'], state: 'BLOCKED' },
      ],
      reqA,
      { conversation: convA, projectRoot: alphaDir },
    );
    store.recordWorkspace({ runId: tApi.runId, taskId: tApi.taskId, projectRoot: alphaDir, rootPath: alphaDir, branch: 'feat/alpha-api', status: 'COMPLETED' });
    store.recordUsage({ runId: tApi.runId, taskId: tApi.taskId, agentId: 'codex', inputTokens: 120, outputTokens: 80, totalTokens: 200, costUsd: 0.012 });
    store.createApproval({
      runId: tApi.runId,
      taskId: tApi.taskId,
      kind: 'git_merge',
      title: '批准合并 Alpha',
      description: '合并 feat/alpha-api 到 main',
      payload: { targetBranch: 'main', branch: 'feat/alpha-api' },
    });

    const convB = randomUUID();
    const reqB = randomUUID();
    store.reserve(reqB, convB, 'Beta 独立修复', ['claude']);
    const [tBeta] = store.record(
      'Beta 独立修复',
      [
        { id: 'fix', agentId: 'claude', agent: 'Claude', kind: 'repair', mode: 'workspace-write', objective: '修复 Beta Bug', acceptance: 'pass', dependsOn: [] },
      ],
      reqB,
      { conversation: convB, projectRoot: betaDir },
    );
    store.ensureDeliveryForRun(tBeta.runId, { title: 'Beta 交付' });

    const allSnap = store.getTaskSnapshot({ scope: 'all' });
    assert.equal(allSnap.tasks.length, 3);

    const apiSnap = allSnap.tasks.find(t => t.taskId === tApi.taskId);
    assert.equal(apiSnap.projectName, 'alpha-repo');
    assert.equal(apiSnap.branch, 'feat/alpha-api');
    assert.deepEqual(apiSnap.dependsOn, ['schema']);
    assert.ok(apiSnap.created);
    assert.ok(apiSnap.pendingApproval?.actionDigest, 'pendingApproval must include actionDigest for in-place resolution');

    const alphaWork = allSnap.works.find(w => w.workId === tApi.runId);
    assert.equal(alphaWork.projectName, 'alpha-repo');
    assert.equal(alphaWork.usage?.totalTokens, 200);
    assert.ok(Math.abs((alphaWork.usage?.costUsd || 0) - 0.012) < 1e-6);

    const betaWork = allSnap.works.find(w => w.workId === tBeta.runId);
    assert.equal(betaWork.projectName, 'beta-repo');

    const modelAll = buildBoardViewModel(allSnap, { scope: 'all' });
    const apiCard = modelAll.flatCards.find(c => c.taskId === tApi.taskId);
    assert.equal(apiCard.projectName, 'alpha-repo');

    const reg = new PluginRegistry({
      storageFile: path.join(workDir, 'plugins.json'),
      hostVersion: '0.1.0',
      bundledPluginsDir,
      includeHomePlugins: false,
      store,
    });
    const scan = await reg.scan(alphaDir);
    const tb = scan.plugins.find(p => p.id === 'task-board');
    assert.ok(tb.capabilities.includes('tasks:control'));
    assert.ok(tb.capabilities.includes('approvals:resolve'));
    assert.ok(tb.capabilities.includes('workflows:control'));
    assert.ok(tb.capabilityLabels.includes('调度、取消与重试任务'));
    assert.equal(tb.workspaceViews[0]?.icon, 'board');
  } finally {
    store.db.close();
    await rm(workDir, { recursive: true, force: true });
  }
});

test('board-model resolves BLOCKED dependencies, computes Work progress/evidence, applies live tool events, filters/sorts, and formats time helpers', () => {
  const nowMs = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(parseSqliteUtc('2026-12-05 12:00:00'), nowMs);
  assert.equal(formatDurationMs(75000), '01:15');
  assert.equal(formatDurationMs(3900000), '1h 05m');
  assert.equal(formatRelativeTime(nowMs - 120000, nowMs), '2分钟前');

  const snapshot = {
    conversations: [{ id: 'c1', title: '订单系统改造' }, { id: 'c2', title: '网关修复' }],
    works: [
      {
        workId: 'w-multi',
        latestRunId: 'r-multi',
        conversationId: 'c1',
        conversationTitle: '订单系统改造',
        projectName: 'alpha-repo',
        goal: '订单并发锁改造',
        roundCount: 2,
        latestRoundNo: 2,
        hasDelivery: true,
        currentRoundDelivery: {
          id: 'del-2',
          roundNo: 2,
          acceptanceStatus: 'pending',
          hasDiff: true,
          hasTest: true,
          testOk: true,
          hasReview: true,
        },
        rounds: [
          {
            roundNo: 2,
            runId: 'r-multi',
            status: 'ACTIVE',
            handoff: { verdict: 'passed', failingCases: [] },
            tasks: [
              { taskId: 'wt1', runId: 'r-multi', kind: 'execute', state: 'SUCCEEDED', agentId: 'codex', agent: 'Codex' },
              { taskId: 'wt2', runId: 'r-multi', kind: 'execute', state: 'RUNNING', agentId: 'codex', agent: 'Codex', latestTool: 'rg' },
              { taskId: 'wt3', runId: 'r-multi', kind: 'review', state: 'READY', agentId: 'claude', agent: 'Claude' },
            ],
            delivery: { id: 'del-2', acceptanceStatus: 'pending', hasDiff: true, hasTest: true, testOk: true, hasReview: true },
          },
        ],
      },
      {
        workId: 'w-accept',
        latestRunId: 'r-accept',
        conversationId: 'c1',
        conversationTitle: '订单系统改造',
        goal: '待验收交付卡',
        roundCount: 1,
        latestRoundNo: 1,
        hasDelivery: true,
        currentRoundDelivery: { id: 'del-acc', roundNo: 1, acceptanceStatus: 'pending', hasDiff: true },
        rounds: [
          {
            roundNo: 1,
            runId: 'r-accept',
            status: 'COMPLETED',
            tasks: [{ taskId: 'wa1', runId: 'r-accept', kind: 'execute', state: 'SUCCEEDED', agentId: 'codex', agent: 'Codex' }],
            delivery: { id: 'del-acc', acceptanceStatus: 'pending', hasDiff: true },
          },
        ],
      },
    ],
    tasks: [
      { taskId: 't-schema', runId: 'r1', planKey: 'schema', conversationId: 'c2', conversationTitle: '网关修复', agentId: 'codex', agent: 'Codex', state: 'RUNNING', objective: '建立表结构' },
      { taskId: 't-api', runId: 'r1', planKey: 'api', conversationId: 'c2', conversationTitle: '网关修复', agentId: 'claude', agent: 'Claude', state: 'BLOCKED', dependsOn: ['schema', 'missing_step'], objective: '编写接口' },
      { taskId: 't-fail', runId: 'r1', planKey: 'lint', conversationId: 'c2', conversationTitle: '网关修复', agentId: 'claude', agent: 'Claude', state: 'FAILED', objective: '代码检查', updated: '2026-12-05T11:55:00Z' },
      { taskId: 't-ap', runId: 'r2', planKey: 'mrg', conversationId: 'c1', conversationTitle: '订单系统改造', agentId: 'codex', agent: 'Codex', kind: 'merge', state: 'WAITING_APPROVAL', objective: '合并网关修复', pendingApproval: { id: 'ap-x', kind: 'git_merge', actionDigest: 'abc', targetBranch: 'main', branch: 'fix/gw', created: '2026-12-05T11:58:00Z' } },
      { taskId: 't-done-old', runId: 'r0', planKey: 'd1', conversationId: 'c2', conversationTitle: '网关修复', agentId: 'codex', agent: 'Codex', state: 'SUCCEEDED', objective: '早期已完成', endedAt: '2026-12-04T09:00:00Z' },
      { taskId: 't-done-new', runId: 'r0', planKey: 'd2', conversationId: 'c2', conversationTitle: '网关修复', agentId: 'codex', agent: 'Codex', state: 'SUCCEEDED', objective: '今日已完成', endedAt: '2026-12-05T11:30:00Z' },
    ],
  };

  // Live tool event propagates to BOTH standalone tasks and work round tasks
  const appliedWork = applyLiveToolEventToSnapshot(snapshot, { type: 'tool.started', taskId: 'wt2', payload: { toolName: 'npm test' } });
  assert.equal(appliedWork, true);
  assert.equal(snapshot.works[0].rounds[0].tasks[1].latestTool, 'npm test');
  const appliedTask = applyLiveToolEventToSnapshot(snapshot, { type: 'tool.finished', taskId: 't-schema', payload: {} });
  assert.equal(appliedTask, true);
  assert.equal(snapshot.tasks[0].latestTool, null);
  assert.equal(applyLiveToolEventToSnapshot(snapshot, { type: 'tool.started', taskId: 'no-such-task', payload: {} }), false);

  const fullModel = buildBoardViewModel(snapshot, { scope: 'all', nowMs });
  // Attention column sorts approval > failure > acceptance
  assert.deepEqual(
    fullModel.columns.attention.map(c => c.taskId),
    ['t-ap', 't-fail', 'wa1'],
  );
  // Done column sorts newest first
  assert.deepEqual(fullModel.columns.done.map(c => c.taskId), ['t-done-new', 't-done-old']);
  assert.equal(fullModel.summary.todayDone, 1);

  // Blocked task shows unresolved prerequisite planKeys
  const apiCard = fullModel.columns.todo.find(c => c.taskId === 't-api');
  assert.match(apiCard.actionText, /等待前置任务：#schema、#missing_step/);

  // Work card carries subtaskProgress & evidenceSignals
  const workCard = fullModel.flatCards.find(c => c.workId === 'w-multi');
  assert.deepEqual(workCard.subtaskProgress, { total: 3, succeeded: 1, running: 1, failed: 0, pending: 1, pct: 33 });
  assert.equal(workCard.evidenceSignals.testOk, true);
  assert.equal(workCard.evidenceSignals.reviewVerdict, 'passed');

  // Filtering: query, agentFilter, hideDone, columnFilter
  const searched = buildBoardViewModel(snapshot, { scope: 'all', query: '并发锁', nowMs });
  assert.equal(searched.totalCount, 8);
  assert.equal(searched.filteredCount, 1);
  assert.equal(searched.flatCards[0].workId, 'w-multi');

  const noDone = buildBoardViewModel(snapshot, { scope: 'all', hideDone: true, nowMs });
  assert.equal(noDone.columns.done.length, 0);
  assert.equal(noDone.filteredCount, 6);

  const claudeOnly = buildBoardViewModel(snapshot, { scope: 'all', agentFilter: 'claude', nowMs });
  assert.equal(claudeOnly.filteredCount, 2);
});
