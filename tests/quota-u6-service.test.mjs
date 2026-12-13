import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createAccountQuotaService,
  isTrustedCliPath,
  parseAntigravityUsageJson,
  parseCodexRateLimitsResult,
  resolveTrustedCliBinary,
  sanitizeShortText,
} from '../runtime/account-quota.mjs';
import { registerAnalyticsIpc } from '../runtime/ipc/analytics-ipc.mjs';
import { removeTempDir, resolveTestTempRoot } from './electron-test-helpers.mjs';

async function makeTempDir(prefix) {
  const root = resolveTestTempRoot();
  await mkdir(root, { recursive: true });
  return mkdtemp(path.join(root, prefix));
}

async function writeMockScript(dir, name, jsSource) {
  const filePath = path.join(dir, name);
  await writeFile(filePath, `#!/usr/bin/env node\n${jsSource}`, { mode: 0o755 });
  await chmod(filePath, 0o755);
  return filePath;
}

test('Parsers handle Antigravity multi-window, flat pools, Codex app-server multi-bucket, and unknown schemas honestly', () => {
  // 1. Antigravity groups + buckets
  const agyGroups = parseAntigravityUsageJson(JSON.stringify({
    status: 'SUCCESS',
    plan: 'Pro',
    groups: [
      {
        name: 'Gemini Models',
        buckets: [
          { window: '5h', remaining_fraction: 0.85, reset_time: '2026-12-13T12:00:00Z' },
          { window: 'weekly', remaining_fraction: 0.15, reset_time: '2026-12-18T00:00:00Z' },
        ],
      },
      {
        name: 'Claude & GPT',
        buckets: [
          { window: '5h', remaining_fraction: 0, reset_time: '2026-12-13T10:30:00Z' },
        ],
      },
    ],
  }));
  assert.equal(agyGroups.ok, true);
  assert.equal(agyGroups.planLabel, 'Pro');
  assert.equal(agyGroups.windows.length, 3);
  assert.equal(agyGroups.windows[0].remainingPercent, 85);
  assert.equal(agyGroups.windows[0].advisoryLevel, 'normal');
  assert.equal(agyGroups.windows[1].remainingPercent, 15);
  assert.equal(agyGroups.windows[1].advisoryLevel, 'warning');
  assert.equal(agyGroups.windows[2].remainingPercent, 0);
  assert.equal(agyGroups.windows[2].advisoryLevel, 'exhausted');

  // 2. Antigravity flat models/pools fixture shape + counts
  const agyFlat = parseAntigravityUsageJson(JSON.stringify({
    models: [
      { displayName: 'Gemini 2.5 Pro', remainingCount: 12, limitCount: 100, resetAt: '2026-12-13T14:00:00Z' },
    ],
  }));
  assert.equal(agyFlat.ok, true);
  assert.equal(agyFlat.windows[0].remainingCount, 12);
  assert.equal(agyFlat.windows[0].limitCount, 100);
  assert.equal(agyFlat.windows[0].remainingPercent, 12);
  assert.equal(agyFlat.windows[0].advisoryLevel, 'warning');

  // 3. Disabled entries & invalid out-of-range fractions/percents must be ignored (never coerced to 3% or exhausted)
  const agyMixedDisabledInvalid = parseAntigravityUsageJson(JSON.stringify({
    groups: [
      {
        name: 'Disabled Pool',
        disabled: true,
        buckets: [{ window: '5h', remaining_fraction: 0, reset_time: '2026-12-13T12:00:00Z' }],
      },
      {
        name: 'Active Pool',
        buckets: [
          { window: '5h', disabled: true, remaining_fraction: 0 },
          { window: '5h', remaining_fraction: 3 },
          { window: 'weekly', remaining_fraction: -0.2 },
          { window: 'daily', remaining_percent: 150 },
          { window: '5h', remaining_fraction: 0.7, reset_time: '2026-12-13T12:00:00Z' },
        ],
      },
    ],
  }));
  assert.equal(agyMixedDisabledInvalid.ok, true);
  assert.equal(agyMixedDisabledInvalid.windows.length, 1, 'disabled and out-of-range buckets must be ignored');
  assert.equal(agyMixedDisabledInvalid.windows[0].remainingPercent, 70);
  assert.equal(agyMixedDisabledInvalid.windows[0].advisoryLevel, 'normal');

  const agyOnlyIllegal = parseAntigravityUsageJson(JSON.stringify({
    groups: [
      { name: 'Bad', buckets: [{ window: '5h', remaining_fraction: 3 }, { window: 'weekly', disabled: true, remaining_fraction: 0 }] },
    ],
  }));
  assert.equal(agyOnlyIllegal.ok, false);
  assert.equal(agyOnlyIllegal.status, 'unknown_schema');
  assert.deepEqual(agyOnlyIllegal.windows, []);

  // Unknown schema must NEVER fabricate balance
  const unknownAgy = parseAntigravityUsageJson(JSON.stringify({ ok: true, unexpectedField: 42 }));
  assert.equal(unknownAgy.ok, false);
  assert.equal(unknownAgy.status, 'unknown_schema');
  assert.deepEqual(unknownAgy.windows, []);

  // Codex disabled / invalid percent ignored
  const codexInvalid = parseCodexRateLimitsResult({
    rateLimits: {
      limitId: 'codex',
      primary: { disabled: true, usedPercent: 100 },
      secondary: { usedPercent: 140 },
    },
  });
  assert.equal(codexInvalid.ok, false);
  assert.equal(codexInvalid.status, 'unknown_schema');

  // 4. Codex app-server multi-window + rateLimitsByLimitId
  const codex = parseCodexRateLimitsResult({
    rateLimits: {
      limitId: 'codex',
      planType: 'Plus',
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797150000 },
      secondary: { usedPercent: 82, windowDurationMins: 10080, resetsAt: 1797600000 },
    },
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797150000 },
      },
      codex_spark: {
        limitId: 'codex_spark',
        limitName: 'Spark Pool',
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1797150000 },
      },
    },
  });
  assert.equal(codex.ok, true);
  assert.equal(codex.planLabel, 'Plus');
  assert.equal(codex.windows.length, 3);
  assert.equal(codex.windows[0].remainingPercent, 75);
  assert.equal(codex.windows[1].advisoryLevel, 'warning');
  assert.equal(codex.windows[2].poolName, 'Spark Pool');
  assert.equal(codex.windows[2].advisoryLevel, 'exhausted');

  // 5. Unknown Codex payload
  const unknownCodex = parseCodexRateLimitsResult({ hello: 'world' });
  assert.equal(unknownCodex.ok, false);
  assert.equal(unknownCodex.status, 'unknown_schema');

  // 6. Sanitizer strips secrets, emails, and local paths
  const sanitized = sanitizeShortText('Pro user@example.com Bearer tok_abc12345 sk-proj-abcdef123456 /Users/alice/secret', 80);
  assert.ok(!sanitized.includes('user@example.com'));
  assert.ok(!sanitized.includes('tok_abc12345'));
  assert.ok(!sanitized.includes('sk-proj-'));
  assert.ok(!sanitized.includes('/Users/alice'));
});

