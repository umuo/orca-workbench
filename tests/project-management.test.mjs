import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  cloneRemoteRepository,
  createLocalProject,
  inferCloneFolderName,
  inspectRepository,
  normalizeCloneUrl,
  sanitizeProjectName,
} from '../runtime/workspace.mjs';
import { AppSettings } from '../runtime/app-settings.mjs';
import { TaskStore } from '../runtime/task-store.mjs';

const execFileAsync = promisify(execFile);

test('sanitizeProjectName validates folder names and blocks traversal', () => {
  assert.equal(sanitizeProjectName('  my-app  '), 'my-app');
  assert.equal(sanitizeProjectName('我的项目_01'), '我的项目_01');

  for (const bad of ['', '   ', '.', '..', '../evil', 'a/b', 'a\\b', 'bad\0name']) {
    assert.throws(() => sanitizeProjectName(bad), { code: 'INVALID_PROJECT_NAME' });
  }
});

test('normalizeCloneUrl & inferCloneFolderName normalize valid URLs and block unsafe inputs', () => {
  assert.equal(normalizeCloneUrl('vercel/next.js'), 'https://github.com/vercel/next.js.git');
  assert.equal(
    normalizeCloneUrl('https://github.com/openai/codex/tree/main/src?tab=1#top'),
    'https://github.com/openai/codex',
  );
  assert.equal(
    normalizeCloneUrl('git@github.com:org/repo.git'),
    'git@github.com:org/repo.git',
  );

  assert.equal(inferCloneFolderName('https://github.com/vercel/next.js.git'), 'next.js');
  assert.equal(inferCloneFolderName('git@github.com:org/orca-workbench.git'), 'orca-workbench');

  for (const bad of ['', '--upload-pack=evil', 'ext::sh -c id', 'file:///etc/passwd', 'https://github.com/a b']) {
    assert.throws(() => normalizeCloneUrl(bad));
  }
});

test('createLocalProject creates directories with optional git init and enforces uniqueness', async () => {
  const parentDir = await mkdtemp(path.join(os.tmpdir(), 'orca-proj-create-'));
  try {
    const gitRepo = await createLocalProject({ parentDir, name: 'alpha-app', initGit: true });
    assert.equal(gitRepo.isGit, true);
    assert.equal(path.basename(gitRepo.rootPath), 'alpha-app');
    assert.equal(existsSync(path.join(gitRepo.rootPath, '.git')), true);

    const plainDir = await createLocalProject({ parentDir, name: 'plain-notes', initGit: false });
    assert.equal(plainDir.isGit, false);
    assert.equal(existsSync(path.join(plainDir.rootPath, '.git')), false);

    await assert.rejects(
      () => createLocalProject({ parentDir, name: 'alpha-app', initGit: true }),
      { code: 'PROJECT_ALREADY_EXISTS' },
    );

    await assert.rejects(
      () => createLocalProject({ parentDir, name: '../escape', initGit: false }),
      { code: 'INVALID_PROJECT_NAME' },
    );
  } finally {
    await rm(parentDir, { recursive: true, force: true });
  }
});

