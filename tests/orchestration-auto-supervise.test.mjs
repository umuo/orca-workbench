import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import { TurnQueueCoordinator } from '../runtime/turn-queue.mjs';
import { OrchestrationAutoSupervisor } from '../runtime/orchestration-auto-supervisor.mjs';
import { superviseRun } from '../runtime/supervisor.mjs';
import { validateAdditionalTasks } from '../runtime/planner.mjs';
import { WORKFLOW_MODE_ORCHESTRATION } from '../runtime/orchestration-directive.mjs';
import { WORKFLOW_MODE_DUO } from '../runtime/duo-workflow.mjs';
import { classifyReviewVerdict, canRunMarkCompleted, ORCHESTRATION_REVIEW_VERDICT_INSTRUCTION } from '../runtime/review-outcome.mjs';
import { buildTaskQuestionContinuationPrompt } from '../runtime/task-question-protocol.mjs';
import { shutdownAllWorkers } from '../runtime/executor.mjs';
import { defaultAcpComplianceGuard } from '../runtime/acp-compliance.mjs';

const questionFixturePath = fileURLToPath(new URL('./fixtures/orchestration-question-acp-fixture.mjs', import.meta.url));
const leadFixturePath = fileURLToPath(new URL('./fixtures/orchestration-lead-acp-fixture.mjs', import.meta.url));
const gitDiffFixturePath = fileURLToPath(new URL('./fixtures/orchestration-git-diff-acp-fixture.mjs', import.meta.url));
const sidebarModelPath = fileURLToPath(new URL('../ui/sidebar-model.js', import.meta.url));

function loadSidebarModel() {
  const sandbox = { globalThis: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(sidebarModelPath, 'utf8'), sandbox);
  return sandbox.SuperAgentSidebar;
}

function makeTempDir(prefix) {
  const base = process.env.ORCA_TEST_TMPDIR || tmpdir();
  return mkdtempSync(path.join(base, prefix));
}

function makeWorkerAgent(id, extraArgs = [], { mode = 'read-only', name = id } = {}) {
  return {
    id,
    name,
    vendor: 'LocalACP',
    driverKind: 'custom-acp',
    kind: 'external',
    protocol: 'acp',
    command: process.execPath,
    args: [questionFixturePath, `--vendor=${id}`, ...extraArgs],
    environment: { PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: '1' },
    defaultMode: mode,
    nativeAcp: true,
    canExecute: true,
    enabled: true,
    capabilities: { sessions: true, resumeSession: true, cancel: true, steering: false, approval: true, usage: false, planMode: true, delegate: false },
  };
}

function makeAcpLeadModel(traceFile, extraArgs = []) {
  return {
    transport: 'acp',
    provider: 'acp',
    acpAgentId: 'local-lead-acp',
    agentProfile: {
      id: 'local-lead-acp',
      name: 'Local ACP Lead',
      command: process.execPath,
      args: [leadFixturePath, '--vendor=local-lead-acp', `--trace-file=${traceFile}`, ...extraArgs],
      environment: { PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: '1' },
      canExecute: true,
    },
  };
}

function makeDynamicMastraModel(onCall = null) {
  let callIndex = 0;
  return {
    specificationVersion: 'v2',
    provider: 'fixture',
    modelId: 'local-mastra-lead',
    supportedUrls: {},
    async doStream(options = {}) {
      callIndex += 1;
      const promptJson = JSON.stringify(options?.prompt ?? '');
      const hasToolResultInPrompt = promptJson.includes('tool-result') || promptJson.includes('reviewEvaluations') || promptJson.includes('"dispatched"');
      const hasReadyInPrompt = /state=READY\b/.test(promptJson);

      let step;
      if (typeof onCall === 'function') {
        step = onCall({ callIndex, promptJson, hasToolResultInPrompt, hasReadyInPrompt });
      } else if (!hasToolResultInPrompt && hasReadyInPrompt) {
        step = { tool: 'dispatch_parallel', input: {} };
      } else {
        step = { text: `Mastra 监督已完成第 ${callIndex} 步推进。` };
      }

      const parts = [];
      let finishReason = 'stop';
      if (step?.tool) {
        parts.push({
          type: 'tool-call',
          toolCallId: randomUUID(),
          toolName: step.tool,
          input: JSON.stringify(step.input ?? {}),
        });
        finishReason = 'tool-calls';
      } else {
        const text = step?.text ?? '已完成监督推进。';
        parts.push({ type: 'text-start', id: 't1' }, { type: 'text-delta', id: 't1', delta: text }, { type: 'text-end', id: 't1' });
      }
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const p of parts) controller.enqueue(p);
            controller.enqueue({ type: 'finish', finishReason, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
            controller.close();
          },
        }),
      };
    },
  };
}

