import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const appBinary = path.join(repoRoot, 'dist', 'mac-arm64', 'Orca.app', 'Contents', 'MacOS', 'Orca');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForPage(port, timeoutMs = 30000) {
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
  throw new Error('Timed out waiting for packaged Orca.app');
}

async function main() {
  assert.ok(existsSync(appBinary), `Packaged app binary missing: ${appBinary}`);
  const userDataDir = await mkdtemp(path.join(tmpdir(), 'sa-pkg-smoke-'));
  const port = await getFreePort();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.SUPER_AGENT_E2E = '1';
  env.SUPER_AGENT_USER_DATA = userDataDir;
  env.SUPER_AGENT_PROJECT_ROOT = repoRoot;

  const child = spawn(appBinary, [`--remote-debugging-port=${port}`], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += String(d); });

  let ws = null;
  try {
    const page = await waitForPage(port);
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    const errors = [];
    let seq = 0;
    const pending = new Map();
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        errors.push(msg.params?.exceptionDetails?.text || 'exception');
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        errors.push(JSON.stringify(msg.params.args));
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    await send('Runtime.enable');
    await new Promise(r => setTimeout(r, 800));
    let res;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        res = await send('Runtime.evaluate', {
          awaitPromise: true,
          returnByValue: true,
          expression: `(async () => {
            for (let i = 0; i < 60; i++) {
              if (document.readyState === 'complete' && window.desktop && window.renderSafeMarkdown) break;
              await new Promise(r => setTimeout(r, 100));
            }
            const icon = new Image();
            icon.src = '../resources/icon.png';
            await icon.decode();
            const agents = await window.desktop.listAgents();
            const settings = await window.desktop.readSettings();
            const meta = await window.desktop.runtimeMeta();
            const tree = await window.desktop.projectTree('');
            const logs = await window.desktop.readLogs(10);
            let codexProbeVersion = null;
            if (agents.some(a => a.id === 'codex' && a.canExecute)) {
              const probeRes = await window.desktop.probe('codex');
              codexProbeVersion = typeof probeRes === 'object' ? probeRes.protocolVersion : probeRes;
            }
            return {
              title: document.title,
              brand: document.querySelector('.brand-name').textContent,
              iconWidth: icon.naturalWidth,
              sandboxed: typeof window.require === 'undefined' && typeof window.process === 'undefined',
              agentCount: agents.length,
              codexDetected: agents.some(a => a.id === 'codex' && a.canExecute),
              codexProbeVersion,
              maxConcurrency: settings.maxConcurrency,
              electronVersion: meta.electronVersion,
              treeEntries: tree.entries.length,
              logCount: logs.length,
            };
          })()`,
        });
        break;
      } catch (e) {
        if (String(e.message).includes('Execution context was destroyed') && attempt < 4) {
          await new Promise(r => setTimeout(r, 500));
          continue;
        }
        throw e;
      }
    }
    const val = res.result?.value;
    assert.equal(val.title, 'Orca');
    assert.equal(val.brand, 'Orca');
    assert.equal(val.iconWidth, 1024);
    assert.equal(val.sandboxed, true);
    assert.ok(val.agentCount >= 4);
    assert.equal(val.codexDetected, true, 'Packaged app must resolve unpacked codex-acp binary cleanly!');
    assert.equal(val.codexProbeVersion, 1, 'Packaged app must complete real ACP v1 handshake with codex-acp!');
    assert.ok(val.treeEntries > 0);
    assert.ok(val.logCount > 0);
    assert.deepEqual(errors, [], `Packaged app runtime errors: ${errors.join('; ')}`);
    console.log('Packaged Orca.app smoke test PASSED:', JSON.stringify(val));
  } catch (err) {
    console.error('Packaged smoke test failed:', err.message, stderr.slice(0, 1000));
    process.exitCode = 1;
  } finally {
    try { ws?.close(); } catch {}
    try { child.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 400));
    try { child.kill('SIGKILL'); } catch {}
    await rm(userDataDir, { recursive: true, force: true });
  }
}

main();
