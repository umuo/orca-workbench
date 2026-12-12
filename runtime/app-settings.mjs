import { existsSync, realpathSync } from 'node:fs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_POLICY } from './policy.mjs';
import { DEFAULT_ACP_COMPLIANCE_POLICY, sanitizeAcpCompliancePolicy } from './acp-compliance.mjs';
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_INTERACTION_MODE,
  normalizeRuntimeMode,
  normalizeInteractionMode,
} from './permission-policy.mjs';

export const BUILTIN_DUO_PRESETS = Object.freeze([
  Object.freeze({
    id: 'preset-agy-codex',
    name: '反重力施工 · Codex 主导验收',
    leadAgentId: 'codex',
    builderAgentId: 'antigravity',
    leadModel: '',
    builderModel: '',
    maxRounds: 4,
    acceptanceCriteria: '',
    builtin: true,
  }),
]);

export const DEFAULT_APP_SETTINGS = Object.freeze({
  // General & Appearance
  theme: 'system',              // 'system' | 'light' | 'dark'
  density: 'comfortable',       // 'comfortable' | 'compact'
  autoExpandOutput: true,
  confirmOnQuit: true,
  desktopNotifications: true,
  notifyOnlyWhenUnfocused: true,
  dockBadgeEnabled: true,

  // Orchestration & Policy
  maxConcurrency: DEFAULT_POLICY.maxConcurrency,
  maxDelegationDepth: DEFAULT_POLICY.maxDelegationDepth,
  maxRetriesPerTask: DEFAULT_POLICY.maxRetriesPerTask,
  maxRepairRounds: DEFAULT_POLICY.maxRepairRounds,
  maxTasksPerRun: DEFAULT_POLICY.maxTasksPerRun,
  planningTimeoutSec: 120,
  taskTimeoutSec: 300,
  autoDispatchReady: false,

  // Dual-Agent Collaboration (Lead + Builder)
  duoDefaultLeadAgentId: '',
  duoDefaultBuilderAgentId: '',
  duoDefaultLeadModel: '',
  duoDefaultBuilderModel: '',
  duoDefaultMaxRounds: 4,
  duoPresets: [],

  // Git & Workspace
  defaultTaskMode: 'read-only', // 'read-only' | 'workspace-write'
  worktreeRootMode: 'tmpdir',   // 'tmpdir' | 'custom'
  customWorktreeDir: '',
  lastProjectRoot: '',
  recentProjects: [],
  projectMeta: {},
  protectDirtyWorktree: true,
  requireMergeApproval: true,
  preserveFailedWorktree: true,

  // Security & Approvals
  defaultRuntimeMode: DEFAULT_RUNTIME_MODE,       // 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access'
  defaultInteractionMode: DEFAULT_INTERACTION_MODE, // 'default' | 'plan'
  autopilotMode: false,
  autoAcceptDelivery: false,
  approvalTtlMin: 30,
  cancelGraceSec: 5,
  dailyBudgetWarnUsd: 0,

  // ACP Compliance & Anti-Ban Protection
  ...DEFAULT_ACP_COMPLIANCE_POLICY,
});

const MAX_RECENT_PROJECTS = 30;

export function canonicalizeProjectDir(dirPath) {
  if (typeof dirPath !== 'string') return '';
  const trimmed = dirPath.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return '';
  let resolved = path.resolve(trimmed);
  try {
    if (existsSync(resolved)) resolved = realpathSync(resolved);
  } catch {}
  if (resolved.length > 1) resolved = resolved.replace(/\/+$/, '');
  return resolved.slice(0, 512);
}

function sanitizeRecentProjects(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = canonicalizeProjectDir(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_RECENT_PROJECTS) break;
  }
  return out;
}

function sanitizeProjectMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [key, val] of Object.entries(raw)) {
    const cleanKey = canonicalizeProjectDir(key);
    if (!cleanKey || !val || typeof val !== 'object') continue;
    const cleanName = typeof val.name === 'string'
      ? val.name.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 80)
      : '';
    if (!cleanName) continue;
    out[cleanKey] = { name: cleanName };
    count += 1;
    if (count >= 60) break;
  }
  return out;
}

