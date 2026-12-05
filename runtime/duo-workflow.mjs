import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { extractJsonObject } from './acp-supervisor.mjs';
import { DuoSessionPool } from './duo-session-pool.mjs';
import { BUILTIN_DUO_PRESETS, sanitizeDuoPresets } from './app-settings.mjs';
import { normalizeRuntimeMode, normalizeInteractionMode } from './permission-policy.mjs';
import {
  inspectRepository,
  ensureGitBaseCommit,
  createTaskWorktree,
  commitAndCollectWorktreeDiff,
  createDetachedVerificationWorktree,
  checkoutVerificationCommit,
  removeVerificationWorktree,
} from './workspace.mjs';
import { runWorkspaceTests } from './test-runner.mjs';

export const WORKFLOW_MODE_DUO = 'duo';
export const LEGACY_WORKFLOW_MODE_AGY_CODEX = 'agy_codex_accept';
export const DEFAULT_DUO_MAX_ROUNDS = 4;
export const DEFAULT_DUO_NO_PROGRESS_LIMIT = 2;

export function isDuoWorkflowMode(mode) {
  return mode === WORKFLOW_MODE_DUO || mode === LEGACY_WORKFLOW_MODE_AGY_CODEX;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Infer initial ACP session mode solely from profile capabilities and declared ACP modes.
 * Never inspects driverKind or agent brand names.
 */
export function resolveSessionModeForProfile(profile, role = 'builder') {
  if (!profile || typeof profile !== 'object') return null;
  const normRole = role === 'lead' ? 'lead' : 'builder';

  if (normRole === 'lead' && typeof profile.leadSessionMode === 'string' && profile.leadSessionMode.trim()) {
    return profile.leadSessionMode.trim();
  }
  if (normRole === 'builder' && typeof profile.builderSessionMode === 'string' && profile.builderSessionMode.trim()) {
    return profile.builderSessionMode.trim();
  }

  const rawModes = Array.isArray(profile.modes)
    ? profile.modes
    : (Array.isArray(profile.modes?.availableModes) ? profile.modes.availableModes : []);
  const modeIds = rawModes
    .map(m => (typeof m === 'string' ? m : (m?.id || m?.name || '')))
    .map(s => String(s).trim())
    .filter(Boolean);

  if (modeIds.length > 0) {
    const pattern = normRole === 'lead'
      ? /\b(plan|review|verify|architect|read[-_]?only|ask)\b/i
      : /\b(code|build|edit|write|act|agent|default)\b/i;
    const matched = modeIds.find(id => pattern.test(id));
    if (matched) return matched;
  }

  const caps = profile.capabilities && typeof profile.capabilities === 'object' ? profile.capabilities : {};
  if (normRole === 'lead' && typeof caps.readOnlySessionMode === 'string' && caps.readOnlySessionMode.trim()) {
    return caps.readOnlySessionMode.trim();
  }
  if (normRole === 'builder' && typeof caps.writeSessionMode === 'string' && caps.writeSessionMode.trim()) {
    return caps.writeSessionMode.trim();
  }
  if (typeof profile.defaultSessionMode === 'string' && profile.defaultSessionMode.trim()) {
    return profile.defaultSessionMode.trim();
  }
  return null;
}

export function extractLastJsonCandidate(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  const fenced = [];
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match[1]?.trim()) fenced.push(match[1].trim());
  }
  for (let i = fenced.length - 1; i >= 0; i -= 1) {
    const obj = extractJsonObject(fenced[i]);
    if (obj && typeof obj === 'object') return obj;
  }

  for (let i = text.lastIndexOf('{'); i >= 0; i = text.lastIndexOf('{', i - 1)) {
    const slice = text.slice(i);
    const obj = extractJsonObject(slice);
    if (obj && typeof obj === 'object' && ('action' in obj || 'verdict' in obj || 'message' in obj)) {
      return obj;
    }
  }

  const fallback = extractJsonObject(text);
  return fallback && typeof fallback === 'object' ? fallback : null;
}

function normalizeCheckResult(val) {
  const s = String(val || '').trim().toLowerCase();
  if (['pass', 'passed', 'ok', 'true', 'success', 'succeeded'].includes(s)) return 'pass';
  if (['fail', 'failed', 'error', 'false'].includes(s)) return 'fail';
  return 'fail';
}

function normalizeChecksList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item, idx) => {
      if (!item || typeof item !== 'object') return null;
      const name = String(item.name || item.title || `check_${idx + 1}`).trim().slice(0, 120);
      const command = String(item.command || item.cmd || '').trim().slice(0, 400);
      const result = normalizeCheckResult(item.result ?? item.status ?? (item.passed === true ? 'pass' : 'fail'));
      const evidence = String(item.evidence || item.output || item.reason || '').trim().slice(0, 1000);
      return { name, command, result, evidence };
    })
    .filter(Boolean);
}

function normalizeFailingCases(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(item => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object') {
        return String(item.name || item.title || item.message || item.case || JSON.stringify(item)).trim();
      }
      return '';
    })
    .filter(Boolean)
    .slice(0, 20);
}

/**
 * Parse Lead's trailing structured action JSON (`instruct` | `accept` | `ask_user` | `abort`).
 * Supports legacy `{ verdict: 'pass'|'fail'|'blocked' }` payloads cleanly.
 */
export function parseLeadAction(rawText, options = {}) {
  const text = String(rawText || '').trim();
  const parsed = extractLastJsonCandidate(text);
  if (!parsed || typeof parsed !== 'object') {
    return {
      parseError: true,
      action: null,
      message: '',
      checks: [],
      failingCases: [],
      summary: text.slice(0, 300),
      rawText: text,
      legacyVerdict: null,
    };
  }

  let action = typeof parsed.action === 'string' ? parsed.action.trim().toLowerCase() : '';
  const legacyVerdict = typeof parsed.verdict === 'string' ? parsed.verdict.trim().toLowerCase() : '';
  if (!action && legacyVerdict) {
    if (legacyVerdict === 'pass' || legacyVerdict === 'passed') action = 'accept';
    else if (legacyVerdict === 'fail' || legacyVerdict === 'failed') action = 'instruct';
    else if (legacyVerdict === 'blocked') action = 'abort';
  }

  if (action === 'rework' || action === 'fix' || action === 'delegate') action = 'instruct';
  if (action === 'pass' || action === 'approve' || action === 'finish') action = 'accept';
  if (action === 'ask' || action === 'question' || action === 'clarify') action = 'ask_user';
  if (action === 'stop' || action === 'fail' || action === 'blocked') action = 'abort';

  if (!['instruct', 'accept', 'ask_user', 'abort'].includes(action)) {
    return {
      parseError: true,
      action: null,
      message: '',
      checks: [],
      failingCases: [],
      summary: text.slice(0, 300),
      rawText: text,
      legacyVerdict: legacyVerdict || null,
    };
  }

  const checks = normalizeChecksList(parsed.checks ?? parsed.executedChecks ?? parsed.executed_checks);
  const failingCases = normalizeFailingCases(parsed.failingCases ?? parsed.failing_cases);
  let message = String(
    parsed.message ?? parsed.feedback ?? parsed.summary ?? parsed.blockingReason ?? parsed.question ?? '',
  ).trim();

  if (options.testResult && options.testResult.ok === false && action === 'accept') {
    action = 'instruct';
    const testNote = `自动化测试未通过（${options.testResult.command || 'test'}），请定位并修复后再提交验收。`;
    message = message ? `${testNote}\n${message}` : testNote;
  }

  const hasFailedCheck = checks.some(c => c.result === 'fail');
  if (action === 'accept' && (failingCases.length > 0 || hasFailedCheck)) {
    action = 'instruct';
    const details = failingCases.length
      ? `存在未通过项：${failingCases.join('、')}`
      : 'checks 中存在 fail 项，请继续修复。';
    message = message ? `${details}\n${message}` : details;
  }

  if (!message) {
    if (action === 'accept') message = '所有验收项均已通过，可以交付确认。';
    else if (action === 'instruct') message = '请根据检查反馈继续修改并补充验证结果。';
    else if (action === 'ask_user') message = '需要你补充确认需求细节后才能继续。';
    else if (action === 'abort') message = '当前阻塞无法自动解决，已中止协作。';
  }

  const effectiveVerdict = action === 'accept'
    ? 'pass'
    : (action === 'abort' ? 'blocked' : (action === 'ask_user' ? 'pending' : 'fail'));

  return {
    parseError: false,
    action,
    message,
    checks,
    failingCases,
    summary: String(parsed.summary || message).trim().slice(0, 800),
    reproEvidence: String(parsed.reproEvidence || '').trim(),
    legacyVerdict: effectiveVerdict,
    rawText: text,
  };
}

