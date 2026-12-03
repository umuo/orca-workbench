import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { allowlistedEnv } from '../policy.mjs';
import { DEFAULT_CAPABILITIES, getDriverByKind } from './drivers.mjs';
import { defaultAcpComplianceGuard } from '../acp-compliance.mjs';

/**
 * Extract normalized model options and default model ID from ACP session/new response
 * (supports both standard ACP v1 `configOptions[category="model"]` and legacy `models.availableModels`).
 */
export function extractAcpModels(configOptions = [], legacyModels = null) {
  const seen = new Set();
  const models = [];
  let defaultModel = null;

  if (Array.isArray(configOptions)) {
    const modelOpt = configOptions.find(c => c?.id === 'model' || c?.category === 'model');
    if (modelOpt) {
      if (typeof modelOpt.currentValue === 'string' && modelOpt.currentValue.trim()) {
        defaultModel = modelOpt.currentValue.trim();
      }
      if (Array.isArray(modelOpt.options)) {
        for (const opt of modelOpt.options) {
          const id = typeof opt?.value === 'string' ? opt.value.trim() : '';
          if (!id || seen.has(id)) continue;
          seen.add(id);
          models.push({
            id,
            name: typeof opt?.name === 'string' && opt.name.trim() ? opt.name.trim() : id,
            description: typeof opt?.description === 'string' ? opt.description.trim() : '',
          });
        }
      }
    }
  }

  if (!models.length && Array.isArray(legacyModels?.availableModels)) {
    if (typeof legacyModels.currentModelId === 'string' && legacyModels.currentModelId.trim()) {
      defaultModel = legacyModels.currentModelId.trim();
    }
    for (const item of legacyModels.availableModels) {
      const id = typeof item?.modelId === 'string' ? item.modelId.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({
        id,
        name: typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : id,
        description: typeof item?.description === 'string' ? item.description.trim() : '',
      });
    }
  }

  if (!defaultModel && models.length) defaultModel = models[0].id;
  return { models, defaultModel };
}

/**
 * Apply a chosen model to an active ACP session using standard `session/set_config_option`
 * with automatic fallback to `unstable_setSessionModel` for older ACP adapters.
 */
export async function applyAcpSessionModel(connection, sessionId, modelId) {
  if (!connection || !sessionId || !modelId) return false;
  if (typeof connection.setSessionConfigOption === 'function') {
    try {
      await connection.setSessionConfigOption({
        sessionId,
        configId: 'model',
        value: modelId,
      });
      return true;
    } catch {}
  }
  if (typeof connection.unstable_setSessionModel === 'function') {
    try {
      await connection.unstable_setSessionModel({
        sessionId,
        modelId,
      });
      return true;
    } catch {}
  }
  return false;
}

/**
 * Apply a chosen ACP session mode (e.g., `auto`, `workspace-write`, `read-only`),
 * falling back cleanly across `session/set_mode` and `session/set_config_option`.
 */
export async function applyAcpSessionMode(connection, sessionId, modeId) {
  if (!connection || !sessionId || !modeId || typeof modeId !== 'string') return false;
  const cleanMode = modeId.trim();
  if (!cleanMode) return false;
  if (typeof connection.setSessionMode === 'function') {
    try {
      await connection.setSessionMode({
        sessionId,
        modeId: cleanMode,
      });
      return true;
    } catch {}
  }
  if (typeof connection.setSessionConfigOption === 'function') {
    try {
      await connection.setSessionConfigOption({
        sessionId,
        configId: 'mode',
        value: cleanMode,
      });
      return true;
    } catch {}
  }
  return false;
}

/**
 * Apply model + arbitrary ACP configOptions (reasoning_effort, fast-mode, collaboration_mode, etc.)
 * on a live ACP session cleanly, ignoring unsupported options gracefully.
 */
export async function applyAcpSessionConfig(connection, sessionId, { modelId = null, configValues = {} } = {}) {
  const appliedConfigs = {};
  if (!connection || !sessionId) return { modelApplied: false, appliedConfigs };
  const modelApplied = modelId ? await applyAcpSessionModel(connection, sessionId, modelId) : false;
  if (configValues && typeof configValues === 'object' && typeof connection.setSessionConfigOption === 'function') {
    for (const [configId, value] of Object.entries(configValues)) {
      if (!configId || configId === 'model' || typeof value !== 'string' || !value.trim()) continue;
      try {
        await connection.setSessionConfigOption({
          sessionId,
          configId,
          value: value.trim(),
        });
        appliedConfigs[configId] = value.trim();
      } catch {}
    }
  }
  return { modelApplied, appliedConfigs };
}

function buildInspectEnv(profile, cwd) {
  const extra = {
    ...(profile.environment?.CODEX_PATH ? { CODEX_PATH: profile.environment.CODEX_PATH } : {}),
    ...(profile.environment?.INITIAL_AGENT_MODE ? { INITIAL_AGENT_MODE: profile.environment.INITIAL_AGENT_MODE } : {}),
    ...(profile.environment?.MODEL_PROVIDER ? { MODEL_PROVIDER: profile.environment.MODEL_PROVIDER } : {}),
    ...(profile.environment?.NO_BROWSER ? { NO_BROWSER: profile.environment.NO_BROWSER } : {}),
    ...(profile.environment?.AGY_CLI_DISABLE_AUTO_UPDATE
      ? { AGY_CLI_DISABLE_AUTO_UPDATE: profile.environment.AGY_CLI_DISABLE_AUTO_UPDATE }
      : {}),
    ...(profile.environment?.ELECTRON_RUN_AS_NODE || profile.command === process.execPath
      ? { ELECTRON_RUN_AS_NODE: '1' }
      : {}),
  };
  if (profile.driverKind) {
    const baseEnv = getDriverByKind(profile.driverKind).buildLaunchEnv(profile, {
      mode: profile.defaultMode ?? 'read-only',
      cwd,
    });
    return { ...baseEnv, ...extra };
  }
  return allowlistedEnv(profile.environment ?? process.env, extra);
}

