import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  BUILT_IN_DRIVERS,
  CUSTOM_ACP_DRIVER,
  customAcpConfigSchema,
  getDriverByKind,
} from './drivers.mjs';
import { extractAcpModels } from './acp-runtime.mjs';

/**
 * T3 Code–inspired ProviderInstanceRegistry:
 * Decouples static driver definitions and user-configured custom ACP instances
 * from live adapter execution, and persists real negotiated ACP capabilities.
 */
export class ProviderInstanceRegistry {
  constructor(storageFile = null) {
    this.storageFile = storageFile;
    this.memoryCustom = new Map();
    this.builtInOverrides = new Map();
    this.selectedModels = new Map();
    this.selectedConfigs = new Map();
    this.probedCache = new Map();
    this.loaded = false;
  }

  setStorageFile(file) {
    this.storageFile = file;
    this.loaded = false;
  }

  async #ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.storageFile) return;
    try {
      const raw = JSON.parse(await readFile(this.storageFile, 'utf8'));
      if (Array.isArray(raw.customInstances)) {
        for (const item of raw.customInstances) {
          if (item?.id) this.memoryCustom.set(item.id, item);
        }
      }
      if (raw.builtInOverrides && typeof raw.builtInOverrides === 'object') {
        for (const [id, ov] of Object.entries(raw.builtInOverrides)) {
          if (ov && typeof ov === 'object') this.builtInOverrides.set(id, ov);
        }
      }
      if (raw.selectedModels && typeof raw.selectedModels === 'object') {
        for (const [id, modelId] of Object.entries(raw.selectedModels)) {
          if (typeof modelId === 'string' && modelId.trim()) {
            this.selectedModels.set(id, modelId.trim());
          }
        }
      }
      if (raw.selectedConfigs && typeof raw.selectedConfigs === 'object') {
        for (const [id, cfg] of Object.entries(raw.selectedConfigs)) {
          if (cfg && typeof cfg === 'object') {
            this.selectedConfigs.set(id, { ...cfg });
          }
        }
      }
      if (raw.probed && typeof raw.probed === 'object') {
        for (const [id, info] of Object.entries(raw.probed)) {
          this.probedCache.set(id, info);
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  async #persist() {
    if (!this.storageFile) return;
    await mkdir(path.dirname(this.storageFile), { recursive: true });
    const payload = {
      customInstances: [...this.memoryCustom.values()],
      builtInOverrides: Object.fromEntries(this.builtInOverrides.entries()),
      selectedModels: Object.fromEntries(this.selectedModels.entries()),
      selectedConfigs: Object.fromEntries(this.selectedConfigs.entries()),
      probed: Object.fromEntries(this.probedCache.entries()),
    };
    const temp = `${this.storageFile}.${randomUUID()}`;
    await writeFile(temp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    await rename(temp, this.storageFile);
  }

  #resolveModelMetadata(id, probed) {
    const extracted = probed?.models?.length
      ? { models: probed.models, defaultModel: probed.defaultModel ?? probed.models[0]?.id ?? null }
      : extractAcpModels(probed?.configOptions ?? []);
    const selected = this.selectedModels.get(id) || extracted.defaultModel || null;
    const selectedConfig = { ...(this.selectedConfigs.get(id) || {}) };
    return {
      availableModels: extracted.models,
      defaultModel: extracted.defaultModel,
      selectedModel: selected,
      selectedConfig,
      availableCommands: Array.isArray(probed?.availableCommands) ? probed.availableCommands : [],
    };
  }

  async listInstances() {
    await this.#ensureLoaded();
    const builtIns = await Promise.all(
      BUILT_IN_DRIVERS.map(async driver => {
        const detected = await driver.detect();
        const probed = this.probedCache.get(driver.id);
        const override = this.builtInOverrides.get(driver.id);
        const hasCommand = Boolean(detected.command);
        const enabled = typeof override?.enabled === 'boolean'
          ? override.enabled && hasCommand
          : detected.enabled;
        const canExecute = typeof override?.enabled === 'boolean'
          ? override.enabled && hasCommand && detected.nativeAcp
          : detected.canExecute;
        return {
          id: driver.id,
          name: driver.name,
          vendor: driver.vendor,
          driverKind: driver.driverKind,
          kind: 'external',
          provider: driver.vendor.toLowerCase(),
          harness: 'external',
          protocol: 'acp',
          isCustom: false,
          defaultMode: 'read-only',
          ...detected,
          enabled,
          canExecute,
          capabilities: probed?.capabilities
            ? { ...detected.capabilities, ...probed.capabilities }
            : detected.capabilities,
          probedAt: probed?.probedAt ?? null,
          protocolVersion: probed?.protocolVersion ?? null,
          agentInfo: probed?.agentInfo ?? null,
          configOptions: probed?.configOptions ?? [],
          modes: probed?.modes ?? [],
          ...this.#resolveModelMetadata(driver.id, probed),
        };
      }),
    );

    const merged = new Map(builtIns.map(p => [p.id, p]));

    for (const rawCfg of this.memoryCustom.values()) {
      try {
        const resolved = await CUSTOM_ACP_DRIVER.resolveInstance(rawCfg);
        const probed = this.probedCache.get(resolved.id);
        merged.set(resolved.id, {
          ...resolved,
          capabilities: probed?.capabilities
            ? { ...resolved.capabilities, ...probed.capabilities }
            : resolved.capabilities,
          probedAt: probed?.probedAt ?? null,
          protocolVersion: probed?.protocolVersion ?? null,
          agentInfo: probed?.agentInfo ?? null,
          configOptions: probed?.configOptions ?? [],
          modes: probed?.modes ?? [],
          ...this.#resolveModelMetadata(resolved.id, probed),
        });
      } catch {
        // Ignore malformed legacy entry
      }
    }

    return [...merged.values()];
  }

  async getInstance(id) {
    const all = await this.listInstances();
    return all.find(item => item.id === id) ?? null;
  }

  async saveCustomInstance(rawConfig) {
    await this.#ensureLoaded();
    const parsed = customAcpConfigSchema.parse(rawConfig);
    if (BUILT_IN_DRIVERS.some(d => d.id === parsed.id)) {
      const err = new Error(`ID "${parsed.id}" 为内置 Driver 保留，请使用其他自定义 ID。`);
      err.code = 'RESERVED_DRIVER_ID';
      throw err;
    }
    this.memoryCustom.set(parsed.id, parsed);
    await this.#persist();
    return this.getInstance(parsed.id);
  }

  async deleteCustomInstance(id) {
    await this.#ensureLoaded();
    if (BUILT_IN_DRIVERS.some(d => d.id === id)) {
      throw new Error('Cannot delete built-in driver');
    }
    const existed = this.memoryCustom.delete(id);
    this.probedCache.delete(id);
    await this.#persist();
    return { deleted: existed, id };
  }

  async setBuiltInEnabled(id, enabled) {
    await this.#ensureLoaded();
    const driver = BUILT_IN_DRIVERS.find(d => d.id === id);
    if (!driver) {
      const custom = this.memoryCustom.get(id);
      if (!custom) throw new Error(`Provider not found: ${id}`);
      custom.enabled = Boolean(enabled);
      this.memoryCustom.set(id, custom);
      await this.#persist();
      return this.getInstance(id);
    }
    const detected = await driver.detect();
    if (enabled && !detected.command) {
      throw new Error(`未检测到 ${driver.name} 可执行文件，无法启用。`);
    }
    this.builtInOverrides.set(id, { enabled: Boolean(enabled) });
    await this.#persist();
    return this.getInstance(id);
  }

  async setSelectedModel(id, modelId) {
    await this.#ensureLoaded();
    const clean = typeof modelId === 'string' ? modelId.trim().slice(0, 160) : '';
    if (!clean) {
      this.selectedModels.delete(id);
    } else {
      this.selectedModels.set(id, clean);
    }
    await this.#persist();
    return this.getInstance(id);
  }

  async setSelectedConfig(id, configId, value) {
    await this.#ensureLoaded();
    if (typeof configId !== 'string' || !configId.trim()) throw new Error('INVALID_CONFIG_ID');
    const key = configId.trim().slice(0, 64);
    const current = { ...(this.selectedConfigs.get(id) || {}) };
    const cleanVal = typeof value === 'string' ? value.trim().slice(0, 120) : '';
    if (!cleanVal) delete current[key];
    else current[key] = cleanVal;
    this.selectedConfigs.set(id, current);
    await this.#persist();
    return this.getInstance(id);
  }

  async recordProbeResult(id, result) {
    await this.#ensureLoaded();
    const extracted = result.models?.length
      ? { models: result.models, defaultModel: result.defaultModel ?? result.models[0]?.id ?? null }
      : extractAcpModels(result.configOptions ?? []);
    this.probedCache.set(id, {
      protocolVersion: result.protocolVersion ?? null,
      agentInfo: result.agentInfo ?? null,
      capabilities: result.capabilities ?? null,
      configOptions: result.configOptions ?? [],
      modes: result.modes ?? [],
      models: extracted.models,
      defaultModel: extracted.defaultModel,
      availableCommands: Array.isArray(result.availableCommands) ? result.availableCommands : [],
      probedAt: result.probedAt ?? new Date().toISOString(),
    });
    await this.#persist();
  }

  registerMemoryProfile(profile) {
    this.memoryCustom.set(profile.id, {
      id: profile.id,
      name: profile.name || profile.id,
      vendor: profile.vendor || 'Custom',
      command: profile.command,
      args: profile.args ?? [],
      defaultMode: profile.defaultMode || 'read-only',
      enabled: profile.enabled ?? true,
      description: profile.description || '',
    });
  }

  clearMemoryProfiles() {
    this.memoryCustom.clear();
  }

  buildLaunchEnv(profile, opts = {}) {
    const driver = getDriverByKind(profile?.driverKind);
    return driver.buildLaunchEnv(profile, opts);
  }
}

export const defaultProviderRegistry = new ProviderInstanceRegistry();
