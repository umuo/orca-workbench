export const BOARD_COLUMNS = Object.freeze([
  { id: 'todo', label: '待办', emptyText: '暂无待办任务' },
  { id: 'running', label: '执行中', emptyText: '暂无执行中任务' },
  { id: 'attention', label: '等我处理', emptyText: '暂无待处理或异常任务' },
  { id: 'done', label: '已完成', emptyText: '暂无已完成任务' },
]);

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

function deriveWaitingSummary(waitingItems, tasks) {
  const testItem = waitingItems.find(w => w.kind === 'test');
  if (testItem) return testItem.label;
  const activeTask = tasks.find(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state));
  if (activeTask) return deriveRunningAction(activeTask);
  if (waitingItems[0]?.label) return waitingItems[0].label;
  return '';
}

function computeSubtaskProgress(tasks) {
  if (!Array.isArray(tasks) || tasks.length <= 1) return null;
  let succeeded = 0;
  let running = 0;
  let failed = 0;
  let pending = 0;
  for (const t of tasks) {
    const st = t?.state || 'CREATED';
    if (st === 'SUCCEEDED') succeeded += 1;
    else if (st === 'CANCELLED') succeeded += 1;
    else if (['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(st)) running += 1;
    else if (['FAILED', 'INTERRUPTED', 'WAITING_APPROVAL'].includes(st)) failed += 1;
    else pending += 1;
  }
  const total = tasks.length;
  return {
    total,
    succeeded,
    running,
    failed,
    pending,
    pct: total > 0 ? Math.round((succeeded / total) * 100) : 0,
  };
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
    isAgentReview: false,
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
      return {
        ...wfBase,
        column: 'done',
        badgeText: wf.phase === 'stopped' ? '已停止' : (wfRound > 1 ? `已验收通过 · 共 ${wfRound} 轮` : '已验收通过'),
        badgeTone: wf.phase === 'stopped' ? 'neutral' : 'success',
        actionText: wf.phase === 'stopped'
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

    if (wf.phase === 'waiting_user_input') {
      return {
        ...wfBase,
        column: 'attention',
        priorityScore: 450,
        badgeText: `第 ${wfRound} 轮 · 等待你回复`,
        badgeTone: 'warn',
        isHumanAcceptance: false,
        attentionReason: oneLine(wf.pendingQuestion || `主导者 (${leadName}) 向你提问`, 80),
        primaryActionLabel: '前往回复',
        openHandoff: false,
        targetRoundNo: wfRound,
        actionText: oneLine(wf.pendingQuestion || wfNext || '等待你的回复继续协作', 110),
      };
    }

    if (wf.phase === 'waiting_user_confirmation') {
      return {
        ...wfBase,
        column: 'attention',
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

    if (wf.paused) {
      return {
        ...wfBase,
        column: 'attention',
        priorityScore: 220,
        badgeText: `第 ${wfRound} 轮 · 已暂停`,
        badgeTone: 'warn',
        attentionReason: oneLine(wf.pauseReason || '流程已暂停', 80),
        primaryActionLabel: '查看并恢复',
        openHandoff: false,
        targetRoundNo: wfRound,
        actionText: oneLine(wf.pauseReason || wfNext || '流程已暂停', 110),
      };
    }

    const isLeadReviewStage = ['lead_reviewing', 'verifying', 'handoff_ready'].includes(wf.phase);
    const isLeadPlanStage = wf.phase === 'lead_planning' || wf.phase === 'starting';
    const isVerifying = isLeadReviewStage || isLeadPlanStage;
    const priorFailedCount = Number(wf.priorFailedCount || 0);
    const activeBadge = isLeadReviewStage
      ? `第 ${wfRound} 轮 · 主导者 (${leadName}) 检查`
      : (isLeadPlanStage
          ? `第 ${wfRound} 轮 · 主导者 (${leadName}) 规划`
          : `第 ${wfRound} 轮 · 施工方 (${builderName})`);

    let activeAction = '';
    if (isVerifying) {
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
      badgeTone: 'info',
      actionText: activeAction,
      isAgentReview: isVerifying,
    };
  }

  // 1. Explicit pending approval (Git merge approval or tool permission) takes priority over acceptance
  const pendingApproval = work?.pendingApproval || null;
  if (pendingApproval || roundTasks.some(t => t.state === 'WAITING_APPROVAL')) {
    const isMerge = pendingApproval?.kind === 'git_merge';
    return {
      ...baseCard,
      column: 'attention',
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

  // 2. Failures or interruptions on current round
  const failedTasks = roundTasks.filter(t => t.state === 'FAILED' || t.state === 'INTERRUPTED');
  if (failedTasks.length > 0) {
    const hasInterrupted = failedTasks.some(t => t.state === 'INTERRUPTED');
    const firstFailed = failedTasks[0];
    return {
      ...baseCard,
      column: 'attention',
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

  // 3. Running tests or active/unfinished subtasks: keep out of done/待验收 and list concrete waiting items
  const hasActiveTests = activeTests.length > 0;
  const hasRunningTask = roundTasks.some(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state));
  const hasPendingTask = roundTasks.some(t => ['CREATED', 'READY', 'BLOCKED'].includes(t.state));
  const hasDoneTask = roundTasks.some(t => t.state === 'SUCCEEDED');

  if (hasActiveTests || hasRunningTask || (hasPendingTask && hasDoneTask)) {
    const badgeText = hasActiveTests && !hasRunningTask
      ? (roundCount > 1 ? `第 ${latestRoundNo} 轮 · 运行测试中` : '运行测试中')
      : (roundCount > 1 ? `第 ${latestRoundNo} 轮` : '');
    return {
      ...baseCard,
      column: 'running',
      priorityScore: 300,
      badgeText,
      badgeTone: 'info',
      isAgentReview: roundTasks.some(t => ['RUNNING', 'WAITING_AGENT'].includes(t.state) && t.kind === 'review'),
      actionText: deriveWaitingSummary(waitingItems, roundTasks),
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
      priorityScore: 260,
      badgeText: `第 ${latestRoundNo} 轮 · 需要修改`,
      badgeTone: 'warn',
      isHumanAcceptance: true,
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
    isAgentReview: isReview,
    isFailure: false,
    pendingApproval: pendingAp,
    pendingApprovalId: pendingAp?.id || null,
    priorityScore: 100,
  };

  if (hasPendingApproval) {
    return {
      ...baseCard,
      column: 'attention',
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

  if (state === 'FAILED' || state === 'INTERRUPTED') {
    const isInterrupted = state === 'INTERRUPTED';
    return {
      ...baseCard,
      column: 'attention',
      priorityScore: 400,
      badgeText: isInterrupted ? '中断待核查' : '执行失败',
      badgeTone: 'danger',
      isHumanApproval: false,
      isAgentReview: isReview,
      isFailure: true,
      pendingApprovalId: null,
      actionText: deriveFailureAction(task, isInterrupted),
    };
  }

  if (state === 'RUNNING' || state === 'WAITING_AGENT' || state === 'CANCEL_REQUESTED') {
    let badgeText = '';
    let badgeTone = 'info';
    if (state === 'CANCEL_REQUESTED') {
      badgeText = '确认停止中';
      badgeTone = 'warn';
    } else if (isReview) {
      badgeText = 'Agent 审查';
      badgeTone = 'info';
    } else if (state === 'WAITING_AGENT') {
      badgeText = '等待 Agent';
    }
    return {
      ...baseCard,
      column: 'running',
      priorityScore: state === 'CANCEL_REQUESTED' ? 350 : 300,
      badgeText,
      badgeTone,
      isHumanApproval: false,
      isAgentReview: isReview,
      isFailure: false,
      pendingApprovalId: null,
      actionText: deriveRunningAction(task),
    };
  }

  if (activeTests.length > 0 && state !== 'CANCELLED') {
    return {
      ...baseCard,
      column: 'running',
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
    attention: 0,
    done: 0,
    todayDone: 0,
  };
  const agentMap = new Map();
  for (const card of scopedCards) {
    summary[card.column] += 1;
    if (card.column === 'done' && isSameLocalDay(card.endedAtMs ?? card.updatedAtMs ?? card.createdAtMs, nowMs)) {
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
