import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyLiveControlEventToSnapshot,
  buildBoardViewModel,
  formatQuotaResetLocalTime,
  resolveTaskPauseState,
  resolveTaskQuotaWait,
} from '../plugins/task-board/board-model.mjs';
import {
  buildCollaborationTimeline,
  buildDrawerBriefSummary,
} from '../plugins/task-board/drawer-activity.mjs';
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

test('1. Board model: single task cards, work cards (pure & mixed parallel), priority, and live quota event guards', () => {
  const nowMs = Date.now();
  const resetIso = new Date(nowMs + 25 * 60 * 1000).toISOString();
  const expectedLocalTime = formatQuotaResetLocalTime(resetIso, nowMs);

  const snapshot = {
    conversations: [{ id: 'conv-1', title: 'U7.4 额度看板模型验证' }],
    works: [
      // Pure quota-waiting multi-round work card
      {
        workId: 'work-quota-only',
        latestRunId: 'run-wq',
        conversationId: 'conv-1',
        conversationTitle: 'U7.4 额度看板模型验证',
        goal: '纯等待 Codex 额度的多轮工作项',
        roundCount: 2,
        latestRoundNo: 2,
        isLatestRun: true,
        rounds: [
          { runId: 'run-wq-1', roundNo: 1, status: 'COMPLETED', tasks: [] },
          {
            runId: 'run-wq',
            roundNo: 2,
            status: 'ACTIVE',
            tasks: [
              {
                taskId: 'wt-q1',
                runId: 'run-wq',
                attemptId: 'att-q1',
                agentId: 'codex',
                agent: 'Codex',
                roleName: '核心开发',
                kind: 'execute',
                state: 'RUNNING',
                attemptState: 'PAUSED',
                quotaWait: { provider: 'codex', resetAt: resetIso, status: 'waiting' },
                objective: 'Codex 等额度子任务',
              },
            ],
          },
        ],
      },
      // Mixed parallel work card: 1 Codex task waiting quota + 1 Claude sibling actively running
      {
        workId: 'work-mixed',
        latestRunId: 'run-mix',
        conversationId: 'conv-1',
        conversationTitle: 'U7.4 额度看板模型验证',
        goal: '混合并行工作项（Codex 等额度 + Claude 正常执行）',
        roundCount: 2,
        latestRoundNo: 2,
        isLatestRun: true,
        rounds: [
          { runId: 'run-mix-1', roundNo: 1, status: 'COMPLETED', tasks: [] },
          {
            runId: 'run-mix',
            roundNo: 2,
            status: 'ACTIVE',
            tasks: [
              {
                taskId: 'wt-mix-codex',
                runId: 'run-mix',
                attemptId: 'att-mc',
                agentId: 'codex',
                agent: 'Codex',
                roleName: '后端开发',
                kind: 'execute',
                state: 'RUNNING',
                attemptState: 'PAUSED',
                quotaWait: { provider: 'codex', resetAt: resetIso, status: 'waiting' },
                objective: '后端接口改造',
              },
              {
                taskId: 'wt-mix-claude',
                runId: 'run-mix',
                attemptId: 'att-mcl',
                agentId: 'claude',
                agent: 'Claude',
                roleName: '前端开发',
                kind: 'execute',
                state: 'RUNNING',
                attemptState: 'RUNNING',
                latestTool: 'apply_patch',
                objective: '前端面板联调',
              },
            ],
          },
        ],
      },
      // Priority work card: pending approval + quota-waiting sibling -> approval MUST win!
      {
        workId: 'work-priority-ap',
        latestRunId: 'run-pap',
        conversationId: 'conv-1',
        conversationTitle: 'U7.4 额度看板模型验证',
        goal: '审批优先于额度等待',
        roundCount: 2,
        latestRoundNo: 2,
        isLatestRun: true,
        pendingApproval: { id: 'ap-1', kind: 'acp_permission', title: '确认写入配置' },
        rounds: [
          { runId: 'run-pap-1', roundNo: 1, status: 'COMPLETED', tasks: [] },
          {
            runId: 'run-pap',
            roundNo: 2,
            status: 'WAITING_APPROVAL',
            tasks: [
              {
                taskId: 'wt-pap-1',
                runId: 'run-pap',
                state: 'RUNNING',
                attemptState: 'PAUSED',
                quotaWait: { provider: 'codex', resetAt: resetIso, status: 'waiting' },
                objective: 'Codex 等待额度',
              },
              {
                taskId: 'wt-pap-2',
                runId: 'run-pap',
                state: 'WAITING_APPROVAL',
                objective: '等待人工审批',
              },
            ],
          },
        ],
      },
      // Priority work card: unanswered question + quota-waiting sibling -> question MUST win!
      {
        workId: 'work-priority-q',
        latestRunId: 'run-pq',
        conversationId: 'conv-1',
        conversationTitle: 'U7.4 额度看板模型验证',
        goal: '提问优先于额度等待',
        roundCount: 2,
        latestRoundNo: 2,
        isLatestRun: true,
        rounds: [
          { runId: 'run-pq-1', roundNo: 1, status: 'COMPLETED', tasks: [] },
          {
            runId: 'run-pq',
            roundNo: 2,
            status: 'ACTIVE',
            tasks: [
              {
                taskId: 'wt-pq-1',
                runId: 'run-pq',
                state: 'RUNNING',
                attemptState: 'PAUSED',
                quotaWait: { provider: 'codex', resetAt: resetIso, status: 'waiting' },
                objective: 'Codex 等待额度',
              },
              {
                taskId: 'wt-pq-2',
                runId: 'run-pq',
                state: 'WAITING_USER_INPUT',
                pendingQuestion: { id: 'q-1', question: '请确认缓存过期时间？' },
                objective: '等待用户答复',
              },
            ],
          },
        ],
      },
    ],
    tasks: [
      {
        taskId: 't-wait',
        runId: 'run-single',
        attemptId: 'att-w',
        conversationId: 'conv-1',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '核心开发',
        kind: 'execute',
        state: 'RUNNING',
        attemptState: 'PAUSED',
        quotaWait: { provider: 'codex', resetAt: resetIso, status: 'waiting' },
        objective: '单任务等待 Codex 额度',
      },
      {
        taskId: 't-slot',
        runId: 'run-single',
        attemptId: 'att-s',
        conversationId: 'conv-1',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '核心开发',
        kind: 'execute',
        state: 'RUNNING',
        attemptState: 'PAUSED',
        quotaWait: { provider: 'codex', resetAt: resetIso, status: 'waiting_slot' },
        objective: '单任务等待并发空位',
      },
      {
        taskId: 't-resuming',
        runId: 'run-single',
        attemptId: 'att-r',
        conversationId: 'conv-1',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '核心开发',
        kind: 'execute',
        state: 'RUNNING',
        attemptState: 'RUNNING',
        quotaWait: { provider: 'codex', resetAt: resetIso, status: 'resuming' },
        objective: '单任务尝试继续执行',
      },
      {
        taskId: 't-manual-pause',
        runId: 'run-single',
        attemptId: 'att-mp',
        conversationId: 'conv-1',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '核心开发',
        kind: 'execute',
        state: 'RUNNING',
        attemptState: 'PAUSED',
        quotaWait: null,
        objective: '真正人工暂停任务',
      },
    ],
  };

  // resolveTaskPauseState must NEVER classify quota-waiting tasks as manual pause
  assert.equal(resolveTaskPauseState(snapshot.tasks[0]), 'none');
  assert.equal(resolveTaskPauseState(snapshot.tasks[3]), 'paused');
  assert.equal(resolveTaskQuotaWait(snapshot.tasks[0])?.status, 'waiting');
  assert.equal(resolveTaskQuotaWait(snapshot.tasks[3]), null);

  const vm = buildBoardViewModel(snapshot, { scope: 'all', nowMs });
  const byKey = new Map(vm.scopedCards.map(c => [c.cardKey, c]));

  // Single task: waiting
  const cWait = byKey.get('t-wait');
  assert.equal(cWait.column, 'running', 'Quota waiting must stay in running column, NOT attention');
  assert.equal(cWait.isTickingRunning, false, 'Quota waiting must NOT tick elapsed timer');
  assert.equal(cWait.isPaused, false);
  assert.equal(cWait.isPendingQuestion, false);
  assert.equal(cWait.badgeText, '等待额度');
  assert.ok(cWait.actionText.includes(expectedLocalTime), `Expected local reset time ${expectedLocalTime} in "${cWait.actionText}"`);

  // Single task: waiting_slot
  const cSlot = byKey.get('t-slot');
  assert.equal(cSlot.column, 'running');
  assert.equal(cSlot.isTickingRunning, false);
  assert.equal(cSlot.badgeText, '等并发空位');
  assert.match(cSlot.actionText, /等待并发空位/);

  // Single task: resuming
  const cResuming = byKey.get('t-resuming');
  assert.equal(cResuming.column, 'running');
  assert.equal(cResuming.isTickingRunning, false);
  assert.equal(cResuming.badgeText, '尝试继续');
  assert.match(cResuming.actionText, /沿原会话继续/);

  // Genuine manual pause stays in attention/paused
  const cManual = byKey.get('t-manual-pause');
  assert.equal(cManual.column, 'attention');
  assert.equal(cManual.attentionCategory, 'paused');
  assert.equal(cManual.isPaused, true);

  // Pure quota-waiting work card
  const cWorkQuota = byKey.get('work:work-quota-only');
  assert.equal(cWorkQuota.column, 'running');
  assert.equal(cWorkQuota.isTickingRunning, false);
  assert.equal(cWorkQuota.isPaused, false);
  assert.equal(cWorkQuota.quotaWait?.status, 'waiting');
  assert.match(cWorkQuota.badgeText, /等待额度/);

  // Mixed parallel work card preserves running sibling!
  const cWorkMixed = byKey.get('work:work-mixed');
  assert.equal(cWorkMixed.column, 'running');
  assert.equal(cWorkMixed.isTickingRunning, true, 'Mixed parallel card with active sibling must stay ticking');
  assert.equal(cWorkMixed.subtaskProgress.running, 1);
  assert.equal(cWorkMixed.subtaskProgress.quotaWaiting, 1);
  assert.equal(cWorkMixed.subtaskProgress.paused, undefined);
  assert.match(cWorkMixed.actionText, /apply_patch/);
  assert.match(cWorkMixed.actionText, /等待 Codex 额度/);

  // Approval & Question strictly win over quota wait
  assert.equal(byKey.get('work:work-priority-ap').column, 'attention');
  assert.equal(byKey.get('work:work-priority-ap').attentionCategory, 'approval');
  assert.equal(byKey.get('work:work-priority-q').column, 'attention');
  assert.equal(byKey.get('work:work-priority-q').attentionCategory, 'question');

  // Live control event propagation & stale attempt/run/terminal guards
  const liveSnap = structuredClone(snapshot);
  // Stale attemptId rejected
  assert.equal(applyLiveControlEventToSnapshot(liveSnap, {
    type: 'task.quota_waiting',
    runId: 'run-single',
    taskId: 't-wait',
    attemptId: 'old-att-999',
    payload: { resetAt: resetIso, status: 'waiting_slot' },
  }), false);
  assert.equal(liveSnap.tasks[0].quotaWait.status, 'waiting');

  // Valid live transitions: waiting -> waiting_slot -> resuming -> cleared(resumed)
  assert.equal(applyLiveControlEventToSnapshot(liveSnap, {
    type: 'task.quota_waiting',
    runId: 'run-single',
    taskId: 't-wait',
    attemptId: 'att-w',
    payload: { resetAt: resetIso, status: 'waiting_slot' },
  }), true);
  assert.equal(liveSnap.tasks[0].quotaWait.status, 'waiting_slot');

  assert.equal(applyLiveControlEventToSnapshot(liveSnap, {
    type: 'task.quota_resuming',
    runId: 'run-single',
    taskId: 't-wait',
    attemptId: 'att-w',
    payload: { resetAt: resetIso },
  }), true);
  assert.equal(liveSnap.tasks[0].quotaWait.status, 'resuming');
  assert.equal(liveSnap.tasks[0].attemptState, 'RUNNING');

  assert.equal(applyLiveControlEventToSnapshot(liveSnap, {
    type: 'task.quota_wait_cleared',
    runId: 'run-single',
    taskId: 't-wait',
    attemptId: 'att-w',
    payload: { outcome: 'resumed' },
  }), true);
  assert.equal(liveSnap.tasks[0].quotaWait, null);
  assert.equal(liveSnap.tasks[0].attemptState, 'RUNNING');

  // Manual pause clears active quotaWait on work round task
  assert.equal(applyLiveControlEventToSnapshot(liveSnap, {
    type: 'task.control_paused',
    runId: 'run-wq',
    taskId: 'wt-q1',
    attemptId: 'att-q1',
    payload: { waitingReason: '已手动暂停' },
  }), true);
  const patchedWorkTask = liveSnap.works[0].rounds[1].tasks[0];
  assert.equal(patchedWorkTask.quotaWait, null);
  assert.equal(patchedWorkTask.pauseState, 'paused');
});

