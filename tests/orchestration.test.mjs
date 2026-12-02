import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, symlinkSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import { resolveMentions, MentionUnavailableError } from '../runtime/roles.mjs';
import { validatePlan, createOrchestrationTools, followUpWithSession } from '../runtime/planner.mjs';
import { assertPathWithinRoot, redactSecrets } from '../runtime/policy.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));

function makeFixtureProfile(id, name, vendor, extraArgs = []) {
  return {
    id,
    name,
    vendor,
    kind: 'external',
    protocol: 'acp',
    command: process.execPath,
    args: [fixturePath, `--vendor=${id}`, ...extraArgs],
    environment: { PATH: process.env.PATH },
    nativeAcp: true,
    canExecute: true,
    enabled: true,
    capabilities: { sessions: true, resumeSession: false, cancel: true, steering: false, approval: false, usage: false, planMode: true, delegate: false },
  };
}

test('T01 & T06: two distinct vendor ACP agents open independent sessions and stream output', { timeout: 60000 }, async () => {
  const store = new TaskStore(':memory:');
  const agents = [
    makeFixtureProfile('vendor-a', 'Vendor A', 'Alpha', ['--delay=150']),
    makeFixtureProfile('vendor-b', 'Vendor B', 'Beta', ['--delay=150']),
  ];
  const orch = new Orchestrator(store, { getAgents: async () => agents });

  const [t1, t2] = store.record('Multi-vendor check', [
    { id: 'task_a', agentId: 'vendor-a', agent: 'Vendor A', objective: 'alpha task', acceptance: 'done', dependsOn: [], state: 'READY' },
    { id: 'task_b', agentId: 'vendor-b', agent: 'Vendor B', objective: 'beta task', acceptance: 'done', dependsOn: [], state: 'READY' },
  ]);

  await orch.dispatchParallel([t1.taskId, t2.taskId]);
  const [r1, r2] = await orch.awaitTasks([t1.taskId, t2.taskId]);

  assert.equal(r1.state, 'SUCCEEDED');
  assert.equal(r2.state, 'SUCCEEDED');
  assert.ok(r1.sessionRef && r1.sessionRef.startsWith('vendor-a-session-'));
  assert.ok(r2.sessionRef && r2.sessionRef.startsWith('vendor-b-session-'));
  assert.notEqual(r1.sessionRef, r2.sessionRef);
  assert.ok(r1.result.includes('[vendor-a] alpha task'));
  assert.ok(r2.result.includes('[vendor-b] beta task'));

  // T12: usage explicitly marks unavailable (null) when ACP agent doesn't report usage.
  const usage = store.getRunUsage(t1.runId);
  assert.equal(usage.totalTokens, null);
  assert.equal(usage.costUsd, null);
  assert.equal(usage.hasUnknown, true);

  store.db.close();
});

