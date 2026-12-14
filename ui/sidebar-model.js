(function attachSidebarModel(root) {
  const SIDEBAR_GROUPS = Object.freeze([
    { id: 'attention', label: '需要处理' },
    { id: 'active', label: '进行中' },
    { id: 'recent', label: '最近对话' },
  ]);

  const RUNNING_TASK_STATES = new Set(['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED']);
  const QUOTA_WAIT_STATUSES = new Set(['waiting', 'waiting_slot', 'resuming']);

  function sanitizeQuotaWait(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const provider = String(raw.provider || '').trim().toLowerCase();
    const status = String(raw.status || '').trim();
    if (provider !== 'codex' || !QUOTA_WAIT_STATUSES.has(status)) return null;
    let resetAt = null;
    if (typeof raw.resetAt === 'string' && raw.resetAt.trim()) {
      const parsed = Date.parse(raw.resetAt);
      if (Number.isFinite(parsed)) resetAt = new Date(parsed).toISOString();
    } else if (typeof raw.resetAt === 'number' && Number.isFinite(raw.resetAt) && raw.resetAt > 0) {
      resetAt = new Date(raw.resetAt).toISOString();
    }
    const out = { provider: 'codex', resetAt, status };
    if (typeof raw.waitId === 'string' && raw.waitId.trim()) out.waitId = raw.waitId.trim();
    if (Number.isFinite(Number(raw.seq)) && Number(raw.seq) > 0) out.seq = Number(raw.seq);
    if (typeof raw.turnId === 'string' && raw.turnId.trim()) out.turnId = raw.turnId.trim();
    if (typeof raw.runId === 'string' && raw.runId.trim()) out.runId = raw.runId.trim();
    if (raw.scopeKind === 'turn' || raw.scopeKind === 'workflow') out.scopeKind = raw.scopeKind;
    if (typeof raw.affectsRunTasks === 'boolean') out.affectsRunTasks = raw.affectsRunTasks;
    return out;
  }

  function resolveTaskQuotaWait(task) {
    if (!task || task.state !== 'RUNNING') return null;
    return sanitizeQuotaWait(task.quotaWait);
  }

  function formatQuotaResetLocalDateTime(resetAt, nowMs = Date.now()) {
    if (!resetAt) return '';
    const targetMs = typeof resetAt === 'number' ? resetAt : Date.parse(resetAt);
    if (!Number.isFinite(targetMs)) return '';
    const target = new Date(targetMs);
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
    const mo = target.getMonth() + 1;
    const dd = target.getDate();
    if (target.getFullYear() !== now.getFullYear()) {
      return `${target.getFullYear()}年${mo}月${dd}日 ${hh}:${mm}`;
    }
    return `${mo}月${dd}日 ${hh}:${mm}`;
  }

  function formatQuotaRemaining(resetAt, nowMs = Date.now()) {
    if (!resetAt) return '';
    const targetMs = typeof resetAt === 'number' ? resetAt : Date.parse(resetAt);
    if (!Number.isFinite(targetMs)) return '';
    const diffMs = targetMs - nowMs;
    if (diffMs <= 0) return '已到重置时间';
    if (diffMs < 60_000) {
      return `剩余 ${Math.max(1, Math.ceil(diffMs / 1000))} 秒`;
    }
    if (diffMs < 5 * 60_000) {
      const totalSec = Math.ceil(diffMs / 1000);
      const mins = Math.floor(totalSec / 60);
      const secs = totalSec % 60;
      return secs > 0
        ? `剩余 ${mins} 分 ${String(secs).padStart(2, '0')} 秒`
        : `剩余 ${mins} 分钟`;
    }
    const totalMin = Math.ceil(diffMs / 60_000);
    if (totalMin < 60) {
      return `剩余约 ${totalMin} 分钟`;
    }
    const hours = Math.floor(totalMin / 60);
    const remMin = totalMin % 60;
    if (hours < 24) {
      return remMin > 0 ? `剩余约 ${hours} 小时 ${remMin} 分` : `剩余约 ${hours} 小时`;
    }
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours > 0 ? `剩余约 ${days} 天 ${remHours} 小时` : `剩余约 ${days} 天`;
  }

  function buildQuotaWaitPresentation(rawQuotaWait, nowMs = Date.now()) {
    const qw = sanitizeQuotaWait(rawQuotaWait);
    if (!qw) return null;
    const localTime = formatQuotaResetLocalDateTime(qw.resetAt, nowMs);
    const remaining = formatQuotaRemaining(qw.resetAt, nowMs);
    const targetMs = qw.resetAt ? Date.parse(qw.resetAt) : NaN;
    const isDue = Number.isFinite(targetMs) && targetMs <= nowMs;

    if (qw.status === 'waiting_slot') {
      return {
        status: 'waiting_slot',
        title: '已到重置时间，等待并发空位',
        shortBadge: '等待空位',
        badgeTone: 'info',
        dotCls: 'queued',
        activeAnimation: false,
        localTime,
        remaining: '等待并发空位',
        detailText: localTime
          ? `重置时间 ${localTime} · 有空位后将在原会话尝试继续`
          : '已到重置时间 · 有空位后将在原会话尝试继续',
      };
    }

    if (qw.status === 'resuming') {
      return {
        status: 'resuming',
        title: '已到重置时间，正在原会话尝试继续…',
        shortBadge: '正在继续',
        badgeTone: 'info',
        dotCls: 'running pulse',
        activeAnimation: true,
        localTime,
        remaining: '正在尝试继续',
        detailText: localTime
          ? `重置时间 ${localTime} · 已发起原会话续跑，等待响应确认`
          : '已发起原会话续跑，等待响应确认',
      };
    }

    // status === 'waiting' (never prematurely claim recovered!)
    const detailText = localTime
      ? (isDue
        ? `已到预计重置时间（${localTime}），等待缓冲后尝试自动继续`
        : `预计 ${localTime}（${remaining}）后尝试自动继续`)
      : '等待 Codex 额度重置后尝试自动继续';

    return {
      status: 'waiting',
      title: '等待 Codex 额度恢复',
      shortBadge: '等待额度',
      badgeTone: 'warn',
      dotCls: 'waiting',
      activeAnimation: false,
      localTime,
      remaining: remaining || '等待重置',
      detailText,
    };
  }

  function resolveTaskPauseState(task) {
    if (!task || task.state !== 'RUNNING') return 'none';
    const raw = String(task.pauseState || '').trim();
    if (raw === 'resume_waiting_slot') return 'resume_waiting_slot';
    if (raw === 'paused') return 'paused';
    // Tasks parked for Codex quota wait set attemptState='PAUSED' to release concurrency slot;
    // do NOT misclassify them as manually paused when quotaWait is active.
    if (resolveTaskQuotaWait(task)) return 'none';
    if (task.attemptState === 'PAUSED') return 'paused';
    if (raw === 'pause_requested') return 'pause_requested';
    return 'none';
  }
  const PRIORITY_BUCKETS = Object.freeze({
    WAITING_APPROVAL: 0,
    WAITING_USER_INPUT: 0,
    FAILED: 1,
    INTERRUPTED: 1,
    RUNNING: 2,
    WAITING_AGENT: 2,
    CANCEL_REQUESTED: 2,
    READY: 3,
    BLOCKED: 3,
    CREATED: 3,
  });

  const ACTION_VERB_RE = /^(?:修复|验证|编写|实现|检查|重构|排查|分析|审查|更新|补充|优化|构建|测试|处理|设计|梳理|清理|合并)/;
  const TEST_TOOL_RE = /(?:run[_-]?tests?|workspace:run_tests|runWorkspaceTests|\b(?:tests?|testing|vitest|jest|pytest|mocha|ava|tap)\b|(?:cargo|go|npm|pnpm|yarn)\s+test|node\s+--test)/i;
  const TEST_OBJ_RE = /(?:跑|运行|执行|验证|补充).{0,8}测试|单元测试|回归测试|集成测试/;

  function stripLeadingDirective(rawText) {
    let text = String(rawText || '').trim().split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
    if (!text) return '';
    const slashMatch = text.match(/^\/(?:goal|plan)\s+(.+)$/i);
    if (slashMatch?.[1]?.trim()) text = slashMatch[1].trim();
    const mentionMatch = text.match(/^@[^\s@]+\s+(.+)$/);
    if (mentionMatch?.[1]?.trim()) text = mentionMatch[1].trim();
    return text;
  }

  function deriveThreadTitle(draft) {
    if (draft?.manualTitle && typeof draft.title === 'string' && draft.title.trim()) {
      return draft.title.trim();
    }
    const raw = (draft?.title || draft?.body || '').trim();
    if (!raw) return '新对话';
    const cleaned = stripLeadingDirective(raw);
    return cleaned || raw.split(/\r?\n/)[0].trim() || '新对话';
  }

  function deriveTaskActionLabel(task) {
    const raw = String(task?.objective || '').trim().split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
    if (raw) {
      const cleaned = raw.replace(/^@[^\s@]+\s+(?=\S)/, '').trim();
      if (cleaned) return cleaned;
    }
    if (task?.kind === 'merge') return '合并变更';
    if (task?.kind === 'review') return '独立审查变更';
    if (task?.kind === 'repair') return '修复验收问题';
    return task?.planKey || task?.id || '子任务';
  }

  function deriveTaskActionVerb(task) {
    if (task?.state === 'CANCEL_REQUESTED') return '正在停止任务';
    const toolName = String(task?.latestTool || '').trim();
    const objLabel = deriveTaskActionLabel(task);
    if (TEST_TOOL_RE.test(toolName) || TEST_OBJ_RE.test(objLabel)) {
      return '正在跑测试';
    }
    if (toolName) {
      return `正在执行 ${toolName.slice(0, 18)}`;
    }
    if (task?.kind === 'review') return '正在审查变更';
    if (task?.kind === 'merge') return '正在准备合并';

    const clause = objLabel.split(/[，,。；;：:\n]/)[0].trim();
    if (clause && clause.length <= 14) {
      if (ACTION_VERB_RE.test(clause)) return `正在${clause}`;
      if (!/[a-zA-Z]{4,}/.test(clause)) return `正在处理「${clause}」`;
    }

    if (task?.kind === 'repair') return '正在修复问题';
    if (task?.kind === 'plan') return '正在规划方案';
    return '正在执行任务';
  }

  function deriveAttentionSubtitle(pendingApprovals, waitingApprovalTasks) {
    if (pendingApprovals.length > 0) {
      const mergeAp = pendingApprovals.find(
        a => a.kind === 'git_merge' || a.kind === 'merge' || Boolean(a.payload?.targetBranch),
      );
      const extraSuffix = pendingApprovals.length > 1 ? ` · 另有 ${pendingApprovals.length - 1} 项待处理` : '';
      if (mergeAp) {
        const target = mergeAp.payload?.targetBranch || 'main';
        return `等你批准合并到 ${target}${extraSuffix}`;
      }
      const ap = pendingApprovals[0];
      const rawTitle = String(ap.title || ap.description || '关键操作')
        .replace(/^(?:等待审批|请求批准|请求确认|批准)\s*[:：]?\s*/, '')
        .trim();
      return `等你批准：${rawTitle || '关键操作'}${extraSuffix}`;
    }

    const reason = String(waitingApprovalTasks[0]?.waitingReason || '').trim();
    const branchMatch = reason.match(/合并到\s*([^\s，。]+)/);
    if (branchMatch?.[1]) return `等你批准合并到 ${branchMatch[1]}`;
    return '等待你的审批';
  }

  function isBlankUnsentDraft(draft) {
    if (!draft) return true;
    const hasMessages = Array.isArray(draft.messages) && draft.messages.length > 0;
    const hasPlan = Array.isArray(draft.plan) && draft.plan.length > 0;
    const hasQueue = Boolean(draft.queue?.items?.length);
    const hasSteers = Boolean(draft.steers?.length);
    const hasWorkflow = Boolean(draft.workflowSession);
    const hasBody = Boolean(String(draft.body || '').trim());
    const hasFollowUp = Boolean(String(draft.followUpText || '').trim());
    return !hasMessages && !hasPlan && !hasQueue && !hasSteers && !hasWorkflow && !hasBody && !hasFollowUp && !draft.runId && !draft.isReplying;
  }

  function withQueueSuffix(subtitle, queuedCount) {
    const base = String(subtitle || '').trim();
    if (!queuedCount || queuedCount <= 0) return base;
    if (!base) return `${queuedCount} 条排队`;
    if (base.includes('排队')) return base;
    return `${base} · ${queuedCount} 条排队`;
  }

  function isDuoWorkflow(wf) {
    return Boolean(wf && (wf.mode === 'duo' || wf.mode === 'agy_codex_accept'));
  }

  function resolveDuoRoleNames(wf) {
    const leadName = wf?.leadAgentName || wf?.leadAgentId || '主导者';
    const builderName = wf?.builderAgentName || wf?.builderAgentId || '施工方';
    return { leadName, builderName };
  }

  function deriveWorkflowThreadState(draft, wf, { title, plan, pendingApprovals, waitingApprovalTasks, failedTasks, runningTasks, queuedCount }) {
    const roundNo = Number(wf.currentRoundNo || 1);
    const { leadName, builderName } = resolveDuoRoleNames(wf);

    if (pendingApprovals.length > 0 || waitingApprovalTasks.length > 0) {
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix(deriveAttentionSubtitle(pendingApprovals, waitingApprovalTasks), queuedCount),
        dot: 'waiting',
        badge: '待审批',
        badgeTone: 'warn',
        hasTasks: plan.length > 0,
        runningCount: runningTasks.length,
        pendingApprovalCount: Math.max(pendingApprovals.length, waitingApprovalTasks.length),
      };
    }

    if (wf.phase === 'waiting_user_input') {
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix(`主导者 (${leadName}) 等待你回复`, queuedCount),
        dot: 'waiting',
        badge: '待回复',
        badgeTone: 'warn',
        hasTasks: plan.length > 0,
        runningCount: runningTasks.length,
        pendingApprovalCount: 0,
      };
    }

    if (wf.phase === 'waiting_user_confirmation') {
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix(`主导者 (${leadName}) 已通过 · 等你确认`, queuedCount),
        dot: 'waiting',
        badge: '待确认',
        badgeTone: 'warn',
        hasTasks: plan.length > 0,
        runningCount: runningTasks.length,
        pendingApprovalCount: 0,
      };
    }

    if (wf.phase === 'max_rounds_reached') {
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix(`已达最大轮次 (${wf.maxRounds || roundNo} 轮)`, queuedCount),
        dot: 'waiting',
        badge: '待处理',
        badgeTone: 'warn',
        hasTasks: plan.length > 0,
        runningCount: runningTasks.length,
        pendingApprovalCount: 0,
      };
    }

    if (wf.phase === 'blocked' || wf.phase === 'aborted') {
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix(wf.phase === 'aborted' ? '协作已中止 · 待处理' : '验收受阻 · 待处理', queuedCount),
        dot: 'failed',
        badge: '需处理',
        badgeTone: 'danger',
        hasTasks: plan.length > 0,
        runningCount: runningTasks.length,
        pendingApprovalCount: 0,
      };
    }

    if (wf.paused) {
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix('流程已暂停', queuedCount),
        dot: 'waiting',
        badge: '已暂停',
        badgeTone: 'warn',
        hasTasks: plan.length > 0,
        runningCount: runningTasks.length,
        pendingApprovalCount: 0,
      };
    }

    if (failedTasks.length > 0 && draft?.runStatus !== 'COMPLETED') {
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix('执行失败 · 待处理', queuedCount),
        dot: 'failed',
        badge: '需处理',
        badgeTone: 'danger',
        hasTasks: plan.length > 0,
        runningCount: runningTasks.length,
        pendingApprovalCount: 0,
      };
    }

    if (['starting', 'lead_planning', 'building', 'lead_reviewing', 'developing', 'handoff_ready', 'verifying', 'reworking'].includes(wf.phase)) {
      let stageSub;
      if (['lead_reviewing', 'verifying', 'handoff_ready'].includes(wf.phase)) {
        stageSub = `主导者 (${leadName}) 检查中`;
      } else if (wf.phase === 'lead_planning' || wf.phase === 'starting') {
        stageSub = `主导者 (${leadName}) 规划中`;
      } else {
        stageSub = `施工方 (${builderName}) 施工中`;
      }
      return {
        group: 'active',
        title,
        subtitle: withQueueSuffix(stageSub, queuedCount),
        dot: 'running pulse',
        badge: '',
        badgeTone: '',
        hasTasks: plan.length > 0,
        runningCount: Math.max(runningTasks.length, 1),
        pendingApprovalCount: 0,
      };
    }

    if (wf.phase === 'completed' || wf.phase === 'stopped' || draft?.delivery?.acceptanceStatus === 'accepted') {
      return {
        group: 'recent',
        title,
        subtitle: wf.phase === 'stopped'
          ? '双 Agent 协作已停止'
          : (roundNo > 1 ? `已完成验收 · 共 ${roundNo} 轮` : '已完成验收'),
        dot: '',
        badge: '',
        badgeTone: '',
        hasTasks: plan.length > 0,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    return null;
  }

  function isWriteOrRepairTask(task) {
    if (!task) return false;
    if (task.kind === 'review' || task.kind === 'merge') return false;
    return task.mode === 'workspace-write' || task.kind === 'repair';
  }

  function isPassedReadOnlyReviewTask(task, workflowMode) {
    if (!task || task.kind !== 'review' || task.state !== 'SUCCEEDED' || task.acceptanceState !== 'passed') {
      return false;
    }
    if (workflowMode === 'orchestration') return task.mode === 'read-only';
    return task.mode !== 'workspace-write';
  }

  function collectCoveredAncestorIds(startTask, tasks) {
    const byKey = new Map();
    const byId = new Map();
    for (const t of tasks) {
      if (!t) continue;
      if (t.planKey) byKey.set(t.planKey, t);
      if (t.taskId) byId.set(t.taskId, t);
    }
    const covered = new Set();
    const stack = [];
    const push = t => {
      if (!t) return;
      const key = t.taskId || t.planKey;
      if (!key || key === (startTask?.taskId || startTask?.planKey) || covered.has(key)) return;
      covered.add(key);
      if (t.taskId) covered.add(t.taskId);
      if (t.planKey) covered.add(`key:${t.planKey}`);
      stack.push(t);
    };
    for (const dep of startTask?.dependsOn || []) push(byKey.get(dep));
    if (startTask?.kind === 'review') {
      for (const tid of startTask?.reviewedTaskIds || []) push(byId.get(tid));
    }
    if (startTask?.parentId) push(byId.get(startTask.parentId));
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const dep of cur?.dependsOn || []) push(byKey.get(dep));
      if (cur?.kind === 'review') {
        for (const tid of cur?.reviewedTaskIds || []) push(byId.get(tid));
      }
      if (cur?.parentId) push(byId.get(cur.parentId));
    }
    return covered;
  }

  function isReviewSuperseded(reviewTask, tasks, workflowMode) {
    if (!reviewTask || reviewTask.kind !== 'review') return false;
    const revIndex = tasks.indexOf(reviewTask);
    const revKey = reviewTask.taskId || (reviewTask.planKey ? `key:${reviewTask.planKey}` : null);
    const revAncestors = collectCoveredAncestorIds(reviewTask, tasks);
    const revWriteTargets = tasks.filter(t => isWriteOrRepairTask(t) && (
      (t.taskId && revAncestors.has(t.taskId)) || (t.planKey && revAncestors.has(`key:${t.planKey}`))
    ));
    const derivedRepairs = tasks.filter(t => t?.kind === 'repair' && (
      (reviewTask.taskId && t.parentId === reviewTask.taskId)
      || (reviewTask.planKey && (t.dependsOn || []).includes(reviewTask.planKey))
    ));

    for (let i = 0; i < tasks.length; i += 1) {
      const cand = tasks[i];
      if (!cand || cand === reviewTask) continue;
      if (!isPassedReadOnlyReviewTask(cand, workflowMode)) continue;
      const candCovered = collectCoveredAncestorIds(cand, tasks);
      if (revKey && candCovered.has(revKey)) return true;
      if (i > revIndex && revWriteTargets.length > 0) {
        const coversTargets = revWriteTargets.every(w => (w.taskId && candCovered.has(w.taskId)) || (w.planKey && candCovered.has(`key:${w.planKey}`)));
        const coversRepairs = derivedRepairs.every(r => (r.taskId && candCovered.has(r.taskId)) || (r.planKey && candCovered.has(`key:${r.planKey}`)));
        if (coversTargets && coversRepairs) return true;
      }
    }
    return false;
  }

  function getOrchestrationCompletionBlocker(tasks, { workflowMode = null, runStatus = null } = {}) {
    if (!Array.isArray(tasks) || tasks.length === 0) return null;
    if (runStatus === 'COMPLETED' || runStatus === 'CANCELLED' || runStatus === 'CANCELLING') return null;

    // 1. Any unsuperseded unpassed review (an ordinary downstream report never clears a failed review).
    const reviews = tasks.filter(t => t?.kind === 'review');
    for (let i = reviews.length - 1; i >= 0; i -= 1) {
      const rev = reviews[i];
      if (!rev || rev.state !== 'SUCCEEDED') continue;
      if (isReviewSuperseded(rev, tasks, workflowMode)) continue;
      if (!isPassedReadOnlyReviewTask(rev, workflowMode)) {
        return {
          kind: rev.acceptanceState === 'failed' ? 'review_failed' : 'review_pending',
          task: rev,
        };
      }
    }

    // 2. For native /orchestration runs, every write/repair task must be covered by a passed read-only review.
    if (workflowMode === 'orchestration') {
      const writeTasks = tasks.filter(isWriteOrRepairTask);
      if (writeTasks.length > 0) {
        const passedReviews = tasks.filter(t => isPassedReadOnlyReviewTask(t, workflowMode));
        const covered = new Set();
        for (const rev of passedReviews) {
          for (const key of collectCoveredAncestorIds(rev, tasks)) covered.add(key);
        }
        const uncovered = writeTasks.filter(w => !(
          (w.taskId && covered.has(w.taskId)) || (w.planKey && covered.has(`key:${w.planKey}`))
        ));
        if (uncovered.length > 0) {
          return {
            kind: 'uncovered_write',
            tasks: uncovered,
            task: uncovered[0],
          };
        }
      }
    }
    return null;
  }

  function deriveThreadState(draft, { replyingIds = new Set() } = {}) {
    const plan = Array.isArray(draft?.plan) ? draft.plan : [];
    const approvals = Array.isArray(draft?.approvals) ? draft.approvals : [];
    const questions = Array.isArray(draft?.questions) ? draft.questions : [];
    const pendingApprovals = approvals.filter(a => a?.decision === 'pending');
    const pendingQuestions = questions.filter(q => q?.status === 'pending');
    const runningTasks = plan.filter(t => RUNNING_TASK_STATES.has(t?.state));
    const waitingApprovalTasks = plan.filter(t => t?.state === 'WAITING_APPROVAL');
    const waitingUserInputTasks = plan.filter(t => t?.state === 'WAITING_USER_INPUT');
    const failedTasks = plan.filter(t => t?.state === 'FAILED' || t?.state === 'INTERRUPTED');
    const queuedCount = Array.isArray(draft?.queue?.items) ? draft.queue.items.length : 0;
    const isReplying = Boolean(
      (draft?.id && replyingIds && typeof replyingIds.has === 'function' && replyingIds.has(draft.id)) ||
      draft?.isReplying,
    );
    const title = deriveThreadTitle(draft);

    const wf = draft?.workflowSession || null;
    if (isDuoWorkflow(wf)) {
      const wfState = deriveWorkflowThreadState(draft, wf, {
        title,
        plan,
        pendingApprovals,
        waitingApprovalTasks,
        failedTasks,
        runningTasks,
        queuedCount,
      });
      if (wfState) return wfState;
    }

    // Priority 1: Needs Attention ("需要处理") — even if agents are still running
    const pendingQuestionTasks = waitingUserInputTasks.filter(
      t => Boolean(t?.pendingQuestion) || pendingQuestions.some(q => q.taskId === t.taskId),
    );
    const queuedSlotTasks = waitingUserInputTasks.filter(t => !pendingQuestionTasks.includes(t));
    if (pendingQuestions.length > 0 || pendingQuestionTasks.length > 0) {
      const firstQ = pendingQuestions[0] || pendingQuestionTasks[0]?.pendingQuestion || null;
      const qCount = Math.max(pendingQuestions.length, pendingQuestionTasks.length);
      const qPreview = firstQ?.question
        ? String(firstQ.question).replace(/\s+/g, ' ').trim().slice(0, 36)
        : '';
      const qSub = qCount > 1
        ? `${qCount} 项协作任务等待你的答复`
        : (qPreview ? `任务提问：${qPreview}` : '协作任务等待你的答复');
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix(qSub, queuedCount),
        dot: 'waiting',
        badge: '待答复',
        badgeTone: 'warn',
        hasTasks: plan.length > 0,
        runningCount: runningTasks.length,
        pendingApprovalCount: qCount,
      };
    }

    if (queuedSlotTasks.length > 0 && runningTasks.length === 0 && pendingApprovals.length === 0 && waitingApprovalTasks.length === 0) {
      return {
        group: 'active',
        title,
        subtitle: withQueueSuffix('已答复，等待并发空位继续', queuedCount),
        dot: 'running pulse',
        badge: '等待空位',
        badgeTone: 'info',
        hasTasks: plan.length > 0,
        runningCount: queuedSlotTasks.length,
        pendingApprovalCount: 0,
      };
    }

    if (pendingApprovals.length > 0 || waitingApprovalTasks.length > 0) {
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix(deriveAttentionSubtitle(pendingApprovals, waitingApprovalTasks), queuedCount),
        dot: 'waiting',
        badge: '待审批',
        badgeTone: 'warn',
        hasTasks: plan.length > 0,
        runningCount: runningTasks.length,
        pendingApprovalCount: Math.max(pendingApprovals.length, waitingApprovalTasks.length),
      };
    }

    if (failedTasks.length > 0 && draft?.runStatus !== 'COMPLETED') {
      let subtitle;
      if (failedTasks.length === 1) {
        const f = failedTasks[0];
        const actor = f.roleName ? `${f.roleName}任务` : '任务';
        subtitle = f.state === 'INTERRUPTED' ? `${actor}已中断，待核查` : `${actor}失败，待处理`;
      } else {
        subtitle = `${failedTasks.length} 项任务异常，待处理`;
      }
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix(subtitle, queuedCount),
        dot: 'failed',
        badge: '需处理',
        badgeTone: 'danger',
        hasTasks: plan.length > 0,
        runningCount: runningTasks.length,
        pendingApprovalCount: 0,
      };
    }

    // Priority 2: Active / Quota-Waiting / Paused
    const quotaWaitingTasks = runningTasks.filter(t => {
      const qw = resolveTaskQuotaWait(t);
      return Boolean(qw && (qw.status === 'waiting' || qw.status === 'waiting_slot'));
    });
    const activeRunningTasks = runningTasks.filter(t => {
      const ps = resolveTaskPauseState(t);
      if (ps === 'paused' || ps === 'resume_waiting_slot') return false;
      const qw = resolveTaskQuotaWait(t);
      if (qw && (qw.status === 'waiting' || qw.status === 'waiting_slot')) return false;
      return true;
    });
    const pausedTasks = runningTasks.filter(t => resolveTaskPauseState(t) === 'paused');
    const resumeWaitingTasks = runningTasks.filter(t => resolveTaskPauseState(t) === 'resume_waiting_slot');

    if (activeRunningTasks.length > 0) {
      let subtitle;
      if (activeRunningTasks.length === 1) {
        const t = activeRunningTasks[0];
        const actor = t.roleName || t.agent || '';
        const ps = resolveTaskPauseState(t);
        const qw = resolveTaskQuotaWait(t);
        if (ps === 'pause_requested') {
          subtitle = actor ? `${actor}已请求暂停` : '已请求暂停';
        } else if (qw?.status === 'resuming') {
          subtitle = actor ? `${actor}已到重置时间，正在继续` : '已到重置时间，正在继续';
        } else {
          const verb = deriveTaskActionVerb(t);
          subtitle = actor ? `${actor}${verb}` : verb;
        }
      } else {
        const primary = activeRunningTasks.find(t => deriveTaskActionVerb(t) === '正在跑测试') || activeRunningTasks[0];
        subtitle = `${deriveTaskActionVerb(primary)} · 另有 ${activeRunningTasks.length - 1} 项进行中`;
      }
      if (quotaWaitingTasks.length > 0) {
        subtitle += ` · ${quotaWaitingTasks.length} 项等待额度`;
      }
      if (pausedTasks.length > 0) {
        subtitle += ` · ${pausedTasks.length} 项已暂停`;
      }
      return {
        group: 'active',
        title,
        subtitle: withQueueSuffix(subtitle, queuedCount),
        dot: 'running pulse',
        badge: '',
        badgeTone: '',
        hasTasks: true,
        runningCount: activeRunningTasks.length,
        pendingApprovalCount: 0,
      };
    }

    if (quotaWaitingTasks.length > 0) {
      const first = quotaWaitingTasks[0];
      const qw = resolveTaskQuotaWait(first);
      const actor = first.roleName || first.agent || '任务';
      const isSlot = qw?.status === 'waiting_slot';
      const localClock = qw?.resetAt ? formatQuotaResetLocalDateTime(qw.resetAt) : '';
      const subtitle = quotaWaitingTasks.length === 1
        ? (isSlot
          ? `${actor}等待并发空位继续`
          : `${actor}等待 Codex 额度恢复${localClock ? `（${localClock}）` : ''}`)
        : `${quotaWaitingTasks.length} 项任务等待 Codex 额度恢复`;
      return {
        group: 'active',
        title,
        subtitle: withQueueSuffix(subtitle, queuedCount),
        dot: isSlot ? 'queued' : 'waiting',
        badge: isSlot ? '等待空位' : '等待额度',
        badgeTone: isSlot ? 'info' : 'warn',
        hasTasks: true,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    if (pausedTasks.length > 0) {
      let subtitle;
      if (pausedTasks.length === 1) {
        const t = pausedTasks[0];
        const actor = t.roleName || t.agent || '任务';
        subtitle = `${actor}已暂停，等待继续`;
      } else {
        subtitle = `${pausedTasks.length} 项任务已暂停，等待继续`;
      }
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix(subtitle, queuedCount),
        dot: 'waiting',
        badge: '已暂停',
        badgeTone: 'warn',
        hasTasks: true,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    if (resumeWaitingTasks.length > 0) {
      const t = resumeWaitingTasks[0];
      const actor = t.roleName || t.agent || '任务';
      return {
        group: 'active',
        title,
        subtitle: withQueueSuffix(`${actor}等待并发空位继续`, queuedCount),
        dot: 'waiting',
        badge: '等空位',
        badgeTone: 'info',
        hasTasks: true,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    const mainQuotaWait = sanitizeQuotaWait(draft?.quotaWait);
    if (mainQuotaWait) {
      const pres = buildQuotaWaitPresentation(mainQuotaWait);
      return {
        group: 'active',
        title,
        subtitle: withQueueSuffix(
          pres.status === 'waiting' && pres.localTime
            ? `等待 Codex 额度恢复（${pres.localTime}）`
            : pres.title,
          queuedCount,
        ),
        dot: pres.dotCls,
        badge: pres.shortBadge,
        badgeTone: pres.badgeTone,
        hasTasks: plan.length > 0,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    if (isReplying) {
      return {
        group: 'active',
        title,
        subtitle: withQueueSuffix(plan.length === 0 ? '正在回复' : '正在协调任务', queuedCount),
        dot: 'running pulse',
        badge: '',
        badgeTone: '',
        hasTasks: plan.length > 0,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    if (draft?.execution?.workflowRunning && !['COMPLETED', 'CANCELLED', 'CANCELLING'].includes(draft?.runStatus)) {
      return {
        group: 'active',
        title,
        subtitle: withQueueSuffix('Orca 正在监督调度', queuedCount),
        dot: 'running pulse',
        badge: '',
        badgeTone: '',
        hasTasks: plan.length > 0,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    const readyQueuedCount = plan.filter(t => t?.state === 'READY' || t?.state === 'BLOCKED').length;
    if (draft?.runStatus === 'RUNNING' && readyQueuedCount > 0) {
      return {
        group: 'active',
        title,
        subtitle: withQueueSuffix(`${readyQueuedCount} 项任务准备执行`, queuedCount),
        dot: 'running pulse',
        badge: '',
        badgeTone: '',
        hasTasks: true,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    // Pending human acceptance (with zero running tasks/approvals)
    if (draft?.delivery?.acceptanceStatus === 'pending') {
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix('交付已就绪 · 等你验收', queuedCount),
        dot: 'waiting',
        badge: '待验收',
        badgeTone: 'warn',
        hasTasks: plan.length > 0,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    if (draft?.runStatus === 'REPAIR_LIMIT_REACHED') {
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix('已达返工上限 · 请人工查看审查意见', queuedCount),
        dot: 'waiting',
        badge: '需处理',
        badgeTone: 'warn',
        hasTasks: plan.length > 0,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    const completionBlocker = getOrchestrationCompletionBlocker(plan, {
      workflowMode: draft?.workflowMode || null,
      runStatus: draft?.runStatus || null,
    });
    if (completionBlocker && readyQueuedCount === 0 && runningTasks.length === 0) {
      const isFailed = completionBlocker.kind === 'review_failed';
      const isUncovered = completionBlocker.kind === 'uncovered_write';
      return {
        group: 'attention',
        title,
        subtitle: withQueueSuffix(
          isFailed
            ? '独立审查未通过 · 待处理'
            : (isUncovered ? '改动尚未完成独立审查 · 待处理' : '审查结论待确认 · 请查看详情'),
          queuedCount,
        ),
        dot: isFailed ? 'failed' : 'waiting',
        badge: isFailed ? '审查未通过' : (isUncovered ? '待审查' : '待确认'),
        badgeTone: isFailed ? 'danger' : 'warn',
        hasTasks: plan.length > 0,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    // Priority 3: Recent Conversations ("最近对话")
    let subtitle;
    if (plan.length > 0) {
      const done = plan.filter(t => t?.state === 'SUCCEEDED').length;
      const cancelled = plan.filter(t => t?.state === 'CANCELLED').length;
      if (done === plan.length) {
        subtitle = `已完成 ${plan.length} 项任务`;
      } else if (cancelled > 0) {
        subtitle = done > 0
          ? `已完成 ${done}/${plan.length} · ${cancelled} 项已取消`
          : `已取消（${plan.length} 项任务）`;
      } else {
        subtitle = `已完成 ${done}/${plan.length} 项任务`;
      }
    } else if (Array.isArray(draft?.messages) && draft.messages.length > 0) {
      const turns = Math.max(1, Math.ceil(draft.messages.length / 2));
      subtitle = `${turns} 轮对话`;
    } else {
      subtitle = String(draft?.body || '').trim() ? '草稿未发送' : '空白对话';
    }

    return {
      group: 'recent',
      title,
      subtitle: withQueueSuffix(subtitle, queuedCount),
      dot: '',
      badge: '',
      badgeTone: '',
      hasTasks: plan.length > 0,
      runningCount: 0,
      pendingApprovalCount: 0,
    };
  }

  function partitionSubtasks(plan) {
    const list = Array.isArray(plan) ? plan : [];
    const priorityIndexed = [];
    const completed = [];

    list.forEach((task, index) => {
      if (task?.state === 'SUCCEEDED' || task?.state === 'CANCELLED') {
        completed.push(task);
      } else {
        const bucket = PRIORITY_BUCKETS[task?.state] ?? 4;
        priorityIndexed.push({ task, bucket, index });
      }
    });

    priorityIndexed.sort((a, b) => (a.bucket - b.bucket) || (a.index - b.index));
    return {
      priority: priorityIndexed.map(item => item.task),
      completed,
    };
  }

  function matchesQuery(draft, state, normalizedQuery) {
    if (!normalizedQuery) return true;
    const haystacks = [
      state.title,
      state.subtitle,
      draft?.title,
      draft?.body,
    ];
    if (Array.isArray(draft?.plan)) {
      for (const task of draft.plan) {
        haystacks.push(deriveTaskActionLabel(task), task?.objective, task?.roleName, task?.agent);
      }
    }
    return haystacks.some(val => typeof val === 'string' && val.toLowerCase().includes(normalizedQuery));
  }

  function getStableOrderTs(draft) {
    if (Number.isFinite(draft?.orderTs)) return draft.orderTs;
    const parsedCreated = Date.parse(draft?.created || '');
    if (Number.isFinite(parsedCreated) && parsedCreated > 0) return parsedCreated;
    const msgCreated = Date.parse(draft?.messages?.[0]?.created || '');
    if (Number.isFinite(msgCreated) && msgCreated > 0) return msgCreated;
    return 0;
  }

  function groupAndSortThreads(drafts, { query = '', replyingIds = new Set(), previousGroupOrder = null, activeId = null } = {}) {
    const list = Array.isArray(drafts) ? drafts : [];
    const normalizedQuery = String(query || '').trim().toLowerCase();
    const seenIds = new Set();
    const buckets = {
      attention: [],
      active: [],
      recent: [],
    };

    for (const draft of list) {
      if (!draft?.id || seenIds.has(draft.id)) continue;
      seenIds.add(draft.id);
      if (activeId !== null && draft.id !== activeId && isBlankUnsentDraft(draft)) {
        if (!replyingIds || typeof replyingIds.has !== 'function' || !replyingIds.has(draft.id)) {
          continue;
        }
      }
      const state = deriveThreadState(draft, { replyingIds });
      if (!matchesQuery(draft, state, normalizedQuery)) continue;
      buckets[state.group].push({
        draft,
        state,
        orderTs: getStableOrderTs(draft),
      });
    }

    const compareNew = (a, b) => {
      if (b.orderTs !== a.orderTs) return b.orderTs - a.orderTs;
      return String(a.draft.id).localeCompare(String(b.draft.id));
    };

    const result = [];
    for (const def of SIDEBAR_GROUPS) {
      const items = buckets[def.id];
      if (!items.length) continue;

      const prevIds = previousGroupOrder instanceof Map
        ? previousGroupOrder.get(def.id)
        : previousGroupOrder?.[def.id];

      let sorted;
      if (Array.isArray(prevIds) && prevIds.length > 0) {
        const prevIndex = new Map(prevIds.map((id, i) => [id, i]));
        const entering = [];
        const kept = [];
        for (const item of items) {
          if (prevIndex.has(item.draft.id)) kept.push(item);
          else entering.push(item);
        }
        entering.sort(compareNew);
        kept.sort((a, b) => prevIndex.get(a.draft.id) - prevIndex.get(b.draft.id));
        sorted = def.id === 'recent' ? [...entering, ...kept] : [...kept, ...entering];
      } else {
        sorted = [...items].sort(compareNew);
      }

      result.push({
        id: def.id,
        label: def.label,
        items: sorted,
      });
    }

    return result;
  }

  function normalizeProjectPathKey(dirPath) {
    if (typeof dirPath !== 'string') return '';
    const trimmed = dirPath.trim();
    if (!trimmed) return '';
    return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
  }

  function deriveProjectFolderName(projectRoot) {
    const key = normalizeProjectPathKey(projectRoot);
    if (!key) return '工作空间';
    if (key === '/') return '/';
    const parts = key.split('/').filter(Boolean);
    return parts.at(-1) || key;
  }

  const PROJECT_GROUP_RANK = Object.freeze({
    attention: 0,
    active: 1,
    recent: 2,
  });

  function countAttentionThreads(
    drafts,
    {
      replyingIds = new Set(),
      activeId = null,
    } = {},
  ) {
    const list = Array.isArray(drafts) ? drafts : [];
    const seenIds = new Set();
    let count = 0;
    for (const draft of list) {
      if (!draft?.id || seenIds.has(draft.id)) continue;
      seenIds.add(draft.id);
      if (activeId !== null && draft.id !== activeId && isBlankUnsentDraft(draft)) {
        if (!replyingIds || typeof replyingIds.has !== 'function' || !replyingIds.has(draft.id)) {
          continue;
        }
      }
      const state = deriveThreadState(draft, { replyingIds });
      if (state.group === 'attention') count += 1;
    }
    return count;
  }

  function groupThreadsByProject(
    drafts,
    {
      projects = [],
      projectMeta = {},
      activeProjectRoot = null,
      query = '',
      attentionOnly = false,
      replyingIds = new Set(),
      activeId = null,
    } = {},
  ) {
    const folderMap = new Map();
    const activeKey = normalizeProjectPathKey(activeProjectRoot);

    const ensureFolder = rawPath => {
      const key = normalizeProjectPathKey(rawPath);
      if (!key) return null;
      if (!folderMap.has(key)) {
        const folderName = deriveProjectFolderName(key);
        const customName = typeof projectMeta?.[key]?.name === 'string'
          ? projectMeta[key].name.trim()
          : '';
        folderMap.set(key, {
          id: key,
          projectRoot: key,
          folderName,
          customName,
          name: customName || folderName,
          isActiveProject: Boolean(activeKey && key === activeKey),
          allItems: [],
        });
      }
      return folderMap.get(key);
    };

    for (const p of Array.isArray(projects) ? projects : []) {
      ensureFolder(p);
    }
    if (activeKey) {
      ensureFolder(activeKey);
    }

    const list = Array.isArray(drafts) ? drafts : [];
    const seenIds = new Set();
    for (const draft of list) {
      if (!draft?.id || seenIds.has(draft.id)) continue;
      seenIds.add(draft.id);
      if (activeId !== null && draft.id !== activeId && isBlankUnsentDraft(draft)) {
        if (!replyingIds || typeof replyingIds.has !== 'function' || !replyingIds.has(draft.id)) {
          continue;
        }
      }
      const state = deriveThreadState(draft, { replyingIds });
      const rawDraftKey = normalizeProjectPathKey(draft.projectRoot);
      let folder = rawDraftKey ? ensureFolder(rawDraftKey) : null;
      if (!folder) {
        folder = activeKey ? ensureFolder(activeKey) : (folderMap.values().next().value || ensureFolder('工作空间'));
      }
      folder.allItems.push({
        draft,
        state,
        orderTs: getStableOrderTs(draft),
      });
    }

    const compareItem = (a, b) => {
      const rankA = PROJECT_GROUP_RANK[a.state.group] ?? 2;
      const rankB = PROJECT_GROUP_RANK[b.state.group] ?? 2;
      if (rankA !== rankB) return rankA - rankB;
      if (b.orderTs !== a.orderTs) return b.orderTs - a.orderTs;
      return String(a.draft.id).localeCompare(String(b.draft.id));
    };

    const normalizedQuery = String(query || '').trim().toLowerCase();
    const onlyAttention = Boolean(attentionOnly);
    const folders = [];

    for (const folder of folderMap.values()) {
      const sortedAll = [...folder.allItems].sort(compareItem);
      const scopedItems = onlyAttention
        ? sortedAll.filter(item => item.state.group === 'attention')
        : sortedAll;
      if (onlyAttention && scopedItems.length === 0) {
        continue;
      }
      const matchingItems = normalizedQuery
        ? scopedItems.filter(item => matchesQuery(item.draft, item.state, normalizedQuery))
        : scopedItems;
      const folderMatches = normalizedQuery
        ? (
            folder.name.toLowerCase().includes(normalizedQuery) ||
            (folder.folderName || '').toLowerCase().includes(normalizedQuery) ||
            folder.projectRoot.toLowerCase().includes(normalizedQuery)
          )
        : true;

      if (normalizedQuery && matchingItems.length === 0 && !folderMatches) {
        continue;
      }

      const visibleItems = normalizedQuery
        ? (matchingItems.length > 0 ? matchingItems : scopedItems)
        : scopedItems;

      let attentionCount = 0;
      let activeCount = 0;
      let hasWaiting = false;
      let hasFailed = false;
      for (const item of visibleItems) {
        if (item.state.group === 'attention') {
          attentionCount += 1;
          if (item.state.badgeTone === 'danger') hasFailed = true;
          else hasWaiting = true;
        } else if (item.state.group === 'active') {
          activeCount += 1;
        }
      }

      let dot = '';
      if (hasWaiting) dot = 'waiting';
      else if (hasFailed) dot = 'failed';
      else if (activeCount > 0) dot = 'running pulse';

      folders.push({
        id: folder.id,
        projectRoot: folder.projectRoot,
        folderName: folder.folderName || deriveProjectFolderName(folder.projectRoot),
        customName: folder.customName || '',
        name: folder.name,
        isActiveProject: folder.isActiveProject,
        items: visibleItems,
        totalCount: visibleItems.length,
        attentionCount,
        activeCount,
        dot,
      });
    }

    return folders;
  }

  function getConversationDeleteInfo(draft, { replyingIds = new Set() } = {}) {
    const title = deriveThreadTitle(draft);
    const plan = Array.isArray(draft?.plan) ? draft.plan : [];
    const runningTasks = plan.filter(t => RUNNING_TASK_STATES.has(t?.state));
    const queuedTasks = plan.filter(t => t?.state === 'READY' || t?.state === 'BLOCKED');
    const isReplying = Boolean(
      (draft?.id && replyingIds && typeof replyingIds.has === 'function' && replyingIds.has(draft.id)) ||
      draft?.isReplying,
    );
    const hasQueuedActiveRun = draft?.runStatus === 'RUNNING' && queuedTasks.length > 0;
    const hasActiveWork = runningTasks.length > 0 || isReplying || hasQueuedActiveRun;
    const runningTaskLabels = runningTasks.map(t => (
      t?.roleName ? `${t.roleName}：${deriveTaskActionLabel(t)}` : deriveTaskActionLabel(t)
    ));
    return {
      title,
      runningTasks,
      runningTaskCount: runningTasks.length,
      runningTaskLabels,
      isReplying,
      hasQueuedActiveRun,
      hasActiveWork,
    };
  }

  function trimClause(rawText, maxLen = 28) {
    const clean = String(rawText || '')
      .replace(/^第\s*\d+\s*轮(?:返工修复|独立复验|独立验收|修复|开发)\s*[：:]\s*/i, '')
      .replace(/^@[^\s@]+\s+(?=\S)/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return '';
    const firstPart = clean.split(/[（(。\n；;]/)[0].trim();
    if (!firstPart) return '';
    return firstPart.length > maxLen ? `${firstPart.slice(0, maxLen - 1)}…` : firstPart;
  }

  function extractPriorFailedCount(wf, workHandoffs = [], roundNo = 1) {
    if (Number.isFinite(wf?.priorFailedCount) && wf.priorFailedCount > 0) {
      return wf.priorFailedCount;
    }
    if (roundNo > 1 && Array.isArray(workHandoffs) && workHandoffs.length > 0) {
      const prev = workHandoffs.find(h => Number(h?.roundNo) === roundNo - 1) || workHandoffs[workHandoffs.length - 1];
      const fcCount = Array.isArray(prev?.failingCases) ? prev.failingCases.length : 0;
      if (fcCount > 0) return fcCount;
      const failedChks = Array.isArray(prev?.executedChecks) ? prev.executedChecks.filter(c => c && c.ok === false).length : 0;
      if (failedChks > 0) return failedChks;
    }
    return 0;
  }

  function formatConcreteTaskPhrase(task, ownerName) {
    if (!task) return `${ownerName}正在执行中`;
    if (task.state === 'CANCEL_REQUESTED') return `${ownerName}正在停止任务`;
    const toolName = String(task.latestTool || '').trim();
    if (toolName) {
      if (TEST_TOOL_RE.test(toolName)) {
        return `${ownerName}正在运行测试（${trimClause(toolName, 24)}）`;
      }
      const cleanTool = trimClause(toolName, 32);
      if (cleanTool) return `${ownerName}正在执行 ${cleanTool}`;
    }
    const objClause = trimClause(task.objective, 24);
    if (objClause && !/^(?:子任务|execute|verify|repair|review)$/i.test(objClause)) {
      if (/^(?:正在|补|修|验|写|查|改|加|测|实)/.test(objClause)) {
        return objClause.startsWith('正在') ? `${ownerName}${objClause}` : `${ownerName}正在${objClause}`;
      }
      return `${ownerName}正在处理「${objClause}」`;
    }
    if (task.kind === 'review') return `${ownerName}正在独立审查`;
    if (task.kind === 'verify') return `${ownerName}正在独立验收`;
    if (task.kind === 'repair') return `${ownerName}正在修复`;
    if (task.kind === 'merge') return `${ownerName}正在准备合并`;
    return `${ownerName}正在执行中`;
  }

  /**
   * Produces ONE unified chat progress summary prioritizing responsible owner,
   * concrete action, round label when helpful, and the single contextual decision CTA.
   */
  function deriveLiveRunProgress(draft, runDetail = null, { replying = false, workflowStarting = false } = {}) {
    const tasks = (Array.isArray(runDetail?.tasks) && runDetail.tasks.length)
      ? runDetail.tasks
      : (Array.isArray(draft?.plan) ? draft.plan : []);
    const totalTasks = tasks.length;
    const wf = isDuoWorkflow(runDetail?.workflowSession)
      ? runDetail.workflowSession
      : (isDuoWorkflow(draft?.workflowSession) ? draft.workflowSession : null);
    const { leadName: wfLeadName, builderName: wfBuilderName } = resolveDuoRoleNames(wf);
    const workHandoffs = Array.isArray(runDetail?.workHandoffs) ? runDetail.workHandoffs : (Array.isArray(draft?.workHandoffs) ? draft.workHandoffs : []);
    const activeTests = Array.isArray(runDetail?.activeTests) ? runDetail.activeTests : [];
    const approvals = Array.isArray(runDetail?.approvals) ? runDetail.approvals : (Array.isArray(draft?.approvals) ? draft.approvals : []);
    const questions = Array.isArray(runDetail?.questions) ? runDetail.questions : (Array.isArray(draft?.questions) ? draft.questions : []);
    const pendingApprovals = approvals.filter(a => a?.decision === 'pending');
    const pendingQuestions = questions.filter(q => q?.status === 'pending');
    const pendingApprovalTasks = tasks.filter(t => t?.state === 'WAITING_APPROVAL');
    const waitingQuestionTasks = tasks.filter(t => t?.state === 'WAITING_USER_INPUT');
    const approvalCnt = Math.max(pendingApprovals.length, pendingApprovalTasks.length);
    const pendingQuestionTasks = waitingQuestionTasks.filter(
      t => Boolean(t?.pendingQuestion) || pendingQuestions.some(q => q.taskId === t.taskId),
    );
    const queuedSlotTasks = waitingQuestionTasks.filter(t => !pendingQuestionTasks.includes(t));
    const questionCnt = Math.max(pendingQuestions.length, pendingQuestionTasks.length);
    const runningTasks = tasks.filter(t => RUNNING_TASK_STATES.has(t?.state));
    const failedTasks = tasks.filter(t => t?.state === 'FAILED' || t?.state === 'INTERRUPTED');
    const readyTasks = tasks.filter(t => t?.state === 'READY' || t?.state === 'BLOCKED');
    const doneTasks = tasks.filter(t => t?.state === 'SUCCEEDED');
    const cancelledTasks = tasks.filter(t => t?.state === 'CANCELLED');
    const activeNonTerminalTasks = tasks.filter(t => (
      ['READY', 'BLOCKED', 'RUNNING', 'WAITING_AGENT', 'WAITING_USER_INPUT', 'CANCEL_REQUESTED', 'WAITING_APPROVAL'].includes(t?.state)
    ));
    const runStatus = runDetail?.status || draft?.runStatus || null;
    const targetRunId = runDetail?.runId || draft?.runId || null;
    const execution = runDetail?.execution || draft?.execution || null;
    const isTerminalRunStatus = ['COMPLETED', 'CANCELLED', 'CANCELLING'].includes(runStatus);
    const workflowRunning = !isTerminalRunStatus && Boolean(
      workflowStarting
      || runDetail?.workflowRunning
      || (execution?.workflowRunning && (!targetRunId || !execution?.activeRunId || execution.activeRunId === targetRunId)),
    );
    const delivery = runDetail?.delivery || draft?.delivery || null;
    const deliveryStatus = delivery?.acceptanceStatus || null;

    const roundNo = Number(wf?.currentRoundNo || runDetail?.deliveryRound || (workHandoffs.length ? workHandoffs.at(-1).roundNo : 1) || 1);
    const showRound = Boolean(wf && (roundNo > 1 || wf.phase === 'verifying' || wf.phase === 'handoff_ready' || wf.phase === 'reworking' || wf.phase === 'waiting_user_confirmation' || wf.phase === 'completed'));

    // Determine single contextual CTA for user decision items
    let cta = null;
    const mergeAp = pendingApprovals.find(a => a.kind === 'git_merge' || a.kind === 'merge');
    const anyPendingAp = mergeAp || pendingApprovals[0] || null;
    if (anyPendingAp) {
      cta = {
        kind: 'approve_merge',
        approvalId: anyPendingAp.id,
        label: mergeAp ? '审批合并' : '处理审批',
      };
    } else if (pendingApprovalTasks[0]) {
      cta = { kind: 'approval', taskId: pendingApprovalTasks[0].taskId, label: '去处理审批' };
    } else if (wf?.phase === 'blocked' || (wf && workHandoffs.some(h => h.verdict === 'changes_requested' && (h.failingCases?.length > 0)))) {
      const targetHandoff = [...workHandoffs].reverse().find(h => h.verdict === 'changes_requested' || h.verdict === 'blocked');
      if (wf?.phase === 'blocked') {
        cta = {
          kind: targetHandoff?.failingCases?.length ? 'handoff_failures' : 'workflow_retry',
          roundNo: targetHandoff?.roundNo || roundNo,
          label: targetHandoff?.failingCases?.length ? '查看失败用例' : '查看阻塞原因',
        };
      }
    } else if (failedTasks.length > 0) {
      cta = { kind: 'failed_task', taskId: failedTasks[0].taskId, label: '查看失败记录' };
    } else if (wf?.phase === 'waiting_user_confirmation' || deliveryStatus === 'pending') {
      if (delivery?.id) {
        cta = { kind: 'acceptance', deliveryId: delivery.id, label: '去验收确认' };
      }
    }

    // If waiting for user answer on an orchestration task: summarize clearly without hiding parallel progress
    if (!wf && questionCnt > 0 && approvalCnt === 0) {
      const firstQTask = pendingQuestionTasks[0]
        || tasks.find(t => t.taskId === pendingQuestions[0]?.taskId)
        || null;
      const actor = firstQTask?.roleName
        ? `@${firstQTask.roleName}`
        : (firstQTask?.agent || firstQTask?.planKey || '执行任务');
      const parallelNote = runningTasks.length > 0 ? ` · ${runningTasks.length} 项并行执行中` : '';
      const countNote = totalTasks > 1 ? ` · ${doneTasks.length}/${totalTasks} 已完成` : '';
      const headline = questionCnt > 1
        ? `存在 ${questionCnt} 项任务等待你的答复${parallelNote}${countNote}`
        : `${actor} 等待你的答复${parallelNote}${countNote}`;
      return {
        owner: '待你答复',
        ownerKey: `user:question:${pendingQuestions[0]?.id || firstQTask?.taskId || 'pending'}`,
        roundNo,
        headline,
        dotCls: 'roster-dot waiting',
        pillText: questionCnt > 1 ? `待答复 (${questionCnt})` : '待答复',
        pillTone: 'warn',
        stopLabel: '停止',
        stopTitle: '停止当前协作运行',
        canStop: true,
        cta: null,
        totalTasks,
      };
    }

    if (!wf && queuedSlotTasks.length > 0 && approvalCnt === 0 && runningTasks.length === 0) {
      const firstSlotTask = queuedSlotTasks[0];
      const actor = firstSlotTask?.roleName
        ? `@${firstSlotTask.roleName}`
        : (firstSlotTask?.agent || firstSlotTask?.planKey || '执行任务');
      const countNote = totalTasks > 1 ? ` · ${doneTasks.length}/${totalTasks} 已完成` : '';
      return {
        owner: '等待并发空位',
        ownerKey: `user:slot:${firstSlotTask?.taskId || 'queued'}`,
        roundNo,
        headline: `${actor} 已收到答复，等待并发空位继续${countNote}`,
        dotCls: 'roster-dot running pulse',
        pillText: '等待空位',
        pillTone: 'info',
        stopLabel: '停止',
        stopTitle: '停止当前协作运行',
        canStop: true,
        cta: null,
        totalTasks,
      };
    }

    // If waiting approval / human confirmation / failure / paused / completed: summarize clearly
    if (approvalCnt > 0) {
      const mergeTarget = anyPendingAp?.payload?.targetBranch || anyPendingAp?.targetBranch || 'main';
      const isMergeAp = anyPendingAp?.kind === 'git_merge' || anyPendingAp?.kind === 'merge';
      const apTitle = isMergeAp
        ? `等待人工审批合并到 ${mergeTarget}`
        : `存在 ${approvalCnt} 项待人工审批`;
      const wfDoneNote = wf?.phase === 'waiting_user_confirmation'
        ? `主导者 (${wfLeadName}) 第 ${roundNo} 轮验收已通过 · `
        : '';
      const taskCountNote = (!wf && totalTasks > 1) ? ` · ${totalTasks} 个任务` : '';
      return {
        owner: '用户确认',
        ownerKey: 'user:approval',
        roundNo,
        headline: `${wfDoneNote}${apTitle}${taskCountNote}`,
        dotCls: 'roster-dot waiting',
        pillText: (mergeAp && approvalCnt === 1) ? '待审批合并' : `待审批 (${approvalCnt})`,
        pillTone: 'warn',
        stopLabel: '停止',
        stopTitle: '停止当前运行',
        canStop: runningTasks.length > 0 || Boolean(wf && !wf.paused && !['completed', 'waiting_user_confirmation', 'blocked'].includes(wf.phase)),
        cta,
        totalTasks,
      };
    }

    if (wf) {
      const priorFailedCount = extractPriorFailedCount(wf, workHandoffs, roundNo);
      if (wf.phase === 'waiting_user_input') {
        return {
          owner: '用户回复',
          ownerKey: `wf:${wf.workId}:user_input`,
          roundNo,
          headline: `主导者 (${wfLeadName}) 提问 · 第 ${roundNo} 轮 · 等待你回复`,
          dotCls: 'roster-dot waiting',
          pillText: '待你回复',
          pillTone: 'warn',
          stopLabel: '停止',
          stopTitle: '停止双 Agent 协作',
          canStop: true,
          cta: null,
          totalTasks,
        };
      }
      if (wf.phase === 'waiting_user_confirmation') {
        return {
          owner: '用户确认',
          ownerKey: `wf:${wf.workId}:user_confirm`,
          roundNo,
          headline: `主导者 (${wfLeadName}) 已验收通过 · 第 ${roundNo} 轮 · 等待你确认交付`,
          dotCls: 'roster-dot waiting',
          pillText: '待确认交付',
          pillTone: 'warn',
          stopLabel: '',
          stopTitle: '',
          canStop: false,
          cta,
          totalTasks,
        };
      }
      if (wf.phase === 'blocked') {
        return {
          owner: '用户排查',
          ownerKey: `wf:${wf.workId}:blocked`,
          roundNo,
          headline: `第 ${roundNo} 轮${wf.blockingReason ? ` · ${trimClause(wf.blockingReason, 38)}` : ' · 验收受阻'}`,
          dotCls: 'roster-dot failed',
          pillText: '验收受阻',
          pillTone: 'danger',
          stopLabel: '',
          stopTitle: '',
          canStop: false,
          cta,
          totalTasks,
        };
      }
      if (wf.paused) {
        return {
          owner: '已暂停',
          ownerKey: `wf:${wf.workId}:paused`,
          roundNo,
          headline: `第 ${roundNo} 轮已暂停${wf.pauseReason ? ` · ${trimClause(wf.pauseReason, 32)}` : ''}`,
          dotCls: 'roster-dot waiting',
          pillText: '已暂停',
          pillTone: 'warn',
          stopLabel: '',
          stopTitle: '',
          canStop: false,
          cta: null,
          totalTasks,
        };
      }
      if (wf.phase === 'completed' || deliveryStatus === 'accepted') {
        return {
          owner: '已完成',
          ownerKey: `wf:${wf.workId}:done`,
          roundNo,
          headline: roundNo > 1 ? `已完成验收 · 共 ${roundNo} 轮` : '已完成验收',
          dotCls: 'roster-dot succeeded',
          pillText: '已完成验收',
          pillTone: 'success',
          stopLabel: '',
          stopTitle: '',
          canStop: false,
          cta: null,
          totalTasks,
        };
      }

      const isLeadStage = !['building', 'executing', 'developing', 'reworking'].includes(wf.phase);
      const isLeadReviewStage = ['lead_reviewing', 'verifying', 'handoff_ready'].includes(wf.phase);
      const owner = isLeadStage ? `主导者 · ${wfLeadName}` : `施工方 · ${wfBuilderName}`;
      const activeTask = runningTasks.find(t => (isLeadStage ? ['plan', 'review', 'verify'].includes(t.kind) : ['execute', 'repair'].includes(t.kind))) || runningTasks[0] || null;
      let actionPhrase;
      if (isLeadStage) {
        if (isLeadReviewStage && roundNo > 1 && priorFailedCount > 0) {
          actionPhrase = `${owner} 正在复检 ${priorFailedCount} 个失败项`;
        } else if (activeTask?.latestTool) {
          actionPhrase = formatConcreteTaskPhrase(activeTask, owner);
        } else {
          actionPhrase = isLeadReviewStage ? `${owner} 正在检查验收` : `${owner} 正在规划指令`;
        }
      } else {
        if (activeTests.length > 0) {
          actionPhrase = `${owner} 正在运行测试（${trimClause(activeTests[0].command || '项目测试', 24)}）`;
        } else if (activeTask?.latestTool || (activeTask?.objective && wf.phase === 'reworking')) {
          actionPhrase = formatConcreteTaskPhrase(activeTask, owner);
        } else {
          actionPhrase = roundNo > 1 ? `${owner} 正在返工施工` : `${owner} 正在施工`;
        }
      }

      const roundSuffix = (showRound || roundNo > 1) ? ` · 第 ${roundNo} 轮` : '';
      const activePill = isLeadStage
        ? (isLeadReviewStage ? (roundNo > 1 && priorFailedCount > 0 ? '复检中' : '检查中') : '规划中')
        : (roundNo > 1 ? '返工中' : '施工中');
      return {
        owner,
        ownerKey: `wf:${wf.workId}:${isLeadStage ? 'lead' : 'builder'}:r${roundNo}`,
        roundNo,
        headline: `${actionPhrase}${roundSuffix}`,
        dotCls: 'roster-dot running pulse',
        pillText: activePill,
        pillTone: 'info',
        stopLabel: `停止协作`,
        stopTitle: `停止双 Agent 第 ${roundNo} 轮协作（保留队列）`,
        canStop: true,
        cta: (roundNo > 1 && priorFailedCount > 0)
          ? { kind: 'handoff_failures', roundNo: roundNo - 1, label: '查看失败用例' }
          : null,
        totalTasks,
      };
    }

    // Non-workflow runs & direct replying
    const quotaWaitingTasks = runningTasks.filter(t => {
      const qw = resolveTaskQuotaWait(t);
      return Boolean(qw && (qw.status === 'waiting' || qw.status === 'waiting_slot'));
    });
    const activeRunningTasks = runningTasks.filter(t => {
      const ps = resolveTaskPauseState(t);
      if (ps === 'paused' || ps === 'resume_waiting_slot') return false;
      const qw = resolveTaskQuotaWait(t);
      if (qw && (qw.status === 'waiting' || qw.status === 'waiting_slot')) return false;
      return true;
    });
    const pausedTasks = runningTasks.filter(t => resolveTaskPauseState(t) === 'paused');
    const resumeWaitingTasks = runningTasks.filter(t => resolveTaskPauseState(t) === 'resume_waiting_slot');

    if (activeRunningTasks.length > 0 || activeTests.length > 0) {
      let headline;
      let owner;
      let pillText = activeTests.length > 0 && activeRunningTasks.length === 0 ? '运行测试中' : '进行中';
      let pillTone = 'info';
      if (activeTests.length > 0 && activeRunningTasks.length === 0) {
        owner = '测试';
        headline = `正在运行测试（${trimClause(activeTests[0].command || '项目测试', 26)}）`;
      } else if (activeRunningTasks.length === 1) {
        const t = activeRunningTasks[0];
        owner = t.roleName || t.agent || t.agentId || '执行 Agent';
        const qw = resolveTaskQuotaWait(t);
        if (resolveTaskPauseState(t) === 'pause_requested') {
          headline = `${owner} 已请求暂停，本轮结束后生效`;
          pillText = '已请求暂停';
          pillTone = 'warn';
        } else if (qw?.status === 'resuming') {
          headline = `${owner} 已到重置时间，正在原会话尝试继续`;
          pillText = '正在继续';
          pillTone = 'info';
        } else {
          headline = formatConcreteTaskPhrase(t, owner);
        }
      } else {
        owner = '并行任务';
        const first = activeRunningTasks[0];
        const firstOwner = first.roleName || first.agent || first.agentId || 'Agent';
        headline = `${formatConcreteTaskPhrase(first, firstOwner)} 等 ${activeRunningTasks.length} 项进行中`;
      }
      if (quotaWaitingTasks.length > 0) {
        headline += ` · ${quotaWaitingTasks.length} 项等待额度`;
      }
      if (pausedTasks.length > 0) {
        headline += ` · ${pausedTasks.length} 项已暂停`;
      }
      if (totalTasks > 1) {
        headline += ` · ${totalTasks} 个任务`;
      }
      return {
        owner,
        ownerKey: `run:${activeRunningTasks.map(t => t.taskId).join(',')}`,
        roundNo,
        headline,
        dotCls: 'roster-dot running pulse',
        pillText,
        pillTone,
        stopLabel: activeRunningTasks.length === 1 && pausedTasks.length === 0 && quotaWaitingTasks.length === 0 ? `停止${owner}` : '停止任务',
        stopTitle: `手动停止当前执行（保留队列）`,
        canStop: true,
        cta: null,
        totalTasks,
      };
    }

    if (quotaWaitingTasks.length > 0) {
      const first = quotaWaitingTasks[0];
      const qw = resolveTaskQuotaWait(first);
      const owner = first.roleName || first.agent || first.agentId || '执行 Agent';
      const isSlot = qw?.status === 'waiting_slot';
      const localTime = qw?.resetAt ? formatQuotaResetLocalDateTime(qw.resetAt) : '';
      let headline = quotaWaitingTasks.length === 1
        ? (isSlot
          ? `${owner} 已到重置时间，等待并发空位`
          : `${owner} 等待 Codex 额度恢复${localTime ? `（预计 ${localTime}）` : ''}`)
        : `${quotaWaitingTasks.length} 项子任务等待 Codex 额度恢复`;
      if (totalTasks > 1) {
        headline += ` · ${totalTasks} 个任务`;
      }
      return {
        owner,
        ownerKey: `quota:${quotaWaitingTasks.map(t => `${t.taskId}:${resolveTaskQuotaWait(t)?.status || ''}`).join(',')}`,
        roundNo,
        headline,
        dotCls: isSlot ? 'roster-dot queued' : 'roster-dot waiting',
        pillText: isSlot ? '等待空位' : '等待额度',
        pillTone: isSlot ? 'info' : 'warn',
        stopLabel: quotaWaitingTasks.length === 1 ? `停止${owner}` : '停止任务',
        stopTitle: '取消自动恢复并停止当前等待中的任务',
        canStop: true,
        cta: null,
        totalTasks,
      };
    }

    if (pausedTasks.length > 0) {
      const first = pausedTasks[0];
      const owner = first.roleName || first.agent || first.agentId || '执行 Agent';
      let headline = pausedTasks.length === 1
        ? `${owner} 已暂停（轮次边界）`
        : `${pausedTasks.length} 项任务已暂停（轮次边界）`;
      if (totalTasks > 1) {
        headline += ` · ${totalTasks} 个任务`;
      }
      return {
        owner,
        ownerKey: `paused:${pausedTasks.map(t => t.taskId).join(',')}`,
        roundNo,
        headline,
        dotCls: 'roster-dot waiting',
        pillText: '已暂停',
        pillTone: 'warn',
        stopLabel: pausedTasks.length === 1 ? `停止${owner}` : '停止任务',
        stopTitle: '手动停止当前暂停的任务（保留队列）',
        canStop: true,
        cta: null,
        totalTasks,
      };
    }

    if (resumeWaitingTasks.length > 0) {
      const first = resumeWaitingTasks[0];
      const owner = first.roleName || first.agent || first.agentId || '执行 Agent';
      return {
        owner,
        ownerKey: `resume-slot:${resumeWaitingTasks.map(t => t.taskId).join(',')}`,
        roundNo,
        headline: `${owner} 已请求继续，等待并发空位${totalTasks > 1 ? ` · ${totalTasks} 个任务` : ''}`,
        dotCls: 'roster-dot queued',
        pillText: '等待空位',
        pillTone: 'info',
        stopLabel: '停止任务',
        stopTitle: '手动停止当前任务（保留队列）',
        canStop: true,
        cta: null,
        totalTasks,
      };
    }

    if (workflowRunning) {
      return {
        owner: 'Orca',
        ownerKey: `supervisor:${targetRunId || draft?.id || 'run'}`,
        roundNo,
        headline: totalTasks > 0 ? `Orca 正在监督调度 · 已完成 ${doneTasks.length}/${totalTasks}` : 'Orca 正在监督调度',
        dotCls: 'roster-dot running pulse',
        pillText: '监督调度中',
        pillTone: 'info',
        stopLabel: '停止运行',
        stopTitle: '停止当前监督流程（保留队列）',
        canStop: true,
        cta: null,
        totalTasks,
      };
    }

    if (failedTasks.length > 0) {
      const f = failedTasks[0];
      const owner = f.roleName || f.agent || f.agentId || '任务';
      return {
        owner,
        ownerKey: `failed:${f.taskId}`,
        roundNo,
        headline: `${owner}${f.state === 'INTERRUPTED' ? '已中断' : '执行失败'}${totalTasks > 1 ? ` · ${totalTasks} 个任务` : ''}`,
        dotCls: 'roster-dot failed',
        pillText: `需处理 (${failedTasks.length})`,
        pillTone: 'danger',
        stopLabel: '停止',
        stopTitle: '停止当前任务',
        canStop: runningTasks.length > 0 || workflowRunning,
        cta,
        totalTasks,
      };
    }

    const mainQuotaWait = sanitizeQuotaWait(draft?.quotaWait);
    if (mainQuotaWait) {
      const pres = buildQuotaWaitPresentation(mainQuotaWait);
      return {
        owner: 'Codex',
        ownerKey: `main-quota:${draft?.id || 'conv'}:${pres.status}`,
        roundNo,
        headline: pres.status === 'waiting' && pres.localTime
          ? `等待 Codex 额度恢复 · 预计 ${pres.localTime}`
          : pres.title,
        dotCls: `roster-dot ${pres.dotCls}`,
        pillText: pres.shortBadge,
        pillTone: pres.badgeTone,
        stopLabel: '取消自动恢复',
        stopTitle: '取消自动恢复并停止当前主会话任务',
        canStop: true,
        cta: null,
        totalTasks,
      };
    }

    if (replying) {
      const isDuoDraft = Boolean(draft?.execution?.steering?.targetKind === 'workflow_stage');
      const owner = isDuoDraft ? (draft.execution.steering.targetAgentName || '主导者') : 'Orca';
      return {
        owner,
        ownerKey: `reply:${draft?.id || 'conv'}`,
        roundNo,
        headline: totalTasks > 1 ? `${owner}正在协调 · ${totalTasks} 个任务` : `${owner}正在处理请求`,
        dotCls: 'roster-dot running pulse',
        pillText: '处理中',
        pillTone: 'info',
        stopLabel: '停止',
        stopTitle: '手动停止当前响应（保留队列）',
        canStop: true,
        cta: null,
        totalTasks,
      };
    }

    if (deliveryStatus === 'pending') {
      return {
        owner: '用户确认',
        ownerKey: 'delivery:pending',
        roundNo,
        headline: totalTasks > 1 ? `交付已就绪 · 等待人工验收 · ${totalTasks} 个任务` : '交付已就绪 · 等待人工验收',
        dotCls: 'roster-dot waiting',
        pillText: '待人工验收',
        pillTone: 'warn',
        stopLabel: '',
        stopTitle: '',
        canStop: false,
        cta,
        totalTasks,
      };
    }

    if (runStatus === 'REPAIR_LIMIT_REACHED') {
      return {
        owner: '待人工处理',
        ownerKey: 'run:repair_limit_reached',
        roundNo,
        headline: totalTasks > 1 ? `已达返工上限 · 请人工查看审查意见 · ${totalTasks} 个任务` : '已达返工上限 · 请人工查看审查意见',
        dotCls: 'roster-dot waiting',
        pillText: '待人工处理',
        pillTone: 'warn',
        stopLabel: '',
        stopTitle: '',
        canStop: false,
        cta: null,
        totalTasks,
      };
    }

    const completionBlocker = getOrchestrationCompletionBlocker(tasks, {
      workflowMode: runDetail?.workflowMode || draft?.workflowMode || null,
      runStatus,
    });
    if (completionBlocker && readyTasks.length === 0 && runningTasks.length === 0) {
      const isFailed = completionBlocker.kind === 'review_failed';
      const isUncovered = completionBlocker.kind === 'uncovered_write';
      return {
        owner: isFailed ? '审查未通过' : (isUncovered ? '待独立审查' : '待人工确认'),
        ownerKey: `blocker:${completionBlocker.kind}:${completionBlocker.task?.taskId || completionBlocker.task?.planKey || 'rev'}`,
        roundNo,
        headline: isFailed
          ? '独立审查未通过 · 请查看审查意见后人工处理'
          : (isUncovered
              ? '存在尚未通过独立审查的写入改动 · 请发起审查或人工核查'
              : '独立审查结论待确认 · 请查看审查详情'),
        dotCls: isFailed ? 'roster-dot failed' : 'roster-dot waiting',
        pillText: isFailed ? '审查未通过' : (isUncovered ? '待审查' : '待人工确认'),
        pillTone: isFailed ? 'danger' : 'warn',
        stopLabel: '',
        stopTitle: '',
        canStop: false,
        cta: null,
        totalTasks,
      };
    }

    if (deliveryStatus === 'accepted' || runStatus === 'COMPLETED' || (totalTasks > 0 && doneTasks.length === totalTasks)) {
      const allSucceeded = totalTasks > 0 && doneTasks.length === totalTasks;
      const headline = allSucceeded
        ? (totalTasks > 1 ? `全部 ${totalTasks} 个任务已完成` : '任务已完成')
        : (totalTasks > 0 ? `运行已结束 · 已完成 ${doneTasks.length}/${totalTasks}` : '已完成');
      return {
        owner: '已完成',
        ownerKey: 'done',
        roundNo,
        headline,
        dotCls: 'roster-dot succeeded',
        pillText: deliveryStatus === 'accepted' ? '已验收通过' : '已完成',
        pillTone: 'success',
        stopLabel: '',
        stopTitle: '',
        canStop: false,
        cta: null,
        totalTasks,
      };
    }

    if (runStatus === 'CANCELLED' || runStatus === 'CANCELLING' || (totalTasks > 0 && cancelledTasks.length > 0 && activeNonTerminalTasks.length === 0)) {
      const isPartial = doneTasks.length > 0 && cancelledTasks.length > 0;
      const headline = isPartial
        ? `已完成 ${doneTasks.length}/${totalTasks} · ${cancelledTasks.length} 个已取消`
        : (totalTasks > 1 ? `已停止 · 共 ${totalTasks} 个任务` : '任务已取消');
      return {
        owner: isPartial ? '部分完成' : '已取消',
        ownerKey: isPartial ? 'partial_cancelled' : 'cancelled',
        roundNo,
        headline,
        dotCls: isPartial ? 'roster-dot waiting' : 'roster-dot',
        pillText: runStatus === 'CANCELLING' ? '停止中' : (isPartial ? '部分完成' : '已取消'),
        pillTone: 'warn',
        stopLabel: runStatus === 'CANCELLING' ? '停止中' : '',
        stopTitle: runStatus === 'CANCELLING' ? '正在停止当前运行' : '',
        canStop: runStatus === 'CANCELLING',
        cta: null,
        totalTasks,
      };
    }

    if (readyTasks.length > 0) {
      const first = readyTasks[0];
      const owner = first.roleName || first.agent || first.agentId || 'Orca';
      const headline = doneTasks.length > 0
        ? `已完成 ${doneTasks.length}/${totalTasks} · ${readyTasks.length} 个待执行（${owner}）`
        : (totalTasks > 1 ? `${totalTasks} 个任务 · ${readyTasks.length} 个待执行（${owner}）` : `待执行（${owner}）`);
      return {
        owner,
        ownerKey: `ready:${readyTasks.length}`,
        roundNo,
        headline,
        dotCls: 'roster-dot',
        pillText: doneTasks.length > 0 ? '待继续' : '待执行',
        pillTone: 'info',
        stopLabel: '',
        stopTitle: '',
        canStop: false,
        cta: null,
        totalTasks,
      };
    }

    return {
      owner: 'Orca',
      ownerKey: 'idle',
      roundNo,
      headline: totalTasks > 0 ? `${totalTasks} 个任务` : '',
      dotCls: 'roster-dot',
      pillText: '',
      pillTone: 'info',
      stopLabel: '',
      stopTitle: '',
      canStop: false,
      cta: null,
      totalTasks,
    };
  }

  const IMPORTANT_UNREAD_STATES = new Set([
    'FAILED',
    'INTERRUPTED',
    'WAITING_APPROVAL',
    'WAITING_USER_INPUT',
    'SUCCEEDED',
  ]);
  const BURST_BREAK_EVENT_TYPES = new Set([
    'tool.started',
    'tool.finished',
    'task.question_requested',
    'task.question_answered',
    'task.question_resolved',
    'approval.requested',
    'approval.resolved',
    'task.updated',
  ]);

  function makeSubtaskKey(convId, runId, taskId) {
    return `${String(convId || '')}::${String(runId || '')}::${String(taskId || '')}`;
  }

  function createSidebarTreeUnreadStore({ maxEntries = 400, maxSeenEvents = 1200 } = {}) {
    const unreadByKey = new Map();
    const seenEventIds = new Set();

    const touchSeen = eventId => {
      if (!eventId) return false;
      if (seenEventIds.has(eventId)) return true;
      seenEventIds.add(eventId);
      if (seenEventIds.size > maxSeenEvents) {
        const oldest = seenEventIds.values().next().value;
        if (oldest !== undefined) seenEventIds.delete(oldest);
      }
      return false;
    };

    const getOrCreate = key => {
      let rec = unreadByKey.get(key);
      if (rec) {
        unreadByKey.delete(key);
        unreadByKey.set(key, rec);
        return rec;
      }
      rec = {
        replyCount: 0,
        questionCount: 0,
        stateCount: 0,
        total: 0,
        lastKind: '',
        lastSeq: 0,
        lastImportantState: '',
        inReplyBurst: false,
        touchedAt: Date.now(),
      };
      unreadByKey.set(key, rec);
      if (unreadByKey.size > maxEntries) {
        const oldestKey = unreadByKey.keys().next().value;
        if (oldestKey !== undefined) unreadByKey.delete(oldestKey);
      }
      return rec;
    };

    function recordLiveEvent(evt, { convId = '', runId = '', isReadingAtBottom = false, isReplay = false } = {}) {
      if (!evt || typeof evt !== 'object' || isReplay) return false;
      const taskId = typeof evt.taskId === 'string' ? evt.taskId : '';
      const effectiveRunId = String(evt.runId || runId || '');
      const effectiveConvId = String(convId || '');
      if (!taskId || !effectiveConvId) return false;

      if (evt.eventId && touchSeen(String(evt.eventId))) {
        return false;
      }

      const key = makeSubtaskKey(effectiveConvId, effectiveRunId, taskId);
      const type = String(evt.type || '');

      // Explicitly ignore noisy/non-conversational signals (tokens, heartbeats, session, artifacts, queue, pause request)
      if (
        type === 'usage.updated'
        || type === 'heartbeat'
        || type === 'session.opened'
        || type === 'artifact.created'
        || type === 'task.message_queued'
        || type === 'thought.delta'
        || type === 'task.control_pause_requested'
        || type === 'task.control_followup_queued'
      ) {
        return false;
      }

      if (type === 'task.control_resumed' || type === 'task.control_followup_delivered') {
        const existing = unreadByKey.get(key);
        if (existing) {
          existing.inReplyBurst = false;
          if (type === 'task.control_resumed') {
            existing.lastImportantState = 'RUNNING';
          }
        }
        return false;
      }

      if (type === 'task.control_paused') {
        if (isReadingAtBottom) {
          const existing = unreadByKey.get(key);
          if (existing) {
            existing.inReplyBurst = false;
            existing.lastImportantState = 'PAUSED';
          }
          return false;
        }
        const rec = getOrCreate(key);
        rec.inReplyBurst = false;
        if (rec.lastImportantState === 'PAUSED') return false;
        rec.lastImportantState = 'PAUSED';
        rec.stateCount += 1;
        rec.total = rec.replyCount + rec.questionCount + rec.stateCount;
        rec.lastKind = 'paused';
        if (Number(evt.seq) > rec.lastSeq) rec.lastSeq = Number(evt.seq) || rec.lastSeq;
        rec.touchedAt = Date.now();
        return true;
      }

      if (type === 'task.control_followup_failed') {
        if (isReadingAtBottom) return false;
        const rec = getOrCreate(key);
        rec.inReplyBurst = false;
        rec.stateCount += 1;
        rec.total = rec.replyCount + rec.questionCount + rec.stateCount;
        rec.lastKind = 'failed';
        if (Number(evt.seq) > rec.lastSeq) rec.lastSeq = Number(evt.seq) || rec.lastSeq;
        rec.touchedAt = Date.now();
        return true;
      }

      if (BURST_BREAK_EVENT_TYPES.has(type)) {
        const existing = unreadByKey.get(key);
        if (existing) existing.inReplyBurst = false;
      }

      if (type === 'tool.started' || type === 'tool.finished' || type === 'permission.auto_approved' || type === 'permission.denied') {
        return false;
      }

      if (isReadingAtBottom) {
        const existing = unreadByKey.get(key);
        if (existing) {
          existing.inReplyBurst = false;
          if (type === 'task.updated' && evt.payload?.state) {
            existing.lastImportantState = String(evt.payload.state);
          }
        }
        return false;
      }

      const seqNum = Number(evt.seq) || 0;

      if (type === 'message.delta') {
        const text = typeof evt.payload?.text === 'string' ? evt.payload.text : '';
        if (!text.trim()) return false;
        const rec = getOrCreate(key);
        if (rec.inReplyBurst) {
          if (seqNum > rec.lastSeq) rec.lastSeq = seqNum;
          rec.touchedAt = Date.now();
          return false;
        }
        rec.inReplyBurst = true;
        rec.replyCount += 1;
        rec.total = rec.replyCount + rec.questionCount + rec.stateCount;
        rec.lastKind = rec.questionCount > 0 ? 'question' : 'reply';
        if (seqNum > rec.lastSeq) rec.lastSeq = seqNum;
        rec.touchedAt = Date.now();
        return true;
      }

      if (type === 'task.question_requested') {
        const rec = getOrCreate(key);
        rec.inReplyBurst = false;
        rec.questionCount += 1;
        rec.lastImportantState = 'WAITING_USER_INPUT';
        rec.total = rec.replyCount + rec.questionCount + rec.stateCount;
        rec.lastKind = 'question';
        if (seqNum > rec.lastSeq) rec.lastSeq = seqNum;
        rec.touchedAt = Date.now();
        return true;
      }

      if (type === 'approval.requested') {
        const rec = getOrCreate(key);
        rec.inReplyBurst = false;
        rec.stateCount += 1;
        rec.lastImportantState = 'WAITING_APPROVAL';
        rec.total = rec.replyCount + rec.questionCount + rec.stateCount;
        rec.lastKind = 'approval';
        if (seqNum > rec.lastSeq) rec.lastSeq = seqNum;
        rec.touchedAt = Date.now();
        return true;
      }

      if (type === 'task.updated') {
        const nextState = String(evt.payload?.state || '');
        if (!IMPORTANT_UNREAD_STATES.has(nextState)) {
          const existing = unreadByKey.get(key);
          if (existing && nextState) {
            existing.lastImportantState = nextState;
            existing.inReplyBurst = false;
          }
          return false;
        }
        const rec = getOrCreate(key);
        rec.inReplyBurst = false;
        // Avoid duplicate unread counts for repeated identical states or immediately after question/approval events
        if (rec.lastImportantState === nextState) return false;
        rec.lastImportantState = nextState;
        rec.stateCount += 1;
        rec.total = rec.replyCount + rec.questionCount + rec.stateCount;
        rec.lastKind = nextState === 'FAILED' || nextState === 'INTERRUPTED'
          ? 'failed'
          : (nextState === 'WAITING_APPROVAL'
            ? 'approval'
            : (nextState === 'WAITING_USER_INPUT' ? 'question' : 'done'));
        if (seqNum > rec.lastSeq) rec.lastSeq = seqNum;
        rec.touchedAt = Date.now();
        return true;
      }

      return false;
    }

    function getTaskUnread(convId, runId, taskId) {
      if (!convId || !taskId) {
        return {
          total: 0,
          count: 0,
          replyCount: 0,
          questionCount: 0,
          stateCount: 0,
          lastKind: '',
          hasQuestion: false,
          hasApproval: false,
          hasImportantState: false,
        };
      }
      const key = makeSubtaskKey(convId, runId, taskId);
      const rec = unreadByKey.get(key);
      if (!rec || rec.total <= 0) {
        return {
          total: 0,
          count: 0,
          replyCount: 0,
          questionCount: 0,
          stateCount: 0,
          lastKind: '',
          hasQuestion: false,
          hasApproval: false,
          hasImportantState: false,
        };
      }
      return {
        total: rec.total,
        count: rec.total,
        replyCount: rec.replyCount,
        questionCount: rec.questionCount,
        stateCount: rec.stateCount,
        lastKind: rec.lastKind,
        hasQuestion: rec.questionCount > 0 || rec.lastKind === 'question',
        hasApproval: rec.lastKind === 'approval',
        hasImportantState: rec.stateCount > 0,
      };
    }

    function markTaskRead(convId, runId, taskId, { atBottom = false } = {}) {
      if (!atBottom || !convId || !taskId) return false;
      const key = makeSubtaskKey(convId, runId, taskId);
      const rec = unreadByKey.get(key);
      if (!rec) return false;
      const hadUnread = rec.total > 0;
      rec.replyCount = 0;
      rec.questionCount = 0;
      rec.stateCount = 0;
      rec.total = 0;
      rec.lastKind = '';
      rec.inReplyBurst = false;
      rec.touchedAt = Date.now();
      return hadUnread;
    }

    function summarizeConversationUnread(convId, plan = [], fallbackRunId = '') {
      const list = Array.isArray(plan) ? plan : [];
      let total = 0;
      let unreadTasks = 0;
      let priorityUnread = 0;
      let completedUnread = 0;
      let hasQuestion = false;
      let hasApproval = false;
      let hasImportantState = false;
      for (const task of list) {
        if (!task?.taskId) continue;
        const info = getTaskUnread(convId, task.runId || fallbackRunId, task.taskId);
        if (info.total <= 0) continue;
        total += info.total;
        unreadTasks += 1;
        const isDone = task.state === 'SUCCEEDED' || task.state === 'CANCELLED';
        if (isDone) completedUnread += info.total;
        else priorityUnread += info.total;
        if (info.hasQuestion) hasQuestion = true;
        if (info.hasApproval) hasApproval = true;
        if (info.hasImportantState) hasImportantState = true;
      }
      return { total, unreadTasks, priorityUnread, completedUnread, hasQuestion, hasApproval, hasImportantState };
    }

    function pruneConversation(convId) {
      if (!convId) return;
      const prefix = `${String(convId)}::`;
      for (const key of [...unreadByKey.keys()]) {
        if (key.startsWith(prefix)) unreadByKey.delete(key);
      }
    }

    function pruneTask(convId, runId, taskId) {
      if (!convId || !taskId) return;
      unreadByKey.delete(makeSubtaskKey(convId, runId, taskId));
    }

    return {
      recordLiveEvent,
      getTaskUnread,
      markTaskRead,
      summarizeConversationUnread,
      pruneConversation,
      pruneTask,
      clear: () => {
        unreadByKey.clear();
        seenEventIds.clear();
      },
      size: () => unreadByKey.size,
    };
  }

  function deriveSubtaskDisplayMeta(task, { unreadInfo = null, isReading = false } = {}) {
    const actorLabel = String(task?.roleName || task?.agent || task?.agentId || '子任务').trim();
    const shortTitle = deriveTaskActionLabel(task);
    const state = String(task?.state || 'READY');
    const isDone = state === 'SUCCEEDED' || state === 'CANCELLED';

    let statusTag = '待执行';
    let statusTone = 'muted';
    const pauseState = resolveTaskPauseState(task);
    const quotaWait = resolveTaskQuotaWait(task);
    if (pauseState === 'paused') {
      statusTag = '已暂停';
      statusTone = 'warn';
    } else if (pauseState === 'pause_requested') {
      statusTag = '已请求暂停';
      statusTone = 'warn';
    } else if (pauseState === 'resume_waiting_slot') {
      statusTag = '等待空位';
      statusTone = 'info';
    } else if (quotaWait) {
      const pres = buildQuotaWaitPresentation(quotaWait);
      statusTag = pres?.shortBadge || '等待额度';
      statusTone = pres?.badgeTone || 'warn';
    } else if (state === 'RUNNING' || state === 'WAITING_AGENT') {
      statusTag = '进行中';
      statusTone = 'info';
    } else if (state === 'CANCEL_REQUESTED') {
      statusTag = '停止中';
      statusTone = 'warn';
    } else if (state === 'WAITING_APPROVAL') {
      statusTag = '待审批';
      statusTone = 'warn';
    } else if (state === 'WAITING_USER_INPUT') {
      const answeredSlot = !task?.pendingQuestion && Boolean(task?.answeredWaitingSlotQuestion);
      statusTag = answeredSlot ? '等空位' : '待答复';
      statusTone = answeredSlot ? 'info' : 'warn';
    } else if (state === 'FAILED') {
      statusTag = '失败';
      statusTone = 'danger';
    } else if (state === 'INTERRUPTED') {
      statusTag = '已中断';
      statusTone = 'danger';
    } else if (state === 'SUCCEEDED') {
      statusTag = '已完成';
      statusTone = 'success';
    } else if (state === 'CANCELLED') {
      statusTag = '已取消';
      statusTone = 'muted';
    } else if (state === 'BLOCKED') {
      statusTag = '待依赖';
      statusTone = 'muted';
    }

    const unreadTotal = Number(unreadInfo?.total || 0);
    let unreadBadge = '';
    if (unreadTotal > 0) {
      if (unreadInfo?.questionCount > 0) unreadBadge = '新提问';
      else if (unreadTotal > 99) unreadBadge = '99+';
      else unreadBadge = String(unreadTotal);
    }

    return {
      actorLabel,
      shortTitle,
      statusTag,
      statusTone,
      stateLabel: statusTag,
      stateTone: statusTone,
      isDone,
      isReading: Boolean(isReading),
      unreadTotal,
      unreadBadge,
    };
  }

  root.SuperAgentSidebar = Object.freeze({
    SIDEBAR_GROUPS,
    isBlankUnsentDraft,
    deriveThreadTitle,
    deriveTaskActionLabel,
    deriveTaskActionVerb,
    getOrchestrationCompletionBlocker,
    deriveThreadState,
    deriveLiveRunProgress,
    deriveProjectFolderName,
    partitionSubtasks,
    groupAndSortThreads,
    countAttentionThreads,
    groupThreadsByProject,
    getConversationDeleteInfo,
    makeSubtaskKey,
    sanitizeQuotaWait,
    resolveTaskQuotaWait,
    formatQuotaResetLocalDateTime,
    formatQuotaRemaining,
    buildQuotaWaitPresentation,
    resolveTaskPauseState,
    createSidebarTreeUnreadStore,
    deriveSubtaskDisplayMeta,
  });
})(globalThis);
