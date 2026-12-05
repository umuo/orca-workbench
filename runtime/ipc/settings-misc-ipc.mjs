export function registerSettingsMiscIpc({
  handle,
  store,
  defaultAcpComplianceGuard,
  logger,
  notificationCoordinator,
  getActiveProjectRoot,
}) {
  handle('compliance:status', () => defaultAcpComplianceGuard.getStatus());
  handle('compliance:reset_circuit', agentId => {
    defaultAcpComplianceGuard.resetCircuit(typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null);
    return defaultAcpComplianceGuard.getStatus();
  });
  handle('diagnostics:logs', limit => logger.readRecent(limit));
  handle('notifications:state', () => notificationCoordinator.getState());
  handle('search:workspace', ({ query = '', projectRoot = null, limit = 30 } = {}) => {
    const scopeRoot = projectRoot === undefined ? getActiveProjectRoot?.() : projectRoot;
    return store.searchWorkspaceContent(query, { projectRoot: scopeRoot, limit });
  });
  handle('templates:list', () => store.listTaskTemplates());
  handle('templates:save', template => store.saveTaskTemplate(template));
  handle('templates:delete', templateId => store.deleteTaskTemplate(templateId));
}
