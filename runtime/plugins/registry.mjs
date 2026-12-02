import { execFile, fork } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { allowlistedEnv, redactSecrets, redactText } from '../policy.mjs';
import { resolveUnpackedPath } from '../providers/drivers.mjs';
import { logger } from '../logger.mjs';
import { mapCapabilityLabels, parsePluginDirectory, resolveContainedPath } from './manifest.mjs';

const execFileAsync = promisify(execFile);

const VIEW_ASSET_MIME = Object.freeze({
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
});

function makePluginError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function normalizePluginSourcePath(sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath.trim()) return '';
  const resolved = path.resolve(sourcePath.trim());
  let canonical = resolved;
  try {
    if (existsSync(resolved)) {
      canonical = typeof realpathSync.native === 'function'
        ? realpathSync.native(resolved)
        : realpathSync(resolved);
    }
  } catch {
    canonical = resolved;
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function makePluginStateKey(pluginId, sourcePath) {
  const id = typeof pluginId === 'string' ? pluginId.trim() : '';
  const normPath = normalizePluginSourcePath(sourcePath);
  return id && normPath ? `${id}\0${normPath}` : '';
}

function toPublicWorkspaceView(p, v) {
  return {
    key: `${p.id}:${v.id}`,
    pluginId: p.id,
    pluginName: p.name,
    pluginVersion: p.version,
    capabilities: [...(p.capabilities || [])],
    viewId: v.id,
    title: v.title,
    icon: v.icon,
    location: v.location,
    description: v.description,
    entryUrl: `sa-plugin://${p.id}/${v.entryRel}`,
    styleUrl: v.styleRel ? `sa-plugin://${p.id}/${v.styleRel}` : null,
  };
}

function toPublicPlugin(p) {
  return {
    key: p.key,
    id: p.id,
    name: p.name,
    version: p.version,
    manifestVersion: p.manifestVersion ?? null,
    description: p.description,
    source: p.source,
    sourcePath: p.sourcePath,
    normalizedSourcePath: p.normalizedSourcePath || normalizePluginSourcePath(p.sourcePath),
    kind: p.kind,
    hasEntry: Boolean(p.entry),
    defaultEnabled: Boolean(p.defaultEnabled),
    capabilities: [...(p.capabilities || [])],
    capabilityLabels: [...(p.capabilityLabels || mapCapabilityLabels(p.capabilities || []))],
    commands: (p.commands || []).map(c => ({ ...c, entryPoints: [...(c.entryPoints || [])] })),
    skills: (p.skills || []).map(s => ({ ...s })),
    workspaceViews: (p.workspaceViews || []).map(v => toPublicWorkspaceView(p, v)),
    timeoutMs: p.timeoutMs ?? 8000,
    compatible: Boolean(p.compatible),
    status: p.status,
    enabled: Boolean(p.enabled),
    lastError: p.lastError ?? null,
    lastErrorCode: p.lastErrorCode ?? null,
    lastErrorAt: p.lastErrorAt ?? null,
    ...(p.duplicateOf ? { duplicateOf: p.duplicateOf } : {}),
  };
}

export class PluginRegistry {
  constructor(options = {}) {
    this.storageFile = options.storageFile ?? null;
    this.hostVersion = options.hostVersion ?? '0.1.0';
    this.bundledPluginsDir = options.bundledPluginsDir ?? null;
    this.userPluginsDir = options.userPluginsDir ?? null;
    this.homePluginsDir = options.homePluginsDir ?? path.join(homedir(), '.super-agent', 'plugins');
    this.includeHomePlugins = options.includeHomePlugins !== false;
    this.store = options.store ?? null;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 8000;

    this.loaded = false;
    this.enabledBySource = new Map();
    this.lastErrorsBySource = new Map();
    this.legacyDisabledBundledIds = new Set();
    this.discovered = [];
    this.lastProjectRoot = null;
    this.lastRoots = [];
    this.snapshotRevision = 0;
    this.scanSeq = 0;
    this.latestCommittedScanSeq = 0;
    this.persistChain = Promise.resolve();
    this.activeWorkers = new Map();
  }

  async #ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.storageFile) return;
    try {
      const raw = JSON.parse(await readFile(this.storageFile, 'utf8'));
      if (Array.isArray(raw?.enabledBySource)) {
        for (const entry of raw.enabledBySource) {
          const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
          const normPath = normalizePluginSourcePath(entry?.sourcePath);
          const stateKey = makePluginStateKey(id, normPath);
          if (!stateKey) continue;
          this.enabledBySource.set(stateKey, {
            id,
            sourcePath: normPath,
            enabled: Boolean(entry.enabled),
          });
        }
      } else if (raw?.enabledById && typeof raw.enabledById === 'object') {
        // Legacy v1 storage bound only by bare plugin ID: preserve explicit bundled disables,
        // never auto-enable any plugin whose sourcePath was not explicitly verified.
        for (const [id, flag] of Object.entries(raw.enabledById)) {
          if (typeof id === 'string' && id.trim() && flag === false) {
            this.legacyDisabledBundledIds.add(id.trim());
          }
        }
      }
      if (Array.isArray(raw?.lastErrorsBySource)) {
        for (const info of raw.lastErrorsBySource) {
          const id = typeof info?.id === 'string' ? info.id.trim() : '';
          const normPath = normalizePluginSourcePath(info?.sourcePath);
          const stateKey = makePluginStateKey(id, normPath);
          if (!stateKey || typeof info?.message !== 'string') continue;
          this.lastErrorsBySource.set(stateKey, {
            id,
            sourcePath: normPath,
            message: redactText(info.message),
            code: info.code || null,
            at: info.at || null,
          });
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  async #persist() {
    if (!this.storageFile) return;
    const run = this.persistChain.catch(() => {}).then(async () => {
      await mkdir(path.dirname(this.storageFile), { recursive: true });
      const payload = {
        version: 2,
        enabledBySource: [...this.enabledBySource.values()],
        lastErrorsBySource: [...this.lastErrorsBySource.values()],
      };
      const temp = `${this.storageFile}.${randomUUID()}`;
      await writeFile(temp, JSON.stringify(payload, null, 2), { mode: 0o600 });
      await rename(temp, this.storageFile);
    });
    this.persistChain = run;
    return run;
  }

  getRoots(projectRoot = null) {
    const candidates = [];
    if (projectRoot && typeof projectRoot === 'string') {
      candidates.push(
        { dir: path.join(projectRoot, '.super-agent', 'plugins'), source: 'project' },
        { dir: path.join(projectRoot, 'plugins'), source: 'project' },
      );
    }
    if (this.userPluginsDir) {
      candidates.push({ dir: this.userPluginsDir, source: 'user' });
    }
    if (this.includeHomePlugins && this.homePluginsDir) {
      candidates.push({ dir: this.homePluginsDir, source: 'user' });
    }
    if (this.bundledPluginsDir) {
      candidates.push({ dir: this.bundledPluginsDir, source: 'bundled' });
    }

    const bundledNorm = this.bundledPluginsDir ? normalizePluginSourcePath(this.bundledPluginsDir) : '';
    const seen = new Set();
    const roots = [];
    for (const item of candidates) {
      const resolved = path.resolve(item.dir);
      const norm = normalizePluginSourcePath(resolved);
      if (seen.has(norm)) continue;
      seen.add(norm);
      const source = bundledNorm && norm === bundledNorm ? 'bundled' : item.source;
      roots.push({ dir: resolved, source });
    }
    return roots;
  }

  #materializeLegacyDisabledBundled(rawEntries) {
    if (this.legacyDisabledBundledIds.size === 0) return;
    for (const item of rawEntries) {
      if (item.source !== 'bundled' || !this.legacyDisabledBundledIds.has(item.id)) continue;
      const normPath = normalizePluginSourcePath(item.sourcePath);
      const stateKey = makePluginStateKey(item.id, normPath);
      if (stateKey && !this.enabledBySource.has(stateKey)) {
        this.enabledBySource.set(stateKey, {
          id: item.id,
          sourcePath: normPath,
          enabled: false,
        });
      }
      this.legacyDisabledBundledIds.delete(item.id);
    }
  }

  #buildSnapshot(roots, { bumpRevision = false } = {}) {
    if (bumpRevision) {
      this.snapshotRevision += 1;
    }
    const publicPlugins = this.discovered.map(toPublicPlugin);
    const activeCommands = [];
    const enabledSkills = [];
    const activeWorkspaceViews = [];
    for (const p of this.discovered) {
      if (!p.enabled || !p.compatible) continue;
      if (p.entry) {
        for (const cmd of p.commands || []) {
          activeCommands.push({
            pluginId: p.id,
            pluginName: p.name,
            pluginVersion: p.version,
            sourcePath: p.sourcePath,
            normalizedSourcePath: p.normalizedSourcePath,
            commandId: cmd.id,
            title: cmd.title,
            slash: cmd.slash,
            description: cmd.description,
            entryPoints: [...(cmd.entryPoints || [])],
          });
        }
      }
      if (p.capabilities.includes('skills:provide') && Array.isArray(p.skills)) {
        for (const sk of p.skills) {
          enabledSkills.push({ ...sk });
        }
      }
      if (p.capabilities.includes('workspace:view') && Array.isArray(p.workspaceViews)) {
        for (const v of p.workspaceViews) {
          activeWorkspaceViews.push(toPublicWorkspaceView(p, v));
        }
      }
    }
    return {
      revision: this.snapshotRevision,
      hostVersion: this.hostVersion,
      plugins: publicPlugins,
      activeCommands,
      enabledSkills,
      activeWorkspaceViews,
      roots: roots.map(r => r.dir),
    };
  }

  async scan(projectRoot = this.lastProjectRoot) {
    await this.#ensureLoaded();
    const seq = ++this.scanSeq;
    const targetProjectRoot = projectRoot ?? null;
    const roots = this.getRoots(targetProjectRoot);
    const rawEntries = [];

    for (const root of roots) {
      if (!existsSync(root.dir)) continue;
      let dirItems;
      try {
        dirItems = await readdir(root.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      dirItems.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of dirItems) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('.')) continue;
        const fullDir = path.join(root.dir, entry.name);
        const parsed = await parsePluginDirectory(fullDir, {
          source: root.source,
          hostVersion: this.hostVersion,
        });
        if (parsed) rawEntries.push(parsed);
      }
    }

    if (seq < this.latestCommittedScanSeq) {
      return this.#buildSnapshot(this.lastRoots, { bumpRevision: false });
    }

    this.#materializeLegacyDisabledBundled(rawEntries);

    const primaryById = new Map();
    const resolved = [];
    for (const item of rawEntries) {
      const normalizedSourcePath = normalizePluginSourcePath(item.sourcePath);
      const stateKey = makePluginStateKey(item.id, normalizedSourcePath);
      const existingPrimary = primaryById.get(item.id);
      if (existingPrimary) {
        resolved.push({
          ...item,
          normalizedSourcePath,
          key: `${item.id}::dup::${item.sourcePath}`,
          compatible: false,
          enabled: false,
          status: 'duplicate',
          duplicateOf: existingPrimary.sourcePath,
          lastError: `重复插件 ID「${item.id}」：已由 ${existingPrimary.sourcePath} 注册，当前副本已忽略。`,
          lastErrorCode: 'PLUGIN_DUPLICATE',
          lastErrorAt: null,
        });
        continue;
      }

      primaryById.set(item.id, item);
      if (!item.compatible) {
        resolved.push({
          ...item,
          normalizedSourcePath,
          enabled: false,
        });
      } else {
        const pref = stateKey ? this.enabledBySource.get(stateKey) : null;
        const enabled = pref
          ? pref.enabled === true
          : (item.source === 'bundled' && item.defaultEnabled === true && !this.legacyDisabledBundledIds.has(item.id));
        const runtimeErr = stateKey ? (this.lastErrorsBySource.get(stateKey) || null) : null;
        resolved.push({
          ...item,
          normalizedSourcePath,
          enabled,
          status: enabled ? 'enabled' : 'disabled',
          lastError: runtimeErr?.message || item.lastError || null,
          lastErrorCode: runtimeErr?.code || item.lastErrorCode || null,
          lastErrorAt: runtimeErr?.at || null,
        });
      }
    }

    this.latestCommittedScanSeq = seq;
    this.lastProjectRoot = targetProjectRoot;
    this.lastRoots = roots;
    this.discovered = resolved;
    return this.#buildSnapshot(roots, { bumpRevision: true });
  }

  async list(projectRoot = this.lastProjectRoot) {
    return this.scan(projectRoot);
  }

  getEnabledSkills() {
    const out = [];
    for (const p of this.discovered) {
      if (!p.enabled || !p.compatible) continue;
      if (!p.capabilities.includes('skills:provide')) continue;
      for (const sk of p.skills || []) {
        out.push({ ...sk });
      }
    }
    return out;
  }

  getEnabledWorkspaceViews() {
    const out = [];
    for (const p of this.discovered) {
      if (!p.enabled || !p.compatible) continue;
      if (!p.capabilities.includes('workspace:view')) continue;
      for (const v of p.workspaceViews || []) {
        out.push(toPublicWorkspaceView(p, v));
      }
    }
    return out;
  }

  resolvePluginViewAsset(pluginId, relPath) {
    if (typeof pluginId !== 'string' || !pluginId.trim() || typeof relPath !== 'string' || !relPath.trim()) {
      return null;
    }
    const plugin = this.discovered.find(
      p => p.id === pluginId.trim() && p.status !== 'duplicate' && p.compatible && p.enabled,
    );
    if (!plugin || !plugin.capabilities.includes('workspace:view')) return null;
    const cleanRel = relPath.trim().replace(/^\/+/, '');
    if (!cleanRel) return null;
    const filePath = resolveContainedPath(plugin.sourcePath, cleanRel);
    if (!filePath || !existsSync(filePath)) return null;
    const ext = path.extname(filePath).toLowerCase();
    const contentType = VIEW_ASSET_MIME[ext];
    if (!contentType) return null;
    return { filePath, contentType };
  }

  getEnabledCommands() {
    const out = [];
    for (const p of this.discovered) {
      if (!p.enabled || !p.compatible || !p.entry) continue;
      for (const cmd of p.commands || []) {
        out.push({
          pluginId: p.id,
          pluginName: p.name,
          pluginVersion: p.version,
          sourcePath: p.sourcePath,
          normalizedSourcePath: p.normalizedSourcePath,
          commandId: cmd.id,
          title: cmd.title,
          slash: cmd.slash,
          description: cmd.description,
          entryPoints: [...(cmd.entryPoints || [])],
        });
      }
    }
    return out;
  }

  async setEnabled(pluginId, enabled, projectRoot = this.lastProjectRoot, options = {}) {
    if (typeof pluginId !== 'string' || !pluginId.trim()) {
      throw makePluginError('无效的插件 ID', 'PLUGIN_NOT_FOUND');
    }
    await this.scan(projectRoot);
    const id = pluginId.trim();
    const expectedNormPath = typeof options?.sourcePath === 'string' && options.sourcePath.trim()
      ? normalizePluginSourcePath(options.sourcePath)
      : '';
    const target = this.discovered.find(p => (
      p.id === id
      && p.status !== 'duplicate'
      && (!expectedNormPath || p.normalizedSourcePath === expectedNormPath)
    ));
    if (!target) {
      throw makePluginError(`未找到插件：${id}`, 'PLUGIN_NOT_FOUND');
    }
    const nextEnabled = Boolean(enabled);
    if (nextEnabled && !target.compatible) {
      throw makePluginError(target.lastError || `插件「${target.name}」与当前宿主不兼容，无法启用。`, 'PLUGIN_INCOMPATIBLE');
    }
    const normSourcePath = target.normalizedSourcePath || normalizePluginSourcePath(target.sourcePath);
    const stateKey = makePluginStateKey(id, normSourcePath);
    if (stateKey) {
      this.enabledBySource.set(stateKey, {
        id,
        sourcePath: normSourcePath,
        enabled: nextEnabled,
      });
    }
    if (target.source === 'bundled') {
      this.legacyDisabledBundledIds.delete(id);
    }
    if (!nextEnabled) {
      this.terminatePluginWorkers(id, normSourcePath);
    }
    await this.#persist();
    const snapshot = await this.scan(projectRoot);
    const updated = snapshot.plugins.find(p => p.id === id && p.status !== 'duplicate') || null;
    return {
      plugin: updated,
      ...snapshot,
    };
  }

  terminatePluginWorkers(pluginId, normalizedSourcePath = null) {
    for (const [execId, worker] of this.activeWorkers.entries()) {
      if (worker.pluginId !== pluginId) continue;
      if (normalizedSourcePath && worker.normalizedSourcePath && worker.normalizedSourcePath !== normalizedSourcePath) {
        continue;
      }
      worker.abortedByDisable = true;
      try { process.kill(-worker.child.pid, 'SIGKILL'); } catch {
        try { worker.child.kill('SIGKILL'); } catch {}
      }
      this.activeWorkers.delete(execId);
    }
  }

  shutdownAll() {
    for (const [execId, worker] of this.activeWorkers.entries()) {
      worker.abortedByShutdown = true;
      try { process.kill(-worker.child.pid, 'SIGKILL'); } catch {
        try { worker.child.kill('SIGKILL'); } catch {}
      }
      this.activeWorkers.delete(execId);
    }
  }

  async #buildExecutionContext({ plugin, command, entryPoint, conversationId, args, store, projectRoot }) {
    const context = {
      pluginId: plugin.id,
      pluginVersion: plugin.version,
      commandId: command.id,
      entryPoint,
      args: typeof args === 'string' ? args.trim() : '',
      hostVersion: this.hostVersion,
      conversationId: conversationId || null,
      invokedAt: new Date().toISOString(),
    };

    if (!store || !conversationId) {
      return { context, runId: null };
    }

    const caps = new Set(plugin.capabilities || []);
    const convRow = store.db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(conversationId) || null;
    const reqRow = store.db
      .prepare('SELECT run, goal FROM sa_requests WHERE conversation=? ORDER BY rowid DESC LIMIT 1')
      .get(conversationId) || null;
    const latestRunRow = store.db
      .prepare('SELECT id, goal, status, project_root FROM sa_runs WHERE conversation=? ORDER BY rowid DESC LIMIT 1')
      .get(conversationId) || null;

    const runId = convRow?.latest_run_id || reqRow?.run || latestRunRow?.id || null;
    const runRow = runId
      ? (store.db.prepare('SELECT id, goal, status, project_root, created, updated FROM sa_runs WHERE id=?').get(runId) || null)
      : null;

    const needsMessages = caps.has('conversation:read') || caps.has('git:read');
    const allMessages = needsMessages ? store.listMessages(conversationId) : [];

    if (caps.has('conversation:read')) {
      const firstUserMsg = allMessages.find(m => m.role === 'user');
      context.conversation = redactSecrets({
        id: conversationId,
        title: convRow?.title || firstUserMsg?.content?.slice(0, 120) || '未命名会话',
        manualTitle: Boolean(convRow?.manual_title),
        projectRoot: convRow?.project_root || runRow?.project_root || projectRoot || null,
        runId,
        runStatus: runRow?.status || null,
        goal: runRow?.goal || reqRow?.goal || convRow?.title || firstUserMsg?.content || '',
        created: convRow?.created || allMessages[0]?.created || null,
        updated: convRow?.updated || allMessages.at(-1)?.created || null,
        messageCount: allMessages.length,
        recentMessages: allMessages.slice(-20).map(m => ({
          id: m.id,
          role: m.role,
          content: String(m.content || '').slice(0, 2000),
          metadata: m.metadata || {},
          created: m.created,
        })),
      });
    }

    if (caps.has('tasks:read')) {
      const tasks = runId ? store.tasks(runId) : [];
      context.tasks = redactSecrets(tasks.map(t => ({
        taskId: t.taskId,
        planKey: t.planKey,
        kind: t.kind,
        roleId: t.roleId,
        roleName: t.roleName,
        agent: t.agent,
        agentId: t.agentId,
        mode: t.mode,
        state: t.state,
        acceptanceState: t.acceptanceState,
        objective: t.objective,
        acceptance: t.acceptance,
        waitingReason: t.waitingReason,
        result: t.result ? String(t.result).slice(0, 800) : null,
        workspaceId: t.workspaceId,
        created: t.created,
        updated: t.updated,
      })));
    }

    if (caps.has('approvals:read')) {
      const approvals = runId ? store.listApprovals(runId) : [];
      context.approvals = redactSecrets(approvals.map(a => ({
        id: a.id,
        taskId: a.taskId,
        kind: a.kind,
        title: a.title,
        description: a.description,
        decision: a.decision,
        branch: a.payload?.integrationBranch || a.payload?.branch || null,
        targetBranch: a.payload?.targetBranch || null,
        expectedHeadCommit: a.payload?.expectedHeadCommit || null,
        created: a.created,
        resolvedAt: a.resolvedAt,
      })));
    }

    if (caps.has('git:read')) {
      const targetRoot = convRow?.project_root || runRow?.project_root || projectRoot || null;
      const workspaces = runId ? store.listWorkspaces(runId) : [];
      const artifacts = runId ? store.listArtifacts(runId) : [];
      const approvals = runId ? store.listApprovals(runId) : [];

      const commitMap = new Map();
      const upsertCommit = entry => {
        if (!entry?.sha) return;
        const key = `${entry.sha}:${entry.branch || ''}`;
        const prev = commitMap.get(key) || {};
        commitMap.set(key, {
          sha: entry.sha,
          shortSha: entry.sha.slice(0, 8),
          branch: entry.branch || prev.branch || null,
          targetBranch: entry.targetBranch || prev.targetBranch || null,
          diffSummary: entry.diffSummary || prev.diffSummary || null,
          changedFiles: entry.changedFiles?.length ? entry.changedFiles : (prev.changedFiles || []),
          source: entry.source || prev.source,
          subject: entry.subject || prev.subject || null,
        });
      };

      for (const ws of workspaces) {
        upsertCommit({
          sha: ws.headCommit,
          branch: ws.branch,
          diffSummary: ws.diffSummary,
          source: `workspace:${ws.status}`,
        });
      }
      for (const art of artifacts) {
        if (art.kind !== 'git_diff' && art.kind !== 'integration_diff') continue;
        upsertCommit({
          sha: art.metadata?.headCommit,
          branch: art.metadata?.integrationBranch || art.metadata?.branch || null,
          diffSummary: art.metadata?.diffSummary || null,
          changedFiles: Array.isArray(art.metadata?.changedFiles) ? art.metadata.changedFiles : [],
          source: art.kind,
        });
      }
      for (const ap of approvals) {
        upsertCommit({
          sha: ap.payload?.expectedHeadCommit,
          branch: ap.payload?.integrationBranch || ap.payload?.branch || null,
          targetBranch: ap.payload?.targetBranch || null,
          source: `approval:${ap.decision}`,
        });
      }
      for (const m of allMessages) {
        if (m.metadata?.kind === 'merge_completed' && m.metadata?.mergedCommit) {
          upsertCommit({
            sha: m.metadata.mergedCommit,
            branch: m.metadata.sourceBranch || null,
            targetBranch: m.metadata.targetBranch || null,
            source: 'merged',
          });
        }
      }

      if (targetRoot && existsSync(targetRoot)) {
        for (const item of commitMap.values()) {
          if (item.subject || !/^[0-9a-f]{7,40}$/i.test(item.sha)) continue;
          try {
            const { stdout } = await execFileAsync('git', ['log', '-1', '--pretty=%s', item.sha], {
              cwd: targetRoot,
              timeout: 1500,
              maxBuffer: 32 * 1024,
            });
            const subj = stdout.trim();
            if (subj) item.subject = redactText(subj.slice(0, 160));
          } catch {}
        }
      }

      context.git = redactSecrets({
        projectRoot: targetRoot,
        workspaces: workspaces.map(ws => ({
          id: ws.id,
          taskId: ws.taskId,
          branch: ws.branch,
          baseCommit: ws.baseCommit,
          headCommit: ws.headCommit,
          status: ws.status,
          diffSummary: ws.diffSummary,
          conflicts: ws.conflicts,
        })),
        commits: [...commitMap.values()],
      });
    }

    return { context, runId };
  }

  async #recordRuntimeError(pluginId, sourcePath, code, message) {
    const clean = redactText(String(message || '插件执行失败'));
    const normSourcePath = normalizePluginSourcePath(sourcePath);
    const stateKey = makePluginStateKey(pluginId, normSourcePath);
    if (stateKey) {
      this.lastErrorsBySource.set(stateKey, {
        id: pluginId,
        sourcePath: normSourcePath,
        code,
        message: clean,
        at: new Date().toISOString(),
      });
      try { await this.#persist(); } catch {}
    }
    return clean;
  }

  async #clearRuntimeError(pluginId, sourcePath) {
    const stateKey = makePluginStateKey(pluginId, sourcePath);
    if (!stateKey || !this.lastErrorsBySource.has(stateKey)) return;
    this.lastErrorsBySource.delete(stateKey);
    try { await this.#persist(); } catch {}
  }

  async executeCommand({
    pluginId,
    commandId,
    entryPoint = 'slash',
    conversationId = null,
    args = '',
    projectRoot = this.lastProjectRoot,
    store = this.store,
    timeoutMsOverride = null,
  } = {}) {
    await this.scan(projectRoot);
    const id = typeof pluginId === 'string' ? pluginId.trim() : '';
    const plugin = this.discovered.find(p => p.id === id && p.status !== 'duplicate');
    if (!plugin) {
      throw makePluginError(`未找到插件：${pluginId || '未知'}`, 'PLUGIN_NOT_FOUND');
    }
    if (!plugin.compatible) {
      throw makePluginError(plugin.lastError || `插件「${plugin.name}」版本不兼容`, 'PLUGIN_INCOMPATIBLE');
    }
    if (!plugin.enabled) {
      throw makePluginError(`插件「${plugin.name}」已禁用，请先在「⚙ 设置 → 插件」启用。`, 'PLUGIN_DISABLED');
    }
    if (!plugin.entry) {
      throw makePluginError(`插件「${plugin.name}」为纯 Skill 插件，不包含可执行命令。`, 'PLUGIN_COMMAND_NOT_FOUND');
    }
    const cmd = (plugin.commands || []).find(c => c.id === commandId);
    if (!cmd) {
      throw makePluginError(`插件「${plugin.name}」未声明命令：${commandId}`, 'PLUGIN_COMMAND_NOT_FOUND');
    }
    if (!cmd.entryPoints.includes(entryPoint)) {
      throw makePluginError(`命令「${cmd.title}」不支持从当前入口（${entryPoint}）触发。`, 'PLUGIN_COMMAND_NOT_FOUND');
    }

    const { context, runId } = await this.#buildExecutionContext({
      plugin,
      command: cmd,
      entryPoint,
      conversationId,
      args,
      store,
      projectRoot,
    });

    const timeoutMs = typeof timeoutMsOverride === 'number' && Number.isFinite(timeoutMsOverride)
      ? Math.max(50, Math.round(timeoutMsOverride))
      : (plugin.timeoutMs ?? this.defaultTimeoutMs);
    const workerScript = resolveUnpackedPath(fileURLToPath(new URL('./plugin-worker.mjs', import.meta.url)));
    const safeEnv = allowlistedEnv(process.env, {
      ELECTRON_RUN_AS_NODE: '1',
    });

    const startedAt = Date.now();
    const execId = randomUUID();

    logger.info('plugin', 'Starting plugin worker on demand', {
      pluginId: plugin.id,
      version: plugin.version,
      commandId: cmd.id,
      entryPoint,
      conversationId,
    });

    const rawResult = await new Promise((resolve, reject) => {
      const child = fork(workerScript, {
        cwd: plugin.sourcePath,
        detached: true,
        execArgv: [],
        env: safeEnv,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });

      const pluginSourcePath = plugin.normalizedSourcePath || plugin.sourcePath;
      const workerRec = {
        pluginId: plugin.id,
        normalizedSourcePath: pluginSourcePath,
        child,
        abortedByDisable: false,
        abortedByShutdown: false,
      };
      this.activeWorkers.set(execId, workerRec);

      let settled = false;
      let timedOut = false;
      let reply = null;
      let stderrText = '';

      if (child.stderr) {
        child.stderr.on('data', chunk => {
          stderrText = (stderrText + String(chunk)).slice(-2000);
        });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-workerRec.child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, timeoutMs);

      child.on('message', msg => {
        if (msg && typeof msg === 'object') reply = msg;
      });

      child.once('error', async err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeWorkers.delete(execId);
        const msg = await this.#recordRuntimeError(plugin.id, pluginSourcePath, 'PLUGIN_CRASHED', `启动插件失败：${err?.message || '未知错误'}`);
        reject(makePluginError(msg, 'PLUGIN_CRASHED'));
      });

      child.once('close', async code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeWorkers.delete(execId);

        if (timedOut) {
          const msg = await this.#recordRuntimeError(
            plugin.id,
            pluginSourcePath,
            'PLUGIN_TIMEOUT',
            `插件「${plugin.name}」执行超时（超过 ${timeoutMs}ms 已隔离终止），不影响主会话与其余插件。`,
          );
          reject(makePluginError(msg, 'PLUGIN_TIMEOUT'));
          return;
        }
        if (workerRec.abortedByDisable) {
          reject(makePluginError(`插件「${plugin.name}」已被禁用，任务已停止。`, 'PLUGIN_DISABLED'));
          return;
        }
        if (code === 0 && reply?.type === 'result' && reply.data && typeof reply.data === 'object') {
          resolve(reply.data);
          return;
        }
        const rawErr = reply?.error || stderrText.trim() || `插件进程异常退出（exit=${code ?? 'null'}）`;
        const msg = await this.#recordRuntimeError(
          plugin.id,
          pluginSourcePath,
          'PLUGIN_CRASHED',
          `插件「${plugin.name}」执行出错：${rawErr}`,
        );
        reject(makePluginError(msg, 'PLUGIN_CRASHED'));
      });

      try {
        child.send({
          entryPath: plugin.entry,
          commandId: cmd.id,
          context,
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.activeWorkers.delete(execId);
          void this.#recordRuntimeError(plugin.id, pluginSourcePath, 'PLUGIN_CRASHED', `发送指令失败：${err?.message}`).then(msg => {
            reject(makePluginError(msg, 'PLUGIN_CRASHED'));
          });
        }
      }
    });

    const markdown = redactText(String(rawResult.markdown ?? rawResult.content ?? '')).trim();
    const title = redactText(String(rawResult.title || cmd.title)).trim() || cmd.title;
    const summary = redactText(String(rawResult.summary || '')).trim();
    if (!markdown) {
      const msg = await this.#recordRuntimeError(
        plugin.id,
        plugin.normalizedSourcePath || plugin.sourcePath,
        'PLUGIN_INVALID_RESULT',
        `插件「${plugin.name}」未返回有效 Markdown 结果。`,
      );
      throw makePluginError(msg, 'PLUGIN_INVALID_RESULT');
    }

    await this.#clearRuntimeError(plugin.id, plugin.normalizedSourcePath || plugin.sourcePath);

    let persistedMessage = null;
    if (
      store &&
      conversationId &&
      rawResult.persistMessage !== false &&
      plugin.capabilities.includes('messages:write')
    ) {
      persistedMessage = store.addMessage({
        conversationId,
        runId,
        role: 'assistant',
        content: markdown,
        metadata: {
          kind: 'plugin_result',
          pluginId: plugin.id,
          pluginName: plugin.name,
          pluginVersion: plugin.version,
          commandId: cmd.id,
          commandTitle: cmd.title,
          entryPoint,
          resultTitle: title,
        },
      });
    }

    return {
      ok: true,
      pluginId: plugin.id,
      pluginName: plugin.name,
      pluginVersion: plugin.version,
      commandId: cmd.id,
      commandTitle: cmd.title,
      entryPoint,
      conversationId,
      title,
      markdown,
      summary,
      message: persistedMessage,
      durationMs: Date.now() - startedAt,
    };
  }
}
