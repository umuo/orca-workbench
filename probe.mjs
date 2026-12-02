import { listAgents, defaultProviderRegistry } from './agents.mjs';
import { inspectAcpAgent } from './runtime/providers/acp-runtime.mjs';

export async function probe(id, options = {}) {
  const agent = (await listAgents()).find(a => a.id === id && a.nativeAcp);
  if (!agent) throw new Error('Unsupported agent');
  const result = await inspectAcpAgent(agent, {
    probeSession: options.probeSession ?? true,
    timeoutMs: options.timeoutMs ?? 45000,
  });
  await defaultProviderRegistry.recordProbeResult(id, result);
  return result;
}
