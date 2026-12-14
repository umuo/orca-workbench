export const BOARD_COLUMNS = Object.freeze([
  { id: 'todo', label: '待办', emptyText: '暂无待办任务' },
  { id: 'running', label: '执行中', emptyText: '暂无执行中任务' },
  { id: 'attention', label: '等我处理', emptyText: '暂无待处理或异常任务' },
  { id: 'done', label: '已完成', emptyText: '暂无已完成任务' },
]);

export const ATTENTION_CATEGORIES = Object.freeze([
  { id: 'question', label: '待答复' },
  { id: 'approval', label: '待审批' },
  { id: 'failed', label: '失败/中断' },
  { id: 'paused', label: '已暂停' },
  { id: 'acceptance', label: '待验收' },
]);

const QUOTA_WAIT_STATUSES = new Set(['waiting', 'waiting_slot', 'resuming']);

export function resolveTaskQuotaWait(task) {
  if (!task || task.state !== 'RUNNING') return null;
  const raw = task.quotaWait;
  if (!raw || typeof raw !== 'object') return null;
  if (raw.provider !== 'codex') return null;
  const status = typeof raw.status === 'string' && QUOTA_WAIT_STATUSES.has(raw.status) ? raw.status : null;
  if (!status) return null;
  const resetAtStr = typeof raw.resetAt === 'string' ? raw.resetAt.trim() : '';
  const resetAtMs = resetAtStr ? parseSqliteUtc(resetAtStr) : null;
  if (!Number.isFinite(resetAtMs)) return null;
  return {
    provider: 'codex',
    resetAt: resetAtStr,
    resetAtMs,
    status,
  };
}

