import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, protocol, screen, shell } from 'electron';
import { existsSync, realpathSync, statSync, watch } from 'node:fs';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ModelSettings } from './runtime/model-settings.mjs';
import { AppSettings, BUILTIN_DUO_PRESETS, sanitizeDuoPresets, toRuntimePolicy } from './runtime/app-settings.mjs';
import { TaskStore } from './runtime/task-store.mjs';
import { Orchestrator } from './runtime/orchestrator.mjs';
import { TurnQueueCoordinator } from './runtime/turn-queue.mjs';
import { isDuoWorkflowMode, WORKFLOW_MODE_DUO } from './runtime/duo-workflow.mjs';
import { getActiveWorkerCount, shutdownAllWorkers, sessionPermissionGrants } from './runtime/executor.mjs';
import { evictWarmAcpSession, shutdownAllWarmAcpSessions } from './runtime/acp-supervisor.mjs';
import { prewarmMastraWorker, shutdownMastraWorker } from './runtime/mastra-worker-host.mjs';
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_INTERACTION_MODE,
  normalizeRuntimeMode,
  normalizeInteractionMode,
  normalizeApprovalDecision,
  resolveAutopilotEnabled,
} from './runtime/permission-policy.mjs';
import {
  inspectRepository,
  getWorkingTreeChanges,
  getWorkingTreeFileDiff,
  stageWorkingTreeFiles,
  unstageWorkingTreeFiles,
  discardWorkingTreeFile,
  commitWorkingTree,
  switchOrCreateGitBranch,
  pushCurrentBranchExplicit,
  buildFallbackCommitMessage,
  listProjectTree,
  readSafeProjectFile,
  searchProjectFiles,
  invalidateProjectFileCache,
  cleanupCompletedWorktrees,
  createLocalProject,
  cloneRemoteRepository,
} from './runtime/workspace.mjs';
import { createNotificationCoordinator } from './runtime/notifications.mjs';
import { createTerminalManager } from './runtime/terminal.mjs';
import { registerTerminalIpc } from './runtime/ipc/terminal-ipc.mjs';
import { registerGitPrIpc } from './runtime/ipc/git-pr-ipc.mjs';
import { createTaskScheduler } from './runtime/scheduler.mjs';
import { registerAutomationIpc } from './runtime/ipc/automation-ipc.mjs';
import { registerAnalyticsIpc } from './runtime/ipc/analytics-ipc.mjs';
import { runWorkspaceTests } from './runtime/test-runner.mjs';
import { extractMentionsFromText, resolveMentions, ROLE_CAPABILITIES, ROLE_IMPORT_MAX_BYTES, parseRoleExport } from './runtime/roles.mjs';
import { discoverSkills, loadSkillBody } from './runtime/skills.mjs';
import { PluginRegistry } from './runtime/plugins/registry.mjs';
import { logger } from './runtime/logger.mjs';
import { formatUserError } from './runtime/errors.mjs';
import { listAgents, publicAgentSummary, defaultProviderRegistry } from './agents.mjs';
import {
  hydrateMacGuiPath,
  hydrateMacGuiProxy,
  resolveUnpackedPath,
  findBinaryInPath,
  buildAgentLoginSpec,
  signOutAgentProfile,
} from './runtime/providers/drivers.mjs';
import {
  AntigravityAuthManager,
  AntigravityCliInstaller,
  resolveAntigravityAccountLabel,
  resolveManagedAntigravityBinary,
} from './runtime/providers/antigravity-setup.mjs';
import { defaultAcpComplianceGuard } from './runtime/acp-compliance.mjs';
import { probe } from './probe.mjs';

const local = name => fileURLToPath(new URL(name, import.meta.url));

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'sa-plugin',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: false,
      corsEnabled: true,
    },
  },
]);

const isE2E = process.env.SUPER_AGENT_E2E === '1';
if (process.env.SUPER_AGENT_USER_DATA) {
  app.setPath('userData', process.env.SUPER_AGENT_USER_DATA);
} else {
  // Reuse the original Electron profile for existing installations.
  const legacyProfile = path.join(app.getPath('appData'), 'Super Agent');
  if (isExistingDir(legacyProfile)) app.setPath('userData', legacyProfile);
}

const rawDefaultRoot = process.env.SUPER_AGENT_PROJECT_ROOT || fileURLToPath(new URL('.', import.meta.url));
const defaultProjectRoot = rawDefaultRoot.includes('app.asar')
  ? path.dirname(rawDefaultRoot.split('app.asar')[0])
  : rawDefaultRoot;
let activeProjectRoot = defaultProjectRoot;
let mainWin = null;

function isExistingDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

async function loadWindowState(file) {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const width = Math.min(2600, Math.max(920, Number(raw.width) || 1320));
    const height = Math.min(1800, Math.max(600, Number(raw.height) || 840));
    const hasPos = Number.isFinite(raw.x) && Number.isFinite(raw.y);
    if (!hasPos) return { width, height };
    const display = screen.getDisplayMatching({ x: raw.x, y: raw.y, width, height });
    const area = display?.workArea || { x: 0, y: 0, width: 1440, height: 900 };
    const clampedW = Math.min(width, area.width);
    const clampedH = Math.min(height, area.height);
    const x = Math.min(Math.max(raw.x, area.x), area.x + Math.max(0, area.width - clampedW));
    const y = Math.min(Math.max(raw.y, area.y), area.y + Math.max(0, area.height - clampedH));
    return { x, y, width: clampedW, height: clampedH };
  } catch {
    return { width: 1320, height: 840 };
  }
}

async function saveWindowState(file, win) {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
  try {
    const bounds = win.getBounds();
    const tmp = `${file}.${randomUUID()}`;
    await writeFile(tmp, JSON.stringify(bounds, null, 2), { mode: 0o600 });
    await rename(tmp, file);
  } catch {}
}

function present(win) {
  if (win.isMinimized()) win.restore();
  if (!isE2E) {
    win.show();
    if (process.platform === 'darwin') app.focus({ steal: true });
    win.focus();
  }
}

function sendMenuCommand(command) {
  if (mainWin && !mainWin.isDestroyed()) {
    mainWin.webContents.send('menu:command', command);
  }
}

function installNativeMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{
      label: app.name || 'Orca',
      submenu: [
        { role: 'about', label: '关于 Orca' },
        { type: 'separator' },
        {
          label: '设置…',
          accelerator: 'CmdOrCtrl+,',
          click: () => sendMenuCommand('open-settings'),
        },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 Orca' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: '退出 Orca' },
      ],
    }] : []),
    {
      label: '文件',
      submenu: [
        {
          label: '新建对话',
          accelerator: 'CmdOrCtrl+N',
          click: () => sendMenuCommand('new-thread'),
        },
        {
          label: '选择工作空间…',
          accelerator: 'CmdOrCtrl+O',
          click: () => sendMenuCommand('pick-project'),
        },
        { type: 'separator' },
        isMac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '拷贝' },
        { role: 'paste', label: '粘贴' },
        ...(isMac ? [{ role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' }] : []),
        { role: 'delete', label: '删除' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        {
          label: '命令面板与全局搜索…',
          accelerator: 'CmdOrCtrl+K',
          click: () => sendMenuCommand('open-command-palette'),
        },
        { type: 'separator' },
        {
          label: '切换左侧栏',
          accelerator: 'CmdOrCtrl+B',
          click: () => sendMenuCommand('toggle-sidebar'),
        },
        {
          label: '切换右侧检查器',
          accelerator: 'CmdOrCtrl+I',
          click: () => sendMenuCommand('toggle-inspector'),
        },
        {
          label: '切换嵌入式终端',
          accelerator: 'CmdOrCtrl+J',
          click: () => sendMenuCommand('toggle-terminal'),
        },
        { type: 'separator' },
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        ...(isMac ? [{ type: 'separator' }, { role: 'front', label: '前置全部窗口' }] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function openWindow(windowState = {}, windowStateFile = null) {
  const win = new BrowserWindow({
    title: 'Orca',
    show: false,
    x: windowState.x,
    y: windowState.y,
    width: windowState.width || 1320,
    height: windowState.height || 840,
    minWidth: 920,
    minHeight: 600,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 18 } : undefined,
    webPreferences: {
      preload: local('./preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('render-process-gone', (_e, details) => {
    logger.error('renderer', 'Renderer process gone', { reason: details.reason, exitCode: details.exitCode });
  });
  win.webContents.on('did-fail-load', (_e, code, desc) => {
    logger.error('renderer', 'Renderer failed to load', { code, desc });
  });
  win.once('ready-to-show', () => present(win));
  win.loadFile(local('./ui/index.html'));

  if (windowStateFile) {
    let boundsTimer = null;
    const scheduleSave = () => {
      clearTimeout(boundsTimer);
      boundsTimer = setTimeout(() => { void saveWindowState(windowStateFile, win); }, 350);
    };
    win.on('resize', scheduleSave);
    win.on('move', scheduleSave);
    win.on('close', () => {
      clearTimeout(boundsTimer);
      void saveWindowState(windowStateFile, win);
    });
  }

  win.on('closed', () => {
    if (mainWin === win) mainWin = null;
  });
  mainWin = win;
  return win;
}

if (!isE2E && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) present(win);
  });

  app.whenReady().then(async () => {
    const [pathHydration, proxyHydration] = await Promise.all([
      hydrateMacGuiPath(),
      hydrateMacGuiProxy(),
    ]);
    const userDataDir = app.getPath('userData');
    logger.setFile(path.join(userDataDir, 'logs', 'super-agent.log'));
    logger.info('app', 'Orca starting', {
      version: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      initialPath: pathHydration.initialPath,
      pathHydrated: pathHydration.addedDirs.length > 0,
      addedPathCount: pathHydration.addedDirs.length,
      proxyHydrated: proxyHydration.proxyHydrated,
    });

    process.on('uncaughtException', err => {
      logger.error('process', 'Uncaught exception', { error: err?.stack || err?.message || String(err) });
    });
    process.on('unhandledRejection', reason => {
      logger.error('process', 'Unhandled rejection', { error: reason?.stack || reason?.message || String(reason) });
    });

    installNativeMenu();

    defaultProviderRegistry.setStorageFile(path.join(userDataDir, 'providers.json'));
    const appSettings = new AppSettings(path.join(userDataDir, 'app-settings.json'));
    let currentSettings = await appSettings.load();
    defaultAcpComplianceGuard.configure(currentSettings);

    const CANONICAL_CACHE_TTL_MS = 10000;
    const CANONICAL_CACHE_MAX = 500;
    const canonicalDirCache = new Map();
    function canonicalDir(p) {
      if (typeof p !== 'string' || !p.trim()) return '';
      const trimmed = p.trim();
      const cached = canonicalDirCache.get(trimmed);
      if (cached && Date.now() - cached.ts < CANONICAL_CACHE_TTL_MS) {
        return cached.value;
      }
      let resolved = path.resolve(trimmed);
      try {
        if (existsSync(resolved)) resolved = realpathSync(resolved);
      } catch {}
      const out = resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
      if (canonicalDirCache.size >= CANONICAL_CACHE_MAX) {
        const oldestKey = canonicalDirCache.keys().next().value;
        if (oldestKey !== undefined) canonicalDirCache.delete(oldestKey);
      }
      canonicalDirCache.set(trimmed, { value: out, ts: Date.now() });
      return out;
    }

    if (!process.env.SUPER_AGENT_PROJECT_ROOT && isExistingDir(currentSettings.lastProjectRoot)) {
      activeProjectRoot = canonicalDir(currentSettings.lastProjectRoot);
    } else if (isExistingDir(defaultProjectRoot)) {
      activeProjectRoot = canonicalDir(defaultProjectRoot);
    } else {
      activeProjectRoot = canonicalDir(app.getPath('home'));
    }
    if (activeProjectRoot && isExistingDir(activeProjectRoot) && !(currentSettings.recentProjects || []).includes(activeProjectRoot)) {
      currentSettings = await appSettings.recordRecentProject(activeProjectRoot, { preserveOrder: true });
    }

    const store = new TaskStore(path.join(userDataDir, 'super-agent.sqlite'), {
      policy: toRuntimePolicy(currentSettings),
    });
    const orchestrator = new Orchestrator(store, {
      defaultEnablePermissionBridge: true,
      worktreeBaseDir: currentSettings.worktreeRootMode === 'custom' && currentSettings.customWorktreeDir
        ? currentSettings.customWorktreeDir
        : undefined,
      taskTimeoutMs: currentSettings.taskTimeoutSec * 1000,
      cancelGraceMs: currentSettings.cancelGraceSec * 1000,
      // Role Skills resolve against project/user skills plus enabled plugin skill packs.
      loadSkill: (skillId, projectRoot) => loadSkillBody(skillId, projectRoot || activeProjectRoot, 6000, {
        extraSkills: pluginRegistry.getEnabledSkills(),
      }),
    });
    const settings = new ModelSettings(path.join(userDataDir, 'supervisor.json'));
    let hostVersion = '0.1.0';
    try {
      const pkg = JSON.parse(await readFile(local('./package.json'), 'utf8'));
      if (typeof pkg?.version === 'string' && pkg.version.trim()) hostVersion = pkg.version.trim();
    } catch {}
    const pluginRegistry = new PluginRegistry({
      storageFile: path.join(userDataDir, 'plugins.json'),
      hostVersion,
      bundledPluginsDir: resolveUnpackedPath(local('./plugins')),
      userPluginsDir: path.join(userDataDir, 'plugins'),
      homePluginsDir: path.join(app.getPath('home'), '.super-agent', 'plugins'),
      includeHomePlugins: !isE2E && process.env.SUPER_AGENT_DISABLE_HOME_PLUGINS !== '1',
      store,
    });
    await pluginRegistry.scan(activeProjectRoot);
    protocol.handle('sa-plugin', async request => {
      try {
        const url = new URL(request.url);
        const pluginId = decodeURIComponent(url.hostname || '');
        const relPath = decodeURIComponent(url.pathname || '').replace(/^\/+/, '');
        const asset = pluginRegistry.resolvePluginViewAsset(pluginId, relPath);
        if (!asset) {
          return new Response('Forbidden', { status: 403 });
        }
        const body = await readFile(asset.filePath);
        return new Response(body, {
          status: 200,
          headers: {
            'Content-Type': asset.contentType,
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*',
          },
        });
      } catch {
        return new Response('Not Found', { status: 404 });
      }
    });
    function emitPluginsChanged(snapshot) {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('plugins:changed', snapshot);
      }
    }
    const expected = new URL('./ui/index.html', import.meta.url).href;

    function applyLiveSettings(next) {
      currentSettings = next;
      store.policy = toRuntimePolicy(next);
      defaultAcpComplianceGuard.configure(next);
      orchestrator.worktreeBaseDir = next.worktreeRootMode === 'custom' && next.customWorktreeDir
        ? next.customWorktreeDir
        : undefined;
      orchestrator.taskTimeoutMs = next.taskTimeoutSec * 1000;
      orchestrator.cancelGraceMs = next.cancelGraceSec * 1000;
      notificationCoordinator?.syncDockBadgeNow();
    }

    const activeDirectConversations = new Set();
    function emitConversationReplying(conversationId, replying, runId = null) {
      if (!conversationId || !mainWin || mainWin.isDestroyed()) return;
      mainWin.webContents.send('runtime:event', {
        schemaVersion: 1,
        eventId: randomUUID(),
        type: 'conversation.replying',
        conversationId,
        runId,
        replying: Boolean(replying),
        timestamp: new Date().toISOString(),
      });
    }

    function emitConversationStream(conversationId, payload, runId = null) {
      if (!conversationId || !payload || !mainWin || mainWin.isDestroyed()) return;
      mainWin.webContents.send('runtime:event', {
        schemaVersion: 1,
        eventId: randomUUID(),
        type: 'conversation.stream',
        conversationId,
        runId,
        ...payload,
        timestamp: new Date().toISOString(),
      });
    }

    // Push persisted runtime events directly to renderer for zero-polling UI updates (T09).
    function emitRuntimeEvent(evt) {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('runtime:event', evt);
      }
      try { notificationCoordinator?.handleRuntimeEvent(evt); } catch {}
    }
    store.subscribe(emitRuntimeEvent);

    const reportedTaskResults = new Set();
    store.subscribe(evt => {
      if (evt?.type !== 'task.updated' || evt?.payload?.state !== 'SUCCEEDED' || !evt.taskId) return;
      if (reportedTaskResults.has(evt.taskId)) return;
      queueMicrotask(() => {
        try {
          if (reportedTaskResults.has(evt.taskId)) return;
          const task = store.get(evt.taskId);
          const run = store.getRun(task.runId);
          if (!run?.conversationId) return;
          if (
            !isDuoWorkflowMode(run.workflowMode) &&
            task.kind === 'execute' &&
            typeof task.result === 'string' &&
            task.result.trim() &&
            !run.messages.some(m => m.metadata?.taskId === task.taskId)
          ) {
            reportedTaskResults.add(task.taskId);
            const workLogEvents = (run.events || []).filter(e =>
              e.taskId === task.taskId &&
              ['tool.started', 'tool.finished', 'permission.auto_approved', 'permission.denied', 'approval.resolved'].includes(e.type),
            );
            store.addMessage({
              conversationId: run.conversationId,
              runId: task.runId,
              role: 'assistant',
              content: task.result.trim(),
              metadata: {
                kind: 'task_result',
                taskId: task.taskId,
                planKey: task.planKey,
                agentId: task.agentId,
                agentName: task.agent,
                workLogEvents,
              },
            });
          }
          if (
            !isDuoWorkflowMode(run.workflowMode) &&
            run.status === 'ACTIVE' &&
            run.tasks.length > 0 &&
            run.tasks.every(t => t.state === 'SUCCEEDED') &&
            !run.approvals.some(a => a.decision === 'pending')
          ) {
            store.setRunStatus(run.runId, 'COMPLETED');
          }
        } catch {}
      });
    });

    const pendingDirectApprovals = new Map();
    const terminalManager = createTerminalManager({
      onData: payload => {
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send('terminal:data', payload);
        }
      },
      onExit: payload => {
        if (mainWin && !mainWin.isDestroyed()) {
          mainWin.webContents.send('terminal:exit', payload);
        }
      },
    });
    const emitAutomationUpdated = (detail = {}) => {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('automation:updated', detail);
      }
    };
    const taskScheduler = createTaskScheduler({
      store,
      logger,
      disabled: isE2E,
      onUpdated: detail => emitAutomationUpdated(detail),
      onTriggerTask: async task => {
        const allAgents = await listAgents();
        const team = allAgents.filter(a => a.canExecute).map(a => a.id);
        if (!team.length) {
          throw new Error('没有可用的本地执行 Agent（请先在团队面板检查配置）');
        }
        const targetRoot = task.projectRoot || activeProjectRoot || '';
        const conversation = `conv_${randomUUID()}`;
        const goalText = task.roleId ? `@${task.roleId} ${task.prompt}` : task.prompt;
        const outcome = await executeAllocateTurn({
          goal: goalText,
          team,
          request: `sched_${task.id}_${Date.now()}`,
          conversation,
          mentions: [],
          executionMode: 'auto',
          extra: {
            autopilotMode: Boolean(task.autopilotMode),
            projectRoot: targetRoot,
          },
        });
        return { runId: outcome?.runId || null, conversationId: conversation };
      },
    });
    const notificationCoordinator = createNotificationCoordinator({
      isWindowFocused: () => Boolean(mainWin && !mainWin.isDestroyed() && mainWin.isFocused() && !mainWin.isMinimized()),
      isNotificationSupported: () => Notification.isSupported(),
      isSuppressed: () => isE2E,
      showNotification: ({ title, body, onClick }) => {
        const n = new Notification({ title, body, silent: false });
        n.on('click', () => {
          if (mainWin && !mainWin.isDestroyed()) present(mainWin);
          onClick?.();
        });
        n.show();
      },
      setDockBadge: text => {
        if (process.platform === 'darwin' && app.dock?.setBadge) {
          try { app.dock.setBadge(text); } catch {}
        }
      },
      getSettings: () => currentSettings,
      getAttentionCount: () => store.countPendingAttention() + pendingDirectApprovals.size,
      getRunContext: runId => {
        try {
          const r = store.getRun(runId);
          return { goal: r.goal, conversationId: r.conversationId };
        } catch {
          return {};
        }
      },
      onNavigate: target => {
        if (mainWin && !mainWin.isDestroyed()) {
          present(mainWin);
          mainWin.webContents.send('notification:navigate', target);
        }
      },
    });
    notificationCoordinator.syncDockBadgeNow();
    function clearPendingDirectApprovalsForConversation(conversationId) {
      if (!conversationId) return;
      for (const [approvalId, entry] of pendingDirectApprovals.entries()) {
        if (entry?.approval?.conversationId !== conversationId) continue;
        pendingDirectApprovals.delete(approvalId);
        try { entry.resolve('cancel'); } catch {}
        emitRuntimeEvent({
          schemaVersion: 1,
          eventId: randomUUID(),
          type: 'direct.approval_resolved',
          conversationId,
          payload: { approvalId, decision: 'rejected', rawDecision: 'cancel', grantSession: false, expired: true },
          timestamp: new Date().toISOString(),
        });
      }
    }

    function createDirectPermissionHandler(conversationId) {
      return ({ toolCall, options, evaluation, agentName, agentId }) => new Promise(resolve => {
        const approvalId = `direct-ap-${randomUUID()}`;
        const actionDigest = `direct-${randomUUID()}`;
        const toolTitle = evaluation?.summary || toolCall?.title || toolCall?.toolName || '外部 Agent 操作';
        const approval = {
          id: approvalId,
          runId: null,
          taskId: null,
          conversationId,
          kind: 'acp_permission',
          title: `${agentName || agentId || '主 Agent'} 请求权限：${toolTitle}`,
          description: evaluation?.reason || '主 Agent 请求执行敏感或需确认的操作。',
          actionDigest,
          decision: 'pending',
          isDirect: true,
          payload: {
            toolCall: toolCall || {},
            options: Array.isArray(options) ? options : [],
            category: evaluation?.category || 'other',
            toolKey: evaluation?.toolKey || null,
            summary: toolTitle,
            hardRedline: Boolean(evaluation?.hardRedline),
            reason: evaluation?.reason || null,
          },
          expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          created: new Date().toISOString(),
        };
        pendingDirectApprovals.set(approvalId, { approval, resolve });
        emitRuntimeEvent({
          schemaVersion: 1,
          eventId: randomUUID(),
          type: 'direct.approval_requested',
          conversationId,
          payload: { approval },
          timestamp: new Date().toISOString(),
        });
      });
    }

    function resolveEffectiveConversationModes(conversationId, extra = {}) {
      const convModes = conversationId
        ? store.getConversationModes(conversationId)
        : { runtimeMode: null, interactionMode: null, autopilotMode: null };
      const interactionMode = normalizeInteractionMode(
        extra?.interactionMode ?? convModes.interactionMode ?? currentSettings.defaultInteractionMode,
        DEFAULT_INTERACTION_MODE,
      );
      const autopilotMode = resolveAutopilotEnabled({
        explicit: extra?.autopilotMode,
        conversationModes: convModes,
        policy: currentSettings,
      });
      const runtimeMode = (autopilotMode && interactionMode !== 'plan')
        ? 'full-access'
        : normalizeRuntimeMode(
            extra?.runtimeMode ?? convModes.runtimeMode ?? currentSettings.defaultRuntimeMode,
            DEFAULT_RUNTIME_MODE,
          );
      return { runtimeMode, interactionMode, autopilotMode };
    }

    const stagedAttachmentsDir = path.join(userDataDir, 'staged-attachments');
    const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
    const TEXT_EXT_RE = /\.(?:txt|md|markdown|json|ya?ml|toml|xml|csv|html?|css|scss|less|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|swift|c|cpp|h|hpp|sh|zsh|bash|sql|env|log)$/i;
    const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i;

    async function stageAttachmentBuffer(name, mimeType, buf) {
      if (!Buffer.isBuffer(buf) || buf.length === 0) throw new Error('附件内容为空');
      if (buf.length > MAX_ATTACHMENT_BYTES) throw new Error('单个附件不能超过 10 MB');
      await mkdir(stagedAttachmentsDir, { recursive: true, mode: 0o700 });
      const rawName = path.basename(String(name || 'attachment')).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96) || 'attachment';
      const id = randomUUID();
      const stagedPath = path.join(stagedAttachmentsDir, `${id}-${rawName}`);
      await writeFile(stagedPath, buf, { mode: 0o600 });
      const isImage = Boolean((mimeType && mimeType.startsWith('image/')) || IMAGE_EXT_RE.test(rawName));
      let textExcerpt = null;
      if (!isImage && (TEXT_EXT_RE.test(rawName) || (mimeType && mimeType.startsWith('text/')))) {
        const sliced = buf.subarray(0, 4096).toString('utf8');
        if (!sliced.includes('\u0000')) textExcerpt = sliced;
      }
      return {
        id,
        name: path.basename(String(name || rawName)).slice(0, 120),
        mimeType: typeof mimeType === 'string' && mimeType ? mimeType : (isImage ? 'image/png' : 'application/octet-stream'),
        size: buf.length,
        kind: isImage ? 'image' : 'file',
        stagedPath,
        textExcerpt,
      };
    }

    async function buildTurnAttachmentAndFileContext(extra = {}) {
      const blocks = [];
      const cleanAttachments = [];
      if (Array.isArray(extra?.attachments)) {
        for (const att of extra.attachments.slice(0, 6)) {
          if (!att || typeof att !== 'object') continue;
          const clean = {
            id: String(att.id || randomUUID()),
            name: String(att.name || 'file').slice(0, 120),
            kind: att.kind === 'image' ? 'image' : 'file',
            mimeType: typeof att.mimeType === 'string' ? att.mimeType : 'application/octet-stream',
            size: Number(att.size || 0),
            stagedPath: typeof att.stagedPath === 'string' ? att.stagedPath : null,
          };
          cleanAttachments.push(clean);
          const excerpt = typeof att.textExcerpt === 'string' && att.textExcerpt.trim()
            ? `\n内容片段：\n\`\`\`\n${att.textExcerpt.slice(0, 2400)}\n\`\`\``
            : '';
          blocks.push(`- 附件 [${clean.kind}] ${clean.name} (${clean.size} bytes${clean.stagedPath ? `, stagedPath=${clean.stagedPath}` : ''})${excerpt}`);
        }
      }

      const cleanFileRefs = [];
      if (Array.isArray(extra?.fileReferences)) {
        for (const rel of extra.fileReferences.slice(0, 10)) {
          if (typeof rel !== 'string' || !rel.trim()) continue;
          const relPath = rel.trim().replace(/^@/, '').slice(0, 512);
          cleanFileRefs.push(relPath);
          try {
            const fileData = await readSafeProjectFile(activeProjectRoot, relPath);
            if (fileData?.content && !fileData.binary) {
              blocks.push(`- 引用工作区文件 \`${relPath}\`:\n\`\`\`\n${String(fileData.content).slice(0, 3000)}\n\`\`\``);
            } else {
              blocks.push(`- 引用工作区路径 \`${relPath}\``);
            }
          } catch {
            blocks.push(`- 引用工作区路径 \`${relPath}\``);
          }
        }
      }

      const contextText = blocks.length ? `\n\n【附加文件与工作区上下文】\n${blocks.join('\n')}` : '';
      return { contextText, cleanAttachments, cleanFileRefs };
    }

    let latestCoordinatorMeta = {
      agentId: 'super-agent',
      agentName: '协调 Agent (Orca)',
      driverKind: 'mastra-coordinator',
      supportsLiveDelivery: true,
    };
    async function syncCoordinatorMeta(prefetchedAgents = null) {
      try {
        const desc = await settings.describe({ agents: prefetchedAgents });
        if (desc?.provider === 'acp') {
          const all = Array.isArray(prefetchedAgents) ? prefetchedAgents : await listAgents();
          const spec = String(desc.model || '').trim();
          const rawAgentId = spec.includes('/') ? spec.split('/')[0] : spec;
          const profile = all.find(a => a.id === rawAgentId) || desc.acpAgent || null;
          latestCoordinatorMeta = {
            agentId: profile?.id || rawAgentId || 'acp-coordinator',
            agentName: profile?.name ? `协调 Agent (${profile.name})` : '协调 Agent (ACP)',
            driverKind: profile?.driverKind || 'acp-coordinator',
            supportsLiveDelivery: Boolean(profile?.capabilities?.steering),
          };
        } else {
          latestCoordinatorMeta = {
            agentId: 'super-agent',
            agentName: '协调 Agent (Orca)',
            driverKind: 'mastra-coordinator',
            supportsLiveDelivery: true,
          };
        }
      } catch {}
      return latestCoordinatorMeta;
    }
    await syncCoordinatorMeta();

    const turnQueue = new TurnQueueCoordinator({
      store,
      orchestrator,
      resolveCoordinatorMeta: () => latestCoordinatorMeta,
      emitEvent: emitRuntimeEvent,
      executeTurn: async ({ conversationId, item }) => {
        const allAgents = await listAgents();
        const team = item.team?.length
          ? item.team
          : allAgents.filter(a => a.canExecute).map(a => a.id);
        const convRow = store.db.prepare('SELECT latest_run_id FROM sa_conversations WHERE id=?').get(conversationId);
        let run = null;
        if (convRow?.latest_run_id) {
          try { run = store.getRun(convRow.latest_run_id); } catch {}
        }
        if (run && run.status === 'ACTIVE') {
          const res = await executeFollowUpTurn({
            runId: run.runId,
            text: item.content,
            team,
            mentions: item.mentions || [],
            executionMode: item.executionMode || 'step',
            extra: item.directives || {},
          });
          return { outcome: res?.cancelled ? 'cancelled' : 'succeeded', runId: run.runId };
        }
        const res = await executeAllocateTurn({
          goal: item.content,
          team,
          request: randomUUID(),
          conversation: conversationId,
          mentions: item.mentions || [],
          executionMode: item.executionMode || 'step',
          extra: item.directives || {},
        });
        return { outcome: res?.cancelled ? 'cancelled' : 'succeeded', runId: res?.runId ?? null };
      },
      applyCheckpointSteers: async ({ runId, steers }) => {
        const allAgents = await listAgents();
        const team = allAgents.filter(a => a.canExecute).map(a => a.id);
        const text = steers.map(s => s.content).join('\n');
        const res = await executeFollowUpTurn({
          runId,
          text,
          team,
          mentions: [],
          executionMode: 'step',
          extra: { isSteerCheckpoint: true, checkpointSteers: steers },
        });
        return { outcome: res?.cancelled ? 'cancelled' : 'succeeded', runId };
      },
    });

    function handle(name, callback) {
      ipcMain.handle(name, async (event, ...args) => {
        if (event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== expected) {
          throw new Error('Untrusted sender');
        }
        try {
          return await callback(...args);
        } catch (err) {
          logger.error('ipc', `IPC ${name} failed`, { channel: name, code: err?.code, error: err?.message });
          const friendly = formatUserError(err);
          const wrapped = new Error(friendly);
          if (err?.code) wrapped.code = err.code;
          throw wrapped;
        }
      });
    }

    // Model Settings
    handle('model:read', () => settings.describe());
    handle('model:save', async (payload, model, replaceKey) => {
      const res = typeof payload === 'object' && payload !== null
        ? await settings.save(payload)
        : await settings.save(payload, model, replaceKey === true);
      shutdownAllWarmAcpSessions();
      await syncCoordinatorMeta();
      return res;
    });
    handle('model:clear_key', async provider => {
      const res = await settings.clearKey(provider);
      await syncCoordinatorMeta();
      return res;
    });
    handle('model:list', options => settings.listModels(options && typeof options === 'object' ? options : {}));
    handle('model:catalog', options => settings.listConfiguredModels(options && typeof options === 'object' ? options : {}));
    handle('model:test', () => settings.testConnection());

    // App Settings
    handle('settings:read', () => appSettings.load());
    function emitSettingsUpdated(next) {
      emitRuntimeEvent({
        schemaVersion: 1,
        eventId: randomUUID(),
        type: 'settings.updated',
        payload: {
          autopilotMode: Boolean(next?.autopilotMode),
          autoAcceptDelivery: Boolean(next?.autoAcceptDelivery),
          requireMergeApproval: Boolean(next?.requireMergeApproval),
          defaultRuntimeMode: next?.defaultRuntimeMode || DEFAULT_RUNTIME_MODE,
        },
        timestamp: new Date().toISOString(),
      });
    }

    handle('settings:save', async patch => {
      const next = await appSettings.save(patch);
      applyLiveSettings(next);
      emitSettingsUpdated(next);
      return next;
    });
    handle('settings:reset', async () => {
      const next = await appSettings.reset();
      applyLiveSettings(next);
      emitSettingsUpdated(next);
      return next;
    });
    handle('settings:pick_worktree_dir', async () => {
      const result = await dialog.showOpenDialog(mainWin, {
        title: '选择隔离 Worktree 存放目录',
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: currentSettings.customWorktreeDir || activeProjectRoot,
      });
      if (result.canceled || !result.filePaths?.length) {
        return currentSettings;
      }
      const next = await appSettings.save({
        worktreeRootMode: 'custom',
        customWorktreeDir: result.filePaths[0],
      });
      applyLiveSettings(next);
      return next;
    });
    handle('settings:meta', () => ({
      userDataDir,
      sqlitePath: path.join(userDataDir, 'super-agent.sqlite'),
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      initialPath: pathHydration.initialPath,
      pathHydrated: pathHydration.addedDirs.length > 0,
      proxyHydrated: proxyHydration.proxyHydrated,
    }));
    handle('compliance:status', () => defaultAcpComplianceGuard.getStatus());
    handle('compliance:reset_circuit', agentId => {
      defaultAcpComplianceGuard.resetCircuit(typeof agentId === 'string' && agentId.trim() ? agentId.trim() : null);
      return defaultAcpComplianceGuard.getStatus();
    });

    // Agents, Custom ACP Providers & Roles
    const antigravityAuthManager = new AntigravityAuthManager();
    const antigravityInstaller = new AntigravityCliInstaller();
    const refreshingAccountLabels = new Set();

    function scheduleAntigravityLabelSync(list) {
      for (const item of list) {
        if (
          item?.driverKind === 'antigravity-acp' &&
          item.authStatus === 'signed_in' &&
          !item.accountLabel &&
          item.profileDir &&
          !refreshingAccountLabels.has(item.id)
        ) {
          refreshingAccountLabels.add(item.id);
          void resolveAntigravityAccountLabel(item.profileDir)
            .then(async label => {
              if (label) {
                await defaultProviderRegistry.setAccountLabel(item.id, label);
                emitRuntimeEvent({
                  schemaVersion: 1,
                  eventId: randomUUID(),
                  type: 'provider.updated',
                  instanceId: item.id,
                  accountLabel: label,
                  timestamp: new Date().toISOString(),
                });
              }
            })
            .catch(() => {})
            .finally(() => {
              refreshingAccountLabels.delete(item.id);
            });
        }
      }
    }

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
    handle('skills:list', () => discoverSkills(activeProjectRoot, { extraSkills: pluginRegistry.getEnabledSkills() }));
    handle('skills:read', skillId => {
      if (typeof skillId !== 'string' || !skillId.trim()) throw new Error('Invalid skill id');
      return loadSkillBody(skillId.trim(), activeProjectRoot, 6000, { extraSkills: pluginRegistry.getEnabledSkills() });
    });
    handle('plugins:list', () => pluginRegistry.scan(activeProjectRoot));
    handle('plugins:rescan', async () => {
      const snapshot = await pluginRegistry.scan(activeProjectRoot);
      emitPluginsChanged(snapshot);
      return snapshot;
    });
    handle('plugins:set_enabled', async (pluginId, enabled, sourcePath = null) => {
      const cleanSourcePath = typeof sourcePath === 'string' && sourcePath.trim() ? sourcePath.trim() : null;
      const updated = await pluginRegistry.setEnabled(
        pluginId,
        Boolean(enabled),
        activeProjectRoot,
        cleanSourcePath ? { sourcePath: cleanSourcePath } : {},
      );
      emitPluginsChanged(updated);
      return updated;
    });
    handle('plugins:execute', async (payload = {}) => {
      if (!payload || typeof payload !== 'object') throw new Error('Invalid plugin execution payload');
      const { pluginId, commandId, entryPoint = 'slash', conversationId = null, args = '' } = payload;
      try {
        const result = await pluginRegistry.executeCommand({
          pluginId,
          commandId,
          entryPoint: entryPoint === 'thread_menu' ? 'thread_menu' : 'slash',
          conversationId: typeof conversationId === 'string' && conversationId.trim() ? conversationId.trim() : null,
          args: typeof args === 'string' ? args.slice(0, 4000) : '',
          projectRoot: activeProjectRoot,
          store,
        });
        emitPluginsChanged(await pluginRegistry.scan(activeProjectRoot));
        return result;
      } catch (err) {
        try { emitPluginsChanged(await pluginRegistry.scan(activeProjectRoot)); } catch {}
        throw err;
      }
    });
    handle('diagnostics:logs', limit => logger.readRecent(limit));
    handle('roles:list', () => store.listRoles());
    handle('roles:save', role => store.saveRole(role));
    handle('roles:create', role => store.createRole(role));
    handle('roles:delete', id => store.deleteRole(id));
    handle('roles:reset', id => store.resetRole(id));
    handle('roles:meta', () => ({ capabilities: ROLE_CAPABILITIES }));

    // ----- Role templates: export / import (file contents never round-trip through the renderer) -----
    let pendingRoleImport = null; // { token, doc, fileName, expires }
    const roleImportError = err => {
      if (err?.code === 'INVALID_ROLE_IMPORT') return new Error(`导入失败：${err.reason || '职位模板格式不正确'}`);
      if (err?.roleName) return new Error(`导入失败：职位「${err.roleName}」${formatUserError(err)}`);
      return err;
    };
    handle('roles:export', async ids => {
      const doc = store.exportRoles(Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : null);
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const defaultName = doc.roles.length === 1 ? `orca-role-${doc.roles[0].id}.json` : `orca-roles-${stamp}.json`;
      let filePath = isE2E ? String(process.env.SUPER_AGENT_E2E_ROLE_EXPORT_PATH || '').trim() : '';
      if (!filePath) {
        const result = await dialog.showSaveDialog(mainWin, {
          title: '导出职位模板',
          defaultPath: path.join(app.getPath('downloads'), defaultName),
          filters: [{ name: '职位模板', extensions: ['json'] }],
        });
        if (result.canceled || !result.filePath) return { canceled: true };
        filePath = result.filePath;
      }
      await writeFile(filePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
      return { canceled: false, filePath, count: doc.roles.length };
    });
    handle('roles:import-pick', async () => {
      let filePath = isE2E ? String(process.env.SUPER_AGENT_E2E_ROLE_IMPORT_PATH || '').trim() : '';
      if (!filePath) {
        const result = await dialog.showOpenDialog(mainWin, {
          title: '导入职位模板',
          properties: ['openFile'],
          filters: [{ name: '职位模板', extensions: ['json'] }],
        });
        if (result.canceled || !result.filePaths?.length) return { canceled: true };
        filePath = result.filePaths[0];
      }
      if (statSync(filePath).size > ROLE_IMPORT_MAX_BYTES) throw new Error('导入失败：文件超过 1MB 上限');
      const raw = await readFile(filePath, 'utf8');
      let preview;
      try {
        // Default strategy keeps local roles with the same id (non-destructive).
        preview = store.importRoles(raw, { overwrite: false, dryRun: true });
      } catch (err) {
        throw roleImportError(err);
      }
      // Also preview the "overwrite same id" strategy so the UI can offer it only when it would succeed.
      let replaceable = [];
      let overwriteError = null;
      if (preview.skipped.length) {
        try {
          replaceable = store.importRoles(raw, { overwrite: true, dryRun: true }).replaced;
        } catch (err) {
          overwriteError = roleImportError(err).message.replace(/^导入失败：/, '');
        }
      }
      const agentIds = new Set((await listAgents()).map(a => a.id));
      const nameOf = id => preview.roles.find(r => r.id === id)?.name || id;
      const token = randomUUID();
      pendingRoleImport = { token, doc: parseRoleExport(raw), fileName: path.basename(filePath), expires: Date.now() + 10 * 60_000 };
      return {
        canceled: false,
        token,
        fileName: pendingRoleImport.fileName,
        total: preview.total,
        created: preview.created.map(nameOf),
        revived: preview.revived.map(nameOf),
        skipped: preview.skipped.map(nameOf),
        replaceable: replaceable.map(nameOf),
        overwriteError,
        unknownAgents: preview.roles
          .filter(r => !agentIds.has(r.profileId))
          .map(r => ({ name: r.name, profileId: r.profileId, existing: preview.skipped.includes(r.id) })),
      };
    });
    handle('roles:import-apply', (token, opts) => {
      if (!pendingRoleImport || pendingRoleImport.token !== token || pendingRoleImport.expires < Date.now()) {
        pendingRoleImport = null;
        throw new Error('导入已失效，请重新选择文件。');
      }
      const { doc } = pendingRoleImport;
      pendingRoleImport = null;
      try {
        const summary = store.importRoles(doc, { overwrite: opts?.overwrite === true });
        return {
          roles: store.listRoles(),
          created: summary.created.length,
          revived: summary.revived.length,
          replaced: summary.replaced.length,
          replacedIds: summary.replaced,
          skipped: summary.skipped.length,
        };
      } catch (err) {
        throw roleImportError(err);
      }
    });

    // Live debounced file watcher on activeProjectRoot -> auto-refreshes right Diff panel!
    let fsWatcher = null;
    let watchDebounce = null;
    function watchProjectDir(dirPath) {
      if (fsWatcher) {
        try { fsWatcher.close(); } catch {}
        fsWatcher = null;
      }
      if (!dirPath) return;
      try {
        fsWatcher = watch(dirPath, { persistent: false }, (_eventType, filename) => {
          if (filename && (filename === '.git' || filename === 'node_modules')) return;
          invalidateProjectFileCache(dirPath);
          clearTimeout(watchDebounce);
          watchDebounce = setTimeout(() => {
            if (mainWin && !mainWin.isDestroyed()) {
              mainWin.webContents.send('workspace:changed', { projectRoot: dirPath });
            }
          }, 400);
        });
      } catch {}
    }
    watchProjectDir(activeProjectRoot);

    // Workspace / Project helpers & IPC (OS dialog, local creation, and remote Git clone)
    const authorizedParentDirs = new Set();
    let activeCloneController = null;

    function getDefaultParentDir() {
      const homeDir = app.getPath('home');
      const activeParent = activeProjectRoot ? path.dirname(activeProjectRoot) : '';
      if (activeParent && activeParent !== '/' && activeParent !== activeProjectRoot && isExistingDir(activeParent)) {
        return activeParent;
      }
      const projectsSub = path.join(homeDir, 'Projects');
      if (isExistingDir(projectsSub)) return projectsSub;
      return homeDir;
    }

    function listAllowedProjectDirs() {
      const set = new Set();
      const candidates = [
        ...(currentSettings.recentProjects || []),
        defaultProjectRoot,
        activeProjectRoot,
      ];
      try {
        const convRows = store.db.prepare('SELECT DISTINCT project_root FROM sa_conversations WHERE archived=0 AND project_root IS NOT NULL').all();
        for (const r of convRows) candidates.push(r.project_root);
      } catch {}
      try {
        const runRows = store.db.prepare('SELECT DISTINCT project_root FROM sa_runs WHERE project_root IS NOT NULL').all();
        for (const r of runRows) candidates.push(r.project_root);
      } catch {}
      for (const item of candidates) {
        if (typeof item === 'string' && item.trim()) {
          set.add(item.trim());
          set.add(path.resolve(item.trim()));
          const canon = canonicalDir(item);
          if (canon) set.add(canon);
        }
      }
      return set;
    }

    function isAllowedProjectDir(cleanPath) {
      const allowed = listAllowedProjectDirs();
      return allowed.has(cleanPath) || allowed.has(path.resolve(cleanPath)) || allowed.has(canonicalDir(cleanPath));
    }

    function isAllowedParentDir(rawParentDir) {
      if (typeof rawParentDir !== 'string' || !rawParentDir.trim()) {
        throw new Error('请选择有效的本地父目录');
      }
      const resolved = path.resolve(rawParentDir.trim());
      if (!isExistingDir(resolved)) {
        throw new Error('所选保存父目录不存在');
      }
      if (authorizedParentDirs.has(resolved)) return resolved;
      const homeDir = path.resolve(app.getPath('home'));
      if (resolved === homeDir || resolved.startsWith(homeDir + path.sep)) {
        return resolved;
      }
      for (const projDir of listAllowedProjectDirs()) {
        const parent = path.dirname(projDir);
        if (parent && parent !== '/' && resolved === parent) {
          return resolved;
        }
      }
      const err = new Error('请先通过系统目录选择器授权该保存目录');
      err.code = 'PATH_OUT_OF_BOUNDS';
      throw err;
    }

    async function switchActiveWorkspace(dirPath, { conversationId = null, preserveOrder = false } = {}) {
      const clean = canonicalDir(dirPath);
      if (!clean || !isExistingDir(clean)) {
        throw new Error('目标工作空间目录不存在');
      }
      const prevRoot = canonicalDir(activeProjectRoot);
      activeProjectRoot = clean;
      shutdownAllWarmAcpSessions();
      if (
        prevRoot &&
        prevRoot !== activeProjectRoot &&
        isExistingDir(prevRoot) &&
        !(currentSettings.recentProjects || []).includes(prevRoot)
      ) {
        await appSettings.recordRecentProject(prevRoot, { preserveOrder: true });
      }
      currentSettings = await appSettings.recordRecentProject(activeProjectRoot, { preserveOrder });
      invalidateProjectFileCache(activeProjectRoot);
      watchProjectDir(activeProjectRoot);
      emitPluginsChanged(await pluginRegistry.scan(activeProjectRoot));
      if (typeof conversationId === 'string' && conversationId.trim()) {
        try {
          store.setConversationProjectRoot(conversationId.trim(), activeProjectRoot);
        } catch {}
      }
      logger.info('workspace', 'Switched active project workspace', {
        projectRoot: activeProjectRoot,
        conversationId: conversationId || null,
      });
      return inspectRepository(activeProjectRoot);
    }

    function resolveConversationProjectRoot(conversationId, fallbackRoot = null) {
      if (typeof conversationId === 'string' && conversationId.trim()) {
        const convRoot = store.getConversationProjectRoot(conversationId.trim());
        if (convRoot && isExistingDir(convRoot)) return convRoot;
      }
      if (fallbackRoot && isExistingDir(fallbackRoot)) return fallbackRoot;
      return activeProjectRoot;
    }

    function stopAndDeleteConversation(conversationId) {
      if (typeof conversationId !== 'string' || !conversationId) throw new Error('Invalid conversationId');
      try { turnQueue.stopConversation(conversationId, { silent: true }); } catch {}
      const ACTIVE_OR_PENDING_STATES = new Set([
        'CREATED', 'BLOCKED', 'READY', 'RUNNING', 'WAITING_APPROVAL', 'WAITING_AGENT', 'CANCEL_REQUESTED',
      ]);
      const runIds = store.listConversationRunIds(conversationId);
      for (const runId of runIds) {
        try {
          const wf = store.getWorkflowSessionByRun(runId);
          if (wf && !['completed'].includes(wf.phase)) {
            orchestrator.pauseAgyCodexWorkflow(wf.workId, '对话已删除');
          }
        } catch {}
        const hasPendingApproval = Boolean(
          store.db.prepare("SELECT 1 FROM sa_approvals WHERE run_id=? AND decision='pending' LIMIT 1").get(runId),
        );
        const hasActiveOrPendingTask = store.tasks(runId).some(t => ACTIVE_OR_PENDING_STATES.has(t.state));
        if (orchestrator.isWorkflowRunning(runId) || hasPendingApproval || hasActiveOrPendingTask) {
          try { orchestrator.cancelRun(runId); } catch {}
        }
      }
      const result = store.deleteConversation(conversationId);
      evictWarmAcpSession(conversationId);
      if (activeDirectConversations.has(conversationId)) {
        activeDirectConversations.delete(conversationId);
        emitConversationReplying(conversationId, false);
      }
      return result;
    }

    function assertSafeToTrashProjectDir(rawDirPath) {
      if (typeof rawDirPath !== 'string' || !rawDirPath.trim()) {
        const err = new Error('无效的目录路径');
        err.code = 'PROTECTED_DIRECTORY';
        throw err;
      }
      if (!isAllowedProjectDir(rawDirPath.trim())) {
        const err = new Error('仅允许操作已添加到工作空间的项目目录');
        err.code = 'PATH_OUT_OF_BOUNDS';
        throw err;
      }
      const clean = canonicalDir(rawDirPath);
      if (!clean || !isExistingDir(clean)) {
        const err = new Error('目标目录在磁盘上已不存在，建议直接从左侧移除');
        err.code = 'PROJECT_ROOT_NOT_FOUND';
        throw err;
      }
      const home = canonicalDir(app.getPath('home'));
      const tmpRoot = canonicalDir(os.tmpdir());
      const orcaAppRoot = canonicalDir(fileURLToPath(new URL('.', import.meta.url)));
      const protectedExact = new Set([
        '/',
        home,
        tmpRoot,
        orcaAppRoot,
        '/System',
        '/Library',
        '/Applications',
        '/Users',
        '/Volumes',
        '/usr',
        '/bin',
        '/sbin',
        '/etc',
        '/var',
        '/private',
        '/private/var',
        '/private/etc',
        ...['Desktop', 'Documents', 'Downloads', 'Library', 'Movies', 'Music', 'Pictures', 'Applications']
          .map(sub => canonicalDir(path.join(home, sub))),
      ].filter(Boolean));

      const isVolumeRoot = /^\/Volumes\/[^/]+$/.test(clean);
      const isAncestorOfApp = Boolean(orcaAppRoot && orcaAppRoot.startsWith(clean + path.sep));
      if (protectedExact.has(clean) || isVolumeRoot || isAncestorOfApp) {
        const err = new Error('受保护的系统目录、用户主目录或应用自身目录不允许移到废纸篓');
        err.code = 'PROTECTED_DIRECTORY';
        throw err;
      }
      return clean;
    }

    function emitWorkspaceChanged() {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('workspace:changed', { projectRoot: activeProjectRoot });
      }
    }

    handle('notifications:state', () => notificationCoordinator.getState());
    registerTerminalIpc({
      handle,
      terminalManager,
      getActiveProjectRoot: () => activeProjectRoot,
    });
    registerGitPrIpc({
      handle,
      getActiveProjectRoot: () => activeProjectRoot,
      openExternal: url => shell.openExternal(url),
    });
    registerAutomationIpc({
      handle,
      store,
      scheduler: taskScheduler,
      getActiveProjectRoot: () => activeProjectRoot,
      emitAutomationUpdated,
    });
    registerAnalyticsIpc({
      handle,
      store,
      appSettings: { get: () => currentSettings },
      getActiveProjectRoot: () => activeProjectRoot,
      dialog,
      getMainWindow: () => mainWin,
    });
    handle('search:workspace', ({ query = '', projectRoot = null, limit = 30 } = {}) => {
      const scopeRoot = projectRoot === undefined ? activeProjectRoot : projectRoot;
      return store.searchWorkspaceContent(query, { projectRoot: scopeRoot, limit });
    });
    handle('templates:list', () => store.listTaskTemplates());
    handle('templates:save', template => store.saveTaskTemplate(template));
    handle('templates:delete', templateId => store.deleteTaskTemplate(templateId));
    handle('project:inspect', () => inspectRepository(activeProjectRoot));
    handle('project:changes', () => getWorkingTreeChanges(activeProjectRoot));
    handle('project:file_diff', (filePath, opts = {}) => {
      if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 512) {
        throw new Error('Invalid file path');
      }
      return getWorkingTreeFileDiff(activeProjectRoot, filePath, opts && typeof opts === 'object' ? opts : {});
    });
    handle('project:stage', async paths => {
      const res = await stageWorkingTreeFiles(activeProjectRoot, paths);
      emitWorkspaceChanged();
      return res;
    });
    handle('project:unstage', async paths => {
      const res = await unstageWorkingTreeFiles(activeProjectRoot, paths);
      emitWorkspaceChanged();
      return res;
    });
    handle('project:discard', async filePath => {
      if (typeof filePath !== 'string' || !filePath.trim() || filePath.length > 512) {
        throw new Error('Invalid file path');
      }
      const res = await discardWorkingTreeFile(activeProjectRoot, filePath);
      emitWorkspaceChanged();
      return res;
    });
    handle('project:commit', async message => {
      const res = await commitWorkingTree(activeProjectRoot, message);
      emitWorkspaceChanged();
      return res;
    });
    handle('project:switch_branch', async (payload = {}) => {
      const res = await switchOrCreateGitBranch(activeProjectRoot, payload && typeof payload === 'object' ? payload : {});
      emitWorkspaceChanged();
      return res;
    });
    handle('project:push_explicit', async (payload = {}) => {
      const res = await pushCurrentBranchExplicit(activeProjectRoot, payload && typeof payload === 'object' ? payload : {});
      emitWorkspaceChanged();
      return res;
    });
    handle('project:generate_commit_msg', async (opts = {}) => {
      const fallback = await buildFallbackCommitMessage(activeProjectRoot, opts && typeof opts === 'object' ? opts : {});
      return { message: fallback || 'Update project files' };
    });
    handle('workspace:run_tests', async ({ runId = null, taskId = null, command = null } = {}) => {
      let cwd = activeProjectRoot;
      let matchedWs = null;
      if (runId) {
        try {
          const run = store.getRun(runId);
          matchedWs = taskId
            ? run.workspaces.find(w => w.taskId === taskId)
            : run.workspaces.filter(w => w.status === 'INTEGRATED' || w.status === 'COMPLETED').at(-1);
          cwd = matchedWs?.rootPath || resolveConversationProjectRoot(run.conversationId, run.projectRoot);
        } catch {}
      }
      return runWorkspaceTests({
        cwd,
        command: typeof command === 'string' && command.trim() ? command.trim() : null,
        store,
        runId,
        taskId,
        workspaceId: matchedWs?.id ?? null,
        branch: matchedWs?.branch ?? null,
        headCommit: matchedWs?.headCommit ?? null,
      });
    });
    handle('project:pick', async (opts = {}) => {
      const result = await dialog.showOpenDialog(mainWin, {
        title: '选择工作空间目录',
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: activeProjectRoot,
      });
      if (result.canceled || !result.filePaths?.length) {
        const current = await inspectRepository(activeProjectRoot);
        return { ...current, canceled: true };
      }
      const conversationId = typeof opts?.conversationId === 'string' ? opts.conversationId : null;
      const next = await switchActiveWorkspace(result.filePaths[0], { conversationId });
      return { ...next, canceled: false };
    });
    handle('project:select_recent', async (dirPath, opts = {}) => {
      if (typeof dirPath !== 'string' || !dirPath.trim()) throw new Error('Invalid project path');
      const clean = dirPath.trim();
      if (!isAllowedProjectDir(clean)) {
        const err = new Error('仅允许切换到已通过系统目录选择器授权的最近工作空间');
        err.code = 'PATH_OUT_OF_BOUNDS';
        throw err;
      }
      if (!isExistingDir(clean)) throw new Error('目标工作空间目录不存在');
      const conversationId = opts?.bindConversation && typeof opts?.conversationId === 'string'
        ? opts.conversationId
        : null;
      return switchActiveWorkspace(clean, { conversationId, preserveOrder: true });
    });
    handle('project:remove_recent', async dirPath => {
      if (typeof dirPath !== 'string' || !dirPath.trim()) throw new Error('Invalid project path');
      currentSettings = await appSettings.removeRecentProject(dirPath.trim());
      return {
        recentProjects: currentSettings.recentProjects,
        lastProjectRoot: currentSettings.lastProjectRoot,
        projectMeta: currentSettings.projectMeta,
      };
    });
    handle('project:can_trash', dirPath => {
      try {
        const clean = assertSafeToTrashProjectDir(dirPath);
        return { canTrash: true, path: clean, reason: '' };
      } catch (err) {
        return { canTrash: false, path: '', reason: err?.message || '不允许移到废纸篓' };
      }
    });
    handle('project:open_in_finder', async dirPath => {
      if (typeof dirPath !== 'string' || !dirPath.trim()) throw new Error('Invalid project path');
      if (!isAllowedProjectDir(dirPath.trim())) {
        const err = new Error('仅允许打开已授权的工作空间目录');
        err.code = 'PATH_OUT_OF_BOUNDS';
        throw err;
      }
      const clean = canonicalDir(dirPath.trim());
      if (!isExistingDir(clean)) throw new Error('目标目录不存在');
      const errMsg = await shell.openPath(clean);
      if (errMsg) throw new Error(errMsg);
      return { ok: true, path: clean };
    });
    handle('project:update', async (payload = {}) => {
      const oldRaw = typeof payload?.oldPath === 'string' ? payload.oldPath.trim() : '';
      if (!oldRaw || !isAllowedProjectDir(oldRaw)) {
        const err = new Error('原项目目录不在已授权列表中');
        err.code = 'PATH_OUT_OF_BOUNDS';
        throw err;
      }
      const oldClean = canonicalDir(oldRaw);
      const newRaw = typeof payload?.newPath === 'string' && payload.newPath.trim() ? payload.newPath.trim() : '';
      let targetClean = oldClean;
      if (newRaw && canonicalDir(newRaw) !== oldClean) {
        const resolvedNew = canonicalDir(newRaw);
        if (!isExistingDir(resolvedNew)) {
          throw new Error('所选新目录不存在');
        }
        const homeClean = canonicalDir(app.getPath('home'));
        const insideHome = resolvedNew === homeClean || resolvedNew.startsWith(homeClean + path.sep);
        if (!isAllowedProjectDir(resolvedNew) && !authorizedParentDirs.has(resolvedNew) && !insideHome) {
          const err = new Error('请先通过系统目录选择器选择新目录');
          err.code = 'PATH_OUT_OF_BOUNDS';
          throw err;
        }
        targetClean = resolvedNew;
      }

      const dirChanged = targetClean !== oldClean;
      const displayName = payload?.displayName !== undefined ? String(payload.displayName ?? '') : undefined;
      currentSettings = await appSettings.updateProjectEntry({
        oldPath: oldClean,
        newPath: targetClean,
        displayName,
      });

      if (dirChanged) {
        store.relocateProjectRoot([oldRaw, path.resolve(oldRaw), oldClean], targetClean);
      }
      if (dirChanged && canonicalDir(activeProjectRoot) === oldClean) {
        await switchActiveWorkspace(targetClean, { preserveOrder: true });
      }
      const repo = activeProjectRoot && isExistingDir(activeProjectRoot)
        ? await inspectRepository(activeProjectRoot)
        : await inspectRepository(null);
      return {
        projectRoot: targetClean,
        recentProjects: currentSettings.recentProjects,
        lastProjectRoot: currentSettings.lastProjectRoot,
        projectMeta: currentSettings.projectMeta,
        repo,
      };
    });
    handle('project:remove', async (payload = {}) => {
      const dirPath = typeof payload?.dirPath === 'string' ? payload.dirPath.trim() : '';
      if (!dirPath || !isAllowedProjectDir(dirPath)) {
        const err = new Error('目标项目不在已授权列表中');
        err.code = 'PATH_OUT_OF_BOUNDS';
        throw err;
      }
      const moveToTrash = Boolean(payload?.moveToTrash);
      const deleteConversations = payload?.deleteConversations !== false;
      const clean = canonicalDir(dirPath);
      const variants = [dirPath, path.resolve(dirPath), clean];

      if (moveToTrash) {
        assertSafeToTrashProjectDir(dirPath);
      }

      const deletedConversationIds = [];
      if (deleteConversations) {
        const convIds = store.listConversationIdsByProjectRoot(variants);
        for (const cid of convIds) {
          stopAndDeleteConversation(cid);
          deletedConversationIds.push(cid);
        }
      }

      const wasActive = canonicalDir(activeProjectRoot) === clean;
      if (wasActive || moveToTrash) {
        shutdownAllWarmAcpSessions();
        invalidateProjectFileCache(clean);
        if (wasActive) watchProjectDir(null);
      }

      if (moveToTrash) {
        await shell.trashItem(clean);
      }

      currentSettings = await appSettings.removeRecentProject(clean);

      let activeRepo = null;
      if (wasActive) {
        const nextRoot = (currentSettings.recentProjects || []).find(p => isExistingDir(p)) || '';
        if (nextRoot) {
          activeRepo = await switchActiveWorkspace(nextRoot, { preserveOrder: true });
        } else {
          activeProjectRoot = '';
          watchProjectDir(null);
          emitPluginsChanged(await pluginRegistry.scan(null));
          activeRepo = await inspectRepository(null);
        }
      } else {
        activeRepo = activeProjectRoot && isExistingDir(activeProjectRoot)
          ? await inspectRepository(activeProjectRoot)
          : await inspectRepository(null);
      }

      logger.info('workspace', moveToTrash ? 'Moved project directory to Trash' : 'Removed project from workspace list', {
        projectRoot: clean,
        deletedConversations: deletedConversationIds.length,
        moveToTrash,
      });

      return {
        removed: clean,
        trashed: moveToTrash,
        deletedConversationIds,
        recentProjects: currentSettings.recentProjects,
        lastProjectRoot: currentSettings.lastProjectRoot,
        projectMeta: currentSettings.projectMeta,
        activeRepo,
      };
    });
    handle('project:default_parent_dir', () => ({
      parentDir: getDefaultParentDir(),
      homeDir: app.getPath('home'),
      activeProjectRoot,
    }));
    handle('project:pick_parent_dir', async defaultPath => {
      const fallback = typeof defaultPath === 'string' && isExistingDir(defaultPath.trim())
        ? defaultPath.trim()
        : getDefaultParentDir();
      const result = await dialog.showOpenDialog(mainWin, {
        title: '选择保存父目录',
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: fallback,
      });
      if (result.canceled || !result.filePaths?.length) {
        return { canceled: true, dirPath: null };
      }
      const chosen = path.resolve(result.filePaths[0]);
      authorizedParentDirs.add(chosen);
      return { canceled: false, dirPath: chosen };
    });
    handle('project:create', async (payload = {}) => {
      const parentDir = isAllowedParentDir(payload?.parentDir);
      const name = typeof payload?.name === 'string' ? payload.name : '';
      const initGit = payload?.initGit !== false;
      const startNewConversation = Boolean(payload?.startNewConversation);
      const conversationId = !startNewConversation && typeof payload?.conversationId === 'string'
        ? payload.conversationId
        : null;
      const repo = await createLocalProject({ parentDir, name, initGit });
      const switched = await switchActiveWorkspace(repo.rootPath, { conversationId });
      return {
        repo: switched,
        projectRoot: switched.rootPath,
        startNewConversation,
      };
    });
    handle('project:clone', async (payload = {}) => {
      if (activeCloneController) {
        const err = new Error('已有远程仓库正在拉取，请等待完成或先取消');
        err.code = 'CLONE_IN_PROGRESS';
        throw err;
      }
      const parentDir = isAllowedParentDir(payload?.parentDir);
      const url = typeof payload?.url === 'string' ? payload.url : '';
      const folderName = typeof payload?.folderName === 'string' ? payload.folderName : '';
      const shallow = Boolean(payload?.shallow);
      const startNewConversation = Boolean(payload?.startNewConversation);
      const conversationId = !startNewConversation && typeof payload?.conversationId === 'string'
        ? payload.conversationId
        : null;

      activeCloneController = new AbortController();
      try {
        const cloned = await cloneRemoteRepository({
          url,
          parentDir,
          folderName,
          shallow,
          signal: activeCloneController.signal,
          onProgress: progress => {
            if (mainWin && !mainWin.isDestroyed()) {
              mainWin.webContents.send('project:clone_progress', progress);
            }
          },
        });
        const switched = await switchActiveWorkspace(cloned.targetDir, { conversationId });
        return {
          repo: switched,
          projectRoot: switched.rootPath,
          remoteUrl: cloned.remoteUrl,
          startNewConversation,
        };
      } finally {
        activeCloneController = null;
      }
    });
    handle('project:clone_cancel', () => {
      if (!activeCloneController) return { canceled: false };
      activeCloneController.abort();
      return { canceled: true };
    });
    handle('conversations:set_project', async (conversationId, dirPath) => {
      if (typeof conversationId !== 'string' || !conversationId.trim()) {
        throw new Error('Invalid conversationId');
      }
      if (typeof dirPath !== 'string' || !dirPath.trim()) {
        throw new Error('Invalid project path');
      }
      const clean = dirPath.trim();
      if (!isAllowedProjectDir(clean)) {
        const err = new Error('仅允许切换到已授权的工作空间目录');
        err.code = 'PATH_OUT_OF_BOUNDS';
        throw err;
      }
      const repo = await switchActiveWorkspace(clean, { conversationId: conversationId.trim(), preserveOrder: true });
      return { conversationId: conversationId.trim(), projectRoot: repo.rootPath, repo };
    });
    handle('project:tree', relDir => {
      const safeRel = typeof relDir === 'string' ? relDir.slice(0, 1024) : '';
      return listProjectTree(activeProjectRoot, safeRel);
    });
    handle('project:read_file', relPath => {
      if (typeof relPath !== 'string' || !relPath.trim() || relPath.length > 1024) {
        throw new Error('Invalid file path');
      }
      return readSafeProjectFile(activeProjectRoot, relPath);
    });
    handle('project:search_files', query => searchProjectFiles(activeProjectRoot, typeof query === 'string' ? query : ''));
    handle('attachments:pick', async () => {
      const result = await dialog.showOpenDialog(mainWin, {
        title: '选择附件或图片',
        properties: ['openFile', 'multiSelections'],
        defaultPath: activeProjectRoot,
      });
      if (result.canceled || !result.filePaths?.length) return [];
      const staged = [];
      for (const filePath of result.filePaths.slice(0, 6)) {
        const buf = await readFile(filePath);
        staged.push(await stageAttachmentBuffer(path.basename(filePath), '', buf));
      }
      return staged;
    });
    handle('attachments:stage_bytes', async payload => {
      if (!payload || typeof payload !== 'object') throw new Error('Invalid attachment payload');
      const { name, mimeType = '', bytesBase64 } = payload;
      if (typeof bytesBase64 !== 'string' || !bytesBase64) throw new Error('Empty attachment data');
      const buf = Buffer.from(bytesBase64, 'base64');
      return stageAttachmentBuffer(name, mimeType, buf);
    });
    handle('workspace:cleanup', async runId => {
      if (typeof runId !== 'string' || !runId) throw new Error('Invalid runId');
      const run = store.getRun(runId);
      const result = await cleanupCompletedWorktrees(run.projectRoot || activeProjectRoot, run.workspaces, {
        preserveFailed: currentSettings.preserveFailedWorktree,
      });
      for (const wsId of result.cleaned) {
        try { store.updateWorkspace(wsId, { status: 'CLEANED' }); } catch {}
      }
      return result;
    });

    // Conversations & Runs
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
    handle('runs:history', () => store.history({
      includeEvents: false,
      includeWorkspaces: false,
      includeUsage: false,
    }).map(rec => ({
      ...rec,
      projectRoot: rec.projectRoot ? canonicalDir(rec.projectRoot) : null,
      isReplying: activeDirectConversations.has(rec.id),
      execution: turnQueue.getExecutionState(rec.id),
    })));
    handle('runs:get', runId => {
      if (typeof runId !== 'string' || !runId) throw new Error('Invalid runId');
      const run = store.getRun(runId);
      return {
        ...run,
        execution: run.conversationId ? turnQueue.getExecutionState(run.conversationId) : null,
      };
    });
    handle('runs:cancel', runId => {
      if (typeof runId !== 'string' || !runId) throw new Error('Invalid runId');
      turnQueue.onRunManuallyStopped(runId);
      return orchestrator.cancelRun(runId);
    });

    handle('queue:get', conversationId => {
      if (typeof conversationId !== 'string' || !conversationId) throw new Error('Invalid conversationId');
      return {
        queue: store.getQueueState(conversationId),
        steers: store.listSteers(conversationId),
        execution: turnQueue.getExecutionState(conversationId),
      };
    });
    let e2eEnqueueGateSeq = 0;
    const e2eEnqueueGateDir = isE2E ? String(process.env.SUPER_AGENT_E2E_ENQUEUE_GATE_DIR || '').trim() : '';
    handle('queue:enqueue', async payload => {
      if (!payload || typeof payload !== 'object') throw new Error('Invalid queue payload');
      const { conversationId, content, mentions = [], directives = {}, executionMode = 'step', team = [] } = payload;
      if (e2eEnqueueGateDir) {
        const seq = ++e2eEnqueueGateSeq;
        await mkdir(e2eEnqueueGateDir, { recursive: true });
        await writeFile(
          path.join(e2eEnqueueGateDir, `enqueue-${seq}.started`),
          JSON.stringify({ seq, conversationId, content: String(content ?? ''), directives }),
          'utf8',
        );
        const goFile = path.join(e2eEnqueueGateDir, `enqueue-${seq}.go`);
        const failFile = path.join(e2eEnqueueGateDir, `enqueue-${seq}.fail`);
        while (true) {
          if (existsSync(failFile)) {
            const failMsg = (await readFile(failFile, 'utf8').catch(() => '')).trim() || 'E2E_DELAYED_ENQUEUE_FAILED';
            throw new Error(failMsg);
          }
          if (existsSync(goFile)) break;
          await new Promise(r => setTimeout(r, 25));
        }
      }
      const convRow = store.db.prepare('SELECT latest_run_id FROM sa_conversations WHERE id=?').get(conversationId);
      const runId = convRow?.latest_run_id ?? null;
      const res = store.enqueueMessage({
        conversationId,
        runId,
        content,
        mentions,
        directives,
        executionMode,
        team,
      });
      turnQueue.onMessageEnqueued(conversationId);
      return { ...res, execution: turnQueue.getExecutionState(conversationId) };
    });
    handle('queue:update', (conversationId, itemId, content) => {
      const res = store.updateQueuedMessage(conversationId, itemId, content);
      return { ...res, execution: turnQueue.getExecutionState(conversationId) };
    });
    handle('queue:remove', (conversationId, itemId) => {
      const res = store.removeQueuedMessage(conversationId, itemId);
      return { ...res, execution: turnQueue.getExecutionState(conversationId) };
    });
    handle('queue:reorder', (conversationId, itemId, opts = {}) => {
      const res = store.reorderQueuedMessage(conversationId, itemId, opts || {});
      return { ...res, execution: turnQueue.getExecutionState(conversationId) };
    });
    handle('queue:resume', conversationId => turnQueue.resumeQueue(conversationId));
    handle('queue:promote_to_steer', payload => turnQueue.promoteQueuedToSteer(payload || {}));
    handle('conversations:steer', payload => turnQueue.steerConversation(payload || {}));
    handle('conversations:stop', conversationId => {
      clearPendingDirectApprovalsForConversation(conversationId);
      evictWarmAcpSession(conversationId);
      return turnQueue.stopConversation(conversationId);
    });

    function launchSupervisorLoop(runId, teamIds, opts = {}) {
      if (orchestrator.isWorkflowRunning(runId)) {
        return { started: false, alreadyRunning: true, runId };
      }
      orchestrator.activeWorkflows.add(runId);
      void (async () => {
        try {
          const model = await settings.resolve();
          const { superviseRun } = await import('./runtime/supervisor.mjs');
          await superviseRun({
            runId,
            model,
            teamIds,
            store,
            orchestrator,
            maxTurns: opts.maxTurns ?? 6,
            timeoutMs: currentSettings.taskTimeoutSec * 1000,
            autopilotMode: opts.autopilotMode,
            onRegisterLive: live => turnQueue.attachWorkflowLiveSession(runId, live),
          });
        } catch (err) {
          if (err?.code === 'TURN_CANCELLED') return;
          try {
            const run = store.getRun(runId);
            if (run?.conversationId) {
              store.addMessage({
                conversationId: run.conversationId,
                runId,
                role: 'assistant',
                content: `监督循环中断：${err?.message || '未知错误'}`,
                metadata: { kind: 'supervisor_error' },
              });
            }
          } catch {}
        } finally {
          orchestrator.activeWorkflows.delete(runId);
          turnQueue.onWorkflowSettled(runId);
        }
      })();
      return { started: true, alreadyRunning: false, runId };
    }

    async function parseTurnDirectives(rawText, extra = {}) {
      let text = String(rawText ?? '').trim();
      let goalMode = Boolean(extra?.goalMode);
      let acpCommand = typeof extra?.acpCommand === 'string' && extra.acpCommand.trim() ? extra.acpCommand.trim() : null;
      const skillIds = new Set(Array.isArray(extra?.skillIds) ? extra.skillIds.filter(s => typeof s === 'string' && s.trim()) : []);

      // Detect leading slash directives like `/goal ...`, `/plan ...`, or `/<skill-id> ...`
      const slashMatch = text.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
      if (slashMatch) {
        const cmd = slashMatch[1].toLowerCase();
        const rest = (slashMatch[2] || '').trim();
        if (cmd === 'goal') {
          goalMode = true;
          if (rest) text = rest;
        } else if (cmd === 'plan') {
          acpCommand = 'plan';
          if (rest) text = rest;
        } else {
          const skills = await discoverSkills(activeProjectRoot, { extraSkills: pluginRegistry.getEnabledSkills() }).catch(() => []);
          const matchedSkill = skills.find(s => s.id === cmd || s.name.toLowerCase() === cmd);
          if (matchedSkill) {
            skillIds.add(matchedSkill.id);
            if (rest) text = rest;
          } else if (!acpCommand) {
            acpCommand = cmd;
          }
        }
      }

      const skillContexts = [];
      for (const sid of skillIds) {
        try {
          const loaded = await loadSkillBody(sid, activeProjectRoot, 6000, { extraSkills: pluginRegistry.getEnabledSkills() });
          if (loaded) skillContexts.push(loaded);
        } catch {}
      }
      return { text, goalMode, acpCommand, skillContexts, skillIds: [...skillIds] };
    }

    handle('runs:auto', (runId, teamIds) => {
      if (typeof runId !== 'string' || !runId) throw new Error('Invalid runId');
      return launchSupervisorLoop(runId, Array.isArray(teamIds) ? teamIds : null);
    });

    async function executeFollowUpTurn({ runId, text, team, mentions, executionMode, extra = {} }) {
      const run = store.getRun(runId);
      const isSteerCheckpoint = Boolean(extra?.isSteerCheckpoint);
      if (!isSteerCheckpoint && isDuoWorkflowMode(run.workflowSession?.mode) && !['completed', 'aborted', 'stopped'].includes(run.workflowSession.phase)) {
        const wasWaitingInput = run.workflowSession.phase === 'waiting_user_input';
        const guidanceRes = orchestrator.addDuoGuidance(run.workflowSession.workId, text.trim(), {
          targetRole: extra?.targetRole || null,
        });
        if (wasWaitingInput) {
          void orchestrator.resumeDuoWorkflow(run.workflowSession.workId, {
            awaitLoop: false,
            settings: currentSettings,
            targetRole: guidanceRes.targetRole,
            autopilotMode: extra?.autopilotMode,
          }).catch(() => {});
        }
        const latestRun = store.getRun(guidanceRes.session?.currentRunId || runId);
        const targetLabel = guidanceRes.targetRole === 'builder' ? '施工方' : '主导者';
        return {
          reply: wasWaitingInput
            ? `已将你的回复送达${targetLabel}（第 ${guidanceRes.session?.currentRoundNo || 1} 轮），协作继续推进。`
            : `已将补充引导送达${targetLabel}（第 ${guidanceRes.session?.currentRoundNo || 1} 轮）。`,
          addedTasks: [],
          run: {
            ...latestRun,
            execution: run.conversationId ? turnQueue.getExecutionState(run.conversationId) : null,
          },
        };
      }
      const allAgents = await listAgents();
      const roles = store.listRoles();
      const directives = await parseTurnDirectives(text, extra);
      const rawMentions = Array.isArray(mentions) && mentions.length
        ? mentions
        : extractMentionsFromText(directives.text, roles, allAgents);
      const resolvedMentions = resolveMentions(rawMentions, roles, allAgents, team);
      const allowedTeam = allAgents.filter(a => a.canExecute && team.includes(a.id));
      const model = await settings.resolve({ agents: allAgents });
      const coordMeta = await syncCoordinatorMeta(allAgents);

      const { runtimeMode, interactionMode, autopilotMode } = resolveEffectiveConversationModes(run.conversationId, extra);
      if (run.conversationId && (extra?.runtimeMode !== undefined || extra?.interactionMode !== undefined || extra?.autopilotMode !== undefined)) {
        store.setConversationModes(run.conversationId, {
          ...(extra?.runtimeMode !== undefined ? { runtimeMode: extra.runtimeMode } : {}),
          ...(extra?.interactionMode !== undefined ? { interactionMode: extra.interactionMode } : {}),
          ...(extra?.autopilotMode !== undefined ? { autopilotMode: extra.autopilotMode } : {}),
        });
      }
      const { contextText, cleanAttachments, cleanFileRefs } = await buildTurnAttachmentAndFileContext(extra);
      if (run.conversationId && !isSteerCheckpoint) {
        store.addMessage({
          conversationId: run.conversationId,
          runId,
          role: 'user',
          content: text.trim(),
          mentions: resolvedMentions,
          metadata: {
            kind: 'followup',
            goalMode: directives.goalMode,
            skills: directives.skillIds,
            runtimeMode,
            interactionMode,
            ...(cleanAttachments.length ? { attachments: cleanAttachments } : {}),
            ...(cleanFileRefs.length ? { fileReferences: cleanFileRefs } : {}),
          },
        });
      }

      const rawFollowUp = isSteerCheckpoint
        ? `【用户实时引导（已于当前检查点送达，请先响应此引导并在必要时调整或补充任务）】\n${directives.text}`
        : directives.text;
      const followUpPromptText = contextText ? `${rawFollowUp}${contextText}` : rawFollowUp;

      const { followUpWithSession } = await import('./runtime/planner.mjs');
      const turnHandle = run.conversationId
        ? turnQueue.beginTurn({
            conversationId: run.conversationId,
            runId,
            kind: isSteerCheckpoint ? 'checkpoint_steer' : 'followup',
            meta: coordMeta,
          })
        : null;
      if (run.conversationId) {
        activeDirectConversations.add(run.conversationId);
        emitConversationReplying(run.conversationId, true, runId);
      }
      let outcome = 'succeeded';
      let errorMessage = null;
      const directWorkLogEvents = [];
      const turnStartedAtMs = Date.now();
      try {
        const followUpProjectRoot = resolveConversationProjectRoot(run.conversationId, run.projectRoot);
        const result = await followUpWithSession({
          run,
          messages: run.conversationId ? store.listMessages(run.conversationId) : [],
          followUpText: followUpPromptText,
          team: allowedTeam,
          roles,
          resolvedMentions,
          skillContexts: directives.skillContexts,
          projectMemoryPrompt: store.getEffectiveProjectMemoryPrompt(followUpProjectRoot || ''),
          goalMode: directives.goalMode,
          projectRoot: followUpProjectRoot,
          runtimeMode,
          interactionMode,
          sessionGrants: sessionPermissionGrants,
          scopeKey: run.conversationId || runId,
          onPermissionRequest: run.conversationId ? createDirectPermissionHandler(run.conversationId) : null,
          model,
          store,
          orchestrator,
          timeoutMs: currentSettings.planningTimeoutSec * 1000,
          onRegisterLive: live => (turnHandle ? turnHandle.registerLiveSession(live) : () => {}),
          onProgress: evt => {
            if (evt && ['tool', 'permission'].includes(evt.kind)) {
              directWorkLogEvents.push({ ...evt, ts: Date.now() });
            }
            if (run.conversationId) emitConversationStream(run.conversationId, evt, runId);
          },
        });

        if (run.conversationId) {
          if (isSteerCheckpoint && Array.isArray(extra?.checkpointSteers)) {
            for (const s of extra.checkpointSteers) {
              store.addConfirmedSteerMessage({ ...s, deliveryStatus: 'applied' });
            }
          }
          store.addMessage({
            conversationId: run.conversationId,
            runId,
            role: 'assistant',
            content: result.reply,
            metadata: {
              kind: isSteerCheckpoint ? 'steer_applied_reply' : 'followup_reply',
              addedTaskCount: result.addedTasks.length,
              goalMode: directives.goalMode,
              runtimeMode,
              interactionMode,
              ...(directWorkLogEvents.length
                ? { workLogEvents: directWorkLogEvents, startedAtMs: turnStartedAtMs, endedAtMs: Date.now() }
                : {}),
            },
          });
        }

        if ((executionMode === 'auto' || directives.goalMode || autopilotMode) && result.addedTasks.length > 0) {
          launchSupervisorLoop(runId, team, { maxTurns: directives.goalMode ? 10 : 6, autopilotMode });
        }

        return {
          reply: result.reply,
          addedTasks: result.addedTasks,
          run: store.getRun(runId),
        };
      } catch (err) {
        if (err?.code === 'TURN_CANCELLED' || turnHandle?.isManuallyStopped()) {
          outcome = 'cancelled';
          return {
            cancelled: true,
            reply: '',
            addedTasks: [],
            run: store.getRun(runId),
          };
        }
        outcome = 'failed';
        errorMessage = err?.message || 'FOLLOWUP_FAILED';
        throw err;
      } finally {
        if (run.conversationId) {
          clearPendingDirectApprovalsForConversation(run.conversationId);
          activeDirectConversations.delete(run.conversationId);
          emitConversationReplying(run.conversationId, false, runId);
        }
        turnHandle?.finish({ outcome, runId, errorMessage });
      }
    }

    handle('runs:message', async (runId, text, team, mentions, executionMode, extra = {}) => {
      if (
        typeof runId !== 'string' || !runId ||
        typeof text !== 'string' || !text.trim() || text.length > 16000 ||
        !Array.isArray(team) || team.length > 12 || team.some(id => typeof id !== 'string')
      ) {
        throw new Error('Invalid follow-up input');
      }
      return executeFollowUpTurn({ runId, text, team, mentions, executionMode, extra });
    });

    async function executeAllocateTurn({ goal, team, request, conversation, mentions, executionMode, extra = {} }) {
      const allAgents = await listAgents();
      const roles = store.listRoles();
      const directives = await parseTurnDirectives(goal, extra);
      const rawMentions = Array.isArray(mentions) && mentions.length
        ? mentions
        : extractMentionsFromText(directives.text, roles, allAgents);

      // Enforce T02 immediately before reserving or calling the supervisor model.
      const isDuoMode = isDuoWorkflowMode(executionMode);
      const resolvedMentions = isDuoMode
        ? []
        : resolveMentions(rawMentions, roles, allAgents, team);
      const coordMeta = await syncCoordinatorMeta(allAgents);

      const previous = store.reserve(request, conversation, goal, team);
      if (previous) return previous;

      const historyMessages = store.listMessages(conversation);
      const { runtimeMode, interactionMode, autopilotMode } = resolveEffectiveConversationModes(conversation, extra);
      const { contextText, cleanAttachments, cleanFileRefs } = await buildTurnAttachmentAndFileContext(extra);
      const turnProjectRoot = resolveConversationProjectRoot(
        conversation,
        typeof extra?.projectRoot === 'string' && extra.projectRoot.trim() ? extra.projectRoot.trim() : null,
      );
      store.upsertConversation({
        id: conversation,
        title: goal.trim().slice(0, 120) || '新对话',
        projectRoot: turnProjectRoot,
      });
      if (extra?.runtimeMode !== undefined || extra?.interactionMode !== undefined || extra?.autopilotMode !== undefined) {
        store.setConversationModes(conversation, {
          ...(extra?.runtimeMode !== undefined ? { runtimeMode: extra.runtimeMode } : {}),
          ...(extra?.interactionMode !== undefined ? { interactionMode: extra.interactionMode } : {}),
          ...(extra?.autopilotMode !== undefined ? { autopilotMode: extra.autopilotMode } : {}),
        });
      }
      const userMsg = store.addMessage({
        conversationId: conversation,
        runId: null,
        role: 'user',
        content: goal.trim(),
        mentions: resolvedMentions,
        metadata: {
          kind: 'direct_user',
          skills: directives.skillIds,
          goalMode: directives.goalMode,
          runtimeMode,
          interactionMode,
          ...(cleanAttachments.length ? { attachments: cleanAttachments } : {}),
          ...(cleanFileRefs.length ? { fileReferences: cleanFileRefs } : {}),
          ...(isDuoMode ? { workflowMode: WORKFLOW_MODE_DUO } : {}),
        },
      });

      let emittedRunId = null;
      let outcomeState = 'succeeded';
      let errorMessage = null;
      const directWorkLogEvents = [];
      const turnStartedAtMs = Date.now();
      const turnHandle = turnQueue.beginTurn({
        conversationId: conversation,
        runId: null,
        kind: 'allocate',
        meta: coordMeta,
      });
      activeDirectConversations.add(conversation);
      emitConversationReplying(conversation, true, null);
      try {
        if (isDuoMode) {
          const duoCfg = extra?.duoConfig && typeof extra.duoConfig === 'object' ? extra.duoConfig : {};
          const started = await orchestrator.startDuoWorkflow({
            ...duoCfg,
            mode: executionMode,
            goal: `${directives.text || goal.trim()}${contextText}`,
            conversationId: conversation,
            projectRoot: turnProjectRoot,
            request,
            mentions: resolvedMentions,
            budget: store.policy,
            skipUserMessage: true,
            userMessageId: userMsg.id,
            agents: allAgents,
            settings: currentSettings,
            runtimeMode,
            interactionMode,
            autopilotMode,
            autoStart: true,
            awaitLoop: false,
          });
          emittedRunId = started.runId;
          turnHandle.updateRunId(emittedRunId);
          void started.loopPromise?.catch(() => {});
          return {
            mode: 'orchestrate',
            workflowMode: WORKFLOW_MODE_DUO,
            workId: started.workId,
            runId: started.runId,
            workflowSession: started.workflowSession,
            tasks: started.tasks,
            messages: store.listMessages(conversation),
          };
        }

        const model = await settings.resolve({ agents: allAgents });
        const { handleUserTurn } = await import('./runtime/supervisor.mjs');
        const effectiveGoal = contextText ? `${directives.text}${contextText}` : directives.text;
        const outcome = await handleUserTurn({
          goal: effectiveGoal,
          teamIds: team,
          model,
          roles,
          mentions: rawMentions,
          agents: allAgents,
          historyMessages,
          skillContexts: directives.skillContexts,
          projectMemoryPrompt: store.getEffectiveProjectMemoryPrompt(turnProjectRoot || ''),
          goalMode: directives.goalMode,
          acpCommand: directives.acpCommand,
          projectRoot: turnProjectRoot,
          runtimeMode,
          interactionMode,
          sessionGrants: sessionPermissionGrants,
          scopeKey: conversation,
          onPermissionRequest: createDirectPermissionHandler(conversation),
          timeoutMs: currentSettings.planningTimeoutSec * 1000,
          onRegisterLive: live => turnHandle.registerLiveSession(live),
          onProgress: evt => {
            if (evt && ['tool', 'permission'].includes(evt.kind)) {
              directWorkLogEvents.push({ ...evt, ts: Date.now() });
            }
            emitConversationStream(conversation, evt, emittedRunId);
          },
        });

        if (outcome.mode === 'direct') {
          store.db.prepare("UPDATE sa_requests SET state='DIRECT' WHERE request=?").run(request);
          store.addMessage({
            conversationId: conversation,
            runId: null,
            role: 'assistant',
            content: outcome.reply,
            metadata: {
              kind: 'direct_reply',
              runtimeMode,
              interactionMode,
              ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
              ...(directWorkLogEvents.length
                ? { workLogEvents: directWorkLogEvents, startedAtMs: turnStartedAtMs, endedAtMs: Date.now() }
                : {}),
            },
          });
          return {
            mode: 'direct',
            reply: outcome.reply,
            ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
            tasks: [],
            messages: store.listMessages(conversation),
          };
        }

        const skillInstructions = directives.skillContexts.map(
          s => `[Skill: ${s.name}]\n${s.instructions.slice(0, 1500)}`,
        );
        const contextInstructions = contextText ? [contextText.trim()] : [];
        const extraInstructions = [...skillInstructions, ...contextInstructions];
        const enrichedPlan = extraInstructions.length
          ? outcome.plan.map(t => ({ ...t, instructions: [...(t.instructions || []), ...extraInstructions] }))
          : outcome.plan;

        const recorded = store.record(goal, enrichedPlan, request, {
          conversation,
          mentions: resolvedMentions,
          projectRoot: turnProjectRoot,
          budget: store.policy,
          skipUserMessage: true,
          userMessageId: userMsg.id,
        });
        const runId = recorded[0]?.runId;
        emittedRunId = runId || null;
        turnHandle.updateRunId(emittedRunId);
        if (runId && (executionMode === 'auto' || directives.goalMode || autopilotMode || currentSettings.autoDispatchReady)) {
          if (executionMode === 'auto' || directives.goalMode || autopilotMode) {
            launchSupervisorLoop(runId, team, { maxTurns: directives.goalMode ? 10 : 6, autopilotMode });
          } else {
            void orchestrator.dispatchAllReady(runId).catch(() => {});
          }
        }
        return {
          mode: 'orchestrate',
          runId,
          goalMode: directives.goalMode,
          tasks: recorded,
          messages: store.listMessages(conversation),
        };
      } catch (err) {
        if (err?.code === 'TURN_CANCELLED' || turnHandle.isManuallyStopped()) {
          outcomeState = 'cancelled';
          store.db.prepare("UPDATE sa_requests SET state='CANCELLED' WHERE request=?").run(request);
          return {
            mode: 'cancelled',
            cancelled: true,
            runId: emittedRunId,
            tasks: emittedRunId ? store.tasks(emittedRunId) : [],
            messages: store.listMessages(conversation),
          };
        }
        outcomeState = 'failed';
        errorMessage = err?.message || 'PLANNING_FAILED';
        store.db.prepare("UPDATE sa_requests SET state='FAILED' WHERE request=?").run(request);
        if (['MENTION_AGENT_UNAVAILABLE', 'WORKFLOW_DRIVER_UNAVAILABLE', 'WORKFLOW_GIT_REQUIRED'].includes(err?.code)) {
          throw err;
        }
        throw new Error(err?.message || 'PLANNING_FAILED');
      } finally {
        clearPendingDirectApprovalsForConversation(conversation);
        activeDirectConversations.delete(conversation);
        emitConversationReplying(conversation, false, emittedRunId);
        turnHandle.finish({ outcome: outcomeState, runId: emittedRunId, errorMessage });
      }
    }

    handle('agents:allocate', async (goal, team, request, conversation, mentions, executionMode, extra = {}) => {
      if (
        typeof goal !== 'string' || !goal.trim() || goal.length > 16000 ||
        !Array.isArray(team) || team.length > 12 || team.some(id => typeof id !== 'string')
      ) {
        throw new Error('Invalid plan input');
      }
      return executeAllocateTurn({ goal, team, request, conversation, mentions, executionMode, extra });
    });

    // Task Execution, Review, Repair, Merge & Approvals
    handle('tasks:dispatch', async (id, idempotencyKey) => {
      const { done: _done, ...serializable } = await orchestrator.dispatchTask(id, {
        idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : null,
      });
      return serializable;
    });
    handle('tasks:dispatch_parallel', async runId => {
      const results = await orchestrator.dispatchAllReady(runId);
      return Array.isArray(results) ? results.map(({ done: _done, ...rest }) => rest) : [];
    });
    handle('tasks:cancel', id => orchestrator.cancelTask(id));
    handle('tasks:retry', (id, expectedVersion) =>
      orchestrator.retryTask(id, { expectedVersion: Number.isInteger(expectedVersion) ? expectedVersion : undefined })
    );
    handle('tasks:status', ids => {
      if (!Array.isArray(ids) || ids.length > 24 || ids.some(id => typeof id !== 'string')) {
        throw new Error('Invalid tasks');
      }
      return ids.map(id => store.get(id));
    });
    handle('tasks:snapshot', (opts = {}) => {
      const safeOpts = opts && typeof opts === 'object' ? opts : {};
      const conversationId = typeof safeOpts.conversationId === 'string' && safeOpts.conversationId.trim()
        ? safeOpts.conversationId.trim()
        : null;
      const scope = safeOpts.scope === 'all'
        ? 'all'
        : (safeOpts.scope === 'conversation' ? 'conversation' : 'project');
      return store.getTaskSnapshot({
        scope,
        projectRoot: scope === 'project' ? activeProjectRoot : null,
        conversationId: scope === 'conversation' ? conversationId : null,
      });
    });
    handle('tasks:review', async (runId, options = {}) => {
      const { reviewTask, integration } = await orchestrator.requestReview(runId, options ?? {});
      await orchestrator.dispatchTask(reviewTask.taskId);
      return { reviewTask: store.get(reviewTask.taskId), integration };
    });
    handle('tasks:evaluate_review', reviewTaskId => orchestrator.evaluateReviewOutcome(reviewTaskId));
    handle('tasks:merge', (runId, targetBranch) =>
      orchestrator.requestMerge(runId, { targetBranch: typeof targetBranch === 'string' ? targetBranch : undefined })
    );
    handle('approval:resolve', (approvalId, decision, actionDigest) => {
      const directEntry = pendingDirectApprovals.get(approvalId);
      if (directEntry) {
        if (directEntry.approval.actionDigest !== actionDigest) {
          const err = new Error('Approval actionDigest mismatch: operation parameters changed');
          err.code = 'APPROVAL_DIGEST_MISMATCH';
          throw err;
        }
        const { storedDecision, rawDecision, grantSession } = normalizeApprovalDecision(decision);
        pendingDirectApprovals.delete(approvalId);
        if (grantSession && directEntry.approval.conversationId && directEntry.approval.payload?.toolKey) {
          sessionPermissionGrants.grant(directEntry.approval.conversationId, directEntry.approval.payload.toolKey);
        }
        emitRuntimeEvent({
          schemaVersion: 1,
          eventId: randomUUID(),
          type: 'direct.approval_resolved',
          conversationId: directEntry.approval.conversationId,
          payload: { approvalId, decision: storedDecision, rawDecision, grantSession },
          timestamp: new Date().toISOString(),
        });
        directEntry.resolve(rawDecision);
        return {
          approval: { ...directEntry.approval, decision: storedDecision, rawDecision, grantSession },
          executed: storedDecision === 'approved',
          direct: true,
        };
      }
      if (typeof approvalId === 'string' && approvalId.startsWith('direct-ap-')) {
        return { ok: false, expired: true, direct: true };
      }
      return orchestrator.resolveApproval(approvalId, decision, actionDigest);
    });
    handle('delivery:ensure', (runId, opts = {}) => store.ensureDeliveryForRun(runId, opts || {}));
    handle('delivery:accept', payload => orchestrator.acceptDelivery(payload || {}));
    handle('delivery:request_changes', payload => orchestrator.requestDeliveryChanges(payload || {}));
    handle('delivery:list_work', workId => store.listDeliveriesForWork(workId));
    handle('workflow:pause', workId => {
      if (typeof workId !== 'string' || !workId.trim()) throw new Error('Invalid workId');
      return orchestrator.pauseDuoWorkflow(workId.trim());
    });
    handle('workflow:resume', async workId => {
      if (typeof workId !== 'string' || !workId.trim()) throw new Error('Invalid workId');
      return orchestrator.resumeDuoWorkflow(workId.trim(), { awaitLoop: false, settings: currentSettings });
    });
    handle('workflow:retry_verify', async workId => {
      if (typeof workId !== 'string' || !workId.trim()) throw new Error('Invalid workId');
      return orchestrator.retryDuoVerification(workId.trim(), { awaitLoop: false, settings: currentSettings });
    });
    handle('workflow:add_guidance', payload => {
      const workId = payload?.workId;
      const content = payload?.content;
      if (typeof workId !== 'string' || !workId.trim()) throw new Error('Invalid workId');
      return orchestrator.addDuoGuidance(workId.trim(), content, { targetRole: payload?.targetRole });
    });
    handle('workflow:stop', payload => {
      const workId = typeof payload === 'string' ? payload : payload?.workId;
      const reason = typeof payload === 'object' ? payload?.reason : undefined;
      if (typeof workId !== 'string' || !workId.trim()) throw new Error('Invalid workId');
      return orchestrator.stopDuoWorkflow(workId.trim(), reason);
    });
    handle('duo:presets', () => ([
      ...BUILTIN_DUO_PRESETS,
      ...sanitizeDuoPresets(currentSettings.duoPresets),
    ]));
    handle('workflow:handoffs', workId => {
      if (typeof workId !== 'string' || !workId.trim()) return [];
      return store.listHandoffsForWork(workId.trim(), { includeArtifacts: true });
    });
    handle('events:replay', (runId, afterSeq, limit) => store.replayEvents(runId, afterSeq, limit));

    const windowStateFile = path.join(userDataDir, 'window-state.json');
    const savedBounds = await loadWindowState(windowStateFile);
    const win = openWindow(savedBounds, windowStateFile);
    if (!isE2E) {
      win.once('ready-to-show', () => {
        settings.read().then(s => {
          if (s?.provider && s.provider !== 'acp') {
            const t = setTimeout(() => prewarmMastraWorker(), 1200);
            t.unref?.();
          }
        }).catch(() => {});
      });
    }
    let confirmedClose = false;
    let closingPromptOpen = false;
    win.on('close', e => {
      if (confirmedClose || isE2E || !currentSettings.confirmOnQuit || getActiveWorkerCount() === 0) return;
      e.preventDefault();
      if (closingPromptOpen) return;
      closingPromptOpen = true;
      void dialog.showMessageBox(win, {
        type: 'warning',
        buttons: ['继续运行', '退出应用'],
        defaultId: 0,
        cancelId: 0,
        title: '存在正在执行的子任务',
        message: `当前有 ${getActiveWorkerCount()} 个子 Agent 任务正在运行，确定要退出 Orca 吗？`,
        detail: '退出后未完成的尝试将在下次启动时标记为「中断待核查」，不会自动重放。',
      }).then(({ response }) => {
        if (response === 1 && !win.isDestroyed()) {
          confirmedClose = true;
          win.close();
        }
      }).catch(() => {}).finally(() => {
        closingPromptOpen = false;
      });
    });

    app.on('before-quit', () => {
      clearTimeout(watchDebounce);
      if (fsWatcher) {
        try { fsWatcher.close(); } catch {}
        fsWatcher = null;
      }
      antigravityAuthManager.cancelAll();
      antigravityInstaller.cancel();
      if (activeCloneController) {
        try { activeCloneController.abort(); } catch {}
        activeCloneController = null;
      }
      for (const [, entry] of pendingDirectApprovals.entries()) {
        try { entry.resolve('cancel'); } catch {}
      }
      pendingDirectApprovals.clear();
      shutdownAllWarmAcpSessions();
      try { orchestrator.duoWorkflow.shutdownAll(); } catch {}
      shutdownAllWorkers();
      shutdownMastraWorker();
      pluginRegistry.shutdownAll();
      notificationCoordinator.dispose();
      taskScheduler.dispose();
      terminalManager.disposeAll();
      turnQueue.destroy();
      logger.info('app', 'Orca shutting down cleanly');
      try { store.db.close(); } catch {}
    });

    app.on('activate', () => {
      const [existing] = BrowserWindow.getAllWindows();
      if (existing) present(existing);
      else openWindow(savedBounds, windowStateFile);
    });
  });
}

app.on('window-all-closed', () => app.quit());
