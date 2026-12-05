import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { TaskStore } from '../runtime/task-store.mjs';
import { discoverSkills, loadSkillBody } from '../runtime/skills.mjs';
import { ProviderInstanceRegistry } from '../runtime/providers/registry.mjs';
import { applyAcpSessionConfig } from '../runtime/providers/acp-runtime.mjs';
import { ModelSettings } from '../runtime/model-settings.mjs';
import { DEFAULT_CAPABILITIES } from '../runtime/providers/drivers.mjs';

test('TaskStore.rollbackMessages & forkConversation support inclusive rollback, non-inclusive rollback, and independent branching', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-conv-fork-'));
  try {
    const store = new TaskStore(path.join(dir, 'tasks.sqlite'));
    const convId = randomUUID();
    store.upsertConversation({ id: convId, title: '架构讨论', projectRoot: dir });

    const m1 = store.addMessage({ conversationId: convId, role: 'user', content: '第一轮问题' });
    const m2 = store.addMessage({ conversationId: convId, role: 'assistant', content: '第一轮回答' });
    const m3 = store.addMessage({ conversationId: convId, role: 'user', content: '第二轮问题' });
    const m4 = store.addMessage({ conversationId: convId, role: 'assistant', content: '第二轮回答' });

    // 1. Fork from m2 (AI reply) creates independent thread containing [m1, m2] only
    const forked = store.forkConversation(convId, m2.id);
    assert.notEqual(forked.id, convId);
    assert.match(forked.title, /架构讨论（分叉）/);
    assert.equal(forked.messages.length, 2);
    assert.deepEqual(forked.messages.map(m => m.content), ['第一轮问题', '第一轮回答']);
    assert.equal(forked.messages[1].metadata.forkedFrom.conversationId, convId);
    assert.equal(forked.messages[1].metadata.forkedFrom.messageId, m2.id);
    // Original thread remains untouched
    assert.equal(store.listMessages(convId).length, 4);

    // 2. Non-inclusive rollback from m2 deletes [m3, m4], keeps [m1, m2]
    const rbNonInc = store.rollbackMessages(convId, m2.id, { inclusive: false });
    assert.equal(rbNonInc.removedCount, 2);
    assert.deepEqual(rbNonInc.messages.map(m => m.content), ['第一轮问题', '第一轮回答']);

    // 3. Inclusive rollback from m1 removes [m1, m2] and returns rolledBackMessage for composer refill
    const rbInc = store.rollbackMessages(convId, m1.id, { inclusive: true });
    assert.equal(rbInc.removedCount, 2);
    assert.equal(rbInc.rolledBackMessage.content, '第一轮问题');
    assert.equal(rbInc.messages.length, 0);

    // Forked conversation is still completely independent
    assert.equal(store.listMessages(forked.id).length, 2);
    assert.equal(forked.parentConversationId, convId);
    assert.equal(forked.forkFromMessageId, m2.id);
    assert.equal(forked.messages[1].metadata.originMessageId, m2.id);

    // 4. Lineage persists across reopen in history() and child detaches cleanly if parent is deleted
    const forkedChild = store.forkConversation(forked.id, forked.messages[1].id, '孙分支');
    assert.equal(forkedChild.parentConversationId, forked.id);
    assert.equal(forkedChild.messages[1].metadata.originMessageId, m2.id, 'multi-hop keeps original ancestor message id');
    store.db.close();

    const reopened = new TaskStore(path.join(dir, 'tasks.sqlite'));
    const hist = reopened.history();
    const recForked = hist.find(h => h.id === forked.id);
    const recGrand = hist.find(h => h.id === forkedChild.id);
    assert.equal(recForked.parentConversationId, convId);
    assert.equal(recForked.forkFromMessageId, m2.id);
    assert.equal(recGrand.parentConversationId, forked.id);

    // Simulate legacy DB row missing parent_conversation_id -> backfill on boot from metadata.forkedFrom
    reopened.db.prepare('UPDATE sa_conversations SET parent_conversation_id=NULL, fork_from_message_id=NULL WHERE id=?').run(forked.id);
    reopened.db.close();
    const migrated = new TaskStore(path.join(dir, 'tasks.sqlite'));
    const recBackfilled = migrated.history().find(h => h.id === forked.id);
    assert.equal(recBackfilled.parentConversationId, convId);
    assert.equal(recBackfilled.forkFromMessageId, m2.id);

    // Deleting parent conversation promotes surviving child to independent root cleanly
    migrated.deleteConversation(convId);
    const recDetached = migrated.history().find(h => h.id === forked.id);
    assert.equal(recDetached.parentConversationId, null);
    assert.equal(recDetached.forkFromMessageId, null);
    migrated.db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('discoverSkills & loadSkillBody read project SKILL.md frontmatter, redact secrets, and reject unknown IDs', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-skills-'));
  try {
    const skillDir = path.join(dir, '.agents', 'skills', 'code-audit');
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), [
      '---',
      'name: code-audit',
      'description: "深度安全与架构审计技能"',
      '---',
      '# 审计步骤',
      '1. 检查所有 IPC 边界与路径越界。',
      '2. 切勿输出真实密钥，例如 sk-1234567890abcdefghijklmnop。',
    ].join('\n'), 'utf8');

    const skills = await discoverSkills(dir);
    const found = skills.find(s => s.id === 'code-audit');
    assert.ok(found, 'Project skill should be discovered');
    assert.equal(found.source, 'project');
    assert.equal(found.description, '深度安全与架构审计技能');

    const body = await loadSkillBody('code-audit', dir);
    assert.ok(body);
    assert.match(body.instructions, /检查所有 IPC 边界/);
    assert.ok(!body.instructions.includes('sk-1234567890abcdefghijklmnop'), 'Secrets in skill body must be redacted');

    // Unknown or path-traversal ID returns null
    assert.equal(await loadSkillBody('../../etc/passwd', dir), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ProviderInstanceRegistry persists selectedConfigs & availableCommands, and applyAcpSessionConfig applies model + knobs', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-acp-knobs-'));
  try {
    const reg = new ProviderInstanceRegistry(path.join(dir, 'providers.json'));
    await reg.addBuiltInInstance('codex');
    const updated = await reg.setSelectedConfig('codex', 'reasoning_effort', 'high');
    assert.equal(updated.selectedConfig.reasoning_effort, 'high');
    await reg.setSelectedConfig('codex', 'fast-mode', 'on');
    await reg.recordProbeResult('codex', {
      capabilities: { ...DEFAULT_CAPABILITIES, sessions: true },
      models: [{ id: 'gpt-6.2-sol', name: '6.2 Sol' }],
      defaultModel: 'gpt-6.2-sol',
      availableCommands: [{ name: 'plan', description: '规划模式' }, { name: 'mcp', description: 'MCP 工具' }],
      configOptions: [
        { id: 'model', category: 'model', currentValue: 'gpt-6.2-sol', options: [{ value: 'gpt-6.2-sol', name: '6.2 Sol' }] },
        { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
      ],
    });

    // Reload from disk to confirm persistence
    const reg2 = new ProviderInstanceRegistry(path.join(dir, 'providers.json'));
    const entry = await reg2.getInstance('codex');
    assert.equal(entry.availableCommands.length, 2);
    assert.equal(entry.availableCommands[0].name, 'plan');
    assert.equal(entry.selectedConfig.reasoning_effort, 'high');
    assert.equal(entry.selectedConfig['fast-mode'], 'on');

    // Verify applyAcpSessionConfig invokes setSessionConfigOption for model & each knob
    const calls = [];
    const fakeConn = {
      async setSessionConfigOption(params) {
        calls.push(params);
        return { configOptions: [] };
      },
    };
    const applied = await applyAcpSessionConfig(fakeConn, 'sess-99', {
      modelId: 'gpt-6.2-sol',
      configValues: { reasoning_effort: 'high', 'fast-mode': 'on' },
    });
    assert.equal(applied.modelApplied, true);
    assert.deepEqual(applied.appliedConfigs, { reasoning_effort: 'high', 'fast-mode': 'on' });
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0], { sessionId: 'sess-99', configId: 'model', value: 'gpt-6.2-sol' });
    assert.deepEqual(calls[1], { sessionId: 'sess-99', configId: 'reasoning_effort', value: 'high' });
    assert.deepEqual(calls[2], { sessionId: 'sess-99', configId: 'fast-mode', value: 'on' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ModelSettings.listConfiguredModels returns linked ACP/vendor groups, hides unconfigured 3rd-party vendors, and remembers per-source model', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-linked-models-'));
  try {
    const fakeAgents = [
      {
        id: 'codex',
        name: 'Codex',
        vendor: 'OpenAI',
        command: process.execPath,
        args: [],
        nativeAcp: true,
        canExecute: true,
        availableModels: [
          { id: 'gpt-6.2-sol', name: '6.2 Sol' },
          { id: 'gpt-6.2-astra', name: '6.2 Astra' },
        ],
        defaultModel: 'gpt-6.2-sol',
        selectedModel: 'gpt-6.2-sol',
        configOptions: [
          { id: 'reasoning_effort', type: 'select', category: 'thought_level', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
        ],
        selectedConfig: { reasoning_effort: 'high' },
        availableCommands: [{ name: 'plan', description: 'Plan' }],
        capabilities: { ...DEFAULT_CAPABILITIES, sessions: true },
      },
      {
        id: 'opencode',
        name: 'OpenCode',
        vendor: 'OpenCode',
        command: process.execPath,
        args: [],
        nativeAcp: true,
        canExecute: true,
        availableModels: [{ id: 'opencode-default', name: 'OpenCode Default' }],
        defaultModel: 'opencode-default',
        selectedModel: 'opencode-default',
        configOptions: [],
        selectedConfig: {},
        availableCommands: [],
        capabilities: { ...DEFAULT_CAPABILITIES, sessions: true },
      },
    ];
    const settings = new ModelSettings(path.join(dir, 'supervisor.json'), {
      listAgents: async () => fakeAgents,
    });

    await settings.save({ provider: 'acp', model: 'codex/gpt-6.2-astra' });
    await settings.save({ provider: 'acp', model: 'opencode/opencode-default' });

    const catalog = await settings.listConfiguredModels();
    assert.deepEqual(catalog.groups.map(g => g.sourceKey), ['acp:codex', 'acp:opencode']);
    assert.equal(catalog.activeSourceKey, 'acp:opencode');
    // Unconfigured OpenAI / Anthropic / DeepSeek / OpenAI-Compatible must NOT appear
    assert.ok(!catalog.groups.some(g => g.provider === 'openai' || g.provider === 'anthropic' || g.provider === 'deepseek'));

    const codexGroup = catalog.groups.find(g => g.sourceKey === 'acp:codex');
    assert.equal(codexGroup.rememberedModel, 'codex/gpt-6.2-astra');
    assert.equal(codexGroup.configOptions.length, 1);
    assert.equal(codexGroup.selectedConfig.reasoning_effort, 'high');
    assert.equal(codexGroup.availableCommands[0].name, 'plan');

    // Switch back to codex and confirm resolve() carries acpConfig
    await settings.save({ provider: 'acp', model: 'codex/gpt-6.2-astra' });
    const resolved = await settings.resolve();
    assert.equal(resolved.acpAgentId, 'codex');
    assert.equal(resolved.acpModel, 'gpt-6.2-astra');
    assert.deepEqual(resolved.acpConfig, { reasoning_effort: 'high' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ModelSettings.listConfiguredModels probes cold ACP agents with generous timeout and returns discovered models', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-acp-probe-timeout-'));
  try {
    let seenProbeOpts = null;
    const settings = new ModelSettings(path.join(dir, 'supervisor.json'), {
      listAgents: async () => [
        {
          id: 'codex',
          name: 'Codex',
          vendor: 'OpenAI',
          command: process.execPath,
          args: [],
          nativeAcp: true,
          canExecute: true,
          availableModels: [],
          defaultModel: null,
          selectedModel: null,
          configOptions: [],
          selectedConfig: {},
          availableCommands: [],
          capabilities: { ...DEFAULT_CAPABILITIES, sessions: true },
        },
      ],
      probeAgent: async (id, opts) => {
        seenProbeOpts = { id, opts };
        return {
          models: [
            { id: 'gpt-6.2-sol', name: '6.2 Sol' },
            { id: 'gpt-6.2-astra', name: '6.2 Astra' },
          ],
          defaultModel: 'gpt-6.2-sol',
          configOptions: [],
          availableCommands: [],
        };
      },
    });

    const catalog = await settings.listConfiguredModels();
    assert.equal(seenProbeOpts?.id, 'codex');
    assert.ok(seenProbeOpts?.opts?.timeoutMs >= 30000, 'Expected ACP catalog probe timeout >= 30000ms');
    assert.equal(seenProbeOpts?.opts?.timeoutMs, 45000);
    assert.deepEqual(
      catalog.groups[0].models.map(m => m.id),
      ['codex/gpt-6.2-sol', 'codex/gpt-6.2-astra'],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
