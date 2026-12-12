import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  buildElectronTestEnv,
  spawnElectron,
  stopElectronChild,
  removeTempDir,
  resolveTestTempRoot,
  getFreePort,
  waitForPageTarget,
  CdpClient,
  waitForBootReady,
} from './electron-test-helpers.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const questionFixturePath = path.join(repoRoot, 'tests', 'fixtures', 'orchestration-question-acp-fixture.mjs');
const leadFixturePath = path.join(repoRoot, 'tests', 'fixtures', 'orchestration-lead-acp-fixture.mjs');

function initTempGitRepo(baseDir) {
  const dir = path.join(baseDir, 'repo');
  mkdirSync(dir, { recursive: true });
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  writeFileSync(path.join(dir, 'README.md'), '# Orchestration Auto-Supervise E2E\n', 'utf8');
  git(['add', '-A']);
  git(['commit', '-m', 'init']);
  return dir;
}

async function waitForEval(cdp, expression, { timeoutMs = 30000, intervalMs = 80, label = 'eval condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await cdp.eval(expression);
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('Real Electron default-sandbox E2E: /orchestration auto-dispatch -> question -> reply -> event-driven Lead wake -> independent read-only review (zero manual dispatch) + manual step mode non-wake', { timeout: 120000 }, async () => {
  const runTmpDir = mkdtempSync(path.join(resolveTestTempRoot(), 'orca-auto-sup-e2e-'));
  const userDataDir = path.join(runTmpDir, 'user-data');
  const projectRoot = initTempGitRepo(runTmpDir);
  const worktreeDir = path.join(runTmpDir, 'worktrees');
  const workerTracePath = path.join(runTmpDir, 'worker-a-trace.json');
  const leadTracePath = path.join(runTmpDir, 'lead-trace.jsonl');
  const evidenceDir = process.env.ORCA_AUTO_EVIDENCE_DIR
    ? path.resolve(process.env.ORCA_AUTO_EVIDENCE_DIR)
    : path.join(runTmpDir, 'screenshots');

  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });

  await writeFile(path.join(userDataDir, 'app-settings.json'), JSON.stringify({
    theme: 'light',
    worktreeRootMode: 'custom',
    customWorktreeDir: worktreeDir,
    autoDispatchReady: false,
    desktopNotifications: false,
    acpPolicyComplianceMode: false,
  }, null, 2));

  // Local offline ACP Lead supervisor (zero paid services / zero network)
  await writeFile(path.join(userDataDir, 'supervisor.json'), JSON.stringify({
    provider: 'acp',
    model: 'orch-lead',
  }, null, 2), { mode: 0o600 });

  await writeFile(path.join(userDataDir, 'providers.json'), JSON.stringify({
    customInstances: [
      {
        id: 'orch-lead',
        name: '本地主导监督者',
        vendor: 'LocalACP',
        command: process.execPath,
        args: [
          leadFixturePath,
          '--vendor=orch-lead',
          `--trace-file=${leadTracePath}`,
          '--worker-a=orch-worker-a',
          '--worker-b=orch-worker-b',
          '--reviewer=orch-reviewer',
          '--write-mode=workspace-write',
        ],
        defaultMode: 'read-only',
        enabled: true,
      },
      {
        id: 'orch-worker-a',
        name: '本地配置工程师',
        vendor: 'LocalACP',
        command: process.execPath,
        args: [
          questionFixturePath,
          '--vendor=orch-worker-a',
          '--ask-question=请确认配置导出格式使用 YAML 还是 JSON？',
          '--ask-context=用于确定序列化模板与字段注释',
          '--write-file=src/export-config.js',
          `--trace-file=${workerTracePath}`,
        ],
        defaultMode: 'workspace-write',
        enabled: true,
      },
      {
        id: 'orch-worker-b',
        name: '本地并行工程师',
        vendor: 'LocalACP',
        command: process.execPath,
        args: [
          questionFixturePath,
          '--vendor=orch-worker-b',
          '--write-file=src/parallel-sibling.js',
        ],
        defaultMode: 'workspace-write',
        enabled: true,
      },
      {
        id: 'orch-reviewer',
        name: '本地独立审查者',
        vendor: 'LocalACP',
        command: process.execPath,
        args: [
          questionFixturePath,
          '--vendor=orch-reviewer',
          '--review-mode=pass',
        ],
        defaultMode: 'read-only',
        enabled: true,
      },
    ],
  }, null, 2), { mode: 0o600 });

  const port = await getFreePort();
  const env = buildElectronTestEnv({ userDataDir, projectRoot });
  const child = spawnElectron(port, env, repoRoot);
  let cdp = null;

  try {
    const page = await waitForPageTarget(port, 45000);
    cdp = new CdpClient(page.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    const bootOk = await waitForBootReady(
      cdp,
      `Boolean(window.desktop && typeof window.desktop.allocate === 'function' && typeof window.desktop.answerTaskQuestion === 'function')`,
      { timeoutMs: 25000 },
    );
    assert.equal(bootOk, true, 'Electron renderer must boot cleanly');

    // Verify default Electron security sandbox
    const meta = await cdp.eval(`window.desktop.runtimeMeta()`);
    assert.equal(meta.sandbox, true);
    assert.equal(meta.contextIsolation, true);
    assert.equal(meta.nodeIntegration, false);
    const sandboxGlobals = await cdp.eval(`({ hasRequire: typeof window.require !== 'undefined', hasProcess: typeof window.process !== 'undefined' })`);
    assert.equal(sandboxGlobals.hasRequire, false);
    assert.equal(sandboxGlobals.hasProcess, false);

    // === FLOW 1: Native /orchestration with explicit auto-supervision (executionMode: 'auto') ===
    // ZERO manual dispatchParallel / startAutoWorkflow calls!
    const convAuto = randomUUID();
    const reqAuto = randomUUID();
    const allocRes = await cdp.eval(`window.desktop.allocate(
      '/orchestration 分别为导出模块和并行工具模块实现功能，并由独立只读审查者检查验收',
      ['orch-worker-a', 'orch-worker-b', 'orch-reviewer'],
      ${JSON.stringify(reqAuto)},
      ${JSON.stringify(convAuto)},
      [],
      'auto',
      { orchestrationMode: true, projectRoot: ${JSON.stringify(projectRoot)} }
    )`);
    assert.equal(allocRes.mode, 'orchestrate');
    assert.equal(allocRes.orchestrationMode, true);
    assert.ok(allocRes.runId);
    const autoRunId = allocRes.runId;
    const autoConvId = allocRes.conversationId || convAuto;
    const taskAId = allocRes.tasks.find(t => t.planKey === 'export_mod').taskId;
    const taskBId = allocRes.tasks.find(t => t.planKey === 'sibling_mod').taskId;
    const taskRevId = allocRes.tasks.find(t => t.planKey === 'review_all').taskId;

    // Select the auto-supervised conversation in the UI
    await waitForEval(
      cdp,
      `Boolean(document.querySelector('#threads .thread-entry[data-thread-id="${autoConvId}"] .thread-item'))`,
      { label: 'auto conversation entry visible in sidebar' },
    );
    await cdp.eval(`document.querySelector('#threads .thread-entry[data-thread-id="${autoConvId}"] .thread-item')?.click()`);

    // Wait for Lead Turn 1 to auto-dispatch both parallel workers, sibling to succeed, worker A to ask question, and Lead to pause cleanly!
    const pausedSnapshot = await waitForEval(cdp, `(async () => {
      const r = await window.desktop.getRun(${JSON.stringify(autoRunId)});
      const tA = r.tasks.find(t => t.taskId === ${JSON.stringify(taskAId)});
      const tB = r.tasks.find(t => t.taskId === ${JSON.stringify(taskBId)});
      const tR = r.tasks.find(t => t.taskId === ${JSON.stringify(taskRevId)});
      const q = (r.questions || []).find(x => x.status === 'pending');
      const card = document.querySelector('#exec-question-rows .exec-question-card');
      if (tA?.state === 'WAITING_USER_INPUT' && tB?.state === 'SUCCEEDED' && tR?.state === 'BLOCKED' && q && card && !r.workflowRunning) {
        return {
          aAttemptId: tA.attemptId,
          aSessionRef: tA.sessionRef,
          questionId: q.id,
          cardPrompt: card.querySelector('.exec-question-prompt')?.textContent?.trim() || '',
          hasPauseMsg: (r.messages || []).some(m => m.metadata?.kind === 'orchestration_supervision' && m.metadata?.phase === 'waiting_user_input'),
        };
      }
      return null;
    })()`, { timeoutMs: 30000, label: 'auto-dispatched worker A paused for user question with visible UI card' });

    assert.match(pausedSnapshot.cardPrompt, /YAML 还是 JSON/);
    assert.equal(pausedSnapshot.hasPauseMsg, true, 'Concise Chinese pause notice must appear');
    assert.ok(pausedSnapshot.aSessionRef);

    // Screenshot: Light & Dark while waiting for answer
    await cdp.eval(`document.documentElement.removeAttribute('data-theme')`);
    await new Promise(r => setTimeout(r, 150));
    await cdp.screenshot(path.join(evidenceDir, 'auto-light-waiting-question.png'));
    await cdp.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
    await new Promise(r => setTimeout(r, 150));
    await cdp.screenshot(path.join(evidenceDir, 'auto-dark-waiting-question.png'));
    await cdp.eval(`document.documentElement.removeAttribute('data-theme')`);

    // Verify Lead trace has exactly 1 plan + 1 supervise turn (zero spinning during wait)
    const leadTracesBefore = readFileSync(leadTracePath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(leadTracesBefore.filter(x => x.promptKind === 'supervise').length, 1, 'Lead must NOT spin while waiting for user answer');

    // Submit answer in the UI task question card -> NO manual execution calls after this!
    await cdp.eval(`(() => {
      const card = document.querySelector('#exec-question-rows .exec-question-card');
      const inp = card.querySelector('.task-question-input');
      const btn = card.querySelector('.task-question-submit');
      inp.value = '使用 YAML 并保留字段注释';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      btn.click();
    })()`);

    // Wait for SAME attempt/session to resume -> unblock review_all -> automatic event-driven Lead wake -> review_all runs & passes -> COMPLETED!
    const completedSnapshot = await waitForEval(cdp, `(async () => {
      const r = await window.desktop.getRun(${JSON.stringify(autoRunId)});
      if (r.status !== 'COMPLETED' || r.workflowRunning) return null;
      const tA = r.tasks.find(t => t.taskId === ${JSON.stringify(taskAId)});
      const tR = r.tasks.find(t => t.taskId === ${JSON.stringify(taskRevId)});
      const pill = document.querySelector('#run-status-pill')?.textContent?.trim() || '';
      const summary = document.querySelector('#plan-summary')?.textContent?.trim() || '';
      const assistantMsgs = (r.messages || []).filter(m => m.role === 'assistant');
      const supTurnMsgs = assistantMsgs.filter(m => m.metadata?.kind === 'supervisor_turn');
      const sysSupMsgs = assistantMsgs.filter(m => m.metadata?.kind === 'orchestration_supervision');
      const visibleAssistantMsgs = assistantMsgs.filter(m => !['task_result', 'plan_created'].includes(m.metadata?.kind));
      const rawEvents = Array.isArray(r.events) ? r.events : (r.events?.events || []);
      const hasResumeEvent = rawEvents.some(e => e.type === 'orchestration.supervision_resumed' && e.payload?.phase === 'resumed_review');
      return {
        status: r.status,
        aState: tA?.state,
        aAttemptId: tA?.attemptId,
        aAttemptNo: tA?.attemptNo,
        aSessionRef: tA?.sessionRef,
        aResult: tA?.result,
        aAcceptance: tA?.acceptanceState,
        rState: tR?.state,
        rMode: tR?.mode,
        rAcceptance: tR?.acceptanceState,
        rResult: tR?.result,
        approvalsCount: (r.approvals || []).length,
        visibleAssistantMsgCount: visibleAssistantMsgs.length,
        supTurnMsgCount: supTurnMsgs.length,
        sysSupMsgCount: sysSupMsgs.length,
        hasResumeEvent,
        hasRawReviewKeyInSysMsgs: sysSupMsgs.some(m => String(m.content || '').includes('review_all')),
        hasCompletedMsg: sysSupMsgs.some(m => m.metadata?.phase === 'completed'),
        pill,
        summary,
      };
    })()`, { timeoutMs: 35000, label: 'event-driven Lead wake -> independent read-only review -> COMPLETED' });

    assert.equal(completedSnapshot.status, 'COMPLETED');
    assert.equal(completedSnapshot.aState, 'SUCCEEDED');
    assert.equal(completedSnapshot.aAttemptId, pausedSnapshot.aAttemptId, 'Worker A must reuse original attemptId');
    assert.equal(completedSnapshot.aAttemptNo, 1);
    assert.equal(completedSnapshot.aSessionRef, pausedSnapshot.aSessionRef, 'Worker A must reuse original ACP session');
    assert.match(completedSnapshot.aResult, /使用 YAML 并保留字段注释/);
    assert.equal(completedSnapshot.aAcceptance, 'passed');
    assert.equal(completedSnapshot.rState, 'SUCCEEDED');
    assert.equal(completedSnapshot.rMode, 'read-only');
    assert.equal(completedSnapshot.rAcceptance, 'passed');
    assert.match(completedSnapshot.rResult, /REVIEW_PASSED/);
    assert.equal(completedSnapshot.approvalsCount, 0, 'Must NOT auto-approve or auto-merge');
    assert.equal(completedSnapshot.hasResumeEvent, true, 'Event-driven resume-review event must be recorded');
    assert.equal(completedSnapshot.hasCompletedMsg, true, 'Concise Chinese final conclusion notice must be recorded');
    assert.equal(completedSnapshot.hasRawReviewKeyInSysMsgs, false, 'System notices must NOT leak raw planKey review_all');
    assert.equal(completedSnapshot.supTurnMsgCount, 2, 'Real model replies must NOT be hidden');
    assert.ok(completedSnapshot.sysSupMsgCount <= 2, `Expected <= 2 concise system supervision notices (got ${completedSnapshot.sysSupMsgCount})`);
    assert.ok(completedSnapshot.visibleAssistantMsgCount <= 4, `Expected <= 4 visible assistant chat messages (got ${completedSnapshot.visibleAssistantMsgCount})`);

    // Verify traces on disk: worker A ran 2 turns on same session; Lead ran 1 plan + 2 supervise turns total (no spin!)
    const workerTrace = JSON.parse(readFileSync(workerTracePath, 'utf8'));
    assert.equal(workerTrace.turns.length, 2);
    assert.equal(workerTrace.turns[0].sessionId, pausedSnapshot.aSessionRef);
    assert.equal(workerTrace.turns[1].sessionId, pausedSnapshot.aSessionRef);

    const leadTracesAfter = readFileSync(leadTracePath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const supTurnsAfterAuto = leadTracesAfter.filter(x => x.promptKind === 'supervise').length;
    assert.equal(supTurnsAfterAuto, 2, 'Lead should execute exactly 2 supervise turns (initial dispatch + post-answer review)');

    // Screenshot: Light & Dark completed state
    await cdp.eval(`document.documentElement.removeAttribute('data-theme')`);
    await new Promise(r => setTimeout(r, 150));
    await cdp.screenshot(path.join(evidenceDir, 'auto-light-completed.png'));
    await cdp.eval(`document.documentElement.setAttribute('data-theme', 'dark')`);
    await new Promise(r => setTimeout(r, 150));
    await cdp.screenshot(path.join(evidenceDir, 'auto-dark-completed.png'));
    await cdp.eval(`document.documentElement.removeAttribute('data-theme')`);

    // === FLOW 2: Manual / step mode /orchestration MUST NOT wake Lead after answering ===
    const convManual = randomUUID();
    const reqManual = randomUUID();
    const manualAlloc = await cdp.eval(`window.desktop.allocate(
      '/orchestration 手动分步模式验证不自动唤醒',
      ['orch-worker-a', 'orch-worker-b', 'orch-reviewer'],
      ${JSON.stringify(reqManual)},
      ${JSON.stringify(convManual)},
      [],
      'step',
      { orchestrationMode: true, projectRoot: ${JSON.stringify(projectRoot)} }
    )`);
    assert.equal(manualAlloc.mode, 'orchestrate');
    const manualRunId = manualAlloc.runId;
    const manualConvId = manualAlloc.conversationId || convManual;
    const mTaskAId = manualAlloc.tasks.find(t => t.planKey === 'export_mod').taskId;
    const mTaskRevId = manualAlloc.tasks.find(t => t.planKey === 'review_all').taskId;

    // Manually dispatch ready tasks once (step mode)
    await cdp.eval(`window.desktop.dispatchParallel(${JSON.stringify(manualRunId)})`);
    const mPendingQ = await waitForEval(cdp, `(async () => {
      const r = await window.desktop.getRun(${JSON.stringify(manualRunId)});
      const q = (r.questions || []).find(x => x.status === 'pending');
      return q ? q.id : null;
    })()`, { label: 'manual mode question pending' });

    // Answer question -> worker A finishes -> review_all unblocks to READY and MUST STAY READY (Lead NOT woken!)
    await cdp.eval(`window.desktop.answerTaskQuestion({
      questionId: ${JSON.stringify(mPendingQ)},
      answer: '手动模式答复',
      conversationId: ${JSON.stringify(manualConvId)},
    })`);

    const manualAfter = await waitForEval(cdp, `(async () => {
      const r = await window.desktop.getRun(${JSON.stringify(manualRunId)});
      const tA = r.tasks.find(t => t.taskId === ${JSON.stringify(mTaskAId)});
      const tR = r.tasks.find(t => t.taskId === ${JSON.stringify(mTaskRevId)});
      if (tA?.state === 'SUCCEEDED' && tR?.state === 'READY') {
        return { aState: tA.state, rState: tR.state, runStatus: r.status };
      }
      return null;
    })()`, { label: 'manual mode worker A succeeded and review_all unblocked' });
    await new Promise(r => setTimeout(r, 350));

    const manualVerify = await cdp.eval(`window.desktop.getRun(${JSON.stringify(manualRunId)})`);
    assert.equal(manualVerify.tasks.find(t => t.taskId === mTaskRevId).state, 'READY', 'Manual mode review_all must stay READY without auto-dispatch');
    assert.equal(manualVerify.status, 'ACTIVE');
    const leadTracesBeforeManualRev = readFileSync(leadTracePath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(
      leadTracesBeforeManualRev.filter(x => x.promptKind === 'supervise').length,
      supTurnsAfterAuto,
      'Manual mode must NOT trigger any Lead supervise turn',
    );
    assert.equal(manualAfter.aState, 'SUCCEEDED');

    // Extend manual scenario: manually dispatch READY review -> wait for review SUCCEEDED (acceptanceState=pending, run stays ACTIVE) -> apply review -> COMPLETED!
    await cdp.eval(`window.desktop.dispatch(${JSON.stringify(mTaskRevId)})`);
    const manualReviewDone = await waitForEval(cdp, `(async () => {
      const r = await window.desktop.getRun(${JSON.stringify(manualRunId)});
      const tR = r.tasks.find(t => t.taskId === ${JSON.stringify(mTaskRevId)});
      if (tR?.state === 'SUCCEEDED') {
        return { rState: tR.state, rAcceptance: tR.acceptanceState, runStatus: r.status, approvals: (r.approvals || []).length };
      }
      return null;
    })()`, { timeoutMs: 25000, label: 'manual review process SUCCEEDED with acceptanceState=pending' });

    assert.equal(manualReviewDone.rState, 'SUCCEEDED');
    assert.equal(manualReviewDone.rAcceptance, 'pending', 'Manual review exit must stay pending until explicitly applied');
    assert.equal(manualReviewDone.runStatus, 'ACTIVE', 'Manual run must NOT prematurely mark COMPLETED before review acceptance');
    assert.equal(manualReviewDone.approvals, 0);

    // Manually click/invoke apply review (`tasks:evaluate_review`) -> settles COMPLETED with zero auto-dispatch/approve/merge or Lead wake!
    const manualEvalRes = await cdp.eval(`window.desktop.evaluateReview(${JSON.stringify(mTaskRevId)})`);
    assert.equal(manualEvalRes.passed, true);
    assert.equal(manualEvalRes.runCompleted, true);
    assert.equal(manualEvalRes.runStatus, 'COMPLETED');

    const manualFinal = await cdp.eval(`window.desktop.getRun(${JSON.stringify(manualRunId)})`);
    assert.equal(manualFinal.status, 'COMPLETED', 'Manual orchestration run must settle to COMPLETED after applying passed review');
    assert.equal(manualFinal.tasks.find(t => t.taskId === mTaskRevId).acceptanceState, 'passed');
    assert.equal(manualFinal.tasks.find(t => t.taskId === mTaskAId).acceptanceState, 'passed');
    assert.equal((manualFinal.approvals || []).length, 0, 'Manual apply must NOT auto-approve or auto-merge');
    const leadTracesEnd = readFileSync(leadTracePath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(
      leadTracesEnd.filter(x => x.promptKind === 'supervise').length,
      supTurnsAfterAuto,
      'Manual review dispatch + apply must NOT wake Lead supervise loop',
    );

    assert.equal(cdp.exceptions.length, 0, `Unexpected renderer exceptions: ${cdp.exceptions.join('; ')}`);
  } finally {
    await stopElectronChild(child, cdp);
    if (!process.env.ORCA_AUTO_KEEP_TMP) {
      await removeTempDir(runTmpDir);
    }
  }
});
