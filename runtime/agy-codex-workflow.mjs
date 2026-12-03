import { extractJsonObject } from './acp-supervisor.mjs';
import { redactText } from './policy.mjs';
import { runWorkspaceTests } from './test-runner.mjs';
import {
  inspectRepository,
  createDetachedVerificationWorktree,
  removeVerificationWorktree,
} from './workspace.mjs';

export const WORKFLOW_MODE_AGY_CODEX = 'agy_codex_accept';
export const DEFAULT_MAX_AGY_CODEX_ROUNDS = 4;

const VALID_VERDICTS = new Set(['passed', 'changes_requested', 'blocked']);

function extractLastJsonCandidate(rawText) {
  const text = String(rawText ?? '');
  if (!text.trim()) return null;

  const fencedMatches = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(fencedMatches[i][1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.verdict) {
        return parsed;
      }
    } catch {}
  }

  for (let idx = text.lastIndexOf('{'); idx !== -1; idx = text.lastIndexOf('{', idx - 1)) {
    const slice = text.slice(idx);
    try {
      const parsed = JSON.parse(slice);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.verdict) {
        return parsed;
      }
    } catch {}
    const obj = extractJsonObject(slice);
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && obj.verdict) {
      return obj;
    }
  }

  const fallback = extractJsonObject(text);
  if (fallback && typeof fallback === 'object' && !Array.isArray(fallback)) {
    return fallback;
  }
  return null;
}

function normalizeExecutedChecks(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter(item => item && typeof item === 'object')
    .slice(0, 32)
    .map(item => ({
      name: redactText(String(item.name || item.command || '验证检查').trim().slice(0, 160)),
      command: redactText(String(item.command || '').trim().slice(0, 300)),
      ok: Boolean(item.ok),
      exitCode: Number.isInteger(item.exitCode) ? item.exitCode : (item.ok ? 0 : 1),
      summary: redactText(String(item.summary || '').trim().slice(0, 1200)),
      isPriorFailureRerun: Boolean(item.isPriorFailureRerun),
    }));
}

function normalizeFailingCases(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter(item => item && typeof item === 'object')
    .slice(0, 32)
    .map(item => ({
      name: redactText(String(item.name || '失败用例').trim().slice(0, 200)),
      command: redactText(String(item.command || '').trim().slice(0, 300)),
      expected: redactText(String(item.expected || '').trim().slice(0, 1000)),
      actual: redactText(String(item.actual || '').trim().slice(0, 1000)),
      reproSteps: redactText(String(item.reproSteps || item.repro || '').trim().slice(0, 2000)),
    }));
}

/**
 * Strictly parse Codex's independent verification output into one of:
 * `passed` | `changes_requested` | `blocked`.
 * Applies a consistency guard so failed checks/cases can never silently pass.
 */
export function parseVerificationVerdict(rawText, { taskState = 'SUCCEEDED', taskError = null } = {}) {
  if (taskState !== 'SUCCEEDED') {
    const cleanErr = redactText(String(taskError || `Codex 验收任务未能完成（状态：${taskState}）`).trim().slice(0, 2000));
    return {
      verdict: 'blocked',
      blockingReason: cleanErr,
      summary: 'Codex 独立验收执行中断或失败',
      feedback: '',
      executedChecks: [],
      failingCases: [],
      reproEvidence: '',
    };
  }

  const parsed = extractLastJsonCandidate(rawText);
  const rawVerdict = String(parsed?.verdict || '').trim().toLowerCase();
  if (!parsed || !VALID_VERDICTS.has(rawVerdict)) {
    return {
      verdict: 'blocked',
      blockingReason: 'Codex 未输出符合格式的结构化验收结论，请核查输出后点击重试验收',
      summary: redactText(String(rawText || '').trim().slice(0, 300)) || '未输出结构化 JSON 结论',
      feedback: '',
      executedChecks: [],
      failingCases: [],
      reproEvidence: '',
    };
  }

  let verdict = rawVerdict;
  const executedChecks = normalizeExecutedChecks(parsed.executedChecks);
  const failingCases = normalizeFailingCases(parsed.failingCases);
  let feedback = redactText(String(parsed.feedback || '').trim().slice(0, 4000));
  let summary = redactText(String(parsed.summary || '').trim().slice(0, 1000));
  const blockingReason = redactText(String(parsed.blockingReason || parsed.blocking_reason || '').trim().slice(0, 2000));
  let reproEvidence = redactText(String(parsed.reproEvidence || parsed.repro_evidence || '').trim().slice(0, 8000));

  const failedChecks = executedChecks.filter(c => c.ok === false);
  if (verdict === 'passed' && (failingCases.length > 0 || failedChecks.length > 0)) {
    verdict = 'changes_requested';
    const reasons = [
      ...failingCases.map(f => `${f.name}: 预期 ${f.expected || '满足标准'}，实际 ${f.actual || '未通过'}`),
      ...failedChecks.map(c => `${c.name} (${c.command || '检查'}) 未通过: ${c.summary || `exit ${c.exitCode}`}`),
    ];
    if (!feedback) {
      feedback = `检查未通过，无法验收通过：${reasons.join('；')}`;
    }
    if (!summary) {
      summary = '存在未通过的验证检查或失败用例，退回继续修复';
    }
  }

  if (verdict === 'changes_requested' && !feedback) {
    feedback = failingCases.length
      ? failingCases.map(f => `[${f.name}] ${f.actual || f.reproSteps || '未满足验收标准'}`).join('\n')
      : (summary || 'Codex 独立验收发现缺陷，请按复现记录修复');
  }

  if (verdict === 'blocked' && !blockingReason) {
    return {
      verdict: 'blocked',
      blockingReason: summary || 'Codex 报告验收受阻，未说明具体阻塞原因',
      summary: summary || '验收受阻',
      feedback,
      executedChecks,
      failingCases,
      reproEvidence,
    };
  }

  if (!reproEvidence && failingCases.length > 0) {
    reproEvidence = failingCases
      .map(f => [
        `用例: ${f.name}`,
        f.command ? `命令: ${f.command}` : null,
        f.expected ? `预期: ${f.expected}` : null,
        f.actual ? `实际: ${f.actual}` : null,
        f.reproSteps ? `复现: ${f.reproSteps}` : null,
      ].filter(Boolean).join('\n'))
      .join('\n---\n')
      .slice(0, 8000);
  }

  return {
    verdict,
    summary: summary || (verdict === 'passed' ? 'Codex 独立验收通过' : verdict === 'blocked' ? blockingReason : '需要修改'),
    feedback,
    blockingReason,
    executedChecks,
    failingCases,
    reproEvidence,
  };
}

