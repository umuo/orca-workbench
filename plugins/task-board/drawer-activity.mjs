/**
 * U7.3 Task Board Detail Drawer — Collaboration Activity & Evidence Truth Model
 *
 * Pure ESM (zero DOM, zero Node-only imports):
 * - Defense-in-depth redaction for secrets and home paths (including cross-chunk delta redaction)
 * - Strict (runId, taskId) event isolation and eventId deduplication
 * - Structured collaboration timeline: dispatch, handoff, Q&A, follow-up receipts
 *   (queued / delivered / unconfirmed / failed), pause/resume, approvals, review/rework, delivery
 * - Consecutive tool call aggregation & collapsed reply summaries (no raw token spam, no hidden thoughts)
 * - Honest historical read-only & merge/evidence truth checks (never infers merged from commitSha or SUCCEEDED)
 */

const SECRET_PATTERNS = [
  /\bsk-ant-[a-zA-Z0-9_-]{12,}\b/g,
  /\bsk-(?:proj-|svcacct-|live-|test-)?[a-zA-Z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}\b/g,
  /\bgithub_pat_[a-zA-Z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b([A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|SECRET_KEY|PRIVATE_KEY|(?:OPENAI|ANTHROPIC|DEEPSEEK|GEMINI|GOOGLE|GITHUB|API|AUTH|ACCESS|SECRET|PRIVATE|DATABASE|REDIS|AWS|SLACK)_[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|URL))\s*[=:]\s*)([^\s'"`,;]+)/gi,
  /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd|secret|authorization|cookie)\s*[=:]\s*)([^\s'"`,;]+)/gi,
];

const HOME_PATH_UNIX_RE = /\/(?:Users|home)\/[^/\s'"`),;:]+/g;
const HOME_PATH_WIN_RE = /[A-Za-z]:\\Users\\[^\\\s'"`),;:]+/g;

const HIDDEN_EVENT_TYPES = new Set([
  'thought.delta',
  'reasoning.delta',
  'thinking.delta',
  'internal.thought',
  'internal.debug',
  'heartbeat',
  'usage.updated',
]);

const RUN_SCOPED_COLLAB_TYPES = new Set([
  'delivery.updated',
  'workflow.updated',
  'handoff.updated',
  'approval.requested',
  'approval.resolved',
  'test.started',
  'test.finished',
]);

const TASK_STATE_LABELS = Object.freeze({
  CREATED: '已创建',
  READY: '待调度',
  BLOCKED: '等待依赖',
  RUNNING: '执行中',
  WAITING_AGENT: '等待 Agent 响应',
  WAITING_APPROVAL: '等待人工审批',
  CANCEL_REQUESTED: '正在停止',
  CANCELLED: '已取消',
  SUCCEEDED: '执行完成',
  FAILED: '执行失败',
  INTERRUPTED: '执行中断',
});

const QUESTION_STATUS_LABELS = Object.freeze({
  pending: '待答复',
  answered: '已答复',
  timed_out: '已超时',
  cancelled: '已取消',
  rejected: '已拒绝',
  resolved: '已处理',
});

const WORKFLOW_PHASE_LABELS = Object.freeze({
  starting: '协作初始化',
  lead_planning: '主导者规划中',
  building: '施工方实现中',
  handoff_ready: '已交接待核查',
  lead_reviewing: '主导者审查中',
  verifying: '独立验收中',
  repairing: '退回返工修复中',
  blocked: '验收受阻',
  completed: '协作已完成',
  stopped: '协作已停止',
  aborted: '协作已中止',
});

const MAX_REPLY_CHARS = 12000;

export function redactPublicText(raw) {
  if (typeof raw !== 'string') return '';
  let out = raw;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (...args) => {
      if (args.length >= 4 && typeof args[1] === 'string' && args[1].length > 0 && args[0].startsWith(args[1])) {
        return `${args[1]}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  out = out.replace(HOME_PATH_UNIX_RE, '~');
  out = out.replace(HOME_PATH_WIN_RE, '~');
  return out;
}

export function sanitizeSafePath(rawPath, projectRoot = '') {
  if (typeof rawPath !== 'string') return '';
  let p = rawPath.trim();
  if (!p) return '';
  p = p.split(/[?#]/)[0];
  const normRoot = String(projectRoot || '').trim().replace(/\/+$/, '');
  if (normRoot && (p === normRoot || p.startsWith(`${normRoot}/`))) {
    p = p === normRoot ? '.' : p.slice(normRoot.length + 1);
  }
  p = redactPublicText(p);
  if (p.length > 140) {
    p = `…/${p.slice(-136)}`;
  }
  return p;
}

function compactText(raw, max = 160) {
  const clean = redactPublicText(String(raw || '')).replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function parseTsMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts !== 'string' || !ts.trim()) return 0;
  const raw = ts.trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function formatEventClock(ts) {
  const ms = parseTsMs(ts);
  if (!ms) return '';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function formatQuotaLocalTime(ts, nowMs = Date.now()) {
  const ms = parseTsMs(ts);
  if (!ms) return '';
  const target = new Date(ms);
  const now = new Date(nowMs);
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  const sameDay =
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate();
  if (sameDay) return `今天 ${hh}:${mm}`;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const isTomorrow =
    target.getFullYear() === tomorrow.getFullYear() &&
    target.getMonth() === tomorrow.getMonth() &&
    target.getDate() === tomorrow.getDate();
  if (isTomorrow) return `明天 ${hh}:${mm}`;
  return `${target.getMonth() + 1}月${target.getDate()}日 ${hh}:${mm}`;
}

function resolveActiveDrawerQuotaWait({ cardModel = null, task = null } = {}) {
  const candidate = (task?.state === 'RUNNING' && task?.quotaWait && typeof task.quotaWait === 'object')
    ? task.quotaWait
    : (cardModel?.quotaWait && typeof cardModel.quotaWait === 'object' ? cardModel.quotaWait : null);
  if (!candidate || candidate.provider !== 'codex') return null;
  if (!['waiting', 'waiting_slot', 'resuming'].includes(candidate.status)) return null;
  if (!parseTsMs(candidate.resetAt)) return null;
  return candidate;
}

export function isHistoricalDrawerTarget({ cardModel = null, run = null, snapshot = null } = {}) {
  const targetRunId = String(cardModel?.runId || run?.runId || '').trim();
  if (!targetRunId) return { isHistorical: false, reason: '' };
  if (cardModel?.isHistorical === true || cardModel?.isLatestRun === false) {
    return { isHistorical: true, reason: '该卡片属于历史轮次，仅支持只读查看' };
  }

  const workRounds = Array.isArray(run?.workRounds) ? run.workRounds : [];
  if (workRounds.length > 1) {
    const canonical = workRounds.filter(r => r && !r.isLegacyDuplicate);
    const ordered = canonical.length ? canonical : workRounds;
    const latestRound = ordered[ordered.length - 1];
    if (latestRound?.runId && latestRound.runId !== targetRunId) {
      return {
        isHistorical: true,
        reason: `当前已有更新的第 ${latestRound.roundNo || ordered.length} 轮，此轮为历史只读回放`,
      };
    }
  }

  if (Array.isArray(snapshot?.tasks) && cardModel?.taskId) {
    const snapTask = snapshot.tasks.find(t => t && t.taskId === cardModel.taskId && (!t.runId || t.runId === targetRunId));
    if (snapTask && snapTask.isLatestRun === false) {
      return { isHistorical: true, reason: '该任务所属轮次已被更新轮次替代，当前为历史只读回放' };
    }
  }

  const workId = cardModel?.workId || run?.workId || null;
  if (workId && Array.isArray(snapshot?.works)) {
    const work = snapshot.works.find(w => w && w.workId === workId);
    if (work) {
      if (work.isLatestRun === false) {
        return { isHistorical: true, reason: '该工作项所属会话已有更新执行轮次，当前为历史只读回放' };
      }
      const matchedRound = Array.isArray(work.rounds) ? work.rounds.find(r => r && r.runId === targetRunId) : null;
      if (matchedRound && matchedRound.isLatestRun === false) {
        return { isHistorical: true, reason: '该工作项轮次为历史记录，当前为历史只读回放' };
      }
      const latestWorkRunId = work.latestRunId
        || (Array.isArray(work.rounds) && work.rounds.length ? work.rounds[work.rounds.length - 1]?.runId : null);
      if (latestWorkRunId && latestWorkRunId !== targetRunId) {
        return { isHistorical: true, reason: '该工作项已有更新轮次，当前为历史只读回放' };
      }
    }
  }

  const convId = cardModel?.conversationId || run?.conversationId || null;
  if (convId && Array.isArray(snapshot?.conversations)) {
    const conv = snapshot.conversations.find(c => c && (c.id === convId || c.conversationId === convId));
    const latestConvRunId = String(conv?.runId || conv?.latestRunId || '').trim();
    if (latestConvRunId && latestConvRunId !== targetRunId) {
      return { isHistorical: true, reason: '所属会话已有更新执行轮次，当前为历史只读回放' };
    }
  }

  return { isHistorical: false, reason: '' };
}

export function getSameRunDelivery(cardModel, run) {
  const targetRunId = String(cardModel?.runId || run?.runId || '').trim();
  if (!run || typeof run !== 'object') return null;
  if (targetRunId && run.runId && String(run.runId).trim() !== targetRunId) return null;
  const candidate = run.delivery || null;
  if (!candidate || typeof candidate !== 'object') return null;
  if (targetRunId && candidate.runId && String(candidate.runId).trim() !== targetRunId) return null;
  return candidate;
}

export function resolveSameRunPendingDelivery(cardModel, run, { snapshot = null } = {}) {
  const hist = isHistoricalDrawerTarget({ cardModel, run, snapshot });
  if (hist.isHistorical) {
    return { delivery: null, status: 'historical', canAccept: false, reason: hist.reason };
  }
  if (!run || typeof run !== 'object') {
    return { delivery: null, status: 'unloaded', canAccept: false, reason: '' };
  }
  const delivery = getSameRunDelivery(cardModel, run);
  if (!delivery || delivery.acceptanceStatus !== 'pending' || !delivery.id) {
    return { delivery: null, status: 'none', canAccept: false, reason: '' };
  }
  const ev = delivery.evidence || null;
  const hasDiff = Boolean(ev?.diff);
  const hasTest = Boolean(ev?.test);
  const hasReview = Boolean(ev?.review);
  const hasAnyEvidence = hasDiff || hasTest || hasReview;
  if (!hasAnyEvidence) {
    return {
      delivery,
      status: 'missing_evidence',
      canAccept: false,
      reason: '缺少同轮可核验的 Diff、测试或审查证据，禁止直接验收通过，请退回修改或前往原会话核查',
    };
  }
  if (ev?.test && ev.test.ok === false) {
    return {
      delivery,
      status: 'failed_test',
      canAccept: false,
      reason: '同轮测试报告未通过，禁止直接验收通过，请退回修改',
    };
  }
  return { delivery, status: 'ready', canAccept: true, reason: '' };
}

export function isMergeApproval(ap) {
  if (!ap || typeof ap !== 'object') return false;
  return Boolean(
    ap.kind === 'git_merge'
    || ap.kind === 'merge'
    || ap.evidence?.isMergeLike === true
  );
}

export function buildApprovalOperationSummary(ap) {
  if (!ap || typeof ap !== 'object') return '';
  const parts = [];
  const desc = redactPublicText(String(ap.description || '')).trim();
  if (desc) parts.push(desc);
  const pSummary = redactPublicText(String(ap.payload?.summary || '')).trim();
  if (pSummary && pSummary !== desc) parts.push(pSummary);
  const pCmd = redactPublicText(String(ap.payload?.command || ap.payload?.toolCall?.command || '')).trim();
  if (pCmd && !parts.some(p => p.includes(pCmd))) parts.push(`命令：${pCmd}`);
  const pTool = redactPublicText(String(ap.payload?.toolCall?.title || ap.payload?.toolName || '')).trim();
  if (pTool && !parts.some(p => p.includes(pTool))) parts.push(`操作：${pTool}`);
  if (!parts.length) {
    const evDiff = redactPublicText(String(ap.evidence?.diff?.summary || '')).trim();
    if (evDiff) parts.push(`变更：${evDiff}`);
    const evTest = redactPublicText(String(ap.evidence?.test?.command || '')).trim();
    if (evTest) parts.push(`测试：${evTest}`);
  }
  return parts.join(' · ').slice(0, 320);
}

export function resolveSameRunPendingApproval(cardModel, run, { snapshot = null, nowMs = Date.now() } = {}) {
  const emptyBase = {
    approval: null,
    canApprove: false,
    reason: '',
    candidates: [],
    targetBranch: '',
    sourceBranch: '',
    actionDigest: '',
    isMergeLike: false,
    isHardRedline: false,
    operationSummary: '',
  };
  const hist = isHistoricalDrawerTarget({ cardModel, run, snapshot });
  if (hist.isHistorical) {
    return { ...emptyBase, status: 'historical', reason: hist.reason };
  }
  const targetRunId = String(cardModel?.runId || run?.runId || '').trim();
  if (!run || typeof run !== 'object' || !Array.isArray(run.approvals)) {
    return { ...emptyBase, status: 'unloaded' };
  }
  if (targetRunId && run.runId && String(run.runId).trim() !== targetRunId) {
    return { ...emptyBase, status: 'run_mismatch', reason: '审批所属运行与当前卡片不一致，禁止直接批准' };
  }

  const sameRunApprovals = run.approvals.filter(a => a && (!targetRunId || !a.runId || String(a.runId).trim() === targetRunId));
  const pendingList = sameRunApprovals.filter(a => a.decision === 'pending');

  const wantedApprovalId = String(cardModel?.pendingApprovalId || cardModel?.pendingApproval?.id || '').trim();
  const cardTaskId = (!cardModel?.isWorkCard && cardModel?.taskId) ? String(cardModel.taskId).trim() : '';

  let matched = null;
  if (wantedApprovalId) {
    const exact = sameRunApprovals.find(a => a.id === wantedApprovalId) || null;
    if (!exact) {
      return { ...emptyBase, status: 'none' };
    }
    if (cardTaskId && (!exact.taskId || String(exact.taskId).trim() !== cardTaskId)) {
      return {
        ...emptyBase,
        approval: exact,
        status: 'mismatch',
        isMergeLike: isMergeApproval(exact),
        operationSummary: buildApprovalOperationSummary(exact),
        reason: exact.taskId
          ? '审批绑定任务与当前卡片不一致，禁止直接批准'
          : '该审批未绑定到当前具体任务，禁止在任务卡直接批准，请前往原会话核对',
      };
    }
    if (exact.decision === 'expired') {
      return {
        ...emptyBase,
        approval: exact,
        status: 'expired',
        isMergeLike: isMergeApproval(exact),
        operationSummary: buildApprovalOperationSummary(exact),
        candidates: [exact],
        reason: '该审批已过期，禁止直接批准',
      };
    }
    if (exact.decision !== 'pending') {
      return { ...emptyBase, status: 'resolved' };
    }
    matched = exact;
  } else if (cardTaskId) {
    const taskMatches = pendingList.filter(a => typeof a.taskId === 'string' && a.taskId.trim() === cardTaskId);
    if (taskMatches.length === 0) {
      return { ...emptyBase, status: 'none' };
    }
    if (taskMatches.length > 1) {
      return {
        ...emptyBase,
        status: 'ambiguous',
        reason: `当前任务存在 ${taskMatches.length} 条并发待审批项，存在目标歧义，禁止直接批准`,
        candidates: taskMatches,
      };
    }
    matched = taskMatches[0];
  } else {
    if (pendingList.length === 0) {
      return { ...emptyBase, status: 'none' };
    }
    if (pendingList.length > 1) {
      return {
        ...emptyBase,
        status: 'ambiguous',
        reason: `本轮存在 ${pendingList.length} 条并发待审批项，存在目标歧义，禁止直接批准，请进入对应任务或原会话分别确认`,
        candidates: pendingList,
      };
    }
    matched = pendingList[0];
  }

  const targetBranch = String(matched.targetBranch || matched.payload?.targetBranch || '').trim();
  const sourceBranch = String(matched.branch || matched.payload?.integrationBranch || matched.payload?.branch || '').trim();
  const actionDigest = String(matched.actionDigest || '').trim();
  const isMerge = isMergeApproval(matched);
  const isHardRedline = matched.hardRedline === true || matched.payload?.hardRedline === true;
  const operationSummary = buildApprovalOperationSummary(matched);
  const matchedBase = {
    ...emptyBase,
    approval: matched,
    candidates: [matched],
    targetBranch,
    sourceBranch,
    actionDigest,
    isMergeLike: isMerge,
    isHardRedline,
    operationSummary,
  };

  if (isHardRedline) {
    return {
      ...matchedBase,
      status: 'hard_redline',
      reason: '该操作触发硬红线保护，禁止在抽屉直接批准，请前往原会话完整核对后再决定',
    };
  }

  const expMs = parseTsMs(matched.expiresAt);
  if (matched.expired === true || (expMs > 0 && nowMs >= expMs)) {
    return {
      ...matchedBase,
      status: 'expired',
      reason: '该审批已过期，禁止直接批准，请前往原会话重新发起核验',
    };
  }

  if (!actionDigest) {
    return {
      ...matchedBase,
      status: 'missing_digest',
      actionDigest: '',
      reason: '缺少有效的操作摘要（actionDigest），禁止直接批准',
    };
  }

  if (isMerge && !targetBranch) {
    return {
      ...matchedBase,
      status: 'missing_target',
      targetBranch: '',
      reason: '缺少明确的目标分支信息，禁止使用默认分支直接批准合并',
    };
  }

  if (isMerge) {
    const hasMergeEv = Boolean(
      matched.evidence?.hasAny === true
      && (matched.evidence?.diff || matched.evidence?.test || matched.evidence?.review)
    );
    if (!hasMergeEv) {
      return {
        ...matchedBase,
        status: 'missing_evidence',
        reason: '缺少同轮可核验的 Diff、测试或审查证据，禁止直接批准合并',
      };
    }
    if (matched.evidence?.test && matched.evidence.test.ok === false) {
      return {
        ...matchedBase,
        status: 'failed_test',
        reason: '同轮测试报告未通过，禁止直接批准合并',
      };
    }
  } else if (!operationSummary) {
    return {
      ...matchedBase,
      status: 'missing_evidence',
      reason: '缺少可展示核验的实际操作摘要，禁止盲批，请前往原会话核对',
    };
  }

  return {
    ...matchedBase,
    status: 'ready',
    canApprove: true,
    reason: '',
  };
}

export function getSameRunPendingApproval(cardModel, run, options = {}) {
  const res = resolveSameRunPendingApproval(cardModel, run, options);
  return res.canApprove ? res.approval : null;
}

/**
 * Derive honest merge status strictly aligned with `ui/app.js` `deriveRunMergeState` 3 rules:
 * 1. Same-run workspace with `status === 'MERGED'`
 * 2. Same-run merge task with `kind === 'merge' && state === 'SUCCEEDED' && acceptanceState === 'passed'`
 * 3. Same-run delivery with non-empty `commitSha` AND non-empty `mergeApprovalId`
 *
 * Strictly validates both external and internal `runId`s. NEVER infers "已合并" from standalone
 * `git_merge` approval, nested `delivery.evidence.mergeApproval` alone, unaccepted merge task,
 * plain `commitSha`, `INTEGRATED`/`COMPLETED` workspace, or cross-run records.
 */
export function deriveMergeFact({ cardModel = null, run = null, delivery = undefined } = {}) {
  const externalRunId = String(cardModel?.runId || '').trim();
  const runObjId = String(run?.runId || '').trim();
  const deliveryArgId = String(delivery?.runId || '').trim();
  const targetRunId = externalRunId || runObjId || deliveryArgId || '';

  const scopedRun = (run && typeof run === 'object' && (!targetRunId || !runObjId || runObjId === targetRunId))
    ? run
    : null;

  const candidateDelivery = delivery !== undefined ? delivery : (scopedRun?.delivery || null);
  const sameRunDelivery = (
    candidateDelivery
    && typeof candidateDelivery === 'object'
    && (!targetRunId || !candidateDelivery.runId || String(candidateDelivery.runId).trim() === targetRunId)
  ) ? candidateDelivery : null;

  const workspaces = Array.isArray(scopedRun?.workspaces)
    ? scopedRun.workspaces.filter(w => w && (!targetRunId || !w.runId || String(w.runId).trim() === targetRunId))
    : [];
  const sameRunTasks = Array.isArray(scopedRun?.tasks)
    ? scopedRun.tasks.filter(t => t && (!targetRunId || !t.runId || String(t.runId).trim() === targetRunId))
    : [];
  const approvals = Array.isArray(scopedRun?.approvals)
    ? scopedRun.approvals.filter(a => a && (!targetRunId || !a.runId || String(a.runId).trim() === targetRunId))
    : [];

  // Rule 1: Same-run workspace with status === 'MERGED'
  const mergedWorkspace = workspaces.find(w => w.status === 'MERGED') || null;
  const hasMergedWorkspace = Boolean(mergedWorkspace);

  // Rule 2: Same-run merge task with state === 'SUCCEEDED' && acceptanceState === 'passed'
  const succeededMergeTask = sameRunTasks.find(t => (
    t.kind === 'merge'
    && t.state === 'SUCCEEDED'
    && t.acceptanceState === 'passed'
  )) || null;
  const hasSucceededMergeTask = Boolean(succeededMergeTask);

  // Rule 3: Same-run delivery with non-empty commitSha AND non-empty mergeApprovalId
  let hasMergeDelivery = Boolean(
    sameRunDelivery
    && typeof sameRunDelivery.commitSha === 'string' && sameRunDelivery.commitSha.trim()
    && typeof sameRunDelivery.mergeApprovalId === 'string' && sameRunDelivery.mergeApprovalId.trim()
  );
  if (hasMergeDelivery && targetRunId) {
    const nestedApRunId = String(sameRunDelivery.evidence?.mergeApproval?.runId || '').trim();
    if (nestedApRunId && nestedApRunId !== targetRunId) {
      hasMergeDelivery = false;
    }
    if (hasMergeDelivery && Array.isArray(run?.approvals)) {
      const linkedAp = run.approvals.find(a => a && a.id === sameRunDelivery.mergeApprovalId) || null;
      if (linkedAp?.runId && String(linkedAp.runId).trim() !== targetRunId) {
        hasMergeDelivery = false;
      }
    }
  }

  const linkedMergeAp = (hasMergeDelivery && sameRunDelivery?.mergeApprovalId)
    ? (approvals.find(a => a.id === sameRunDelivery.mergeApprovalId) || null)
    : null;
  const approvedMergeAp = approvals.find(a => a.kind === 'git_merge' && a.decision === 'approved') || null;
  const pendingMergeAp = approvals.find(a => a.kind === 'git_merge' && a.decision === 'pending') || null;
  const rejectedMergeAp = approvals.find(a => a.kind === 'git_merge' && a.decision === 'rejected') || null;

  if (hasMergedWorkspace || hasSucceededMergeTask || hasMergeDelivery) {
    const verifiedTargetBranch = String(
      mergedWorkspace?.targetBranch
      || sameRunDelivery?.targetBranch
      || linkedMergeAp?.targetBranch
      || linkedMergeAp?.payload?.targetBranch
      || ''
    ).trim();
    return {
      merged: true,
      hasMergedWorkspace,
      hasSucceededMergeTask,
      hasMergeDelivery,
      tone: 'success',
      label: verifiedTargetBranch ? `已合并到 ${verifiedTargetBranch}` : '已确认合并',
      detail: hasMergedWorkspace
        ? '同轮工作区状态已确认为 MERGED'
        : (hasSucceededMergeTask ? '同轮合并任务已执行完成并通过验收' : '同轮交付已记录合并提交哈希与合并审批'),
    };
  }

  if (approvedMergeAp) {
    return {
      merged: false,
      hasMergedWorkspace: false,
      hasSucceededMergeTask: false,
      hasMergeDelivery: false,
      tone: 'info',
      label: '未确认合入（合并审批已通过）',
      detail: '同轮合并审批已批准，但尚无已合并工作区、已验收合并任务或含提交哈希与审批关联的交付记录',
    };
  }

  if (pendingMergeAp) {
    const srcBranch = String(pendingMergeAp.branch || pendingMergeAp.payload?.integrationBranch || pendingMergeAp.payload?.branch || '').trim();
    const dstBranch = String(pendingMergeAp.targetBranch || pendingMergeAp.payload?.targetBranch || '').trim();
    return {
      merged: false,
      hasMergedWorkspace: false,
      hasSucceededMergeTask: false,
      hasMergeDelivery: false,
      tone: 'warn',
      label: '待批准合并',
      detail: srcBranch && dstBranch
        ? `分支 ${srcBranch} 正在等待批准合入 ${dstBranch}`
        : (dstBranch ? `正在等待批准合入 ${dstBranch}` : '存在待审批的本地合并请求（目标分支待确认）'),
    };
  }

  if (rejectedMergeAp) {
    return {
      merged: false,
      hasMergedWorkspace: false,
      hasSucceededMergeTask: false,
      hasMergeDelivery: false,
      tone: 'danger',
      label: '合并已拒绝',
      detail: '本轮 Git 合并审批已被拒绝，尚未合入目标分支',
    };
  }

  const branch = String(sameRunDelivery?.branch || (!scopedRun ? '' : (workspaces[0]?.branch || '')) || cardModel?.branch || '').trim();
  const commitSha = String(sameRunDelivery?.commitSha || cardModel?.commitSha || '').trim();
  if (commitSha || branch) {
    return {
      merged: false,
      hasMergedWorkspace: false,
      hasSucceededMergeTask: false,
      hasMergeDelivery: false,
      tone: 'neutral',
      label: '未合并（仅工作分支提交）',
      detail: commitSha
        ? `已产出提交 ${commitSha.slice(0, 8)}，但尚无本轮确认合入记录`
        : `变更位于分支 ${branch}，尚未确认合入目标分支`,
    };
  }

  return {
    merged: false,
    hasMergedWorkspace: false,
    hasSucceededMergeTask: false,
    hasMergeDelivery: false,
    tone: 'neutral',
    label: '未合并',
    detail: '当前尚无本轮分支合并记录',
  };
}

export function buildDrawerBriefSummary({ cardModel = null, run = null, task = null, handoffs = [], snapshot = null, nowMs = Date.now() } = {}) {
  const hist = isHistoricalDrawerTarget({ cardModel, run, snapshot });
  const delivery = getSameRunDelivery(cardModel, run);
  const approvalCheck = resolveSameRunPendingApproval(cardModel, run, { snapshot, nowMs });
  const deliveryCheck = resolveSameRunPendingDelivery(cardModel, run, { snapshot });
  const pendingApproval = approvalCheck.approval;
  const mergeFact = deriveMergeFact({ cardModel, run, delivery });
  const targetTaskId = cardModel?.isWorkCard ? null : (task?.taskId || cardModel?.taskId || null);
  const taskState = task?.state || cardModel?.state || '';
  const wf = run?.workflowSession || null;
  const activeTests = Array.isArray(run?.activeTests) ? run.activeTests : [];
  const questions = Array.isArray(run?.questions)
    ? run.questions.filter(q => q && (!targetTaskId || !q.taskId || q.taskId === targetTaskId))
    : [];
  const pendingQuestion = questions.find(q => q.status === 'pending') || null;

  // 1. 谁在等什么
  let waitingWho = '无待办阻塞';
  let waitingDetail = '当前状态平稳';
  let waitingTone = 'neutral';

  const activeQuotaWait = resolveActiveDrawerQuotaWait({ cardModel, task });
  if (hist.isHistorical) {
    waitingWho = '历史只读回放';
    waitingDetail = hist.reason;
    waitingTone = 'neutral';
  } else if (pendingQuestion) {
    waitingWho = `${cardModel?.actorText || 'Agent'} 在等你答复`;
    waitingDetail = compactText(pendingQuestion.question || '存在待答复的任务提问', 120);
    waitingTone = 'warn';
  } else if (approvalCheck.status === 'ambiguous') {
    waitingWho = '存在多条并发待审批项';
    waitingDetail = approvalCheck.reason;
    waitingTone = 'warn';
  } else if (approvalCheck.status === 'expired') {
    waitingWho = '待审批项已过期';
    waitingDetail = approvalCheck.reason;
    waitingTone = 'danger';
  } else if (approvalCheck.status === 'hard_redline') {
    waitingWho = '硬红线操作待原会话核对';
    waitingDetail = approvalCheck.reason;
    waitingTone = 'danger';
  } else if (pendingApproval) {
    waitingWho = approvalCheck.isMergeLike ? '等你批准本地合并' : '等你批准敏感操作';
    waitingDetail = approvalCheck.canApprove
      ? compactText(pendingApproval.title || approvalCheck.operationSummary || '需人工确认后继续', 120)
      : approvalCheck.reason;
    waitingTone = 'warn';
  } else if (delivery && delivery.acceptanceStatus === 'pending') {
    waitingWho = '等你验收本轮交付';
    waitingDetail = deliveryCheck.canAccept
      ? compactText(delivery.summary || `第 ${delivery.roundNo || cardModel?.latestRoundNo || 1} 轮交付已生成，等待确认或退回`, 120)
      : deliveryCheck.reason;
    waitingTone = 'warn';
  } else if (wf && wf.phase === 'blocked') {
    waitingWho = '协作验收受阻，等你介入';
    waitingDetail = compactText(wf.blockingReason || wf.pauseReason || '需核查失败项或重试验收', 120);
    waitingTone = 'danger';
  } else if (wf && wf.paused) {
    waitingWho = '双 Agent 协作已暂停';
    waitingDetail = compactText(wf.pauseReason || '等待恢复协作或补充引导', 120);
    waitingTone = 'warn';
  } else if (!activeQuotaWait && (task?.controlState === 'paused' || task?.paused === true)) {
    waitingWho = '任务已暂停，等你继续';
    waitingDetail = compactText(task?.waitingReason || '可前往对话线程继续或补充要求', 120);
    waitingTone = 'warn';
  } else if (taskState === 'FAILED' || taskState === 'INTERRUPTED') {
    waitingWho = taskState === 'INTERRUPTED' ? '执行中断，等你核查' : '执行失败，等你处理';
    waitingDetail = compactText(task?.waitingReason || cardModel?.actionText || '可查看协作动态排查并决定是否重试', 120);
    waitingTone = 'danger';
  } else if (activeQuotaWait && cardModel?.isTickingRunning === false) {
    const localTime = formatQuotaLocalTime(activeQuotaWait.resetAt, nowMs);
    if (activeQuotaWait.status === 'waiting_slot') {
      waitingWho = '等待并发空位恢复';
      waitingDetail = compactText(
        task?.waitingReason || `Codex 额度已到恢复时间（${localTime || '已就绪'}），正在等待并发空位后沿原会话继续`,
        120,
      );
    } else if (activeQuotaWait.status === 'resuming') {
      waitingWho = '正在尝试沿原会话继续';
      waitingDetail = compactText(
        task?.waitingReason || `Codex 额度已恢复（${localTime || '已就绪'}），正在尝试沿原会话继续执行`,
        120,
      );
    } else {
      waitingWho = '等待 Codex 额度恢复';
      waitingDetail = compactText(
        task?.waitingReason || `Codex 用量已耗尽，预计 ${localTime || '额度恢复'} 后沿原会话自动继续`,
        120,
      );
    }
    waitingTone = 'info';
  } else if (activeTests.length > 0) {
    waitingWho = '等待测试运行结束';
    waitingDetail = compactText(activeTests[0]?.command || '正在执行自动化验证命令', 120);
    waitingTone = 'info';
  } else if (taskState === 'RUNNING' || taskState === 'WAITING_AGENT' || cardModel?.column === 'running') {
    waitingWho = `${cardModel?.actorText || 'Agent'} 执行中`;
    waitingDetail = compactText(
      task?.latestTool ? `正在调用工具：${task.latestTool}` : (task?.waitingReason || cardModel?.actionText || '正在推进当前任务'),
      120
    );
    waitingTone = 'info';
  } else if (taskState === 'BLOCKED' || (Array.isArray(cardModel?.dependsOn) && cardModel.dependsOn.length > 0 && taskState !== 'SUCCEEDED')) {
    const depUnfinished = (cardModel?.dependsOn || []).filter(depKey => {
      const sibling = run?.tasks?.find(st => st.planKey === depKey);
      return !sibling || sibling.state !== 'SUCCEEDED';
    });
    waitingWho = depUnfinished.length ? '等待前置子任务' : '等待调度执行';
    waitingDetail = depUnfinished.length ? `前置未完成：${depUnfinished.map(k => `#${k}`).join('、')}` : '前置条件已满足，等待调度';
    waitingTone = 'neutral';
  } else if (taskState === 'SUCCEEDED' || cardModel?.column === 'done') {
    waitingWho = delivery?.acceptanceStatus === 'accepted' ? '交付已验收完成' : '任务执行已完成';
    waitingDetail = mergeFact.merged ? mergeFact.label : mergeFact.detail;
    waitingTone = 'success';
  } else {
    waitingWho = '待调度执行';
    waitingDetail = compactText(cardModel?.actionText || '尚未开始执行', 120);
    waitingTone = 'neutral';
  }

  // 2. 执行到哪一轮 / 哪一次尝试
  const workRounds = Array.isArray(run?.workRounds) ? run.workRounds : [];
  const totalRounds = Math.max(workRounds.length, Number(cardModel?.roundCount || 0), Number(run?.deliveryRound || cardModel?.latestRoundNo || 1));
  const currentRoundNo = Number(run?.deliveryRound || delivery?.roundNo || cardModel?.latestRoundNo || 1);
  const roundLabel = totalRounds > 1 ? `第 ${currentRoundNo} / ${totalRounds} 轮` : `第 ${currentRoundNo} 轮`;

  const retryCount = Number(task?.retryCount ?? cardModel?.retryCount ?? 0);
  const maxRetries = Number(task?.maxRetries ?? cardModel?.maxRetries ?? 0);
  const attemptLabel = retryCount > 0
    ? `第 ${retryCount + 1} 次执行（已重试 ${retryCount}${maxRetries > 0 ? `/${maxRetries}` : ''} 次）`
    : '第 1 次执行';
  const phaseLabel = wf?.phase
    ? (WORKFLOW_PHASE_LABELS[wf.phase] || wf.phase)
    : (TASK_STATE_LABELS[taskState] || cardModel?.badgeText || '进行中');

  // 3. 凭什么交付（同轮证据清单 + 缺失提醒）
  const ev = delivery?.evidence || pendingApproval?.evidence || null;
  const targetRunId = String(cardModel?.runId || run?.runId || '').trim();
  const scopedRunArtifacts = (run && (!targetRunId || !run.runId || run.runId === targetRunId) && Array.isArray(run.artifacts))
    ? run.artifacts.filter(a => a && (!targetRunId || !a.runId || a.runId === targetRunId))
    : [];
  const hasDiff = Boolean(ev?.diff || scopedRunArtifacts.some(a => a && (a.kind === 'diff' || a.kind === 'git_diff' || a.kind === 'integration_diff' || a.kind === 'patch')));
  const testEv = ev?.test || null;
  const hasTest = Boolean(testEv || scopedRunArtifacts.some(a => a && a.kind === 'test_output'));
  const reviewEv = ev?.review || null;
  const sameRunHandoffs = Array.isArray(handoffs)
    ? handoffs.filter(h => h && (!targetRunId || !h.runId || h.runId === targetRunId))
    : [];
  const latestHandoff = sameRunHandoffs.length ? sameRunHandoffs[sameRunHandoffs.length - 1] : null;

  const deliveryBasisItems = [
    {
      key: 'diff',
      label: hasDiff ? '代码 Diff 已关联' : '缺少代码 Diff 证据',
      tone: hasDiff ? 'success' : 'warn',
    },
    {
      key: 'test',
      label: testEv
        ? (testEv.ok ? '测试验证通过' : '测试验证失败')
        : (hasTest ? '已关联测试输出' : '缺少测试报告证据'),
      tone: testEv ? (testEv.ok ? 'success' : 'danger') : (hasTest ? 'info' : 'warn'),
    },
    {
      key: 'review',
      label: latestHandoff?.verdict
        ? `独立验证：${latestHandoff.verdict === 'passed' ? '通过' : (latestHandoff.verdict === 'blocked' ? '阻塞' : latestHandoff.verdict)}`
        : (reviewEv ? `审查：${reviewEv.verdict || reviewEv.state || '已记录'}` : '暂无独立审查记录'),
      tone: latestHandoff?.verdict === 'passed' || reviewEv?.passed
        ? 'success'
        : (latestHandoff?.verdict === 'blocked' || reviewEv?.passed === false ? 'danger' : 'neutral'),
    },
    {
      key: 'merge',
      label: mergeFact.label,
      tone: mergeFact.tone,
    },
  ];

  const missingEvidenceNotes = [];
  if (!hasDiff) missingEvidenceNotes.push('本轮尚未关联代码 Diff 证据');
  if (!hasTest) missingEvidenceNotes.push('本轮尚未关联测试报告');
  if (testEv && testEv.ok === false) missingEvidenceNotes.push('关联的测试报告显示存在失败项');
  if (latestHandoff?.verdict === 'blocked') missingEvidenceNotes.push('独立交接验证处于阻塞状态');
  if (!delivery && !pendingApproval) {
    // Normal in-progress task without delivery yet
  } else if (!hasDiff && !hasTest && !reviewEv && !latestHandoff) {
    missingEvidenceNotes.unshift('当前交付/审批缺少可核验的同轮变更与测试证据，禁止直接批准或验收');
  }

  return {
    isHistorical: hist.isHistorical,
    historicalReason: hist.reason,
    waitingWho,
    waitingDetail,
    waitingTone,
    roundLabel,
    attemptLabel,
    phaseLabel,
    deliveryBasisItems,
    missingEvidenceNotes: [...new Set(missingEvidenceNotes)],
    mergeFact,
    approvalCheck,
    deliveryCheck,
    hasAnyEvidence: hasDiff || hasTest || Boolean(reviewEv) || sameRunHandoffs.length > 0,
  };
}

export function eventDedupKey(evt) {
  if (!evt || typeof evt !== 'object') return '';
  if (typeof evt.eventId === 'string' && evt.eventId.trim()) return `eid:${evt.eventId.trim()}`;
  if (typeof evt.id === 'string' && evt.id.trim()) return `id:${evt.id.trim()}`;
  return `seq:${evt.runId || ''}:${evt.seq ?? ''}:${evt.type || ''}:${evt.taskId || ''}:${evt.timestamp || ''}`;
}

export function eventMatchesDrawerScope(evt, { runId = null, taskId = null, isWorkCard = false } = {}) {
  if (!evt || typeof evt !== 'object') return false;
  if (HIDDEN_EVENT_TYPES.has(evt.type)) return false;
  if (runId && evt.runId && evt.runId !== runId) return false;
  if (!isWorkCard && taskId) {
    if (evt.taskId && evt.taskId !== taskId) return false;
    const payloadTaskId = evt.payload?.taskId || null;
    if (payloadTaskId && payloadTaskId !== taskId) return false;
    if (!evt.taskId && !RUN_SCOPED_COLLAB_TYPES.has(evt.type)) return false;
  }
  return true;
}

export function filterAndDedupEvents(existingEvents = [], incomingEvents = [], scope = {}) {
  const seen = new Set();
  const merged = [];
  for (const list of [existingEvents, incomingEvents]) {
    if (!Array.isArray(list)) continue;
    for (const evt of list) {
      if (!eventMatchesDrawerScope(evt, scope)) continue;
      const key = eventDedupKey(evt);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(evt);
    }
  }
  merged.sort((a, b) => {
    const seqA = Number(a?.seq);
    const seqB = Number(b?.seq);
    if (Number.isFinite(seqA) && Number.isFinite(seqB) && seqA !== seqB) {
      return seqA - seqB;
    }
    return parseTsMs(a?.timestamp) - parseTsMs(b?.timestamp);
  });
  return merged;
}

/**
 * Build structured, redacted, deduplicated collaboration timeline entries (chronological ASC).
 * Aggregates consecutive tool calls, collapses message deltas into expandable summaries,
 * marks retry boundaries, and reconciles Q&A and follow-up receipts.
 */
export function buildCollaborationTimeline(
  orderedEvents = [],
  { cardModel = null, run = null, task = null, handoffs = [], isWorkCard = false, projectRoot = '' } = {}
) {
  const scope = {
    runId: cardModel?.runId || run?.runId || null,
    taskId: isWorkCard ? null : (task?.taskId || cardModel?.taskId || null),
    isWorkCard: Boolean(isWorkCard),
  };
  const safeEvents = filterAndDedupEvents([], orderedEvents, scope);

  const items = [];
  const seenAttempts = [];
  let currentAttemptId = null;

  // Helpers for collapsing contiguous groups
  let activeToolGroup = null;
  const openToolsByCallId = new Map();
  let activeReply = null;
  const questionEntriesById = new Map();
  const followupEntriesById = new Map();

  const flushReply = () => {
    if (!activeReply) return;
    const redactedFull = redactPublicText(activeReply.rawText).trim();
    if (redactedFull) {
      const lines = redactedFull.split(/\r?\n/).filter(l => l.trim().length > 0);
      const preview = compactText(lines[0] || redactedFull, 120);
      items.push({
        kind: 'reply_summary',
        key: activeReply.key,
        tone: 'neutral',
        badge: '阶段输出',
        title: `执行输出摘要（${redactedFull.length} 字 · ${lines.length || 1} 行）`,
        detail: preview,
        fullText: redactedFull.slice(0, MAX_REPLY_CHARS),
        truncatedText: redactedFull.length > MAX_REPLY_CHARS,
        timestamp: activeReply.endTs || activeReply.startTs,
        attemptId: activeReply.attemptId,
      });
    }
    activeReply = null;
  };

  const flushToolGroup = () => {
    if (!activeToolGroup) return;
    const total = activeToolGroup.tools.length;
    const failed = activeToolGroup.tools.filter(t => t.status === 'failed').length;
    const running = activeToolGroup.tools.filter(t => t.status === 'running').length;
    const uniqueNames = [...new Set(activeToolGroup.tools.map(t => t.name))];
    const previewNames = uniqueNames.slice(0, 3).join('、') + (uniqueNames.length > 3 ? ` 等 ${uniqueNames.length} 类` : '');
    let statusSummary = `${total} 次工具调用`;
    if (running > 0) statusSummary += `（${running} 进行中）`;
    if (failed > 0) statusSummary += `（${failed} 异常）`;
    items.push({
      kind: 'tool_group',
      key: activeToolGroup.key,
      tone: failed > 0 ? 'danger' : (running > 0 ? 'info' : 'neutral'),
      badge: '工具聚合',
      title: statusSummary,
      detail: previewNames,
      tools: activeToolGroup.tools,
      timestamp: activeToolGroup.endTs || activeToolGroup.startTs,
      attemptId: activeToolGroup.attemptId,
    });
    activeToolGroup = null;
  };

  const maybeEmitAttemptDivider = (evt) => {
    const attId = typeof evt?.attemptId === 'string' && evt.attemptId.trim() ? evt.attemptId.trim() : null;
    if (!attId) return;
    if (currentAttemptId === attId) return;
    flushReply();
    flushToolGroup();
    if (!seenAttempts.includes(attId)) {
      seenAttempts.push(attId);
    }
    const attemptNo = seenAttempts.indexOf(attId) + 1;
    currentAttemptId = attId;
    if (attemptNo > 1) {
      items.push({
        kind: 'attempt_divider',
        key: `att:${attId}`,
        tone: 'warn',
        badge: `第 ${attemptNo} 次尝试`,
        title: `重试执行 · 第 ${attemptNo} 次尝试`,
        detail: compactText(evt?.payload?.reason || '', 120),
        timestamp: evt.timestamp,
        attemptId: attId,
      });
    }
  };

  for (const evt of safeEvents) {
    const payload = evt?.payload && typeof evt.payload === 'object' ? evt.payload : {};
    maybeEmitAttemptDivider(evt);
    const key = eventDedupKey(evt);

    if (evt.type === 'message.delta') {
      flushToolGroup();
      const chunk = typeof payload.text === 'string' ? payload.text : '';
      if (!chunk) continue;
      if (!activeReply || activeReply.attemptId !== (evt.attemptId || null)) {
        flushReply();
        activeReply = {
          key: `reply:${key}`,
          rawText: chunk,
          startTs: evt.timestamp,
          endTs: evt.timestamp,
          attemptId: evt.attemptId || null,
        };
      } else {
        if (activeReply.rawText.length < MAX_REPLY_CHARS + 2000) {
          activeReply.rawText += chunk;
        }
        activeReply.endTs = evt.timestamp || activeReply.endTs;
      }
      continue;
    }

    if (evt.type === 'tool.started' || evt.type === 'tool.finished') {
      flushReply();
      const rawName = payload.toolName || payload.kind || '工具调用';
      const toolName = compactText(rawName, 80) || '工具调用';
      const callId = payload.callId || payload.toolCallId || `${evt.taskId || ''}:${toolName}`;
      const safePath = sanitizeSafePath(payload.path || payload.filePath || payload.cwd || '', projectRoot);
      const summary = compactText(payload.summary || payload.command || safePath || '', 120);

      if (!activeToolGroup || activeToolGroup.attemptId !== (evt.attemptId || null)) {
        flushToolGroup();
        activeToolGroup = {
          key: `tools:${key}`,
          tools: [],
          startTs: evt.timestamp,
          endTs: evt.timestamp,
          attemptId: evt.attemptId || null,
        };
      }
      activeToolGroup.endTs = evt.timestamp || activeToolGroup.endTs;

      if (evt.type === 'tool.started') {
        const entry = {
          callId,
          name: toolName,
          summary,
          status: 'running',
          timestamp: evt.timestamp,
        };
        activeToolGroup.tools.push(entry);
        openToolsByCallId.set(callId, entry);
      } else {
        const isErr = payload.ok === false || payload.status === 'failed' || Boolean(payload.error);
        const existing = openToolsByCallId.get(callId);
        if (existing) {
          existing.status = isErr ? 'failed' : 'done';
          if (summary && !existing.summary) existing.summary = summary;
          if (isErr && payload.error) existing.error = compactText(payload.error, 120);
          openToolsByCallId.delete(callId);
        } else {
          activeToolGroup.tools.push({
            callId,
            name: toolName,
            summary,
            status: isErr ? 'failed' : 'done',
            error: isErr && payload.error ? compactText(payload.error, 120) : '',
            timestamp: evt.timestamp,
          });
        }
      }
      continue;
    }

    // Non-delta, non-tool event flushes active collapsible groups
    flushReply();
    flushToolGroup();

    if (evt.type === 'task.created' || evt.type === 'session.opened') {
      const obj = compactText(payload.objective || payload.agent || '', 120);
      items.push({
        kind: 'dispatch',
        key,
        tone: 'info',
        badge: evt.type === 'task.created' ? '派发' : '会话启动',
        title: evt.type === 'task.created' ? '任务已派发创建' : `执行会话已建立${payload.agent ? `（${compactText(payload.agent, 40)}）` : ''}`,
        detail: obj,
        timestamp: evt.timestamp,
        attemptId: evt.attemptId || null,
      });
      continue;
    }

    if (evt.type === 'task.control_followup_queued' || evt.type === 'task.control_followup_delivered' || evt.type === 'task.control_followup_failed') {
      const fid = payload.followupId || key;
      const isDelivered = evt.type === 'task.control_followup_delivered';
      const isQueued = evt.type === 'task.control_followup_queued';
      const isUnconfirmed = !isDelivered && !isQueued && (payload.status === 'unconfirmed' || payload.unconfirmed === true);
      const receiptStatus = isDelivered ? 'delivered' : (isQueued ? 'queued' : (isUnconfirmed ? 'unconfirmed' : 'failed'));
      const badgeMap = {
        queued: '补充已排队',
        delivered: '补充已送达',
        unconfirmed: '送达未确认',
        failed: '补充未送达',
      };
      const toneMap = {
        queued: 'info',
        delivered: 'success',
        unconfirmed: 'warn',
        failed: 'danger',
      };
      const existing = followupEntriesById.get(fid);
      const text = compactText(payload.text || existing?.rawBody || '', 160);
      const reason = !isDelivered && !isQueued
        ? compactText(payload.reason || (isUnconfirmed ? '执行端未回执确认，请检查后续输出' : '补充要求未能送达执行端'), 140)
        : (isQueued ? '等待当前执行轮次空闲槽位后投递' : '执行体已确认接收该补充指令');
      if (existing) {
        existing.receiptStatus = receiptStatus;
        existing.badge = badgeMap[receiptStatus];
        existing.tone = toneMap[receiptStatus];
        existing.title = text ? `补充要求：${text}` : badgeMap[receiptStatus];
        existing.detail = reason;
        existing.timestamp = evt.timestamp || existing.timestamp;
      } else {
        const entry = {
          kind: 'followup',
          key: `fu:${fid}`,
          followupId: fid,
          receiptStatus,
          tone: toneMap[receiptStatus],
          badge: badgeMap[receiptStatus],
          title: text ? `补充要求：${text}` : badgeMap[receiptStatus],
          detail: reason,
          rawBody: payload.text || '',
          timestamp: evt.timestamp,
          attemptId: evt.attemptId || null,
        };
        followupEntriesById.set(fid, entry);
        items.push(entry);
      }
      continue;
    }

    if (evt.type === 'task.quota_waiting' || evt.type === 'task.quota_resuming' || evt.type === 'task.quota_wait_cleared') {
      const localTime = formatQuotaLocalTime(payload.resetAt, parseTsMs(evt.timestamp) || Date.now());
      if (evt.type === 'task.quota_waiting') {
        const isSlot = payload.status === 'waiting_slot';
        items.push({
          kind: 'quota_wait',
          key,
          tone: 'info',
          badge: isSlot ? '等并发空位' : '等待额度',
          title: isSlot
            ? `Codex 额度已到恢复时间${localTime ? `（${localTime}）` : ''}，等待并发空位后继续`
            : `Codex 额度耗尽，等待至 ${localTime || '恢复时间'} 后沿原会话继续`,
          detail: compactText(payload.reason || payload.waitingReason || '', 140),
          timestamp: evt.timestamp,
          attemptId: evt.attemptId || null,
        });
      } else if (evt.type === 'task.quota_resuming') {
        items.push({
          kind: 'quota_wait',
          key,
          tone: 'info',
          badge: '尝试继续',
          title: payload.resumedFromSlotQueue
            ? '已获得并发空位，尝试沿原会话继续执行'
            : 'Codex 额度已恢复，尝试沿原会话继续执行',
          detail: compactText(payload.reason || (localTime ? `预计恢复时间：${localTime}` : ''), 140),
          timestamp: evt.timestamp,
          attemptId: evt.attemptId || null,
        });
      } else {
        const outcome = String(payload.outcome || '');
        let tone = 'neutral';
        let badge = '等待结束';
        let title = 'Codex 额度等待已清除';
        if (outcome === 'resumed') {
          tone = 'success';
          badge = '已恢复继续';
          title = '已沿原会话恢复继续执行';
        } else if (outcome === 'manual_pause') {
          tone = 'warn';
          badge = '转为人工暂停';
          title = '已手动暂停，取消本次自动续跑';
        } else if (outcome === 'cancelled') {
          tone = 'neutral';
          badge = '已取消等待';
          title = '任务已取消，终止 Codex 额度等待';
        } else if (['interrupted', 'failed', 'aborted', 'stale'].includes(outcome)) {
          tone = 'danger';
          badge = '等待终止';
          title = 'Codex 额度等待已终止，请人工核查';
        }
        items.push({
          kind: 'quota_wait',
          key,
          tone,
          badge,
          title,
          detail: compactText(payload.reason || '', 140),
          timestamp: evt.timestamp,
          attemptId: evt.attemptId || null,
        });
      }
      continue;
    }

    if (evt.type === 'task.control_pause_requested' || evt.type === 'task.control_paused' || evt.type === 'task.control_resumed') {
      const isPaused = evt.type === 'task.control_paused';
      const isReq = evt.type === 'task.control_pause_requested';
      items.push({
        kind: 'control',
        key,
        tone: isPaused ? 'warn' : 'info',
        badge: isPaused ? '已暂停' : (isReq ? '请求暂停' : '已恢复'),
        title: isPaused
          ? '任务已暂停，等待继续或补充指令'
          : (isReq ? '已发送暂停请求，等待当前步骤收尾' : (payload.mode === 'followup' ? '已带补充要求恢复执行' : '已恢复任务执行')),
        detail: compactText(payload.reason || payload.text || '', 120),
        timestamp: evt.timestamp,
        attemptId: evt.attemptId || null,
      });
      continue;
    }

    if (evt.type === 'task.question_requested' || evt.type === 'task.question_answered' || evt.type === 'task.question_resolved') {
      const qid = payload.questionId || payload.id || key;
      const existing = questionEntriesById.get(qid);
      const nextStatus = evt.type === 'task.question_requested'
        ? 'pending'
        : (payload.status || (evt.type === 'task.question_answered' ? 'answered' : 'resolved'));
      const qText = compactText(payload.question || existing?.question || '等待用户输入', 160);
      const answerText = compactText(payload.answer || existing?.answer || '', 160);
      const reasonText = compactText(payload.reason || payload.resolutionReason || existing?.reason || '', 140);
      const statusLabel = QUESTION_STATUS_LABELS[nextStatus] || nextStatus;
      const tone = nextStatus === 'pending' ? 'warn' : (nextStatus === 'answered' ? 'success' : 'neutral');

      if (existing) {
        existing.status = nextStatus;
        existing.tone = tone;
        existing.badge = `问答 · ${statusLabel}`;
        existing.title = qText;
        existing.answer = answerText;
        existing.reason = reasonText;
        existing.detail = answerText ? `答复：${answerText}` : (reasonText || existing.detail);
        existing.timestamp = evt.timestamp || existing.timestamp;
      } else {
        const entry = {
          kind: 'question',
          key: `q:${qid}`,
          questionId: qid,
          status: nextStatus,
          tone,
          badge: `问答 · ${statusLabel}`,
          title: qText,
          question: qText,
          answer: answerText,
          reason: reasonText,
          detail: answerText ? `答复：${answerText}` : compactText(payload.context || reasonText || '等待用户答复后继续', 140),
          timestamp: evt.timestamp,
          attemptId: evt.attemptId || null,
        };
        questionEntriesById.set(qid, entry);
        items.push(entry);
      }
      continue;
    }

    if (evt.type === 'approval.requested' || evt.type === 'approval.resolved') {
      const isMerge = payload.kind === 'git_merge';
      const resolved = evt.type === 'approval.resolved';
      const approved = payload.decision === 'approved';
      items.push({
        kind: 'approval',
        key,
        tone: !resolved ? 'warn' : (approved ? 'success' : 'danger'),
        badge: !resolved ? (isMerge ? '合并审批' : '人工审批') : (approved ? '已批准' : '已拒绝'),
        title: compactText(
          payload.title || (isMerge ? `Git 合并审批${payload.targetBranch ? ` → ${payload.targetBranch}` : ''}` : '敏感操作审批'),
          140
        ),
        detail: compactText(payload.reason || payload.description || (resolved ? `审批决定：${approved ? '批准' : '拒绝'}` : '等待人工确认'), 140),
        timestamp: evt.timestamp,
        attemptId: evt.attemptId || null,
      });
      continue;
    }

    if (evt.type === 'permission.auto_approved' || evt.type === 'permission.denied') {
      const denied = evt.type === 'permission.denied';
      items.push({
        kind: 'permission',
        key,
        tone: denied ? 'danger' : 'neutral',
        badge: denied ? '权限拦截' : '自动放行',
        title: compactText(payload.toolName || payload.category || '权限策略校验', 120),
        detail: compactText(payload.reason || '', 120),
        timestamp: evt.timestamp,
        attemptId: evt.attemptId || null,
      });
      continue;
    }

    if (evt.type === 'handoff.updated' || evt.type === 'workflow.updated') {
      const wfSession = payload.workflowSession || payload;
      const verdict = payload.verdict || wfSession?.verdict || '';
      const phase = wfSession?.phase || '';
      const isRework = verdict === 'changes_requested' || verdict === 'failed' || phase === 'repairing';
      const isPassed = verdict === 'passed' || phase === 'completed';
      const isBlocked = verdict === 'blocked' || phase === 'blocked';
      items.push({
        kind: evt.type === 'handoff.updated' ? 'handoff' : 'workflow',
        key,
        tone: isBlocked ? 'danger' : (isRework ? 'warn' : (isPassed ? 'success' : 'info')),
        badge: isRework ? '退回返工' : (evt.type === 'handoff.updated' ? '交接审查' : '协作阶段'),
        title: compactText(
          payload.summary
          || wfSession?.nextStep
          || (phase ? (WORKFLOW_PHASE_LABELS[phase] || phase) : '')
          || (verdict ? `交接结论：${verdict}` : '协作状态更新'),
          140
        ),
        detail: compactText(payload.verdictFeedback || payload.blockingReason || wfSession?.blockingReason || wfSession?.pauseReason || '', 140),
        timestamp: evt.timestamp,
        attemptId: evt.attemptId || null,
      });
      continue;
    }

    if (evt.type === 'delivery.updated') {
      const st = payload.acceptanceStatus || payload.status || '';
      const isAccepted = st === 'accepted';
      const isRework = st === 'changes_requested' || st === 'rejected';
      items.push({
        kind: 'delivery',
        key,
        tone: isAccepted ? 'success' : (isRework ? 'warn' : 'info'),
        badge: isAccepted ? '验收通过' : (isRework ? '退回修改' : '交付更新'),
        title: compactText(
          payload.title || (isAccepted ? '本轮交付已验收通过' : (isRework ? '交付已退回，进入返工修复' : '本轮交付已更新')),
          140
        ),
        detail: compactText(payload.summary || payload.acceptanceFeedback || '', 140),
        timestamp: evt.timestamp,
        attemptId: evt.attemptId || null,
      });
      continue;
    }

    if (evt.type === 'test.started' || evt.type === 'test.finished') {
      const finished = evt.type === 'test.finished';
      const ok = payload.ok !== false && payload.exitCode !== 1;
      items.push({
        kind: 'test',
        key,
        tone: !finished ? 'info' : (ok ? 'success' : 'danger'),
        badge: !finished ? '开始测试' : (ok ? '测试通过' : '测试失败'),
        title: compactText(payload.command || '执行验证命令', 120),
        detail: finished ? compactText(payload.summary || (ok ? '验证通过' : '发现失败用例'), 120) : '正在运行自动化检查',
        timestamp: evt.timestamp,
        attemptId: evt.attemptId || null,
      });
      continue;
    }

    if (evt.type === 'artifact.created') {
      const safePath = sanitizeSafePath(payload.path || payload.filePath || '', projectRoot);
      items.push({
        kind: 'artifact',
        key,
        tone: 'neutral',
        badge: '产物',
        title: `产出产物：${compactText(payload.kind || payload.name || '文件', 80)}`,
        detail: safePath || compactText(payload.summary || '', 120),
        timestamp: evt.timestamp,
        attemptId: evt.attemptId || null,
      });
      continue;
    }

    if (evt.type === 'task.updated') {
      const state = payload.state || '';
      const acc = payload.acceptanceState || '';
      const waitingReason = compactText(payload.waitingReason || payload.errorSummary || payload.reason || '', 140);
      const isRetry = Boolean(payload.retried || Number(payload.retryCount) > 0 && state === 'READY');
      const isFail = state === 'FAILED' || state === 'INTERRUPTED' || acc === 'failed';
      const isDone = state === 'SUCCEEDED' || acc === 'passed';
      const isReview = acc === 'changes_requested' || acc === 'rejected';
      // Skip noisy pure-heartbeat task.updated without state/reason
      if (!state && !acc && !waitingReason) continue;
      items.push({
        kind: isReview ? 'rework' : (isRetry ? 'retry' : 'status'),
        key,
        tone: isFail ? 'danger' : (isReview || isRetry ? 'warn' : (isDone ? 'success' : 'info')),
        badge: isRetry ? '重试调度' : (isReview ? '审查退回' : (TASK_STATE_LABELS[state] || '状态变更')),
        title: isReview
          ? '审查未通过，退回修改'
          : `${TASK_STATE_LABELS[state] || state || '任务更新'}${acc ? ` · 验收 ${acc}` : ''}`,
        detail: waitingReason,
        timestamp: evt.timestamp,
        attemptId: evt.attemptId || null,
      });
      continue;
    }

    // Fallback for any other non-hidden structured event
    items.push({
      kind: 'event',
      key,
      tone: 'neutral',
      badge: '事件',
      title: compactText(evt.type || '运行事件', 80),
      detail: compactText(payload.summary || payload.reason || payload.message || '', 120),
      timestamp: evt.timestamp,
      attemptId: evt.attemptId || null,
    });
  }

  flushReply();
  flushToolGroup();

  // Reconcile run.questions that weren't present in loaded event window
  const runQuestions = Array.isArray(run?.questions)
    ? run.questions.filter(q => q && (!scope.taskId || !q.taskId || q.taskId === scope.taskId))
    : [];
  for (const q of runQuestions) {
    const qid = q.id || q.questionId;
    if (!qid) continue;
    const existing = questionEntriesById.get(qid);
    const statusLabel = QUESTION_STATUS_LABELS[q.status] || q.status || '待答复';
    const tone = q.status === 'pending' ? 'warn' : (q.status === 'answered' ? 'success' : 'neutral');
    if (existing) {
      if (q.status) existing.status = q.status;
      existing.tone = tone;
      existing.badge = `问答 · ${statusLabel}`;
      if (q.answer) {
        existing.answer = compactText(q.answer, 160);
        existing.detail = `答复：${existing.answer}`;
      } else if (q.resolutionReason) {
        existing.detail = compactText(q.resolutionReason, 140);
      }
    } else {
      items.push({
        kind: 'question',
        key: `q-run:${qid}`,
        questionId: qid,
        status: q.status || 'pending',
        tone,
        badge: `问答 · ${statusLabel}`,
        title: compactText(q.question || '任务提问', 160),
        detail: q.answer
          ? `答复：${compactText(q.answer, 160)}`
          : compactText(q.resolutionReason || q.context || '等待用户答复', 140),
        timestamp: q.answeredAt || q.created || '',
        attemptId: null,
      });
    }
  }

  // Reconcile handoffs if no handoff event appeared in timeline
  if (Array.isArray(handoffs) && handoffs.length > 0 && !items.some(i => i.kind === 'handoff')) {
    const scopedHandoffs = handoffs.filter(h => h && (!scope.runId || !h.runId || h.runId === scope.runId));
    for (const hf of scopedHandoffs) {
      const verdict = hf.verdict || '';
      const isPassed = verdict === 'passed';
      const isBlocked = verdict === 'blocked';
      const isRework = verdict === 'changes_requested' || verdict === 'failed';
      items.push({
        kind: 'handoff',
        key: `hf:${hf.id || hf.roundNo}`,
        tone: isBlocked ? 'danger' : (isRework ? 'warn' : (isPassed ? 'success' : 'info')),
        badge: isRework ? '退回返工' : '交接审查',
        title: `第 ${hf.roundNo || 1} 轮交接${verdict ? ` · ${verdict}` : ''}`,
        detail: compactText(hf.blockingReason || hf.verdictFeedback || hf.verdictSummary || '', 140),
        timestamp: hf.updated || hf.created || '',
        attemptId: null,
      });
    }
  }

  return items;
}
