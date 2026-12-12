export function registerConversationsIpc({
  handle,
  store,
  evictWarmAcpSession,
  stopAndDeleteConversation,
  canonicalDir,
  activeDirectConversations,
  turnQueue,
  cancelRun,
  isWorkflowRunning = null,
}) {
  handle('conversations:set_modes', (conversationId, modes = {}) => {
    if (typeof conversationId !== 'string' || !conversationId) throw new Error('Invalid conversationId');
    return store.setConversationModes(conversationId, modes && typeof modes === 'object' ? modes : {});
  });
  handle('conversations:rename', (conversationId, title) => {
    if (typeof conversationId !== 'string' || !conversationId) throw new Error('Invalid conversationId');
    return store.renameConversation(conversationId, title);
  });
  handle('conversations:delete', conversationId => stopAndDeleteConversation(conversationId));
  handle('conversations:rollback', (conversationId, messageId, inclusive = true) => {
    if (typeof conversationId !== 'string' || !conversationId) throw new Error('Invalid conversationId');
    if (typeof messageId !== 'string' || !messageId) throw new Error('Invalid messageId');
    evictWarmAcpSession(conversationId);
    return store.rollbackMessages(conversationId, messageId, { inclusive: inclusive !== false });
  });
  handle('conversations:fork', (conversationId, upToMessageId = null, title = null) => {
    if (typeof conversationId !== 'string' || !conversationId) throw new Error('Invalid conversationId');
    return store.forkConversation(
      conversationId,
      typeof upToMessageId === 'string' && upToMessageId ? upToMessageId : null,
      typeof title === 'string' && title.trim() ? title.trim() : null,
    );
  });
  handle('conversations:compact', (conversationId, opts = {}) => {
    if (typeof conversationId !== 'string' || !conversationId) throw new Error('Invalid conversationId');
    evictWarmAcpSession(conversationId);
    return store.compactConversation(conversationId, opts && typeof opts === 'object' ? opts : {});
  });
  handle('runs:history', () => store.history({
    includeEvents: false,
    includeWorkspaces: false,
    includeUsage: false,
  }).map(rec => ({
    ...rec,
    projectRoot: rec.projectRoot ? canonicalDir(rec.projectRoot) : null,
    isReplying: activeDirectConversations.has(rec.id),
    workflowRunning: Boolean(rec.runId && isWorkflowRunning?.(rec.runId)),
    execution: turnQueue.getExecutionState(rec.id),
  })));
  handle('runs:get', runId => {
    if (typeof runId !== 'string' || !runId) throw new Error('Invalid runId');
    const run = store.getRun(runId);
    return {
      ...run,
      workflowRunning: Boolean(isWorkflowRunning?.(runId)),
      execution: run.conversationId ? turnQueue.getExecutionState(run.conversationId) : null,
    };
  });
  handle('runs:cancel', runId => {
    if (typeof runId !== 'string' || !runId) throw new Error('Invalid runId');
    return cancelRun(runId);
  });
}
