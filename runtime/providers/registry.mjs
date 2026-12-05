import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  BUILT_IN_DRIVERS,
  CUSTOM_ACP_DRIVER,
  buildAgentLoginSpec,
  customAcpConfigSchema,
  getDriverByKind,
  resolveProfileDir,
} from './drivers.mjs';
import { extractAcpModels } from './acp-runtime.mjs';

const INSTANCE_ID_RE = /^[a-z][a-z0-9_-]{1,39}$/;
const LIST_CACHE_TTL_MS = 5000;

/**
 * T3 Code–inspired ProviderInstanceRegistry:
 * Decouples static driver definitions and user-configured custom ACP instances
 * from live adapter execution, and persists real negotiated ACP capabilities.
 */
export class ProviderInstanceRegistry {
  constructor(storageFile = null) {
    this.storageFile = storageFile;
    this.memoryCustom = new Map();
    this.driverInstances = new Map();
    this.addedBuiltIns = new Set();
    this.builtInOverrides = new Map();
    this.selectedModels = new Map();
    this.selectedConfigs = new Map();
    this.probedCache = new Map();
    this.accountLabels = new Map();
    this.loaded = false;
    this._listCache = null;
    this._listCacheAt = 0;
    this._inflightList = null;
  }

  #invalidateListCache() {
    this._listCache = null;
    this._listCacheAt = 0;
    this._inflightList = null;
  }

  setStorageFile(file) {
    this.storageFile = file;
    this.loaded = false;
    this.#invalidateListCache();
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
      if (Array.isArray(raw.driverInstances)) {
        for (const item of raw.driverInstances) {
          if (!item?.id) continue;
          const driver = BUILT_IN_DRIVERS.find(d => d.id === item.driverId || d.driverKind === item.driverKind);
          if (!driver) continue;
          const isolation = item.profileIsolation === 'isolated' ? 'isolated' : 'default';
          const needsMigration = driver.driverKind === 'antigravity-acp'
            && isolation === 'isolated'
            && (!item.profileDir || !String(item.profileDir).startsWith('/'));
          const profileDir = needsMigration
            ? resolveProfileDir(driver.driverKind, item.id, 'isolated')
            : (item.profileDir || resolveProfileDir(driver.driverKind, item.id, isolation));
          this.driverInstances.set(item.id, {
            id: item.id,
            driverId: driver.id,
            driverKind: driver.driverKind,
            name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : driver.name,
            profileIsolation: isolation,
            profileDir,
            enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
          });
        }
      }
      if (Array.isArray(raw.addedBuiltIns)) {
        for (const id of raw.addedBuiltIns) {
          if (typeof id === 'string' && id.trim()) {
            const cleanId = id.trim();
            this.addedBuiltIns.add(cleanId);
            const driver = BUILT_IN_DRIVERS.find(d => d.id === cleanId);
            if (driver && !this.driverInstances.has(cleanId)) {
              this.driverInstances.set(cleanId, {
                id: cleanId,
                driverId: driver.id,
                driverKind: driver.driverKind,
                name: driver.name,
                profileIsolation: 'default',
                profileDir: null,
                enabled: true,
              });
            }
          }
        }
      }
      if (raw.builtInOverrides && typeof raw.builtInOverrides === 'object') {
        for (const [id, ov] of Object.entries(raw.builtInOverrides)) {
          if (ov && typeof ov === 'object') {
            this.builtInOverrides.set(id, ov);
            const inst = this.driverInstances.get(id);
            if (inst && typeof ov.enabled === 'boolean') {
              inst.enabled = ov.enabled;
            }
          }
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
      if (raw.accountLabels && typeof raw.accountLabels === 'object') {
        for (const [id, label] of Object.entries(raw.accountLabels)) {
          if (typeof label === 'string' && label.trim()) {
            this.accountLabels.set(id, label.trim());
          }
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  async #persist() {
    this.#invalidateListCache();
    if (!this.storageFile) return;
    await mkdir(path.dirname(this.storageFile), { recursive: true });
    const payload = {
      customInstances: [...this.memoryCustom.values()],
      driverInstances: [...this.driverInstances.values()],
      addedBuiltIns: [...this.addedBuiltIns],
      builtInOverrides: Object.fromEntries(this.builtInOverrides.entries()),
      selectedModels: Object.fromEntries(this.selectedModels.entries()),
      selectedConfigs: Object.fromEntries(this.selectedConfigs.entries()),
      probed: Object.fromEntries(this.probedCache.entries()),
      accountLabels: Object.fromEntries(this.accountLabels.entries()),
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

  async listBuiltInCatalog() {
    await this.#ensureLoaded();
    return BUILT_IN_DRIVERS.map(d => {
      const count = [...this.driverInstances.values()].filter(i => i.driverId === d.id).length;
      return {
        id: d.id,
        name: d.name,
        vendor: d.vendor,
        driverKind: d.driverKind,
        added: count > 0,
        count,
      };
    });
  }

  async addDriverInstance({ driverId = null, driverKind = null, id = null, name = null, profileIsolation = 'isolated' } = {}) {
    await this.#ensureLoaded();
    const driver = BUILT_IN_DRIVERS.find(d => d.id === driverId || d.driverKind === driverKind);
    if (!driver) {
      throw new Error(`Provider driver not found: ${driverId || driverKind || 'unknown'}`);
    }
    const isolation = profileIsolation === 'default' ? 'default' : 'isolated';

    let finalId = typeof id === 'string' && id.trim() ? id.trim() : '';
    if (finalId) {
      if (!INSTANCE_ID_RE.test(finalId)) {
        throw new Error('实例 ID 需以小写字母开头，仅含小写字母、数字、-、_');
      }
      if (this.driverInstances.has(finalId) || this.memoryCustom.has(finalId)) {
        const err = new Error(`实例 ID "${finalId}" 已存在，请更换其他 ID。`);
        err.code = 'INSTANCE_ID_EXISTS';
        throw err;
      }
    } else if (isolation === 'default' && !this.driverInstances.has(driver.id) && !this.memoryCustom.has(driver.id)) {
      finalId = driver.id;
    } else {
      let n = 1;
      while (this.driverInstances.has(`${driver.id}-${n}`) || this.memoryCustom.has(`${driver.id}-${n}`)) {
        n += 1;
      }
      finalId = `${driver.id}-${n}`;
    }

    const sameDriverCount = [...this.driverInstances.values()].filter(i => i.driverId === driver.id).length;
    const cleanName = typeof name === 'string' && name.trim()
      ? name.trim().slice(0, 64)
      : (sameDriverCount === 0 ? driver.name : `${driver.name} #${sameDriverCount + 1}`);

    const profileDir = resolveProfileDir(driver.driverKind, finalId, isolation);
    this.driverInstances.set(finalId, {
      id: finalId,
      driverId: driver.id,
      driverKind: driver.driverKind,
      name: cleanName,
      profileIsolation: isolation,
      profileDir,
      enabled: true,
    });
    if (finalId === driver.id) {
      this.addedBuiltIns.add(finalId);
    }
    this.builtInOverrides.set(finalId, { enabled: true });
    await this.#persist();
    return this.getInstance(finalId);
  }

  async addBuiltInInstance(id) {
    await this.#ensureLoaded();
    const driver = BUILT_IN_DRIVERS.find(d => d.id === id);
    if (!driver) {
      throw new Error(`Provider not found: ${id}`);
    }
    const existing = this.driverInstances.get(id);
    if (existing) {
      existing.enabled = true;
      this.addedBuiltIns.add(id);
      this.builtInOverrides.set(id, { enabled: true });
      await this.#persist();
      return this.getInstance(id);
    }
    return this.addDriverInstance({ driverId: id, id, name: driver.name, profileIsolation: 'default' });
  }

  async listInstances(options = {}) {
    const fresh = options?.fresh === true;
    if (!fresh && this._listCache && Date.now() - this._listCacheAt < LIST_CACHE_TTL_MS) {
      return this._listCache;
    }
    if (!fresh && this._inflightList) {
      return this._inflightList;
    }
    const job = this.#computeInstances().then(result => {
      this._listCache = result;
      this._listCacheAt = Date.now();
      return result;
    }).finally(() => {
      if (this._inflightList === job) this._inflightList = null;
    });
    this._inflightList = job;
    return job;
  }

  async #computeInstances() {
    await this.#ensureLoaded();
    const builtIns = await Promise.all(
      [...this.driverInstances.values()].map(async inst => {
        const driver = BUILT_IN_DRIVERS.find(d => d.id === inst.driverId || d.driverKind === inst.driverKind);
        if (!driver) return null;
        const detected = await driver.detect({
          instanceId: inst.id,
          profileDir: inst.profileDir,
          profileIsolation: inst.profileIsolation,
        });
        const probed = this.probedCache.get(inst.id);
        const override = this.builtInOverrides.get(inst.id);
        const hasCommand = Boolean(detected.command);
        const authReady = (inst.profileIsolation || 'default') !== 'isolated' || detected.authStatus === 'signed_in';
        const enabledFlag = typeof override?.enabled === 'boolean' ? override.enabled : inst.enabled;
        const enabled = typeof enabledFlag === 'boolean' ? enabledFlag && hasCommand : detected.enabled;
        const canExecute = typeof enabledFlag === 'boolean'
          ? enabledFlag && hasCommand && detected.nativeAcp && authReady
          : Boolean(detected.canExecute && authReady);
        const storedLabel = detected.authStatus === 'signed_out'
          ? null
          : (this.accountLabels.get(inst.id) || detected.detectedAccountLabel || null);
        const baseObj = {
          id: inst.id,
          driverId: driver.id,
          name: inst.name || driver.name,
          vendor: driver.vendor,
          driverKind: driver.driverKind,
          kind: 'external',
          provider: driver.vendor.toLowerCase(),
          harness: 'external',
          protocol: 'acp',
          isCustom: false,
          profileIsolation: inst.profileIsolation || 'default',
          profileDir: inst.profileDir || null,
          defaultMode: 'read-only',
          ...detected,
          accountLabel: storedLabel,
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
          ...this.#resolveModelMetadata(inst.id, probed),
        };
        const loginSpec = buildAgentLoginSpec(baseObj);
        return {
          ...baseObj,
          supportsLogin: Boolean(loginSpec),
          loginMode: loginSpec?.mode || null,
          binarySource: detected.binarySource ?? null,
          managedVersion: detected.managedVersion ?? null,
        };
      }),
    );

    const merged = new Map(builtIns.filter(Boolean).map(p => [p.id, p]));

    for (const rawCfg of this.memoryCustom.values()) {
      try {
        const resolved = await CUSTOM_ACP_DRIVER.resolveInstance(rawCfg);
        const probed = this.probedCache.get(resolved.id);
        const baseObj = {
          ...resolved,
          profileIsolation: 'default',
          profileDir: null,
          capabilities: probed?.capabilities
            ? { ...resolved.capabilities, ...probed.capabilities }
            : resolved.capabilities,
          probedAt: probed?.probedAt ?? null,
          protocolVersion: probed?.protocolVersion ?? null,
          agentInfo: probed?.agentInfo ?? null,
          configOptions: probed?.configOptions ?? [],
          modes: probed?.modes ?? [],
          ...this.#resolveModelMetadata(resolved.id, probed),
        };
        const loginSpec = buildAgentLoginSpec(baseObj);
        merged.set(resolved.id, {
          ...baseObj,
          accountLabel: this.accountLabels.get(resolved.id) || null,
          supportsLogin: Boolean(loginSpec),
          loginMode: loginSpec?.mode || null,
          binarySource: resolved.binarySource ?? null,
          managedVersion: resolved.managedVersion ?? null,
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
    if (BUILT_IN_DRIVERS.some(d => d.id === parsed.id) || this.driverInstances.has(parsed.id)) {
      const err = new Error(`ID "${parsed.id}" 为内置 Driver 保留或已被实例占用，请使用其他自定义 ID。`);
      err.code = 'RESERVED_DRIVER_ID';
      throw err;
    }
    this.memoryCustom.set(parsed.id, parsed);
    await this.#persist();
    return this.getInstance(parsed.id);
  }

  async deleteCustomInstance(id) {
    await this.#ensureLoaded();
    const existedDriver = this.driverInstances.delete(id);
    const existedCustom = this.memoryCustom.delete(id);
    const existedBuiltIn = this.addedBuiltIns.delete(id);
    this.builtInOverrides.delete(id);
    this.selectedModels.delete(id);
    this.selectedConfigs.delete(id);
    this.probedCache.delete(id);
    this.accountLabels.delete(id);
    const deleted = Boolean(existedDriver || existedCustom || existedBuiltIn);
    if (deleted) await this.#persist();
    return { deleted, id };
  }

  async setBuiltInEnabled(id, enabled) {
    await this.#ensureLoaded();
    const inst = this.driverInstances.get(id);
    if (inst) {
      const driver = BUILT_IN_DRIVERS.find(d => d.id === inst.driverId || d.driverKind === inst.driverKind);
      if (!driver) throw new Error(`Provider not found: ${id}`);
      const detected = await driver.detect({
        instanceId: inst.id,
        profileDir: inst.profileDir,
        profileIsolation: inst.profileIsolation,
      });
      if (enabled && !detected.command) {
        throw new Error(`未检测到 ${inst.name || driver.name} 可执行文件，无法启用。`);
      }
      inst.enabled = Boolean(enabled);
      this.builtInOverrides.set(id, { enabled: Boolean(enabled) });
      await this.#persist();
      return this.getInstance(id);
    }

    const driver = BUILT_IN_DRIVERS.find(d => d.id === id);
    if (driver) {
      const detected = await driver.detect();
      if (enabled && !detected.command) {
        throw new Error(`未检测到 ${driver.name} 可执行文件，无法启用。`);
      }
      if (enabled) {
        return this.addBuiltInInstance(id);
      }
      return null;
    }

    const custom = this.memoryCustom.get(id);
    if (!custom) throw new Error(`Provider not found: ${id}`);
    custom.enabled = Boolean(enabled);
    this.memoryCustom.set(id, custom);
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

  async setAccountLabel(id, label) {
    await this.#ensureLoaded();
    const clean = typeof label === 'string' ? label.trim().slice(0, 160) : '';
    if (!clean) {
      this.accountLabels.delete(id);
    } else {
      this.accountLabels.set(id, clean);
    }
    await this.#persist();
    return this.getInstance(id);
  }

  async clearProbeCache(id) {
    await this.#ensureLoaded();
    const hadProbe = this.probedCache.delete(id);
    const hadModel = this.selectedModels.delete(id);
    const hadLabel = this.accountLabels.delete(id);
    if (hadProbe || hadModel || hadLabel) {
      await this.#persist();
    }
    return this.getInstance(id);
  }

  registerMemoryProfile(profile) {
    this.#invalidateListCache();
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
    this.#invalidateListCache();
    this.memoryCustom.clear();
  }

  buildLaunchEnv(profile, opts = {}) {
    const driver = getDriverByKind(profile?.driverKind);
    return driver.buildLaunchEnv(profile, opts);
  }
}

export const defaultProviderRegistry = new ProviderInstanceRegistry();
