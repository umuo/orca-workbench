import test from 'node:test';
import assert from 'node:assert/strict';

import { sanitizeAppSettings } from '../runtime/app-settings.mjs';
import { createNotificationCoordinator } from '../runtime/notifications.mjs';
import { TaskStore } from '../runtime/task-store.mjs';

test('AppSettings preserves notification defaults and boolean overrides', () => {
  const defaults = sanitizeAppSettings({});
  assert.equal(defaults.desktopNotifications, true);
  assert.equal(defaults.notifyOnlyWhenUnfocused, true);
  assert.equal(defaults.dockBadgeEnabled, true);

  const disabled = sanitizeAppSettings({
    desktopNotifications: false,
    notifyOnlyWhenUnfocused: false,
    dockBadgeEnabled: false,
  });
  assert.equal(disabled.desktopNotifications, false);
  assert.equal(disabled.notifyOnlyWhenUnfocused, false);
  assert.equal(disabled.dockBadgeEnabled, false);
});

test('NotificationCoordinator dispatches notifications with dedupe, focus gating, click navigation, and Dock badge sync', () => {
  let focused = false;
  let badge = null;
  let attentionCount = 2;
  let navigated = null;
  const shown = [];
  const settings = {
    desktopNotifications: true,
    notifyOnlyWhenUnfocused: true,
    dockBadgeEnabled: true,
  };

  const coord = createNotificationCoordinator({
    isWindowFocused: () => focused,
    isNotificationSupported: () => true,
    showNotification: payload => {
      shown.push(payload);
    },
    setDockBadge: txt => {
      badge = txt;
    },
    getSettings: () => settings,
    getAttentionCount: () => attentionCount,
    getRunContext: runId => ({ conversationId: `conv-${runId}`, goal: '优化工作台体验' }),
    onNavigate: target => {
      navigated = target;
    },
    isSuppressed: () => false,
    dedupeTtlMs: 8000,
    badgeDebounceMs: 0,
  });

  // 1. Approval notification fires when unfocused
  const r1 = coord.handleRuntimeEvent({
    type: 'approval.requested',
    runId: 'run-1',
    taskId: 'task-1',
    payload: { id: 'ap-1', title: '确认合并本地分支', hardRedline: false },
  });
  assert.equal(r1.notified, true);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].title, '需要人工审批');
  assert.deepEqual(shown[0].navigate, {
    kind: 'approval',
    conversationId: 'conv-run-1',
    runId: 'run-1',
    taskId: 'task-1',
    approvalId: 'ap-1',
  });
  assert.equal(badge, '2');

  // Click notification invokes onNavigate with target payload
  shown[0].onClick();
  assert.deepEqual(navigated, shown[0].navigate);

  // 2. Same approval event within dedupe TTL is suppressed
  const rDup = coord.handleRuntimeEvent({
    type: 'approval.requested',
    runId: 'run-1',
    taskId: 'task-1',
    payload: { id: 'ap-1', title: '确认合并本地分支' },
  });
  assert.equal(rDup.notified, false);
  assert.equal(rDup.reason, 'deduped');
  assert.equal(shown.length, 1);

  // 3. Hard redline uses distinct warning title
  const rRedline = coord.handleRuntimeEvent({
    type: 'approval.requested',
    runId: 'run-1',
    taskId: 'task-2',
    payload: { id: 'ap-2', title: '执行 rm 操作', hardRedline: true },
  });
  assert.equal(rRedline.notified, true);
  assert.equal(shown[1].title, '⚠️ 安全硬红线审批');

  // 4. Focus gating blocks showing notification while window is focused
  focused = true;
  const rFocused = coord.handleRuntimeEvent({
    type: 'run.updated',
    runId: 'run-2',
    payload: { status: 'COMPLETED' },
  });
  assert.equal(rFocused.notified, false);
  assert.equal(rFocused.descriptor?.title, '任务已完成');
  assert.equal(shown.length, 2);

  // 5. notifyOnlyWhenUnfocused = false allows notifications even when focused
  settings.notifyOnlyWhenUnfocused = false;
  const rUnblocked = coord.handleRuntimeEvent({
    type: 'delivery.updated',
    runId: 'run-3',
    payload: { status: 'pending', deliveryId: 'del-3', delivery: { id: 'del-3', runId: 'run-3', summary: '代码修复待验收' } },
  });
  assert.equal(rUnblocked.notified, true);
  assert.equal(shown[2].title, '交付就绪，等你验收');
  assert.equal(shown[2].navigate.deliveryId, 'del-3');

  // 6. Disabling dockBadgeEnabled clears badge immediately
  settings.dockBadgeEnabled = false;
  assert.equal(coord.syncDockBadgeNow(), '');
  assert.equal(badge, '');

  // Re-enabling shows live count
  settings.dockBadgeEnabled = true;
  attentionCount = 5;
  assert.equal(coord.syncDockBadgeNow(), '5');
  assert.equal(badge, '5');

  // 7. desktopNotifications = false disables notifications cleanly
  settings.desktopNotifications = false;
  const rDisabled = coord.handleRuntimeEvent({
    type: 'task.updated',
    runId: 'run-4',
    taskId: 'task-4',
    payload: { state: 'FAILED', waitingReason: '测试未通过' },
  });
  assert.equal(rDisabled.notified, false);
  assert.equal(coord.getState().history.at(-1)?.suppressedReason, 'disabled_by_setting');

  coord.dispose();
});

