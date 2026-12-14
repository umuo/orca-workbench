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
import { OrchestrationAutoSupervisor } from './runtime/orchestration-auto-supervisor.mjs';
import { canRunMarkCompleted } from './runtime/review-outcome.mjs';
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
  readSafeProjectFile,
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
import { registerRolesIpc } from './runtime/ipc/roles-ipc.mjs';
import { registerProjectGitIpc } from './runtime/ipc/project-git-ipc.mjs';
import { registerSettingsMiscIpc } from './runtime/ipc/settings-misc-ipc.mjs';
import { registerConversationsIpc } from './runtime/ipc/conversations-ipc.mjs';
import { registerProvidersIpc } from './runtime/ipc/providers-ipc.mjs';
import { runWorkspaceTests } from './runtime/test-runner.mjs';
import { extractMentionsFromText, resolveMentions } from './runtime/roles.mjs';
import { discoverSkills, loadSkillBody } from './runtime/skills.mjs';
import {
  WORKFLOW_MODE_ORCHESTRATION,
  ORCHESTRATION_EMPTY_GOAL_MESSAGE,
  ORCHESTRATION_NO_EXECUTORS_MESSAGE,
  ORCHESTRATION_PLAN_REQUIRED_MESSAGE,
  createOrchestrationError,
  parseSlashOrchestrationInput,
  parseTurnDirectives as parseTurnDirectivesShared,
  resolveOrchestrationExecutionPolicy,
  resolveOrchestrationTargetConversation,
  buildWorkerTaskInstructions,
} from './runtime/orchestration-directive.mjs';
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

    let mainQuotaWaitSeq = 0;
    const activeMainQuotaWaitsByConv = new Map();

    function computeMainWaitAffectsRunTasks(conversationId, runId = null, scopeKind = 'turn') {
      if (scopeKind === 'workflow') return true;
      const ACTIVE_TASK_STATES = new Set([
        'RUNNING', 'READY', 'BLOCKED', 'WAITING_AGENT', 'WAITING_USER_INPUT', 'WAITING_APPROVAL', 'CANCEL_REQUESTED',
      ]);
      const targetRunId = runId || (() => {
        try {
          return store.db.prepare('SELECT latest_run_id FROM sa_conversations WHERE id=?').get(conversationId)?.latest_run_id || null;
        } catch {
          return null;
        }
      })();
      if (!targetRunId) return false;
      try {
        return store.tasks(targetRunId).some(t => t && ACTIVE_TASK_STATES.has(t.state));
      } catch {
        return false;
      }
    }

    function isMainQuotaWaitStillLive(entry) {
      if (!entry || !entry.conversationId || !entry.waitId) return false;
      if (entry.scopeKind === 'workflow') {
        return Boolean(entry.runId && orchestrator.activeWorkflows.has(entry.runId));
      }
      if (!activeDirectConversations.has(entry.conversationId)) return false;
      if (entry.turnId) {
        try {
          const exec = turnQueue.getExecutionState(entry.conversationId);
          if (exec?.activeTurnId !== entry.turnId) return false;
        } catch {
          return false;
        }
      }
      return true;
    }

    function trackAndDecorateMainQuotaPayload(conversationId, payload, runId = null, ownerCtx = {}) {
      if (!payload || payload.kind !== 'stage' || !('quotaWait' in payload)) {
        return { payload, suppress: false };
      }
      const turnId = typeof ownerCtx?.turnId === 'string' && ownerCtx.turnId.trim() ? ownerCtx.turnId.trim() : null;
      const scopeKind = ownerCtx?.scopeKind === 'workflow' ? 'workflow' : 'turn';
      const existing = activeMainQuotaWaitsByConv.get(conversationId) || null;
      const rawQw = payload.quotaWait;

      if (rawQw && typeof rawQw === 'object' && rawQw.provider === 'codex' && ['waiting', 'waiting_slot', 'resuming'].includes(rawQw.status)) {
        const sameOwner = Boolean(
          existing
          && existing.scopeKind === scopeKind
          && (existing.turnId || null) === (turnId || null)
          && (existing.runId || null) === (runId || null),
        );
        const seq = sameOwner ? existing.seq : (++mainQuotaWaitSeq);
        const waitId = sameOwner ? existing.waitId : `mqw-${seq}-${randomUUID().slice(0, 8)}`;
        const affectsRunTasks = computeMainWaitAffectsRunTasks(conversationId, runId, scopeKind);
        const record = {
          waitId,
          seq,
          conversationId,
          runId: runId || null,
          turnId,
          scopeKind,
          provider: 'codex',
          resetAt: rawQw.resetAt ?? null,
          status: rawQw.status,
          label: typeof payload.label === 'string' ? payload.label : '',
          affectsRunTasks,
          createdAt: sameOwner ? existing.createdAt : Date.now(),
        };
        activeMainQuotaWaitsByConv.set(conversationId, record);
        return {
          suppress: false,
          payload: {
            ...payload,
            quotaWait: {
              provider: record.provider,
              resetAt: record.resetAt,
              status: record.status,
              waitId: record.waitId,
              seq: record.seq,
              turnId: record.turnId,
              runId: record.runId,
              scopeKind: record.scopeKind,
              affectsRunTasks: record.affectsRunTasks,
            },
          },
        };
      }

      // quotaWait === null clear: never allow a stale turn/workflow to clear a newer wait!
      if (existing && turnId && existing.turnId && existing.turnId !== turnId) {
        return { payload: null, suppress: true };
      }
      const clearedWaitId = existing?.waitId || null;
      const clearedTurnId = turnId || existing?.turnId || null;
      if (existing) activeMainQuotaWaitsByConv.delete(conversationId);
      return {
        suppress: false,
        payload: {
          ...payload,
          quotaWait: null,
          clearedWaitId,
          turnId: clearedTurnId,
        },
      };
    }

    function clearMainQuotaWaitForOwner(conversationId, { turnId = null, runId = null, stage = 'quota_wait_cleared' } = {}) {
      if (!conversationId) return;
      const existing = activeMainQuotaWaitsByConv.get(conversationId) || null;
      if (!existing) return;
      if (turnId && existing.turnId && existing.turnId !== turnId) return;
      activeMainQuotaWaitsByConv.delete(conversationId);
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('runtime:event', {
          schemaVersion: 1,
          eventId: randomUUID(),
          type: 'conversation.stream',
          conversationId,
          runId: runId ?? existing.runId ?? null,
          kind: 'stage',
          stage,
          label: '',
          quotaWait: null,
          clearedWaitId: existing.waitId,
          turnId: existing.turnId,
          timestamp: new Date().toISOString(),
        });
      }
    }

    function emitConversationStream(conversationId, payload, runId = null, ownerCtx = {}) {
      if (!conversationId || !payload || !mainWin || mainWin.isDestroyed()) return;
      const isQuotaClear = payload.kind === 'stage' && payload.quotaWait === null;
      if (!activeDirectConversations.has(conversationId) && !isQuotaClear) return;
      const decorated = trackAndDecorateMainQuotaPayload(conversationId, payload, runId, ownerCtx);
      if (decorated.suppress || !decorated.payload) return;
      mainWin.webContents.send('runtime:event', {
        schemaVersion: 1,
        eventId: randomUUID(),
        type: 'conversation.stream',
        conversationId,
        runId,
        ...decorated.payload,
        timestamp: new Date().toISOString(),
      });
    }

    function emitSupervisorQuotaStream(conversationId, payload, runId = null, ownerCtx = {}) {
      if (!conversationId || !payload || !mainWin || mainWin.isDestroyed()) return;
      if (payload.kind !== 'stage' || !('quotaWait' in payload)) return;
      const decorated = trackAndDecorateMainQuotaPayload(conversationId, payload, runId, {
        ...ownerCtx,
        scopeKind: 'workflow',
      });
      if (decorated.suppress || !decorated.payload) return;
      mainWin.webContents.send('runtime:event', {
        schemaVersion: 1,
        eventId: randomUUID(),
        type: 'conversation.stream',
        conversationId,
        runId,
        ...decorated.payload,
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

    let orchestrationAutoSupervisor = null;

    const reportedTaskResults = new Set();
    store.subscribe(evt => {
      if (evt?.type !== 'task.updated' || !evt.taskId) return;
      const isTaskSucceeded = evt?.payload?.state === 'SUCCEEDED';
      const isAcceptancePassed = evt?.payload?.acceptanceState === 'passed';
      if (!isTaskSucceeded && !isAcceptancePassed) return;
      queueMicrotask(() => {
        try {
          const task = store.get(evt.taskId);
          const run = store.getRun(task.runId);
          if (!run?.conversationId) return;
          if (
            isTaskSucceeded &&
            !reportedTaskResults.has(evt.taskId) &&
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
            !orchestrationAutoSupervisor?.isManagedActiveOrPending(run.runId) &&
            !orchestrator.isWorkflowRunning(run.runId) &&
            canRunMarkCompleted(run)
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

    orchestrationAutoSupervisor = new OrchestrationAutoSupervisor({
      store,
      orchestrator,
      resolveModel: ({ agents } = {}) => settings.resolve(agents ? { agents } : undefined),
      getAgents: () => listAgents(),
      getTimeoutMs: () => currentSettings.taskTimeoutSec * 1000,
      logger,
    });

    const turnQueue = new TurnQueueCoordinator({
      store,
      orchestrator,
      resolveCoordinatorMeta: () => latestCoordinatorMeta,
      emitEvent: emitRuntimeEvent,
      isAutoSupervisionPending: runId => orchestrationAutoSupervisor.isPendingWake(runId),
      onTurnSettled: (conversationId, runId) => orchestrationAutoSupervisor.onTurnSettled(conversationId, runId),
      onManualStop: ({ conversationId, runId }) => {
        if (runId) orchestrationAutoSupervisor.onRunManuallyStopped(runId);
        if (conversationId) orchestrationAutoSupervisor.onConversationStopped(conversationId);
      },
      executeTurn: async ({ conversationId, item }) => {
        const allAgents = await listAgents();
        const team = item.team?.length
          ? item.team
          : allAgents.filter(a => a.canExecute).map(a => a.id);
        const parsedOrch = parseSlashOrchestrationInput(item.content, {
          orchestrationMode: Boolean(item.directives?.orchestrationMode),
        });
        if (parsedOrch.isOrchestration) {
          const res = await executeAllocateTurn({
            goal: item.content,
            team,
            request: randomUUID(),
            conversation: conversationId,
            mentions: item.mentions || [],
            executionMode: item.executionMode || 'step',
            extra: { ...(item.directives || {}), orchestrationMode: true, goalMode: false },
          });
          return { outcome: res?.cancelled ? 'cancelled' : 'succeeded', runId: res?.runId ?? null };
        }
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
    orchestrationAutoSupervisor.setTurnQueue(turnQueue);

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

    registerProvidersIpc({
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
    registerRolesIpc({
      handle,
      store,
      listAgents,
      dialog,
      app,
      getMainWindow: () => mainWin,
      isE2E,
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
      try { orchestrationAutoSupervisor.onConversationStopped(conversationId); } catch {}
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
    registerSettingsMiscIpc({
      handle,
      store,
      defaultAcpComplianceGuard,
      logger,
      notificationCoordinator,
      getActiveProjectRoot: () => activeProjectRoot,
    });
    registerProjectGitIpc({
      handle,
      getActiveProjectRoot: () => activeProjectRoot,
      emitWorkspaceChanged,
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
    registerConversationsIpc({
      handle,
      store,
      evictWarmAcpSession,
      stopAndDeleteConversation,
      canonicalDir,
      activeDirectConversations,
      turnQueue,
      cancelRun: runId => {
        orchestrationAutoSupervisor.onRunManuallyStopped(runId);
        turnQueue.onRunManuallyStopped(runId);
        return orchestrator.cancelRun(runId);
      },
      isWorkflowRunning: runId => {
        if (!orchestrator.isWorkflowRunning(runId) && !orchestrationAutoSupervisor.isPendingWake(runId)) return false;
        try {
          const st = store.getRun(runId)?.status;
          if (['CANCELLED', 'CANCELLING', 'COMPLETED'].includes(st)) return false;
        } catch {}
        return true;
      },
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
      clearMainQuotaWaitForOwner(conversationId, { stage: 'quota_wait_cancelled' });
      orchestrationAutoSupervisor.onConversationStopped(conversationId);
      clearPendingDirectApprovalsForConversation(conversationId);
      evictWarmAcpSession(conversationId);
      return turnQueue.stopConversation(conversationId);
    });

    handle('quota:main_wait_state', () => {
      const live = [];
      for (const [convId, entry] of [...activeMainQuotaWaitsByConv.entries()]) {
        if (!isMainQuotaWaitStillLive(entry)) {
          activeMainQuotaWaitsByConv.delete(convId);
          continue;
        }
        live.push({
          conversationId: entry.conversationId,
          runId: entry.runId,
          turnId: entry.turnId,
          scopeKind: entry.scopeKind,
          waitId: entry.waitId,
          seq: entry.seq,
          provider: entry.provider,
          resetAt: entry.resetAt,
          status: entry.status,
          label: entry.label,
          affectsRunTasks: computeMainWaitAffectsRunTasks(entry.conversationId, entry.runId, entry.scopeKind),
        });
      }
      return live;
    });

    handle('conversations:cancel_quota_wait', payload => {
      if (!payload || typeof payload !== 'object') {
        const err = new Error('无效的主会话额度取消参数。');
        err.code = 'MAIN_QUOTA_WAIT_INVALID';
        throw err;
      }
      const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
      const waitId = typeof payload.waitId === 'string' ? payload.waitId.trim() : '';
      const expectedRunId = typeof payload.runId === 'string' && payload.runId.trim() ? payload.runId.trim() : null;
      const expectedTurnId = typeof payload.turnId === 'string' && payload.turnId.trim() ? payload.turnId.trim() : null;
      if (!conversationId || !waitId) {
        const err = new Error('缺少必需的会话或等待标识，已拒绝取消操作。');
        err.code = 'MAIN_QUOTA_WAIT_INVALID';
        throw err;
      }

      const active = activeMainQuotaWaitsByConv.get(conversationId) || null;
      if (!active) {
        const err = new Error('当前主会话额度等待已结束或已失效，已拦截过期取消操作，未停止其他任务。');
        err.code = 'MAIN_QUOTA_WAIT_STALE';
        throw err;
      }
      if (active.waitId !== waitId) {
        const err = new Error('该对话已进入新的等待或执行轮次，已拦截过期取消操作，未误停当前任务。');
        err.code = 'MAIN_QUOTA_WAIT_STALE';
        throw err;
      }
      if (expectedTurnId && active.turnId && active.turnId !== expectedTurnId) {
        const err = new Error('原执行轮次已切换，已拦截过期取消操作，未误停当前任务。');
        err.code = 'MAIN_QUOTA_WAIT_STALE';
        throw err;
      }
      if (expectedRunId && active.runId && active.runId !== expectedRunId) {
        const err = new Error('原所属运行轮次已变化，已拦截过期取消操作，未误停当前任务。');
        err.code = 'MAIN_QUOTA_WAIT_STALE';
        throw err;
      }
      if (!isMainQuotaWaitStillLive(active)) {
        clearMainQuotaWaitForOwner(conversationId, { turnId: active.turnId, runId: active.runId });
        const err = new Error('原额度等待对应的会话已结束或已恢复执行，已拦截过期取消操作。');
        err.code = 'MAIN_QUOTA_WAIT_STALE';
        throw err;
      }

      const affectsRunTasks = computeMainWaitAffectsRunTasks(conversationId, active.runId, active.scopeKind);
      clearMainQuotaWaitForOwner(conversationId, {
        turnId: active.turnId,
        runId: active.runId,
        stage: 'quota_wait_cancelled',
      });
      orchestrationAutoSupervisor.onConversationStopped(conversationId);
      clearPendingDirectApprovalsForConversation(conversationId);
      evictWarmAcpSession(conversationId);
      const stopRes = turnQueue.stopConversation(conversationId);
      return {
        ...stopRes,
        stopped: true,
        waitId: active.waitId,
        conversationId,
        runId: active.runId,
        turnId: active.turnId,
        affectsRunTasks,
      };
    });

    function launchSupervisorLoop(runId, teamIds, opts = {}) {
      let run = null;
      try { run = store.getRun(runId); } catch {}
      if (run?.workflowMode === WORKFLOW_MODE_ORCHESTRATION) {
        const { promise: _promise, ...serializable } = orchestrationAutoSupervisor.startRun(runId, {
          teamIds,
          maxTurns: opts.maxTurns ?? 6,
          autopilotMode: opts.autopilotMode,
          runtimeMode: opts.runtimeMode,
          interactionMode: opts.interactionMode,
          model: opts.model ?? null,
        });
        return serializable;
      }
      if (run && ['COMPLETED', 'CANCELLED', 'CANCELLING', 'REPAIR_LIMIT_REACHED'].includes(run.status)) {
        return { started: false, alreadyRunning: false, reason: 'run_settled', status: run.status, runId };
      }
      if (orchestrator.isWorkflowRunning(runId)) {
        return { started: false, alreadyRunning: true, runId };
      }
      if (run) {
        if ((run.approvals || []).some(a => a.decision === 'pending')) {
          return { started: false, alreadyRunning: false, reason: 'waiting_approval', runId };
        }
        const tasks = run.tasks || [];
        const hasReady = tasks.some(t => t.state === 'READY' && t.kind !== 'merge');
        const hasWaitingQuestion = Boolean(
          (run.questions || []).some(q => q.status === 'pending')
          || tasks.some(t => t.state === 'WAITING_USER_INPUT'),
        );
        if (hasWaitingQuestion && !hasReady) {
          return { started: false, alreadyRunning: false, reason: 'waiting_user_input', runId };
        }
        const hasRunning = tasks.some(t => ['RUNNING', 'WAITING_AGENT', 'CANCEL_REQUESTED'].includes(t.state));
        const allDone = tasks.length > 0 && tasks.every(t => t.state === 'SUCCEEDED');
        const hasCompletedExec = tasks.some(t => t.state === 'SUCCEEDED' && ['execute', 'repair'].includes(t.kind));
        const hasFailedOrCancelled = tasks.some(t => ['FAILED', 'INTERRUPTED', 'CANCELLED'].includes(t.state));
        if (!hasReady && !hasRunning && !(allDone && hasCompletedExec)) {
          return {
            started: false,
            alreadyRunning: false,
            reason: hasFailedOrCancelled ? 'needs_intervention' : 'no_actionable_tasks',
            runId,
          };
        }
      }
      orchestrator.activeWorkflows.add(runId);
      turnQueue.onWorkflowStarted(runId);
      const wfTurnId = `wf-loop-${runId}-${randomUUID().slice(0, 8)}`;
      const supervisorConvId = (() => {
        try { return store.getRun(runId)?.conversationId || null; } catch { return null; }
      })();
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
            onProgress: evt => {
              if (supervisorConvId && evt && evt.kind === 'stage' && 'quotaWait' in evt) {
                emitSupervisorQuotaStream(supervisorConvId, evt, runId, { turnId: wfTurnId, scopeKind: 'workflow' });
              }
            },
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
          if (supervisorConvId) {
            clearMainQuotaWaitForOwner(supervisorConvId, { turnId: wfTurnId, runId });
          }
          orchestrator.activeWorkflows.delete(runId);
          turnQueue.onWorkflowSettled(runId);
        }
      })();
      return { started: true, alreadyRunning: false, runId };
    }

    async function parseTurnDirectives(rawText, extra = {}) {
      return parseTurnDirectivesShared(rawText, extra, {
        projectRoot: activeProjectRoot,
        extraSkills: pluginRegistry.getEnabledSkills(),
        discoverSkills,
        loadSkillBody,
      });
    }

    handle('runs:auto', (runId, teamIds) => {
      if (typeof runId !== 'string' || !runId) throw new Error('Invalid runId');
      return launchSupervisorLoop(runId, Array.isArray(teamIds) ? teamIds : null);
    });

    async function executeFollowUpTurn({ runId, text, team, mentions, executionMode, extra = {} }) {
      const run = store.getRun(runId);
      const isSteerCheckpoint = Boolean(extra?.isSteerCheckpoint);
      if (!isSteerCheckpoint) {
        const parsedOrch = parseSlashOrchestrationInput(text, {
          orchestrationMode: Boolean(extra?.orchestrationMode),
        });
        if (parsedOrch.isOrchestration) {
          if (parsedOrch.emptyGoal) {
            throw createOrchestrationError('ORCHESTRATION_GOAL_REQUIRED', ORCHESTRATION_EMPTY_GOAL_MESSAGE);
          }
          const sourceModes = run.conversationId ? store.getConversationModes(run.conversationId) : null;
          const sourceProjectRoot = resolveConversationProjectRoot(run.conversationId, run.projectRoot);
          const freshConversationId = randomUUID();
          const allocRes = await executeAllocateTurn({
            goal: text,
            team,
            request: randomUUID(),
            conversation: freshConversationId,
            mentions,
            executionMode,
            extra: {
              ...extra,
              orchestrationMode: true,
              goalMode: false,
              projectRoot: extra?.projectRoot ?? sourceProjectRoot,
              ...(extra?.runtimeMode === undefined && sourceModes?.runtimeMode != null ? { runtimeMode: sourceModes.runtimeMode } : {}),
              ...(extra?.interactionMode === undefined && sourceModes?.interactionMode != null ? { interactionMode: sourceModes.interactionMode } : {}),
              ...(extra?.autopilotMode === undefined && typeof sourceModes?.autopilotMode === 'boolean' ? { autopilotMode: sourceModes.autopilotMode } : {}),
            },
          });
          const newRun = allocRes?.runId ? store.getRun(allocRes.runId) : null;
          return {
            ...allocRes,
            redirectedToNewConversation: true,
            redirectedFromRunId: runId,
            conversationId: allocRes?.conversationId || freshConversationId,
            reply: allocRes?.reply || `已在新协作会话中启动 /orchestration 多智能体协作任务（${(allocRes?.tasks || []).length} 个子任务）。`,
            addedTasks: allocRes?.tasks || [],
            run: newRun,
          };
        }
      }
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
            if (run.conversationId) {
              emitConversationStream(run.conversationId, evt, runId, {
                turnId: turnHandle?.turnId || null,
                scopeKind: 'turn',
              });
            }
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
          clearMainQuotaWaitForOwner(run.conversationId, { turnId: turnHandle?.turnId || null, runId });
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
        typeof text !== 'string' || text.length > 16000 ||
        !Array.isArray(team) || team.length > 12 || team.some(id => typeof id !== 'string')
      ) {
        throw new Error('Invalid follow-up input');
      }
      if (!text.trim()) {
        if (extra?.orchestrationMode) {
          throw createOrchestrationError('ORCHESTRATION_GOAL_REQUIRED', ORCHESTRATION_EMPTY_GOAL_MESSAGE);
        }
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

      const targetConv = resolveOrchestrationTargetConversation({
        store,
        requestedConversationId: conversation,
        requestId: request,
        orchestrationMode: directives.orchestrationMode,
      });
      const effectiveConversation = targetConv.conversationId;
      const modeSourceExtra = {
        ...extra,
        ...(extra?.runtimeMode === undefined && targetConv.inheritedModes?.runtimeMode != null ? { runtimeMode: targetConv.inheritedModes.runtimeMode } : {}),
        ...(extra?.interactionMode === undefined && targetConv.inheritedModes?.interactionMode != null ? { interactionMode: targetConv.inheritedModes.interactionMode } : {}),
        ...(extra?.autopilotMode === undefined && typeof targetConv.inheritedModes?.autopilotMode === 'boolean' ? { autopilotMode: targetConv.inheritedModes.autopilotMode } : {}),
      };
      const resolvedModes = resolveEffectiveConversationModes(effectiveConversation, modeSourceExtra);
      const policy = resolveOrchestrationExecutionPolicy({
        orchestrationMode: directives.orchestrationMode,
        goalMode: directives.goalMode,
        executionMode,
        interactionMode: resolvedModes.interactionMode,
        runtimeMode: resolvedModes.runtimeMode,
        autopilotMode: resolvedModes.autopilotMode,
        autoDispatchReady: currentSettings.autoDispatchReady,
      });
      const { runtimeMode, interactionMode, autopilotMode, isDuoMode } = policy;

      // Enforce T02 and team availability immediately before reserving or calling the supervisor model.
      const resolvedMentions = isDuoMode
        ? []
        : resolveMentions(rawMentions, roles, allAgents, team);
      const allowedTeam = allAgents.filter(a => a.canExecute && team.includes(a.id));
      if (directives.orchestrationMode && allowedTeam.length === 0) {
        throw createOrchestrationError('ORCHESTRATION_NO_EXECUTORS', ORCHESTRATION_NO_EXECUTORS_MESSAGE);
      }
      const coordMeta = await syncCoordinatorMeta(allAgents);

      const previous = store.reserve(request, effectiveConversation, goal, team);
      if (previous) return previous;

      const historyMessages = directives.orchestrationMode ? [] : store.listMessages(effectiveConversation);
      const { contextText, cleanAttachments, cleanFileRefs } = await buildTurnAttachmentAndFileContext(extra);
      const turnProjectRoot = resolveConversationProjectRoot(
        effectiveConversation,
        (typeof extra?.projectRoot === 'string' && extra.projectRoot.trim() ? extra.projectRoot.trim() : null)
          || targetConv.inheritedProjectRoot
          || null,
      );
      const convTitleSource = directives.orchestrationMode ? directives.text : goal.trim();
      store.upsertConversation({
        id: effectiveConversation,
        title: convTitleSource.slice(0, 120) || '新对话',
        projectRoot: turnProjectRoot,
      });
      if (
        modeSourceExtra?.runtimeMode !== undefined
        || modeSourceExtra?.interactionMode !== undefined
        || modeSourceExtra?.autopilotMode !== undefined
      ) {
        store.setConversationModes(effectiveConversation, {
          ...(modeSourceExtra?.runtimeMode !== undefined ? { runtimeMode: modeSourceExtra.runtimeMode } : {}),
          ...(modeSourceExtra?.interactionMode !== undefined ? { interactionMode: modeSourceExtra.interactionMode } : {}),
          ...(modeSourceExtra?.autopilotMode !== undefined ? { autopilotMode: modeSourceExtra.autopilotMode } : {}),
        });
      }
      const userMsg = store.addMessage({
        conversationId: effectiveConversation,
        runId: null,
        role: 'user',
        content: (directives.orchestrationMode ? directives.text : goal.trim()),
        mentions: resolvedMentions,
        metadata: {
          kind: 'direct_user',
          skills: directives.skillIds,
          goalMode: policy.goalMode,
          orchestrationMode: directives.orchestrationMode,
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
        conversationId: effectiveConversation,
        runId: null,
        kind: 'allocate',
        meta: coordMeta,
      });
      activeDirectConversations.add(effectiveConversation);
      emitConversationReplying(effectiveConversation, true, null);
      try {
        if (isDuoMode) {
          const duoCfg = extra?.duoConfig && typeof extra.duoConfig === 'object' ? extra.duoConfig : {};
          const started = await orchestrator.startDuoWorkflow({
            ...duoCfg,
            mode: executionMode,
            goal: `${directives.text || goal.trim()}${contextText}`,
            conversationId: effectiveConversation,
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
            messages: store.listMessages(effectiveConversation),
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
          skillContexts: directives.workerSkillContexts,
          coordinatorSkillContexts: directives.coordinatorSkillContexts,
          projectMemoryPrompt: store.getEffectiveProjectMemoryPrompt(turnProjectRoot || ''),
          goalMode: policy.goalMode,
          orchestrationMode: directives.orchestrationMode,
          acpCommand: directives.acpCommand,
          projectRoot: turnProjectRoot,
          runtimeMode,
          interactionMode,
          sessionGrants: sessionPermissionGrants,
          scopeKey: effectiveConversation,
          onPermissionRequest: createDirectPermissionHandler(effectiveConversation),
          timeoutMs: currentSettings.planningTimeoutSec * 1000,
          onRegisterLive: live => turnHandle.registerLiveSession(live),
          onProgress: evt => {
            if (evt && ['tool', 'permission'].includes(evt.kind)) {
              directWorkLogEvents.push({ ...evt, ts: Date.now() });
            }
            emitConversationStream(effectiveConversation, evt, emittedRunId, {
              turnId: turnHandle.turnId,
              scopeKind: 'turn',
            });
          },
        });

        if (outcome.mode === 'direct') {
          if (directives.orchestrationMode) {
            throw createOrchestrationError('ORCHESTRATION_PLAN_REQUIRED', ORCHESTRATION_PLAN_REQUIRED_MESSAGE);
          }
          store.db.prepare("UPDATE sa_requests SET state='DIRECT' WHERE request=?").run(request);
          store.addMessage({
            conversationId: effectiveConversation,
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
            messages: store.listMessages(effectiveConversation),
          };
        }

        const extraInstructions = buildWorkerTaskInstructions({
          workerSkillContexts: directives.workerSkillContexts,
          contextText,
        });
        const enrichedPlan = extraInstructions.length
          ? outcome.plan.map(t => ({ ...t, instructions: [...(t.instructions || []), ...extraInstructions] }))
          : outcome.plan;

        const recordedGoal = directives.orchestrationMode ? directives.text : goal;
        const recorded = store.record(recordedGoal, enrichedPlan, request, {
          conversation: effectiveConversation,
          mentions: resolvedMentions,
          projectRoot: turnProjectRoot,
          budget: store.policy,
          skipUserMessage: true,
          userMessageId: userMsg.id,
          ...(directives.orchestrationMode ? { workflowMode: WORKFLOW_MODE_ORCHESTRATION } : {}),
        });
        const runId = recorded[0]?.runId;
        emittedRunId = runId || null;
        turnHandle.updateRunId(emittedRunId);
        if (runId) {
          if (policy.shouldLaunchSupervisorLoop) {
            launchSupervisorLoop(runId, team, {
              maxTurns: policy.supervisorMaxTurns,
              autopilotMode,
              runtimeMode,
              interactionMode,
              model,
            });
          } else if (policy.shouldAutoDispatchReady) {
            void orchestrator.dispatchAllReady(runId).catch(() => {});
          }
        }
        return {
          mode: 'orchestrate',
          conversationId: effectiveConversation,
          ...(targetConv.redirectedFromConversationId ? { redirectedFromConversationId: targetConv.redirectedFromConversationId } : {}),
          runId,
          goalMode: policy.goalMode,
          orchestrationMode: directives.orchestrationMode,
          tasks: recorded,
          messages: store.listMessages(effectiveConversation),
        };
      } catch (err) {
        if (err?.code === 'TURN_CANCELLED' || turnHandle.isManuallyStopped()) {
          outcomeState = 'cancelled';
          store.db.prepare("UPDATE sa_requests SET state='CANCELLED' WHERE request=?").run(request);
          return {
            mode: 'cancelled',
            cancelled: true,
            conversationId: effectiveConversation,
            runId: emittedRunId,
            tasks: emittedRunId ? store.tasks(emittedRunId) : [],
            messages: store.listMessages(effectiveConversation),
          };
        }
        outcomeState = 'failed';
        errorMessage = err?.message || 'PLANNING_FAILED';
        store.db.prepare("UPDATE sa_requests SET state='FAILED' WHERE request=?").run(request);
        if ([
          'MENTION_AGENT_UNAVAILABLE',
          'WORKFLOW_DRIVER_UNAVAILABLE',
          'WORKFLOW_GIT_REQUIRED',
          'ORCHESTRATION_GOAL_REQUIRED',
          'ORCHESTRATION_NO_EXECUTORS',
          'ORCHESTRATION_PLAN_REQUIRED',
          'ORCHESTRATION_PLAN_INVALID',
          'PLAN_MODE_WRITE_FORBIDDEN',
          'ACP_SUPERVISOR_INVALID_RESPONSE',
        ].includes(err?.code)) {
          throw err;
        }
        throw new Error(err?.message || 'PLANNING_FAILED');
      } finally {
        clearMainQuotaWaitForOwner(effectiveConversation, { turnId: turnHandle.turnId, runId: emittedRunId });
        clearPendingDirectApprovalsForConversation(effectiveConversation);
        activeDirectConversations.delete(effectiveConversation);
        emitConversationReplying(effectiveConversation, false, emittedRunId);
        turnHandle.finish({ outcome: outcomeState, runId: emittedRunId, errorMessage });
      }
    }

    handle('agents:allocate', async (goal, team, request, conversation, mentions, executionMode, extra = {}) => {
      if (
        typeof goal !== 'string' || goal.length > 16000 ||
        !Array.isArray(team) || team.length > 12 || team.some(id => typeof id !== 'string')
      ) {
        throw new Error('Invalid plan input');
      }
      if (!goal.trim()) {
        if (extra?.orchestrationMode) {
          throw createOrchestrationError('ORCHESTRATION_GOAL_REQUIRED', ORCHESTRATION_EMPTY_GOAL_MESSAGE);
        }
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
    handle('tasks:cancel', payload => {
      if (typeof payload === 'string') {
        return orchestrator.cancelTask(payload);
      }
      if (!payload || typeof payload !== 'object') {
        const err = new Error('无效的子任务停止参数。');
        err.code = 'TASK_CANCEL_INVALID';
        throw err;
      }
      const taskId = typeof payload.taskId === 'string' ? payload.taskId.trim() : '';
      const runId = typeof payload.runId === 'string' ? payload.runId.trim() : '';
      const attemptId = typeof payload.attemptId === 'string' ? payload.attemptId.trim() : '';
      if (!taskId || (payload.requireQuotaWait && (!runId || !attemptId))) {
        const err = new Error('缺少必需的子任务定位标识（taskId/runId/attemptId），已拒绝取消操作。');
        err.code = 'TASK_CANCEL_INVALID';
        throw err;
      }
      const task = store.get(taskId);
      if (!task) {
        const err = new Error('未找到目标子任务，已拦截过期操作。');
        err.code = 'QUOTA_WAIT_STALE';
        throw err;
      }
      if (runId && task.runId !== runId) {
        const err = new Error('子任务所属轮次已变化，已拦截过期操作。');
        err.code = 'QUOTA_WAIT_STALE';
        throw err;
      }
      if (task.state !== 'RUNNING') {
        const err = new Error('该子任务已结束或不再处于运行中，无需重复停止。');
        err.code = 'QUOTA_WAIT_STALE';
        throw err;
      }
      if (attemptId && task.attemptId !== attemptId) {
        const err = new Error('该子任务已进入新执行轮次，已拦截过期取消操作，避免误停当前任务。');
        err.code = 'QUOTA_WAIT_STALE';
        throw err;
      }
      if (payload.requireQuotaWait) {
        const ctrl = typeof orchestrator.getTaskControlState === 'function'
          ? orchestrator.getTaskControlState({
              conversationId: typeof payload.conversationId === 'string' ? payload.conversationId : '',
              runId: task.runId,
              taskId,
            })
          : null;
        if (!ctrl || ctrl.supported !== true || (ctrl.attemptId && ctrl.attemptId !== attemptId)) {
          const err = new Error('原执行进程已不存在或已退出，无法取消孤儿任务的额度等待，请人工核查任务状态。');
          err.code = 'QUOTA_WAIT_ORPHAN';
          throw err;
        }
        const activeQuotaWait = ctrl.quotaWait ?? null;
        if (!activeQuotaWait || !['waiting', 'waiting_slot', 'resuming'].includes(activeQuotaWait.status)) {
          const err = new Error('该子任务的 Codex 额度等待已结束，已拦截过期取消操作。');
          err.code = 'QUOTA_WAIT_STALE';
          throw err;
        }
      }
      return orchestrator.cancelTask(taskId);
    });
    handle('tasks:retry', async (id, expectedVersion, opts = {}) => {
      const task = orchestrator.retryTask(id, {
        expectedVersion: Number.isInteger(expectedVersion) ? expectedVersion : undefined,
      });
      const autoDispatch = opts?.dispatch !== false;
      if (autoDispatch && task.state === 'READY' && task.kind !== 'merge') {
        try {
          const { done: _done, ...dispatchInfo } = await orchestrator.dispatchTask(id, {
            idempotencyKey: `${id}:v${task.version}`,
          });
          return { ...task, state: 'RUNNING', dispatched: true, dispatch: dispatchInfo };
        } catch (err) {
          return {
            ...task,
            dispatched: false,
            dispatchError: err?.message || '无法立即派发任务',
          };
        }
      }
      return { ...task, dispatched: false };
    });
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
    handle('tasks:evaluate_review', reviewTaskId => {
      const reviewTask = store.get(reviewTaskId);
      const preRun = store.getRun(reviewTask.runId);
      const isOrchestration = preRun.workflowMode === WORKFLOW_MODE_ORCHESTRATION;
      const isAutoSupervised = Boolean(orchestrationAutoSupervisor?.isManagedActiveOrPending(reviewTask.runId));
      const canSettleManually = !isDuoWorkflowMode(preRun.workflowMode)
        && !isAutoSupervised
        && !orchestrator.isWorkflowRunning(reviewTask.runId);
      const outcome = orchestrator.evaluateReviewOutcome(reviewTaskId, {
        ...(isOrchestration ? { strictVerdict: true, createReReview: true } : {}),
        settleIfComplete: canSettleManually,
      });
      return {
        ...outcome,
        runStatus: store.getRun(reviewTask.runId).status,
      };
    });
    handle('tasks:merge', (runId, targetBranch) =>
      orchestrator.requestMerge(runId, { targetBranch: typeof targetBranch === 'string' ? targetBranch : undefined })
    );
    handle('tasks:answer_question', payload => {
      if (!payload || typeof payload !== 'object') {
        const err = new Error('无效的答复请求参数。');
        err.code = 'TASK_QUESTION_NOT_FOUND';
        throw err;
      }
      return orchestrator.answerTaskQuestion({
        questionId: payload.questionId,
        answer: payload.answer,
        conversationId: payload.conversationId,
        runId: typeof payload.runId === 'string' && payload.runId.trim() ? payload.runId.trim() : null,
        taskId: typeof payload.taskId === 'string' && payload.taskId.trim() ? payload.taskId.trim() : null,
      });
    });
    handle('tasks:control_state', payload => {
      const safe = payload && typeof payload === 'object' ? payload : {};
      return orchestrator.getTaskControlState({
        conversationId: safe.conversationId,
        runId: safe.runId,
        taskId: safe.taskId,
      });
    });
    handle('tasks:send_followup', payload => {
      if (!payload || typeof payload !== 'object') {
        const err = new Error('无效的补充要求参数。');
        err.code = 'TASK_CONTROL_INVALID_TARGET';
        throw err;
      }
      return orchestrator.queueTaskFollowup({
        conversationId: payload.conversationId,
        runId: payload.runId,
        taskId: payload.taskId,
        attemptId: payload.attemptId,
        expectedVersion: payload.expectedVersion,
        clientRequestId: payload.clientRequestId,
        text: payload.text,
      });
    });
    handle('tasks:pause', payload => {
      if (!payload || typeof payload !== 'object') {
        const err = new Error('无效的暂停请求参数。');
        err.code = 'TASK_CONTROL_INVALID_TARGET';
        throw err;
      }
      return orchestrator.requestTaskPause({
        conversationId: payload.conversationId,
        runId: payload.runId,
        taskId: payload.taskId,
        attemptId: payload.attemptId,
        expectedVersion: payload.expectedVersion,
        clientRequestId: payload.clientRequestId,
      });
    });
    handle('tasks:resume', payload => {
      if (!payload || typeof payload !== 'object') {
        const err = new Error('无效的继续请求参数。');
        err.code = 'TASK_CONTROL_INVALID_TARGET';
        throw err;
      }
      return orchestrator.resumePausedTask({
        conversationId: payload.conversationId,
        runId: payload.runId,
        taskId: payload.taskId,
        attemptId: payload.attemptId,
        expectedVersion: payload.expectedVersion,
        clientRequestId: payload.clientRequestId,
        text: typeof payload.text === 'string' ? payload.text : null,
      });
    });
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
    handle('events:replay', (runId, afterSeq, limit, options) => store.replayEvents(runId, afterSeq, limit, options));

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
      orchestrationAutoSupervisor.destroy();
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
