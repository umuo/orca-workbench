import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { allowlistedEnv, redactSecrets, redactText } from './policy.mjs';
import { defaultProviderRegistry } from './providers/registry.mjs';
import { applyAcpSessionConfig, applyAcpSessionMode } from './providers/acp-runtime.mjs';
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_INTERACTION_MODE,
  evaluatePermissionRequest,
  normalizeRuntimeMode,
  normalizeInteractionMode,
  selectPermissionOptionId,
} from './permission-policy.mjs';

let child = null;
let connection = null;
let sessionId = null;
let currentCwd = process.cwd();
let currentRole = 'builder';
let activeTurn = null;
let shuttingDown = false;
const pendingPermissions = new Map();
const toolMeta = new Map();

function buildWorkerLaunchEnv(profile, { cwd, mode }) {
  try {
    const env = defaultProviderRegistry.buildLaunchEnv(profile, { mode, cwd });
    if (profile.command === process.execPath || profile.environment?.ELECTRON_RUN_AS_NODE) {
      env.ELECTRON_RUN_AS_NODE = '1';
    }
    return env;
  } catch {
    const extra = {
      ...(profile.command === process.execPath || profile.environment?.ELECTRON_RUN_AS_NODE
        ? { ELECTRON_RUN_AS_NODE: '1' }
        : {}),
    };
    return allowlistedEnv(profile.environment ?? process.env, extra);
  }
}

function sendIpc(payload) {
  try {
    if (typeof process.send === 'function') process.send(payload);
  } catch {}
}

function cancelPendingPermissions() {
  for (const [reqId, resolver] of pendingPermissions.entries()) {
    pendingPermissions.delete(reqId);
    try { resolver({ outcome: { outcome: 'cancelled' } }); } catch {}
  }
}

function cleanupChild() {
  shuttingDown = true;
  cancelPendingPermissions();
  const proc = child;
  child = null;
  connection = null;
  if (!proc) return;
  try { proc.stdin?.end(); } catch {}
  try { proc.stdout?.destroy(); } catch {}
  try { proc.stderr?.destroy(); } catch {}
  try { proc.kill('SIGTERM'); } catch {}
  setTimeout(() => {
    try { proc.kill('SIGKILL'); } catch {}
  }, 200).unref();
}

function normalizeTokenUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const inputTokens = Number(rawUsage.inputTokens ?? rawUsage.input_tokens ?? rawUsage.promptTokens ?? 0);
  const outputTokens = Number(rawUsage.outputTokens ?? rawUsage.output_tokens ?? rawUsage.completionTokens ?? 0);
  const totalTokens = Number(rawUsage.totalTokens ?? rawUsage.total_tokens ?? (inputTokens + outputTokens));
  if (!Number.isFinite(inputTokens + outputTokens + totalTokens) || (inputTokens === 0 && outputTokens === 0 && totalTokens === 0)) {
    return null;
  }
  return {
    inputTokens: Math.max(0, Math.round(inputTokens)),
    outputTokens: Math.max(0, Math.round(outputTokens)),
    totalTokens: Math.max(0, Math.round(totalTokens || (inputTokens + outputTokens))),
  };
}

