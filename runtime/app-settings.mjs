import { readFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { DEFAULT_POLICY } from './policy.mjs';
import { DEFAULT_ACP_COMPLIANCE_POLICY, sanitizeAcpCompliancePolicy } from './acp-compliance.mjs';
import {
  DEFAULT_RUNTIME_MODE,
  DEFAULT_INTERACTION_MODE,
  normalizeRuntimeMode,
  normalizeInteractionMode,
} from './permission-policy.mjs';

export const DEFAULT_APP_SETTINGS = Object.freeze({
  // General & Appearance
  theme: 'system',              // 'system' | 'light' | 'dark'
  density: 'comfortable',       // 'comfortable' | 'compact'
  autoExpandOutput: true,
  confirmOnQuit: true,

  // Orchestration & Policy
  maxConcurrency: DEFAULT_POLICY.maxConcurrency,
  maxDelegationDepth: DEFAULT_POLICY.maxDelegationDepth,
  maxRetriesPerTask: DEFAULT_POLICY.maxRetriesPerTask,
  maxRepairRounds: DEFAULT_POLICY.maxRepairRounds,
  maxTasksPerRun: DEFAULT_POLICY.maxTasksPerRun,
  planningTimeoutSec: 120,
  taskTimeoutSec: 120,
  autoDispatchReady: false,

  // Git & Workspace
  defaultTaskMode: 'read-only', // 'read-only' | 'workspace-write'
  worktreeRootMode: 'tmpdir',   // 'tmpdir' | 'custom'
  customWorktreeDir: '',
  lastProjectRoot: '',
  recentProjects: [],
  protectDirtyWorktree: true,
  requireMergeApproval: true,
  preserveFailedWorktree: true,

  // Security & Approvals
  defaultRuntimeMode: DEFAULT_RUNTIME_MODE,       // 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access'
  defaultInteractionMode: DEFAULT_INTERACTION_MODE, // 'default' | 'plan'
  approvalTtlMin: 30,
  cancelGraceSec: 5,

  // ACP Compliance & Anti-Ban Protection
  ...DEFAULT_ACP_COMPLIANCE_POLICY,
});

function sanitizeRecentProjects(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !trimmed.startsWith('/') || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed.slice(0, 512));
    if (out.length >= 8) break;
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

    maxConcurrency: clampInt(merged.maxConcurrency, 1, 6, base.maxConcurrency),
    maxDelegationDepth: clampInt(merged.maxDelegationDepth, 1, 2, base.maxDelegationDepth),
    maxRetriesPerTask: clampInt(merged.maxRetriesPerTask, 0, 5, base.maxRetriesPerTask),
    maxRepairRounds: clampInt(merged.maxRepairRounds, 0, 5, base.maxRepairRounds),
    maxTasksPerRun: clampInt(merged.maxTasksPerRun, 4, 24, base.maxTasksPerRun),
    planningTimeoutSec: clampInt(merged.planningTimeoutSec, 30, 300, base.planningTimeoutSec),
    taskTimeoutSec: clampInt(merged.taskTimeoutSec, 30, 600, base.taskTimeoutSec),
    autoDispatchReady: Boolean(merged.autoDispatchReady),

    defaultTaskMode: merged.defaultTaskMode === 'workspace-write' ? 'workspace-write' : 'read-only',
    worktreeRootMode: merged.worktreeRootMode === 'custom' ? 'custom' : 'tmpdir',
    customWorktreeDir: typeof merged.customWorktreeDir === 'string' ? merged.customWorktreeDir.trim().slice(0, 512) : '',
    lastProjectRoot: typeof merged.lastProjectRoot === 'string' ? merged.lastProjectRoot.trim().slice(0, 512) : '',
    recentProjects: sanitizeRecentProjects(merged.recentProjects ?? base.recentProjects),
    protectDirtyWorktree: Boolean(merged.protectDirtyWorktree),
    requireMergeApproval: Boolean(merged.requireMergeApproval),
    preserveFailedWorktree: Boolean(merged.preserveFailedWorktree),

    defaultRuntimeMode: normalizeRuntimeMode(merged.defaultRuntimeMode, base.defaultRuntimeMode),
    defaultInteractionMode: normalizeInteractionMode(merged.defaultInteractionMode, base.defaultInteractionMode),
    approvalTtlMin: clampInt(merged.approvalTtlMin, 5, 120, base.approvalTtlMin),
    cancelGraceSec: clampInt(merged.cancelGraceSec, 2, 30, base.cancelGraceSec),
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
    requireMergeApproval: settings.requireMergeApproval,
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

  async recordRecentProject(dirPath) {
    if (typeof dirPath !== 'string' || !dirPath.trim().startsWith('/')) {
      return this.load();
    }
    const clean = dirPath.trim();
    const current = await this.load();
    const recentProjects = [clean, ...(current.recentProjects || []).filter(p => p !== clean)].slice(0, 8);
    return this.save({ lastProjectRoot: clean, recentProjects });
  }
}
