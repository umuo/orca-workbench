/**
 * Desktop Notifications & macOS Dock Badge coordinator (Stage 1).
 * Pure, Electron-independent orchestration so unit/integration tests can verify
 * dedupe, focus gating, navigation targets, and Dock badge computation cleanly.
 */
export function createNotificationCoordinator({
  isWindowFocused = () => false,
  isNotificationSupported = () => false,
  showNotification = () => {},
  setDockBadge = () => {},
  getSettings = () => ({}),
  getAttentionCount = () => 0,
  getRunContext = () => ({}),
  onNavigate = () => {},
  isSuppressed = () => false,
  dedupeTtlMs = 8000,
  badgeDebounceMs = 80,
} = {}) {
  const recentKeys = new Map();
  const history = [];
  let lastBadge = null;
  let badgeTimer = null;
  let disposed = false;

  const badgeTriggerEvents = new Set([
    'approval.requested',
    'approval.resolved',
    'task.question_requested',
    'task.question_answered',
    'task.question_resolved',
    'direct.approval_requested',
    'direct.approval_resolved',
    'delivery.updated',
    'task.created',
    'task.updated',
    'run.updated',
    'workflow.updated',
    'conversation.deleted',
    'settings.updated',
  ]);

  function trimDedupe(nowMs) {
    for (const [k, ts] of recentKeys.entries()) {
      if (nowMs - ts > dedupeTtlMs) recentKeys.delete(k);
    }
  }

  function recordEntry(entry) {
    history.push(entry);
    if (history.length > 20) history.shift();
  }

  function syncDockBadgeNow() {
    if (disposed) return '';
    if (badgeTimer) {
      clearTimeout(badgeTimer);
      badgeTimer = null;
    }
    const settings = getSettings() || {};
    const count = settings.dockBadgeEnabled !== false
      ? Math.max(0, Number(getAttentionCount() || 0) || 0)
      : 0;
    const text = count > 0 ? String(count) : '';
    if (text !== lastBadge) {
      lastBadge = text;
      try { setDockBadge(text); } catch {}
    }
    return text;
  }

  function scheduleDockBadgeSync() {
    if (disposed || badgeTimer) return;
    if (badgeDebounceMs <= 0) {
      syncDockBadgeNow();
      return;
    }
    badgeTimer = setTimeout(() => {
      badgeTimer = null;
      syncDockBadgeNow();
    }, badgeDebounceMs);
    badgeTimer.unref?.();
  }

  function buildNotificationDescriptor(evt) {
    if (!evt || typeof evt !== 'object') return null;
    const runCtx = evt.runId ? (getRunContext(evt.runId) || {}) : {};
    const convId = evt.conversationId || runCtx.conversationId || null;
    const goalText = typeof runCtx.goal === 'string' ? runCtx.goal.trim() : '';

    if (evt.type === 'approval.requested' || evt.type === 'direct.approval_requested') {
      const ap = evt.payload?.approval || evt.payload || {};
      const hardRedline = Boolean(ap.hardRedline ?? ap.payload?.hardRedline);
      return {
        kind: evt.type,
        dedupeKey: `ap:${ap.id || evt.taskId || evt.runId || convId || 'direct'}`,
        title: hardRedline ? '⚠️ 安全硬红线审批' : '需要人工审批',
        body: String(ap.title || goalText || '有一项操作等待你的批准').slice(0, 180),
        navigate: {
          kind: 'approval',
          conversationId: convId,
          runId: evt.runId || ap.runId || null,
          taskId: evt.taskId || ap.taskId || null,
          approvalId: ap.id || null,
        },
      };
    }

    if (evt.type === 'delivery.updated') {
      const delivery = evt.payload?.delivery || null;
      const status = evt.payload?.status || delivery?.acceptanceStatus;
      if (status !== 'pending') return null;
      const deliveryId = evt.payload?.deliveryId || delivery?.id || null;
      return {
        kind: 'delivery.pending',
        dedupeKey: `del:${deliveryId || evt.runId || convId}`,
        title: '交付就绪，等你验收',
        body: String(delivery?.summary || goalText || '子任务与检查已就绪，请核对交付内容').slice(0, 180),
        navigate: {
          kind: 'delivery',
          conversationId: convId,
          runId: evt.runId || delivery?.runId || null,
          deliveryId,
        },
      };
    }

    if (evt.type === 'run.updated' && evt.payload?.status === 'COMPLETED') {
      return {
        kind: 'run.completed',
        dedupeKey: `run-done:${evt.runId || convId}`,
        title: '任务已完成',
        body: String(goalText || '已自动完成交付归档').slice(0, 180),
        navigate: {
          kind: 'conversation',
          conversationId: convId,
          runId: evt.runId || null,
        },
      };
    }

    if (evt.type === 'workflow.updated') {
      const wf = evt.payload?.workflowSession || evt.payload || {};
      const phase = evt.payload?.phase ?? wf.phase;
      const pauseReason = evt.payload?.pauseReason ?? wf.pauseReason;
      const workId = evt.payload?.workId ?? wf.workId ?? null;
      const wfConvId = convId || wf.conversationId || null;
      const wfRunId = evt.runId || evt.payload?.currentRunId || wf.currentRunId || null;
      const wfGoal = String(wf.originalGoal || goalText || '').trim();

      if (phase === 'completed') {
        return {
          kind: 'workflow.completed',
          dedupeKey: `wf-done:${workId || wfRunId}`,
          title: '双 Agent 协作已完成',
          body: String(wfGoal || '主导者验收通过并完成交付').slice(0, 180),
          navigate: { kind: 'conversation', conversationId: wfConvId, runId: wfRunId },
        };
      }
      if (phase === 'waiting_user_input') {
        return {
          kind: 'workflow.question',
          dedupeKey: `wf-ask:${workId || wfRunId}`,
          title: '双 Agent 协作等待回复',
          body: String(wf.pendingQuestion || wfGoal || '主导者向你提出了需要确认的问题').slice(0, 180),
          navigate: { kind: 'conversation', conversationId: wfConvId, runId: wfRunId },
        };
      }
      if (
        (phase === 'paused' && ['no_progress', 'lead_protocol_error'].includes(pauseReason)) ||
        phase === 'max_rounds_reached'
      ) {
        return {
          kind: 'workflow.paused',
          dedupeKey: `wf-pause:${workId || wfRunId}:${phase}`,
          title: '双 Agent 协作已暂停待确认',
          body: String(pauseReason || wfGoal || '协作达到检查条件，等待你的指示').slice(0, 180),
          navigate: { kind: 'conversation', conversationId: wfConvId, runId: wfRunId },
        };
      }
      return null;
    }

    if (evt.type === 'task.question_requested') {
      const q = evt.payload || {};
      return {
        kind: 'task.question',
        dedupeKey: `task-q:${q.questionId || evt.taskId || evt.runId}`,
        title: '协作任务等待你的答复',
        body: String(q.question || goalText || '执行任务提出了一个需要你确认的问题').slice(0, 180),
        navigate: {
          kind: 'task',
          conversationId: convId || q.conversationId || null,
          runId: evt.runId || q.runId || null,
          taskId: evt.taskId || q.taskId || null,
        },
      };
    }

    if (evt.type === 'task.updated' && ['FAILED', 'INTERRUPTED'].includes(evt.payload?.state)) {
      const st = evt.payload.state;
      return {
        kind: `task.${st.toLowerCase()}`,
        dedupeKey: `task-fail:${evt.taskId || evt.runId}:${st}`,
        title: st === 'FAILED' ? '任务执行失败' : '任务执行中断',
        body: String(evt.payload?.waitingReason || goalText || '请查看日志并决定是否重试').slice(0, 180),
        navigate: {
          kind: 'task',
          conversationId: convId,
          runId: evt.runId || null,
          taskId: evt.taskId || null,
        },
      };
    }

    return null;
  }

  function handleRuntimeEvent(evt) {
    if (disposed || !evt || typeof evt !== 'object') return { notified: false, reason: 'ignored' };
    if (badgeTriggerEvents.has(evt.type)) {
      scheduleDockBadgeSync();
    }

    const desc = buildNotificationDescriptor(evt);
    if (!desc) return { notified: false, reason: 'not_notifiable' };

    const nowMs = Date.now();
    trimDedupe(nowMs);
    if (recentKeys.has(desc.dedupeKey)) {
      return { notified: false, reason: 'deduped', descriptor: desc };
    }
    recentKeys.set(desc.dedupeKey, nowMs);

    const settings = getSettings() || {};
    let delivered = false;
    let suppressedReason = null;

    if (settings.desktopNotifications === false) {
      suppressedReason = 'disabled_by_setting';
    } else if (settings.notifyOnlyWhenUnfocused !== false && isWindowFocused()) {
      suppressedReason = 'window_focused';
    } else if (isSuppressed()) {
      suppressedReason = 'suppressed_env';
    } else if (!isNotificationSupported()) {
      suppressedReason = 'unsupported';
    } else {
      delivered = true;
      try {
        showNotification({
          title: desc.title,
          body: desc.body,
          navigate: desc.navigate,
          onClick: () => {
            try { onNavigate(desc.navigate); } catch {}
          },
        });
      } catch {
        delivered = false;
        suppressedReason = 'show_failed';
      }
    }

    recordEntry({
      ts: new Date(nowMs).toISOString(),
      kind: desc.kind,
      title: desc.title,
      body: desc.body,
      navigate: desc.navigate,
      delivered,
      suppressedReason,
    });

    return { notified: delivered, reason: suppressedReason, descriptor: desc };
  }

  function getState() {
    return {
      badgeCount: lastBadge ? Number(lastBadge) || 0 : 0,
      lastBadge: lastBadge ?? '',
      history: [...history],
    };
  }

  function dispose() {
    disposed = true;
    if (badgeTimer) {
      clearTimeout(badgeTimer);
      badgeTimer = null;
    }
  }

  return {
    handleRuntimeEvent,
    syncDockBadgeNow,
    scheduleDockBadgeSync,
    getState,
    dispose,
  };
}
