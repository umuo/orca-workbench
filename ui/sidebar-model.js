(function attachSidebarModel(root) {
  const SIDEBAR_GROUPS = Object.freeze([
    { id: 'attention', label: '需要处理' },
    { id: 'active', label: '进行中' },
    { id: 'recent', label: '最近对话' },
  ]);

  const RUNNING_TASK_STATES = new Set(['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED']);
  const PRIORITY_BUCKETS = Object.freeze({
    WAITING_APPROVAL: 0,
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
    const toolName = String(task?.latestTool || '');
    const objLabel = deriveTaskActionLabel(task);
    if (TEST_TOOL_RE.test(toolName) || TEST_OBJ_RE.test(objLabel)) {
      return '正在跑测试';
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

  function deriveThreadState(draft, { replyingIds = new Set() } = {}) {
    const plan = Array.isArray(draft?.plan) ? draft.plan : [];
    const approvals = Array.isArray(draft?.approvals) ? draft.approvals : [];
    const pendingApprovals = approvals.filter(a => a?.decision === 'pending');
    const runningTasks = plan.filter(t => RUNNING_TASK_STATES.has(t?.state));
    const waitingApprovalTasks = plan.filter(t => t?.state === 'WAITING_APPROVAL');
    const failedTasks = plan.filter(t => t?.state === 'FAILED' || t?.state === 'INTERRUPTED');
    const isReplying = Boolean(
      (draft?.id && replyingIds && typeof replyingIds.has === 'function' && replyingIds.has(draft.id)) ||
      draft?.isReplying,
    );
    const title = deriveThreadTitle(draft);

    // Priority 1: Needs Attention ("需要处理") — even if agents are still running
    if (pendingApprovals.length > 0 || waitingApprovalTasks.length > 0) {
      return {
        group: 'attention',
        title,
        subtitle: deriveAttentionSubtitle(pendingApprovals, waitingApprovalTasks),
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
        subtitle,
        dot: 'failed',
        badge: '需处理',
        badgeTone: 'danger',
        hasTasks: plan.length > 0,
        runningCount: runningTasks.length,
        pendingApprovalCount: 0,
      };
    }

    // Priority 2: Active ("进行中")
    if (runningTasks.length > 0) {
      let subtitle;
      if (runningTasks.length === 1) {
        const t = runningTasks[0];
        const actor = t.roleName || t.agent || '';
        const verb = deriveTaskActionVerb(t);
        subtitle = actor ? `${actor}${verb}` : verb;
      } else {
        const primary = runningTasks.find(t => deriveTaskActionVerb(t) === '正在跑测试') || runningTasks[0];
        subtitle = `${deriveTaskActionVerb(primary)} · 另有 ${runningTasks.length - 1} 项进行中`;
      }
      return {
        group: 'active',
        title,
        subtitle,
        dot: 'running pulse',
        badge: '',
        badgeTone: '',
        hasTasks: true,
        runningCount: runningTasks.length,
        pendingApprovalCount: 0,
      };
    }

    if (isReplying) {
      return {
        group: 'active',
        title,
        subtitle: plan.length === 0 ? '正在回复' : '正在协调任务',
        dot: 'running pulse',
        badge: '',
        badgeTone: '',
        hasTasks: plan.length > 0,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    const queuedCount = plan.filter(t => t?.state === 'READY' || t?.state === 'BLOCKED').length;
    if (draft?.runStatus === 'RUNNING' && queuedCount > 0) {
      return {
        group: 'active',
        title,
        subtitle: `${queuedCount} 项任务准备执行`,
        dot: 'running pulse',
        badge: '',
        badgeTone: '',
        hasTasks: true,
        runningCount: 0,
        pendingApprovalCount: 0,
      };
    }

    // Priority 3: Recent Conversations ("最近对话")
    let subtitle;
    if (plan.length > 0) {
      const done = plan.filter(t => t?.state === 'SUCCEEDED').length;
      subtitle = done === plan.length ? `已完成 ${plan.length} 项任务` : `已完成 ${done}/${plan.length} 项任务`;
    } else if (Array.isArray(draft?.messages) && draft.messages.length > 0) {
      const turns = Math.max(1, Math.ceil(draft.messages.length / 2));
      subtitle = `${turns} 轮对话`;
    } else {
      subtitle = String(draft?.body || '').trim() ? '草稿未发送' : '空白对话';
    }

    return {
      group: 'recent',
      title,
      subtitle,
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

  function groupAndSortThreads(drafts, { query = '', replyingIds = new Set(), previousGroupOrder = null } = {}) {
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

  root.SuperAgentSidebar = Object.freeze({
    SIDEBAR_GROUPS,
    deriveThreadTitle,
    deriveTaskActionLabel,
    deriveTaskActionVerb,
    deriveThreadState,
    partitionSubtasks,
    groupAndSortThreads,
    getConversationDeleteInfo,
  });
})(globalThis);
