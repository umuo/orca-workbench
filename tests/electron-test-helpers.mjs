import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRepoRoot = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);

export function resolveElectronBinary(repoRoot = defaultRepoRoot) {
  try {
    const resolved = require('electron');
    if (typeof resolved === 'string' && resolved && existsSync(resolved)) {
      return resolved;
    }
  } catch {}
  return path.join(repoRoot, 'node_modules', '.bin', 'electron');
}

export const electronBin = resolveElectronBinary();

export const TEMP_DIR_RM_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 10,
  retryDelay: 150,
};

export function resolveTestTempRoot() {
  const configured = String(process.env.ORCA_TEST_TMPDIR || '').trim();
  return configured || tmpdir();
}

export function buildElectronTestEnv({ userDataDir, projectRoot, extraEnv = {} } = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  env.SUPER_AGENT_E2E = '1';
  if (userDataDir) env.SUPER_AGENT_USER_DATA = userDataDir;
  if (projectRoot) env.SUPER_AGENT_PROJECT_ROOT = projectRoot;
  return env;
}

export function spawnElectron(port, env, appRoot = defaultRepoRoot) {
  const bin = appRoot === defaultRepoRoot ? electronBin : resolveElectronBinary(appRoot);
  const child = spawn(bin, [`--remote-debugging-port=${port}`, appRoot], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  child.stdout?.resume();
  child.stderr?.resume();
  child._closed = false;
  child._closedAt = 0;
  child._stopped = false;
  const markClosed = () => {
    child._closed = true;
    if (!child._closedAt) child._closedAt = Date.now();
  };
  child.once('close', markClosed);
  child.once('error', markClosed);
  return child;
}

export function waitForChildClosed(child, timeoutMs) {
  if (!child || child._closed) return Promise.resolve(true);
  return new Promise(resolve => {
    let settled = false;
    const finish = closed => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('close', onClose);
      child.off('error', onClose);
      resolve(closed);
    };
    const onClose = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    child.once('close', onClose);
    child.once('error', onClose);
  });
}

export function isProcessGroupAlive(pgid) {
  if (process.platform === 'win32' || typeof pgid !== 'number' || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitForProcessGroupExit(pgid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid)) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return !isProcessGroupAlive(pgid);
}

export async function stopElectronChild(child, cdp, { gracefulMs = 5000, killMs = 3000 } = {}) {
  cdp?.close();
  if (!child || child._stopped) return;
  child._stopped = true;

  const isPosixDetached = process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0;
  const signalProcess = (sig, group = false) => {
    try {
      if (group && isPosixDetached) {
        process.kill(-child.pid, sig);
      } else {
        child.kill(sig);
      }
    } catch {}
  };

  const wasAlreadyClosed = child._closed;
  if (!wasAlreadyClosed) {
    if (child.exitCode === null && child.signalCode === null) {
      signalProcess('SIGTERM', false);
    }
    const closedGracefully = await waitForChildClosed(child, gracefulMs);
    if (!closedGracefully && !child._closed) {
      signalProcess('SIGKILL', true);
      signalProcess('SIGKILL', false);
      await waitForChildClosed(child, killMs);
    }
  }

  if (isPosixDetached && (!wasAlreadyClosed || (child._closedAt && Date.now() - child._closedAt < 5000))) {
    if (isProcessGroupAlive(child.pid)) {
      const groupExited = await waitForProcessGroupExit(child.pid, 2000);
      if (!groupExited) {
        signalProcess('SIGKILL', true);
        await waitForProcessGroupExit(child.pid, 1000);
      }
    }
  }

  try { child.stdout?.destroy(); } catch {}
  try { child.stderr?.destroy(); } catch {}
}

export async function removeTempDir(dir) {
  if (!dir) return;
  await rm(dir, TEMP_DIR_RM_OPTIONS);
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

export async function waitForPageTarget(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const targets = await res.json();
        const page = targets.find(t => t.type === 'page' && t.url.includes('ui/index.html') && t.webSocketDebuggerUrl);
        if (page) return page;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('Timed out waiting for Electron page CDP target');
}

export class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.consoleErrors = [];
    this.exceptions = [];
    this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    // Prevent unhandled rejection if WS fails before the caller awaits ready/send.
    this.ready.catch(() => {});
    const rejectPending = reason => {
      this.closed = true;
      for (const [, { reject }] of this.pending) {
        reject(reason);
      }
      this.pending.clear();
    };
    this.ws.addEventListener('close', () => rejectPending(new Error('CDP connection closed')));
    this.ws.addEventListener('error', () => rejectPending(new Error('CDP connection error')));
    this.ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(msg.params?.exceptionDetails?.text || 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        this.consoleErrors.push(JSON.stringify(msg.params.args));
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('CDP connection closed');
    }
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval exception: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
    }
    return res.result?.value;
  }

  async screenshot(outPath) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(outPath, Buffer.from(res.data, 'base64'));
  }

  close() {
    this.closed = true;
    const err = new Error('CDP connection closed');
    for (const [, { reject }] of this.pending) {
      reject(err);
    }
    this.pending.clear();
    try { this.ws.close(); } catch {}
  }
}

const TRANSIENT_BOOT_CONTEXT_ERROR_RE =
  /Execution context was destroyed|Cannot find context with specified id|Inspected target navigated or closed/i;

export function isTransientBootContextError(err) {
  return TRANSIENT_BOOT_CONTEXT_ERROR_RE.test(String(err?.message || err || ''));
}

/**
 * Polls a strictly read-only boot-readiness expression via CDP.
 * Retries a bounded number of times ONLY when Chromium destroys the execution
 * context during initial navigation commit; all other errors fail immediately.
 */
export async function waitForBootReady(
  cdp,
  probeExpression,
  { timeoutMs = 10000, intervalMs = 100, maxContextRetries = 5 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let contextRetries = 0;
  while (Date.now() < deadline) {
    try {
      const value = await cdp.eval(probeExpression);
      if (value) return value;
    } catch (err) {
      if (isTransientBootContextError(err) && contextRetries < maxContextRetries) {
        contextRetries += 1;
      } else {
        throw err;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise(r => setTimeout(r, Math.min(intervalMs, remaining)));
  }
  return null;
}

/**
 * Waits until a marker file exists and contains complete, valid JSON.
 * On timeout, preserves file existence, byte length, last parse error, and content preview.
 */
export async function waitForJsonMarker(filePath, { timeoutMs = 8000, intervalMs = 40 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let exists = false;
  let lastRaw = '';
  let lastError = null;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      exists = true;
      try {
        const raw = await readFile(filePath, 'utf8');
        lastRaw = raw;
        if (raw.trim().length > 0) {
          return JSON.parse(raw);
        }
        lastError = new Error('Marker file is empty');
      } catch (err) {
        lastError = err;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise(r => setTimeout(r, Math.min(intervalMs, remaining)));
  }
  const preview = lastRaw.length > 200 ? `${lastRaw.slice(0, 200)}…` : lastRaw;
  throw new Error(
    `Timed out waiting for valid JSON marker: ${filePath} (exists=${exists}, bytes=${Buffer.byteLength(lastRaw, 'utf8')}, lastError=${lastError ? lastError.message : 'none'}, preview=${JSON.stringify(preview)})`,
  );
}
