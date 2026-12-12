import { WORKFLOW_MODE_ORCHESTRATION } from './orchestration-directive.mjs';

/**
 * Concise, explicit review verdict output protocol injected into native `/orchestration`
 * review subtasks (initial review, dynamic review, re-review, and post-question continuation).
 */
export const ORCHESTRATION_REVIEW_VERDICT_INSTRUCTION = [
  '【独立只读审查结论格式（必须严格遵守）】',
  '完成核查后，请在回复中单独一行输出无歧义结论，仅限以下格式之一：',
  '- 通过：`REVIEW_PASSED: <核验依据>`',
  '- 需修改：`REVIEW_FAILED: <具体问题与修改要求>`',
  '- 或独立完整 JSON 块：```json {"verdict":"passed"|"changes_requested","summary":"..."} ```',
  '切勿只在普通正文中顺带提及关键词；证据不足或无法确认时请直接说明原因，不要输出通过标记。',
].join('\n');

const PROMPT_CHOICE_ECHO_RE = /\b(?:REVIEW_PASSED|REVIEW_FAILED)\s*(?:或|\/|\||or)\s*(?:REVIEW_FAILED|REVIEW_PASSED)\b|审查通过\s*(?:或|\/|\|)\s*审查未通过|评审通过\s*(?:或|\/|\|)\s*评审未通过|需要修改\s*(?:或|\/|\|)\s*无需修改/gi;

// Neutralize "no changes needed" phrases so legacy / tail checks never misclassify them as fail.
const NO_CHANGES_PHRASE_RE = /无需(?:做?任何)?修改|无须(?:做?任何)?修改|不需要(?:做?任何)?修改|不用(?:做?任何)?修改|不必(?:做?任何)?修改|无需改动|不需要改动|无需返工|未发现需要?修改|没有需要?修改|不存在需要?修改|\bno\s+(?:further\s+)?changes?\s+(?:needed|required|requested)\b|\bnothing\s+to\s+change\b/gi;

