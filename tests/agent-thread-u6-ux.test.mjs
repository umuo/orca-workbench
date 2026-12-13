import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

test('Static & unit contract: U6 agent-thread safe DOM, CSP, scoped CSS, task-scoped replayEvents, retry errorSummary, and redaction', async () => {
  const [html, threadJs, threadCss] = await Promise.all([
    readFile(path.join(repoRoot, 'ui/index.html'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/agent-thread.js'), 'utf8'),
    readFile(path.join(repoRoot, 'ui/styles/agent-thread.css'), 'utf8'),
  ]);

  // CSP & required IDs intact
  assert.ok(html.includes("script-src 'self'"), 'CSP script-src must remain self');
  assert.ok(html.includes('id="agent-thread-reader"'));
  assert.ok(html.includes('id="agent-detail"'));
  assert.ok(html.includes('id="plan"'));
  assert.ok(html.includes('./agent-thread.js'));
  assert.ok(html.includes('./styles/agent-thread.css'));

  // Zero unsafe HTML assignment in ui/agent-thread.js
  assert.equal(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/.test(threadJs), false);

  // Scoped CSS & reduced motion & read-only terminal button suppression
  assert.ok(threadCss.includes('.agent-thread-reader .md-run-term-btn'));
  assert.ok(threadCss.includes('@media (prefers-reduced-motion: reduce)'));

  // Backend TaskStore contract: task-scoped replayEvents + retry attempt errorSummary preservation
  const tmpDir = await mkdtemp(path.join(resolveTestTempRoot(), 'orca-u6-unit-'));
  try {
    const store = new TaskStore(path.join(tmpDir, 'unit.sqlite'));
    const convId = randomUUID();
    store.upsertConversation({ id: convId, title: 'U6 Unit', projectRoot: tmpDir });
    const tasks = store.record('测试任务隔离与重试回放', [
      { id: 'unit_a', agentId: 'codex', agent: 'Codex', roleName: '开发', kind: 'execute', mode: 'workspace-write', objective: 'A', acceptance: 'ok', dependsOn: [] },
      { id: 'unit_b', agentId: 'claude', agent: 'Claude', roleName: '审查', kind: 'execute', mode: 'read-only', objective: 'B', acceptance: 'ok', dependsOn: [] },
    ], null, { conversation: convId, projectRoot: tmpDir, workflowMode: 'orchestration' });
    const tA = tasks[0];
    const tB = tasks[1];

    const a1 = store.startAttempt(tA.taskId, { maxConcurrency: 10 });
    const b1 = store.startAttempt(tB.taskId, { maxConcurrency: 10 });
    store.event(tA.taskId, a1.attemptId, 'message.delta', { text: 'A attempt 1 with Bearer superSecretToken1234567890' });
    store.event(tB.taskId, b1.attemptId, 'message.delta', { text: 'B interleaved output' });
    store.finish(tA.taskId, a1.attemptId, 'FAILED', 'Test failed: AssertionError with OPENAI_API_KEY=sk-proj-secret1234567890abcdef');
    store.retryTask(tA.taskId, { reason: 'manual_retry' });
    const a2 = store.startAttempt(tA.taskId, { maxConcurrency: 10 });
    store.event(tA.taskId, a2.attemptId, 'message.delta', { text: 'A attempt 2 fixed' });
    store.finish(tA.taskId, a2.attemptId, 'SUCCEEDED', 'Fixed cleanly');

    const replayA = store.replayEvents(tA.runId, 0, 50, { taskId: tA.taskId });
    assert.equal(replayA.hasMore, false);
    assert.ok(replayA.events.length >= 5);
    assert.ok(replayA.events.every(e => e.taskId === tA.taskId), 'Task-scoped replay must never return Task B events');

    const failedEvt = replayA.events.find(e => e.type === 'task.updated' && e.payload?.state === 'FAILED');
    assert.ok(failedEvt, 'Attempt 1 FAILED event must be replayed');
    assert.ok(String(failedEvt.payload?.errorSummary || '').includes('AssertionError'), 'Attempt 1 failure reason must survive Attempt 2 success');
    assert.equal(String(failedEvt.payload?.errorSummary || '').includes('sk-proj-secret'), false, 'Secrets in errorSummary must be redacted');

    const page1 = store.replayEvents(tA.runId, 0, 2, { taskId: tA.taskId });
    assert.equal(page1.events.length, 2);
    assert.equal(page1.hasMore, true);
    const page2 = store.replayEvents(tA.runId, page1.cursor, 50, { taskId: tA.taskId });
    assert.equal(page2.hasMore, false);
    assert.equal(page1.events.length + page2.events.length, replayA.events.length);

    store.db.close();
  } finally {
    await removeTempDir(tmpDir);
  }
});

test('Real Electron U6: wide agent thread reader, interleaved tasks, retries, tool failure, redaction, selection/code reuse, detached scroll, stale switch, historical readonly, reload & responsive widths', async () => {
  const screenshotDir = String(process.env.SAVE_U6_SCREENSHOTS || '').trim();
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true });
  }

  const runTmpDir = await mkdtemp(path.join(resolveTestTempRoot(), 'orca-u6-e2e-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const projectDir = path.join(runTmpDir, 'demo-project');
  await mkdir(userDataDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });

  const convMain = randomUUID();
  const convHist = randomUUID();
  let runMainId;
  let runHistOldId;
  let taskA1Id;
  let taskA2Id;
  let taskA3Id;
  let taskHistOldId;

  // Seed isolated SQLite DB with realistic multi-agent scenarios (no real external services)
  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  try {
    // Conversation A: Task A1 (retry + failed tool + redacted secrets + markdown code blocks + Q&A),
    // Task A2 (running, interleaved stream), Task A3 (pending Q&A)
    seedStore.upsertConversation({ id: convMain, title: 'U6 多智能体宽幅会话阅读验收', projectRoot: projectDir });
    seedStore.addMessage({
      conversationId: convMain,
      runId: null,
      role: 'user',
      content: '/orchestration 并行改造解析器脱敏、流式回放与交互问答，并汇报详细结果',
      metadata: { kind: 'direct_user', orchestrationMode: true },
    });
    const mainTasks = seedStore.record('并行改造解析器脱敏、流式回放与交互问答', [
      {
        id: 'parser_redact_01',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '核心开发',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '在 runtime/parser.mjs 中实现响应解析、密钥脱敏与单元测试，并给出核心代码说明。',
        acceptance: '所有单测通过，严禁泄漏 Bearer / API Key / 本机用户目录。',
        dependsOn: [],
      },
      {
        id: 'stream_replay_02',
        agentId: 'claude',
        agent: 'Claude',
        roleName: '前端开发',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '验证并发交织流式增量更新、离底不抢滚与代码块节点复用。',
        acceptance: '离底漂移 <= 2px，选区和已渲染代码块不被重建。',
        dependsOn: [],
      },
      {
        id: 'qa_decision_03',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '配置顾问',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '等待用户确认日志保留天数后生成默认配置。',
        acceptance: '用户答复后写入配置文件。',
        dependsOn: [],
      },
    ], null, { conversation: convMain, projectRoot: projectDir, workflowMode: 'orchestration' });

    runMainId = mainTasks[0].runId;
    taskA1Id = mainTasks[0].taskId;
    taskA2Id = mainTasks[1].taskId;
    taskA3Id = mainTasks[2].taskId;

    // Interleave Task A1 Attempt 1 (tool failure + redacted failure) & Task A2 start
    const attA1_1 = seedStore.startAttempt(taskA1Id, { maxConcurrency: 10 });
    const attA2_1 = seedStore.startAttempt(taskA2Id, { maxConcurrency: 10 });

    seedStore.event(taskA1Id, attA1_1.attemptId, 'session.opened', { sessionRef: 'acp-sess-a1-attempt1-trace' });
    seedStore.event(taskA1Id, attA1_1.attemptId, 'message.delta', {
      text: '### 第 1 轮排查\n先检查旧测试并验证敏感字段：Bearer secretTokenAlpha1234567890。\n',
    });
    // Interleaved Task A2 event (must NOT leak into A1!)
    seedStore.event(taskA2Id, attA2_1.attemptId, 'message.delta', {
      text: '### 前端流式基线\nTaskA2_ONLY_MARKER 首段已就绪。\n\n```js\nconst stableBlock = "keep-me-alive";\nconsole.log(stableBlock);\n```\n\n',
    });
    seedStore.event(taskA1Id, attA1_1.attemptId, 'tool.started', {
      toolName: 'run_tests',
      toolCallId: 'tc-fail-1',
      kind: 'execute',
      locations: [path.join(projectDir, 'tests/parser.test.mjs')],
      phase: 'started',
    });
    seedStore.event(taskA1Id, attA1_1.attemptId, 'tool.finished', {
      toolName: 'run_tests',
      toolCallId: 'tc-fail-1',
      kind: 'execute',
      locations: [path.join(projectDir, 'tests/parser.test.mjs')],
      phase: 'failed',
    });
    seedStore.finish(
      taskA1Id,
      attA1_1.attemptId,
      'FAILED',
      'AssertionError: parser missed token OPENAI_API_KEY=sk-proj-fakeSecretValue9876543210 at runtime/parser.mjs:42',
    );

    // Retry Task A1 -> Attempt 2 SUCCEEDS with cross-chunk split secrets, code blocks, redacted toolName, safe paths, permission event, and persisted Q&A
    seedStore.retryTask(taskA1Id, { reason: 'fix_redaction_rules' });
    const attA1_2 = seedStore.startAttempt(taskA1Id, { maxConcurrency: 10 });
    seedStore.event(taskA1Id, attA1_2.attemptId, 'message.delta', {
      text: '### 第 2 轮修复完成\n已补全 `Bearer` 与 `OPENAI_API_KEY` 脱敏规则，禁止回显 `sk-ant-secret999999999999`。\n跨块密钥校验：sk-abcdefghi',
    });
    seedStore.event(taskA1Id, attA1_2.attemptId, 'message.delta', {
      text: 'jklmnopqrstuv 以及环境变量 API_KEY=',
    });
    seedStore.event(taskA1Id, attA1_2.attemptId, 'message.delta', {
      text: 'crossChunkEnvVal998877\n\n```js\nexport function redactLine(line) {\n  return line.replace(/Bearer\\s+\\S+/gi, "Bearer [REDACTED]");\n}\n```\n\n```bash\nnpm test -- tests/parser.test.mjs\n```\n',
    });
    seedStore.event(taskA1Id, attA1_2.attemptId, 'tool.started', {
      toolName: 'edit_file --header "Bearer toolHeaderSecret1234567890"',
      toolCallId: 'tc-edit-2',
      kind: 'edit',
      locations: [path.join(projectDir, 'runtime/parser.mjs'), '/Users/alice/private-notes/keys.env'],
      phase: 'started',
    });
    seedStore.event(taskA1Id, attA1_2.attemptId, 'tool.finished', {
      toolName: 'edit_file --header "Bearer toolHeaderSecret1234567890"',
      toolCallId: 'tc-edit-2',
      kind: 'edit',
      locations: [path.join(projectDir, 'runtime/parser.mjs'), '/Users/alice/private-notes/keys.env'],
      phase: 'finished',
    });
    seedStore.event(taskA1Id, attA1_2.attemptId, 'permission.auto_approved', {
      toolName: 'edit_file runtime/parser.mjs',
      category: 'file_write',
      reason: '工作区内安全写操作已自动放行',
    });
    seedStore.event(taskA1Id, attA1_2.attemptId, 'task.question_requested', {
      questionId: 'q-a1-done',
      question: '是否同步脱敏日志中的 Cookie 头？',
      context: '涉及 HTTP 调试日志输出',
    });
    seedStore.event(taskA1Id, attA1_2.attemptId, 'task.question_answered', {
      questionId: 'q-a1-done',
      answer: '需要，全部替换为 [REDACTED]',
    });
    seedStore.finish(taskA1Id, attA1_2.attemptId, 'SUCCEEDED', '第 2 轮已修复脱敏并通过回归。');

    // Give Task A2 a running tool first, then long streaming Markdown with heading + code block so live deltas grow the SAME segment!
    seedStore.event(taskA2Id, attA2_1.attemptId, 'tool.started', {
      toolName: 'verify_layout',
      toolCallId: 'tc-a2-1',
      kind: 'read',
      locations: [path.join(projectDir, 'ui/agent-thread.js')],
      phase: 'started',
    });
    let longA2 = '### 同段增量流式检查\n此段将持续接收增量输出，验证已渲染标题选区与代码块零重建。\n\n```js\nconst liveSameSegmentBlock = "must-reuse";\nconsole.log(liveSameSegmentBlock);\n```\n\n';
    for (let i = 1; i <= 36; i += 1) {
      longA2 += `- 流式检查行 #${String(i).padStart(2, '0')}：校验并发节点复用与滚动锚定状态\n`;
    }
    seedStore.event(taskA2Id, attA2_1.attemptId, 'message.delta', { text: longA2 });

    // Task A3: active pending question
    const attA3_1 = seedStore.startAttempt(taskA3Id, { maxConcurrency: 10 });
    seedStore.createTaskQuestion({
      runId: runMainId,
      taskId: taskA3Id,
      attemptId: attA3_1.attemptId,
      requestId: 'req-q-a3',
      question: '请确认审计日志默认保留 7 天还是 30 天？',
      context: '决定本地 SQLite 清理周期',
    });

    // Conversation B: Historical Round 1 (missing message.delta events -> honest fallback notice!) + Round 2 (latest)
    seedStore.upsertConversation({ id: convHist, title: 'U6 历史只读与缺失提示验收', projectRoot: projectDir });
    const oldTasks = seedStore.record('第一轮历史调研任务', [
      {
        id: 'hist_old_01',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '历史分析员',
        kind: 'execute',
        mode: 'read-only',
        objective: '分析旧版本日志裁剪后的持久化回放展示。',
        acceptance: '缺失流式明细时必须诚实提示，不得编造过程。',
        dependsOn: [],
      },
    ], null, { conversation: convHist, projectRoot: projectDir, workflowMode: 'orchestration', deliveryRound: 1 });
    runHistOldId = oldTasks[0].runId;
    taskHistOldId = oldTasks[0].taskId;
    const attOld = seedStore.startAttempt(taskHistOldId, { maxConcurrency: 10 });
    // Deliberately emit NO message.delta events, only persisted final result!
    seedStore.finish(taskHistOldId, attOld.attemptId, 'SUCCEEDED', '历史轮次持久化结论：已完成旧版接口兼容性清点，共 4 处无需改动。');

    const newTasks = seedStore.record('第二轮最新执行任务', [
      {
        id: 'hist_new_01',
        agentId: 'codex',
        agent: 'Codex',
        roleName: '最新执行者',
        kind: 'execute',
        mode: 'read-only',
        objective: '第二轮复核。',
        acceptance: 'ok',
        dependsOn: [],
      },
    ], null, { conversation: convHist, projectRoot: projectDir, workflowMode: 'orchestration', parentRunId: runHistOldId, deliveryRound: 2 });
    const attNew = seedStore.startAttempt(newTasks[0].taskId, { maxConcurrency: 10 });
    seedStore.event(newTasks[0].taskId, attNew.attemptId, 'message.delta', { text: '第二轮复核已完成。' });
    seedStore.finish(newTasks[0].taskId, attNew.attemptId, 'SUCCEEDED', '第二轮复核已完成。');
  } finally {
    seedStore.db.close();
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot: projectDir });
  const child = spawnElectron(port, env, repoRoot);
  let cdp;

  try {
    const page = await waitForPageTarget(port, 60000);
    cdp = new CdpClient(page.webSocketDebuggerUrl);
    const detailedExceptions = [];
    cdp.ws.addEventListener('message', ev => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.method === 'Runtime.exceptionThrown') {
          const d = msg.params?.exceptionDetails || {};
          detailedExceptions.push(d.exception?.description || d.text || 'exception');
        }
      } catch {}
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const ready = await waitForBootReady(
      cdp,
      `Boolean(document.getElementById('agent-thread-reader') && typeof agentThreadReader === 'object' && agentThreadReader && typeof drafts !== 'undefined' && Array.isArray(drafts) && drafts.some(d => d.id === ${JSON.stringify(convMain)}))`,
    );
    assert.ok(ready, 'Electron renderer did not boot in time');

    const setViewport = async (width, height, theme, inspectorOpen = false) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await cdp.eval(`(() => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        showInspector(${JSON.stringify(inspectorOpen)}, false);
        return true;
      })()`);
      await new Promise(r => setTimeout(r, 150));
    };

    const measureReaderLayout = async () => cdp.eval(`(() => {
      const reader = document.getElementById('agent-thread-reader');
      const head = reader?.querySelector('.agent-thread-head');
      const sc = document.getElementById('agent-thread-scroll');
      if (!reader || !sc) return null;
      const r = reader.getBoundingClientRect();
      const headR = head?.getBoundingClientRect();
      const controls = [...(head?.querySelectorAll('button') || [])].filter(n => !n.closest('.hidden'));
      const clipped = controls.filter(btn => {
        const br = btn.getBoundingClientRect();
        return br.width > 0 && (br.right > r.right + 2 || br.left < r.left - 2 || (headR && br.bottom > headR.bottom + 2));
      }).length;
      return {
        readerWidth: Math.round(r.width),
        readerHeight: Math.round(r.height),
        overflowX: sc.scrollWidth > sc.clientWidth + 2,
        clippedControls: clipped,
      };
    })()`);

    // 1. Open Conversation A, expand pipeline details — verify on-demand fetch (reader NOT open yet)
    const preOpenCheck = await cdp.eval(`(async () => {
      const target = drafts.find(d => d.id === ${JSON.stringify(convMain)});
      openDraft(target);
      await new Promise(r => setTimeout(r, 350));
      const toggleBtn = document.getElementById('btn-toggle-exec-detail');
      if (toggleBtn && toggleBtn.getAttribute('aria-expanded') !== 'true') toggleBtn.click();
      await new Promise(r => setTimeout(r, 200));
      selectAgentTask(${JSON.stringify(taskA1Id)}, true, false);
      await new Promise(r => setTimeout(r, 150));
      const openBtn = document.querySelector('#agent-detail [data-action="open-agent-thread"]');
      return {
        readerHiddenBeforeClick: document.getElementById('agent-thread-reader')?.classList.contains('hidden'),
        hasPipelineOpenBtn: Boolean(openBtn),
      };
    })()`);
    assert.equal(preOpenCheck.readerHiddenBeforeClick, true);
    assert.equal(preOpenCheck.hasPipelineOpenBtn, true, 'Pipeline detail must offer 1-click open-agent-thread button');

    // 2. Click open from Pipeline Detail -> verify Task A1 wide reader content, retry attempts, failed tool, Q&A, redaction, no terminal-send, no fake input
    const a1Check = await cdp.eval(`(async () => {
      const tl = document.getElementById('timeline-scroll');
      tl.scrollTop = 120;
      const savedTlBefore = tl.scrollTop;
      const openBtn = document.querySelector('#agent-detail [data-action="open-agent-thread"]');
      openBtn.focus();
      openBtn.click();
      // Wait for on-demand replayEvents to settle
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 40));
        if (!agentThreadReader.getState().loading && agentThreadReader.getState().eventCount > 0) break;
      }
      await new Promise(r => setTimeout(r, 80));

      const reader = document.getElementById('agent-thread-reader');
      const fullText = reader.textContent || '';
      const attempts = [...reader.querySelectorAll('.agent-thread-attempt')];
      const codeBlocks = [...reader.querySelectorAll('.md-code-block')];
      const copyBtns = [...reader.querySelectorAll('.md-copy-btn')];
      const termSendBtns = [...reader.querySelectorAll('.md-run-term-btn')];
      const fakeComposerInputs = [...reader.querySelectorAll('textarea')];
      const failedTools = [...reader.querySelectorAll('.agent-thread-tool[data-tool-status="failed"]')];
      const okTools = [...reader.querySelectorAll('.agent-thread-tool[data-tool-status="finished"]')];

      // Expand first ok tool to verify safe normalized paths & redacted toolName
      if (okTools[0]) okTools[0].open = true;
      const okToolText = okTools[0]?.textContent || '';
      const segTexts = [...reader.querySelectorAll('.agent-thread-assistant')].map(n => n._segText || '').join('\\n');
      const codeTexts = codeBlocks.map(n => n._codeText || n.textContent || '').join('\\n');
      const headerActionLabels = [...document.querySelectorAll('#agent-thread-actions button')].map(b => b.textContent.trim());

      // Inject a synthetic disallowed hidden-reasoning event & verify it is DROPPED!
      agentThreadReader.ingestLiveEvent({
        eventId: 'evt-hidden-thought-drop',
        runId: ${JSON.stringify(runMainId)},
        taskId: ${JSON.stringify(taskA1Id)},
        seq: 999999,
        type: 'thought.delta',
        timestamp: new Date().toISOString(),
        payload: { text: 'SECRET_CHAIN_OF_THOUGHT_MUST_NOT_SHOW', thought: 'HIDDEN_REASONING' },
      });
      await new Promise(r => setTimeout(r, 60));
      const textAfterHidden = reader.textContent || '';

      return {
        isOpen: agentThreadReader.isOpen(),
        savedTlBefore,
        attemptCount: attempts.length,
        hasRetryDivider: Boolean(reader.querySelector('.agent-thread-retry-divider')),
        hasFailureOutcome: Boolean(reader.querySelector('.agent-thread-outcome')),
        hasCodeBlocks: codeBlocks.length >= 2,
        hasHighlightedSpans: reader.querySelectorAll('.md-code-block code.hljs span').length > 0,
        hasCopyButtons: copyBtns.length >= 2,
        zeroTerminalSendButtons: termSendBtns.length === 0,
        zeroFakeTextareas: fakeComposerInputs.length === 0,
        noDuplicateExecButtons: !headerActionLabels.some(t => /停止任务|重试|执行任务/.test(t)),
        failedToolCount: failedTools.length,
        hasSafeRelativePath: okToolText.includes('runtime/parser.mjs'),
        hasMaskedHomePath: okToolText.includes('~/private-notes/keys.env') && !okToolText.includes('/Users/alice/'),
        toolNameRedacted: !okToolText.includes('toolHeaderSecret1234567890'),
        hasPersistedQA: fullText.includes('是否同步脱敏日志中的 Cookie 头') && fullText.includes('全部替换为 [REDACTED]'),
        secretsRedacted: (
          !fullText.includes('secretTokenAlpha1234567890')
          && !fullText.includes('sk-proj-fakeSecretValue9876543210')
          && !fullText.includes('sk-ant-secret999999999999')
          && !fullText.includes('sk-abcdefghijklmnopqrstuv')
          && !fullText.includes('crossChunkEnvVal998877')
          && !segTexts.includes('sk-abcdefghijklmnopqrstuv')
          && !segTexts.includes('crossChunkEnvVal998877')
          && !codeTexts.includes('sk-abcdefghijklmnopqrstuv')
          && fullText.includes('[REDACTED]')
        ),
        noInternalWording: !fullText.includes('未编造') && !fullText.includes('不编造'),
        noCrossTaskLeakFromA2: !fullText.includes('TaskA2_ONLY_MARKER'),
        hiddenThoughtDropped: !textAfterHidden.includes('SECRET_CHAIN_OF_THOUGHT_MUST_NOT_SHOW') && !textAfterHidden.includes('HIDDEN_REASONING'),
      };
    })()`);

    assert.equal(a1Check.isOpen, true);
    assert.ok(a1Check.attemptCount >= 2, 'Retry task must display separate Attempt 1 and Attempt 2 sections');
    assert.equal(a1Check.hasRetryDivider, true, 'Retry divider must be rendered between attempts');
    assert.equal(a1Check.hasFailureOutcome, true, 'Attempt 1 failure reason must survive Attempt 2 success');
    assert.equal(a1Check.hasCodeBlocks, true, 'Markdown fenced code blocks must render cleanly');
    assert.equal(a1Check.hasHighlightedSpans, true, 'Code blocks must reuse highlight.js syntax highlighting');
    assert.equal(a1Check.hasCopyButtons, true, 'Code blocks must preserve copy button');
    assert.equal(a1Check.zeroTerminalSendButtons, true, 'Read-only agent thread must NOT expose terminal-send command buttons');
    assert.equal(a1Check.zeroFakeTextareas, true, 'Read-only agent thread must NOT mimic an editable composer');
    assert.equal(a1Check.noDuplicateExecButtons, true, 'Thread reader must not duplicate direct Start/Retry/Stop buttons');
    assert.equal(a1Check.failedToolCount, 1, 'Failed tool call must be clearly marked as failed');
    assert.equal(a1Check.hasSafeRelativePath, true, 'Project paths must be normalized to safe relative paths');
    assert.equal(a1Check.hasMaskedHomePath, true, 'Home directory paths must be masked to ~/...');
    assert.equal(a1Check.toolNameRedacted, true, 'Secrets inside toolName must be redacted');
    assert.equal(a1Check.hasPersistedQA, true, 'Persisted Q&A question and user answer must appear in timeline');
    assert.equal(a1Check.secretsRedacted, true, 'Single-chunk and cross-chunk split secrets must be redacted in DOM and copy buffers');
    assert.equal(a1Check.noInternalWording, true, 'Reader copy must not contain internal wording like 未编造/不编造');
    assert.equal(a1Check.noCrossTaskLeakFromA2, true, 'Interleaved Task A2 events must NEVER leak into Task A1');
    assert.equal(a1Check.hiddenThoughtDropped, true, 'Hidden reasoning / thought events must NEVER be rendered');

    // Capture Task A1 responsive screenshots (920 dark, 1100 dual-pane light, 1440 light)
    const metrics = {};
    await setViewport(920, 740, 'dark', false);
    metrics['thread-920-reader-dark'] = await measureReaderLayout();
    assert.equal(metrics['thread-920-reader-dark'].overflowX, false);
    assert.equal(metrics['thread-920-reader-dark'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'thread-920-reader-dark.png'));

    await setViewport(1100, 800, 'light', true);
    metrics['thread-1100-dual-reader-light'] = await measureReaderLayout();
    assert.equal(metrics['thread-1100-dual-reader-light'].overflowX, false);
    assert.equal(metrics['thread-1100-dual-reader-light'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'thread-1100-dual-reader-light.png'));

    await setViewport(1440, 900, 'light', false);
    metrics['thread-1440-reader-light'] = await measureReaderLayout();
    assert.equal(metrics['thread-1440-reader-light'].overflowX, false);
    assert.equal(metrics['thread-1440-reader-light'].clippedControls, 0);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'thread-1440-reader-light.png'));

    // 3. U5 Esc coordination + Shift+Tab protection + scroll & focus restoration
    const escCoordCheck = await cdp.eval(`(async () => {
      const fireKey = (key, extra = {}) => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra }));
      };
      const isMac = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
      const mod = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true };

      // Shift+Tab inside thread reader must NOT cycle hidden composer mode
      const permBefore = document.getElementById('composer-perm-label')?.textContent?.trim() || '';
      document.getElementById('agent-thread-back-btn')?.focus();
      fireKey('Tab', { shiftKey: true });
      const permAfterShiftTab = document.getElementById('composer-perm-label')?.textContent?.trim() || '';

      // Open U5 shortcuts modal OVER thread reader -> Esc #1 closes ONLY shortcuts modal, Esc #2 closes thread reader!
      fireKey('/', mod);
      const shortcutsOpenedOverReader = !document.getElementById('shortcuts-modal-backdrop')?.classList.contains('hidden');
      fireKey('Escape');
      const afterEsc1ShortcutsClosed = Boolean(document.getElementById('shortcuts-modal-backdrop')?.classList.contains('hidden'));
      const afterEsc1ReaderStillOpen = agentThreadReader.isOpen();

      // Esc #2 closes thread reader and restores timeline scroll + focus!
      fireKey('Escape');
      const afterEsc2ReaderClosed = !agentThreadReader.isOpen();
      const restoredTlTop = document.getElementById('timeline-scroll')?.scrollTop || 0;
      const focusRestoredToTrigger = document.activeElement?.dataset?.action === 'open-agent-thread';

      return {
        shiftTabDidNotCycleMode: permBefore === permAfterShiftTab,
        shortcutsOpenedOverReader,
        afterEsc1ShortcutsClosed,
        afterEsc1ReaderStillOpen,
        afterEsc2ReaderClosed,
        scrollDriftPx: Math.abs(restoredTlTop - ${a1Check.savedTlBefore}),
        focusRestoredToTrigger,
      };
    })()`);
    assert.equal(escCoordCheck.shiftTabDidNotCycleMode, true, 'Shift+Tab inside thread reader must not cycle composer mode');
    assert.equal(escCoordCheck.shortcutsOpenedOverReader, true);
    assert.equal(escCoordCheck.afterEsc1ShortcutsClosed, true);
    assert.equal(escCoordCheck.afterEsc1ReaderStillOpen, true, 'Esc must close higher U5 modal without closing thread reader underneath');
    assert.equal(escCoordCheck.afterEsc2ReaderClosed, true, 'Second Esc must close thread reader');
    assert.ok(escCoordCheck.scrollDriftPx <= 2, `Timeline scroll must restore within 2px (got ${escCoordCheck.scrollDriftPx}px)`);
    assert.equal(escCoordCheck.focusRestoredToTrigger, true, 'Closing thread reader must restore focus to triggering button');

    // 4. Parallel Grid Entry + Live Streaming (detached scroll <= 2px, bottom-follow <= 2px, code block reuse, selection preservation, dedupe & out-of-order seq)
    await setViewport(1280, 860, 'dark', false);
    await cdp.eval(`(async () => {
      setAgentViewMode('grid', { focusButton: false, clearReturn: true });
      await new Promise(r => setTimeout(r, 200));
      return true;
    })()`);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'thread-1280-grid-entry-dark.png'));

    const streamCheck = await cdp.eval(`(async () => {
      const cardBtn = document.querySelector('#plan .task-card[data-task-id="' + ${JSON.stringify(taskA2Id)} + '"] [data-action="open-agent-thread"]');
      if (!cardBtn) return { hasGridBtn: false };
      cardBtn.click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 40));
        if (!agentThreadReader.getState().loading && agentThreadReader.getState().eventCount > 0) break;
      }
      await new Promise(r => setTimeout(r, 80));

      const reader = document.getElementById('agent-thread-reader');
      const sc = document.getElementById('agent-thread-scroll');
      const codeNodesBefore = [...reader.querySelectorAll('.md-code-block')];
      const codeNodeBefore = codeNodesBefore[codeNodesBefore.length - 1] || null;
      const headings = [...reader.querySelectorAll('.agent-thread-md .md-h3')];
      const targetHeading = headings[headings.length - 1] || null;

      // Select text in the actively growing segment's heading to verify selection survives streaming updates!
      let selectedBefore = '';
      if (targetHeading && targetHeading.firstChild) {
        const range = document.createRange();
        range.setStart(targetHeading.firstChild, 0);
        range.setEnd(targetHeading.firstChild, Math.min(4, targetHeading.firstChild.length));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        selectedBefore = sel.toString();
      }

      // Detach scroll to mid-position (away from bottom)
      const targetDetachedTop = Math.max(40, Math.floor((sc.scrollHeight - sc.clientHeight) * 0.35));
      sc.scrollTop = targetDetachedTop;
      sc.dispatchEvent(new Event('scroll'));
      await new Promise(r => setTimeout(r, 50));
      const actualDetachedTop = sc.scrollTop;

      // Stream 12 deltas + duplicate eventId + out-of-order seq + interleaved Task A1 event + live tool finished
      const baseSeq = 50000;
      // Out-of-order: send seq+2 before seq+1
      agentThreadReader.ingestLiveEvent({
        eventId: 'live-ooo-2',
        runId: ${JSON.stringify(runMainId)},
        taskId: ${JSON.stringify(taskA2Id)},
        seq: baseSeq + 2,
        type: 'message.delta',
        timestamp: new Date().toISOString(),
        payload: { text: '[ORDER_SECOND]\\n' },
      });
      agentThreadReader.ingestLiveEvent({
        eventId: 'live-ooo-1',
        runId: ${JSON.stringify(runMainId)},
        taskId: ${JSON.stringify(taskA2Id)},
        seq: baseSeq + 1,
        type: 'message.delta',
        timestamp: new Date().toISOString(),
        payload: { text: '[ORDER_FIRST]\\n' },
      });
      // Reconnect duplicate of live-ooo-1 (must NOT duplicate!)
      agentThreadReader.ingestLiveEvent({
        eventId: 'live-ooo-1',
        runId: ${JSON.stringify(runMainId)},
        taskId: ${JSON.stringify(taskA2Id)},
        seq: baseSeq + 1,
        type: 'message.delta',
        timestamp: new Date().toISOString(),
        payload: { text: '[ORDER_FIRST]\\n' },
      });
      // Cross-task event from A1 (must NOT leak!)
      agentThreadReader.ingestLiveEvent({
        eventId: 'live-cross-a1',
        runId: ${JSON.stringify(runMainId)},
        taskId: ${JSON.stringify(taskA1Id)},
        seq: baseSeq + 3,
        type: 'message.delta',
        timestamp: new Date().toISOString(),
        payload: { text: 'CROSS_TASK_A1_LEAK_FORBIDDEN\\n' },
      });
      for (let k = 1; k <= 10; k += 1) {
        agentThreadReader.ingestLiveEvent({
          eventId: 'live-a2-delta-' + k,
          runId: ${JSON.stringify(runMainId)},
          taskId: ${JSON.stringify(taskA2Id)},
          seq: baseSeq + 10 + k,
          type: 'message.delta',
          timestamp: new Date().toISOString(),
          payload: { text: '实时流式增量行 #' + k + '\\n' },
        });
      }
      // Cross-chunk split secrets in real-time streaming deltas (must redact across chunk boundary!)
      agentThreadReader.ingestLiveEvent({
        eventId: 'live-split-secret-1',
        runId: ${JSON.stringify(runMainId)},
        taskId: ${JSON.stringify(taskA2Id)},
        seq: baseSeq + 25,
        type: 'message.delta',
        timestamp: new Date().toISOString(),
        payload: { text: '实时跨块密钥 sk-liveSplitA' },
      });
      agentThreadReader.ingestLiveEvent({
        eventId: 'live-split-secret-2',
        runId: ${JSON.stringify(runMainId)},
        taskId: ${JSON.stringify(taskA2Id)},
        seq: baseSeq + 26,
        type: 'message.delta',
        timestamp: new Date().toISOString(),
        payload: { text: 'bcdefgh1234567890 与 API_KEY=' },
      });
      agentThreadReader.ingestLiveEvent({
        eventId: 'live-split-secret-3',
        runId: ${JSON.stringify(runMainId)},
        taskId: ${JSON.stringify(taskA2Id)},
        seq: baseSeq + 27,
        type: 'message.delta',
        timestamp: new Date().toISOString(),
        payload: { text: 'liveSplitEnvVal445566\\n' },
      });
      agentThreadReader.ingestLiveEvent({
        eventId: 'live-a2-tool-done',
        runId: ${JSON.stringify(runMainId)},
        taskId: ${JSON.stringify(taskA2Id)},
        seq: baseSeq + 30,
        type: 'tool.finished',
        timestamp: new Date().toISOString(),
        payload: { toolName: 'verify_layout', toolCallId: 'tc-a2-1', kind: 'read', locations: ['ui/agent-thread.js'], phase: 'finished' },
      });
      await new Promise(r => setTimeout(r, 120));

      const detachedDriftPx = Math.abs(sc.scrollTop - actualDetachedTop);
      const jumpBtnVisible = !document.getElementById('agent-thread-jump-latest')?.classList.contains('hidden');
      const codeNodesAfter = [...reader.querySelectorAll('.md-code-block')];
      const codeBlockReused = Boolean(codeNodeBefore) && codeNodesAfter.includes(codeNodeBefore);
      const selectedAfter = window.getSelection()?.toString() || '';
      const txt = reader.textContent || '';
      const liveSegTexts = [...reader.querySelectorAll('.agent-thread-assistant')].map(n => n._segText || '').join('\\n');
      const firstIdx = txt.indexOf('[ORDER_FIRST]');
      const secondIdx = txt.indexOf('[ORDER_SECOND]');
      const firstOccurrences = txt.split('[ORDER_FIRST]').length - 1;

      return {
        hasGridBtn: true,
        detachedDriftPx,
        jumpBtnVisible,
        codeBlockReused,
        selectionPreserved: Boolean(selectedBefore) && selectedAfter === selectedBefore,
        outOfOrderReordered: firstIdx > 0 && secondIdx > firstIdx,
        duplicateDeduped: firstOccurrences === 1,
        liveCrossChunkRedacted: (
          !txt.includes('sk-liveSplitAbcdefgh1234567890')
          && !txt.includes('liveSplitEnvVal445566')
          && !liveSegTexts.includes('sk-liveSplitAbcdefgh1234567890')
          && !liveSegTexts.includes('liveSplitEnvVal445566')
          && txt.includes('[REDACTED]')
        ),
        noCrossTaskLeak: !txt.includes('CROSS_TASK_A1_LEAK_FORBIDDEN'),
        toolTransitionedFinished: Boolean(reader.querySelector('.agent-thread-tool[data-tool-status="finished"]')),
      };
    })()`);

    assert.equal(streamCheck.hasGridBtn, true, 'Parallel grid card must offer 1-click open-agent-thread button');
    assert.ok(streamCheck.detachedDriftPx <= 2, `Detached scroll drift must be <= 2px (got ${streamCheck.detachedDriftPx}px)`);
    assert.equal(streamCheck.jumpBtnVisible, true, 'Jump-to-latest button must appear when detached during live streaming');
    assert.equal(streamCheck.codeBlockReused, true, 'Earlier code block DOM node must be reused without rebuild during streaming');
    assert.equal(streamCheck.selectionPreserved, true, 'User text selection must survive incremental streaming updates');
    assert.equal(streamCheck.outOfOrderReordered, true, 'Out-of-order seq events must be sorted chronologically');
    assert.equal(streamCheck.duplicateDeduped, true, 'Duplicate eventId reconnect events must be deduplicated');
    assert.equal(streamCheck.liveCrossChunkRedacted, true, 'Live cross-chunk split secrets must be redacted in DOM and copy text');
    assert.equal(streamCheck.noCrossTaskLeak, true, 'Other task events must never leak into open thread');
    assert.equal(streamCheck.toolTransitionedFinished, true, 'Live tool.finished event must update paired tool card in place');

    // Capture detached live streaming screenshot BEFORE clicking jump-to-latest
    metrics['thread-1280-live-reader-dark'] = await measureReaderLayout();
    assert.equal(metrics['thread-1280-live-reader-dark'].overflowX, false);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'thread-1280-live-reader-dark.png'));

    // Click Jump-to-Latest -> verify bottom-follow <= 2px
    const followCheck = await cdp.eval(`(async () => {
      const sc = document.getElementById('agent-thread-scroll');
      document.getElementById('agent-thread-jump-latest').click();
      await new Promise(r => setTimeout(r, 60));
      agentThreadReader.ingestLiveEvent({
        eventId: 'live-a2-tail-follow',
        runId: ${JSON.stringify(runMainId)},
        taskId: ${JSON.stringify(taskA2Id)},
        seq: 60001,
        type: 'message.delta',
        timestamp: new Date().toISOString(),
        payload: { text: '底部跟随新消息尾巴\\n' },
      });
      await new Promise(r => setTimeout(r, 100));
      const distBottom = Math.abs(sc.scrollHeight - sc.scrollTop - sc.clientHeight);
      return {
        distBottom,
        followBottom: agentThreadReader.getState().followBottom,
      };
    })()`);
    assert.equal(followCheck.followBottom, true);
    assert.ok(followCheck.distBottom <= 2, `Bottom-follow distance must be <= 2px (got ${followCheck.distBottom}px)`);

    // 5. Delayed switch race check + Parallel dual-task pending ACP approvals (2nd target pinning, neutral focus, refresh persistence, expiry cleanup, no blind/auto approval) + Q&A + task nav
    const switchAndQaCheck = await cdp.eval(`(async () => {
      // Rapid switch A1 -> A3: verify A1's in-flight replay does NOT contaminate A3
      const p1 = agentThreadReader.open({ convId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskA1Id)}, sourceMode: 'grid' });
      const p2 = agentThreadReader.open({ convId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskA3Id)}, sourceMode: 'grid' });
      await new Promise(r => setTimeout(r, 300));
      const reader = document.getElementById('agent-thread-reader');
      const todoHost = document.getElementById('agent-thread-todo-host');
      const txtBeforeLiveTodo = reader.textContent || '';
      const hasRecoveredQuestionInTimeline = txtBeforeLiveTodo.includes('请确认审计日志默认保留 7 天还是 30 天');

      // Seed TWO concurrent pending ACP approvals on TWO different tasks (Task A2 FIRST, Task A3 SECOND) + 1 merge approval on A3
      if (activeRunDetail && activeRunDetail.runId === ${JSON.stringify(runMainId)}) {
        const a3Task = (activeRunDetail.tasks || []).find(t => t.taskId === ${JSON.stringify(taskA3Id)});
        if (a3Task) {
          a3Task.pendingQuestion = {
            id: 'q-live-a3',
            taskId: ${JSON.stringify(taskA3Id)},
            status: 'pending',
            question: '请确认审计日志默认保留 7 天还是 30 天？',
            context: '决定本地 SQLite 清理周期',
          };
        }
        activeRunDetail.approvals = [
          ...(activeRunDetail.approvals || []),
          {
            id: 'ap-acp-taskA',
            runId: ${JSON.stringify(runMainId)},
            taskId: ${JSON.stringify(taskA2Id)},
            decision: 'pending',
            kind: 'acp_permission',
            actionDigest: 'a1b2c3d4e5f60000',
            title: '任务A 请求执行 npm run lint',
            description: '任务A 的审批上下文',
            payload: { taskId: ${JSON.stringify(taskA2Id)}, summary: '任务A：执行 npm run lint' },
          },
          {
            id: 'ap-acp-taskB',
            runId: ${JSON.stringify(runMainId)},
            taskId: ${JSON.stringify(taskA3Id)},
            decision: 'pending',
            kind: 'acp_permission',
            actionDigest: 'a1b2c3d4e5f60001',
            title: '任务B 请求写入 config/audit-b.json',
            description: '任务B 完整风险上下文：将写入 config/audit-b.json',
            payload: { taskId: ${JSON.stringify(taskA3Id)}, summary: '任务B：写入 config/audit-b.json' },
          },
          {
            id: 'ap-merge-a3',
            runId: ${JSON.stringify(runMainId)},
            taskId: ${JSON.stringify(taskA3Id)},
            decision: 'pending',
            kind: 'merge',
            actionDigest: 'a1b2c3d4e5f60002',
            title: '请求合并改动到 main 分支',
            description: '合并前需在主会话核对 Diff 与测试证据。',
            payload: { taskId: ${JSON.stringify(taskA3Id)} },
          },
        ];
        // Normal default render BEFORE jump must still pick pending[0] (Task A)
        displayPlan(currentDraft(), { skipAnimation: true });
        agentThreadReader.syncTaskSnapshot();
      }
      await new Promise(r => setTimeout(r, 60));

      const defaultBarApprovalBeforeJump = document.getElementById('composer-approval-bar')?.dataset?.approvalId || '';
      const approvalCards = [...todoHost.querySelectorAll('.agent-thread-todo-card.is-approval')];
      const approvalBtnLabels = approvalCards.flatMap(c => [...c.querySelectorAll('button')].map(b => b.textContent.trim()));
      const headerBtnLabels = [...document.querySelectorAll('#agent-thread-actions button')].map(b => b.textContent.trim());
      const hasGotoTaskBtn = Boolean(document.querySelector('#agent-thread-actions [data-action="goto-task-actions"]'));
      const acpCardB = todoHost.querySelector('.agent-thread-todo-card.is-approval[data-approval-id="ap-acp-taskB"]');
      const mergeCard = todoHost.querySelector('.agent-thread-todo-card.is-approval[data-approval-id="ap-merge-a3"]');

      // 1) Click "前往主会话审批" on Task B's ACP approval (2nd in queue!)
      //    MUST show ap-acp-taskB (NOT taskA!), focus neutral .cab-info (NOT Approve/Reject button!), and NOT auto-approve!
      acpCardB?.querySelector('[data-action="goto-approval"]')?.click();
      await new Promise(r => setTimeout(r, 100));
      const closedAfterGotoAcp = !agentThreadReader.isOpen();
      const bar = document.getElementById('composer-approval-bar');
      const barVisible = Boolean(bar && !bar.classList.contains('hidden'));
      const barShowsTaskBId = bar?.dataset?.approvalId === 'ap-acp-taskB';
      const barShowsTaskBText = (bar?.querySelector('.cab-summary')?.textContent || '').includes('任务B：写入 config/audit-b.json');
      const acpFocusEl = document.activeElement;
      const acpFocusIsNeutral = Boolean(
        acpFocusEl
        && acpFocusEl.tagName !== 'BUTTON'
        && (acpFocusEl.classList.contains('cab-info') || acpFocusEl === bar),
      );
      const bothAcpStillPending = Boolean(
        (activeRunDetail?.approvals || []).find(a => a.id === 'ap-acp-taskA' && a.decision === 'pending')
        && (activeRunDetail?.approvals || []).find(a => a.id === 'ap-acp-taskB' && a.decision === 'pending'),
      );

      // 2) Generic refresh (displayPlan) while ap-acp-taskB is still pending -> MUST keep ap-acp-taskB pinned!
      displayPlan(currentDraft(), { skipAnimation: true });
      await new Promise(r => setTimeout(r, 40));
      const barStillTaskBAfterRefresh = bar?.dataset?.approvalId === 'ap-acp-taskB'
        && (bar?.querySelector('.cab-summary')?.textContent || '').includes('任务B：写入 config/audit-b.json');

      // 3) Expire ap-acp-taskB and refresh -> pin MUST clear cleanly and fall back to default pending[0] (ap-acp-taskA)!
      const apBRec = (activeRunDetail?.approvals || []).find(a => a.id === 'ap-acp-taskB');
      if (apBRec) apBRec.decision = 'expired';
      displayPlan(currentDraft(), { skipAnimation: true });
      await new Promise(r => setTimeout(r, 40));
      const pinClearedAfterExpiry = bar?.dataset?.approvalId === 'ap-acp-taskA'
        && pinnedComposerApprovalTarget === null;

      // 4) Stale/expired approval click guard: open A3, inject stale card? Or simulate direct expired nav while taskA is pending -> must NOT focus taskA's approve button or re-pin!
      document.getElementById('new')?.focus();
      const focusBeforeExpiredNav = document.activeElement;
      // Temporarily verify expired approval navigation does not jump to taskA
      if (apBRec) {
        // Re-render with taskA still pending; call same path via a stale approval object
        const staleAp = { ...apBRec, decision: 'pending' };
        // Close any reader and test via stale open -> expire before click
        apBRec.decision = 'pending';
        agentThreadReader.open({ convId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskA3Id)}, sourceMode: 'grid' });
        await new Promise(r => setTimeout(r, 60));
        const staleBtn = todoHost.querySelector('.agent-thread-todo-card.is-approval[data-approval-id="ap-acp-taskB"] [data-action="goto-approval"]');
        // Now expire ap-acp-taskB right BEFORE user clicks staleBtn!
        apBRec.decision = 'expired';
        staleBtn?.click();
        await new Promise(r => setTimeout(r, 60));
      }
      const expiredDidNotStealToTaskAButton = (
        pinnedComposerApprovalTarget === null
        && document.activeElement?.tagName !== 'BUTTON'
        && !document.getElementById('composer-approval-bar')?.contains(document.activeElement)
      );
      const taskAStillPendingAfterExpiredNav = Boolean(
        (activeRunDetail?.approvals || []).find(a => a.id === 'ap-acp-taskA' && a.decision === 'pending'),
      );

      // 5) Re-open A3 & click "前往主会话审批" on merge approval -> closes reader, reveals #exec-approval-rows row, focuses NEUTRAL body (NOT Approve/Reject button!)
      agentThreadReader.open({ convId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskA3Id)}, sourceMode: 'grid' });
      await new Promise(r => setTimeout(r, 80));
      todoHost.querySelector('.agent-thread-todo-card.is-approval[data-approval-id="ap-merge-a3"] [data-action="goto-approval"]')?.click();
      await new Promise(r => setTimeout(r, 120));
      const closedAfterGotoApproval = !agentThreadReader.isOpen();
      const canonicalApprovalRow = document.querySelector('#exec-approval-rows .exec-approval-row[data-approval-key="ap:ap-merge-a3"]');
      const mergeFocusEl = document.activeElement;
      const mergeFocusIsNeutral = Boolean(
        mergeFocusEl
        && mergeFocusEl.tagName !== 'BUTTON'
        && canonicalApprovalRow?.contains(mergeFocusEl),
      );
      const approvalStillPending = Boolean(
        (activeRunDetail?.approvals || []).find(a => a.id === 'ap-merge-a3' && a.decision === 'pending'),
      );

      // 6) Re-open A3 and test "前往原任务操作" -> closes reader and focuses NEUTRAL .task-card container (NOT Retry/Stop/Start button!)
      agentThreadReader.open({ convId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskA3Id)}, sourceMode: 'grid' });
      await new Promise(r => setTimeout(r, 80));
      document.querySelector('#agent-thread-actions [data-action="goto-task-actions"]')?.click();
      await new Promise(r => setTimeout(r, 80));
      const closedAfterGotoTask = !agentThreadReader.isOpen();
      const a3Card = document.querySelector('#plan .task-card[data-task-id="' + ${JSON.stringify(taskA3Id)} + '"]');
      const taskNavFocusIsNeutralCard = Boolean(
        a3Card
        && document.activeElement === a3Card
        && document.activeElement.tagName !== 'BUTTON',
      );

      // Re-open A3 so Section 6 verifies conversation switching closes an open thread reader
      agentThreadReader.open({ convId: ${JSON.stringify(convMain)}, runId: ${JSON.stringify(runMainId)}, taskId: ${JSON.stringify(taskA3Id)}, sourceMode: 'grid' });
      await new Promise(r => setTimeout(r, 60));

      return {
        openedBoth: Boolean(p1 && p2),
        defaultBarApprovalBeforeJump,
        noStaleA1LeakInA3: !txtBeforeLiveTodo.includes('第 2 轮修复完成'),
        hasRecoveredQuestionInTimeline,
        hasActiveQaCard: !todoHost.classList.contains('hidden') && Boolean(todoHost.querySelector('.agent-thread-qa-input')),
        hasActiveApprovalCard: Boolean(acpCardB && mergeCard),
        noBlindApproveOrRejectInReader: !approvalBtnLabels.some(t => /^批准$|^拒绝$/.test(t)),
        noDuplicateExecButtonsInReader: !headerBtnLabels.some(t => /停止任务|重试|执行任务/.test(t)),
        hasGotoTaskBtn,
        closedAfterGotoAcp,
        barVisible,
        barShowsTaskBId,
        barShowsTaskBText,
        acpFocusIsNeutral,
        bothAcpStillPending,
        barStillTaskBAfterRefresh,
        pinClearedAfterExpiry,
        expiredDidNotStealToTaskAButton,
        taskAStillPendingAfterExpiredNav,
        closedAfterGotoApproval,
        canonicalApprovalVisible: Boolean(canonicalApprovalRow && !document.getElementById('exec-approval-rows')?.classList.contains('hidden')),
        mergeFocusIsNeutral,
        approvalStillPending,
        closedAfterGotoTask,
        taskNavFocusIsNeutralCard,
      };
    })()`);
    assert.equal(switchAndQaCheck.defaultBarApprovalBeforeJump, 'ap-acp-taskA', 'Normal default order must remain pending[0] before explicit jump');
    assert.equal(switchAndQaCheck.noStaleA1LeakInA3, true, 'Stale replay from rapid task switch must never contaminate newly opened task');
    assert.equal(switchAndQaCheck.hasRecoveredQuestionInTimeline, true, 'Persisted question must remain visible in timeline');
    assert.equal(switchAndQaCheck.hasActiveQaCard, true, 'Active pending task question must remain actionable inside thread reader');
    assert.equal(switchAndQaCheck.hasActiveApprovalCard, true, 'Pending approvals must show clear navigation callouts inside thread reader');
    assert.equal(switchAndQaCheck.noBlindApproveOrRejectInReader, true, 'Thread reader must NOT allow blind approve/reject without full risk evidence');
    assert.equal(switchAndQaCheck.noDuplicateExecButtonsInReader, true, 'Thread reader must NOT duplicate direct Start/Retry/Stop execution controls');
    assert.equal(switchAndQaCheck.hasGotoTaskBtn, true, 'Thread reader must provide navigation back to canonical task actions');
    assert.equal(switchAndQaCheck.closedAfterGotoAcp, true, 'Clicking 前往主会话审批 on ACP permission must close reader');
    assert.equal(switchAndQaCheck.barVisible, true, 'ACP permission navigation must reveal #composer-approval-bar');
    assert.equal(switchAndQaCheck.barShowsTaskBId, true, 'Clicking 2nd parallel task ACP approval must display exact Task B approvalId, NOT pending[0] Task A');
    assert.equal(switchAndQaCheck.barShowsTaskBText, true, 'Composer approval bar must display exact Task B summary text');
    assert.equal(switchAndQaCheck.acpFocusIsNeutral, true, 'ACP approval navigation must focus neutral summary container, NEVER Approve/Reject button');
    assert.equal(switchAndQaCheck.bothAcpStillPending, true, 'Navigating to ACP approval must never auto-approve');
    assert.equal(switchAndQaCheck.barStillTaskBAfterRefresh, true, 'Generic refresh must keep valid pinned Task B approval selected');
    assert.equal(switchAndQaCheck.pinClearedAfterExpiry, true, 'Expired pinned approval must be cleaned up and revert cleanly to default order');
    assert.equal(switchAndQaCheck.expiredDidNotStealToTaskAButton, true, 'Clicking an expired approval must NOT jump to or focus another pending approval');
    assert.equal(switchAndQaCheck.taskAStillPendingAfterExpiredNav, true, 'Expired approval click must never mutate remaining approvals');
    assert.equal(switchAndQaCheck.closedAfterGotoApproval, true, 'Clicking 前往主会话审批 on merge approval must close reader');
    assert.equal(switchAndQaCheck.canonicalApprovalVisible, true, 'Merge approval navigation must reveal #exec-approval-rows row with full context in main workspace');
    assert.equal(switchAndQaCheck.mergeFocusIsNeutral, true, 'Merge approval navigation must focus neutral row/body container, NEVER Approve/Reject button');
    assert.equal(switchAndQaCheck.approvalStillPending, true, 'Merge approval navigation must never auto-approve');
    assert.equal(switchAndQaCheck.closedAfterGotoTask, true, 'Clicking 前往原任务操作 must close reader');
    assert.equal(switchAndQaCheck.taskNavFocusIsNeutralCard, true, 'Clicking 前往原任务操作 must focus neutral .task-card container, NEVER Retry/Stop/Start button');

    // 6. Historical Read-Only + Missing-Detail Non-Fabrication Fallback (Conversation B Round 1)
    await setViewport(1280, 860, 'light', false);
    const histCheck = await cdp.eval(`(async () => {
      const target = drafts.find(d => d.id === ${JSON.stringify(convHist)});
      openDraft(target, { targetRunId: ${JSON.stringify(runHistOldId)}, targetTaskId: ${JSON.stringify(taskHistOldId)}, expandExecPanel: true });
      await new Promise(r => setTimeout(r, 450));
      const closedOnConvSwitch = !agentThreadReader.isOpen();
      const openBtn = document.querySelector('#agent-detail [data-action="open-agent-thread"]');
      openBtn?.click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 40));
        if (!agentThreadReader.getState().loading) break;
      }
      await new Promise(r => setTimeout(r, 80));
      const reader = document.getElementById('agent-thread-reader');
      const txt = reader.textContent || '';
      const notice = document.getElementById('agent-thread-notice');
      const actionBtns = [...document.querySelectorAll('#agent-thread-actions button')].map(b => b.textContent.trim());
      return {
        closedOnConvSwitch,
        isOpen: agentThreadReader.isOpen(),
        hasHistoricalBadge: !reader.querySelector('.agent-thread-title-row .pill.warn')?.classList.contains('hidden'),
        hasMissingDetailNotice: !notice.classList.contains('hidden') && (notice.textContent || '').includes('未保留逐条过程记录'),
        noInternalWordingInHist: !(txt.includes('未编造') || txt.includes('不编造')),
        showsPersistedResult: txt.includes('历史轮次持久化结论：已完成旧版接口兼容性清点'),
        noLiveMutationButtons: !actionBtns.some(t => /停止|重试|执行任务|前往原任务操作/.test(t)),
        todoHiddenInHistorical: document.getElementById('agent-thread-todo-host')?.classList.contains('hidden'),
      };
    })()`);
    assert.equal(histCheck.closedOnConvSwitch, true, 'Switching conversations must close previous thread reader');
    assert.equal(histCheck.isOpen, true);
    assert.equal(histCheck.hasHistoricalBadge, true, 'Historical run must display read-only badge');
    assert.equal(histCheck.hasMissingDetailNotice, true, 'Missing streaming details must show clear honest notice');
    assert.equal(histCheck.noInternalWordingInHist, true, 'Historical notice and footer must not contain internal wording');
    assert.equal(histCheck.showsPersistedResult, true, 'Real persisted final result must be shown');
    assert.equal(histCheck.noLiveMutationButtons, true, 'Historical thread reader must not expose live mutation buttons');
    assert.equal(histCheck.todoHiddenInHistorical, true);

    metrics['thread-1280-historical-readonly-light'] = await measureReaderLayout();
    assert.equal(metrics['thread-1280-historical-readonly-light'].overflowX, false);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, 'thread-1280-historical-readonly-light.png'));

    // 7. Page Reload Persistence Replay
    await cdp.eval(`window.__u6PreReload = true;`);
    await cdp.send('Page.reload', { ignoreCache: true });
    const reloadedReady = await waitForBootReady(
      cdp,
      `!window.__u6PreReload && Boolean(document.getElementById('agent-thread-reader') && typeof agentThreadReader === 'object' && agentThreadReader && typeof drafts !== 'undefined' && Array.isArray(drafts) && drafts.some(d => d.id === ${JSON.stringify(convMain)}))`,
    );
    assert.ok(reloadedReady, 'Electron renderer did not recover after reload');

    const reloadCheck = await cdp.eval(`(async () => {
      const target = drafts.find(d => d.id === ${JSON.stringify(convMain)});
      openDraft(target);
      await new Promise(r => setTimeout(r, 350));
      const toggleBtn = document.getElementById('btn-toggle-exec-detail');
      if (toggleBtn && toggleBtn.getAttribute('aria-expanded') !== 'true') toggleBtn.click();
      await new Promise(r => setTimeout(r, 200));
      selectAgentTask(${JSON.stringify(taskA1Id)}, true, false);
      await new Promise(r => setTimeout(r, 120));
      document.querySelector('#agent-detail [data-action="open-agent-thread"]')?.click();
      for (let i = 0; i < 40; i += 1) {
        await new Promise(r => setTimeout(r, 40));
        if (!agentThreadReader.getState().loading && agentThreadReader.getState().eventCount > 0) break;
      }
      await new Promise(r => setTimeout(r, 80));
      const txt = document.getElementById('agent-thread-reader')?.textContent || '';
      return {
        replayedAttempts: document.querySelectorAll('#agent-thread-reader .agent-thread-attempt').length,
        hasAttempt1FailureAfterReload: txt.includes('AssertionError: parser missed token'),
        hasAttempt2FixAfterReload: txt.includes('第 2 轮修复完成'),
        hasFailedToolAfterReload: Boolean(document.querySelector('#agent-thread-reader .agent-thread-tool[data-tool-status="failed"]')),
        secretsStillRedactedAfterReload: !txt.includes('sk-proj-fakeSecretValue9876543210') && txt.includes('[REDACTED]'),
      };
    })()`);
    assert.ok(reloadCheck.replayedAttempts >= 2, 'Reload must replay both attempts from SQLite');
    assert.equal(reloadCheck.hasAttempt1FailureAfterReload, true);
    assert.equal(reloadCheck.hasAttempt2FixAfterReload, true);
    assert.equal(reloadCheck.hasFailedToolAfterReload, true);
    assert.equal(reloadCheck.secretsStillRedactedAfterReload, true);

    metrics.afterChecks = {
      pipelineAndGridOneClickEntry: true,
      interleavedTaskIsolation: true,
      retryAttemptsAndFailurePreserved: true,
      failedToolAndSafePathShown: true,
      secretsAndHiddenReasoningBlocked: true,
      codeBlockHighlightCopyNoTerminalSend: true,
      selectionAndCodeBlockReusedDuringStream: true,
      detachedScrollDriftPx: streamCheck.detachedDriftPx,
      bottomFollowDistPx: followCheck.distBottom,
      escU5ModalCoordinationAndFocusRestore: true,
      staleSwitchGuard: true,
      historicalReadonlyAndMissingNotice: true,
      reloadPersistenceReplay: true,
    };

    if (screenshotDir) {
      await writeFile(path.join(screenshotDir, 'metrics.json'), JSON.stringify(metrics, null, 2), 'utf8');
    }

    assert.deepEqual(cdp.exceptions, [], `Unexpected renderer exceptions: ${detailedExceptions.join(' | ') || cdp.exceptions.join('; ')}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);
  } finally {
    await stopElectronChild(child, cdp);
    await removeTempDir(runTmpDir);
  }
});
