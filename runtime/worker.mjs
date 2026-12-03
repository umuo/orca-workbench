// Runs with an allowlisted executor environment, strictly isolated from supervisor credentials.
import { randomUUID } from 'node:crypto';
import { AcpAgent } from '@mastra/acp';
import { applyAcpSessionConfig, applyAcpSessionMode } from './providers/acp-runtime.mjs';
import { redactText, redactSecrets } from './policy.mjs';

const UNSAFE_AUTO_PERMISSION_RE = /(?:\bgit\s+push\b|\brm\s+-rf\s+\/(?:\s|$))/i;

process.once('message', async ({
  profile,
  cwd,
  context,
  mode,
  enablePermissionBridge,
  promptText = null,
  sessionMode = null,
  autoApprovePermissions = false,
}) => {
  const pendingPermissions = new Map();
  let cancelling = false;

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
        if (autoApprovePermissions === true) {
          const serialized = JSON.stringify(safeToolCall ?? {});
          const isUnsafe = UNSAFE_AUTO_PERMISSION_RE.test(serialized);
          const allowOpt = !isUnsafe
            ? (safeOptions.find(o => /allow_once|allow_always|allow/i.test(String(o.kind || o.optionId || ''))) || safeOptions[0])
            : null;
          if (!isUnsafe && allowOpt?.optionId) {
            try {
              process.send({
                type: 'permission_auto_approved',
                toolCall: safeToolCall,
                optionId: allowOpt.optionId,
                session: agent.connection.sessionId ?? null,
              });
            } catch {}
            return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
          }
          if (isUnsafe && !enablePermissionBridge) {
            return { outcome: { outcome: 'cancelled' } };
          }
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
      if (message.decision === 'approved' && message.optionId) {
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
    const hasConfig = Boolean(
      sessionMode ||
      profile.selectedModel ||
      (profile.selectedConfig && Object.keys(profile.selectedConfig).length > 0),
    );
    if (hasConfig) {
      await agent.connection.ensureConnected();
      if (sessionMode) {
        await applyAcpSessionMode(agent.connection.connection, agent.connection.sessionId, sessionMode);
      }
      if (profile.selectedModel || (profile.selectedConfig && Object.keys(profile.selectedConfig).length > 0)) {
        await applyAcpSessionConfig(agent.connection.connection, agent.connection.sessionId, {
          modelId: profile.selectedModel || null,
          configValues: profile.selectedConfig || {},
        });
      }
    }
    const promptPayload = typeof promptText === 'string' && promptText.trim()
      ? promptText
      : JSON.stringify(context);
    let output = '';
    const toolNames = new Map();
    for await (const chunk of agent.connection.promptStream(promptPayload)) {
      if (agent.connection.sessionId && !sessionSent) {
        sessionSent = true;
        process.send({ type: 'session', session: agent.connection.sessionId });
      }
      if (chunk.type === 'session-update' && chunk.update && typeof chunk.update === 'object') {
        const update = chunk.update;
        if (update.sessionUpdate === 'tool_call') {
          const name = String(update.title || update.kind || 'tool').slice(0, 160);
          if (update.toolCallId) toolNames.set(update.toolCallId, name);
          process.send({
            type: 'tool',
            phase: 'started',
            toolName: redactText(name),
            session: agent.connection.sessionId ?? null,
          });
        } else if (
          update.sessionUpdate === 'tool_call_update' &&
          (update.status === 'completed' || update.status === 'failed')
        ) {
          const name = String(
            update.title ||
            (update.toolCallId ? toolNames.get(update.toolCallId) : null) ||
            update.kind ||
            'tool',
          ).slice(0, 160);
          process.send({
            type: 'tool',
            phase: 'finished',
            toolName: redactText(name),
            session: agent.connection.sessionId ?? null,
          });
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