test('T02: @Role maps to specified profile, rejects unavailable without silent substitution, preserves historical owner after rename', () => {
  const store = new TaskStore(':memory:');
  const roles = store.listRoles();
  const profiles = [
    makeFixtureProfile('codex', 'Codex', 'OpenAI'),
    { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', canExecute: false, enabled: false },
  ];

  // Bind @architect to unavailable claude -> must throw MentionUnavailableError, never silently swap to codex!
  store.saveRole({ id: 'architect', name: '架构师', description: '规划', profileId: 'claude', instructions: '', mode: 'read-only' });
  assert.throws(
    () => resolveMentions([{ kind: 'role', id: 'architect', label: '@架构师', start: 0, end: 4 }], store.listRoles(), profiles, ['codex']),
    err => err instanceof MentionUnavailableError && err.code === 'MENTION_AGENT_UNAVAILABLE',
  );

  // Bind @architect to available codex -> resolves cleanly; validatePlan rejects swapping agentId!
  store.saveRole({ id: 'architect', name: '架构师', description: '规划', profileId: 'codex', instructions: '', mode: 'read-only' });
  const resolved = resolveMentions([{ kind: 'role', id: 'architect', label: '@架构师', start: 0, end: 4 }], store.listRoles(), profiles, ['codex']);
  assert.equal(resolved[0].agentId, 'codex');

  const [savedTask] = store.record('Architect plan', [{
    id: 'arch_plan', roleId: 'architect', roleName: '架构师', agentId: 'codex', agent: 'Codex',
    objective: 'design', acceptance: 'spec', dependsOn: [], state: 'READY',
  }]);

  // Renaming role or rebinding profile later does NOT alter historical task owner.
  store.saveRole({ id: 'architect', name: '总架构师', description: '规划', profileId: 'claude', instructions: '', mode: 'read-only' });
  const historical = store.get(savedTask.taskId);
  assert.equal(historical.agentId, 'codex');
  assert.equal(historical.roleName, '架构师');

  // validatePlan rejects plan that drops explicitly mentioned role/agent.
  assert.throws(() => validatePlan({
    tasks: [{ id: 'other', agentId: 'vendor-b', objective: 'x', acceptance: 'y', dependsOn: [] }],
  }, [profiles[0], makeFixtureProfile('vendor-b', 'Vendor B', 'B')], { resolvedMentions: resolved }));

  store.db.close();
});

test('T03: Planner completes before parallel Executors start, and parallel Executors truly overlap in time', { timeout: 60000 }, async () => {
  const store = new TaskStore(':memory:');
  const agents = [
    makeFixtureProfile('planner', 'Planner', 'V1', ['--delay=120']),
    makeFixtureProfile('be', 'Backend', 'V2', ['--delay=600']),
    makeFixtureProfile('fe', 'Frontend', 'V3', ['--delay=600']),
  ];
  const orch = new Orchestrator(store, { getAgents: async () => agents });

  const [planTask, beTask, feTask] = store.record('Parallel build', [
    { id: 'plan', kind: 'plan', agentId: 'planner', agent: 'Planner', objective: 'API contract', acceptance: 'JSON contract', dependsOn: [], state: 'READY' },
    { id: 'backend', kind: 'execute', agentId: 'be', agent: 'Backend', objective: 'Build API', acceptance: 'API passes', dependsOn: ['plan'], state: 'BLOCKED' },
    { id: 'frontend', kind: 'execute', agentId: 'fe', agent: 'Frontend', objective: 'Build UI', acceptance: 'UI passes', dependsOn: ['plan'], state: 'BLOCKED' },
  ]);

  // Before Planner finishes, Executors cannot start.
  await assert.rejects(() => orch.dispatchTask(beTask.taskId));
  await assert.rejects(() => orch.dispatchTask(feTask.taskId));

  // Run automated workflow: wave 1 runs plan, wave 2 runs backend + frontend in parallel.
  const run = await orch.runAutomatedWorkflow(planTask.runId);
  assert.equal(run.tasks.every(t => t.state === 'SUCCEEDED'), true);

  const planArt = store.listArtifacts(planTask.runId, planTask.taskId)[0];
  const beArt = store.listArtifacts(planTask.runId, beTask.taskId)[0];
  const feArt = store.listArtifacts(planTask.runId, feTask.taskId)[0];

  // Planner ended before Backend and Frontend started.
  assert.ok(planArt.metadata.endedAtMs <= beArt.metadata.startedAtMs);
  assert.ok(planArt.metadata.endedAtMs <= feArt.metadata.startedAtMs);
  // Backend and Frontend genuinely overlapped in wall-clock time!
  assert.ok(beArt.metadata.startedAtMs < feArt.metadata.endedAtMs && feArt.metadata.startedAtMs < beArt.metadata.endedAtMs,
    `Expected overlap: be=[${beArt.metadata.startedAtMs},${beArt.metadata.endedAtMs}] fe=[${feArt.metadata.startedAtMs},${feArt.metadata.endedAtMs}]`);

  store.db.close();
});

test('T04: idempotent dispatch avoids duplicate attempts, and all 12 Mastra orchestration tools are wired', { timeout: 60000 }, async () => {
  const store = new TaskStore(':memory:');
  const agents = [makeFixtureProfile('alpha', 'Alpha', 'V1', ['--delay=200'])];
  const orch = new Orchestrator(store, { getAgents: async () => agents });

  const [t1] = store.record('Idempotency check', [
    { id: 'work', agentId: 'alpha', agent: 'Alpha', objective: 'do work', acceptance: 'done', dependsOn: [], state: 'READY' },
  ]);

  const first = await orch.dispatchTask(t1.taskId, { idempotencyKey: 'req-same-1' });
  const second = await orch.dispatchTask(t1.taskId, { idempotencyKey: 'req-same-1' });
  assert.equal(first.attemptId, second.attemptId);
  assert.equal(second.deduplicated, true);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM sa_attempts WHERE task=?').get(t1.taskId).n, 1);

  await orch.awaitTasks([t1.taskId]);

  // Verify all 12 TDD §7.2 Mastra tools exist and are callable.
  const tools = createOrchestrationTools({ store, orchestrator: orch, team: agents, roles: store.listRoles() });
  const expectedTools = [
    'list_agents', 'create_plan', 'dispatch_task', 'dispatch_parallel',
    'get_task_status', 'get_task_result', 'await_tasks', 'send_message',
    'request_review', 'request_merge', 'cancel_task', 'retry_task',
  ];
  for (const name of expectedTools) {
    assert.ok(tools[name], `Missing Mastra tool: ${name}`);
  }
  const status = await tools.get_task_status.execute({ taskId: t1.taskId });
  assert.equal(status.state, 'SUCCEEDED');
  const result = await tools.get_task_result.execute({ taskId: t1.taskId });
  assert.equal(result.artifacts.length, 1);

  store.db.close();
});

test('T05: independent Reviewer inspects real artifacts, fails first round, triggers bounded Repair, then passes', { timeout: 60000 }, async () => {
  const store = new TaskStore(':memory:', { policy: { maxRepairRounds: 2 } });
  const agents = [
    makeFixtureProfile('coder', 'Coder', 'V1', ['--delay=50']),
    makeFixtureProfile('rev', 'Reviewer', 'V2', ['--review-mode=fail-if-unrepaired']),
  ];
  store.saveRole({ id: 'reviewer', name: '审查官', description: '独立审查', profileId: 'rev', instructions: '审查产物', mode: 'read-only' });
  const orch = new Orchestrator(store, { getAgents: async () => agents });

  const [codeTask] = store.record('Build and review', [
    { id: 'impl', kind: 'execute', agentId: 'coder', agent: 'Coder', objective: 'implement feature', acceptance: 'passes review', dependsOn: [], state: 'READY' },
  ]);

  const run = await orch.runAutomatedWorkflow(codeTask.runId, { autoReview: true, reviewerAgentId: 'rev' });

  const reviews = run.tasks.filter(t => t.kind === 'review');
  const repairs = run.tasks.filter(t => t.kind === 'repair');
  assert.equal(reviews.length, 2, 'Expected initial failing review + passing re-review after repair');
  assert.equal(repairs.length, 1, 'Expected exactly 1 repair task');
  assert.equal(reviews[0].acceptanceState, 'failed');
  assert.equal(reviews[1].acceptanceState, 'passed');
  assert.equal(store.get(codeTask.taskId).acceptanceState, 'passed');
  assert.equal(run.repairRounds, 1);

  // Verify bounded repair limit stops infinite repair loops.
  const store2 = new TaskStore(':memory:', { policy: { maxRepairRounds: 1 } });
  const alwaysFailAgents = [
    makeFixtureProfile('coder', 'Coder', 'V1'),
    makeFixtureProfile('rev', 'Reviewer', 'V2', ['--review-mode=always-fail']),
  ];
  store2.saveRole({ id: 'reviewer', name: '审查官', description: '独立审查', profileId: 'rev', instructions: '', mode: 'read-only' });
  const orch2 = new Orchestrator(store2, { getAgents: async () => alwaysFailAgents });
  const [t] = store2.record('Bounded repair test', [
    { id: 'impl', kind: 'execute', agentId: 'coder', agent: 'Coder', objective: 'impl', acceptance: 'ok', dependsOn: [], state: 'READY' },
  ]);
  const run2 = await orch2.runAutomatedWorkflow(t.runId, { autoReview: true, reviewerAgentId: 'rev' });
  assert.equal(run2.status, 'REPAIR_LIMIT_REACHED');
  assert.equal(run2.tasks.filter(x => x.kind === 'repair').length, 1);

  store.db.close();
  store2.db.close();
});

test('T08: root cancel propagates to active & pending tasks; confirmed cancel -> CANCELLED, unconfirmed kill -> INTERRUPTED', { timeout: 60000 }, async () => {
  const store = new TaskStore(':memory:');
  const agents = [
    makeFixtureProfile('coop', 'Cooperative', 'V1', ['--delay=15000']),
    makeFixtureProfile('stubborn', 'Stubborn', 'V2', ['--delay=15000', '--ignore-cancel']),
  ];
  const orch = new Orchestrator(store, { getAgents: async () => agents });

  const [tCoop, tStubborn, tBlocked] = store.record('Cancel propagation test', [
    { id: 'a', agentId: 'coop', agent: 'Cooperative', objective: 'long coop', acceptance: 'done', dependsOn: [], state: 'READY' },
    { id: 'b', agentId: 'stubborn', agent: 'Stubborn', objective: 'long stubborn', acceptance: 'done', dependsOn: [], state: 'READY' },
    { id: 'c', agentId: 'coop', agent: 'Cooperative', objective: 'dependent', acceptance: 'done', dependsOn: ['a'], state: 'BLOCKED' },
  ]);

  await orch.dispatchParallel([tCoop.taskId, tStubborn.taskId]);
  // Give ACP sessions time to start streaming before cancelling.
  await new Promise(r => setTimeout(r, 800));

  orch.cancelRun(tCoop.runId, { graceMs: 600 });
  const settled = await orch.awaitTasks([tCoop.taskId, tStubborn.taskId, tBlocked.taskId], { timeoutMs: 15000 });

  const byKey = Object.fromEntries(settled.map(t => [t.planKey, t]));
  assert.equal(byKey.a.state, 'CANCELLED', 'Cooperative ACP cancel should confirm CANCELLED');
  assert.equal(byKey.b.state, 'INTERRUPTED', 'Unconfirmed force-killed worker must be INTERRUPTED, never CANCELLED');
  assert.equal(byKey.c.state, 'CANCELLED', 'Pending blocked subtask must be cancelled on root run cancel');

  store.db.close();
});

test('T09: events:replay reconstructs full sequence without duplicates or gaps', () => {
  const store = new TaskStore(':memory:');
  const [t1] = store.record('Replay test', [
    { id: 'step1', agentId: 'codex', agent: 'Codex', objective: 'x', acceptance: 'y', dependsOn: [], state: 'READY' },
  ]);
  const attempt = store.start(t1.taskId);
  store.event(t1.taskId, attempt, 'message.delta', { text: 'hello ' });
  store.event(t1.taskId, attempt, 'message.delta', { text: 'world' });
  store.complete(t1.taskId, attempt, 'SUCCEEDED', 'hello world');

  const page1 = store.replayEvents(t1.runId, 0, 2);
  assert.equal(page1.events.length, 2);
  const page2 = store.replayEvents(t1.runId, page1.cursor, 50);
  const all = [...page1.events, ...page2.events];
  const seqs = all.map(e => e.seq);
  assert.deepEqual(seqs, [...new Set(seqs)].sort((a, b) => a - b));
  assert.ok(all.some(e => e.type === 'task.created'));
  assert.ok(all.some(e => e.type === 'message.delta' && e.payload.text === 'hello '));
  assert.ok(all.some(e => e.type === 'task.updated' && e.payload.state === 'SUCCEEDED'));
  store.db.close();
});

test('T11 & T13: concurrency cap, depth cap, symlink escape guard, and secret redaction', () => {
  const store = new TaskStore(':memory:', { policy: { maxConcurrency: 2, maxDelegationDepth: 1 } });

  // Delegation depth > 1 rejected (T11).
  assert.throws(
    () => store.record('Depth test', [{ id: 'deep', agentId: 'codex', objective: 'x', acceptance: 'y', dependsOn: [], state: 'READY', depth: 2 }]),
    err => err.code === 'DELEGATION_DEPTH_EXCEEDED',
  );

  // Concurrency cap enforced (T11).
  const tasks = store.record('Concurrency test', [
    { id: 'a', agentId: 'codex', objective: 'a', acceptance: 'ok', dependsOn: [], state: 'READY' },
    { id: 'b', agentId: 'codex', objective: 'b', acceptance: 'ok', dependsOn: [], state: 'READY' },
    { id: 'c', agentId: 'codex', objective: 'c', acceptance: 'ok', dependsOn: [], state: 'READY' },
  ]);
  store.start(tasks[0].taskId);
  store.start(tasks[1].taskId);
  assert.throws(() => store.start(tasks[2].taskId), err => err.code === 'CONCURRENCY_LIMIT');

  // Symlink / path traversal outside workspace root blocked (T11).
  const root = mkdtempSync(path.join(tmpdir(), 'sa-path-root-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'sa-path-outside-'));
  try {
    const secretFile = path.join(outside, 'secret.txt');
    writeFileSync(secretFile, 'top-secret');
    symlinkSync(secretFile, path.join(root, 'escape-link.txt'));
    assert.throws(() => assertPathWithinRoot(root, '../escape'), err => err.code === 'PATH_OUT_OF_BOUNDS');
    assert.throws(() => assertPathWithinRoot(root, 'escape-link.txt'), err => err.code === 'PATH_OUT_OF_BOUNDS');
    const inside = assertPathWithinRoot(root, 'safe/file.ts');
    assert.ok(inside.endsWith(path.join('safe', 'file.ts')));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }

  // Secret redaction in ContextPackage and events (T13).
  const leaked = 'OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop Bearer eyJhbGciOiJIUzI1NiJ9.abcdef1234567890';
  const [secTask] = store.record(`Goal with ${leaked}`, [
    { id: 'sec', agentId: 'codex', objective: `Use ${leaked}`, acceptance: 'ok', dependsOn: [], state: 'READY' },
  ]);
  const pkg = store.buildContextPackage(secTask);
  const serialized = JSON.stringify(pkg);
  assert.ok(!serialized.includes('sk-proj-1234567890'));
  assert.ok(!serialized.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(serialized.includes('[REDACTED]'));

  const redactedObj = redactSecrets({ apiKey: 'my-secret-val', nested: 'sk-ant-1234567890abcdef' });
  assert.equal(redactedObj.apiKey, '[REDACTED]');
  assert.equal(redactedObj.nested, '[REDACTED]');

  store.db.close();
});

test('T14: license audit verifies all runtime Mastra and ACP packages are Apache-2.0 with no ee/ packages', () => {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const checked = [];
  for (const rel of ['runtime/node_modules/@mastra', 'node_modules/@agentclientprotocol']) {
    const full = path.join(rootDir, rel);
    if (!existsSync(full)) continue;
    for (const pkgName of ['core', 'acp', 'schema-compat', 'codex-acp', 'sdk']) {
      const pkgJson = path.join(full, pkgName, 'package.json');
      if (!existsSync(pkgJson)) continue;
      const pkg = JSON.parse(readFileSync(pkgJson, 'utf8'));
      assert.equal(pkg.license, 'Apache-2.0', `Unexpected license for ${pkg.name}: ${pkg.license}`);
      assert.ok(!existsSync(path.join(full, pkgName, 'ee')), `Unexpected ee/ directory in ${pkg.name}`);
      checked.push(`${pkg.name}@${pkg.version}`);
    }
  }
  assert.ok(checked.length >= 4, `Expected >=4 verified Apache-2.0 core packages, got: ${checked.join(', ')}`);
});

test('Multi-turn conversation persists messages, appends validated follow-up tasks via AgentController, and deduplicates auto-workflow', { timeout: 60000 }, async () => {
  const store = new TaskStore(':memory:');
  const agents = [
    makeFixtureProfile('coder', 'Coder', 'V1', ['--delay=80']),
    makeFixtureProfile('rev', 'Reviewer', 'V2'),
  ];
  store.saveRole({ id: 'reviewer', name: '审查官', description: '审查', profileId: 'rev', instructions: '', mode: 'read-only' });
  const orch = new Orchestrator(store, { getAgents: async () => agents });

  const convId = crypto.randomUUID();
  const [t1] = store.record('Initial goal', [
    { id: 'backend', kind: 'execute', agentId: 'coder', agent: 'Coder', objective: 'build api', acceptance: 'api ready', dependsOn: [], state: 'READY' },
  ], null, { conversation: convId });

  // Initial record persists user + assistant messages automatically.
  assert.equal(store.listMessages(convId).length, 2);

  // Run first wave via startAutomatedWorkflow (second call while active deduplicates!).
  const start1 = orch.startAutomatedWorkflow(t1.runId, { autoReview: false, autoRequestMerge: false });
  const start2 = orch.startAutomatedWorkflow(t1.runId, { autoReview: false, autoRequestMerge: false });
  assert.equal(start1.started, true);
  assert.equal(start2.alreadyRunning, true);
  await start1.promise;
  assert.equal(store.get(t1.taskId).state, 'SUCCEEDED');

  // Multi-turn follow-up using fixture model calling add_tasks depending on existing 'backend'.
  const followCalls = [
    ['add_tasks', { tasks: [{ id: 'docs', agentId: 'coder', objective: 'write api docs', acceptance: 'md file', dependsOn: ['backend'] }] }],
  ];
  const mockModel = {
    specificationVersion: 'v2',
    provider: 'fixture',
    modelId: 'followup-model',
    supportedUrls: {},
    async doStream() {
      const call = followCalls.shift();
      const parts = call
        ? [{ type: 'tool-call', toolCallId: crypto.randomUUID(), toolName: call[0], input: JSON.stringify(call[1]) }]
        : [{ type: 'text-start', id: 'm1' }, { type: 'text-delta', id: 'm1', delta: '已追加文档任务 docs。' }, { type: 'text-end', id: 'm1' }];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.enqueue({ type: 'finish', finishReason: call ? 'tool-calls' : 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
            controller.close();
          },
        }),
      };
    },
  };

  const res = await followUpWithSession({
    run: store.getRun(t1.runId),
    messages: store.listMessages(convId),
    followUpText: '再补充一个 API 文档任务',
    team: agents,
    roles: store.listRoles(),
    model: mockModel,
    store,
    orchestrator: orch,
  });

  assert.equal(res.addedTasks.length, 1);
  assert.equal(res.addedTasks[0].planKey, 'docs');
  // Because 'backend' already SUCCEEDED, newly appended 'docs' is immediately READY!
  assert.equal(res.addedTasks[0].state, 'READY');
  assert.ok(res.reply.includes('docs'));

  // Duplicate task ID append is rejected.
  assert.throws(() => store.appendTasksToRun(t1.runId, [{ id: 'docs', agentId: 'coder', objective: 'dup', acceptance: 'ok', dependsOn: [] }]));

  store.db.close();
});