function sanitizeModelId(val) {
  if (typeof val !== 'string') return '';
  return val.trim().replace(/[\r\n\t\x00-\x1f]+/g, '').slice(0, 120);
}

export function sanitizeDuoPresets(raw) {
  if (!Array.isArray(raw)) return [];
  const builtinIds = new Set(BUILTIN_DUO_PRESETS.map(p => p.id));
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rawId = typeof item.id === 'string' ? item.id.trim().replace(/[\r\n\t\x00-\x1f]+/g, '') : '';
    const id = rawId && !builtinIds.has(rawId) ? rawId.slice(0, 64) : `preset-${out.length + 1}`;
    if (seen.has(id) || builtinIds.has(id)) continue;
    const name = typeof item.name === 'string'
      ? item.name.trim().replace(/[\r\n\t\x00-\x1f]+/g, ' ').slice(0, 60)
      : '';
    const leadAgentId = typeof item.leadAgentId === 'string'
      ? item.leadAgentId.trim().replace(/[\r\n\t\x00-\x1f]+/g, '').slice(0, 80)
      : '';
    const builderAgentId = typeof item.builderAgentId === 'string'
      ? item.builderAgentId.trim().replace(/[\r\n\t\x00-\x1f]+/g, '').slice(0, 80)
      : '';
    if (!name || !leadAgentId || !builderAgentId) continue;
    seen.add(id);
    out.push({
      id,
      name,
      leadAgentId,
      builderAgentId,
      leadModel: sanitizeModelId(item.leadModel),
      builderModel: sanitizeModelId(item.builderModel),
      maxRounds: clampInt(item.maxRounds, 1, 12, 4),
      acceptanceCriteria: typeof item.acceptanceCriteria === 'string'
        ? item.acceptanceCriteria.replace(/\x00/g, '').trim().slice(0, 2000)
        : '',
    });
    if (out.length >= 20) break;
  }
  return out;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function sanitizeAppSettings(raw = {}, base = DEFAULT_APP_SETTINGS) {
  const merged = { ...base, ...(raw && typeof raw === 'object' ? raw : {}) };
  return {
    theme: ['system', 'light', 'dark'].includes(merged.theme) ? merged.theme : base.theme,
    density: ['comfortable', 'compact'].includes(merged.density) ? merged.density : base.density,
    autoExpandOutput: Boolean(merged.autoExpandOutput),
    confirmOnQuit: Boolean(merged.confirmOnQuit),
    desktopNotifications: merged.desktopNotifications !== undefined ? Boolean(merged.desktopNotifications) : base.desktopNotifications,
    notifyOnlyWhenUnfocused: merged.notifyOnlyWhenUnfocused !== undefined ? Boolean(merged.notifyOnlyWhenUnfocused) : base.notifyOnlyWhenUnfocused,
    dockBadgeEnabled: merged.dockBadgeEnabled !== undefined ? Boolean(merged.dockBadgeEnabled) : base.dockBadgeEnabled,

    maxConcurrency: clampInt(merged.maxConcurrency, 1, 6, base.maxConcurrency),
    maxDelegationDepth: clampInt(merged.maxDelegationDepth, 1, 2, base.maxDelegationDepth),
    maxRetriesPerTask: clampInt(merged.maxRetriesPerTask, 0, 5, base.maxRetriesPerTask),
    maxRepairRounds: clampInt(merged.maxRepairRounds, 0, 5, base.maxRepairRounds),
    maxTasksPerRun: clampInt(merged.maxTasksPerRun, 4, 24, base.maxTasksPerRun),
    planningTimeoutSec: clampInt(merged.planningTimeoutSec, 30, 300, base.planningTimeoutSec),
    taskTimeoutSec: clampInt(merged.taskTimeoutSec, 30, 1800, base.taskTimeoutSec),
    autoDispatchReady: Boolean(merged.autoDispatchReady),

    duoDefaultLeadAgentId: typeof merged.duoDefaultLeadAgentId === 'string'
      ? merged.duoDefaultLeadAgentId.trim().replace(/[\r\n\t\x00-\x1f]+/g, '').slice(0, 80)
      : base.duoDefaultLeadAgentId,
    duoDefaultBuilderAgentId: typeof merged.duoDefaultBuilderAgentId === 'string'
      ? merged.duoDefaultBuilderAgentId.trim().replace(/[\r\n\t\x00-\x1f]+/g, '').slice(0, 80)
      : base.duoDefaultBuilderAgentId,
    duoDefaultLeadModel: typeof merged.duoDefaultLeadModel === 'string'
      ? sanitizeModelId(merged.duoDefaultLeadModel)
      : sanitizeModelId(base.duoDefaultLeadModel),
    duoDefaultBuilderModel: typeof merged.duoDefaultBuilderModel === 'string'
      ? sanitizeModelId(merged.duoDefaultBuilderModel)
      : sanitizeModelId(base.duoDefaultBuilderModel),
    duoDefaultMaxRounds: clampInt(merged.duoDefaultMaxRounds, 1, 12, base.duoDefaultMaxRounds),
    duoPresets: sanitizeDuoPresets(merged.duoPresets ?? base.duoPresets),

    defaultTaskMode: merged.defaultTaskMode === 'workspace-write' ? 'workspace-write' : 'read-only',
    worktreeRootMode: merged.worktreeRootMode === 'custom' ? 'custom' : 'tmpdir',
    customWorktreeDir: typeof merged.customWorktreeDir === 'string' ? merged.customWorktreeDir.trim().slice(0, 512) : '',
    lastProjectRoot: canonicalizeProjectDir(merged.lastProjectRoot) || (typeof merged.lastProjectRoot === 'string' ? merged.lastProjectRoot.trim().slice(0, 512) : ''),
    recentProjects: sanitizeRecentProjects(merged.recentProjects ?? base.recentProjects),
    projectMeta: sanitizeProjectMeta(merged.projectMeta ?? base.projectMeta),
    protectDirtyWorktree: Boolean(merged.protectDirtyWorktree),
    requireMergeApproval: Boolean(merged.requireMergeApproval),
    preserveFailedWorktree: Boolean(merged.preserveFailedWorktree),

    defaultRuntimeMode: normalizeRuntimeMode(merged.defaultRuntimeMode, base.defaultRuntimeMode),
    defaultInteractionMode: normalizeInteractionMode(merged.defaultInteractionMode, base.defaultInteractionMode),
    autopilotMode: Boolean(merged.autopilotMode),
    autoAcceptDelivery: Boolean(merged.autoAcceptDelivery),
    approvalTtlMin: clampInt(merged.approvalTtlMin, 5, 120, base.approvalTtlMin),
    cancelGraceSec: clampInt(merged.cancelGraceSec, 2, 30, base.cancelGraceSec),
    dailyBudgetWarnUsd: (() => {
      const n = Number(merged.dailyBudgetWarnUsd);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return Math.min(10000, Math.round(n * 100) / 100);
    })(),
    ...sanitizeAcpCompliancePolicy(merged, base),
  };
}