export function buildExecutorPrompt({ session, roundNo, priorHandoff = null, guidanceList = [] }) {
  const sections = [
    `# 反重力开发任务（第 ${roundNo} 轮）`,
    `- **工作 ID**: ${session.workId}`,
    `- **轮次**: 第 ${roundNo} 轮`,
    `- **原始需求**:\n${session.originalGoal}`,
  ];

  if (session.acceptanceCriteria && session.acceptanceCriteria.trim()) {
    sections.push(`## 明确验收标准\n${session.acceptanceCriteria.trim()}`);
  }

  if (roundNo > 1 && priorHandoff) {
    sections.push([
      `## 上一轮（第 ${priorHandoff.roundNo} 轮）Codex 独立验收反馈（必须全部修复）`,
      `- **待修复基线提交**: \`${priorHandoff.candidateCommit || priorHandoff.baseCommit || 'HEAD'}\``,
      `- **缺陷说明**: ${priorHandoff.verdictFeedback || priorHandoff.verdictSummary || '未通过验收'}`,
    ].join('\n'));

    if (priorHandoff.failingCases?.length) {
      const caseLines = priorHandoff.failingCases.map((fc, i) => [
        `${i + 1}. **${fc.name}**`,
        fc.command ? `   - 复现命令: \`${fc.command}\`` : null,
        fc.expected ? `   - 预期: ${fc.expected}` : null,
        fc.actual ? `   - 实际: ${fc.actual}` : null,
        fc.reproSteps ? `   - 复现步骤: ${fc.reproSteps}` : null,
      ].filter(Boolean).join('\n'));
      sections.push(`### Codex 失败用例列表\n${caseLines.join('\n')}`);
    }

    if (priorHandoff.reproEvidence) {
      sections.push(`### Codex 复现证据\n\`\`\`\n${priorHandoff.reproEvidence.slice(0, 3500)}\n\`\`\``);
    }
  }

  const activeGuidance = (guidanceList || []).filter(g => g?.content);
  if (activeGuidance.length > 0) {
    sections.push(`## 用户补充引导\n${activeGuidance.map((g, idx) => `${idx + 1}. ${g.content}`).join('\n')}`);
  }

  sections.push([
    '## 执行要求',
    '1. 仅在当前分配的隔离 Git 工作区目录内修改代码与测试文件，严禁修改工作区外路径或执行 `git push`。',
    '2. 确保实现满足「原始需求」以及所有明确列出的边界条件与验收标准（必要时同步补充或完善自动化测试）。',
    '3. 在当前工作区运行项目测试确认通过后，清晰总结改动文件、测试命令与验证结果。',
  ].join('\n'));

  return sections.join('\n\n');
}

export function buildVerifierPrompt({ handoff, priorHandoff = null, guidanceList = [] }) {
  const sections = [
    `# Codex 独立验收任务（第 ${handoff.roundNo} 轮）`,
    [
      `- **工作 ID**: ${handoff.workId}`,
      `- **当前轮次**: 第 ${handoff.roundNo} 轮`,
      `- **基线提交 (Base)**: \`${handoff.baseCommit || 'N/A'}\``,
      `- **待验收提交 (Candidate)**: \`${handoff.candidateCommit || 'HEAD'}\`（当前工作区已独立检出该提交）`,
      `- **开发分支**: \`${handoff.branch || 'detached'}\``,
    ].join('\n'),
    `## 原始需求\n${handoff.originalGoal}`,
  ];

  if (handoff.acceptanceCriteria && handoff.acceptanceCriteria.trim()) {
    sections.push(`## 验收标准\n${handoff.acceptanceCriteria.trim()}`);
  }

  if (handoff.roundNo > 1 && (handoff.priorFailedChecks?.length || priorHandoff?.failingCases?.length)) {
    const items = [];
    for (const fc of (priorHandoff?.failingCases || [])) {
      items.push(`- [上一轮失败用例] **${fc.name}**${fc.command ? ` | 建议命令: \`${fc.command}\`` : ''}${fc.expected ? ` | 预期: ${fc.expected}` : ''}${fc.actual ? ` | 上次实际: ${fc.actual}` : ''}`);
    }
    for (const chk of (handoff.priorFailedChecks || [])) {
      if (chk.ok === false) {
        items.push(`- [上一轮失败检查] **${chk.name}**${chk.command ? ` (\`${chk.command}\`)` : ''}: ${chk.summary || '未通过'}`);
      }
    }
    sections.push([
      `## 【重要 · 第 ${handoff.roundNo} 轮复验优先级】`,
      '请**优先在当前独立检出的工作区重跑上一轮失败用例**，并在返回 JSON 的 `executedChecks` 中对这些复验检查标记 `"isPriorFailureRerun": true`，然后再验证整体功能与已有测试是否回归：',
      ...items,
    ].join('\n'));
  }

  if (handoff.diffSummary || handoff.diffContent) {
    sections.push([
      '## 反重力本轮代码变更 (Diff)',
      handoff.diffSummary ? `变更摘要:\n\`\`\`\n${handoff.diffSummary}\n\`\`\`` : null,
      handoff.diffContent ? `Diff 详情（节选）:\n\`\`\`diff\n${String(handoff.diffContent).slice(0, 6000)}\n\`\`\`` : null,
    ].filter(Boolean).join('\n'));
  }

  if (handoff.executorTest) {
    const t = handoff.executorTest;
    sections.push([
      '## 执行者（反重力）测试记录（仅供参考，必须由你在本工作区独立复核）',
      `- 命令: \`${t.command || '项目测试'}\``,
      `- 结果: ${t.ok ? '通过' : '未通过'} (exitCode=${t.exitCode ?? 'N/A'})`,
      t.output ? `\`\`\`\n${String(t.output).slice(0, 2000)}\n\`\`\`` : null,
    ].filter(Boolean).join('\n'));
  }

  const activeGuidance = (guidanceList || []).filter(g => g?.content);
  if (activeGuidance.length > 0) {
    sections.push(`## 用户补充引导\n${activeGuidance.map((g, idx) => `${idx + 1}. ${g.content}`).join('\n')}`);
  }

  sections.push([
    '## 独立验收职责与行为规范',
    '1. 你正处于**独立检出的同一待验收提交工作区**，与开发者的工作区完全隔离；严禁执行 `git push`。',
    '2. 请务必在当前工作区实际运行测试和边界复现检查（例如 `npm test` 以及针对需求明确边界条件的 `node -e` / `node --test` 验证），不要只读代码猜结论，也不能只看现有测试是否全绿。',
    '3. 若你在独立验证时写了临时复现脚本，仅用于本地复现取证；**不要修复产品代码或替开发者提交修复**——发现任何不符合需求或边界的问题时，务必返回 `"verdict": "changes_requested"` 交回反重力修复。',
    '4. 仅当环境权限/依赖缺失/命令无法执行导致无法给出肯定或否定结论时，返回 `"verdict": "blocked"` 并填写具体 `blockingReason`。',
    '5. 回复末尾必须附带以下严格 JSON 代码块（仅保留有效 JSON）：',
    '```json',
    '{',
    '  "verdict": "passed",',
    '  "summary": "简明总结本轮独立验收结论",',
    '  "feedback": "若为 changes_requested，清晰列出每个缺陷、复现步骤与修复要求；passed 时写简要通过说明",',
    '  "blockingReason": "若为 blocked，说明实际阻塞原因；否则留空字符串",',
    '  "executedChecks": [',
    '    { "name": "检查项名称", "command": "实际执行的命令", "ok": true, "exitCode": 0, "summary": "实际输出关键摘要", "isPriorFailureRerun": false }',
    '  ],',
    '  "failingCases": [',
    '    { "name": "失败用例名", "command": "复现命令", "expected": "需求预期", "actual": "实际表现/报错", "reproSteps": "复现输入与输出详情" }',
    '  ],',
    '  "reproEvidence": "真实复现命令与关键输出结果"',
    '}',
    '```',
  ].join('\n'));

  return sections.join('\n\n');
}