async function handleInit(msg) {
  const {
    profile,
    cwd,
    role = 'builder',
    resumeSessionId = null,
    sessionMode = null,
  } = msg;

  currentCwd = cwd || process.cwd();
  currentRole = role === 'lead' ? 'lead' : 'builder';

  if (!profile?.command) {
    throw new Error(`DUO_WORKER_INVALID_PROFILE: ${profile?.id || 'unknown'}`);
  }

  const launchMode = currentRole === 'builder' ? 'workspace-write' : 'read-only';
  const launchEnv = buildWorkerLaunchEnv(profile, { cwd: currentCwd, mode: launchMode });
  child = spawn(profile.command, profile.args ?? [], {
    cwd: currentCwd,
    env: launchEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderrTail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderrTail = (stderrTail + chunk).slice(-2000);
  });
  child.once('exit', code => {
    cancelPendingPermissions();
    if (!shuttingDown) {
      sendIpc({
        type: 'worker_exited',
        code: code ?? null,
        stderr: redactText(stderrTail),
        turnId: activeTurn?.turnId ?? null,
      });
    }
  });
  child.once('error', err => {
    cancelPendingPermissions();
    if (!shuttingDown) {
      sendIpc({
        type: 'worker_exited',
        code: null,
        error: redactText(err.message),
        turnId: activeTurn?.turnId ?? null,
      });
    }
  });

  const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
  connection = new ClientSideConnection(
    () => ({
      sessionUpdate: async notification => {
        const update = notification?.update;
        if (!update || typeof update !== 'object') return;
        const turn = activeTurn;

        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          const text = String(update.content.text ?? '');
          if (turn && text) {
            turn.text += text;
            turn.pendingActivity += text;
          }
          return;
        }
        if (update.sessionUpdate === 'tool_call') {
          const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
          const toolName = redactText(String(update.title || update.kind || 'tool').slice(0, 160));
          const kind = typeof update.kind === 'string' ? update.kind : null;
          const locations = Array.isArray(update.locations)
            ? update.locations.slice(0, 8).map(l => (typeof l?.path === 'string' ? l.path : '')).filter(Boolean)
            : [];
          if (toolCallId) toolMeta.set(toolCallId, { toolName, kind, locations });
          sendIpc({
            type: 'tool',
            turnId: turn?.turnId ?? null,
            phase: 'started',
            toolCallId,
            toolName,
            kind,
            locations,
            sessionId,
          });
          return;
        }
        if (update.sessionUpdate === 'tool_call_update') {
          const status = String(update.status || '');
          if (status === 'completed' || status === 'failed') {
            const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
            const prev = toolCallId ? toolMeta.get(toolCallId) : null;
            const locations = Array.isArray(update.locations)
              ? update.locations.slice(0, 8).map(l => (typeof l?.path === 'string' ? l.path : '')).filter(Boolean)
              : (prev?.locations || []);
            sendIpc({
              type: 'tool',
              turnId: turn?.turnId ?? null,
              phase: status === 'failed' ? 'failed' : 'finished',
              toolCallId,
              toolName: redactText(String(update.title || prev?.toolName || update.kind || 'tool').slice(0, 160)),
              kind: typeof update.kind === 'string' ? update.kind : (prev?.kind || null),
              locations,
              sessionId,
            });
          }
          return;
        }
        const usage = normalizeTokenUsage(update.usage || update.tokenUsage || update._meta?.usage);
        if (usage && turn) {
          turn.usage = usage;
        }
      },
      requestPermission: async params => {
        const turn = activeTurn;
        if (shuttingDown || !turn || turn.cancelling) {
          return { outcome: { outcome: 'cancelled' } };
        }
        const safeToolCall = redactSecrets(params?.toolCall ?? {});
        const safeOptions = Array.isArray(params?.options) ? redactSecrets(params.options) : [];
        const evaluation = evaluatePermissionRequest(safeToolCall, {
          runtimeMode: turn.runtimeMode,
          interactionMode: turn.interactionMode,
          cwd: currentCwd,
          sessionGrants: turn.grantedToolKeys,
          role: currentRole,
        });

        if (evaluation.disposition === 'allow') {
          const optId = selectPermissionOptionId(
            safeOptions,
            evaluation.isSessionGranted ? 'acceptForSession' : 'accept',
          );
          if (optId) {
            sendIpc({
              type: 'permission_auto_approved',
              turnId: turn.turnId,
              toolCall: safeToolCall,
              optionId: optId,
              category: evaluation.category,
              toolKey: evaluation.toolKey,
              summary: evaluation.summary,
              reason: evaluation.reason,
              sessionId,
            });
            return { outcome: { outcome: 'selected', optionId: optId } };
          }
          return { outcome: { outcome: 'cancelled' } };
        }

        if (evaluation.disposition === 'deny') {
          sendIpc({
            type: 'permission_denied',
            turnId: turn.turnId,
            toolCall: safeToolCall,
            category: evaluation.category,
            toolKey: evaluation.toolKey,
            summary: evaluation.summary,
            reason: evaluation.reason,
            sessionId,
          });
          const rejectOptId = selectPermissionOptionId(safeOptions, 'decline');
          return rejectOptId
            ? { outcome: { outcome: 'selected', optionId: rejectOptId } }
            : { outcome: { outcome: 'cancelled' } };
        }

        const requestId = randomUUID();
        return new Promise(resolve => {
          pendingPermissions.set(requestId, resolve);
          try {
            sendIpc({
              type: 'permission_request',
              turnId: turn.turnId,
              requestId,
              toolCall: safeToolCall,
              options: safeOptions,
              category: evaluation.category,
              toolKey: evaluation.toolKey,
              summary: evaluation.summary,
              hardRedline: evaluation.hardRedline,
              reason: evaluation.reason,
              sessionId,
            });
          } catch {
            pendingPermissions.delete(requestId);
            resolve({ outcome: { outcome: 'cancelled' } });
          }
        });
      },
    }),
    stream,
  );

  const initRes = await connection.initialize({
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: { name: 'orca-duo', version: '0.1.0' },
  });
  if (initRes.protocolVersion !== PROTOCOL_VERSION) {
    throw new Error(`Unsupported ACP protocol version: ${initRes.protocolVersion}`);
  }

  const supportsLoadSession = Boolean(initRes.agentCapabilities?.loadSession);
  let resumed = false;
  let degradedReset = false;
  let modes = [];

  if (resumeSessionId && supportsLoadSession && typeof connection.loadSession === 'function') {
    try {
      const loadRes = await connection.loadSession({
        sessionId: resumeSessionId,
        cwd: currentCwd,
        mcpServers: [],
      });
      sessionId = resumeSessionId;
      resumed = true;
      if (Array.isArray(loadRes?.modes?.availableModes)) {
        modes = loadRes.modes.availableModes;
      }
    } catch {
      resumed = false;
    }
  }

  if (!resumed) {
    const sessRes = await connection.newSession({
      cwd: currentCwd,
      mcpServers: [],
    });
    sessionId = sessRes?.sessionId ?? null;
    if (resumeSessionId) degradedReset = true;
    if (Array.isArray(sessRes?.modes?.availableModes)) {
      modes = sessRes.modes.availableModes;
    }
  }

  if (!sessionId) {
    throw new Error('ACP_SESSION_ID_MISSING');
  }

  if (sessionMode) {
    await applyAcpSessionMode(connection, sessionId, sessionMode);
  }
  if (profile.selectedModel || (profile.selectedConfig && Object.keys(profile.selectedConfig).length > 0)) {
    await applyAcpSessionConfig(connection, sessionId, {
      modelId: profile.selectedModel || null,
      configValues: profile.selectedConfig || {},
    });
  }

  sendIpc({
    type: 'ready',
    pid: process.pid,
    childPid: child?.pid ?? null,
    sessionId,
    selectedModel: profile.selectedModel || null,
    resumed,
    degradedReset,
    supportsLoadSession,
    modes,
  });
}