export function formatQuotaResetLocalTime(resetAt, nowMs = Date.now()) {
  const ms = parseSqliteUtc(resetAt);
  if (!Number.isFinite(ms)) return '恢复时间未知';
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

export function deriveQuotaWaitCopy(quotaWait, nowMs = Date.now()) {
  if (!quotaWait) return null;
  const localTime = formatQuotaResetLocalTime(quotaWait.resetAt, nowMs);
  if (quotaWait.status === 'waiting_slot') {
    return {
      badgeText: '等并发空位',
      badgeTone: 'info',
      timeBadgeText: '排队继续',
      actionText: `Codex 额度已到恢复时间（${localTime}），正在等待并发空位后继续`,
      localTime,
    };
  }
  if (quotaWait.status === 'resuming') {
    return {
      badgeText: '尝试继续',
      badgeTone: 'info',
      timeBadgeText: '恢复中',
      actionText: `Codex 额度已恢复（${localTime}），正在尝试沿原会话继续执行`,
      localTime,
    };
  }
  return {
    badgeText: '等待额度',
    badgeTone: 'info',
    timeBadgeText: `${localTime} 恢复`,
    actionText: `等待 Codex 额度恢复，预计 ${localTime} 后沿原会话自动继续`,
    localTime,
  };
}

export function resolveTaskPauseState(task) {
  if (!task || task.state !== 'RUNNING') return 'none';
  if (resolveTaskQuotaWait(task)) return 'none';
  const raw = String(task.pauseState || '').trim();
  if (raw === 'resume_waiting_slot') return 'resume_waiting_slot';
  if (task.attemptState === 'PAUSED' || raw === 'paused') return 'paused';
  if (raw === 'pause_requested') return 'pause_requested';
  return 'none';
}

export function isTaskAnsweredWaitingSlot(task) {
  if (!task || task.state !== 'WAITING_USER_INPUT') return false;
  if (task.pendingQuestion) return false;
  const reason = String(task.waitingReason || '');
  return Boolean(task.answeredWaitingSlot || reason.includes('空位') || reason.includes('已答复'));
}

const TEST_TOOL_RE = /(?:run[_-]?tests?|workspace:run_tests|runWorkspaceTests|\b(?:tests?|testing|vitest|jest|pytest|mocha|ava|tap)\b|(?:cargo|go|npm|pnpm|yarn)\s+test|node\s+--test)/i;
const TEST_OBJ_RE = /(?:跑|运行|执行|验证|补充).{0,8}测试|单元测试|回归测试|集成测试/;
const ACTION_VERB_RE = /^(?:修复|验证|编写|实现|检查|重构|排查|分析|审查|更新|补充|优化|构建|测试|处理|设计|梳理|清理|合并)/;

const KIND_LABELS = Object.freeze({
  plan: '规划',
  execute: '执行',
  review: 'Agent 审查',
  verify: '独立验收',
  repair: '修复',
  merge: '合并',
});

export const KIND_FILTER_OPTIONS = Object.freeze([
  { id: 'all', label: '全部类型' },
  { id: 'execute', label: '执行任务' },
  { id: 'duo', label: '双 Agent 协作' },
  { id: 'review', label: '审查 / 验收' },
  { id: 'repair', label: '自动修复' },
  { id: 'merge', label: '分支合并' },
]);

const SQLITE_UTC_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

/** Parse ISO-8601 or SQLite UTC CURRENT_TIMESTAMP strings to epoch milliseconds. */
export function parseSqliteUtc(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts > 0 ? ts : null;
  if (typeof ts !== 'string') return null;
  const trimmed = ts.trim();
  if (!trimmed) return null;
  const iso = SQLITE_UTC_RE.test(trimmed) ? `${trimmed.replace(' ', 'T')}Z` : trimmed;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Format elapsed milliseconds concisely (`02:14`, `1h 05m`, `2d 3h`). */
export function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 3600) {
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  if (hours < 24) {
    return `${hours}h ${String(mins).padStart(2, '0')}m`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return `${days}d ${remHours}h`;
}

/** Format a timestamp relative to `nowMs` (`刚刚`, `5分钟前`, `2小时前`, `3天前`). */
export function formatRelativeTime(ts, nowMs = Date.now()) {
  const ms = parseSqliteUtc(ts);
  if (ms === null) return '';
  const diff = Math.max(0, nowMs - ms);
  if (diff < 45000) return '刚刚';
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins}分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}小时前`;
  const days = Math.floor(hours / 24);
  return `${days}天前`;
}

/**
 * Synchronously propagate live `tool.started` / `tool.finished` events onto BOTH
 * individual tasks and multi-round Work cards in the cached snapshot.
 */
export function applyLiveToolEventToSnapshot(snapshot, evt) {
  if (!snapshot || !evt || !evt.taskId) return false;
  if (evt.type !== 'tool.started' && evt.type !== 'tool.finished') return false;
  const toolVal = evt.type === 'tool.started' ? (evt.payload?.toolName || null) : null;
  const ts = evt.timestamp || new Date().toISOString();
  let updated = false;

  if (Array.isArray(snapshot.tasks)) {
    for (const t of snapshot.tasks) {
      if (t && t.taskId === evt.taskId) {
        t.latestTool = toolVal;
        t.updated = ts;
        updated = true;
      }
    }
  }

  if (Array.isArray(snapshot.works)) {
    for (const work of snapshot.works) {
      if (!work || !Array.isArray(work.rounds)) continue;
      for (const round of work.rounds) {
        if (!round || !Array.isArray(round.tasks)) continue;
        for (const rt of round.tasks) {
          if (rt && rt.taskId === evt.taskId) {
            rt.latestTool = toolVal;
            rt.updated = ts;
            round.updated = ts;
            work.updated = ts;
            updated = true;
          }
        }
      }
    }
  }

  return updated;
}

const TERMINAL_TASK_STATES = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'INTERRUPTED']);

/**
 * Synchronously propagate live pause/resume & question control events onto cached snapshot
 * tasks & work rounds so cards immediately reflect pause_requested / PAUSED / resumed /
 * question states without polling, while strictly rejecting stale run/attempt/question
 * mismatches and terminal back-feed.
 */
export function applyLiveControlEventToSnapshot(snapshot, evt) {
  if (!snapshot || !evt) return false;
  const evtTaskId = evt.taskId || evt.payload?.taskId || null;
  if (!evtTaskId) return false;
  const type = String(evt.type || '');
  if (![
    'task.control_pause_requested',
    'task.control_paused',
    'task.control_resumed',
    'task.question_requested',
    'task.question_answered',
    'task.quota_waiting',
    'task.quota_resuming',
    'task.quota_wait_cleared',
  ].includes(type)) {
    return false;
  }
  const ts = evt.timestamp || new Date().toISOString();
  const evtRunId = evt.runId || evt.payload?.runId || null;
  const evtAttemptId = evt.attemptId || evt.payload?.attemptId || null;
  const evtQuestionId = evt.payload?.questionId || evt.questionId || null;
  let updated = false;

  const patchTask = (t, fallbackRunId = null) => {
    if (!t || t.taskId !== evtTaskId) return false;
    if (TERMINAL_TASK_STATES.has(t.state)) return false;

    const taskRunId = t.runId || fallbackRunId || null;
    if (evtRunId && taskRunId && evtRunId !== taskRunId) return false;

    const taskAttemptId = t.attemptId || null;
    if (evtAttemptId && taskAttemptId && evtAttemptId !== taskAttemptId) return false;

    if (type === 'task.control_pause_requested') {
      if (t.state === 'RUNNING' && t.attemptState !== 'PAUSED' && t.pauseState !== 'paused') {
        t.pauseState = 'pause_requested';
        t.updated = ts;
        return true;
      }
      return false;
    }
    if (type === 'task.control_paused') {
      if (t.state === 'RUNNING') {
        t.attemptState = 'PAUSED';
        t.pauseState = 'paused';
        t.quotaWait = null;
        t.waitingReason = evt.payload?.waitingReason || t.waitingReason || '已在轮次边界暂停，等待继续执行';
        t.updated = ts;
        return true;
      }
      return false;
    }
    if (type === 'task.control_resumed') {
      if (t.state === 'RUNNING') {
        if (evt.payload?.queuedForSlot === true) {
          t.attemptState = 'PAUSED';
          t.pauseState = 'resume_waiting_slot';
          t.waitingReason = evt.payload?.waitingReason || '已继续，等待并发空位后沿原会话恢复';
        } else {
          if (t.attemptState === 'PAUSED') t.attemptState = 'RUNNING';
          t.pauseState = 'none';
          if (t.waitingReason && (t.waitingReason.includes('暂停') || t.waitingReason.includes('空位'))) {
            t.waitingReason = null;
          }
        }
        t.updated = ts;
        return true;
      }
      return false;
    }
    if (type === 'task.question_requested') {
      if (!['RUNNING', 'WAITING_AGENT', 'WAITING_USER_INPUT'].includes(t.state)) return false;
      if (t.attemptState === 'PAUSED') return false;
      t.state = 'WAITING_USER_INPUT';
      t.attemptState = 'WAITING_USER_INPUT';
      t.pauseState = 'none';
      t.answeredWaitingSlot = false;
      t.pendingQuestion = {
        id: evtQuestionId || null,
        question: evt.payload?.question || '等待你的答复',
        context: evt.payload?.context || null,
        askedAt: evt.payload?.askedAt || evt.payload?.created || ts,
      };
      t.waitingReason = evt.payload?.waitingReason || `待你答复：${t.pendingQuestion.question}`;
      t.updated = ts;
      return true;
    }
    if (type === 'task.question_answered') {
      if (t.state !== 'WAITING_USER_INPUT') return false;
      if (evtQuestionId && t.pendingQuestion?.id && evtQuestionId !== t.pendingQuestion.id) {
        return false;
      }
      const queuedForSlot = evt.payload?.queuedForSlot;
      if (queuedForSlot === false) {
        t.pendingQuestion = null;
        t.state = 'RUNNING';
        t.attemptState = 'RUNNING';
        t.pauseState = 'none';
        t.answeredWaitingSlot = false;
        t.waitingReason = null;
        t.updated = ts;
        return true;
      }
      if (queuedForSlot === true || (queuedForSlot === undefined && String(evt.payload?.waitingReason || '').includes('空位'))) {
        t.pendingQuestion = null;
        t.answeredWaitingSlot = true;
        t.waitingReason = evt.payload?.waitingReason || '已答复，等待并发空位后沿原会话继续';
        t.updated = ts;
        return true;
      }
      // Missing queuedForSlot without explicit waiting-slot hint: leave for authoritative snapshot refresh
      return false;
    }
    if (type === 'task.quota_waiting') {
      if (t.state !== 'RUNNING') return false;
      const resetAt = typeof evt.payload?.resetAt === 'string' && evt.payload.resetAt.trim()
        ? evt.payload.resetAt.trim()
        : (t.quotaWait?.resetAt || '');
      if (!resetAt || parseSqliteUtc(resetAt) === null) return false;
      const nextStatus = evt.payload?.status === 'waiting_slot' ? 'waiting_slot' : 'waiting';
      t.attemptState = 'PAUSED';
      t.pauseState = 'none';
      t.quotaWait = {
        provider: 'codex',
        resetAt,
        status: nextStatus,
      };
      const copy = deriveQuotaWaitCopy(t.quotaWait);
      t.waitingReason = evt.payload?.waitingReason || copy?.actionText || t.waitingReason || null;
      t.updated = ts;
      return true;
    }
    if (type === 'task.quota_resuming') {
      if (t.state !== 'RUNNING') return false;
      const resetAt = typeof evt.payload?.resetAt === 'string' && evt.payload.resetAt.trim()
        ? evt.payload.resetAt.trim()
        : (t.quotaWait?.resetAt || '');
      if (!resetAt || parseSqliteUtc(resetAt) === null) return false;
      t.attemptState = 'RUNNING';
      t.pauseState = 'none';
      t.quotaWait = {
        provider: 'codex',
        resetAt,
        status: 'resuming',
      };
      const copy = deriveQuotaWaitCopy(t.quotaWait);
      t.waitingReason = evt.payload?.waitingReason || copy?.actionText || t.waitingReason || null;
      t.updated = ts;
      return true;
    }
    if (type === 'task.quota_wait_cleared') {
      if (!t.quotaWait) return false;
      t.quotaWait = null;
      const outcome = String(evt.payload?.outcome || '');
      if (outcome === 'resumed') {
        if (t.attemptState === 'PAUSED') t.attemptState = 'RUNNING';
        if (t.waitingReason && (t.waitingReason.includes('额度') || t.waitingReason.includes('空位'))) {
          t.waitingReason = null;
        }
      }
      t.updated = ts;
      return true;
    }
    return false;
  };

  if (Array.isArray(snapshot.tasks)) {
    for (const t of snapshot.tasks) {
      if (patchTask(t, null)) updated = true;
    }
  }
  if (Array.isArray(snapshot.works)) {
    for (const work of snapshot.works) {
      if (!work || !Array.isArray(work.rounds)) continue;
      for (const round of work.rounds) {
        if (!round || !Array.isArray(round.tasks)) continue;
        for (const rt of round.tasks) {
          if (patchTask(rt, round.runId || null)) {
            round.updated = ts;
            work.updated = ts;
            updated = true;
          }
        }
      }
    }
  }
  return updated;
}

function oneLine(text, max = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function cleanConversationTitle(title, manualTitle = false) {
  const raw = String(title || '').trim();
  if (!raw) return '未命名会话';
  if (manualTitle) return oneLine(raw, 64);
  let cleaned = raw.split(/\r?\n/)[0].trim();
  const slashMatch = cleaned.match(/^\/(?:goal|plan)\s+(.+)$/i);
  if (slashMatch?.[1]?.trim()) cleaned = slashMatch[1].trim();
  const mentionMatch = cleaned.match(/^@[^\s@]+\s+(.+)$/);
  if (mentionMatch?.[1]?.trim()) cleaned = mentionMatch[1].trim();
  return oneLine(cleaned || raw, 64) || '未命名会话';
}

export function formatActorText(task) {
  const role = String(task?.roleName || '').trim();
  const agent = String(task?.agent || task?.agentId || '').trim();
  if (role && agent) return `@${role} · ${agent}`;
  if (role) return `@${role}`;
  if (agent) return agent;
  return 'Orca';
}

function deriveRunningAction(task) {
  if (task?.state === 'CANCEL_REQUESTED') return '正在停止任务';
  const toolName = String(task?.latestTool || '').trim();
  const obj = oneLine(task?.objective || '', 80);

  if (TEST_TOOL_RE.test(toolName) || TEST_OBJ_RE.test(obj)) {
    return toolName ? `正在跑测试（${oneLine(toolName, 36)}）` : '正在跑测试';
  }
  if (toolName) {
    return `正在执行工具：${oneLine(toolName, 40)}`;
  }
  if (task?.kind === 'review') return 'Agent 正在独立审查变更';
  if (task?.kind === 'merge') return '正在准备本地合并';
  if (task?.kind === 'repair') return '正在自动修复问题';
  if (task?.kind === 'plan') return '正在拆解规划方案';
  if (task?.state === 'WAITING_AGENT') return '等待执行 Agent 响应';

  const clause = obj.split(/[，,。；;：:\n]/)[0].trim();
  if (clause && clause.length <= 16) {
    if (ACTION_VERB_RE.test(clause)) return `正在${clause}`;
    if (!/[a-zA-Z]{5,}/.test(clause)) return `正在处理「${clause}」`;
  }
  return '';
}

function deriveApprovalAction(task) {
  const ap = task?.pendingApproval || null;
  if (ap?.targetBranch || ap?.kind === 'git_merge' || ap?.kind === 'merge') {
    const target = ap.targetBranch || 'main';
    const src = ap.branch ? `将 ${ap.branch} ` : '';
    return `等你人工批准：${src}合并到 ${target}`;
  }
  if (ap?.title) {
    const clean = String(ap.title).replace(/^(?:等待审批|请求批准|请求确认|批准)\s*[:：]?\s*/, '').trim();
    if (clean) return `等你人工批准：${oneLine(clean, 80)}`;
  }
  const reason = oneLine(task?.waitingReason || '', 80);
  return reason || '等待人工审批操作';
}

function deriveFailureAction(task, isInterrupted) {
  const detail = oneLine(task?.waitingReason || task?.result || '', 90);
  if (isInterrupted) {
    if (detail) return detail.includes('中断') ? detail : `中断待核查：${detail}`;
    return '执行中断，状态标记为中断待核查';
  }
  if (detail) return detail.includes('失败') ? detail : `执行失败：${detail}`;
  return '执行失败，待人工排查';
}

function deriveQuestionAction(task) {
  const qText = oneLine(task?.pendingQuestion?.question || '', 90);
  if (qText) return `待你答复：${qText}`;
  const reason = oneLine(task?.waitingReason || '', 90);
  return reason || '子任务向你提问，等待答复后继续';
}

function deriveWaitingSummary(waitingItems, tasks) {
  const testItem = waitingItems.find(w => w.kind === 'test');
  if (testItem) return testItem.label;
  const activeTask = tasks.find(t => {
    if (!['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state)) return false;
    if (resolveTaskQuotaWait(t)) return false;
    const ps = resolveTaskPauseState(t);
    return ps !== 'paused' && ps !== 'resume_waiting_slot';
  });
  if (activeTask) {
    if (resolveTaskPauseState(activeTask) === 'pause_requested') {
      return '已请求暂停，当前轮次结束后生效';
    }
    return deriveRunningAction(activeTask);
  }
  const quotaTask = tasks.find(t => Boolean(resolveTaskQuotaWait(t)));
  if (quotaTask) {
    const copy = deriveQuotaWaitCopy(resolveTaskQuotaWait(quotaTask));
    if (copy?.actionText) return copy.actionText;
  }
  const slotTask = tasks.find(t => isTaskAnsweredWaitingSlot(t));
  if (slotTask) return oneLine(slotTask.waitingReason || '已收到答复，等待并发空位后继续', 90);
  const resWaitTask = tasks.find(t => resolveTaskPauseState(t) === 'resume_waiting_slot');
  if (resWaitTask) return '已请求继续，等待并发空位后继续';
  if (waitingItems[0]?.label) return waitingItems[0].label;
  return '';
}

function computeSubtaskProgress(tasks) {
  if (!Array.isArray(tasks) || tasks.length <= 1) return null;
  let succeeded = 0;
  let cancelled = 0;
  let running = 0;
  let quotaWaiting = 0;
  let paused = 0;
  let waitingInput = 0;
  let failed = 0;
  let pending = 0;
  for (const t of tasks) {
    const st = t?.state || 'CREATED';
    if (st === 'SUCCEEDED') {
      succeeded += 1;
    } else if (st === 'CANCELLED') {
      cancelled += 1;
    } else if (st === 'RUNNING') {
      const qw = resolveTaskQuotaWait(t);
      if (qw && (qw.status === 'waiting' || qw.status === 'waiting_slot')) {
        quotaWaiting += 1;
      } else {
        const ps = resolveTaskPauseState(t);
        if (ps === 'paused') paused += 1;
        else if (ps === 'resume_waiting_slot') pending += 1;
        else running += 1;
      }
    } else if (st === 'WAITING_AGENT' || st === 'CANCEL_REQUESTED') {
      running += 1;
    } else if (st === 'WAITING_USER_INPUT') {
      if (isTaskAnsweredWaitingSlot(t)) pending += 1;
      else waitingInput += 1;
    } else if (['FAILED', 'INTERRUPTED', 'WAITING_APPROVAL'].includes(st)) {
      failed += 1;
    } else {
      pending += 1;
    }
  }
  const total = tasks.length;
  const out = {
    total,
    succeeded,
    running,
    failed,
    pending,
    pct: total > 0 ? Math.round((succeeded / total) * 100) : 0,
  };
  if (cancelled > 0) out.cancelled = cancelled;
  if (quotaWaiting > 0) out.quotaWaiting = quotaWaiting;
  if (paused > 0) out.paused = paused;
  if (waitingInput > 0) out.waitingInput = waitingInput;
  return out;
}

function computeEvidenceSignals(delivery, latestRound, roundTasks = []) {
  const handoff = latestRound?.handoff || null;
  const reviewTask = [...roundTasks].reverse().find(t => t.kind === 'review' || t.kind === 'verify') || null;
  const hasDiff = Boolean(delivery?.hasDiff || latestRound?.branch || handoff?.candidateCommit);
  const hasTest = Boolean(delivery?.hasTest);
  const testOk = typeof delivery?.testOk === 'boolean' ? delivery.testOk : null;
  const testCommand = delivery?.testCommand || null;
  const reviewVerdict = handoff?.verdict
    || (reviewTask?.state === 'SUCCEEDED'
      ? (reviewTask.acceptanceState === 'failed' ? 'failed' : 'passed')
      : null);
  const hasReview = Boolean(delivery?.hasReview || reviewVerdict);
  const failingCount = Array.isArray(handoff?.failingCases) ? handoff.failingCases.length : 0;
  if (!hasDiff && !hasTest && !hasReview && !failingCount) return null;
  return { hasDiff, hasTest, testOk, testCommand, hasReview, reviewVerdict, failingCount };
}

function deriveProjectName(projectRoot, explicitName) {
  if (typeof explicitName === 'string' && explicitName.trim()) return explicitName.trim();
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) return '';
  const parts = projectRoot.trim().replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || '';
}

function latestMs(...candidates) {
  let max = null;
  for (const c of candidates) {
    const v = parseSqliteUtc(c);
    if (v !== null && (max === null || v > max)) max = v;
  }
  return max;
}

function earliestMs(...candidates) {
  let min = null;
  for (const c of candidates) {
    const v = parseSqliteUtc(c);
    if (v !== null && (min === null || v < min)) min = v;
  }
  return min;
}

export function classifyWorkCard(work) {
  const workId = work?.workId || work?.latestRunId;
  const rounds = Array.isArray(work?.rounds) ? work.rounds : [];
  const latestRound = rounds[rounds.length - 1] || null;
  const roundTasks = latestRound?.tasks || [];
  const waitingItems = Array.isArray(work?.waitingItems) ? work.waitingItems : [];
  const activeTests = Array.isArray(work?.activeTests) ? work.activeTests : [];
  const currentDelivery = work?.currentRoundDelivery || latestRound?.delivery || null;
  const latestDelivery = currentDelivery || work?.latestDelivery || null;

  const primaryTask = [...roundTasks].reverse().find(t => ['repair', 'execute'].includes(t.kind))
    || roundTasks[0]
    || null;
  const activeTask = roundTasks.find(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state)) || null;
  const primaryTaskId = latestRound?.primaryTaskId || primaryTask?.taskId || work.latestRunId;
  const conversationTitle = cleanConversationTitle(work?.conversationTitle, work?.conversationManualTitle);
  const objectiveText = oneLine(work?.goal || primaryTask?.objective || '工程交付工作', 180);
  const actorText = primaryTask ? formatActorText(primaryTask) : 'Orca';
  const roundCount = Number(work?.roundCount || rounds.length || 1);
  const latestRoundNo = Number(work?.latestRoundNo || latestRound?.roundNo || 1);
  const wf = work?.workflowSession || null;
  const isDuo = Boolean(wf && (wf.mode === 'duo' || wf.mode === 'agy_codex_accept'));

  const projectRoot = work?.projectRoot || latestRound?.projectRoot || null;
  const projectName = deriveProjectName(projectRoot, work?.projectName || latestRound?.projectName);
  const branch = work?.branch || currentDelivery?.branch || latestRound?.branch || null;
  const createdAtMs = earliestMs(work?.created, rounds[0]?.created, primaryTask?.created);
  const updatedAtMs = latestMs(
    work?.updated,
    latestRound?.updated,
    ...(roundTasks.map(t => t.updated)),
    ...(roundTasks.map(t => t.endedAt)),
    work?.created,
  );
  const startedAtMs = earliestMs(
    activeTask?.startedAt,
    ...(roundTasks.map(t => t.startedAt)),
    latestRound?.created,
    work?.created,
  );
  const endedAtMs = latestMs(
    currentDelivery?.acceptedAt,
    latestRound?.handoff?.verifiedAt,
    ...(roundTasks.map(t => t.endedAt)),
  );
  const waitingSinceMs = latestMs(
    work?.pendingApproval?.created,
    latestRound?.updated,
    ...(roundTasks.map(t => t.updated)),
    work?.updated,
  );

  const actorAgentId = primaryTask?.agentId || wf?.leadAgentId || '';
  const actorAgentLabel = primaryTask?.agent || wf?.leadAgentName || actorAgentId || 'Orca';
  const subtaskProgress = computeSubtaskProgress(roundTasks);
  const evidenceSignals = computeEvidenceSignals(latestDelivery, latestRound, roundTasks);
  const pendingAp = work?.pendingApproval || null;

  const baseCard = {
    cardKey: `work:${workId}`,
    isWorkCard: true,
    workId,
    taskId: primaryTaskId,
    runId: work.latestRunId || latestRound?.runId || workId,
    runGoal: oneLine(work?.goal || '', 80),
    isLatestRun: work?.isLatestRun !== false,
    conversationId: work?.conversationId || null,
    conversationTitle,
    projectRoot,
    projectName,
    branch,
    usage: work?.usage || latestRound?.usage || null,
    objectiveText,
    acceptance: primaryTask?.acceptance || wf?.acceptanceCriteria || '',
    actorText,
    agentKey: actorAgentId || actorAgentLabel,
    agentLabel: actorAgentLabel,
    kindLabel: roundCount > 1 ? `第 ${latestRoundNo}/${roundCount} 轮` : '工程交付',
    kindCategory: isDuo ? 'duo' : (primaryTask?.kind === 'repair' ? 'repair' : 'execute'),
    state: latestRound?.status || currentDelivery?.acceptanceStatus || 'ACTIVE',
    roundCount,
    latestRoundNo,
    rounds,
    roundTasks,
    waitingItems,
    activeTests,
    latestDelivery,
    latestDeliveryId: latestDelivery?.id || null,
    acceptanceStatus: latestDelivery?.acceptanceStatus || null,
    workflowMode: wf?.mode || work?.workflowMode || null,
    workflowPhase: wf?.phase || null,
    workflowPaused: Boolean(wf?.paused),
    workflowOwner: wf?.ownerLabel || null,
    workflowNextStep: wf?.nextStep || null,
    handoffs: work?.handoffs || [],
    subtaskProgress,
    evidenceSignals,
    createdAtMs,
    updatedAtMs,
    startedAtMs,
    endedAtMs,
    waitingSinceMs,
    isHumanApproval: false,
    isHumanAcceptance: false,
    isPendingQuestion: false,
    isAnsweredWaitingSlot: false,
    isPaused: false,
    pauseState: 'none',
    quotaWait: null,
    quotaWaitingCount: 0,
    isCancelled: false,
    isTickingRunning: false,
    attentionCategory: null,
    targetSubtaskId: null,
    isAgentReview: false,
    isRework: Boolean(primaryTask?.kind === 'repair' || wf?.phase === 'reworking'),
    isFailure: false,
    pendingApproval: pendingAp,
    pendingApprovalId: pendingAp?.id || null,
    retryCount: primaryTask?.retryCount ?? 0,
    maxRetries: primaryTask?.maxRetries ?? 2,
    version: primaryTask?.version ?? 1,
    dependsOn: [],
    blockingDeps: [],
    priorityScore: 100,
  };

  // Dedicated classification for generic Duo workflow mode: 「主导者 · 施工方」
  if (isDuo) {
    const wfRound = Number(wf.currentRoundNo || latestRoundNo || 1);
    const leadName = wf.leadAgentName || wf.leadAgentId || '主导者';
    const builderName = wf.builderAgentName || wf.builderAgentId || '施工方';
    const pendingApproval = work?.pendingApproval || null;
    const wfActor = wf.ownerLabel || actorText;
    const wfNext = wf.nextStep || '推进流程中';
    const wfBase = {
      ...baseCard,
      workflowMode: wf.mode,
      kindLabel: `${leadName} → ${builderName} · 第 ${wfRound} 轮`,
      latestRoundNo: wfRound,
      actorText: wfActor,
      agentKey: wf.leadAgentId || wf.builderAgentId || baseCard.agentKey,
      agentLabel: wf.ownerLabel || leadName,
      actionText: wfNext,
    };

    if (wf.phase === 'completed' || wf.phase === 'stopped' || currentDelivery?.acceptanceStatus === 'accepted') {
      const isStopped = wf.phase === 'stopped';
      return {
        ...wfBase,
        column: 'done',
        isCancelled: isStopped,
        badgeText: isStopped ? '已停止' : (wfRound > 1 ? `已验收通过 · 共 ${wfRound} 轮` : '已验收通过'),
        badgeTone: isStopped ? 'neutral' : 'success',
        actionText: isStopped
          ? oneLine(wf.pauseReason || '双 Agent 协作已停止', 70)
          : (currentDelivery?.acceptanceFeedback
              ? `已验收：${oneLine(currentDelivery.acceptanceFeedback, 70)}`
              : '已完成人工验收，交付通过'),
      };
    }

    if (pendingApproval || roundTasks.some(t => t.state === 'WAITING_APPROVAL')) {
      const isMerge = pendingApproval?.kind === 'git_merge';
      return {
        ...wfBase,
        column: 'attention',
        attentionCategory: 'approval',
        priorityScore: 500,
        badgeText: isMerge
          ? `第 ${wfRound} 轮 · Git 合并审批`
          : `第 ${wfRound} 轮 · 人工审批`,
        badgeTone: 'warn',
        isHumanApproval: true,
        pendingApprovalId: pendingApproval?.id || null,
        attentionReason: isMerge ? `主导者 (${leadName}) 验收通过，等你审批合并分支` : '存在待人工审批操作',
        primaryActionLabel: isMerge ? '审批合并' : '去审批',
        openHandoff: false,
        targetRoundNo: wfRound,
        actionText: wfNext || deriveApprovalAction({ pendingApproval, waitingReason: primaryTask?.waitingReason }),
      };
    }

    const duoPendingQTask = roundTasks.find(t => t.state === 'WAITING_USER_INPUT' && !isTaskAnsweredWaitingSlot(t)) || null;
    if (wf.phase === 'waiting_user_input' || duoPendingQTask) {
      return {
        ...wfBase,
        column: 'attention',
        attentionCategory: 'question',
        priorityScore: 450,
        badgeText: `第 ${wfRound} 轮 · 待答复`,
        badgeTone: 'warn',
        isHumanAcceptance: false,
        isPendingQuestion: true,
        targetSubtaskId: duoPendingQTask?.taskId || null,
        attentionReason: oneLine(duoPendingQTask?.pendingQuestion?.question || wf.pendingQuestion || `主导者 (${leadName}) 向你提问`, 80),
        primaryActionLabel: '前往答复',
        openHandoff: false,
        targetRoundNo: wfRound,
        actionText: oneLine(duoPendingQTask ? deriveQuestionAction(duoPendingQTask) : (wf.pendingQuestion || wfNext || '等待你的回复继续协作'), 110),
      };
    }

    if (wf.phase === 'waiting_user_confirmation') {
      return {
        ...wfBase,
        column: 'attention',
        attentionCategory: 'acceptance',
        priorityScore: 320,
        badgeText: `第 ${wfRound} 轮 · 主导者通过待确认`,
        badgeTone: 'warn',
        isHumanAcceptance: true,
        attentionReason: `主导者 (${leadName}) 已验收通过，待你最终确认交付`,
        primaryActionLabel: '去验收确认',
        openHandoff: false,
        targetRoundNo: wfRound,
      };
    }

    if (wf.phase === 'blocked' || wf.phase === 'aborted') {
      return {
        ...wfBase,
        column: 'attention',
        attentionCategory: 'failed',
        priorityScore: 400,
        badgeText: wf.phase === 'aborted' ? `第 ${wfRound} 轮 · 已中止` : `第 ${wfRound} 轮 · 验收受阻`,
        badgeTone: 'danger',
        isFailure: true,
        attentionReason: oneLine(wf.blockingReason || wf.pauseReason || `主导者 (${leadName}) 验收受阻`, 80),
        primaryActionLabel: '查看阻塞并重试',
        openHandoff: true,
        targetRoundNo: wfRound,
        actionText: oneLine(wf.blockingReason || wf.pauseReason || wfNext || '验收受阻，待核查或重试', 110),
      };
    }

    const duoPausedTask = roundTasks.find(t => resolveTaskPauseState(t) === 'paused') || null;
    if (wf.paused || duoPausedTask) {
      return {
        ...wfBase,
        column: 'attention',
        attentionCategory: 'paused',
        isPaused: true,
        pauseState: 'paused',
        isTickingRunning: false,
        targetSubtaskId: duoPausedTask?.taskId || null,
        priorityScore: 220,
        badgeText: `第 ${wfRound} 轮 · 已暂停`,
        badgeTone: 'warn',
        attentionReason: oneLine(wf.pauseReason || duoPausedTask?.waitingReason || '流程已暂停', 80),
        primaryActionLabel: duoPausedTask ? '去继续' : '查看并恢复',
        openHandoff: false,
        targetRoundNo: wfRound,
        actionText: oneLine(wf.pauseReason || duoPausedTask?.waitingReason || wfNext || '流程已暂停', 110),
      };
    }

    const duoQuotaTasks = roundTasks
      .map(t => ({ task: t, qw: resolveTaskQuotaWait(t) }))
      .filter(item => Boolean(item.qw));
    const duoActiveNonQuota = roundTasks.some(t =>
      ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state)
      && !resolveTaskQuotaWait(t)
      && resolveTaskPauseState(t) !== 'paused'
      && resolveTaskPauseState(t) !== 'resume_waiting_slot'
    );
    if (duoQuotaTasks.length > 0 && !duoActiveNonQuota) {
      const primaryQw = duoQuotaTasks[0].qw;
      const qCopy = deriveQuotaWaitCopy(primaryQw);
      return {
        ...wfBase,
        column: 'running',
        priorityScore: primaryQw.status === 'resuming' ? 295 : 275,
        badgeText: `第 ${wfRound} 轮 · ${qCopy.badgeText}`,
        badgeTone: 'info',
        quotaWait: { provider: primaryQw.provider, resetAt: primaryQw.resetAt, status: primaryQw.status },
        quotaWaitingCount: duoQuotaTasks.filter(x => x.qw.status !== 'resuming').length,
        isTickingRunning: false,
        actionText: qCopy.actionText,
        isAgentReview: false,
        isRework: wf.phase === 'reworking',
      };
    }

    const isLeadReviewStage = ['lead_reviewing', 'verifying', 'handoff_ready'].includes(wf.phase);
    const isLeadPlanStage = wf.phase === 'lead_planning' || wf.phase === 'starting';
    const isReworkingStage = wf.phase === 'reworking';
    const isVerifying = isLeadReviewStage || isLeadPlanStage;
    const priorFailedCount = Number(wf.priorFailedCount || 0);
    const duoPauseReqTask = roundTasks.find(t => resolveTaskPauseState(t) === 'pause_requested') || null;
    const activeBadge = duoPauseReqTask
      ? `第 ${wfRound} 轮 · 已请求暂停`
      : (isLeadReviewStage
          ? `第 ${wfRound} 轮 · 主导者 (${leadName}) 检查`
          : (isLeadPlanStage
              ? `第 ${wfRound} 轮 · 主导者 (${leadName}) 规划`
              : (isReworkingStage
                  ? `第 ${wfRound} 轮 · 返工修复 (${builderName})`
                  : `第 ${wfRound} 轮 · 施工方 (${builderName})`)));

    let activeAction = '';
    if (duoPauseReqTask) {
      activeAction = '已请求暂停，当前轮次结束后生效';
    } else if (isVerifying) {
      if (wfRound > 1 && priorFailedCount > 0) {
        activeAction = activeTask?.latestTool
          ? `正在复验 ${priorFailedCount} 个失败用例（${oneLine(activeTask.latestTool, 24)}）`
          : `正在复验 ${priorFailedCount} 个失败用例`;
      } else if (activeTask) {
        activeAction = deriveRunningAction(activeTask) || oneLine(wfNext, 110);
      } else {
        activeAction = oneLine(wfNext, 110);
      }
    } else if (activeTask) {
      activeAction = deriveRunningAction(activeTask) || oneLine(wfNext, 110);
    } else {
      activeAction = oneLine(wfNext, 110);
    }
    if (/^(?:正在执行中|正在执行任务)$/.test(activeAction)) activeAction = '';

    return {
      ...wfBase,
      column: 'running',
      priorityScore: 300,
      badgeText: activeBadge,
      badgeTone: duoPauseReqTask ? 'warn' : 'info',
      pauseState: duoPauseReqTask ? 'pause_requested' : 'none',
      isTickingRunning: true,
      actionText: activeAction,
      isAgentReview: isVerifying,
      isRework: isReworkingStage,
    };
  }

  // 1. Explicit pending approval (Git merge approval or tool permission) takes priority over acceptance
  const pendingApproval = work?.pendingApproval || null;
  if (pendingApproval || roundTasks.some(t => t.state === 'WAITING_APPROVAL')) {
    const isMerge = pendingApproval?.kind === 'git_merge';
    return {
      ...baseCard,
      column: 'attention',
      attentionCategory: 'approval',
      priorityScore: 500,
      badgeText: isMerge ? 'Git 合并审批' : '人工审批',
      badgeTone: 'warn',
      isHumanApproval: true,
      pendingApprovalId: pendingApproval?.id || null,
      attentionReason: isMerge ? '分支已就绪，等你批准合并' : '存在待人工审批操作',
      primaryActionLabel: isMerge ? '审批合并' : '去审批',
      openHandoff: false,
      targetRoundNo: latestRoundNo,
      actionText: deriveApprovalAction({ pendingApproval, waitingReason: primaryTask?.waitingReason }),
    };
  }

  // 1b. Unanswered WAITING_USER_INPUT tasks need explicit user reply -> attention
  const unansweredQTasks = roundTasks.filter(t => t.state === 'WAITING_USER_INPUT' && !isTaskAnsweredWaitingSlot(t));
  if (unansweredQTasks.length > 0) {
    const qTask = unansweredQTasks[0];
    return {
      ...baseCard,
      column: 'attention',
      attentionCategory: 'question',
      priorityScore: 460,
      taskId: qTask.taskId || baseCard.taskId,
      targetSubtaskId: qTask.taskId || null,
      state: 'WAITING_USER_INPUT',
      actorText: formatActorText(qTask),
      badgeText: roundCount > 1 ? `第 ${latestRoundNo} 轮 · 待答复` : '待答复',
      badgeTone: 'warn',
      isPendingQuestion: true,
      attentionReason: oneLine(qTask.pendingQuestion?.question || qTask.waitingReason || '子任务等待你的答复', 80),
      primaryActionLabel: '前往答复',
      openHandoff: false,
      targetRoundNo: latestRoundNo,
      actionText: deriveQuestionAction(qTask),
    };
  }

  // 2. Failures or interruptions on current round
  const failedTasks = roundTasks.filter(t => t.state === 'FAILED' || t.state === 'INTERRUPTED');
  if (failedTasks.length > 0) {
    const hasInterrupted = failedTasks.some(t => t.state === 'INTERRUPTED');
    const firstFailed = failedTasks[0];
    return {
      ...baseCard,
      column: 'attention',
      attentionCategory: 'failed',
      priorityScore: 400,
      taskId: firstFailed.taskId || baseCard.taskId,
      state: firstFailed.state,
      retryCount: firstFailed.retryCount ?? baseCard.retryCount,
      maxRetries: firstFailed.maxRetries ?? baseCard.maxRetries,
      version: firstFailed.version ?? baseCard.version,
      badgeText: hasInterrupted ? '中断待核查' : '执行失败',
      badgeTone: 'danger',
      isFailure: true,
      attentionReason: hasInterrupted ? '任务已中断待核查' : '任务执行失败',
      primaryActionLabel: '查看失败任务',
      openHandoff: false,
      targetRoundNo: latestRoundNo,
      actionText: deriveFailureAction(firstFailed, firstFailed.state === 'INTERRUPTED'),
    };
  }

  // 3. Running tests or active/paused/quota-waiting/slot-waiting subtasks
  const hasActiveTests = activeTests.length > 0;
  const pausedTasks = roundTasks.filter(t => resolveTaskPauseState(t) === 'paused');
  const pauseRequestedTasks = roundTasks.filter(t => resolveTaskPauseState(t) === 'pause_requested');
  const resumeWaitingTasks = roundTasks.filter(t => resolveTaskPauseState(t) === 'resume_waiting_slot');
  const answeredSlotTasks = roundTasks.filter(t => isTaskAnsweredWaitingSlot(t));
  const quotaEntries = roundTasks
    .map(t => ({ task: t, qw: resolveTaskQuotaWait(t) }))
    .filter(item => Boolean(item.qw));
  const quotaWaitingEntries = quotaEntries.filter(item => item.qw.status === 'waiting' || item.qw.status === 'waiting_slot');
  const quotaResumingEntries = quotaEntries.filter(item => item.qw.status === 'resuming');
  const activeRunningTasks = roundTasks.filter(t => {
    if (!['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state)) return false;
    if (resolveTaskQuotaWait(t)) return false;
    const ps = resolveTaskPauseState(t);
    return ps !== 'paused' && ps !== 'resume_waiting_slot';
  });
  const hasRunningTask = activeRunningTasks.length > 0;
  const hasQuotaTask = quotaEntries.length > 0;
  const hasPendingTask = roundTasks.some(t => ['CREATED', 'READY', 'BLOCKED'].includes(t.state));
  const hasDoneTask = roundTasks.some(t => t.state === 'SUCCEEDED');

  // If no actively running tasks/tests/quota-wait tasks, but there is a genuinely PAUSED task -> attention (paused)
  if (!hasActiveTests && !hasRunningTask && !hasQuotaTask && pausedTasks.length > 0) {
    const pTask = pausedTasks[0];
    return {
      ...baseCard,
      column: 'attention',
      attentionCategory: 'paused',
      isPaused: true,
      pauseState: 'paused',
      isTickingRunning: false,
      priorityScore: 360,
      taskId: pTask.taskId || baseCard.taskId,
      targetSubtaskId: pTask.taskId || null,
      actorText: formatActorText(pTask),
      badgeText: roundCount > 1 ? `第 ${latestRoundNo} 轮 · 已暂停` : '已暂停',
      badgeTone: 'warn',
      attentionReason: oneLine(pTask.waitingReason || '已在轮次边界暂停，等待继续或补充要求', 80),
      primaryActionLabel: '去继续',
      openHandoff: false,
      targetRoundNo: latestRoundNo,
      actionText: oneLine(pTask.waitingReason || '已在轮次边界暂停，可进入子会话继续或补充要求', 100),
    };
  }

  if (hasActiveTests || hasRunningTask || hasQuotaTask || answeredSlotTasks.length > 0 || resumeWaitingTasks.length > 0 || (hasPendingTask && hasDoneTask)) {
    const isPauseReqOnly = !hasActiveTests && hasRunningTask && activeRunningTasks.every(t => resolveTaskPauseState(t) === 'pause_requested');
    const isQuotaOnly = !hasActiveTests && !hasRunningTask && hasQuotaTask;
    const primaryQuotaEntry = quotaResumingEntries[0] || quotaWaitingEntries[0] || null;
    const primaryQuotaCopy = primaryQuotaEntry ? deriveQuotaWaitCopy(primaryQuotaEntry.qw) : null;
    const isAnsweredSlotOnly = !hasActiveTests && !hasRunningTask && !hasQuotaTask && answeredSlotTasks.length > 0;
    const isResumeSlotOnly = !hasActiveTests && !hasRunningTask && !hasQuotaTask && !isAnsweredSlotOnly && resumeWaitingTasks.length > 0;
    const hasRepairActive = activeRunningTasks.some(t => t.kind === 'repair');
    const hasReviewActive = activeRunningTasks.some(t => t.kind === 'review');

    let badgeText = '';
    let badgeTone = 'info';
    if (isPauseReqOnly) {
      badgeText = roundCount > 1 ? `第 ${latestRoundNo} 轮 · 已请求暂停` : '已请求暂停';
      badgeTone = 'warn';
    } else if (isQuotaOnly && primaryQuotaCopy) {
      badgeText = roundCount > 1 ? `第 ${latestRoundNo} 轮 · ${primaryQuotaCopy.badgeText}` : primaryQuotaCopy.badgeText;
      badgeTone = 'info';
    } else if (isAnsweredSlotOnly) {
      badgeText = roundCount > 1 ? `第 ${latestRoundNo} 轮 · 已答复等空位` : '已答复 · 等空位';
    } else if (isResumeSlotOnly) {
      badgeText = roundCount > 1 ? `第 ${latestRoundNo} 轮 · 等待空位继续` : '等待空位继续';
    } else if (hasActiveTests && !hasRunningTask) {
      badgeText = roundCount > 1 ? `第 ${latestRoundNo} 轮 · 运行测试中` : '运行测试中';
    } else if (hasRepairActive) {
      badgeText = roundCount > 1 ? `第 ${latestRoundNo} 轮 · 返工修复` : '返工修复';
    } else if (hasReviewActive) {
      badgeText = roundCount > 1 ? `第 ${latestRoundNo} 轮 · Agent 审查` : 'Agent 审查';
    } else {
      badgeText = roundCount > 1 ? `第 ${latestRoundNo} 轮` : '';
    }

    let actionText = isQuotaOnly && primaryQuotaCopy
      ? primaryQuotaCopy.actionText
      : deriveWaitingSummary(waitingItems, roundTasks);
    if (!isQuotaOnly && quotaWaitingEntries.length > 0 && (hasRunningTask || hasActiveTests)) {
      const hasSlot = quotaWaitingEntries.some(e => e.qw.status === 'waiting_slot');
      const note = hasSlot
        ? `${quotaWaitingEntries.length} 项等待并发空位`
        : `${quotaWaitingEntries.length} 项等待 Codex 额度`;
      actionText = actionText ? `${actionText} · ${note}` : note;
    }
    if (pausedTasks.length > 0 && (hasRunningTask || hasQuotaTask)) {
      actionText = actionText ? `${actionText} · ${pausedTasks.length} 项已暂停` : `${pausedTasks.length} 项子任务已暂停`;
    }

    return {
      ...baseCard,
      column: 'running',
      priorityScore: isQuotaOnly ? (primaryQuotaEntry?.qw.status === 'resuming' ? 295 : 275) : 300,
      badgeText,
      badgeTone,
      pauseState: isPauseReqOnly ? 'pause_requested' : (isResumeSlotOnly ? 'resume_waiting_slot' : 'none'),
      quotaWait: isQuotaOnly && primaryQuotaEntry
        ? { provider: primaryQuotaEntry.qw.provider, resetAt: primaryQuotaEntry.qw.resetAt, status: primaryQuotaEntry.qw.status }
        : null,
      quotaWaitingCount: quotaWaitingEntries.length,
      isAnsweredWaitingSlot: isAnsweredSlotOnly,
      isTickingRunning: Boolean(hasActiveTests || hasRunningTask),
      isAgentReview: hasReviewActive,
      isRework: hasRepairActive,
      actionText,
    };
  }

  // 4. All tasks on current round are still queued (todo)
  if (hasPendingTask && !hasDoneTask) {
    return {
      ...baseCard,
      column: 'todo',
      priorityScore: 200,
      badgeText: roundCount > 1 ? `第 ${latestRoundNo} 轮 · 待执行` : '待执行',
      badgeTone: 'neutral',
      actionText: waitingItems[0]?.label || '等待调度执行',
    };
  }

  // 5. Current round delivered and waiting human acceptance (separate from Git merge approval)
  if (currentDelivery?.acceptanceStatus === 'pending') {
    const badgeText = roundCount > 1 ? `第 ${latestRoundNo} 轮 · 待人工验收` : '待人工验收';
    const mergeNote = currentDelivery.mergeApproval?.decision === 'approved'
      ? `（Git 合并已批准 → ${currentDelivery.mergeApproval.targetBranch || 'main'}）`
      : '';
    return {
      ...baseCard,
      column: 'attention',
      attentionCategory: 'acceptance',
      priorityScore: 300,
      badgeText,
      badgeTone: 'warn',
      isHumanAcceptance: true,
      attentionReason: '交付已就绪，待人工验收',
      primaryActionLabel: '去验收确认',
      openHandoff: false,
      targetRoundNo: latestRoundNo,
      actionText: `交付已就绪，请人工验收${mergeNote}`,
    };
  }

  // 6. Human acceptance passed
  if (currentDelivery?.acceptanceStatus === 'accepted') {
    return {
      ...baseCard,
      column: 'done',
      badgeText: roundCount > 1 ? `已验收通过 · 共 ${roundCount} 轮` : '已验收通过',
      badgeTone: 'success',
      actionText: currentDelivery.acceptanceFeedback
        ? `已验收：${oneLine(currentDelivery.acceptanceFeedback, 70)}`
        : '已完成人工验收，交付通过',
    };
  }

  // 7. Changes requested (without follow-up run started yet) or cancelled/completed fallback
  if (currentDelivery?.acceptanceStatus === 'changes_requested') {
    return {
      ...baseCard,
      column: 'attention',
      attentionCategory: 'acceptance',
      priorityScore: 260,
      badgeText: `第 ${latestRoundNo} 轮 · 返工待修改`,
      badgeTone: 'warn',
      isHumanAcceptance: true,
      isRework: true,
      attentionReason: '验收需要修改',
      primaryActionLabel: '查看修改反馈',
      openHandoff: currentDelivery?.workflowMode === 'duo' || currentDelivery?.workflowMode === 'agy_codex_accept',
      targetRoundNo: latestRoundNo,
      actionText: currentDelivery.acceptanceFeedback
        ? `验收反馈：${oneLine(currentDelivery.acceptanceFeedback, 70)}`
        : '等待启动下一轮修改',
    };
  }

  if (latestRound?.status === 'CANCELLED' || (roundTasks.length > 0 && roundTasks.every(t => t.state === 'CANCELLED'))) {
    return {
      ...baseCard,
      column: 'done',
      isCancelled: true,
      badgeText: '已取消',
      badgeTone: 'neutral',
      actionText: '任务已取消',
    };
  }

  return {
    ...baseCard,
    column: 'done',
    badgeText: '已完成',
    badgeTone: 'success',
    actionText: primaryTask?.result ? oneLine(primaryTask.result, 80) : '任务执行完成',
  };
}

/**
 * Classifies one task record into one of the 4 board columns and produces
 * explicit badges distinguishing Agent Review vs Human Approval vs Failure/Interruption.
 */
export function classifyTaskCard(task, planKeyMap = null) {
  const state = task?.state || 'CREATED';
  const kind = task?.kind || 'execute';
  const isReview = kind === 'review';
  const isMerge = kind === 'merge';
  const hasPendingApproval = Boolean(task?.pendingApproval) || state === 'WAITING_APPROVAL';
  const activeTests = Array.isArray(task?.activeTests) ? task.activeTests : [];
  const waitingItems = activeTests.map(t => ({
    kind: 'test',
    id: t.id,
    command: t.command || '项目测试',
    label: `运行测试：${t.command || '项目测试'}`,
    runId: task.runId,
  }));
  const objectiveText = oneLine(task?.objective || task?.task || task?.planKey || '未命名任务', 180);
  const conversationTitle = cleanConversationTitle(task?.conversationTitle, task?.conversationManualTitle);
  const actorText = formatActorText(task);
  const kindLabel = KIND_LABELS[kind] || kind;
  const kindCategory = (kind === 'review' || kind === 'verify')
    ? 'review'
    : (kind === 'repair' ? 'repair' : (kind === 'merge' ? 'merge' : 'execute'));
  const isLatestRun = task?.isLatestRun !== false;
  const runGoal = oneLine(task?.runGoal || '', 80);
  const projectRoot = task?.projectRoot || null;
  const projectName = deriveProjectName(projectRoot, task?.projectName);
  const dependsOn = Array.isArray(task?.dependsOn) ? task.dependsOn.filter(Boolean) : [];
  const blockingDeps = [];
  if (state === 'BLOCKED' && dependsOn.length > 0) {
    for (const depKey of dependsOn) {
      const depTask = planKeyMap ? planKeyMap.get(depKey) : null;
      if (!depTask || !['SUCCEEDED', 'CANCELLED'].includes(depTask.state)) {
        blockingDeps.push({ planKey: depKey, state: depTask?.state || 'PENDING' });
      }
    }
  }

  const createdAtMs = parseSqliteUtc(task?.created || task?.runCreated);
  const updatedAtMs = latestMs(task?.updated, task?.endedAt, task?.startedAt, task?.created, task?.runCreated);
  const startedAtMs = parseSqliteUtc(task?.startedAt) ?? (['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(state) ? updatedAtMs : null);
  const endedAtMs = parseSqliteUtc(task?.endedAt);
  const waitingSinceMs = latestMs(task?.pendingApproval?.created, task?.updated, task?.created, task?.runCreated);

  const pendingAp = task?.pendingApproval || null;
  const baseCard = {
    cardKey: task.taskId,
    isWorkCard: false,
    workId: task.workId || task.runId,
    taskId: task.taskId,
    runId: task.runId,
    planKey: task.planKey || '',
    runGoal,
    isLatestRun,
    conversationId: task.conversationId,
    conversationTitle,
    projectRoot,
    projectName,
    branch: task?.branch || null,
    usage: null,
    objectiveText,
    acceptance: task?.acceptance || '',
    actorText,
    agentKey: task?.agentId || task?.agent || 'Orca',
    agentLabel: task?.agent || task?.agentId || 'Orca',
    kindLabel,
    kindCategory,
    state,
    roundCount: 1,
    latestRoundNo: Number(task?.deliveryRound || 1),
    rounds: [],
    roundTasks: [],
    waitingItems,
    activeTests,
    latestDelivery: null,
    latestDeliveryId: null,
    acceptanceStatus: task?.acceptanceState || null,
    subtaskProgress: null,
    evidenceSignals: null,
    createdAtMs,
    updatedAtMs,
    startedAtMs,
    endedAtMs,
    waitingSinceMs,
    retryCount: task?.retryCount ?? 0,
    maxRetries: task?.maxRetries ?? 2,
    version: task?.version ?? 1,
    dependsOn,
    blockingDeps,
    isHumanApproval: false,
    isHumanAcceptance: false,
    isPendingQuestion: false,
    isAnsweredWaitingSlot: false,
    isPaused: false,
    pauseState: 'none',
    quotaWait: null,
    quotaWaitingCount: 0,
    isCancelled: false,
    isTickingRunning: false,
    attentionCategory: null,
    targetSubtaskId: task.taskId || null,
    isAgentReview: isReview,
    isRework: kind === 'repair',
    isFailure: false,
    pendingApproval: pendingAp,
    pendingApprovalId: pendingAp?.id || null,
    priorityScore: 100,
  };

  if (hasPendingApproval) {
    return {
      ...baseCard,
      column: 'attention',
      attentionCategory: 'approval',
      priorityScore: 500,
      badgeText: '人工审批',
      badgeTone: 'warn',
      isHumanApproval: true,
      isAgentReview: false,
      isFailure: false,
      pendingApprovalId: pendingAp?.id || null,
      primaryActionLabel: (pendingAp?.kind === 'git_merge' || isMerge) ? '审批合并' : '去审批',
      actionText: deriveApprovalAction(task),
    };
  }

  if (state === 'WAITING_USER_INPUT') {
    if (isTaskAnsweredWaitingSlot(task)) {
      return {
        ...baseCard,
        column: 'running',
        priorityScore: 290,
        badgeText: '已答复 · 等空位',
        badgeTone: 'info',
        isAnsweredWaitingSlot: true,
        isTickingRunning: false,
        actionText: oneLine(task?.waitingReason || '已收到答复，等待并发空位后继续', 100),
      };
    }
    return {
      ...baseCard,
      column: 'attention',
      attentionCategory: 'question',
      priorityScore: 460,
      badgeText: '待答复',
      badgeTone: 'warn',
      isPendingQuestion: true,
      targetSubtaskId: task.taskId,
      primaryActionLabel: '前往答复',
      actionText: deriveQuestionAction(task),
    };
  }

  if (state === 'FAILED' || state === 'INTERRUPTED') {
    const isInterrupted = state === 'INTERRUPTED';
    return {
      ...baseCard,
      column: 'attention',
      attentionCategory: 'failed',
      priorityScore: 400,
      badgeText: isInterrupted ? '中断待核查' : '执行失败',
      badgeTone: 'danger',
      isHumanApproval: false,
      isAgentReview: isReview,
      isFailure: true,
      pendingApprovalId: null,
      primaryActionLabel: '查看失败任务',
      actionText: deriveFailureAction(task, isInterrupted),
    };
  }

  if (state === 'RUNNING' || state === 'WAITING_AGENT' || state === 'CANCEL_REQUESTED') {
    const quotaWait = resolveTaskQuotaWait(task);
    if (quotaWait) {
      const qCopy = deriveQuotaWaitCopy(quotaWait);
      return {
        ...baseCard,
        column: 'running',
        pauseState: 'none',
        quotaWait: { provider: quotaWait.provider, resetAt: quotaWait.resetAt, status: quotaWait.status },
        quotaWaitingCount: quotaWait.status === 'resuming' ? 0 : 1,
        isTickingRunning: false,
        priorityScore: quotaWait.status === 'resuming' ? 295 : 275,
        badgeText: qCopy.badgeText,
        badgeTone: qCopy.badgeTone,
        isHumanApproval: false,
        isAgentReview: isReview,
        isFailure: false,
        pendingApprovalId: null,
        actionText: qCopy.actionText,
      };
    }
    const pauseState = resolveTaskPauseState(task);
    if (pauseState === 'paused') {
      return {
        ...baseCard,
        column: 'attention',
        attentionCategory: 'paused',
        isPaused: true,
        pauseState: 'paused',
        isTickingRunning: false,
        targetSubtaskId: task.taskId,
        priorityScore: 360,
        badgeText: '已暂停',
        badgeTone: 'warn',
        primaryActionLabel: '去继续',
        actionText: oneLine(task?.waitingReason || '已在轮次边界暂停，可进入子会话继续或补充要求', 100),
      };
    }
    if (pauseState === 'resume_waiting_slot') {
      return {
        ...baseCard,
        column: 'running',
        pauseState: 'resume_waiting_slot',
        isTickingRunning: false,
        priorityScore: 280,
        badgeText: '等待空位继续',
        badgeTone: 'info',
        actionText: '已请求继续，等待并发空位后沿原会话恢复',
      };
    }
    let badgeText = '';
    let badgeTone = 'info';
    let actionText = deriveRunningAction(task);
    if (pauseState === 'pause_requested') {
      badgeText = '已请求暂停';
      badgeTone = 'warn';
      actionText = '已请求暂停，当前轮次结束后生效';
    } else if (state === 'CANCEL_REQUESTED') {
      badgeText = '确认停止中';
      badgeTone = 'warn';
    } else if (isReview) {
      badgeText = 'Agent 审查';
      badgeTone = 'info';
    } else if (kind === 'repair') {
      badgeText = '返工修复';
      badgeTone = 'info';
    } else if (state === 'WAITING_AGENT') {
      badgeText = '等待 Agent';
    }
    return {
      ...baseCard,
      column: 'running',
      pauseState,
      isTickingRunning: true,
      priorityScore: state === 'CANCEL_REQUESTED' ? 350 : (pauseState === 'pause_requested' ? 320 : 300),
      badgeText,
      badgeTone,
      isHumanApproval: false,
      isAgentReview: isReview,
      isFailure: false,
      pendingApprovalId: null,
      actionText,
    };
  }

  if (activeTests.length > 0 && state !== 'CANCELLED') {
    return {
      ...baseCard,
      column: 'running',
      isTickingRunning: true,
      priorityScore: 310,
      badgeText: '运行测试中',
      badgeTone: 'info',
      isHumanApproval: false,
      isAgentReview: isReview,
      isFailure: false,
      pendingApprovalId: null,
      actionText: `正在运行测试：${oneLine(activeTests[0].command || '项目测试', 50)}`,
    };
  }

  if (state === 'CREATED' || state === 'BLOCKED' || state === 'READY') {
    const stateText = state === 'BLOCKED' ? '等待依赖' : state === 'CREATED' ? '已创建' : '待执行';
    const badgeText = isReview ? `Agent 审查 · ${stateText}` : stateText;
    let actionText;
    if (state === 'BLOCKED') {
      actionText = blockingDeps.length > 0
        ? `等待前置任务：${blockingDeps.slice(0, 3).map(d => `#${d.planKey}`).join('、')}`
        : '等待前置依赖任务完成';
    } else {
      actionText = isReview ? '等待 Agent 开始独立审查' : '等待调度执行';
    }
    return {
      ...baseCard,
      column: 'todo',
      priorityScore: state === 'READY' ? 300 : (state === 'CREATED' ? 200 : 100),
      badgeText,
      badgeTone: 'neutral',
      isHumanApproval: false,
      isAgentReview: isReview,
      isFailure: false,
      pendingApprovalId: null,
      actionText,
    };
  }

  // SUCCEEDED / CANCELLED -> done
  const isCancelled = state === 'CANCELLED';
  let badgeText = isCancelled ? '已取消' : '已完成';
  let badgeTone = isCancelled ? 'neutral' : 'success';
  let actionText = isCancelled ? '任务已取消' : '任务执行完成';

  if (!isCancelled && isReview) {
    if (task?.acceptanceState === 'failed') {
      badgeText = 'Agent 审查未通过';
      badgeTone = 'danger';
      actionText = oneLine(task?.result || 'Agent 审查未通过', 90);
    } else {
      badgeText = 'Agent 审查通过';
      badgeTone = 'success';
      actionText = oneLine(task?.result || 'Agent 独立审查已通过', 90);
    }
  } else if (!isCancelled && isMerge) {
    badgeText = '已合并';
    actionText = oneLine(task?.result || '已完成本地分支合并', 90);
  } else if (!isCancelled && task?.result) {
    actionText = oneLine(task.result, 90);
  }

  return {
    ...baseCard,
    column: 'done',
    isCancelled,
    badgeText,
    badgeTone,
    isHumanApproval: false,
    isAgentReview: isReview,
    isFailure: false,
    pendingApprovalId: null,
    actionText,
  };
}

function emptyColumnMap() {
  return { todo: [], running: [], attention: [], done: [] };
}

function isSameLocalDay(tsMs, nowMs) {
  if (!Number.isFinite(tsMs)) return false;
  const d1 = new Date(tsMs);
  const d2 = new Date(nowMs);
  return d1.getFullYear() === d2.getFullYear() && d1.getMonth() === d2.getMonth() && d1.getDate() === d2.getDate();
}

function sortColumnCards(cards, colId) {
  return [...cards].sort((a, b) => {
    if (colId === 'done') {
      const ta = a.endedAtMs ?? a.updatedAtMs ?? a.createdAtMs ?? 0;
      const tb = b.endedAtMs ?? b.updatedAtMs ?? b.createdAtMs ?? 0;
      return tb - ta;
    }
    if ((b.priorityScore || 0) !== (a.priorityScore || 0)) {
      return (b.priorityScore || 0) - (a.priorityScore || 0);
    }
    if (colId === 'attention') {
      const wa = a.waitingSinceMs ?? a.updatedAtMs ?? 0;
      const wb = b.waitingSinceMs ?? b.updatedAtMs ?? 0;
      return wb - wa;
    }
    if (colId === 'running') {
      const ra = a.startedAtMs ?? a.updatedAtMs ?? 0;
      const rb = b.startedAtMs ?? b.updatedAtMs ?? 0;
      return rb - ra;
    }
    const ta = a.createdAtMs ?? a.updatedAtMs ?? 0;
    const tb = b.createdAtMs ?? b.updatedAtMs ?? 0;
    return tb - ta;
  });
}

function matchesSearchQuery(card, query, fuzzyMatch) {
  if (!query) return true;
  if (typeof fuzzyMatch === 'function') {
    return fuzzyMatch(card, query);
  }
  const haystack = [
    card.objectiveText,
    card.conversationTitle,
    card.projectName,
    card.actorText,
    card.badgeText,
    card.actionText,
    card.branch,
    card.planKey,
  ].filter(Boolean).join('\n').toLowerCase();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  return tokens.every(tok => haystack.includes(tok));
}

/**
 * Builds deduplicated column, flat, & swimlane view model from host task snapshot.
 */
export function buildBoardViewModel(
  snapshot,
  {
    scope = 'project',
    activeConversationId = null,
    swimlane = false,
    query = '',
    agentFilter = 'all',
    kindFilter = 'all',
    hideDone = false,
    columnFilter = 'all',
    attentionFilter = 'all',
    fuzzyMatch = null,
    nowMs = Date.now(),
  } = {},
) {
  const rawTasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const rawWorks = Array.isArray(snapshot?.works) ? snapshot.works : [];
  const rawConvs = Array.isArray(snapshot?.conversations) ? snapshot.conversations : [];
  const convOrder = new Map(rawConvs.map((c, idx) => [c.id, idx]));

  // Build per-run planKey map so BLOCKED tasks can resolve exact unfinished prerequisite keys.
  const planKeyByRun = new Map();
  for (const t of rawTasks) {
    if (!t?.runId || !t?.planKey) continue;
    let map = planKeyByRun.get(t.runId);
    if (!map) {
      map = new Map();
      planKeyByRun.set(t.runId, map);
    }
    map.set(t.planKey, t);
  }

  const scopedCards = [];
  const consolidatedWorkIds = new Set();
  const seenWorkIds = new Set();

  for (const work of rawWorks) {
    if (!work?.workId || seenWorkIds.has(work.workId)) continue;
    seenWorkIds.add(work.workId);
    if (scope === 'conversation' && (!activeConversationId || work.conversationId !== activeConversationId)) {
      continue;
    }
    if ((work.roundCount || 1) > 1 || work.hasDelivery || (work.rounds?.length || 0) > 1 || work.workflowSession?.mode === 'duo' || work.workflowSession?.mode === 'agy_codex_accept') {
      consolidatedWorkIds.add(work.workId);
      scopedCards.push(classifyWorkCard(work));
    }
  }

  const seenTaskIds = new Set();
  for (const task of rawTasks) {
    if (!task?.taskId || seenTaskIds.has(task.taskId)) continue;
    seenTaskIds.add(task.taskId);
    if (scope === 'conversation' && (!activeConversationId || task.conversationId !== activeConversationId)) {
      continue;
    }
    if (task.workId && consolidatedWorkIds.has(task.workId)) {
      continue;
    }
    scopedCards.push(classifyTaskCard(task, task.runId ? planKeyByRun.get(task.runId) : null));
  }

  const summary = {
    total: scopedCards.length,
    todo: 0,
    running: 0,
    tickingRunning: 0,
    attention: 0,
    done: 0,
    cancelled: 0,
    todayDone: 0,
    attentionBreakdown: {
      question: 0,
      approval: 0,
      failed: 0,
      paused: 0,
      acceptance: 0,
    },
  };
  const agentMap = new Map();
  for (const card of scopedCards) {
    summary[card.column] += 1;
    if (card.column === 'running' && card.isTickingRunning !== false) {
      summary.tickingRunning += 1;
    }
    if (card.isCancelled) {
      summary.cancelled += 1;
    }
    if (card.column === 'attention' && card.attentionCategory && Object.hasOwn(summary.attentionBreakdown, card.attentionCategory)) {
      summary.attentionBreakdown[card.attentionCategory] += 1;
    }
    if (card.column === 'done' && !card.isCancelled && isSameLocalDay(card.endedAtMs ?? card.updatedAtMs ?? card.createdAtMs, nowMs)) {
      summary.todayDone += 1;
    }
    if (card.agentKey && !agentMap.has(card.agentKey)) {
      agentMap.set(card.agentKey, card.agentLabel || card.agentKey);
    }
  }

  const cleanQuery = String(query || '').trim();
  const columns = emptyColumnMap();
  const laneMap = new Map();
  const flatCards = [];
  let filteredCount = 0;

  const filteredCards = scopedCards.filter(card => {
    if (attentionFilter && attentionFilter !== 'all') {
      if (card.column !== 'attention' || card.attentionCategory !== attentionFilter) return false;
    }
    if (hideDone && card.column === 'done' && columnFilter !== 'done') return false;
    if (columnFilter && columnFilter !== 'all' && card.column !== columnFilter) return false;
    if (agentFilter && agentFilter !== 'all' && card.agentKey !== agentFilter) return false;
    if (kindFilter && kindFilter !== 'all' && card.kindCategory !== kindFilter) return false;
    if (!matchesSearchQuery(card, cleanQuery, fuzzyMatch)) return false;
    return true;
  });

  for (const card of filteredCards) {
    columns[card.column].push(card);
    filteredCount += 1;
    if (swimlane) {
      const convId = card.conversationId || 'unknown';
      let lane = laneMap.get(convId);
      if (!lane) {
        lane = {
          conversationId: convId,
          conversationTitle: card.conversationTitle,
          projectName: card.projectName || '',
          totalCount: 0,
          columns: emptyColumnMap(),
        };
        laneMap.set(convId, lane);
      }
      lane.columns[card.column].push(card);
      lane.totalCount += 1;
    }
  }

  for (const colDef of BOARD_COLUMNS) {
    columns[colDef.id] = sortColumnCards(columns[colDef.id], colDef.id);
  }
  for (const colId of ['attention', 'running', 'todo', 'done']) {
    flatCards.push(...columns[colId]);
  }

  const swimlanes = swimlane
    ? [...laneMap.values()]
        .map(lane => {
          for (const colDef of BOARD_COLUMNS) {
            lane.columns[colDef.id] = sortColumnCards(lane.columns[colDef.id], colDef.id);
          }
          return lane;
        })
        .sort((a, b) => {
          const ia = convOrder.has(a.conversationId) ? convOrder.get(a.conversationId) : 9999;
          const ib = convOrder.has(b.conversationId) ? convOrder.get(b.conversationId) : 9999;
          return ia - ib;
        })
    : [];

  return {
    totalCount: scopedCards.length,
    filteredCount,
    summary,
    filterOptions: {
      agents: [...agentMap.entries()].map(([id, label]) => ({ id, label })),
      kinds: KIND_FILTER_OPTIONS,
    },
    columns,
    swimlanes,
    flatCards,
    scopedCards,
  };
}
