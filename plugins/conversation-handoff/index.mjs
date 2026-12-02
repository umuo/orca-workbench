const TASK_STATE_LABELS = Object.freeze({
  CREATED: '已创建',
  BLOCKED: '等待依赖',
  READY: '待执行',
  RUNNING: '执行中',
  WAITING_APPROVAL: '待审批',
  WAITING_AGENT: '等待 Agent',
  SUCCEEDED: '已完成',
  FAILED: '执行失败',
  INTERRUPTED: '中断待核查',
  CANCEL_REQUESTED: '确认停止中',
  CANCELLED: '已取消',
});

const DECISION_LABELS = Object.freeze({
  pending: '待审批',
  approved: '已批准',
  rejected: '已拒绝',
  expired: '已过期',
});

function oneLine(text, max = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export async function executeCommand(commandId, context = {}) {
  if (commandId !== 'handoff') {
    throw new Error(`Unsupported command: ${commandId}`);
  }

  const conv = context.conversation || null;
  if (!conv || !conv.id) {
    throw new Error('请先选中或指定一条包含历史记录的会话再生成交接摘要。');
  }

  const tasks = Array.isArray(context.tasks) ? context.tasks : [];
  const approvals = Array.isArray(context.approvals) ? context.approvals : [];
  const git = context.git || { workspaces: [], commits: [] };
  const commits = Array.isArray(git.commits) ? git.commits : [];
  const workspaces = Array.isArray(git.workspaces) ? git.workspaces : [];

  const convTitle = oneLine(conv.title || conv.goal || '未命名会话', 80);
  const goalText = oneLine(conv.goal || conv.title || '（未记录明确目标）', 260);

  const lines = [
    `# 会话交接摘要：${convTitle}`,
    '',
    '## 目标',
    `- **核心目标**：${goalText}`,
    `- **会话 ID**：\`${conv.id}\``,
    `- **运行状态**：${conv.runStatus || 'DIRECT（直接对话）'}${conv.runId ? ` · Run \`${conv.runId}\`` : ''}`,
    `- **消息数**：${conv.messageCount ?? (conv.recentMessages?.length || 0)} 条`,
  ];

  if (context.args) {
    lines.push(`- **交接备注**：${oneLine(context.args, 200)}`);
  }

  lines.push('', '## 任务进展');
  if (tasks.length === 0) {
    lines.push('- 暂无拆解子任务（当前为直接对话或未创建 Run）。');
  } else {
    const counts = {
      done: tasks.filter(t => t.state === 'SUCCEEDED').length,
      running: tasks.filter(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state)).length,
      waitingApproval: tasks.filter(t => t.state === 'WAITING_APPROVAL').length,
      failed: tasks.filter(t => t.state === 'FAILED' || t.state === 'INTERRUPTED').length,
      pending: tasks.filter(t => ['CREATED', 'BLOCKED', 'READY'].includes(t.state)).length,
    };
    lines.push(
      `- 共 ${tasks.length} 项：已完成 ${counts.done} / 执行中 ${counts.running} / 待审批 ${counts.waitingApproval} / 异常 ${counts.failed} / 待执行 ${counts.pending}`,
    );
    for (const t of tasks) {
      const actor = t.roleName ? `@${t.roleName}` : (t.agent || t.agentId || 'Agent');
      const stateLabel = TASK_STATE_LABELS[t.state] || t.state;
      const keyTag = t.planKey ? `[${t.planKey}] ` : '';
      const acc = t.acceptanceState && t.acceptanceState !== 'pending' ? `（验收：${t.acceptanceState}）` : '';
      lines.push(`- ${keyTag}**${stateLabel}** · ${actor}：${oneLine(t.objective, 140)}${acc}`);
    }
  }

  lines.push('', '## 审批状态');
  if (approvals.length === 0) {
    lines.push('- 暂无审批记录。');
  } else {
    for (const ap of approvals) {
      const dec = DECISION_LABELS[ap.decision] || ap.decision || '未知';
      const branchMeta = ap.branch
        ? `（分支 \`${ap.branch}\`${ap.targetBranch ? ` → \`${ap.targetBranch}\`` : ''}）`
        : '';
      const commitMeta = ap.expectedHeadCommit ? ` · 目标提交 \`${String(ap.expectedHeadCommit).slice(0, 8)}\`` : '';
      lines.push(`- **${dec}** · ${oneLine(ap.title || ap.description, 100)}${branchMeta}${commitMeta}`);
    }
  }

  lines.push('', '## 分支与提交');
  if (commits.length === 0 && workspaces.length === 0) {
    lines.push('- 暂无关联分支或提交记录。');
  } else {
    for (const c of commits) {
      const branchTag = c.branch
        ? `\`${c.branch}\`${c.targetBranch ? ` → \`${c.targetBranch}\`` : ''}`
        : '（未标注分支）';
      const subj = c.subject ? ` — ${oneLine(c.subject, 80)}` : '';
      const diffSum = c.diffSummary ? `（${oneLine(c.diffSummary, 80)}）` : '';
      lines.push(`- \`${c.sha}\` · ${branchTag}${subj}${diffSum}`);
    }
    for (const ws of workspaces) {
      const alreadyListed = commits.some(c => c.sha === ws.headCommit && c.branch === ws.branch);
      if (alreadyListed && (!ws.conflicts || ws.conflicts.length === 0)) continue;
      const conflictNote = ws.conflicts?.length ? ` · 冲突文件：${ws.conflicts.join(', ')}` : '';
      lines.push(
        `- 工作区 ${ws.branch ? `\`${ws.branch}\`` : ws.id} [${ws.status}]${ws.headCommit ? ` head \`${ws.headCommit}\`` : ''}${conflictNote}`,
      );
    }
  }

  const nextActions = [];
  const pendingApprovals = approvals.filter(a => a.decision === 'pending');
  const failedTasks = tasks.filter(t => t.state === 'FAILED' || t.state === 'INTERRUPTED');
  const activeTasks = tasks.filter(t => ['RUNNING', 'WAITING_AGENT', 'READY', 'BLOCKED'].includes(t.state));
  if (pendingApprovals.length > 0) {
    nextActions.push(`优先核对并处理 ${pendingApprovals.length} 项待审批（${pendingApprovals.map(a => oneLine(a.title, 40)).join('、')}）。`);
  }
  if (failedTasks.length > 0) {
    nextActions.push(`排查 ${failedTasks.length} 项失败/中断任务，核查错误原因后决定重试或人工介入。`);
  }
  if (activeTasks.length > 0) {
    nextActions.push(`关注仍有 ${activeTasks.length} 项任务处于进行中或待执行状态。`);
  }
  if (nextActions.length === 0) {
    nextActions.push('当前会话无阻塞项，可基于上述上下文继续后续开发或发起独立验收。');
  }

  lines.push('', '## 交接建议');
  for (const act of nextActions) {
    lines.push(`- ${act}`);
  }

  return {
    title: `会话交接：${convTitle}`,
    summary: `${convTitle} · ${tasks.length} 项任务 · ${approvals.length} 项审批 · ${commits.length} 条提交`,
    markdown: lines.join('\n'),
  };
}