// Example/template cues immediately preceding a fenced JSON block.
const EXAMPLE_PREFIX_RE = /(?:示例|样例|范例|举例|模板|格式|参考格式|输出格式|如下格式|例如|比如|举个例子|example|sample|template|schema|format|e\.g\.|for\s+instance)[\s:：,，(（\-—–]*$/i;

// Strict whitelist patterns (anchored whole-line, never arbitrary prose substring matching).
const STRICT_PASS_MARKER_LINE_RE = /^(?:(?:最终|实际|独立|复审)?(?:审查|评审|验收)?结论\s*[:：]\s*|verdict\s*[:：]\s*)?(?:REVIEW_PASSED|PASS_REVIEW|APPROVED)(?:\s*(?:[:：\-—–]\s*(.*)|[.。!！]?))?$/i;
const STRICT_FAIL_MARKER_LINE_RE = /^(?:(?:最终|实际|独立|复审)?(?:审查|评审|验收)?结论\s*[:：]\s*|verdict\s*[:：]\s*)?(?:REVIEW_FAILED|CHANGES_REQUESTED|REJECTED|FAILED_REVIEW)(?:\s*(?:[:：\-—–]\s*(.*)|[.。!！]?))?$/i;
const STRICT_PASS_SHORT_LINE_RE = /^(?:(?:最终|实际|独立|复审)?(?:审查|评审|验收)?结论\s*[:：]\s*)?(?:(?:本轮|本次|最终)?(?:独立)?(?:只读)?(?:审查|评审|复审|验收)(?:结果)?(?:已)?通过)(?:\s*(?:[。！!]|[:：]\s*([^？?]+)))?$/;
const STRICT_FAIL_SHORT_LINE_RE = /^(?:(?:最终|实际|独立|复审)?(?:审查|评审|验收)?结论\s*[:：]\s*)?(?:(?:本轮|本次|最终|实际)?(?:独立)?(?:只读)?(?:审查|评审|复审|验收)(?:结果)?(?:未通过|不通过)|(?:需要修改|需修改|要求修改|打回返工))(?:\s*(?:[。！!]|[:：，,]\s*([^？?]+)))?$/;

// Opposing signals used ONLY to detect contradictions against an already-matched whitelisted verdict.
const OPPOSING_FAIL_OR_NEGATION_RE = /\b(?:REVIEW_FAILED|CHANGES_REQUESTED|REJECTED|FAILED_REVIEW|NOT[_\s]+APPROVED|NOT[_\s]+REVIEW_PASSED)\b|审查未通过|评审未通过|验收未通过|验收不通过|审查不通过|评审不通过|需要修改|需修改|要求修改|打回返工|无法确认|不能确认|未能确认|尚不能确认|尚无法确认/i;
const OPPOSING_PASS_RE = /(?<!未|不|非|无|否|难|尚)\b(?:REVIEW_PASSED|PASS_REVIEW|APPROVED)\b/i;

// Legacy non-orchestration (`strict: false`) markers.
const LEGACY_FAIL_RE = /\b(?:REVIEW_FAILED|CHANGES_REQUESTED|REJECTED|REJECT|FAILED_REVIEW|NOT[_\s]+APPROVED|NOT[_\s]+REVIEW_PASSED)\b|审查未通过|评审未通过|验收未通过|验收不通过|审查不通过|评审不通过|需要修改|需修改|要求修改|打回返工/i;
const LEGACY_PASS_RE = /(?<!未|不|非|无|否|难|尚)\b(?:REVIEW_PASSED|PASS_REVIEW|APPROVED)\b|(?<!未|不|非|无|否|难|尚)(?:审查已?通过|评审已?通过|验收已?通过)/i;

const STRUCTURED_PASS_VALUES = new Set(['passed', 'pass', 'approved', 'approve', 'review_passed']);
const STRUCTURED_FAIL_VALUES = new Set([
  'failed', 'fail', 'changes_requested', 'request_changes', 'needs_changes',
  'rejected', 'reject', 'review_failed', 'rework',
]);
const STRUCTURED_AMBIGUOUS_VALUES = new Set(['ambiguous', 'unclear', 'unknown', 'needs_human', 'manual', 'pending']);

function mapStructuredStringVerdict(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const norm = raw.trim().toLowerCase();
  if (STRUCTURED_PASS_VALUES.has(norm)) return 'passed';
  if (STRUCTURED_FAIL_VALUES.has(norm)) return 'changes_requested';
  if (STRUCTURED_AMBIGUOUS_VALUES.has(norm)) return 'ambiguous';
  return null;
}

/**
 * Inspect explicit review-verdict keys of a structured JSON object (`passed`, `verdict`,
 * `reviewVerdict`, `decision`). Intentionally ignores generic `status`/`action` keys so
 * unrelated tool or build JSON cannot falsely trigger a review verdict.
 */
function classifyStructuredVerdict(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const signals = new Set();

  if (typeof obj.passed === 'boolean') {
    signals.add(obj.passed ? 'passed' : 'changes_requested');
  }
  const stringFields = [obj.verdict, obj.reviewVerdict, obj.decision];
  for (const field of stringFields) {
    const mapped = mapStructuredStringVerdict(field);
    if (mapped) signals.add(mapped);
  }

  if (signals.size === 0) return null;
  if (signals.has('ambiguous')) {
    return {
      verdict: 'ambiguous',
      passed: false,
      ambiguous: true,
      source: 'structured',
      reason: '结构化审查结果标记为不明确，需人工确认。',
    };
  }
  if (signals.size > 1) {
    return {
      verdict: 'ambiguous',
      passed: false,
      ambiguous: true,
      source: 'structured_conflict',
      reason: '结构化审查结果同时包含通过与需修改/拒绝字段，存在矛盾，需人工确认。',
    };
  }
  const only = [...signals][0];
  if (only === 'passed') {
    return { verdict: 'passed', passed: true, ambiguous: false, source: 'structured', reason: '' };
  }
  return { verdict: 'changes_requested', passed: false, ambiguous: false, source: 'structured', reason: '' };
}

function isPrecededByExampleCue(text, fenceIndex) {
  const before = text.slice(Math.max(0, fenceIndex - 120), fenceIndex).trimEnd();
  if (!before) return false;
  const lastLines = before.split(/\r?\n/).slice(-2).join(' ').trim();
  return EXAMPLE_PREFIX_RE.test(lastLines);
}

/**
 * Extract fenced JSON blocks (distinguishing example/template blocks from actual payload blocks)
 * and return remaining non-fence prose so prose-vs-JSON contradictions are always detected.
 */
function parseStructuredAndProse(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) {
    return { structuredBlocks: [], hadExampleStructured: false, proseText: '' };
  }

  // Whole-document standalone JSON object
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const classified = classifyStructuredVerdict(parsed);
        if (classified) {
          return { structuredBlocks: [classified], hadExampleStructured: false, proseText: '' };
        }
        // Standalone JSON object with no explicit review verdict keys -> do not fall through to prose heuristics.
        return { structuredBlocks: [], hadExampleStructured: false, proseText: '' };
      }
    } catch {}
  }

  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  const structuredBlocks = [];
  let hadExampleStructured = false;
  const proseParts = [];
  let cursor = 0;

  for (const match of text.matchAll(fenceRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    proseParts.push(text.slice(cursor, start));
    cursor = end;

    const candidate = String(match[1] || '').trim();
    let parsed = null;
    if (candidate.startsWith('{') && candidate.endsWith('}')) {
      try {
        const obj = JSON.parse(candidate);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj;
      } catch {}
    }

    const classified = parsed ? classifyStructuredVerdict(parsed) : null;
    if (classified) {
      if (isPrecededByExampleCue(text, start)) {
        hadExampleStructured = true;
      } else {
        structuredBlocks.push(classified);
      }
    }
  }
  proseParts.push(text.slice(cursor));
  return {
    structuredBlocks,
    hadExampleStructured,
    proseText: proseParts.join('\n').trim(),
  };
}