export function toRuntimePolicy(settings) {
  return {
    ...DEFAULT_POLICY,
    maxConcurrency: settings.maxConcurrency,
    maxDelegationDepth: settings.maxDelegationDepth,
    maxRetriesPerTask: settings.maxRetriesPerTask,
    maxRepairRounds: settings.maxRepairRounds,
    maxTasksPerRun: settings.maxTasksPerRun,
    defaultRuntimeMode: normalizeRuntimeMode(settings.defaultRuntimeMode, DEFAULT_RUNTIME_MODE),
    defaultInteractionMode: normalizeInteractionMode(settings.defaultInteractionMode, DEFAULT_INTERACTION_MODE),
    approvalTtlMs: settings.approvalTtlMin * 60 * 1000,
    protectDirtyWorktree: settings.protectDirtyWorktree !== false,
    requireMergeApproval: settings.requireMergeApproval,
    autopilotMode: Boolean(settings.autopilotMode),
    autoAcceptDelivery: Boolean(settings.autoAcceptDelivery),
    allowAutoPush: false, // Hard security invariant (TDD §10 & §13)
    ...sanitizeAcpCompliancePolicy(settings, DEFAULT_ACP_COMPLIANCE_POLICY),
    acpPolicyComplianceMode: true,
  };
}

export class AppSettings {
  constructor(file) {
    this.file = file;
    this.current = { ...DEFAULT_APP_SETTINGS };
  }