test('Trusted binary resolution blocks project-local executables and symlinks pointing into workspace', async () => {
  const baseTmp = await makeTempDir('orca-u6-trust-');
  const projDir = path.join(baseTmp, 'proj');
  const extDir = path.join(baseTmp, 'trusted-bin');
  await mkdir(projDir, { recursive: true });
  await mkdir(extDir, { recursive: true });

  try {
    const projectAgy = await writeMockScript(projDir, 'agy', 'process.exit(0);\n');
    const symlinkInTrusted = path.join(extDir, 'agy-link');
    await symlink(projectAgy, symlinkInTrusted);
    const trustedAgy = await writeMockScript(extDir, 'agy', 'process.exit(0);\n');

    assert.equal(isTrustedCliPath(projectAgy, projDir), false, 'project-local binary must be rejected');
    assert.equal(isTrustedCliPath(symlinkInTrusted, projDir), false, 'symlink pointing into project must be rejected');
    assert.equal(isTrustedCliPath('./agy', projDir), false, 'relative path must be rejected');
    assert.equal(isTrustedCliPath(trustedAgy, projDir), true, 'trusted non-project binary must be accepted');

    const resolvedFromPath = resolveTrustedCliBinary('antigravity', {
      projectRoot: projDir,
      env: { PATH: `${projDir}${path.delimiter}${extDir}` },
      managedResolver: () => null,
    });
    assert.equal(resolvedFromPath?.binaryPath, await (async () => (await import('node:fs')).realpathSync(trustedAgy))());
  } finally {
    await removeTempDir(baseTmp);
  }
});

