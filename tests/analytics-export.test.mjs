import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TaskStore } from '../runtime/task-store.mjs';
import { buildAnalyticsReport } from '../runtime/analytics.mjs';
import { renderConversationMarkdown } from '../runtime/export-markdown.mjs';
import { sanitizeAppSettings } from '../runtime/app-settings.mjs';

test('buildAnalyticsReport aggregates usage, dailySeries padding, byAgent, topRuns, and budget warning', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-analytics-test-'));
  const dbPath = path.join(dir, 'store.db');
  const store = new TaskStore(dbPath);
  try {
    const convId = 'conv-analytics-1';
    store.upsertConversation({ id: convId, title: 'Analytics Demo', projectRoot: dir });
    const tasks = store.record(
      'Implement token dashboard',
      [
        { id: 't1', agentId: 'codex', objective: 'Build backend', acceptance: 'Done', dependsOn: [] },
        { id: 't2', agentId: 'claude', objective: 'Write tests', acceptance: 'Pass', dependsOn: ['t1'] },
      ],
      'req-ana-1',
      { conversation: convId, projectRoot: dir },
    );
    const runId = tasks[0].runId;
    store.db.prepare("UPDATE sa_tasks SET state='DONE', acceptance_state='accepted' WHERE id=?").run(tasks[0].taskId);
    store.db.prepare("UPDATE sa_tasks SET state='FAILED' WHERE id=?").run(tasks[1].taskId);

    store.recordUsage({
      runId,
      taskId: tasks[0].taskId,
      agentId: 'codex',
      inputTokens: 1200,
      outputTokens: 800,
      totalTokens: 2000,
      costUsd: 0.42,
      source: 'api',
    });
    store.recordUsage({
      runId,
      taskId: tasks[1].taskId,
      agentId: 'claude',
      inputTokens: 500,
      outputTokens: 300,
      totalTokens: 800,
      costUsd: 0.18,
      source: 'api',
    });

    const del = store.ensureDeliveryForRun(runId, { title: 'Analytics delivery' });
    store.db.prepare("UPDATE sa_deliveries SET acceptance_status='accepted' WHERE id=?").run(del.id);

    const warnSettings = sanitizeAppSettings({ dailyBudgetWarnUsd: 0.5 });
    assert.equal(warnSettings.dailyBudgetWarnUsd, 0.5);

    const report = buildAnalyticsReport({
      store,
      appSettings: warnSettings,
      days: 7,
      projectRoot: dir,
    });
    assert.equal(report.summary.totalTokens, 2800);
    assert.equal(report.summary.inputTokens, 1700);
    assert.equal(report.summary.outputTokens, 1100);
    assert.equal(report.summary.totalCostUsd, 0.6);
    assert.equal(report.summary.todayCostUsd, 0.6);
    assert.equal(report.summary.taskSuccessRate, 50);
    assert.equal(report.summary.deliveryAcceptRate, 100);
    assert.equal(report.dailySeries.length, 7);
    assert.equal(report.dailySeries.at(-1).totalTokens, 2800);
    assert.equal(report.byAgent[0].agentId, 'codex');
    assert.equal(report.byAgent[0].totalTokens, 2000);
    assert.equal(report.topRuns.length, 1);
    assert.equal(report.budget.exceeded, true);

    const quietReport = buildAnalyticsReport({
      store,
      appSettings: sanitizeAppSettings({ dailyBudgetWarnUsd: 2.0 }),
      days: 7,
      projectRoot: dir,
    });
    assert.equal(quietReport.budget.exceeded, false);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderConversationMarkdown formats messages/runs and redacts secret tokens', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-export-test-'));
  const dbPath = path.join(dir, 'store.db');
  const store = new TaskStore(dbPath);
  try {
    const convId = 'conv-export-1';
    store.upsertConversation({ id: convId, title: 'Export Safety Report', projectRoot: dir });
    store.addMessage({
      conversationId: convId,
      role: 'user',
      content: 'Use key sk-proj-topsecretvalue1234567890abcdef and ghp_abcdefghijklmnopqrstuvwxyz1234567890',
    });
    store.addMessage({
      conversationId: convId,
      role: 'assistant',
      content: 'Configured securely.',
    });
    const tasks = store.record(
      'Run safe verification',
      [{ id: 't1', agentId: 'codex', objective: 'Verify endpoint', acceptance: 'OK', dependsOn: [] }],
      'req-exp-1',
      { conversation: convId, projectRoot: dir },
    );
    store.recordUsage({
      runId: tasks[0].runId,
      taskId: tasks[0].taskId,
      agentId: 'codex',
      totalTokens: 1500,
      costUsd: 0.05,
      source: 'api',
    });

    const { markdown, suggestedFilename } = renderConversationMarkdown(store, convId);
    assert.equal(suggestedFilename, 'Export-Safety-Report.md');
    assert.ok(markdown.includes('# Export Safety Report'));
    assert.ok(markdown.includes('## 对话记录'));
    assert.ok(markdown.includes('## 任务与执行汇总'));
    assert.ok(markdown.includes('Configured securely.'));
    assert.ok(!markdown.includes('sk-proj-topsecretvalue'));
    assert.ok(!markdown.includes('ghp_abcdefghijklmnopqrstuvwxyz'));
    assert.ok(markdown.includes('[REDACTED]'));
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