  async load() {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8'));
      this.current = sanitizeAppSettings(raw);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      this.current = { ...DEFAULT_APP_SETTINGS };
    }
    return { ...this.current };
  }

  async save(patch) {
    const base = await this.load();
    const next = sanitizeAppSettings(patch, base);
    const temp = this.file + '.' + randomUUID();
    await writeFile(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
    await rename(temp, this.file);
    this.current = next;
    return { ...next };
  }

  async reset() {
    return this.save({ ...DEFAULT_APP_SETTINGS });
  }

  async recordRecentProject(dirPath, { preserveOrder = false } = {}) {
    const clean = canonicalizeProjectDir(dirPath);
    if (!clean) return this.load();
    const current = await this.load();
    const existing = Array.isArray(current.recentProjects) ? current.recentProjects : [];
    if (preserveOrder && existing.includes(clean)) {
      return this.save({ lastProjectRoot: clean, recentProjects: existing });
    }
    const recentProjects = [clean, ...existing.filter(p => p !== clean)].slice(0, MAX_RECENT_PROJECTS);
    return this.save({ lastProjectRoot: clean, recentProjects });
  }

  async updateProjectEntry({ oldPath, newPath = null, displayName = undefined } = {}) {
    const oldClean = canonicalizeProjectDir(oldPath);
    if (!oldClean) throw new Error('INVALID_PROJECT_PATH');
    const newClean = newPath ? canonicalizeProjectDir(newPath) : oldClean;
    if (!newClean) throw new Error('INVALID_PROJECT_PATH');

    const current = await this.load();
    const existing = Array.isArray(current.recentProjects) ? current.recentProjects : [];
    const nextRecent = [];
    let replaced = false;
    for (const item of existing) {
      const target = item === oldClean ? newClean : item;
      if (item === oldClean) replaced = true;
      if (!nextRecent.includes(target)) nextRecent.push(target);
    }
    if (!replaced && !nextRecent.includes(newClean)) {
      nextRecent.unshift(newClean);
    }

    const prevLast = canonicalizeProjectDir(current.lastProjectRoot) || current.lastProjectRoot;
    const nextLast = prevLast === oldClean ? newClean : current.lastProjectRoot;

    const nextMeta = { ...(current.projectMeta || {}) };
    const inherited = nextMeta[oldClean] ? { ...nextMeta[oldClean] } : {};
    if (oldClean !== newClean) delete nextMeta[oldClean];
    if (displayName !== undefined) {
      const cleanName = typeof displayName === 'string'
        ? displayName.trim().replace(/[\r\n\t]+/g, ' ').slice(0, 80)
        : '';
      if (cleanName) inherited.name = cleanName;
      else delete inherited.name;
    }
    if (Object.keys(inherited).length > 0) nextMeta[newClean] = inherited;
    else delete nextMeta[newClean];

    return this.save({
      recentProjects: nextRecent.slice(0, MAX_RECENT_PROJECTS),
      lastProjectRoot: nextLast,
      projectMeta: nextMeta,
    });
  }

  async removeRecentProject(dirPath) {
    const clean = canonicalizeProjectDir(dirPath);
    const rawTrimmed = typeof dirPath === 'string' ? dirPath.trim() : '';
    const current = await this.load();
    const existing = Array.isArray(current.recentProjects) ? current.recentProjects : [];
    const nextRecent = existing.filter(p => p !== clean && p !== rawTrimmed);
    const prevLast = canonicalizeProjectDir(current.lastProjectRoot) || current.lastProjectRoot;
    const nextLast = (prevLast === clean || prevLast === rawTrimmed) ? (nextRecent[0] || '') : current.lastProjectRoot;
    const nextMeta = { ...(current.projectMeta || {}) };
    if (clean) delete nextMeta[clean];
    if (rawTrimmed) delete nextMeta[rawTrimmed];
    return this.save({ lastProjectRoot: nextLast, recentProjects: nextRecent, projectMeta: nextMeta });
  }
}
