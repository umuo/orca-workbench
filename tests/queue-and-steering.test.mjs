import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TaskStore } from '../runtime/task-store.mjs';
import { TurnQueueCoordinator } from '../runtime/turn-queue.mjs';
import { handleUserTurn } from '../runtime/supervisor.mjs';

function makeTempStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-queue-steer-'));
  const sqlitePath = path.join(dir, 'super-agent.sqlite');
  const store = new TaskStore(sqlitePath);
  return {
    dir,
    sqlitePath,
    store,
    cleanup() {
      try { store.db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createMockOpenAiSseServer(onRequest) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      const idx = requests.length + 1;
      const entry = {
        index: idx,
        url: req.url,
        stream: Boolean(parsed.stream),
        model: parsed.model,
        messages: parsed.messages || [],
        aborted: false,
        startedAt: Date.now(),
        endedAt: null,
      };
      requests.push(entry);

      res.on('close', () => {
        if (!res.writableEnded) {
          entry.aborted = true;
          entry.endedAt = Date.now();
        }
      });

      const sendReply = (text) => {
        if (res.writableEnded || entry.aborted) return;
        if (parsed.stream) {
          if (!res.headersSent) {
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
            });
          }
          const mkChunk = (delta, finish = null, usage = undefined) =>
            `data: ${JSON.stringify({
              id: `chatcmpl-mock-${idx}`,
              object: 'chat.completion.chunk',
              created: 1700000000,
              model: parsed.model || 'mock-coord',
              choices: [{ index: 0, delta, finish_reason: finish }],
              ...(usage ? { usage } : {}),
            })}\n\n`;
          res.write(mkChunk({ role: 'assistant', content: text }));
          res.write(mkChunk({}, 'stop', { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }));
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: `chatcmpl-mock-${idx}`,
            object: 'chat.completion',
            created: 1700000000,
            model: parsed.model || 'mock-coord',
            choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }));
        }
        entry.endedAt = Date.now();
      };

      const startStreaming = () => {
        if (res.headersSent || res.writableEnded) return;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        });
        res.write(`data: ${JSON.stringify({
          id: `chatcmpl-mock-${idx}`,
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: parsed.model || 'mock-coord',
          choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
        })}\n\n`);
      };

      void Promise.resolve(onRequest({
        entry,
        parsed,
        req,
        res,
        startStreaming,
        sendReply,
      })).catch(err => {
        if (!res.writableEnded) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: err?.message || 'mock error' } }));
        }
      });
    });
  });

  return {
    server,
    requests,
    async listen() {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      return `http://127.0.0.1:${port}/v1`;
    },
    close() {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

test('Per-conversation queue persists across SQLite restart, supports CRUD/reorder, and isolates A vs B', () => {
  const { sqlitePath, store, cleanup } = makeTempStore();
  try {
    const convA = randomUUID();
    const convB = randomUUID();
    store.upsertConversation({ id: convA, title: '会话 A' });
    store.upsertConversation({ id: convB, title: '会话 B' });

    const r1 = store.enqueueMessage({ conversationId: convA, content: '补文档' });
    assert.equal(r1.queue.items.length, 1);
    const r2 = store.enqueueMessage({ conversationId: convA, content: '添加测试' });
    assert.equal(r2.queue.items.map(i => i.content).join(','), '补文档,添加测试');
    const r3 = store.enqueueMessage({ conversationId: convA, content: '临时多余消息' });
    assert.equal(r3.queue.items.length, 3);

    // Edit item #1 then restore it
    const edited = store.updateQueuedMessage(convA, r1.item.id, '补 API 文档');
    assert.equal(edited.queue.items[0].content, '补 API 文档');
    store.updateQueuedMessage(convA, r1.item.id, '补文档');

    // Reorder item #1 down then back up
    const movedDown = store.reorderQueuedMessage(convA, r1.item.id, { direction: 'down' });
    assert.deepEqual(movedDown.queue.items.map(i => i.content), ['添加测试', '补文档', '临时多余消息']);
    const movedUp = store.reorderQueuedMessage(convA, r1.item.id, { direction: 'up' });
    assert.deepEqual(movedUp.queue.items.map(i => i.content), ['补文档', '添加测试', '临时多余消息']);

    // Withdraw temp item
    const removed = store.removeQueuedMessage(convA, r3.item.id);
    assert.deepEqual(removed.queue.items.map(i => i.content), ['补文档', '添加测试']);

    // Pause with reason and persist across TaskStore restart
    store.setQueuePaused(convA, {
      paused: true,
      reason: 'manual_stop',
      detail: '已手动停止当前任务，排队消息已保留；点击「恢复队列」后逐条执行。',
    });

    // Conversation B stays completely empty
    assert.deepEqual(store.getQueueState(convB).items, []);

    store.db.close();
    const reopened = new TaskStore(sqlitePath);
    try {
      const aReloaded = reopened.getQueueState(convA);
      assert.deepEqual(aReloaded.items.map(i => i.content), ['补文档', '添加测试']);
      assert.equal(aReloaded.paused, true);
      assert.equal(aReloaded.pauseReason, 'manual_stop');
      assert.deepEqual(reopened.getQueueState(convB).items, []);

      // History includes queue & steers
      const hist = reopened.history();
      const histA = hist.find(h => h.id === convA);
      assert.ok(histA);
      assert.deepEqual(histA.queue.items.map(i => i.content), ['补文档', '添加测试']);
      assert.deepEqual(hist.find(h => h.id === convB).queue.items, []);

      // Deleting conv A removes all queued & steer rows
      reopened.createSteerRecord({
        conversationId: convA,
        runId: null,
        turnId: 't1',
        targetAgentId: 'super-agent',
        targetAgentName: '协调 Agent (Orca)',
        driverKind: 'mastra-coordinator',
        supportsLiveDelivery: true,
        content: '先检查缓存',
        deliveryStatus: 'delivered_live',
        deliveryDetail: 'ok',
      });
      reopened.deleteConversation(convA);
      assert.equal(reopened.db.prepare('SELECT COUNT(*) AS c FROM sa_queued_messages WHERE conversation_id=?').get(convA).c, 0);
      assert.equal(reopened.db.prepare('SELECT COUNT(*) AS c FROM sa_conversation_queue_state WHERE conversation_id=?').get(convA).c, 0);
      assert.equal(reopened.db.prepare('SELECT COUNT(*) AS c FROM sa_steers WHERE conversation_id=?').get(convA).c, 0);
    } finally {
      reopened.db.close();
    }
  } finally {
    cleanup();
  }
});

test('TurnQueueCoordinator consumes strictly 1 message at a time, never guesses intent, and preserves/resumes across manual stop', async () => {
  const { store, cleanup } = makeTempStore();
  const executed = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let releaseFirstQueued = null;

  const convA = randomUUID();
  const convB = randomUUID();
  store.upsertConversation({ id: convA, title: '会话 A' });
  store.upsertConversation({ id: convB, title: '会话 B' });

  // Seed an active multi-task run on convA that gets stopped mid-run
  const reqId = randomUUID();
  store.reserve(reqId, convA, '重构路由', ['codex']);
  const [task1] = store.record(
    '重构路由',
    [{ id: 't1', agentId: 'codex', roleId: 'fe', roleName: '前端', kind: 'execute', mode: 'workspace-write', objective: '修改路由', acceptance: '通过', dependsOn: [] }],
    reqId,
    { conversation: convA },
  );
  store.db.prepare("UPDATE sa_tasks SET state='RUNNING' WHERE id=?").run(task1.taskId);

  const turnQueue = new TurnQueueCoordinator({
    store,
    orchestrator: {
      isWorkflowRunning: () => false,
      cancelRun: (runId) => {
        store.db.prepare("UPDATE sa_tasks SET state='INTERRUPTED' WHERE run=? AND state='RUNNING'").run(runId);
        store.setRunStatus(runId, 'CANCELLED');
      },
    },
    resolveCoordinatorMeta: () => ({
      agentId: 'super-agent',
      agentName: '协调 Agent (Orca)',
      driverKind: 'mastra-coordinator',
      supportsLiveDelivery: true,
    }),
    executeTurn: async ({ conversationId, item }) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      executed.push({ conversationId, content: item.content, startedAt: Date.now() });
      if (item.content.includes('立刻停下来') || item.content === '补文档') {
        await new Promise(resolve => { releaseFirstQueued = resolve; });
      }
      inFlight--;
      return { outcome: 'succeeded', runId: null };
    },
  });

  try {
    const activeTurn = turnQueue.beginTurn({ conversationId: convA, runId: task1.runId, kind: 'allocate' });
    // Message deliberately phrased like an order: must NOT auto-steer or bypass queue!
    store.enqueueMessage({ conversationId: convA, content: '立刻停下来先改这个' });
    store.enqueueMessage({ conversationId: convA, content: '添加测试' });

    await new Promise(r => setTimeout(r, 30));
    assert.equal(executed.length, 0, 'Busy conversation must never dispatch queued items early or guess intent');
    assert.equal(store.listSteers(convA).length, 0, 'Queued message must never become a steer without explicit action');

    // Manual stop while busy + with an active/interrupted task -> preserves queue and pauses
    turnQueue.stopConversation(convA);
    activeTurn.finish({ outcome: 'cancelled', runId: task1.runId });
    await new Promise(r => setTimeout(r, 30));

    const stoppedState = store.getQueueState(convA);
    assert.equal(stoppedState.paused, true);
    assert.equal(stoppedState.pauseReason, 'manual_stop');
    assert.deepEqual(stoppedState.items.map(i => i.content), ['立刻停下来先改这个', '添加测试']);
    assert.equal(executed.length, 0);

    // Resume queue -> item #1 starts FIRST while item #2 remains in queue
    turnQueue.resumeQueue(convA);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(executed.length, 1);
    assert.equal(executed[0].content, '立刻停下来先改这个');
    assert.equal(inFlight, 1);
    assert.deepEqual(store.getQueueState(convA).items.map(i => i.content), ['添加测试']);

    // Complete item #1 -> ONLY THEN item #2 drains and succeeds
    assert.ok(releaseFirstQueued);
    releaseFirstQueued();
    await new Promise(r => setTimeout(r, 60));

    assert.equal(executed.length, 2);
    assert.deepEqual(executed.map(e => e.content), ['立刻停下来先改这个', '添加测试']);
    assert.equal(maxInFlight, 1);
    assert.equal(store.getQueueState(convA).items.length, 0);
    assert.equal(store.getQueueState(convB).items.length, 0);
  } finally {
    turnQueue.destroy();
    cleanup();
  }
});

test('TurnQueueCoordinator pauses queue on waiting approval and task failure', async () => {
  const { store, cleanup } = makeTempStore();
  const dispatched = [];
  const convId = randomUUID();
  store.upsertConversation({ id: convId, title: '审批与失败暂停测试' });
  const reqId = randomUUID();
  store.reserve(reqId, convId, '合并审批任务', ['codex']);
  const [t1] = store.record(
    '合并审批任务',
    [{ id: 'm1', agentId: 'codex', roleId: 'rev', roleName: '审查', kind: 'merge', mode: 'workspace-write', objective: '合并分支', acceptance: '人工批准', dependsOn: [] }],
    reqId,
    { conversation: convId },
  );

  const turnQueue = new TurnQueueCoordinator({
    store,
    executeTurn: async ({ item }) => {
      dispatched.push(item.content);
      return { outcome: 'succeeded', runId: t1.runId };
    },
  });

  try {
    store.enqueueMessage({ conversationId: convId, runId: t1.runId, content: '审批通过后再发这一条' });
    const approval = store.createApproval({
      runId: t1.runId,
      taskId: t1.taskId,
      kind: 'git_merge',
      title: '合并 feat/x -> main',
      description: '将分支 feat/x 合并至 main',
      payload: { branch: 'feat/x', targetBranch: 'main' },
    });
    store.transitionTask(t1.taskId, 'WAITING_APPROVAL', { waitingReason: '等待人工批准合并' });
    await new Promise(r => setTimeout(r, 30));

    const pausedForApproval = store.getQueueState(convId);
    assert.equal(pausedForApproval.paused, true);
    assert.equal(pausedForApproval.pauseReason, 'waiting_approval');
    assert.equal(dispatched.length, 0);
    assert.throws(() => turnQueue.resumeQueue(convId), err => err.code === 'QUEUE_BLOCKED_BY_APPROVAL');

    // Now test failure pause independently
    const convFail = randomUUID();
    store.upsertConversation({ id: convFail, title: '失败暂停测试' });
    const failReq = randomUUID();
    store.reserve(failReq, convFail, '失败任务', ['codex']);
    const [ft] = store.record(
      '失败任务',
      [{ id: 'f1', agentId: 'codex', roleId: 'fe', roleName: '前端', kind: 'execute', mode: 'workspace-write', objective: '跑构建', acceptance: '成功', dependsOn: [] }],
      failReq,
      { conversation: convFail },
    );
    store.enqueueMessage({ conversationId: convFail, runId: ft.runId, content: '失败后保留不自动发' });
    store.db.prepare("UPDATE sa_tasks SET state='FAILED' WHERE id=?").run(ft.taskId);
    store.event(ft.taskId, null, 'task.updated', { state: 'FAILED' }, { runId: ft.runId });
    await new Promise(r => setTimeout(r, 30));

    const failQueue = store.getQueueState(convFail);
    assert.equal(failQueue.paused, true);
    assert.equal(failQueue.pauseReason, 'task_failed');
    assert.deepEqual(failQueue.items.map(i => i.content), ['失败后保留不自动发']);
    assert.equal(dispatched.length, 0);

    // Resolving approval unblocks first queue after task succeeds
    store.resolveApproval(approval.id, 'approved', approval.actionDigest);
    store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed' WHERE id=?").run(t1.taskId);
    store.event(t1.taskId, null, 'task.updated', { state: 'SUCCEEDED' }, { runId: t1.runId });
    await new Promise(r => setTimeout(r, 40));
    assert.deepEqual(dispatched, ['审批通过后再发这一条']);
  } finally {
    turnQueue.destroy();
    cleanup();
  }
});

test('Real Mastra AgentController live steering delivers immediately once and never repeats on subsequent queued turns', async () => {
  const { store, cleanup } = makeTempStore();
  let releaseSecondReq = null;
  let firstReqSeenAbort = null;
  let markFirstStarted = null;
  const firstStarted = new Promise(resolve => { markFirstStarted = resolve; });
  const firstAbortedPromise = new Promise(resolve => { firstReqSeenAbort = resolve; });

  const mock = createMockOpenAiSseServer(async ({ entry, parsed, res, startStreaming, sendReply }) => {
    const userMsg = [...(parsed.messages || [])].reverse().find(m => m.role === 'user');
    const txt = typeof userMsg?.content === 'string'
      ? userMsg.content
      : JSON.stringify(userMsg?.content || '');

    if (entry.index === 1) {
      startStreaming();
      markFirstStarted();
      res.on('close', () => { if (!res.writableEnded) firstReqSeenAbort?.(); });
      return;
    }
    if (entry.index === 2) {
      // Wait briefly so we confirm steer arrived before completing
      startStreaming();
      await new Promise(r => setTimeout(r, 30));
      sendReply('收到实时引导：已优先检查前端缓存并调整方案。');
      return;
    }
    sendReply(`顺序完成：${txt.slice(0, 40)}`);
  });

  const baseUrl = await mock.listen();
  const model = {
    providerId: 'openai-compatible',
    modelId: 'mock-coord',
    url: baseUrl,
    apiKey: 'local',
    api: 'chat',
  };

  const convId = randomUUID();
  store.upsertConversation({ id: convId, title: '实时引导集成验证' });

  const turnQueue = new TurnQueueCoordinator({
    store,
    resolveCoordinatorMeta: () => ({
      agentId: 'super-agent',
      agentName: '协调 Agent (Orca)',
      driverKind: 'mastra-coordinator',
      supportsLiveDelivery: true,
    }),
    executeTurn: async ({ conversationId, item }) => {
      const h = turnQueue.beginTurn({ conversationId, runId: null, kind: 'queue-consumer' });
      try {
        const res = await handleUserTurn({
          goal: item.content,
          teamIds: [],
          model,
          historyMessages: store.listMessages(conversationId),
          onRegisterLive: live => h.registerLiveSession(live),
        });
        store.addMessage({ conversationId, runId: null, role: 'user', content: item.content });
        store.addMessage({ conversationId, runId: null, role: 'assistant', content: res.reply });
        h.finish({ outcome: 'succeeded', runId: null });
        return { outcome: 'succeeded', runId: null };
      } catch (err) {
        h.finish({ outcome: 'failed', errorMessage: err?.message });
        throw err;
      }
    },
  });

  try {
    store.addMessage({ conversationId: convId, runId: null, role: 'user', content: '重构前端路由代码' });
    const turnHandle = turnQueue.beginTurn({ conversationId: convId, runId: null, kind: 'allocate' });
    const turnPromise = handleUserTurn({
      goal: '重构前端路由代码',
      teamIds: [],
      model,
      historyMessages: [],
      onRegisterLive: live => turnHandle.registerLiveSession(live),
    }).then(res => {
      store.addMessage({ conversationId: convId, runId: null, role: 'assistant', content: res.reply });
      turnHandle.finish({ outcome: 'succeeded', runId: null });
      return res;
    });

    await firstStarted;
    // Wait until live session registers on turnHandle
    let exec = turnQueue.getExecutionState(convId);
    for (let i = 0; i < 40 && !exec.steering.supportsLiveDelivery; i++) {
      await new Promise(r => setTimeout(r, 15));
      exec = turnQueue.getExecutionState(convId);
    }
    assert.equal(exec.isBusy, true);
    assert.equal(exec.steering.supportsLiveDelivery, true);
    assert.equal(exec.steering.deliveryMode, 'live');
    assert.equal(exec.steering.targetAgentName, '协调 Agent (Orca)');

    // Queue a follow-up item and send live steer while request #1 is open
    store.enqueueMessage({ conversationId: convId, content: '补文档' });
    const steerRes = await turnQueue.steerConversation({
      conversationId: convId,
      content: '先检查前端缓存',
      expectedRunId: exec.activeRunId,
      expectedTurnId: exec.activeTurnId,
    });
    assert.equal(steerRes.ok, true);
    assert.equal(steerRes.steer.deliveryStatus, 'delivered_live');
    assert.equal(steerRes.steer.targetAgentName, '协调 Agent (Orca)');

    await firstAbortedPromise;
    const turnOut = await turnPromise;
    assert.match(turnOut.reply, /先检查前端缓存/);

    // Wait for queued "补文档" to consume sequentially after steered turn ends
    for (let i = 0; i < 60 && store.getQueueState(convId).items.length > 0; i++) {
      await new Promise(r => setTimeout(r, 25));
    }
    for (let i = 0; i < 40 && turnQueue.getExecutionState(convId).isBusy; i++) {
      await new Promise(r => setTimeout(r, 25));
    }

    assert.equal(store.getQueueState(convId).items.length, 0);
    // Request #1 (initial), Request #2 (live steer), Request #3 (queued "补文档")
    assert.equal(mock.requests.length, 3);
    assert.equal(mock.requests[0].aborted, true);
    const req2Text = JSON.stringify(mock.requests[1].messages);
    const req3LastUser = [...mock.requests[2].messages].reverse().find(m => m.role === 'user');
    const req3CurrentPrompt = String(req3LastUser?.content || '').split('【用户消息】').pop() || '';
    assert.match(req2Text, /先检查前端缓存/);
    assert.match(req3CurrentPrompt, /补文档/);
    assert.doesNotMatch(req3CurrentPrompt, /先检查前端缓存/);
    const liveSteerExecutions = mock.requests.filter(r => JSON.stringify(r.messages).includes('用户实时引导')).length;
    assert.equal(liveSteerExecutions, 1, 'Steer directive must execute at most once');

    // Only ONE steer record created and never duplicated
    assert.equal(store.listSteers(convId).length, 1);
    const msgs = store.listMessages(convId);
    assert.equal(msgs[0].content, '重构前端路由代码');
    assert.equal(msgs[1].content, '先检查前端缓存');
    assert.equal(msgs[1].metadata.kind, 'steer');
  } finally {
    turnQueue.destroy();
    mock.close();
    cleanup();
  }
});

test('Checkpoint steering honesty (unverified ACP / child worker), stale-target STEER_TARGET_ENDED, and atomic queue promotion', async () => {
  const { store, cleanup } = makeTempStore();
  let checkpointApplyCount = 0;
  const appliedBatches = [];

  const convId = randomUUID();
  store.upsertConversation({ id: convId, title: 'ACP 检查点引导与过期保护' });
  const reqId = randomUUID();
  store.reserve(reqId, convId, 'ACP 协调任务', ['claude']);
  const [task] = store.record(
    'ACP 协调任务',
    [{ id: 't1', agentId: 'claude', roleId: 'be', roleName: '后端', kind: 'execute', mode: 'workspace-write', objective: '修改接口', acceptance: '通过', dependsOn: [] }],
    reqId,
    { conversation: convId },
  );
  store.db.prepare("UPDATE sa_tasks SET state='RUNNING' WHERE id=?").run(task.taskId);

  const turnQueue = new TurnQueueCoordinator({
    store,
    resolveCoordinatorMeta: () => ({
      agentId: 'antigravity',
      agentName: '协调 Agent (Antigravity)',
      driverKind: 'antigravity-acp',
      supportsLiveDelivery: false,
    }),
    applyCheckpointSteers: async ({ runId, steers }) => {
      checkpointApplyCount++;
      appliedBatches.push({ runId, contents: steers.map(s => s.content) });
      return { outcome: 'succeeded' };
    },
  });

  try {
    const exec = turnQueue.getExecutionState(convId);
    assert.equal(exec.isBusy, true);
    assert.equal(exec.steering.supportsLiveDelivery, false);
    assert.equal(exec.steering.deliveryMode, 'checkpoint');

    // Enqueue item then promote it atomically to checkpoint steer
    const enq = store.enqueueMessage({ conversationId: convId, runId: task.runId, content: '先查后端 Redis 缓存' });
    const promoted = await turnQueue.promoteQueuedToSteer({
      conversationId: convId,
      itemId: enq.item.id,
      expectedRunId: exec.activeRunId,
      expectedTurnId: exec.activeTurnId,
    });
    assert.equal(promoted.ok, true);
    assert.equal(promoted.steer.deliveryStatus, 'queued_for_checkpoint');
    assert.equal(store.getQueueState(convId).items.length, 0, 'Promoted item must be removed from queue');

    // Finish running task -> triggers checkpoint steer application ONCE and marks it applied
    store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed' WHERE id=?").run(task.taskId);
    store.event(task.taskId, null, 'task.updated', { state: 'SUCCEEDED' }, { runId: task.runId });
    await new Promise(r => setTimeout(r, 40));

    assert.equal(checkpointApplyCount, 1);
    assert.deepEqual(appliedBatches, [{ runId: task.runId, contents: ['先查后端 Redis 缓存'] }]);
    const [steerRec] = store.listSteers(convId, task.runId);
    assert.equal(steerRec.deliveryStatus, 'applied');

    // Target has now ended -> stale steer MUST return STEER_TARGET_ENDED and preserve original text
    const stale = await turnQueue.steerConversation({
      conversationId: convId,
      content: '不要误投给下一轮',
      expectedRunId: task.runId,
      expectedTurnId: 'ended-turn-id',
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, 'STEER_TARGET_ENDED');
    assert.equal(stale.originalText, '不要误投给下一轮');
    assert.equal(store.listSteers(convId).length, 1, 'Ended target must not persist a steer record');
  } finally {
    turnQueue.destroy();
    cleanup();
  }
});

test('Regression 1: Live driver rejection preserves text, restores original queue position as retryable, records rejected receipt, and next round never secretly executes it', async () => {
  const { store, cleanup } = makeTempStore();
  const executedTurns = [];
  let checkpointApplyCount = 0;

  const convPromote = randomUUID();
  const convDirect = randomUUID();
  store.upsertConversation({ id: convPromote, title: '队列转引导拒收回归' });
  store.upsertConversation({ id: convDirect, title: '直接引导拒收回归' });

  let rejectLive = true;
  const turnQueue = new TurnQueueCoordinator({
    store,
    resolveCoordinatorMeta: () => ({
      agentId: 'super-agent',
      agentName: '协调 Agent (Orca)',
      driverKind: 'mastra-coordinator',
      supportsLiveDelivery: true,
    }),
    applyCheckpointSteers: async () => {
      checkpointApplyCount++;
      return { outcome: 'succeeded' };
    },
    executeTurn: async ({ conversationId, item }) => {
      executedTurns.push({ conversationId, content: item.content });
      return { outcome: 'succeeded', runId: null };
    },
  });

  try {
    // Subcase A: Queue item #2 promoted to steer, live driver explicitly rejects -> restored at position #2
    const tPromote = turnQueue.beginTurn({ conversationId: convPromote, runId: null, kind: 'allocate' });
    tPromote.registerLiveSession({
      driverKind: 'mastra-coordinator',
      targetAgentId: 'super-agent',
      targetAgentName: '协调 Agent (Orca)',
      supportsLiveDelivery: true,
      steerFn: async () => {
        if (rejectLive) {
          const err = new Error('工具锁定期拒收实时引导');
          err.code = 'STEER_REJECTED';
          throw err;
        }
        return { deliveredLive: true };
      },
    });

    const q1 = store.enqueueMessage({ conversationId: convPromote, content: '补文档' });
    const q2 = store.enqueueMessage({ conversationId: convPromote, content: '先检查前端缓存' });
    const q3 = store.enqueueMessage({ conversationId: convPromote, content: '添加测试' });

    const execPromote = turnQueue.getExecutionState(convPromote);
    const rejRes = await turnQueue.promoteQueuedToSteer({
      conversationId: convPromote,
      itemId: q2.item.id,
      expectedRunId: execPromote.activeRunId,
      expectedTurnId: execPromote.activeTurnId,
    });

    assert.equal(rejRes.ok, false);
    assert.equal(rejRes.code, 'STEER_REJECTED');
    assert.equal(rejRes.originalText, '先检查前端缓存');
    assert.equal(rejRes.restoredToQueue, true);
    assert.equal(rejRes.originalPosition, 2);
    assert.match(rejRes.reason, /工具锁定期拒收实时引导/);

    // Original queue order [1, 2, 3] is intact so item #2 is retryable in-place
    const restoredItems = store.getQueueState(convPromote).items;
    assert.deepEqual(
      restoredItems.map(i => [i.position, i.id, i.content]),
      [
        [1, q1.item.id, '补文档'],
        [2, q2.item.id, '先检查前端缓存'],
        [3, q3.item.id, '添加测试'],
      ],
    );

    const steersAfterReject = store.listSteers(convPromote);
    assert.equal(steersAfterReject.length, 1);
    assert.equal(steersAfterReject[0].deliveryStatus, 'rejected');
    assert.equal(steersAfterReject[0].content, '先检查前端缓存');
    assert.equal(steersAfterReject[0].deliveredAt, null);
    assert.equal(steersAfterReject[0].appliedAt, null);
    assert.match(steersAfterReject[0].deliveryDetail, /工具锁定期拒收实时引导/);
    assert.equal(store.listMessages(convPromote).some(m => m.metadata?.kind === 'steer'), false);

    // Retry promoting the restored item #2 once driver accepts -> succeeds at last
    rejectLive = false;
    const retryRes = await turnQueue.promoteQueuedToSteer({
      conversationId: convPromote,
      itemId: q2.item.id,
      expectedRunId: execPromote.activeRunId,
      expectedTurnId: execPromote.activeTurnId,
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.steer.deliveryStatus, 'delivered_live');
    assert.deepEqual(store.getQueueState(convPromote).items.map(i => [i.position, i.content]), [
      [1, '补文档'],
      [2, '添加测试'],
    ]);

    // Subcase B: Direct steer rejected -> original text recoverable, next round executes ONLY queued messages
    const tDirect = turnQueue.beginTurn({ conversationId: convDirect, runId: null, kind: 'allocate' });
    tDirect.registerLiveSession({
      driverKind: 'mastra-coordinator',
      targetAgentId: 'super-agent',
      targetAgentName: '协调 Agent (Orca)',
      supportsLiveDelivery: true,
      steerFn: async () => ({ ok: false, accepted: false, reason: '当前步骤禁止注入' }),
    });

    store.enqueueMessage({ conversationId: convDirect, content: '补文档' });
    const execDirect = turnQueue.getExecutionState(convDirect);
    const directRej = await turnQueue.steerConversation({
      conversationId: convDirect,
      content: '被拒收的直接引导',
      expectedRunId: execDirect.activeRunId,
      expectedTurnId: execDirect.activeTurnId,
    });
    assert.equal(directRej.ok, false);
    assert.equal(directRej.code, 'STEER_REJECTED');
    assert.equal(directRej.originalText, '被拒收的直接引导');
    assert.equal(directRej.steer.deliveryStatus, 'rejected');
    assert.match(directRej.steer.deliveryDetail, /当前步骤禁止注入/);

    // End turn -> next round runs strictly queued '补文档', NEVER secretly runs rejected steer
    tDirect.finish({ outcome: 'succeeded', runId: null });
    await new Promise(r => setTimeout(r, 40));

    assert.equal(checkpointApplyCount, 0);
    assert.deepEqual(
      executedTurns.filter(t => t.conversationId === convDirect).map(t => t.content),
      ['补文档'],
    );
    assert.equal(store.listMessages(convDirect).some(m => m.content.includes('被拒收的直接引导')), false);
    assert.equal(store.listSteers(convDirect)[0].deliveryStatus, 'rejected');
  } finally {
    turnQueue.destroy();
    cleanup();
  }
});

test('Regression 2: Checkpoint claim marks delivering only, execution throw updates receipt to failed with reason, preserves original text, and next round never secretly executes it', async () => {
  const { store, cleanup } = makeTempStore();
  let checkpointCalls = 0;
  let deliveringReceiptSeen = null;
  const nextTurnsExecuted = [];

  const convId = randomUUID();
  store.upsertConversation({ id: convId, title: '检查点执行抛错回归' });
  const reqId = randomUUID();
  store.reserve(reqId, convId, '运行第一轮', ['claude']);
  const [task] = store.record(
    '运行第一轮',
    [{ id: 't1', agentId: 'claude', roleId: 'be', roleName: '后端', kind: 'execute', mode: 'workspace-write', objective: '修改逻辑', acceptance: '通过', dependsOn: [] }],
    reqId,
    { conversation: convId },
  );
  store.db.prepare("UPDATE sa_tasks SET state='RUNNING' WHERE id=?").run(task.taskId);

  const turnQueue = new TurnQueueCoordinator({
    store,
    resolveCoordinatorMeta: () => ({
      agentId: 'antigravity',
      agentName: '协调 Agent (Antigravity)',
      driverKind: 'antigravity-acp',
      supportsLiveDelivery: false,
    }),
    applyCheckpointSteers: async ({ steers }) => {
      checkpointCalls++;
      // While inside checkpoint execution, receipt MUST be 'delivering' (投递中), NOT prematurely 'applied'!
      const dbSteers = store.listSteers(convId, task.runId);
      deliveringReceiptSeen = {
        paramStatus: steers[0]?.deliveryStatus,
        dbStatus: dbSteers[0]?.deliveryStatus,
        deliveredAt: dbSteers[0]?.deliveredAt,
        appliedAt: dbSteers[0]?.appliedAt,
      };
      throw new Error('驱动检查点执行异常：模型拒收请求');
    },
    executeTurn: async ({ item }) => {
      nextTurnsExecuted.push(item.content);
      return { outcome: 'succeeded', runId: null };
    },
  });

  try {
    const exec = turnQueue.getExecutionState(convId);
    const steerRes = await turnQueue.steerConversation({
      conversationId: convId,
      content: '检查点抛错测试原文',
      expectedRunId: exec.activeRunId,
      expectedTurnId: exec.activeTurnId,
    });
    assert.equal(steerRes.ok, true);
    assert.equal(steerRes.steer.deliveryStatus, 'queued_for_checkpoint');
    assert.equal(steerRes.message, null, 'Unconfirmed checkpoint steer must not be written into sa_messages before confirmation');

    store.enqueueMessage({ conversationId: convId, runId: task.runId, content: '下一轮普通消息' });

    // Finish running task -> triggers checkpoint claim + throw
    store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed' WHERE id=?").run(task.taskId);
    store.event(task.taskId, null, 'task.updated', { state: 'SUCCEEDED' }, { runId: task.runId });
    await new Promise(r => setTimeout(r, 50));

    assert.equal(checkpointCalls, 1);
    assert.deepEqual(deliveringReceiptSeen, {
      paramStatus: 'delivering',
      dbStatus: 'delivering',
      deliveredAt: null,
      appliedAt: null,
    });

    const [failedSteer] = store.listSteers(convId, task.runId);
    assert.equal(failedSteer.deliveryStatus, 'failed');
    assert.equal(failedSteer.content, '检查点抛错测试原文', 'Original steer text must stay recoverable on receipt');
    assert.equal(failedSteer.deliveredAt, null);
    assert.equal(failedSteer.appliedAt, null);
    assert.match(failedSteer.deliveryDetail, /驱动检查点执行异常：模型拒收请求/);
    assert.equal(store.listMessages(convId).some(m => m.content.includes('检查点抛错测试原文')), false);

    // Queue paused safely after steer_failed; resuming runs ONLY '下一轮普通消息'
    const qPaused = store.getQueueState(convId);
    assert.equal(qPaused.paused, true);
    assert.equal(qPaused.pauseReason, 'steer_failed');
    assert.deepEqual(qPaused.items.map(i => i.content), ['下一轮普通消息']);

    turnQueue.resumeQueue(convId);
    await new Promise(r => setTimeout(r, 50));

    assert.equal(checkpointCalls, 1, 'Failed checkpoint steer must NEVER be retried automatically on next turn');
    assert.deepEqual(nextTurnsExecuted, ['下一轮普通消息']);
    assert.equal(store.listSteers(convId, task.runId)[0].deliveryStatus, 'failed');
  } finally {
    turnQueue.destroy();
    cleanup();
  }
});

test('Regression 3: Unknown delivery outcome on connection drop (live, checkpoint, and boot crash) preserves text, avoids auto-retry, and leaves next round clean', async () => {
  const { sqlitePath, store, cleanup } = makeTempStore();
  const nextTurnsA = [];
  const nextTurnsB = [];
  let checkpointCallsB = 0;
  let seenCheckpointDelivering = null;

  const convLive = randomUUID();
  const convCkpt = randomUUID();
  store.upsertConversation({ id: convLive, title: '即时引导断连未知回归' });
  store.upsertConversation({ id: convCkpt, title: '检查点断连未知回归' });

  const turnQueue = new TurnQueueCoordinator({
    store,
    resolveCoordinatorMeta: () => ({
      agentId: 'super-agent',
      agentName: '协调 Agent (Orca)',
      driverKind: 'mastra-coordinator',
      supportsLiveDelivery: false,
    }),
    applyCheckpointSteers: async ({ runId, steers }) => {
      checkpointCallsB++;
      const row = store.listSteers(convCkpt, runId)[0];
      seenCheckpointDelivering = { param: steers[0]?.deliveryStatus, db: row?.deliveryStatus };
      const netErr = new Error('Connection closed unexpectedly');
      netErr.code = 'ECONNRESET';
      throw netErr;
    },
    executeTurn: async ({ conversationId, item }) => {
      if (conversationId === convLive) nextTurnsA.push(item.content);
      if (conversationId === convCkpt) nextTurnsB.push(item.content);
      return { outcome: 'succeeded', runId: null };
    },
  });

  try {
    // Part A: Live queue promotion disconnect -> unknown outcome, originalText preserved, NOT auto-requeued or retried
    const activeA = turnQueue.beginTurn({ conversationId: convLive, runId: null, kind: 'allocate' });
    activeA.registerLiveSession({
      driverKind: 'mastra-coordinator',
      targetAgentId: 'super-agent',
      targetAgentName: '协调 Agent (Orca)',
      supportsLiveDelivery: true,
      steerFn: async () => {
        const netErr = new Error('socket hang up');
        netErr.code = 'ECONNRESET';
        throw netErr;
      },
    });

    store.enqueueMessage({ conversationId: convLive, content: '补文档' });
    const qUnknown = store.enqueueMessage({ conversationId: convLive, content: '断连测试原文' });
    store.enqueueMessage({ conversationId: convLive, content: '添加测试' });

    const execLive = turnQueue.getExecutionState(convLive);
    const unkRes = await turnQueue.promoteQueuedToSteer({
      conversationId: convLive,
      itemId: qUnknown.item.id,
      expectedRunId: execLive.activeRunId,
      expectedTurnId: execLive.activeTurnId,
    });

    assert.equal(unkRes.ok, false);
    assert.equal(unkRes.code, 'STEER_DELIVERY_UNKNOWN');
    assert.equal(unkRes.deliveryStatus, 'unknown');
    assert.equal(unkRes.originalText, '断连测试原文');
    assert.equal(unkRes.restoredToQueue, false);

    const [steerLiveUnk] = store.listSteers(convLive);
    assert.equal(steerLiveUnk.deliveryStatus, 'unknown');
    assert.equal(steerLiveUnk.content, '断连测试原文');
    assert.equal(steerLiveUnk.deliveredAt, null);
    assert.equal(steerLiveUnk.appliedAt, null);
    assert.match(steerLiveUnk.deliveryDetail, /投递结果未知/);
    assert.equal(store.listMessages(convLive).some(m => m.content.includes('断连测试原文')), false);
    assert.deepEqual(store.getQueueState(convLive).items.map(i => i.content), ['补文档', '添加测试']);

    // Finish active turn -> ONLY queued items execute sequentially, NEVER auto-retrying unknown steer
    activeA.finish({ outcome: 'succeeded', runId: null });
    await new Promise(r => setTimeout(r, 60));
    assert.deepEqual(nextTurnsA, ['补文档', '添加测试']);
    assert.equal(store.listSteers(convLive)[0].deliveryStatus, 'unknown');

    // Part B: Checkpoint steer disconnect -> 'delivering' -> 'unknown', preserves text, no silent retry on next round
    const reqB = randomUUID();
    store.reserve(reqB, convCkpt, '检查点断连运行', ['claude']);
    const [taskB] = store.record(
      '检查点断连运行',
      [{ id: 'tb', agentId: 'claude', roleId: 'be', roleName: '后端', kind: 'execute', mode: 'read-only', objective: '分析接口', acceptance: 'ok', dependsOn: [] }],
      reqB,
      { conversation: convCkpt },
    );
    store.db.prepare("UPDATE sa_tasks SET state='RUNNING' WHERE id=?").run(taskB.taskId);

    const execB = turnQueue.getExecutionState(convCkpt);
    await turnQueue.steerConversation({
      conversationId: convCkpt,
      content: '检查点断连原文',
      expectedRunId: execB.activeRunId,
      expectedTurnId: execB.activeTurnId,
    });
    store.enqueueMessage({ conversationId: convCkpt, runId: taskB.runId, content: '后续普通消息' });

    store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED', acceptance_state='passed' WHERE id=?").run(taskB.taskId);
    store.event(taskB.taskId, null, 'task.updated', { state: 'SUCCEEDED' }, { runId: taskB.runId });
    await new Promise(r => setTimeout(r, 50));

    assert.equal(checkpointCallsB, 1);
    assert.deepEqual(seenCheckpointDelivering, { param: 'delivering', db: 'delivering' });
    const [steerCkptUnk] = store.listSteers(convCkpt, taskB.runId);
    assert.equal(steerCkptUnk.deliveryStatus, 'unknown');
    assert.equal(steerCkptUnk.content, '检查点断连原文');
    assert.equal(steerCkptUnk.deliveredAt, null);
    assert.equal(steerCkptUnk.appliedAt, null);
    assert.match(steerCkptUnk.deliveryDetail, /投递结果未知/);
    assert.equal(store.listMessages(convCkpt).some(m => m.content.includes('检查点断连原文')), false);

    const qPausedB = store.getQueueState(convCkpt);
    assert.equal(qPausedB.paused, true);
    assert.equal(qPausedB.pauseReason, 'steer_unknown');
    turnQueue.resumeQueue(convCkpt);
    await new Promise(r => setTimeout(r, 50));

    assert.equal(checkpointCallsB, 1);
    assert.deepEqual(nextTurnsB, ['后续普通消息']);
    assert.equal(store.listSteers(convCkpt, taskB.runId)[0].deliveryStatus, 'unknown');

    // Part C: Reopen after process crash mid-delivering -> reconciled to 'unknown' (not applied or re-queued)
    const inflightSteer = store.createSteerRecord({
      conversationId: convLive,
      runId: taskB.runId,
      targetAgentId: 'super-agent',
      targetAgentName: '协调 Agent',
      driverKind: 'mastra-coordinator',
      supportsLiveDelivery: false,
      content: '崩溃前正在投递中的引导',
      deliveryStatus: 'delivering',
      deliveryDetail: '正在投递',
    });
    turnQueue.destroy();
    store.db.close();

    const reopened = new TaskStore(sqlitePath);
    try {
      const reconciled = reopened.listSteers(convLive).find(s => s.id === inflightSteer.id);
      assert.equal(reconciled?.deliveryStatus, 'unknown');
      assert.equal(reconciled?.content, '崩溃前正在投递中的引导');
      assert.equal(reconciled?.appliedAt, null);
      assert.match(reconciled?.deliveryDetail || '', /投递结果未知/);
    } finally {
      reopened.db.close();
    }
  } finally {
    turnQueue.destroy();
    cleanup();
  }
});

test('Regression: STEER_TARGET_CHANGED blocks stale handoff target and preserves draft/queue, and duo checkpoint steer stays 待投递 until injected', async () => {
  const { store, cleanup } = makeTempStore();
  const convId = randomUUID();
  store.upsertConversation({ id: convId, title: '切换目标引导保护', workflowMode: 'duo' });
  const reqId = randomUUID();
  store.reserve(reqId, convId, '边界修复任务', ['antigravity', 'codex']);
  const [execTask] = store.record(
    '边界修复任务',
    [{ id: 't1', agentId: 'antigravity', roleId: 'builder', roleName: '施工方 · Antigravity', kind: 'execute', mode: 'workspace-write', objective: '修复边界条件', acceptance: 'ok', dependsOn: [] }],
    reqId,
    { conversation: convId, workId: reqId, workflowMode: 'duo', roundNo: 1 },
  );
  store.createWorkflowSession({
    workId: reqId,
    mode: 'duo',
    conversationId: convId,
    originalGoal: '边界修复任务',
    leadAgentId: 'codex',
    leadAgentName: 'Codex',
    builderAgentId: 'antigravity',
    builderAgentName: 'Antigravity',
    currentRunId: execTask.runId,
    currentRoundNo: 1,
    phase: 'building',
    ownerRole: 'builder',
    ownerLabel: '施工方 · Antigravity',
    nextStep: '施工方施工中',
  });
  store.db.prepare("UPDATE sa_tasks SET state='RUNNING' WHERE id=?").run(execTask.taskId);

  const turnQueue = new TurnQueueCoordinator({
    store,
    resolveCoordinatorMeta: () => ({
      agentId: 'super-agent',
      agentName: '协调 Agent (Orca)',
      driverKind: 'mastra-coordinator',
      supportsLiveDelivery: false,
    }),
  });

  try {
    const codingExec = turnQueue.getExecutionState(convId);
    assert.equal(codingExec.steering.targetAmbiguous, true);
    assert.equal(codingExec.steering.targetAgentId, 'antigravity');
    assert.equal(codingExec.steering.targetPhase, 'building');
    assert.match(codingExec.steering.targetSummary, /发给 施工方 · Antigravity · 第 1 轮/);

    // 1. Steer while Builder is running -> queued_for_checkpoint (not immediately applied!)
    const steerAgy = await turnQueue.steerConversation({
      conversationId: convId,
      content: '施工方注意空数组返回',
      expectedRunId: codingExec.activeRunId,
      expectedTurnId: codingExec.activeTurnId,
      expectedTargetKey: codingExec.steering.targetExecutorKey,
      expectedAgentId: 'antigravity',
      expectedPhase: 'building',
      expectedTargetLabel: '施工方 · Antigravity',
    });
    assert.equal(steerAgy.ok, true);
    assert.equal(steerAgy.steer.deliveryStatus, 'queued_for_checkpoint');
    assert.equal(steerAgy.steer.deliveredAt, null);
    assert.equal(steerAgy.steer.appliedAt, null);

    // Also enqueue one queued item before target transitions to Lead
    const queued = store.enqueueMessage({
      conversationId: convId,
      runId: execTask.runId,
      content: '不要误发给主导者的引导',
      workflowMode: 'duo',
    });

    // 2. Handoff transitions to Lead reviewing stage
    store.db.prepare("UPDATE sa_tasks SET state='SUCCEEDED' WHERE id=?").run(execTask.taskId);
    const [verifyTask] = store.record(
      '边界修复任务',
      [{ id: 'tv1', agentId: 'codex', roleId: 'lead', roleName: '主导者 · Codex', kind: 'review', mode: 'read-only', objective: '检查验收', acceptance: 'ok', dependsOn: [] }],
      reqId,
      { conversation: convId, workId: reqId, workflowMode: 'duo', roundNo: 1 },
    );
    store.updateWorkflowSession(reqId, {
      currentRunId: verifyTask.runId,
      currentRoundNo: 1,
      phase: 'lead_reviewing',
      ownerRole: 'lead',
      ownerLabel: '主导者 · Codex',
      nextStep: '主导者第 1 轮检查中',
    });
    store.db.prepare("UPDATE sa_tasks SET state='RUNNING' WHERE id=?").run(verifyTask.taskId);

    const verifyingExec = turnQueue.getExecutionState(convId);
    assert.equal(verifyingExec.steering.targetAgentId, 'codex');
    assert.equal(verifyingExec.steering.targetPhase, 'lead_reviewing');
    assert.match(verifyingExec.steering.targetSummary, /发给 主导者 · Codex · 第 1 轮/);

    // 3. Stale direct steer targeting Builder must return STEER_TARGET_CHANGED & NOT deliver to Lead
    const staleDirect = await turnQueue.steerConversation({
      conversationId: convId,
      content: '原本给施工方的提示',
      expectedRunId: codingExec.activeRunId,
      expectedTurnId: codingExec.activeTurnId,
      expectedTargetKey: codingExec.steering.targetExecutorKey,
      expectedAgentId: 'antigravity',
      expectedPhase: 'building',
      expectedTargetLabel: '施工方 · Antigravity',
    });
    assert.equal(staleDirect.ok, false);
    assert.equal(staleDirect.code, 'STEER_TARGET_CHANGED');
    assert.equal(staleDirect.originalText, '原本给施工方的提示');
    assert.equal(staleDirect.currentTargetName, '主导者 · Codex');

    // 4. Stale promoteQueuedToSteer targeting Builder must also restore queue item & reject
    const stalePromote = await turnQueue.promoteQueuedToSteer({
      conversationId: convId,
      itemId: queued.item.id,
      expectedRunId: codingExec.activeRunId,
      expectedTurnId: codingExec.activeTurnId,
      expectedTargetKey: codingExec.steering.targetExecutorKey,
      expectedAgentId: 'antigravity',
      expectedPhase: 'building',
      expectedTargetLabel: '施工方 · Antigravity',
    });
    assert.equal(stalePromote.ok, false);
    assert.equal(stalePromote.code, 'STEER_TARGET_CHANGED');
    assert.equal(stalePromote.restoredToQueue, true);
    assert.equal(store.getQueueState(convId).items.length, 1);

    // 5. Mark checkpoint steers applied strictly per target agent (Lead injection does NOT mark Builder's steer!)
    store.markCheckpointSteersAppliedForWorkflow({
      conversationId: convId,
      workId: reqId,
      roundNo: 1,
      stage: 'lead_reviewing',
      targetAgentId: 'codex',
      targetAgentName: '主导者 · Codex',
    });
    assert.equal(store.listSteers(convId).find(s => s.id === steerAgy.steer.id)?.deliveryStatus, 'queued_for_checkpoint');

    store.markCheckpointSteersAppliedForWorkflow({
      conversationId: convId,
      workId: reqId,
      roundNo: 2,
      stage: 'building',
      targetAgentId: 'antigravity',
      targetAgentName: '施工方 · Antigravity',
    });
    const appliedRec = store.listSteers(convId).find(s => s.id === steerAgy.steer.id);
    assert.equal(appliedRec?.deliveryStatus, 'applied');
    assert.ok(appliedRec?.appliedAt);
  } finally {
    turnQueue.destroy();
    cleanup();
  }
});

test('TurnQueueCoordinator exposes workflowRunning in getExecutionState and emits execution.updated on onWorkflowStarted', async () => {
  const { store, cleanup } = makeTempStore();
  const events = [];
  const activeWorkflows = new Set();
  const orchestrator = {
    isWorkflowRunning: id => activeWorkflows.has(id),
    cancelRun: () => {},
  };
  const turnQueue = new TurnQueueCoordinator({
    store,
    orchestrator,
    emitEvent: evt => events.push(evt),
  });

  try {
    const emptyExec = turnQueue.getExecutionState(null);
    assert.equal(emptyExec.workflowRunning, false);

    const convId = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, convId, '监督状态测试', ['codex']);
    const [task] = store.record(
      '监督状态测试',
      [{ id: 't1', agentId: 'codex', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '实现接口', acceptance: 'ok', dependsOn: [] }],
      reqId,
      { conversation: convId },
    );
    const runId = task.runId;

    assert.equal(turnQueue.getExecutionState(convId).workflowRunning, false);

    activeWorkflows.add(runId);
    events.length = 0;
    turnQueue.onWorkflowStarted(runId);

    const execEvents = events.filter(e => e.type === 'execution.updated' && e.conversationId === convId);
    assert.equal(execEvents.length, 1);
    assert.equal(execEvents[0].payload.workflowRunning, true);
    assert.equal(execEvents[0].payload.isBusy, true);
    assert.equal(execEvents[0].payload.activeRunId, runId);
    assert.equal(turnQueue.getExecutionState(convId).workflowRunning, true);

    activeWorkflows.delete(runId);
    events.length = 0;
    turnQueue.onWorkflowSettled(runId);
    const settledEvents = events.filter(e => e.type === 'execution.updated' && e.conversationId === convId);
    assert.ok(settledEvents.length >= 1);
    assert.equal(settledEvents.at(-1).payload.workflowRunning, false);
    assert.equal(turnQueue.getExecutionState(convId).workflowRunning, false);

    // Early-cancel race: manual stop before attachWorkflowLiveSession immediately aborts and keeps workflowRunning false
    activeWorkflows.add(runId);
    turnQueue.onWorkflowStarted(runId);
    assert.equal(turnQueue.getExecutionState(convId).workflowRunning, true);
    turnQueue.onRunManuallyStopped(runId);
    assert.equal(turnQueue.getExecutionState(convId).workflowRunning, false);
    let lateAbortCalled = false;
    const unregisterLate = turnQueue.attachWorkflowLiveSession(runId, {
      abortFn: () => { lateAbortCalled = true; },
    });
    assert.equal(lateAbortCalled, true);
    assert.equal(turnQueue.workflowLiveByConv.has(convId), false);
    unregisterLate();
    activeWorkflows.delete(runId);
    turnQueue.onWorkflowSettled(runId);
    await new Promise(r => setImmediate(r));
  } finally {
    turnQueue.destroy();
    cleanup();
  }
});
