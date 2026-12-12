// Runs with an allowlisted executor environment, strictly isolated from supervisor credentials.
import { randomUUID } from 'node:crypto';
import { AcpAgent } from '@mastra/acp';
import { applyAcpSessionConfig, applyAcpSessionMode } from './providers/acp-runtime.mjs';
import { redactText, redactSecrets } from './policy.mjs';
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_INTERACTION_MODE,
  evaluatePermissionRequest,
  normalizeRuntimeMode,
  normalizeInteractionMode,
  selectPermissionOptionId,
} from './permission-policy.mjs';

const PLAN_MODE_SYSTEM_NOTICE = [
  '【当前处于 Plan 仅规划模式】',
  '你只能读取或分析代码/文件并输出结构化方案与建议；严禁修改、写入、删除文件，也严禁执行写命令或状态变更命令。',
].join('\n');

process.once('message', async ({
  profile,
  cwd,
  context,
  mode,
  enablePermissionBridge,
  promptText = null,
  sessionMode = null,
  runtimeMode = null,
  interactionMode = null,
  sessionGrantedKeys = [],
  autoApprovePermissions = false,
}) => {
  const pendingPermissions = new Map();
  let cancelling = false;

  const effectiveRuntimeMode = autoApprovePermissions === true
    ? 'full-access'
    : normalizeRuntimeMode(runtimeMode, DEFAULT_RUNTIME_MODE);
  const effectiveInteractionMode = normalizeInteractionMode(interactionMode, DEFAULT_INTERACTION_MODE);
  const grantedToolKeys = new Set(Array.isArray(sessionGrantedKeys) ? sessionGrantedKeys : []);

  const allowInteractivePermission = mode === 'workspace-write' || enablePermissionBridge === true;

  const agent = new AcpAgent({
    id: profile.id,
    name: profile.name,
    description: mode === 'workspace-write' ? 'Isolated workspace delegated task' : 'Read-only delegated task',
    command: profile.command,
    args: profile.args,
    cwd,
    initialize: { clientCapabilities: {} },
    createClient: base => ({
      sessionUpdate: update => base.sessionUpdate(update),
      requestPermission: async params => {
        if (cancelling) {
          return { outcome: { outcome: 'cancelled' } };
        }
        const safeToolCall = redactSecrets(params?.toolCall ?? {});
        const safeOptions = Array.isArray(params?.options) ? redactSecrets(params.options) : [];
        const evaluation = evaluatePermissionRequest(safeToolCall, {
          runtimeMode: effectiveRuntimeMode,
          interactionMode: effectiveInteractionMode,
          cwd,
          sessionGrants: grantedToolKeys,
        });

        if (evaluation.disposition === 'allow') {
          const optId = selectPermissionOptionId(
            safeOptions,
            evaluation.isSessionGranted ? 'acceptForSession' : 'accept',
          );
          if (optId) {
            try {
              process.send({
                type: 'permission_auto_approved',
                toolCall: safeToolCall,
                optionId: optId,
                category: evaluation.category,
                toolKey: evaluation.toolKey,
                summary: evaluation.summary,
                reason: evaluation.reason,
                session: agent.connection.sessionId ?? null,
              });
            } catch {}
            return { outcome: { outcome: 'selected', optionId: optId } };
          }
          if (!allowInteractivePermission) {
            return { outcome: { outcome: 'cancelled' } };
          }
        }

        if (evaluation.disposition === 'deny') {
          try {
            process.send({
              type: 'permission_denied',
              toolCall: safeToolCall,
              category: evaluation.category,
              toolKey: evaluation.toolKey,
              summary: evaluation.summary,
              reason: evaluation.reason,
              session: agent.connection.sessionId ?? null,
            });
          } catch {}
          const rejectOptId = selectPermissionOptionId(safeOptions, 'decline');
          return rejectOptId
            ? { outcome: { outcome: 'selected', optionId: rejectOptId } }
            : { outcome: { outcome: 'cancelled' } };
        }

        if (!allowInteractivePermission) {
          return { outcome: { outcome: 'cancelled' } };
        }
        const requestId = randomUUID();
        return new Promise(resolve => {
          pendingPermissions.set(requestId, resolve);
          try {
            process.send({
              type: 'permission_request',
              requestId,
              toolCall: safeToolCall,
              options: safeOptions,
              category: evaluation.category,
              toolKey: evaluation.toolKey,
              summary: evaluation.summary,
              hardRedline: evaluation.hardRedline,
              reason: evaluation.reason,
              session: agent.connection.sessionId ?? null,
            });
          } catch {
            pendingPermissions.delete(requestId);
            resolve({ outcome: { outcome: 'cancelled' } });
          }
        });
      },
    }),
  });

  process.on('message', message => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'permission_response' && message.requestId) {
      const resolver = pendingPermissions.get(message.requestId);
      if (!resolver) return;
      pendingPermissions.delete(message.requestId);
      if (message.rawDecision === 'acceptForSession' && message.toolKey) {
        grantedToolKeys.add(String(message.toolKey));
      }
      if (message.decision === 'approved' && message.optionId) {
        resolver({ outcome: { outcome: 'selected', optionId: message.optionId } });
      } else if (message.decision === 'rejected' && message.optionId) {
        resolver({ outcome: { outcome: 'selected', optionId: message.optionId } });
      } else {
        resolver({ outcome: { outcome: 'cancelled' } });
      }
      return;
    }
    if (message.type === 'cancel') {
      cancelling = true;
      for (const [reqId, resolver] of pendingPermissions.entries()) {
        pendingPermissions.delete(reqId);
        resolver({ outcome: { outcome: 'cancelled' } });
      }
      void agent.connection.cancel().catch(() => {});
    }
  });

  let pending = '';
  let sessionSent = false;
  let lastHeartbeatAt = 0;

  function emitHeartbeat(kind = 'session_update') {
    const now = Date.now();
    if (now - lastHeartbeatAt < 2000) return;
    lastHeartbeatAt = now;
    try {
      process.send({ type: 'heartbeat', kind, session: agent.connection.sessionId ?? null });
    } catch {}
  }

  function flush() {
    const sid = agent.connection.sessionId ?? null;
    if (sid && !sessionSent) {
      sessionSent = true;
      process.send({ type: 'session', session: sid });
    }
    if (pending) {
      process.send({ type: 'activity', text: redactText(pending), session: sid });
      pending = '';
    }
  }

  const interval = setInterval(flush, 120);
  try {
    const effectiveSessionMode = sessionMode || (effectiveInteractionMode === 'plan' ? 'plan' : null);
    const hasConfig = Boolean(
      effectiveSessionMode ||
      profile.selectedModel ||
      (profile.selectedConfig && Object.keys(profile.selectedConfig).length > 0),
    );
    if (hasConfig) {
      await agent.connection.ensureConnected();
      if (effectiveSessionMode) {
        await applyAcpSessionMode(agent.connection.connection, agent.connection.sessionId, effectiveSessionMode);
      }
      if (profile.selectedModel || (profile.selectedConfig && Object.keys(profile.selectedConfig).length > 0)) {
        await applyAcpSessionConfig(agent.connection.connection, agent.connection.sessionId, {
          modelId: profile.selectedModel || null,
          configValues: profile.selectedConfig || {},
        });
      }
    }
    const basePromptPayload = typeof promptText === 'string' && promptText.trim()
      ? promptText
      : JSON.stringify(context);
    const promptPayload = effectiveInteractionMode === 'plan'
      ? `${PLAN_MODE_SYSTEM_NOTICE}\n\n${basePromptPayload}`
      : basePromptPayload;
    let output = '';
    const toolMeta = new Map();
    for await (const chunk of agent.connection.promptStream(promptPayload)) {
      if (agent.connection.sessionId && !sessionSent) {
        sessionSent = true;
        process.send({ type: 'session', session: agent.connection.sessionId });
      }
      if (chunk.type === 'session-update' && chunk.update && typeof chunk.update === 'object') {
        const update = chunk.update;
        if (update.sessionUpdate === 'tool_call') {
          const name = String(update.title || update.kind || 'tool').slice(0, 160);
          const locations = Array.isArray(update.locations)
            ? update.locations.slice(0, 8).map(l => (typeof l?.path === 'string' ? l.path : '')).filter(Boolean)
            : [];
          const kind = typeof update.kind === 'string' ? update.kind : null;
          if (update.toolCallId) toolMeta.set(update.toolCallId, { name, kind, locations });
          process.send({
            type: 'tool',
            phase: 'started',
            toolCallId: update.toolCallId ?? null,
            kind,
            locations,
            toolName: redactText(name),
            session: agent.connection.sessionId ?? null,
          });
        } else if (
          update.sessionUpdate === 'tool_call_update' &&
          (update.status === 'completed' || update.status === 'failed')
        ) {
          const prev = update.toolCallId ? toolMeta.get(update.toolCallId) : null;
          const name = String(update.title || prev?.name || update.kind || 'tool').slice(0, 160);
          const locations = Array.isArray(update.locations)
            ? update.locations.slice(0, 8).map(l => (typeof l?.path === 'string' ? l.path : '')).filter(Boolean)
            : (prev?.locations || []);
          const kind = typeof update.kind === 'string' ? update.kind : (prev?.kind || null);
          process.send({
            type: 'tool',
            phase: update.status === 'failed' ? 'failed' : 'finished',
            toolCallId: update.toolCallId ?? null,
            kind,
            locations,
            toolName: redactText(name),
            session: agent.connection.sessionId ?? null,
          });
        } else {
          emitHeartbeat(update.sessionUpdate || 'session_update');
        }
        continue;
      }
      if (chunk.type === 'tool_call') {
        process.send({
          type: 'tool',
          phase: 'started',
          toolName: redactText(String(chunk.toolName ?? chunk.title ?? 'tool').slice(0, 160)),
          session: agent.connection.sessionId ?? null,
        });
        continue;
      }
      if (chunk.type === 'tool_result') {
        process.send({
          type: 'tool',
          phase: 'finished',
          toolName: redactText(String(chunk.toolName ?? chunk.title ?? 'tool').slice(0, 160)),
          session: agent.connection.sessionId ?? null,
        });
        continue;
      }
      if (chunk.type !== 'text') continue;
      const safeChunk = redactText(chunk.text);
      output += safeChunk;
      pending += safeChunk;
      if (output.length > 160000) throw new Error('Output limit exceeded');
    }
    flush();
    process.send({
      type: 'result',
      text: output,
      session: agent.connection.sessionId ?? null,
      usage: {
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        costUsd: null,
        source: 'unavailable',
        isEstimate: false,
      },
    });
  } catch (error) {
    flush();
    const message = String(error?.message ?? '');
    const acknowledged = cancelling && (
      message.includes('cancelled') ||
      message.includes('canceled')
    );
    process.send({
      type: acknowledged ? 'cancelled' : 'failed',
      session: agent.connection.sessionId ?? null,
      error: redactText(message),
    });
  } finally {
    clearInterval(interval);
    for (const [reqId, resolver] of pendingPermissions.entries()) {
      pendingPermissions.delete(reqId);
      resolver({ outcome: { outcome: 'cancelled' } });
    }
    try { agent.connection.disconnect(); } catch {}
    try { process.disconnect(); } catch {}
  }
});