export function parseVerificationVerdict(rawText, options = {}) {
  if (options.taskState && options.taskState !== 'SUCCEEDED') {
    return {
      verdict: 'blocked',
      summary: options.taskError || '检查执行未完成',
      feedback: '',
      blockingReason: options.taskError || `任务状态为 ${options.taskState}`,
      executedChecks: [],
      failingCases: [],
      reproEvidence: '',
      action: 'abort',
      parseError: true,
    };
  }
  const parsed = parseLeadAction(rawText, options);
  if (parsed.parseError) {
    return {
      verdict: 'blocked',
      summary: parsed.summary,
      feedback: '',
      blockingReason: '主导者未输出合法的结构化 JSON 结果',
      executedChecks: [],
      failingCases: [],
      reproEvidence: '',
      action: null,
      parseError: true,
    };
  }
  const compatVerdict = parsed.action === 'accept'
    ? 'passed'
    : (parsed.action === 'instruct' ? 'changes_requested' : 'blocked');
  return {
    verdict: compatVerdict,
    summary: parsed.summary,
    feedback: parsed.message,
    blockingReason: parsed.action === 'abort' ? parsed.message : '',
    executedChecks: parsed.checks,
    failingCases: parsed.failingCases,
    reproEvidence: parsed.reproEvidence || '',
    action: parsed.action,
    parseError: false,
  };
}

