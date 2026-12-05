import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';
import {
  DEFAULT_ROLES,
  applyRoleOverrides,
  buildRoleSnapshot,
  loadRoleSkillInstructions,
  parseRoleExport,
  ROLE_EXPORT_FORMAT,
  extractMentionsFromText,
  findRoleByCapability,
  normalizeRoleConfig,
  resolveMentions,
  summarizeRolesForAgent,
} from '../runtime/roles.mjs';

const profiles = [
  { id: 'codex', name: 'Codex', canExecute: true, enabled: true },
  { id: 'claude', name: 'Claude', canExecute: true, enabled: true },
];

test('roles: built-in roles are seeded with capabilities and builtin flag', () => {
  const store = new TaskStore(':memory:');
  const roles = store.listRoles();
  assert.deepEqual(roles.map(r => r.id), DEFAULT_ROLES.map(r => r.id));
  assert.ok(roles.every(r => r.builtin && r.enabled));
  assert.deepEqual(store.getRole('reviewer').config.capabilities, ['review', 'test']);
  store.db.close();
});

test('roles: create custom role, mention it, and route by capability', () => {
  const store = new TaskStore(':memory:');
  const roles = store.createRole({
    id: 'qa',
    name: '测试工程师',
    description: '负责编写与执行端到端测试',
    profileId: 'claude',
    mode: 'workspace-write',
    instructions: '优先补齐回归用例。',
    config: { capabilities: ['test', 'review', 'review'] },
  });
  const qa = roles.find(r => r.id === 'qa');
  assert.ok(qa);
  assert.equal(qa.builtin, false);
  assert.deepEqual(qa.config.capabilities, ['test', 'review']);
  assert.equal(roles.at(-1).id, 'qa', 'new roles are appended in display order');

  // Unknown capability is rejected.
  assert.throws(
    () => store.createRole({ id: 'bad', name: '坏职位', profileId: 'codex', config: { capabilities: ['nope'] } }),
    err => err.code === 'INVALID_ROLE_CONFIG',
  );

  // Duplicate id / name are rejected.
  assert.throws(() => store.createRole({ id: 'qa', name: '另一个', profileId: 'codex' }), err => err.code === 'ROLE_ID_TAKEN');
  assert.throws(() => store.createRole({ id: 'qa2', name: '测试工程师', profileId: 'codex' }), err => err.code === 'ROLE_NAME_TAKEN');
  assert.throws(() => store.createRole({ id: 'qa3', name: '带 空格', profileId: 'codex' }), err => err.code === 'INVALID_ROLE_NAME');

  // @mention of the custom role resolves to its bound agent.
  const mentions = extractMentionsFromText('请 @测试工程师 补测试', store.listRoles(), profiles);
  const resolved = resolveMentions(mentions, store.listRoles(), profiles);
  assert.equal(resolved[0].roleId, 'qa');
  assert.equal(resolved[0].agentId, 'claude');
  assert.equal(resolved[0].mode, 'workspace-write');

  // Capability lookup: prefer the role bound to the requested agent.
  assert.equal(findRoleByCapability(store.listRoles(), 'review', { preferAgentId: 'claude' }).id, 'qa');
  assert.equal(findRoleByCapability(store.listRoles(), 'review').id, 'reviewer');
  assert.equal(findRoleByCapability(store.listRoles(), 'review', { preferId: 'architect' }).id, 'architect');
  assert.equal(findRoleByCapability([], 'review'), null);

  // Supervisor catalog exposes description + capabilities so it can route to the new role.
  assert.deepEqual(summarizeRolesForAgent(store.listRoles(), 'claude'), [{
    id: 'qa',
    name: '测试工程师',
    mode: 'workspace-write',
    description: '负责编写与执行端到端测试',
    capabilities: ['test', 'review'],
  }]);
  store.db.close();
});

test('roles: saveRole without config keeps stored config (legacy callers)', () => {
  const store = new TaskStore(':memory:');
  store.saveRole({ id: 'reviewer', name: '审查官', description: '审查', profileId: 'claude', instructions: '', mode: 'read-only' });
  const reviewer = store.getRole('reviewer');
  assert.equal(reviewer.profileId, 'claude');
  assert.deepEqual(reviewer.config.capabilities, ['review', 'test']);

  store.saveRole({ ...reviewer, config: { capabilities: ['review'] } });
  assert.deepEqual(store.getRole('reviewer').config.capabilities, ['review']);
  store.db.close();
});

