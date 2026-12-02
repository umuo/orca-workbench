import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { StructuredLogger } from '../runtime/logger.mjs';
import { formatUserError } from '../runtime/errors.mjs';
import { TaskStore } from '../runtime/task-store.mjs';
import { AppSettings } from '../runtime/app-settings.mjs';
import { ProviderInstanceRegistry } from '../runtime/providers/registry.mjs';
import {
  listProjectTree,
  readSafeProjectFile,
  createTaskWorktree,
  cleanupCompletedWorktrees,
} from '../runtime/workspace.mjs';

const execFileAsync = promisify(execFile);

test('StructuredLogger redacts secrets, rotates on size limit, and reads recent entries', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-log-'));
  try {
    const logFile = path.join(dir, 'logs', 'super-agent.log');
    const log = new StructuredLogger(logFile, { maxBytes: 400, maxBackups: 2 });

    log.info('test', 'Using key sk-1234567890abcdefghijklmnop', { token: 'Bearer secret-token-value-12345' });
    for (let i = 0; i < 10; i++) {
      log.warn('loop', `Entry ${i} padding text to trigger rotation cleanly`, { idx: i });
    }
    await log.flush();

    const recent = await log.readRecent(20);
    assert.ok(recent.length > 0);
    assert.ok(existsSync(`${logFile}.1`), 'Should have rotated into .1 backup');

    // Verify zero plaintext secret in memory ring or persisted file
    const allText = JSON.stringify(log.ring) + JSON.stringify(recent);
    assert.ok(!allText.includes('sk-1234567890abcdefghijklmnop'));
    assert.ok(!allText.includes('secret-token-value-12345'));
    assert.ok(allText.includes('[REDACTED]'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('formatUserError strips IPC prefix, classifies HTTP/policy errors, and redacts secrets', () => {
  assert.match(
    formatUserError(new Error("Error invoking remote method 'model:test': Error: HTTP 401 unauthorized with sk-abcdef1234567890abcdef")),
    /鉴权失败/,
  );
  assert.ok(
    !formatUserError(new Error('HTTP 401 sk-abcdef1234567890abcdef')).includes('sk-abcdef'),
  );
  assert.match(formatUserError(new Error('429 Too Many Requests')), /限流/);
  assert.match(formatUserError(new Error('402 insufficient balance')), /余额不足/);
  assert.match(formatUserError(Object.assign(new Error('nope'), { code: 'PATH_OUT_OF_BOUNDS' })), /越权路径/);
  assert.match(formatUserError(Object.assign(new Error('boom'), { code: 'CONCURRENCY_LIMIT' })), /并发子任务上限/);
});

test('TaskStore sa_conversations deduplicates Direct multi-turn threads and supports rename & transactional delete', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-conv-'));
  try {
    const store = new TaskStore(path.join(dir, 'tasks.sqlite'));
    const convId = randomUUID();

    // Multi-turn Direct conversation (no Run created)
    store.addMessage({ conversationId: convId, role: 'user', content: '第一轮直接提问' });
    store.addMessage({ conversationId: convId, role: 'assistant', content: '第一轮直接回答' });
    store.addMessage({ conversationId: convId, role: 'user', content: '第二轮追问' });
    store.addMessage({ conversationId: convId, role: 'assistant', content: '第二轮回答' });

    let hist = store.history();
    assert.equal(hist.length, 1, 'Multi-turn Direct conversation must appear as 1 thread, not duplicates');
    assert.equal(hist[0].id, convId);
    assert.equal(hist[0].messages.length, 4);
    assert.equal(hist[0].title, '第一轮直接提问');

    // Rename conversation
    store.renameConversation(convId, '架构讨论专题');
    hist = store.history();
    assert.equal(hist[0].title, '架构讨论专题');
    assert.equal(hist[0].body, '架构讨论专题');

    // Also create an Orchestrate run in a second conversation, then delete it transactionally
    const conv2 = randomUUID();
    const reqId = randomUUID();
    store.reserve(reqId, conv2, '并发测试目标', ['codex']);
    const [t1] = store.record('并发测试目标', [{
      id: 't1',
      agentId: 'codex',
      agent: 'Codex',
      objective: '写代码',
      dependsOn: [],
      acceptance: '完成',
      mode: 'read-only',
    }], reqId, { conversation: conv2 });

    // Queue a Supervisor message and verify buildContextPackage injects it
    store.event(t1.taskId, null, 'task.message_queued', { message: '请特别注意边界条件' }, { runId: t1.runId });
    const ctx = store.buildContextPackage(store.get(t1.taskId));
    assert.ok(ctx.instructions.some(line => line.includes('请特别注意边界条件')));

    assert.equal(store.history().length, 2);
    const del = store.deleteConversation(conv2);
    assert.equal(del.deleted, true);
    assert.equal(del.deletedRunIds.length, 1);
    assert.equal(store.history().length, 1);
    assert.throws(() => store.getRun(t1.runId), /Run not found/);
    store.db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('T15: Forward-compatible SQLite upgrade migrates legacy v1 schema without losing tasks or session refs', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-migrate-'));
  try {
    const dbPath = path.join(dir, 'legacy.sqlite');
    const legacy = new DatabaseSync(dbPath);
    const runId = randomUUID();
    const taskId = randomUUID();
    const attemptId = randomUUID();
    const convId = randomUUID();
    const reqId = randomUUID();

    // Minimal legacy v1 schema (missing newer columns and sa_conversations)
    legacy.exec(`
      CREATE TABLE sa_runs (id TEXT PRIMARY KEY, goal TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE sa_tasks (id TEXT PRIMARY KEY, run TEXT NOT NULL, plan_key TEXT NOT NULL, spec TEXT NOT NULL, state TEXT NOT NULL, result TEXT);
      CREATE TABLE sa_attempts (id TEXT PRIMARY KEY, task TEXT NOT NULL, session TEXT, state TEXT NOT NULL, started TEXT DEFAULT CURRENT_TIMESTAMP, ended TEXT);
      CREATE TABLE sa_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, attempt TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE sa_requests (request TEXT PRIMARY KEY, conversation TEXT NOT NULL, goal TEXT NOT NULL, team TEXT NOT NULL, state TEXT NOT NULL, run TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
    `);
    legacy.prepare('INSERT INTO sa_runs(id, goal) VALUES(?, ?)').run(runId, '历史版本任务目标');
    legacy.prepare('INSERT INTO sa_tasks(id, run, plan_key, spec, state, result) VALUES(?,?,?,?,?,?)')
      .run(taskId, runId, 'legacy-t1', JSON.stringify({ id: 'legacy-t1', agentId: 'codex', agent: 'Codex', objective: '历史工作', dependsOn: [], acceptance: '通过', mode: 'read-only' }), 'SUCCEEDED', '历史输出');
    legacy.prepare('INSERT INTO sa_attempts(id, task, session, state) VALUES(?,?,?,?)')
      .run(attemptId, taskId, 'sess-legacy-42', 'SUCCEEDED');
    legacy.prepare('INSERT INTO sa_requests(request, conversation, goal, team, state, run) VALUES(?,?,?,?,?,?)')
      .run(reqId, convId, '历史版本任务目标', '["codex"]', 'PLANNED', runId);
    legacy.close();

    // Open with upgraded TaskStore -> must migrate cleanly
    const upgraded = new TaskStore(dbPath);
    const task = upgraded.get(taskId);
    assert.equal(task.planKey, 'legacy-t1');
    assert.equal(task.state, 'SUCCEEDED');
    assert.equal(task.sessionRef, 'sess-legacy-42');
    assert.equal(task.result, '历史输出');

    const hist = upgraded.history();
    assert.equal(hist.length, 1);
    assert.equal(hist[0].id, convId);
    assert.equal(hist[0].runId, runId);
    assert.equal(hist[0].title, '历史版本任务目标');
    upgraded.db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Workspace file tree browser, safe file reader, and worktree cleanup preserve failed worktrees', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-tree-'));
  try {
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(dir, 'src', 'index.js'), 'const key = "sk-12345678901234567890123456";\nconsole.log("ok");\n');
    await writeFile(path.join(dir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    await writeFile(path.join(dir, 'node_modules', 'pkg', 'a.js'), 'ignored');

    const rootTree = await listProjectTree(dir, '');
    assert.ok(rootTree.entries.some(e => e.name === 'src' && e.kind === 'dir'));
    assert.ok(!rootTree.entries.some(e => e.name === 'node_modules'), 'node_modules must be filtered out');

    const textFile = await readSafeProjectFile(dir, 'src/index.js');
    assert.equal(textFile.binary, false);
    assert.ok(textFile.content.includes('[REDACTED]'), 'Secrets must be redacted in file viewer');
    assert.ok(!textFile.content.includes('sk-12345678901234567890123456'));

    const binFile = await readSafeProjectFile(dir, 'bin.dat');
    assert.equal(binFile.binary, true);

    await assert.rejects(() => readSafeProjectFile(dir, '../../etc/passwd'), /Path escapes/);

    // Verify cleanupCompletedWorktrees preserves FAILED worktrees while removing COMPLETED ones
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir });
    await execFileAsync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'add', '-A'], { cwd: dir });
    await execFileAsync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { cwd: dir });

    const wtDone = await createTaskWorktree({ projectRoot: dir, runId: randomUUID(), planKey: 'done-task' });
    const wtFail = await createTaskWorktree({ projectRoot: dir, runId: randomUUID(), planKey: 'fail-task' });

    const res = await cleanupCompletedWorktrees(dir, [
      { id: 'w1', projectRoot: dir, rootPath: wtDone.rootPath, status: 'COMPLETED' },
      { id: 'w2', projectRoot: dir, rootPath: wtFail.rootPath, status: 'FAILED' },
    ], { preserveFailed: true });

    assert.deepEqual(res.cleaned, ['w1']);
    assert.deepEqual(res.preserved, ['w2']);
    assert.equal(existsSync(wtDone.rootPath), false);
    assert.equal(existsSync(wtFail.rootPath), true);

    await rm(wtFail.rootPath, { recursive: true, force: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AppSettings.recordRecentProject persists MRU list and ProviderInstanceRegistry.setBuiltInEnabled persists overrides', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-prefs-'));
  try {
    const appSettings = new AppSettings(path.join(dir, 'app-settings.json'));
    await appSettings.recordRecentProject('/tmp/project-a');
    await appSettings.recordRecentProject('/tmp/project-b');
    await appSettings.recordRecentProject('/tmp/project-a');
    const reloaded = await appSettings.load();
    assert.equal(reloaded.lastProjectRoot, '/tmp/project-a');
    assert.deepEqual(reloaded.recentProjects, ['/tmp/project-a', '/tmp/project-b']);

    const storageFile = path.join(dir, 'providers.json');
    const reg = new ProviderInstanceRegistry(storageFile);
    await reg.saveCustomInstance({
      id: 'node-acp-toggle',
      name: 'Node Toggle Test',
      vendor: 'Test',
      command: process.execPath,
      args: [],
      defaultMode: 'read-only',
      enabled: true,
    });
    let inst = await reg.setBuiltInEnabled('node-acp-toggle', false);
    assert.equal(inst.enabled, false);
    assert.equal(inst.canExecute, false);

    const reg2 = new ProviderInstanceRegistry(storageFile);
    inst = await reg2.getInstance('node-acp-toggle');
    assert.equal(inst.enabled, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