/**
 * Shared ACP Client Inspection Runtime (T3 Code AcpSessionRuntime pattern):
 * Performs real JSON-RPC over stdio `initialize` (+ optional `session/new`) handshake
 * to negotiate protocol version, agentInfo, capabilities, and configOptions/modes.
 */
export async function inspectAcpAgent(profile, options = {}) {
  if (!profile?.command || !profile.nativeAcp) {
    throw new Error('Unsupported agent');
  }
  defaultAcpComplianceGuard.assertNotCircuitOpen(profile.id);
  const timeoutMs = options.timeoutMs ?? 45000;
  const probeSession = options.probeSession ?? false;
  const cwd = await mkdtemp(path.join(tmpdir(), 'super-agent-acp-probe-'));
  const child = spawn(profile.command, profile.args ?? [], {
    env: buildInspectEnv(profile, cwd),
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let timer;
  let initialized = false;
  let timedOut = false;
  let stderrBuf = '';
  try {
    const exited = new Promise((_, reject) => {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', message => {
        stderrBuf = (stderrBuf + message).slice(-2000);
        if (message.includes('IneligibleTierError')) {
          defaultAcpComplianceGuard.recordFailure(profile.id, message);
          reject(new Error('ACP_AUTH_UNAVAILABLE'));
        }
      });
      child.once('error', reject);
      child.once('exit', () => reject(new Error('CLI exited')));
    });

    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
    let availableCommands = [];
    let resolveCommandsReady = null;
    const commandsReady = new Promise(resolve => { resolveCommandsReady = resolve; });

    const connection = new ClientSideConnection(
      () => ({
        sessionUpdate: async notification => {
          const update = notification?.update;
          const cmds = Array.isArray(update?.availableCommands) ? update.availableCommands : null;
          if (cmds) {
            availableCommands = cmds
              .filter(c => typeof c?.name === 'string' && c.name.trim())
              .map(c => ({
                name: c.name.trim().replace(/^\//, ''),
                description: typeof c.description === 'string' ? c.description.trim().slice(0, 160) : '',
                hint: typeof c?.input?.hint === 'string' ? c.input.hint.trim().slice(0, 80) : '',
              }));
            resolveCommandsReady?.();
          }
        },
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      }),
      stream,
    );

    async function run() {
      const initRes = await connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: 'super-agent', version: '0.1.0' },
      });
      if (initRes.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(`Unsupported protocol version: ${initRes.protocolVersion}`);
      }
      initialized = true;

      const agentCaps = initRes.agentCapabilities ?? {};
      const negotiated = {
        ...DEFAULT_CAPABILITIES,
        ...(profile.capabilities ?? {}),
        sessions: true,
        resumeSession: Boolean(agentCaps.loadSession),
        cancel: true,
        approval: true,
        planMode: Boolean(profile.capabilities?.planMode),
      };

      let configOptions = [];
      let modes = [];
      let models = [];
      let defaultModel = null;
      let sessionId = null;

      if (probeSession) {
        try {
          const sessRes = await connection.newSession({
            cwd,
            mcpServers: [],
          });
          sessionId = sessRes?.sessionId ?? null;
          if (Array.isArray(sessRes?.configOptions)) {
            configOptions = sessRes.configOptions;
          }
          const extracted = extractAcpModels(configOptions, sessRes?.models);
          models = extracted.models;
          defaultModel = extracted.defaultModel;
          if (Array.isArray(sessRes?.modes?.availableModes)) {
            modes = sessRes.modes.availableModes;
            if (modes.some(m => String(m.id || m.name || '').toLowerCase().includes('plan') || String(m.id || '').includes('read-only'))) {
              negotiated.planMode = true;
            }
          }
          // Briefly await initial available_commands_update notification (standard ACP slash commands)
          if (!availableCommands.length) {
            await Promise.race([commandsReady, new Promise(r => setTimeout(r, 350))]);
          }
        } catch {
          // Session probe is best-effort; initialize result remains authoritative.
        }
      }

      return {
        protocolVersion: initRes.protocolVersion,
        agentInfo: initRes.agentInfo ?? null,
        capabilities: negotiated,
        configOptions,
        modes,
        models,
        defaultModel,
        availableCommands,
        sessionId,
        probedAt: new Date().toISOString(),
      };
    }

    return await Promise.race([
      run(),
      exited,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          if (!initialized && process.platform === 'darwin' && String(profile.command || '').startsWith('/Volumes/')) {
            const err = new Error('ACP_EXTERNAL_VOLUME_TIMEOUT');
            err.code = 'ACP_EXTERNAL_VOLUME_TIMEOUT';
            reject(err);
            return;
          }
          reject(new Error('ACP timeout'));
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    defaultAcpComplianceGuard.recordFailure(profile.id, [err?.message, stderrBuf].filter(Boolean).join('\n'));
    throw err;
  } finally {
    clearTimeout(timer);
    try { child.stdin.end(); } catch {}
    try { child.kill(timedOut ? 'SIGKILL' : 'SIGTERM'); } catch {}
    if (timedOut) {
      try { child.kill('SIGKILL'); } catch {}
    }
    await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}
