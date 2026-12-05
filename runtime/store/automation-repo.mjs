import { randomUUID } from 'node:crypto';
import {
  composeProjectMemoryPrompt,
  discoverProjectInstructionFiles,
  sanitizeMemoryEntry,
} from '../project-memory.mjs';
import { BUILTIN_TASK_TEMPLATES, sanitizeTaskTemplate } from '../task-templates.mjs';

export function createAutomationRepo({ db, normalizeProjectRootPath }) {
  // ===== Reusable Task Templates CRUD =====
  function listTaskTemplates() {
    const rows = db.prepare(`
      SELECT id, name, description, prompt, role_id, autopilot_mode, tags_json, created, updated
      FROM sa_task_templates
      ORDER BY updated DESC, created DESC
    `).all();
    const custom = rows.map(row => {
      let tags = [];
      try {
        const parsed = JSON.parse(row.tags_json || '[]');
        if (Array.isArray(parsed)) tags = parsed;
      } catch {}
      return {
        id: row.id,
        name: row.name,
        description: row.description || '',
        prompt: row.prompt,
        roleId: row.role_id || '',
        autopilotMode: Boolean(row.autopilot_mode),
        tags,
        builtin: false,
        created: row.created,
        updated: row.updated,
      };
    });
    const builtins = BUILTIN_TASK_TEMPLATES.map(t => ({ ...t, tags: [...t.tags] }));
    return [...custom, ...builtins];
  }

  function saveTaskTemplate(raw) {
    const clean = sanitizeTaskTemplate(raw);
    if (clean.id && BUILTIN_TASK_TEMPLATES.some(b => b.id === clean.id)) {
      throw new Error('内置模板不可直接覆盖，请另存为新模板');
    }
    const nowIso = new Date().toISOString();
    const id = clean.id || `tpl-${randomUUID().slice(0, 8)}`;
    const existing = clean.id
      ? db.prepare('SELECT id, created FROM sa_task_templates WHERE id=?').get(id)
      : null;
    const created = existing?.created || nowIso;

    db.prepare(`
      INSERT INTO sa_task_templates(id, name, description, prompt, role_id, autopilot_mode, tags_json, created, updated)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        prompt = excluded.prompt,
        role_id = excluded.role_id,
        autopilot_mode = excluded.autopilot_mode,
        tags_json = excluded.tags_json,
        updated = excluded.updated
    `).run(
      id,
      clean.name,
      clean.description,
      clean.prompt,
      clean.roleId || null,
      clean.autopilotMode ? 1 : 0,
      JSON.stringify(clean.tags),
      created,
      nowIso,
    );

    return {
      id,
      name: clean.name,
      description: clean.description,
      prompt: clean.prompt,
      roleId: clean.roleId,
      autopilotMode: clean.autopilotMode,
      tags: clean.tags,
      builtin: false,
      created,
      updated: nowIso,
    };
  }

  function deleteTaskTemplate(templateId) {
    const id = String(templateId ?? '').trim();
    if (!id) throw new Error('无效的模板 ID');
    if (BUILTIN_TASK_TEMPLATES.some(b => b.id === id)) {
      throw new Error('内置模板不可删除');
    }
    const res = db.prepare('DELETE FROM sa_task_templates WHERE id=?').run(id);
    return { ok: true, deleted: res.changes > 0 };
  }

  // ===== Project Rules & Persistent Memory =====
  function listProjectMemory(projectRoot = '') {
    const normRoot = projectRoot ? (normalizeProjectRootPath(projectRoot) || projectRoot.trim()) : '';
    const rows = normRoot
      ? db.prepare(`
          SELECT id, project_root, category, title, content, enabled, pinned, created, updated
          FROM sa_project_memory
          WHERE project_root = ? OR project_root = ''
          ORDER BY pinned DESC, updated DESC, created DESC
        `).all(normRoot)
      : db.prepare(`
          SELECT id, project_root, category, title, content, enabled, pinned, created, updated
          FROM sa_project_memory
          ORDER BY pinned DESC, updated DESC, created DESC
        `).all();
    return rows.map(r => ({
      id: r.id,
      projectRoot: r.project_root,
      category: r.category,
      title: r.title,
      content: r.content,
      enabled: Boolean(r.enabled),
      pinned: Boolean(r.pinned),
      created: r.created,
      updated: r.updated,
    }));
  }

  function saveProjectMemory(raw) {
    const clean = sanitizeMemoryEntry(raw);
    const normRoot = clean.projectRoot
      ? (normalizeProjectRootPath(clean.projectRoot) || clean.projectRoot)
      : '';
    const nowIso = new Date().toISOString();
    const id = clean.id || `mem-${randomUUID().slice(0, 8)}`;
    const existing = clean.id
      ? db.prepare('SELECT id, created FROM sa_project_memory WHERE id=?').get(id)
      : null;
    const created = existing?.created || nowIso;

    db.prepare(`
      INSERT INTO sa_project_memory(id, project_root, category, title, content, enabled, pinned, created, updated)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        project_root = excluded.project_root,
        category = excluded.category,
        title = excluded.title,
        content = excluded.content,
        enabled = excluded.enabled,
        pinned = excluded.pinned,
        updated = excluded.updated
    `).run(
      id,
      normRoot,
      clean.category,
      clean.title,
      clean.content,
      clean.enabled ? 1 : 0,
      clean.pinned ? 1 : 0,
      created,
      nowIso,
    );

    return {
      id,
      projectRoot: normRoot,
      category: clean.category,
      title: clean.title,
      content: clean.content,
      enabled: clean.enabled,
      pinned: clean.pinned,
      created,
      updated: nowIso,
    };
  }

  function deleteProjectMemory(memoryId) {
    const id = String(memoryId ?? '').trim();
    if (!id) throw new Error('无效的记忆 ID');
    const res = db.prepare('DELETE FROM sa_project_memory WHERE id=?').run(id);
    return { ok: true, deleted: res.changes > 0 };
  }

  function toggleProjectMemory(memoryId, enabled) {
    const id = String(memoryId ?? '').trim();
    if (!id) throw new Error('无效的记忆 ID');
    const nowIso = new Date().toISOString();
    const res = db.prepare('UPDATE sa_project_memory SET enabled=?, updated=? WHERE id=?')
      .run(enabled ? 1 : 0, nowIso, id);
    if (!res.changes) throw new Error('记忆条目不存在');
    return { ok: true, id, enabled: Boolean(enabled) };
  }

  function getEffectiveProjectMemoryPrompt(projectRoot = '') {
    const normRoot = projectRoot ? (normalizeProjectRootPath(projectRoot) || projectRoot.trim()) : '';
    const entries = listProjectMemory(normRoot).filter(e => e.enabled);
    const discoveredFiles = normRoot ? discoverProjectInstructionFiles(normRoot) : [];
    return composeProjectMemoryPrompt({ entries, discoveredFiles });
  }

  // ===== Scheduled Autonomous Tasks CRUD =====
  function formatScheduledTaskRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      projectRoot: row.project_root || '',
      cronExpr: row.cron_expr,
      prompt: row.prompt,
      roleId: row.role_id || '',
      autopilotMode: Boolean(row.autopilot_mode),
      enabled: Boolean(row.enabled),
      lastRunAt: row.last_run_at || null,
      lastRunStatus: row.last_run_status || null,
      lastRunId: row.last_run_id || null,
      lastError: row.last_error || null,
      nextRunAt: row.next_run_at || null,
      created: row.created,
      updated: row.updated,
    };
  }

  function listScheduledTasks({ projectRoot = undefined } = {}) {
    if (typeof projectRoot === 'string' && projectRoot.trim()) {
      const normRoot = normalizeProjectRootPath(projectRoot) || projectRoot.trim();
      const rows = db.prepare(`
        SELECT * FROM sa_scheduled_tasks
        WHERE project_root = ? OR project_root = ''
        ORDER BY updated DESC, created DESC
      `).all(normRoot);
      return rows.map(formatScheduledTaskRow);
    }
    const rows = db.prepare(`
      SELECT * FROM sa_scheduled_tasks
      ORDER BY updated DESC, created DESC
    `).all();
    return rows.map(formatScheduledTaskRow);
  }

  function getScheduledTask(taskId) {
    const id = String(taskId ?? '').trim();
    if (!id) return null;
    return formatScheduledTaskRow(db.prepare('SELECT * FROM sa_scheduled_tasks WHERE id=?').get(id));
  }

  function saveScheduledTask(raw = {}) {
    if (!raw || typeof raw !== 'object') throw new Error('无效的定时任务数据');
    const name = typeof raw.name === 'string' ? raw.name.trim().replace(/[\r\n\t\x00-\x1f]+/g, ' ').slice(0, 120) : '';
    if (!name) throw new Error('定时任务名称不能为空');
    const cronExpr = typeof raw.cronExpr === 'string' ? raw.cronExpr.trim().slice(0, 120) : '';
    if (!cronExpr) throw new Error('Cron 表达式不能为空');
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim().slice(0, 8000) : '';
    if (!prompt) throw new Error('执行指令不能为空');

    const rawRoot = typeof raw.projectRoot === 'string' ? raw.projectRoot.trim() : '';
    const normRoot = rawRoot ? (normalizeProjectRootPath(rawRoot) || rawRoot) : '';
    const roleId = typeof raw.roleId === 'string' && raw.roleId.trim() ? raw.roleId.trim().slice(0, 80) : null;
    const nowIso = new Date().toISOString();
    const id = typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim().slice(0, 80)
      : `sched-${randomUUID().slice(0, 8)}`;
    const existing = db.prepare('SELECT * FROM sa_scheduled_tasks WHERE id=?').get(id);
    const created = existing?.created || nowIso;

    db.prepare(`
      INSERT INTO sa_scheduled_tasks(
        id, name, project_root, cron_expr, prompt, role_id, autopilot_mode, enabled,
        last_run_at, last_run_status, last_run_id, last_error, next_run_at, created, updated
      )
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        project_root = excluded.project_root,
        cron_expr = excluded.cron_expr,
        prompt = excluded.prompt,
        role_id = excluded.role_id,
        autopilot_mode = excluded.autopilot_mode,
        enabled = excluded.enabled,
        next_run_at = COALESCE(excluded.next_run_at, sa_scheduled_tasks.next_run_at),
        updated = excluded.updated
    `).run(
      id,
      name,
      normRoot,
      cronExpr,
      prompt,
      roleId,
      raw.autopilotMode === false ? 0 : 1,
      raw.enabled === false ? 0 : 1,
      existing?.last_run_at || null,
      existing?.last_run_status || null,
      existing?.last_run_id || null,
      existing?.last_error || null,
      raw.nextRunAt ?? existing?.next_run_at ?? null,
      created,
      nowIso,
    );

    return getScheduledTask(id);
  }

  function recordScheduledTaskRun(taskId, {
    lastRunAt = null,
    lastRunStatus = null,
    lastRunId = null,
    lastError = null,
    nextRunAt = null,
  } = {}) {
    const id = String(taskId ?? '').trim();
    if (!id) return null;
    const nowIso = new Date().toISOString();
    db.prepare(`
      UPDATE sa_scheduled_tasks
      SET last_run_at = ?,
          last_run_status = ?,
          last_run_id = ?,
          last_error = ?,
          next_run_at = COALESCE(?, next_run_at),
          updated = ?
      WHERE id = ?
    `).run(lastRunAt, lastRunStatus, lastRunId, lastError, nextRunAt, nowIso, id);
    return getScheduledTask(id);
  }

  function deleteScheduledTask(taskId) {
    const id = String(taskId ?? '').trim();
    if (!id) throw new Error('无效的定时任务 ID');
    const res = db.prepare('DELETE FROM sa_scheduled_tasks WHERE id=?').run(id);
    return { ok: true, deleted: res.changes > 0 };
  }

  return {
    listTaskTemplates,
    saveTaskTemplate,
    deleteTaskTemplate,
    listProjectMemory,
    saveProjectMemory,
    deleteProjectMemory,
    toggleProjectMemory,
    getEffectiveProjectMemoryPrompt,
    listScheduledTasks,
    getScheduledTask,
    saveScheduledTask,
    recordScheduledTaskRun,
    deleteScheduledTask,
  };
}
