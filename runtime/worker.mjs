// Runs with an allowlisted executor environment, strictly isolated from supervisor credentials.
import { randomUUID } from 'node:crypto';
import { AcpAgent } from '@mastra/acp';
import { applyAcpSessionConfig } from './providers/acp-runtime.mjs';
import { redactText, redactSecrets } from './policy.mjs';

process.once('message', async ({ profile, cwd, context, mode, enablePermissionBridge }) => {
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
        if (cancelling || !allowInteractivePermission) {
          return { outcome: { outcome: 'cancelled' } };
        }
        const requestId = randomUUID();
        const safeToolCall = redactSecrets(params?.toolCall ?? {});
        const safeOptions = Array.isArray(params?.options) ? redactSecrets(params.options) : [];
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
    if (profile.selectedModel || (profile.selectedConfig && Object.keys(profile.selectedConfig).length > 0)) {
      await agent.connection.ensureConnected();
      await applyAcpSessionConfig(agent.connection.connection, agent.connection.sessionId, {
        modelId: profile.selectedModel || null,
        configValues: profile.selectedConfig || {},
      });
    }
    let output = '';
    for await (const chunk of agent.connection.promptStream(JSON.stringify(context))) {
      if (agent.connection.sessionId && !sessionSent) {
        sessionSent = true;
        process.send({ type: 'session', session: agent.connection.sessionId });
      }
      if (chunk.type === 'tool_call') {
        process.send({
          type: 'tool',
          phase: 'started',
          toolName: chunk.toolName ?? chunk.title ?? 'tool',
          session: agent.connection.sessionId ?? null,
        });
        continue;
      }
      if (chunk.type === 'tool_result') {
        process.send({
          type: 'tool',
          phase: 'finished',
          toolName: chunk.toolName ?? chunk.title ?? 'tool',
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