function normalizeWhitelistLine(rawLine) {
  let line = String(rawLine ?? '').trim();
  if (!line) return '';
  // Strip harmless markdown structural prefixes (headings, bullets, blockquotes) without stripping natural-language words.
  line = line.replace(/^(?:>+\s*|#{1,6}\s+|[-*•]\s+|\d+[.)]\s+)/, '').trim();
  // Unwrap outer bold/code emphasis on the line or leading token (e.g. `**REVIEW_PASSED**: ok` -> `REVIEW_PASSED: ok`).
  line = line.replace(/^\*\*([^*]+)\*\*/, '$1').replace(/^__([^_]+)__/, '$1').replace(/^`([^`]+)`/, '$1').trim();
  line = line.replace(/(\*\*|__)$/, '').trim();
  return line;
}

function classifyStrictWhitelistLine(rawLine) {
  const line = normalizeWhitelistLine(rawLine);
  if (!line) return null;
  if (/[？?]\s*$/.test(line)) return null;

  const passMarker = line.match(STRICT_PASS_MARKER_LINE_RE);
  if (passMarker) {
    const tail = String(passMarker[1] || '').replace(PROMPT_CHOICE_ECHO_RE, ' ').replace(NO_CHANGES_PHRASE_RE, ' ');
    if (OPPOSING_FAIL_OR_NEGATION_RE.test(tail)) {
      return { verdict: 'ambiguous', reason: '通过标记行同时包含否定或未通过内容，存在矛盾，需人工确认。' };
    }
    return { verdict: 'passed' };
  }

  const failMarker = line.match(STRICT_FAIL_MARKER_LINE_RE);
  if (failMarker) {
    const tail = String(failMarker[1] || '').replace(PROMPT_CHOICE_ECHO_RE, ' ');
    if (OPPOSING_PASS_RE.test(tail)) {
      return { verdict: 'ambiguous', reason: '未通过标记行同时包含通过标记，存在矛盾，需人工确认。' };
    }
    return { verdict: 'changes_requested' };
  }

  const passShort = line.match(STRICT_PASS_SHORT_LINE_RE);
  if (passShort) {
    const tail = String(passShort[1] || '').replace(PROMPT_CHOICE_ECHO_RE, ' ').replace(NO_CHANGES_PHRASE_RE, ' ');
    if (OPPOSING_FAIL_OR_NEGATION_RE.test(tail)) {
      return { verdict: 'ambiguous', reason: '审查通过结论行同时包含否定或未通过内容，存在矛盾，需人工确认。' };
    }
    return { verdict: 'passed' };
  }

  const failShort = line.match(STRICT_FAIL_SHORT_LINE_RE);
  if (failShort) {
    const tail = String(failShort[1] || '').replace(PROMPT_CHOICE_ECHO_RE, ' ');
    if (OPPOSING_PASS_RE.test(tail)) {
      return { verdict: 'ambiguous', reason: '审查未通过结论行同时包含通过标记，存在矛盾，需人工确认。' };
    }
    return { verdict: 'changes_requested' };
  }

  return null;
}

/**
 * Classify a reviewer task's textual output into an explicit review verdict.
 * Distinguishes process exit success (task.state === 'SUCCEEDED') from review approval.
 *
 * - `strict: true` (default for native `/orchestration` runs): small explicit whitelist protocol.
 *   Only accepts standalone structured review JSON (`passed`/`verdict`/`reviewVerdict`/`decision`),
 *   explicit marker lines (`REVIEW_PASSED: ...` / `REVIEW_FAILED: ...`), or explicit standalone
 *   conclusion short lines. Ordinary prose mentioning keywords never triggers pass or auto-rework;
 *   any conflict/contradiction or unrecognized format returns `verdict: 'ambiguous'`.
 * - `strict: false` (legacy non-orchestration compatibility): preserves existing behavior where
 *   non-failing review output passes unless an explicit failure marker is present (still avoiding
 *   false-matching "无需修改" as "需修改").
 */
export function classifyReviewVerdict(rawOutput, { strict = false } = {}) {
  const text = String(rawOutput ?? '').trim();
  if (!text) {
    if (strict) {
      return {
        verdict: 'ambiguous',
        passed: false,
        ambiguous: true,
        source: 'empty',
        reason: '审查输出为空，无法确认评审是否通过。',
      };
    }
    return { verdict: 'passed', passed: true, ambiguous: false, source: 'legacy_default', reason: '' };
  }

  const { structuredBlocks, hadExampleStructured, proseText } = parseStructuredAndProse(text);

  if (!strict) {
    const sanitizedLegacy = proseText.replace(PROMPT_CHOICE_ECHO_RE, ' ').replace(NO_CHANGES_PHRASE_RE, ' ');
    const hasLegacyFail = LEGACY_FAIL_RE.test(sanitizedLegacy);
    const hasLegacyPass = LEGACY_PASS_RE.test(sanitizedLegacy);

    if (structuredBlocks.length > 0) {
      const uniqueVerdicts = new Set(structuredBlocks.map(b => b.verdict));
      if (uniqueVerdicts.size === 1 && !uniqueVerdicts.has('ambiguous')) {
        const v = structuredBlocks[0];
        if (v.verdict === 'passed' && hasLegacyFail) {
          return { verdict: 'changes_requested', passed: false, ambiguous: false, source: 'marker', reason: '' };
        }
        return v;
      }
      if (uniqueVerdicts.has('changes_requested')) {
        return { verdict: 'changes_requested', passed: false, ambiguous: false, source: 'structured', reason: '' };
      }
    }
    if (hasLegacyFail && !hasLegacyPass) {
      return { verdict: 'changes_requested', passed: false, ambiguous: false, source: 'marker', reason: '' };
    }
    if (hasLegacyPass && !hasLegacyFail) {
      return { verdict: 'passed', passed: true, ambiguous: false, source: 'marker', reason: '' };
    }
    if (hasLegacyFail) {
      return { verdict: 'changes_requested', passed: false, ambiguous: false, source: 'marker', reason: '' };
    }
    return { verdict: 'passed', passed: true, ambiguous: false, source: 'legacy_default', reason: '' };
  }

  // === STRICT MODE (native /orchestration): Explicit Whitelist Protocol ===
  // 1. Validate all non-example structured verdict JSON blocks.
  let structuredVerdict = null;
  if (structuredBlocks.length > 0) {
    if (structuredBlocks.some(b => b.ambiguous)) {
      const amb = structuredBlocks.find(b => b.ambiguous);
      return {
        verdict: 'ambiguous',
        passed: false,
        ambiguous: true,
        source: amb.source || 'structured',
        reason: amb.reason || '结构化审查结论不明确或存在矛盾，需人工确认。',
      };
    }
    const distinct = new Set(structuredBlocks.map(b => b.verdict));
    if (distinct.size > 1) {
      return {
        verdict: 'ambiguous',
        passed: false,
        ambiguous: true,
        source: 'structured_conflict',
        reason: '审查输出包含多个相互矛盾的结构化结论，需人工确认。',
      };
    }
    structuredVerdict = structuredBlocks[0].verdict;
  }

  // 2. Scan lines against the strict whitelist ONLY (ordinary prose lines never trigger pass or fail).
  const proseLines = proseText ? proseText.split(/\r?\n/) : [];
  const lineVerdicts = [];
  const nonWhitelistLines = [];
  for (const rawLine of proseLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const hit = classifyStrictWhitelistLine(trimmed);
    if (hit) {
      lineVerdicts.push(hit);
    } else {
      nonWhitelistLines.push(trimmed);
    }
  }

  if (lineVerdicts.some(v => v.verdict === 'ambiguous')) {
    const amb = lineVerdicts.find(v => v.verdict === 'ambiguous');
    return {
      verdict: 'ambiguous',
      passed: false,
      ambiguous: true,
      source: 'contradictory',
      reason: amb.reason || '审查结论行存在矛盾，需人工确认。',
    };
  }

  const allSignals = new Set();
  if (structuredVerdict) allSignals.add(structuredVerdict);
  for (const lv of lineVerdicts) allSignals.add(lv.verdict);

  if (allSignals.size > 1) {
    return {
      verdict: 'ambiguous',
      passed: false,
      ambiguous: true,
      source: 'contradictory',
      reason: '审查输出同时包含通过与未通过结论，存在冲突，需人工确认。',
    };
  }

  if (allSignals.size === 1) {
    const candidate = [...allSignals][0];
    const remainingProse = nonWhitelistLines
      .join('\n')
      .replace(PROMPT_CHOICE_ECHO_RE, ' ')
      .replace(NO_CHANGES_PHRASE_RE, ' ');

    if (candidate === 'passed' && OPPOSING_FAIL_OR_NEGATION_RE.test(remainingProse)) {
      return {
        verdict: 'ambiguous',
        passed: false,
        ambiguous: true,
        source: 'contradictory',
        reason: '审查结论与正文中的未通过/无法确认表述存在冲突，需人工确认。',
      };
    }
    if (candidate === 'changes_requested' && OPPOSING_PASS_RE.test(remainingProse)) {
      return {
        verdict: 'ambiguous',
        passed: false,
        ambiguous: true,
        source: 'contradictory',
        reason: '审查未通过结论与正文中的通过标记存在冲突，需人工确认。',
      };
    }

    const source = structuredVerdict ? 'structured' : 'whitelist_line';
    return candidate === 'passed'
      ? { verdict: 'passed', passed: true, ambiguous: false, source, reason: '' }
      : { verdict: 'changes_requested', passed: false, ambiguous: false, source, reason: '' };
  }

  return {
    verdict: 'ambiguous',
    passed: false,
    ambiguous: true,
    source: hadExampleStructured ? 'example_only' : 'unclassified',
    reason: hadExampleStructured
      ? '审查输出仅包含示例格式块，缺少独立明确的最终评审结论，需人工确认。'
      : '审查输出未按明确格式给出独立结论（如单独一行 REVIEW_PASSED: 依据 / REVIEW_FAILED: 问题，或完整结构化 JSON），需人工确认。',
  };
}

function buildTaskLookup(tasks = []) {
  const list = Array.isArray(tasks) ? tasks : [];
  const byKey = new Map();
  const byId = new Map();
  for (const t of list) {
    if (!t) continue;
    if (t.planKey) byKey.set(t.planKey, t);
    if (t.taskId) byId.set(t.taskId, t);
  }
  return { list, byKey, byId };
}

export function isWriteOrRepairTask(task) {
  if (!task) return false;
  if (task.kind === 'review' || task.kind === 'merge') return false;
  return task.mode === 'workspace-write' || task.kind === 'repair';
}

export function isPassedReadOnlyReview(task) {
  return Boolean(
    task
    && task.kind === 'review'
    && task.mode === 'read-only'
    && task.state === 'SUCCEEDED'
    && task.acceptanceState === 'passed',
  );
}

/**
 * Collect all transitive upstream ancestor tasks covered by `startTask`
 * via `dependsOn` (planKey), `reviewedTaskIds` (taskId), and `parentId` (taskId).
 */
export function collectTransitiveCoveredTaskIds(startTask, tasks = []) {
  const { byKey, byId } = buildTaskLookup(tasks);
  const coveredIds = new Set();
  const stack = [];

  const pushTask = t => {
    if (!t || !t.taskId || t.taskId === startTask?.taskId || coveredIds.has(t.taskId)) return;
    coveredIds.add(t.taskId);
    stack.push(t);
  };

  for (const depKey of startTask?.dependsOn || []) {
    pushTask(byKey.get(depKey));
  }
  if (startTask?.kind === 'review') {
    for (const tid of startTask?.reviewedTaskIds || []) {
      pushTask(byId.get(tid));
    }
  }
  if (startTask?.parentId) {
    pushTask(byId.get(startTask.parentId));
  }

  while (stack.length > 0) {
    const cur = stack.pop();
    for (const depKey of cur?.dependsOn || []) {
      pushTask(byKey.get(depKey));
    }
    if (cur?.kind === 'review') {
      for (const tid of cur?.reviewedTaskIds || []) {
        pushTask(byId.get(tid));
      }
    }
    if (cur?.parentId) {
      pushTask(byId.get(cur.parentId));
    }
  }
  return coveredIds;
}

function getReviewTargetWriteIds(reviewTask, tasks = []) {
  const { byId } = buildTaskLookup(tasks);
  const ancestors = collectTransitiveCoveredTaskIds(reviewTask, tasks);
  const targets = new Set();
  for (const tid of ancestors) {
    const t = byId.get(tid);
    if (t && isWriteOrRepairTask(t)) targets.add(tid);
  }
  return targets;
}

/**
 * Check whether an unpassed review task is genuinely superseded by a valid downstream
 * passed read-only re-review (ordinary non-review successors like `report` NEVER erase a failed review).
 */
export function isReviewSupersededByValidReReview(reviewTask, tasks = []) {
  if (!reviewTask || reviewTask.kind !== 'review') return false;
  const list = Array.isArray(tasks) ? tasks : [];
  const revIndex = list.findIndex(t => t === reviewTask || (reviewTask.taskId && t?.taskId === reviewTask.taskId));
  const revTargets = getReviewTargetWriteIds(reviewTask, list);
  const derivedRepairs = list.filter(
    t => t?.kind === 'repair' && (
      (reviewTask.taskId && t.parentId === reviewTask.taskId)
      || (reviewTask.planKey && (t.dependsOn || []).includes(reviewTask.planKey))
    ),
  );

  for (let i = 0; i < list.length; i += 1) {
    const cand = list[i];
    if (!cand || cand === reviewTask || (reviewTask.taskId && cand.taskId === reviewTask.taskId)) continue;
    if (!isPassedReadOnlyReview(cand)) continue;
    const candCovered = collectTransitiveCoveredTaskIds(cand, list);
    // Direct or transitive lineage: e.g. review1 -> repair1 -> re-review1, or multi-round chain.
    if (reviewTask.taskId && candCovered.has(reviewTask.taskId)) {
      return true;
    }
    // Later independent passed read-only review covering all of rev's write/repair targets and derived repairs.
    if (i > revIndex && revTargets.size > 0) {
      const coversAllTargets = [...revTargets].every(tid => candCovered.has(tid));
      const coversAllDerivedRepairs = derivedRepairs.every(rep => candCovered.has(rep.taskId));
      if (coversAllTargets && coversAllDerivedRepairs) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Return review tasks in a run that have NOT been superseded by a valid passed read-only re-review.
 * Ordinary downstream tasks (e.g. a read-only `report` depending on a failed review) do NOT
 * supersede a failed review.
 */
export function getLeafReviewTasks(tasks = []) {
  const list = Array.isArray(tasks) ? tasks : [];
  const reviews = list.filter(t => t?.kind === 'review');
  return reviews.filter(rev => !isReviewSupersededByValidReReview(rev, list));
}

export function getUnpassedLeafReviewTasks(tasks = [], workflowMode = null) {
  const requireExplicitReadOnly = workflowMode === WORKFLOW_MODE_ORCHESTRATION;
  return getLeafReviewTasks(tasks).filter(t => (
    t.acceptanceState !== 'passed'
    || (requireExplicitReadOnly ? t.mode !== 'read-only' : t.mode === 'workspace-write')
  ));
}

/**
 * For native `/orchestration` runs, return every write/repair task that is NOT transitively
 * covered by at least one passed read-only review task (`kind === 'review' && mode === 'read-only' &&
 * state === 'SUCCEEDED' && acceptanceState === 'passed'`).
 */
export function getUncoveredWriteOrRepairTasks(tasks = [], workflowMode = null) {
  if (workflowMode !== WORKFLOW_MODE_ORCHESTRATION) return [];
  const list = Array.isArray(tasks) ? tasks : [];
  const writeTasks = list.filter(isWriteOrRepairTask);
  if (!writeTasks.length) return [];

  const passedReviews = list.filter(isPassedReadOnlyReview);
  if (!passedReviews.length) return writeTasks;

  const coveredSet = new Set();
  for (const rev of passedReviews) {
    for (const tid of collectTransitiveCoveredTaskIds(rev, list)) {
      coveredSet.add(tid);
    }
  }
  return writeTasks.filter(w => !coveredSet.has(w.taskId));
}

export function hasUncoveredRepairTask(tasks = [], workflowMode = null) {
  return getUncoveredWriteOrRepairTasks(tasks, workflowMode).some(t => t.kind === 'repair');
}

/**
 * Authoritative predicate for whether a Run may transition to `COMPLETED`.
 * - Prevents reviewer process exit (`state === 'SUCCEEDED'`) from prematurely completing a Run
 *   when a review has not passed acceptance (`acceptanceState === 'passed'`).
 * - Ordinary non-review downstream tasks cannot erase an unpassed/failed review; only a valid
 *   passed read-only re-review supersedes it.
 * - For native `/orchestration` runs, every `workspace-write` and `repair` task must be
 *   transitively covered by an actual passed read-only review task. Pure read-only orchestration
 *   runs (zero write/repair tasks, zero unpassed reviews) and non-orchestration runs remain compatible.
 */
export function canRunMarkCompleted(run) {
  if (!run || run.status !== 'ACTIVE') return false;
  const tasks = Array.isArray(run.tasks) ? run.tasks : [];
  if (tasks.length === 0) return false;
  if (!tasks.every(t => t.state === 'SUCCEEDED')) return false;
  if ((run.approvals || []).some(a => a.decision === 'pending')) return false;
  if ((run.questions || []).some(q => q.status === 'pending')) return false;

  const reviewTasks = tasks.filter(t => t.kind === 'review');
  if (reviewTasks.length > 0 && getUnpassedLeafReviewTasks(tasks, run.workflowMode).length > 0) {
    return false;
  }
  if (run.workflowMode === WORKFLOW_MODE_ORCHESTRATION) {
    if (getUncoveredWriteOrRepairTasks(tasks, run.workflowMode).length > 0) {
      return false;
    }
  }
  return true;
}

/**
 * Resolve the upstream `execute` / `repair` task IDs reviewed by `reviewTask`,
 * falling back to transitive `dependsOn` traversal for planned `/orchestration` review tasks.
 */
export function resolveReviewedTaskIds(reviewTask, runTasks = []) {
  if (Array.isArray(reviewTask?.reviewedTaskIds) && reviewTask.reviewedTaskIds.length > 0) {
    return [...new Set(reviewTask.reviewedTaskIds)];
  }
  const byKey = new Map((runTasks || []).map(t => [t.planKey, t]));
  const visited = new Set();
  const collected = [];
  const visit = planKey => {
    if (!planKey || visited.has(planKey)) return;
    visited.add(planKey);
    const upstream = byKey.get(planKey);
    if (!upstream) return;
    if (['execute', 'repair'].includes(upstream.kind)) {
      collected.push(upstream.taskId);
    }
    for (const dep of upstream.dependsOn || []) {
      visit(dep);
    }
  };
  for (const dep of reviewTask?.dependsOn || []) {
    visit(dep);
  }
  return [...new Set(collected)];
}

/**
 * Deterministically evaluate any newly `SUCCEEDED` unevaluated `review` tasks in a native
 * `/orchestration` run, reusing `orchestrator.evaluateReviewOutcome`, task dependencies,
 * repair-round limits, and original team/task budgets.
 */
export function evaluatePendingOrchestrationReviews({
  store,
  orchestrator,
  runId,
  allowedTeamIds = null,
  evaluatedAmbiguousIds = new Set(),
  onReworkCreated = null,
}) {
  const run = store.getRun(runId);
  if (run.workflowMode !== WORKFLOW_MODE_ORCHESTRATION) {
    return { evaluations: [], manualIntervention: null, createdRework: [] };
  }

  const pendingReviews = (run.tasks || []).filter(
    t => t.kind === 'review'
      && t.state === 'SUCCEEDED'
      && t.acceptanceState === 'pending'
      && !evaluatedAmbiguousIds.has(t.taskId),
  );
  if (!pendingReviews.length) {
    return { evaluations: [], manualIntervention: null, createdRework: [] };
  }

  const evaluations = [];
  const createdRework = [];
  let manualIntervention = null;

  for (const rev of pendingReviews) {
    const outcome = orchestrator.evaluateReviewOutcome(rev.taskId, {
      strictVerdict: true,
      autoCreateRepair: true,
      createReReview: true,
      allowedTeamIds,
    });
    evaluations.push({
      taskId: rev.taskId,
      planKey: rev.planKey,
      ...outcome,
    });

    if (outcome.passed) continue;

    if (outcome.ambiguous) {
      evaluatedAmbiguousIds.add(rev.taskId);
      manualIntervention = manualIntervention || {
        reason: 'review_ambiguous',
        reviewTask: rev,
        detail: outcome.reason || '独立审查未给出明确的通过或修改结论，已停止自动推进且不会自动批准或合并。请查看审查详情后人工处理。',
      };
      continue;
    }

    if (outcome.repairLimitReached) {
      const maxRounds = store.policy?.maxRepairRounds ?? 2;
      manualIntervention = manualIntervention || {
        reason: 'repair_limit_reached',
        reviewTask: rev,
        detail: `独立审查仍要求修改，但已达到最大自动返工轮次上限（${maxRounds} 轮），已停止继续返工且不会自动批准或合并。请查看审查意见与工作区改动后人工处理。`,
      };
      continue;
    }

    if (outcome.budgetExhausted) {
      manualIntervention = manualIntervention || {
        reason: 'budget_exhausted',
        budgetCode: outcome.budgetCode || 'BUDGET_TASKS_EXCEEDED',
        reviewTask: rev,
        detail: outcome.reason || '已达到单次运行的任务预算上限，无法继续自动返工，也不会自动批准或合并。请人工核查后处理。',
      };
      continue;
    }

    if (outcome.teamViolation) {
      manualIntervention = manualIntervention || {
        reason: 'team_violation',
        reviewTask: rev,
        detail: outcome.reason || '返工或复审执行者超出原始授权团队范围，已停止自动推进，请人工处理。',
      };
      continue;
    }

    if (outcome.repairTask) {
      if (!outcome.deduplicated) {
        const entry = {
          reviewTask: rev,
          repairTask: outcome.repairTask,
          reReviewTask: outcome.reReviewTask || null,
          round: outcome.round ?? store.getRun(runId).repairRounds,
        };
        createdRework.push(entry);
        try { onReworkCreated?.(entry); } catch {}
      }
      continue;
    }

    manualIntervention = manualIntervention || {
      reason: 'review_failed_no_target',
      reviewTask: rev,
      detail: outcome.reason || '独立审查未通过且无法自动定位返工任务，已停止自动推进且不会自动批准或合并。请人工查看审查详情。',
    };
  }

  return { evaluations, manualIntervention, createdRework };
}