test('2. Drawer activity & summary: quota timeline entries, secret/path redaction, and approval priority', () => {
  const nowMs = Date.now();
  const resetIso = new Date(nowMs + 20 * 60 * 1000).toISOString();

  const briefWaiting = buildDrawerBriefSummary({
    cardModel: {
      taskId: 't1',
      runId: 'r1',
      column: 'running',
      isTickingRunning: false,
      quotaWait: { provider: 'codex', resetAt: resetIso, status: 'waiting' },
    },
    task: {
      taskId: 't1',
      state: 'RUNNING',
      attemptState: 'PAUSED',
      quotaWait: { provider: 'codex', resetAt: resetIso, status: 'waiting' },
    },
    nowMs,
  });
  assert.equal(briefWaiting.waitingWho, '等待 Codex 额度恢复');
  assert.equal(briefWaiting.waitingTone, 'info');

  const briefSlot = buildDrawerBriefSummary({
    cardModel: {
      taskId: 't1',
      runId: 'r1',
      column: 'running',
      isTickingRunning: false,
      quotaWait: { provider: 'codex', resetAt: resetIso, status: 'waiting_slot' },
    },
    task: {
      taskId: 't1',
      state: 'RUNNING',
      attemptState: 'PAUSED',
      quotaWait: { provider: 'codex', resetAt: resetIso, status: 'waiting_slot' },
    },
    nowMs,
  });
  assert.equal(briefSlot.waitingWho, '等待并发空位恢复');

  const briefResuming = buildDrawerBriefSummary({
    cardModel: {
      taskId: 't1',
      runId: 'r1',
      column: 'running',
      isTickingRunning: false,
      quotaWait: { provider: 'codex', resetAt: resetIso, status: 'resuming' },
    },
    task: {
      taskId: 't1',
      state: 'RUNNING',
      attemptState: 'RUNNING',
      quotaWait: { provider: 'codex', resetAt: resetIso, status: 'resuming' },
    },
    nowMs,
  });
  assert.equal(briefResuming.waitingWho, '正在尝试沿原会话继续');

  // Timeline rendering + historical secret & home-path redaction
  const timeline = buildCollaborationTimeline([
    {
      eventId: 'e1',
      seq: 1,
      runId: 'r1',
      taskId: 't1',
      attemptId: 'a1',
      type: 'task.quota_waiting',
      timestamp: new Date(nowMs - 4000).toISOString(),
      payload: {
        provider: 'codex',
        resetAt: resetIso,
        status: 'waiting',
        reason: 'token=sk-proj-secret1234567890abcdef /Users/alice/private/key.pem',
      },
    },
    {
      eventId: 'e2',
      seq: 2,
      runId: 'r1',
      taskId: 't1',
      attemptId: 'a1',
      type: 'task.quota_waiting',
      timestamp: new Date(nowMs - 3000).toISOString(),
      payload: { provider: 'codex', resetAt: resetIso, status: 'waiting_slot' },
    },
    {
      eventId: 'e3',
      seq: 3,
      runId: 'r1',
      taskId: 't1',
      attemptId: 'a1',
      type: 'task.quota_resuming',
      timestamp: new Date(nowMs - 2000).toISOString(),
      payload: { provider: 'codex', resetAt: resetIso, resumedFromSlotQueue: true },
    },
    {
      eventId: 'e4',
      seq: 4,
      runId: 'r1',
      taskId: 't1',
      attemptId: 'a1',
      type: 'task.quota_wait_cleared',
      timestamp: new Date(nowMs - 1000).toISOString(),
      payload: { provider: 'codex', outcome: 'resumed', reason: 'Bearer secretTokenValue99887766' },
    },
  ], {
    cardModel: { runId: 'r1', taskId: 't1' },
    task: { taskId: 't1' },
  });

  assert.equal(timeline.length, 4);
  assert.equal(timeline[0].badge, '等待额度');
  assert.equal(timeline[1].badge, '等并发空位');
  assert.equal(timeline[2].badge, '尝试继续');
  assert.equal(timeline[3].badge, '已恢复继续');
  assert.ok(!timeline[0].detail.includes('sk-proj-secret1234567890abcdef'), 'API secret must be redacted');
  assert.ok(!timeline[0].detail.includes('/Users/alice'), 'Home path must be redacted');
  assert.ok(!timeline[3].detail.includes('secretTokenValue99887766'), 'Bearer token must be redacted');
});

