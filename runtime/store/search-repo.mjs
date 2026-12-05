import { redactSecrets } from '../policy.mjs';

export function createSearchRepo({ db, normalizeProjectRootPath }) {
  function searchWorkspaceContent(query, { projectRoot = null, limit = 30 } = {}) {
    const rawQuery = String(query ?? '').trim().slice(0, 200);
    const cappedLimit = Math.min(60, Math.max(5, Number(limit || 30) || 30));
    const normActiveRoot = normalizeProjectRootPath(projectRoot);
    const tokens = rawQuery
      ? rawQuery.split(/\s+/).map(s => s.trim()).filter(Boolean).slice(0, 6)
      : [];

    const buildSnippet = (rawText, maxLen = 120) => {
      const clean = redactSecrets(String(rawText ?? '').replace(/\s+/g, ' ').trim());
      if (!clean) return '';
      if (!tokens.length || clean.length <= maxLen) return clean.slice(0, maxLen);
      const lower = clean.toLowerCase();
      let firstIdx = -1;
      for (const tok of tokens) {
        const idx = lower.indexOf(tok.toLowerCase());
        if (idx >= 0 && (firstIdx < 0 || idx < firstIdx)) firstIdx = idx;
      }
      if (firstIdx < 0) return clean.slice(0, maxLen);
      const start = Math.max(0, firstIdx - 28);
      const end = Math.min(clean.length, start + maxLen);
      return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
    };

    const escapeLike = s => String(s).replace(/[\\%_]/g, '\\$&');
    const buildLikeAll = colExpr => ({
      sql: tokens.map(() => `LOWER(COALESCE(${colExpr}, '')) LIKE LOWER(?) ESCAPE '\\'`).join(' AND '),
      params: tokens.map(t => `%${escapeLike(t)}%`),
    });

    const isSameProject = rowRoot => {
      if (!normActiveRoot || !rowRoot) return false;
      return normalizeProjectRootPath(rowRoot) === normActiveRoot;
    };

    if (!tokens.length) {
      const items = [];
      const approvals = db.prepare(`
        SELECT a.id, a.run_id, a.task_id, a.title, a.description, a.created,
               r.conversation AS conversation_id, COALESCE(c.project_root, r.project_root) AS project_root
        FROM sa_approvals a
        LEFT JOIN sa_runs r ON r.id = a.run_id
        LEFT JOIN sa_conversations c ON c.id = r.conversation
        WHERE a.decision = 'pending'
          AND COALESCE(c.archived, 0) = 0
        ORDER BY a.created DESC
        LIMIT 8
      `).all();
      for (const ap of approvals) {
        items.push({
          kind: 'approval',
          id: ap.id,
          approvalId: ap.id,
          runId: ap.run_id || null,
          taskId: ap.task_id || null,
          conversationId: ap.conversation_id || null,
          title: ap.title || '待人工审批',
          snippet: buildSnippet(ap.description || '点击直达审批卡片'),
          projectRoot: ap.project_root || null,
          timestamp: ap.created || '',
        });
      }

      const deliveries = db.prepare(`
        SELECT d.id, d.run_id, d.title, d.summary, d.updated,
               COALESCE(NULLIF(TRIM(d.conversation_id), ''), r.conversation) AS conversation_id,
               COALESCE(c.project_root, r.project_root) AS project_root
        FROM sa_deliveries d
        LEFT JOIN sa_runs r ON r.id = d.run_id
        LEFT JOIN sa_conversations c ON c.id = COALESCE(NULLIF(TRIM(d.conversation_id), ''), r.conversation)
        WHERE d.acceptance_status = 'pending'
          AND COALESCE(c.archived, 0) = 0
          AND NOT EXISTS (SELECT 1 FROM sa_approvals a WHERE a.run_id = d.run_id AND a.decision = 'pending')
        ORDER BY d.updated DESC
        LIMIT 8
      `).all();
      for (const d of deliveries) {
        items.push({
          kind: 'delivery',
          id: d.id,
          deliveryId: d.id,
          runId: d.run_id || null,
          conversationId: d.conversation_id || null,
          title: d.title || '待确认交付',
          snippet: buildSnippet(d.summary || '点击前往交付验收面板'),
          projectRoot: d.project_root || null,
          timestamp: d.updated || '',
        });
      }

      const convs = db.prepare(`
        SELECT id, title, project_root, latest_run_id, created, updated
        FROM sa_conversations
        WHERE archived = 0
        ORDER BY COALESCE(updated, created) DESC
        LIMIT 12
      `).all();
      for (const c of convs) {
        items.push({
          kind: 'conversation',
          id: c.id,
          conversationId: c.id,
          runId: c.latest_run_id || null,
          title: c.title || '未命名会话',
          snippet: c.project_root || '最近会话',
          projectRoot: c.project_root || null,
          timestamp: c.updated || c.created || '',
        });
      }

      items.sort((a, b) => {
        const aProj = isSameProject(a.projectRoot) ? 1 : 0;
        const bProj = isSameProject(b.projectRoot) ? 1 : 0;
        if (aProj !== bProj) return bProj - aProj;
        return String(b.timestamp || '').localeCompare(String(a.timestamp || ''));
      });
      return items.slice(0, cappedLimit);
    }

    const perSource = Math.min(20, Math.max(8, Math.ceil(cappedLimit * 0.7)));
    const results = [];

    const convLike = buildLikeAll("(COALESCE(title, '') || ' ' || COALESCE(project_root, ''))");
    const convRows = db.prepare(`
      SELECT id, title, project_root, latest_run_id, created, updated
      FROM sa_conversations
      WHERE archived = 0 AND (${convLike.sql})
      ORDER BY COALESCE(updated, created) DESC
      LIMIT ?
    `).all(...convLike.params, perSource);
    for (const c of convRows) {
      results.push({
        kind: 'conversation',
        id: c.id,
        conversationId: c.id,
        runId: c.latest_run_id || null,
        title: c.title || '未命名会话',
        snippet: buildSnippet(c.project_root || c.title || ''),
        projectRoot: c.project_root || null,
        timestamp: c.updated || c.created || '',
      });
    }

    const msgLike = buildLikeAll('m.content');
    const msgRows = db.prepare(`
      SELECT m.id, m.conversation_id, m.run_id, m.role, m.content, m.created,
             c.title AS conv_title, c.project_root
      FROM sa_messages m
      JOIN sa_conversations c ON c.id = m.conversation_id
      WHERE COALESCE(c.archived, 0) = 0 AND (${msgLike.sql})
      ORDER BY m.created DESC
      LIMIT ?
    `).all(...msgLike.params, perSource);
    for (const m of msgRows) {
      const roleLabel = m.role === 'user' ? '提问' : '回复';
      results.push({
        kind: 'message',
        id: m.id,
        messageId: m.id,
        conversationId: m.conversation_id,
        runId: m.run_id || null,
        role: m.role,
        title: `${m.conv_title || '会话消息'} · ${roleLabel}`,
        snippet: buildSnippet(m.content),
        projectRoot: m.project_root || null,
        timestamp: m.created || '',
      });
    }

    const taskLike = buildLikeAll("(COALESCE(t.plan_key, '') || ' ' || COALESCE(t.spec, '') || ' ' || COALESCE(t.result, ''))");
    const taskRows = db.prepare(`
      SELECT t.id, t.run, t.plan_key, t.spec, t.state, t.result, t.updated, t.created,
             r.conversation AS conversation_id, COALESCE(c.project_root, r.project_root) AS project_root
      FROM sa_tasks t
      JOIN sa_runs r ON r.id = t.run
      LEFT JOIN sa_conversations c ON c.id = r.conversation
      WHERE COALESCE(c.archived, 0) = 0 AND (${taskLike.sql})
      ORDER BY COALESCE(t.updated, t.created) DESC
      LIMIT ?
    `).all(...taskLike.params, perSource);
    for (const t of taskRows) {
      let specObj = {};
      let resultObj = {};
      try { specObj = JSON.parse(t.spec || '{}') || {}; } catch {}
      try { if (t.result) resultObj = JSON.parse(t.result) || {}; } catch {}
      const objText = String(specObj.objective || specObj.title || t.plan_key || '子任务');
      const resText = String(resultObj.summary || resultObj.output || resultObj.error || objText);
      const tokenMatchesResult = tokens.some(tok => resText.toLowerCase().includes(tok.toLowerCase()));
      results.push({
        kind: 'task',
        id: t.id,
        taskId: t.id,
        runId: t.run,
        conversationId: t.conversation_id || null,
        state: t.state,
        title: `[${t.plan_key || t.state}] ${objText.slice(0, 64)}`,
        snippet: buildSnippet(tokenMatchesResult ? resText : objText),
        projectRoot: t.project_root || null,
        timestamp: t.updated || t.created || '',
      });
    }

    const artLike = buildLikeAll("(COALESCE(a.uri, '') || ' ' || COALESCE(a.kind, '') || ' ' || COALESCE(a.content, ''))");
    const artRows = db.prepare(`
      SELECT a.id, a.run_id, a.task_id, a.kind, a.uri, a.content, a.created,
             r.conversation AS conversation_id, COALESCE(c.project_root, r.project_root) AS project_root
      FROM sa_artifacts a
      JOIN sa_runs r ON r.id = a.run_id
      LEFT JOIN sa_conversations c ON c.id = r.conversation
      WHERE COALESCE(c.archived, 0) = 0 AND (${artLike.sql})
      ORDER BY a.created DESC
      LIMIT ?
    `).all(...artLike.params, perSource);
    for (const a of artRows) {
      results.push({
        kind: 'artifact',
        id: a.id,
        artifactId: a.id,
        artifactKind: a.kind,
        runId: a.run_id,
        taskId: a.task_id,
        conversationId: a.conversation_id || null,
        title: `${a.kind}${a.uri ? ` · ${a.uri}` : ''}`,
        snippet: buildSnippet(a.content || a.uri || a.kind),
        projectRoot: a.project_root || null,
        timestamp: a.created || '',
      });
    }

    const kindWeight = { conversation: 4, task: 3, message: 2, artifact: 1 };
    results.sort((a, b) => {
      const aProj = isSameProject(a.projectRoot) ? 1 : 0;
      const bProj = isSameProject(b.projectRoot) ? 1 : 0;
      if (aProj !== bProj) return bProj - aProj;
      const kwDiff = (kindWeight[b.kind] || 0) - (kindWeight[a.kind] || 0);
      if (kwDiff !== 0) return kwDiff;
      return String(b.timestamp || '').localeCompare(String(a.timestamp || ''));
    });

    return results.slice(0, cappedLimit);
  }

  return {
    searchWorkspaceContent,
  };
}
