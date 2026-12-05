import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskStore } from '../runtime/task-store.mjs';
import { createAutomationRepo } from '../runtime/store/automation-repo.mjs';
import { createAnalyticsRepo } from '../runtime/store/analytics-repo.mjs';
import { createSearchRepo } from '../runtime/store/search-repo.mjs';
import { registerRolesIpc } from '../runtime/ipc/roles-ipc.mjs';
import { registerProjectGitIpc } from '../runtime/ipc/project-git-ipc.mjs';
import { registerSettingsMiscIpc } from '../runtime/ipc/settings-misc-ipc.mjs';

test('TaskStore delegated repos (automation, analytics, search) work identically standalone and via TaskStore', () => {
  const store = new TaskStore(':memory:');
  try {
    const normalizeProjectRootPath = p => (typeof p === 'string' && p.trim() ? p.trim() : null);
    const automationRepo = createAutomationRepo({ db: store.db, normalizeProjectRootPath });
    const analyticsRepo = createAnalyticsRepo({ db: store.db, normalizeProjectRootPath });
    const searchRepo = createSearchRepo({ db: store.db, normalizeProjectRootPath });

    // 1. Task Templates CRUD + builtin guard
    const initialTemplates = store.listTaskTemplates();
    assert.ok(initialTemplates.some(t => t.builtin), 'Expected built-in templates');
    const builtinId = initialTemplates.find(t => t.builtin).id;
    assert.throws(() => automationRepo.saveTaskTemplate({ id: builtinId, name: 'x', prompt: 'y' }));
    assert.throws(() => store.deleteTaskTemplate(builtinId));

    const savedTpl = store.saveTaskTemplate({
      name: 'UX Smoke Check',
      description: 'Run unit checks',
      prompt: 'Execute node --test on workspace',
      tags: ['test', 'ux'],
      autopilotMode: true,
    });
    assert.ok(savedTpl.id.startsWith('tpl-'));
    assert.ok(automationRepo.listTaskTemplates().some(t => t.id === savedTpl.id && t.name === 'UX Smoke Check'));
    assert.equal(store.deleteTaskTemplate(savedTpl.id).deleted, true);

    // 2. Project Memory CRUD + prompt composition
    const mem = store.saveProjectMemory({
      projectRoot: '/tmp/orca-ux-demo',
      category: 'rule',
      title: 'Keep CSP clean',
      content: 'Never use innerHTML in renderer scripts.',
      enabled: true,
      pinned: true,
    });
    assert.equal(store.listProjectMemory('/tmp/orca-ux-demo').length, 1);
    assert.match(store.getEffectiveProjectMemoryPrompt('/tmp/orca-ux-demo'), /Keep CSP clean/);
    store.toggleProjectMemory(mem.id, false);
    assert.equal(automationRepo.getEffectiveProjectMemoryPrompt('/tmp/orca-ux-demo'), '');
    assert.equal(store.deleteProjectMemory(mem.id).deleted, true);

    // 3. Scheduled Tasks CRUD + recordScheduledTaskRun
    const sched = store.saveScheduledTask({
      name: 'Nightly Check',
      projectRoot: '/tmp/orca-ux-demo',
      cronExpr: '0 2 * * *',
      prompt: 'Run test suite',
    });
    assert.equal(store.listScheduledTasks({ projectRoot: '/tmp/orca-ux-demo' }).length, 1);
    const updatedSched = automationRepo.recordScheduledTaskRun(sched.id, {
      lastRunAt: '2026-12-05T02:00:00.000Z',
      lastRunStatus: 'SUCCEEDED',
      lastRunId: 'run-sched-1',
    });
    assert.equal(updatedSched.lastRunStatus, 'SUCCEEDED');
    assert.equal(store.deleteScheduledTask(sched.id).deleted, true);

    // 4. Analytics & Search delegation
    const convId = 'conv-ux-refactor-1';
    store.upsertConversation({ id: convId, title: 'UX Refactor Thread', projectRoot: '/tmp/orca-ux-demo' });
    store.addMessage({
      conversationId: convId,
      role: 'user',
      content: 'Investigate search keyword uxToken with key sk-proj-secret1234567890abcdef123456',
    });
    const tasks = store.record(
      'Refactor modules',
      [{ id: 't1', agentId: 'codex', objective: 'Split stores', acceptance: 'Passes', dependsOn: [] }],
      'req-ux-ref-1',
      { conversation: convId, projectRoot: '/tmp/orca-ux-demo' },
    );
    store.recordUsage({
      runId: tasks[0].runId,
      taskId: tasks[0].taskId,
      agentId: 'codex',
      inputTokens: 400,
      outputTokens: 600,
      totalTokens: 1000,
      costUsd: 0.12,
      source: 'api',
    });

    const report = store.getUsageAnalytics({ days: 7, projectRoot: '/tmp/orca-ux-demo' });
    const directReport = analyticsRepo.getUsageAnalytics({ days: 7, projectRoot: '/tmp/orca-ux-demo' });
    assert.deepEqual(report, directReport);
    assert.equal(report.summary.totalTokens, 1000);
    assert.equal(report.byAgent[0].agentId, 'codex');

    const emptySearch = store.searchWorkspaceContent('', { projectRoot: '/tmp/orca-ux-demo' });
    assert.ok(emptySearch.some(item => item.kind === 'conversation' && item.id === convId));
    const kwSearch = searchRepo.searchWorkspaceContent('uxToken', { projectRoot: '/tmp/orca-ux-demo' });
    const msgHit = kwSearch.find(item => item.kind === 'message');
    assert.ok(msgHit, 'Expected message match for uxToken');
    assert.ok(!msgHit.snippet.includes('sk-proj-secret1234567890abcdef123456'));
  } finally {
    store.db.close();
  }
});

