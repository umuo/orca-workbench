import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const exec = promisify(execFile);

export const MODEL_PROVIDERS = Object.freeze({
  acp: {
    label: '本地 ACP Agent（免 Key）',
    env: '',
    url: '',
    defaultApi: 'acp',
    requireBaseUrl: false,
    isAcp: true,
  },
  openai: {
    label: 'OpenAI',
    env: 'OPENAI_API_KEY',
    url: 'https://api.openai.com/v1',
    defaultApi: 'responses',
    requireBaseUrl: false,
  },
  anthropic: {
    label: 'Anthropic',
    env: 'ANTHROPIC_API_KEY',
    url: 'https://api.anthropic.com/v1',
    defaultApi: 'chat',
    requireBaseUrl: false,
  },
  deepseek: {
    label: 'DeepSeek',
    env: 'DEEPSEEK_API_KEY',
    url: 'https://api.deepseek.com/v1',
    defaultApi: 'chat',
    requireBaseUrl: false,
  },
  'openai-compatible': {
    label: 'OpenAI Compatible API',
    env: 'OPENAI_COMPATIBLE_API_KEY',
    url: '',
    defaultApi: 'chat',
    requireBaseUrl: true,
  },
});

const MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;

/**
 * Parse an ACP model specifier:
 * - "codex" -> { agentId: "codex", acpModel: null }
 * - "codex/gpt-6.2-astra" -> { agentId: "codex", acpModel: "gpt-6.2-astra" }
 */
export function parseAcpModelSpec(spec) {
  const raw = typeof spec === 'string' ? spec.trim() : '';
  if (!raw) return { agentId: '', acpModel: null };
  const slash = raw.indexOf('/');
  if (slash <= 0) return { agentId: raw, acpModel: null };
  return {
    agentId: raw.slice(0, slash),
    acpModel: raw.slice(slash + 1).trim() || null,
  };
}

export function isLoopbackUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function normalizeBaseUrl(rawUrl, required = false) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) {
    if (required) throw new Error('INVALID_BASE_URL');
    return '';
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('INVALID_BASE_URL');
  }
  if (parsed.protocol === 'https:') {
    return trimmed.replace(/\/+$/, '');
  }
  if (parsed.protocol === 'http:' && isLoopbackUrl(trimmed)) {
    return trimmed.replace(/\/+$/, '');
  }
  throw new Error('INSECURE_BASE_URL');
}

function validate(provider, model, baseUrl, apiMode, { allowEmptyModel = false } = {}) {
  if (!Object.hasOwn(MODEL_PROVIDERS, provider)) throw new Error('INVALID_MODEL');
  if (typeof model !== 'string' || (!allowEmptyModel && !MODEL_ID_RE.test(model)) || (model && !MODEL_ID_RE.test(model))) {
    throw new Error('INVALID_MODEL');
  }
  if (apiMode !== undefined && apiMode !== '' && apiMode !== 'chat' && apiMode !== 'responses' && apiMode !== 'acp') {
    throw new Error('INVALID_API_MODE');
  }
  const spec = MODEL_PROVIDERS[provider];
  if (spec.isAcp) return '';
  return normalizeBaseUrl(baseUrl, spec.requireBaseUrl);
}

async function getElectronSafeStorage() {
  const electron = await import('electron');
  return electron.safeStorage;
}

