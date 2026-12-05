import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PTY_BRIDGE_PATH = fileURLToPath(new URL('./pty-bridge.py', import.meta.url));
const CSI_OSC_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g;

let cachedPythonPath;
function resolvePythonBinary() {
  if (cachedPythonPath !== undefined) return cachedPythonPath;
  for (const candidate of ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3', 'python3']) {
    try {
      const res = spawnSync(candidate, ['--version'], { stdio: 'pipe', timeout: 2000 });
      if (res.status === 0) {
        cachedPythonPath = candidate;
        return cachedPythonPath;
      }
    } catch {}
  }
  cachedPythonPath = null;
  return null;
}

export function stripAnsi(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(CSI_OSC_RE, '')
    .replace(/\r/g, '');
}

function detectPackageRunner(projectRoot) {
  if (existsSync(path.join(projectRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(path.join(projectRoot, 'yarn.lock'))) return 'yarn';
  if (existsSync(path.join(projectRoot, 'bun.lockb')) || existsSync(path.join(projectRoot, 'bun.lock'))) return 'bun';
  return 'npm';
}

export function discoverProjectScripts(projectRoot) {
  if (!projectRoot || typeof projectRoot !== 'string' || !existsSync(projectRoot)) return [];
  const root = path.resolve(projectRoot);
  const out = [];

  const pkgPath = path.join(root, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      const runner = detectPackageRunner(root);
      const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? Object.entries(pkg.scripts) : [];
      for (const [name, rawCmd] of scripts.slice(0, 16)) {
        if (!name) continue;
        out.push({
          name: String(name),
          command: `${runner} run ${name}`,
          rawCommand: String(rawCmd ?? '').slice(0, 140),
          runner,
        });
      }
    } catch {}
  }

  const makefilePath = path.join(root, 'Makefile');
  if (out.length === 0 && existsSync(makefilePath)) {
    try {
      const text = readFileSync(makefilePath, 'utf8');
      for (const line of text.split('\n')) {
        const m = line.match(/^([a-zA-Z0-9][a-zA-Z0-9_\-]{0,40}):(?:\s|$)/);
        if (m && !m[1].startsWith('.')) {
          out.push({
            name: m[1],
            command: `make ${m[1]}`,
            rawCommand: `make ${m[1]}`,
            runner: 'make',
          });
          if (out.length >= 10) break;
        }
      }
    } catch {}
  }

  return out;
}

export function createTerminalManager({
  onData = () => {},
  onExit = () => {},
  maxSessions = 6,
  maxScrollbackChars = 64000,
} = {}) {
  const sessions = new Map();

  function serializeSession(s) {
    return {
      id: s.id,
      title: s.title,
      cwd: s.cwd,
      shell: s.shell,
      cols: s.cols,
      rows: s.rows,
      status: s.status,
      exitCode: s.exitCode,
      pid: s.pid,
      pty: s.usesPty,
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
    };
  }

  function appendScrollback(s, chunkText) {
    if (!chunkText) return;
    s.scrollback += chunkText;
    if (s.scrollback.length > maxScrollbackChars) {
      s.scrollback = s.scrollback.slice(-maxScrollbackChars);
    }
    s.lastActivityAt = new Date().toISOString();
  }

  function createSession({ cwd, title = '', cols = 90, rows = 24, initialCommand = '' } = {}) {
    // Reclaim exited sessions first if near limit
    if (sessions.size >= maxSessions) {
      for (const [sid, s] of sessions.entries()) {
        if (s.status !== 'running') {
          sessions.delete(sid);
          if (sessions.size < maxSessions) break;
        }
      }
    }
    if (sessions.size >= maxSessions) {
      throw new Error(`最多同时打开 ${maxSessions} 个终端会话，请先关闭不再需要的终端`);
    }

    const targetCwd = cwd ? path.resolve(String(cwd)) : process.cwd();
    if (!existsSync(targetCwd) || !statSync(targetCwd).isDirectory()) {
      throw new Error('终端工作目录不存在，请先选择有效的本地项目目录');
    }

    const shell = process.env.SHELL || '/bin/zsh';
    const cleanCols = Math.max(10, Math.min(400, Math.trunc(Number(cols) || 90)));
    const cleanRows = Math.max(4, Math.min(160, Math.trunc(Number(rows) || 24)));
    const pythonBin = resolvePythonBinary();
    const usesPty = Boolean(pythonBin && existsSync(PTY_BRIDGE_PATH));

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    env.TERM = 'xterm-256color';
    env.COLORTERM = 'truecolor';

    const id = `term-${randomUUID().slice(0, 8)}`;
    const proc = usesPty
      ? spawn(pythonBin, [PTY_BRIDGE_PATH, shell, String(cleanCols), String(cleanRows)], {
          cwd: targetCwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        })
      : spawn(shell, ['-i'], {
          cwd: targetCwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

    const folderName = path.basename(targetCwd) || targetCwd;
    const session = {
      id,
      title: String(title || '').trim().slice(0, 48) || `终端 · ${folderName}`,
      cwd: targetCwd,
      shell,
      cols: cleanCols,
      rows: cleanRows,
      status: 'running',
      exitCode: null,
      pid: proc.pid ?? null,
      usesPty,
      scrollback: '',
      createdAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      proc,
      ctlStream: usesPty ? proc.stdio[3] : null,
    };
    sessions.set(id, session);

    const emitChunk = buf => {
      const data = buf.toString('utf8');
      if (!data) return;
      appendScrollback(session, data);
      try { onData({ sessionId: id, data }); } catch {}
    };

    proc.stdout?.on('data', emitChunk);
    proc.stderr?.on('data', emitChunk);
    proc.on('close', code => {
      session.status = 'exited';
      session.exitCode = typeof code === 'number' ? code : 0;
      try { session.ctlStream?.end?.(); } catch {}
      try { onExit({ sessionId: id, exitCode: session.exitCode }); } catch {}
    });
    proc.on('error', err => {
      appendScrollback(session, `\r\n[终端启动失败: ${err?.message || err}]\r\n`);
      session.status = 'exited';
      session.exitCode = 1;
      try { onExit({ sessionId: id, exitCode: 1 }); } catch {}
    });

    if (initialCommand && typeof initialCommand === 'string' && initialCommand.trim()) {
      const cmdLine = `${initialCommand.trim()}\n`;
      const t = setTimeout(() => {
        if (session.status === 'running') {
          try { session.proc.stdin?.write(cmdLine); } catch {}
        }
      }, 90);
      t.unref?.();
    }

    return serializeSession(session);
  }

  function write(sessionId, data) {
    const s = sessions.get(sessionId);
    if (!s || s.status !== 'running') return false;
    const chunk = String(data ?? '');
    if (!chunk) return true;
    try {
      s.proc.stdin?.write(chunk);
      s.lastActivityAt = new Date().toISOString();
      return true;
    } catch {
      return false;
    }
  }

  function resize(sessionId, cols, rows) {
    const s = sessions.get(sessionId);
    if (!s || s.status !== 'running') return false;
    const cleanCols = Math.max(10, Math.min(400, Math.trunc(Number(cols) || s.cols)));
    const cleanRows = Math.max(4, Math.min(160, Math.trunc(Number(rows) || s.rows)));
    s.cols = cleanCols;
    s.rows = cleanRows;
    if (s.ctlStream && !s.ctlStream.destroyed && s.ctlStream.writable) {
      try {
        s.ctlStream.write(JSON.stringify({ type: 'resize', cols: cleanCols, rows: cleanRows }) + '\n');
        return true;
      } catch {}
    }
    return false;
  }

  function kill(sessionId) {
    const s = sessions.get(sessionId);
    if (!s) return { ok: false };
    if (s.status === 'running') {
      try { s.proc.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        if (s.status === 'running') {
          try { s.proc.kill('SIGKILL'); } catch {}
        }
      }, 1500).unref?.();
    }
    sessions.delete(sessionId);
    return { ok: true };
  }

  function listSessions() {
    return [...sessions.values()].map(serializeSession);
  }

  function getScrollback(sessionId) {
    const s = sessions.get(sessionId);
    return s ? s.scrollback : '';
  }

  function getTailOutput(sessionId, maxChars = 6000) {
    const s = sessions.get(sessionId);
    if (!s) return '';
    return stripAnsi(s.scrollback).slice(-Math.max(200, Number(maxChars) || 6000));
  }

  function disposeAll() {
    for (const sid of [...sessions.keys()]) {
      kill(sid);
    }
  }

  return {
    createSession,
    write,
    resize,
    kill,
    listSessions,
    getScrollback,
    getTailOutput,
    disposeAll,
  };
}