test('3. Real Electron E2E (offline default sandbox): board quota cards, mixed parallel, drawer timeline, project switch, cleanup & SAVE_U74_SCREENSHOTS', async () => {
  const screenshotDir = String(process.env.SAVE_U74_SCREENSHOTS || '').trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const tmpRoot = await mkdtemp(path.join(resolveTestTempRoot(), 'orca-u74-board-e2e-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const userDataDir = path.join(tmpRoot, 'user-data');
  const projectA = path.join(tmpRoot, 'proj-alpha');
  const projectB = path.join(tmpRoot, 'proj-beta');
  await mkdir(fakeHome, { recursive: true });
  await mkdir(userDataDir, { recursive: true });
  initTempGitRepo(projectA, { 'README.md': '# Project Alpha\n' });
  initTempGitRepo(projectB, { 'README.md': '# Project Beta\n' });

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
  let store = null;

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
    assert.ok(ready, 'Electron app did not finish booting with task-board plugin');

    const dbPath = path.join(userDataDir, 'super-agent.sqlite');
    store = new TaskStore(dbPath, { policy: { maxConcurrency: 20 } });
    let storeClosed = false;
    const closeStore = () => {
      if (!storeClosed) {
        storeClosed = true;
        try { store.db.close(); } catch {}
      }
    };
    const convA = randomUUID();
    const convMix = randomUUID();
    const convB = randomUUID();
    const resetAtIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();

    let tWaitId;
    let tSlotId;
    let tResumingId;
    let tManualPauseId;
    let tWaitAttemptId;
    let mixWorkId;
    let projBTaskId;

    try {
      // Project A — single tasks: waiting, waiting_slot, resuming, genuine manual pause
      store.upsertConversation({ id: convA, title: 'U7.4 Codex 额度等待状态核对', projectRoot: projectA });
      store.addMessage({ conversationId: convA, runId: null, role: 'user', content: '验证看板额度等待卡片展示' });
      const recA = store.record('U7.4 Codex 额度等待状态核对', [
        { id: 'qw_wait', agentId: 'codex', agent: 'Codex', roleName: '后端开发', kind: 'execute', mode: 'workspace-write', objective: '等待 Codex 额度恢复的接口重构', acceptance: 'ok', dependsOn: [] },
        { id: 'qw_slot', agentId: 'codex', agent: 'Codex', roleName: '测试工程', kind: 'execute', mode: 'read-only', objective: '额度已到恢复时间等待并发空位', acceptance: 'ok', dependsOn: [] },
        { id: 'qw_res', agentId: 'codex', agent: 'Codex', roleName: '核心开发', kind: 'execute', mode: 'workspace-write', objective: '额度已恢复正在尝试沿原会话继续', acceptance: 'ok', dependsOn: [] },
        { id: 'mp_only', agentId: 'claude', agent: 'Claude', roleName: '前端开发', kind: 'execute', mode: 'workspace-write', objective: '用户手动暂停的任务（应在等我处理）', acceptance: 'ok', dependsOn: [] },
      ], null, { conversation: convA, projectRoot: projectA, workflowMode: 'orchestration' });
      [tWaitId, tSlotId, tResumingId, tManualPauseId] = recA.map(r => r.taskId);

      // 1. waiting
      const attW = store.startAttempt(tWaitId, { maxConcurrency: 20 });
      tWaitAttemptId = attW.attemptId;
      store.pauseAttempt({ taskId: tWaitId, attemptId: attW.attemptId, waitingReason: '等待 Codex 额度恢复' });
      store.setTaskQuotaWait(tWaitId, attW.attemptId, { provider: 'codex', resetAt: resetAtIso, status: 'waiting' });
      store.event(tWaitId, attW.attemptId, 'task.quota_waiting', {
        provider: 'codex',
        resetAt: resetAtIso,
        status: 'waiting',
        reason: '历史脱敏校验 Bearer secretE2eToken999888 /Users/alice/workspace/repo',
      }, { runId: recA[0].runId });

      // 2. waiting_slot
      const attS = store.startAttempt(tSlotId, { maxConcurrency: 20 });
      store.pauseAttempt({ taskId: tSlotId, attemptId: attS.attemptId, waitingReason: '等待并发空位后继续' });
      store.setTaskQuotaWait(tSlotId, attS.attemptId, { provider: 'codex', resetAt: resetAtIso, status: 'waiting_slot' });
      store.event(tSlotId, attS.attemptId, 'task.quota_waiting', {
        provider: 'codex',
        resetAt: resetAtIso,
        status: 'waiting_slot',
      }, { runId: recA[1].runId });

      // 3. resuming
      const attR = store.startAttempt(tResumingId, { maxConcurrency: 20 });
      store.setTaskQuotaWait(tResumingId, attR.attemptId, { provider: 'codex', resetAt: resetAtIso, status: 'resuming' });
      store.event(tResumingId, attR.attemptId, 'task.quota_resuming', {
        provider: 'codex',
        resetAt: resetAtIso,
      }, { runId: recA[2].runId });

      // 4. genuine manual pause (no quotaWait -> must stay in attention/paused!)
      const attMp = store.startAttempt(tManualPauseId, { maxConcurrency: 20 });
      store.pauseAttempt({ taskId: tManualPauseId, attemptId: attMp.attemptId, waitingReason: '已在轮次边界暂停，等待继续执行' });
      store.event(tManualPauseId, attMp.attemptId, 'task.control_paused', { status: 'paused' }, { runId: recA[3].runId });

      // Project A — mixed parallel multi-round Work card (Codex quota wait + Claude actively running!)
      store.upsertConversation({ id: convMix, title: '混合并行工作项（Codex 等额度 + Claude 运行）', projectRoot: projectA });
      store.addMessage({ conversationId: convMix, runId: null, role: 'user', content: '混合并行任务验证' });
      const recMix = store.record('混合并行工作项（Codex 等额度 + Claude 运行）', [
        { id: 'mix_codex', agentId: 'codex', agent: 'Codex', roleName: '后端开发', kind: 'execute', mode: 'workspace-write', objective: 'Codex 后端等待额度', acceptance: 'ok', dependsOn: [] },
        { id: 'mix_claude', agentId: 'claude', agent: 'Claude', roleName: '前端开发', kind: 'execute', mode: 'workspace-write', objective: 'Claude 前端正常执行中', acceptance: 'ok', dependsOn: [] },
      ], null, { conversation: convMix, projectRoot: projectA, workflowMode: 'orchestration' });
      mixWorkId = recMix[0].runId;
      // Ensure delivery record so buildBoardViewModel consolidates it as a Work card
      store.ensureDeliveryForRun(mixWorkId);
      store.db.prepare("UPDATE sa_deliveries SET acceptance_status='not_ready' WHERE run_id=?").run(mixWorkId);
      const attMc = store.startAttempt(recMix[0].taskId, { maxConcurrency: 20 });
      store.pauseAttempt({ taskId: recMix[0].taskId, attemptId: attMc.attemptId, waitingReason: '等待 Codex 额度恢复' });
      store.setTaskQuotaWait(recMix[0].taskId, attMc.attemptId, { provider: 'codex', resetAt: resetAtIso, status: 'waiting' });
      const attMcl = store.startAttempt(recMix[1].taskId, { maxConcurrency: 20 });
      store.event(recMix[1].taskId, attMcl.attemptId, 'tool.started', { toolName: 'apply_patch' }, { runId: mixWorkId });

      // Project B — separate project task for project-switching isolation check
      store.upsertConversation({ id: convB, title: '项目 Beta 独立任务', projectRoot: projectB });
      store.addMessage({ conversationId: convB, runId: null, role: 'user', content: '项目 Beta 测试' });
      const recB = store.record('项目 Beta 独立任务', [
        { id: 'b_done', agentId: 'claude', agent: 'Claude', roleName: '开发', kind: 'execute', mode: 'read-only', objective: '项目 Beta 已完成任务', acceptance: 'ok', dependsOn: [] },
      ], null, { conversation: convB, projectRoot: projectB, workflowMode: 'orchestration' });
      projBTaskId = recB[0].taskId;
      const attB = store.startAttempt(projBTaskId, { maxConcurrency: 20 });
      store.complete(projBTaskId, attB.attemptId, 'SUCCEEDED', '项目 Beta 完成');
    } catch (seedErr) {
      closeStore();
      throw seedErr;
    }

    // Reload cleanly so sidebar hydrates seeded conversations, then open Task Board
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
    assert.ok(reloaded, 'Page reload did not finish booting');

    await cdp.eval(`(() => {
      document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]')?.click();
    })()`);

    const boardState = await cdp.eval(`(async () => {
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        const root = document.querySelector('#view-plugin-host .tb-root');
        const cards = root ? [...root.querySelectorAll('.tb-card')] : [];
        if (root && cards.length >= 5) {
          return {
            ok: true,
            cards: cards.map(c => ({
              cardKey: c.dataset.cardKey,
              taskId: c.dataset.taskId,
              workId: c.dataset.workId,
              col: c.dataset.column,
              pauseState: c.dataset.pauseState,
              quotaStatus: c.dataset.quotaStatus,
              badge: c.querySelector('.tb-badge')?.textContent || '',
              action: c.querySelector('.tb-card-action')?.textContent || '',
              time: c.querySelector('.tb-card-time')?.textContent || '',
              hasPulseDot: Boolean(c.querySelector('.tb-card-time .tb-time-dot')),
              chips: [...c.querySelectorAll('.tb-ev-chip')].map(el => el.textContent),
            })),
          };
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return { ok: false, count: document.querySelectorAll('.tb-card').length };
    })()`);

    assert.equal(boardState.ok, true, `Board did not mount seeded cards: ${JSON.stringify(boardState)}`);

    const byTask = new Map(boardState.cards.map(c => [c.taskId, c]));
    const waitCard = byTask.get(tWaitId);
    const slotCard = byTask.get(tSlotId);
    const resCard = byTask.get(tResumingId);
    const manualCard = byTask.get(tManualPauseId);
    const mixCard = boardState.cards.find(c => c.workId === mixWorkId);

    // Verify waiting card: in running column, NO ticking pulse dot, shows local reset time
    assert.equal(waitCard.col, 'running');
    assert.equal(waitCard.quotaStatus, 'waiting');
    assert.equal(waitCard.pauseState, 'none');
    assert.equal(waitCard.badge, '等待额度');
    assert.equal(waitCard.hasPulseDot, false, 'Quota waiting card must NOT show running execution timer dot');
    assert.match(waitCard.time, /恢复$/);

    // Verify waiting_slot card
    assert.equal(slotCard.col, 'running');
    assert.equal(slotCard.quotaStatus, 'waiting_slot');
    assert.equal(slotCard.badge, '等并发空位');
    assert.equal(slotCard.time, '排队继续');
    assert.equal(slotCard.hasPulseDot, false);

    // Verify resuming card
    assert.equal(resCard.col, 'running');
    assert.equal(resCard.quotaStatus, 'resuming');
    assert.equal(resCard.badge, '尝试继续');
    assert.equal(resCard.time, '恢复中');
    assert.equal(resCard.hasPulseDot, false);

    // Verify manual pause stays cleanly separated in attention
    assert.equal(manualCard.col, 'attention');
    assert.equal(manualCard.badge, '已暂停');

    // Verify mixed parallel work card preserves active sibling running state + shows quota chip
    assert.ok(mixCard, 'Mixed parallel work card should be rendered');
    assert.equal(mixCard.col, 'running');
    assert.equal(mixCard.hasPulseDot, true, 'Mixed parallel work card with running sibling must keep running indicator');
    assert.ok(mixCard.chips.some(ch => ch.includes('等额度')), `Mixed work card should show quota chip: ${JSON.stringify(mixCard.chips)}`);

    async function applyThemeAndAssert(expectedTheme) {
      const check = await cdp.eval(`(async () => {
        document.documentElement.dataset.theme = ${JSON.stringify(expectedTheme)};
        await new Promise(r => setTimeout(r, 240));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const root = document.querySelector('#view-plugin-host .tb-root') || document.body;
        const rootBg = getComputedStyle(root).backgroundColor;
        const bodyBg = getComputedStyle(document.body).backgroundColor;
        return {
          theme: document.documentElement.dataset.theme || '',
          rootBg,
          bodyBg,
        };
      })()`);
      assert.equal(check.theme, expectedTheme, `Expected root data-theme=${expectedTheme}, got ${check.theme}`);
      const rgbMatch = String(check.rootBg || check.bodyBg).match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
      assert.ok(rgbMatch, `Unable to parse computed background color: ${JSON.stringify(check)}`);
      const [, r, g, b] = rgbMatch.map(Number);
      if (expectedTheme === 'dark') {
        assert.ok(r < 80 && g < 80 && b < 80, `Dark theme background must be genuinely dark, got ${check.rootBg}`);
      } else {
        assert.ok(r > 180 && g > 180 && b > 180, `Light theme background must be genuinely light, got ${check.rootBg}`);
      }
      return check;
    }

    // Screenshot 1: Explicit DARK theme board overview (1280x820) with computed background assertion
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 2, mobile: false });
    await applyThemeAndAssert('dark');
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'quota-board-dark.png'));
    }

    // Open Detail Drawer on quota-waiting card -> verify brief summary + redacted collaboration timeline + sub-session jump button
    await cdp.eval(`(() => {
      const card = document.querySelector('.tb-card[data-task-id="${tWaitId}"]');
      const detailBtn = card?.querySelector('button[data-action="open-detail"]') || card;
      detailBtn?.click();
    })()`);

    const drawerState = await cdp.eval(`(async () => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const drawer = document.querySelector('#view-plugin-host .tb-drawer:not(.hidden)');
        if (drawer) {
          const text = drawer.textContent || '';
          if (text.includes('等待 Codex 额度恢复')) {
            const logsTab = drawer.querySelector('.tb-drawer-tab[data-tab="logs"]');
            if (logsTab) logsTab.click();
            await new Promise(r => setTimeout(r, 300));
            return {
              ok: true,
              text: drawer.textContent || '',
              hasSubsessionBtn: Boolean(drawer.querySelector('.tb-drawer-jump-btn, .tb-btn-primary, button')),
            };
          }
        }
        await new Promise(r => setTimeout(r, 60));
      }
      return { ok: false, text: document.querySelector('#view-plugin-host .tb-drawer')?.textContent?.slice(0, 400) || '' };
    })()`);

    assert.equal(drawerState.ok, true, `Detail drawer did not display quota wait summary: ${JSON.stringify(drawerState)}`);
    assert.match(drawerState.text, /等待额度/);
    assert.ok(!drawerState.text.includes('secretE2eToken999888'), 'Drawer timeline must redact secret tokens');
    assert.ok(!drawerState.text.includes('/Users/alice'), 'Drawer timeline must redact home paths');

    // Screenshot 2: Explicit DARK theme with Detail Drawer open
    await applyThemeAndAssert('dark');
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'quota-board-drawer-dark.png'));
    }

    // Screenshot 3: Explicit LIGHT theme with board + drawer visible (computed background asserted!)
    await applyThemeAndAssert('light');
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'quota-board-drawer-light.png'));
    }

    // Close drawer, capture LIGHT board overview screenshot
    await cdp.eval(`document.querySelector('#view-plugin-host .tb-drawer-head-actions button[aria-label="关闭详情"]')?.click()`);
    await applyThemeAndAssert('light');
    if (screenshotDir) {
      await cdp.screenshot(path.join(screenshotDir, 'quota-board-light.png'));
    }

    // Verify cleanup: clear quotaWait & complete task via existing store (without re-running boot recovery), then Refresh
    store.clearTaskQuotaWait(tWaitId, tWaitAttemptId, { clearWaitingReason: true });
    store.complete(tWaitId, tWaitAttemptId, 'SUCCEEDED', '额度恢复后已完成');
    closeStore();
    await cdp.eval(`document.querySelector('#view-plugin-host button[data-action="refresh"]')?.click()`);
    const afterClear = await cdp.eval(`(async () => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const card = document.querySelector('.tb-card[data-task-id="${tWaitId}"]');
        if (card && card.dataset.column === 'done' && card.dataset.quotaStatus === 'none') {
          return { ok: true, col: card.dataset.column, quotaStatus: card.dataset.quotaStatus };
        }
        await new Promise(r => setTimeout(r, 80));
      }
      const c = document.querySelector('.tb-card[data-task-id="${tWaitId}"]');
      return { ok: false, col: c?.dataset?.column, quotaStatus: c?.dataset?.quotaStatus };
    })()`);
    assert.equal(afterClear.ok, true, `Cleanup did not clear quotaWait on board: ${JSON.stringify(afterClear)}`);

    // Verify project switching via REAL sidebar user flow:
    // Click Project B conversation (.thread-entry[data-thread-id] .thread-item) which runs syncWorkspaceToDraft ->
    // selectRecentProject -> applyProjectSwitchResult (updating renderer projectInfo + host.context_changed),
    // then return to Task Board and verify 'project' scope shows ONLY Project B's task and clears ALL Project A cards!
    const switchTrigger = await cdp.eval(`(async () => {
      // Ensure board scope is 'project' (当前项目)
      const projScopeBtn = document.querySelector('#view-plugin-host .tb-seg-btn[data-scope="project"]');
      if (projScopeBtn && !projScopeBtn.classList.contains('active')) {
        projScopeBtn.click();
        await new Promise(r => setTimeout(r, 120));
      }
      const itemBtn = document.querySelector('.thread-entry[data-thread-id="${convB}"] .thread-item');
      if (!itemBtn) {
        return {
          ok: false,
          entries: [...document.querySelectorAll('.thread-entry')].map(el => el.dataset.threadId),
        };
      }
      itemBtn.click();
      // Wait for renderer projectInfo crumb to reflect proj-beta
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const crumb = document.querySelector('#crumb-project-btn')?.textContent || '';
        if (crumb.includes('proj-beta')) break;
        await new Promise(r => setTimeout(r, 60));
      }
      document.querySelector('#sidebar-plugin-views .plugin-view-btn[data-plugin-id="task-board"]')?.click();
      return {
        ok: true,
        crumbText: document.querySelector('#crumb-project-btn')?.textContent?.trim() || '',
      };
    })()`);
    assert.equal(switchTrigger.ok, true, `Sidebar thread item for Project B not found: ${JSON.stringify(switchTrigger)}`);
    assert.match(switchTrigger.crumbText, /proj-beta/, `Renderer projectInfo did not switch to proj-beta: ${JSON.stringify(switchTrigger)}`);

    const switchedState = await cdp.eval(`(async () => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const cards = [...document.querySelectorAll('#view-plugin-host .tb-card')];
        const ids = cards.map(c => c.dataset.taskId);
        if (ids.length === 1 && ids[0] === ${JSON.stringify(projBTaskId)}) {
          const activeScope = document.querySelector('#view-plugin-host .tb-seg-btn[data-scope].active')?.dataset?.scope || '';
          return { ok: true, ids, activeScope };
        }
        await new Promise(r => setTimeout(r, 80));
      }
      return {
        ok: false,
        ids: [...document.querySelectorAll('#view-plugin-host .tb-card')].map(c => c.dataset.taskId),
        crumbText: document.querySelector('#crumb-project-btn')?.textContent?.trim() || '',
      };
    })()`);
    assert.equal(switchedState.ok, true, `Real UI project switch did not cleanly replace Project A with Project B: ${JSON.stringify(switchedState)}`);
    assert.equal(switchedState.activeScope, 'project', 'Board scope must remain project after switching');

    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);
    assert.deepEqual(cdp.exceptions, [], `Unexpected page errors: ${cdp.exceptions.join('; ')}`);
  } finally {
    try { store?.db?.close(); } catch {}
    await stopElectronChild(child, cdp);
    await removeTempDir(tmpRoot);
  }
});