async function waitForCondition(fn, { timeoutMs = 20000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('Review verdict classification & completion gate distinguish reviewer process SUCCEEDED from explicit approval', () => {
  const sidebar = loadSidebarModel();

  // Strict mode (native /orchestration): vague/empty/contradictory/negated/example-only output is NEVER passed!
  assert.equal(classifyReviewVerdict('已查看实现，整体看起来不错，建议关注命名', { strict: true }).verdict, 'ambiguous');
  assert.equal(classifyReviewVerdict('', { strict: true }).verdict, 'ambiguous');
  assert.equal(classifyReviewVerdict('REVIEW_PASSED 但是 REVIEW_FAILED', { strict: true }).verdict, 'ambiguous');
  assert.equal(classifyReviewVerdict('REVIEW_FAILED: 缺少空值校验', { strict: true }).verdict, 'changes_requested');
  assert.equal(classifyReviewVerdict('审查未通过：需要修改错误处理', { strict: true }).verdict, 'changes_requested');
  assert.equal(classifyReviewVerdict('REVIEW_PASSED: 全部验收标准已满足', { strict: true }).verdict, 'passed');
  assert.equal(classifyReviewVerdict('独立只读审查通过', { strict: true }).verdict, 'passed');
  assert.equal(classifyReviewVerdict('```json\n{"verdict":"changes_requested"}\n```', { strict: true }).verdict, 'changes_requested');
  assert.equal(classifyReviewVerdict('```json\n{"verdict":"passed"}\n```', { strict: true }).verdict, 'passed');
  // Echoing instruction prompt choices must not falsely trigger pass or fail
  assert.equal(
    classifyReviewVerdict('已核对验收标准（需输出 REVIEW_PASSED 或 REVIEW_FAILED），尚无明确结论', { strict: true }).verdict,
    'ambiguous',
  );

  // Critical negative probes from independent acceptance:
  // 1. Negated/uncertain Chinese pass phrasing -> ambiguous (NOT passed!)
  assert.equal(classifyReviewVerdict('无法确认审查通过，缺少测试证据。', { strict: true }).verdict, 'ambiguous');
  assert.equal(classifyReviewVerdict('无法确认审查通过，缺少测试证据。', { strict: true }).passed, false);
  // 2. Two contradictory lines (must NOT rely on last-line override!)
  assert.equal(classifyReviewVerdict('REVIEW_FAILED: 缺少测试\nREVIEW_PASSED', { strict: true }).verdict, 'ambiguous');
  assert.equal(classifyReviewVerdict('REVIEW_FAILED: 缺少测试\nREVIEW_PASSED', { strict: true }).passed, false);
  // 3. Structured JSON with conflicting fields (passed=true + verdict=changes_requested) -> ambiguous!
  assert.equal(
    classifyReviewVerdict('```json\n{"passed": true, "verdict": "changes_requested"}\n```', { strict: true }).verdict,
    'ambiguous',
  );
  // 4. Example-only fenced JSON verdict=passed followed by actual review failure -> NOT passed!
  const exampleThenFail = classifyReviewVerdict(
    '输出格式示例：\n```json\n{"verdict":"passed"}\n```\n实际审查结论：审查未通过，缺少边界校验。',
    { strict: true },
  );
  assert.equal(exampleThenFail.passed, false);
  assert.equal(exampleThenFail.verdict, 'changes_requested');
  // Example-only JSON with no real verdict -> ambiguous!
  assert.equal(
    classifyReviewVerdict('格式示例：\n```json\n{"verdict":"passed"}\n```\n后续再补充结论。', { strict: true }).verdict,
    'ambiguous',
  );
  // Non-example JSON verdict=passed contradicted by prose failure -> ambiguous (NOT passed)!
  assert.equal(
    classifyReviewVerdict('```json\n{"verdict":"passed"}\n```\n但实际审查未通过，缺少边界检查。', { strict: true }).verdict,
    'ambiguous',
  );
  // 5. Whitelist negative probes: questions, examples, conditionals, subjects, instructions, pending, historical contrast
  const sevenBlockedProbes = [
    '审查通过了吗？',
    '示例：REVIEW_PASSED',
    '如果审查通过，可以合并。',
    '审查通过的条件尚未满足',
    '请输出 REVIEW_PASSED',
    '测试通过，等待审查通过',
    '上次审查通过，本次未通过',
  ];
  for (const probe of sevenBlockedProbes) {
    const res = classifyReviewVerdict(probe, { strict: true });
    assert.equal(res.passed, false, `Strict whitelist must NOT pass probe: ${probe}`);
    assert.equal(res.verdict, 'ambiguous', `Strict whitelist must return ambiguous for prose probe: ${probe}`);
  }
  // Ordinary prose mentioning fail/rework words must NOT trigger auto-rework either
  assert.equal(classifyReviewVerdict('如果审查未通过，请提醒作者补充测试。', { strict: true }).verdict, 'ambiguous');
  assert.equal(classifyReviewVerdict('我们讨论了未来可能需要修改的模块，但本轮尚未完成核查。', { strict: true }).verdict, 'ambiguous');
  // Overly broad unrelated JSON keys (status / action) must NOT trigger review verdict in strict mode
  assert.equal(classifyReviewVerdict('{"status":"passed","exitCode":0}', { strict: true }).verdict, 'ambiguous');
  assert.equal(classifyReviewVerdict('```json\n{"action":"accept","status":"approved"}\n```', { strict: true }).verdict, 'ambiguous');
  assert.equal(classifyReviewVerdict('{"status":"failed"}', { strict: true }).verdict, 'ambiguous');
  // Explicit whitelisted positive formats & "无需修改" protection
  assert.equal(classifyReviewVerdict('代码实现完整，无需修改。\nREVIEW_PASSED: 已核对全部改动与测试，无需修改。', { strict: true }).verdict, 'passed');
  assert.equal(classifyReviewVerdict('**REVIEW_PASSED**: 核验通过', { strict: true }).verdict, 'passed');
  assert.equal(classifyReviewVerdict('审查结论：独立只读审查通过。', { strict: true }).verdict, 'passed');
  assert.equal(classifyReviewVerdict('{"verdict":"passed","summary":"ok"}', { strict: true }).verdict, 'passed');
  assert.equal(classifyReviewVerdict('{"passed":false,"summary":"missing guard"}', { strict: true }).verdict, 'changes_requested');
  assert.equal(classifyReviewVerdict('实现清晰，不需要修改。', { strict: true }).verdict, 'ambiguous');
  // Legacy non-orchestration compatibility (strict: false) preserved, and "无需修改" still not treated as fail:
  assert.equal(classifyReviewVerdict('实现清晰，无需修改。', { strict: false }).verdict, 'passed');
  assert.equal(classifyReviewVerdict('已检查代码与输出，无明显异常。', { strict: false }).verdict, 'passed');
  assert.equal(classifyReviewVerdict('REVIEW_FAILED: 存在回归问题', { strict: false }).verdict, 'changes_requested');

  // Review output format protocol helper for question continuation
  const reviewContPrompt = buildTaskQuestionContinuationPrompt({
    question: '是否允许兼容旧字段？',
    answer: '需要兼容',
    mode: 'read-only',
    isOrchestrationReview: true,
  });
  assert.ok(reviewContPrompt.includes(ORCHESTRATION_REVIEW_VERDICT_INSTRUCTION), 'Review question continuation must include verdict format protocol');
  const normalContPrompt = buildTaskQuestionContinuationPrompt({
    question: '导出格式？',
    answer: 'YAML',
    mode: 'workspace-write',
    isOrchestrationReview: false,
  });
  assert.equal(normalContPrompt.includes(ORCHESTRATION_REVIEW_VERDICT_INSTRUCTION), false, 'Non-review continuation must not inject review format protocol');

  // Completion gate: reviewer process exit SUCCEEDED with acceptanceState !== 'passed' MUST NOT mark COMPLETED!
  assert.equal(canRunMarkCompleted({
    status: 'ACTIVE',
    workflowMode: WORKFLOW_MODE_ORCHESTRATION,
    approvals: [],
    questions: [],
    tasks: [
      { taskId: 't1', planKey: 'impl', kind: 'execute', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'pending', dependsOn: [] },
      { taskId: 't2', planKey: 'rev', kind: 'review', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'pending', dependsOn: ['impl'] },
    ],
  }), false);

  assert.equal(canRunMarkCompleted({
    status: 'ACTIVE',
    workflowMode: WORKFLOW_MODE_ORCHESTRATION,
    approvals: [],
    questions: [],
    tasks: [
      { taskId: 't1', planKey: 'impl', kind: 'execute', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'failed', dependsOn: [] },
      { taskId: 't2', planKey: 'rev', kind: 'review', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'failed', dependsOn: ['impl'] },
    ],
  }), false);

  // Critical DAG probes from independent acceptance (all 3 must be blocked in both runtime AND UI!):
  // Probe A: Only workspace-write task with NO review at all -> MUST NOT complete!
  const writeOnlyTasks = [
    { taskId: 'w1', planKey: 'impl', kind: 'execute', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'pending', dependsOn: [] },
  ];
  assert.equal(canRunMarkCompleted({
    status: 'ACTIVE',
    workflowMode: WORKFLOW_MODE_ORCHESTRATION,
    approvals: [],
    questions: [],
    tasks: writeOnlyTasks,
  }), false);
  assert.equal(
    sidebar.getOrchestrationCompletionBlocker(writeOnlyTasks, { workflowMode: WORKFLOW_MODE_ORCHESTRATION, runStatus: 'ACTIVE' })?.kind,
    'uncovered_write',
  );
  const uiWriteOnlyProgress = sidebar.deriveLiveRunProgress(
    { workflowMode: WORKFLOW_MODE_ORCHESTRATION, runStatus: 'ACTIVE', plan: writeOnlyTasks },
    { workflowMode: WORKFLOW_MODE_ORCHESTRATION, status: 'ACTIVE', tasks: writeOnlyTasks },
  );
  assert.notEqual(uiWriteOnlyProgress.ownerKey, 'done', 'UI must NOT display done for unreviewed write task');

  // Probe B: write -> failed review -> ordinary read-only report -> ordinary successor MUST NOT erase failed review!
  const failedWithReportTasks = [
    { taskId: 'w1', planKey: 'impl', kind: 'execute', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'failed', dependsOn: [] },
    { taskId: 'r1', planKey: 'rev', kind: 'review', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'failed', dependsOn: ['impl'] },
    { taskId: 'rep1', planKey: 'report', kind: 'execute', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'pending', dependsOn: ['rev'] },
  ];
  assert.equal(canRunMarkCompleted({
    status: 'ACTIVE',
    workflowMode: WORKFLOW_MODE_ORCHESTRATION,
    approvals: [],
    questions: [],
    tasks: failedWithReportTasks,
  }), false);
  assert.equal(
    sidebar.getOrchestrationCompletionBlocker(failedWithReportTasks, { workflowMode: WORKFLOW_MODE_ORCHESTRATION, runStatus: 'ACTIVE' })?.kind,
    'review_failed',
  );
  const uiFailedReportState = sidebar.deriveThreadState({
    workflowMode: WORKFLOW_MODE_ORCHESTRATION,
    runStatus: 'ACTIVE',
    plan: failedWithReportTasks,
    title: '测试',
  });
  assert.equal(uiFailedReportState.group, 'attention');
  assert.equal(uiFailedReportState.badge, '审查未通过');

  // Probe C: write1 -> passed review1, PLUS an extra unreviewed workspace-write write2 -> MUST NOT complete!
  const extraUnreviewedWriteTasks = [
    { taskId: 'w1', planKey: 'impl1', kind: 'execute', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'passed', dependsOn: [] },
    { taskId: 'r1', planKey: 'rev1', kind: 'review', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'passed', dependsOn: ['impl1'] },
    { taskId: 'w2', planKey: 'impl2', kind: 'execute', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'pending', dependsOn: [] },
  ];
  assert.equal(canRunMarkCompleted({
    status: 'ACTIVE',
    workflowMode: WORKFLOW_MODE_ORCHESTRATION,
    approvals: [],
    questions: [],
    tasks: extraUnreviewedWriteTasks,
  }), false);
  assert.equal(
    sidebar.getOrchestrationCompletionBlocker(extraUnreviewedWriteTasks, { workflowMode: WORKFLOW_MODE_ORCHESTRATION, runStatus: 'ACTIVE' })?.kind,
    'uncovered_write',
  );

  // Positive DAG checks:
  // 1. Multi-round rework: write -> rev1(failed) -> repair1 -> rev2(failed) -> repair2 -> rev3(read-only, passed)
  const multiRoundTasks = [
    { taskId: 't1', planKey: 'impl', kind: 'execute', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'passed', dependsOn: [] },
    { taskId: 't2', planKey: 'rev', kind: 'review', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'failed', dependsOn: ['impl'] },
    { taskId: 't3', planKey: 'repair-1-impl', kind: 'repair', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'passed', dependsOn: ['rev'], parentId: 't2' },
    { taskId: 't4', planKey: 're-review-1-rev', kind: 'review', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'failed', dependsOn: ['repair-1-impl'], parentId: 't3' },
    { taskId: 't5', planKey: 'repair-2-impl', kind: 'repair', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'passed', dependsOn: ['re-review-1-rev'], parentId: 't4' },
    { taskId: 't6', planKey: 're-review-2-rev', kind: 'review', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'passed', dependsOn: ['repair-2-impl'], parentId: 't5' },
  ];
  assert.equal(canRunMarkCompleted({
    status: 'ACTIVE',
    workflowMode: WORKFLOW_MODE_ORCHESTRATION,
    approvals: [],
    questions: [],
    tasks: multiRoundTasks,
  }), true);
  assert.equal(
    sidebar.getOrchestrationCompletionBlocker(multiRoundTasks, { workflowMode: WORKFLOW_MODE_ORCHESTRATION, runStatus: 'ACTIVE' }),
    null,
  );

  // 2. Transitive chain: w1 -> w2 -> read-only passed review
  assert.equal(canRunMarkCompleted({
    status: 'ACTIVE',
    workflowMode: WORKFLOW_MODE_ORCHESTRATION,
    approvals: [],
    questions: [],
    tasks: [
      { taskId: 'w1', planKey: 'base', kind: 'execute', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'passed', dependsOn: [] },
      { taskId: 'w2', planKey: 'feat', kind: 'execute', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'passed', dependsOn: ['base'] },
      { taskId: 'r1', planKey: 'rev', kind: 'review', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'passed', dependsOn: ['feat'] },
    ],
  }), true);

  // 3. Pure read-only orchestration (no writes, no reviews) -> allowed!
  assert.equal(canRunMarkCompleted({
    status: 'ACTIVE',
    workflowMode: WORKFLOW_MODE_ORCHESTRATION,
    approvals: [],
    questions: [],
    tasks: [
      { taskId: 'p1', planKey: 'analyze', kind: 'plan', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'pending', dependsOn: [] },
    ],
  }), true);

  // 4. Non-orchestration write-only run -> legacy compatibility preserved!
  assert.equal(canRunMarkCompleted({
    status: 'ACTIVE',
    workflowMode: null,
    approvals: [],
    questions: [],
    tasks: writeOnlyTasks,
  }), true);

  // 5. Uncovered repair (no re-review passed yet) -> NOT allowed to complete!
  assert.equal(canRunMarkCompleted({
    status: 'ACTIVE',
    workflowMode: WORKFLOW_MODE_ORCHESTRATION,
    approvals: [],
    questions: [],
    tasks: [
      { taskId: 't1', planKey: 'impl', kind: 'execute', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'failed', dependsOn: [] },
      { taskId: 't2', planKey: 'rev', kind: 'review', mode: 'read-only', state: 'SUCCEEDED', acceptanceState: 'failed', dependsOn: ['impl'] },
      { taskId: 't3', planKey: 'repair-1-impl', kind: 'repair', mode: 'workspace-write', state: 'SUCCEEDED', acceptanceState: 'pending', dependsOn: ['rev'] },
    ],
  }), false);
});

test('ACP local simulation: auto-dispatch -> question -> Lead pause -> answer (same attempt/session) -> event-driven wake -> independent read-only review -> COMPLETED', { timeout: 60000 }, async () => {
  defaultAcpComplianceGuard.resetAll();
  const tmpDir = makeTempDir('orca-auto-acp-');
  const store = new TaskStore(path.join(tmpDir, 'test.sqlite'));
  const workerTracePath = path.join(tmpDir, 'worker-a-trace.json');
  const leadTracePath = path.join(tmpDir, 'lead-trace.jsonl');
  let autoSup = null;
  let turnQueue = null;
  try {
    const workerA = makeWorkerAgent('acp-worker-a', [
      '--ask-question=请确认导出格式使用 YAML 还是 JSON？',
      `--trace-file=${workerTracePath}`,
    ]);
    const workerB = makeWorkerAgent('acp-worker-b', ['--delay=80']);
    const reviewer = makeWorkerAgent('acp-reviewer', ['--review-mode=pass']);
    const agents = [workerA, workerB, reviewer];

    const orch = new Orchestrator(store, { getAgents: async () => agents });
    autoSup = new OrchestrationAutoSupervisor({
      store,
      orchestrator: orch,
      getAgents: async () => agents,
      getTimeoutMs: () => 20000,
    });
    turnQueue = new TurnQueueCoordinator({
      store,
      orchestrator: orch,
      isAutoSupervisionPending: runId => autoSup.isPendingWake(runId),
      onTurnSettled: (cid, rid) => autoSup.onTurnSettled(cid, rid),
    });
    autoSup.setTurnQueue(turnQueue);

    const convId = randomUUID();
    const tasks = store.record('ACP 自动监督闭环验证', [
      { id: 'export_mod', agentId: 'acp-worker-a', agent: 'Worker A', kind: 'execute', mode: 'read-only', objective: '实现导出模块', acceptance: '按确认格式完成', dependsOn: [] },
      { id: 'sibling_mod', agentId: 'acp-worker-b', agent: 'Worker B', kind: 'execute', mode: 'read-only', objective: '实现并行模块', acceptance: '并行完成', dependsOn: [] },
      { id: 'review_all', agentId: 'acp-reviewer', agent: 'Reviewer', kind: 'review', mode: 'read-only', objective: '独立只读审查', acceptance: '输出 REVIEW_PASSED 或 REVIEW_FAILED', dependsOn: ['export_mod', 'sibling_mod'] },
    ], null, { conversation: convId, workflowMode: WORKFLOW_MODE_ORCHESTRATION });

    const runId = tasks[0].runId;
    const taskAId = tasks.find(t => t.planKey === 'export_mod').taskId;
    const taskBId = tasks.find(t => t.planKey === 'sibling_mod').taskId;
    const reviewId = tasks.find(t => t.planKey === 'review_all').taskId;

    const leadModel = makeAcpLeadModel(leadTracePath);
    const startRes = autoSup.startRun(runId, {
      teamIds: ['acp-worker-a', 'acp-worker-b', 'acp-reviewer'],
      model: leadModel,
      maxTurns: 6,
      autopilotMode: false,
      interactionMode: 'default',
    });
    assert.equal(startRes.started, true);

    // Wait for Turn 1 to pause on task A's question while sibling B completes
    await waitForCondition(
      () => store.get(taskAId).state === 'WAITING_USER_INPUT'
        && store.get(taskBId).state === 'SUCCEEDED'
        && !orch.isWorkflowRunning(runId),
      { label: 'ACP Lead paused while waiting for user answer' },
    );

    const midTaskA = store.get(taskAId);
    const pendingQ = store.listTaskQuestions(runId, { status: 'pending' })[0];
    assert.ok(pendingQ);
    assert.equal(store.get(reviewId).state, 'BLOCKED');
    assert.equal(autoSup.getRunState(runId).turnsUsed, 1, 'Lead must use exactly 1 turn before pause');
    assert.equal(autoSup.getRunState(runId).waitingForResume, true);

    const leadEntriesBeforeAnswer = readFileSync(leadTracePath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(leadEntriesBeforeAnswer.length, 1, 'Zero spinning while waiting for answer');

    // Answer the question -> worker A resumes same attempt & same ACP session -> unblocks review -> event-driven wakes Lead -> review passes -> COMPLETED!
    const ansRes = orch.answerTaskQuestion({
      questionId: pendingQ.id,
      answer: '使用 YAML 并保留字段注释',
      conversationId: convId,
    });
    assert.equal(ansRes.ok, true);
    assert.equal(ansRes.queuedForSlot, false);

    await waitForCondition(
      () => store.getRun(runId).status === 'COMPLETED' && !orch.isWorkflowRunning(runId),
      { label: 'ACP auto-supervision resumed and completed after independent review' },
    );

    const finalRun = store.getRun(runId);
    const finalA = finalRun.tasks.find(t => t.taskId === taskAId);
    const finalRev = finalRun.tasks.find(t => t.taskId === reviewId);
    assert.equal(finalA.attemptId, midTaskA.attemptId, 'Worker A must reuse exact same attemptId');
    assert.equal(finalA.attemptNo, 1);
    assert.equal(finalA.sessionRef, midTaskA.sessionRef, 'Worker A must reuse exact same ACP session');
    assert.match(finalA.result, /使用 YAML 并保留字段注释/);
    assert.equal(finalRev.state, 'SUCCEEDED');
    assert.equal(finalRev.acceptanceState, 'passed');
    assert.equal(finalA.acceptanceState, 'passed');
    assert.equal(finalRun.status, 'COMPLETED');

    const leadEntriesAfter = readFileSync(leadTracePath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(leadEntriesAfter.length, 2, 'Lead should run exactly 2 turns total (1 dispatch + 1 review)');

    const msgs = store.listMessages(convId).filter(m => m.metadata?.kind === 'orchestration_supervision');
    assert.ok(msgs.some(m => m.metadata?.phase === 'waiting_user_input'), 'Expected concise pause notice');
    assert.ok(msgs.some(m => m.metadata?.phase === 'completed'), 'Expected concise final conclusion notice');
    assert.ok(msgs.every(m => !m.content.includes('review_all')), 'System notices must not leak raw planKey review_all');
    const resumeEvents = (store.replayEvents(runId, 0, 200).events || []).filter(e => e.type === 'orchestration.supervision_resumed');
    assert.ok(resumeEvents.some(e => e.payload?.phase === 'resumed_review'), 'Expected event-driven supervision_resumed event');
  } finally {
    autoSup?.destroy();
    turnQueue?.destroy();
    shutdownAllWorkers();
    store.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Mastra local simulation + maxConcurrency=1 slot waiting: zero spin while waiting slot or executing, wakes once after unblock for independent review', { timeout: 90000 }, async () => {
  defaultAcpComplianceGuard.resetAll();
  const tmpDir = makeTempDir('orca-auto-mastra-slot-');
  const store = new TaskStore(path.join(tmpDir, 'test.sqlite'), { policy: { maxConcurrency: 1 } });
  let autoSup = null;
  let turnQueue = null;
  try {
    const workerA = makeWorkerAgent('m-worker-a', ['--ask-question=Mastra 场景需要确认输出目录？', '--delay=120']);
    const workerB = makeWorkerAgent('m-worker-b', ['--delay=1800']);
    const reviewer = makeWorkerAgent('m-reviewer', ['--review-mode=pass']);
    const agents = [workerA, workerB, reviewer];
    const orch = new Orchestrator(store, { getAgents: async () => agents });

    let mastraCalls = 0;
    const mastraModel = makeDynamicMastraModel(({ hasToolResultInPrompt, hasReadyInPrompt }) => {
      mastraCalls += 1;
      if (!hasToolResultInPrompt && hasReadyInPrompt) {
        return { tool: 'dispatch_parallel', input: {} };
      }
      return { text: 'Mastra 监督本轮处理完成。' };
    });

    autoSup = new OrchestrationAutoSupervisor({
      store,
      orchestrator: orch,
      getAgents: async () => agents,
      getTimeoutMs: () => 25000,
    });
    turnQueue = new TurnQueueCoordinator({
      store,
      orchestrator: orch,
      isAutoSupervisionPending: runId => autoSup.isPendingWake(runId),
      onTurnSettled: (cid, rid) => autoSup.onTurnSettled(cid, rid),
    });
    autoSup.setTurnQueue(turnQueue);

    const convId = randomUUID();
    const tasks = store.record('Mastra 并发槽位与零空转验证', [
      { id: 'task_a', agentId: 'm-worker-a', agent: 'Worker A', kind: 'execute', mode: 'read-only', objective: '先提问再继续', acceptance: '完成 A', dependsOn: [] },
      { id: 'task_b', agentId: 'm-worker-b', agent: 'Worker B', kind: 'execute', mode: 'read-only', objective: '占用唯一并发槽位', acceptance: '完成 B', dependsOn: [] },
      { id: 'review_ab', agentId: 'm-reviewer', agent: 'Reviewer', kind: 'review', mode: 'read-only', objective: '独立只读审查 A 与 B', acceptance: '输出 REVIEW_PASSED', dependsOn: ['task_a', 'task_b'] },
    ], null, { conversation: convId, workflowMode: WORKFLOW_MODE_ORCHESTRATION });

    const runId = tasks[0].runId;
    const taskAId = tasks.find(t => t.planKey === 'task_a').taskId;
    const taskBId = tasks.find(t => t.planKey === 'task_b').taskId;
    const reviewId = tasks.find(t => t.planKey === 'review_ab').taskId;

    // Event-driven capture of the exact moment task_b occupies the sole concurrency slot while task_a waits
    let resolveSlotOccupied;
    const slotOccupiedPromise = new Promise(resolve => { resolveSlotOccupied = resolve; });
    const unsubSlot = store.subscribe(evt => {
      if (evt?.type === 'task.updated' && evt.taskId === taskBId && evt.payload?.state === 'RUNNING') {
        if (store.get(taskAId).state === 'WAITING_USER_INPUT') {
          resolveSlotOccupied();
        }
      }
    });

    autoSup.startRun(runId, {
      teamIds: ['m-worker-a', 'm-worker-b', 'm-reviewer'],
      model: mastraModel,
      maxTurns: 6,
      autopilotMode: false,
    });

    try {
      await Promise.race([
        slotOccupiedPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for task_b to occupy slot while task_a waits')), 45000)),
      ]);
    } finally {
      unsubSlot();
    }

    const midTaskA = store.get(taskAId);
    const pendingQ = store.listTaskQuestions(runId, { status: 'pending' })[0];
    assert.ok(pendingQ);

    // Answer task_a while task_b is STILL RUNNING -> task_a MUST queue for slot (NOT exceed maxConcurrency=1)
    // and Lead MUST NOT spin while task_a waits for slot or runs!
    const ans = orch.answerTaskQuestion({
      questionId: pendingQ.id,
      answer: '输出到 dist/config',
      conversationId: convId,
    });
    assert.equal(ans.ok, true);
    assert.equal(ans.queuedForSlot, true);

    const callsWhileSlotQueued = mastraCalls;
    await new Promise(r => setTimeout(r, 150));
    assert.equal(mastraCalls, callsWhileSlotQueued, 'Lead must NOT spin while answered task waits for concurrency slot');

    // Wait for B -> A (same attempt/session) -> review_ab unblock -> Lead wakes -> review_ab passes -> COMPLETED!
    await waitForCondition(
      () => store.getRun(runId).status === 'COMPLETED' && !orch.isWorkflowRunning(runId),
      { label: 'Mastra run completed after slot-queued resume and independent review' },
    );

    const finalRun = store.getRun(runId);
    const finalA = finalRun.tasks.find(t => t.taskId === taskAId);
    const finalRev = finalRun.tasks.find(t => t.taskId === reviewId);
    assert.equal(finalA.attemptId, midTaskA.attemptId);
    assert.equal(finalA.sessionRef, midTaskA.sessionRef);
    assert.match(finalA.result, /输出到 dist\/config/);
    assert.equal(finalRev.acceptanceState, 'passed');
    assert.equal(finalRun.status, 'COMPLETED');
  } finally {
    autoSup?.destroy();
    turnQueue?.destroy();
    shutdownAllWorkers();
    store.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Review fail -> bounded rework under original authorization -> independent read-only re-review -> pass (both ACP & Mastra)', { timeout: 60000 }, async () => {
  defaultAcpComplianceGuard.resetAll();
  const tmpDir = makeTempDir('orca-auto-rework-');
  const store = new TaskStore(path.join(tmpDir, 'test.sqlite'), { policy: { maxRepairRounds: 2, maxTasksPerRun: 10 } });
  let autoSup = null;
  try {
    const implAgent = makeWorkerAgent('rw-impl', ['--delay=40']);
    const revAgent = makeWorkerAgent('rw-rev', ['--review-mode=fail-if-unrepaired']);
    const agents = [implAgent, revAgent];
    const orch = new Orchestrator(store, { getAgents: async () => agents });
    autoSup = new OrchestrationAutoSupervisor({
      store,
      orchestrator: orch,
      getAgents: async () => agents,
      getTimeoutMs: () => 20000,
    });

    // 1) ACP path: impl -> review (REVIEW_FAILED) -> repair-1 (original implAgent) -> re-review-1 (read-only, original revAgent, REVIEW_PASSED)
    const convAcp = randomUUID();
    const acpTasks = store.record('ACP 有限返工与复审验证', [
      { id: 'impl_a', agentId: 'rw-impl', agent: 'Impl', kind: 'execute', mode: 'read-only', objective: '实现模块 A', acceptance: '通过审查', dependsOn: [] },
      { id: 'rev_a', agentId: 'rw-rev', agent: 'Reviewer', kind: 'review', mode: 'read-only', objective: '独立审查 A', acceptance: '明确输出 REVIEW_PASSED 或 REVIEW_FAILED', dependsOn: ['impl_a'] },
    ], null, { conversation: convAcp, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const acpRunId = acpTasks[0].runId;

    autoSup.startRun(acpRunId, {
      teamIds: ['rw-impl', 'rw-rev'],
      model: makeAcpLeadModel(path.join(tmpDir, 'acp-rework-lead.jsonl')),
      maxTurns: 6,
      autopilotMode: false,
    });

    await waitForCondition(
      () => store.getRun(acpRunId).status === 'COMPLETED' && !orch.isWorkflowRunning(acpRunId),
      { label: 'ACP rework + re-review completed' },
    );

    const acpRun = store.getRun(acpRunId);
    assert.equal(acpRun.repairRounds, 1);
    const acpRepairs = acpRun.tasks.filter(t => t.kind === 'repair');
    const acpReviews = acpRun.tasks.filter(t => t.kind === 'review');
    assert.equal(acpRepairs.length, 1);
    assert.equal(acpRepairs[0].agentId, 'rw-impl', 'Rework must stay within original executor');
    assert.equal(acpRepairs[0].mode, 'read-only', 'Rework must preserve original permission mode without elevation');
    assert.equal(acpReviews.length, 2);
    assert.equal(acpReviews[0].acceptanceState, 'failed');
    assert.equal(acpReviews[1].mode, 'read-only', 'Re-review must be read-only');
    assert.equal(acpReviews[1].agentId, 'rw-rev', 'Re-review must use original independent reviewer');
    assert.equal(acpReviews[1].acceptanceState, 'passed');
    assert.ok(store.listMessages(convAcp).some(m => m.metadata?.phase === 'rework_started'));

    // 2) Mastra path: same bounded rework + re-review cycle
    const convMastra = randomUUID();
    const mTasks = store.record('Mastra 有限返工与复审验证', [
      { id: 'impl_m', agentId: 'rw-impl', agent: 'Impl', kind: 'execute', mode: 'read-only', objective: '实现模块 M', acceptance: '通过审查', dependsOn: [] },
      { id: 'rev_m', agentId: 'rw-rev', agent: 'Reviewer', kind: 'review', mode: 'read-only', objective: '独立审查 M', acceptance: '明确输出 REVIEW_PASSED 或 REVIEW_FAILED', dependsOn: ['impl_m'] },
    ], null, { conversation: convMastra, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const mastraRunId = mTasks[0].runId;

    autoSup.startRun(mastraRunId, {
      teamIds: ['rw-impl', 'rw-rev'],
      model: makeDynamicMastraModel(),
      maxTurns: 6,
      autopilotMode: false,
    });

    await waitForCondition(
      () => store.getRun(mastraRunId).status === 'COMPLETED' && !orch.isWorkflowRunning(mastraRunId),
      { label: 'Mastra rework + re-review completed' },
    );

    const mastraRun = store.getRun(mastraRunId);
    assert.equal(mastraRun.repairRounds, 1);
    assert.equal(mastraRun.tasks.filter(t => t.kind === 'repair').length, 1);
    assert.equal(mastraRun.tasks.filter(t => t.kind === 'review').at(-1).acceptanceState, 'passed');
  } finally {
    autoSup?.destroy();
    shutdownAllWorkers();
    store.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stop boundaries: ambiguous review, repair limit, turn budget, task budget, and task failure halt with clear manual-handling notices and never auto-complete/merge', { timeout: 60000 }, async () => {
  defaultAcpComplianceGuard.resetAll();
  const tmpDir = makeTempDir('orca-auto-stops-');
  const store = new TaskStore(path.join(tmpDir, 'test.sqlite'), { policy: { maxRepairRounds: 1, maxTasksPerRun: 6 } });
  let autoSup = null;
  try {
    const implAgent = makeWorkerAgent('st-impl');
    const ambigRev = makeWorkerAgent('st-rev-ambig', ['--review-mode=ambiguous']);
    const failRev = makeWorkerAgent('st-rev-fail', ['--review-mode=always-fail']);
    const crashRev = makeWorkerAgent('st-rev-crash', ['--fail-exit']);
    const agents = [implAgent, ambigRev, failRev, crashRev];
    const orch = new Orchestrator(store, { getAgents: async () => agents });
    autoSup = new OrchestrationAutoSupervisor({
      store,
      orchestrator: orch,
      getAgents: async () => agents,
      getTimeoutMs: () => 20000,
    });

    // 1) Ambiguous review -> halts immediately, NOT COMPLETED, no repair created, explicit manual notice
    const convAmbig = randomUUID();
    const ambigTasks = store.record('含糊审查边界', [
      { id: 'impl', agentId: 'st-impl', agent: 'Impl', kind: 'execute', mode: 'read-only', objective: 'impl', acceptance: 'ok', dependsOn: [] },
      { id: 'rev', agentId: 'st-rev-ambig', agent: 'AmbigRev', kind: 'review', mode: 'read-only', objective: 'rev', acceptance: 'verdict', dependsOn: ['impl'] },
    ], null, { conversation: convAmbig, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const ambigRunId = ambigTasks[0].runId;

    autoSup.startRun(ambigRunId, {
      teamIds: ['st-impl', 'st-rev-ambig'],
      model: makeDynamicMastraModel(),
      maxTurns: 6,
    });
    await waitForCondition(
      () => !autoSup.isRegistered(ambigRunId) && !orch.isWorkflowRunning(ambigRunId),
      { label: 'ambiguous review halted' },
    );
    const ambigRun = store.getRun(ambigRunId);
    assert.notEqual(ambigRun.status, 'COMPLETED', 'Ambiguous review must NEVER mark run COMPLETED');
    assert.equal(ambigRun.tasks.find(t => t.planKey === 'rev').acceptanceState, 'pending');
    assert.equal(ambigRun.tasks.filter(t => t.kind === 'repair').length, 0);
    assert.equal(ambigRun.approvals.length, 0, 'Must never auto-approve or auto-merge');
    const ambigNotice = store.listMessages(convAmbig).find(m => m.metadata?.phase === 'manual_required');
    assert.ok(ambigNotice, 'Expected clear manual-handling message for ambiguous review');
    assert.match(ambigNotice.content, /人工|手动/);

    // 2) Always-fail review -> 1 bounded repair + re-review -> hits maxRepairRounds=1 -> REPAIR_LIMIT_REACHED
    const convLimit = randomUUID();
    const limitTasks = store.record('返工上限边界', [
      { id: 'impl', agentId: 'st-impl', agent: 'Impl', kind: 'execute', mode: 'read-only', objective: 'impl', acceptance: 'ok', dependsOn: [] },
      { id: 'rev', agentId: 'st-rev-fail', agent: 'FailRev', kind: 'review', mode: 'read-only', objective: 'rev', acceptance: 'verdict', dependsOn: ['impl'] },
    ], null, { conversation: convLimit, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const limitRunId = limitTasks[0].runId;

    autoSup.startRun(limitRunId, {
      teamIds: ['st-impl', 'st-rev-fail'],
      model: makeDynamicMastraModel(),
      maxTurns: 6,
    });
    await waitForCondition(
      () => store.getRun(limitRunId).status === 'REPAIR_LIMIT_REACHED' && !orch.isWorkflowRunning(limitRunId),
      { label: 'repair limit reached' },
    );
    const limitRun = store.getRun(limitRunId);
    assert.equal(limitRun.status, 'REPAIR_LIMIT_REACHED');
    assert.equal(limitRun.repairRounds, 1);
    assert.equal(limitRun.tasks.filter(t => t.kind === 'repair').length, 1);
    assert.equal(limitRun.tasks.filter(t => t.kind === 'review').length, 2);
    assert.ok(store.listMessages(convLimit).some(m => m.metadata?.reason === 'repair_limit_reached'));

    // 3) Cumulative turn budget exhausted (maxTurns=1 -> dispatches impl only; review unblocks -> budget reached -> stops cleanly!)
    const convBudget = randomUUID();
    const budgetTasks = store.record('轮次预算边界', [
      { id: 'impl', agentId: 'st-impl', agent: 'Impl', kind: 'execute', mode: 'read-only', objective: 'impl', acceptance: 'ok', dependsOn: [] },
      { id: 'rev', agentId: 'st-rev-fail', agent: 'FailRev', kind: 'review', mode: 'read-only', objective: 'rev', acceptance: 'verdict', dependsOn: ['impl'] },
    ], null, { conversation: convBudget, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const budgetRunId = budgetTasks[0].runId;

    autoSup.startRun(budgetRunId, {
      teamIds: ['st-impl', 'st-rev-fail'],
      model: makeDynamicMastraModel(),
      maxTurns: 1,
    });
    await waitForCondition(
      () => !autoSup.isRegistered(budgetRunId) && !orch.isWorkflowRunning(budgetRunId),
      { label: 'turn budget exhausted' },
    );
    const budgetRun = store.getRun(budgetRunId);
    assert.notEqual(budgetRun.status, 'COMPLETED');
    assert.equal(budgetRun.tasks.find(t => t.planKey === 'rev').state, 'READY', 'Must stop dispatching once turn budget exhausted');
    assert.ok(store.listMessages(convBudget).some(m => m.metadata?.reason === 'turn_budget_exhausted'));

    // 4) Reviewer execution failure -> halts with manual-handling message, never retries or completes
    const convFail = randomUUID();
    const failTasks = store.record('审查执行失败边界', [
      { id: 'impl', agentId: 'st-impl', agent: 'Impl', kind: 'execute', mode: 'read-only', objective: 'impl', acceptance: 'ok', dependsOn: [] },
      { id: 'rev', agentId: 'st-rev-crash', agent: 'CrashRev', kind: 'review', mode: 'read-only', objective: 'rev', acceptance: 'verdict', dependsOn: ['impl'] },
    ], null, { conversation: convFail, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const failRunId = failTasks[0].runId;

    autoSup.startRun(failRunId, {
      teamIds: ['st-impl', 'st-rev-crash'],
      model: makeDynamicMastraModel(),
      maxTurns: 6,
    });
    await waitForCondition(
      () => !autoSup.isRegistered(failRunId) && !orch.isWorkflowRunning(failRunId),
      { label: 'reviewer execution failure halted' },
    );
    const failRun = store.getRun(failRunId);
    assert.notEqual(failRun.status, 'COMPLETED');
    assert.equal(failRun.tasks.find(t => t.planKey === 'rev').state, 'FAILED');
    assert.ok(store.listMessages(convFail).some(m => m.metadata?.phase === 'manual_required'));

    // 5) Task budget exhaustion (`maxTasksPerRun`): refuses partial rework creation and posts clear manual-handling notice
    const prevMaxTasks = store.policy.maxTasksPerRun;
    store.policy.maxTasksPerRun = 3; // 2 existing tasks + 2 needed (repair + re-review) = 4 > 3!
    try {
      const convTaskCap = randomUUID();
      const capTasks = store.record('任务数预算边界', [
        { id: 'impl', agentId: 'st-impl', agent: 'Impl', kind: 'execute', mode: 'read-only', objective: 'impl', acceptance: 'ok', dependsOn: [] },
        { id: 'rev', agentId: 'st-rev-fail', agent: 'FailRev', kind: 'review', mode: 'read-only', objective: 'rev', acceptance: 'verdict', dependsOn: ['impl'] },
      ], null, { conversation: convTaskCap, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
      const capRunId = capTasks[0].runId;

      autoSup.startRun(capRunId, {
        teamIds: ['st-impl', 'st-rev-fail'],
        model: makeDynamicMastraModel(),
        maxTurns: 6,
      });
      await waitForCondition(
        () => !autoSup.isRegistered(capRunId) && !orch.isWorkflowRunning(capRunId),
        { label: 'task budget exhaustion halted cleanly' },
      );
      const capRun = store.getRun(capRunId);
      assert.notEqual(capRun.status, 'COMPLETED');
      assert.equal(capRun.tasks.length, 2, 'Must NOT leave partial repair task when maxTasksPerRun cannot fit repair + re-review');
      assert.equal(capRun.repairRounds, 0, 'Must NOT consume repairRounds when task budget blocked creation');
      assert.ok(store.listMessages(convTaskCap).some(m => m.metadata?.reason === 'budget_exhausted'));
    } finally {
      store.policy.maxTasksPerRun = prevMaxTasks;
    }
  } finally {
    autoSup?.destroy();
    shutdownAllWorkers();
    store.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Scope isolation & never-silently-execute guards: manual, normal, Plan, Duo, manual-stop, cancel, pending-approval, expired run, and restart never wake Lead', { timeout: 60000 }, async () => {
  defaultAcpComplianceGuard.resetAll();
  const tmpDir = makeTempDir('orca-auto-guards-');
  const dbPath = path.join(tmpDir, 'test.sqlite');
  const store = new TaskStore(dbPath);
  let autoSup = null;
  let turnQueue = null;
  try {
    const askWorker = makeWorkerAgent('g-ask', ['--ask-question=需要确认配置？']);
    const revWorker = makeWorkerAgent('g-rev', ['--review-mode=pass']);
    const agents = [askWorker, revWorker];
    const orch = new Orchestrator(store, { getAgents: async () => agents });

    let leadInvocations = 0;
    const spySupervise = async args => {
      leadInvocations += 1;
      return superviseRun(args);
    };

    autoSup = new OrchestrationAutoSupervisor({
      store,
      orchestrator: orch,
      superviseRunFn: spySupervise,
      getAgents: async () => agents,
    });
    turnQueue = new TurnQueueCoordinator({
      store,
      orchestrator: orch,
      isAutoSupervisionPending: runId => autoSup.isPendingWake(runId),
      onManualStop: ({ conversationId, runId }) => {
        if (runId) autoSup.onRunManuallyStopped(runId);
        if (conversationId) autoSup.onConversationStopped(conversationId);
      },
    });
    autoSup.setTurnQueue(turnQueue);

    // 1) Normal run (workflowMode=null) rejected by OrchestrationAutoSupervisor
    const [normTask] = store.record('普通 run', [
      { id: 't1', agentId: 'g-rev', agent: 'Rev', kind: 'execute', mode: 'read-only', objective: 'x', acceptance: 'y', dependsOn: [] },
    ], null, { conversation: randomUUID() });
    assert.equal(autoSup.startRun(normTask.runId, { model: makeDynamicMastraModel() }).reason, 'not_orchestration');

    // 2) Duo run rejected
    const [duoTask] = store.record('Duo run', [
      { id: 't1', agentId: 'g-rev', agent: 'Rev', kind: 'execute', mode: 'read-only', objective: 'x', acceptance: 'y', dependsOn: [] },
    ], null, { conversation: randomUUID(), workflowMode: WORKFLOW_MODE_DUO });
    assert.equal(autoSup.startRun(duoTask.runId, { model: makeDynamicMastraModel() }).reason, 'not_orchestration');

    // 3) Plan mode rejected
    const convPlan = randomUUID();
    store.upsertConversation({ id: convPlan, title: 'Plan 协作' });
    store.setConversationModes(convPlan, { interactionMode: 'plan' });
    const [planTask] = store.record('Plan 协作', [
      { id: 't1', agentId: 'g-rev', agent: 'Rev', kind: 'plan', mode: 'read-only', objective: 'x', acceptance: 'y', dependsOn: [] },
    ], null, { conversation: convPlan, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    assert.equal(autoSup.startRun(planTask.runId, { model: makeDynamicMastraModel(), interactionMode: 'plan' }).reason, 'plan_mode_forbidden');

    // 4) Manual / dispatch-only orchestration run (NEVER registered with autoSup): answering question & unblocking review must NOT wake Lead!
    const convManual = randomUUID();
    const manualTasks = store.record('手动模式协作', [
      { id: 'work', agentId: 'g-ask', agent: 'Ask', kind: 'execute', mode: 'read-only', objective: 'ask then finish', acceptance: 'ok', dependsOn: [] },
      { id: 'rev', agentId: 'g-rev', agent: 'Rev', kind: 'review', mode: 'read-only', objective: 'review', acceptance: 'REVIEW_PASSED', dependsOn: ['work'] },
    ], null, { conversation: convManual, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const manualRunId = manualTasks[0].runId;
    const manualWorkId = manualTasks.find(t => t.planKey === 'work').taskId;
    const manualRevId = manualTasks.find(t => t.planKey === 'rev').taskId;

    await orch.dispatchTask(manualWorkId);
    await waitForCondition(() => store.get(manualWorkId).state === 'WAITING_USER_INPUT', { label: 'manual work waiting input' });
    const manualQ = store.listTaskQuestions(manualRunId, { status: 'pending' })[0];
    orch.answerTaskQuestion({ questionId: manualQ.id, answer: '手动模式答复', conversationId: convManual });
    await waitForCondition(() => store.get(manualWorkId).state === 'SUCCEEDED', { label: 'manual work succeeded' });
    await new Promise(r => setTimeout(r, 120));
    assert.equal(store.get(manualRevId).state, 'READY', 'Dependent review unblocks to READY');
    assert.equal(leadInvocations, 0, 'Manual mode must NEVER wake Lead');

    // 5) Manual stop prevents wake even if a task completes afterwards
    const convStop = randomUUID();
    const stopTasks = store.record('手动停止边界', [
      { id: 'w1', agentId: 'g-ask', agent: 'Ask', kind: 'execute', mode: 'read-only', objective: 'w1', acceptance: 'ok', dependsOn: [] },
      { id: 'r1', agentId: 'g-rev', agent: 'Rev', kind: 'review', mode: 'read-only', objective: 'r1', acceptance: 'ok', dependsOn: ['w1'] },
    ], null, { conversation: convStop, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const stopRunId = stopTasks[0].runId;
    const stopW1 = stopTasks.find(t => t.planKey === 'w1').taskId;
    autoSup.startRun(stopRunId, { teamIds: ['g-ask', 'g-rev'], model: makeDynamicMastraModel(), maxTurns: 6 });
    await waitForCondition(() => store.get(stopW1).state === 'WAITING_USER_INPUT' && !orch.isWorkflowRunning(stopRunId), { label: 'stop run paused' });
    const callsBeforeStop = leadInvocations;
    turnQueue.stopConversation(convStop);
    await waitForCondition(() => store.get(stopW1).state === 'CANCELLED', { label: 'stop task cancelled' });
    await new Promise(r => setTimeout(r, 120));
    assert.equal(leadInvocations, callsBeforeStop, 'Manually stopped run must never wake Lead');

    // 6) Expired / superseded run (conversation moved to newer latest_run_id) must NEVER wake!
    const convExp = randomUUID();
    const expTasks = store.record('过期 run 边界', [
      { id: 'w1', agentId: 'g-ask', agent: 'Ask', kind: 'execute', mode: 'read-only', objective: 'w1', acceptance: 'ok', dependsOn: [] },
      { id: 'r1', agentId: 'g-rev', agent: 'Rev', kind: 'review', mode: 'read-only', objective: 'r1', acceptance: 'ok', dependsOn: ['w1'] },
    ], null, { conversation: convExp, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const expRunId = expTasks[0].runId;
    const expW1 = expTasks.find(t => t.planKey === 'w1').taskId;
    const expR1 = expTasks.find(t => t.planKey === 'r1').taskId;
    autoSup.startRun(expRunId, { teamIds: ['g-ask', 'g-rev'], model: makeDynamicMastraModel(), maxTurns: 6 });
    await waitForCondition(() => store.get(expW1).state === 'WAITING_USER_INPUT' && !orch.isWorkflowRunning(expRunId), { label: 'exp run paused' });
    const callsBeforeExpire = leadInvocations;
    // Conversation advances to a newer run
    store.db.prepare('UPDATE sa_conversations SET latest_run_id=? WHERE id=?').run('newer-run-id', convExp);
    const expQ = store.listTaskQuestions(expRunId, { status: 'pending' })[0];
    orch.answerTaskQuestion({ questionId: expQ.id, answer: '过期 run 答复', conversationId: convExp });
    await waitForCondition(() => store.get(expW1).state === 'SUCCEEDED', { label: 'exp w1 done' });
    await new Promise(r => setTimeout(r, 150));
    assert.equal(store.get(expR1).state, 'READY');
    assert.equal(leadInvocations, callsBeforeExpire, 'Expired/superseded run must NEVER wake Lead');
    assert.equal(autoSup.isRegistered(expRunId), false);

    // 7) Pending approval blocks wake even when another task unblocks
    const convAp = randomUUID();
    const apTasks = store.record('审批门禁边界', [
      { id: 'w1', agentId: 'g-ask', agent: 'Ask', kind: 'execute', mode: 'read-only', objective: 'w1', acceptance: 'ok', dependsOn: [] },
      { id: 'r1', agentId: 'g-rev', agent: 'Rev', kind: 'review', mode: 'read-only', objective: 'r1', acceptance: 'ok', dependsOn: ['w1'] },
    ], null, { conversation: convAp, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const apRunId = apTasks[0].runId;
    const apW1 = apTasks.find(t => t.planKey === 'w1').taskId;
    autoSup.startRun(apRunId, { teamIds: ['g-ask', 'g-rev'], model: makeDynamicMastraModel(), maxTurns: 6 });
    await waitForCondition(() => store.get(apW1).state === 'WAITING_USER_INPUT' && !orch.isWorkflowRunning(apRunId), { label: 'ap run paused' });
    const callsBeforeAp = leadInvocations;
    store.createApproval({
      runId: apRunId,
      taskId: apW1,
      kind: 'acp_permission',
      title: '测试审批门禁',
      description: '待审批',
      payload: { op: 'test' },
    });
    const apQ = store.listTaskQuestions(apRunId, { status: 'pending' })[0];
    orch.answerTaskQuestion({ questionId: apQ.id, answer: '带审批答复', conversationId: convAp });
    await waitForCondition(() => store.get(apW1).state === 'SUCCEEDED', { label: 'ap w1 done' });
    await new Promise(r => setTimeout(r, 150));
    assert.equal(leadInvocations, callsBeforeAp, 'Run with pending approval must NOT wake Lead');

    // 8) Restart simulation: fresh TaskStore + fresh OrchestrationAutoSupervisor on same DB never silently wakes old runs!
    autoSup.destroy();
    turnQueue.destroy();
    store.db.close();

    const restartedStore = new TaskStore(dbPath);
    const restartedOrch = new Orchestrator(restartedStore, { getAgents: async () => agents });
    let restartWakes = 0;
    const restartedAutoSup = new OrchestrationAutoSupervisor({
      store: restartedStore,
      orchestrator: restartedOrch,
      superviseRunFn: async () => { restartWakes += 1; return { turns: 0, totalTurns: 0, run: restartedStore.getRun(manualRunId) }; },
      getAgents: async () => agents,
    });
    await new Promise(r => setTimeout(r, 120));
    assert.equal(restartWakes, 0, 'Restart must never silently wake previous runs');
    restartedAutoSup.destroy();
    restartedStore.db.close();
  } finally {
    autoSup?.destroy();
    turnQueue?.destroy();
    shutdownAllWorkers();
    try { store.db.close(); } catch {}
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Concurrency & race guards: duplicate events, simultaneous completions, event-before-finally, already-active deduplication, and TurnQueue race protection', { timeout: 60000 }, async () => {
  defaultAcpComplianceGuard.resetAll();
  const tmpDir = makeTempDir('orca-auto-races-');
  const store = new TaskStore(path.join(tmpDir, 'test.sqlite'));
  let autoSup = null;
  let turnQueue = null;
  try {
    const revWorker = makeWorkerAgent('race-rev', ['--review-mode=pass']);
    const agents = [revWorker];
    const orch = new Orchestrator(store, { getAgents: async () => agents });

    const convId = randomUUID();
    const tasks = store.record('竞态与去重验证', [
      { id: 'a', agentId: 'race-rev', agent: 'A', kind: 'execute', mode: 'read-only', objective: 'a', acceptance: 'ok', dependsOn: [] },
      { id: 'b', agentId: 'race-rev', agent: 'B', kind: 'execute', mode: 'read-only', objective: 'b', acceptance: 'ok', dependsOn: [] },
      { id: 'rev', agentId: 'race-rev', agent: 'Rev', kind: 'review', mode: 'read-only', objective: 'rev', acceptance: 'REVIEW_PASSED', dependsOn: ['a', 'b'] },
    ], null, { conversation: convId, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const runId = tasks[0].runId;
    const taskA = tasks.find(t => t.planKey === 'a');
    const taskB = tasks.find(t => t.planKey === 'b');
    const taskRev = tasks.find(t => t.planKey === 'rev');

    // Control Turn 1 exit explicitly so we can fire simultaneous completions + duplicate events BEFORE `finally`!
    let releaseTurn1;
    const turn1Hold = new Promise(resolve => { releaseTurn1 = resolve; });
    const superviseCalls = [];
    let queuedTurnExecutions = 0;

    autoSup = new OrchestrationAutoSupervisor({
      store,
      orchestrator: orch,
      getAgents: async () => agents,
      superviseRunFn: async args => {
        const callNo = superviseCalls.length + 1;
        superviseCalls.push({ callNo, turnOffset: args.turnOffset, maxTurns: args.maxTurns });
        if (callNo === 1) {
          // Simulate starting both tasks; both are in progress while Turn 1 is about to finish
          const attA = store.start(taskA.taskId);
          const attB = store.start(taskB.taskId);
          // Wait for test to trigger BOTH completions BEFORE Turn 1 enters `finally`!
          await turn1Hold;
          return {
            run: store.getRun(runId),
            turns: 1,
            totalTurns: args.turnOffset + 1,
            pausedForUserQuestion: false,
            waitingForRunningTasks: true,
            summary: '第一轮已派发。',
          };
        }
        // Turn 2 (woken by `finally` pendingWake!): run real superviseRun to dispatch & pass `rev`!
        return superviseRun(args);
      },
    });
    turnQueue = new TurnQueueCoordinator({
      store,
      orchestrator: orch,
      isAutoSupervisionPending: rid => autoSup.isPendingWake(rid),
      onTurnSettled: (cid, rid) => autoSup.onTurnSettled(cid, rid),
      executeTurn: async () => {
        queuedTurnExecutions += 1;
        return { outcome: 'succeeded', runId: null };
      },
    });
    autoSup.setTurnQueue(turnQueue);

    // Pre-enqueue a user message to verify queue race protection (must NOT drain until review completes!)
    store.enqueueMessage({
      conversationId: convId,
      runId,
      content: '等整个协作审查彻底完成后再执行这条排队消息',
      team: ['race-rev'],
    });

    // Launch + duplicate concurrent startRun -> second must deduplicate!
    const start1 = autoSup.startRun(runId, { teamIds: ['race-rev'], model: makeDynamicMastraModel(), maxTurns: 5 });
    const start2 = autoSup.startRun(runId, { teamIds: ['race-rev'], model: makeDynamicMastraModel(), maxTurns: 5 });
    assert.equal(start1.started, true);
    assert.equal(start2.started, false);
    assert.equal(start2.alreadyRunning, true);

    await waitForCondition(
      () => store.get(taskA.taskId).state === 'RUNNING' && store.get(taskB.taskId).state === 'RUNNING',
      { label: 'both parallel tasks running during Turn 1' },
    );

    // Fire BOTH completions simultaneously + duplicate READY event BEFORE Turn 1's `finally` runs!
    const attA = store.get(taskA.taskId).attemptId;
    const attB = store.get(taskB.taskId).attemptId;
    store.complete(taskA.taskId, attA, 'SUCCEEDED', 'A done');
    store.complete(taskB.taskId, attB, 'SUCCEEDED', 'B done');
    store.event(taskRev.taskId, null, 'task.updated', { state: 'READY' }, { runId });
    assert.equal(store.get(taskRev.taskId).state, 'READY');
    assert.equal(autoSup.getRunState(runId).pendingWake, true, 'Event before finally must arm pendingWake');
    assert.equal(superviseCalls.length, 1, 'Must NOT launch duplicate supervisor while active');
    assert.equal(queuedTurnExecutions, 0, 'Queued message must NOT drain while review is still pending');

    // Now release Turn 1 -> `finally` MUST immediately catch pendingWake and launch Turn 2 ONCE!
    releaseTurn1();

    await waitForCondition(
      () => store.getRun(runId).status === 'COMPLETED' && !orch.isWorkflowRunning(runId),
      { label: 'Turn 2 woken cleanly from finally and completed review' },
    );

    assert.equal(superviseCalls.length, 2, 'Exactly 2 supervisor invocations (no lost wake, no duplicate)');
    assert.equal(superviseCalls[1].turnOffset, 1, 'Cumulative turn offset preserved across wake');
    assert.equal(store.get(taskRev.taskId).acceptanceState, 'passed');

    // Once the orchestration run truly COMPLETED, TurnQueue drains the pre-enqueued message cleanly!
    await waitForCondition(() => queuedTurnExecutions === 1, { label: 'queued message drained only after full completion' });
    assert.equal(queuedTurnExecutions, 1);
  } finally {
    autoSup?.destroy();
    turnQueue?.destroy();
    shutdownAllWorkers();
    store.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Execution-layer bans auto-approve/auto-merge/auto-accept in native /orchestration across ACP, Mastra, HTTP & Orchestrator even under global autopilot=true, and confines dynamic tools to current run & frozen team', { timeout: 90000 }, async () => {
  defaultAcpComplianceGuard.resetAll();
  const tmpDir = makeTempDir('orca-auto-guard-');
  const repoDir = path.join(tmpDir, 'repo');
  const worktreeDir = path.join(tmpDir, 'worktrees');
  const store = new TaskStore(path.join(tmpDir, 'test.sqlite'), {
    policy: { autopilotMode: true, autoAcceptDelivery: true, maxRepairRounds: 2, maxTasksPerRun: 12 },
  });
  let httpServer = null;
  try {
    // Prepare local temp git repo
    execFileSync('git', ['init', '-b', 'main', repoDir]);
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@local']);
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
    writeFileSync(path.join(repoDir, 'README.md'), '# base\n', 'utf8');
    execFileSync('git', ['-C', repoDir, 'add', '.']);
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
    const initialMainHead = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    const workerInTeam = makeWorkerAgent('team-worker', ['--delay=20'], { mode: 'workspace-write' });
    const reviewerInTeam = makeWorkerAgent('team-reviewer', ['--review-mode=pass'], { mode: 'read-only' });
    const outsiderAgent = makeWorkerAgent('outsider-agent', ['--review-mode=pass'], { mode: 'read-only' });
    const allAgents = [workerInTeam, reviewerInTeam, outsiderAgent];

    // Give outsiderAgent a review role to verify orchestration NEVER escalates to allAgents!
    store.saveRole({
      id: 'outsider-review-role',
      name: '外部审查官',
      profileId: 'outsider-agent',
      capabilities: ['review'],
      mode: 'read-only',
      enabled: true,
    });

    const orch = new Orchestrator(store, { getAgents: async () => allAgents, worktreeBaseDir: worktreeDir });

    // --- 1. ACP orchestration with global autopilot=true AND Lead actively requesting merge ---
    const leadTrace = path.join(tmpDir, 'acp-merge-attempt.jsonl');
    const acpTasks = store.record('ACP 禁止自动合并验证', [
      { id: 'impl', agentId: 'team-worker', agent: 'W', kind: 'execute', mode: 'read-only', objective: '只读分析', acceptance: '完成', dependsOn: [] },
    ], null, { projectRoot: repoDir, conversation: randomUUID(), workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const acpRunId = acpTasks[0].runId;
    const acpRes = await superviseRun({
      runId: acpRunId,
      model: makeAcpLeadModel(leadTrace, ['--force-merge=1']),
      teamIds: ['team-worker', 'team-reviewer'],
      store,
      orchestrator: orch,
      agents: allAgents,
      maxTurns: 3,
      autopilotMode: true,
      timeoutMs: 20000,
    });
    assert.equal(acpRes.awaitingManualIntervention, true, 'ACP model calling request_merge in orchestration must halt for manual action');
    assert.equal(acpRes.manualInterventionReason, 'merge_requires_manual_action');
    assert.equal(store.getRun(acpRunId).approvals.length, 0, 'Must NOT create auto-merge or unrequested approval');
    const acpTraceRows = readFileSync(leadTrace, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(acpTraceRows.some(r => r.promptsMergeOption), false, 'ACP orchestration prompt must NOT offer request_merge option even when autopilot=true');

    // --- 2. Mastra in-process orchestration with global autopilot=true: request_merge omitted & maybeAutoAcceptDelivery blocked ---
    const mastraSeenPrompts = [];
    const mastraSeenTools = [];
    const mastraModel = {
      specificationVersion: 'v2',
      provider: 'fixture',
      modelId: 'local-mastra-guard',
      supportedUrls: {},
      async doStream(options = {}) {
        mastraSeenPrompts.push(JSON.stringify(options?.prompt ?? ''));
        mastraSeenTools.push((options?.tools || []).map(t => t.name || t.id));
        const hasToolRes = JSON.stringify(options?.prompt ?? '').includes('tool-result');
        const hasReady = /state=READY\b/.test(JSON.stringify(options?.prompt ?? ''));
        const parts = !hasToolRes && hasReady
          ? [{ type: 'tool-call', toolCallId: randomUUID(), toolName: 'dispatch_parallel', input: '{}' }]
          : [{ type: 'text-start', id: 't1' }, { type: 'text-delta', id: 't1', delta: '审查已通过。' }, { type: 'text-end', id: 't1' }];
        return {
          stream: new ReadableStream({
            start(c) {
              for (const p of parts) c.enqueue(p);
              c.enqueue({ type: 'finish', finishReason: !hasToolRes && hasReady ? 'tool-calls' : 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
              c.close();
            },
          }),
        };
      },
    };
    const mTasks = store.record('Mastra 禁止自动合并验证', [
      { id: 'plan_ro', agentId: 'team-worker', agent: 'W', kind: 'plan', mode: 'read-only', objective: '只读分析', acceptance: '完成', dependsOn: [] },
    ], null, { projectRoot: repoDir, conversation: randomUUID(), workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const mRunId = mTasks[0].runId;
    store.ensureDeliveryForRun(mRunId, { branch: 'main', commitSha: initialMainHead });
    await superviseRun({
      runId: mRunId,
      model: mastraModel,
      teamIds: ['team-worker', 'team-reviewer'],
      store,
      orchestrator: orch,
      agents: allAgents,
      maxTurns: 3,
      autopilotMode: true,
      timeoutMs: 20000,
    });
    assert.ok(mastraSeenTools.every(list => !list.includes('request_merge')), 'Mastra orchestration must NOT expose request_merge tool');
    assert.ok(mastraSeenPrompts.every(p => !p.includes('无人值守模式已开启')), 'Mastra orchestration prompt must NOT prioritize autopilot merge');
    assert.equal(store.getRun(mRunId).delivery?.acceptanceStatus, 'pending', 'maybeAutoAcceptDelivery must NOT auto-accept orchestration delivery');

    // --- 3. HTTP worker path (mastra-turn-worker.mjs) against local mock OpenAI server ---
    const httpBodies = [];
    httpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try { httpBodies.push(JSON.parse(body)); } catch {}
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        const chunk1 = {
          id: 'chatcmpl-local',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'local-http-model',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'HTTP 监督已核对完成。' }, finish_reason: null }],
        };
        const chunk2 = {
          id: 'chatcmpl-local',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'local-http-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        };
        res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
        res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    const port = httpServer.address().port;

    const httpTasks = store.record('HTTP Worker 禁止自动合并验证', [
      { id: 'plan_http', agentId: 'team-worker', agent: 'W', kind: 'plan', mode: 'read-only', objective: '只读规划', acceptance: '完成', dependsOn: [] },
    ], null, { projectRoot: repoDir, conversation: randomUUID(), workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const httpRunId = httpTasks[0].runId;
    await superviseRun({
      runId: httpRunId,
      model: {
        id: 'openai-compatible/local-http-model',
        url: `http://127.0.0.1:${port}/v1/chat/completions`,
        apiKey: 'local-test-key',
      },
      teamIds: ['team-worker', 'team-reviewer'],
      store,
      orchestrator: orch,
      agents: allAgents,
      maxTurns: 2,
      autopilotMode: true,
      timeoutMs: 20000,
    });
    assert.ok(httpBodies.length >= 1, 'HTTP worker must hit local mock endpoint');
    for (const reqBody of httpBodies) {
      const toolNames = (reqBody.tools || []).map(t => t?.function?.name || t?.name);
      assert.equal(toolNames.includes('request_merge'), false, 'HTTP worker orchestration must NOT expose request_merge');
      const sysPrompt = JSON.stringify(reqBody.messages || []);
      assert.equal(sysPrompt.includes('无人值守模式已开启'), false, 'HTTP worker orchestration prompt must NOT enable autopilot merge');
    }

    // --- 4. Manual requestMerge on orchestration run ALWAYS requires manual approval (never auto-merges),
    // while normal non-orchestration run under autopilot=true still auto-merges ---
    const gitWorker = {
      ...makeWorkerAgent('git-w', ['--role=worker'], { mode: 'workspace-write' }),
      args: [gitDiffFixturePath, '--role=worker', '--vendor=git-w'],
    };
    const gitAgents = [gitWorker, reviewerInTeam];
    const orchForGit = new Orchestrator(store, { getAgents: async () => gitAgents, worktreeBaseDir: worktreeDir });

    const orchMergeTasks = store.record('编排人工审批合并验证', [
      { id: 'w1', agentId: 'git-w', agent: 'GitW', kind: 'execute', mode: 'workspace-write', objective: '写文件', acceptance: '完成', dependsOn: [] },
    ], null, { projectRoot: repoDir, conversation: randomUUID(), workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    await orchForGit.dispatchAllReady(orchMergeTasks[0].runId, { agents: gitAgents });
    await orchForGit.awaitTasks([orchMergeTasks[0].taskId], { timeoutMs: 20000 });
    const orchMergeRes = await orchForGit.requestMerge(orchMergeTasks[0].runId, { autopilotMode: true, targetBranch: 'main' });
    assert.equal(orchMergeRes.autoMerged, false, 'Native /orchestration requestMerge must NEVER auto-merge even when autopilot=true');
    assert.equal(store.getRun(orchMergeTasks[0].runId).status, 'WAITING_APPROVAL');
    assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), initialMainHead, 'main branch must remain untouched');

    // Non-orchestration run still honors autopilot=true merge & auto-accept
    const normalTasks = store.record('普通模式无人值守兼容验证', [
      { id: 'nw1', agentId: 'git-w', agent: 'GitW', kind: 'execute', mode: 'workspace-write', objective: '写文件', acceptance: '完成', dependsOn: [] },
    ], null, { projectRoot: repoDir, conversation: randomUUID() });
    await orchForGit.dispatchAllReady(normalTasks[0].runId, { agents: gitAgents });
    await orchForGit.awaitTasks([normalTasks[0].taskId], { timeoutMs: 20000 });
    const normalMergeRes = await orchForGit.requestMerge(normalTasks[0].runId, { autopilotMode: true, targetBranch: 'main' });
    assert.equal(normalMergeRes.autoMerged, true, 'Non-orchestration autopilot merge behavior must remain intact');

    // --- 5. Dynamic tool bounds: cross-run taskId, outsider agent, add_tasks bypassing plan constraints ---
    const runA = store.record('边界测试 Run A', [
      { id: 'a1', agentId: 'team-worker', agent: 'W', kind: 'execute', mode: 'read-only', objective: 'A', acceptance: 'A', dependsOn: [] },
    ], null, { conversation: randomUUID(), workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const runB = store.record('边界测试 Run B', [
      { id: 'b1', agentId: 'team-worker', agent: 'W', kind: 'execute', mode: 'read-only', objective: 'B', acceptance: 'B', dependsOn: [] },
    ], null, { conversation: randomUUID(), workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const runAId = runA[0].runId;
    const runBTaskId = runB[0].taskId;
    const attA = store.startAttempt(runA[0].taskId).attemptId;
    store.complete(runA[0].taskId, attA, 'SUCCEEDED', 'done');

    // Cross-run targetTaskIds in requestReview rejected
    await assert.rejects(
      () => orch.requestReview(runAId, { targetTaskIds: [runBTaskId], agents: allAgents, allowedTeamIds: ['team-worker', 'team-reviewer'] }),
      err => err?.code === 'TASK_RUN_MISMATCH',
    );
    // Outsider reviewerAgentId rejected
    await assert.rejects(
      () => orch.requestReview(runAId, { reviewerAgentId: 'outsider-agent', agents: allAgents, allowedTeamIds: ['team-worker', 'team-reviewer'] }),
      err => err?.code === 'TEAM_BOUNDARY_VIOLATION',
    );
    // Dynamic requestReview without explicit reviewer picks ONLY inside frozen team (never outsider-agent despite its review role!)
    const { reviewTask: boundedRev } = await orch.requestReview(runAId, {
      agents: allAgents,
      allowedTeamIds: ['team-worker', 'team-reviewer'],
    });
    assert.equal(boundedRev.agentId, 'team-reviewer', 'Must pick independent reviewer inside frozen team, NOT outsider-agent');
    assert.equal(boundedRev.mode, 'read-only');

    // validateAdditionalTasks enforces orchestration plan constraints
    const frozenTeam = [workerInTeam, reviewerInTeam];
    assert.throws(
      () => validateAdditionalTasks({
        tasks: [{ id: 'bad_merge', agentId: 'team-worker', kind: 'merge', mode: 'read-only', objective: 'm', acceptance: 'm', dependsOn: [] }],
      }, ['a1'], frozenTeam, { orchestrationMode: true, requireReviewForWrites: true }),
      err => err?.code === 'ORCHESTRATION_PLAN_INVALID',
    );
    assert.throws(
      () => validateAdditionalTasks({
        tasks: [{ id: 'bad_outsider', agentId: 'outsider-agent', kind: 'execute', mode: 'read-only', objective: 'x', acceptance: 'x', dependsOn: [] }],
      }, ['a1'], frozenTeam, { orchestrationMode: true, requireReviewForWrites: true }),
      /Agent unavailable/,
    );
    assert.throws(
      () => validateAdditionalTasks({
        tasks: [{ id: 'unreviewed_w', agentId: 'team-worker', kind: 'execute', mode: 'workspace-write', objective: 'w', acceptance: 'w', dependsOn: [] }],
      }, ['a1'], frozenTeam, { orchestrationMode: true, requireReviewForWrites: true }),
      err => err?.code === 'ORCHESTRATION_PLAN_INVALID',
    );
    assert.throws(
      () => validateAdditionalTasks({
        tasks: [
          { id: 'plan_w', agentId: 'team-worker', kind: 'execute', mode: 'workspace-write', objective: 'w', acceptance: 'w', dependsOn: [] },
          { id: 'plan_r', agentId: 'team-reviewer', kind: 'review', mode: 'read-only', objective: 'r', acceptance: 'r', dependsOn: ['plan_w'] },
        ],
      }, ['a1'], frozenTeam, { orchestrationMode: true, enforceReadOnly: true, requireReviewForWrites: true }),
      err => err?.code === 'PLAN_MODE_WRITE_FORBIDDEN',
    );
    // Cross-run taskId in dispatch_parallel rejected at supervisor layer
    const crossRunModel = {
      specificationVersion: 'v2',
      provider: 'fixture',
      modelId: 'local-cross-run',
      supportedUrls: {},
      async doStream(options = {}) {
        const promptStr = JSON.stringify(options?.prompt ?? '');
        const alreadyTried = promptStr.includes('TASK_RUN_MISMATCH') || promptStr.includes('tool-result');
        const parts = !alreadyTried
          ? [{ type: 'tool-call', toolCallId: randomUUID(), toolName: 'dispatch_parallel', input: JSON.stringify({ taskIds: [runBTaskId] }) }]
          : [{ type: 'text-start', id: 't1' }, { type: 'text-delta', id: 't1', delta: '跨 run 派发已被拦截。' }, { type: 'text-end', id: 't1' }];
        return {
          stream: new ReadableStream({
            start(c) {
              for (const p of parts) c.enqueue(p);
              c.enqueue({ type: 'finish', finishReason: !alreadyTried ? 'tool-calls' : 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
              c.close();
            },
          }),
        };
      },
    };
    await superviseRun({
      runId: runAId,
      model: crossRunModel,
      teamIds: ['team-worker', 'team-reviewer'],
      store,
      orchestrator: orch,
      agents: allAgents,
      maxTurns: 1,
      timeoutMs: 15000,
    });
    assert.equal(store.get(runBTaskId).state, 'READY', 'Cross-run task in Run B must remain untouched');
  } finally {
    if (httpServer) await new Promise(resolve => httpServer.close(resolve));
    shutdownAllWorkers();
    store.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Real local Git worktree diff review -> bounded rework inheriting prior commit -> independent read-only re-review -> COMPLETED (main branch untouched)', { timeout: 90000 }, async () => {
  defaultAcpComplianceGuard.resetAll();
  const tmpDir = makeTempDir('orca-auto-gitdiff-');
  const repoDir = path.join(tmpDir, 'repo');
  const worktreeDir = path.join(tmpDir, 'worktrees');
  const workerTracePath = path.join(tmpDir, 'git-worker-trace.jsonl');
  const reviewerTracePath = path.join(tmpDir, 'git-reviewer-trace.jsonl');
  const leadTracePath = path.join(tmpDir, 'git-lead-trace.jsonl');
  const store = new TaskStore(path.join(tmpDir, 'test.sqlite'), {
    policy: { maxRepairRounds: 2, maxTasksPerRun: 12, autopilotMode: true, autoAcceptDelivery: true },
  });
  let autoSup = null;
  let turnQueue = null;
  try {
    execFileSync('git', ['init', '-b', 'main', repoDir]);
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@local']);
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
    writeFileSync(path.join(repoDir, 'README.md'), '# validator repo\n', 'utf8');
    execFileSync('git', ['-C', repoDir, 'add', '.']);
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
    const initialMainHead = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    const gitWorker = {
      ...makeWorkerAgent('git-impl', [], { mode: 'workspace-write', name: 'Git Worker' }),
      args: [gitDiffFixturePath, '--role=worker', '--vendor=git-impl', `--trace-file=${workerTracePath}`],
    };
    const gitReviewer = {
      ...makeWorkerAgent('git-rev', [], { mode: 'read-only', name: 'Git Reviewer' }),
      args: [gitDiffFixturePath, '--role=reviewer', '--vendor=git-rev', `--trace-file=${reviewerTracePath}`],
    };
    const agents = [gitWorker, gitReviewer];
    const orch = new Orchestrator(store, { getAgents: async () => agents, worktreeBaseDir: worktreeDir });
    autoSup = new OrchestrationAutoSupervisor({
      store,
      orchestrator: orch,
      getAgents: async () => agents,
      getTimeoutMs: () => 25000,
    });
    turnQueue = new TurnQueueCoordinator({
      store,
      orchestrator: orch,
      isAutoSupervisionPending: runId => autoSup.isPendingWake(runId),
      onTurnSettled: (cid, rid) => autoSup.onTurnSettled(cid, rid),
    });
    autoSup.setTurnQueue(turnQueue);

    const convId = randomUUID();
    const tasks = store.record('实现端口校验并真实 diff 审查返工', [
      { id: 'impl_port', agentId: 'git-impl', agent: 'Git Worker', kind: 'execute', mode: 'workspace-write', objective: '实现 src/validator.js 的 validatePort', acceptance: '校验 1..65535 整数端口', dependsOn: [] },
      { id: 'review_port', agentId: 'git-rev', agent: 'Git Reviewer', kind: 'review', mode: 'read-only', objective: '读取真实 diff 与工作区代码独立只读审查', acceptance: '输出 REVIEW_PASSED 或 REVIEW_FAILED', dependsOn: ['impl_port'] },
    ], null, { projectRoot: repoDir, conversation: convId, workflowMode: WORKFLOW_MODE_ORCHESTRATION });

    const runId = tasks[0].runId;
    const startRes = autoSup.startRun(runId, {
      teamIds: ['git-impl', 'git-rev'],
      model: makeAcpLeadModel(leadTracePath),
      maxTurns: 8,
      autopilotMode: true,
    });
    assert.equal(startRes.started, true);

    await waitForCondition(
      () => store.getRun(runId).status === 'COMPLETED' && !orch.isWorkflowRunning(runId),
      { timeoutMs: 60000, label: 'Real Git diff review -> rework -> re-review -> COMPLETED' },
    );

    const finalRun = store.getRun(runId);
    const implTask = finalRun.tasks.find(t => t.planKey === 'impl_port');
    const firstRev = finalRun.tasks.find(t => t.planKey === 'review_port');
    const repairTask = finalRun.tasks.find(t => t.kind === 'repair');
    const reReviewTask = finalRun.tasks.find(t => t.kind === 'review' && t.taskId !== firstRev.taskId);

    assert.ok(repairTask, 'Real defect in src/validator.js must trigger repair task');
    assert.ok(reReviewTask, 'Repair task must trigger independent read-only re-review');
    assert.equal(firstRev.acceptanceState, 'failed');
    assert.match(firstRev.result, /65535|Number\.isInteger/);
    assert.equal(repairTask.mode, 'workspace-write');
    assert.equal(repairTask.state, 'SUCCEEDED');
    assert.equal(reReviewTask.mode, 'read-only');
    assert.equal(reReviewTask.state, 'SUCCEEDED');
    assert.equal(reReviewTask.acceptanceState, 'passed');
    assert.equal(implTask.acceptanceState, 'passed');
    assert.equal(finalRun.repairRounds, 1);
    assert.equal(finalRun.approvals.length, 0, 'Must NOT auto-approve or auto-merge even with global autopilot=true');

    // Verify traces prove genuine file creation, inheritance of prior commit, and real diff/file inspection!
    const workerTraces = readFileSync(workerTracePath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(workerTraces.length, 2);
    assert.equal(workerTraces[0].phase, 'initial_write');
    assert.equal(workerTraces[1].phase, 'rework_fix');
    assert.equal(workerTraces[1].inheritedPriorCommit, true, 'Repair worktree MUST inherit prior commit src/validator.js');
    assert.equal(workerTraces[1].feedbackMentionsRange, true);

    const reviewerTraces = readFileSync(reviewerTracePath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(reviewerTraces.length, 2);
    assert.equal(reviewerTraces[0].hasReviewFormatInstruction, true, 'Initial native /orchestration review must receive verdict format instruction');
    assert.equal(reviewerTraces[1].hasReviewFormatInstruction, true, 'Re-review task must also receive verdict format instruction');
    assert.equal(reviewerTraces[0].hasValidatePort, true);
    assert.equal(reviewerTraces[0].hasUpperBound, false, 'Round 1 reviewer detected real missing upper bound from diff/file');
    assert.equal(reviewerTraces[1].hasModuleTag, true, 'Round 2 reviewer verified preserved MODULE_TAG from prior commit');
    assert.equal(reviewerTraces[1].hasUpperBound, true, 'Round 2 reviewer verified actual <= 65535 fix in diff/file');
    assert.equal(reviewerTraces[1].hasIntegerCheck, true);

    // Verify real repair worktree contains fixed file AND main branch is 100% untouched!
    const repairWs = finalRun.workspaces.find(w => w.taskId === repairTask.taskId);
    assert.ok(repairWs?.rootPath);
    const fixedOnWorktree = readFileSync(path.join(repairWs.rootPath, 'src/validator.js'), 'utf8');
    assert.match(fixedOnWorktree, /Number\.isInteger\(port\) && port >= 1 && port <= 65535/);
    assert.match(fixedOnWorktree, /MODULE_TAG = "v1-initial"/);

    const finalMainHead = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assert.equal(finalMainHead, initialMainHead, 'Main branch HEAD must NOT be modified');
    assert.equal(existsSync(path.join(repoDir, 'src/validator.js')), false, 'Main working tree must NOT contain unmerged src/validator.js');
    const mainStatus = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
    assert.equal(mainStatus, '', 'Main branch working tree must remain completely clean');
  } finally {
    autoSup?.destroy();
    turnQueue?.destroy();
    shutdownAllWorkers();
    store.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Manual orchestration review evaluation settles COMPLETED when all DAG gates pass, gives clear notice on ambiguous review, and never auto-dispatches/approves/merges', { timeout: 60000 }, async () => {
  defaultAcpComplianceGuard.resetAll();
  const tmpDir = makeTempDir('orca-manual-eval-');
  const revTracePath = path.join(tmpDir, 'review-q-trace.json');
  const store = new TaskStore(':memory:');
  try {
    // Part A: Memory-store reproduction — manual review SUCCEEDED (acceptanceState=pending) -> evaluateReviewOutcome(..., { settleIfComplete: true }) -> COMPLETED
    const convPass = randomUUID();
    const passTasks = store.record('手动应用审查通过收口', [
      { id: 'impl_a', agentId: 'w1', agent: 'W1', kind: 'execute', mode: 'workspace-write', objective: '写代码', acceptance: '完成', dependsOn: [] },
      { id: 'rev_a', agentId: 'r1', agent: 'R1', kind: 'review', mode: 'read-only', objective: '只读审查', acceptance: '输出明确结论', dependsOn: ['impl_a'] },
    ], null, { conversation: convPass, workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const passRunId = passTasks[0].runId;
    const implA = passTasks.find(t => t.planKey === 'impl_a');
    const revA = passTasks.find(t => t.planKey === 'rev_a');
    const attImpl = store.startAttempt(implA.taskId).attemptId;
    store.complete(implA.taskId, attImpl, 'SUCCEEDED', 'done');
    const attRev = store.startAttempt(revA.taskId).attemptId;
    store.complete(revA.taskId, attRev, 'SUCCEEDED', 'REVIEW_PASSED: 改动与测试全部符合预期。');

    // Before manual apply: acceptanceState is pending, run is ACTIVE
    assert.equal(store.get(revA.taskId).acceptanceState, 'pending');
    assert.equal(store.getRun(passRunId).status, 'ACTIVE');

    const orch = new Orchestrator(store, { getAgents: async () => [] });
    const evalPass = orch.evaluateReviewOutcome(revA.taskId, {
      strictVerdict: true,
      createReReview: true,
      settleIfComplete: true,
    });
    assert.equal(evalPass.passed, true);
    assert.equal(evalPass.runCompleted, true);
    assert.equal(evalPass.runStatus, 'COMPLETED');
    assert.equal(store.getRun(passRunId).status, 'COMPLETED');
    assert.equal(store.getRun(passRunId).approvals.length, 0);
    assert.equal(store.get(implA.taskId).acceptanceState, 'passed');
    assert.equal(store.get(revA.taskId).acceptanceState, 'passed');

    // Part B: Ambiguous manual review -> clear Chinese reason, stays ACTIVE, zero repair/dispatch/merge
    const ambTasks = store.record('手动应用含糊审查提示', [
      { id: 'impl_b', agentId: 'w1', agent: 'W1', kind: 'execute', mode: 'workspace-write', objective: '写代码', acceptance: '完成', dependsOn: [] },
      { id: 'rev_b', agentId: 'r1', agent: 'R1', kind: 'review', mode: 'read-only', objective: '只读审查', acceptance: '输出明确结论', dependsOn: ['impl_b'] },
    ], null, { conversation: randomUUID(), workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const ambRunId = ambTasks[0].runId;
    const implB = ambTasks.find(t => t.planKey === 'impl_b');
    const revB = ambTasks.find(t => t.planKey === 'rev_b');
    store.complete(implB.taskId, store.startAttempt(implB.taskId).attemptId, 'SUCCEEDED', 'done');
    store.complete(revB.taskId, store.startAttempt(revB.taskId).attemptId, 'SUCCEEDED', '审查通过了吗？还需要补充证据。');

    const evalAmb = orch.evaluateReviewOutcome(revB.taskId, {
      strictVerdict: true,
      createReReview: true,
      settleIfComplete: true,
    });
    assert.equal(evalAmb.passed, false);
    assert.equal(evalAmb.ambiguous, true);
    assert.equal(evalAmb.runCompleted, false);
    assert.equal(evalAmb.runStatus, 'ACTIVE');
    assert.match(evalAmb.reason, /人工确认/);
    assert.equal(store.getRun(ambRunId).status, 'ACTIVE');
    assert.equal(store.getRun(ambRunId).tasks.length, 2, 'Ambiguous review must NOT create repair tasks');
    assert.equal(store.getRun(ambRunId).approvals.length, 0);

    // Part C: Live ACP review subtask asking a question -> continuation prompt includes ORCHESTRATION_REVIEW_VERDICT_INSTRUCTION!
    const revWithQuestion = makeWorkerAgent('rev-q', [
      '--ask-question=是否需要校验空数组边界？',
      `--trace-file=${revTracePath}`,
    ], { mode: 'read-only', name: 'Question Reviewer' });
    const orchQ = new Orchestrator(store, { getAgents: async () => [revWithQuestion] });
    const qTasks = store.record('审查提问续跑携带格式协议', [
      { id: 'rev_q', agentId: 'rev-q', agent: 'Question Reviewer', kind: 'review', mode: 'read-only', objective: '只读审查', acceptance: '输出结论', dependsOn: [] },
    ], null, { conversation: randomUUID(), workflowMode: WORKFLOW_MODE_ORCHESTRATION });
    const qRunId = qTasks[0].runId;
    const revQId = qTasks[0].taskId;
    await orchQ.dispatchTask(revQId, { agents: [revWithQuestion] });
    const qPending = await waitForCondition(
      () => store.listTaskQuestions(qRunId, { status: 'pending' })[0] || null,
      { label: 'reviewer task question pending' },
    );
    orchQ.answerTaskQuestion({ questionId: qPending.id, answer: '需要校验', conversationId: store.getRun(qRunId).conversationId });
    await orchQ.awaitTasks([revQId], { timeoutMs: 20000 });
    const trace = JSON.parse(readFileSync(revTracePath, 'utf8'));
    assert.equal(trace.turns.length, 2);
    assert.ok(trace.turns[0].prompt.includes('独立只读审查结论格式'), 'Initial review prompt must include verdict format protocol');
    assert.ok(trace.turns[1].prompt.includes('用户对上述提问的答复'), 'Turn 2 must be continuation prompt on same session');
    assert.ok(trace.turns[1].prompt.includes('独立只读审查结论格式'), 'Review question continuation prompt must also include verdict format protocol');
  } finally {
    shutdownAllWorkers();
    store.db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