test('Extracted IPC modules register all expected channels cleanly without duplicates', async () => {
  const store = new TaskStore(':memory:');
  try {
    const handlers = new Map();
    const handle = (ch, fn) => {
      assert.equal(handlers.has(ch), false, `Duplicate IPC channel registration: ${ch}`);
      handlers.set(ch, fn);
    };

    registerRolesIpc({
      handle,
      store,
      listAgents: async () => [],
      dialog: { showSaveDialog: async () => ({ canceled: true }), showOpenDialog: async () => ({ canceled: true }) },
      app: { getPath: () => '/tmp' },
      getMainWindow: () => null,
      isE2E: true,
    });
    registerProjectGitIpc({
      handle,
      getActiveProjectRoot: () => '/tmp/orca-ux-demo',
      emitWorkspaceChanged: () => {},
    });

    let resetCalledWith = null;
    registerSettingsMiscIpc({
      handle,
      store,
      defaultAcpComplianceGuard: {
        getStatus: () => ({ healthy: true }),
        resetCircuit: id => { resetCalledWith = id; },
      },
      logger: { readRecent: limit => [{ limit }] },
      notificationCoordinator: { getState: () => ({ unreadCount: 2 }) },
      getActiveProjectRoot: () => '/tmp/orca-ux-demo',
    });

    const expectedChannels = [
      'roles:list', 'roles:save', 'roles:create', 'roles:delete', 'roles:reset', 'roles:meta',
      'roles:export', 'roles:import-pick', 'roles:import-apply',
      'project:inspect', 'project:changes', 'project:file_diff', 'project:apply_hunk',
      'project:worktrees_list', 'project:worktrees_remove', 'project:stage', 'project:unstage',
      'project:discard', 'project:commit', 'project:switch_branch', 'project:push_explicit',
      'project:generate_commit_msg', 'project:tree', 'project:read_file', 'project:search_files',
      'compliance:status', 'compliance:reset_circuit', 'diagnostics:logs', 'notifications:state',
      'search:workspace', 'templates:list', 'templates:save', 'templates:delete',
    ];
    for (const ch of expectedChannels) {
      assert.ok(handlers.has(ch), `Missing IPC handler: ${ch}`);
    }
    assert.equal(handlers.size, expectedChannels.length);

    assert.ok(handlers.get('roles:meta')().capabilities);
    assert.deepEqual(handlers.get('compliance:status')(), { healthy: true });
    handlers.get('compliance:reset_circuit')(' codex ');
    assert.equal(resetCalledWith, 'codex');
    assert.deepEqual(handlers.get('diagnostics:logs')(10), [{ limit: 10 }]);
    assert.deepEqual(handlers.get('notifications:state')(), { unreadCount: 2 });
    assert.ok(Array.isArray(handlers.get('templates:list')()));
    assert.ok(Array.isArray(handlers.get('search:workspace')({ query: '', projectRoot: undefined })));
    assert.throws(() => handlers.get('project:read_file')(''), /Invalid file path/);
    assert.throws(() => handlers.get('project:file_diff')('   '), /Invalid file path/);
  } finally {
    store.db.close();
  }
});