function buildFeedbackFromVerdict(parsed, roundNo) {
  const parts = [];
  if (parsed.feedback) parts.push(parsed.feedback);
  else if (parsed.summary) parts.push(parsed.summary);

  if (parsed.failingCases?.length) {
    parts.push(
      '失败用例：\n' +
        parsed.failingCases
          .map(fc => `- ${fc.name}${fc.command ? ` (${fc.command})` : ''}: 预期「${fc.expected || '符合标准'}」，实际「${fc.actual || '失败'}」`)
          .join('\n'),
    );
  }
  if (parsed.reproEvidence) {
    parts.push(`复现证据：\n${parsed.reproEvidence.slice(0, 1500)}`);
  }
  const combined = parts.join('\n\n').trim();
  return combined || `Codex 第 ${roundNo} 轮独立验收未通过，请修复后重新交付`;
}

function resolveSessionModeForProfile(profile, role) {
  if (!profile) return null;
  if (profile.driverKind === 'antigravity-acp') return 'auto';
  if (profile.driverKind === 'codex-acp') {
    return role === 'verifier' ? 'workspace-write' : 'workspace-write';
  }
  return null;
}

/**
 * Stateful host coordinator for optional workflow mode:
 * 「反重力开发 · Codex 独立验收」 (`agy_codex_accept`).
 */
export class AgyCodexWorkflowRunner {
  constructor({ store, orchestrator }) {
    if (!store) throw new Error('AgyCodexWorkflowRunner requires TaskStore');
    if (!orchestrator) throw new Error('AgyCodexWorkflowRunner requires Orchestrator');
    this.store = store;
    this.orchestrator = orchestrator;
    this.activeLoops = new Map();
    this.runToWorkId = new Map();
  }

  isWorkRunning(workId) {
    return this.activeLoops.has(workId);
  }

  isRunRunning(runId) {
    const workId = this.runToWorkId.get(runId);
    return Boolean(workId && this.activeLoops.has(workId));
  }