async function promptMacKeychainDialog(providerLabel) {
  const safeLabel = String(providerLabel || '主 Agent').replace(/["\\]/g, '');
  const script = `text returned of (display dialog "输入 ${safeLabel} 的 API Key" with title "Orca" default answer "" with hidden answer buttons {"取消", "保存"} default button "保存" cancel button "取消")`;
  try {
    return (await exec('/usr/bin/osascript', ['-e', script], { timeout: 180000, maxBuffer: 8192 })).stdout.trim();
  } catch {
    throw new Error('KEY_ENTRY_CANCELLED');
  }
}

export class ModelSettings {
  constructor(file, deps = {}) {
    this.file = file;
    this._safeStorage = deps.safeStorage ?? null;
    this._promptKey = deps.promptKey ?? promptMacKeychainDialog;
    this._env = deps.env ?? process.env;
    this._listAgents = deps.listAgents ?? null;
    this._probeAgent = deps.probeAgent ?? null;
    this._catalogCache = new Map();
    this._inflightAcpProbes = new Map();
    this._decryptedCache = new Map();
  }

  async #decryptKey(encryptedB64) {
    if (!encryptedB64 || typeof encryptedB64 !== 'string') return '';
    if (this._decryptedCache.has(encryptedB64)) {
      return this._decryptedCache.get(encryptedB64);
    }
    const storage = await this.#storage();
    const plaintext = storage.decryptString(Buffer.from(encryptedB64, 'base64'));
    if (this._decryptedCache.size >= 32) {
      const oldest = this._decryptedCache.keys().next().value;
      if (oldest !== undefined) this._decryptedCache.delete(oldest);
    }
    this._decryptedCache.set(encryptedB64, plaintext);
    return plaintext;
  }

  async #getAgents() {
    if (typeof this._listAgents === 'function') return this._listAgents();
    const mod = await import('../agents.mjs');
    return mod.listAgents();
  }

  async #probeAcp(id, opts = {}) {
    if (typeof this._probeAgent === 'function') return this._probeAgent(id, opts);
    const mod = await import('../probe.mjs');
    return mod.probe(id, opts);
  }

  async #storage() {
    if (this._safeStorage) return this._safeStorage;
    this._safeStorage = await getElectronSafeStorage();
    return this._safeStorage;
  }

  async read() {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8'));
      const provider = Object.hasOwn(MODEL_PROVIDERS, raw.provider) ? raw.provider : 'openai';
      const encryptedKeys = { ...(raw.encryptedKeys ?? {}) };
      if (raw.encrypted && !encryptedKeys[provider]) {
        encryptedKeys[provider] = raw.encrypted;
      }
      return {
        provider,
        model: raw.model || '',
        baseUrl: raw.baseUrl || '',
        apiMode: raw.apiMode || MODEL_PROVIDERS[provider].defaultApi,
        encryptedKeys,
        lastModelsBySource: raw.lastModelsBySource && typeof raw.lastModelsBySource === 'object'
          ? { ...raw.lastModelsBySource }
          : {},
      };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const envSpec = this._env.SUPER_AGENT_MODEL ?? '';
      const slash = envSpec.indexOf('/');
      const envProvider = slash > 0 ? envSpec.slice(0, slash) : '';
      const envModel = slash > 0 ? envSpec.slice(slash + 1) : '';
      const provider = Object.hasOwn(MODEL_PROVIDERS, envProvider) ? envProvider : 'openai';
      const baseUrl = provider === 'openai-compatible' ? (this._env.OPENAI_COMPATIBLE_BASE_URL ?? '') : '';
      return {
        provider,
        model: envModel || '',
        baseUrl,
        apiMode: MODEL_PROVIDERS[provider].defaultApi,
        encryptedKeys: {},
        lastModelsBySource: {},
      };
    }
  }

  async describe(options = {}) {
    const { provider, model, baseUrl, apiMode, encryptedKeys } = await this.read();
    const spec = MODEL_PROVIDERS[provider] ?? MODEL_PROVIDERS.openai;
    const effectiveUrl = spec.isAcp
      ? ''
      : (baseUrl || (provider === 'openai-compatible' ? (this._env.OPENAI_COMPATIBLE_BASE_URL ?? '') : spec.url));

    let acpAgents = Array.isArray(options?.agents) ? options.agents : [];
    if (!Array.isArray(options?.agents)) {
      try { acpAgents = await this.#getAgents(); } catch {}
    }
    const executableAcp = acpAgents.filter(a => a.canExecute);
    const { agentId: parsedAcpAgentId, acpModel: parsedAcpModel } = spec.isAcp
      ? parseAcpModelSpec(model)
      : { agentId: '', acpModel: null };
    const selectedAcp = spec.isAcp ? acpAgents.find(a => a.id === parsedAcpAgentId) || null : null;

    const hasKey = spec.isAcp
      ? Boolean(selectedAcp?.canExecute)
      : (Boolean(encryptedKeys?.[provider]) || Boolean(spec.env && this._env[spec.env]));

    const providerStatuses = {};
    for (const [id, info] of Object.entries(MODEL_PROVIDERS)) {
      if (info.isAcp) {
        providerStatuses[id] = {
          label: info.label,
          hasKey: executableAcp.length > 0,
          source: executableAcp.length > 0 ? 'acp' : 'none',
          availableCount: executableAcp.length,
          defaultUrl: '',
          envVar: '',
        };
        continue;
      }
      const hasStored = Boolean(encryptedKeys?.[id]);
      const hasEnv = Boolean(info.env && this._env[info.env]);
      providerStatuses[id] = {
        label: info.label,
        hasKey: hasStored || hasEnv,
        source: hasStored ? 'keychain' : hasEnv ? 'env' : 'none',
        defaultUrl: info.url,
        envVar: info.env,
      };
    }
    return {
      provider,
      model,
      baseUrl: baseUrl || '',
      effectiveUrl,
      apiMode: apiMode || spec.defaultApi,
      hasKey,
      isLoopback: isLoopbackUrl(effectiveUrl),
      isAcp: Boolean(spec.isAcp),
      acpAgent: selectedAcp
        ? {
            id: selectedAcp.id,
            name: selectedAcp.name,
            vendor: selectedAcp.vendor,
            model: parsedAcpModel || selectedAcp.selectedModel || selectedAcp.defaultModel || null,
            canExecute: Boolean(selectedAcp.canExecute),
            nativeAcp: Boolean(selectedAcp.nativeAcp),
          }
        : null,
      providerStatuses,
    };
  }

  async clearKey(provider) {
    if (!Object.hasOwn(MODEL_PROVIDERS, provider)) throw new Error('INVALID_MODEL');
    const previous = await this.read();
    const encryptedKeys = { ...(previous.encryptedKeys ?? {}) };
    delete encryptedKeys[provider];
    const temp = this.file + '.' + randomUUID();
    await writeFile(
      temp,
      JSON.stringify({
        provider: previous.provider,
        model: previous.model,
        baseUrl: previous.baseUrl,
        apiMode: previous.apiMode,
        encryptedKeys,
      }),
      { mode: 0o600 },
    );
    await rename(temp, this.file);
    this._catalogCache.delete(provider);
    this._decryptedCache.clear();
    return this.describe();
  }

  async #resolveAcpAgentModels(agent, { refresh = false } = {}) {
    if (!agent?.canExecute) {
      return { models: [], defaultModel: null, configOptions: [], availableCommands: [] };
    }
    if (!refresh && Array.isArray(agent.availableModels) && agent.availableModels.length > 0) {
      return {
        models: agent.availableModels,
        defaultModel: agent.selectedModel || agent.defaultModel || agent.availableModels[0].id,
        configOptions: Array.isArray(agent.configOptions) ? agent.configOptions : [],
        availableCommands: Array.isArray(agent.availableCommands) ? agent.availableCommands : [],
      };
    }
    const cacheKey = `acp:${agent.id}`;
    const cached = this._catalogCache.get(cacheKey);
    if (!refresh && cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
      return {
        models: cached.models,
        defaultModel: cached.defaultModel,
        configOptions: cached.configOptions || [],
        availableCommands: cached.availableCommands || [],
      };
    }
    if (!refresh && this._inflightAcpProbes.has(agent.id)) {
      return this._inflightAcpProbes.get(agent.id);
    }
    const job = (async () => {
      try {
        const probed = await this.#probeAcp(agent.id, { timeoutMs: 45000 });
        const models = Array.isArray(probed?.models) ? probed.models : [];
        const defaultModel = probed?.defaultModel || models[0]?.id || null;
        const configOptions = Array.isArray(probed?.configOptions) ? probed.configOptions : [];
        const availableCommands = Array.isArray(probed?.availableCommands) ? probed.availableCommands : [];
        this._catalogCache.set(cacheKey, {
          models,
          defaultModel,
          configOptions,
          availableCommands,
          fetchedAt: Date.now(),
        });
        return { models, defaultModel, configOptions, availableCommands };
      } catch {
        return {
          models: agent.availableModels || [],
          defaultModel: agent.defaultModel || null,
          configOptions: agent.configOptions || [],
          availableCommands: agent.availableCommands || [],
        };
      } finally {
        this._inflightAcpProbes.delete(agent.id);
      }
    })();
    this._inflightAcpProbes.set(agent.id, job);
    return job;
  }

  /**
   * Returns ONLY configured / available sources (ACP Agents + configured API vendors) and their linked models/options.
   * Unconfigured third-party providers (without API key or loopback URL) are omitted completely.
   */
  async listConfiguredModels({ refresh = false } = {}) {
    const saved = await this.read();
    const groups = [];
    const now = Date.now();
    const CACHE_TTL_MS = 5 * 60 * 1000;

    // 1. Local ACP Agents (only executable ones — probed in parallel, each as its own linked source!)
    try {
      const agents = await this.#getAgents();
      const executable = agents.filter(a => a.canExecute);
      const resolvedMeta = await Promise.all(
        executable.map(a => this.#resolveAcpAgentModels(a, { refresh })),
      );
      for (let i = 0; i < executable.length; i++) {
        const a = executable[i];
        const meta = resolvedMeta[i];
        const sourceKey = `acp:${a.id}`;
        const extraConfigOptions = (meta.configOptions || []).filter(
          c => c && c.id !== 'model' && c.category !== 'model' && (!c.type || c.type === 'select') && Array.isArray(c.options) && c.options.length > 0,
        );
        const models = meta.models.length > 0
          ? meta.models.map(m => ({
              id: `${a.id}/${m.id}`,
              shortId: m.id,
              label: m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id,
            }))
          : [{ id: a.id, shortId: a.id, label: `${a.name}（默认模型）` }];

        const remembered = saved.lastModelsBySource?.[sourceKey] ||
          (a.selectedModel ? `${a.id}/${a.selectedModel}` : models[0]?.id || a.id);

        groups.push({
          sourceKey,
          provider: 'acp',
          agentId: a.id,
          label: `ACP · ${a.name}`,
          vendor: a.vendor,
          models,
          rememberedModel: models.some(m => m.id === remembered) ? remembered : models[0]?.id,
          configOptions: extraConfigOptions,
          selectedConfig: a.selectedConfig || {},
          availableCommands: meta.availableCommands || [],
        });
      }
    } catch {}

    // 2. Configured API providers only (skip unconfigured 3rd-party vendors!)
    const apiProviders = Object.entries(MODEL_PROVIDERS).filter(([, spec]) => !spec.isAcp);
    const configuredApiGroups = await Promise.all(
      apiProviders.map(async ([id, spec]) => {
        const hasStored = Boolean(saved.encryptedKeys?.[id]);
        const hasEnv = Boolean(spec.env && this._env[spec.env]);
        const effectiveUrl = (saved.provider === id ? saved.baseUrl : '') ||
          (id === 'openai-compatible' ? (this._env.OPENAI_COMPATIBLE_BASE_URL ?? '') : spec.url);
        const isLocal = id === 'openai-compatible' && isLoopbackUrl(effectiveUrl);

        if (!hasStored && !hasEnv && !isLocal) {
          return null;
        }

        const cached = this._catalogCache.get(id);
        let models = [];
        if (!refresh && cached && now - cached.fetchedAt < CACHE_TTL_MS) {
          models = cached.models;
        } else {
          const res = await this.listModels({ provider: id, baseUrl: effectiveUrl });
          if (res.ok && res.models.length > 0) {
            models = res.models;
            this._catalogCache.set(id, { models, fetchedAt: now });
          } else if (cached?.models?.length) {
            models = cached.models;
          }
        }

        const list = [...models];
        if (saved.provider === id && saved.model && !list.some(m => m.id === saved.model)) {
          list.unshift({ id: saved.model, label: saved.model });
        }
        if (!list.length) return null;

        const remembered = saved.lastModelsBySource?.[id] || (saved.provider === id ? saved.model : list[0].id);
        return {
          sourceKey: id,
          provider: id,
          label: spec.label,
          models: list,
          rememberedModel: list.some(m => m.id === remembered) ? remembered : list[0].id,
          configOptions: [],
          selectedConfig: {},
          availableCommands: [],
        };
      }),
    );

    for (const g of configuredApiGroups) {
      if (g) groups.push(g);
    }

    const activeSourceKey = saved.provider === 'acp'
      ? `acp:${parseAcpModelSpec(saved.model).agentId}`
      : saved.provider;

    return {
      activeSourceKey,
      activeProvider: saved.provider,
      activeModel: saved.model,
      groups,
    };
  }

  async listModels(options = {}) {
    const saved = await this.read();
    const provider = options.provider && Object.hasOwn(MODEL_PROVIDERS, options.provider)
      ? options.provider
      : saved.provider;
    const spec = MODEL_PROVIDERS[provider];

    if (spec.isAcp) {
      try {
        const list = await this.#getAgents();
        const sorted = [...list].sort(
          (a, b) => Number(Boolean(b.canExecute)) - Number(Boolean(a.canExecute)) || a.name.localeCompare(b.name),
        );
        const resolvedByIndex = await Promise.all(
          sorted.map(a =>
            a.canExecute ? this.#resolveAcpAgentModels(a, { refresh: options.refresh === true }) : Promise.resolve(null),
          ),
        );
        const models = [];
        for (let i = 0; i < sorted.length; i++) {
          const a = sorted[i];
          if (a.canExecute) {
            const { models: acpModels } = resolvedByIndex[i] || { models: [] };
            if (acpModels.length > 0) {
              for (const m of acpModels) {
                models.push({
                  id: `${a.id}/${m.id}`,
                  label: `${a.name} · ${m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}`,
                  canExecute: true,
                });
              }
            } else {
              models.push({
                id: a.id,
                label: `${a.name} (${a.vendor} · 默认模型)`,
                canExecute: true,
              });
            }
          } else {
            models.push({
              id: a.id,
              label: `${a.name} (${a.vendor} · ${a.nativeAcp ? '未启用' : '未检测到'})`,
              canExecute: false,
            });
          }
        }
        return { ok: true, status: 200, provider: 'acp', url: 'acp://local', models };
      } catch (err) {
        return { ok: false, status: 0, models: [], error: String(err?.message || '检测本地 ACP Agent 失败') };
      }
    }
    const rawUrl = options.baseUrl !== undefined && String(options.baseUrl).trim()
      ? String(options.baseUrl).trim()
      : (saved.provider === provider ? saved.baseUrl : '') ||
        (provider === 'openai-compatible' ? (this._env.OPENAI_COMPATIBLE_BASE_URL ?? '') : spec.url);

    let url;
    try {
      url = normalizeBaseUrl(rawUrl, true);
    } catch (err) {
      return { ok: false, status: 0, models: [], error: err.message };
    }

    const encrypted = saved.encryptedKeys?.[provider];
    let apiKey;
    if (encrypted) {
      apiKey = await this.#decryptKey(encrypted);
    } else {
      apiKey = this._env[spec.env];
    }
    if (!apiKey) {
      if (provider === 'openai-compatible' && isLoopbackUrl(url)) {
        apiKey = 'local';
      } else {
        return { ok: false, status: 0, models: [], error: 'SUPERVISOR_KEY_REQUIRED' };
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const endpoint = `${url}/models`;
    try {
      const headers = { accept: 'application/json' };
      if (provider === 'anthropic') {
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        headers.authorization = `Bearer ${apiKey}`;
      }
      const res = await fetch(endpoint, { method: 'GET', headers, signal: controller.signal });
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 200);
        return { ok: false, status: res.status, models: [], error: text || `HTTP ${res.status}` };
      }
      const json = await res.json();
      const rawList = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json?.models)
        ? json.models
        : [];
      const seen = new Set();
      const models = [];
      for (const item of rawList) {
        const id = typeof item === 'string' ? item : (item?.id || item?.name || '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({
          id,
          label: item?.display_name ? `${item.display_name} (${id})` : id,
        });
      }
      models.sort((a, b) => a.id.localeCompare(b.id));
      return { ok: true, status: res.status, provider, url, models };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        models: [],
        error: err?.name === 'AbortError' ? '获取模型列表超时（15s）' : String(err?.message || '获取模型列表失败'),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async testConnection() {
    const resolved = await this.resolve();
    const started = Date.now();
    if (resolved.transport === 'acp') {
      try {
        const targetAgentId = resolved.acpAgentId || resolved.modelId;
        const probeRes = await this.#probeAcp(targetAgentId);
        return {
          ok: true,
          status: 200,
          latencyMs: Date.now() - started,
          endpoint: `acp://${targetAgentId}${resolved.acpModel ? '/' + resolved.acpModel : ''}`,
          protocolVersion: probeRes?.protocolVersion ?? 1,
          agentInfo: probeRes?.agentInfo ?? null,
        };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          latencyMs: Date.now() - started,
          endpoint: `acp://${resolved.acpAgentId || resolved.modelId}`,
          error: String(err?.message || 'ACP 握手失败'),
        };
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const headers = { 'content-type': 'application/json' };
      let endpoint;
      let body;
      if (resolved.providerId === 'anthropic') {
        endpoint = `${resolved.url}/messages`;
        headers['x-api-key'] = resolved.apiKey;
        headers['anthropic-version'] = '2023-06-01';
        body = JSON.stringify({
          model: resolved.modelId,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'ping' }],
        });
      } else if (resolved.api === 'responses') {
        endpoint = `${resolved.url}/responses`;
        headers.authorization = `Bearer ${resolved.apiKey}`;
        body = JSON.stringify({
          model: resolved.modelId,
          input: 'ping',
          max_output_tokens: 16,
        });
      } else {
        endpoint = `${resolved.url}/chat/completions`;
        headers.authorization = `Bearer ${resolved.apiKey}`;
        body = JSON.stringify({
          model: resolved.modelId,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'ping' }],
        });
      }
      const res = await fetch(endpoint, { method: 'POST', headers, body, signal: controller.signal });
      const latencyMs = Date.now() - started;
      if (res.ok) {
        return { ok: true, status: res.status, latencyMs, endpoint };
      }
      const text = (await res.text().catch(() => '')).slice(0, 240);
      return { ok: false, status: res.status, latencyMs, endpoint, error: text || `HTTP ${res.status}` };
    } catch (err) {
      return {
        ok: false,
        status: 0,
        latencyMs: Date.now() - started,
        error: err?.name === 'AbortError' ? '连接超时（15s）' : String(err?.message || '连接失败'),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async save(providerOrOptions, modelArg, replaceKeyArg, extraArg = {}) {
    const input = typeof providerOrOptions === 'object' && providerOrOptions !== null
      ? providerOrOptions
      : {
          provider: providerOrOptions,
          model: modelArg,
          replaceKey: replaceKeyArg === true,
          baseUrl: extraArg?.baseUrl,
          apiMode: extraArg?.apiMode,
        };

    const provider = input.provider;
    const model = typeof input.model === 'string' ? input.model.trim() : '';
    const spec = MODEL_PROVIDERS[provider];
    const apiMode = input.apiMode || spec?.defaultApi || 'chat';
    const baseUrl = validate(provider, model, input.baseUrl, apiMode, { allowEmptyModel: input.replaceKey === true });

    const previous = await this.read();
    const encryptedKeys = { ...(previous.encryptedKeys ?? {}) };
    const lastModelsBySource = { ...(previous.lastModelsBySource ?? {}) };
    if (model) {
      const sourceKey = provider === 'acp' ? `acp:${parseAcpModelSpec(model).agentId}` : provider;
      if (sourceKey && sourceKey !== 'acp:') lastModelsBySource[sourceKey] = model;
    }

    if (input.replaceKey === true && !spec.isAcp) {
      const storage = await this.#storage();
      if (!storage.isEncryptionAvailable()) throw new Error('KEYCHAIN_UNAVAILABLE');
      const answer = await this._promptKey(spec.label);
      if (!answer) throw new Error('EMPTY_KEY');
      encryptedKeys[provider] = storage.encryptString(answer).toString('base64');
      this._decryptedCache.clear();
    }

    const temp = this.file + '.' + randomUUID();
    await writeFile(
      temp,
      JSON.stringify({ provider, model, baseUrl, apiMode, encryptedKeys, lastModelsBySource }),
      { mode: 0o600 },
    );
    await rename(temp, this.file);
    this._catalogCache.delete(provider);
    this._decryptedCache.clear();
    return this.describe();
  }

  async resolve(options = {}) {
    const { provider, model, baseUrl, apiMode, encryptedKeys } = await this.read();
    if (!model) throw new Error('SUPERVISOR_MODEL_REQUIRED');
    const spec = MODEL_PROVIDERS[provider];

    if (spec?.isAcp) {
      const { agentId, acpModel } = parseAcpModelSpec(model);
      const allAgents = Array.isArray(options?.agents) ? options.agents : await this.#getAgents();
      const profile = allAgents.find(a => a.id === agentId);
      if (!profile || !profile.canExecute) {
        const err = new Error(`所选主 ACP Agent「${profile?.name || agentId}」当前不可执行，请在「⚙ 设置 → 本地 Agent」检查 CLI 安装或启用状态。`);
        err.code = 'ACP_SUPERVISOR_UNAVAILABLE';
        throw err;
      }
      const effectiveAcpModel = acpModel || profile.selectedModel || null;
      return {
        transport: 'acp',
        providerId: 'acp',
        modelId: effectiveAcpModel || profile.id,
        acpAgentId: profile.id,
        acpModel: effectiveAcpModel,
        acpConfig: profile.selectedConfig || {},
        agentProfile: profile,
      };
    }

    const effectiveBaseUrl = baseUrl || (provider === 'openai-compatible' ? (this._env.OPENAI_COMPATIBLE_BASE_URL ?? '') : spec?.url);
    const normalizedUrl = validate(provider, model, effectiveBaseUrl, apiMode);

    const encrypted = encryptedKeys?.[provider];
    let apiKey;
    if (encrypted) {
      apiKey = await this.#decryptKey(encrypted);
    } else {
      apiKey = this._env[spec.env];
    }

    if (!apiKey) {
      if (provider === 'openai-compatible' && isLoopbackUrl(normalizedUrl)) {
        apiKey = 'local';
      } else {
        throw new Error('SUPERVISOR_KEY_REQUIRED');
      }
    }

    const resolvedApi = provider === 'deepseek' || provider === 'anthropic'
      ? 'chat'
      : (apiMode || spec.defaultApi);

    return {
      providerId: provider,
      modelId: model,
      url: normalizedUrl || spec.url,
      apiKey,
      api: resolvedApi,
    };
  }
}
