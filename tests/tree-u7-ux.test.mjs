import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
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

test('U7 Tree: static security, boundary & unread store unit contract', async () => {
  const [indexHtml, sidebarModelSrc, agentThreadSrc, styleCss, thisTestSrc] = await Promise.all([
    readFile(path.join(APP_ROOT, 'ui/index.html'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/sidebar-model.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/agent-thread.js'), 'utf8'),
    readFile(path.join(APP_ROOT, 'ui/style.css'), 'utf8'),
    readFile(path.join(APP_ROOT, 'tests/tree-u7-ux.test.mjs'), 'utf8'),
  ]);

  assert.match(indexHtml, /script-src 'self'/, 'CSP script-src self must remain intact');
  assert.doesNotMatch(sidebarModelSrc, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/, 'sidebar-model.js must not use unsafe HTML sinks');
  assert.doesNotMatch(agentThreadSrc, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/, 'agent-thread.js must not use unsafe HTML sinks');
  assert.doesNotMatch(styleCss, /\.thread-row:hover\s+\.thread-badge[\s\S]{0,120}margin-right\s*:/, 'Hover must not shift thread badges');
  const forbiddenPathPattern = new RegExp(`/${'Volumes'}/|/${'Users'}/`);
  assert.doesNotMatch(thisTestSrc, forbiddenPathPattern, 'Test must not contain hardcoded machine paths');

  // Verify U6 footer / input boundary untouched (still read-only footer, no composer input in agent-thread.js)
  assert.match(agentThreadSrc, /footer\.id = 'agent-thread-footer'/, 'Read-only reader footer must remain untouched');
  assert.doesNotMatch(agentThreadSrc, /agent-thread-composer|sendSubtaskMessage|pauseSubtask/, 'Batch 1 must not add subthread composer or control IPC');

  // Unit-test createSidebarTreeUnreadStore & deriveSubtaskDisplayMeta in isolated VM
  const sandbox = { window: {}, globalThis: {} };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(sidebarModelSrc, sandbox);

  const api = sandbox.SuperAgentSidebar;
  assert.equal(typeof api?.createSidebarTreeUnreadStore, 'function');
  assert.equal(typeof api?.deriveSubtaskDisplayMeta, 'function');

  const store = api.createSidebarTreeUnreadStore({ maxEntries: 5, maxSeenEvents: 100 });

  // 1. 50 token-chunk message.delta events in one reply burst count as 1 unread (NOT 50!)
  let changedCount = 0;
  for (let i = 1; i <= 50; i += 1) {
    const ch = store.recordLiveEvent(
      { eventId: `d-${i}`, type: 'message.delta', taskId: 't1', runId: 'r1', payload: { text: `chunk-${i} ` } },
      { convId: 'c1', runId: 'r1', isReadingAtBottom: false, isReplay: false },
    );
    if (ch) changedCount += 1;
  }
  assert.equal(changedCount, 1, '50 message.delta chunks in one reply burst must count as 1 unread');
  assert.equal(store.getTaskUnread('c1', 'r1', 't1').count, 1);

  // 2. Noise & replay & duplicates NEVER count
  assert.equal(store.recordLiveEvent({ eventId: 'd-1', type: 'message.delta', taskId: 't1', runId: 'r1', payload: { text: 'dup' } }, { convId: 'c1', runId: 'r1' }), false);
  assert.equal(store.recordLiveEvent({ eventId: 'u-1', type: 'usage.updated', taskId: 't1', runId: 'r1', payload: { tokens: 999 } }, { convId: 'c1', runId: 'r1' }), false);
  assert.equal(store.recordLiveEvent({ eventId: 'h-1', type: 'heartbeat', taskId: 't1', runId: 'r1', payload: {} }, { convId: 'c1', runId: 'r1' }), false);
  assert.equal(store.recordLiveEvent({ eventId: 's-1', type: 'session.opened', taskId: 't1', runId: 'r1', payload: {} }, { convId: 'c1', runId: 'r1' }), false);
  assert.equal(store.recordLiveEvent({ eventId: 'rep-1', type: 'task.question_requested', taskId: 't1', runId: 'r1', payload: {} }, { convId: 'c1', runId: 'r1', isReplay: true }), false);
  assert.equal(store.getTaskUnread('c1', 'r1', 't1').count, 1, 'Tokens, heartbeats, session.opened, duplicates, and replays must never increment unread');

  // 3. Tool boundary resets burst; question & approval & important state increment cleanly
  store.recordLiveEvent({ eventId: 'tf-1', type: 'tool.finished', taskId: 't1', runId: 'r1', payload: {} }, { convId: 'c1', runId: 'r1' });
  assert.equal(store.recordLiveEvent({ eventId: 'q-1', type: 'task.question_requested', taskId: 't1', runId: 'r1', payload: {} }, { convId: 'c1', runId: 'r1' }), true);
  assert.equal(store.getTaskUnread('c1', 'r1', 't1').count, 2);
  assert.equal(store.getTaskUnread('c1', 'r1', 't1').hasQuestion, true);

  // 4. Detached read does NOT clear; atBottom clears ONLY target task
  assert.equal(store.recordLiveEvent({ eventId: 'b-1', type: 'task.updated', taskId: 't2', runId: 'r1', payload: { state: 'SUCCEEDED' } }, { convId: 'c1', runId: 'r1' }), true);
  assert.equal(store.markTaskRead('c1', 'r1', 't1', { atBottom: false }), false, 'Detached read must not clear unread');
  assert.equal(store.getTaskUnread('c1', 'r1', 't1').count, 2);
  assert.equal(store.markTaskRead('c1', 'r1', 't1', { atBottom: true }), true);
  assert.equal(store.getTaskUnread('c1', 'r1', 't1').count, 0);
  assert.equal(store.getTaskUnread('c1', 'r1', 't2').count, 1, 'Clearing target task must not clear sibling task');

  // 5. Reading at bottom ignores incoming live delta for that task
  assert.equal(store.recordLiveEvent({ eventId: 'd-live', type: 'message.delta', taskId: 't1', runId: 'r1', payload: { text: 'live' } }, { convId: 'c1', runId: 'r1', isReadingAtBottom: true }), false);
  assert.equal(store.getTaskUnread('c1', 'r1', 't1').count, 0);

  // 6. Parent & completed rollup summary
  const summary = store.summarizeConversationUnread('c1', [
    { taskId: 't1', runId: 'r1', state: 'RUNNING' },
    { taskId: 't2', runId: 'r1', state: 'SUCCEEDED' },
  ], 'r1');
  assert.equal(summary.total, 1);
  assert.equal(summary.priorityUnread, 0);
  assert.equal(summary.completedUnread, 1);

  // 7. Bounded LRU cache eviction
  for (let i = 1; i <= 8; i += 1) {
    store.recordLiveEvent({ eventId: `lru-${i}`, type: 'task.updated', taskId: `task-${i}`, runId: 'r-lru', payload: { state: 'FAILED' } }, { convId: 'c-lru', runId: 'r-lru' });
  }
  assert.ok(store.size() <= 5, `Unread store must enforce maxEntries=5 (got ${store.size()})`);
});

test('U7 Tree: real Electron sidebar tree, direct U6 reader, anchors, unread, async race & 200-conv stress', async () => {
  const screenshotDir = String(process.env.SAVE_U7_SCREENSHOTS || '').trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const workDir = await mkdtemp(path.join(resolveTestTempRoot(), 'orca-u7-tree-'));
  const userDataDir = path.join(workDir, 'user-data');
  const projA = path.join(workDir, 'project-alpha');
  const projB = path.join(workDir, 'project-beta');
  await mkdir(userDataDir, { recursive: true });

  initTempGitRepo(projA, { 'README.md': '# Alpha\n', 'src/guard.js': 'export const ok = true;\n' });
  initTempGitRepo(projB, { 'README.md': '# Beta\n', 'migrations/01.sql': 'SELECT 1;\n' });

  const convA = randomUUID();
  const convPlain = randomUUID();
  const convHist = randomUUID();
  const convB = randomUUID();
  const convDel = randomUUID();

  let runA;
  let taskA1;
  let taskA2;
  let taskA3;
  let runHistOld;
  let taskHistOld;
  let runB;
  let taskB1;
  let taskB2;
  let runDel;
  let taskDel1;

  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  try {
    // Project A: Conversation A (long main chat + 3 subtasks: RUNNING, WAITING_USER_INPUT, SUCCEEDED)
    seedStore.upsertConversation({ id: convA, title: '并行重构权限与路由鉴权', projectRoot: projA });
    for (let i = 1; i <= 14; i += 1) {
      const content = `第 ${i} 轮讨论：详细分析路由守卫、会话隔离、阅读锚点恢复与未读统计边界条件。\n\n`
        + Array.from({ length: 4 }, (_, j) => `- 要点 ${i}.${j + 1}：确保子会话切换、返回主会话以及草稿保留在长消息流下稳定不漂移。`).join('\n');
      seedStore.addMessage({
        conversationId: convA,
        runId: null,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content,
        metadata: { kind: i % 2 === 1 ? 'direct_user' : 'direct_assistant' },
      });
    }
    const tasksA = seedStore.record('重构权限校验模块并补齐端到端验证', [
      {
        id: 'auth_core_01',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '前端工程师',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '重构前端路由守卫与会话树导航状态，输出完整迁移说明',
        acceptance: '所有导航与阅读锚点保持准确',
        dependsOn: [],
      },
      {
        id: 'qa_check_02',
        agentId: 'claude',
        agent: 'Claude',
        roleName: '测试专家',
        kind: 'execute',
        mode: 'read-only',
        objective: '核对权限边界与边界异常用例',
        acceptance: '确认旧版路由兼容策略',
        dependsOn: [],
      },
      {
        id: 'doc_sync_03',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '文档专员',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '同步更新 API 变更摘要与只读约束',
        acceptance: '变更文档完整准确',
        dependsOn: [],
      },
    ], null, { conversation: convA, projectRoot: projA, workflowMode: 'orchestration' });
    runA = tasksA[0].runId;
    taskA1 = tasksA[0].taskId;
    taskA2 = tasksA[1].taskId;
    taskA3 = tasksA[2].taskId;

    const attA1 = seedStore.startAttempt(taskA1, { maxConcurrency: 10 });
    const longA1Text = Array.from({ length: 30 }, (_, i) => (
      `### A1 阶段进展 ${i + 1}\n\n正在检查模块 \`src/auth/guard-${i + 1}.ts\` 的边界逻辑与状态同步，确保返回主会话与跨父会话切换不丢草稿。\n`
    )).join('\n');
    seedStore.event(taskA1, attA1.attemptId, 'message.delta', { text: longA1Text });
    seedStore.event(taskA1, attA1.attemptId, 'tool.started', {
      toolName: 'read_file',
      toolCallId: 'tc-a1-read',
      kind: 'read',
      locations: [path.join(projA, 'src/guard.js')],
      phase: 'started',
    });
    seedStore.event(taskA1, attA1.attemptId, 'tool.finished', {
      toolName: 'read_file',
      toolCallId: 'tc-a1-read',
      kind: 'read',
      locations: [path.join(projA, 'src/guard.js')],
      phase: 'finished',
    });

    const attA2 = seedStore.startAttempt(taskA2, { maxConcurrency: 10 });
    seedStore.event(taskA2, attA2.attemptId, 'message.delta', { text: '已扫描全部路由，需要确认兼容策略后再继续。' });
    seedStore.createTaskQuestion({
      runId: runA,
      taskId: taskA2,
      attemptId: attA2.attemptId,
      requestId: 'req-q-u7-a2',
      question: '是否保留旧版兼容路由？',
      context: '发现两处历史入口依赖旧路由参数',
    });

    const attA3 = seedStore.startAttempt(taskA3, { maxConcurrency: 10 });
    seedStore.event(taskA3, attA3.attemptId, 'message.delta', { text: '已完成 API 变更文档同步与校验。' });
    seedStore.finish(taskA3, attA3.attemptId, 'SUCCEEDED', '已完成 API 变更文档同步。');

    // Project A: Plain conversation (zero tasks)
    seedStore.upsertConversation({ id: convPlain, title: '普通单轮问题咨询（无子任务）', projectRoot: projA });
    seedStore.addMessage({ conversationId: convPlain, runId: null, role: 'user', content: '解释一下本地配置文件读取顺序' });
    seedStore.addMessage({ conversationId: convPlain, runId: null, role: 'assistant', content: '先读取默认配置，再按用户目录覆盖。' });

    // Project A: Historical read-only conversation (Round 1 old + Round 2 latest)
    seedStore.upsertConversation({ id: convHist, title: '多轮历史归档会话', projectRoot: projA });
    const oldTasks = seedStore.record('第一轮历史接口兼容性清点', [
      {
        id: 'compat_audit_01',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '架构师',
        kind: 'execute',
        mode: 'read-only',
        objective: '清点第一轮历史接口兼容性',
        acceptance: '输出历史清点结果',
        dependsOn: [],
      },
    ], null, { conversation: convHist, projectRoot: projA, workflowMode: 'orchestration', deliveryRound: 1 });
    runHistOld = oldTasks[0].runId;
    taskHistOld = oldTasks[0].taskId;
    const attHistOld = seedStore.startAttempt(taskHistOld, { maxConcurrency: 10 });
    seedStore.finish(taskHistOld, attHistOld.attemptId, 'SUCCEEDED', '历史轮次持久化结论：旧版接口均已标注废弃路径。');

    const latestTasks = seedStore.record('第二轮升级指南整理', [
      {
        id: 'upgrade_doc_02',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '文档专员',
        kind: 'execute',
        mode: 'read-only',
        objective: '编写最新升级指南',
        acceptance: 'ok',
        dependsOn: [],
      },
    ], null, { conversation: convHist, projectRoot: projA, workflowMode: 'orchestration', parentRunId: runHistOld, deliveryRound: 2 });
    const attHistLatest = seedStore.startAttempt(latestTasks[0].taskId, { maxConcurrency: 10 });
    seedStore.event(latestTasks[0].taskId, attHistLatest.attemptId, 'message.delta', { text: '最新轮次已完成升级指南。' });
    seedStore.finish(latestTasks[0].taskId, attHistLatest.attemptId, 'SUCCEEDED', '最新轮次已完成升级指南。');

    // Project B: Conversation B (cross-parent & cross-project switch target)
    seedStore.upsertConversation({ id: convB, title: '项目 B 数据库迁移与校验', projectRoot: projB });
    for (let i = 1; i <= 10; i += 1) {
      seedStore.addMessage({
        conversationId: convB,
        runId: null,
        role: i % 2 === 1 ? 'user' : 'assistant',
        content: `项目 B 第 ${i} 条迁移记录：\n\n检验索引覆盖率与慢查询回归指标。`,
      });
    }
    const tasksB = seedStore.record('迁移索引并核对查询计划', [
      {
        id: 'db_migrate_01',
        agentId: 'claude',
        agent: 'Claude',
        roleName: '后端工程师',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '执行数据库索引迁移脚本并输出查询计划对比',
        acceptance: '确认无锁表风险',
        dependsOn: [],
      },
      {
        id: 'db_verify_02',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '测试专家',
        kind: 'execute',
        mode: 'read-only',
        objective: '验证迁移后事务一致性测试',
        acceptance: '全部事务测试通过',
        dependsOn: [],
      },
    ], null, { conversation: convB, projectRoot: projB, workflowMode: 'orchestration' });
    runB = tasksB[0].runId;
    taskB1 = tasksB[0].taskId;
    taskB2 = tasksB[1].taskId;

    const attB1 = seedStore.startAttempt(taskB1, { maxConcurrency: 10 });
    const longB1Text = Array.from({ length: 30 }, (_, i) => (
      `### B1 迁移步骤 ${i + 1}\n\n正在校对表 \`migrations/step_${i + 1}.sql\` 的索引覆盖率与执行耗时，确认无锁表风险。\n`
    )).join('\n');
    seedStore.event(taskB1, attB1.attemptId, 'message.delta', { text: longB1Text });

    const attB2 = seedStore.startAttempt(taskB2, { maxConcurrency: 10 });
    seedStore.event(taskB2, attB2.attemptId, 'message.delta', { text: '校验失败：检测到索引摘要不一致。' });
    seedStore.finish(taskB2, attB2.attemptId, 'FAILED', 'AssertionError: index checksum mismatch');

    // Project B: Disposable conversation for delete pruning verification
    seedStore.upsertConversation({ id: convDel, title: '待清理临时多智能体会话', projectRoot: projB });
    const tasksDel = seedStore.record('清理实验任务', [
      {
        id: 'tmp_clean_01',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '临时执行者',
        kind: 'execute',
        mode: 'read-only',
        objective: '待删除会话子任务',
        acceptance: 'ok',
        dependsOn: [],
      },
    ], null, { conversation: convDel, projectRoot: projB, workflowMode: 'orchestration' });
    runDel = tasksDel[0].runId;
    taskDel1 = tasksDel[0].taskId;
    const attDel = seedStore.startAttempt(taskDel1, { maxConcurrency: 10 });
    seedStore.event(taskDel1, attDel.attemptId, 'message.delta', { text: '临时任务日志输出' });
  } finally {
    seedStore.db.close();
  }

  await writeFile(path.join(userDataDir, 'settings.json'), JSON.stringify({
    recentProjects: [projA, projB],
    activeProjectRoot: projA,
    theme: 'dark',
    inspectorOpen: false,
  }, null, 2));

  const ids = {
    convA, runA, taskA1, taskA2, taskA3,
    convPlain,
    convHist, runHistOld, taskHistOld,
    convB, runB, taskB1, taskB2,
    convDel, runDel, taskDel1,
  };

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot: projA });
  const child = spawnElectron(port, env, APP_ROOT);
  let cdp = null;
  const consoleErrors = [];
  const pageErrors = [];
  const metrics = {};

  try {
    const page = await waitForPageTarget(port, 60000);
    cdp = new CdpClient(page.webSocketDebuggerUrl);
    cdp.ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          consoleErrors.push((msg.params.args || []).map(a => a.value ?? a.description).join(' '));
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params?.exceptionDetails || {};
          pageErrors.push(d.exception?.description || d.text || 'exception');
        }
      } catch {}
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 860, deviceScaleFactor: 1, mobile: false,
    });

    const ready = await waitForBootReady(
      cdp,
      `Boolean(document.getElementById('threads') && typeof drafts !== 'undefined' && Array.isArray(drafts) && drafts.some(d => d.id === ${JSON.stringify(ids.convA)}) && drafts.some(d => d.id === ${JSON.stringify(ids.convB)}) && typeof agentThreadReader === 'object' && agentThreadReader)`,
      25000,
    );
    assert.ok(ready, 'Electron renderer did not boot with U7 fixtures');

    const setViewport = async (width, height, theme, inspectorOpen = false) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await cdp.eval(`(() => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        if (typeof showInspector === 'function') showInspector(${Boolean(inspectorOpen)}, false);
        return true;
      })()`);
      await new Promise(r => setTimeout(r, 140));
    };

    const measureLayout = async () => cdp.eval(`(() => {
      const overflowX = document.documentElement.scrollWidth > window.innerWidth + 1;
      const sidebar = document.getElementById('threads');
      const sidebarOverflowX = sidebar ? (sidebar.scrollWidth > sidebar.clientWidth + 2) : false;
      const reader = document.getElementById('agent-thread-reader');
      const readerOpen = Boolean(reader && !reader.classList.contains('hidden'));
      let clippedControls = 0;
      const checkBtns = document.querySelectorAll('#threads .subthread-item:not(.hidden), #agent-thread-reader .agent-thread-head button:not(.hidden)');
      for (const b of checkBtns) {
        if (b.offsetParent === null) continue;
        const r = b.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (r.right > window.innerWidth + 2) clippedControls += 1;
      }
      return {
        innerWidth: window.innerWidth,
        overflowX,
        sidebarOverflowX,
        readerOpen,
        clippedControls,
      };
    })()`);

    // 1. Tree structure, plain conversation zero-chrome, completed-collapsed, direct U6 reader entry & parent return
    const treeAndReturnCheck = await cdp.eval(`(async () => {
      const targetA = drafts.find(d => d.id === ${JSON.stringify(ids.convA)});
      await openDraft(targetA);
      await new Promise(r => setTimeout(r, 250));

      // Plain conversation must have NO expand button & NO subthread list
      const plainEntry = document.querySelector('[data-thread-id="${ids.convPlain}"]');
      const plainExpandHidden = Boolean(plainEntry?.querySelector('.thread-expand-btn')?.classList.contains('hidden'));
      const plainSubHidden = Boolean(plainEntry?.querySelector('.subthread-list')?.classList.contains('hidden'));

      // Expand Conv A & Conv B trees
      const expA = document.querySelector('[data-thread-id="${ids.convA}"] .thread-expand-btn');
      if (expA && expA.getAttribute('aria-expanded') !== 'true') expA.click();
      const expB = document.querySelector('[data-thread-id="${ids.convB}"] .thread-expand-btn');
      if (expB && expB.getAttribute('aria-expanded') !== 'true') expB.click();
      await new Promise(r => setTimeout(r, 120));

      const entryA = document.querySelector('[data-thread-id="${ids.convA}"]');
      const doneToggleText = entryA?.querySelector('.subthread-done-toggle .subthread-done-label')?.textContent?.trim() || '';
      const doneListCollapsed = Boolean(entryA?.querySelector('.subthread-done-list')?.classList.contains('hidden'));
      const subA1Btn = entryA?.querySelector('.subthread-item[data-task-id="${ids.taskA1}"]');
      const subA1Role = subA1Btn?.querySelector('.subthread-role')?.textContent?.trim() || '';
      const subA1Action = subA1Btn?.querySelector('.subthread-action')?.textContent?.trim() || '';
      const subA1Meta = subA1Btn?.querySelector('.subthread-meta')?.textContent?.trim() || '';

      // Scroll parent main chat to mid position & write unsent main draft + selection
      const tl = document.getElementById('timeline-scroll');
      const maxTl = Math.max(0, tl.scrollHeight - tl.clientHeight);
      const savedMainTop = Math.min(320, Math.floor(maxTl * 0.5));
      tl.scrollTop = savedMainTop;
      tl.dispatchEvent(new Event('scroll'));
      const ta = document.getElementById('draft');
      ta.value = '保留主草稿 U7 未发送内容';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.focus();
      ta.setSelectionRange(2, 6);

      // Click child A1 directly in sidebar tree -> MUST open U6 reader + keep underlying pipeline positioned!
      subA1Btn.click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 40));
        if (agentThreadReader.isOpen() && !agentThreadReader.getState().loading && agentThreadReader.getState().eventCount > 0) break;
      }
      await new Promise(r => setTimeout(r, 80));

      const readerStateA1 = agentThreadReader.getState();
      const execDetailVisible = !document.getElementById('exec-detail-body')?.classList.contains('hidden');
      const agentDetailEl = document.getElementById('agent-detail');
      const agentDetailHasA1 = Boolean(
        agentDetailEl?.dataset?.taskId === ${JSON.stringify(ids.taskA1)}
        && (agentDetailEl?.textContent || '').includes('重构前端路由守卫'),
      );
      const parentHasActiveChild = Boolean(entryA?.querySelector('.thread-row')?.classList.contains('has-active-child'));
      const parentAriaCurrentWhileChildOpen = entryA?.querySelector('.thread-item')?.getAttribute('aria-current');
      const childIsReading = Boolean(subA1Btn?.classList.contains('is-reading'));
      const childAriaCurrent = subA1Btn?.getAttribute('aria-current');

      // Scroll A1 reader to mid position (detached)
      const rsc = document.getElementById('agent-thread-scroll');
      const maxA1 = Math.max(0, rsc.scrollHeight - rsc.clientHeight);
      const savedA1Top = Math.min(260, Math.floor(maxA1 * 0.45));
      rsc.scrollTop = savedA1Top;
      rsc.dispatchEvent(new Event('scroll'));
      await new Promise(r => setTimeout(r, 60));

      // Click Parent A -> returns to main chat, restores scroll <= 2px, preserves unsent draft!
      entryA.querySelector('.thread-item').click();
      await new Promise(r => setTimeout(r, 120));
      const closedAfterParentClick = !agentThreadReader.isOpen();
      const parentActiveChildCleared = !entryA.querySelector('.thread-row')?.classList.contains('has-active-child');
      const parentAriaCurrentRestored = entryA.querySelector('.thread-item')?.getAttribute('aria-current');
      const restoredMainTop = tl.scrollTop;
      const draftPreservedAfterParentReturn = document.getElementById('draft')?.value || '';

      return {
        plainExpandHidden,
        plainSubHidden,
        doneToggleText,
        doneListCollapsed,
        subA1Role,
        subA1Action,
        subA1Meta,
        savedMainTop,
        maxTl,
        maxA1,
        savedA1Top,
        readerOpenA1: readerStateA1.isOpen && readerStateA1.taskId === ${JSON.stringify(ids.taskA1)},
        execDetailVisible,
        agentDetailHasA1,
        parentHasActiveChild,
        parentAriaCurrentWhileChildOpen,
        childIsReading,
        childAriaCurrent,
        closedAfterParentClick,
        parentActiveChildCleared,
        parentAriaCurrentRestored,
        mainScrollDriftPx: Math.abs(restoredMainTop - savedMainTop),
        draftPreservedAfterParentReturn,
      };
    })()`);

    assert.equal(treeAndReturnCheck.plainExpandHidden, true, 'Plain conversation must hide tree expand button');
    assert.equal(treeAndReturnCheck.plainSubHidden, true, 'Plain conversation must hide subthread list');
    assert.equal(treeAndReturnCheck.doneToggleText, '已完成 1 项', 'Completed subtask must collapse into done group');
    assert.equal(treeAndReturnCheck.doneListCollapsed, true);
    assert.ok(treeAndReturnCheck.subA1Role.includes('前端工程师'), `Child must display role/actor (got ${treeAndReturnCheck.subA1Role})`);
    assert.ok(treeAndReturnCheck.subA1Action.length > 0, 'Child must display concise task title');
    assert.ok(treeAndReturnCheck.subA1Meta.length > 0, 'Child must display compact non-color status/elapsed cue');
    assert.ok(treeAndReturnCheck.maxTl > 100, `Parent main chat must be scrollable (maxTl=${treeAndReturnCheck.maxTl})`);
    assert.ok(treeAndReturnCheck.maxA1 > 100, `Child A1 reader must be scrollable (maxA1=${treeAndReturnCheck.maxA1})`);
    assert.equal(treeAndReturnCheck.readerOpenA1, true, 'Clicking sidebar child must directly open U6 reader');
    assert.equal(treeAndReturnCheck.execDetailVisible, true, 'Underlying pipeline detail must remain expanded');
    assert.equal(treeAndReturnCheck.agentDetailHasA1, true, 'Underlying pipeline detail must stay positioned on selected task');
    assert.equal(treeAndReturnCheck.parentHasActiveChild, true, 'Parent row must visually differentiate active child state');
    assert.equal(treeAndReturnCheck.parentAriaCurrentWhileChildOpen, 'false');
    assert.equal(treeAndReturnCheck.childIsReading, true, 'Active child must carry .is-reading highlight');
    assert.equal(treeAndReturnCheck.childAriaCurrent, 'true');
    assert.equal(treeAndReturnCheck.closedAfterParentClick, true, 'Clicking parent must close child reader and return to main chat');
    assert.equal(treeAndReturnCheck.parentActiveChildCleared, true);
    assert.equal(treeAndReturnCheck.parentAriaCurrentRestored, 'true');
    assert.ok(treeAndReturnCheck.mainScrollDriftPx <= 2, `Returning to parent main chat must preserve scroll <= 2px (got ${treeAndReturnCheck.mainScrollDriftPx}px)`);
    assert.equal(treeAndReturnCheck.draftPreservedAfterParentReturn, '保留主草稿 U7 未发送内容', 'Main draft must never be lost');

    // 2. Keyboard tree navigation (ArrowRight -> click -> Esc -> ArrowLeft)
    const kbCheck = await cdp.eval(`(async () => {
      const parentBtn = document.querySelector('[data-thread-id="${ids.convA}"] .thread-item');
      parentBtn.focus();
      parentBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      const focusedTaskAfterRight = document.activeElement?.dataset?.taskId || '';
      document.activeElement?.click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 40));
        if (agentThreadReader.isOpen() && !agentThreadReader.getState().loading) break;
      }
      const openedViaKeyboard = agentThreadReader.isOpen() && agentThreadReader.getState().taskId === focusedTaskAfterRight;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 80));
      const closedByEsc = !agentThreadReader.isOpen();
      const focusBackToChild = document.activeElement?.classList?.contains('subthread-item') && document.activeElement?.dataset?.taskId === focusedTaskAfterRight;
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      const focusMovedToParent = document.activeElement === parentBtn;
      return { focusedTaskAfterRight, openedViaKeyboard, closedByEsc, focusBackToChild, focusMovedToParent };
    })()`);
    assert.equal(kbCheck.focusedTaskAfterRight, ids.taskA1, 'ArrowRight on expanded parent must focus first child');
    assert.equal(kbCheck.openedViaKeyboard, true, 'Keyboard selection on child must open U6 reader');
    assert.equal(kbCheck.closedByEsc, true, 'Esc must close U6 reader');
    assert.equal(kbCheck.focusBackToChild, true, 'Esc must restore focus to sidebar tree child');
    assert.equal(kbCheck.focusMovedToParent, true, 'ArrowLeft on child must move focus back to parent');

    // 3. Cross-parent & cross-project A -> B -> A independent reading anchors (<= 2px) + main draft preservation
    const abaCheck = await cdp.eval(`(async () => {
      document.querySelector('[data-thread-id="${ids.convA}"] .subthread-item[data-task-id="${ids.taskA1}"]')?.click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 40));
        if (agentThreadReader.isOpen() && agentThreadReader.getState().taskId === ${JSON.stringify(ids.taskA1)} && !agentThreadReader.getState().loading) break;
      }
      await new Promise(r => setTimeout(r, 80));
      const sc = document.getElementById('agent-thread-scroll');
      const a1RestoredFirst = sc.scrollTop;

      document.querySelector('[data-thread-id="${ids.convB}"] .subthread-item[data-task-id="${ids.taskB1}"]')?.click();
      for (let i = 0; i < 50; i += 1) {
        await new Promise(r => setTimeout(r, 45));
        if (agentThreadReader.isOpen() && agentThreadReader.getState().taskId === ${JSON.stringify(ids.taskB1)} && !agentThreadReader.getState().loading && agentThreadReader.getState().eventCount > 0) break;
      }
      await new Promise(r => setTimeout(r, 80));
      const b1Opened = agentThreadReader.isOpen() && agentThreadReader.getState().convId === ${JSON.stringify(ids.convB)} && agentThreadReader.getState().taskId === ${JSON.stringify(ids.taskB1)};
      const maxB1 = Math.max(0, sc.scrollHeight - sc.clientHeight);
      const savedB1Top = Math.min(190, Math.floor(maxB1 * 0.4));
      sc.scrollTop = savedB1Top;
      sc.dispatchEvent(new Event('scroll'));
      await new Promise(r => setTimeout(r, 60));

      document.querySelector('[data-thread-id="${ids.convA}"] .subthread-item[data-task-id="${ids.taskA1}"]')?.click();
      for (let i = 0; i < 50; i += 1) {
        await new Promise(r => setTimeout(r, 45));
        if (agentThreadReader.isOpen() && agentThreadReader.getState().taskId === ${JSON.stringify(ids.taskA1)} && !agentThreadReader.getState().loading && agentThreadReader.getState().eventCount > 0) break;
      }
      await new Promise(r => setTimeout(r, 80));
      const a1RestoredAfterABA = sc.scrollTop;

      document.querySelector('[data-thread-id="${ids.convB}"] .subthread-item[data-task-id="${ids.taskB1}"]')?.click();
      for (let i = 0; i < 50; i += 1) {
        await new Promise(r => setTimeout(r, 45));
        if (agentThreadReader.isOpen() && agentThreadReader.getState().taskId === ${JSON.stringify(ids.taskB1)} && !agentThreadReader.getState().loading && agentThreadReader.getState().eventCount > 0) break;
      }
      await new Promise(r => setTimeout(r, 80));
      const b1RestoredAfterBAB = sc.scrollTop;

      document.querySelector('[data-thread-id="${ids.convA}"] .subthread-item[data-task-id="${ids.taskA1}"]')?.click();
      for (let i = 0; i < 50; i += 1) {
        await new Promise(r => setTimeout(r, 45));
        if (agentThreadReader.isOpen() && agentThreadReader.getState().taskId === ${JSON.stringify(ids.taskA1)} && !agentThreadReader.getState().loading) break;
      }
      await new Promise(r => setTimeout(r, 80));
      const draftStillA = document.getElementById('draft')?.value || '';

      return {
        b1Opened,
        savedB1Top,
        a1Drift1: Math.abs(a1RestoredFirst - ${treeAndReturnCheck.savedA1Top}),
        a1DriftABA: Math.abs(a1RestoredAfterABA - ${treeAndReturnCheck.savedA1Top}),
        b1DriftBAB: Math.abs(b1RestoredAfterBAB - savedB1Top),
        draftStillA,
      };
    })()`);
    assert.equal(abaCheck.b1Opened, true, 'Cross-parent & cross-project click must load and open B1 in U6 reader');
    assert.ok(abaCheck.a1Drift1 <= 2, `A1 reopen anchor drift must be <= 2px (got ${abaCheck.a1Drift1}px)`);
    assert.ok(abaCheck.a1DriftABA <= 2, `A->B->A anchor drift for A1 must be <= 2px (got ${abaCheck.a1DriftABA}px)`);
    assert.ok(abaCheck.b1DriftBAB <= 2, `B->A->B anchor drift for B1 must be <= 2px (got ${abaCheck.b1DriftBAB}px)`);
    assert.equal(abaCheck.draftStillA, '保留主草稿 U7 未发送内容', 'Cross-parent A->B->A switch must preserve Conv A unsent main draft');

    // Capture AFTER screenshots across 920 / 1100 dual / 1280 / 1440 light & dark
    await setViewport(1280, 860, 'dark', false);
    metrics['tree-1280-dark'] = await measureLayout();
    assert.equal(metrics['tree-1280-dark'].overflowX, false);
    assert.equal(metrics['tree-1280-dark'].sidebarOverflowX, false);
    assert.equal(metrics['tree-1280-dark'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'tree-1280-dark.png'));

    await setViewport(1440, 900, 'light', false);
    metrics['tree-1440-light'] = await measureLayout();
    assert.equal(metrics['tree-1440-light'].overflowX, false);
    assert.equal(metrics['tree-1440-light'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'tree-1440-light.png'));

    await setViewport(1100, 820, 'light', true);
    metrics['tree-1100-dual-light'] = await measureLayout();
    assert.equal(metrics['tree-1100-dual-light'].overflowX, false);
    assert.equal(metrics['tree-1100-dual-light'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'tree-1100-dual-light.png'));

    await setViewport(920, 780, 'dark', false);
    metrics['tree-920-dark'] = await measureLayout();
    assert.equal(metrics['tree-920-dark'].overflowX, false);
    assert.equal(metrics['tree-920-dark'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'tree-920-dark.png'));

    // 4. Interleaved live replies/questions/important state, collapsed rollups, detached read protection, single-target clear, replay no-noise
    await setViewport(1280, 860, 'dark', false);
    const unreadCheck = await cdp.eval(`(async () => {
      const expB = document.querySelector('[data-thread-id="${ids.convB}"] .thread-expand-btn');
      if (expB && expB.getAttribute('aria-expanded') === 'true') expB.click();
      await new Promise(r => setTimeout(r, 80));

      const a1Detached = !agentThreadReader.getState().followBottom;
      for (let i = 1; i <= 10; i += 1) {
        recordSidebarTreeUnreadFromLiveEvent({
          eventId: 'live-a1-chunk-' + i,
          runId: ${JSON.stringify(ids.runA)},
          taskId: ${JSON.stringify(ids.taskA1)},
          type: 'message.delta',
          payload: { text: '实时分段 ' + i + ' ' },
        });
      }
      recordSidebarTreeUnreadFromLiveEvent({ eventId: 'noise-tok', runId: ${JSON.stringify(ids.runA)}, taskId: ${JSON.stringify(ids.taskA1)}, type: 'usage.updated', payload: { inputTokens: 100 } });
      recordSidebarTreeUnreadFromLiveEvent({ eventId: 'noise-hb', runId: ${JSON.stringify(ids.runA)}, taskId: ${JSON.stringify(ids.taskA1)}, type: 'heartbeat', payload: {} });
      recordSidebarTreeUnreadFromLiveEvent({ eventId: 'noise-sess', runId: ${JSON.stringify(ids.runA)}, taskId: ${JSON.stringify(ids.taskA1)}, type: 'session.opened', payload: {} });

      recordSidebarTreeUnreadFromLiveEvent({ eventId: 'live-b1-delta', runId: ${JSON.stringify(ids.runB)}, taskId: ${JSON.stringify(ids.taskB1)}, type: 'message.delta', payload: { text: 'B1 实时新回复' } });
      recordSidebarTreeUnreadFromLiveEvent({ eventId: 'live-b1-q', runId: ${JSON.stringify(ids.runB)}, taskId: ${JSON.stringify(ids.taskB1)}, type: 'task.question_requested', payload: { question: '确认索引策略？' } });
      recordSidebarTreeUnreadFromLiveEvent({ eventId: 'live-a3-done', runId: ${JSON.stringify(ids.runA)}, taskId: ${JSON.stringify(ids.taskA3)}, type: 'task.updated', payload: { state: 'SUCCEEDED' } });

      await new Promise(r => setTimeout(r, 80));

      const a1UnreadWhileDetached = sidebarTreeUnread.getTaskUnread(${JSON.stringify(ids.convA)}, ${JSON.stringify(ids.runA)}, ${JSON.stringify(ids.taskA1)}).count;
      const a1PillVisibleWhileDetached = !document.querySelector('[data-thread-id="${ids.convA}"] .subthread-item[data-task-id="${ids.taskA1}"] .subthread-unread-pill')?.classList.contains('hidden');
      const bParentRolledPill = document.querySelector('[data-thread-id="${ids.convB}"] .thread-unread-pill:not(.hidden)')?.textContent?.trim() || '';
      const aDoneRolledPill = document.querySelector('[data-thread-id="${ids.convA}"] .subthread-done-unread:not(.hidden)')?.textContent?.trim() || '';

      return {
        a1Detached,
        a1UnreadWhileDetached,
        a1PillVisibleWhileDetached,
        bParentRolledPill,
        aDoneRolledPill,
      };
    })()`);

    assert.equal(unreadCheck.a1Detached, true, 'A1 must be detached before testing detached unread protection');
    assert.equal(unreadCheck.a1UnreadWhileDetached, 1, '10 chunks + token/heartbeat/session noise must yield exactly 1 unread while detached');
    assert.equal(unreadCheck.a1PillVisibleWhileDetached, true, 'Unread pill must stay visible while detached from bottom');
    assert.equal(unreadCheck.bParentRolledPill, '2 未读', 'Collapsed parent B must roll up 2 unread updates (reply + question)');
    assert.equal(unreadCheck.aDoneRolledPill, '1 未读', 'Collapsed completed group must roll up completed task unread');

    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'tree-1280-unread-collapsed-dark.png'));

    const clearAndReplayCheck = await cdp.eval(`(async () => {
      document.getElementById('agent-thread-jump-latest')?.click();
      await new Promise(r => setTimeout(r, 80));
      const a1UnreadAfterBottom = sidebarTreeUnread.getTaskUnread(${JSON.stringify(ids.convA)}, ${JSON.stringify(ids.runA)}, ${JSON.stringify(ids.taskA1)}).count;
      const b1UnreadStillIntact = sidebarTreeUnread.getTaskUnread(${JSON.stringify(ids.convB)}, ${JSON.stringify(ids.runB)}, ${JSON.stringify(ids.taskB1)}).count;
      const a3UnreadStillIntact = sidebarTreeUnread.getTaskUnread(${JSON.stringify(ids.convA)}, ${JSON.stringify(ids.runA)}, ${JSON.stringify(ids.taskA3)}).count;

      document.getElementById('agent-thread-refresh-btn')?.click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 40));
        if (!agentThreadReader.getState().loading) break;
      }
      await new Promise(r => setTimeout(r, 60));
      const a1UnreadAfterReplay = sidebarTreeUnread.getTaskUnread(${JSON.stringify(ids.convA)}, ${JSON.stringify(ids.runA)}, ${JSON.stringify(ids.taskA1)}).count;
      return { a1UnreadAfterBottom, b1UnreadStillIntact, a3UnreadStillIntact, a1UnreadAfterReplay };
    })()`);
    assert.equal(clearAndReplayCheck.a1UnreadAfterBottom, 0, 'Reaching bottom must clear target task unread');
    assert.equal(clearAndReplayCheck.b1UnreadStillIntact, 2, 'Clearing A1 must NOT clear sibling/other-conv B1 unread');
    assert.equal(clearAndReplayCheck.a3UnreadStillIntact, 1, 'Clearing A1 must NOT clear completed task A3 unread');
    assert.equal(clearAndReplayCheck.a1UnreadAfterReplay, 0, 'Replaying events must NEVER increment unread');

    // 5. Async race guard (delayed getRun + Esc cancel + rapid re-switch), retry isolation, deletion cleanup & historical read-only
    const raceAndHistCheck = await cdp.eval(`(async () => {
      const expB = document.querySelector('[data-thread-id="${ids.convB}"] .thread-expand-btn');
      if (expB && expB.getAttribute('aria-expanded') !== 'true') expB.click();
      await new Promise(r => setTimeout(r, 60));

      const origGetRun = window.desktop.getRun.bind(window.desktop);
      window.desktop.getRun = async (runId) => {
        if (runId === ${JSON.stringify(ids.runB)}) {
          await new Promise(r => setTimeout(r, 240));
        }
        return origGetRun(runId);
      };

      let escBlockedLateOpen = false;
      let rapidSwitchFinalTaskId = '';
      try {
        document.querySelector('[data-thread-id="${ids.convB}"] .subthread-item[data-task-id="${ids.taskB1}"]')?.click();
        await new Promise(r => setTimeout(r, 40));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 320));
        escBlockedLateOpen = !agentThreadReader.isOpen();

        document.querySelector('[data-thread-id="${ids.convB}"] .subthread-item[data-task-id="${ids.taskB1}"]')?.click();
        await new Promise(r => setTimeout(r, 40));
        document.querySelector('[data-thread-id="${ids.convA}"] .subthread-item[data-task-id="${ids.taskA1}"]')?.click();
        await new Promise(r => setTimeout(r, 360));
        rapidSwitchFinalTaskId = agentThreadReader.isOpen() ? agentThreadReader.getState().taskId : '';
      } finally {
        window.desktop.getRun = origGetRun;
      }

      recordSidebarTreeUnreadFromLiveEvent({ eventId: 'retry-b2-run', runId: ${JSON.stringify(ids.runB)}, taskId: ${JSON.stringify(ids.taskB2)}, type: 'task.updated', payload: { state: 'RUNNING', attemptNo: 3 } });
      recordSidebarTreeUnreadFromLiveEvent({ eventId: 'retry-b2-msg', runId: ${JSON.stringify(ids.runB)}, taskId: ${JSON.stringify(ids.taskB2)}, type: 'message.delta', payload: { text: '第 3 轮重试输出' } });
      const b2RetryUnread = sidebarTreeUnread.getTaskUnread(${JSON.stringify(ids.convB)}, ${JSON.stringify(ids.runB)}, ${JSON.stringify(ids.taskB2)}).count;
      const a1StillCleanAfterB2Retry = sidebarTreeUnread.getTaskUnread(${JSON.stringify(ids.convA)}, ${JSON.stringify(ids.runA)}, ${JSON.stringify(ids.taskA1)}).count === 0;

      recordSidebarTreeUnreadFromLiveEvent({ eventId: 'del-msg', runId: ${JSON.stringify(ids.runDel)}, taskId: ${JSON.stringify(ids.taskDel1)}, type: 'message.delta', payload: { text: '待删消息' } });
      const delHadUnreadBefore = sidebarTreeUnread.getTaskUnread(${JSON.stringify(ids.convDel)}, ${JSON.stringify(ids.runDel)}, ${JSON.stringify(ids.taskDel1)}).count === 1;
      const delDraft = drafts.find(d => d.id === ${JSON.stringify(ids.convDel)});
      void deleteConversationFromSidebar(delDraft);
      await new Promise(r => setTimeout(r, 100));
      document.getElementById('confirm-dialog-confirm')?.click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 40));
        if (!drafts.some(d => d.id === ${JSON.stringify(ids.convDel)})) break;
      }
      const delRemoved = !drafts.some(d => d.id === ${JSON.stringify(ids.convDel)});
      const delUnreadPruned = sidebarTreeUnread.getTaskUnread(${JSON.stringify(ids.convDel)}, ${JSON.stringify(ids.runDel)}, ${JSON.stringify(ids.taskDel1)}).count === 0;

      const histDraft = drafts.find(d => d.id === ${JSON.stringify(ids.convHist)});
      await openDraft(histDraft, { targetRunId: ${JSON.stringify(ids.runHistOld)}, targetTaskId: ${JSON.stringify(ids.taskHistOld)}, expandExecPanel: true, skipPipelineAutoScroll: true });
      await new Promise(r => setTimeout(r, 150));
      const histTaskObj = getDisplayedRunTasks(histDraft).find(t => t.taskId === ${JSON.stringify(ids.taskHistOld)});
      openSubtaskThread(histTaskObj, { sourceMode: 'sidebar-tree' });
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 40));
        if (agentThreadReader.isOpen() && !agentThreadReader.getState().loading) break;
      }
      await new Promise(r => setTimeout(r, 80));
      const histBadgeVisible = !document.querySelector('#agent-thread-reader .agent-thread-title-row .pill.warn')?.classList.contains('hidden');
      const histPersistedShown = (document.getElementById('agent-thread-reader')?.textContent || '').includes('旧版接口均已标注废弃路径');

      return {
        escBlockedLateOpen,
        rapidSwitchFinalTaskId,
        b2RetryUnread,
        a1StillCleanAfterB2Retry,
        delHadUnreadBefore,
        delRemoved,
        delUnreadPruned,
        histBadgeVisible,
        histPersistedShown,
      };
    })()`);

    assert.equal(raceAndHistCheck.escBlockedLateOpen, true, 'Esc during delayed cross-parent load must prevent late open');
    assert.equal(raceAndHistCheck.rapidSwitchFinalTaskId, ids.taskA1, 'Rapid B1->A1 switch must keep A1 after delayed B1 resolves');
    assert.equal(raceAndHistCheck.b2RetryUnread, 1, 'Retry reply burst on B2 must record unread for B2');
    assert.equal(raceAndHistCheck.a1StillCleanAfterB2Retry, true, 'B2 retry must not contaminate A1 unread');
    assert.equal(raceAndHistCheck.delHadUnreadBefore, true);
    assert.equal(raceAndHistCheck.delRemoved, true, 'Disposable conversation must delete cleanly');
    assert.equal(raceAndHistCheck.delUnreadPruned, true, 'Deleting conversation must prune its unread state');
    assert.equal(raceAndHistCheck.histBadgeVisible, true, 'Historical run child must show read-only badge');
    assert.equal(raceAndHistCheck.histPersistedShown, true, 'Historical run child must display persisted result honestly');

    await setViewport(1280, 860, 'light', false);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'tree-1280-historical-readonly-light.png'));

    // 6. 200-conversation stress test: zero full DOM rebuilds & zero new polling timers
    const stressCheck = await cdp.eval(`(async () => {
      agentThreadReader.close({ restoreFocus: false, restoreScroll: false });
      const origSetInterval = window.setInterval;
      let newIntervalsCreated = 0;
      window.setInterval = (...args) => {
        newIntervalsCreated += 1;
        return origSetInterval(...args);
      };

      try {
        const baseNow = Date.now();
        for (let i = 1; i <= 200; i += 1) {
          const cid = 'conv-stress-' + i;
          const rid = 'run-stress-' + i;
          drafts.push({
            id: cid,
            title: '压力测试会话 #' + i,
            projectRoot: i % 2 === 0 ? ${JSON.stringify(projA)} : ${JSON.stringify(projB)},
            runId: i <= 20 ? rid : null,
            runStatus: i <= 20 ? 'RUNNING' : 'DONE',
            plan: i <= 20 ? [{ taskId: 'task-stress-' + i, runId: rid, planKey: 'p' + i, roleName: '执行者', prompt: '子任务 #' + i, state: 'RUNNING' }] : [],
            messages: [{ role: 'user', content: '压力测试消息 #' + i }],
            updated: baseNow - i * 1000,
          });
        }
        renderSidebarThreads();
        await new Promise(r => setTimeout(r, 80));

        const initialEntries = new Map();
        for (const elNode of document.querySelectorAll('#threads .thread-entry')) {
          initialEntries.set(elNode.dataset.threadId, elNode);
        }

        const t0 = performance.now();
        for (let i = 1; i <= 20; i += 1) {
          recordSidebarTreeUnreadFromLiveEvent({
            eventId: 'stress-evt-a-' + i,
            runId: 'run-stress-' + i,
            taskId: 'task-stress-' + i,
            type: 'message.delta',
            payload: { text: 'stress delta ' + i },
          });
          recordSidebarTreeUnreadFromLiveEvent({
            eventId: 'stress-evt-b-' + i,
            runId: 'run-stress-' + i,
            taskId: 'task-stress-' + i,
            type: 'message.delta',
            payload: { text: 'stress delta chunk 2 ' + i },
          });
        }
        const s1 = drafts.find(d => d.id === 'conv-stress-1');
        if (s1) openDraft(s1);
        await new Promise(r => setTimeout(r, 120));
        const elapsedMs = Math.round(performance.now() - t0);

        let preservedNodes = 0;
        let recreatedNodes = 0;
        for (const [tid, oldNode] of initialEntries.entries()) {
          const curNode = document.querySelector('#threads .thread-entry[data-thread-id="' + CSS.escape(tid) + '"]');
          if (curNode === oldNode) preservedNodes += 1;
          else recreatedNodes += 1;
        }
        const stress1Rolled = document.querySelector('#threads .thread-entry[data-thread-id="conv-stress-1"] .thread-unread-pill:not(.hidden)')?.textContent?.trim() || '';

        return {
          totalMounted: initialEntries.size,
          preservedNodes,
          recreatedNodes,
          elapsedMs,
          newIntervalsCreated,
          stress1Rolled,
        };
      } finally {
        window.setInterval = origSetInterval;
      }
    })()`);

    assert.ok(stressCheck.totalMounted >= 200, `Expected >= 200 mounted entries (got ${stressCheck.totalMounted})`);
    assert.equal(stressCheck.recreatedNodes, 0, `200-conv stress must reuse all DOM nodes with 0 full rebuilds (recreated=${stressCheck.recreatedNodes})`);
    assert.equal(stressCheck.preservedNodes, stressCheck.totalMounted);
    assert.equal(stressCheck.newIntervalsCreated, 0, 'Must not introduce polling setInterval timers');
    assert.equal(stressCheck.stress1Rolled, '未读', 'Collapsed stress conversation must roll up unread badge in O(1)');

    metrics.afterChecks = {
      treeAndReturnCheck,
      kbCheck,
      abaCheck,
      unreadCheck,
      clearAndReplayCheck,
      raceAndHistCheck,
      stressCheck,
    };

    assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join(' | ')}`);
    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join(' | ')}`);

    if (screenshotDir) {
      await writeFile(path.join(screenshotDir, 'metrics.json'), JSON.stringify(metrics, null, 2));
    }
  } finally {
    try { cdp?.close(); } catch {}
    await stopElectronChild(child);
    await removeTempDir(workDir);
  }
});