  async #resolveDrivers({ executorAgentId = 'antigravity', verifierAgentId = 'codex', agents = null } = {}) {
    const allAgents = agents ?? await this.orchestrator.getAgents();
    const executor = allAgents.find(a => a.id === executorAgentId && a.canExecute) || null;
    const verifier = allAgents.find(a => a.id === verifierAgentId && a.canExecute) || null;
    const missing = [];
    if (!executor) missing.push(`开发驱动 ${executorAgentId} (Antigravity)`);
    if (!verifier) missing.push(`验收驱动 ${verifierAgentId} (Codex)`);
    if (missing.length > 0) {
      const err = new Error(`「反重力开发 · Codex 独立验收」模式需要真实可用驱动，当前不可用：${missing.join('、')}`);
      err.code = 'WORKFLOW_DRIVER_UNAVAILABLE';
      err.missingDrivers = missing;
      throw err;
    }
    return { allAgents, executor, verifier };
  }

  async start({
    goal,
    acceptanceCriteria = '',
    conversationId = null,
    projectRoot = null,
    request = null,
    mentions = [],
    budget = null,
    skipUserMessage = false,
    userMessageId = null,
    maxRounds = DEFAULT_MAX_AGY_CODEX_ROUNDS,
    testCommand = null,
    targetBranch = null,
    executorAgentId = 'antigravity',
    verifierAgentId = 'codex',
    agents = null,
    autoStart = true,
  } = {}) {
    if (!goal || typeof goal !== 'string' || !goal.trim()) {
      throw new Error('WORKFLOW_GOAL_REQUIRED');
    }
    const cleanGoal = goal.trim();
    const repo = await inspectRepository(projectRoot).catch(() => ({ isGit: false, headCommit: null }));
    if (!repo.isGit || !repo.rootPath || !repo.headCommit) {
      const err = new Error('「反重力开发 · Codex 独立验收」模式需要包含至少一次初始提交的 Git 仓库工作空间');
      err.code = 'WORKFLOW_GIT_REQUIRED';
      throw err;
    }

    const { allAgents, executor, verifier } = await this.#resolveDrivers({
      executorAgentId,
      verifierAgentId,
      agents,
    });

    const effectiveTargetBranch = targetBranch || repo.branch || 'main';
    const plan = [{
      id: 'dev-r1',
      agentId: executor.id,
      agent: executor.name || executor.id,
      roleId: 'backend',
      roleName: '反重力开发',
      kind: 'execute',
      mode: 'workspace-write',
      objective: cleanGoal.slice(0, 600),
      acceptance: acceptanceCriteria?.trim() || '满足需求与全部验收标准，并由 Codex 独立检出复核通过',
      dependsOn: [],
      baseCommit: repo.headCommit,
    }];

    const recorded = this.store.record(cleanGoal, plan, request, {
      conversation: conversationId,
      mentions,
      projectRoot: repo.rootPath,
      budget: budget ?? this.store.policy,
      workflowMode: WORKFLOW_MODE_AGY_CODEX,
      skipUserMessage,
      skipPlanMessage: true,
      userMessageId,
    });
    const runId = recorded[0]?.runId;
    const workId = runId;

    const workflowSession = this.store.createWorkflowSession({
      workId,
      conversationId,
      mode: WORKFLOW_MODE_AGY_CODEX,
      projectRoot: repo.rootPath,
      originalGoal: cleanGoal,
      acceptanceCriteria: acceptanceCriteria || '',
      executorAgentId: executor.id,
      verifierAgentId: verifier.id,
      currentRunId: runId,
      currentRoundNo: 1,
      phase: 'developing',
      ownerRole: 'executor',
      ownerLabel: `反重力开发 (${executor.name || executor.id})`,
      nextStep: '反重力正在第 1 轮开发实现，完成后将自动生成交接记录交给 Codex 独立验收',
      maxRounds,
      testCommand,
      targetBranch: effectiveTargetBranch,
    });

    let loopPromise = null;
    if (autoStart) {
      loopPromise = this.runLoop(workId, { agents: allAgents });
    }

    return {
      workId,
      runId,
      tasks: recorded,
      workflowSession,
      loopPromise,
    };
  }

  runLoop(workId, options = {}) {
    if (!workId) throw new Error('WORK_ID_REQUIRED');
    if (this.activeLoops.has(workId)) {
      return this.activeLoops.get(workId);
    }
    const promise = this.#executeLoop(workId, options)
      .finally(() => {
        this.activeLoops.delete(workId);
        for (const [rId, wId] of this.runToWorkId.entries()) {
          if (wId === workId) this.runToWorkId.delete(rId);
        }
      });
    this.activeLoops.set(workId, promise);
    return promise;
  }

  async #executeLoop(workId, options = {}) {
    const timeoutMs = options.timeoutMs ?? Math.max(this.orchestrator.taskTimeoutMs ?? 300000, 300000);
    const { allAgents, executor, verifier } = await this.#resolveDrivers({
      executorAgentId: this.store.getWorkflowSession(workId)?.executorAgentId || 'antigravity',
      verifierAgentId: this.store.getWorkflowSession(workId)?.verifierAgentId || 'codex',
      agents: options.agents,
    });

    while (true) {
      const session = this.store.getWorkflowSession(workId);
      if (!session || session.paused) return session;
      if (['completed', 'waiting_user_confirmation', 'blocked'].includes(session.phase)) {
        return session;
      }

      const runId = session.currentRunId || workId;
      const roundNo = Number(session.currentRoundNo || 1);
      this.runToWorkId.set(runId, workId);

      const allHandoffs = this.store.listHandoffsForWork(workId, { includeArtifacts: true });
      const priorHandoff = roundNo > 1
        ? (allHandoffs.find(h => h.roundNo === roundNo - 1) || allHandoffs[allHandoffs.length - 1] || null)
        : null;

      // Phase A: Developing or Reworking via Executor (Antigravity)
      if (session.phase === 'developing' || session.phase === 'reworking') {
        const runDetail = this.store.getRun(runId);
        const execTask = [...runDetail.tasks].reverse().find(t => ['execute', 'repair'].includes(t.kind)) || runDetail.tasks[0];
        if (!execTask) {
          return this.store.updateWorkflowSession(workId, {
            phase: 'blocked',
            blockingReason: `第 ${roundNo} 轮缺少可执行开发任务`,
            ownerRole: 'user',
            ownerLabel: '流程受阻',
            nextStep: '请核查任务状态后重试或新建对话',
          });
        }

        if (execTask.state === 'READY' || execTask.state === 'BLOCKED') {
          const baseCommit = roundNo > 1 && priorHandoff?.candidateCommit
            ? priorHandoff.candidateCommit
            : (execTask.baseCommit || (await inspectRepository(session.projectRoot)).headCommit);
          const unappliedGuidance = (session.userGuidance || []).filter(g => !g.appliedInRound);
          const promptText = buildExecutorPrompt({
            session,
            roundNo,
            priorHandoff,
            guidanceList: session.userGuidance || [],
          });

          this.store.updateWorkflowSession(workId, {
            ownerRole: 'executor',
            ownerLabel: `反重力开发 (${executor.name || executor.id})`,
            nextStep: roundNo > 1
              ? `反重力正在根据第 ${priorHandoff?.roundNo || roundNo - 1} 轮反馈修复并提交第 ${roundNo} 轮代码`
              : '反重力正在开发实现并提交第 1 轮代码',
          });

          await this.orchestrator.dispatchTask(execTask.taskId, {
            agents: allAgents,
            promptText,
            baseCommit,
            projectRoot: session.projectRoot,
            sessionMode: resolveSessionModeForProfile(executor, 'executor'),
            autoApprovePermissions: true,
            timeoutMs,
          });
          if (unappliedGuidance.length > 0) {
            this.store.markWorkflowGuidanceApplied(
              workId,
              unappliedGuidance.map(g => g.id),
              { roundNo, stage: roundNo > 1 ? 'reworking' : 'developing' },
            );
            if (refreshedSession.conversationId) {
              this.store.markCheckpointSteersAppliedForWorkflow({
                conversationId: refreshedSession.conversationId,
                workId,
                roundNo,
                stage: roundNo > 1 ? 'reworking' : 'developing',
                targetAgentId: executor.id || null,
                targetAgentName: executor.name || executor.id || '反重力',
              });
            }
          }
          await this.orchestrator.awaitTasks([execTask.taskId], { timeoutMs });
        } else if (['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED', 'WAITING_APPROVAL'].includes(execTask.state)) {
          await this.orchestrator.awaitTasks([execTask.taskId], { timeoutMs });
        }

        const refreshedSession = this.store.getWorkflowSession(workId);
        if (!refreshedSession || refreshedSession.paused) return refreshedSession;

        const postExecTask = this.store.get(execTask.taskId);
        if (postExecTask.state === 'CANCELLED') {
          return this.store.updateWorkflowSession(workId, {
            paused: true,
            pauseReason: '开发任务已取消',
            ownerRole: 'user',
            ownerLabel: '已暂停',
            nextStep: '任务已取消，可点击「继续流程」或补充引导',
          });
        }
        if (postExecTask.state !== 'SUCCEEDED') {
          return this.store.updateWorkflowSession(workId, {
            phase: 'blocked',
            blockingReason: postExecTask.result || `第 ${roundNo} 轮开发执行失败（${postExecTask.state}）`,
            ownerRole: 'user',
            ownerLabel: '开发执行受阻',
            nextStep: '查看反重力执行输出后可补充引导并重试',
          });
        }

        const postExecRun = this.store.getRun(runId);
        const execWs = [...(postExecRun.workspaces || [])].reverse().find(w =>
          w.taskId === execTask.taskId && !String(w.status || '').startsWith('VERIFICATION'),
        ) || [...(postExecRun.workspaces || [])].reverse().find(w =>
          !String(w.status || '').startsWith('VERIFICATION'),
        ) || null;
        const execDiffArt = [...(postExecRun.artifacts || [])].reverse().find(a =>
          a.taskId === execTask.taskId && a.kind === 'git_diff',
        ) || [...(postExecRun.artifacts || [])].reverse().find(a => a.kind === 'git_diff') || null;

        let execTestRes = null;
        if (execWs?.rootPath) {
          try {
            execTestRes = await runWorkspaceTests({
              cwd: execWs.rootPath,
              command: refreshedSession.testCommand || null,
              store: this.store,
              runId,
              taskId: execTask.taskId,
              workspaceId: execWs.id,
              branch: execWs.branch ?? null,
              headCommit: execWs.headCommit ?? null,
            });
          } catch (testErr) {
            execTestRes = {
              ok: false,
              skipped: false,
              exitCode: 1,
              command: refreshedSession.testCommand || 'npm test',
              output: testErr?.message || '运行执行者测试失败',
              artifact: null,
            };
          }
        }

        const repoHeadFallback = (await inspectRepository(refreshedSession.projectRoot)).headCommit;
        const candidateCommit = execWs?.headCommit || execDiffArt?.metadata?.headCommit || repoHeadFallback;
        const baseCommit = execWs?.baseCommit || priorHandoff?.candidateCommit || repoHeadFallback;
        const branch = execWs?.branch || execDiffArt?.metadata?.branch || null;
        const diffSummary = execDiffArt?.metadata?.diffSummary || execWs?.diffSummary || '已完成本轮提交';

        const delivery = this.store.ensureDeliveryForRun(runId, {
          branch,
          commitSha: candidateCommit,
          diffArtifactId: execDiffArt?.id ?? null,
          testArtifactId: execTestRes?.artifact?.id ?? null,
          summary: `第 ${roundNo} 轮反重力开发已提交 (${String(candidateCommit || '').slice(0, 8)}) · ${diffSummary}`,
        });

        const executorTestSummary = execTestRes
          ? {
              artifactId: execTestRes.artifact?.id ?? null,
              ok: Boolean(execTestRes.ok),
              skipped: Boolean(execTestRes.skipped),
              command: execTestRes.command || '',
              exitCode: execTestRes.exitCode ?? null,
              durationMs: execTestRes.durationMs ?? null,
              output: execTestRes.output || '',
            }
          : null;

        const priorFailedChecks = priorHandoff
          ? [
              ...(priorHandoff.executedChecks || []).filter(c => c.ok === false),
              ...((priorHandoff.failingCases || []).map(fc => ({
                name: fc.name,
                command: fc.command,
                ok: false,
                summary: fc.actual || fc.expected || fc.reproSteps || '',
              }))),
            ]
          : [];

        this.store.upsertHandoff({
          workId,
          runId,
          deliveryId: delivery.id,
          conversationId: refreshedSession.conversationId,
          roundNo,
          originalGoal: refreshedSession.originalGoal,
          acceptanceCriteria: refreshedSession.acceptanceCriteria,
          baseCommit,
          candidateCommit,
          branch,
          diffArtifactId: execDiffArt?.id ?? null,
          diffSummary,
          executorAgentId: executor.id,
          executorTaskId: execTask.taskId,
          executorTestArtifactId: execTestRes?.artifact?.id ?? null,
          executorTest: executorTestSummary,
          priorFailedChecks,
          priorFeedback: priorHandoff?.verdictFeedback ?? null,
          userGuidance: refreshedSession.userGuidance || [],
          verifierAgentId: verifier.id,
          verdict: 'pending',
        });

        this.store.updateWorkflowSession(workId, {
          phase: 'handoff_ready',
          ownerRole: 'verifier',
          ownerLabel: `Codex 独立验收 (${verifier.name || verifier.id})`,
          nextStep: roundNo > 1
            ? `Codex 将独立检出第 ${roundNo} 轮提交 ${String(candidateCommit || '').slice(0, 8)}，优先重跑上一轮失败用例`
            : `Codex 将独立检出第 1 轮提交 ${String(candidateCommit || '').slice(0, 8)} 并运行独立验收`,
          blockingReason: null,
        });

        if (refreshedSession.conversationId) {
          this.store.addMessage({
            conversationId: refreshedSession.conversationId,
            runId,
            role: 'assistant',
            content: [
              `📦 第 ${roundNo} 轮交接已就绪（提交 \`${String(candidateCommit || '').slice(0, 8)}\`），正在交由 Codex 在独立工作区检出验收。`,
              executorTestSummary?.command
                ? `- 反重力自测：${executorTestSummary.ok ? '✓ 通过' : '× 未通过'}（\`${executorTestSummary.command}\`）`
                : null,
            ].filter(Boolean).join('\n'),
            metadata: { kind: 'handoff_ready', workId, roundNo, candidateCommit },
          });
        }

        const afterHandoffSession = this.store.getWorkflowSession(workId);
        if (!afterHandoffSession || afterHandoffSession.paused) return afterHandoffSession;
      }

      // Phase B: Independent Verification via Verifier (Codex) in detached worktree
      const sessionForVerify = this.store.getWorkflowSession(workId);
      if (!sessionForVerify || sessionForVerify.paused) return sessionForVerify;
      if (sessionForVerify.phase !== 'handoff_ready' && sessionForVerify.phase !== 'verifying') {
        if (sessionForVerify.phase === 'rework_pending') {
          await this.#triggerReworkFromVerdict(sessionForVerify, allAgents);
          continue;
        }
        return sessionForVerify;
      }

      const handoff = this.store.getHandoffByRun(runId, { includeArtifacts: true });
      if (!handoff || !handoff.candidateCommit) {
        return this.store.updateWorkflowSession(workId, {
          phase: 'blocked',
          blockingReason: `第 ${roundNo} 轮缺少可独立检出的候选提交或交接记录`,
          ownerRole: 'user',
          ownerLabel: '验收受阻 · 可重试',
          nextStep: '请核查提交记录后重试',
        });
      }

      this.store.updateWorkflowSession(workId, {
        phase: 'verifying',
        ownerRole: 'verifier',
        ownerLabel: `Codex 独立验收 (${verifier.name || verifier.id})`,
        nextStep: roundNo > 1
          ? `Codex 正在独立检出第 ${roundNo} 轮提交并优先重跑上一轮失败用例`
          : 'Codex 正在独立检出并执行独立验收测试',
        blockingReason: null,
      });

      const attemptNo = Number(handoff.attemptCount || 0) + 1;
      const planKey = `verify-r${roundNo}-a${attemptNo}`;
      const unappliedGuidance = (sessionForVerify.userGuidance || []).filter(g => !g.appliedInRound);
      const promptText = buildVerifierPrompt({
        handoff,
        priorHandoff,
        guidanceList: sessionForVerify.userGuidance || [],
      });

      let verifyWorktree = null;
      let verifyTask = null;
      let doneTask = null;
      try {
        verifyWorktree = await createDetachedVerificationWorktree({
          projectRoot: sessionForVerify.projectRoot,
          runId,
          roundNo,
          commitSha: handoff.candidateCommit,
          worktreeBaseDir: this.orchestrator.worktreeBaseDir,
        });

        const execRun = this.store.getRun(runId);
        const execWs = [...(execRun.workspaces || [])].reverse().find(w => !String(w.status || '').startsWith('VERIFICATION'));
        if (execWs?.rootPath && execWs.rootPath === verifyWorktree.rootPath) {
          throw new Error('VERIFICATION_WORKSPACE_NOT_ISOLATED');
        }

        const priorFailedCount = (priorHandoff?.failingCases?.length || 0)
          || ((handoff.priorFailedChecks || []).filter(c => c && c.ok === false).length);
        verifyTask = this.store.addTaskToRun(runId, {
          id: planKey,
          agentId: verifier.id,
          agent: verifier.name || verifier.id,
          roleId: 'reviewer',
          roleName: 'Codex 独立验收',
          kind: 'verify',
          mode: 'workspace-write',
          objective: roundNo > 1 && priorFailedCount > 0
            ? `第 ${roundNo} 轮复验 ${priorFailedCount} 个失败用例（提交 ${handoff.candidateCommit.slice(0, 8)}）`
            : `第 ${roundNo} 轮独立验收（提交 ${handoff.candidateCommit.slice(0, 8)}）`,
          acceptance: sessionForVerify.acceptanceCriteria || '输出 passed / changes_requested / blocked 结论及实测证据',
          dependsOn: [],
        });

        this.store.upsertHandoff({
          workId,
          runId,
          verifierTaskId: verifyTask.taskId,
          verifierWorkspacePath: verifyWorktree.rootPath,
          verifierCheckedOutCommit: verifyWorktree.headCommit,
          attemptCount: attemptNo,
        });

        await this.orchestrator.dispatchTask(verifyTask.taskId, {
          agents: allAgents,
          isVerifierWorkspace: true,
          verifyWorktree,
          promptText,
          sessionMode: resolveSessionModeForProfile(verifier, 'verifier'),
          autoApprovePermissions: true,
          timeoutMs,
        });
        if (unappliedGuidance.length > 0) {
          this.store.markWorkflowGuidanceApplied(
            workId,
            unappliedGuidance.map(g => g.id),
            { roundNo, stage: 'verifying' },
          );
          if (sessionForVerify.conversationId) {
            this.store.markCheckpointSteersAppliedForWorkflow({
              conversationId: sessionForVerify.conversationId,
              workId,
              roundNo,
              stage: 'verifying',
              targetAgentId: verifier.id || null,
              targetAgentName: verifier.name || verifier.id || 'Codex',
            });
          }
        }

        await this.orchestrator.awaitTasks([verifyTask.taskId], { timeoutMs });
        doneTask = this.store.get(verifyTask.taskId);
      } catch (err) {
        doneTask = verifyTask ? this.store.get(verifyTask.taskId) : { state: 'FAILED', result: err?.message || '验收启动失败' };
        if (!verifyTask) {
          const blockedHandoff = this.store.upsertHandoff({
            workId,
            runId,
            verdict: 'blocked',
            verdictSummary: '独立验收启动受阻',
            blockingReason: err?.message || '无法检出独立验收工作区',
            attemptCount: attemptNo,
            verifiedAt: new Date().toISOString(),
          });
          return this.#enterBlockedState(sessionForVerify, blockedHandoff, runId);
        }
      } finally {
        if (verifyWorktree?.rootPath) {
          await removeVerificationWorktree({
            projectRoot: sessionForVerify.projectRoot,
            worktreePath: verifyWorktree.rootPath,
          }).catch(() => {});
        }
      }

      if (doneTask?.state === 'CANCELLED') {
        return this.store.updateWorkflowSession(workId, {
          paused: true,
          pauseReason: '验收任务已取消',
          ownerRole: 'user',
          ownerLabel: '已暂停',
          nextStep: '可点击「重试验收」或「继续流程」恢复验收',
        });
      }

      const parsedVerdict = parseVerificationVerdict(doneTask?.result || '', {
        taskState: doneTask?.state || 'FAILED',
        taskError: doneTask?.result || null,
      });

      const verArtifact = verifyTask
        ? this.store.recordArtifact({
            runId,
            taskId: verifyTask.taskId,
            kind: 'independent_verification',
            uri: verifyWorktree?.rootPath ?? null,
            content: doneTask?.result || parsedVerdict.blockingReason || parsedVerdict.summary || '',
            metadata: {
              workId,
              roundNo,
              candidateCommit: handoff.candidateCommit,
              checkedOutCommit: verifyWorktree?.headCommit ?? handoff.candidateCommit,
              verifierAgentId: verifier.id,
              verdict: parsedVerdict.verdict,
              executedChecks: parsedVerdict.executedChecks,
              failingCases: parsedVerdict.failingCases,
            },
          })
        : null;

      if (verifyTask) {
        const acceptanceMap = { passed: 'passed', changes_requested: 'failed', blocked: 'pending' };
        this.store.setAcceptanceState(verifyTask.taskId, acceptanceMap[parsedVerdict.verdict] || 'pending');
      }

      const updatedHandoff = this.store.upsertHandoff({
        workId,
        runId,
        verdict: parsedVerdict.verdict,
        verdictSummary: parsedVerdict.summary,
        verdictFeedback: parsedVerdict.feedback,
        blockingReason: parsedVerdict.blockingReason || null,
        executedChecks: parsedVerdict.executedChecks,
        failingCases: parsedVerdict.failingCases,
        reproEvidence: parsedVerdict.reproEvidence || null,
        verificationArtifactId: verArtifact?.id ?? null,
        verifierCheckedOutCommit: verifyWorktree?.headCommit ?? handoff.verifierCheckedOutCommit,
        attemptCount: attemptNo,
        verifiedAt: new Date().toISOString(),
      });

      // Refresh delivery summary so delivery card reflects independent verification outcome
      this.store.ensureDeliveryForRun(runId, {
        branch: handoff.branch,
        commitSha: handoff.candidateCommit,
        diffArtifactId: handoff.diffArtifactId,
        testArtifactId: handoff.executorTestArtifactId,
        reviewTaskId: verifyTask?.taskId ?? null,
      });

      if (parsedVerdict.verdict === 'blocked') {
        return this.#enterBlockedState(sessionForVerify, updatedHandoff, runId);
      }

      if (parsedVerdict.verdict === 'changes_requested') {
        if (roundNo >= Number(sessionForVerify.maxRounds || DEFAULT_MAX_AGY_CODEX_ROUNDS)) {
          const limitHandoff = this.store.upsertHandoff({
            workId,
            runId,
            verdict: 'blocked',
            blockingReason: `已达到最大自动返工轮次上限（${sessionForVerify.maxRounds} 轮），请人工介入或调整要求后重试。`,
          });
          return this.#enterBlockedState(sessionForVerify, limitHandoff, runId);
        }

        const latestSession = this.store.getWorkflowSession(workId);
        if (latestSession?.paused) {
          this.store.updateWorkflowSession(workId, {
            phase: 'rework_pending',
            ownerRole: 'user',
            ownerLabel: '已暂停 · 待启动返工',
            nextStep: `Codex 给出「需要修改」，已暂停自动返工；点击「继续流程」后启动第 ${roundNo + 1} 轮`,
          });
          if (latestSession.conversationId) {
            this.store.addMessage({
              conversationId: latestSession.conversationId,
              runId,
              role: 'assistant',
              content: `🔍 第 ${roundNo} 轮 Codex 独立验收：**需要修改**（流程已暂停，待点击继续后启动第 ${roundNo + 1} 轮）\n${buildFeedbackFromVerdict(parsedVerdict, roundNo)}`,
              metadata: { kind: 'codex_verdict_changes_requested', workId, roundNo, paused: true },
            });
          }
          return this.store.getWorkflowSession(workId);
        }

        if (latestSession?.conversationId) {
          this.store.addMessage({
            conversationId: latestSession.conversationId,
            runId,
            role: 'assistant',
            content: `🔍 第 ${roundNo} 轮 Codex 独立验收：**需要修改**（自动交回反重力启动第 ${roundNo + 1} 轮修复）\n${buildFeedbackFromVerdict(parsedVerdict, roundNo)}`,
            metadata: { kind: 'codex_verdict_changes_requested', workId, roundNo, candidateCommit: handoff.candidateCommit },
          });
        }

        const triggered = await this.#triggerReworkFromVerdict(sessionForVerify, allAgents, updatedHandoff);
        if (!triggered.started) {
          return this.store.getWorkflowSession(workId);
        }
        continue;
      }

      // Verdict === 'passed': optionally request Git merge approval, then wait for final human confirmation.
      return await this.#enterWaitingUserConfirmation(sessionForVerify, updatedHandoff, runId);
    }
  }

  #enterBlockedState(session, handoff, runId) {
    const reason = handoff?.blockingReason || 'Codex 独立验收受阻';
    const updated = this.store.updateWorkflowSession(session.workId, {
      phase: 'blocked',
      blockingReason: reason,
      ownerRole: 'user',
      ownerLabel: '验收受阻 · 可重试',
      nextStep: `当前第 ${handoff?.roundNo || session.currentRoundNo} 轮已保留；解决阻塞后可点击「重试验收」`,
    });
    if (session.conversationId) {
      this.store.addMessage({
        conversationId: session.conversationId,
        runId,
        role: 'assistant',
        content: `⚠ 第 ${handoff?.roundNo || session.currentRoundNo} 轮 Codex 独立验收：**验收受阻**（保留当前轮次，可重试验收）\n原因：${reason}`,
        metadata: { kind: 'codex_verdict_blocked', workId: session.workId, roundNo: handoff?.roundNo || session.currentRoundNo, reason },
      });
    }
    return updated;
  }

  async #triggerReworkFromVerdict(session, allAgents, handoff = null) {
    const runId = session.currentRunId || session.workId;
    const roundNo = Number(session.currentRoundNo || 1);
    const activeHandoff = handoff || this.store.getHandoffByRun(runId, { includeArtifacts: true });
    if (!activeHandoff?.deliveryId) {
      this.store.updateWorkflowSession(session.workId, {
        phase: 'blocked',
        blockingReason: `第 ${roundNo} 轮缺少交付记录，无法创建返工轮次`,
        ownerRole: 'user',
        ownerLabel: '流程受阻',
        nextStep: '请核查交付状态',
      });
      return { started: false };
    }

    const feedbackText = buildFeedbackFromVerdict({
      feedback: activeHandoff.verdictFeedback,
      summary: activeHandoff.verdictSummary,
      failingCases: activeHandoff.failingCases,
      reproEvidence: activeHandoff.reproEvidence,
    }, roundNo);

    let reworkRes;
    try {
      reworkRes = await this.orchestrator.requestDeliveryChanges({
        deliveryId: activeHandoff.deliveryId,
        feedback: feedbackText,
        autoDispatch: false,
        agents: allAgents,
      });
    } catch (err) {
      if (err?.code === 'DELIVERY_ALREADY_DECIDED') {
        return { started: false, alreadyDecided: true };
      }
      throw err;
    }

    const nextRunId = reworkRes.followupRunId;
    const nextRound = reworkRes.roundNo;
    this.runToWorkId.set(nextRunId, session.workId);
    const executor = allAgents.find(a => a.id === session.executorAgentId);

    this.store.updateWorkflowSession(session.workId, {
      currentRunId: nextRunId,
      currentRoundNo: nextRound,
      phase: 'reworking',
      ownerRole: 'executor',
      ownerLabel: `反重力开发 (${executor?.name || session.executorAgentId})`,
      nextStep: `反重力正在根据 Codex 第 ${roundNo} 轮反馈修复并提交第 ${nextRound} 轮`,
      blockingReason: null,
    });
    return { started: true, followupRunId: nextRunId, roundNo: nextRound };
  }

  async #enterWaitingUserConfirmation(session, handoff, runId) {
    const round1Handoff = this.store.listHandoffsForWork(session.workId, { includeArtifacts: false }).find(h => h.roundNo === 1) || null;
    let mergeApproval = null;
    try {
      const currentRun = this.store.getRun(runId);
      const hasMergeableBranch = (currentRun.workspaces || []).some(
        w => w.taskId && w.branch && w.status === 'COMPLETED' && !String(w.status || '').startsWith('VERIFICATION'),
      );
      if (hasMergeableBranch && currentRun.projectRoot) {
        const repo = await inspectRepository(currentRun.projectRoot);
        const mergeBase = round1Handoff?.baseCommit || repo.headCommit;
        const mergeRes = await this.orchestrator.requestMerge(runId, {
          targetBranch: session.targetBranch || repo.branch || undefined,
          baseCommit: mergeBase,
        });
        mergeApproval = mergeRes?.approval ?? null;
      }
    } catch {
      // Best-effort: if no mergeable branch diff exists or already merged, still enter final human acceptance wait.
    }

    const allHandoffs = this.store.listHandoffsForWork(session.workId, { includeArtifacts: false });
    const roundCommitLines = allHandoffs.map(h => {
      const sha = h.candidateCommit ? h.candidateCommit.slice(0, 8) : 'N/A';
      const vLabel = h.verdict === 'passed' ? '通过' : (h.verdict === 'changes_requested' ? '需要修改' : h.verdict);
      return `  - 第 ${h.roundNo} 轮：\`${sha}\`（Codex 独立验收：${vLabel}）`;
    });

    const checkLines = (handoff.executedChecks || []).map(c =>
      `  - ${c.ok ? '✓' : '×'} ${c.name}${c.isPriorFailureRerun ? ' [优先复验]' : ''}${c.command ? ` (\`${c.command}\`)` : ''}`,
    );

    const nextStep = mergeApproval
      ? 'Codex 独立验收已通过：请先批准合并审批，再点击「验收通过」完成最终确认'
      : 'Codex 独立验收已通过：请确认交接证据并点击「验收通过」完成交付';

    const updated = this.store.updateWorkflowSession(session.workId, {
      phase: 'waiting_user_confirmation',
      ownerRole: 'user',
      ownerLabel: '等待用户确认',
      nextStep,
      blockingReason: null,
    });

    if (session.conversationId) {
      const msgLines = [
        `✅ 第 ${handoff.roundNo} 轮 Codex 独立验收：**通过**（独立检出提交 \`${(handoff.verifierCheckedOutCommit || handoff.candidateCommit || '').slice(0, 8)}\`）`,
        ...roundCommitLines,
        checkLines.length ? '- **Codex 实测检查**：\n' + checkLines.join('\n') : null,
        `- **下一步**：${nextStep}`,
      ].filter(Boolean);
      this.store.addMessage({
        conversationId: session.conversationId,
        runId,
        role: 'assistant',
        content: msgLines.join('\n'),
        metadata: {
          kind: 'codex_verdict_passed',
          workId: session.workId,
          roundNo: handoff.roundNo,
          candidateCommit: handoff.candidateCommit,
          mergeApprovalId: mergeApproval?.id ?? null,
        },
      });
    }

    return updated;
  }

  pause(workId, reason = '用户已暂停自动流程，可查看完整交接记录、补充引导或点击继续') {
    const session = this.store.getWorkflowSession(workId);
    if (!session) throw new Error('WORKFLOW_NOT_FOUND');
    if (session.phase === 'completed') return session;
    return this.store.updateWorkflowSession(workId, {
      paused: true,
      pauseReason: reason,
      ownerRole: 'user',
      ownerLabel: '已暂停',
      nextStep: '流程已暂停；可补充引导、查看交接记录或点击「继续流程」',
    });
  }

  async resume(workId, options = {}) {
    const { awaitLoop = true, ...rest } = options || {};
    const session = this.store.getWorkflowSession(workId);
    if (!session) throw new Error('WORKFLOW_NOT_FOUND');
    if (session.phase === 'completed' || session.phase === 'waiting_user_confirmation') {
      return session;
    }
    const { allAgents } = await this.#resolveDrivers({
      executorAgentId: session.executorAgentId,
      verifierAgentId: session.verifierAgentId,
      agents: rest.agents,
    });

    if (session.phase === 'rework_pending') {
      this.store.updateWorkflowSession(workId, { paused: false, pauseReason: null });
      const triggered = await this.#triggerReworkFromVerdict(this.store.getWorkflowSession(workId), allAgents);
      if (!triggered.started) return this.store.getWorkflowSession(workId);
    } else if (session.phase === 'blocked') {
      this.store.updateWorkflowSession(workId, {
        paused: false,
        pauseReason: null,
        blockingReason: null,
        phase: 'handoff_ready',
      });
    } else {
      this.store.updateWorkflowSession(workId, {
        paused: false,
        pauseReason: null,
      });
    }
    const promise = this.runLoop(workId, { ...rest, agents: allAgents });
    if (!awaitLoop) {
      void promise.catch(() => {});
      return this.store.getWorkflowSession(workId);
    }
    return promise;
  }

  async retryVerification(workId, options = {}) {
    const { awaitLoop = true, ...rest } = options || {};
    const session = this.store.getWorkflowSession(workId);
    if (!session) throw new Error('WORKFLOW_NOT_FOUND');
    const runId = session.currentRunId || workId;
    const handoff = this.store.getHandoffByRun(runId, { includeArtifacts: false });
    const delivery = handoff?.deliveryId ? this.store.getDelivery(handoff.deliveryId, { includeEvidence: false }) : null;
    if (delivery && delivery.acceptanceStatus !== 'pending') {
      const err = new Error(`当前第 ${handoff.roundNo} 轮交付状态为 ${delivery.acceptanceStatus}，无法重试验收`);
      err.code = 'DELIVERY_ALREADY_DECIDED';
      throw err;
    }

    const { allAgents, verifier } = await this.#resolveDrivers({
      executorAgentId: session.executorAgentId,
      verifierAgentId: session.verifierAgentId,
      agents: rest.agents,
    });

    const nextPhase = handoff?.candidateCommit ? 'handoff_ready' : 'developing';
    this.store.updateWorkflowSession(workId, {
      paused: false,
      pauseReason: null,
      blockingReason: null,
      phase: nextPhase,
      ownerRole: nextPhase === 'handoff_ready' ? 'verifier' : 'executor',
      ownerLabel: nextPhase === 'handoff_ready'
        ? `Codex 独立验收 (${verifier.name || verifier.id})`
        : '反重力开发',
      nextStep: nextPhase === 'handoff_ready'
        ? `保留第 ${session.currentRoundNo} 轮，重新发起 Codex 独立验收`
        : `重新执行第 ${session.currentRoundNo} 轮`,
    });

    const promise = this.runLoop(workId, { ...rest, agents: allAgents });
    if (!awaitLoop) {
      void promise.catch(() => {});
      return this.store.getWorkflowSession(workId);
    }
    return promise;
  }

  addGuidance(workId, content) {
    const { session, entry } = this.store.appendWorkflowGuidance(workId, content);
    if (session.conversationId) {
      this.store.addMessage({
        conversationId: session.conversationId,
        runId: session.currentRunId || workId,
        role: 'user',
        content: `【补充引导 · 第 ${session.currentRoundNo} 轮】${entry.content}`,
        metadata: {
          kind: 'workflow_guidance',
          workId,
          roundNo: session.currentRoundNo,
          guidanceId: entry.id,
        },
      });
    }
    return { session, entry };
  }
}
