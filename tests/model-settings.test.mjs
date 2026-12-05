import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Agent } from '../runtime/node_modules/@mastra/core/dist/agent/index.js';
import { ModelSettings } from '../runtime/model-settings.mjs';
import { redactSecrets } from '../runtime/policy.mjs';

function makeMockSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: str => Buffer.from(`enc:${str}`, 'utf8'),
    decryptString: buf => {
      const text = buf.toString('utf8');
      assert.ok(text.startsWith('enc:'));
      return text.slice(4);
    },
  };
}

test('DeepSeek and OpenAI Compatible API settings validation, per-provider key retention, and loopback support', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-model-settings-'));
  try {
    const file = path.join(dir, 'supervisor.json');
    let nextKey = 'sk-deepseek-secret-1234567890';
    const settings = new ModelSettings(file, {
      safeStorage: makeMockSafeStorage(),
      promptKey: async () => nextKey,
      env: {},
    });

    // Save DeepSeek with encrypted key -> resolves to official DeepSeek endpoint with chat API.
    const dsDesc = await settings.save({ provider: 'deepseek', model: 'deepseek-chat', replaceKey: true });
    assert.equal(dsDesc.provider, 'deepseek');
    assert.equal(dsDesc.hasKey, true);
    const dsResolved = await settings.resolve();
    assert.deepEqual(dsResolved, {
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      url: 'https://api.deepseek.com/v1',
      apiKey: 'sk-deepseek-secret-1234567890',
      api: 'chat',
    });

    // OpenAI Compatible API rejects missing URL and insecure remote HTTP URLs.
    await assert.rejects(
      () => settings.save({ provider: 'openai-compatible', model: 'qwen2.5:32b', baseUrl: '' }),
      /INVALID_BASE_URL/,
    );
    await assert.rejects(
      () => settings.save({ provider: 'openai-compatible', model: 'qwen2.5:32b', baseUrl: 'http://remote.example.com/v1' }),
      /INSECURE_BASE_URL/,
    );

    // Loopback HTTP (e.g. Ollama / LM Studio) works without a stored key.
    const localDesc = await settings.save({
      provider: 'openai-compatible',
      model: 'qwen2.5-coder:32b',
      baseUrl: 'http://127.0.0.1:11434/v1/',
      apiMode: 'chat',
      replaceKey: false,
    });
    assert.equal(localDesc.isLoopback, true);
    assert.equal(localDesc.baseUrl, 'http://127.0.0.1:11434/v1');
    const localResolved = await settings.resolve();
    assert.equal(localResolved.url, 'http://127.0.0.1:11434/v1');
    assert.equal(localResolved.apiKey, 'local');
    assert.equal(localResolved.modelId, 'qwen2.5-coder:32b');

    // Remote HTTPS OpenAI-Compatible endpoint requires an API key and supports org/model names.
    await settings.save({
      provider: 'openai-compatible',
      model: 'deepseek-ai/DeepSeek-V3',
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiMode: 'chat',
      replaceKey: false,
    });
    await assert.rejects(() => settings.resolve(), /SUPERVISOR_KEY_REQUIRED/);

    nextKey = 'sk-compat-secret-abcdefghijkl';
    await settings.save({
      provider: 'openai-compatible',
      model: 'deepseek-ai/DeepSeek-V3',
      baseUrl: 'https://api.siliconflow.cn/v1',
      apiMode: 'chat',
      replaceKey: true,
    });
    const compatResolved = await settings.resolve();
    assert.equal(compatResolved.providerId, 'openai-compatible');
    assert.equal(compatResolved.modelId, 'deepseek-ai/DeepSeek-V3');
    assert.equal(compatResolved.apiKey, 'sk-compat-secret-abcdefghijkl');

    // Switching back to DeepSeek retains DeepSeek's previously saved encrypted key!
    await settings.save({ provider: 'deepseek', model: 'deepseek-reasoner', replaceKey: false });
    const dsBack = await settings.resolve();
    assert.equal(dsBack.modelId, 'deepseek-reasoner');
    assert.equal(dsBack.apiKey, 'sk-deepseek-secret-1234567890');

    // DEEPSEEK_API_KEY is redacted cleanly.
    const redacted = redactSecrets('DEEPSEEK_API_KEY=sk-1234567890abcdef123456');
    assert.ok(!redacted.includes('sk-1234567890'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mastra Agent invokes DeepSeek and OpenAI-Compatible endpoints cleanly via ModelSettings.resolve()', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-model-http-'));
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      received.push({ url: req.url, auth: req.headers.authorization, model: parsed.model });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        created: 1700000000,
        model: parsed.model,
        choices: [{ index: 0, message: { role: 'assistant', content: `reply:${parsed.model}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }));
    });
  });

  try {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const settings = new ModelSettings(path.join(dir, 'supervisor.json'), {
      safeStorage: makeMockSafeStorage(),
      promptKey: async () => 'sk-test-token-1234567890',
      env: {},
    });

    // 1. DeepSeek with custom loopback test URL
    await settings.save({ provider: 'deepseek', model: 'deepseek-chat', baseUrl, replaceKey: true });
    const dsAgent = new Agent({ id: 'ds', name: 'DS', instructions: 'ok', model: await settings.resolve() });
    const dsOut = await dsAgent.generate('ping');
    assert.equal(dsOut.text, 'reply:deepseek-chat');

    // 2. OpenAI-Compatible API with namespaced model ID
    await settings.save({ provider: 'openai-compatible', model: 'org/custom-model', baseUrl, apiMode: 'chat', replaceKey: true });
    const ocAgent = new Agent({ id: 'oc', name: 'OC', instructions: 'ok', model: await settings.resolve() });
    const ocOut = await ocAgent.generate('ping');
    assert.equal(ocOut.text, 'reply:org/custom-model');

    assert.deepEqual(received, [
      { url: '/v1/chat/completions', auth: 'Bearer sk-test-token-1234567890', model: 'deepseek-chat' },
      { url: '/v1/chat/completions', auth: 'Bearer sk-test-token-1234567890', model: 'org/custom-model' },
    ]);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { AppSettings, DEFAULT_APP_SETTINGS, toRuntimePolicy } from '../runtime/app-settings.mjs';

test('AppSettings persists, clamps out-of-range values, maps to runtime policy, and resets cleanly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-app-settings-'));
  try {
    const store = new AppSettings(path.join(dir, 'app-settings.json'));
    const initial = await store.load();
    assert.deepEqual(initial, DEFAULT_APP_SETTINGS);
    assert.equal(DEFAULT_APP_SETTINGS.autopilotMode, false);
    assert.equal(DEFAULT_APP_SETTINGS.autoAcceptDelivery, false);

    const updated = await store.save({
      theme: 'dark',
      density: 'compact',
      maxConcurrency: 99,      // clamped to 6
      maxDelegationDepth: 5,   // clamped to 2
      maxRetriesPerTask: -3,   // clamped to 0
      maxRepairRounds: 4,
      approvalTtlMin: 45,
      cancelGraceSec: 12,
      defaultTaskMode: 'workspace-write',
      autoDispatchReady: true,
      autopilotMode: true,
      autoAcceptDelivery: true,
    });
    assert.equal(updated.theme, 'dark');
    assert.equal(updated.density, 'compact');
    assert.equal(updated.maxConcurrency, 6);
    assert.equal(updated.maxDelegationDepth, 2);
    assert.equal(updated.maxRetriesPerTask, 0);
    assert.equal(updated.maxRepairRounds, 4);
    assert.equal(updated.defaultTaskMode, 'workspace-write');
    assert.equal(updated.autoDispatchReady, true);
    assert.equal(updated.autopilotMode, true);
    assert.equal(updated.autoAcceptDelivery, true);

    const policy = toRuntimePolicy(updated);
    assert.equal(policy.maxConcurrency, 6);
    assert.equal(policy.approvalTtlMs, 45 * 60 * 1000);
    assert.equal(policy.autopilotMode, true);
    assert.equal(policy.autoAcceptDelivery, true);
    assert.equal(policy.protectDirtyWorktree, true);
    assert.equal(policy.allowAutoPush, false, 'allowAutoPush must remain hard-disabled');

    // Reload from disk verifies persistence.
    const reloaded = await new AppSettings(path.join(dir, 'app-settings.json')).load();
    assert.equal(reloaded.maxConcurrency, 6);
    assert.equal(reloaded.theme, 'dark');

    // Reset restores defaults.
    const reset = await store.reset();
    assert.deepEqual(reset, DEFAULT_APP_SETTINGS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ModelSettings.clearKey removes only target provider key and testConnection probes endpoint', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-model-testconn-'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'ok', choices: [{ message: { content: 'pong' } }] }));
  });
  try {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const settings = new ModelSettings(path.join(dir, 'supervisor.json'), {
      safeStorage: makeMockSafeStorage(),
      promptKey: async () => 'sk-test-probe-key-123456',
      env: {},
    });

    await settings.save({ provider: 'deepseek', model: 'deepseek-chat', baseUrl, replaceKey: true });
    const desc1 = await settings.describe();
    assert.equal(desc1.providerStatuses.deepseek.source, 'keychain');

    const probe = await settings.testConnection();
    assert.equal(probe.ok, true);
    assert.equal(probe.status, 200);
    assert.ok(probe.endpoint.endsWith('/v1/chat/completions'));

    const desc2 = await settings.clearKey('deepseek');
    assert.equal(desc2.providerStatuses.deepseek.source, 'none');
    assert.equal(desc2.hasKey, false);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ModelSettings.listModels fetches and sorts available models from /models endpoint', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-model-list-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'deepseek-reasoner' },
          { id: 'deepseek-chat' },
          { id: 'deepseek-chat' }, // duplicate should be deduped
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const settings = new ModelSettings(path.join(dir, 'supervisor.json'), {
      safeStorage: makeMockSafeStorage(),
      promptKey: async () => 'sk-list-key-1234567890',
      env: {},
    });

    // Can save key first with empty model, then listModels fetches available models.
    await settings.save({ provider: 'deepseek', model: '', baseUrl, replaceKey: true });
    const res = await settings.listModels({ provider: 'deepseek', baseUrl });
    assert.equal(res.ok, true);
    assert.deepEqual(res.models.map(m => m.id), ['deepseek-chat', 'deepseek-reasoner']);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
