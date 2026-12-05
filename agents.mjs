import { defaultProviderRegistry } from './runtime/providers/registry.mjs';

export { defaultProviderRegistry };

export function registerCustomAgent(profile) {
  defaultProviderRegistry.registerMemoryProfile(profile);
}

export function clearCustomAgents() {
  defaultProviderRegistry.clearMemoryProfiles();
}

export function listAgents(opts) {
  return defaultProviderRegistry.listInstances(opts);
}

export function publicAgentSummary(agent) {
  return {
    id: agent.id,
    name: agent.name,
    vendor: agent.vendor,
    description: agent.description || '',
    driverKind: agent.driverKind || 'custom-acp',
    isCustom: Boolean(agent.isCustom),
    kind: agent.kind,
    provider: agent.provider,
    protocol: agent.protocol,
    binary: agent.binary ?? null,
    command: agent.isCustom ? agent.command : undefined,
    args: agent.isCustom ? agent.args : undefined,
    defaultMode: agent.defaultMode || 'read-only',
    profileIsolation: agent.profileIsolation || 'default',
    profileDir: agent.profileDir || null,
    authStatus: agent.authStatus || 'unknown',
    accountLabel: agent.accountLabel ?? null,
    supportsLogin: Boolean(agent.supportsLogin),
    loginMode: agent.loginMode ?? null,
    binarySource: agent.binarySource ?? null,
    managedVersion: agent.managedVersion ?? null,
    nativeAcp: Boolean(agent.nativeAcp),
    canExecute: Boolean(agent.canExecute),
    enabled: Boolean(agent.enabled),
    capabilities: agent.capabilities,
    protocolVersion: agent.protocolVersion ?? null,
    agentInfo: agent.agentInfo ?? null,
    probedAt: agent.probedAt ?? null,
    modes: agent.modes ?? [],
    configOptions: agent.configOptions ?? [],
    availableModels: agent.availableModels ?? [],
    defaultModel: agent.defaultModel ?? null,
    selectedModel: agent.selectedModel ?? null,
    selectedConfig: agent.selectedConfig ?? {},
    availableCommands: agent.availableCommands ?? [],
  };
}