test('roles: soft delete hides role from mentions but keeps it for historical tasks; reset restores built-in', () => {
  const store = new TaskStore(':memory:');
  const [task] = store.record('Review', [{
    id: 'r1', roleId: 'reviewer', roleName: '审查官', agentId: 'codex', agent: 'Codex',
    objective: 'review', acceptance: 'ok', dependsOn: [], state: 'READY',
  }]);

  store.deleteRole('reviewer');
  assert.equal(store.listRoles().some(r => r.id === 'reviewer'), false);
  assert.equal(store.getRole('reviewer'), null);
  assert.equal(store.getRole('reviewer', { includeDisabled: true }).enabled, false);
  assert.throws(() => store.deleteRole('reviewer'), err => err.code === 'ROLE_NOT_FOUND');

  // Explicit mention of a deleted role fails instead of silently substituting.
  assert.throws(
    () => resolveMentions([{ kind: 'role', id: 'reviewer', label: '@审查官' }], store.listRoles(), profiles),
    err => err.code === 'MENTION_AGENT_UNAVAILABLE',
  );

  // Historical task still gets the role instructions in its context package.
  const pkg = store.buildContextPackage(store.get(task.taskId));
  assert.ok(pkg.instructions.some(line => line.includes('REVIEW_PASSED')));
  assert.equal(store.get(task.taskId).roleName, '审查官');

  // Name of a deleted role can be reused.
  store.createRole({ id: 'auditor', name: '审查官', profileId: 'codex' });
  assert.throws(() => store.resetRole('reviewer'), err => err.code === 'ROLE_NAME_TAKEN');
  store.deleteRole('auditor');

  store.saveRole({ id: 'reviewer', name: '改名审查', description: 'x', profileId: 'claude', instructions: 'y', mode: 'workspace-write' });
  store.resetRole('reviewer');
  const restored = store.getRole('reviewer');
  assert.equal(restored.enabled, true);
  assert.equal(restored.name, '审查官');
  assert.equal(restored.mode, 'read-only');
  assert.equal(restored.profileId, 'claude', 'reset keeps the agent binding');
  assert.throws(() => store.resetRole('auditor'), err => err.code === 'ROLE_NOT_BUILTIN');
  store.db.close();
});

