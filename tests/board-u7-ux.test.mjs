import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ATTENTION_CATEGORIES,
  applyLiveControlEventToSnapshot,
  buildBoardViewModel,
} from '../plugins/task-board/board-model.mjs';
import { TaskStore } from '../runtime/task-store.mjs';
import {
  buildElectronTestEnv,
  CdpClient,
  getFreePort,
  removeTempDir,
  resolveTestTempRoot,
  spawnElectron,
  stopElectronChild,
  waitForBootReady,
  waitForPageTarget,
} from './electron-test-helpers.mjs';

const APP_ROOT = fileURLToPath(new URL('..', import.meta.url));

function initTempGitRepo(dir, files = {}) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@local.invalid'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test Local'], { cwd: dir, stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('U7.3 Board: static security, TaskStore read-only snapshot & board-model contract', async () => {
  const [indexHtml, boardModelSrc, viewSrc, thisTestSrc] = await Promise.all([
    readFile(path.join(APP_ROOT, 'ui/index.html'), 'utf8'),
    readFile(path.join(APP_ROOT, 'plugins/task-board/board-model.mjs'), 'utf8'),
    readFile(path.join(APP_ROOT, 'plugins/task-board/view.mjs'), 'utf8'),
    readFile(path.join(APP_ROOT, 'tests/board-u7-ux.test.mjs'), 'utf8'),
  ]);

  const unsafeHtmlSinkRe = /\.(?:innerHTML|outerHTML)\s*=|\binsertAdjacentHTML\s*\(/;
  assert.match(indexHtml, /script-src 'self'/, 'CSP script-src self must remain intact');
  assert.doesNotMatch(boardModelSrc, unsafeHtmlSinkRe, 'board-model.mjs must not assign unsafe HTML sinks');
  assert.doesNotMatch(viewSrc, unsafeHtmlSinkRe, 'view.mjs must not assign unsafe HTML sinks');
  assert.doesNotMatch(viewSrc, /bulk-approve-attention|runBulkApproveAttention|全部放行/, 'Bulk approve must be removed in favor of item-by-item review');
  const forbiddenPathPattern = new RegExp(`/${'Volumes'}/|/${'Users'}/`);
  assert.doesNotMatch(thisTestSrc, forbiddenPathPattern, 'Test must not contain hardcoded machine paths');

  // Verify real SQLite TaskStore.getTaskSnapshot read-only fields for U7 child states
  const tmpDir = await mkdtemp(path.join(resolveTestTempRoot(), 'orca-u73-unit-'));
  const dbPath = path.join(tmpDir, 'unit.sqlite');
  const projectA = path.join(tmpDir, 'dir-alpha', 'shared-repo');
  const projectB = path.join(tmpDir, 'dir-beta', 'shared-repo');
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });

  const store = new TaskStore(dbPath);
  try {
    const convA = randomUUID();
    const convB = randomUUID();
    store.upsertConversation({ id: convA, title: 'U7.3 状态矩阵验证', projectRoot: projectA });
    const recA = store.record('U7.3 状态矩阵验证', [
      { id: 't1', agentId: 'codex', agent: 'Codex', roleName: '后端开发', kind: 'execute', mode: 'workspace-write', objective: '待答复子任务', acceptance: 'ok', dependsOn: [] },
      { id: 't2', agentId: 'codex', agent: 'Codex', roleName: '前端开发', kind: 'execute', mode: 'workspace-write', objective: '已答复等待空位子任务', acceptance: 'ok', dependsOn: [] },
      { id: 't3', agentId: 'claude', agent: 'Claude', roleName: '测试工程', kind: 'execute', mode: 'workspace-write', objective: '安全点已暂停子任务', acceptance: 'ok', dependsOn: [] },
      { id: 't4', agentId: 'claude', agent: 'Claude', roleName: '架构评审', kind: 'execute', mode: 'workspace-write', objective: '已请求暂停但仍在运行', acceptance: 'ok', dependsOn: [] },
      { id: 't5', agentId: 'codex', agent: 'Codex', roleName: '开发', kind: 'execute', mode: 'workspace-write', objective: '被用户取消的任务', acceptance: 'ok', dependsOn: [] },
      { id: 't6', agentId: 'codex', agent: 'Codex', roleName: '开发', kind: 'execute', mode: 'workspace-write', objective: '真正完成的任务', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convA, projectRoot: projectA, workflowMode: 'orchestration' });

    const runAId = recA[0].runId;
    const [tQPending, tQAnswered, tPaused, tPauseReq, tCancelled, tDone] = recA.map(r => r.taskId);

    // T4: pause_requested (still RUNNING) — start BEFORE answering T2 so concurrency slot (1) is busy!
    const att4 = store.startAttempt(tPauseReq, { maxConcurrency: 20 });
    store.event(tPauseReq, att4.attemptId, 'task.control_pause_requested', { reason: 'user_requested' });

    // T1: unanswered WAITING_USER_INPUT
    const att1 = store.startAttempt(tQPending, { maxConcurrency: 20 });
    store.createTaskQuestion({
      runId: runAId,
      taskId: tQPending,
      attemptId: att1.attemptId,
      requestId: 'req-unit-q1',
      question: '请选择数据库索引策略？',
      context: '索引方案选择',
    });

    // T2: answered WAITING_USER_INPUT (waiting slot because T4 already occupies maxConcurrency=1)
    const att2 = store.startAttempt(tQAnswered, { maxConcurrency: 20 });
    const q2 = store.createTaskQuestion({
      runId: runAId,
      taskId: tQAnswered,
      attemptId: att2.attemptId,
      requestId: 'req-unit-q2',
      question: '是否保留旧路由？',
    });
    store.answerTaskQuestion({
      questionId: q2.id,
      answer: '保留',
      conversationId: convA,
      runId: runAId,
      taskId: tQAnswered,
      maxConcurrency: 1,
    });

    // T3: PAUSED
    const att3 = store.startAttempt(tPaused, { maxConcurrency: 20 });
    store.pauseAttempt({ taskId: tPaused, attemptId: att3.attemptId });

    // T5: CANCELLED
    const att5 = store.startAttempt(tCancelled, { maxConcurrency: 20 });
    store.finish(tCancelled, att5.attemptId, 'CANCELLED', '用户手动取消');

    // T6: SUCCEEDED
    const att6 = store.startAttempt(tDone, { maxConcurrency: 20 });
    store.finish(tDone, att6.attemptId, 'SUCCEEDED', '已完成');

    // Second project with identical basename "shared-repo"
    store.upsertConversation({ id: convB, title: '同名项目 B 任务', projectRoot: projectB });
    store.record('同名项目 B 任务', [
      { id: 'b1', agentId: 'codex', agent: 'Codex', roleName: '开发', kind: 'execute', mode: 'workspace-write', objective: '仅属于项目 B 的任务', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convB, projectRoot: projectB, workflowMode: 'orchestration' });

    const snapA = store.getTaskSnapshot({ scope: 'project', projectRoot: projectA });
    assert.equal(snapA.projectRoot, projectA);
    const byId = new Map(snapA.tasks.map(t => [t.taskId, t]));
    assert.equal(byId.size, 6, 'Project A snapshot must exclude same-basename Project B tasks');
    assert.equal(byId.get(tQPending).pendingQuestion?.question, '请选择数据库索引策略？');
    assert.ok(
      typeof byId.get(tQPending).pendingQuestion?.askedAt === 'string' && byId.get(tQPending).pendingQuestion.askedAt.length > 0,
      'getTaskSnapshot pendingQuestion.askedAt must be populated from created timestamp',
    );
    assert.equal(byId.get(tQPending).answeredWaitingSlot, false);
    assert.equal(byId.get(tQAnswered).pendingQuestion, null);
    assert.equal(byId.get(tQAnswered).answeredWaitingSlot, true);
    assert.equal(byId.get(tPaused).attemptState, 'PAUSED');
    assert.equal(byId.get(tPaused).pauseState, 'paused');
    assert.equal(byId.get(tPauseReq).attemptState, 'RUNNING');
    assert.equal(byId.get(tPauseReq).pauseState, 'pause_requested');

    // Same-task retry in real SQLite: attempt 1 fails -> retry creates attempt 2 RUNNING;
    // verify getTaskSnapshot reflects attempt 2 cleanly without leaking attempt 1 pause/question state
    const convRetry = randomUUID();
    store.upsertConversation({ id: convRetry, title: '同任务重试快照校验', projectRoot: projectA });
    const recRetry = store.record('同任务重试快照校验', [
      { id: 'rt1', agentId: 'codex', agent: 'Codex', roleName: '开发', kind: 'execute', mode: 'workspace-write', objective: '重试后新 attempt 运行', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convRetry, projectRoot: projectA, workflowMode: 'orchestration' });
    const retryTaskId = recRetry[0].taskId;
    const retryRunId = recRetry[0].runId;
    const retryAtt1 = store.startAttempt(retryTaskId, { maxConcurrency: 20 });
    store.pauseAttempt({ taskId: retryTaskId, attemptId: retryAtt1.attemptId });
    store.finish(retryTaskId, retryAtt1.attemptId, 'FAILED', 'att1 failed');
    const retryTaskRow = store.get(retryTaskId);
    store.retryTask(retryTaskId, { expectedVersion: retryTaskRow.version });
    const retryAtt2 = store.startAttempt(retryTaskId, { maxConcurrency: 20 });
    const snapRetry = store.getTaskSnapshot({ scope: 'project', projectRoot: projectA });
    const retryTaskSnap = snapRetry.tasks.find(t => t.taskId === retryTaskId);
    assert.equal(retryTaskSnap.attemptId, retryAtt2.attemptId);
    assert.equal(retryTaskSnap.attemptState, 'RUNNING');
    assert.equal(retryTaskSnap.pauseState, 'none', 'Old attempt pause event must not mark retried attempt paused');
    assert.equal(retryTaskSnap.pendingQuestion, null);
    assert.equal(retryTaskSnap.answeredWaitingSlot, false);
    // Stale control_paused from attempt 1 must be rejected on retried attempt 2 (both top-level tasks and works.rounds.tasks)
    assert.equal(
      applyLiveControlEventToSnapshot(snapRetry, {
        type: 'task.control_paused',
        runId: retryRunId,
        taskId: retryTaskId,
        attemptId: retryAtt1.attemptId,
        payload: { attemptId: retryAtt1.attemptId },
      }),
      false,
      'Old attempt control_paused must not pause retried RUNNING attempt',
    );
    assert.equal(snapRetry.tasks.find(t => t.taskId === retryTaskId).attemptState, 'RUNNING');
    assert.equal(snapRetry.tasks.find(t => t.taskId === retryTaskId).pauseState, 'none');
    const retryRoundTask = snapRetry.works.flatMap(w => w.rounds || []).flatMap(r => r.tasks || []).find(t => t.taskId === retryTaskId);
    assert.equal(retryRoundTask?.attemptState, 'RUNNING');
    assert.equal(retryRoundTask?.pauseState, 'none');

    // Verify board-model mapping on single task cards
    const nowIso = new Date().toISOString();
    const singleSnap = {
      scope: 'project',
      projectRoot: projectA,
      projectName: 'shared-repo',
      conversations: [{ id: 'conv-1', title: '状态全集测试', projectRoot: projectA }],
      works: [],
      tasks: [
        {
          taskId: 't-q-pending',
          runId: 'r-1',
          conversationId: 'conv-1',
          state: 'WAITING_USER_INPUT',
          objective: '需要用户拍板配置',
          agentId: 'codex',
          pendingQuestion: { id: 'q-1', question: '是否启用灰度开关？' },
          answeredWaitingSlot: false,
          created: nowIso,
          updated: nowIso,
          isLatestRun: true,
        },
        {
          taskId: 't-q-answered',
          runId: 'r-1',
          conversationId: 'conv-1',
          state: 'WAITING_USER_INPUT',
          objective: '用户已答复，等待槽位',
          agentId: 'codex',
          pendingQuestion: null,
          answeredWaitingSlot: true,
          created: nowIso,
          updated: nowIso,
          isLatestRun: true,
        },
        {
          taskId: 't-paused',
          runId: 'r-1',
          conversationId: 'conv-1',
          state: 'RUNNING',
          attemptState: 'PAUSED',
          pauseState: 'paused',
          objective: '已安全点暂停',
          agentId: 'claude',
          created: nowIso,
          updated: nowIso,
          isLatestRun: true,
        },
        {
          taskId: 't-pause-req',
          runId: 'r-1',
          conversationId: 'conv-1',
          state: 'RUNNING',
          attemptState: 'RUNNING',
          pauseState: 'pause_requested',
          objective: '已请求暂停仍在收尾',
          agentId: 'claude',
          created: nowIso,
          updated: nowIso,
          isLatestRun: true,
        },
        {
          taskId: 't-resume-wait',
          runId: 'r-1',
          conversationId: 'conv-1',
          state: 'RUNNING',
          attemptState: 'PAUSED',
          pauseState: 'resume_waiting_slot',
          objective: '已点继续等执行空位',
          agentId: 'claude',
          created: nowIso,
          updated: nowIso,
          isLatestRun: true,
        },
        {
          taskId: 't-approval',
          runId: 'r-1',
          conversationId: 'conv-1',
          state: 'WAITING_APPROVAL',
          objective: '修改生产配置文件',
          agentId: 'codex',
          pendingApproval: { id: 'ap-1', kind: 'tool_permission', title: '写入 config.yaml', actionDigest: 'dig-1' },
          created: nowIso,
          updated: nowIso,
          isLatestRun: true,
        },
        {
          taskId: 't-agent-review',
          runId: 'r-1',
          conversationId: 'conv-1',
          state: 'RUNNING',
          kind: 'review',
          objective: 'Agent 交叉审查',
          agentId: 'codex',
          created: nowIso,
          updated: nowIso,
          isLatestRun: true,
        },
        {
          taskId: 't-rework',
          runId: 'r-1',
          conversationId: 'conv-1',
          state: 'RUNNING',
          kind: 'repair',
          objective: '按审查意见返工修复',
          agentId: 'claude',
          created: nowIso,
          updated: nowIso,
          isLatestRun: true,
        },
        {
          taskId: 't-failed',
          runId: 'r-1',
          conversationId: 'conv-1',
          state: 'FAILED',
          objective: '单测失败任务',
          agentId: 'codex',
          result: 'assert failed in auth.test.mjs',
          created: nowIso,
          updated: nowIso,
          isLatestRun: true,
        },
        {
          taskId: 't-cancelled',
          runId: 'r-1',
          conversationId: 'conv-1',
          state: 'CANCELLED',
          objective: '已取消旧任务',
          agentId: 'codex',
          endedAt: nowIso,
          created: nowIso,
          updated: nowIso,
          isLatestRun: true,
        },
        {
          taskId: 't-succeeded',
          runId: 'r-1',
          conversationId: 'conv-1',
          state: 'SUCCEEDED',
          objective: '今日真正完成的任务',
          agentId: 'codex',
          endedAt: nowIso,
          created: nowIso,
          updated: nowIso,
          isLatestRun: true,
        },
      ],
    };

    const vm = buildBoardViewModel(singleSnap, { scope: 'project' });
    const cardMap = new Map(vm.flatCards.map(c => [c.taskId, c]));

    assert.equal(cardMap.get('t-q-pending').column, 'attention');
    assert.equal(cardMap.get('t-q-pending').attentionCategory, 'question');
    assert.equal(cardMap.get('t-q-pending').badgeText, '待答复');
    assert.equal(cardMap.get('t-q-pending').primaryActionLabel, '前往答复');
    assert.equal(cardMap.get('t-q-pending').isTickingRunning, false);

    assert.equal(cardMap.get('t-q-answered').column, 'running');
    assert.equal(cardMap.get('t-q-answered').isAnsweredWaitingSlot, true);
    assert.equal(cardMap.get('t-q-answered').isTickingRunning, false);
    assert.equal(cardMap.get('t-q-answered').badgeText, '已答复 · 等空位');

    assert.equal(cardMap.get('t-paused').column, 'attention');
    assert.equal(cardMap.get('t-paused').attentionCategory, 'paused');
    assert.equal(cardMap.get('t-paused').badgeText, '已暂停');
    assert.equal(cardMap.get('t-paused').primaryActionLabel, '去继续');
    assert.equal(cardMap.get('t-paused').isTickingRunning, false);

    assert.equal(cardMap.get('t-pause-req').column, 'running');
    assert.equal(cardMap.get('t-pause-req').pauseState, 'pause_requested');
    assert.equal(cardMap.get('t-pause-req').badgeText, '已请求暂停');
    assert.equal(cardMap.get('t-pause-req').isTickingRunning, true);

    assert.equal(cardMap.get('t-resume-wait').column, 'running');
    assert.equal(cardMap.get('t-resume-wait').pauseState, 'resume_waiting_slot');
    assert.equal(cardMap.get('t-resume-wait').badgeText, '等待空位继续');
    assert.equal(cardMap.get('t-resume-wait').isTickingRunning, false);

    assert.equal(cardMap.get('t-agent-review').badgeText, 'Agent 审查');
    assert.equal(cardMap.get('t-rework').badgeText, '返工修复');
    assert.equal(cardMap.get('t-approval').badgeText, '人工审批');
    assert.equal(cardMap.get('t-approval').attentionCategory, 'approval');
    assert.equal(cardMap.get('t-cancelled').column, 'done');
    assert.equal(cardMap.get('t-cancelled').isCancelled, true);
    assert.equal(cardMap.get('t-cancelled').badgeText, '已取消');

    assert.equal(vm.summary.todayDone, 1, 'CANCELLED must NOT be counted in todayDone');
    assert.equal(vm.summary.cancelled, 1);
    assert.deepEqual(vm.summary.attentionBreakdown, {
      question: 1,
      approval: 1,
      failed: 1,
      paused: 1,
      acceptance: 0,
    });
    assert.equal(vm.summary.tickingRunning, 3);

    const vmOnlyQ = buildBoardViewModel(singleSnap, { scope: 'project', attentionFilter: 'question' });
    assert.deepEqual(vmOnlyQ.flatCards.map(c => c.taskId), ['t-q-pending']);
    const vmOnlyPaused = buildBoardViewModel(singleSnap, { scope: 'project', attentionFilter: 'paused' });
    assert.deepEqual(vmOnlyPaused.flatCards.map(c => c.taskId), ['t-paused']);

    // Work card: CANCELLED excluded from subtaskProgress.succeeded
    const workSnap = {
      scope: 'project',
      projectRoot: projectA,
      projectName: 'shared-repo',
      conversations: [{ id: 'conv-w', title: '多子任务工作项', projectRoot: projectA }],
      works: [
        {
          workId: 'work-cancel-test',
          conversationId: 'conv-w',
          projectRoot: projectA,
          goal: '并行子任务统计',
          roundCount: 2,
          hasDelivery: true,
          created: nowIso,
          updated: nowIso,
          rounds: [
            {
              roundNo: 1,
              runId: 'run-w-1',
              status: 'ACTIVE',
              primaryTaskId: 'wt-1',
              tasks: [
                { taskId: 'wt-1', runId: 'run-w-1', state: 'SUCCEEDED', objective: '完成项', agentId: 'codex', created: nowIso, updated: nowIso },
                { taskId: 'wt-2', runId: 'run-w-1', state: 'CANCELLED', objective: '取消项', agentId: 'codex', created: nowIso, updated: nowIso },
                { taskId: 'wt-3', runId: 'run-w-1', state: 'RUNNING', attemptState: 'PAUSED', pauseState: 'paused', objective: '暂停项', agentId: 'claude', created: nowIso, updated: nowIso },
              ],
            },
          ],
        },
      ],
      tasks: [],
    };
    const workVm = buildBoardViewModel(workSnap, { scope: 'project' });
    assert.equal(workVm.flatCards.length, 1);
    const wCard = workVm.flatCards[0];
    assert.equal(wCard.column, 'attention');
    assert.equal(wCard.attentionCategory, 'paused');
    assert.equal(wCard.targetSubtaskId, 'wt-3');
    assert.equal(wCard.subtaskProgress.succeeded, 1, 'CANCELLED subtask must not be counted in succeeded');
    assert.equal(wCard.subtaskProgress.cancelled, 1);
    assert.equal(wCard.subtaskProgress.paused, 1);
    assert.equal(wCard.subtaskProgress.total, 3);

    assert.equal(applyLiveControlEventToSnapshot(workSnap, { type: 'task.control_resumed', taskId: 'wt-3', payload: { queuedForSlot: true } }), true);
    const afterResume = buildBoardViewModel(workSnap, { scope: 'project' });
    assert.equal(afterResume.flatCards[0].column, 'running');
    assert.equal(afterResume.flatCards[0].pauseState, 'resume_waiting_slot');
    assert.equal(ATTENTION_CATEGORIES.length, 5);

    // Comprehensive counterexample tests for applyLiveControlEventToSnapshot (both top-level tasks & works.rounds.tasks):
    // 1. Old attempt question_requested must NOT revert SUCCEEDED / FAILED / CANCELLED / INTERRUPTED back to WAITING_USER_INPUT
    // 2. Old attempt control_paused / control_pause_requested must NOT pause a newer RUNNING attempt
    // 3. Mismatched runId must be rejected on both top-level tasks and works.rounds.tasks (including round.runId fallback)
    // 4. Mismatched questionId on question_answered must be rejected
    // 5. Current question_answered with queuedForSlot:false immediately resumes to RUNNING (NOT answeredWaitingSlot!)
    // 6. Current question_answered with queuedForSlot:true marks answeredWaitingSlot:true (已答复 · 等空位)
    // 7. question_answered missing queuedForSlot returns false so authoritative snapshot refresh handles it
    const makeTaskFixture = (overrides = {}) => ({
      taskId: 'ce-t1',
      runId: 'ce-run-1',
      conversationId: 'conv-ce',
      projectRoot: projectA,
      state: 'RUNNING',
      attemptId: 'att-2',
      attemptState: 'RUNNING',
      pauseState: 'none',
      pendingQuestion: null,
      answeredWaitingSlot: false,
      waitingReason: null,
      objective: '反例验证任务',
      agentId: 'codex',
      created: nowIso,
      updated: nowIso,
      isLatestRun: true,
      ...overrides,
    });

    const ceSnap = {
      scope: 'project',
      projectRoot: projectA,
      projectName: 'shared-repo',
      conversations: [{ id: 'conv-ce', title: '反例会话', projectRoot: projectA }],
      tasks: [
        makeTaskFixture({ taskId: 'ce-done', state: 'SUCCEEDED', attemptId: 'att-2', attemptState: 'SUCCEEDED', endedAt: nowIso }),
        makeTaskFixture({ taskId: 'ce-running', state: 'RUNNING', attemptId: 'att-2', attemptState: 'RUNNING', pauseState: 'none' }),
        makeTaskFixture({
          taskId: 'ce-q-immediate',
          state: 'WAITING_USER_INPUT',
          attemptId: 'att-3',
          attemptState: 'WAITING_USER_INPUT',
          pendingQuestion: { id: 'q-cur', question: '确认继续？', askedAt: nowIso },
        }),
        makeTaskFixture({
          taskId: 'ce-q-queued',
          state: 'WAITING_USER_INPUT',
          attemptId: 'att-4',
          attemptState: 'WAITING_USER_INPUT',
          pendingQuestion: { id: 'q-queue', question: '排队问题？', askedAt: nowIso },
        }),
      ],
      works: [
        {
          workId: 'ce-work',
          conversationId: 'conv-ce',
          projectRoot: projectA,
          goal: '反例工作项',
          roundCount: 2,
          hasDelivery: false,
          created: nowIso,
          updated: nowIso,
          rounds: [
            {
              roundNo: 1,
              runId: 'ce-run-1',
              status: 'ACTIVE',
              primaryTaskId: 'ce-running',
              tasks: [
                // Omit rt.runId intentionally to verify round.runId fallback guard!
                { taskId: 'ce-done', state: 'SUCCEEDED', attemptId: 'att-2', attemptState: 'SUCCEEDED', pauseState: 'none', pendingQuestion: null, answeredWaitingSlot: false, objective: '完成项', agentId: 'codex', created: nowIso, updated: nowIso },
                { taskId: 'ce-running', state: 'RUNNING', attemptId: 'att-2', attemptState: 'RUNNING', pauseState: 'none', pendingQuestion: null, answeredWaitingSlot: false, objective: '新attempt运行中', agentId: 'codex', created: nowIso, updated: nowIso },
                { taskId: 'ce-q-immediate', state: 'WAITING_USER_INPUT', attemptId: 'att-3', attemptState: 'WAITING_USER_INPUT', pauseState: 'none', pendingQuestion: { id: 'q-cur', question: '确认继续？', askedAt: nowIso }, answeredWaitingSlot: false, objective: '即时答复项', agentId: 'codex', created: nowIso, updated: nowIso },
              ],
            },
          ],
        },
      ],
    };

    // (1) Stale question_requested on SUCCEEDED task -> rejected on both top-level & works.rounds.tasks
    assert.equal(
      applyLiveControlEventToSnapshot(ceSnap, {
        type: 'task.question_requested',
        runId: 'ce-run-1',
        taskId: 'ce-done',
        attemptId: 'att-1',
        payload: { questionId: 'q-old', question: '过期提问' },
      }),
      false,
    );
    assert.equal(ceSnap.tasks[0].state, 'SUCCEEDED');
    assert.equal(ceSnap.tasks[0].pendingQuestion, null);
    assert.equal(ceSnap.works[0].rounds[0].tasks[0].state, 'SUCCEEDED');

    // (2) Stale attempt control_paused & control_pause_requested on newer RUNNING attempt -> rejected
    assert.equal(
      applyLiveControlEventToSnapshot(ceSnap, {
        type: 'task.control_paused',
        runId: 'ce-run-1',
        taskId: 'ce-running',
        attemptId: 'att-1',
        payload: { attemptId: 'att-1' },
      }),
      false,
    );
    assert.equal(
      applyLiveControlEventToSnapshot(ceSnap, {
        type: 'task.control_pause_requested',
        runId: 'ce-run-1',
        taskId: 'ce-running',
        attemptId: 'att-1',
        payload: { attemptId: 'att-1' },
      }),
      false,
    );
    assert.equal(ceSnap.tasks[1].attemptState, 'RUNNING');
    assert.equal(ceSnap.tasks[1].pauseState, 'none');
    assert.equal(ceSnap.works[0].rounds[0].tasks[1].attemptState, 'RUNNING');
    assert.equal(ceSnap.works[0].rounds[0].tasks[1].pauseState, 'none');

    // (3) Wrong runId -> rejected on both top-level & round.runId fallback
    assert.equal(
      applyLiveControlEventToSnapshot(ceSnap, {
        type: 'task.control_paused',
        runId: 'ce-run-WRONG',
        taskId: 'ce-running',
        attemptId: 'att-2',
      }),
      false,
    );
    assert.equal(ceSnap.tasks[1].pauseState, 'none');
    assert.equal(ceSnap.works[0].rounds[0].tasks[1].pauseState, 'none');

    // (4) Wrong questionId on task.question_answered -> rejected, current question intact
    assert.equal(
      applyLiveControlEventToSnapshot(ceSnap, {
        type: 'task.question_answered',
        runId: 'ce-run-1',
        taskId: 'ce-q-immediate',
        attemptId: 'att-3',
        payload: { questionId: 'q-OTHER', queuedForSlot: false },
      }),
      false,
    );
    assert.equal(ceSnap.tasks[2].state, 'WAITING_USER_INPUT');
    assert.equal(ceSnap.tasks[2].pendingQuestion?.id, 'q-cur');

    // (5) Missing queuedForSlot on task.question_answered -> returns false (defers to snapshot refresh without fabricating waiting slot)
    assert.equal(
      applyLiveControlEventToSnapshot(ceSnap, {
        type: 'task.question_answered',
        runId: 'ce-run-1',
        taskId: 'ce-q-immediate',
        attemptId: 'att-3',
        payload: { questionId: 'q-cur' },
      }),
      false,
    );
    assert.equal(ceSnap.tasks[2].answeredWaitingSlot, false);

    // (6) Immediate answer (queuedForSlot: false) -> resumes to RUNNING on BOTH top-level & works.rounds.tasks (NOT answeredWaitingSlot!)
    assert.equal(
      applyLiveControlEventToSnapshot(ceSnap, {
        type: 'task.question_answered',
        runId: 'ce-run-1',
        taskId: 'ce-q-immediate',
        attemptId: 'att-3',
        payload: { questionId: 'q-cur', queuedForSlot: false },
      }),
      true,
    );
    assert.equal(ceSnap.tasks[2].state, 'RUNNING');
    assert.equal(ceSnap.tasks[2].attemptState, 'RUNNING');
    assert.equal(ceSnap.tasks[2].pendingQuestion, null);
    assert.equal(ceSnap.tasks[2].answeredWaitingSlot, false);
    assert.equal(ceSnap.works[0].rounds[0].tasks[2].state, 'RUNNING');
    assert.equal(ceSnap.works[0].rounds[0].tasks[2].answeredWaitingSlot, false);

    // Verify board view model classifies immediate-resumed task as actively ticking running (NOT 已答复 · 等空位)
    const immediateVm = buildBoardViewModel({ ...ceSnap, works: [] }, { scope: 'project' });
    const immediateCard = immediateVm.flatCards.find(c => c.taskId === 'ce-q-immediate');
    assert.equal(immediateCard.column, 'running');
    assert.equal(immediateCard.isAnsweredWaitingSlot, false);
    assert.equal(immediateCard.isTickingRunning, true);
    assert.notEqual(immediateCard.badgeText, '已答复 · 等空位');

    // (7) Queued answer (queuedForSlot: true) -> stays WAITING_USER_INPUT with answeredWaitingSlot:true (已答复 · 等空位)
    assert.equal(
      applyLiveControlEventToSnapshot(ceSnap, {
        type: 'task.question_answered',
        runId: 'ce-run-1',
        taskId: 'ce-q-queued',
        attemptId: 'att-4',
        payload: { questionId: 'q-queue', queuedForSlot: true },
      }),
      true,
    );
    assert.equal(ceSnap.tasks[3].state, 'WAITING_USER_INPUT');
    assert.equal(ceSnap.tasks[3].pendingQuestion, null);
    assert.equal(ceSnap.tasks[3].answeredWaitingSlot, true);
    const queuedVm = buildBoardViewModel({ ...ceSnap, works: [] }, { scope: 'project' });
    const queuedCard = queuedVm.flatCards.find(c => c.taskId === 'ce-q-queued');
    assert.equal(queuedCard.column, 'running');
    assert.equal(queuedCard.isAnsweredWaitingSlot, true);
    assert.equal(queuedCard.isTickingRunning, false);
    assert.equal(queuedCard.badgeText, '已答复 · 等空位');
  } finally {
    store.db.close();
    await removeTempDir(tmpDir);
  }
});

test('U7.3 Board: real Electron E2E — attention bar, jump precision, same-basename async race, live updates & screenshots', async () => {
  const screenshotDir = String(process.env.SAVE_U73_SCREENSHOTS || '').trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const tmpRoot = await mkdtemp(path.join(resolveTestTempRoot(), 'orca-u73-e2e-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const userDataDir = path.join(tmpRoot, 'user-data');
  // Two DIFFERENT projects with the EXACT SAME basename "shared-repo"
  const projectA = path.join(tmpRoot, 'dir-alpha', 'shared-repo');
  const projectB = path.join(tmpRoot, 'dir-beta', 'shared-repo');
  await mkdir(fakeHome, { recursive: true });
  await mkdir(userDataDir, { recursive: true });
  initTempGitRepo(projectA, { 'README.md': '# Project Alpha shared-repo\n' });
  initTempGitRepo(projectB, { 'README.md': '# Project Beta shared-repo\n' });

  await writeFile(path.join(userDataDir, 'settings.json'), JSON.stringify({
    recentProjects: [projectA, projectB],
    activeProjectRoot: projectA,
    theme: 'dark',
    inspectorOpen: false,
  }, null, 2));

  const cdpPort = await getFreePort();
  const env = buildElectronTestEnv({
    userDataDir,
    projectRoot: projectA,
    extraEnv: { HOME: fakeHome },
  });
  const child = spawnElectron(cdpPort, env, APP_ROOT);

  let cdp = null;
  const metrics = {
    viewports: {},
    benchmark: {},
  };

  try {
    const target = await waitForPageTarget(cdpPort, 20000);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const ready = await waitForBootReady(
      cdp,
      'Boolean(window.desktop && document.querySelector(".plugin-view-btn[data-plugin-id=\\"task-board\\"]"))',
      { timeoutMs: 20000 },
    );
    assert.ok(ready, 'Electron app did not finish booting with task-board plugin view');

    // Seed live U7 tasks into SQLite AFTER boot (so recoverInterrupted has already finished)
    const dbPath = path.join(userDataDir, 'super-agent.sqlite');
    const store = new TaskStore(dbPath);
    const convA1 = randomUUID();
    const convA2 = randomUUID();
    const convB1 = randomUUID();

    let runA1Id;
    let taskQuestionId;
    let taskPausedId;
    let taskApprovalId;
    let approvalA1Id;
    let taskRunningId;
    let taskAnsweredWaitId;
    let taskPauseReqId;
    let taskFailedId;
    let taskCancelledId;
    let taskDoneId;

    try {
      store.upsertConversation({ id: convA1, title: 'U7.3 看板联调与状态机', projectRoot: projectA });
      store.addMessage({ conversationId: convA1, runId: null, role: 'user', content: '执行 U7.3 看板联调与状态机验证' });
      const recA1 = store.record('U7.3 看板联调与状态机', [
        { id: 't_q', agentId: 'codex', agent: 'Codex', roleName: '后端开发', kind: 'execute', mode: 'workspace-write', objective: '确认生产回滚策略（待答复）', acceptance: 'ok', dependsOn: [] },
        { id: 't_p', agentId: 'claude', agent: 'Claude', roleName: '前端开发', kind: 'execute', mode: 'workspace-write', objective: '重构事件总线并补单测（已暂停）', acceptance: 'ok', dependsOn: [] },
        { id: 't_ap', agentId: 'codex', agent: 'Codex', roleName: '发布工程', kind: 'execute', mode: 'workspace-write', objective: '调整部署白名单（需人工审批）', acceptance: 'ok', dependsOn: [] },
        { id: 't_run', agentId: 'codex', agent: 'Codex', roleName: 'QA 验证', kind: 'execute', mode: 'workspace-write', objective: '执行端到端集成测试套件', acceptance: 'ok', dependsOn: [] },
        { id: 't_ans', agentId: 'claude', agent: 'Claude', roleName: '前端开发', kind: 'execute', mode: 'workspace-write', objective: '已答复等待槽位继续的构建任务', acceptance: 'ok', dependsOn: [] },
        { id: 't_preq', agentId: 'codex', agent: 'Codex', roleName: '代码审查', kind: 'review', mode: 'read-only', objective: '已请求暂停仍在收尾的审查任务', acceptance: 'ok', dependsOn: [] },
        { id: 't_fail', agentId: 'claude', agent: 'Claude', roleName: '文档工程', kind: 'execute', mode: 'workspace-write', objective: '同步国际化文案失败', acceptance: 'ok', dependsOn: [] },
        { id: 't_can', agentId: 'codex', agent: 'Codex', roleName: '实验开发', kind: 'execute', mode: 'workspace-write', objective: '已取消的临时实验任务', acceptance: 'ok', dependsOn: [] },
        { id: 't_ok', agentId: 'codex', agent: 'Codex', roleName: '测试工程', kind: 'execute', mode: 'workspace-write', objective: '补齐看板指标校验脚本', acceptance: 'ok', dependsOn: [] },
      ], null, { conversation: convA1, projectRoot: projectA, workflowMode: 'orchestration' });

      runA1Id = recA1[0].runId;
      [
        taskQuestionId,
        taskPausedId,
        taskApprovalId,
        taskRunningId,
        taskAnsweredWaitId,
        taskPauseReqId,
        taskFailedId,
        taskCancelledId,
        taskDoneId,
      ] = recA1.map(r => r.taskId);

      // 1. 待答复
      const attQ = store.startAttempt(taskQuestionId, { maxConcurrency: 20 });
      store.event(taskQuestionId, attQ.attemptId, 'message.delta', { text: '已分析变更影响面，需要你确认回滚前是否自动备份。' });
      store.createTaskQuestion({
        runId: runA1Id,
        taskId: taskQuestionId,
        attemptId: attQ.attemptId,
        requestId: 'req-e2e-q1',
        question: '回滚前是否需要自动备份当前快照？',
        context: '回滚前确认',
      });

      // 2. 已暂停
      const attP = store.startAttempt(taskPausedId, { maxConcurrency: 20 });
      store.event(taskPausedId, attP.attemptId, 'message.delta', { text: '已完成第一阶段重构并在安全点暂停。' });
      store.pauseAttempt({ taskId: taskPausedId, attemptId: attP.attemptId });

      // 3. 需审批
      const attAp = store.startAttempt(taskApprovalId, { maxConcurrency: 20 });
      const ap = store.createApproval({
        runId: runA1Id,
        taskId: taskApprovalId,
        attemptId: attAp.attemptId,
        kind: 'tool_permission',
        title: '申请修改 deploy/allowlist.json',
        description: '写入生产部署白名单配置',
        payload: { command: 'edit deploy/allowlist.json' },
      });
      approvalA1Id = ap.id;

      // 4. 运行中
      const attRun = store.startAttempt(taskRunningId, { maxConcurrency: 20 });
      store.event(taskRunningId, attRun.attemptId, 'tool.started', {
        toolName: 'run_tests',
        toolCallId: 'tc-run-1',
        phase: 'started',
      });

      // 5. 已答复等空位
      const attAns = store.startAttempt(taskAnsweredWaitId, { maxConcurrency: 20 });
      const qAns = store.createTaskQuestion({
        runId: runA1Id,
        taskId: taskAnsweredWaitId,
        attemptId: attAns.attemptId,
        requestId: 'req-e2e-q2',
        question: '是否保留暗色主题高对比度？',
      });
      store.answerTaskQuestion({
        questionId: qAns.id,
        answer: '保留',
        conversationId: convA1,
        runId: runA1Id,
        taskId: taskAnsweredWaitId,
        maxConcurrency: 0,
      });

      // 6. 已请求暂停仍在收尾
      const attPReq = store.startAttempt(taskPauseReqId, { maxConcurrency: 20 });
      store.event(taskPauseReqId, attPReq.attemptId, 'task.control_pause_requested', { reason: 'user_requested' });

      // 7. 失败
      const attFail = store.startAttempt(taskFailedId, { maxConcurrency: 20 });
      store.finish(taskFailedId, attFail.attemptId, 'FAILED', 'i18n schema validation failed');

      // 8. 已取消
      const attCan = store.startAttempt(taskCancelledId, { maxConcurrency: 20 });
      store.finish(taskCancelledId, attCan.attemptId, 'CANCELLED', '不再需要');

      // 9. 今日完成
      const attOk = store.startAttempt(taskDoneId, { maxConcurrency: 20 });
      store.finish(taskDoneId, attOk.attemptId, 'SUCCEEDED', '已完成校验脚本');

      // Conv A2: 待人工验收 (Delivery pending)
      store.upsertConversation({ id: convA2, title: 'API 文档交付验收', projectRoot: projectA });
      store.addMessage({ conversationId: convA2, runId: null, role: 'user', content: '生成 OpenAPI 变更说明' });
      const recA2 = store.record('生成 OpenAPI 变更说明', [
        { id: 'a2_1', agentId: 'claude', agent: 'Claude', roleName: '文档工程', kind: 'execute', mode: 'workspace-write', objective: '生成 OpenAPI 变更说明', acceptance: 'ok', dependsOn: [] },
      ], null, { conversation: convA2, projectRoot: projectA, workflowMode: 'orchestration' });
      const attA2 = store.startAttempt(recA2[0].taskId, { maxConcurrency: 20 });
      store.finish(recA2[0].taskId, attA2.attemptId, 'SUCCEEDED', '文档已生成');
      store.ensureDeliveryForRun(recA2[0].runId, {
        title: 'API 文档交付',
        summary: '已完成 12 个接口的 OpenAPI 变更说明，请验收。',
      });

      // Conv B1: Project B with IDENTICAL basename "shared-repo"
      store.upsertConversation({ id: convB1, title: 'ProjectB 独立任务会话', projectRoot: projectB });
      store.addMessage({ conversationId: convB1, runId: null, role: 'user', content: '执行 Project B 独占任务' });
      store.record('Project B 独占任务', [
        { id: 'pb1', agentId: 'codex', agent: 'Codex', roleName: '开发', kind: 'execute', mode: 'workspace-write', objective: '仅属于 Project B (dir-beta/shared-repo) 的独占任务', acceptance: 'ok', dependsOn: [] },
      ], null, { conversation: convB1, projectRoot: projectB, workflowMode: 'orchestration' });
    } finally {
      store.db.close();
    }

    // Reload page cleanly so sidebar hydrates the conversations we seeded, then open Task Board
    await cdp.send('Page.reload');
    const reloaded = await waitForBootReady(
      cdp,
      `Boolean(
        document.readyState === 'complete' &&
        typeof window.desktop?.getTaskSnapshot === 'function' &&
        document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]') &&
        document.querySelectorAll('#threads .thread-row').length >= 2
      )`,
      { timeoutMs: 20000 },
    );
    assert.ok(reloaded, `Page reload did not finish booting (errors=${JSON.stringify(cdp.consoleErrors)}, exc=${JSON.stringify(cdp.exceptions)})`);

    await cdp.eval(`(() => {
      const btn = document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]');
      if (btn) btn.click();
    })()`);

    const mounted = await cdp.eval(`(async () => {
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        const root = document.querySelector('#view-plugin-host .tb-root');
        const cards = root ? root.querySelectorAll('.tb-card') : [];
        if (root && cards.length >= 9) {
          return {
            ok: true,
            cardCount: cards.length,
            todayText: root.querySelector('.tb-today-stat')?.textContent || '',
            attnTitle: root.querySelector('.tb-attention-bar-title')?.textContent || '',
            attnPills: [...root.querySelectorAll('.tb-attn-pill')].map(p => ({
              cat: p.dataset.attentionFilter,
              text: p.textContent,
            })),
            cards: [...cards].map(c => ({
              taskId: c.dataset.taskId,
              col: c.dataset.column,
              badge: c.querySelector('.tb-badge')?.textContent || '',
              attnCat: c.dataset.attentionCategory || '',
              pauseState: c.dataset.pauseState || '',
              cancelled: c.dataset.cancelled || '',
              cta: c.querySelector('.tb-card-cta-btn:not(.hidden)')?.textContent || '',
              time: c.querySelector('.tb-card-time')?.textContent || '',
              hasPulseDot: Boolean(c.querySelector('.tb-card-time .tb-time-dot')),
            })),
          };
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return {
        ok: false,
        count: document.querySelectorAll('.tb-card').length,
        hostHtml: document.querySelector('#view-plugin-host')?.textContent?.slice(0, 300) || 'no-host',
        hostClass: document.querySelector('#view-plugin-host')?.className || '',
      };
    })()`);
    assert.equal(mounted.ok, true, `Task board failed to mount seeded cards: ${JSON.stringify(mounted)}, consoleErrors=${JSON.stringify(cdp.consoleErrors)}, exceptions=${JSON.stringify(cdp.exceptions)}`);

    // Verify CANCELLED is NOT counted in "今日完成"
    assert.equal(mounted.todayText, '今日完成 1', `今日完成 must exclude CANCELLED (got ${mounted.todayText})`);

    const cardByTask = new Map(mounted.cards.map(c => [c.taskId, c]));
    assert.equal(cardByTask.get(taskQuestionId)?.col, 'attention');
    assert.equal(cardByTask.get(taskQuestionId)?.badge, '待答复');
    assert.equal(cardByTask.get(taskQuestionId)?.cta, '前往答复');
    assert.equal(cardByTask.get(taskQuestionId)?.hasPulseDot, false);

    assert.equal(cardByTask.get(taskPausedId)?.col, 'attention');
    assert.equal(cardByTask.get(taskPausedId)?.badge, '已暂停');
    assert.equal(cardByTask.get(taskPausedId)?.cta, '去继续');
    assert.equal(cardByTask.get(taskPausedId)?.hasPulseDot, false);

    assert.equal(cardByTask.get(taskAnsweredWaitId)?.col, 'running');
    assert.equal(cardByTask.get(taskAnsweredWaitId)?.badge, '已答复 · 等空位');
    assert.equal(cardByTask.get(taskAnsweredWaitId)?.hasPulseDot, false);

    assert.equal(cardByTask.get(taskPauseReqId)?.col, 'running');
    assert.equal(cardByTask.get(taskPauseReqId)?.badge, '已请求暂停');
    assert.equal(cardByTask.get(taskPauseReqId)?.hasPulseDot, true);

    assert.equal(cardByTask.get(taskApprovalId)?.col, 'attention');
    assert.equal(cardByTask.get(taskApprovalId)?.badge, '人工审批');
    assert.equal(cardByTask.get(taskApprovalId)?.cta, '去审批');

    assert.equal(cardByTask.get(taskFailedId)?.col, 'attention');
    assert.equal(cardByTask.get(taskCancelledId)?.col, 'done');
    assert.equal(cardByTask.get(taskCancelledId)?.badge, '已取消');
    assert.equal(cardByTask.get(taskCancelledId)?.cancelled, 'true');
    assert.equal(cardByTask.get(taskDoneId)?.col, 'done');

    const pillCats = mounted.attnPills.map(p => p.cat).sort();
    assert.deepEqual(pillCats, ['acceptance', 'approval', 'failed', 'paused', 'question']);

    // Viewport & theme screenshots + layout assertions
    async function inspectViewport(name, { width, height, theme, dualSidebar = false, listMode = false, filterCat = null }) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      const stats = await cdp.eval(`(async () => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        const sidebar = document.querySelector('#sidebar, .sidebar');
        if (sidebar) sidebar.classList.toggle('collapsed', ${JSON.stringify(!dualSidebar)});
        const modeBtn = document.querySelector(${JSON.stringify(listMode ? '.tb-seg-btn[data-view-mode="list"]' : '.tb-seg-btn[data-view-mode="board"]')});
        if (modeBtn && !modeBtn.classList.contains('active')) modeBtn.click();
        const clearBtn = document.querySelector('.tb-attn-clear:not(.hidden)');
        if (clearBtn) clearBtn.click();
        if (${JSON.stringify(Boolean(filterCat))}) {
          const pill = document.querySelector('.tb-attn-pill[data-attention-filter=${JSON.stringify(filterCat || '')}]');
          if (pill) pill.click();
        }
        await new Promise(r => setTimeout(r, 240));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const root = document.querySelector('.tb-root');
        const rootRect = root.getBoundingClientRect();
        const header = root.querySelector('.tb-header');
        const toolbar = root.querySelector('.tb-toolbar');
        const attnBar = root.querySelector('.tb-attention-bar');
        const listWrap = root.querySelector('.tb-list-wrap:not(.hidden)');
        const interactive = [...root.querySelectorAll('.tb-header button, .tb-toolbar button, .tb-toolbar select, .tb-attention-bar button')].filter(el => el.offsetParent !== null);
        let clipped = 0;
        for (const el of interactive) {
          const r = el.getBoundingClientRect();
          if (r.right > rootRect.right + 2 || r.left < rootRect.left - 2) clipped += 1;
        }
        return {
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          tbOverflowX: root.scrollWidth > root.clientWidth + 1,
          listOverflowX: listWrap ? (listWrap.scrollWidth > listWrap.clientWidth + 1) : false,
          clippedControls: clipped,
          headerH: Math.round(header.getBoundingClientRect().height),
          toolbarH: Math.round(toolbar.getBoundingClientRect().height),
          attnBarH: attnBar && !attnBar.classList.contains('hidden') ? Math.round(attnBar.getBoundingClientRect().height) : 0,
          visibleCards: root.querySelectorAll('.tb-card, .tb-list-row').length,
        };
      })()`);
      assert.equal(stats.overflowX, false, `${name}: document overflowX must be false`);
      assert.equal(stats.tbOverflowX, false, `${name}: .tb-root overflowX must be false`);
      if (listMode) {
        assert.equal(stats.listOverflowX, false, `${name}: .tb-list-wrap must not horizontally clip actions`);
      }
      assert.equal(stats.clippedControls, 0, `${name}: clippedControls must be 0 (got ${stats.clippedControls})`);
      metrics.viewports[name] = stats;

      if (screenshotDir) {
        await cdp.screenshot(path.join(screenshotDir, `${name}.png`));
      }
    }

    await inspectViewport('board-920-dark', { width: 920, height: 780, theme: 'dark', dualSidebar: false });
    await inspectViewport('board-1100-dual-light', { width: 1100, height: 800, theme: 'light', dualSidebar: true });
    await inspectViewport('board-1280-dark', { width: 1280, height: 840, theme: 'dark', dualSidebar: true });
    await inspectViewport('board-1440-light', { width: 1440, height: 900, theme: 'light', dualSidebar: true });
    await inspectViewport('board-1280-attention-filter-dark', { width: 1280, height: 840, theme: 'dark', dualSidebar: true, filterCat: 'question' });
    await inspectViewport('board-1280-list-light', { width: 1280, height: 840, theme: 'light', dualSidebar: true, listMode: true });

    // Restore board mode & clear attention filter
    await cdp.eval(`(() => {
      document.querySelector('.tb-seg-btn[data-view-mode="board"]')?.click();
      document.querySelector('.tb-attn-clear:not(.hidden)')?.click();
    })()`);

    // Attention category filter + Escape + Arrow keyboard navigation
    const filterAndKeyRes = await cdp.eval(`(async () => {
      const qPill = document.querySelector('.tb-attn-pill[data-attention-filter="question"]');
      qPill.click();
      await new Promise(r => requestAnimationFrame(r));
      const onlyQCards = [...document.querySelectorAll('.tb-card')].map(c => c.dataset.taskId);

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => requestAnimationFrame(r));
      const afterEscCount = document.querySelectorAll('.tb-card').length;

      const firstCard = document.querySelector('.tb-column[data-column="attention"] .tb-card');
      firstCard.focus();
      const firstKey = firstCard.dataset.cardKey;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      const secondKey = document.activeElement?.dataset?.cardKey || '';
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      const rightCol = document.activeElement?.dataset?.column || '';
      return { onlyQCards, afterEscCount, firstKey, secondKey, rightCol };
    })()`);
    assert.deepEqual(filterAndKeyRes.onlyQCards, [taskQuestionId]);
    assert.ok(filterAndKeyRes.afterEscCount >= 9, 'Escape must clear attention filter and restore cards');
    assert.notEqual(filterAndKeyRes.secondKey, filterAndKeyRes.firstKey, 'ArrowDown must move focus to next card');
    assert.notEqual(filterAndKeyRes.rightCol, 'attention', 'ArrowRight must move focus to adjacent column');

    // One-click jump from 待答复 card -> directly opens U6 reader on exact task
    const jumpQuestionRes = await cdp.eval(`(async () => {
      const btn = document.querySelector('.tb-card[data-task-id=${JSON.stringify(taskQuestionId)}] .tb-card-cta-btn');
      btn.click();
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const reader = document.querySelector('#agent-thread-reader');
        if (reader && !reader.classList.contains('hidden') && reader.dataset.taskId === ${JSON.stringify(taskQuestionId)}) {
          return { ok: true, taskId: reader.dataset.taskId, runId: reader.dataset.runId || '' };
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return {
        ok: false,
        readerHidden: document.querySelector('#agent-thread-reader')?.classList.contains('hidden'),
        readerTaskId: document.querySelector('#agent-thread-reader')?.dataset?.taskId || '',
      };
    })()`);
    assert.equal(jumpQuestionRes.ok, true, `Clicking 待答复 CTA must open U6 reader on exact task: ${JSON.stringify(jumpQuestionRes)}`);

    // One-click jump from 已暂停 card -> directly opens U6 reader on exact paused task
    const jumpPausedRes = await cdp.eval(`(async () => {
      document.querySelector('.plugin-view-btn[data-plugin-id="task-board"]')?.click();
      const deadline1 = Date.now() + 6000;
      while (Date.now() < deadline1) {
        if (document.querySelector('.tb-card[data-task-id=${JSON.stringify(taskPausedId)}] .tb-card-cta-btn')) break;
        await new Promise(r => setTimeout(r, 60));
      }
      document.querySelector('.tb-card[data-task-id=${JSON.stringify(taskPausedId)}] .tb-card-cta-btn').click();
      const deadline2 = Date.now() + 8000;
      while (Date.now() < deadline2) {
        const reader = document.querySelector('#agent-thread-reader');
        if (reader && !reader.classList.contains('hidden') && reader.dataset.taskId === ${JSON.stringify(taskPausedId)}) {
          return { ok: true, taskId: reader.dataset.taskId };
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return { ok: false, taskId: document.querySelector('#agent-thread-reader')?.dataset?.taskId || '' };
    })()`);
    assert.equal(jumpPausedRes.ok, true, `Clicking 已暂停 CTA must open U6 reader on exact paused task: ${JSON.stringify(jumpPausedRes)}`);

    // One-click jump from 需审批 card -> neutral focus on exact approval row, NEVER triggers approval
    const jumpApprovalRes = await cdp.eval(`(async () => {
      document.querySelector('.plugin-view-btn[data-plugin-id="task-board"]')?.click();
      const deadline1 = Date.now() + 6000;
      while (Date.now() < deadline1) {
        if (document.querySelector('.tb-card[data-task-id=${JSON.stringify(taskApprovalId)}] .tb-card-cta-btn')) break;
        await new Promise(r => setTimeout(r, 60));
      }
      document.querySelector('.tb-card[data-task-id=${JSON.stringify(taskApprovalId)}] .tb-card-cta-btn').click();
      const deadline2 = Date.now() + 8000;
      while (Date.now() < deadline2) {
        const row = document.querySelector('.exec-approval-row[data-approval-key="ap:' + ${JSON.stringify(approvalA1Id)} + '"]');
        if (row && row.classList.contains('just-focused')) {
          const ae = document.activeElement;
          const focusedIsButton = ae?.tagName === 'BUTTON';
          const focusedInsideTarget = Boolean(ae && row.contains(ae));
          const runAfter = await window.desktop.getRun(${JSON.stringify(runA1Id)});
          const apAfter = (runAfter?.approvals || []).find(a => a.id === ${JSON.stringify(approvalA1Id)});
          return {
            ok: true,
            decisionAfterJump: apAfter?.decision || '',
            focusedIsButton,
            focusedInsideTarget,
          };
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return {
        ok: false,
        rows: [...document.querySelectorAll('.exec-approval-row')].map(r => r.dataset.approvalKey),
      };
    })()`);
    assert.equal(jumpApprovalRes.ok, true, `Approval jump must focus exact approval row: ${JSON.stringify(jumpApprovalRes)}`);
    assert.equal(jumpApprovalRes.decisionAfterJump, 'pending', 'Approval jump must NEVER trigger approval resolution');
    assert.equal(jumpApprovalRes.focusedIsButton, false, 'Approval jump must land on neutral summary container, NOT approve button');
    assert.equal(jumpApprovalRes.focusedInsideTarget, true);

    // Real Electron project switch between TWO same-basename projects ("dir-alpha/shared-repo" -> "dir-beta/shared-repo")
    const realSwitchRes = await cdp.eval(`(async () => {
      document.querySelector('.plugin-view-btn[data-plugin-id="task-board"]')?.click();
      await new Promise(r => setTimeout(r, 200));
      const infoB = await window.desktop.selectRecentProject(${JSON.stringify(projectB)});
      await applyProjectSwitchResult(infoB, { bindToCurrentDraft: false });
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const texts = [...document.querySelectorAll('#view-plugin-host .tb-card-objective')].map(e => e.textContent);
        if (texts.length > 0 && texts.some(t => t.includes('Project B')) && !texts.some(t => t.includes('确认生产回滚策略'))) {
          return { ok: true, texts };
        }
        await new Promise(r => setTimeout(r, 60));
      }
      return { ok: false, texts: [...document.querySelectorAll('#view-plugin-host .tb-card-objective')].map(e => e.textContent) };
    })()`);
    assert.equal(realSwitchRes.ok, true, `Real switch to same-basename Project B must isolate tasks cleanly: ${JSON.stringify(realSwitchRes)}`);

    // Deterministic live-DOM harness inside Chromium mounting real view.mjs:
    // covers async stale snapshot race (same-basename projects + conv switch),
    // 45-card render + 20x live tool burst DOM/focus/scroll reuse, list row reuse,
    // and bulk-approve target-bound confirmation protection (A->B swap, filter change, exclusions, normal path).
    const raceAndPerfRes = await cdp.eval(`(async () => {
      const mod = await import('../plugins/task-board/view.mjs');
      const hostEl = document.createElement('div');
      hostEl.id = 'u73-live-harness';
      hostEl.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;background:var(--bg-app);';
      document.body.append(hostEl);

      const listeners = new Set();
      let ctx = {
        projectRoot: ${JSON.stringify(projectA)},
        projectName: 'shared-repo',
        activeConversationId: 'conv-a',
        activeConversationTitle: '会话 A',
        autopilotMode: false,
      };
      const emit = evt => { for (const fn of listeners) fn(evt); };

      const snapA = {
        scope: 'project',
        projectRoot: ${JSON.stringify(projectA)},
        projectName: 'shared-repo',
        conversations: [{ id: 'conv-a', title: '会话 A', projectRoot: ${JSON.stringify(projectA)} }],
        works: [],
        tasks: [{
          taskId: 'race-a-1',
          runId: 'run-a-1',
          conversationId: 'conv-a',
          conversationTitle: '会话 A',
          projectRoot: ${JSON.stringify(projectA)},
          projectName: 'shared-repo',
          state: 'RUNNING',
          objective: '确认生产回滚策略（仅项目 A）',
          agentId: 'codex',
          created: new Date().toISOString(),
          updated: new Date().toISOString(),
          isLatestRun: true,
        }],
      };
      const snapB = {
        scope: 'project',
        projectRoot: ${JSON.stringify(projectB)},
        projectName: 'shared-repo',
        conversations: [{ id: 'conv-b', title: '会话 B', projectRoot: ${JSON.stringify(projectB)} }],
        works: [],
        tasks: [{
          taskId: 'race-b-1',
          runId: 'run-b-1',
          conversationId: 'conv-b',
          conversationTitle: '会话 B',
          projectRoot: ${JSON.stringify(projectB)},
          projectName: 'shared-repo',
          state: 'READY',
          objective: '仅属于 Project B 的目标任务',
          agentId: 'codex',
          created: new Date().toISOString(),
          updated: new Date().toISOString(),
          isLatestRun: true,
        }],
      };

      let releaseSlowA = null;
      let slowCaptured = false;
      let snapHandler = async () => snapA;
      const mutatingIpcCalls = {
        resolveApproval: 0,
        acceptDelivery: 0,
        cancelTask: 0,
        retryTask: 0,
      };

      const hostApi = {
        pluginId: 'task-board-harness',
        getContext: () => ({ ...ctx }),
        getTaskSnapshot: params => snapHandler(params),
        subscribeTaskEvents: fn => { listeners.add(fn); return () => listeners.delete(fn); },
        resolveApproval: async () => { mutatingIpcCalls.resolveApproval += 1; return { ok: true }; },
        acceptDelivery: async () => { mutatingIpcCalls.acceptDelivery += 1; return { ok: true }; },
        cancelTask: async () => { mutatingIpcCalls.cancelTask += 1; return { ok: true }; },
        retryTask: async () => { mutatingIpcCalls.retryTask += 1; return { ok: true }; },
        getRunDetail: async () => ({ run: null, tasks: [], approvals: [], deliveries: [] }),
        getTaskEvents: async () => [],
        getRunHandoffs: async () => [],
        navigateToTask: async () => true,
        navigateToSubtaskThread: async () => true,
        navigateToApproval: async () => true,
        navigateToDelivery: async () => true,
        backToWorkspace: () => {},
      };

      const viewHandle = await mod.mount(hostEl, hostApi);
      try {
        // Ensure scope is 'project'
        const projBtn = hostEl.querySelector('.tb-seg-btn[data-scope="project"]');
        if (projBtn && !projBtn.classList.contains('active')) projBtn.click();
        await new Promise(r => setTimeout(r, 80));

        // 1. Async stale snapshot race between two SAME-BASENAME projects ("shared-repo")
        snapHandler = async () => {
          if (ctx.projectRoot === ${JSON.stringify(projectA)} && !slowCaptured) {
            slowCaptured = true;
            await new Promise(resolve => { releaseSlowA = resolve; });
            return snapA;
          }
          return snapB;
        };
        hostEl.querySelector('button[data-action="refresh"]').click();
        await new Promise(r => setTimeout(r, 30));

        // Switch context to Project B (SAME basename "shared-repo"!) while Project A is still pending
        ctx = {
          ...ctx,
          projectRoot: ${JSON.stringify(projectB)},
          projectName: 'shared-repo',
          activeConversationId: 'conv-b',
          activeConversationTitle: '会话 B',
        };
        emit({ type: 'host.context_changed', context: { ...ctx } });
        await new Promise(r => setTimeout(r, 80));

        // Release slow stale Project A snapshot — MUST be discarded!
        if (releaseSlowA) releaseSlowA();
        await new Promise(r => setTimeout(r, 120));

        const raceObjectives = [...hostEl.querySelectorAll('.tb-card-objective')].map(e => e.textContent);
        const hasProjectB = raceObjectives.some(t => t.includes('Project B'));
        const leakedProjectA = raceObjectives.some(t => t.includes('确认生产回滚策略'));

        // 2. 45-card benchmark + 20x live tool.started burst in-place DOM/focus/scroll reuse + list row reuse
        const bigTasks = Array.from({ length: 45 }, (_, i) => ({
          taskId: 'bench-' + i,
          runId: 'run-bench',
          conversationId: 'conv-b',
          conversationTitle: '45卡基准会话',
          projectRoot: ${JSON.stringify(projectB)},
          projectName: 'shared-repo',
          state: i % 5 === 0 ? 'RUNNING' : (i % 5 === 1 ? 'FAILED' : 'SUCCEEDED'),
          objective: '压力测试任务 #' + (i + 1),
          agentId: i % 2 === 0 ? 'codex' : 'claude',
          created: new Date().toISOString(),
          updated: new Date().toISOString(),
          endedAt: i % 5 > 1 ? new Date().toISOString() : null,
          isLatestRun: true,
        }));
        snapHandler = async () => ({
          scope: 'project',
          projectRoot: ${JSON.stringify(projectB)},
          projectName: 'shared-repo',
          conversations: [{ id: 'conv-b', title: '45卡基准会话', projectRoot: ${JSON.stringify(projectB)} }],
          works: [],
          tasks: bigTasks,
        });
        const tStart = performance.now();
        hostEl.querySelector('button[data-action="refresh"]').click();
        const deadline2 = Date.now() + 4000;
        while (Date.now() < deadline2) {
          if (hostEl.querySelectorAll('.tb-card[data-task-id^="bench-"]').length >= 20) break;
          await new Promise(r => setTimeout(r, 10));
        }
        const benchRenderMs = Math.round((performance.now() - tStart) * 10) / 10;

        const refCard = hostEl.querySelector('.tb-card[data-task-id="bench-0"]');
        const runList = hostEl.querySelector('.tb-column[data-column="running"] .tb-column-list');
        refCard.focus({ preventScroll: true });
        runList.scrollTop = 36;
        const savedScroll = runList.scrollTop;

        const tLiveStart = performance.now();
        for (let k = 0; k < 20; k += 1) {
          emit({
            type: 'tool.started',
            taskId: 'bench-0',
            payload: { toolName: 'grep_search_' + k },
          });
        }
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const liveToolMs = Math.round((performance.now() - tLiveStart) * 10) / 10;
        const liveActionText = refCard.querySelector('.tb-action-val')?.textContent || '';
        const reusedAfterTool = hostEl.querySelector('.tb-card[data-task-id="bench-0"]') === refCard;
        const focusAfterTool = document.activeElement === refCard;
        const scrollAfterTool = runList.scrollTop === savedScroll;

        // List view DOM row reuse
        hostEl.querySelector('.tb-seg-btn[data-view-mode="list"]').click();
        await new Promise(r => requestAnimationFrame(r));
        const refRow = hostEl.querySelector('.tb-list-row[data-task-id="bench-0"]');
        hostEl.querySelector('button[data-action="refresh"]').click();
        await new Promise(r => setTimeout(r, 80));
        const reusedListRow = hostEl.querySelector('.tb-list-row[data-task-id="bench-0"]') === refRow;

        // 3. Item-by-item "逐项查看" review flow (replaces removed bulk approve):
        //    - excludes historical runs, hides when 0 items
        //    - 1st click opens detail drawer on item 1; closing drawer restores focus/position to item 1
        //    - 2nd click opens item 2
        //    - filter change & project switch reset cursor
        //    - live refresh removing/replacing item does NOT auto-jump or steal focus; next click opens new target
        //    - ZERO resolveApproval / acceptDelivery / cancelTask / retryTask IPC calls
        hostEl.querySelector('.tb-seg-btn[data-view-mode="board"]').click();
        await new Promise(r => requestAnimationFrame(r));

        const mkReviewSnap = (items, projRoot = ${JSON.stringify(projectB)}) => ({
          scope: 'project',
          projectRoot: projRoot,
          projectName: 'shared-repo',
          conversations: [{ id: 'conv-rev', title: '逐项查看测试', projectRoot: projRoot }],
          works: [],
          tasks: items,
        });

        const baseNow = Date.now();
        const mkAttnTask = ({ taskId, runId, objective, state = 'WAITING_APPROVAL', isLatestRun = true, tsOffsetMs = 0 }) => ({
          taskId,
          runId,
          conversationId: 'conv-rev',
          conversationTitle: '逐项查看测试',
          projectRoot: ${JSON.stringify(projectB)},
          projectName: 'shared-repo',
          state,
          objective,
          agentId: 'codex',
          isLatestRun,
          pendingApproval: state === 'WAITING_APPROVAL' ? {
            id: 'ap-' + taskId,
            runId,
            taskId,
            kind: 'tool_permission',
            title: objective,
            actionDigest: 'dig-' + taskId,
            hardRedline: false,
          } : null,
          pendingQuestion: state === 'WAITING_USER_INPUT' ? { id: 'q-' + taskId, question: objective } : null,
          created: new Date(baseNow - tsOffsetMs).toISOString(),
          updated: new Date(baseNow - tsOffsetMs).toISOString(),
        });

        const snapReviewInitial = mkReviewSnap([
          mkAttnTask({ taskId: 'rev-1', runId: 'run-r1', objective: '待处理项一：审批配置', state: 'WAITING_APPROVAL', isLatestRun: true, tsOffsetMs: 1000 }),
          mkAttnTask({ taskId: 'rev-2', runId: 'run-r2', objective: '待处理项二：确认参数', state: 'WAITING_USER_INPUT', isLatestRun: true, tsOffsetMs: 2000 }),
          mkAttnTask({ taskId: 'rev-hist', runId: 'run-rh', objective: '历史轮次待处理（应排除）', state: 'WAITING_APPROVAL', isLatestRun: false, tsOffsetMs: 3000 }),
        ]);
        const snapReviewReplaced = mkReviewSnap([
          mkAttnTask({ taskId: 'rev-3', runId: 'run-r3', objective: '实时替换后的新待处理项三', state: 'WAITING_APPROVAL', isLatestRun: true, tsOffsetMs: 500 }),
        ]);
        const snapReviewEmpty = mkReviewSnap([], ${JSON.stringify(projectA)});

        let currentReviewSnap = snapReviewInitial;
        snapHandler = async () => currentReviewSnap;
        hostEl.querySelector('button[data-action="refresh"]').click();
        await new Promise(r => setTimeout(r, 80));

        const hasBulkBtn = Boolean(hostEl.querySelector('.tb-col-bulk-btn, button[data-action="bulk-approve-attention"]'));
        const reviewBtn = hostEl.querySelector('.tb-col-review-btn[data-action="review-attention-next"]');
        const initialLabel = reviewBtn?.textContent || '';
        const initialCount = reviewBtn?.dataset?.reviewCount || '';

        // Click 1: opens drawer on 1st non-historical visible attention card (order follows column sort)
        const expectedOrder = [...hostEl.querySelectorAll('.tb-column[data-column="attention"] .tb-card[data-historical-run="false"]')]
          .map(c => c.dataset.taskId);
        reviewBtn.click();
        await new Promise(r => requestAnimationFrame(r));
        const drawerOpen1 = !hostEl.querySelector('.tb-drawer').classList.contains('hidden');
        const selected1 = hostEl.querySelector('.tb-card.is-selected')?.dataset?.taskId || '';
        const labelAfterClick1 = reviewBtn.textContent;

        // Close drawer via close button -> returns focus to the card we opened!
        hostEl.querySelector('.tb-drawer-head-actions button[aria-label="关闭详情"]').click();
        await new Promise(r => requestAnimationFrame(r));
        const drawerClosedAfter1 = hostEl.querySelector('.tb-drawer').classList.contains('hidden');
        const restoredFocus1 = document.activeElement?.dataset?.taskId || '';

        // Click 2: advances to 2nd visible non-historical card
        reviewBtn.click();
        await new Promise(r => requestAnimationFrame(r));
        const selected2 = hostEl.querySelector('.tb-card.is-selected')?.dataset?.taskId || '';
        const labelAfterClick2 = reviewBtn.textContent;

        // Filter change resets cursor & respects filtered subset
        hostEl.querySelector('.tb-drawer-head-actions button[aria-label="关闭详情"]').click();
        const searchEl = hostEl.querySelector('.tb-search-input');
        searchEl.value = '确认参数';
        searchEl.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 140));
        const labelFiltered = reviewBtn.textContent;
        const cursorAfterFilter = reviewBtn.dataset.reviewCursor || '';

        // 0-match filter hides review button completely
        searchEl.value = '不存在的关键词XYZ';
        searchEl.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 140));
        const hiddenWhenNoMatch = reviewBtn.classList.contains('hidden');

        // Restore filter & test live replacement while user is focused elsewhere (must NOT steal focus or auto-open!)
        searchEl.value = '';
        searchEl.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 140));
        reviewBtn.click();
        await new Promise(r => requestAnimationFrame(r));
        hostEl.querySelector('.tb-drawer-head-actions button[aria-label="关闭详情"]').click();
        searchEl.focus();
        currentReviewSnap = snapReviewReplaced;
        hostEl.querySelector('button[data-action="refresh"]').click();
        await new Promise(r => setTimeout(r, 80));
        const focusKeptDuringRefresh = document.activeElement === searchEl;
        const drawerStayedClosed = hostEl.querySelector('.tb-drawer').classList.contains('hidden');
        const cursorClearedOnRemoval = (reviewBtn.dataset.reviewCursor || '') === '';
        reviewBtn.click();
        await new Promise(r => requestAnimationFrame(r));
        const selectedAfterReplace = hostEl.querySelector('.tb-card.is-selected')?.dataset?.taskId || '';

        // Project switch to empty project resets cursor & hides button
        hostEl.querySelector('.tb-drawer-head-actions button[aria-label="关闭详情"]').click();
        currentReviewSnap = snapReviewEmpty;
        ctx = {
          ...ctx,
          projectRoot: ${JSON.stringify(projectA)},
          projectName: 'shared-repo',
          activeConversationId: 'conv-a',
          activeConversationTitle: '会话 A',
        };
        emit({ type: 'host.context_changed', context: { ...ctx } });
        await new Promise(r => setTimeout(r, 100));
        const hiddenAfterProjectSwitch = reviewBtn.classList.contains('hidden');

        return {
          slowCaptured,
          leakedProjectA,
          hasProjectB,
          benchRenderMs,
          liveToolMs,
          liveActionText,
          reusedAfterTool,
          focusAfterTool,
          scrollAfterTool,
          reusedListRow,
          reviewResult: {
            hasBulkBtn,
            expectedOrder,
            initialLabel,
            initialCount,
            drawerOpen1,
            selected1,
            labelAfterClick1,
            drawerClosedAfter1,
            restoredFocus1,
            selected2,
            labelAfterClick2,
            labelFiltered,
            cursorAfterFilter,
            hiddenWhenNoMatch,
            focusKeptDuringRefresh,
            drawerStayedClosed,
            cursorClearedOnRemoval,
            selectedAfterReplace,
            hiddenAfterProjectSwitch,
            mutatingIpcCalls,
          },
        };
      } finally {
        viewHandle?.unmount?.();
        hostEl.remove();
      }
    })()`);

    assert.equal(raceAndPerfRes.slowCaptured, true, 'Slow Project A request must have been intercepted');
    assert.equal(raceAndPerfRes.hasProjectB, true, 'Project B task must render after switching');
    assert.equal(raceAndPerfRes.leakedProjectA, false, 'Delayed stale Project A snapshot (same basename!) must NEVER overwrite Project B');
    assert.equal(raceAndPerfRes.reusedAfterTool, true, 'Live tool burst must patch in-place without rebuilding .tb-card');
    assert.equal(raceAndPerfRes.focusAfterTool, true, 'Live tool burst must preserve card focus');
    assert.equal(raceAndPerfRes.scrollAfterTool, true, 'Live tool burst must preserve column scrollTop');
    assert.match(raceAndPerfRes.liveActionText, /grep_search_19/, 'Live tool burst must coalesce to latest tool text');
    assert.equal(raceAndPerfRes.reusedListRow, true, 'List view refresh must reuse existing .tb-list-row DOM node');
    assert.ok(raceAndPerfRes.benchRenderMs < 1000, `45-card render too slow: ${raceAndPerfRes.benchRenderMs}ms`);

    // Assert item-by-item "逐项查看" flow & ZERO mutating IPC calls
    const rr = raceAndPerfRes.reviewResult;
    assert.equal(rr.hasBulkBtn, false, 'Bulk approve button must be completely removed');
    assert.equal(rr.expectedOrder.length, 2, 'Historical run must be excluded from non-historical attention cards');
    assert.equal(rr.initialCount, '2');
    assert.equal(rr.initialLabel, '逐项查看 (2)');
    assert.equal(rr.drawerOpen1, true, '1st click must open existing detail drawer');
    assert.equal(rr.selected1, rr.expectedOrder[0], '1st click must open 1st visible non-historical card');
    assert.equal(rr.labelAfterClick1, '逐项查看 (1/2)');
    assert.equal(rr.drawerClosedAfter1, true);
    assert.equal(rr.restoredFocus1, rr.expectedOrder[0], 'Closing drawer must return focus to the opened card');
    assert.equal(rr.selected2, rr.expectedOrder[1], '2nd click must advance to 2nd visible non-historical card');
    assert.equal(rr.labelAfterClick2, '逐项查看 (2/2)');
    assert.equal(rr.labelFiltered, '逐项查看 (1)');
    assert.equal(rr.cursorAfterFilter, '', 'Filter change must reset review cursor');
    assert.equal(rr.hiddenWhenNoMatch, true, 'Review button must hide when 0 visible items match');
    assert.equal(rr.focusKeptDuringRefresh, true, 'Live refresh removing old target must NOT steal focus');
    assert.equal(rr.drawerStayedClosed, true, 'Live refresh must NOT auto-open drawer');
    assert.equal(rr.cursorClearedOnRemoval, true, 'Removed target must clear stale cursor safely');
    assert.equal(rr.selectedAfterReplace, 'rev-3', 'Next explicit click after replacement must safely open new visible item');
    assert.equal(rr.hiddenAfterProjectSwitch, true, 'Project switch to empty attention must hide button and reset cursor');
    assert.deepEqual(rr.mutatingIpcCalls, {
      resolveApproval: 0,
      acceptDelivery: 0,
      cancelTask: 0,
      retryTask: 0,
    }, 'Item-by-item review must NEVER call resolveApproval, acceptDelivery, cancelTask, or retryTask');

    metrics.benchmark = raceAndPerfRes;

    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);
    assert.deepEqual(cdp.exceptions, [], `Unexpected page errors: ${cdp.exceptions.join('; ')}`);

    if (screenshotDir) {
      await writeFile(path.join(screenshotDir, 'metrics.json'), JSON.stringify(metrics, null, 2), 'utf8');
    }
  } finally {
    await stopElectronChild(child, cdp);
    await removeTempDir(tmpRoot);
  }
});