test('AccountQuotaService enforces zero background calls, single-flight, 5-min cache expiry, cooldown, backoff, timeout, output cap, and zero secret leaks', async () => {
  const baseTmp = await makeTempDir('orca-u6-svc-');
  const projDir = path.join(baseTmp, 'proj');
  const binDir = path.join(baseTmp, 'bin');
  await mkdir(projDir, { recursive: true });
  await mkdir(binDir, { recursive: true });

  try {
    const counterFile = path.join(baseTmp, 'agy-count.txt');
    const modeFile = path.join(baseTmp, 'agy-mode.txt');
    await writeFile(counterFile, '0');
    await writeFile(modeFile, 'ok');

    const mockAgy = await writeMockScript(binDir, 'mock-agy.mjs', `
      import { readFileSync, writeFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
      if (args[0] === '--version') {
        if (mode === 'old_ver') { process.stdout.write('agy 1.5.21\\n'); process.exit(0); }
        if (mode === 'unknown_ver') { process.stdout.write('unknown build\\n'); process.exit(0); }
        process.stdout.write('agy 1.5.29\\n');
        process.exit(0);
      }
      if (args[0] !== 'usage' || args[1] !== '--json') process.exit(9);
      const count = Number(readFileSync(${JSON.stringify(counterFile)}, 'utf8') || '0') + 1;
      writeFileSync(${JSON.stringify(counterFile)}, String(count));
      if (mode === 'ok') {
        setTimeout(() => {
          process.stdout.write(JSON.stringify({
            plan: 'Pro sk-secret-1234567890 user@example.test',
            groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.65, reset_time: '2026-12-13T18:00:00Z' }] }],
            rawToken: 'ya29.secret_oauth_token_value',
          }));
          process.exit(0);
        }, 50);
      } else if (mode === 'exhausted_tomorrow') {
        process.stdout.write(JSON.stringify({
          groups: [{ name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-14T12:00:00.000Z' }] }],
        }));
        process.exit(0);
      } else if (mode === 'exit1_nojson') {
        process.stderr.write('failed with Bearer secret_token_xyz at /Users/dev/private');
        process.exit(1);
      } else if (mode === 'unauth') {
        process.stderr.write('Error 401: not logged in');
        process.exit(1);
      } else if (mode === 'forbidden403') {
        process.stderr.write('HTTP 403 Forbidden: account access denied');
        process.exit(1);
      } else if (mode === 'ratelimit') {
        process.stderr.write('HTTP 429 Too Many Requests Retry-After: 7200');
        process.exit(1);
      } else if (mode === 'timeout') {
        setTimeout(() => {}, 10000);
      } else if (mode === 'flood') {
        process.stdout.write('A'.repeat(200 * 1024));
      } else if (mode === 'unknown') {
        process.stdout.write(JSON.stringify({ unrelated: true }));
        process.exit(0);
      }
    `);

    const codexLogFile = path.join(baseTmp, 'codex-rpc.log');
    const codexModeFile = path.join(baseTmp, 'codex-mode.txt');
    await writeFile(codexModeFile, 'ok');
    const mockCodex = await writeMockScript(binDir, 'mock-codex.mjs', `
      import { appendFileSync, readFileSync } from 'node:fs';
      import readline from 'node:readline';
      const args = process.argv.slice(2);
      if (args[0] !== 'app-server') process.exit(9);
      const cMode = readFileSync(${JSON.stringify(codexModeFile)}, 'utf8').trim();
      if (cMode === 'immediate_exit_epipe') {
        process.stderr.write('HTTP 403 Forbidden');
        process.exit(1);
      }
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on('line', line => {
        if (!line.trim()) return;
        appendFileSync(${JSON.stringify(codexLogFile)}, line + '\\n');
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex' } } }) + '\\n');
        } else if (msg.method === 'account/rateLimits/read') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              rateLimits: {
                limitId: 'codex',
                planType: 'Team',
                primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 1797150000 },
                secondary: { usedPercent: 88, windowDurationMins: 10080, resetsAt: 1797600000 },
              },
            },
          }) + '\\n');
        }
      });
    `);

    let clockMs = Date.parse('2026-12-13T10:00:00.000Z');
    const svc = createAccountQuotaService({
      getActiveProjectRoot: () => projDir,
      resolveBinary: providerId => (
        providerId === 'antigravity'
          ? { binaryPath: mockAgy, version: null }
          : providerId === 'codex'
            ? { binaryPath: mockCodex, version: null }
            : null
      ),
      now: () => clockMs,
      cacheTtlMs: 5 * 60 * 1000,
      failureCooldownMs: 60 * 1000,
      rateLimitBackoffMs: 5 * 60 * 1000,
      timeoutMs: 1200,
      maxOutputBytes: 64 * 1024,
    });

    const readCount = async () => Number((await (await import('node:fs/promises')).readFile(counterFile, 'utf8')).trim());

    // 1. Initial getSnapshot spawns ZERO processes
    const snap0 = svc.getSnapshot();
    assert.equal(await readCount(), 0);
    assert.equal(snap0.checkedProviders.length, 2);
    assert.equal(snap0.checkedProviders[0].status, 'idle');

    // 2. Unsupported / arbitrary provider never spawns
    const unsupRes = await svc.queryProvider('claude; rm -rf /');
    assert.equal(unsupRes.ok, false);
    assert.equal(unsupRes.provider.status, 'unsupported');
    assert.equal(await readCount(), 0);

    // 2b. Unmanaged agy (version: null) with old <1.5.22 or unknown version MUST NOT invoke usage --json!
    await writeFile(modeFile, 'old_ver');
    const oldVerRes = await svc.queryProvider('antigravity');
    assert.equal(oldVerRes.ok, false);
    assert.equal(oldVerRes.provider.status, 'unsupported_version');
    assert.equal(oldVerRes.provider.inFlight, false);
    assert.equal(oldVerRes.snapshot.checkedProviders[0].inFlight, false);
    assert.equal(await readCount(), 0, 'old agy <1.5.22 must NEVER invoke usage --json');

    clockMs += 70 * 1000;
    await writeFile(modeFile, 'unknown_ver');
    const unkVerRes = await svc.queryProvider('antigravity');
    assert.equal(unkVerRes.ok, false);
    assert.equal(unkVerRes.provider.status, 'unsupported_version');
    assert.equal(await readCount(), 0, 'unknown agy version must NEVER invoke usage --json');

    clockMs += 70 * 1000;
    await writeFile(modeFile, 'ok');

    // 3. Single-flight: 4 concurrent queries spawn ONLY 1 CLI process, return inFlight=false, and leak zero secrets
    const [r1, r2, r3, r4] = await Promise.all([
      svc.queryProvider('antigravity'),
      svc.queryProvider('antigravity'),
      svc.queryProvider('antigravity'),
      svc.queryProvider('antigravity'),
    ]);
    assert.equal(await readCount(), 1, 'concurrent queries must coalesce into 1 single-flight CLI run');
    assert.equal(r1.ok, true);
    assert.equal(r1.provider.inFlight, false, 'settled provider DTO must report inFlight=false');
    assert.equal(r4.provider.inFlight, false, 'all concurrent callers must receive inFlight=false');
    assert.equal(r1.snapshot.checkedProviders[0].inFlight, false, 'settled snapshot must report inFlight=false');
    assert.equal(r4.provider.windows[0].remainingPercent, 65);
    const serialized = JSON.stringify(r1);
    assert.ok(!serialized.includes('sk-secret-'));
    assert.ok(!serialized.includes('ya29.'));
    assert.ok(!serialized.includes('user@example.test'));
    assert.ok(!serialized.includes('rawToken'));

    // 4. Within 5-min cache TTL: returns cached with ZERO CLI spawn
    clockMs += 2 * 60 * 1000;
    const cachedRes = await svc.queryProvider('antigravity');
    assert.equal(cachedRes.provider.fromCache, true);
    assert.equal(await readCount(), 1);

    // 5. After 5-min TTL: snapshot marks stale, manual query refreshes
    clockMs += 4 * 60 * 1000;
    const staleSnap = svc.getSnapshot();
    assert.equal(staleSnap.checkedProviders[0].status, 'stale');
    assert.equal(staleSnap.checkedProviders[0].isStale, true);

    // 6. Exit code 1 with no usable JSON + secret in stderr -> error, inFlight=false, zero leak, cooldown blocks immediate retry
    await writeFile(modeFile, 'exit1_nojson');
    const errRes = await svc.queryProvider('antigravity');
    assert.equal(errRes.ok, false);
    assert.equal(errRes.provider.status, 'error');
    assert.equal(errRes.provider.inFlight, false);
    assert.equal(errRes.snapshot.checkedProviders[0].inFlight, false);
    assert.ok(!JSON.stringify(errRes).includes('secret_token_xyz'));
    assert.ok(!JSON.stringify(errRes).includes('/Users/dev'));
    assert.equal(await readCount(), 2);

    // Cooldown prevents immediate hammering
    const coolingRes = await svc.queryProvider('antigravity');
    assert.equal(coolingRes.provider.fromCache, true);
    assert.equal(await readCount(), 2);

    // 7. Unauthenticated
    clockMs += 70 * 1000;
    await writeFile(modeFile, 'unauth');
    const unauthRes = await svc.queryProvider('antigravity');
    assert.equal(unauthRes.provider.status, 'unauthenticated');
    assert.equal(await readCount(), 3);

    // 7b. 403 Forbidden distinguished from 429 rate_limited
    clockMs += 70 * 1000;
    await writeFile(modeFile, 'forbidden403');
    const forbiddenRes = await svc.queryProvider('antigravity');
    assert.equal(forbiddenRes.provider.status, 'forbidden', '403 must be distinguished from 429');
    assert.equal(forbiddenRes.provider.inFlight, false);
    assert.equal(await readCount(), 4);

    // 8. 429 Rate limit respects Retry-After (7200s = 2h, MUST NOT truncate to 30m!)
    clockMs += 6 * 60 * 1000;
    await writeFile(modeFile, 'ratelimit');
    const rlRes = await svc.queryProvider('antigravity');
    assert.equal(rlRes.provider.status, 'rate_limited');
    assert.ok(rlRes.provider.nextAllowedAt);
    const backoffDelta = Date.parse(rlRes.provider.nextAllowedAt) - clockMs;
    assert.ok(backoffDelta >= 7190 * 1000, `2h Retry-After must not be truncated to 30m, got ${backoffDelta}ms`);

    // Still backed off at +90 min
    clockMs += 90 * 60 * 1000;
    await svc.queryProvider('antigravity');
    assert.equal(await readCount(), 5);

    // 8b. Exhausted window resetting tomorrow (+24h) MUST NOT be truncated to 30m!
    clockMs += 40 * 60 * 1000;
    await writeFile(modeFile, 'exhausted_tomorrow');
    const exhRes = await svc.queryProvider('antigravity');
    assert.equal(exhRes.ok, true);
    assert.equal(exhRes.provider.advisoryLevel, 'exhausted');
    const tomorrowDelta = Date.parse(exhRes.provider.nextAllowedAt) - clockMs;
    assert.ok(tomorrowDelta > 20 * 3600 * 1000, `tomorrow reset backoff must not be truncated to 30m, got ${tomorrowDelta}ms`);
    // Still blocked at +3 hours
    clockMs += 3 * 3600 * 1000;
    const exhCached = await svc.queryProvider('antigravity');
    assert.equal(exhCached.provider.fromCache, true);
    assert.equal(await readCount(), 6);

    // 9. Timeout terminates hanging CLI without retry
    clockMs += 25 * 3600 * 1000;
    await writeFile(modeFile, 'timeout');
    const toRes = await svc.queryProvider('antigravity');
    assert.equal(toRes.provider.status, 'timeout');
    assert.equal(toRes.provider.inFlight, false);
    assert.equal(await readCount(), 7);

    // 10. Output cap aborts flooding CLI
    clockMs += 70 * 1000;
    await writeFile(modeFile, 'flood');
    const floodRes = await svc.queryProvider('antigravity');
    assert.equal(floodRes.ok, false);
    assert.equal(await readCount(), 8);

    // 11. Unknown schema
    clockMs += 70 * 1000;
    await writeFile(modeFile, 'unknown');
    const unkRes = await svc.queryProvider('antigravity');
    assert.equal(unkRes.provider.status, 'unknown_schema');

    // 12a. Codex immediate exit (async stdin EPIPE) must NOT crash main process and maps 403 cleanly
    await writeFile(codexModeFile, 'immediate_exit_epipe');
    const codexEpipeRes = await svc.queryProvider('codex');
    assert.equal(codexEpipeRes.ok, false);
    assert.equal(codexEpipeRes.provider.status, 'forbidden');
    assert.equal(codexEpipeRes.provider.inFlight, false);

    // 12b. Codex official read-only handshake (initialize -> initialized -> account/rateLimits/read, ZERO conversation RPCs)
    clockMs += 6 * 60 * 1000;
    await writeFile(codexModeFile, 'ok');
    const codexRes = await svc.queryProvider('codex');
    assert.equal(codexRes.ok, true);
    assert.equal(codexRes.provider.inFlight, false);
    assert.equal(codexRes.snapshot.checkedProviders[1].inFlight, false);
    assert.equal(codexRes.provider.planLabel, 'Team');
    assert.equal(codexRes.provider.windows.length, 2);
    assert.equal(codexRes.provider.advisoryLevel, 'warning');
    const rpcLines = (await (await import('node:fs/promises')).readFile(codexLogFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(rpcLines.map(m => m.method), ['initialize', 'initialized', 'account/rateLimits/read']);

    // 13. Analytics IPC registers quota:status & quota:query cleanly
    const channels = new Map();
    registerAnalyticsIpc({
      handle: (ch, fn) => {
        assert.equal(channels.has(ch), false);
        channels.set(ch, fn);
      },
      store: {},
      appSettings: { get: () => ({}) },
      getActiveProjectRoot: () => projDir,
      dialog: {},
      getMainWindow: () => null,
      quotaService: svc,
    });
    assert.ok(channels.has('quota:status'));
    assert.ok(channels.has('quota:query'));
    const ipcSnap = await channels.get('quota:status')();
    assert.equal(ipcSnap.checkedProviders.length, 2);
  } finally {
    await removeTempDir(baseTmp);
  }
});

test('Default synchronous resolver cli_missing, cooldown recovery, concurrent coalescing, and exception cleanup never wedge inFlight', async () => {
  const baseTmp = await makeTempDir('orca-u6-sync-flight-');
  const binDir = path.join(baseTmp, 'trusted-bin');
  const countFile = path.join(baseTmp, 'codex-sync-count.txt');
  await mkdir(binDir, { recursive: true });
  await writeFile(countFile, '0');

  try {
    const mockCodexBin = await writeMockScript(binDir, 'codex-sync-recovery', `
      const fs = require('node:fs');
      const readline = require('node:readline');
      const countFile = ${JSON.stringify(countFile)};
      const prev = Number(fs.readFileSync(countFile, 'utf8').trim()) || 0;
      fs.writeFileSync(countFile, String(prev + 1));
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', line => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'codex-test' } }) + '\\n');
        } else if (msg.method === 'account/rateLimits/read') {
          setTimeout(() => {
            process.stdout.write(JSON.stringify({
              id: msg.id,
              result: {
                rateLimits: {
                  limitId: 'codex',
                  planType: 'plus',
                  primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797163200 },
                },
              },
            }) + '\\n');
            process.exit(0);
          }, 40);
        }
      });
    `);

    // 1. Exact repro: default synchronous resolver with nonexistent mock path -> cli_missing must NOT leave inFlight stuck true
    let clockMs = Date.parse('2026-12-13T10:00:00Z');
    const mutableEnv = {
      SUPER_AGENT_E2E: '1',
      ORCA_U6_MOCK_CODEX_BIN: '/nonexistent-xyz',
    };
    const svc = createAccountQuotaService({
      env: mutableEnv,
      now: () => clockMs,
      failureCooldownMs: 60_000,
      cacheTtlMs: 300_000,
    });

    const pMissing1 = svc.queryProvider('codex');
    // Single-flight must be registered synchronously before microtask body runs
    assert.equal(svc.getSnapshot().checkedProviders[1].inFlight, true);
    const pMissing2 = svc.queryProvider('codex');
    const [m1, m2] = await Promise.all([pMissing1, pMissing2]);
    assert.equal(m1.ok, false);
    assert.equal(m1.provider.status, 'cli_missing');
    assert.equal(m1.provider.inFlight, false);
    assert.equal(m1.snapshot.checkedProviders[1].inFlight, false);
    assert.equal(m2.provider.status, 'cli_missing');
    assert.equal(m2.provider.inFlight, false);
    assert.equal(svc.getSnapshot().checkedProviders[1].inFlight, false);

    // 2. During failure cooldown, returns cached cli_missing with inFlight: false
    clockMs += 15_000;
    const coolRes = await svc.queryProvider('codex');
    assert.equal(coolRes.ok, false);
    assert.equal(coolRes.provider.status, 'cli_missing');
    assert.equal(coolRes.provider.fromCache, true);
    assert.equal(coolRes.provider.inFlight, false);
    assert.equal(svc.getSnapshot().checkedProviders[1].inFlight, false);

    // 3. After cooldown expires and binary becomes available, recovers cleanly and coalesces concurrent queries to 1 CLI spawn
    clockMs += 50_000;
    mutableEnv.PATH = process.env.PATH;
    mutableEnv.ORCA_U6_MOCK_CODEX_BIN = mockCodexBin;
    const [ok1, ok2, ok3] = await Promise.all([
      svc.queryProvider('codex'),
      svc.queryProvider('codex'),
      svc.queryProvider('codex'),
    ]);
    assert.equal(ok1.ok, true);
    assert.equal(ok1.provider.status, 'ok');
    assert.equal(ok1.provider.inFlight, false);
    assert.equal(ok1.snapshot.checkedProviders[1].inFlight, false);
    assert.equal(ok2.ok, true);
    assert.equal(ok2.provider.inFlight, false);
    assert.equal(ok3.ok, true);
    assert.equal(ok3.provider.inFlight, false);
    assert.equal(svc.getSnapshot().checkedProviders[1].inFlight, false);
    const spawnCount = Number((await (await import('node:fs/promises')).readFile(countFile, 'utf8')).trim());
    assert.equal(spawnCount, 1, 'concurrent queries after cooldown must coalesce into a single CLI invocation');

    // 4. Synchronous resolver returning null under concurrency must invoke resolver only once and clear inFlight
    let syncResolveCalls = 0;
    const svcSyncNull = createAccountQuotaService({
      now: () => clockMs,
      failureCooldownMs: 60_000,
      resolveBinary: () => {
        syncResolveCalls += 1;
        return null;
      },
    });
    const [sn1, sn2, sn3] = await Promise.all([
      svcSyncNull.queryProvider('codex'),
      svcSyncNull.queryProvider('codex'),
      svcSyncNull.queryProvider('codex'),
    ]);
    assert.equal(syncResolveCalls, 1, 'concurrent sync cli_missing path must coalesce to one resolver call');
    assert.equal(sn1.provider.status, 'cli_missing');
    assert.equal(sn1.provider.inFlight, false);
    assert.equal(sn2.provider.inFlight, false);
    assert.equal(sn3.provider.inFlight, false);
    assert.equal(svcSyncNull.getSnapshot().checkedProviders[1].inFlight, false);

    // 5. Synchronous exception inside resolver must clean up inFlight so subsequent calls recover
    let shouldThrow = true;
    const svcThrow = createAccountQuotaService({
      now: () => clockMs,
      failureCooldownMs: 60_000,
      resolveBinary: () => {
        if (shouldThrow) throw new Error('boom-sync-resolver');
        return null;
      },
    });
    await assert.rejects(() => svcThrow.queryProvider('codex'), /boom-sync-resolver/);
    assert.equal(svcThrow.getSnapshot().checkedProviders[1].inFlight, false, 'exception path must clear inFlight');
    shouldThrow = false;
    const recoveredAfterThrow = await svcThrow.queryProvider('codex');
    assert.equal(recoveredAfterThrow.provider.status, 'cli_missing');
    assert.equal(recoveredAfterThrow.provider.inFlight, false);
    assert.equal(svcThrow.getSnapshot().checkedProviders[1].inFlight, false);
  } finally {
    await removeTempDir(baseTmp);
  }
});