test('TaskStore.countPendingAttention counts approvals, unblocked deliveries, active failed tasks, and workflow waiting input while skipping archived conversations', () => {
  const store = new TaskStore(':memory:');
  try {
    assert.equal(store.countPendingAttention(), 0);

    // Active conversation + run with a failed task
    store.upsertConversation({ id: 'conv-active', title: '活动对话' });
    const [t1] = store.record('活动目标', [
      { id: 'step-1', kind: 'execute', mode: 'read-only', agentId: 'a1', objective: 'obj', acceptance: 'acc', state: 'READY' },
    ], null, { conversation: 'conv-active' });
    store.startAttempt(t1.taskId);
    store.transitionTask(t1.taskId, 'FAILED', { waitingReason: '运行超时' });
    assert.equal(store.countPendingAttention(), 1);

    // Pending approval on same run -> +1
    store.db.prepare(`
      INSERT INTO sa_approvals (id, run_id, task_id, kind, title, description, action_digest, payload_json, decision, expires_at)
      VALUES (?, ?, ?, 'merge', '批准合并', 'desc', 'digest1', '{}', 'pending', datetime('now', '+1 hour'))
    `).run('ap-active', t1.runId, t1.taskId);
    assert.equal(store.countPendingAttention(), 2);

    // Pending delivery blocked by pending approval on the SAME run is not double-counted
    store.db.prepare(`
      INSERT INTO sa_deliveries (id, work_id, run_id, conversation_id, round_no, title, acceptance_status, created, updated)
      VALUES (?, ?, ?, ?, 1, '交付1', 'pending', datetime('now'), datetime('now'))
    `).run('del-blocked', 'w-1', t1.runId, 'conv-active');
    assert.equal(store.countPendingAttention(), 2);

    // Separate run with unblocked pending delivery -> +1 (total 3)
    const [t2] = store.record('交付目标', [
      { id: 'step-2', kind: 'execute', mode: 'read-only', agentId: 'a1', objective: 'obj2', acceptance: 'acc2', state: 'READY' },
    ], null, { conversation: 'conv-active' });
    store.db.prepare(`
      INSERT INTO sa_deliveries (id, work_id, run_id, conversation_id, round_no, title, acceptance_status, created, updated)
      VALUES (?, ?, ?, ?, 1, '交付2', 'pending', datetime('now'), datetime('now'))
    `).run('del-open', 'w-2', t2.runId, 'conv-active');
    assert.equal(store.countPendingAttention(), 3);

    // Workflow waiting_user_input -> +1 (total 4)
    store.db.prepare(`
      INSERT INTO sa_workflow_sessions (work_id, conversation_id, mode, original_goal, executor_agent_id, verifier_agent_id, phase, created, updated)
      VALUES (?, ?, 'duo', '双Agent', 'a1', 'a2', 'waiting_user_input', datetime('now'), datetime('now'))
    `).run('w-wait', 'conv-active');
    assert.equal(store.countPendingAttention(), 4);

    // Archiving conversation drops its attention counts to 0
    store.db.prepare('UPDATE sa_conversations SET archived = 1 WHERE id = ?').run('conv-active');
    assert.equal(store.countPendingAttention(), 0);
  } finally {
    store.db.close();
  }
});
