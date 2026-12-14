const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  // Agents, Custom ACP Providers & Roles
  listAgents: () => ipcRenderer.invoke('agents:list'),
  probe: id => ipcRenderer.invoke('agents:probe', id),
  listBuiltInAgentCatalog: () => ipcRenderer.invoke('providers:builtin_catalog'),
  addBuiltInAgent: id => ipcRenderer.invoke('providers:add_builtin', id),
  addDriverAgent: spec => ipcRenderer.invoke('providers:add_driver_instance', spec),
  loginAgent: id => ipcRenderer.invoke('providers:login', id),
  startAgentLogin: id => ipcRenderer.invoke('providers:auth_start', id),
  submitAgentLoginCode: (id, code) => ipcRenderer.invoke('providers:auth_submit', id, code),
  cancelAgentLogin: id => ipcRenderer.invoke('providers:auth_cancel', id),
  getAgentLoginFlows: () => ipcRenderer.invoke('providers:auth_status'),
  openExternalAuthUrl: url => ipcRenderer.invoke('providers:open_url', url),
  installProviderCli: driverId => ipcRenderer.invoke('providers:install_cli', driverId),
  cancelProviderCliInstall: () => ipcRenderer.invoke('providers:install_cli_cancel'),
  getProviderCliStatus: () => ipcRenderer.invoke('providers:install_cli_status'),
  logoutAgent: id => ipcRenderer.invoke('providers:logout', id),
  saveCustomAgent: config => ipcRenderer.invoke('providers:save_custom', config),
  deleteCustomAgent: id => ipcRenderer.invoke('providers:delete_custom', id),
  setProviderEnabled: (id, enabled) => ipcRenderer.invoke('providers:set_enabled', id, enabled),
  setProviderModel: (id, modelId) => ipcRenderer.invoke('providers:set_model', id, modelId),
  setProviderConfig: (id, configId, value) => ipcRenderer.invoke('providers:set_config', id, configId, value),
  listSkills: () => ipcRenderer.invoke('skills:list'),
  readSkill: skillId => ipcRenderer.invoke('skills:read', skillId),
  listPlugins: () => ipcRenderer.invoke('plugins:list'),
  rescanPlugins: () => ipcRenderer.invoke('plugins:rescan'),
  setPluginEnabled: (pluginId, enabled, sourcePath = null) => ipcRenderer.invoke('plugins:set_enabled', pluginId, enabled, sourcePath),
  executePluginCommand: payload => ipcRenderer.invoke('plugins:execute', payload),
  onPluginsChanged: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('plugins:changed', listener);
    return () => ipcRenderer.removeListener('plugins:changed', listener);
  },
  listRoles: () => ipcRenderer.invoke('roles:list'),
  saveRole: role => ipcRenderer.invoke('roles:save', role),
  createRole: role => ipcRenderer.invoke('roles:create', role),
  deleteRole: id => ipcRenderer.invoke('roles:delete', id),
  resetRole: id => ipcRenderer.invoke('roles:reset', id),
  getRoleMeta: () => ipcRenderer.invoke('roles:meta'),
  exportRoles: ids => ipcRenderer.invoke('roles:export', ids),
  pickRoleImport: () => ipcRenderer.invoke('roles:import-pick'),
  applyRoleImport: (token, opts) => ipcRenderer.invoke('roles:import-apply', token, opts),
  readLogs: limit => ipcRenderer.invoke('diagnostics:logs', limit),

  // Project / Workspace, File Diffs, Tree & Test Runner
  pickProject: opts => ipcRenderer.invoke('project:pick', opts),
  selectRecentProject: (dirPath, opts) => ipcRenderer.invoke('project:select_recent', dirPath, opts),
  removeRecentProject: dirPath => ipcRenderer.invoke('project:remove_recent', dirPath),
  updateProject: payload => ipcRenderer.invoke('project:update', payload),
  removeProject: payload => ipcRenderer.invoke('project:remove', payload),
  canTrashProject: dirPath => ipcRenderer.invoke('project:can_trash', dirPath),
  openProjectInFinder: dirPath => ipcRenderer.invoke('project:open_in_finder', dirPath),
  getDefaultParentDir: () => ipcRenderer.invoke('project:default_parent_dir'),
  pickProjectParentDir: defaultPath => ipcRenderer.invoke('project:pick_parent_dir', defaultPath),
  createLocalProject: payload => ipcRenderer.invoke('project:create', payload),
  cloneRemoteRepo: payload => ipcRenderer.invoke('project:clone', payload),
  cancelCloneRemoteRepo: () => ipcRenderer.invoke('project:clone_cancel'),
  setConversationProject: (conversationId, dirPath) => ipcRenderer.invoke('conversations:set_project', conversationId, dirPath),
  onProjectCloneProgress: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('project:clone_progress', listener);
    return () => ipcRenderer.removeListener('project:clone_progress', listener);
  },
  inspectProject: () => ipcRenderer.invoke('project:inspect'),
  projectChanges: () => ipcRenderer.invoke('project:changes'),
  projectFileDiff: (filePath, opts) => ipcRenderer.invoke('project:file_diff', filePath, opts),
  applyProjectHunk: payload => ipcRenderer.invoke('project:apply_hunk', payload),
  listProjectWorktrees: () => ipcRenderer.invoke('project:worktrees_list'),
  removeProjectWorktree: worktreePath => ipcRenderer.invoke('project:worktrees_remove', worktreePath),
  stageProjectFiles: paths => ipcRenderer.invoke('project:stage', paths),
  unstageProjectFiles: paths => ipcRenderer.invoke('project:unstage', paths),
  discardProjectFile: filePath => ipcRenderer.invoke('project:discard', filePath),
  commitProjectChanges: message => ipcRenderer.invoke('project:commit', message),
  switchProjectBranch: payload => ipcRenderer.invoke('project:switch_branch', payload),
  pushProjectBranch: payload => ipcRenderer.invoke('project:push_explicit', payload),
  generateCommitMessage: opts => ipcRenderer.invoke('project:generate_commit_msg', opts),
  projectTree: relDir => ipcRenderer.invoke('project:tree', relDir),
  projectReadFile: relPath => ipcRenderer.invoke('project:read_file', relPath),
  searchProjectFiles: query => ipcRenderer.invoke('project:search_files', query),
  pickAttachments: () => ipcRenderer.invoke('attachments:pick'),
  stageAttachmentBytes: payload => ipcRenderer.invoke('attachments:stage_bytes', payload),
  cleanupWorktrees: runId => ipcRenderer.invoke('workspace:cleanup', runId),
  runWorkspaceTests: opts => ipcRenderer.invoke('workspace:run_tests', opts),
  onWorkspaceChanged: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('workspace:changed', listener);
    return () => ipcRenderer.removeListener('workspace:changed', listener);
  },
  onMenuCommand: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, command) => callback(command);
    ipcRenderer.on('menu:command', listener);
    return () => ipcRenderer.removeListener('menu:command', listener);
  },

  // Supervisor Model Settings
  modelSettings: () => ipcRenderer.invoke('model:read'),
  saveModel: payload => ipcRenderer.invoke('model:save', payload),
  clearModelKey: provider => ipcRenderer.invoke('model:clear_key', provider),
  listModels: options => ipcRenderer.invoke('model:list', options),
  modelCatalog: options => ipcRenderer.invoke('model:catalog', options),
  testModel: () => ipcRenderer.invoke('model:test'),

  // App Settings (Codex Desktop–style full settings)
  readSettings: () => ipcRenderer.invoke('settings:read'),
  saveSettings: patch => ipcRenderer.invoke('settings:save', patch),
  resetSettings: () => ipcRenderer.invoke('settings:reset'),
  pickWorktreeDir: () => ipcRenderer.invoke('settings:pick_worktree_dir'),
  runtimeMeta: () => ipcRenderer.invoke('settings:meta'),
  getComplianceStatus: () => ipcRenderer.invoke('compliance:status'),
  resetComplianceCircuit: agentId => ipcRenderer.invoke('compliance:reset_circuit', agentId),

  // Conversations, Runs, Multi-Turn & Orchestration
  history: () => ipcRenderer.invoke('runs:history'),
  setConversationModes: (conversationId, modes) => ipcRenderer.invoke('conversations:set_modes', conversationId, modes),
  renameConversation: (conversationId, title) => ipcRenderer.invoke('conversations:rename', conversationId, title),
  deleteConversation: conversationId => ipcRenderer.invoke('conversations:delete', conversationId),
  rollbackConversation: (conversationId, messageId, inclusive) =>
    ipcRenderer.invoke('conversations:rollback', conversationId, messageId, inclusive),
  forkConversation: (conversationId, upToMessageId, title) =>
    ipcRenderer.invoke('conversations:fork', conversationId, upToMessageId, title),
  compactConversation: (conversationId, opts) =>
    ipcRenderer.invoke('conversations:compact', conversationId, opts),
  getRun: runId => ipcRenderer.invoke('runs:get', runId),
  allocate: (goal, team, request, conversation, mentions, executionMode, extra) =>
    ipcRenderer.invoke('agents:allocate', goal, team, request, conversation, mentions, executionMode, extra),
  sendFollowUp: (runId, text, team, mentions, executionMode, extra) =>
    ipcRenderer.invoke('runs:message', runId, text, team, mentions, executionMode, extra),
  startAutoWorkflow: (runId, teamIds) => ipcRenderer.invoke('runs:auto', runId, teamIds),
  cancelRun: runId => ipcRenderer.invoke('runs:cancel', runId),
  getQueueState: conversationId => ipcRenderer.invoke('queue:get', conversationId),
  enqueueMessage: payload => ipcRenderer.invoke('queue:enqueue', payload),
  updateQueuedMessage: (conversationId, itemId, content) =>
    ipcRenderer.invoke('queue:update', conversationId, itemId, content),
  removeQueuedMessage: (conversationId, itemId) =>
    ipcRenderer.invoke('queue:remove', conversationId, itemId),
  reorderQueuedMessage: (conversationId, itemId, opts) =>
    ipcRenderer.invoke('queue:reorder', conversationId, itemId, opts),
  resumeQueue: conversationId => ipcRenderer.invoke('queue:resume', conversationId),
  promoteQueuedToSteer: payload => ipcRenderer.invoke('queue:promote_to_steer', payload),
  steerConversation: payload => ipcRenderer.invoke('conversations:steer', payload),
  stopConversation: conversationId => ipcRenderer.invoke('conversations:stop', conversationId),
  getMainQuotaWaitStates: () => ipcRenderer.invoke('quota:main_wait_state'),
  cancelMainQuotaWait: payload => ipcRenderer.invoke('conversations:cancel_quota_wait', payload),

  // Task operations
  dispatch: (id, idempotencyKey) => ipcRenderer.invoke('tasks:dispatch', id, idempotencyKey),
  dispatchParallel: runId => ipcRenderer.invoke('tasks:dispatch_parallel', runId),
  cancel: id => ipcRenderer.invoke('tasks:cancel', id),
  retry: (id, expectedVersion, opts) => ipcRenderer.invoke('tasks:retry', id, expectedVersion, opts),
  status: ids => ipcRenderer.invoke('tasks:status', ids),
  getTaskSnapshot: opts => ipcRenderer.invoke('tasks:snapshot', opts),
  requestReview: (runId, options) => ipcRenderer.invoke('tasks:review', runId, options),
  evaluateReview: reviewTaskId => ipcRenderer.invoke('tasks:evaluate_review', reviewTaskId),
  requestMerge: (runId, targetBranch) => ipcRenderer.invoke('tasks:merge', runId, targetBranch),
  answerTaskQuestion: payload => ipcRenderer.invoke('tasks:answer_question', payload),
  getTaskControlState: payload => ipcRenderer.invoke('tasks:control_state', payload),
  sendTaskFollowup: payload => ipcRenderer.invoke('tasks:send_followup', payload),
  pauseTask: payload => ipcRenderer.invoke('tasks:pause', payload),
  resumeTask: payload => ipcRenderer.invoke('tasks:resume', payload),

  // Approvals, Deliveries & Event Replay
  resolveApproval: (approvalId, decision, actionDigest) =>
    ipcRenderer.invoke('approval:resolve', approvalId, decision, actionDigest),
  ensureDelivery: (runId, opts) =>
    ipcRenderer.invoke('delivery:ensure', runId, opts),
  acceptDelivery: payload =>
    ipcRenderer.invoke('delivery:accept', payload),
  requestDeliveryChanges: payload =>
    ipcRenderer.invoke('delivery:request_changes', payload),
  listWorkDeliveries: workId =>
    ipcRenderer.invoke('delivery:list_work', workId),
  pauseWorkflow: workId => ipcRenderer.invoke('workflow:pause', workId),
  resumeWorkflow: workId => ipcRenderer.invoke('workflow:resume', workId),
  retryWorkflowVerification: workId => ipcRenderer.invoke('workflow:retry_verify', workId),
  addWorkflowGuidance: payload => ipcRenderer.invoke('workflow:add_guidance', payload),
  stopWorkflow: (workId, reason) => ipcRenderer.invoke('workflow:stop', { workId, reason }),
  listDuoPresets: () => ipcRenderer.invoke('duo:presets'),
  listWorkflowHandoffs: workId => ipcRenderer.invoke('workflow:handoffs', workId),
  replayEvents: (runId, afterSeq, limit, options) =>
    ipcRenderer.invoke('events:replay', runId, afterSeq, limit, options),

  // Global Command Palette Search & Task Templates (Stages 3 & 4)
  searchWorkspace: payload => ipcRenderer.invoke('search:workspace', payload),
  listTaskTemplates: () => ipcRenderer.invoke('templates:list'),
  saveTaskTemplate: template => ipcRenderer.invoke('templates:save', template),
  deleteTaskTemplate: templateId => ipcRenderer.invoke('templates:delete', templateId),

  // PR & CI Delivery Workbench (Phase 2)
  getPrStatus: () => ipcRenderer.invoke('git:pr_status'),
  createPullRequest: payload => ipcRenderer.invoke('git:pr_create', payload),
  getPrFailedCiLogs: payload => ipcRenderer.invoke('git:pr_failed_logs', payload),
  openExternalUrl: url => ipcRenderer.invoke('git:open_external_url', url),

  // Project Memory & Rules + Scheduled Tasks (P1.2 / P1.3)
  listProjectMemory: opts => ipcRenderer.invoke('memory:list', opts),
  saveProjectMemory: entry => ipcRenderer.invoke('memory:save', entry),
  deleteProjectMemory: id => ipcRenderer.invoke('memory:delete', id),
  toggleProjectMemory: payload => ipcRenderer.invoke('memory:toggle', payload),
  listScheduledTasks: opts => ipcRenderer.invoke('scheduler:list', opts),
  validateCronExpr: expr => ipcRenderer.invoke('scheduler:validate_cron', expr),
  saveScheduledTask: task => ipcRenderer.invoke('scheduler:save', task),
  deleteScheduledTask: id => ipcRenderer.invoke('scheduler:delete', id),
  toggleScheduledTask: payload => ipcRenderer.invoke('scheduler:toggle', payload),
  runScheduledTaskNow: id => ipcRenderer.invoke('scheduler:run_now', id),
  onAutomationUpdated: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('automation:updated', listener);
    return () => ipcRenderer.removeListener('automation:updated', listener);
  },

  // Usage Analytics, Read-Only Account Quota & Secret-Redacted Markdown Export
  getUsageAnalytics: opts => ipcRenderer.invoke('analytics:summary', opts),
  getAccountQuotas: () => ipcRenderer.invoke('quota:status'),
  queryAccountQuota: providerId => ipcRenderer.invoke('quota:query', { providerId }),
  exportConversationMarkdown: opts => ipcRenderer.invoke('export:conversation_markdown', opts),

  // Embedded Project Terminal & Scripts (P0)
  listTerminals: () => ipcRenderer.invoke('terminal:list'),
  listProjectScripts: () => ipcRenderer.invoke('terminal:scripts'),
  createTerminal: opts => ipcRenderer.invoke('terminal:create', opts),
  writeTerminal: payload => ipcRenderer.invoke('terminal:write', payload),
  resizeTerminal: payload => ipcRenderer.invoke('terminal:resize', payload),
  killTerminal: sessionId => ipcRenderer.invoke('terminal:kill', sessionId),
  getTerminalScrollback: sessionId => ipcRenderer.invoke('terminal:scrollback', sessionId),
  getTerminalTail: payload => ipcRenderer.invoke('terminal:tail', payload),
  onTerminalData: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('terminal:data', listener);
    return () => ipcRenderer.removeListener('terminal:data', listener);
  },
  onTerminalExit: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('terminal:exit', listener);
    return () => ipcRenderer.removeListener('terminal:exit', listener);
  },

  // Notifications & Real-time event stream push from main process
  getNotificationState: () => ipcRenderer.invoke('notifications:state'),
  onNotificationNavigate: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('notification:navigate', listener);
    return () => ipcRenderer.removeListener('notification:navigate', listener);
  },
  onRuntimeEvent: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('runtime:event', listener);
    return () => ipcRenderer.removeListener('runtime:event', listener);
  },
});
