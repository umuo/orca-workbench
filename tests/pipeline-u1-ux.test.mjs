import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';
import { WORKFLOW_MODE_ORCHESTRATION } from '../runtime/orchestration-directive.mjs';
import {
  CdpClient,
  buildElectronTestEnv,
  getFreePort,
  removeTempDir,
  resolveTestTempRoot,
  spawnElectron,
  stopElectronChild,
  waitForBootReady,
  waitForPageTarget,
} from './electron-test-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const questionFixturePath = path.join(repoRoot, 'tests', 'fixtures', 'orchestration-question-acp-fixture.mjs');

function initTempGitRepo(baseDir) {
  const dir = path.join(baseDir, 'repo');
  mkdirSync(dir, { recursive: true });
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  writeFileSync(path.join(dir, 'README.md'), '# U1 Pipeline & Parallel View UX\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return dir;
}

function writeLocalStreamFixture(targetPath) {
  writeFileSync(targetPath, `
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const args = new Map();
for (const a of process.argv.slice(2)) {
  const i = a.indexOf('=');
  if (i === -1) args.set(a, '1');
  else args.set(a.slice(0, i), a.slice(i + 1));
}
const tag = args.get('--tag') || 'worker';
const mode = args.get('--mode') || 'stream';
const sid = tag + '-acp-session-' + randomUUID() + '-extended-trace-id';
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
const emit = text => send({
  method: 'session/update',
  params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
});
const emitTool = (id, title, status) => send({
  method: 'session/update',
  params: { sessionId: sid, update: { sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update', toolCallId: id, title, status } },
});

const rl = createInterface({ input: process.stdin });
let tick = 0;
let interval = null;

rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: tag, version: '1.0.0' } } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ id: msg.id, result: { sessionId: sid } });
    return;
  }
  if (msg.method === 'session/cancel') {
    if (interval) clearInterval(interval);
    return;
  }
  if (msg.method === 'session/prompt') {
    if (mode === 'fail') {
      emitTool('tc-build', 'npm run build:check', 'in_progress');
      emit('[build] 正在执行静态检查...\\n[build] Error TS2345 at src/pipeline/sync.ts:42\\n[build] Command exited with code 1.\\n');
      emitTool('tc-build', 'npm run build:check', 'completed');
      setTimeout(() => {
        send({ id: msg.id, error: { code: -32000, message: 'Build failed: TS2345 at src/pipeline/sync.ts:42' } });
      }, 120);
      return;
    }
    emitTool('tc-1', tag === 'backend' ? 'edit_file runtime/event-bus.mjs' : 'edit_file ui/app.js', 'in_progress');
    let initText = '';
    for (let i = 1; i <= 26; i++) {
      initText += '[' + tag + ' #' + String(i).padStart(2, '0') + '] ' + (tag === 'backend'
        ? '同步事件槽位校验通过 · batch=' + i + ' latency=' + (1.1 + i * 0.1).toFixed(1) + 'ms'
        : '并行卡片增量节点复用校验 · frame=' + i + ' scrollLock=ok') + '\\n';
    }
    emit(initText);
    interval = setInterval(() => {
      tick += 1;
      emit('[' + tag + ' live+' + tick + '] 实时流式输出 · seq=' + tick + '\\n');
      if (tick >= 200) {
        clearInterval(interval);
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    }, 800);
  }
});
`, 'utf8');
}

async function waitForEval(cdp, expression, { timeoutMs = 20000, intervalMs = 80, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await cdp.eval(expression);
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('Static contract: U1 pipeline & parallel view IDs, ARIA radio switcher, CSP, safe DOM APIs, and reduced motion preserved', async () => {
  const html = await readFile(path.join(repoRoot, 'ui', 'index.html'), 'utf8');
  const appJs = await readFile(path.join(repoRoot, 'ui', 'app.js'), 'utf8');
  const styleCss = await readFile(path.join(repoRoot, 'ui', 'style.css'), 'utf8');

  for (const id of [
    'agent-turn', 'exec-summary-bar', 'btn-stop-turn', 'btn-toggle-exec-detail', 'exec-detail-body',
    'pipeline-head-title', 'pipeline-head-meta', 'run-controls', 'run-primary-slot', 'btn-run-more',
    'run-controls-menu', 'btn-toggle-grid-view', 'btn-cancel-run', 'concurrent-bar', 'agent-filters',
    'agent-view-mode', 'agents-split', 'agents-roster', 'agent-detail', 'plan',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing required element id="${id}"`);
  }

  assert.match(html, /Content-Security-Policy" content="default-src 'self'/);
  assert.match(html, /id="agent-view-mode"[^>]*role="radiogroup"/);
  assert.match(html, /data-mode="split"[^>]*role="radio"/);
  assert.match(html, /data-mode="grid"[^>]*role="radio"/);
  assert.equal(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/.test(appJs), false, 'ui/app.js must not assign innerHTML/outerHTML/insertAdjacentHTML');
  assert.match(styleCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.pipeline-orb\.running/);
});

test('Real Electron E2E U1: pipeline/parallel keyboard switcher, 30-update node reuse & scroll/focus stability, status semantics, cross-session & historical read-only isolation', { timeout: 120000 }, async () => {
  const tempRoot = resolveTestTempRoot();
  mkdirSync(tempRoot, { recursive: true });
  const runTmpDir = mkdtempSync(path.join(tempRoot, 'orca-u1-e2e-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const worktreeDir = path.join(runTmpDir, 'worktrees');
  const projectRoot = initTempGitRepo(runTmpDir);
  const streamFixturePath = path.join(runTmpDir, 'u1-stream-fixture.mjs');
  const screenshotDir = process.env.SAVE_U1_SCREENSHOTS ? path.resolve(process.env.SAVE_U1_SCREENSHOTS) : '';

  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
  writeLocalStreamFixture(streamFixturePath);

  await writeFile(path.join(userDataDir, 'app-settings.json'), JSON.stringify({
    theme: 'light',
    worktreeRootMode: 'custom',
    customWorktreeDir: worktreeDir,
    autoDispatchReady: false,
    desktopNotifications: false,
    maxConcurrency: 2,
  }, null, 2));

  await writeFile(path.join(userDataDir, 'providers.json'), JSON.stringify({
    customInstances: [
      { id: 'u1-backend', name: 'Codex', vendor: 'TestACP', command: process.execPath, args: [streamFixturePath, '--tag=backend', '--mode=stream'], defaultMode: 'workspace-write', enabled: true },
      { id: 'u1-frontend', name: 'Claude', vendor: 'TestACP', command: process.execPath, args: [streamFixturePath, '--tag=frontend', '--mode=stream'], defaultMode: 'workspace-write', enabled: true },
      {
        id: 'u1-qa',
        name: 'Codex',
        vendor: 'TestACP',
        command: process.execPath,
        args: [
          questionFixturePath,
          '--vendor=u1-qa',
          '--ask-question=请确认导出配置使用 JSON 还是 YAML 格式？',
          '--ask-context=将决定 schema 校验与回归样例',
          '--write-file=src/export-config.js',
        ],
        defaultMode: 'workspace-write',
        enabled: true,
      },
      { id: 'u1-build', name: 'OpenCode', vendor: 'TestACP', command: process.execPath, args: [streamFixturePath, '--tag=build', '--mode=fail'], defaultMode: 'workspace-write', enabled: true },
    ],
  }, null, 2), { mode: 0o600 });

  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const convLive = randomUUID();
  const convStates = randomUUID();
  const convHistory = randomUUID();
  let runLiveId;
  let runOldId;
  let runNewId;
  const liveIds = {};
  const stateIds = {};

  try {
    // Conversation A: 2 concurrent streaming + 1 answered-waiting-slot + 1 failed
    seedStore.upsertConversation({ id: convLive, title: 'U1 多任务并发流式验收', projectRoot });
    seedStore.addMessage({
      conversationId: convLive,
      runId: null,
      role: 'user',
      content: '/orchestration 并行改造后端接口、前端并行视图与回归测试',
      metadata: { kind: 'direct_user', orchestrationMode: true },
    });
    const liveTasks = seedStore.record('并行改造后端接口、前端并行视图与回归测试', [
      {
        id: 'api_streaming_pipeline_01',
        agentId: 'u1-backend',
        agent: 'Codex',
        roleName: '后端工程师',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '实现流式增量同步接口并补充并发锁保护，确保多任务事件按序投递',
        acceptance: '并发单测全部通过且无竞态条件',
        dependsOn: [],
      },
      {
        id: 'ui_parallel_grid_02',
        agentId: 'u1-frontend',
        agent: 'Claude',
        roleName: '前端工程师',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '改造并行视图卡片按 run/task 复用 DOM 节点，保证离底阅读不跳且支持回到最新',
        acceptance: '30 次流式更新零重建，离底漂移 <= 2px',
        dependsOn: [],
      },
      {
        id: 'qa_slot_waiting_03',
        agentId: 'u1-qa',
        agent: 'Codex',
        roleName: '测试工程师',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '根据确认的 YAML 导出格式补充集成与边界回归测试',
        acceptance: '覆盖 YAML schema 注释与异常输入用例',
        dependsOn: [],
      },
      {
        id: 'build_bundle_04',
        agentId: 'u1-build',
        agent: 'OpenCode',
        roleName: '构建工程师',
        kind: 'execute',
        mode: 'workspace-write',
        objective: '执行生产构建校验与静态类型检查，输出产物摘要',
        acceptance: '构建零错误并生成清单',
        dependsOn: [],
      },
    ], null, { conversation: convLive, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    runLiveId = liveTasks[0].runId;
    for (const t of liveTasks) liveIds[t.planKey] = t.taskId;

    // Conversation B: distinct status semantics (exec_done, pending review, passed review unmerged, failed review)
    seedStore.upsertConversation({ id: convStates, title: 'U1 状态语义与跨会话隔离验收', projectRoot });
    const stateTasks = seedStore.record('区分执行完成、待审查、审查未通过与审查通过未合并', [
      { id: 'exec_done_reviewed_01', agentId: 'u1-backend', agent: 'Codex', roleName: '核心工程师', kind: 'execute', mode: 'read-only', objective: '完成只读基准分析与性能报告输出', acceptance: '输出完整基线指标', dependsOn: [] },
      { id: 'exec_done_write_02', agentId: 'u1-backend', agent: 'Codex', roleName: '接口工程师', kind: 'execute', mode: 'workspace-write', objective: '完成核心接口迁移并提交至独立分支', acceptance: '单测全部通过', dependsOn: [] },
      { id: 'review_pending_03', agentId: 'u1-frontend', agent: 'Claude', roleName: '安全审查官', kind: 'review', mode: 'read-only', objective: '等待应用安全审查结论', acceptance: '输出明确结论', dependsOn: ['exec_done_write_02'] },
      { id: 'review_passed_05', agentId: 'u1-frontend', agent: 'Claude', roleName: '架构审查官', kind: 'review', mode: 'read-only', objective: '独立审查接口兼容性与模块解耦', acceptance: '符合架构规范', dependsOn: ['exec_done_reviewed_01'] },
      { id: 'review_failed_04', agentId: 'u1-frontend', agent: 'Claude', roleName: '质量审查官', kind: 'review', mode: 'read-only', objective: '核查并发边界条件与错误恢复路径', acceptance: '无竞态缺陷', dependsOn: ['exec_done_write_02'] },
    ], null, { conversation: convStates, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const runStatesId = stateTasks[0].runId;
    for (const t of stateTasks) stateIds[t.planKey] = t.taskId;

    const aDoneRo = seedStore.startAttempt(stateIds.exec_done_reviewed_01, { maxConcurrency: 10 }).attemptId;
    seedStore.finish(stateIds.exec_done_reviewed_01, aDoneRo, 'SUCCEEDED', '只读基线分析已完成，无代码修改。');

    const aDoneWr = seedStore.startAttempt(stateIds.exec_done_write_02, { maxConcurrency: 10 }).attemptId;
    seedStore.finish(stateIds.exec_done_write_02, aDoneWr, 'SUCCEEDED', '核心接口迁移完成，18 项单测通过。');
    const wsWr = seedStore.recordWorkspace({
      runId: runStatesId, taskId: stateIds.exec_done_write_02, projectRoot,
      rootPath: path.join(runTmpDir, 'wt-state-wr'), branch: 'orca/worktree/exec-done-write-02', status: 'COMPLETED',
    });
    seedStore.setTaskWorkspace(stateIds.exec_done_write_02, wsWr.id);
    seedStore.recordArtifact({
      runId: runStatesId, taskId: stateIds.exec_done_write_02, kind: 'git_diff',
      content: 'diff --git a/src/api.js b/src/api.js\n+export const migrated = true;\n',
      metadata: { branch: 'orca/worktree/exec-done-write-02' },
    });

    const aRevPend = seedStore.startAttempt(stateIds.review_pending_03, { maxConcurrency: 10 }).attemptId;
    seedStore.finish(stateIds.review_pending_03, aRevPend, 'SUCCEEDED', '安全审查已完成初审，等待应用审查结论。');
    seedStore.setAcceptanceState(stateIds.review_pending_03, 'pending');

    const aRevFail = seedStore.startAttempt(stateIds.review_failed_04, { maxConcurrency: 10 }).attemptId;
    seedStore.finish(stateIds.review_failed_04, aRevFail, 'SUCCEEDED', '发现 2 处并发边界未覆盖，请修复后重审。');
    seedStore.setAcceptanceState(stateIds.review_failed_04, 'failed');

    const aRevPass = seedStore.startAttempt(stateIds.review_passed_05, { maxConcurrency: 10 }).attemptId;
    seedStore.finish(stateIds.review_passed_05, aRevPass, 'SUCCEEDED', '架构兼容性审查通过（尚未合并到主分支）。');
    seedStore.setAcceptanceState(stateIds.review_passed_05, 'passed');

    // Conversation C: historical run read-only verification
    seedStore.upsertConversation({ id: convHistory, title: 'U1 历史轮次只读约束验收', projectRoot });
    const oldTasks = seedStore.record('第一轮历史任务', [
      { id: 'hist_ready_01', agentId: 'u1-backend', agent: 'Codex', roleName: '历史工程师A', kind: 'execute', mode: 'workspace-write', objective: '历史轮次待执行任务（应只读）', acceptance: '只读', dependsOn: [] },
      { id: 'hist_failed_02', agentId: 'u1-build', agent: 'OpenCode', roleName: '历史工程师B', kind: 'execute', mode: 'workspace-write', objective: '历史轮次失败任务（不应显示重试）', acceptance: '只读', dependsOn: [] },
    ], null, { conversation: convHistory, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    runOldId = oldTasks[0].runId;
    const hFailId = oldTasks.find(t => t.planKey === 'hist_failed_02').taskId;
    const ahf = seedStore.startAttempt(hFailId, { maxConcurrency: 10 }).attemptId;
    seedStore.finish(hFailId, ahf, 'FAILED', '历史轮次构建错误日志');

    const newTasks = seedStore.record('第二轮最新任务', [
      { id: 'latest_task_01', agentId: 'u1-backend', agent: 'Codex', roleName: '最新工程师', kind: 'execute', mode: 'read-only', objective: '最新轮次任务', acceptance: '完成', dependsOn: [] },
    ], null, { conversation: convHistory, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    runNewId = newTasks[0].runId;
  } finally {
    seedStore.db.close();
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot });
  const child = spawnElectron(port, env, repoRoot);
  let cdp = null;

  try {
    const target = await waitForPageTarget(port, 30000);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false });

    const booted = await waitForBootReady(
      cdp,
      `Boolean(window.desktop && document.querySelector('#threads .thread-entry[data-thread-id="${convLive}"] .thread-item'))`,
      { timeoutMs: 25000 },
    );
    assert.equal(booted, true, 'Electron renderer did not boot with seeded conversations');

    // Verify Electron default sandbox
    const sandbox = await cdp.eval(`({
      hasRequire: typeof window.require !== 'undefined',
      hasProcess: typeof window.process !== 'undefined',
      hasDesktop: typeof window.desktop === 'object' && window.desktop !== null,
    })`);
    assert.equal(sandbox.hasRequire, false);
    assert.equal(sandbox.hasProcess, false);
    assert.equal(sandbox.hasDesktop, true);

    // 1. Open Conversation A and start real local tasks: 1 FAILED + 1 WAITING_USER_INPUT (answered waiting slot) + 2 RUNNING streaming
    const liveReady = await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convLive}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        if (document.getElementById('btn-toggle-exec-detail') && !document.getElementById('agent-turn')?.classList.contains('hidden')) break;
        await new Promise(r => setTimeout(r, 80));
      }
      const toggle = document.getElementById('btn-toggle-exec-detail');
      if (toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click();

      // Task 4 -> FAILED
      await window.desktop.dispatch(${JSON.stringify(liveIds.build_bundle_04)}, 'k-u1-build');
      for (let i = 0; i < 80; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runLiveId)});
        if (r.tasks.find(t => t.taskId === ${JSON.stringify(liveIds.build_bundle_04)})?.state === 'FAILED') break;
        await new Promise(r => setTimeout(r, 100));
      }

      // Task 3 -> asks question -> WAITING_USER_INPUT (releases concurrency slot)
      await window.desktop.dispatch(${JSON.stringify(liveIds.qa_slot_waiting_03)}, 'k-u1-qa');
      let qId = null;
      for (let i = 0; i < 80; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runLiveId)});
        const pq = (r.questions || []).find(q => q.taskId === ${JSON.stringify(liveIds.qa_slot_waiting_03)} && q.status === 'pending');
        if (pq) { qId = pq.id; break; }
        await new Promise(r => setTimeout(r, 100));
      }
      await refreshActiveRun();
      const pendingQuestionDirectActionable = Boolean(
        document.querySelector('#exec-question-rows .exec-question-card.is-pending .task-question-input')
        && document.querySelector('#exec-question-rows .exec-question-card.is-pending .task-question-submit'),
      );

      // Task 1 & Task 2 -> RUNNING streaming (fills maxConcurrency=2!)
      await window.desktop.dispatch(${JSON.stringify(liveIds.api_streaming_pipeline_01)}, 'k-u1-api');
      await window.desktop.dispatch(${JSON.stringify(liveIds.ui_parallel_grid_02)}, 'k-u1-ui');
      for (let i = 0; i < 80; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runLiveId)});
        const s1 = r.tasks.find(t => t.taskId === ${JSON.stringify(liveIds.api_streaming_pipeline_01)});
        const s2 = r.tasks.find(t => t.taskId === ${JSON.stringify(liveIds.ui_parallel_grid_02)});
        if (s1?.state === 'RUNNING' && s2?.state === 'RUNNING' && (s1.activity || '').includes('#26') && (s2.activity || '').includes('#26')) break;
        await new Promise(r => setTimeout(r, 100));
      }

      // Answer Task 3 while both slots are occupied -> genuine "已答复 · 等待空位"!
      if (qId) {
        await window.desktop.answerTaskQuestion({
          questionId: qId,
          answer: '请使用 YAML 格式并保留 schema 注释',
          conversationId: ${JSON.stringify(convLive)},
          runId: ${JSON.stringify(runLiveId)},
          taskId: ${JSON.stringify(liveIds.qa_slot_waiting_03)},
        });
      }
      await refreshActiveRun();
      const r = await window.desktop.getRun(${JSON.stringify(runLiveId)});
      return {
        qId,
        pendingQuestionDirectActionable,
        states: Object.fromEntries(r.tasks.map(t => [t.planKey, { state: t.state, waitingReason: t.waitingReason || '' }])),
      };
    })()`);

    assert.ok(liveReady.qId, 'QA task should have emitted a real task question');
    assert.equal(liveReady.pendingQuestionDirectActionable, true, 'Genuine pending question must remain directly actionable');
    assert.equal(liveReady.states.api_streaming_pipeline_01.state, 'RUNNING');
    assert.equal(liveReady.states.ui_parallel_grid_02.state, 'RUNNING');
    assert.equal(liveReady.states.qa_slot_waiting_03.state, 'WAITING_USER_INPUT');
    assert.match(liveReady.states.qa_slot_waiting_03.waitingReason, /空位/);
    assert.equal(liveReady.states.build_bundle_04.state, 'FAILED');

    // 2. Verify switcher visibility in split mode (tasks.length >= 2), keyboard radio switching, menu toggle & duplicate CTA elimination
    const switcherCheck = await cdp.eval(`(async () => {
      setAgentViewMode('split');
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      const concurrentBarHidden = document.getElementById('concurrent-bar')?.classList.contains('hidden');
      const splitBtn = document.querySelector('#agent-view-mode button[data-mode="split"]');
      const gridBtn = document.querySelector('#agent-view-mode button[data-mode="grid"]');
      const summaryStopVisible = !document.getElementById('btn-stop-turn')?.classList.contains('hidden');
      const primaryHasDuplicateStop = Boolean(document.querySelector('#run-primary-slot #btn-cancel-run'));
      const menuStillHasStop = Boolean(document.querySelector('#run-controls-menu #btn-cancel-run'));
      const inlineAlertsVisible = !document.getElementById('exec-inline-alerts')?.classList.contains('hidden');
      const duplicateFailedCtaVisible = !document.getElementById('exec-cta-slot')?.classList.contains('hidden')
        && Boolean(document.querySelector('#exec-cta-slot [data-cta-kind="failed_task"], #exec-cta-slot [data-cta-kind="open_failed_task"]'));

      // Keyboard ArrowRight from split -> grid
      splitBtn.focus();
      splitBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterArrowRight = {
        mode: agentViewMode,
        stored: localStorage.getItem('super-agent.agentViewMode'),
        gridChecked: gridBtn.getAttribute('aria-checked'),
        focusedGrid: document.activeElement === gridBtn,
        planVisible: !document.getElementById('plan').classList.contains('hidden'),
      };

      // Keyboard ArrowLeft from grid -> split
      gridBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterArrowLeft = {
        mode: agentViewMode,
        splitChecked: splitBtn.getAttribute('aria-checked'),
        focusedSplit: document.activeElement === splitBtn,
      };

      // Overflow menu entry #btn-toggle-grid-view still switches to grid and persists preference
      document.getElementById('btn-toggle-grid-view').click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterMenuToggle = {
        mode: agentViewMode,
        stored: localStorage.getItem('super-agent.agentViewMode'),
        planVisible: !document.getElementById('plan').classList.contains('hidden'),
      };

      return {
        concurrentBarHidden,
        summaryStopVisible,
        primaryHasDuplicateStop,
        menuStillHasStop,
        inlineAlertsVisible,
        duplicateFailedCtaVisible,
        afterArrowRight,
        afterArrowLeft,
        afterMenuToggle,
      };
    })()`);

    assert.equal(switcherCheck.concurrentBarHidden, false, 'View switcher bar must be directly visible for >= 2 tasks');
    assert.equal(switcherCheck.summaryStopVisible, true);
    assert.equal(switcherCheck.primaryHasDuplicateStop, false, 'Must not promote duplicate prominent stop button in pipeline header when summary bar stop is visible');
    assert.equal(switcherCheck.menuStillHasStop, true, '#btn-cancel-run must remain preserved inside overflow menu');
    assert.equal(switcherCheck.inlineAlertsVisible, true);
    assert.equal(switcherCheck.duplicateFailedCtaVisible, false, 'Must not duplicate failed task CTA next to inline failure alerts');
    assert.equal(switcherCheck.afterArrowRight.mode, 'grid');
    assert.equal(switcherCheck.afterArrowRight.stored, 'grid');
    assert.equal(switcherCheck.afterArrowRight.gridChecked, 'true');
    assert.equal(switcherCheck.afterArrowRight.focusedGrid, true);
    assert.equal(switcherCheck.afterArrowRight.planVisible, true);
    assert.equal(switcherCheck.afterArrowLeft.mode, 'split');
    assert.equal(switcherCheck.afterArrowLeft.splitChecked, 'true');
    assert.equal(switcherCheck.afterArrowLeft.focusedSplit, true);
    assert.equal(switcherCheck.afterMenuToggle.mode, 'grid');
    assert.equal(switcherCheck.afterMenuToggle.stored, 'grid');
    assert.equal(switcherCheck.afterMenuToggle.planVisible, true);

    // 3. Verify card hierarchy, answered-waiting-slot status, on-demand technical info, and 30-update node reuse + scroll/focus stability
    const streamingBench = await cdp.eval(`(async () => {
      const card1 = document.querySelector('#plan .task-card[data-task-id="${liveIds.api_streaming_pipeline_01}"]');
      const card2 = document.querySelector('#plan .task-card[data-task-id="${liveIds.ui_parallel_grid_02}"]');
      const card3 = document.querySelector('#plan .task-card[data-task-id="${liveIds.qa_slot_waiting_03}"]');
      const card4 = document.querySelector('#plan .task-card[data-task-id="${liveIds.build_bundle_04}"]');

      const pre1 = card1.querySelector('.task-output');
      const pre2 = card2.querySelector('.task-output');
      const jump2 = card2.querySelector('.task-jump-latest');
      const techToggle1 = card1.querySelector('.task-tech-toggle');
      const techBody1 = card1.querySelector('.task-tech-body');
      const techToggle2 = card2.querySelector('.task-tech-toggle');

      // Check initial statuses and collapsed tech info
      const initialStatuses = {
        c1: card1.querySelector('.task-meta-right .pill')?.textContent?.trim(),
        c2: card2.querySelector('.task-meta-right .pill')?.textContent?.trim(),
        c3: card3.querySelector('.task-meta-right .pill')?.textContent?.trim(),
        c4: card4.querySelector('.task-meta-right .pill')?.textContent?.trim(),
        c3StatusKey: card3.dataset.statusKey,
        techCollapsedByDefault: techToggle1.getAttribute('aria-expanded') === 'false' && getComputedStyle(techBody1).display === 'none',
      };

      // Expand Card 1 tech info on demand -> verify full raw planKey, branch, sessionRef preserved
      techToggle1.click();
      await new Promise(r => requestAnimationFrame(r));
      const techExpandedText = techBody1.textContent || '';
      const techExpandedVisible = getComputedStyle(techBody1).display !== 'none';
      techToggle1.click(); // collapse back cleanly

      // Setup independent scroll states:
      // Card 1 pinned at bottom (bottom-follow)
      pre1.scrollTop = Math.max(0, pre1.scrollHeight - pre1.clientHeight);
      pre1.dispatchEvent(new Event('scroll'));

      // Card 2 detached from bottom at fixed offset + keyboard focus inside Card 2!
      const detachedTarget = 48;
      pre2.scrollTop = detachedTarget;
      pre2.dispatchEvent(new Event('scroll'));
      techToggle2.focus();

      await new Promise(r => requestAnimationFrame(r));
      const focusBefore = document.activeElement === techToggle2;

      // Run 30 consecutive streaming + event + renderExpandedExecutionDetails updates
      const t0 = performance.now();
      let maxFollowDrift = 0;
      let maxDetachedDrift = 0;
      for (let i = 1; i <= 30; i++) {
        ingestEvent({
          eventId: 'u1-bench-a-' + i + '-' + Date.now(),
          seq: eventCursor + 1,
          runId: ${JSON.stringify(runLiveId)},
          taskId: ${JSON.stringify(liveIds.api_streaming_pipeline_01)},
          type: 'message.delta',
          payload: { text: '[bench-a #' + i + '] 并发流式底部跟随验证输出行 · seq=' + i + '\\n' },
          timestamp: new Date().toISOString(),
        });
        ingestEvent({
          eventId: 'u1-bench-b-' + i + '-' + Date.now(),
          seq: eventCursor + 1,
          runId: ${JSON.stringify(runLiveId)},
          taskId: ${JSON.stringify(liveIds.ui_parallel_grid_02)},
          type: 'message.delta',
          payload: { text: '[bench-b #' + i + '] 并发流式离底阅读验证输出行 · seq=' + i + '\\n' },
          timestamp: new Date().toISOString(),
        });
        if (i % 5 === 0) {
          ingestEvent({
            eventId: 'u1-bench-tool-' + i + '-' + Date.now(),
            seq: eventCursor + 1,
            runId: ${JSON.stringify(runLiveId)},
            taskId: ${JSON.stringify(liveIds.api_streaming_pipeline_01)},
            type: i % 10 === 0 ? 'tool.finished' : 'tool.started',
            payload: { toolName: 'verify_stream_step_' + i },
            timestamp: new Date().toISOString(),
          });
        }
        renderExpandedExecutionDetails(currentDraft());

        const followGap = Math.abs((pre1.scrollHeight - pre1.clientHeight) - pre1.scrollTop);
        const detachedDrift = Math.abs(pre2.scrollTop - detachedTarget);
        if (followGap > maxFollowDrift) maxFollowDrift = followGap;
        if (detachedDrift > maxDetachedDrift) maxDetachedDrift = detachedDrift;
      }
      const totalMs = performance.now() - t0;

      const card1After = document.querySelector('#plan .task-card[data-task-id="${liveIds.api_streaming_pipeline_01}"]');
      const card2After = document.querySelector('#plan .task-card[data-task-id="${liveIds.ui_parallel_grid_02}"]');
      const card3After = document.querySelector('#plan .task-card[data-task-id="${liveIds.qa_slot_waiting_03}"]');
      const card4After = document.querySelector('#plan .task-card[data-task-id="${liveIds.build_bundle_04}"]');

      const allNodesReused = (
        card1 === card1After
        && card2 === card2After
        && card3 === card3After
        && card4 === card4After
        && pre1 === card1After.querySelector('.task-output')
        && pre2 === card2After.querySelector('.task-output')
      );
      const focusPreserved = document.activeElement === techToggle2;
      const jumpVisibleWhileDetached = !jump2.classList.contains('hidden');
      const jumpLabelWhileDetached = jump2.textContent.trim();

      // Click "回到最新" on Card 2 -> jumps to bottom & hides button
      jump2.click();
      await new Promise(r => requestAnimationFrame(r));
      const afterJumpGap = Math.abs((pre2.scrollHeight - pre2.clientHeight) - pre2.scrollTop);
      const jumpHiddenAfterClick = jump2.classList.contains('hidden');

      return {
        initialStatuses,
        techExpandedVisible,
        techHasPlanKey: techExpandedText.includes('api_streaming_pipeline_01'),
        techHasSession: techExpandedText.includes('backend-acp-session-'),
        techHasBranch: techExpandedText.includes('api_streaming_pipeline_01'),
        focusBefore,
        focusPreserved,
        allNodesReused,
        updatesCount: 30,
        totalMs: Number(totalMs.toFixed(2)),
        avgMs: Number((totalMs / 30).toFixed(3)),
        maxFollowDrift: Number(maxFollowDrift.toFixed(2)),
        maxDetachedDrift: Number(maxDetachedDrift.toFixed(2)),
        jumpVisibleWhileDetached,
        jumpLabelWhileDetached,
        afterJumpGap: Number(afterJumpGap.toFixed(2)),
        jumpHiddenAfterClick,
      };
    })()`);

    console.log('U1_30_UPDATES_BENCHMARK:', JSON.stringify(streamingBench));
    assert.equal(streamingBench.initialStatuses.c1, '执行中');
    assert.equal(streamingBench.initialStatuses.c2, '执行中');
    assert.equal(streamingBench.initialStatuses.c3, '已答复 · 等待空位');
    assert.equal(streamingBench.initialStatuses.c3StatusKey, 'answered_waiting_slot');
    assert.equal(streamingBench.initialStatuses.c4, '执行失败');
    assert.equal(streamingBench.initialStatuses.techCollapsedByDefault, true);
    assert.equal(streamingBench.techExpandedVisible, true);
    assert.equal(streamingBench.techHasPlanKey, true, 'On-demand tech info must preserve full raw planKey');
    assert.equal(streamingBench.techHasSession, true, 'On-demand tech info must preserve full raw sessionRef');
    assert.equal(streamingBench.techHasBranch, true, 'On-demand tech info must preserve worktree branch');
    assert.equal(streamingBench.allNodesReused, true, 'All 4 cards and consoles must be reused across 30 streaming updates');
    assert.equal(streamingBench.focusBefore, true);
    assert.equal(streamingBench.focusPreserved, true, 'Keyboard focus inside card must survive 30 streaming updates');
    assert.ok(streamingBench.maxFollowDrift <= 2, `Bottom-follow drift must be <= 2px (got ${streamingBench.maxFollowDrift}px)`);
    assert.ok(streamingBench.maxDetachedDrift <= 2, `Detached reading drift must be <= 2px (got ${streamingBench.maxDetachedDrift}px)`);
    assert.equal(streamingBench.jumpVisibleWhileDetached, true, 'Jump-to-latest button must appear when scrolled away from bottom');
    assert.match(streamingBench.jumpLabelWhileDetached, /回到最新/);
    assert.ok(streamingBench.afterJumpGap <= 2, `After clicking jump-to-latest, gap must be <= 2px (got ${streamingBench.afterJumpGap}px)`);
    assert.equal(streamingBench.jumpHiddenAfterClick, true);

    // 3b. Verify filter hide/show restores mid-scroll without jumping to bottom, unmounted updateTaskConsoleOutput does not clobber savedScrollTop, and bounded cache cleanup works
    const filterAndCacheCheck = await cdp.eval(`(async () => {
      const card2 = document.querySelector('#plan .task-card[data-task-id="${liveIds.ui_parallel_grid_02}"]');
      const pre2 = card2.querySelector('.task-output');
      const stateKey2 = pre2.dataset.consoleStateKey;
      const midTarget = 64;
      pre2.scrollTop = midTarget;
      pre2.dispatchEvent(new Event('scroll'));
      await new Promise(r => requestAnimationFrame(r));

      // Verify unmounted pre call to updateTaskConsoleOutput does NOT overwrite savedScrollTop with 0
      const detachedPre = document.createElement('pre');
      updateTaskConsoleOutput(detachedPre, null, null, stateKey2, pre2.textContent + '[detached-update]\\n', {
        isPlaceholder: false,
        isStreamingDelta: true,
      });
      const stateAfterUnmounted = {
        followBottom: taskConsoleScrollState.get(stateKey2)?.followBottom,
        savedScrollTop: taskConsoleScrollState.get(stateKey2)?.savedScrollTop,
      };

      // Filter out running cards (only show 'failed') -> Card 2 is removed from DOM
      const failedChip = document.querySelector('#agent-filters button[data-filter-id="failed"]');
      failedChip.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const hiddenWhileFiltered = !document.querySelector('#plan .task-card[data-task-id="${liveIds.ui_parallel_grid_02}"]');

      // Deliver 3 streaming deltas while Card 2 is filtered out
      for (let k = 1; k <= 3; k++) {
        ingestEvent({
          eventId: 'u1-hidden-delta-' + k + '-' + Date.now(),
          seq: eventCursor + 1,
          runId: ${JSON.stringify(runLiveId)},
          taskId: ${JSON.stringify(liveIds.ui_parallel_grid_02)},
          type: 'message.delta',
          payload: { text: '[hidden-filter-delta #' + k + '] 筛选隐藏期间产生的新流式输出\\n' },
          timestamp: new Date().toISOString(),
        });
      }

      // Switch filter back to 'all' -> Card 2 remounts and must restore midTarget (NOT jump to bottom or 0!)
      const allChip = document.querySelector('#agent-filters button[data-filter-id="all"]');
      allChip.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      const card2Restored = document.querySelector('#plan .task-card[data-task-id="${liveIds.ui_parallel_grid_02}"]');
      const pre2Restored = card2Restored.querySelector('.task-output');
      const jump2Restored = card2Restored.querySelector('.task-jump-latest');
      const restoredDrift = Math.abs(pre2Restored.scrollTop - midTarget);
      const jumpVisibleAfterRestore = !jump2Restored.classList.contains('hidden');

      // Reset Card 2 back to bottom-follow cleanly
      jump2Restored.click();
      await new Promise(r => requestAnimationFrame(r));

      // Verify bounded cache caps & TTL/deleted-conversation pruning
      for (let i = 0; i < TASK_CONSOLE_SCROLL_STATE_MAX + 30; i++) {
        getConsoleScrollState('grid::deleted-conv-' + i + '::run-' + i + '::task-' + i);
      }
      for (let i = 0; i < PIPELINE_DISCLOSURE_OPEN_MAX + 30; i++) {
        setPipelineDisclosureOpen('grid-tech::deleted-conv-' + i + '::run-' + i + '::task-' + i, true);
      }
      const cappedSizes = {
        scrollSize: taskConsoleScrollState.size,
        disclosureSize: pipelineDisclosureOpen.size,
        activeKeyPreserved: taskConsoleScrollState.has(stateKey2),
      };

      // Insert an expired entry from another existing conversation and prune
      const staleKey = 'grid::' + ${JSON.stringify(convStates)} + '::stale-run::stale-task';
      const staleState = getConsoleScrollState(staleKey);
      staleState.touchedAt = Date.now() - TASK_UI_STATE_TTL_MS - 5000;
      const staleDiscKey = 'grid-tech::' + ${JSON.stringify(convStates)} + '::stale-run::stale-task';
      setPipelineDisclosureOpen(staleDiscKey, true);
      pipelineDisclosureTouchedAt.set(staleDiscKey, Date.now() - TASK_UI_STATE_TTL_MS - 5000);
      prunePipelineUiCaches();
      const afterPrune = {
        staleScrollRemoved: !taskConsoleScrollState.has(staleKey),
        staleDiscRemoved: !pipelineDisclosureOpen.has(staleDiscKey),
        deletedConvRemoved: ![...taskConsoleScrollState.keys()].some(k => k.includes('deleted-conv-')),
        activeKeyStillPresent: taskConsoleScrollState.has(stateKey2),
      };

      return {
        stateAfterUnmounted,
        hiddenWhileFiltered,
        restoredScrollTop: pre2Restored.scrollTop,
        restoredDrift: Number(restoredDrift.toFixed(2)),
        jumpVisibleAfterRestore,
        cappedSizes,
        afterPrune,
      };
    })()`);

    assert.equal(filterAndCacheCheck.stateAfterUnmounted.followBottom, false, 'Unmounted updateTaskConsoleOutput must not reset followBottom');
    assert.ok(Math.abs(filterAndCacheCheck.stateAfterUnmounted.savedScrollTop - 64) <= 2, 'Unmounted updateTaskConsoleOutput must not clobber savedScrollTop with 0');
    assert.equal(filterAndCacheCheck.hiddenWhileFiltered, true);
    assert.ok(filterAndCacheCheck.restoredDrift <= 2, `Filtered-out card must restore mid-scroll position within 2px (got ${filterAndCacheCheck.restoredDrift}px, scrollTop=${filterAndCacheCheck.restoredScrollTop})`);
    assert.equal(filterAndCacheCheck.jumpVisibleAfterRestore, true, 'Restored detached card must show jump-to-latest button');
    assert.ok(filterAndCacheCheck.cappedSizes.scrollSize <= 120, 'taskConsoleScrollState must enforce upper bound');
    assert.ok(filterAndCacheCheck.cappedSizes.disclosureSize <= 200, 'pipelineDisclosureOpen must enforce upper bound');
    assert.equal(filterAndCacheCheck.cappedSizes.activeKeyPreserved, true);
    assert.equal(filterAndCacheCheck.afterPrune.staleScrollRemoved, true, 'Expired scroll state must be pruned');
    assert.equal(filterAndCacheCheck.afterPrune.staleDiscRemoved, true, 'Expired disclosure state must be pruned');
    assert.equal(filterAndCacheCheck.afterPrune.deletedConvRemoved, true, 'Deleted conversation entries must be pruned');
    assert.equal(filterAndCacheCheck.afterPrune.activeKeyStillPresent, true);

    // 4. Verify narrow compact single-line queued-slot card (expandable submitted answer) + responsive widths 1100/1280/1440 light/dark
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 860, deviceScaleFactor: 2, mobile: false });
    const queuedCompactCheck = await cdp.eval(`(async () => {
      document.documentElement.setAttribute('data-theme', 'dark');
      showSidebar(true);
      showInspector(true, false);
      setAgentViewMode('grid');
      await new Promise(r => setTimeout(r, 220));
      const card = document.querySelector('#exec-question-rows .exec-question-card.is-queued-slot');
      const toggle = card?.querySelector('.exec-queued-answer-toggle');
      const detail = card?.querySelector('.exec-queued-answer-detail');
      const collapsedRect = card ? card.getBoundingClientRect() : null;
      const collapsedHidden = detail ? getComputedStyle(detail).display === 'none' : false;
      const visibleCollapsedText = card ? card.innerText.trim() : '';

      toggle?.click();
      await new Promise(r => requestAnimationFrame(r));
      const expandedVisible = detail ? getComputedStyle(detail).display !== 'none' : false;
      const expandedText = detail ? detail.textContent.trim() : '';

      toggle?.click(); // collapse back for clean 1100 screenshots
      await new Promise(r => requestAnimationFrame(r));
      return {
        exists: Boolean(card),
        collapsedHeight: collapsedRect ? Math.round(collapsedRect.height) : 999,
        collapsedHidden,
        noDuplicateSlotText: !visibleCollapsedText.includes('等待并发空位后沿原会话继续'),
        expandedVisible,
        expandedHasAnswer: expandedText.includes('请使用 YAML 格式并保留 schema 注释'),
      };
    })()`);

    assert.equal(queuedCompactCheck.exists, true);
    assert.ok(queuedCompactCheck.collapsedHeight <= 46, `Narrow queued-slot card must stay single-line compact (<=46px, got ${queuedCompactCheck.collapsedHeight}px)`);
    assert.equal(queuedCompactCheck.collapsedHidden, true, 'Submitted answer detail must be collapsed by default');
    assert.equal(queuedCompactCheck.noDuplicateSlotText, true, 'Compact queued-slot row must not repeat waiting-slot boilerplate');
    assert.equal(queuedCompactCheck.expandedVisible, true, 'Clicking expand must reveal submitted answer detail');
    assert.equal(queuedCompactCheck.expandedHasAnswer, true, 'Expanded queued-slot detail must include submitted answer');

    const layoutResults = [];
    for (const cfg of [
      { name: '1100-both-split-light', w: 1100, h: 860, left: true, right: true, mode: 'split', theme: 'light' },
      { name: '1100-both-grid-light', w: 1100, h: 860, left: true, right: true, mode: 'grid', theme: 'light' },
      { name: '1100-both-grid-dark', w: 1100, h: 860, left: true, right: true, mode: 'grid', theme: 'dark' },
      { name: '1280-split-light', w: 1280, h: 860, left: true, right: false, mode: 'split', theme: 'light' },
      { name: '1280-grid-light', w: 1280, h: 860, left: true, right: false, mode: 'grid', theme: 'light' },
      { name: '1280-grid-dark', w: 1280, h: 860, left: true, right: false, mode: 'grid', theme: 'dark' },
      { name: '1440-grid-light', w: 1440, h: 900, left: true, right: false, mode: 'grid', theme: 'light' },
      { name: '1440-grid-dark', w: 1440, h: 900, left: true, right: false, mode: 'grid', theme: 'dark' },
    ]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: cfg.w, height: cfg.h, deviceScaleFactor: 2, mobile: false });
      const r = await cdp.eval(`(async () => {
        if (${JSON.stringify(cfg.theme)} === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
        else document.documentElement.removeAttribute('data-theme');
        showSidebar(${cfg.left});
        showInspector(${cfg.right}, false);
        setAgentViewMode(${JSON.stringify(cfg.mode)});
        await new Promise(r => setTimeout(r, 240));
        const turn = document.getElementById('agent-turn');
        if (turn) turn.scrollIntoView({ block: 'start', behavior: 'auto' });
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const detail = document.getElementById('exec-detail-body');
        const cards = [...document.querySelectorAll('#plan .task-card')].map(c => ({
          w: Math.round(c.getBoundingClientRect().width),
          left: Math.round(c.getBoundingClientRect().left),
          overflowX: c.scrollWidth > c.clientWidth + 1,
        }));
        return {
          detailW: detail ? Math.round(detail.getBoundingClientRect().width) : 0,
          overflowX: detail ? detail.scrollWidth > detail.clientWidth + 1 : false,
          gridCols: ${JSON.stringify(cfg.mode)} === 'grid' ? new Set(cards.map(c => c.left)).size : 0,
          cardOverflow: cards.some(c => c.overflowX),
          switcherVisible: Boolean(document.getElementById('agent-view-mode')?.offsetParent),
        };
      })()`);
      layoutResults.push({ ...cfg, ...r });
      if (screenshotDir) {
        await cdp.screenshot(path.join(screenshotDir, `${cfg.name}.png`));
      }
    }

    for (const lr of layoutResults) {
      assert.equal(lr.switcherVisible, true, `${lr.name}: switcher must stay visible`);
      assert.equal(lr.overflowX, false, `${lr.name}: detail body must not overflow horizontally`);
      assert.equal(lr.cardOverflow, false, `${lr.name}: no parallel card may overflow horizontally`);
      if (lr.w === 1100 && lr.mode === 'grid') {
        assert.equal(lr.gridCols, 1, '1100 dual-pane (~464px center) must render single-column parallel cards');
      }
      if ((lr.w === 1280 || lr.w === 1440) && lr.mode === 'grid') {
        assert.equal(lr.gridCols, 2, `${lr.name}: wide viewport must render 2-column side-by-side cards`);
      }
    }

    // 5. Verify one-step jump from parallel card -> pipeline detail -> return to parallel
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false });
    const roundtrip = await cdp.eval(`(async () => {
      document.documentElement.removeAttribute('data-theme');
      showSidebar(true);
      showInspector(false, false);
      setAgentViewMode('grid');
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      const card2 = document.querySelector('#plan .task-card[data-task-id="${liveIds.ui_parallel_grid_02}"]');
      card2.querySelector('.task-inspect-btn').click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      const detail = document.getElementById('agent-detail');
      const backBtn = detail?.querySelector('.pipeline-return-grid-btn');
      const atPipeline = {
        mode: agentViewMode,
        detailTaskId: detail?.dataset.taskId,
        detailVisible: detail && !detail.classList.contains('hidden'),
        backBtnVisible: Boolean(backBtn && !backBtn.closest('.hidden')),
      };

      backBtn.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const backAtGrid = {
        mode: agentViewMode,
        planVisible: !document.getElementById('plan').classList.contains('hidden'),
      };
      return { atPipeline, backAtGrid };
    })()`);

    assert.equal(roundtrip.atPipeline.mode, 'split');
    assert.equal(roundtrip.atPipeline.detailTaskId, liveIds.ui_parallel_grid_02);
    assert.equal(roundtrip.atPipeline.detailVisible, true);
    assert.equal(roundtrip.atPipeline.backBtnVisible, true);
    assert.equal(roundtrip.backAtGrid.mode, 'grid');
    assert.equal(roundtrip.backAtGrid.planVisible, true);

    // 6. Verify state transition removes stale action buttons (cancel Task 1 -> stop button disappears)
    const afterCancel = await cdp.eval(`(async () => {
      await window.desktop.cancel(${JSON.stringify(liveIds.api_streaming_pipeline_01)});
      for (let i = 0; i < 60; i++) {
        await refreshActiveRun();
        const card1 = document.querySelector('#plan .task-card[data-task-id="${liveIds.api_streaming_pipeline_01}"]');
        if (card1 && card1.dataset.statusKey !== 'running') {
          return {
            statusKey: card1.dataset.statusKey,
            hasStaleStopBtn: Boolean(card1.querySelector('[data-action="stop"]')),
          };
        }
        await new Promise(r => setTimeout(r, 100));
      }
      return null;
    })()`);
    assert.ok(afterCancel, 'Task 1 should transition out of RUNNING after cancel');
    assert.equal(afterCancel.hasStaleStopBtn, false, 'Cancelled task card must not retain stale stop button');

    // 7. Switch to Conversation B: verify cross-session log isolation & distinct review/completion status semantics
    const statesCheck = await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convStates}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        if (document.getElementById('agent-turn')?.dataset.runId && document.getElementById('agent-turn')?.dataset.runId !== ${JSON.stringify(runLiveId)}) break;
        await new Promise(r => setTimeout(r, 80));
      }
      const toggle = document.getElementById('btn-toggle-exec-detail');
      if (toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
      setAgentViewMode('grid');
      await new Promise(r => setTimeout(r, 240));

      const planText = document.getElementById('plan')?.textContent || '';
      const getCard = tid => {
        const c = document.querySelector('#plan .task-card[data-task-id="' + tid + '"]');
        return c ? {
          statusKey: c.dataset.statusKey,
          pillText: c.querySelector('.task-meta-right .pill')?.textContent?.trim() || '',
          pillClass: c.querySelector('.task-meta-right .pill')?.className || '',
          noteText: c.querySelector('.task-status-note')?.textContent?.trim() || '',
        } : null;
      };
      return {
        leakedConvALogs: planText.includes('[bench-a #') || planText.includes('[bench-b #') || planText.includes('api_streaming_pipeline_01'),
        execDoneRo: getCard(${JSON.stringify(stateIds.exec_done_reviewed_01)}),
        execDoneWr: getCard(${JSON.stringify(stateIds.exec_done_write_02)}),
        revPending: getCard(${JSON.stringify(stateIds.review_pending_03)}),
        revFailed: getCard(${JSON.stringify(stateIds.review_failed_04)}),
        revPassed: getCard(${JSON.stringify(stateIds.review_passed_05)}),
        mergeDisabledOnReviewFailed: Boolean(document.getElementById('btn-request-merge')?.disabled),
      };
    })()`);

    assert.equal(statesCheck.leakedConvALogs, false, 'Switching conversations must NEVER leak logs or tasks from previous session');
    assert.equal(statesCheck.execDoneRo?.pillText, '执行完成');
    assert.match(statesCheck.execDoneWr?.pillText || '', /执行完成/);
    assert.equal(statesCheck.revPending?.pillText, '待审查确认');
    assert.match(statesCheck.revPending?.pillClass || '', /\bwarn\b/);
    assert.equal(statesCheck.revFailed?.pillText, '审查未通过');
    assert.match(statesCheck.revFailed?.pillClass || '', /\bdanger\b/);
    assert.equal(statesCheck.revPassed?.pillText, '审查通过（未合并）');
    assert.equal(statesCheck.revPassed?.pillText.includes('已合并'), false, 'Passed review must NOT imply merged');
    assert.equal(statesCheck.mergeDisabledOnReviewFailed, true, 'Merge button must stay disabled when review failed');

    if (screenshotDir) {
      await cdp.eval(`(async () => {
        document.getElementById('exec-detail-body')?.scrollIntoView({ block: 'start', behavior: 'auto' });
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`);
      await cdp.screenshot(path.join(screenshotDir, '1280-states-grid-light.png'));
      await cdp.eval(`(async () => {
        document.documentElement.setAttribute('data-theme', 'dark');
        await new Promise(r => setTimeout(r, 240));
      })()`);
      await cdp.screenshot(path.join(screenshotDir, '1280-states-grid-dark.png'));
      await cdp.eval(`document.documentElement.removeAttribute('data-theme')`);
    }

    // 8. Verify historical run read-only constraint on Conversation C
    const historicalCheck = await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convHistory}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        if (active === ${JSON.stringify(convHistory)} && document.getElementById('agent-turn')?.dataset.runId === ${JSON.stringify(runNewId)}) break;
        await new Promise(r => setTimeout(r, 80));
      }
      const oldDetail = await window.desktop.getRun(${JSON.stringify(runOldId)});
      inspectedRunOverride = {
        conversationId: ${JSON.stringify(convHistory)},
        runId: ${JSON.stringify(runOldId)},
        tasks: oldDetail.tasks || [],
        status: oldDetail.status || null,
        goal: oldDetail.goal || null,
      };
      activeRunDetail = oldDetail;
      executionExpandedByConv.set(${JSON.stringify(convHistory)}, true);
      lastExpandedDetailSig = '';
      lastPipelineControlsSig = '';
      setAgentViewMode('grid');
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

      const cards = [...document.querySelectorAll('#plan .task-card')];
      const mutatingActionsInGrid = cards.flatMap(c =>
        [...c.querySelectorAll('[data-action="start"], [data-action="stop"], [data-action="retry"], [data-action="evaluate-review"]')].map(b => b.dataset.action),
      );
      const inspectBtnsInGrid = cards.filter(c => Boolean(c.querySelector('[data-action="inspect-pipeline"]'))).length;

      setAgentViewMode('split');
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const mutatingActionsInSplit = [...document.querySelectorAll('#agents-roster .pipeline-row-action')]
        .filter(b => b.dataset.action !== 'diff')
        .map(b => b.dataset.action);

      return {
        isHistoricalAttr: document.getElementById('agent-turn')?.dataset.historicalRun,
        mutatingActionsInGrid,
        inspectBtnsInGrid,
        mutatingActionsInSplit,
        runAutoDisabled: Boolean(document.getElementById('btn-run-auto')?.disabled),
        runParallelDisabled: Boolean(document.getElementById('btn-run-parallel')?.disabled),
        runCancelDisabled: Boolean(document.getElementById('btn-cancel-run')?.disabled),
        switcherStillEnabled: !document.querySelector('#agent-view-mode button[data-mode="grid"]')?.disabled,
      };
    })()`);

    assert.equal(historicalCheck.isHistoricalAttr, 'true');
    assert.deepEqual(historicalCheck.mutatingActionsInGrid, [], 'Historical parallel cards must not render mutating actions');
    assert.equal(historicalCheck.inspectBtnsInGrid, 2, 'Historical parallel cards must keep read-only inspect action');
    assert.deepEqual(historicalCheck.mutatingActionsInSplit, [], 'Historical pipeline rows must not render mutating actions');
    assert.equal(historicalCheck.runAutoDisabled, true);
    assert.equal(historicalCheck.runParallelDisabled, true);
    assert.equal(historicalCheck.runCancelDisabled, true);
    assert.equal(historicalCheck.switcherStillEnabled, true);

    // 9. Positive & Negative Merge-Evidence Regressions (Card + Header + Primary Action unified on same-run truth)
    const mergeEvidenceCheck = await cdp.eval(`(async () => {
      const evalCase = ({ tasks, runId, runDetail, draft, label }) => {
        const prevActiveRunDetail = activeRunDetail;
        const prevOverride = inspectedRunOverride;
        try {
          const d = currentDraft();
          const fakeRunId = runId;
          const fullDetail = { runId: fakeRunId, tasks, ...runDetail };
          const fakeDraft = {
            ...d,
            runId: fakeRunId,
            runStatus: fullDetail.status || null,
            plan: tasks,
            approvals: fullDetail.approvals || [],
            questions: [],
            delivery: draft?.delivery !== undefined ? draft.delivery : (fullDetail.delivery || null),
          };
          activeRunDetail = fullDetail;
          inspectedRunOverride = null;
          lastPipelineControlsSig = '';
          syncPipelineHeaderAndControls(tasks, fakeRunId, fullDetail, fakeDraft);
          const revTask = tasks.find(t => t.kind === 'review');
          const mergeTask = tasks.find(t => t.kind === 'merge');
          const revStatus = revTask ? deriveTaskVisualStatus(revTask, tasks, fullDetail, fakeDraft) : null;
          const mergeStatus = mergeTask ? deriveTaskVisualStatus(mergeTask, tasks, fullDetail, fakeDraft) : null;
          const mergeState = deriveRunMergeState(tasks, fakeRunId, fullDetail, fakeDraft);
          return {
            label,
            hasMerged: mergeState.hasMerged,
            hasMergeTarget: mergeState.hasMergeTarget,
            revLabel: revStatus?.label || '',
            mergeTaskLabel: mergeStatus?.label || '',
            headerTitle: document.getElementById('pipeline-head-title')?.textContent?.trim() || '',
            headerMeta: document.getElementById('pipeline-head-meta')?.textContent?.trim() || '',
            primaryText: document.getElementById('run-primary-slot')?.textContent?.trim() || '',
            mergeBtnDisabled: Boolean(document.getElementById('btn-request-merge')?.disabled),
          };
        } finally {
          activeRunDetail = prevActiveRunDetail;
          inspectedRunOverride = prevOverride;
        }
      };

      const makeWriteBase = runId => ([
        { taskId: runId + '-exec', runId, planKey: 'exec-1', kind: 'execute', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'pending', roleName: '开发' },
        { taskId: runId + '-rev', runId, planKey: 'review-1', kind: 'review', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'passed', dependsOn: ['exec-1'], roleName: '审查' },
      ]);

      // Positive 1: Real runtime/orchestrator.mjs merge success path (workspace still INTEGRATED + kind=merge SUCCEEDED passed + delivery.commitSha/mergeApprovalId)
      const posOrchestratorMerge = evalCase({
        label: 'pos_orchestrator_merge',
        runId: 'run-pos-1',
        tasks: [
          ...makeWriteBase('run-pos-1'),
          { taskId: 'run-pos-1-merge', runId: 'run-pos-1', planKey: 'merge-1', kind: 'merge', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'passed', roleName: '合并' },
        ],
        runDetail: {
          status: 'COMPLETED',
          workspaces: [
            { id: 'ws-1', runId: 'run-pos-1', taskId: 'run-pos-1-exec', branch: 'sa/run-pos-1/exec-1', status: 'COMPLETED' },
            { id: 'ws-int', runId: 'run-pos-1', taskId: null, branch: 'sa/run-pos-1/int', status: 'INTEGRATED' },
          ],
          delivery: { id: 'del-1', runId: 'run-pos-1', commitSha: 'abc1234567', mergeApprovalId: 'ap-merge-1', acceptanceStatus: 'pending' },
        },
      });

      // Positive 2: Same-run delivery.commitSha + mergeApprovalId (even without MERGED workspace)
      const posDeliveryOnly = evalCase({
        label: 'pos_delivery_evidence',
        runId: 'run-pos-2',
        tasks: makeWriteBase('run-pos-2'),
        runDetail: {
          status: 'COMPLETED',
          workspaces: [{ id: 'ws-int2', runId: 'run-pos-2', taskId: null, branch: 'sa/run-pos-2/int', status: 'INTEGRATED' }],
          delivery: { id: 'del-2', runId: 'run-pos-2', commitSha: 'def7890123', mergeApprovalId: 'ap-merge-2', acceptanceStatus: 'pending' },
        },
      });

      // Negative 1: COMPLETED status alone with INTEGRATED workspace and NO merge evidence -> must NOT claim merged
      const negCompletedOnly = evalCase({
        label: 'neg_completed_only',
        runId: 'run-neg-1',
        tasks: makeWriteBase('run-neg-1'),
        runDetail: {
          status: 'COMPLETED',
          workspaces: [{ id: 'ws-n1', runId: 'run-neg-1', taskId: 'run-neg-1-exec', branch: 'sa/run-neg-1/exec-1', status: 'INTEGRATED' }],
          delivery: null,
        },
      });

      // Negative 2: Merge approval approved alone without merge task succeeded or commitSha -> must NOT claim merged
      const negApprovalOnly = evalCase({
        label: 'neg_approval_only',
        runId: 'run-neg-2',
        tasks: [
          ...makeWriteBase('run-neg-2'),
          { taskId: 'run-neg-2-merge', runId: 'run-neg-2', planKey: 'merge-1', kind: 'merge', mode: 'read-only', state: 'WAITING_APPROVAL', acceptanceState: 'pending', roleName: '合并' },
        ],
        runDetail: {
          status: 'WAITING_APPROVAL',
          approvals: [{ id: 'ap-n2', runId: 'run-neg-2', kind: 'git_merge', decision: 'approved' }],
          workspaces: [{ id: 'ws-n2', runId: 'run-neg-2', taskId: null, branch: 'sa/run-neg-2/int', status: 'INTEGRATED' }],
          delivery: { id: 'del-n2', runId: 'run-neg-2', commitSha: null, mergeApprovalId: 'ap-n2', acceptanceStatus: 'pending' },
        },
      });

      // Negative 3: Ordinary commitSha without mergeApprovalId -> must NOT claim merged
      const negPlainCommit = evalCase({
        label: 'neg_plain_commit',
        runId: 'run-neg-3',
        tasks: makeWriteBase('run-neg-3'),
        runDetail: {
          status: 'COMPLETED',
          workspaces: [{ id: 'ws-n3', runId: 'run-neg-3', taskId: 'run-neg-3-exec', branch: 'sa/run-neg-3/exec-1', status: 'COMPLETED' }],
          delivery: { id: 'del-n3', runId: 'run-neg-3', commitSha: '9988776655', mergeApprovalId: null, acceptanceStatus: 'pending' },
        },
      });

      // Negative 4: Merge evidence belonging to a DIFFERENT runId -> must NOT bleed into current run
      const negOtherRun = evalCase({
        label: 'neg_other_run_evidence',
        runId: 'run-neg-4',
        tasks: [
          ...makeWriteBase('run-neg-4'),
          { taskId: 'other-merge', runId: 'run-other-999', planKey: 'merge-1', kind: 'merge', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'passed', roleName: '合并' },
        ],
        runDetail: {
          status: 'COMPLETED',
          workspaces: [
            { id: 'ws-n4', runId: 'run-neg-4', taskId: 'run-neg-4-exec', branch: 'sa/run-neg-4/exec-1', status: 'INTEGRATED' },
            { id: 'ws-other', runId: 'run-other-999', taskId: null, branch: 'sa/other/int', status: 'MERGED' },
          ],
          delivery: { id: 'del-other', runId: 'run-other-999', commitSha: '11223344', mergeApprovalId: 'ap-other', acceptanceStatus: 'accepted' },
        },
      });

      // Positive 3: Pure read-only run with no merge target -> simplifies to "审查通过" (neither 未合并 nor 已合并)
      const posReadOnly = evalCase({
        label: 'pos_pure_readonly',
        runId: 'run-ro-1',
        tasks: [
          { taskId: 'ro-1', runId: 'run-ro-1', planKey: 'analyze-1', kind: 'execute', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'pending', roleName: '分析' },
          { taskId: 'ro-2', runId: 'run-ro-1', planKey: 'review-1', kind: 'review', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'passed', dependsOn: ['analyze-1'], roleName: '审查' },
        ],
        runDetail: { status: 'COMPLETED', workspaces: [], artifacts: [], delivery: null },
      });

      return {
        posOrchestratorMerge,
        posDeliveryOnly,
        negCompletedOnly,
        negApprovalOnly,
        negPlainCommit,
        negOtherRun,
        posReadOnly,
      };
    })()`);

    // Assert real orchestrator merge success -> unified merged across card, header, primary chip, and merge button disabled
    assert.equal(mergeEvidenceCheck.posOrchestratorMerge.hasMerged, true);
    assert.equal(mergeEvidenceCheck.posOrchestratorMerge.revLabel, '审查通过 · 已合并');
    assert.equal(mergeEvidenceCheck.posOrchestratorMerge.mergeTaskLabel, '已合并');
    assert.match(mergeEvidenceCheck.posOrchestratorMerge.headerTitle, /已完成并合并/);
    assert.match(mergeEvidenceCheck.posOrchestratorMerge.headerMeta, /已完成本地合并/);
    assert.match(mergeEvidenceCheck.posOrchestratorMerge.primaryText, /已合并/);
    assert.equal(mergeEvidenceCheck.posOrchestratorMerge.mergeBtnDisabled, true);

    assert.equal(mergeEvidenceCheck.posDeliveryOnly.hasMerged, true);
    assert.equal(mergeEvidenceCheck.posDeliveryOnly.revLabel, '审查通过 · 已合并');

    // Assert negative cases NEVER claim merged
    for (const neg of [
      mergeEvidenceCheck.negCompletedOnly,
      mergeEvidenceCheck.negApprovalOnly,
      mergeEvidenceCheck.negPlainCommit,
      mergeEvidenceCheck.negOtherRun,
    ]) {
      assert.equal(neg.hasMerged, false, `${neg.label}: must not infer merged`);
      assert.equal(neg.revLabel, '审查通过（未合并）', `${neg.label}: card must show 审查通过（未合并）`);
      assert.equal(neg.headerTitle.includes('已合并'), false, `${neg.label}: header title must not imply merged`);
      assert.equal(neg.headerMeta.includes('已完成本地合并'), false, `${neg.label}: header meta must not imply merged`);
      assert.equal(neg.primaryText.includes('已合并'), false, `${neg.label}: primary chip must not imply merged`);
    }

    // Assert pure read-only run simplifies cleanly to "审查通过"
    assert.equal(mergeEvidenceCheck.posReadOnly.hasMerged, false);
    assert.equal(mergeEvidenceCheck.posReadOnly.hasMergeTarget, false);
    assert.equal(mergeEvidenceCheck.posReadOnly.revLabel, '审查通过');
    assert.match(mergeEvidenceCheck.posReadOnly.headerTitle, /^审查通过 · 2\/2$/);
    assert.equal(mergeEvidenceCheck.posReadOnly.primaryText, '审查通过');

    assert.equal(cdp.exceptions.length, 0, `Unexpected renderer exceptions: ${cdp.exceptions.join('; ')}`);
  } finally {
    await stopElectronChild(child, cdp);
    await removeTempDir(runTmpDir);
  }
});