test('roles: legacy database gets new columns, missing built-ins and capabilities on boot', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-roles-'));
  const file = path.join(dir, 'tasks.db');
  try {
    // Simulate a database created by the previous release (no config/enabled/builtin columns, one role missing).
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE sa_roles (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, profile_id TEXT NOT NULL,
        instructions TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL DEFAULT 'read-only', updated TEXT DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO sa_roles(id,name,description,profile_id,instructions,mode)
        VALUES('reviewer','资深审查','用户改过的描述','claude','自定义指令','read-only');
    `);
    legacy.close();

    const store = new TaskStore(file);
    const reviewer = store.getRole('reviewer');
    assert.equal(reviewer.name, '资深审查', 'user edits are preserved');
    assert.equal(reviewer.profileId, 'claude');
    assert.equal(reviewer.builtin, true);
    assert.deepEqual(reviewer.config.capabilities, ['review', 'test']);
    assert.deepEqual(new Set(store.listRoles().map(r => r.id)), new Set(DEFAULT_ROLES.map(r => r.id)));

    // A soft-deleted built-in must stay deleted across restarts.
    store.deleteRole('architect');
    store.db.close();
    const reopened = new TaskStore(file);
    assert.equal(reopened.getRole('architect'), null);
    reopened.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('roles: normalizeRoleConfig strips unknown keys and fills defaults', () => {
  const empty = { capabilities: [], model: null, agentConfig: {}, skills: [] };
  assert.deepEqual(normalizeRoleConfig(undefined), empty);
  assert.deepEqual(normalizeRoleConfig({ capabilities: ['plan'], foo: 1 }), { ...empty, capabilities: ['plan'] });
  assert.deepEqual(
    normalizeRoleConfig({ model: '  ', agentConfig: { reasoning_effort: 'high', speed: '' }, skills: ['a', 'a', ' b '] }),
    { ...empty, agentConfig: { reasoning_effort: 'high' }, skills: ['a', 'b'] },
  );
  assert.throws(() => normalizeRoleConfig({ skills: Array.from({ length: 13 }, (_, i) => `s${i}`) }), err => err.code === 'INVALID_ROLE_CONFIG');
  assert.throws(() => normalizeRoleConfig({ agentConfig: { x: 1 } }), err => err.code === 'INVALID_ROLE_CONFIG');
});

test('roles P2: task snapshot freezes role settings at creation time', () => {
  const store = new TaskStore(':memory:');
  store.saveRole({
    ...store.getRole('backend'),
    instructions: '第一版指令',
    config: { capabilities: ['implement'], model: 'gpt-x', agentConfig: { reasoning_effort: 'high' }, skills: ['tdd'] },
  });
  const [task] = store.record('Build', [{
    id: 'b1', roleId: 'backend', roleName: '后端工程师', agentId: 'codex', agent: 'Codex',
    objective: 'build', acceptance: 'ok', dependsOn: [], state: 'READY',
  }]);
  const added = store.addTaskToRun(task.runId, {
    id: 'b2', roleId: 'backend', agentId: 'codex', objective: 'more', acceptance: 'ok', dependsOn: [],
  });
  const noRole = store.addTaskToRun(task.runId, { id: 'n1', agentId: 'codex', objective: 'x', acceptance: 'ok', dependsOn: [] });

  // Edit the role after the tasks were planned.
  store.saveRole({ ...store.getRole('backend'), instructions: '第二版指令', config: { capabilities: ['implement'], model: 'gpt-y' } });

  for (const id of [task.taskId, added.taskId]) {
    const t = store.get(id);
    assert.equal(t.roleSnapshot.instructions, '第一版指令');
    assert.equal(t.roleSnapshot.config.model, 'gpt-x');
    assert.deepEqual(t.roleSnapshot.config.skills, ['tdd']);
    assert.equal(t.roleSnapshot.profileId, 'codex');
    const pkg = store.buildContextPackage(t);
    assert.ok(pkg.instructions.includes('第一版指令'));
    assert.ok(!pkg.instructions.includes('第二版指令'));
  }
  assert.equal(store.get(noRole.taskId).roleSnapshot, undefined);

  // New tasks pick up the edited role.
  const later = store.addTaskToRun(task.runId, { id: 'b3', roleId: 'backend', agentId: 'codex', objective: 'y', acceptance: 'ok', dependsOn: [] });
  assert.equal(store.get(later.taskId).roleSnapshot.config.model, 'gpt-y');

  // Legacy task without snapshot falls back to the live role.
  store.db.prepare('UPDATE sa_tasks SET spec=json_remove(spec, \'$.roleSnapshot\') WHERE id=?').run(task.taskId);
  assert.ok(store.buildContextPackage(store.get(task.taskId)).instructions.includes('第二版指令'));
  store.db.close();
});

test('roles P2: overrides apply only on the agent the role was configured for', () => {
  const profile = { id: 'codex', selectedModel: 'default-m', selectedConfig: { reasoning_effort: 'low', speed: 'fast' } };
  const snapshot = buildRoleSnapshot({
    id: 'backend', name: '后端', profileId: 'codex', mode: 'workspace-write', instructions: '',
    config: { model: 'gpt-x', agentConfig: { reasoning_effort: 'high' } },
  });
  const { profile: eff, applied } = applyRoleOverrides(profile, snapshot);
  assert.equal(eff.selectedModel, 'gpt-x');
  assert.deepEqual(eff.selectedConfig, { reasoning_effort: 'high', speed: 'fast' });
  assert.deepEqual(applied, { roleId: 'backend', model: 'gpt-x', agentConfig: { reasoning_effort: 'high' } });

  // Different agent (e.g. explicitly reassigned) -> untouched.
  assert.equal(applyRoleOverrides({ ...profile, id: 'claude' }, snapshot).applied, null);
  // No overrides configured -> untouched.
  const plain = buildRoleSnapshot({ id: 'r', name: 'r', profileId: 'codex', mode: 'read-only', config: {} });
  assert.equal(applyRoleOverrides(profile, plain).profile, profile);
});

test('roles P2: role skills are loaded, deduplicated and missing ones reported', async () => {
  const snapshot = { config: { skills: ['tdd', 'gone', 'lint'] } };
  const bodies = { tdd: { name: 'TDD', instructions: '先写测试' }, lint: { name: 'Lint', instructions: '运行 lint' } };
  const res = await loadRoleSkillInstructions(snapshot, async id => bodies[id] || null, ['[Skill: Lint]\n已由 /lint 注入']);
  assert.deepEqual(res.instructions, ['[Skill: TDD]\n先写测试']);
  assert.deepEqual(res.loaded, ['tdd', 'lint']);
  assert.deepEqual(res.missing, ['gone']);
});

const ECHO_FIXTURE = `
import { createInterface } from 'node:readline';
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
const configs = {};
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === 'session/new') return send({ id, result: { sessionId: 'echo-session' } });
  if (method === 'session/set_config_option') { configs[params.configId] = params.value; return send({ id, result: { configOptions: [] } }); }
  if (method === 'session/prompt') {
    const task = JSON.parse(String(params.prompt?.[0]?.text ?? '{}'));
    const text = JSON.stringify({ instructions: task.instructions, configs });
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  if (id !== undefined) send({ id, result: {} });
});
`;

test('roles P2: executor applies role model/config overrides and injects role skills', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-role-exec-'));
  try {
    const fixture = path.join(dir, 'echo-agent.mjs');
    writeFileSync(fixture, ECHO_FIXTURE);
    const agents = [{
      id: 'echo', name: 'Echo', vendor: 'Test', kind: 'external', protocol: 'acp',
      command: process.execPath, args: [fixture], environment: { PATH: process.env.PATH },
      nativeAcp: true, canExecute: true, enabled: true,
      selectedModel: 'agent-default', selectedConfig: { speed: 'fast' },
      capabilities: { sessions: true, cancel: true },
    }];
    const store = new TaskStore(':memory:');
    store.createRole({
      id: 'qa', name: '测试工程师', profileId: 'echo', mode: 'read-only', instructions: '职位指令-QA',
      config: { capabilities: ['test'], model: 'role-model', agentConfig: { reasoning_effort: 'high' }, skills: ['tdd'] },
    });
    const seenSkillCalls = [];
    const orch = new Orchestrator(store, {
      getAgents: async () => agents,
      loadSkill: async (id, root) => { seenSkillCalls.push([id, root]); return id === 'tdd' ? { name: 'TDD', instructions: '先写失败的测试' } : null; },
    });
    const [task] = store.record('QA', [{
      id: 'q1', roleId: 'qa', roleName: '测试工程师', agentId: 'echo', agent: 'Echo',
      objective: 'write tests', acceptance: 'ok', dependsOn: [], state: 'READY',
    }]);
    await orch.dispatchTask(task.taskId);
    const [done] = await orch.awaitTasks([task.taskId]);
    assert.equal(done.state, 'SUCCEEDED', done.result);
    const echoed = JSON.parse(done.result.slice(done.result.indexOf('{')));
    assert.ok(echoed.instructions.includes('职位指令-QA'));
    assert.ok(echoed.instructions.includes('[Skill: TDD]\n先写失败的测试'));
    assert.equal(echoed.configs.model, 'role-model');
    assert.equal(echoed.configs.reasoning_effort, 'high');
    assert.equal(echoed.configs.speed, 'fast', 'agent defaults not overridden by the role are kept');
    assert.deepEqual(seenSkillCalls, [['tdd', null]]);
    store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('roles P3: export -> import round-trip into a fresh store', () => {
  const src = new TaskStore(':memory:');
  src.createRole({
    id: 'qa', name: '测试工程师', description: '端到端测试', profileId: 'claude', mode: 'workspace-write',
    instructions: '补齐回归用例', config: { capabilities: ['test'], model: 'm1', agentConfig: { reasoning_effort: 'high' }, skills: ['tdd'] },
  });
  const doc = src.exportRoles(['qa']);
  assert.equal(doc.format, ROLE_EXPORT_FORMAT);
  assert.equal(doc.version, 1);
  assert.equal(doc.roles.length, 1);
  assert.equal('builtin' in doc.roles[0] || 'enabled' in doc.roles[0], false, 'runtime flags are not exported');
  assert.equal(src.exportRoles().roles.length, 5);
  assert.throws(() => src.exportRoles(['missing']), err => err.code === 'ROLE_NOT_FOUND');

  const dst = new TaskStore(':memory:');
  const json = JSON.stringify(doc);
  const dry = dst.importRoles(json, { dryRun: true });
  assert.deepEqual(dry.created, ['qa']);
  assert.equal(dst.getRole('qa'), null, 'dry run does not persist');

  const res = dst.importRoles(json);
  assert.deepEqual(res.created, ['qa']);
  const qa = dst.getRole('qa');
  assert.equal(qa.builtin, false);
  assert.equal(qa.mode, 'workspace-write');
  assert.deepEqual(qa.config, { capabilities: ['test'], model: 'm1', agentConfig: { reasoning_effort: 'high' }, skills: ['tdd'] });

  // Second import: existing id skipped by default, replaced with overwrite.
  const edited = { ...doc, roles: [{ ...doc.roles[0], instructions: '新版指令' }] };
  assert.deepEqual(dst.importRoles(edited).skipped, ['qa']);
  assert.equal(dst.getRole('qa').instructions, '补齐回归用例');
  assert.deepEqual(dst.importRoles(edited, { overwrite: true }).replaced, ['qa']);
  assert.equal(dst.getRole('qa').instructions, '新版指令');

  // Soft-deleted id is revived.
  dst.deleteRole('qa');
  assert.deepEqual(dst.importRoles(doc).revived, ['qa']);
  assert.equal(dst.getRole('qa').enabled, true);
  src.db.close();
  dst.db.close();
});

test('roles P3: import is atomic and rejects malformed templates', () => {
  const store = new TaskStore(':memory:');
  const base = { format: ROLE_EXPORT_FORMAT, version: 1 };
  const role = (id, name) => ({ id, name, profileId: 'codex' });

  // Second role collides with a built-in role name -> nothing is imported.
  assert.throws(
    () => store.importRoles({ ...base, roles: [role('ok1', '运维'), role('dup', '审查官')] }),
    err => err.code === 'ROLE_NAME_TAKEN' && err.roleId === 'dup' && err.roleName === '审查官',
  );
  assert.equal(store.getRole('ok1'), null, 'earlier roles rolled back');

  const bad = [
    'not json',
    '{}',
    JSON.stringify({ ...base, format: 'other', roles: [role('a', 'A')] }),
    JSON.stringify({ ...base, version: 99, roles: [role('a', 'A')] }),
    JSON.stringify({ ...base, roles: [] }),
    JSON.stringify({ ...base, roles: [role('Bad-ID', 'A')] }),
    JSON.stringify({ ...base, roles: [role('a', '带 空格')] }),
    JSON.stringify({ ...base, roles: [role('a', 'A'), role('a', 'B')] }),
    JSON.stringify({ ...base, roles: [role('a', 'A'), role('b', 'A')] }),
    JSON.stringify({ ...base, roles: [{ ...role('a', 'A'), config: { capabilities: ['hack'] } }] }),
    JSON.stringify({ ...base, roles: Array.from({ length: 101 }, (_, i) => role(`r${i}`, `R${i}`)) }),
    'x'.repeat(1024 * 1024 + 1),
  ];
  for (const input of bad) {
    assert.throws(() => parseRoleExport(input), err => err.code === 'INVALID_ROLE_IMPORT' && typeof err.reason === 'string', input.slice(0, 60));
  }
  // Unknown keys are stripped, defaults filled.
  const parsed = parseRoleExport({ ...base, roles: [{ ...role('ops', '运维'), extra: 1 }] });
  assert.deepEqual(parsed.roles[0], { id: 'ops', name: '运维', profileId: 'codex' });
  // Provided config is normalized.
  assert.deepEqual(
    parseRoleExport({ ...base, roles: [{ ...role('ops', '运维'), config: { skills: ['a', 'a'] } }] }).roles[0].config,
    { capabilities: [], model: null, agentConfig: {}, skills: ['a'] },
  );
  store.db.close();
});

test('roles P3: overwrite only replaces fields present in the template; new roles get defaults', () => {
  const store = new TaskStore(':memory:');
  const base = { format: ROLE_EXPORT_FORMAT, version: 1 };
  store.saveRole({ ...store.getRole('reviewer'), config: { capabilities: ['review', 'test'], model: 'm-local', skills: ['audit'] } });

  // Sparse template: only description + instructions for the built-in reviewer, plus a new minimal role.
  const res = store.importRoles({
    ...base,
    roles: [
      { id: 'reviewer', name: '审查官', profileId: 'codex', description: '模板描述', instructions: '模板指令' },
      { id: 'docs', name: '文档工程师', profileId: 'codex' },
    ],
  }, { overwrite: true });
  assert.deepEqual(res.replaced, ['reviewer']);
  assert.deepEqual(res.created, ['docs']);
  const reviewer = store.getRole('reviewer');
  assert.equal(reviewer.description, '模板描述');
  assert.equal(reviewer.instructions, '模板指令');
  assert.equal(reviewer.mode, 'read-only');
  assert.deepEqual(reviewer.config, { capabilities: ['review', 'test'], model: 'm-local', agentConfig: {}, skills: ['audit'] },
    'omitted config keeps local capabilities / overrides');
  const docs = store.getRole('docs');
  assert.equal(docs.description, '');
  assert.equal(docs.mode, 'read-only');
  assert.deepEqual(docs.config, { capabilities: [], model: null, agentConfig: {}, skills: [] });

  // An explicit config in the template replaces the local one.
  store.importRoles({ ...base, roles: [{ id: 'reviewer', name: '审查官', profileId: 'codex', config: { capabilities: ['review'] } }] }, { overwrite: true });
  assert.deepEqual(store.getRole('reviewer').config, { capabilities: ['review'], model: null, agentConfig: {}, skills: [] });
  store.db.close();
});
