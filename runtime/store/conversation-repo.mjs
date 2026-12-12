import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { redactSecrets } from '../policy.mjs';
import { INTERACTION_MODES, RUNTIME_MODES } from '../permission-policy.mjs';

const FILE_REF_RE = /(@[\w./-]+(?:#L\d+(?:-L\d+)?)?|`([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]+|[A-Za-z0-9_.-]+\.(?:mjs|js|ts|tsx|jsx|py|css|html|json|md|yml|yaml|sql|sh))`)/g;

export function createConversationRepo({
  db,
  normalizeProjectRootPath,
  transaction,
  activeTestsByRun,
  emit,
  recordTaskEvent,
}) {
  function upsertConversation({ id, title, projectRoot = null, latestRunId = null, overwriteTitle = false }) {
    if (!id || typeof id !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const nowIso = new Date().toISOString();
    const cleanTitle = redactSecrets(String(title || '新对话').trim().replace(/\s+/g, ' ').slice(0, 120)) || '新对话';
    const existing = db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(id);
    if (!existing) {
      db.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated)
        VALUES(?,?,?,?,0,0,?,?)
      `).run(id, cleanTitle, projectRoot, latestRunId, nowIso, nowIso);
    } else {
      const keepManual = existing.manual_title === 1 && !overwriteTitle;
      const nextTitle = keepManual ? existing.title : (overwriteTitle ? cleanTitle : existing.title);
      db.prepare(`
        UPDATE sa_conversations
        SET title=?, project_root=?, latest_run_id=?, updated=?
        WHERE id=?
      `).run(
        nextTitle,
        projectRoot ?? existing.project_root,
        latestRunId ?? existing.latest_run_id,
        nowIso,
        id,
      );
    }
    return db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(id);
  }

  function getConversationModes(id) {
    if (!id || typeof id !== 'string') {
      return { runtimeMode: null, interactionMode: null, autopilotMode: null };
    }
    const row = db.prepare('SELECT runtime_mode, interaction_mode, autopilot_mode FROM sa_conversations WHERE id=?').get(id);
    return {
      runtimeMode: row?.runtime_mode && RUNTIME_MODES.includes(row.runtime_mode) ? row.runtime_mode : null,
      interactionMode: row?.interaction_mode && INTERACTION_MODES.includes(row.interaction_mode) ? row.interaction_mode : null,
      autopilotMode: row?.autopilot_mode === 1 ? true : (row?.autopilot_mode === 0 ? false : null),
    };
  }

  function setConversationModes(id, { runtimeMode, interactionMode, autopilotMode } = {}) {
    if (!id || typeof id !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const nowIso = new Date().toISOString();
    let existing = db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(id);
    if (!existing) {
      db.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated)
        VALUES(?,?,NULL,NULL,0,0,?,?)
      `).run(id, '新对话', nowIso, nowIso);
      existing = db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(id);
    }

    let nextRuntime = existing?.runtime_mode ?? null;
    if (runtimeMode !== undefined) {
      if (runtimeMode === null || runtimeMode === '') {
        nextRuntime = null;
      } else if (typeof runtimeMode === 'string' && RUNTIME_MODES.includes(runtimeMode.trim())) {
        nextRuntime = runtimeMode.trim();
      } else {
        throw new Error(`INVALID_RUNTIME_MODE: ${String(runtimeMode)}`);
      }
    }

    let nextInteraction = existing?.interaction_mode ?? null;
    if (interactionMode !== undefined) {
      if (interactionMode === null || interactionMode === '') {
        nextInteraction = null;
      } else if (typeof interactionMode === 'string' && INTERACTION_MODES.includes(interactionMode.trim())) {
        nextInteraction = interactionMode.trim();
      } else {
        throw new Error(`INVALID_INTERACTION_MODE: ${String(interactionMode)}`);
      }
    }

    let nextAutopilotDb = existing?.autopilot_mode ?? null;
    if (autopilotMode !== undefined) {
      if (autopilotMode === null || autopilotMode === '') {
        nextAutopilotDb = null;
      } else if (typeof autopilotMode === 'boolean') {
        nextAutopilotDb = autopilotMode ? 1 : 0;
      } else {
        throw new Error(`INVALID_AUTOPILOT_MODE: ${String(autopilotMode)}`);
      }
    }
    const nextAutopilot = nextAutopilotDb === 1 ? true : (nextAutopilotDb === 0 ? false : null);

    db.prepare('UPDATE sa_conversations SET runtime_mode=?, interaction_mode=?, autopilot_mode=?, updated=? WHERE id=?')
      .run(nextRuntime, nextInteraction, nextAutopilotDb, nowIso, id);

    emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'conversation.updated',
      conversationId: id,
      timestamp: nowIso,
      payload: { runtimeMode: nextRuntime, interactionMode: nextInteraction, autopilotMode: nextAutopilot },
    });
    return { conversationId: id, runtimeMode: nextRuntime, interactionMode: nextInteraction, autopilotMode: nextAutopilot };
  }

  function getConversationProjectRoot(id) {
    if (!id || typeof id !== 'string') return null;
    const row = db.prepare('SELECT project_root FROM sa_conversations WHERE id=?').get(id);
    return typeof row?.project_root === 'string' && row.project_root.trim() ? row.project_root.trim() : null;
  }

  function setConversationProjectRoot(id, projectRoot) {
    if (!id || typeof id !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const cleanRoot = typeof projectRoot === 'string' && projectRoot.trim()
      ? path.resolve(projectRoot.trim())
      : null;
    const nowIso = new Date().toISOString();
    const existing = db.prepare('SELECT id FROM sa_conversations WHERE id=?').get(id);
    if (!existing) {
      db.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated)
        VALUES(?,?,?,NULL,0,0,?,?)
      `).run(id, '新对话', cleanRoot, nowIso, nowIso);
    } else {
      db.prepare('UPDATE sa_conversations SET project_root=?, updated=? WHERE id=?')
        .run(cleanRoot, nowIso, id);
    }
    emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'conversation.updated',
      conversationId: id,
      timestamp: nowIso,
      payload: { projectRoot: cleanRoot },
    });
    return { conversationId: id, projectRoot: cleanRoot };
  }

  function listConversationIdsByProjectRoot(projectRoots = []) {
    const variants = [...new Set(
      (Array.isArray(projectRoots) ? projectRoots : [projectRoots])
        .filter(p => typeof p === 'string' && p.trim())
        .map(p => p.trim()),
    )];
    if (!variants.length) return [];
    const placeholders = variants.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT DISTINCT id FROM (
        SELECT id FROM sa_conversations WHERE archived = 0 AND project_root IN (${placeholders})
        UNION
        SELECT c.id FROM sa_conversations c
        JOIN sa_runs r ON r.id = c.latest_run_id
        WHERE c.archived = 0 AND c.project_root IS NULL AND r.project_root IN (${placeholders})
      )
    `).all(...variants, ...variants);
    return rows.map(r => r.id).filter(Boolean);
  }

  function relocateProjectRoot(oldRoots, newRoot) {
    if (typeof newRoot !== 'string' || !newRoot.trim()) throw new Error('INVALID_PROJECT_ROOT');
    const cleanNew = normalizeProjectRootPath(newRoot.trim());
    const variants = [...new Set(
      (Array.isArray(oldRoots) ? oldRoots : [oldRoots])
        .filter(p => typeof p === 'string' && p.trim())
        .flatMap(p => [p.trim(), normalizeProjectRootPath(p.trim())])
        .filter(Boolean),
    )];
    if (!variants.length) return { updatedConversations: 0, updatedRuns: 0, projectRoot: cleanNew };
    const placeholders = variants.map(() => '?').join(',');
    const nowIso = new Date().toISOString();
    return transaction(() => {
      const convRes = db.prepare(`
        UPDATE sa_conversations SET project_root=?, updated=? WHERE project_root IN (${placeholders})
      `).run(cleanNew, nowIso, ...variants);
      const runRes = db.prepare(`
        UPDATE sa_runs SET project_root=? WHERE project_root IN (${placeholders})
      `).run(cleanNew, ...variants);
      return {
        updatedConversations: Number(convRes?.changes || 0),
        updatedRuns: Number(runRes?.changes || 0),
        projectRoot: cleanNew,
      };
    });
  }

  function renameConversation(id, title) {
    if (!id || typeof id !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const clean = redactSecrets(String(title ?? '').trim().replace(/\s+/g, ' ').slice(0, 120));
    if (!clean) throw new Error('INVALID_CONVERSATION_TITLE');
    const nowIso = new Date().toISOString();
    const existing = db.prepare('SELECT id FROM sa_conversations WHERE id=?').get(id);
    if (!existing) {
      db.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated)
        VALUES(?,?,NULL,NULL,0,1,?,?)
      `).run(id, clean, nowIso, nowIso);
    } else {
      db.prepare('UPDATE sa_conversations SET title=?, manual_title=1, updated=? WHERE id=?').run(clean, nowIso, id);
    }
    emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'conversation.updated',
      conversationId: id,
      timestamp: nowIso,
      payload: { title: clean, manualTitle: true },
    });
    return { id, title: clean, manualTitle: true, updated: nowIso };
  }

  function listConversationRunIds(id) {
    if (!id || typeof id !== 'string') return [];
    const runRows = db.prepare(`
      SELECT DISTINCT id FROM (
        SELECT id FROM sa_runs WHERE conversation=?
        UNION
        SELECT run AS id FROM sa_requests WHERE conversation=? AND run IS NOT NULL
        UNION
        SELECT latest_run_id AS id FROM sa_conversations WHERE id=? AND latest_run_id IS NOT NULL
      )
    `).all(id, id, id);
    return runRows.map(r => r.id).filter(Boolean);
  }

  function deleteConversation(id) {
    if (!id || typeof id !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const result = transaction(() => {
      const runIds = listConversationRunIds(id);

      db.prepare('DELETE FROM sa_messages WHERE conversation_id=?').run(id);
      db.prepare('DELETE FROM sa_requests WHERE conversation=?').run(id);

      for (const runId of runIds) {
        activeTestsByRun?.delete(runId);
        db.prepare('DELETE FROM sa_legacy_followup_audit WHERE run_id=? OR original_parent_run_id=?').run(runId, runId);
        db.prepare('DELETE FROM sa_handoffs WHERE run_id=? OR work_id=?').run(runId, runId);
        db.prepare('DELETE FROM sa_workflow_sessions WHERE work_id=? OR current_run_id=?').run(runId, runId);
        db.prepare('DELETE FROM sa_messages WHERE run_id=?').run(runId);
        db.prepare('DELETE FROM sa_requests WHERE run=?').run(runId);
        db.prepare('DELETE FROM sa_events WHERE run_id=? OR task IN (SELECT id FROM sa_tasks WHERE run=?)').run(runId, runId);
        db.prepare('DELETE FROM sa_deliveries WHERE run_id=?').run(runId);
        db.prepare('DELETE FROM sa_artifacts WHERE run_id=?').run(runId);
        db.prepare('DELETE FROM sa_approvals WHERE run_id=?').run(runId);
        db.prepare('DELETE FROM sa_task_questions WHERE run_id=?').run(runId);
        db.prepare('DELETE FROM sa_usage WHERE run_id=?').run(runId);
        db.prepare('DELETE FROM sa_workspaces WHERE run_id=?').run(runId);
        db.prepare('DELETE FROM sa_attempts WHERE task IN (SELECT id FROM sa_tasks WHERE run=?)').run(runId);
        db.prepare('DELETE FROM sa_task_dependencies WHERE task_id IN (SELECT id FROM sa_tasks WHERE run=?) OR depends_on_task_id IN (SELECT id FROM sa_tasks WHERE run=?)').run(runId, runId);
        db.prepare('DELETE FROM sa_tasks WHERE run=?').run(runId);
        db.prepare('DELETE FROM sa_runs WHERE id=?').run(runId);
      }

      db.prepare('DELETE FROM sa_legacy_followup_audit WHERE conversation_id=?').run(id);
      db.prepare('DELETE FROM sa_handoffs WHERE conversation_id=?').run(id);
      db.prepare('DELETE FROM sa_workflow_sessions WHERE conversation_id=?').run(id);
      db.prepare('DELETE FROM sa_deliveries WHERE conversation_id=?').run(id);
      db.prepare('DELETE FROM sa_task_questions WHERE conversation_id=?').run(id);
      db.prepare('DELETE FROM sa_queued_messages WHERE conversation_id=?').run(id);
      db.prepare('DELETE FROM sa_conversation_queue_state WHERE conversation_id=?').run(id);
      db.prepare('DELETE FROM sa_steers WHERE conversation_id=?').run(id);
      db.prepare('UPDATE sa_conversations SET parent_conversation_id=NULL, fork_from_message_id=NULL WHERE parent_conversation_id=?').run(id);
      db.prepare('DELETE FROM sa_conversations WHERE id=?').run(id);
      return { deleted: true, id, deletedRunIds: runIds };
    });
    emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'conversation.deleted',
      conversationId: id,
      timestamp: new Date().toISOString(),
      payload: { deletedRunIds: result.deletedRunIds },
    });
    return result;
  }

  function addMessage({ conversationId, runId = null, role, content, mentions = [], metadata = {} }, options = {}) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    if (!['user', 'assistant', 'system'].includes(role)) throw new Error('INVALID_MESSAGE_ROLE');
    const eventBuffer = Array.isArray(options?.eventBuffer) ? options.eventBuffer : null;
    const id = randomUUID();
    const safeContent = redactSecrets(String(content ?? ''));
    const safeMentions = redactSecrets(Array.isArray(mentions) ? mentions : []);
    const safeMeta = redactSecrets(metadata ?? {});
    const created = new Date().toISOString();
    db.prepare(`
      INSERT INTO sa_messages(id,conversation_id,run_id,role,content,mentions_json,metadata_json,created)
      VALUES(?,?,?,?,?,?,?,?)
    `).run(id, conversationId, runId, role, safeContent, JSON.stringify(safeMentions), JSON.stringify(safeMeta), created);

    const existingConv = db.prepare('SELECT id FROM sa_conversations WHERE id=?').get(conversationId);
    if (!existingConv) {
      const initialTitle = role === 'user' ? safeContent.slice(0, 120) : '新对话';
      upsertConversation({ id: conversationId, title: initialTitle, latestRunId: runId });
    } else {
      db.prepare('UPDATE sa_conversations SET latest_run_id=COALESCE(?, latest_run_id), updated=? WHERE id=?')
        .run(runId, created, conversationId);
    }

    const record = { id, conversationId, runId, role, content: safeContent, mentions: safeMentions, metadata: safeMeta, created };
    if (runId) {
      const firstTask = db.prepare('SELECT id FROM sa_tasks WHERE run=? ORDER BY rowid LIMIT 1').get(runId);
      if (firstTask) {
        recordTaskEvent(firstTask.id, null, 'conversation.message', {
          messageId: id, role, content: safeContent.slice(0, 600),
        }, { runId, eventBuffer });
      }
    } else {
      const msgEvt = {
        schemaVersion: 1,
        eventId: randomUUID(),
        conversationId,
        runId: null,
        type: 'conversation.message',
        timestamp: created,
        payload: { messageId: id, role, content: safeContent.slice(0, 600) },
      };
      if (eventBuffer) eventBuffer.push(msgEvt);
      else emit(msgEvt);
    }
    return record;
  }

  function listMessages(conversationId) {
    if (!conversationId) return [];
    return db.prepare('SELECT * FROM sa_messages WHERE conversation_id=? ORDER BY rowid ASC').all(conversationId).map(r => ({
      id: r.id,
      conversationId: r.conversation_id,
      runId: r.run_id,
      role: r.role,
      content: r.content,
      mentions: JSON.parse(r.mentions_json || '[]'),
      metadata: JSON.parse(r.metadata_json || '{}'),
      created: r.created,
    }));
  }

  function rollbackMessages(conversationId, messageId, { inclusive = true } = {}) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    if (!messageId || typeof messageId !== 'string') throw new Error('INVALID_MESSAGE_ID');
    return transaction(() => {
      const target = db
        .prepare('SELECT rowid, * FROM sa_messages WHERE id=? AND conversation_id=?')
        .get(messageId, conversationId);
      if (!target) throw new Error('Message not found');

      const rolledBackMessage = {
        id: target.id,
        conversationId: target.conversation_id,
        runId: target.run_id,
        role: target.role,
        content: target.content,
        mentions: JSON.parse(target.mentions_json || '[]'),
        metadata: JSON.parse(target.metadata_json || '{}'),
        created: target.created,
      };

      const op = inclusive ? '>=' : '>';
      const info = db
        .prepare(`DELETE FROM sa_messages WHERE conversation_id=? AND rowid ${op} ?`)
        .run(conversationId, target.rowid);

      const remaining = listMessages(conversationId);
      const latestRunId = [...remaining].reverse().find(m => m.runId)?.runId ?? null;
      const nowIso = new Date().toISOString();
      db
        .prepare('UPDATE sa_conversations SET latest_run_id=?, updated=? WHERE id=?')
        .run(latestRunId, nowIso, conversationId);

      return {
        conversationId,
        removedCount: Number(info.changes || 0),
        rolledBackMessage,
        latestRunId,
        messages: remaining,
      };
    });
  }

  function forkConversation(conversationId, upToMessageId = null, customTitle = null) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    return transaction(() => {
      const sourceConv = db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(conversationId);
      let rows;
      if (upToMessageId) {
        const target = db
          .prepare('SELECT rowid FROM sa_messages WHERE id=? AND conversation_id=?')
          .get(upToMessageId, conversationId);
        if (!target) throw new Error('Message not found');
        rows = db
          .prepare('SELECT * FROM sa_messages WHERE conversation_id=? AND rowid <= ? ORDER BY rowid ASC')
          .all(conversationId, target.rowid);
      } else {
        rows = db
          .prepare('SELECT * FROM sa_messages WHERE conversation_id=? ORDER BY rowid ASC')
          .all(conversationId);
      }

      const newConvId = randomUUID();
      const nowIso = new Date().toISOString();
      const baseTitle = (customTitle || sourceConv?.title || rows.find(r => r.role === 'user')?.content || '新对话')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 100);
      const forkedTitle = customTitle
        ? baseTitle
        : (baseTitle.endsWith('（分叉）') ? baseTitle : `${baseTitle}（分叉）`);
      const effectiveForkMsgId = upToMessageId || (rows.length ? rows[rows.length - 1].id : null);

      db.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, parent_conversation_id, fork_from_message_id, created, updated)
        VALUES(?,?,?,NULL,0,?,?,?,?)
      `).run(newConvId, forkedTitle, sourceConv?.project_root ?? null, conversationId, effectiveForkMsgId, nowIso, nowIso);

      const insertMsg = db.prepare(`
        INSERT INTO sa_messages(id,conversation_id,run_id,role,content,mentions_json,metadata_json,created)
        VALUES(?,?,?,?,?,?,?,?)
      `);
      for (const r of rows) {
        const meta = JSON.parse(r.metadata_json || '{}');
        meta.forkedFrom = { conversationId, messageId: r.id };
        meta.originMessageId = meta.originMessageId || r.id;
        insertMsg.run(
          randomUUID(),
          newConvId,
          null,
          r.role,
          r.content,
          r.mentions_json || '[]',
          JSON.stringify(meta),
          r.created || nowIso,
        );
      }

      return {
        id: newConvId,
        title: forkedTitle,
        body: forkedTitle,
        projectRoot: sourceConv?.project_root ?? null,
        runId: null,
        plan: [],
        messages: listMessages(newConvId),
        approvals: [],
        workspaces: [],
        usage: null,
        state: 'DIRECT',
        parentConversationId: conversationId,
        forkFromMessageId: effectiveForkMsgId,
        forkedFrom: { conversationId, messageId: upToMessageId },
        created: nowIso,
        updated: nowIso,
      };
    });
  }

  /**
   * Compact older conversation messages into one secret-redacted context handoff summary
   * while preserving the most recent N turns untouched in exact rowid order.
   */
  function compactConversation(conversationId, { keepRecent = 2, customNote = '' } = {}) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const keep = Math.max(1, Math.min(8, Math.round(Number(keepRecent) || 2)));
    const rawRows = db.prepare('SELECT * FROM sa_messages WHERE conversation_id=? ORDER BY rowid ASC').all(conversationId);
    if (rawRows.length <= keep) {
      throw new Error('当前对话消息较少，无需压缩上下文');
    }

    const splitIdx = rawRows.length - keep;
    const olderRows = rawRows.slice(0, splitIdx);
    const recentRows = rawRows.slice(splitIdx);
    const originalChars = rawRows.reduce((acc, r) => acc + String(r.content || '').length, 0);

    const userGoals = [];
    const seenGoals = new Set();
    const outcomes = [];
    const seenOutcomes = new Set();
    const fileRefs = [];
    const seenRefs = new Set();

    const extractRefs = text => {
      const str = String(text || '');
      FILE_REF_RE.lastIndex = 0;
      let m;
      while ((m = FILE_REF_RE.exec(str)) !== null) {
        const ref = (m[2] || m[1] || '').replace(/^`+|`+$/g, '').trim();
        if (!ref || seenRefs.has(ref)) continue;
        seenRefs.add(ref);
        fileRefs.push(ref);
        if (fileRefs.length >= 10) break;
      }
    };

    for (const r of olderRows) {
      const clean = redactSecrets(String(r.content || '').replace(/\s+/g, ' ').trim());
      extractRefs(r.content);
      if (!clean) continue;
      if (r.role === 'user') {
        const snippet = clean.slice(0, 120);
        if (!seenGoals.has(snippet)) {
          seenGoals.add(snippet);
          userGoals.push(snippet);
        }
      } else if (r.role === 'assistant') {
        const firstLine = redactSecrets(
          String(r.content || '').split(/\r?\n/).find(l => l.trim() && !l.trim().startsWith('```')) || clean,
        ).trim().slice(0, 160);
        if (firstLine && !seenOutcomes.has(firstLine)) {
          seenOutcomes.add(firstLine);
          outcomes.push(firstLine);
        }
      }
    }

    const lines = [`### 历史上下文摘要（已压缩前 ${olderRows.length} 条消息）`];
    const cleanNote = redactSecrets(String(customNote || '').replace(/\s+/g, ' ').trim().slice(0, 200));
    if (cleanNote) {
      lines.push(`> 聚焦说明：${cleanNote}`);
    }
    if (userGoals.length) {
      lines.push('');
      lines.push('**核心诉求**：');
      for (const g of userGoals.slice(0, 8)) lines.push(`- ${g}`);
    }
    if (outcomes.length) {
      lines.push('');
      lines.push('**阶段结论与进展**：');
      for (const o of outcomes.slice(0, 6)) lines.push(`- ${o}`);
    }
    if (fileRefs.length) {
      lines.push('');
      lines.push(`**关键文件上下文**：${fileRefs.map(f => `\`${f}\``).join('、')}`);
    }

    const summaryContent = redactSecrets(lines.join('\n'));
    const nowIso = new Date().toISOString();
    const summaryId = randomUUID();
    const recentChars = recentRows.reduce((acc, r) => acc + String(r.content || '').length, 0);
    const summaryChars = summaryContent.length;
    const summaryMeta = {
      compacted: true,
      compactedCount: olderRows.length,
      keptCount: recentRows.length,
      compactedAt: nowIso,
      originalChars,
      summaryChars: summaryChars + recentChars,
    };

    return transaction(() => {
      db.prepare('DELETE FROM sa_messages WHERE conversation_id=?').run(conversationId);
      const insertStmt = db.prepare(`
        INSERT INTO sa_messages(id,conversation_id,run_id,role,content,mentions_json,metadata_json,created)
        VALUES(?,?,?,?,?,?,?,?)
      `);
      insertStmt.run(
        summaryId,
        conversationId,
        null,
        'assistant',
        summaryContent,
        '[]',
        JSON.stringify(summaryMeta),
        nowIso,
      );
      for (const r of recentRows) {
        insertStmt.run(
          r.id,
          r.conversation_id,
          r.run_id,
          r.role,
          r.content,
          r.mentions_json || '[]',
          r.metadata_json || '{}',
          r.created,
        );
      }
      db.prepare('UPDATE sa_conversations SET updated=? WHERE id=?').run(nowIso, conversationId);

      const updatedMessages = listMessages(conversationId);
      return {
        ok: true,
        conversationId,
        compactedCount: olderRows.length,
        keptCount: recentRows.length,
        originalChars,
        summaryChars: summaryChars + recentChars,
        savedChars: Math.max(0, originalChars - (summaryChars + recentChars)),
        summaryMessage: updatedMessages[0] || null,
        messages: updatedMessages,
      };
    });
  }

  return {
    upsertConversation,
    getConversationModes,
    setConversationModes,
    getConversationProjectRoot,
    setConversationProjectRoot,
    listConversationIdsByProjectRoot,
    relocateProjectRoot,
    renameConversation,
    listConversationRunIds,
    deleteConversation,
    addMessage,
    listMessages,
    rollbackMessages,
    forkConversation,
    compactConversation,
  };
}
