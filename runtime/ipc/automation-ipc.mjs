import { discoverProjectInstructionFiles } from '../project-memory.mjs';
import { validateCronExpression } from '../scheduler.mjs';

export function registerAutomationIpc({
  handle,
  store,
  scheduler,
  getActiveProjectRoot,
  emitAutomationUpdated,
}) {
  // ===== Project Memory & Rules IPC =====
  handle('memory:list', (opts = {}) => {
    const projectRoot = typeof opts?.projectRoot === 'string' && opts.projectRoot.trim()
      ? opts.projectRoot.trim()
      : (getActiveProjectRoot?.() || '');
    return {
      projectRoot,
      entries: store.listProjectMemory(projectRoot),
      discoveredFiles: discoverProjectInstructionFiles(projectRoot),
      previewPrompt: store.getEffectiveProjectMemoryPrompt(projectRoot),
    };
  });

  handle('memory:save', entry => {
    const safe = entry && typeof entry === 'object' ? { ...entry } : {};
    if (safe.projectRoot === undefined) {
      safe.projectRoot = getActiveProjectRoot?.() || '';
    }
    const saved = store.saveProjectMemory(safe);
    emitAutomationUpdated?.({ kind: 'memory', action: 'save', id: saved.id });
    return saved;
  });

  handle('memory:delete', id => {
    const res = store.deleteProjectMemory(id);
    emitAutomationUpdated?.({ kind: 'memory', action: 'delete', id });
    return res;
  });

  handle('memory:toggle', (payload = {}) => {
    const res = store.toggleProjectMemory(payload.id, Boolean(payload.enabled));
    emitAutomationUpdated?.({ kind: 'memory', action: 'toggle', id: payload.id });
    return res;
  });

  // ===== Scheduled Tasks IPC =====
  handle('scheduler:list', (opts = {}) => {
    const projectRoot = opts?.projectRoot === undefined ? undefined : (opts.projectRoot || '');
    return store.listScheduledTasks({ projectRoot });
  });

  handle('scheduler:validate_cron', expr => validateCronExpression(expr));

  handle('scheduler:save', task => {
    const safe = task && typeof task === 'object' ? { ...task } : {};
    if (safe.projectRoot === undefined) {
      safe.projectRoot = getActiveProjectRoot?.() || '';
    }
    const check = validateCronExpression(safe.cronExpr);
    if (!check.valid) {
      throw new Error(check.error || 'Cron 表达式无效');
    }
    const saved = store.saveScheduledTask({
      ...safe,
      nextRunAt: check.nextRuns[0] || null,
    });
    scheduler.syncAll();
    emitAutomationUpdated?.({ kind: 'scheduler', action: 'save', id: saved.id });
    return store.getScheduledTask(saved.id) || saved;
  });

  handle('scheduler:delete', id => {
    const res = store.deleteScheduledTask(id);
    scheduler.syncAll();
    emitAutomationUpdated?.({ kind: 'scheduler', action: 'delete', id });
    return res;
  });

  handle('scheduler:toggle', (payload = {}) => {
    const existing = store.getScheduledTask(payload.id);
    if (!existing) throw new Error('定时任务不存在');
    const saved = store.saveScheduledTask({
      ...existing,
      enabled: Boolean(payload.enabled),
    });
    scheduler.syncAll();
    emitAutomationUpdated?.({ kind: 'scheduler', action: 'toggle', id: saved.id });
    return store.getScheduledTask(saved.id) || saved;
  });

  handle('scheduler:run_now', async id => {
    const res = await scheduler.runNow(id);
    emitAutomationUpdated?.({ kind: 'scheduler', action: 'run_now', id });
    return res;
  });
}
