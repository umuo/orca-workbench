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
  writeFileSync(path.join(dir, 'README.md'), '# U2 Summary UX Verification\n', 'utf8');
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
const sid = tag + '-acp-session-' + randomUUID();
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
      emit('[build] Error TS2345 at src/pipeline/sync.ts:42\\n');
      emitTool('tc-build', 'npm run build:check', 'completed');
      setTimeout(() => {
        send({ id: msg.id, error: { code: -32000, message: 'Build failed: TS2345 at src/pipeline/sync.ts:42' } });
      }, 120);
      return;
    }
    emitTool('tc-1', tag === 'backend' ? 'edit_file runtime/event-bus.mjs' : (tag === 'long' ? 'verify_multi_tenant_audit_pipeline' : 'edit_file ui/app.js'), 'in_progress');
    emit('[' + tag + '] 正在执行流式任务校验...\\n');
    interval = setInterval(() => {
      tick += 1;
      emit('[' + tag + ' live+' + tick + '] 实时输出 seq=' + tick + '\\n');
      if (tick >= 200) {
        clearInterval(interval);
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    }, 900);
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

const MEASURE_SUMMARY_EXPR = `(() => {
  const bar = document.getElementById('exec-summary-bar');
  const row = bar?.querySelector('.exec-summary-row');
  const main = bar?.querySelector('.exec-summary-main');
  const text = document.getElementById('plan-summary');
  const controls = bar?.querySelector('.exec-summary-controls');
  const alerts = document.getElementById('exec-inline-alerts');
  const qRows = document.getElementById('exec-question-rows');
  const apRows = document.getElementById('exec-approval-rows');
  const delPanel = document.getElementById('delivery-summary-panel');
  const histBanner = document.getElementById('historical-run-banner');
  const chatCol = document.querySelector('.chat-pane, .main-col, #timeline-scroll');
  const isVisible = el => {
    if (!el || el.classList.contains('hidden')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const visibleHeight = el => isVisible(el) ? Math.round(el.getBoundingClientRect().height) : 0;
  const barRect = bar ? bar.getBoundingClientRect() : null;
  const rowRect = row ? row.getBoundingClientRect() : null;
  const mainRect = main ? main.getBoundingClientRect() : null;
  const ctrlRect = controls ? controls.getBoundingClientRect() : null;
  const overlaps = Boolean(
    mainRect && ctrlRect && mainRect.width > 0 && ctrlRect.width > 0
    && !(mainRect.right <= ctrlRect.left + 1 || ctrlRect.right <= mainRect.left + 1 || mainRect.bottom <= ctrlRect.top + 1 || ctrlRect.bottom <= mainRect.top + 1)
  );
  const summaryButtons = [...(bar?.querySelectorAll('button') || [])]
    .filter(b => isVisible(b))
    .map(b => {
      const r = b.getBoundingClientRect();
      return {
        id: b.id || '',
        cls: b.className,
        text: b.textContent.replace(/\\s+/g, ' ').trim(),
        clipped: r.right > (barRect?.right || 99999) + 1 || r.left < (barRect?.left || 0) - 1,
      };
    });
  return {
    expanded: document.getElementById('agent-turn')?.classList.contains('expanded') || false,
    mode: bar?.dataset.mode || '',
    centerWidth: chatCol ? Math.round(chatCol.getBoundingClientRect().width) : 0,
    barWidth: barRect ? Math.round(barRect.width) : 0,
    barHeight: visibleHeight(bar),
    rowHeight: rowRect ? Math.round(rowRect.height) : 0,
    alertsVisible: isVisible(alerts),
    alertsHeight: visibleHeight(alerts),
    questionRowsHeight: visibleHeight(qRows),
    approvalRowsHeight: visibleHeight(apRows),
    deliveryPanelHeight: visibleHeight(delPanel),
    histBannerHeight: visibleHeight(histBanner),
    totalSummaryStackHeight: visibleHeight(bar) + visibleHeight(histBanner) + visibleHeight(apRows) + visibleHeight(qRows) + visibleHeight(delPanel),
    headlineText: text?.textContent?.trim() || '',
    headlineTitle: text?.title || '',
    headlineTruncated: text ? text.scrollWidth > text.clientWidth + 1 : false,
    controlsWrappedBelowMain: Boolean(mainRect && ctrlRect && ctrlRect.top >= mainRect.bottom - 2),
    controlsOverlapMain: overlaps,
    summaryButtons,
    visibleButtonCount: summaryButtons.length,
    anyButtonClipped: summaryButtons.some(b => b.clipped),
    ctaKind: document.querySelector('#exec-cta-slot .exec-cta-btn')?.dataset.ctaKind || '',
    ctaVisible: isVisible(document.getElementById('exec-cta-slot')),
    stopText: isVisible(document.getElementById('btn-stop-turn')) ? (document.getElementById('btn-stop-turn')?.textContent?.trim() || '') : '',
  };
})()`;

test('Static contract: U2 summary bar IDs, fine-line SVG caret, CSP, safe DOM APIs, container query, and reduced motion', async () => {
  const html = await readFile(path.join(repoRoot, 'ui', 'index.html'), 'utf8');
  const appJs = await readFile(path.join(repoRoot, 'ui', 'app.js'), 'utf8');
  const styleCss = await readFile(path.join(repoRoot, 'ui', 'style.css'), 'utf8');

  for (const id of [
    'agent-turn', 'exec-summary-bar', 'exec-summary-dot', 'plan-summary',
    'exec-inline-alerts', 'exec-cta-slot', 'btn-stop-turn',
    'btn-toggle-exec-detail', 'exec-toggle-label', 'exec-detail-body', 'historical-run-banner',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing required element id="${id}"`);
  }

  assert.match(html, /script-src 'self'/);
  assert.match(html, /style-src 'self'/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /id="btn-toggle-exec-detail"[\s\S]*?<svg class="ico exec-toggle-caret"/, 'Toggle caret must use fine-line SVG');
  assert.doesNotMatch(html, /id="btn-toggle-exec-detail"[\s\S]*?▾/, 'Toggle caret must not use raw Unicode glyph');

  assert.doesNotMatch(appJs, /\.(?:innerHTML|outerHTML)\s*=/, 'ui/app.js must not assign innerHTML/outerHTML');
  assert.doesNotMatch(appJs, /insertAdjacentHTML\s*\(/, 'ui/app.js must not call insertAdjacentHTML');
  assert.match(appJs, /function deriveExecSummaryPresentation\(/);
  assert.match(appJs, /function reconcileExecInlineAlerts\(/);

  assert.match(styleCss, /container-name:\s*exec-summary;/);
  assert.match(styleCss, /@container exec-summary \(max-width:\s*480px\)/);
  assert.match(styleCss, /\.exec-summary-bar button:focus-visible/);
  assert.match(styleCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.exec-toggle-caret/);
});

test('Real Electron U2: compact chat execution summary across live, long-name, waiting, approval, review-failed, merged, and historical read-only states', async () => {
  const runTmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-u2-ux-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const worktreeDir = path.join(runTmpDir, 'worktrees');
  const projectRoot = initTempGitRepo(runTmpDir);
  const streamFixturePath = path.join(runTmpDir, 'u2-stream-fixture.mjs');
  const screenshotDir = process.env.SAVE_U2_SCREENSHOTS ? path.resolve(process.env.SAVE_U2_SCREENSHOTS) : '';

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
      { id: 'u2-backend', name: 'Codex', vendor: 'TestACP', command: process.execPath, args: [streamFixturePath, '--tag=backend', '--mode=stream'], defaultMode: 'workspace-write', enabled: true },
      { id: 'u2-frontend', name: 'Claude', vendor: 'TestACP', command: process.execPath, args: [streamFixturePath, '--tag=frontend', '--mode=stream'], defaultMode: 'workspace-write', enabled: true },
      { id: 'u2-long', name: 'Codex', vendor: 'TestACP', command: process.execPath, args: [streamFixturePath, '--tag=long', '--mode=stream'], defaultMode: 'workspace-write', enabled: true },
      {
        id: 'u2-qa',
        name: 'Codex',
        vendor: 'TestACP',
        command: process.execPath,
        args: [
          questionFixturePath,
          '--vendor=u2-qa',
          '--ask-question=请确认导出配置使用 JSON 还是 YAML 格式？',
          '--ask-context=将决定 schema 校验与回归样例',
          '--write-file=src/export-config.js',
        ],
        defaultMode: 'workspace-write',
        enabled: true,
      },
      { id: 'u2-build', name: 'OpenCode', vendor: 'TestACP', command: process.execPath, args: [streamFixturePath, '--tag=build', '--mode=fail'], defaultMode: 'workspace-write', enabled: true },
    ],
  }, null, 2), { mode: 0o600 });

  const seedStore = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'));
  const convLive = randomUUID();
  const convLong = randomUUID();
  const convShortRun = randomUUID();
  const convApproval = randomUUID();
  const convReviewFailed = randomUUID();
  const convMergedPending = randomUUID();
  const convMergedDone = randomUUID();
  const convHistorical = randomUUID();

  let runLiveId, runLongId, runShortId, runOldId, runNewId;
  const liveIds = {};
  let longTaskId, shortTaskId, rfReviewTaskId;

  try {
    // 1. Live: 2 running + 1 pending question -> answered waiting slot + 1 failed
    seedStore.upsertConversation({ id: convLive, title: 'U2 运行中+失败+等待空位', projectRoot });
    seedStore.addMessage({ conversationId: convLive, runId: null, role: 'user', content: '/orchestration 并行改造并验证摘要栏', metadata: { kind: 'direct_user', orchestrationMode: true } });
    const liveTasks = seedStore.record('并行改造后端接口、前端并行视图与回归测试', [
      { id: 'api_stream_01', agentId: 'u2-backend', agent: 'Codex', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '实现流式增量同步接口并补充并发锁保护', acceptance: '单测通过', dependsOn: [] },
      { id: 'ui_grid_02', agentId: 'u2-frontend', agent: 'Claude', roleName: '前端工程师', kind: 'execute', mode: 'workspace-write', objective: '优化并行卡片渲染并保持阅读位置稳定', acceptance: '无抖动', dependsOn: [] },
      { id: 'qa_slot_03', agentId: 'u2-qa', agent: 'Codex', roleName: '测试工程师', kind: 'execute', mode: 'workspace-write', objective: '确认 YAML 配置导出格式并补充回归测试', acceptance: '测试通过', dependsOn: [] },
      { id: 'build_fail_04', agentId: 'u2-build', agent: 'OpenCode', roleName: '构建与产物合规检查工程师', kind: 'execute', mode: 'workspace-write', objective: '执行生产构建校验与静态类型检查输出产物清单', acceptance: '零错误', dependsOn: [] },
    ], null, { conversation: convLive, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    runLiveId = liveTasks[0].runId;
    for (const t of liveTasks) liveIds[t.planKey] = t.taskId;

    // 2. Normal short running (single-line check)
    seedStore.upsertConversation({ id: convShortRun, title: 'U2 普通单行运行', projectRoot });
    const shortTasks = seedStore.record('修复边界单测', [
      { id: 'short_task_01', agentId: 'u2-backend', agent: 'Codex', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '修复边界单测', acceptance: '通过', dependsOn: [] },
    ], null, { conversation: convShortRun, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    runShortId = shortTasks[0].runId;
    shortTaskId = shortTasks[0].taskId;

    // 3. Long task name running (full readability + concise stop button check)
    seedStore.upsertConversation({ id: convLong, title: 'U2 普通运行与长任务名', projectRoot });
    seedStore.addMessage({ conversationId: convLong, runId: null, role: 'user', content: '/orchestration 执行多租户审计流水线', metadata: { kind: 'direct_user', orchestrationMode: true } });
    const longTasks = seedStore.record('实现企业级多租户权限校验与审计日志归档流水线', [
      { id: 'long_task_01', agentId: 'u2-long', agent: 'Codex', roleName: '跨端状态同步与权限审计架构工程师', kind: 'execute', mode: 'workspace-write', objective: '实现企业级多租户权限校验与审计日志归档流水线并补充回归验证', acceptance: '审计通过', dependsOn: [] },
    ], null, { conversation: convLong, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    runLongId = longTasks[0].runId;
    longTaskId = longTasks[0].taskId;

    // 4. Pending approval (3 tasks)
    seedStore.upsertConversation({ id: convApproval, title: 'U2 待审批合并', projectRoot });
    const apTasks = seedStore.record('完成核心模块改造等待人工审批合并', [
      { id: 'ap_t1', agentId: 'u2-backend', agent: 'Codex', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '完成核心接口实现', acceptance: '通过', dependsOn: [] },
      { id: 'ap_t2', agentId: 'u2-frontend', agent: 'Claude', roleName: '前端工程师', kind: 'execute', mode: 'workspace-write', objective: '完成界面接入', acceptance: '通过', dependsOn: [] },
      { id: 'ap_t3', agentId: 'u2-qa', agent: 'Codex', roleName: '质量审查官', kind: 'review', mode: 'read-only', objective: '独立审查改动', acceptance: '通过', dependsOn: ['ap_t1', 'ap_t2'] },
    ], null, { conversation: convApproval, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    for (const t of apTasks) {
      const att = seedStore.startAttempt(t.taskId, { maxConcurrency: 10 }).attemptId;
      seedStore.finish(t.taskId, att, 'SUCCEEDED', '已完成');
      if (t.kind === 'review') seedStore.db.prepare('UPDATE sa_tasks SET acceptance_state=? WHERE id=?').run('passed', t.taskId);
    }
    seedStore.createApproval({
      runId: apTasks[0].runId,
      taskId: apTasks[0].taskId,
      kind: 'git_merge',
      title: '审批合并到 main',
      description: '合并 sa/u2/merge-ready 到 main',
      payload: { branch: 'sa/u2/merge-ready', integrationBranch: 'sa/u2/merge-ready', targetBranch: 'main' },
    });

    // 5. Review failed
    seedStore.upsertConversation({ id: convReviewFailed, title: 'U2 审查未通过', projectRoot });
    const rfTasks = seedStore.record('核查审查未通过阻塞语义', [
      { id: 'rf_exec', agentId: 'u2-backend', agent: 'Codex', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '实现缓存失效逻辑', acceptance: '通过', dependsOn: [] },
      { id: 'rf_rev', agentId: 'u2-frontend', agent: 'Claude', roleName: '安全审查官', kind: 'review', mode: 'read-only', objective: '独立审查缓存失效边界条件', acceptance: '无缺陷', dependsOn: ['rf_exec'] },
    ], null, { conversation: convReviewFailed, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    rfReviewTaskId = rfTasks[1].taskId;
    const aRf1 = seedStore.startAttempt(rfTasks[0].taskId, { maxConcurrency: 10 }).attemptId;
    seedStore.finish(rfTasks[0].taskId, aRf1, 'SUCCEEDED', '实现完成');
    const aRf2 = seedStore.startAttempt(rfTasks[1].taskId, { maxConcurrency: 10 }).attemptId;
    seedStore.finish(rfTasks[1].taskId, aRf2, 'SUCCEEDED', 'REVIEW_FAILED: 并发刷新缺少幂等校验');
    seedStore.db.prepare('UPDATE sa_tasks SET acceptance_state=? WHERE id=?').run('failed', rfTasks[1].taskId);

    // 6. Merged + pending human acceptance
    seedStore.upsertConversation({ id: convMergedPending, title: 'U2 已合并待验收', projectRoot });
    const mpTasks = seedStore.record('完成真实合并并等待人工验收确认', [
      { id: 'mp_exec', agentId: 'u2-backend', agent: 'Codex', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '实现数据导出优化', acceptance: '通过', dependsOn: [] },
      { id: 'mp_rev', agentId: 'u2-frontend', agent: 'Claude', roleName: '审查官', kind: 'review', mode: 'read-only', objective: '独立审查导出改动', acceptance: '通过', dependsOn: ['mp_exec'] },
      { id: 'mp_merge', agentId: 'u2-backend', agent: 'Codex', roleName: '集成合并', kind: 'merge', mode: 'workspace-write', objective: '合并已审查分支到 main', acceptance: '合并成功', dependsOn: ['mp_rev'] },
    ], null, { conversation: convMergedPending, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const runMpId = mpTasks[0].runId;
    for (const t of mpTasks) {
      const att = seedStore.startAttempt(t.taskId, { maxConcurrency: 10 }).attemptId;
      seedStore.finish(t.taskId, att, 'SUCCEEDED', t.kind === 'merge' ? '已合并到 main (abc1234)' : '通过');
      seedStore.db.prepare('UPDATE sa_tasks SET acceptance_state=? WHERE id=?').run('passed', t.taskId);
    }
    seedStore.recordWorkspace({
      runId: runMpId, taskId: mpTasks[0].taskId, projectRoot,
      rootPath: path.join(runTmpDir, 'wt-mp'), branch: 'sa/u2/merged-branch', status: 'INTEGRATED',
    });
    const mergeAp = seedStore.createApproval({
      runId: runMpId,
      taskId: mpTasks[2].taskId,
      kind: 'git_merge',
      title: '合并已审查分支到 main',
      description: '合并 sa/u2/merged-branch 到 main',
      payload: { branch: 'sa/u2/merged-branch', targetBranch: 'main' },
    });
    seedStore.db.prepare("UPDATE sa_approvals SET decision='approved' WHERE id=?").run(mergeAp.id);
    const nowIso = new Date().toISOString();
    seedStore.db.prepare(`
      INSERT INTO sa_deliveries(
        id, work_id, run_id, conversation_id, round_no, title, summary, branch, commit_sha,
        merge_approval_id, diff_artifact_id, test_artifact_id, review_task_id,
        acceptance_status, acceptance_feedback, accepted_at, followup_run_id, created, updated
      ) VALUES(?,?,?,?,1,?,?,?,?,?,NULL,NULL,?,'pending',NULL,NULL,NULL,?,?)
    `).run(
      randomUUID(), runMpId, runMpId, convMergedPending,
      '数据导出优化交付', '数据导出优化已完成审查并合并至 main，请人工验收确认。',
      'sa/u2/merged-branch', 'abc1234def5678', mergeAp.id, mpTasks[1].taskId, nowIso, nowIso,
    );

    // 7. Merged + accepted (completed)
    seedStore.upsertConversation({ id: convMergedDone, title: 'U2 已完成并合并', projectRoot });
    const mdTasks = seedStore.record('已完成真实合并并验收通过', [
      { id: 'md_exec', agentId: 'u2-backend', agent: 'Codex', roleName: '后端工程师', kind: 'execute', mode: 'workspace-write', objective: '实现指标聚合', acceptance: '通过', dependsOn: [] },
      { id: 'md_rev', agentId: 'u2-frontend', agent: 'Claude', roleName: '审查官', kind: 'review', mode: 'read-only', objective: '独立审查', acceptance: '通过', dependsOn: ['md_exec'] },
      { id: 'md_merge', agentId: 'u2-backend', agent: 'Codex', roleName: '集成合并', kind: 'merge', mode: 'workspace-write', objective: '合并到 main', acceptance: '合并成功', dependsOn: ['md_rev'] },
    ], null, { conversation: convMergedDone, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    for (const t of mdTasks) {
      const att = seedStore.startAttempt(t.taskId, { maxConcurrency: 10 }).attemptId;
      seedStore.finish(t.taskId, att, 'SUCCEEDED', '通过');
      seedStore.db.prepare('UPDATE sa_tasks SET acceptance_state=? WHERE id=?').run('passed', t.taskId);
    }
    seedStore.setRunStatus(mdTasks[0].runId, 'COMPLETED');

    // 8. Historical read-only
    seedStore.upsertConversation({ id: convHistorical, title: 'U2 历史轮次只读', projectRoot });
    const oldTasks = seedStore.record('第一轮历史执行包含失败任务', [
      { id: 'old_ok', agentId: 'u2-backend', agent: 'Codex', roleName: '后端工程师', kind: 'execute', mode: 'read-only', objective: '历史轮次分析任务', acceptance: '完成', dependsOn: [] },
      { id: 'old_fail', agentId: 'u2-build', agent: 'OpenCode', roleName: '构建工程师', kind: 'execute', mode: 'workspace-write', objective: '历史轮次构建校验', acceptance: '零错误', dependsOn: [] },
    ], null, { conversation: convHistorical, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    runOldId = oldTasks[0].runId;
    const aOld1 = seedStore.startAttempt(oldTasks[0].taskId, { maxConcurrency: 10 }).attemptId;
    seedStore.finish(oldTasks[0].taskId, aOld1, 'SUCCEEDED', '历史分析完成');
    const aOld2 = seedStore.startAttempt(oldTasks[1].taskId, { maxConcurrency: 10 }).attemptId;
    seedStore.finish(oldTasks[1].taskId, aOld2, 'FAILED', '历史构建失败');
    const newTasks = seedStore.record('第二轮已完成最新执行', [
      { id: 'new_ok', agentId: 'u2-backend', agent: 'Codex', roleName: '后端工程师', kind: 'execute', mode: 'read-only', objective: '最新轮次验证', acceptance: '通过', dependsOn: [] },
    ], null, { conversation: convHistorical, projectRoot, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    runNewId = newTasks[0].runId;
    const aNew1 = seedStore.startAttempt(newTasks[0].taskId, { maxConcurrency: 10 }).attemptId;
    seedStore.finish(newTasks[0].taskId, aNew1, 'SUCCEEDED', '最新轮次已完成');
    seedStore.setRunStatus(runNewId, 'COMPLETED');
  } finally {
    seedStore.db?.close?.();
  }

  const port = await getFreePort();
  const env = buildElectronTestEnv({
    userDataDir,
    projectRoot,
    extraEnv: {
      SUPER_AGENT_WORKTREE_DIR: worktreeDir,
      SUPER_AGENT_AUTO_APPROVE_TOOLS: '1',
    },
  });

  const child = spawnElectron(port, env, repoRoot);
  let cdp = null;
  const metrics = {};

  try {
    const target = await waitForPageTarget(port, 25000);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready;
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

    // 1. Live conversation: build fails -> qa asks question -> backend + frontend stream (fill maxConcurrency=2)
    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convLive}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        if (document.getElementById('btn-toggle-exec-detail') && !document.getElementById('agent-turn')?.classList.contains('hidden')) break;
        await new Promise(r => setTimeout(r, 80));
      }
      await window.desktop.dispatch(${JSON.stringify(liveIds.build_fail_04)}, 'k-u2-build');
      for (let i = 0; i < 80; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runLiveId)});
        if (r.tasks.find(t => t.taskId === ${JSON.stringify(liveIds.build_fail_04)})?.state === 'FAILED') break;
        await new Promise(r => setTimeout(r, 100));
      }
      await window.desktop.dispatch(${JSON.stringify(liveIds.qa_slot_03)}, 'k-u2-qa');
      for (let i = 0; i < 80; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runLiveId)});
        if ((r.questions || []).some(q => q.taskId === ${JSON.stringify(liveIds.qa_slot_03)} && q.status === 'pending')) break;
        await new Promise(r => setTimeout(r, 100));
      }
      await window.desktop.dispatch(${JSON.stringify(liveIds.api_stream_01)}, 'k-u2-api');
      await window.desktop.dispatch(${JSON.stringify(liveIds.ui_grid_02)}, 'k-u2-ui');
      for (let i = 0; i < 80; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runLiveId)});
        const s1 = r.tasks.find(t => t.taskId === ${JSON.stringify(liveIds.api_stream_01)})?.state;
        const s2 = r.tasks.find(t => t.taskId === ${JSON.stringify(liveIds.ui_grid_02)})?.state;
        if (s1 === 'RUNNING' && s2 === 'RUNNING') break;
        await new Promise(r => setTimeout(r, 100));
      }
      await refreshActiveRun();
    })()`);

    await waitForEval(
      cdp,
      `Boolean(document.querySelector('#exec-question-rows .exec-question-card.is-pending .task-question-input') && !document.getElementById('exec-inline-alerts')?.classList.contains('hidden'))`,
      { timeoutMs: 20000, label: 'pending question + failed alert simultaneous visibility' },
    );

    // Verify pending question + simultaneous running + failed at 1100 dual-pane (~464px center)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 860, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`(async () => {
      document.documentElement.setAttribute('data-theme', 'dark');
      showSidebar(true);
      showInspector(true, false);
      const t = document.getElementById('btn-toggle-exec-detail');
      if (t && t.getAttribute('aria-expanded') === 'true') t.click();
      await new Promise(r => setTimeout(r, 240));
    })()`);
    const pqMetric = await cdp.eval(MEASURE_SUMMARY_EXPR);
    metrics.livePendingQuestion_1100_collapsed = pqMetric;
    assert.ok(pqMetric.centerWidth >= 440 && pqMetric.centerWidth <= 500, `Expected 1100 dual-pane center ~464px, got ${pqMetric.centerWidth}`);
    assert.match(pqMetric.headlineText, /待你答复/);
    assert.match(pqMetric.headlineText, /1 项异常/, 'Collapsed summary must surface simultaneous failure alongside pending question');
    assert.equal(pqMetric.alertsVisible, true, 'Simultaneous failure alert must NEVER be hidden while pending question is active');
    assert.equal(pqMetric.ctaVisible, false, 'Must NOT duplicate failed-task CTA alongside inline failure alerts');
    assert.equal(pqMetric.stopText, '停止');
    assert.equal(pqMetric.controlsOverlapMain, false);
    assert.equal(pqMetric.anyButtonClipped, false);

    // Answer question -> transitions to answered waiting slot while 2 tasks stream + 1 failed
    await cdp.eval(`(async () => {
      const inp = document.querySelector('#exec-question-rows .exec-question-card.is-pending .task-question-input');
      const btn = document.querySelector('#exec-question-rows .exec-question-card.is-pending .task-question-submit');
      inp.value = '请使用 YAML 格式并保留 schema 注释';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      btn.click();
    })()`);
    await waitForEval(cdp, `Boolean(document.querySelector('#exec-question-rows .exec-question-card.is-queued-slot'))`, { timeoutMs: 20000, label: 'answered waiting slot row' });
    await new Promise(r => setTimeout(r, 350));

    // Responsive & theme matrix for live running + failed + answered waiting slot
    const liveConfigs = [
      { key: '1100-both-live-collapsed-dark', w: 1100, h: 860, left: true, right: true, expanded: false, theme: 'dark' },
      { key: '1100-both-live-expanded-dark', w: 1100, h: 860, left: true, right: true, expanded: true, theme: 'dark' },
      { key: '1100-both-live-collapsed-light', w: 1100, h: 860, left: true, right: true, expanded: false, theme: 'light' },
      { key: '1100-both-live-expanded-light', w: 1100, h: 860, left: true, right: true, expanded: true, theme: 'light' },
      { key: '1280-live-collapsed-light', w: 1280, h: 860, left: true, right: false, expanded: false, theme: 'light' },
      { key: '1280-live-expanded-dark', w: 1280, h: 860, left: true, right: false, expanded: true, theme: 'dark' },
      { key: '1440-live-collapsed-light', w: 1440, h: 900, left: true, right: false, expanded: false, theme: 'light' },
      { key: '1440-live-expanded-dark', w: 1440, h: 900, left: true, right: false, expanded: true, theme: 'dark' },
    ];
    for (const cfg of liveConfigs) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: cfg.w, height: cfg.h, deviceScaleFactor: 2, mobile: false });
      await cdp.eval(`(async () => {
        if (${JSON.stringify(cfg.theme)} === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
        else document.documentElement.removeAttribute('data-theme');
        showSidebar(${cfg.left});
        showInspector(${cfg.right}, false);
        const t = document.getElementById('btn-toggle-exec-detail');
        const isExp = t?.getAttribute('aria-expanded') === 'true';
        if (t && isExp !== ${cfg.expanded}) t.click();
        if (${cfg.expanded}) setAgentViewMode('grid');
        await new Promise(r => setTimeout(r, 240));
        document.getElementById('exec-summary-bar')?.scrollIntoView({ block: 'start', behavior: 'auto' });
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`);
      const m = await cdp.eval(MEASURE_SUMMARY_EXPR);
      metrics[cfg.key] = m;
      assert.equal(m.alertsVisible, true, `${cfg.key}: simultaneous failure alert must stay visible`);
      assert.equal(m.controlsOverlapMain, false, `${cfg.key}: controls must not overlap summary text`);
      assert.equal(m.anyButtonClipped, false, `${cfg.key}: no button may be clipped`);
      assert.equal(m.stopText, '停止', `${cfg.key}: stop button must stay concise`);
      if (cfg.expanded) {
        assert.equal(m.mode, 'expanded');
        assert.equal(m.controlsWrappedBelowMain, false, `${cfg.key}: expanded summary row must stay single-line`);
        assert.ok(m.rowHeight <= 36, `${cfg.key}: expanded summary row should be compact (<=36px, got ${m.rowHeight}px)`);
        assert.ok(m.barHeight <= 90, `${cfg.key}: expanded summary bar with alert must be compact (<=90px, got ${m.barHeight}px)`);
        assert.equal(m.headlineText.includes('正在执行'), false, `${cfg.key}: expanded summary must not repeat pipeline-head running phrase`);
        assert.equal(m.headlineText.includes('等待并发空位'), false, `${cfg.key}: expanded summary must not repeat queued-slot phrase`);
      } else {
        assert.equal(m.mode, 'collapsed');
        assert.match(m.headlineText, /2 项运行中/);
        assert.match(m.headlineText, /1 项异常/);
        assert.equal(m.headlineTruncated, false, `${cfg.key}: collapsed headline must not silently truncate`);
      }
      if (screenshotDir) {
        await cdp.screenshot(path.join(screenshotDir, `${cfg.key}.png`));
      }
    }

    // 2. Repeated updates: zero jitter, alert pill DOM reused, focus preserved, keyboard toggle works, U1 filter/selection/logs unaffected
    const stabilityCheck = await cdp.eval(`(async () => {
      const inspectBtn = document.querySelector('#exec-inline-alerts [data-alert-action="inspect"]');
      const pillBefore = document.querySelector('#exec-inline-alerts .exec-alert-pill');
      const bar = document.getElementById('exec-summary-bar');
      inspectBtn?.focus();
      const focusedBefore = document.activeElement === inspectBtn;
      const baseHeight = bar.getBoundingClientRect().height;
      let maxHeightJitter = 0;

      const d = currentDraft();
      const tasks = getDisplayedRunTasks(d);
      const rid = getDisplayedRunId(d);
      for (let i = 1; i <= 25; i++) {
        ingestEvent({
          eventId: 'u2-jitter-' + i + '-' + Date.now(),
          seq: eventCursor + 1,
          runId: rid,
          taskId: ${JSON.stringify(liveIds.api_stream_01)},
          type: 'message.delta',
          payload: { text: '[u2-stability #' + i + '] 增量输出校验\\n' },
          timestamp: new Date().toISOString(),
        });
        renderExecSummaryAndAlerts(d, tasks, rid);
        const h = bar.getBoundingClientRect().height;
        maxHeightJitter = Math.max(maxHeightJitter, Math.abs(h - baseHeight));
      }

      const pillAfter = document.querySelector('#exec-inline-alerts .exec-alert-pill');
      const focusPreserved = document.activeElement === inspectBtn;
      const pillReused = pillBefore === pillAfter && Boolean(pillBefore);

      // Keyboard toggle on #btn-toggle-exec-detail (Enter/Space via click semantics + focus)
      const toggleBtn = document.getElementById('btn-toggle-exec-detail');
      toggleBtn.focus();
      const toggleFocused = document.activeElement === toggleBtn;
      const expandedBefore = toggleBtn.getAttribute('aria-expanded');
      toggleBtn.click();
      await new Promise(r => requestAnimationFrame(r));
      const expandedAfterCollapse = toggleBtn.getAttribute('aria-expanded');
      const modeAfterCollapse = bar.dataset.mode;
      toggleBtn.click();
      await new Promise(r => requestAnimationFrame(r));
      const expandedAfterReopen = toggleBtn.getAttribute('aria-expanded');
      const modeAfterReopen = bar.dataset.mode;

      // Verify U1 filter, task selection, and logs unaffected
      const failFilterBtn = document.querySelector('#agent-filters [data-filter-id="failed"]');
      failFilterBtn?.click();
      await new Promise(r => requestAnimationFrame(r));
      const failedCardCount = document.querySelectorAll('#plan .task-card').length;
      document.querySelector('#agent-filters [data-filter-id="all"]')?.click();
      await new Promise(r => requestAnimationFrame(r));
      selectAgentTask(${JSON.stringify(liveIds.api_stream_01)}, true, true);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const detailLogHasStream = (document.getElementById('agent-detail')?.textContent || '').includes('[u2-stability #25]');

      return {
        focusedBefore,
        focusPreserved,
        pillReused,
        maxHeightJitter: Number(maxHeightJitter.toFixed(2)),
        toggleFocused,
        expandedBefore,
        expandedAfterCollapse,
        modeAfterCollapse,
        expandedAfterReopen,
        modeAfterReopen,
        failedCardCount,
        detailLogHasStream,
      };
    })()`);
    assert.equal(stabilityCheck.focusedBefore, true);
    assert.equal(stabilityCheck.focusPreserved, true, 'Alert button focus must survive repeated summary updates');
    assert.equal(stabilityCheck.pillReused, true, 'Alert pill DOM node must be reused in-place');
    assert.ok(stabilityCheck.maxHeightJitter <= 1, `Repeated updates must not jitter summary bar height (got ${stabilityCheck.maxHeightJitter}px)`);
    assert.equal(stabilityCheck.toggleFocused, true);
    assert.equal(stabilityCheck.expandedBefore, 'true');
    assert.equal(stabilityCheck.expandedAfterCollapse, 'false');
    assert.equal(stabilityCheck.modeAfterCollapse, 'collapsed');
    assert.equal(stabilityCheck.expandedAfterReopen, 'true');
    assert.equal(stabilityCheck.modeAfterReopen, 'expanded');
    assert.equal(stabilityCheck.failedCardCount, 1, 'U1 filter must continue working normally');
    assert.equal(stabilityCheck.detailLogHasStream, true, 'U1 task selection and live logs must continue working normally');

    // Cancel convLive tasks cleanly (cancel qa_slot first so it won't claim a freed slot)
    await cdp.eval(`(async () => {
      await window.desktop.cancel(${JSON.stringify(liveIds.qa_slot_03)}).catch(() => {});
      await window.desktop.cancel(${JSON.stringify(liveIds.api_stream_01)}).catch(() => {});
      await window.desktop.cancel(${JSON.stringify(liveIds.ui_grid_02)}).catch(() => {});
      for (let i = 0; i < 80; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runLiveId)});
        const activeCnt = (r.tasks || []).filter(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state)).length;
        if (activeCnt === 0) break;
        await new Promise(r => setTimeout(r, 100));
      }
    })()`);

    // 3. Normal short running: must stay single-line at 1280/1440 AND compact at 1100
    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convShortRun}"] .thread-item').click();
      await new Promise(r => setTimeout(r, 280));
      await window.desktop.dispatch(${JSON.stringify(shortTaskId)}, 'k-u2-short');
      for (let i = 0; i < 80; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runShortId)});
        if (r.tasks.find(t => t.taskId === ${JSON.stringify(shortTaskId)})?.state === 'RUNNING') break;
        await new Promise(r => setTimeout(r, 100));
      }
      await refreshActiveRun();
    })()`);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`(async () => {
      document.documentElement.removeAttribute('data-theme');
      showSidebar(true);
      showInspector(false, false);
      const t = document.getElementById('btn-toggle-exec-detail');
      if (t && t.getAttribute('aria-expanded') === 'true') t.click();
      await new Promise(r => setTimeout(r, 220));
    })()`);
    const shortMetric = await cdp.eval(MEASURE_SUMMARY_EXPR);
    metrics['1280-normal-running-collapsed-light'] = shortMetric;
    assert.ok(shortMetric.barHeight <= 44, `Normal running summary should be single-line (<=44px, got ${shortMetric.barHeight}px)`);
    assert.equal(shortMetric.controlsWrappedBelowMain, false);
    assert.equal(shortMetric.controlsOverlapMain, false);
    await cdp.eval(`(async () => {
      await window.desktop.cancel(${JSON.stringify(shortTaskId)}).catch(() => {});
      for (let i = 0; i < 60; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runShortId)});
        if (!r.tasks.some(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state))) break;
        await new Promise(r => setTimeout(r, 100));
      }
    })()`);

    // 4. Long task name running: full name readable, concise stop button, zero occlusion
    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convLong}"] .thread-item').click();
      await new Promise(r => setTimeout(r, 280));
      await window.desktop.dispatch(${JSON.stringify(longTaskId)}, 'k-u2-long');
      for (let i = 0; i < 80; i++) {
        const r = await window.desktop.getRun(${JSON.stringify(runLongId)});
        if (r.tasks.find(t => t.taskId === ${JSON.stringify(longTaskId)})?.state === 'RUNNING') break;
        await new Promise(r => setTimeout(r, 100));
      }
      await refreshActiveRun();
    })()`);
    for (const cfg of [
      { key: '1100-both-longname-collapsed-dark', w: 1100, h: 860, left: true, right: true, theme: 'dark' },
      { key: '1280-longname-collapsed-light', w: 1280, h: 860, left: true, right: false, theme: 'light' },
    ]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: cfg.w, height: cfg.h, deviceScaleFactor: 2, mobile: false });
      await cdp.eval(`(async () => {
        if (${JSON.stringify(cfg.theme)} === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
        else document.documentElement.removeAttribute('data-theme');
        showSidebar(${cfg.left});
        showInspector(${cfg.right}, false);
        const t = document.getElementById('btn-toggle-exec-detail');
        if (t && t.getAttribute('aria-expanded') === 'true') t.click();
        await new Promise(r => setTimeout(r, 240));
      })()`);
      const lm = await cdp.eval(MEASURE_SUMMARY_EXPR);
      metrics[cfg.key] = lm;
      assert.match(lm.headlineText, /跨端状态同步与权限审计架构工程师/);
      assert.match(lm.headlineText, /实现企业级多租户权限校验与审计日志归档流水线并补充回归验证/, 'Full long task name must remain readable');
      assert.equal(lm.headlineTruncated, false, `${cfg.key}: long task name must wrap cleanly without ellipsis clipping`);
      assert.equal(lm.stopText, '停止', `${cfg.key}: stop button must stay concise even for long role names`);
      assert.equal(lm.controlsOverlapMain, false);
      assert.equal(lm.anyButtonClipped, false);
      if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, `${cfg.key}.png`));
    }
    await cdp.eval(`window.desktop.cancel(${JSON.stringify(longTaskId)}).catch(() => {})`);

    // 5. Pending approval (3 tasks, no duplicate CTA)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 860, deviceScaleFactor: 2, mobile: false });
    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convApproval}"] .thread-item').click();
      await new Promise(r => setTimeout(r, 320));
      document.documentElement.removeAttribute('data-theme');
      showSidebar(true);
      showInspector(true, false);
      const t = document.getElementById('btn-toggle-exec-detail');
      if (t && t.getAttribute('aria-expanded') === 'true') t.click();
      await new Promise(r => setTimeout(r, 220));
    })()`);
    const apMetric = await cdp.eval(MEASURE_SUMMARY_EXPR);
    metrics['1100-both-approval-collapsed-light'] = apMetric;
    assert.match(apMetric.headlineText, /3 个任务/);
    assert.match(apMetric.headlineText, /审批/);
    assert.ok(apMetric.approvalRowsHeight > 0, 'Dedicated approval row must remain visible');
    assert.equal(apMetric.ctaVisible, false, 'Must NOT duplicate approval button in summary CTA slot');
    assert.ok(apMetric.barHeight <= 44, `Approval summary bar should be compact (<=44px, got ${apMetric.barHeight}px)`);

    // 6. Review failed: clear blocker + jump CTA -> clicking opens review task and compacts bar
    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convReviewFailed}"] .thread-item').click();
      await new Promise(r => setTimeout(r, 320));
      document.documentElement.setAttribute('data-theme', 'dark');
      showSidebar(true);
      showInspector(true, false);
      const t = document.getElementById('btn-toggle-exec-detail');
      if (t && t.getAttribute('aria-expanded') === 'true') t.click();
      await new Promise(r => setTimeout(r, 240));
    })()`);
    const rfMetric = await cdp.eval(MEASURE_SUMMARY_EXPR);
    metrics['1100-both-review-failed-collapsed-dark'] = rfMetric;
    assert.match(rfMetric.headlineText, /审查未通过/);
    assert.equal(rfMetric.headlineText.includes('已合并'), false);
    assert.equal(rfMetric.ctaKind, 'open_review_task');
    assert.equal(rfMetric.controlsOverlapMain, false);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, '1100-both-review-failed-collapsed-dark.png'));

    const rfClickResult = await cdp.eval(`(async () => {
      document.querySelector('#exec-cta-slot .exec-cta-btn')?.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        expanded: document.getElementById('agent-turn')?.classList.contains('expanded'),
        selectedTaskId,
        ctaVisibleAfterExpand: !document.getElementById('exec-cta-slot')?.classList.contains('hidden'),
        modeAfterExpand: document.getElementById('exec-summary-bar')?.dataset.mode,
      };
    })()`);
    assert.equal(rfClickResult.expanded, true);
    assert.equal(rfClickResult.selectedTaskId, rfReviewTaskId);
    assert.equal(rfClickResult.ctaVisibleAfterExpand, false, 'Redundant jump CTA should hide once detail is expanded');
    assert.equal(rfClickResult.modeAfterExpand, 'expanded');

    // 7. Merged + pending human acceptance: accurately shows 已合并 + 待人工验收, preserves acceptance panel, omits duplicate CTA, never auto-acts
    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convMergedPending}"] .thread-item').click();
      await new Promise(r => setTimeout(r, 320));
      document.documentElement.removeAttribute('data-theme');
      showSidebar(true);
      showInspector(true, false);
      const t = document.getElementById('btn-toggle-exec-detail');
      if (t && t.getAttribute('aria-expanded') === 'true') t.click();
      await new Promise(r => setTimeout(r, 240));
    })()`);
    const mpMetric = await cdp.eval(MEASURE_SUMMARY_EXPR);
    metrics['1100-both-merged-pending-collapsed-light'] = mpMetric;
    assert.match(mpMetric.headlineText, /已合并/);
    assert.match(mpMetric.headlineText, /待人工验收/);
    assert.ok(mpMetric.deliveryPanelHeight > 0, 'Delivery acceptance panel must remain visible');
    assert.equal(mpMetric.ctaVisible, false, 'Must omit redundant acceptance jump button when primary accept action is directly visible below');
    assert.ok(mpMetric.barHeight <= 44, `Merged pending summary bar should stay single-line compact (<=44px, got ${mpMetric.barHeight}px)`);
    if (screenshotDir) await cdp.screenshot(path.join(screenshotDir, '1100-both-merged-pending-collapsed-light.png'));

    // 8. Merged + accepted (completed)
    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convMergedDone}"] .thread-item').click();
      await new Promise(r => setTimeout(r, 320));
      const t = document.getElementById('btn-toggle-exec-detail');
      if (t && t.getAttribute('aria-expanded') === 'true') t.click();
      await new Promise(r => setTimeout(r, 180));
    })()`);
    const mdMetric = await cdp.eval(MEASURE_SUMMARY_EXPR);
    metrics['1100-both-merged-done-collapsed-light'] = mdMetric;
    assert.match(mdMetric.headlineText, /已完成并合并/);
    assert.equal(mdMetric.deliveryPanelHeight, 0, 'Switching away from delivery conversation must NOT leak previous delivery panel');

    // 9. Historical read-only: no stale delivery panel, no stop button, no retry button, keeps inspect & toggle
    await cdp.eval(`(async () => {
      document.querySelector('#threads .thread-entry[data-thread-id="${convHistorical}"] .thread-item').click();
      for (let i = 0; i < 60; i++) {
        if (active === ${JSON.stringify(convHistorical)} && document.getElementById('agent-turn')?.dataset.runId === ${JSON.stringify(runNewId)}) break;
        await new Promise(r => setTimeout(r, 80));
      }
      const oldDetail = await window.desktop.getRun(${JSON.stringify(runOldId)});
      inspectedRunOverride = {
        conversationId: ${JSON.stringify(convHistorical)},
        runId: ${JSON.stringify(runOldId)},
        tasks: oldDetail.tasks || [],
        status: oldDetail.status || null,
        goal: oldDetail.goal || null,
      };
      activeRunDetail = oldDetail;
      executionExpandedByConv.set(${JSON.stringify(convHistorical)}, false);
      displayPlan(currentDraft());
      document.documentElement.setAttribute('data-theme', 'dark');
      showSidebar(true);
      showInspector(true, false);
      await new Promise(r => setTimeout(r, 240));
    })()`);
    const histMetric = await cdp.eval(MEASURE_SUMMARY_EXPR);
    metrics['1100-both-historical-collapsed-dark'] = histMetric;
    assert.match(histMetric.headlineText, /历史只读/);
    assert.equal(histMetric.deliveryPanelHeight, 0, 'Historical run without delivery must not show stale delivery panel');
    assert.ok(histMetric.histBannerHeight > 0, 'Historical run banner must be visible');
    assert.equal(histMetric.stopText, '', 'Historical run must NOT show stop button');
    assert.equal(histMetric.summaryButtons.some(b => b.text === '重试'), false, 'Historical run must NOT show retry button');
    assert.equal(histMetric.summaryButtons.some(b => b.text === '排查'), true, 'Historical run must keep read-only inspect action');

    if (screenshotDir) {
      await writeFile(path.join(screenshotDir, 'metrics.json'), JSON.stringify(metrics, null, 2), 'utf8');
    }

    assert.deepEqual(cdp.exceptions, [], `Unexpected renderer exceptions: ${cdp.exceptions.join('; ')}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${cdp.consoleErrors.join('; ')}`);
  } finally {
    await stopElectronChild(child, cdp);
    await removeTempDir(runTmpDir);
  }
});
