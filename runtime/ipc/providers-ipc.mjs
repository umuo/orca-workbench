import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';

export function registerProvidersIpc({
  handle,
  listAgents,
  scheduleAntigravityLabelSync,
  publicAgentSummary,
  probe,
  defaultProviderRegistry,
  antigravityAuthManager,
  antigravityInstaller,
  resolveManagedAntigravityBinary,
  findBinaryInPath,
  buildAgentLoginSpec,
  signOutAgentProfile,
  shutdownAllWarmAcpSessions,
  emitRuntimeEvent,
  shell,
}) {
  handle('agents:list', async () => {
    const all = await listAgents({ fresh: true });
    scheduleAntigravityLabelSync(all);
    return all.map(publicAgentSummary);
  });
  handle('agents:probe', probe);
  handle('providers:builtin_catalog', async () => defaultProviderRegistry.listBuiltInCatalog());
  handle('providers:add_builtin', async id => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid provider id');
    const added = await defaultProviderRegistry.addBuiltInInstance(id.trim());
    return publicAgentSummary(added);
  });
  handle('providers:add_driver_instance', async spec => {
    const added = await defaultProviderRegistry.addDriverInstance(spec && typeof spec === 'object' ? spec : {});
    return publicAgentSummary(added);
  });
  handle('providers:auth_start', async id => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid provider id');
    const instance = await defaultProviderRegistry.getInstance(id.trim());
    if (!instance) throw new Error(`未找到 ACP 实例：${id}`);
    if (!instance.binary) {
      throw new Error('未检测到 agy CLI 可执行文件，请先点击「一键安装 agy CLI」。');
    }
    return antigravityAuthManager.startLogin(instance, {
      onUpdate: async flowState => {
        if (flowState.phase === 'awaiting_code' && flowState.urlJustCaptured && flowState.authorizationUrl) {
          shell.openExternal(flowState.authorizationUrl).catch(() => {});
        }
        if (flowState.phase === 'succeeded') {
          if (flowState.accountLabel) {
            try {
              await defaultProviderRegistry.setAccountLabel(instance.id, flowState.accountLabel);
            } catch {}
          }
          emitRuntimeEvent({
            schemaVersion: 1,
            eventId: randomUUID(),
            type: 'provider.auth_flow',
            payload: flowState,
            timestamp: new Date().toISOString(),
          });
          void probe(instance.id)
            .then(() => {
              emitRuntimeEvent({
                schemaVersion: 1,
                eventId: randomUUID(),
                type: 'provider.updated',
                instanceId: instance.id,
                probed: true,
                accountLabel: flowState.accountLabel ?? null,
                timestamp: new Date().toISOString(),
              });
            })
            .catch(() => {
              emitRuntimeEvent({
                schemaVersion: 1,
                eventId: randomUUID(),
                type: 'provider.updated',
                instanceId: instance.id,
                probed: false,
                accountLabel: flowState.accountLabel ?? null,
                timestamp: new Date().toISOString(),
              });
            });
          return;
        }
        emitRuntimeEvent({
          schemaVersion: 1,
          eventId: randomUUID(),
          type: 'provider.auth_flow',
          payload: flowState,
          timestamp: new Date().toISOString(),
        });
      },
    });
  });
  handle('providers:auth_submit', (id, code) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid provider id');
    return antigravityAuthManager.submitCode(id.trim(), code);
  });
  handle('providers:auth_cancel', id => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid provider id');
    return antigravityAuthManager.cancelLogin(id.trim());
  });
  handle('providers:auth_status', () => antigravityAuthManager.listFlows());
  handle('providers:open_url', async url => {
    let parsed;
    try {
      parsed = new URL(String(url || '').trim());
    } catch {
      throw new Error('无效的登录链接');
    }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'accounts.google.com') {
      throw new Error('出于安全限制，仅允许打开 accounts.google.com 官方授权页面。');
    }
    await shell.openExternal(parsed.toString());
    return { ok: true };
  });
  handle('providers:install_cli', async driverId => {
    const target = typeof driverId === 'string' && driverId.trim() ? driverId.trim() : 'antigravity';
    if (target !== 'antigravity' && target !== 'antigravity-acp') {
      throw new Error(`暂不支持自动安装 ${target} CLI`);
    }
    const res = await antigravityInstaller.install({
      onUpdate: installState => {
        emitRuntimeEvent({
          schemaVersion: 1,
          eventId: randomUUID(),
          type: 'provider.install',
          payload: installState,
          timestamp: new Date().toISOString(),
        });
      },
    });
    if (res.phase === 'installed') {
      emitRuntimeEvent({
        schemaVersion: 1,
        eventId: randomUUID(),
        type: 'provider.updated',
        instanceId: null,
        timestamp: new Date().toISOString(),
      });
    }
    return res;
  });
  handle('providers:install_cli_cancel', () => antigravityInstaller.cancel());
  handle('providers:install_cli_status', async () => ({
    ...antigravityInstaller.getState(),
    managed: resolveManagedAntigravityBinary(),
    systemBinary: await findBinaryInPath('agy'),
  }));
  handle('providers:login', async id => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid provider id');
    const instance = await defaultProviderRegistry.getInstance(id.trim());
    if (!instance) throw new Error(`未找到 ACP 实例：${id}`);
    const loginSpec = buildAgentLoginSpec(instance);
    if (!loginSpec) {
      throw new Error(`${instance.name} 暂不支持一键登录，请使用独立命令行完成认证。`);
    }
    for (const dir of loginSpec.ensureDirs || []) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    return {
      ok: true,
      launched: false,
      id: instance.id,
      name: instance.name,
      displayCommand: loginSpec.displayCommand,
      profileDir: instance.profileDir || null,
    };
  });
  handle('providers:logout', async id => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid provider id');
    const cleanId = id.trim();
    antigravityAuthManager.cancelLogin(cleanId);
    const instance = await defaultProviderRegistry.getInstance(cleanId);
    if (!instance) throw new Error(`未找到 ACP 实例：${id}`);
    await signOutAgentProfile(instance);
    const updated = await defaultProviderRegistry.clearProbeCache(instance.id);
    return updated ? publicAgentSummary(updated) : null;
  });
  handle('providers:save_custom', async config => {
    const saved = await defaultProviderRegistry.saveCustomInstance(config);
    return publicAgentSummary(saved);
  });
  handle('providers:delete_custom', id => defaultProviderRegistry.deleteCustomInstance(id));
  handle('providers:set_enabled', async (id, enabled) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid provider id');
    const updated = await defaultProviderRegistry.setBuiltInEnabled(id.trim(), Boolean(enabled));
    return publicAgentSummary(updated);
  });
  handle('providers:set_model', async (id, modelId) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid provider id');
    const updated = await defaultProviderRegistry.setSelectedModel(id.trim(), typeof modelId === 'string' ? modelId : '');
    shutdownAllWarmAcpSessions();
    return publicAgentSummary(updated);
  });
  handle('providers:set_config', async (id, configId, value) => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('Invalid provider id');
    if (typeof configId !== 'string' || !configId.trim()) throw new Error('Invalid config id');
    const updated = await defaultProviderRegistry.setSelectedConfig(id.trim(), configId.trim(), typeof value === 'string' ? value : '');
    shutdownAllWarmAcpSessions();
    return publicAgentSummary(updated);
  });
}
