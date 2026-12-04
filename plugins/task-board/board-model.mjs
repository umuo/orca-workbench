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
  const primaryTaskId = latestRound?.primaryTaskId || primaryTask?.taskId || work.latestRunId;
  const conversationTitle = cleanConversationTitle(work?.conversationTitle, work?.conversationManualTitle);
  const objectiveText = oneLine(work?.goal || primaryTask?.objective || '工程交付工作', 180);
  const actorText = primaryTask ? formatActorText(primaryTask) : 'Orca';
  const roundCount = Number(work?.roundCount || rounds.length || 1);
  const latestRoundNo = Number(work?.latestRoundNo || latestRound?.roundNo || 1);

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
    objectiveText,
    actorText,
    kindLabel: roundCount > 1 ? `第 ${latestRoundNo}/${roundCount} 轮` : '工程交付',
    state: latestRound?.status || currentDelivery?.acceptanceStatus || 'ACTIVE',
    roundCount,
    latestRoundNo,
    rounds,
    waitingItems,
    activeTests,
    latestDelivery,
    latestDeliveryId: latestDelivery?.id || null,
    acceptanceStatus: latestDelivery?.acceptanceStatus || null,
    workflowMode: work?.workflowSession?.mode || work?.workflowMode || null,
    workflowPhase: work?.workflowSession?.phase || null,
    workflowPaused: Boolean(work?.workflowSession?.paused),
    workflowOwner: work?.workflowSession?.ownerLabel || null,
    workflowNextStep: work?.workflowSession?.nextStep || null,
    handoffs: work?.handoffs || [],
    isHumanApproval: false,
    isHumanAcceptance: false,
    isAgentReview: false,
    isFailure: false,
    pendingApprovalId: null,
  };

  // Dedicated classification for generic Duo workflow mode: 「主导者 · 施工方」
  const wf = work?.workflowSession || null;
  if (wf && (wf.mode === 'duo' || wf.mode === 'agy_codex_accept')) {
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
    const activeTask = roundTasks.find(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state)) || null;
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
export function classifyTaskCard(task) {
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
  const isLatestRun = task?.isLatestRun !== false;
  const runGoal = oneLine(task?.runGoal || '', 80);
  const baseCard = {
    cardKey: task.taskId,
    isWorkCard: false,
    workId: task.workId || task.runId,
    taskId: task.taskId,
    runId: task.runId,
    runGoal,
    isLatestRun,
    conversationId: task.conversationId,
    conversationTitle,
    objectiveText,
    actorText,
    kindLabel,
    state,
    roundCount: 1,
    latestRoundNo: Number(task?.deliveryRound || 1),
    rounds: [],
    waitingItems,
    activeTests,
    latestDelivery: null,
    latestDeliveryId: null,
    acceptanceStatus: null,
    isHumanApproval: false,
    isHumanAcceptance: false,
    isAgentReview: isReview,
    isFailure: false,
    pendingApprovalId: null,
  };

  if (hasPendingApproval) {
    return {
      ...baseCard,
      column: 'attention',
      badgeText: '人工审批',
      badgeTone: 'warn',
      isHumanApproval: true,
      isAgentReview: false,
      isFailure: false,
      pendingApprovalId: task?.pendingApproval?.id || null,
      actionText: deriveApprovalAction(task),
    };
  }

  if (state === 'FAILED' || state === 'INTERRUPTED') {
    const isInterrupted = state === 'INTERRUPTED';
    return {
      ...baseCard,
      column: 'attention',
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
    const actionText = state === 'BLOCKED'
      ? '等待前置依赖任务完成'
      : (isReview ? '等待 Agent 开始独立审查' : '等待调度执行');
    return {
      ...baseCard,
      column: 'todo',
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

/**
 * Builds deduplicated column & swimlane view model from host task snapshot.
 */
export function buildBoardViewModel(snapshot, { scope = 'project', activeConversationId = null, swimlane = false } = {}) {
  const rawTasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const rawWorks = Array.isArray(snapshot?.works) ? snapshot.works : [];
  const rawConvs = Array.isArray(snapshot?.conversations) ? snapshot.conversations : [];
  const convOrder = new Map(rawConvs.map((c, idx) => [c.id, idx]));

  const columns = emptyColumnMap();
  const laneMap = new Map();
  let totalCount = 0;

  const pushCard = card => {
    columns[card.column].push(card);
    totalCount += 1;
    if (swimlane) {
      const convId = card.conversationId || 'unknown';
      let lane = laneMap.get(convId);
      if (!lane) {
        lane = {
          conversationId: convId,
          conversationTitle: card.conversationTitle,
          totalCount: 0,
          columns: emptyColumnMap(),
        };
        laneMap.set(convId, lane);
      }
      lane.columns[card.column].push(card);
      lane.totalCount += 1;
    }
  };

  // Consolidate multi-round or delivered works into ONE card preserving full round history.
  // Single-round works without any delivery stay as individual task cards (full compatibility with existing task-board workflows).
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
      pushCard(classifyWorkCard(work));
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
    pushCard(classifyTaskCard(task));
  }

  const swimlanes = swimlane
    ? [...laneMap.values()].sort((a, b) => {
        const ia = convOrder.has(a.conversationId) ? convOrder.get(a.conversationId) : 9999;
        const ib = convOrder.has(b.conversationId) ? convOrder.get(b.conversationId) : 9999;
        return ia - ib;
      })
    : [];

  return {
    totalCount,
    columns,
    swimlanes,
  };
}