export function buildLeadPrompt({
  goal,
  leadName,
  builderName,
  roundNo = 1,
  maxRounds = DEFAULT_DUO_MAX_ROUNDS,
  acceptanceCriteria = '',
  phase = 'plan', // 'plan' | 'review'
  verificationWorktreePath = '',
  candidateCommit = '',
  diffSummary = '',
  changedFiles = [],
  diffText = '',
  builderReport = '',
  testResult = null,
  priorChecks = [],
  userGuidance = [],
  degradedReset = false,
  handoffSummary = '',
  autopilotMode = false,
}) {
  const sections = [];
  sections.push(`你当前在「双 Agent 协作」模式中担任【主导者（Lead，${leadName || '主导者'}）】。`);
  sections.push(`与你搭档的施工方（Builder）是：${builderName || '施工方'}。你负责规划拆解、给施工方下达具体开发/修复指令、在只读验收工作区检查改动并运行验证，最终决定是否验收通过。`);
  sections.push('重要限制：你所在的工作区是只读验证检出目录，严禁直接修改项目源码；所有代码修改必须通过 action="instruct" 交给施工方完成。');

  if (degradedReset && handoffSummary) {
    sections.push(`## 会话恢复交接摘要\n当前主导者会话已重新建立，以下是之前的协作上下文：\n${handoffSummary}`);
  }

  sections.push(`## 用户原始目标\n${goal}`);
  if (acceptanceCriteria) {
    sections.push(`## 验收标准\n${acceptanceCriteria}`);
  }

  sections.push(`## 当前状态\n- 轮次：第 ${roundNo} / ${maxRounds} 轮\n- 阶段：${phase === 'review' ? '检查施工方汇报并裁决' : '分析需求并下达首轮施工指令'}${verificationWorktreePath ? `\n- 只读工作区：${verificationWorktreePath}` : ''}${candidateCommit ? `\n- 候选提交：${candidateCommit}` : ''}`);

  if (phase === 'review') {
    sections.push(`## 施工方（${builderName || '施工方'}）本轮汇报\n${builderReport || '（施工方未输出文字说明）'}`);
    const filesText = Array.isArray(changedFiles) && changedFiles.length
      ? changedFiles.join(', ')
      : '（无新增文件变更）';
    sections.push(`## Git 变更摘要\n- 改动文件：${filesText}\n- Diff 统计：\n${diffSummary || 'No changes'}`);
    if (diffText) {
      sections.push(`## Diff 详情（截断至 6000 字符）\n\`\`\`diff\n${String(diffText).slice(0, 6000)}\n\`\`\``);
    }
    if (testResult) {
      sections.push(`## 自动化测试结果\n- 命令：${testResult.command || '(none)'}\n- 结果：${testResult.ok ? '通过 (pass)' : '失败 (fail)'}\n- 摘要：${testResult.summary || ''}\n${testResult.output ? `\`\`\`\n${String(testResult.output).slice(0, 2500)}\n\`\`\`` : ''}`);
    }
  }

  if (Array.isArray(priorChecks) && priorChecks.length) {
    sections.push(`## 历史检查记录\n${priorChecks.map(c => `- [${c.result}] ${c.name}: ${c.evidence || c.command || ''}`).join('\n')}`);
  }

  if (Array.isArray(userGuidance) && userGuidance.length) {
    sections.push(`## 用户最新补充指示\n${userGuidance.map(g => `- ${g.content || g}`).join('\n')}`);
  }

  sections.push(`## 输出协议（必须严格遵守）
请先简要说明你的分析或实际检查过程，然后在**回复末尾**输出一个 JSON 动作块（\`\`\`json ... \`\`\`）：
\`\`\`json
{
  "action": "instruct | accept | ask_user | abort",
  "message": "写给施工方的具体指令（当 action=instruct）或给用户的交付说明/提问/中止原因",
  "checks": [
    { "name": "检查项名称", "command": "执行的命令或检查方式", "result": "pass | fail", "evidence": "实际观察到的结果证据" }
  ],
  "failingCases": ["如未通过，列出具体失败项"]
}
\`\`\`
动作含义：
- "instruct": 把 message 原样交由施工方在同一持久会话内执行开发或返工修复；
- "accept": 所有需求与验收标准已满足且 checks 全部为 pass，结束施工并提交用户确认；
- "ask_user": 需求存在歧义或需要用户做架构/行为决策，暂停并向用户提问；
- "abort": 遇到无法解决的环境或根本性阻塞，停止本轮协作。`);

  if (autopilotMode) {
    sections.push('【无人值守模式已开启】除非遇到不可逆的高危外部依赖/完全缺少核心上下文导致无法推进，请勿因为次要实现细节使用 "ask_user" 中断协作；请自主做合理工程决策并完成验证，或直接指派施工方修改直到达成目标。');
  }

  return sections.join('\n\n');
}

export function buildLeadParseCorrectionPrompt(rawReply = '') {
  return `你上一条回复末尾缺少合法的 JSON 动作块，无法解析 action。
请立刻重新输出一个合法的 \`\`\`json 动作块，字段如下：
{
  "action": "instruct" | "accept" | "ask_user" | "abort",
  "message": "给施工方或用户的明确内容",
  "checks": [{ "name": "", "command": "", "result": "pass|fail", "evidence": "" }],
  "failingCases": []
}
注意：如果还有需要修改的地方，action 必须为 "instruct"；只有当全部检查均 pass 且无 failingCases 时，action 才能为 "accept"。
（上一条回复片段：${String(rawReply || '').slice(0, 300)}）`;
}

export function buildBuilderPrompt({
  instruction,
  goal,
  leadName,
  builderName,
  roundNo = 1,
  maxRounds = DEFAULT_DUO_MAX_ROUNDS,
  worktreePath = '',
  acceptanceCriteria = '',
  userGuidance = [],
  degradedReset = false,
  handoffSummary = '',
  isFollowUpSteer = false,
}) {
  const parts = [];
  if (roundNo === 1 && !isFollowUpSteer) {
    parts.push(`你当前在「双 Agent 协作」模式中担任【施工方（Builder，${builderName || '施工方'}）】，主导者（Lead）是 ${leadName || '主导者'}。`);
    parts.push(`你的隔离 Git 工作区为：${worktreePath || '(projectRoot)'}。请只在该工作区内修改代码并运行必要的局部自测，不要执行 git push 或跨目录写入。`);
    parts.push(`## 用户总目标\n${goal}`);
    if (acceptanceCriteria) {
      parts.push(`## 验收标准\n${acceptanceCriteria}`);
    }
  } else if (degradedReset && handoffSummary) {
    parts.push(`【会话已重新建立，以下是交接上下文】\n${handoffSummary}`);
  }

  parts.push(`## ${isFollowUpSteer ? '用户给施工方的直接引导' : `第 ${roundNo}/${maxRounds} 轮 · 主导者（${leadName || '主导者'}）指令`}\n${instruction}`);

  if (Array.isArray(userGuidance) && userGuidance.length) {
    parts.push(`## 用户补充给施工方的要求\n${userGuidance.map(g => `- ${g.content || g}`).join('\n')}`);
  }

  parts.push('完成后请简洁汇报：修改了哪些文件、运行了什么命令以及结果，等待主导者检查。');
  return parts.join('\n\n');
}

function findPresetById(presetId, settings = null) {
  if (!presetId) return null;
  const custom = sanitizeDuoPresets(settings?.duoPresets || []);
  const all = [...BUILTIN_DUO_PRESETS, ...custom];
  return all.find(p => p.id === presetId) || null;
}

function resolveAgentAvailability(agentId, agents = [], roleLabel = 'Agent') {
  if (!agentId) {
    const err = new Error(`未选择${roleLabel}，请在双 Agent 协作配置或设置中选择可用 Agent`);
    err.code = 'DUO_AGENTS_NOT_CONFIGURED';
    throw err;
  }
  if (!Array.isArray(agents) || agents.length === 0) {
    const err = new Error(`当前没有可用的 Agent，无法指派${roleLabel} (${agentId})`);
    err.code = 'DUO_AGENT_UNAVAILABLE';
    throw err;
  }
  const profile = agents.find(a => a?.id === agentId);
  if (!profile) {
    const err = new Error(`${roleLabel}所选 Agent (${agentId}) 不存在或未注册`);
    err.code = 'DUO_AGENT_UNAVAILABLE';
    throw err;
  }
  if (profile.available === false) {
    const reason = profile.unavailableReason || profile.authHint || profile.error || '当前不可用或尚未完成登录';
    const err = new Error(`${roleLabel} · ${profile.name || agentId} 不可用：${reason}`);
    err.code = 'DUO_AGENT_UNAVAILABLE';
    throw err;
  }
  return profile;
}

function cleanModelId(val) {
  if (typeof val !== 'string') return '';
  return val.trim().replace(/[\r\n\t\x00-\x1f]+/g, '').slice(0, 120);
}

/**
 * Normalize & validate Duo workflow configuration.
 * Never silently falls back to hardcoded brand IDs (except hydrating legacy `agy_codex_accept` records).
 */
export function normalizeDuoWorkflowConfig(input = {}, { settings = null, agents = [] } = {}) {
  const mode = input.mode || input.executionMode || WORKFLOW_MODE_DUO;
  const isLegacyCompat = mode === LEGACY_WORKFLOW_MODE_AGY_CODEX;
  const preset = input.presetId ? findPresetById(input.presetId, settings) : null;

  let leadAgentId = String(
    input.leadAgentId
    || input.verifierAgentId
    || preset?.leadAgentId
    || settings?.duoDefaultLeadAgentId
    || '',
  ).trim();
  let builderAgentId = String(
    input.builderAgentId
    || input.executorAgentId
    || preset?.builderAgentId
    || settings?.duoDefaultBuilderAgentId
    || '',
  ).trim();

  if (isLegacyCompat) {
    if (!leadAgentId) leadAgentId = 'codex';
    if (!builderAgentId) builderAgentId = 'antigravity';
  }

  if (!leadAgentId || !builderAgentId) {
    const err = new Error('双 Agent 协作未配置主导者或施工方，请先在输入栏或设置中选择对应 Agent');
    err.code = 'DUO_AGENTS_NOT_CONFIGURED';
    throw err;
  }

  const leadProfile = resolveAgentAvailability(leadAgentId, agents, '主导者');
  const builderProfile = resolveAgentAvailability(builderAgentId, agents, '施工方');

  const explicitLeadModel = cleanModelId(input.leadModel);
  const presetLeadModel = preset && preset.leadAgentId === leadAgentId ? cleanModelId(preset.leadModel) : '';
  const defaultLeadModel = settings?.duoDefaultLeadAgentId === leadAgentId ? cleanModelId(settings?.duoDefaultLeadModel) : '';
  const leadModel = explicitLeadModel || presetLeadModel || defaultLeadModel || cleanModelId(leadProfile.selectedModel) || null;

  const explicitBuilderModel = cleanModelId(input.builderModel);
  const presetBuilderModel = preset && preset.builderAgentId === builderAgentId ? cleanModelId(preset.builderModel) : '';
  const defaultBuilderModel = settings?.duoDefaultBuilderAgentId === builderAgentId ? cleanModelId(settings?.duoDefaultBuilderModel) : '';
  const builderModel = explicitBuilderModel || presetBuilderModel || defaultBuilderModel || cleanModelId(builderProfile.selectedModel) || null;

  const effectiveLeadProfile = { ...leadProfile, selectedModel: leadModel };
  const effectiveBuilderProfile = { ...builderProfile, selectedModel: builderModel };

  const leadSessionMode = typeof input.leadSessionMode === 'string' && input.leadSessionMode.trim()
    ? input.leadSessionMode.trim()
    : resolveSessionModeForProfile(effectiveLeadProfile, 'lead');
  const builderSessionMode = typeof input.builderSessionMode === 'string' && input.builderSessionMode.trim()
    ? input.builderSessionMode.trim()
    : resolveSessionModeForProfile(effectiveBuilderProfile, 'builder');

  return {
    mode: WORKFLOW_MODE_DUO,
    presetId: preset?.id || (typeof input.presetId === 'string' ? input.presetId.trim() : '') || null,
    leadAgentId,
    builderAgentId,
    leadAgentName: effectiveLeadProfile.name || leadAgentId,
    builderAgentName: effectiveBuilderProfile.name || builderAgentId,
    leadModel,
    builderModel,
    leadProfile: effectiveLeadProfile,
    builderProfile: effectiveBuilderProfile,
    leadSessionMode: leadSessionMode || null,
    builderSessionMode: builderSessionMode || null,
    maxRounds: clampInt(input.maxRounds ?? preset?.maxRounds ?? settings?.duoDefaultMaxRounds, 1, 12, DEFAULT_DUO_MAX_ROUNDS),
    noProgressLimit: clampInt(input.noProgressLimit, 1, 6, DEFAULT_DUO_NO_PROGRESS_LIMIT),
    acceptanceCriteria: String(input.acceptanceCriteria ?? preset?.acceptanceCriteria ?? '').trim(),
    testCommand: String(input.testCommand || '').trim(),
    autopilotMode: (() => {
      if (typeof input.autopilotMode === 'boolean') return input.autopilotMode;
      return Boolean(settings?.autopilotMode === true);
    })(),
    autoAcceptOnPass: (() => {
      const auto = typeof input.autopilotMode === 'boolean' ? input.autopilotMode : Boolean(settings?.autopilotMode === true);
      return Boolean(input.autoAcceptOnPass === true || auto || settings?.autoAcceptDelivery === true);
    })(),
    autoMergeOnPass: (() => {
      const auto = typeof input.autopilotMode === 'boolean' ? input.autopilotMode : Boolean(settings?.autopilotMode === true);
      return Boolean(input.autoMergeOnPass === true || auto || settings?.requireMergeApproval === false);
    })(),
    leadRuntimeMode: (typeof input.autopilotMode === 'boolean' ? input.autopilotMode : Boolean(settings?.autopilotMode === true))
      ? 'full-access'
      : normalizeRuntimeMode(input.leadRuntimeMode, 'approval-required'),
    builderRuntimeMode: (typeof input.autopilotMode === 'boolean' ? input.autopilotMode : Boolean(settings?.autopilotMode === true))
      ? 'full-access'
      : normalizeRuntimeMode(input.builderRuntimeMode ?? input.runtimeMode, 'auto-accept-edits'),
    interactionMode: normalizeInteractionMode(input.interactionMode, 'default'),
  };
}

function mergeTokenUsage(existing = {}, role, usage = null) {
  const prev = existing && typeof existing === 'object' ? { ...existing } : {};
  if (!usage || typeof usage !== 'object') return prev;
  const rKey = role === 'lead' ? 'lead' : 'builder';
  const curRole = prev[rKey] && typeof prev[rKey] === 'object'
    ? { ...prev[rKey] }
    : { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const inTok = Number(usage.inputTokens ?? usage.input_tokens ?? 0) || 0;
  const outTok = Number(usage.outputTokens ?? usage.output_tokens ?? 0) || 0;
  const totTok = Number(usage.totalTokens ?? usage.total_tokens ?? (inTok + outTok)) || (inTok + outTok);
  curRole.inputTokens += inTok;
  curRole.outputTokens += outTok;
  curRole.totalTokens += totTok;
  prev[rKey] = curRole;
  const leadTot = prev.lead?.totalTokens || 0;
  const builderTot = prev.builder?.totalTokens || 0;
  prev.totalTokens = leadTot + builderTot;
  return prev;
}

function roleDisplayTitle(role, name) {
  return `${role === 'lead' ? '主导者' : '施工方'} · ${name || (role === 'lead' ? '主导者' : '施工方')}`;
}

function summarizeSessionHandoff(session, handoffs = [], lastBuilderReport = '') {
  const lines = [];
  if (session?.goal) lines.push(`目标：${session.goal}`);
  if (session?.acceptanceCriteria) lines.push(`验收标准：${session.acceptanceCriteria}`);
  lines.push(`当前轮次：第 ${session?.currentRoundNo || 1}/${session?.maxRounds || DEFAULT_DUO_MAX_ROUNDS} 轮`);
  if (handoffs.length) {
    const recent = handoffs.slice(-2);
    for (const h of recent) {
      lines.push(`- 第 ${h.roundNo || 1} 轮：${h.verdictSummary || h.verdictFeedback || h.diffSummary || '已记录'}`);
    }
  }
  if (lastBuilderReport) {
    lines.push(`最近一次施工方汇报：${String(lastBuilderReport).slice(0, 600)}`);
  }
  return lines.join('\n');
}

export class DuoWorkflowRunner {
  constructor({ store, orchestrator, sessionPool = null } = {}) {
    this.store = store;
    this.orchestrator = orchestrator;
    this.sessionPool = sessionPool || new DuoSessionPool({
      store,
      sessionGrants: orchestrator?.sessionGrants || null,
    });
    this.activeWorks = new Map();
  }

  isWorkRunning(workId) {
    return Boolean(workId && this.activeWorks.has(workId));
  }

  isRunRunning(runId) {
    for (const state of this.activeWorks.values()) {
      if (state.runIds?.has(runId)) return true;
    }
    return false;
  }

  resolvePermissionApproval(approval) {
    return this.sessionPool.resolvePermissionApproval(approval);
  }

  getActiveSessionInfo(workId, role) {
    return this.sessionPool.getActiveSessionInfo(workId, role);
  }

  async start(options = {}) {
    const {
      goal,
      projectRoot,
      conversationId = null,
      agents = null,
      settings = null,
      timeoutMs,
      onEvent = null,
    } = options;

    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) throw new Error('请输入任务目标');
    if (!projectRoot || typeof projectRoot !== 'string') {
      throw new Error('双 Agent 协作需要先选择本地项目目录');
    }

    let repo = await inspectRepository(projectRoot);
    if (!repo.isGit) {
      throw new Error('双 Agent 协作需要项目目录为有效的 Git 仓库');
    }
    if (!repo.headCommit) {
      repo = await ensureGitBaseCommit(repo.rootPath || projectRoot);
    }
    if (!repo.headCommit) {
      throw new Error('双 Agent 协作需要项目目录为有效的 Git 仓库并至少有一次提交');
    }

    const allAgents = agents ?? (await this.orchestrator.getAgents());
    const config = normalizeDuoWorkflowConfig(options, { settings, agents: allAgents });

    const workId = options.workId || randomUUID();
    const initialPlan = [
      {
        id: 'duo-lead-r1',
        title: `${roleDisplayTitle('lead', config.leadAgentName)} · 第 1 轮规划指令`,
        objective: cleanGoal,
        agentId: config.leadAgentId,
        agent: config.leadAgentName,
        kind: 'plan',
        mode: 'read-only',
      },
    ];
    const requestId = typeof options.request === 'string' && options.request.trim()
      ? options.request.trim()
      : randomUUID();
    const recordedTasks = this.store.record(
      cleanGoal,
      initialPlan,
      requestId,
      {
        projectRoot,
        conversation: conversationId,
        workId,
        deliveryRound: 1,
        executionMode: WORKFLOW_MODE_DUO,
        workflowMode: WORKFLOW_MODE_DUO,
        skipUserMessage: Boolean(options.skipUserMessage),
        userMessageId: options.userMessageId ?? null,
        skipPlanMessage: true,
        mentions: Array.isArray(options.mentions) ? options.mentions : [],
        budget: options.budget ?? this.store.policy,
      },
    );

    const runId = recordedTasks[0].runId;
    const initialLeadTaskId = recordedTasks[0].taskId;
    this.orchestrator?.activeWorkflows?.add(runId);

    const builderWt = await createTaskWorktree({
      projectRoot,
      runId,
      planKey: 'builder',
      baseCommit: repo.headCommit,
      worktreeBaseDir: this.orchestrator?.worktreeBaseDir,
    });
    const leadWt = await createDetachedVerificationWorktree({
      projectRoot,
      runId,
      roundNo: 1,
      commitSha: repo.headCommit,
      worktreeBaseDir: this.orchestrator?.worktreeBaseDir,
    });

    const session = this.store.createWorkflowSession({
      workId,
      mode: WORKFLOW_MODE_DUO,
      conversationId,
      projectRoot,
      goal: cleanGoal,
      acceptanceCriteria: config.acceptanceCriteria,
      testCommand: config.testCommand,
      executorAgentId: config.builderAgentId,
      verifierAgentId: config.leadAgentId,
      leadAgentId: config.leadAgentId,
      builderAgentId: config.builderAgentId,
      leadAgentName: config.leadAgentName,
      builderAgentName: config.builderAgentName,
      leadModel: config.leadModel,
      builderModel: config.builderModel,
      leadSessionMode: config.leadSessionMode,
      builderSessionMode: config.builderSessionMode,
      leadWorktreePath: leadWt.rootPath,
      builderWorktreePath: builderWt.rootPath,
      builderBranch: builderWt.branch,
      presetId: config.presetId,
      currentRunId: runId,
      currentRoundNo: 1,
      maxRounds: config.maxRounds,
      phase: 'starting',
      autoAcceptOnPass: config.autoAcceptOnPass,
    });

    const leadModelNote = config.leadModel ? ` (${config.leadModel})` : '';
    const builderModelNote = config.builderModel ? ` (${config.builderModel})` : '';
    this.#addTimelineMessage(session, runId, {
      content: `已启动双 Agent 协作：**主导者 · ${config.leadAgentName}${leadModelNote}** ⇄ **施工方 · ${config.builderAgentName}${builderModelNote}**（最多 ${config.maxRounds} 轮）`,
      metadata: {
        kind: 'duo_started',
        workId,
        roundNo: 1,
        maxRounds: config.maxRounds,
        leadAgentId: config.leadAgentId,
        leadAgentName: config.leadAgentName,
        leadModel: config.leadModel,
        builderAgentId: config.builderAgentId,
        builderAgentName: config.builderAgentName,
        builderModel: config.builderModel,
        presetId: config.presetId,
      },
    });

    const loopPromise = this.#runLoop(workId, {
      config,
      agents: allAgents,
      settings,
      timeoutMs,
      onEvent,
      baseCommit: repo.headCommit,
      builderWt,
      leadWt,
      startPhase: 'lead_plan',
      initialLeadTaskId,
    });

    if (options.awaitLoop === false) {
      return {
        workId,
        runId,
        workflowSession: session,
        tasks: recordedTasks,
        loopPromise,
      };
    }
    return loopPromise;
  }

  async resume(workId, options = {}) {
    const session = this.store.getWorkflowSession(workId);
    if (!session) throw new Error(`未找到协作会话：${workId}`);
    if (this.isWorkRunning(workId)) return session;

    const allAgents = options.agents ?? (await this.orchestrator.getAgents());
    const config = normalizeDuoWorkflowConfig(
      {
        mode: session.mode,
        leadAgentId: options.leadAgentId || session.leadAgentId || session.verifierAgentId,
        builderAgentId: options.builderAgentId || session.builderAgentId || session.executorAgentId,
        leadModel: options.leadModel ?? session.leadModel,
        builderModel: options.builderModel ?? session.builderModel,
        leadSessionMode: session.leadSessionMode,
        builderSessionMode: session.builderSessionMode,
        maxRounds: options.maxRounds ?? session.maxRounds,
        acceptanceCriteria: session.acceptanceCriteria,
        testCommand: session.testCommand,
        presetId: session.presetId,
        autopilotMode: options.autopilotMode ?? (session.autoAcceptOnPass ? true : undefined),
        autoAcceptOnPass: options.autoAcceptOnPass ?? session.autoAcceptOnPass,
        leadRuntimeMode: options.leadRuntimeMode,
        builderRuntimeMode: options.builderRuntimeMode ?? options.runtimeMode,
      },
      { settings: options.settings, agents: allAgents },
    );

    if (options.userMessage && String(options.userMessage).trim()) {
      this.store.appendWorkflowGuidance(workId, String(options.userMessage).trim(), {
        targetRole: options.targetRole || null,
      });
    }

    this.store.updateWorkflowSession(workId, {
      paused: false,
      pauseReason: null,
      pendingQuestion: null,
      maxRounds: config.maxRounds,
    });

    const latest = this.store.getWorkflowSession(workId);
    const repo = await inspectRepository(latest.projectRoot);
    const handoff = this.store.getHandoffByRun(latest.currentRunId, { includeArtifacts: true });

    let builderWt = latest.builderWorktreePath
      ? { rootPath: latest.builderWorktreePath, branch: latest.builderBranch, baseCommit: handoff?.baseCommit || repo.headCommit }
      : null;
    if (!builderWt) {
      builderWt = await createTaskWorktree({
        projectRoot: latest.projectRoot,
        runId: latest.currentRunId,
        planKey: 'builder',
        baseCommit: repo.headCommit,
        worktreeBaseDir: this.orchestrator?.worktreeBaseDir,
      });
      this.store.updateWorkflowSession(workId, {
        builderWorktreePath: builderWt.rootPath,
        builderBranch: builderWt.branch,
      });
    }

    const verifyCommit = handoff?.candidateCommit || repo.headCommit;
    let leadWt = latest.leadWorktreePath ? { rootPath: latest.leadWorktreePath, headCommit: verifyCommit } : null;
    if (!leadWt) {
      leadWt = await createDetachedVerificationWorktree({
        projectRoot: latest.projectRoot,
        runId: latest.currentRunId,
        roundNo: latest.currentRoundNo || 1,
        commitSha: verifyCommit,
        worktreeBaseDir: this.orchestrator?.worktreeBaseDir,
      });
      this.store.updateWorkflowSession(workId, { leadWorktreePath: leadWt.rootPath });
    } else {
      await checkoutVerificationCommit(leadWt.rootPath, verifyCommit).catch(() => {});
    }

    const startPhase = latest.phase === 'waiting_user_input' || latest.phase === 'paused' || latest.phase === 'max_rounds_reached'
      ? (options.targetRole === 'builder' ? 'builder_steer' : (handoff?.candidateCommit ? 'lead_review' : 'lead_plan'))
      : 'lead_plan';

    const loopPromise = this.#runLoop(workId, {
      config,
      agents: allAgents,
      settings: options.settings,
      timeoutMs: options.timeoutMs,
      onEvent: options.onEvent,
      baseCommit: builderWt.baseCommit || repo.headCommit,
      builderWt,
      leadWt,
      startPhase,
    });
    if (options.awaitLoop === false) {
      return {
        workId,
        runId: latest.currentRunId,
        workflowSession: latest,
        loopPromise,
      };
    }
    return loopPromise;
  }

  async retryVerification(workId, options = {}) {
    const session = this.store.getWorkflowSession(workId);
    if (!session) throw new Error(`未找到协作会话：${workId}`);
    if (this.isWorkRunning(workId)) {
      throw new Error('双 Agent 协作正在运行中，请先等待当前步骤完成或暂停后再重试');
    }
    const latestHandoff = this.store.listHandoffsForWork(workId, { includeArtifacts: true }).at(-1);
    const allAgents = options.agents ?? (await this.orchestrator.getAgents());
    const config = normalizeDuoWorkflowConfig(
      {
        mode: session.mode,
        leadAgentId: session.leadAgentId || session.verifierAgentId,
        builderAgentId: session.builderAgentId || session.executorAgentId,
        leadModel: options.leadModel ?? session.leadModel,
        builderModel: options.builderModel ?? session.builderModel,
        maxRounds: session.maxRounds,
        acceptanceCriteria: session.acceptanceCriteria,
        testCommand: session.testCommand,
        presetId: session.presetId,
      },
      { settings: options.settings, agents: allAgents },
    );
    const repo = await inspectRepository(session.projectRoot);
    const targetCommit = latestHandoff?.candidateCommit || repo.headCommit;
    const builderWt = {
      rootPath: session.builderWorktreePath || session.projectRoot,
      branch: session.builderBranch || latestHandoff?.branch || null,
      baseCommit: latestHandoff?.baseCommit || repo.headCommit,
    };
    let leadWt = session.leadWorktreePath ? { rootPath: session.leadWorktreePath } : null;
    if (!leadWt) {
      leadWt = await createDetachedVerificationWorktree({
        projectRoot: session.projectRoot,
        runId: session.currentRunId,
        roundNo: session.currentRoundNo || 1,
        commitSha: targetCommit,
        worktreeBaseDir: this.orchestrator?.worktreeBaseDir,
      });
      this.store.updateWorkflowSession(workId, { leadWorktreePath: leadWt.rootPath });
    } else {
      await checkoutVerificationCommit(leadWt.rootPath, targetCommit);
    }
    const updated = this.store.updateWorkflowSession(workId, { paused: false, pauseReason: null });
    const loopPromise = this.#runLoop(workId, {
      config,
      agents: allAgents,
      settings: options.settings,
      timeoutMs: options.timeoutMs,
      onEvent: options.onEvent,
      baseCommit: builderWt.baseCommit,
      builderWt,
      leadWt,
      startPhase: 'lead_review',
    });
    if (options.awaitLoop === false) {
      return {
        workId,
        runId: session.currentRunId,
        workflowSession: updated,
        loopPromise,
      };
    }
    return loopPromise;
  }

  pause(workId, reason = '用户已暂停双 Agent 协作') {
    const state = this.activeWorks.get(workId);
    if (state) {
      state.pauseRequested = true;
      state.pauseReason = reason;
      this.sessionPool.cancelActiveTurn(workId);
    }
    const session = this.store.getWorkflowSession(workId);
    if (!session) return null;
    return this.store.updateWorkflowSession(workId, {
      paused: true,
      pauseReason: reason,
      phase: 'paused',
    });
  }

  stop(workId, reason = '用户已停止双 Agent 协作') {
    const state = this.activeWorks.get(workId);
    if (state) {
      state.stopRequested = true;
      state.stopReason = reason;
      this.sessionPool.cancelActiveTurn(workId);
    }
    this.sessionPool.closeWork(workId);
    const session = this.store.getWorkflowSession(workId);
    if (!session) return null;
    if (session.leadWorktreePath) {
      removeVerificationWorktree({ projectRoot: session.projectRoot, worktreePath: session.leadWorktreePath }).catch(() => {});
    }
    const updated = this.store.updateWorkflowSession(workId, {
      paused: false,
      pauseReason: reason,
      phase: 'stopped',
      pendingQuestion: null,
    });
    this.#addTimelineMessage(updated, updated.currentRunId, {
      content: `双 Agent 协作已停止：${reason}`,
      metadata: { kind: 'duo_stopped', workId, reason },
    });
    return updated;
  }

  addGuidance(workId, content, options = {}) {
    const clean = String(content || '').trim();
    if (!clean) throw new Error('引导内容不能为空');
    const explicitRole = options.targetRole || null;
    const mentionBuilder = /^@(?:施工方|builder)(?=$|[\s:：,，])[:：\s]*/i.test(clean);
    const targetRole = explicitRole || (mentionBuilder ? 'builder' : 'lead');
    const stripped = mentionBuilder ? clean.replace(/^@(?:施工方|builder)(?=$|[\s:：,，])[:：\s]*/i, '').trim() || clean : clean;
    const { session, entry } = this.store.appendWorkflowGuidance(workId, stripped, { targetRole });
    if (session) {
      this.#addTimelineMessage(session, session.currentRunId, {
        role: 'user',
        content: clean,
        metadata: {
          kind: 'duo_guidance',
          workId,
          targetRole,
          guidanceId: entry?.id,
        },
      });
    }
    return { session, entry, targetRole };
  }

  shutdownAll() {
    for (const [workId, state] of this.activeWorks.entries()) {
      state.stopRequested = true;
      this.sessionPool.cancelActiveTurn(workId);
    }
    return this.sessionPool.shutdownAll();
  }

  async #runLoop(workId, ctx) {
    const { config, timeoutMs, onEvent, baseCommit, builderWt, leadWt } = ctx;
    const stepTimeout = timeoutMs ?? Math.max(this.orchestrator?.taskTimeoutMs ?? 300000, 300000);
    const initialSession = this.store.getWorkflowSession(workId);
    const state = {
      workId,
      pauseRequested: false,
      pauseReason: null,
      stopRequested: false,
      stopReason: null,
      runIds: new Set([initialSession.currentRunId]),
    };
    this.activeWorks.set(workId, state);

    let lastCandidateCommit = null;
    let lastDiff = null;
    let lastTestResult = null;
    let lastBuilderReport = '';
    let parseRetryCount = 0;
    let pendingInitialLeadTaskId = ctx.initialLeadTaskId || null;

    try {
      const initLead = await this.#ensureRoleSession(workId, 'lead', config, leadWt.rootPath, stepTimeout);
      const initBuilder = await this.#ensureRoleSession(workId, 'builder', config, builderWt.rootPath, stepTimeout);
      this.#emitResetNoticesIfNeeded(workId, [initLead, initBuilder]);

      let nextStep = ctx.startPhase || 'lead_plan';

      while (!state.pauseRequested && !state.stopRequested) {
        const session = this.store.getWorkflowSession(workId);
        if (!session) break;
        const roundNo = Number(session.currentRoundNo || 1);
        const runId = session.currentRunId;

        if (nextStep === 'builder_steer') {
          const builderSteers = this.#consumeGuidance(workId, 'builder', { roundNo, stage: 'builder_steer' });
          const steerText = builderSteers.map(g => g.content).join('\n') || '请继续检查并汇报当前实现状态。';
          const buildRes = await this.#executeBuilderStep({
            workId,
            session,
            config,
            roundNo,
            instruction: steerText,
            builderWt,
            leadWt,
            baseCommit,
            stepTimeout,
            onEvent,
            isFollowUpSteer: true,
          });
          lastBuilderReport = buildRes.builderReport;
          lastDiff = buildRes.diff;
          lastCandidateCommit = buildRes.diff.headCommit;
          lastTestResult = buildRes.testResult;
          nextStep = 'lead_review';
          continue;
        }

        const isReview = nextStep === 'lead_review';
        const leadGuidance = this.#consumeGuidance(workId, 'lead', { roundNo, stage: isReview ? 'lead_review' : 'lead_plan' });
        const allHandoffs = this.store.listHandoffsForWork(workId, { includeArtifacts: false });
        const priorChecks = allHandoffs.flatMap(h => (Array.isArray(h.executedChecks) ? h.executedChecks : []));

        this.store.updateWorkflowSession(workId, {
          phase: isReview ? 'lead_reviewing' : 'lead_planning',
        });

        let leadTask = null;
        if (!isReview && pendingInitialLeadTaskId) {
          leadTask = this.store.get(pendingInitialLeadTaskId);
          pendingInitialLeadTaskId = null;
        }
        if (!leadTask) {
          leadTask = this.store.addTaskToRun(runId, {
            id: `duo-lead-r${roundNo}-${Date.now().toString(36)}`,
            title: `${roleDisplayTitle('lead', config.leadAgentName)} · 第 ${roundNo} 轮${isReview ? '检查验收' : '规划指令'}`,
            agentId: config.leadAgentId,
            kind: isReview ? 'review' : 'plan',
            mode: 'read-only',
          });
        }
        const { attemptId: leadAttemptId } = this.store.startAttempt(leadTask.taskId);

        const leadEnsure = await this.#ensureRoleSession(workId, 'lead', config, leadWt.rootPath, stepTimeout);
        this.#emitResetNoticesIfNeeded(workId, [leadEnsure]);

        const leadPrompt = buildLeadPrompt({
          goal: session.goal,
          leadName: config.leadAgentName,
          builderName: config.builderAgentName,
          roundNo,
          maxRounds: config.maxRounds,
          acceptanceCriteria: config.acceptanceCriteria,
          phase: isReview ? 'review' : 'plan',
          verificationWorktreePath: leadWt.rootPath,
          candidateCommit: lastCandidateCommit || baseCommit,
          diffSummary: lastDiff?.diffSummary || '',
          changedFiles: lastDiff?.changedFiles || [],
          diffText: lastDiff?.diffText || '',
          builderReport: lastBuilderReport,
          testResult: lastTestResult,
          priorChecks,
          userGuidance: leadGuidance,
          degradedReset: leadEnsure.degradedReset,
          handoffSummary: leadEnsure.degradedReset
            ? summarizeSessionHandoff(session, allHandoffs, lastBuilderReport)
            : '',
          autopilotMode: config.autopilotMode,
        });

        let leadTurn;
        try {
          leadTurn = await this.sessionPool.runTurn({
            workId,
            role: 'lead',
            profile: config.leadProfile,
            cwd: leadWt.rootPath,
            resumeSessionId: session.leadSessionRef,
            sessionMode: config.leadSessionMode,
            promptText: leadPrompt,
            runtimeMode: config.leadRuntimeMode,
            interactionMode: config.interactionMode,
            scopeKey: `duo:${workId}:lead`,
            runId,
            taskId: leadTask.taskId,
            attemptId: leadAttemptId,
            timeoutMs: stepTimeout,
            onEvent,
          });
        } catch (err) {
          this.store.complete(leadTask.taskId, leadAttemptId, state.stopRequested ? 'CANCELLED' : 'FAILED', err?.message || '主导者执行失败');
          if (state.pauseRequested || state.stopRequested) break;
          this.store.updateWorkflowSession(workId, {
            phase: 'paused',
            paused: true,
            pauseReason: err?.message || '主导者执行失败',
          });
          this.#addTimelineMessage(session, runId, {
            content: `主导者（${config.leadAgentName}）执行异常，协作已暂停：${err?.message || '未知错误'}`,
            metadata: { kind: 'duo_error', duoRole: 'lead', roundNo, workId },
          });
          return this.store.getWorkflowSession(workId);
        }

        if (leadTurn.usage) {
          const fresh = this.store.getWorkflowSession(workId);
          this.store.updateWorkflowSession(workId, {
            tokenUsage: mergeTokenUsage(fresh?.tokenUsage, 'lead', leadTurn.usage),
            leadSessionRef: leadTurn.sessionId || fresh?.leadSessionRef || null,
          });
        } else if (leadTurn.sessionId) {
          this.store.updateWorkflowSession(workId, { leadSessionRef: leadTurn.sessionId });
        }

        let parsed = parseLeadAction(leadTurn.text, { testResult: lastTestResult });

        if (parsed.parseError && !state.pauseRequested && !state.stopRequested) {
          if (parseRetryCount < 1) {
            parseRetryCount += 1;
            const retryTurn = await this.sessionPool.runTurn({
              workId,
              role: 'lead',
              profile: config.leadProfile,
              cwd: leadWt.rootPath,
              resumeSessionId: leadTurn.sessionId || session.leadSessionRef,
              sessionMode: config.leadSessionMode,
              promptText: buildLeadParseCorrectionPrompt(leadTurn.text),
              runtimeMode: config.leadRuntimeMode,
              interactionMode: config.interactionMode,
              scopeKey: `duo:${workId}:lead`,
              runId,
              taskId: leadTask.taskId,
              attemptId: leadAttemptId,
              timeoutMs: stepTimeout,
              onEvent,
            });
            if (retryTurn.usage) {
              const fresh = this.store.getWorkflowSession(workId);
              this.store.updateWorkflowSession(workId, {
                tokenUsage: mergeTokenUsage(fresh?.tokenUsage, 'lead', retryTurn.usage),
              });
            }
            parsed = parseLeadAction(retryTurn.text, { testResult: lastTestResult });
          }
        }

        if (parsed.parseError) {
          this.store.complete(leadTask.taskId, leadAttemptId, 'FAILED', '主导者未返回合法 JSON 动作块');
          this.store.updateWorkflowSession(workId, {
            phase: 'paused',
            paused: true,
            pauseReason: 'lead_protocol_error',
          });
          this.#addTimelineMessage(session, runId, {
            content: `主导者（${config.leadAgentName}）连续两次未返回结构化动作 JSON，已暂停协作等待你介入：\n\n${String(leadTurn.text || '').slice(0, 800)}`,
            metadata: { kind: 'duo_protocol_error', duoRole: 'lead', roundNo, workId },
          });
          return this.store.getWorkflowSession(workId);
        }

        parseRetryCount = 0;
        this.store.complete(leadTask.taskId, leadAttemptId, 'SUCCEEDED', parsed.summary || parsed.message);

        if (parsed.action === 'accept') {
          this.store.setAcceptanceState(leadTask.taskId, 'passed');
          const verArt = this.store.recordArtifact({
            runId,
            taskId: leadTask.taskId,
            attemptId: leadAttemptId,
            kind: 'verification_report',
            content: JSON.stringify(parsed, null, 2),
            metadata: {
              duoRole: 'lead',
              roundNo,
              action: 'accept',
              checks: parsed.checks,
              candidateCommit: lastCandidateCommit || baseCommit,
            },
          });
          const delivery = this.store.ensureDeliveryForRun(runId, {
            summary: parsed.summary || parsed.message,
            branch: builderWt.branch,
            commitSha: lastCandidateCommit || baseCommit,
          });
          const deliveryId = delivery?.id || delivery?.deliveryId || null;
          this.store.upsertHandoff({
            workId,
            runId,
            deliveryId,
            conversationId: session.conversationId,
            roundNo,
            originalGoal: session.goal,
            acceptanceCriteria: config.acceptanceCriteria,
            baseCommit,
            candidateCommit: lastCandidateCommit || baseCommit,
            branch: builderWt.branch,
            diffSummary: lastDiff?.diffSummary || '',
            executorAgentId: config.builderAgentId,
            verifierAgentId: config.leadAgentId,
            verifierTaskId: leadTask.taskId,
            verifierWorkspacePath: leadWt.rootPath,
            verifierCheckedOutCommit: lastCandidateCommit || baseCommit,
            verdict: 'passed',
            verdictSummary: parsed.summary || parsed.message,
            verdictFeedback: parsed.message,
            executedChecks: parsed.checks,
            failingCases: [],
            verificationArtifactId: verArt.id,
            attemptCount: roundNo,
            verifiedAt: new Date().toISOString(),
          });

          let mergeBlocked = false;
          let mergeFallbackNote = '';
          let autoMergedInfo = null;
          if (
            config.autoMergeOnPass &&
            lastCandidateCommit &&
            lastCandidateCommit !== baseCommit &&
            typeof this.orchestrator?.requestMerge === 'function'
          ) {
            try {
              const mergeRes = await this.orchestrator.requestMerge(runId, {
                autopilotMode: config.autopilotMode,
                requireMergeApproval: false,
              });
              if (mergeRes?.autoMerged) {
                autoMergedInfo = mergeRes;
              } else if (mergeRes && !mergeRes.autoMerged) {
                mergeBlocked = true;
                mergeFallbackNote = mergeRes.fallbackReason || '自动合并未完成，需要人工确认';
              }
            } catch (err) {
              if (err?.code !== 'NO_BRANCHES_TO_MERGE') {
                mergeBlocked = true;
                mergeFallbackNote = err?.message || '自动合并触发安全保护，转为人工审批';
              }
            }
          }

          let updated;
          if (!mergeBlocked && config.autoAcceptOnPass) {
            const latestDel = deliveryId ? this.store.getDelivery(deliveryId) : null;
            if (latestDel && latestDel.acceptanceStatus === 'pending') {
              try {
                this.store.acceptDeliveryAtomic({
                  deliveryId,
                  comment: autoMergedInfo
                    ? '无人值守模式自动合并并验收通过（主导者检查通过，未推送）'
                    : '无人值守模式自动验收通过（主导者检查通过）',
                });
              } catch {}
            }
            const curRun = this.store.getRun(runId);
            if (curRun.status !== 'COMPLETED' && !curRun.approvals.some(a => a.decision === 'pending')) {
              this.store.setRunStatus(runId, 'COMPLETED');
            }
            updated = this.store.updateWorkflowSession(workId, {
              phase: 'completed',
              paused: false,
              pauseReason: null,
              pendingQuestion: null,
            });
          } else {
            updated = this.store.updateWorkflowSession(workId, {
              phase: 'waiting_user_confirmation',
              paused: false,
              pauseReason: null,
              pendingQuestion: null,
            });
          }

          const acceptSuffix = mergeBlocked
            ? `\n\n> 注意：${mergeFallbackNote}`
            : (!mergeBlocked && config.autoAcceptOnPass
              ? (autoMergedInfo ? '\n\n（已按无人值守设置自动合并到本地分支并完成验收归档，未自动推送）' : '\n\n（已按自动验收设置完成交付归档）')
              : '');

          this.#addTimelineMessage(updated, runId, {
            content: `**主导者 · ${config.leadAgentName}** 验收通过：\n${parsed.message}${acceptSuffix}`,
            metadata: {
              kind: 'duo_accept',
              duoRole: 'lead',
              agentName: config.leadAgentName,
              roundNo,
              workId,
              checks: parsed.checks,
              deliveryId,
              candidateCommit: lastCandidateCommit || baseCommit,
              autoAccepted: Boolean(!mergeBlocked && config.autoAcceptOnPass),
              autoMerged: Boolean(autoMergedInfo),
            },
          });
          return updated;
        }

        if (parsed.action === 'ask_user') {
          const updated = this.store.updateWorkflowSession(workId, {
            phase: 'waiting_user_input',
            paused: true,
            pauseReason: 'ask_user',
            pendingQuestion: parsed.message,
          });
          this.#addTimelineMessage(updated, runId, {
            content: `**主导者 · ${config.leadAgentName}** 向你提问：\n\n${parsed.message}`,
            metadata: {
              kind: 'duo_question',
              duoRole: 'lead',
              agentName: config.leadAgentName,
              roundNo,
              workId,
              question: parsed.message,
            },
          });
          return updated;
        }

        if (parsed.action === 'abort') {
          this.store.setAcceptanceState(leadTask.taskId, 'failed');
          this.store.upsertHandoff({
            workId,
            runId,
            conversationId: session.conversationId,
            roundNo,
            originalGoal: session.goal,
            acceptanceCriteria: config.acceptanceCriteria,
            baseCommit,
            candidateCommit: lastCandidateCommit || baseCommit,
            branch: builderWt.branch,
            executorAgentId: config.builderAgentId,
            verifierAgentId: config.leadAgentId,
            verifierTaskId: leadTask.taskId,
            verdict: 'blocked',
            verdictSummary: parsed.message,
            blockingReason: parsed.message,
            executedChecks: parsed.checks,
            failingCases: parsed.failingCases,
            attemptCount: roundNo,
            verifiedAt: new Date().toISOString(),
          });
          const updated = this.store.updateWorkflowSession(workId, {
            phase: 'aborted',
            paused: false,
            pauseReason: parsed.message,
            pendingQuestion: null,
          });
          this.#addTimelineMessage(updated, runId, {
            content: `**主导者 · ${config.leadAgentName}** 中止了协作：\n${parsed.message}`,
            metadata: {
              kind: 'duo_abort',
              duoRole: 'lead',
              agentName: config.leadAgentName,
              roundNo,
              workId,
              checks: parsed.checks,
              failingCases: parsed.failingCases,
            },
          });
          return updated;
        }

        // action === 'instruct'
        const targetRound = isReview ? roundNo + 1 : roundNo;
        if (targetRound > config.maxRounds) {
          const updated = this.store.updateWorkflowSession(workId, {
            phase: 'max_rounds_reached',
            paused: true,
            pauseReason: 'max_rounds_reached',
          });
          this.#addTimelineMessage(updated, runId, {
            content: `已达到最大协作轮次（${config.maxRounds} 轮），协作已暂停。主导者最新意见：\n${parsed.message}`,
            metadata: {
              kind: 'duo_max_rounds',
              duoRole: 'lead',
              roundNo,
              maxRounds: config.maxRounds,
              workId,
              failingCases: parsed.failingCases,
            },
          });
          return updated;
        }

        if (isReview && targetRound !== roundNo) {
          this.store.updateWorkflowSession(workId, { currentRoundNo: targetRound });
        }

        this.#addTimelineMessage(session, runId, {
          content: parsed.message,
          metadata: {
            kind: 'duo_instruction',
            duoRole: 'lead',
            toRole: 'builder',
            leadAgentName: config.leadAgentName,
            builderAgentName: config.builderAgentName,
            roundNo: targetRound,
            maxRounds: config.maxRounds,
            workId,
            instruction: parsed.message,
          },
        });

        const buildRes = await this.#executeBuilderStep({
          workId,
          session: this.store.getWorkflowSession(workId),
          config,
          roundNo: targetRound,
          instruction: parsed.message,
          builderWt,
          leadWt,
          baseCommit,
          stepTimeout,
          onEvent,
          isFollowUpSteer: false,
        });

        if (state.pauseRequested || state.stopRequested) break;

        lastBuilderReport = buildRes.builderReport;
        lastDiff = buildRes.diff;
        const madeNewProgress = Boolean(
          buildRes.diff.hasChanges && buildRes.diff.headCommit && buildRes.diff.headCommit !== lastCandidateCommit,
        );
        lastCandidateCommit = buildRes.diff.headCommit;
        lastTestResult = buildRes.testResult;

        const latestAfterBuild = this.store.getWorkflowSession(workId);
        const nextNoProgress = madeNewProgress
          ? 0
          : Number(latestAfterBuild?.consecutiveNoProgress || 0) + 1;
        this.store.updateWorkflowSession(workId, { consecutiveNoProgress: nextNoProgress });

        if (nextNoProgress >= config.noProgressLimit) {
          const pausedSession = this.store.updateWorkflowSession(workId, {
            phase: 'paused',
            paused: true,
            pauseReason: 'no_progress',
          });
          this.#addTimelineMessage(pausedSession, runId, {
            content: `施工方（${config.builderAgentName}）已连续 ${nextNoProgress} 轮未产生新的代码提交，协作已暂停并等待你确认是否继续或调整提示。`,
            metadata: {
              kind: 'duo_no_progress',
              duoRole: 'builder',
              roundNo: targetRound,
              consecutiveNoProgress: nextNoProgress,
              workId,
            },
          });
          return pausedSession;
        }

        nextStep = 'lead_review';
      }

      if (state.pauseRequested) {
        return this.store.updateWorkflowSession(workId, {
          phase: 'paused',
          paused: true,
          pauseReason: state.pauseReason || '用户已暂停',
        });
      }
      return this.store.getWorkflowSession(workId);
    } finally {
      this.activeWorks.delete(workId);
      for (const rId of state.runIds) {
        this.orchestrator?.activeWorkflows?.delete(rId);
      }
    }
  }

  async #executeBuilderStep({
    workId,
    session,
    config,
    roundNo,
    instruction,
    builderWt,
    leadWt,
    baseCommit,
    stepTimeout,
    onEvent,
    isFollowUpSteer,
  }) {
    const runId = session.currentRunId;
    this.store.updateWorkflowSession(workId, { phase: 'building' });

    const builderTask = this.store.addTaskToRun(runId, {
      id: `duo-builder-r${roundNo}-${Date.now().toString(36)}`,
      title: `${roleDisplayTitle('builder', config.builderAgentName)} · 第 ${roundNo} 轮${isFollowUpSteer ? '补充执行' : '施工'}`,
      agentId: config.builderAgentId,
      kind: 'execute',
      mode: 'workspace-write',
    });
    const { attemptId: builderAttemptId } = this.store.startAttempt(builderTask.taskId);

    const builderEnsure = await this.#ensureRoleSession(workId, 'builder', config, builderWt.rootPath, stepTimeout);
    this.#emitResetNoticesIfNeeded(workId, [builderEnsure]);

    const builderGuidance = isFollowUpSteer
      ? []
      : this.#consumeGuidance(workId, 'builder', { roundNo, stage: 'building' });
    const allHandoffs = this.store.listHandoffsForWork(workId, { includeArtifacts: false });
    const builderPrompt = buildBuilderPrompt({
      instruction,
      goal: session.goal,
      leadName: config.leadAgentName,
      builderName: config.builderAgentName,
      roundNo,
      maxRounds: config.maxRounds,
      worktreePath: builderWt.rootPath,
      acceptanceCriteria: config.acceptanceCriteria,
      userGuidance: isFollowUpSteer ? [] : builderGuidance,
      degradedReset: builderEnsure.degradedReset,
      handoffSummary: builderEnsure.degradedReset ? summarizeSessionHandoff(session, allHandoffs) : '',
      isFollowUpSteer,
    });

    const toolEvents = [];
    const wrappedEvent = evt => {
      if (evt?.kind === 'tool' && evt.phase === 'finished') {
        toolEvents.push(evt.toolName);
      }
      onEvent?.(evt);
    };

    let buildTurn;
    try {
      buildTurn = await this.sessionPool.runTurn({
        workId,
        role: 'builder',
        profile: config.builderProfile,
        cwd: builderWt.rootPath,
        resumeSessionId: session.builderSessionRef,
        sessionMode: config.builderSessionMode,
        promptText: builderPrompt,
        runtimeMode: config.builderRuntimeMode,
        interactionMode: config.interactionMode,
        scopeKey: `duo:${workId}:builder`,
        runId,
        taskId: builderTask.taskId,
        attemptId: builderAttemptId,
        timeoutMs: stepTimeout,
        onEvent: wrappedEvent,
      });
    } catch (err) {
      this.store.complete(builderTask.taskId, builderAttemptId, 'FAILED', err?.message || '施工方执行失败');
      throw err;
    }

    if (buildTurn.usage) {
      const fresh = this.store.getWorkflowSession(workId);
      this.store.updateWorkflowSession(workId, {
        tokenUsage: mergeTokenUsage(fresh?.tokenUsage, 'builder', buildTurn.usage),
        builderSessionRef: buildTurn.sessionId || fresh?.builderSessionRef || null,
      });
    } else if (buildTurn.sessionId) {
      this.store.updateWorkflowSession(workId, { builderSessionRef: buildTurn.sessionId });
    }

    const diff = await commitAndCollectWorktreeDiff({
      worktreePath: builderWt.rootPath,
      baseCommit,
      commitMessage: `Orca duo round ${roundNo}: ${config.builderAgentName}`,
    });

    this.store.recordWorkspace({
      runId,
      taskId: builderTask.taskId,
      projectRoot: session.projectRoot,
      rootPath: builderWt.rootPath,
      branch: builderWt.branch,
      baseCommit,
      headCommit: diff.headCommit,
      status: 'COMPLETED',
      diffSummary: diff.diffSummary,
    });

    const diffArt = this.store.recordArtifact({
      runId,
      taskId: builderTask.taskId,
      attemptId: builderAttemptId,
      kind: 'git_diff',
      content: diff.diffText || diff.diffSummary,
      metadata: {
        branch: builderWt.branch,
        baseCommit,
        headCommit: diff.headCommit,
        changedFiles: diff.changedFiles,
        diffSummary: diff.diffSummary,
        roundNo,
      },
    });

    let testResult = null;
    if (config.testCommand) {
      testResult = await runWorkspaceTests({
        cwd: builderWt.rootPath,
        command: config.testCommand,
        store: this.store,
        runId,
        taskId: builderTask.taskId,
        branch: builderWt.branch,
        headCommit: diff.headCommit,
      }).catch(err => ({ ok: false, command: config.testCommand, summary: err?.message || '测试运行失败', output: '' }));
    }

    if (diff.headCommit && leadWt?.rootPath) {
      await checkoutVerificationCommit(leadWt.rootPath, diff.headCommit).catch(() => {});
    }

    this.store.complete(builderTask.taskId, builderAttemptId, 'SUCCEEDED', buildTurn.text || diff.diffSummary);

    this.store.upsertHandoff({
      workId,
      runId,
      conversationId: session.conversationId,
      roundNo,
      originalGoal: session.goal,
      acceptanceCriteria: config.acceptanceCriteria,
      baseCommit,
      candidateCommit: diff.headCommit,
      branch: builderWt.branch,
      diffArtifactId: diffArt.id,
      diffSummary: diff.diffSummary,
      executorAgentId: config.builderAgentId,
      executorTaskId: builderTask.taskId,
      executorTest: testResult,
      verifierAgentId: config.leadAgentId,
      verifierWorkspacePath: leadWt?.rootPath || null,
      verifierCheckedOutCommit: diff.headCommit,
      verdict: 'pending',
    });

    this.#addTimelineMessage(session, runId, {
      content: buildTurn.text || `第 ${roundNo} 轮施工已完成（${diff.diffSummary}）。`,
      metadata: {
        kind: 'duo_builder_report',
        duoRole: 'builder',
        agentId: config.builderAgentId,
        agentName: config.builderAgentName,
        taskId: builderTask.taskId,
        attemptId: builderAttemptId,
        roundNo,
        workId,
        changedFiles: diff.changedFiles,
        diffSummary: diff.diffSummary,
        headCommit: diff.headCommit,
        tools: [...new Set(toolEvents)],
        testResult: testResult ? { ok: testResult.ok, command: testResult.command, summary: testResult.summary } : null,
      },
    });

    return {
      builderReport: buildTurn.text || '',
      diff,
      testResult,
      taskId: builderTask.taskId,
      attemptId: builderAttemptId,
    };
  }

  async #ensureRoleSession(workId, role, config, cwd, timeoutMs) {
    const session = this.store.getWorkflowSession(workId);
    const profile = role === 'lead' ? config.leadProfile : config.builderProfile;
    const resumeSessionId = role === 'lead' ? session?.leadSessionRef : session?.builderSessionRef;
    const sessionMode = role === 'lead' ? config.leadSessionMode : config.builderSessionMode;
    const runtimeMode = role === 'lead' ? config.leadRuntimeMode : config.builderRuntimeMode;

    const ensured = await this.sessionPool.ensureSession({
      workId,
      role,
      profile,
      cwd,
      resumeSessionId,
      sessionMode,
      runtimeMode,
      interactionMode: config.interactionMode,
      timeoutMs,
    });

    if (ensured.sessionId) {
      this.store.updateWorkflowSession(
        workId,
        role === 'lead' ? { leadSessionRef: ensured.sessionId } : { builderSessionRef: ensured.sessionId },
      );
    }
    return { role, agentName: profile?.name || profile?.id, ...ensured };
  }

  #emitResetNoticesIfNeeded(workId, results = []) {
    const session = this.store.getWorkflowSession(workId);
    if (!session) return;
    for (const res of results) {
      if (!res?.degradedReset) continue;
      const roleText = res.role === 'lead' ? '主导者' : '施工方';
      this.#addTimelineMessage(session, session.currentRunId, {
        content: `${roleText}（${res.agentName}）不支持历史会话恢复，已重新开会话并注入完整交接上下文。`,
        metadata: {
          kind: 'duo_session_reset',
          duoRole: res.role,
          agentName: res.agentName,
          workId,
          roundNo: session.currentRoundNo,
        },
      });
    }
  }

  #consumeGuidance(workId, targetRole, { roundNo = 1, stage = 'lead' } = {}) {
    const session = this.store.getWorkflowSession(workId);
    const all = Array.isArray(session?.userGuidance) ? session.userGuidance : [];
    const matched = all.filter(item => (
      item &&
      !item.appliedInRound &&
      (item.targetRole || 'lead') === targetRole
    ));
    if (matched.length) {
      this.store.markWorkflowGuidanceApplied(workId, matched.map(m => m.id), { roundNo, stage });
    }
    return matched;
  }

  #addTimelineMessage(session, runId, { role = 'assistant', content, metadata = {} }) {
    if (!session?.conversationId || !this.store?.addMessage) return null;
    try {
      return this.store.addMessage({
        conversationId: session.conversationId,
        runId: runId || session.currentRunId || null,
        role,
        content,
        metadata,
      });
    } catch {
      return null;
    }
  }
}
