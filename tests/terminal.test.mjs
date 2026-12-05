import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { stripAnsi, discoverProjectScripts, createTerminalManager } from '../runtime/terminal.mjs';

test('stripAnsi removes ANSI CSI/OSC sequences and carriage returns cleanly', () => {
  const dirty = '\x1b]0;zsh\x07\x1b[32mPASS\x1b[0m \x1b[1;31mFAIL\x1b[0m\r\nline 2\r\n';
  assert.equal(stripAnsi(dirty), 'PASS FAIL\nline 2\n');
});

test('discoverProjectScripts detects runner from lockfiles and falls back to Makefile', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-scripts-'));
  try {
    writeFileSync(path.join(dir, 'pnpm-lock.yaml'), '', 'utf8');
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'demo',
      scripts: { dev: 'vite', test: 'node --test', lint: 'eslint .' },
    }), 'utf8');
    const scripts = discoverProjectScripts(dir);
    assert.equal(scripts.length, 3);
    assert.deepEqual(scripts[0], { name: 'dev', command: 'pnpm run dev', rawCommand: 'vite', runner: 'pnpm' });

    const makeDir = mkdtempSync(path.join(tmpdir(), 'orca-make-'));
    try {
      writeFileSync(path.join(makeDir, 'Makefile'), 'build:\n\techo build\ncheck:\n\techo ok\n', 'utf8');
      const mkScripts = discoverProjectScripts(makeDir);
      assert.deepEqual(mkScripts.map(s => s.command), ['make build', 'make check']);
    } finally {
      rmSync(makeDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pty-bridge.py compiles and createTerminalManager runs interactive PTY session, resize, tail capture, and cleanup', async () => {
  execFileSync('python3', ['-m', 'py_compile', 'runtime/pty-bridge.py'], { stdio: 'pipe' });

  const projectDir = mkdtempSync(path.join(tmpdir(), 'orca-term-cwd-'));
  const chunks = [];
  let exited = null;
  const manager = createTerminalManager({
    onData: ({ sessionId, data }) => chunks.push({ sessionId, data }),
    onExit: ({ sessionId, exitCode }) => { exited = { sessionId, exitCode }; },
  });

  try {
    const sess = manager.createSession({
      cwd: projectDir,
      title: 'Test Shell',
      cols: 80,
      rows: 24,
    });
    assert.ok(sess.id.startsWith('term-'));
    assert.equal(sess.status, 'running');
    assert.equal(manager.listSessions().length, 1);

    manager.resize(sess.id, 110, 32);
    manager.write(sess.id, 'echo ORCA_PTY_E2E_TOKEN && pwd\n');

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const combined = chunks.map(c => c.data).join('');
      if (combined.includes('ORCA_PTY_E2E_TOKEN')) break;
      await new Promise(r => setTimeout(r, 80));
    }

    const tail = manager.getTailOutput(sess.id, 4000);
    assert.ok(tail.includes('ORCA_PTY_E2E_TOKEN'), `Expected PTY output token, got: ${tail}`);
    assert.equal(/\x1b\[/.test(tail), false);

    manager.write(sess.id, 'exit\n');
    const exitDeadline = Date.now() + 5000;
    while (Date.now() < exitDeadline && !exited) {
      await new Promise(r => setTimeout(r, 60));
    }
    assert.equal(exited?.sessionId, sess.id);

    manager.disposeAll();
    assert.equal(manager.listSessions().length, 0);
  } finally {
    manager.disposeAll();
    rmSync(projectDir, { recursive: true, force: true });
  }
});
