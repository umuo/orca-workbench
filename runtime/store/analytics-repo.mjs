export function createAnalyticsRepo({ db, normalizeProjectRootPath }) {
  function getUsageAnalytics({ days = 14, projectRoot = null } = {}) {
    const clampedDays = Math.max(1, Math.min(90, Math.round(Number(days) || 14)));
    const normRoot = projectRoot ? (normalizeProjectRootPath(projectRoot) || projectRoot.trim()) : null;
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);

    const dateLabels = [];
    const dailyMap = new Map();
    for (let i = clampedDays - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
      const isoDate = d.toISOString().slice(0, 10);
      dateLabels.push(isoDate);
      dailyMap.set(isoDate, {
        date: isoDate,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        runs: 0,
        _runIds: new Set(),
      });
    }
    const cutoffDate = dateLabels[0];

    const usageRows = normRoot
      ? db.prepare(`
          SELECT u.run_id, u.agent_id, u.input_tokens, u.output_tokens, u.total_tokens, u.cost_usd, u.source, u.created,
                 r.goal AS run_goal, r.conversation AS conversation_id, r.created AS run_created
          FROM sa_usage u
          JOIN sa_runs r ON r.id = u.run_id
          WHERE r.project_root = ?
            AND substr(COALESCE(u.created, r.created), 1, 10) >= ?
        `).all(normRoot, cutoffDate)
      : db.prepare(`
          SELECT u.run_id, u.agent_id, u.input_tokens, u.output_tokens, u.total_tokens, u.cost_usd, u.source, u.created,
                 r.goal AS run_goal, r.conversation AS conversation_id, r.created AS run_created
          FROM sa_usage u
          LEFT JOIN sa_runs r ON r.id = u.run_id
          WHERE substr(COALESCE(u.created, r.created), 1, 10) >= ?
        `).all(cutoffDate);

    let totalTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let totalCostUsd = 0;
    let todayCostUsd = 0;
    let unknownUsageEntries = 0;
    const agentMap = new Map();
    const runCostMap = new Map();

    for (const u of usageRows) {
      const inTok = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
      const outTok = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
      const totTok = typeof u.total_tokens === 'number' ? u.total_tokens : (inTok + outTok);
      const cost = typeof u.cost_usd === 'number' ? u.cost_usd : 0;
      if (u.total_tokens == null && u.cost_usd == null) unknownUsageEntries++;

      totalTokens += totTok;
      inputTokens += inTok;
      outputTokens += outTok;
      totalCostUsd += cost;

      const dayKey = String(u.created || u.run_created || todayStr).slice(0, 10);
      if (dayKey === todayStr) todayCostUsd += cost;
      const bucket = dailyMap.get(dayKey);
      if (bucket) {
        bucket.totalTokens += totTok;
        bucket.inputTokens += inTok;
        bucket.outputTokens += outTok;
        bucket.costUsd += cost;
        if (u.run_id) bucket._runIds.add(u.run_id);
      }

      const agentKey = String(u.agent_id || '').trim() || 'unknown';
      const ag = agentMap.get(agentKey) || { agentId: agentKey, totalTokens: 0, costUsd: 0, entriesCount: 0 };
      ag.totalTokens += totTok;
      ag.costUsd += cost;
      ag.entriesCount += 1;
      agentMap.set(agentKey, ag);

      if (u.run_id) {
        const rr = runCostMap.get(u.run_id) || {
          runId: u.run_id,
          conversationId: u.conversation_id || '',
          title: u.run_goal || u.run_id,
          totalTokens: 0,
          costUsd: 0,
          created: u.run_created || u.created || '',
        };
        rr.totalTokens += totTok;
        rr.costUsd += cost;
        runCostMap.set(u.run_id, rr);
      }
    }

    const runsRows = normRoot
      ? db.prepare(`
          SELECT id, substr(created, 1, 10) AS day_key
          FROM sa_runs
          WHERE project_root = ? AND substr(created, 1, 10) >= ?
        `).all(normRoot, cutoffDate)
      : db.prepare(`
          SELECT id, substr(created, 1, 10) AS day_key
          FROM sa_runs
          WHERE substr(created, 1, 10) >= ?
        `).all(cutoffDate);
    for (const rr of runsRows) {
      const bucket = dailyMap.get(rr.day_key);
      if (bucket) bucket._runIds.add(rr.id);
    }

    const taskStats = normRoot
      ? db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN t.state IN ('DONE', 'COMPLETED', 'MERGED', 'INTEGRATED') OR t.acceptance_state = 'accepted' THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN t.state IN ('FAILED', 'CANCELLED') THEN 1 ELSE 0 END) AS failed
          FROM sa_tasks t
          JOIN sa_runs r ON r.id = t.run
          WHERE r.project_root = ? AND substr(COALESCE(t.created, r.created), 1, 10) >= ?
        `).get(normRoot, cutoffDate)
      : db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN t.state IN ('DONE', 'COMPLETED', 'MERGED', 'INTEGRATED') OR t.acceptance_state = 'accepted' THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN t.state IN ('FAILED', 'CANCELLED') THEN 1 ELSE 0 END) AS failed
          FROM sa_tasks t
          LEFT JOIN sa_runs r ON r.id = t.run
          WHERE substr(COALESCE(t.created, r.created), 1, 10) >= ?
        `).get(cutoffDate);

    const deliveryStats = normRoot
      ? db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN d.acceptance_status = 'accepted' THEN 1 ELSE 0 END) AS accepted
          FROM sa_deliveries d
          JOIN sa_runs r ON r.id = d.run_id
          WHERE r.project_root = ? AND substr(d.created, 1, 10) >= ?
        `).get(normRoot, cutoffDate)
      : db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN d.acceptance_status = 'accepted' THEN 1 ELSE 0 END) AS accepted
          FROM sa_deliveries d
          WHERE substr(d.created, 1, 10) >= ?
        `).get(cutoffDate);

    const totalTasks = Number(taskStats?.total || 0);
    const completedTasks = Number(taskStats?.completed || 0);
    const failedTasks = Number(taskStats?.failed || 0);
    const totalDeliveries = Number(deliveryStats?.total || 0);
    const acceptedDeliveries = Number(deliveryStats?.accepted || 0);

    const dailySeries = dateLabels.map(d => {
      const b = dailyMap.get(d);
      return {
        date: b.date,
        totalTokens: b.totalTokens,
        inputTokens: b.inputTokens,
        outputTokens: b.outputTokens,
        costUsd: Math.round(b.costUsd * 1e6) / 1e6,
        runs: b._runIds.size,
      };
    });

    const byAgent = Array.from(agentMap.values())
      .map(a => ({ ...a, costUsd: Math.round(a.costUsd * 1e6) / 1e6 }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd);

    const topRuns = Array.from(runCostMap.values())
      .map(r => ({ ...r, costUsd: Math.round(r.costUsd * 1e6) / 1e6 }))
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
      .slice(0, 10);

    return {
      summary: {
        days: clampedDays,
        projectRoot: normRoot || '',
        totalTokens,
        inputTokens,
        outputTokens,
        totalCostUsd: Math.round(totalCostUsd * 1e6) / 1e6,
        todayCostUsd: Math.round(todayCostUsd * 1e6) / 1e6,
        runCount: runsRows.length,
        totalTasks,
        completedTasks,
        failedTasks,
        taskSuccessRate: totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 1000) / 10 : null,
        totalDeliveries,
        acceptedDeliveries,
        deliveryAcceptRate: totalDeliveries > 0 ? Math.round((acceptedDeliveries / totalDeliveries) * 1000) / 10 : null,
        unknownUsageEntries,
      },
      dailySeries,
      byAgent,
      topRuns,
    };
  }

  return {
    getUsageAnalytics,
  };
}