test('cloneRemoteRepository clones repository fixture with progress events and validates target', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'orca-proj-clone-'));
  const seedDir = path.join(tmpRoot, 'seed');
  const bareDir = path.join(tmpRoot, 'demo-remote.git');
  const destParent = path.join(tmpRoot, 'dest');

  try {
    await mkdir(seedDir, { recursive: true });
    await mkdir(destParent, { recursive: true });
    await writeFile(path.join(seedDir, 'README.md'), '# Demo Remote Repo\n', 'utf8');

    await execFileAsync('git', ['init', '-b', 'main'], { cwd: seedDir });
    await execFileAsync('git', ['add', '.'], { cwd: seedDir });
    await execFileAsync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
      { cwd: seedDir },
    );
    await execFileAsync('git', ['clone', '--bare', seedDir, bareDir], { cwd: tmpRoot });

    const progressLines = [];
    const cloned = await cloneRemoteRepository({
      url: bareDir,
      parentDir: destParent,
      allowLocalPath: true,
      onProgress: evt => {
        if (evt?.line) progressLines.push(evt.line);
      },
    });

    assert.equal(path.basename(cloned.targetDir), 'demo-remote');
    assert.equal(cloned.repo.isGit, true);
    assert.equal(await readFile(path.join(cloned.targetDir, 'README.md'), 'utf8'), '# Demo Remote Repo\n');
    assert.ok(progressLines.length > 0);

    await assert.rejects(
      () => cloneRemoteRepository({ url: bareDir, parentDir: destParent, allowLocalPath: true }),
      { code: 'PROJECT_ALREADY_EXISTS' },
    );

    const custom = await cloneRemoteRepository({
      url: bareDir,
      parentDir: destParent,
      folderName: 'custom-clone-dir',
      allowLocalPath: true,
    });
    assert.equal(path.basename(custom.targetDir), 'custom-clone-dir');
    assert.equal((await inspectRepository(custom.targetDir)).isGit, true);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('TaskStore binds and persists conversation project_root in SQLite and history()', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'orca-conv-proj-'));
  const dbFile = path.join(tmpDir, 'orca.sqlite');
  const store = new TaskStore(dbFile);
  try {
    const convId = 'conv-proj-bind-1';
    const firstDir = path.join(tmpDir, 'proj-one');
    const secondDir = path.join(tmpDir, 'proj-two');

    const res1 = store.setConversationProjectRoot(convId, firstDir);
    assert.equal(res1.projectRoot, path.resolve(firstDir));
    assert.equal(store.getConversationProjectRoot(convId), path.resolve(firstDir));

    const res2 = store.setConversationProjectRoot(convId, secondDir);
    assert.equal(res2.projectRoot, path.resolve(secondDir));

    const hist = store.history();
    const rec = hist.find(item => item.id === convId);
    assert.ok(rec);
    assert.equal(rec.projectRoot, path.resolve(secondDir));
  } finally {
    store.db.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('AppSettings preserves project order on switch and removes projects without deleting disk files', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'orca-app-proj-'));
  const dirA = path.join(tmpDir, 'proj-a');
  const dirB = path.join(tmpDir, 'proj-b');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });

  const settings = new AppSettings(path.join(tmpDir, 'app-settings.json'));
  try {
    await settings.recordRecentProject(dirA);
    await settings.recordRecentProject(dirB);
    const afterB = await settings.load();
    assert.equal(afterB.recentProjects.length, 2);

    // Switching back to dirA with preserveOrder=true keeps list order [canonB, canonA]
    await settings.recordRecentProject(dirA, { preserveOrder: true });
    const afterSwitch = await settings.load();
    assert.deepEqual(afterSwitch.recentProjects, afterB.recentProjects);
    assert.equal(path.basename(afterSwitch.lastProjectRoot), 'proj-a');

    // Removing dirA updates settings list cleanly without removing directory on disk
    await settings.updateProjectEntry({ oldPath: dirA, displayName: '我的项目A' });
    const afterAlias = await settings.load();
    assert.equal(Object.values(afterAlias.projectMeta)[0]?.name, '我的项目A');

    const dirAMoved = path.join(tmpDir, 'proj-a-moved');
    await mkdir(dirAMoved, { recursive: true });
    await settings.updateProjectEntry({ oldPath: dirA, newPath: dirAMoved, displayName: '迁移后项目' });
    const afterRelocate = await settings.load();
    assert.ok(afterRelocate.recentProjects.some(p => path.basename(p) === 'proj-a-moved'));
    assert.equal(afterRelocate.projectMeta[afterRelocate.recentProjects.find(p => path.basename(p) === 'proj-a-moved')]?.name, '迁移后项目');

    const afterRemove = await settings.removeRecentProject(dirAMoved);
    assert.equal(afterRemove.recentProjects.length, 1);
    assert.equal(path.basename(afterRemove.lastProjectRoot), 'proj-b');
    assert.deepEqual(afterRemove.projectMeta, {});
    assert.equal(existsSync(dirAMoved), true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('TaskStore lists and relocates conversations and runs by project_root', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'orca-relocate-'));
  const dbFile = path.join(tmpDir, 'orca.sqlite');
  const store = new TaskStore(dbFile);
  try {
    const oldRoot = path.join(tmpDir, 'old-repo');
    const newRoot = path.join(tmpDir, 'new-repo');
    const c1 = randomUUID();
    const r1 = randomUUID();

    store.reserve(r1, c1, '测试迁移', ['codex']);
    store.record('测试迁移', [{ id: 't1', agentId: 'codex', roleId: 'architect', roleName: '架构师', kind: 'execute', mode: 'read-only', objective: 'hi' }], r1, {
      conversation: c1,
      projectRoot: oldRoot,
    });
    store.setConversationProjectRoot(c1, oldRoot);

    assert.deepEqual(store.listConversationIdsByProjectRoot([oldRoot]), [c1]);
    const relocated = store.relocateProjectRoot([oldRoot], newRoot);
    assert.equal(relocated.updatedConversations, 1);
    assert.equal(relocated.updatedRuns, 1);
    assert.deepEqual(store.listConversationIdsByProjectRoot([oldRoot]), []);
    assert.deepEqual(store.listConversationIdsByProjectRoot([newRoot]), [c1]);
  } finally {
    store.db.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
