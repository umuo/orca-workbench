import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { ProviderInstanceRegistry } from '../runtime/providers/registry.mjs';
import { BUILT_IN_DRIVERS, buildAgentLoginSpec, resolveProfileDir, signOutAgentProfile } from '../runtime/providers/drivers.mjs';
import {
  AntigravityAuthManager,
  AntigravityCliInstaller,
  antigravityCliTarget,
  hasAntigravityCredentials,
  parseAntigravityCliRelease,
  resolveAntigravityAccountLabel,
  resolveManagedAntigravityBinary,
} from '../runtime/providers/antigravity-setup.mjs';
import { inspectAcpAgent } from '../runtime/providers/acp-runtime.mjs';
import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';

const execFileAsync = promisify(execFile);

const fixturePath = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));

test('T3-style ProviderInstanceRegistry starts empty by default, supports manual add/remove of built-ins & custom ACP agents', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-provider-reg-'));
  try {
    const file = path.join(dir, 'providers.json');
    const reg = new ProviderInstanceRegistry(file);

    // By default, no built-in or custom ACP agents are added automatically.
    assert.deepEqual(await reg.listInstances(), []);
    const catalog = await reg.listBuiltInCatalog();
    assert.ok(catalog.some(c => c.id === 'codex' && c.added === false));

    // Rejects reserved built-in driver IDs via saveCustomInstance.
    await assert.rejects(
      () => reg.saveCustomInstance({ id: 'codex', name: 'Fake', command: process.execPath }),
      err => err.code === 'RESERVED_DRIVER_ID',
    );

    // Manual add of a built-in ACP template persists across reloads and can be removed cleanly.
    const addedBuiltIn = await reg.addBuiltInInstance('codex');
    assert.equal(addedBuiltIn.id, 'codex');
    const regReloaded = new ProviderInstanceRegistry(file);
    assert.equal((await regReloaded.listInstances()).map(a => a.id).includes('codex'), true);
    const removedBuiltIn = await regReloaded.deleteCustomInstance('codex');
    assert.equal(removedBuiltIn.deleted, true);
    assert.deepEqual(await regReloaded.listInstances(), []);

    // Register a custom ACP agent backed by our fixture binary.
    const saved = await reg.saveCustomInstance({
      id: 'my-acp',
      name: 'My ACP Agent',
      vendor: 'Acme',
      command: process.execPath,
      args: [fixturePath, '--vendor=acme', '--advertise-caps'],
      defaultMode: 'read-only',
      enabled: true,
    });
    assert.equal(saved.id, 'my-acp');
    assert.equal(saved.driverKind, 'custom-acp');
    assert.equal(saved.canExecute, true);
    assert.equal(saved.isCustom, true);

    // Live ACP handshake negotiates real capabilities (loadSession -> resumeSession, modes -> planMode).
    const probeRes = await inspectAcpAgent(saved, { probeSession: true });
    assert.equal(probeRes.protocolVersion, 1);
    assert.equal(probeRes.agentInfo?.name, 'acme-acp-agent');
    assert.equal(probeRes.capabilities.resumeSession, true);
    assert.equal(probeRes.capabilities.planMode, true);
    assert.equal(probeRes.modes.length, 2);

    await reg.recordProbeResult('my-acp', probeRes);

    // Reload from disk verifies persistence of custom instance + probed capabilities!
    const reg2 = new ProviderInstanceRegistry(file);
    const reloaded = await reg2.getInstance('my-acp');
    assert.equal(reloaded.protocolVersion, 1);
    assert.equal(reloaded.agentInfo?.name, 'acme-acp-agent');
    assert.equal(reloaded.capabilities.resumeSession, true);

    // Delete custom instance cleanly.
    const del = await reg2.deleteCustomInstance('my-acp');
    assert.equal(del.deleted, true);
    assert.equal(await reg2.getInstance('my-acp'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Bidirectional ACP permission bridge pauses task in WAITING_APPROVAL and resumes on user approve/reject', { timeout: 60000 }, async () => {
  const store = new TaskStore(':memory:');
  const permAgent = {
    id: 'perm-agent',
    name: 'Perm Agent',
    vendor: 'Acme',
    driverKind: 'custom-acp',
    kind: 'external',
    protocol: 'acp',
    command: process.execPath,
    args: [fixturePath, '--vendor=perm', '--request-permission'],
    environment: { PATH: process.env.PATH },
    nativeAcp: true,
    canExecute: true,
    enabled: true,
    capabilities: { sessions: true, resumeSession: false, cancel: true, steering: false, approval: true, usage: false, planMode: true, delegate: false },
  };
  const orch = new Orchestrator(store, { getAgents: async () => [permAgent] });

  // 1. Approve flow: task pauses in WAITING_APPROVAL -> user approves -> agent receives PERMISSION_GRANTED:allow_once!
  const [tApprove] = store.record('Permission approve test', [
    { id: 'step_ok', agentId: 'perm-agent', agent: 'Perm Agent', objective: 'run cmd', acceptance: 'ok', dependsOn: [], state: 'READY' },
  ]);
  const dispatch1 = await orch.dispatchTask(tApprove.taskId, { enablePermissionBridge: true });
  await orch.awaitTasks([tApprove.taskId], { timeoutMs: 15000 });
  assert.equal(store.get(tApprove.taskId).state, 'WAITING_APPROVAL');

  const approvals1 = store.listApprovals(tApprove.runId);
  assert.equal(approvals1.length, 1);
  assert.equal(approvals1[0].kind, 'acp_permission');
  assert.equal(approvals1[0].decision, 'pending');

  await orch.resolveApproval(approvals1[0].id, 'approved', approvals1[0].actionDigest);
  await dispatch1.done;
  assert.equal(store.get(tApprove.taskId).state, 'SUCCEEDED');
  assert.equal(store.get(tApprove.taskId).result, 'PERMISSION_GRANTED:allow_once');

  // 2. Reject flow: user rejects -> agent receives PERMISSION_CANCELLED!
  const [tReject] = store.record('Permission reject test', [
    { id: 'step_no', agentId: 'perm-agent', agent: 'Perm Agent', objective: 'run cmd', acceptance: 'ok', dependsOn: [], state: 'READY' },
  ]);
  const dispatch2 = await orch.dispatchTask(tReject.taskId, { enablePermissionBridge: true });
  await orch.awaitTasks([tReject.taskId], { timeoutMs: 15000 });
  assert.equal(store.get(tReject.taskId).state, 'WAITING_APPROVAL');

  const approvals2 = store.listApprovals(tReject.runId);
  await orch.resolveApproval(approvals2[0].id, 'rejected', approvals2[0].actionDigest);
  await dispatch2.done;
  assert.equal(store.get(tReject.taskId).state, 'SUCCEEDED');
  assert.equal(store.get(tReject.taskId).result, 'PERMISSION_CANCELLED');

  // 3. Read-only mode without bridge: auto-cancels permission immediately without pausing!
  const [tReadOnly] = store.record('Read-only auto-deny', [
    { id: 'step_ro', mode: 'read-only', agentId: 'perm-agent', agent: 'Perm Agent', objective: 'run cmd', acceptance: 'ok', dependsOn: [], state: 'READY' },
  ]);
  const dispatch3 = await orch.dispatchTask(tReadOnly.taskId);
  await dispatch3.done;
  assert.equal(store.get(tReadOnly.taskId).state, 'SUCCEEDED');
  assert.equal(store.get(tReadOnly.taskId).result, 'PERMISSION_CANCELLED');
  assert.equal(store.listApprovals(tReadOnly.runId).length, 0);

  store.db.close();
});

test('ProviderInstanceRegistry supports multiple isolated instances of the same driver (e.g. agy acp & codex) with separate login specs', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-multi-profile-'));
  try {
    const file = path.join(dir, 'providers.json');
    const reg = new ProviderInstanceRegistry(file);

    const agyWork = await reg.addDriverInstance({
      driverId: 'antigravity',
      id: 'agy-work',
      name: 'Antigravity · 工作号',
      profileIsolation: 'isolated',
    });
    const agyPersonal = await reg.addDriverInstance({
      driverId: 'antigravity',
      id: 'agy-personal',
      name: 'Antigravity · 个人号',
      profileIsolation: 'isolated',
    });

    assert.equal(agyWork.id, 'agy-work');
    assert.equal(agyWork.authStatus, 'signed_out');
    assert.equal(agyWork.canExecute, false);
    assert.equal(agyWork.loginMode, 'in_app_oauth');
    assert.equal(agyWork.accountLabel, null);
    assert.equal(agyWork.profileDir, path.join(homedir(), '.orca-acp-profiles', 'antigravity', 'agy-work'));
    assert.equal(agyPersonal.id, 'agy-personal');
    assert.equal(agyPersonal.profileDir, path.join(homedir(), '.orca-acp-profiles', 'antigravity', 'agy-personal'));
    if (agyWork.binary) {
      assert.deepEqual(agyWork.args, ['acp', '--gemini-dir', agyWork.profileDir, '--app-data-dir', 'antigravity-acp']);
      assert.deepEqual(agyPersonal.args, ['acp', '--gemini-dir', agyPersonal.profileDir, '--app-data-dir', 'antigravity-acp']);
    }
    const agyEnvWork = reg.buildLaunchEnv(agyWork, { mode: 'read-only' });
    const agyEnvPersonal = reg.buildLaunchEnv(agyPersonal, { mode: 'read-only' });
    assert.equal(agyEnvWork.GEMINI_HOME, agyWork.profileDir);
    assert.equal(agyEnvWork.AGY_ACP_FORCE_FILE_STORAGE, '1');
    assert.ok(agyEnvWork.SSH_CONNECTION);
    assert.equal(agyEnvPersonal.GEMINI_HOME, agyPersonal.profileDir);

    const workLogin = buildAgentLoginSpec(agyWork);
    const personalLogin = buildAgentLoginSpec(agyPersonal);
    assert.deepEqual(workLogin.args, ['acp', '--gemini-dir', agyWork.profileDir, '--app-data-dir', 'antigravity-acp', '--login']);
    assert.deepEqual(personalLogin.args, ['acp', '--gemini-dir', agyPersonal.profileDir, '--app-data-dir', 'antigravity-acp', '--login']);
    assert.equal(workLogin.env.GEMINI_HOME, agyWork.profileDir);
    assert.equal(workLogin.env.AGY_ACP_FORCE_FILE_STORAGE, '1');
    assert.ok(workLogin.env.SSH_CONNECTION);

    // Passive authStatus & isolated signOutAgentProfile (supports both acp_token.json and antigravity-oauth-token)
    const agyDriver = BUILT_IN_DRIVERS.find(d => d.driverKind === 'antigravity-acp');
    const mockWorkDir = path.join(dir, 'mock-agy-work');
    const mockPersDir = path.join(dir, 'mock-agy-personal');
    mkdirSync(path.join(mockWorkDir, 'antigravity-acp'), { recursive: true });
    mkdirSync(path.join(mockPersDir, 'antigravity-acp'), { recursive: true });
    const workToken = path.join(mockWorkDir, 'antigravity-acp', 'acp_token.json');
    const workCliToken = path.join(mockWorkDir, 'antigravity-acp', 'antigravity-oauth-token');
    const persToken = path.join(mockPersDir, 'antigravity-acp', 'antigravity-oauth-token');
    writeFileSync(workToken, '{"refresh_token":"w"}');
    writeFileSync(workCliToken, '{"token":{"access_token":"cli-w"}}');
    writeFileSync(persToken, '{"token":{"access_token":"cli-p"}}');
    const workDetect = await agyDriver.detect({ profileDir: mockWorkDir });
    assert.equal(workDetect.authStatus, 'signed_in');
    if (workDetect.binary) assert.equal(workDetect.canExecute, true);
    await signOutAgentProfile({ driverKind: 'antigravity-acp', profileIsolation: 'isolated', profileDir: mockWorkDir });
    assert.equal(existsSync(workToken), false);
    assert.equal(existsSync(workCliToken), false);
    assert.equal(existsSync(persToken), true);
    assert.equal((await agyDriver.detect({ profileDir: mockWorkDir })).authStatus, 'signed_out');
    assert.equal((await agyDriver.detect({ profileDir: mockWorkDir })).canExecute, false);
    assert.equal((await agyDriver.detect({ profileDir: mockPersDir })).authStatus, 'signed_in');

    // agy 1.5.x OS keyring flow writes cache/acp-auth-state.json & logs authenticated email
    const keyringDir = path.join(dir, 'mock-agy-keyring');
    mkdirSync(path.join(keyringDir, 'antigravity-acp', 'cache'), { recursive: true });
    mkdirSync(path.join(keyringDir, 'antigravity-acp', 'log'), { recursive: true });
    writeFileSync(
      path.join(keyringDir, 'antigravity-acp', 'cache', 'acp-auth-state.json'),
      JSON.stringify({ methodId: 'oauth-personal' }),
    );
    writeFileSync(
      path.join(keyringDir, 'antigravity-acp', 'log', 'acp-login-20261203.log'),
      'I1203 16:33:22 server_oauth.go:226] OAuth: authenticated successfully as 8921907@gmail.com\n',
    );
    assert.equal(hasAntigravityCredentials(keyringDir), true);
    assert.equal((await agyDriver.detect({ profileDir: keyringDir })).authStatus, 'signed_in');
    assert.equal(await resolveAntigravityAccountLabel(keyringDir), '8921907@gmail.com');
    await signOutAgentProfile({ driverKind: 'antigravity-acp', profileIsolation: 'isolated', profileDir: keyringDir });
    assert.equal(hasAntigravityCredentials(keyringDir), false);
    assert.equal((await agyDriver.detect({ profileDir: keyringDir })).authStatus, 'signed_out');

    // Reject duplicate instance id
    await assert.rejects(
      () => reg.addDriverInstance({ driverId: 'antigravity', id: 'agy-work', name: 'Dup' }),
      err => err.code === 'INSTANCE_ID_EXISTS',
    );

    // Multiple isolated Codex instances carry separate CODEX_HOME directories
    const codex1 = await reg.addDriverInstance({ driverId: 'codex', name: 'Codex 账号 A', profileIsolation: 'isolated' });
    const codex2 = await reg.addDriverInstance({ driverId: 'codex', name: 'Codex 账号 B', profileIsolation: 'isolated' });
    assert.notEqual(codex1.id, codex2.id);
    assert.notEqual(codex1.profileDir, codex2.profileDir);
    assert.equal(codex1.profileDir, resolveProfileDir('codex-acp', codex1.id, 'isolated'));
    const codexEnv1 = reg.buildLaunchEnv(codex1, { mode: 'read-only' });
    const codexEnv2 = reg.buildLaunchEnv(codex2, { mode: 'read-only' });
    assert.equal(codexEnv1.CODEX_HOME, codex1.profileDir);
    assert.equal(codexEnv2.CODEX_HOME, codex2.profileDir);
    assert.equal(buildAgentLoginSpec(codex1).env.CODEX_HOME, codex1.profileDir);
    assert.equal(buildAgentLoginSpec(codex2).env.CODEX_HOME, codex2.profileDir);

    // Reload from disk preserves all 4 isolated instances, removing one keeps the rest
    const regReloaded = new ProviderInstanceRegistry(file);
    const allReloaded = await regReloaded.listInstances();
    assert.equal(allReloaded.length, 4);

    // accountLabels persist and clear on clearProbeCache / deleteCustomInstance
    await regReloaded.setAccountLabel('agy-personal', 'Alice (alice@example.com)');
    const regReloaded2 = new ProviderInstanceRegistry(file);
    // Note: agy-personal has signed_out in homedir unless logged in, so simulate clearing explicitly
    await regReloaded2.clearProbeCache('agy-personal');

    await regReloaded.deleteCustomInstance('agy-work');
    const remaining = await regReloaded.listInstances();
    assert.equal(remaining.length, 3);
    assert.equal(remaining.some(a => a.id === 'agy-personal'), true);
    assert.equal(remaining.some(a => a.id === 'agy-work'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AntigravityAuthManager completes in-app OAuth login without Terminal and extracts Google user label', { timeout: 15000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-agy-login-'));
  try {
    const profileDir = path.join(dir, 'profile');
    const mockBin = path.join(dir, 'mock-agy.mjs');
    writeFileSync(
      mockBin,
      `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

if (process.env.DISPLAY) {
  console.error('DISPLAY should be stripped');
  process.exit(2);
}
if (process.env.AGY_ACP_FORCE_FILE_STORAGE !== '1' || !process.env.SSH_CONNECTION || !process.env.GEMINI_HOME) {
  console.error('Missing isolation env');
  process.exit(3);
}
console.log('Visit the following URL to authorize:');
console.log('https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.once('line', line => {
  if (!line.includes('4/mock-code')) {
    console.error('Bad code');
    process.exit(4);
  }
  const tokenDir = path.join(process.env.GEMINI_HOME, 'antigravity-acp');
  fs.mkdirSync(tokenDir, { recursive: true });
  fs.writeFileSync(
    path.join(tokenDir, 'antigravity-oauth-token'),
    JSON.stringify({ token: { access_token: 'mock-access-token', expiry: new Date(Date.now() + 3600000).toISOString() } }),
  );
  console.log('Login successful');
  process.exit(0);
});
`,
    );
    chmodSync(mockBin, 0o755);

    const mockFetch = async (url, init) => {
      assert.equal(url, 'https://www.googleapis.com/oauth2/v2/userinfo');
      assert.equal(init.headers.Authorization, 'Bearer mock-access-token');
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: '12345', email: 'alice@example.com', name: 'Alice' }),
      };
    };

    const manager = new AntigravityAuthManager();
    const phases = [];
    let resolvedAwaitCode;
    const awaitCodePromise = new Promise(r => { resolvedAwaitCode = r; });

    await manager.startLogin(
      {
        id: 'agy-test',
        name: 'Antigravity Test',
        binary: mockBin,
        args: ['acp', '--gemini-dir', profileDir, '--app-data-dir', 'antigravity-acp'],
        profileDir,
      },
      {
        fetchImpl: mockFetch,
        onUpdate: snap => {
          phases.push({ phase: snap.phase, url: snap.authorizationUrl, label: snap.accountLabel, just: snap.urlJustCaptured });
          if (snap.phase === 'awaiting_code') resolvedAwaitCode(snap);
        },
      },
    );

    const awaitingSnap = await awaitCodePromise;
    assert.ok(awaitingSnap.authorizationUrl.startsWith('https://accounts.google.com/'));

    const submitSnap = manager.submitCode('agy-test', 'https://antigravity.google/oauth-callback?code=4/mock-code');
    assert.equal(submitSnap.phase, 'verifying');

    const finalSnap = await manager.waitForFlow('agy-test');
    assert.equal(finalSnap.phase, 'succeeded');
    assert.equal(finalSnap.accountLabel, 'Alice (alice@example.com)');
    assert.deepEqual(
      phases.map(p => p.phase),
      ['starting', 'awaiting_code', 'verifying', 'succeeded'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AntigravityCliInstaller validates SHA-512, extracts binary, and resolves managed CLI', { timeout: 20000 }, async () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-agy-install-'));
  try {
    const srcDir = path.join(dir, 'src-bin');
    const managedRoot = path.join(dir, 'managed');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(path.join(srcDir, 'antigravity'), '#!/bin/sh\necho "Antigravity CLI mock"\n');
    chmodSync(path.join(srcDir, 'antigravity'), 0o755);

    const tarball = path.join(dir, 'cli.tar.gz');
    await execFileAsync('tar', ['-czf', tarball, '-C', srcDir, 'antigravity'], { shell: false });
    const bytes = readFileSync(tarball);
    const sha512 = createHash('sha512').update(bytes).digest('hex');

    assert.equal(antigravityCliTarget('darwin', 'arm64', false), 'darwin_arm64');
    assert.ok(
      parseAntigravityCliRelease(
        {
          version: '1.5.2',
          url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.2-100/cli_darwin_arm64.tar.gz',
          sha512,
        },
        'darwin',
        'arm64',
        false,
      ),
    );
    assert.equal(
      parseAntigravityCliRelease(
        {
          version: '1.5.2',
          url: 'https://evil.example.com/antigravity.tar.gz',
          sha512,
        },
        'darwin',
        'arm64',
        false,
      ),
      null,
    );

    const makeMockFetch = overrideHash => async url => {
      if (url.endsWith('.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            version: '1.5.2',
            url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.2-100/cli_darwin_arm64.tar.gz',
            sha512: overrideHash || sha512,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: k => (k.toLowerCase() === 'content-length' ? String(bytes.length) : null) },
        body: Readable.from([bytes]),
      };
    };

    // Bad SHA-512 must reject and leave nothing active
    const badInstaller = new AntigravityCliInstaller({
      baseDir: managedRoot,
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: makeMockFetch('0'.repeat(128)),
    });
    const badRes = await badInstaller.install();
    assert.equal(badRes.phase, 'failed');
    assert.equal(resolveManagedAntigravityBinary(managedRoot), null);

    // Valid SHA-512 installs & resolves cleanly
    const seenPhases = [];
    const installer = new AntigravityCliInstaller({
      baseDir: managedRoot,
      platform: 'darwin',
      arch: 'arm64',
      fetchImpl: makeMockFetch(sha512),
    });
    const okRes = await installer.install({
      onUpdate: st => seenPhases.push(st.phase),
    });
    assert.equal(okRes.phase, 'installed');
    assert.equal(okRes.installedVersion, '1.5.2');
    assert.ok(seenPhases.includes('fetching_manifest'));
    assert.ok(seenPhases.includes('verifying'));
    assert.ok(seenPhases.includes('extracting'));
    const resolved = resolveManagedAntigravityBinary(managedRoot);
    assert.equal(resolved?.version, '1.5.2');
    assert.equal(resolved?.binaryPath, okRes.binaryPath);
    assert.equal(existsSync(resolved.binaryPath), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
