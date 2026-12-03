import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AcpComplianceGuard,
  ACP_COMPLIANCE_SYSTEM_NOTICE,
  classifyAcpPolicyError,
  defaultAcpComplianceGuard,
} from '../runtime/acp-compliance.mjs';
import { AppSettings, DEFAULT_APP_SETTINGS, toRuntimePolicy } from '../runtime/app-settings.mjs';
import { TaskStore } from '../runtime/task-store.mjs';
import { Orchestrator } from '../runtime/orchestrator.mjs';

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

test('AcpComplianceGuard enforces per-agent concurrency while allowing distinct accounts in parallel', async () => {
  const guard = new AcpComplianceGuard({
    acpMaxConcurrencyPerAgent: 1,
    acpMinIntervalSec: 1,
    acpMaxRequestsPerHour: 30,
    acpCooldownOnRateLimitMin: 15,
  });

  const leaseA1 = await guard.acquire('codex', { waitForCooldown: false });
  await assert.rejects(
    () => guard.acquire('codex', { waitForCooldown: false }),
    err => err.code === 'ACP_POLICY_CONCURRENCY_LIMIT',
  );

  // Distinct account can run concurrently
  const leaseB1 = await guard.acquire('antigravity', { waitForCooldown: false });
  leaseB1.release({ ok: true });
  leaseA1.release({ ok: true });

  // After release, skipped lease rolls back timestamp if unused
  const leaseA2 = await guard.acquire('codex', { waitForCooldown: false });
  leaseA2.release({ ok: true, skipped: true });
  const status = guard.getStatus();
  const codexStatus = status.agents.find(a => a.agentId === 'codex');
  assert.equal(codexStatus.active, 0);
  assert.equal(codexStatus.requestsLastHour, 1);
});

test('AcpComplianceGuard enforces hourly rate cap and min interval throttling', async () => {
  const guard = new AcpComplianceGuard({
    acpMaxConcurrencyPerAgent: 1,
    acpMinIntervalSec: 1,
    acpMaxRequestsPerHour: 5,
    acpCooldownOnRateLimitMin: 15,
  });

  // Test min interval throttling (>= ~900ms between consecutive acquires)
  const l1 = await guard.acquire('codex', { waitForCooldown: false });
  l1.release({ ok: true });
  const t0 = Date.now();
  const l2 = await guard.acquire('codex', { waitForCooldown: true });
  const elapsed = Date.now() - t0;
  l2.release({ ok: true });
  assert.ok(elapsed >= 850, `Expected min interval throttle >= 850ms, got ${elapsed}ms`);

  // Fill remaining 3 hourly slots without waiting
  for (let i = 0; i < 3; i++) {
    const l = await guard.acquire('codex', { waitForCooldown: false });
    l.release({ ok: true });
  }

  // 6th call within an hour must be blocked
  await assert.rejects(
    () => guard.acquire('codex', { waitForCooldown: false }),
    err => err.code === 'ACP_POLICY_RATE_LIMIT',
  );
});

test('classifyAcpPolicyError & circuit breaker block retries on rate-limit, quota, ban, or captcha signals', async () => {
  const signals = [
    ['HTTP 429 Too Many Requests', 'rate_limit'],
    ['Insufficient_quota: billing limit exceeded', 'quota'],
    ['IneligibleTierError for this account', 'auth_or_ban'],
    ['Your account suspended due to terms of service violation', 'auth_or_ban'],
    ['Please verify you are human (captcha)', 'auth_or_ban'],
    ['Blocked by provider safety policy violation', 'auth_or_ban'],
  ];
  for (const [msg, expectedCat] of signals) {
    const res = classifyAcpPolicyError(msg);
    assert.equal(res.isPolicyRisk, true, `Expected policy risk for: ${msg}`);
    assert.equal(res.category, expectedCat);
  }
  assert.equal(classifyAcpPolicyError('SyntaxError: unexpected token').isPolicyRisk, false);

  const guard = new AcpComplianceGuard({
    acpMaxConcurrencyPerAgent: 1,
    acpMinIntervalSec: 1,
    acpMaxRequestsPerHour: 30,
    acpCooldownOnRateLimitMin: 15,
  });

  const lease = await guard.acquire('codex', { waitForCooldown: false });
  lease.release({ ok: false, errorMessage: '429 Too many requests - rate limit exceeded' });

  await assert.rejects(
    () => guard.acquire('codex', { waitForCooldown: false }),
    err => err.code === 'ACP_POLICY_CIRCUIT_OPEN' && err.retryAfterSec > 0,
  );

  guard.resetCircuit('codex');
  const recovered = await guard.acquire('codex', { waitForCooldown: false });
  recovered.release({ ok: true });
});

