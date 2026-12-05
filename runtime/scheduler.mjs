import { Cron } from 'croner';

export function validateCronExpression(expr) {
  const raw = typeof expr === 'string' ? expr.trim() : '';
  if (!raw || raw.length > 120) {
    return { valid: false, nextRuns: [], error: 'Cron 表达式不能为空且不能超过 120 字符' };
  }
  try {
    const job = new Cron(raw, { paused: true });
    const runs = job.nextRuns(3).map(d => d.toISOString());
    job.stop();
    if (!runs.length) {
      return { valid: false, nextRuns: [], error: '该 Cron 表达式未来无触发时间' };
    }
    return { valid: true, nextRuns: runs, error: null };
  } catch (err) {
    return { valid: false, nextRuns: [], error: err?.message || 'Cron 表达式格式无效' };
  }
}

export function createTaskScheduler({
  store,
  onTriggerTask,
  logger = null,
  disabled = false,
  onUpdated = null,
}) {
  const activeJobs = new Map(); // taskId -> Cron
  const runningTaskIds = new Set();

  function computeNextRunAt(cronExpr) {
    const check = validateCronExpression(cronExpr);
    return check.valid && check.nextRuns[0] ? check.nextRuns[0] : null;
  }

  async function executeTask(taskId, { trigger = 'cron' } = {}) {
    const task = store.getScheduledTask(taskId);
    if (!task) return { ok: false, reason: 'NOT_FOUND' };
    if (trigger === 'cron' && !task.enabled) return { ok: false, reason: 'DISABLED' };
    if (runningTaskIds.has(taskId)) return { ok: false, reason: 'ALREADY_RUNNING' };

    runningTaskIds.add(taskId);
    const startedIso = new Date().toISOString();
    const nextRunAt = computeNextRunAt(task.cronExpr);
    store.recordScheduledTaskRun(taskId, {
      lastRunAt: startedIso,
      lastRunStatus: 'running',
      lastRunId: task.lastRunId || null,
      lastError: null,
      nextRunAt,
    });
    onUpdated?.({ type: 'started', taskId });

    try {
      const result = await onTriggerTask?.(task, { trigger });
      const status = result?.error ? 'failed' : 'succeeded';
      const updated = store.recordScheduledTaskRun(taskId, {
        lastRunAt: startedIso,
        lastRunStatus: status,
        lastRunId: result?.runId || null,
        lastError: result?.error ? String(result.error).slice(0, 400) : null,
        nextRunAt: computeNextRunAt(task.cronExpr),
      });
      onUpdated?.({ type: 'finished', taskId, status, runId: result?.runId || null });
      return { ok: status === 'succeeded', task: updated, result };
    } catch (err) {
      const msg = err?.message || '定时任务触发失败';
      logger?.warn?.(`Scheduled task ${taskId} failed: ${msg}`);
      const updated = store.recordScheduledTaskRun(taskId, {
        lastRunAt: startedIso,
        lastRunStatus: 'failed',
        lastRunId: null,
        lastError: String(msg).slice(0, 400),
        nextRunAt: computeNextRunAt(task.cronExpr),
      });
      onUpdated?.({ type: 'failed', taskId, error: msg });
      return { ok: false, task: updated, error: msg };
    } finally {
      runningTaskIds.delete(taskId);
    }
  }

  function stopAllJobs() {
    for (const job of activeJobs.values()) {
      try { job.stop(); } catch {}
    }
    activeJobs.clear();
  }

  function syncAll() {
    stopAllJobs();
    const tasks = store.listScheduledTasks();
    for (const task of tasks) {
      if (!task.enabled) continue;
      const check = validateCronExpression(task.cronExpr);
      if (!check.valid) {
        logger?.warn?.(`Skipping invalid cron expression for scheduled task ${task.id}: ${task.cronExpr}`);
        continue;
      }
      const nextRunAt = check.nextRuns[0] || null;
      if (nextRunAt && nextRunAt !== task.nextRunAt) {
        try {
          store.recordScheduledTaskRun(task.id, {
            lastRunAt: task.lastRunAt,
            lastRunStatus: task.lastRunStatus,
            lastRunId: task.lastRunId,
            lastError: task.lastError,
            nextRunAt,
          });
        } catch {}
      }
      if (!disabled) {
        const job = new Cron(task.cronExpr, { protect: true }, () => {
          void executeTask(task.id, { trigger: 'cron' });
        });
        activeJobs.set(task.id, job);
      }
    }
    return { activeCount: activeJobs.size, totalCount: tasks.length };
  }

  async function runNow(taskId) {
    return executeTask(taskId, { trigger: 'manual' });
  }

  function dispose() {
    stopAllJobs();
  }

  try {
    syncAll();
  } catch (err) {
    logger?.warn?.(`Scheduler initial sync failed: ${err?.message || err}`);
  }

  return {
    syncAll,
    runNow,
    dispose,
    getActiveCount: () => activeJobs.size,
  };
}
