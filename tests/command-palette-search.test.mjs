import test from 'node:test';
import assert from 'node:assert/strict';

import { TaskStore } from '../runtime/task-store.mjs';

test('TaskStore.searchWorkspaceContent returns attention items and recent conversations on empty query', () => {
  const store = new TaskStore(':memory:');
  try {
    store.upsertConversation({ id: 'c1', title: '订单模块重构', projectRoot: '/tmp/proj-a' });
    store.upsertConversation({ id: 'c2', title: '个人笔记', projectRoot: '/tmp/proj-b' });
    store.upsertConversation({ id: 'c-arch', title: '归档对话', projectRoot: '/tmp/proj-a' });
    store.db.prepare('UPDATE sa_conversations SET archived = 1 WHERE id = ?').run('c-arch');

    const [t1] = store.record('发布验证', [
      { id: 'build', kind: 'execute', mode: 'read-only', agentId: 'a1', objective: 'obj', acceptance: 'acc', state: 'READY' },
    ], null, { conversation: 'c1', projectRoot: '/tmp/proj-a' });

    store.db.prepare(`
      INSERT INTO sa_approvals (id, run_id, task_id, kind, title, description, action_digest, payload_json, decision, expires_at)
      VALUES ('ap-pending', ?, ?, 'merge', '待合并批准', '合入主分支前需确认', 'dg1', '{}', 'pending', datetime('now', '+1 hour'))
    `).run(t1.runId, t1.taskId);

    const results = store.searchWorkspaceContent('', { projectRoot: '/tmp/proj-a' });
    assert.ok(results.some(r => r.kind === 'approval' && r.approvalId === 'ap-pending'));
    assert.ok(results.some(r => r.kind === 'conversation' && r.conversationId === 'c1'));
    assert.equal(results.some(r => r.conversationId === 'c-arch'), false);

    // Active projectRoot items appear before non-matching projects
    const projAIdx = results.findIndex(r => r.projectRoot === '/tmp/proj-a');
    const projBIdx = results.findIndex(r => r.projectRoot === '/tmp/proj-b');
    assert.ok(projAIdx >= 0 && projBIdx > projAIdx);
  } finally {
    store.db.close();
  }
});

test('TaskStore.searchWorkspaceContent matches across conversations, messages, tasks, and artifacts with LIKE escaping and project priority', () => {
  const store = new TaskStore(':memory:');
  try {
    store.upsertConversation({ id: 'c-other', title: '其他项目会话 支付结算', projectRoot: '/tmp/other' });
    store.upsertConversation({ id: 'c-main', title: '主项目性能优化', projectRoot: '/tmp/main' });
    store.upsertConversation({ id: 'c-arch', title: '已归档支付会话', projectRoot: '/tmp/main' });
    store.db.prepare('UPDATE sa_conversations SET archived = 1 WHERE id = ?').run('c-arch');

    store.addMessage({
      conversationId: 'c-main',
      role: 'user',
      content: '请帮我排查 支付结算 队列偶发超时 100% 复现的问题_check',
    });
    store.addMessage({
      conversationId: 'c-main',
      role: 'assistant',
      content: '好的，已经定位到支付队列连接池锁竞争导致超时。',
    });
    store.addMessage({
      conversationId: 'c-arch',
      role: 'user',
      content: '支付结算 归档测试消息，不应出现在结果中',
    });

    const [taskRow] = store.record('支付结算重构', [
      {
        id: 'pay-worker',
        kind: 'execute',
        mode: 'workspace-write',
        agentId: 'codex',
        objective: '重构支付结算异步幂等消费者',
        acceptance: '幂等测试通过',
        state: 'READY',
      },
    ], null, { conversation: 'c-main', projectRoot: '/tmp/main' });

    store.startAttempt(taskRow.taskId);
    store.finish(taskRow.taskId, null, 'COMPLETED', { summary: '已完成支付结算并发锁优化，P99 降至 12ms' });

    store.recordArtifact({
      runId: taskRow.runId,
      taskId: taskRow.taskId,
      kind: 'diff',
      uri: 'src/billing/settlement.js',
      content: 'diff --git a/src/billing/settlement.js\n+// 支付结算 幂等保护逻辑',
    });

    // Multi-token query spanning Chinese + English
    const hits = store.searchWorkspaceContent('支付结算 幂等', { projectRoot: '/tmp/main' });
    assert.ok(hits.some(r => r.kind === 'task' && r.taskId === taskRow.taskId));
    assert.ok(hits.some(r => r.kind === 'artifact' && r.artifactKind === 'diff'));
    assert.equal(hits.some(r => r.conversationId === 'c-arch'), false);

    // Project prioritization puts /tmp/main hits before /tmp/other
    const otherHits = store.searchWorkspaceContent('支付结算', { projectRoot: '/tmp/main' });
    const firstMain = otherHits.findIndex(r => r.projectRoot === '/tmp/main');
    const firstOther = otherHits.findIndex(r => r.projectRoot === '/tmp/other');
    assert.ok(firstMain >= 0 && firstOther > firstMain);

    // SQLite LIKE wildcard characters (%) and (_) must match literally, not match everything
    const pctHits = store.searchWorkspaceContent('100%');
    assert.equal(pctHits.length, 1);
    assert.equal(pctHits[0].kind, 'message');
    assert.ok(pctHits[0].snippet.includes('100%'));

    const underHits = store.searchWorkspaceContent('问题_check');
    assert.equal(underHits.length, 1);
    assert.ok(underHits[0].snippet.includes('问题_check'));

    const impossibleWildcard = store.searchWorkspaceContent('不存在%通配_词');
    assert.equal(impossibleWildcard.length, 0);
  } finally {
    store.db.close();
  }
});