test('AppSettings clamps ACP compliance settings and keeps acpPolicyComplianceMode hard-enabled', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-compliance-settings-'));
  try {
    const store = new AppSettings(path.join(dir, 'app-settings.json'));
    const initial = await store.load();
    assert.equal(initial.acpPolicyComplianceMode, true);
    assert.equal(initial.acpMaxConcurrencyPerAgent, 1);
    assert.equal(initial.acpMinIntervalSec, 3);
    assert.equal(initial.acpMaxRequestsPerHour, 30);
    assert.equal(initial.acpCooldownOnRateLimitMin, 15);

    const saved = await store.save({
      acpPolicyComplianceMode: false, // must stay true
      acpMaxConcurrencyPerAgent: 99,  // clamped to 2
      acpMinIntervalSec: 0,           // clamped to 1
      acpMaxRequestsPerHour: 999,     // clamped to 120
      acpCooldownOnRateLimitMin: 1,   // clamped to 5
    });
    assert.equal(saved.acpPolicyComplianceMode, true);
    assert.equal(saved.acpMaxConcurrencyPerAgent, 2);
    assert.equal(saved.acpMinIntervalSec, 1);
    assert.equal(saved.acpMaxRequestsPerHour, 120);
    assert.equal(saved.acpCooldownOnRateLimitMin, 5);

    const policy = toRuntimePolicy(saved);
    assert.equal(policy.acpPolicyComplianceMode, true);
    assert.equal(policy.acpMaxConcurrencyPerAgent, 2);
    assert.equal(policy.acpMaxRequestsPerHour, 120);
    assert.ok(ACP_COMPLIANCE_SYSTEM_NOTICE.includes('GLOBAL ACP COMPLIANCE POLICY'));
    assert.deepEqual(await store.reset(), DEFAULT_APP_SETTINGS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Orchestrator.dispatchAllReady serializes same-account tasks and retryTask respects circuit breaker', async () => {
  defaultAcpComplianceGuard.resetAll();
  defaultAcpComplianceGuard.configure({
    acpMaxConcurrencyPerAgent: 1,
    acpMinIntervalSec: 1,
    acpMaxRequestsPerHour: 30,
    acpCooldownOnRateLimitMin: 15,
  });

  const store = new TaskStore(':memory:');
  try {
    const agents = [makeFixtureProfile('single-acct', 'Single Account', 'Alpha', ['--delay=150'])];
    const orch = new Orchestrator(store, { getAgents: async () => agents });

    const [t1, t2] = store.record('Same account serialization', [
      { id: 's1', agentId: 'single-acct', agent: 'Single Account', objective: 'first task', acceptance: 'ok', dependsOn: [], state: 'READY' },
      { id: 's2', agentId: 'single-acct', agent: 'Single Account', objective: 'second task', acceptance: 'ok', dependsOn: [], state: 'READY' },
    ]);

    const firstBatch = await orch.dispatchAllReady(t1.runId);
    assert.equal(firstBatch.length, 1, 'Only 1 task should dispatch concurrently for the same ACP account');
    await orch.awaitTasks([firstBatch[0].taskId]);

    const secondBatch = await orch.dispatchAllReady(t1.runId);
    assert.equal(secondBatch.length, 1);
    await orch.awaitTasks([secondBatch[0].taskId]);

    assert.equal(store.get(t1.taskId).state, 'SUCCEEDED');
    assert.equal(store.get(t2.taskId).state, 'SUCCEEDED');

    // Trigger circuit breaker on a fresh task and verify retryTask blocks
    const [t3] = store.record('Circuit breaker retry check', [
      { id: 's3', agentId: 'single-acct', agent: 'Single Account', objective: 'fail task', acceptance: 'ok', dependsOn: [], state: 'READY' },
    ]);
    const attempt = store.start(t3.taskId);
    store.complete(t3.taskId, attempt, 'FAILED', 'rate limit exceeded');
    defaultAcpComplianceGuard.recordFailure('single-acct', '429 rate limit exceeded');

    assert.throws(
      () => orch.retryTask(t3.taskId),
      err => err.code === 'ACP_POLICY_CIRCUIT_OPEN',
    );
  } finally {
    defaultAcpComplianceGuard.resetAll();
    defaultAcpComplianceGuard.configure(DEFAULT_APP_SETTINGS);
    store.db.close();
  }
});
