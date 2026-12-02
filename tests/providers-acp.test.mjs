import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ProviderInstanceRegistry } from '../runtime/providers/registry.mjs';
import { inspectAcpAgent } from '../runtime/providers/acp-runtime.mjs';
import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));

test('T3-style ProviderInstanceRegistry registers custom ACP agents, rejects reserved IDs, and persists negotiated capabilities', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-provider-reg-'));
  try {
    const file = path.join(dir, 'providers.json');
    const reg = new ProviderInstanceRegistry(file);

    // Rejects reserved built-in driver IDs.
    await assert.rejects(
      () => reg.saveCustomInstance({ id: 'codex', name: 'Fake', command: process.execPath }),
      err => err.code === 'RESERVED_DRIVER_ID',
    );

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