async function handleTurn(msg) {
  const {
    turnId,
    promptText = '',
    runtimeMode = DEFAULT_RUNTIME_MODE,
    interactionMode = DEFAULT_INTERACTION_MODE,
    sessionGrantedKeys = [],
    sessionMode = null,
  } = msg;

  if (!connection || !sessionId) {
    sendIpc({ type: 'turn_failed', turnId, error: 'DUO_SESSION_NOT_INITIALIZED' });
    return;
  }

  if (sessionMode) {
    await applyAcpSessionMode(connection, sessionId, sessionMode);
  }

  const turn = {
    turnId,
    runtimeMode: normalizeRuntimeMode(runtimeMode, DEFAULT_RUNTIME_MODE),
    interactionMode: normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE),
    grantedToolKeys: new Set(Array.isArray(sessionGrantedKeys) ? sessionGrantedKeys : []),
    text: '',
    pendingActivity: '',
    usage: null,
    cancelling: false,
  };
  activeTurn = turn;

  const flushTimer = setInterval(() => {
    if (turn.pendingActivity) {
      sendIpc({
        type: 'activity',
        turnId,
        text: redactText(turn.pendingActivity),
        sessionId,
      });
      turn.pendingActivity = '';
    }
  }, 120);

  try {
    const promptRes = await connection.prompt({
      sessionId,
      prompt: [{ type: 'text', text: String(promptText ?? '') }],
    });
    clearInterval(flushTimer);
    if (turn.pendingActivity) {
      sendIpc({
        type: 'activity',
        turnId,
        text: redactText(turn.pendingActivity),
        sessionId,
      });
      turn.pendingActivity = '';
    }
    const usage = turn.usage || normalizeTokenUsage(promptRes?.usage || promptRes?.tokenUsage || promptRes?._meta?.usage);
    sendIpc({
      type: 'turn_result',
      turnId,
      sessionId,
      text: redactText(turn.text),
      stopReason: promptRes?.stopReason ?? 'end_turn',
      cancelled: turn.cancelling || promptRes?.stopReason === 'cancelled',
      usage,
    });
  } catch (err) {
    clearInterval(flushTimer);
    sendIpc({
      type: 'turn_failed',
      turnId,
      sessionId,
      error: redactText(err?.message || 'ACP_TURN_FAILED'),
      cancelled: turn.cancelling,
    });
  } finally {
    if (activeTurn?.turnId === turnId) activeTurn = null;
  }
}

process.on('message', msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'init') {
    void handleInit(msg).catch(err => {
      sendIpc({ type: 'init_failed', error: redactText(err?.message || 'DUO_INIT_FAILED') });
    });
    return;
  }
  if (msg.type === 'turn') {
    void handleTurn(msg);
    return;
  }
  if (msg.type === 'permission_response' && msg.requestId) {
    const resolver = pendingPermissions.get(msg.requestId);
    if (!resolver) return;
    pendingPermissions.delete(msg.requestId);
    if (msg.rawDecision === 'acceptForSession' && msg.toolKey && activeTurn) {
      activeTurn.grantedToolKeys.add(String(msg.toolKey));
    }
    if ((msg.decision === 'approved' || msg.decision === 'rejected') && msg.optionId) {
      resolver({ outcome: { outcome: 'selected', optionId: msg.optionId } });
    } else {
      resolver({ outcome: { outcome: 'cancelled' } });
    }
    return;
  }
  if (msg.type === 'cancel') {
    if (activeTurn) activeTurn.cancelling = true;
    cancelPendingPermissions();
    if (connection && sessionId) {
      void connection.cancel({ sessionId }).catch(() => {});
    }
    return;
  }
  if (msg.type === 'shutdown') {
    cleanupChild();
    process.exit(0);
  }
});
