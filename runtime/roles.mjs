import { z } from 'zod';
import { isCoordinatorOnlySkill } from './skills.mjs';

/**
 * Role capabilities let workflow code pick a role by *what it does* instead of
 * hard-coding role ids (e.g. "the reviewer" = first enabled role with `review`).
 */
export const ROLE_CAPABILITIES = [
  { id: 'plan', label: '规划设计' },
  { id: 'implement', label: '编码实现' },
  { id: 'review', label: '审查验收' },
  { id: 'test', label: '测试验证' },
];
const CAPABILITY_IDS = ROLE_CAPABILITIES.map(c => c.id);

export const ROLE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,39}$/;
export const ROLE_MAX_SKILLS = 12;
export const ROLE_MAX_AGENT_CONFIG_KEYS = 16;

const dedupe = list => [...new Set(list)];

/**
 * Extensible per-role configuration stored in `sa_roles.config_json`.
 * New personalised settings are added here instead of adding table columns. Unknown keys are stripped.
 *
 * - `model` / `agentConfig`: override the bound Agent's default ACP model / session config options.
 *   They only apply while the task runs on the Agent the role was configured for (model ids are
 *   Agent-specific), see `applyRoleOverrides`.
 * - `skills`: local Skill ids whose instructions are injected into every task of this role.
 */
export const RoleConfigSchema = z.object({
  capabilities: z.array(z.enum(CAPABILITY_IDS)).max(CAPABILITY_IDS.length).default([])
    .transform(dedupe),
  model: z.string().trim().max(200).nullable().default(null)
    .transform(v => v || null),
  agentConfig: z.record(z.string().trim().min(1).max(64), z.string().trim().max(200)).default({})
    .transform(obj => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== '')))
    .refine(obj => Object.keys(obj).length <= ROLE_MAX_AGENT_CONFIG_KEYS, { message: 'too many agentConfig keys' }),
  skills: z.array(z.string().trim().min(1).max(80)).max(ROLE_MAX_SKILLS).default([])
    .transform(dedupe),
});

export function normalizeRoleConfig(input) {
  const parsed = RoleConfigSchema.safeParse(input && typeof input === 'object' ? input : {});
  if (!parsed.success) {
    const err = new Error('INVALID_ROLE_CONFIG');
    err.code = 'INVALID_ROLE_CONFIG';
    err.details = parsed.error.issues;
    throw err;
  }
  return parsed.data;
}

// ===== Role templates (import / export) =====
export const ROLE_EXPORT_FORMAT = 'orca.roles';
export const ROLE_EXPORT_VERSION = 1;
export const ROLE_IMPORT_MAX_BYTES = 1024 * 1024;
export const ROLE_IMPORT_MAX_ROLES = 100;

const RoleTemplateSchema = z.object({
  id: z.string().regex(ROLE_ID_PATTERN),
  name: z.string().trim().min(1).max(64).regex(/^[^\s@]+$/),
  // Optional fields: when omitted, overwriting an existing role keeps the local value and new roles
  // get the defaults. Exported templates always contain every field.
  description: z.string().max(400).optional(),
  profileId: z.string().trim().min(1).max(80),
  mode: z.enum(['read-only', 'workspace-write']).optional(),
  instructions: z.string().max(4000).optional(),
  config: RoleConfigSchema.optional(),
});

const RoleExportSchema = z.object({
  format: z.literal(ROLE_EXPORT_FORMAT),
  version: z.number().int().min(1).max(ROLE_EXPORT_VERSION),
  roles: z.array(RoleTemplateSchema).min(1).max(ROLE_IMPORT_MAX_ROLES),
}).superRefine((doc, ctx) => {
  const ids = new Set();
  const names = new Set();
  doc.roles.forEach((role, index) => {
    if (ids.has(role.id)) ctx.addIssue({ code: 'custom', path: ['roles', index, 'id'], message: `duplicate id ${role.id}` });
    if (names.has(role.name)) ctx.addIssue({ code: 'custom', path: ['roles', index, 'name'], message: `duplicate name ${role.name}` });
    ids.add(role.id);
    names.add(role.name);
  });
});

/** Portable role template document. Runtime-only flags (builtin / enabled) are not exported. */
export function buildRoleExport(roles, now = new Date()) {
  return {
    format: ROLE_EXPORT_FORMAT,
    version: ROLE_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    roles: (Array.isArray(roles) ? roles : []).map(r => ({
      id: r.id,
      name: r.name,
      description: r.description || '',
      profileId: r.profileId,
      mode: r.mode,
      instructions: r.instructions || '',
      config: normalizeRoleConfig(r.config),
    })),
  };
}

/** Parse + validate an untrusted role template file (string or object). Throws code INVALID_ROLE_IMPORT. */
export function parseRoleExport(input) {
  const fail = (reason, details) => {
    const err = new Error('INVALID_ROLE_IMPORT');
    err.code = 'INVALID_ROLE_IMPORT';
    err.reason = reason;
    if (details) err.details = details;
    return err;
  };
  let data = input;
  if (typeof input === 'string') {
    if (Buffer.byteLength(input, 'utf8') > ROLE_IMPORT_MAX_BYTES) throw fail('文件超过 1MB 上限');
    try {
      data = JSON.parse(input);
    } catch {
      throw fail('不是有效的 JSON 文件');
    }
  }
  const parsed = RoleExportSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path?.length ? `（${issue.path.join('.')}）` : '';
    throw fail(`职位模板格式不正确${where}`, parsed.error.issues.slice(0, 10));
  }
  return parsed.data;
}

export const DEFAULT_ROLES = [
  {
    id: 'architect',
    name: '架构师',
    description: '负责方案设计、模块拆分与接口契约定义（只读规划）',
    profileId: 'codex',
    instructions: '先明确目标、边界与接口契约，输出清晰可执行的结构化方案与验收标准。',
    mode: 'read-only',
    config: { capabilities: ['plan'] },
  },
  {
    id: 'backend',
    name: '后端工程师',
    description: '负责服务端逻辑、数据模型、接口实现与单元测试',
    profileId: 'codex',
    instructions: '严格遵循已确认的接口契约实现后端代码，保证错误处理与测试覆盖。',
    mode: 'workspace-write',
    config: { capabilities: ['implement'] },
  },
  {
    id: 'frontend',
    name: '前端工程师',
    description: '负责界面交互、状态同步、样式规范与组件实现',
    profileId: 'codex',
    instructions: '严格遵循已确认的接口契约与桌面交互规范实现前端代码。',
    mode: 'workspace-write',
    config: { capabilities: ['implement'] },
  },
  {
    id: 'reviewer',
    name: '审查官',
    description: '负责独立代码审查、验收核对与测试验证（只读审查）',
    profileId: 'codex',
    instructions: '基于真实产物、Diff 与验收标准执行独立审查；如发现阻塞问题请明确列出修复项并以 REVIEW_FAILED 标注，否则以 REVIEW_PASSED 标注。',
    mode: 'read-only',
    config: { capabilities: ['review', 'test'] },
  },
];

export function roleHasCapability(role, capability) {
  return Array.isArray(role?.config?.capabilities) && role.config.capabilities.includes(capability);
}

/**
 * Pick a role by capability. Preference order:
 *   1. explicit `preferId` (if it exists, regardless of capability — caller asked for it)
 *   2. roles with the capability whose bound Agent is executable (when `agents` given)
 *   3. any role with the capability
 */
export function findRoleByCapability(roles, capability, { preferId = null, agents = null, preferAgentId = null } = {}) {
  const list = Array.isArray(roles) ? roles : [];
  if (preferId) {
    const preferred = list.find(r => r.id === preferId);
    if (preferred) return preferred;
  }
  const candidates = list.filter(r => roleHasCapability(r, capability));
  if (!candidates.length) return null;
  if (preferAgentId) {
    const sameAgent = candidates.find(r => r.profileId === preferAgentId);
    if (sameAgent) return sameAgent;
  }
  if (Array.isArray(agents)) {
    const runnable = candidates.find(r => agents.some(a => a.id === r.profileId && a.canExecute));
    if (runnable) return runnable;
  }
  return candidates[0];
}

/** Compact role summary given to the supervisor / planner so it can route work to custom roles. */
export function summarizeRolesForAgent(roles, agentId) {
  return (Array.isArray(roles) ? roles : [])
    .filter(r => r.profileId === agentId)
    .map(r => ({
      id: r.id,
      name: r.name,
      mode: r.mode,
      ...(r.description ? { description: r.description } : {}),
      ...(r.config?.capabilities?.length ? { capabilities: r.config.capabilities } : {}),
    }));
}

/**
 * Immutable copy of a role's effective settings, stored in the task spec when the task is created.
 * Later edits / deletion of the role do not change how an already-planned task runs.
 */
export function buildRoleSnapshot(role, now = new Date()) {
  if (!role) return null;
  return {
    id: role.id,
    name: role.name,
    profileId: role.profileId,
    mode: role.mode,
    instructions: role.instructions || '',
    config: normalizeRoleConfig(role.config),
    capturedAt: now.toISOString(),
  };
}

/**
 * Apply a role snapshot's model / agentConfig overrides to the executing Agent profile.
 * Overrides are skipped when the task runs on a different Agent than the role was configured for,
 * because model ids and config options are Agent-specific.
 */
export function applyRoleOverrides(profile, snapshot) {
  if (!profile || !snapshot?.config || snapshot.profileId !== profile.id) {
    return { profile, applied: null };
  }
  const model = snapshot.config.model || null;
  const agentConfig = snapshot.config.agentConfig && Object.keys(snapshot.config.agentConfig).length
    ? snapshot.config.agentConfig
    : null;
  if (!model && !agentConfig) return { profile, applied: null };
  return {
    profile: {
      ...profile,
      selectedModel: model || profile.selectedModel || null,
      selectedConfig: { ...(profile.selectedConfig || {}), ...(agentConfig || {}) },
    },
    applied: { roleId: snapshot.id, model, agentConfig },
  };
}

/**
 * Turn role Skill ids into prompt instructions. `loadSkill(id)` returns `{ name, instructions }` or null.
 * Skills already present in `existingInstructions` (e.g. via a `/skill` directive) are not repeated.
 */
export async function loadRoleSkillInstructions(snapshot, loadSkill, existingInstructions = [], maxChars = 1500) {
  const ids = Array.isArray(snapshot?.config?.skills) ? snapshot.config.skills : [];
  if (!ids.length || typeof loadSkill !== 'function') return { instructions: [], loaded: [], missing: [] };
  const existing = Array.isArray(existingInstructions) ? existingInstructions.map(String) : [];
  const instructions = [];
  const loaded = [];
  const missing = [];
  for (const id of ids) {
    let skill = null;
    try { skill = await loadSkill(id); } catch {}
    if (!skill?.instructions) { missing.push(id); continue; }
    if (isCoordinatorOnlySkill(skill)) continue;
    const name = skill.name || id;
    loaded.push(id);
    if (existing.some(line => line.startsWith(`[Skill: ${name}]`))) continue;
    instructions.push(`[Skill: ${name}]\n${String(skill.instructions).slice(0, maxChars)}`);
  }
  return { instructions, loaded, missing };
}

export class MentionUnavailableError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'MentionUnavailableError';
    this.code = 'MENTION_AGENT_UNAVAILABLE';
    this.details = details;
  }
}

/**
 * Resolve explicit @Role and @Agent mentions into immutable run-time bindings.
 * Enforces T02: if an explicitly mentioned Role or Agent is unavailable, throw
 * MentionUnavailableError instead of silently substituting another agent.
 */
export function resolveMentions(mentions, roles, profiles, allowedAgentIds = null) {
  if (!Array.isArray(mentions) || mentions.length === 0) return [];
  const roleById = new Map(roles.map(r => [r.id, r]));
  const profileById = new Map(profiles.map(p => [p.id, p]));
  const allowedSet = Array.isArray(allowedAgentIds) ? new Set(allowedAgentIds) : null;
  const resolved = [];

  for (const m of mentions) {
    if (!m || typeof m !== 'object') continue;
    const kind = m.kind === 'role' ? 'role' : 'agent';
    const start = Number.isInteger(m.start) ? m.start : 0;
    const end = Number.isInteger(m.end) ? m.end : 0;

    if (kind === 'role') {
      const role = roleById.get(m.id);
      if (!role) {
        throw new MentionUnavailableError(`指定的职位「${m.label || m.id}」不存在，未自动替换执行者。`, {
          kind: 'role', id: m.id, reason: 'ROLE_NOT_FOUND',
        });
      }
      const profile = profileById.get(role.profileId);
      if (!profile || !profile.canExecute || !profile.enabled) {
        throw new MentionUnavailableError(
          `@${role.name} 绑定的 Agent（${profile?.name || role.profileId}）当前不可用，禁止静默替换。请在「职位」中重新绑定或启用该 Agent。`,
          { kind: 'role', roleId: role.id, roleName: role.name, profileId: role.profileId, reason: 'PROFILE_UNAVAILABLE' },
        );
      }
      if (allowedSet && !allowedSet.has(profile.id)) {
        throw new MentionUnavailableError(
          `@${role.name} 绑定的 Agent（${profile.name}）未在本次执行团队中启用，禁止静默替换。`,
          { kind: 'role', roleId: role.id, roleName: role.name, profileId: profile.id, reason: 'PROFILE_EXCLUDED' },
        );
      }
      resolved.push({
        kind: 'role',
        roleId: role.id,
        roleName: role.name,
        agentId: profile.id,
        agentName: profile.name,
        mode: role.mode,
        instructions: role.instructions,
        label: m.label || `@${role.name}`,
        start,
        end,
      });
    } else {
      const profile = profileById.get(m.id);
      if (!profile || !profile.canExecute || !profile.enabled) {
        throw new MentionUnavailableError(
          `指定的 Agent「@${m.label || profile?.name || m.id}」当前不可用，禁止静默替换。`,
          { kind: 'agent', agentId: m.id, reason: 'PROFILE_UNAVAILABLE' },
        );
      }
      if (allowedSet && !allowedSet.has(profile.id)) {
        throw new MentionUnavailableError(
          `指定的 Agent「@${profile.name}」未在本次执行团队中启用，禁止静默替换。`,
          { kind: 'agent', agentId: profile.id, reason: 'PROFILE_EXCLUDED' },
        );
      }
      resolved.push({
        kind: 'agent',
        roleId: null,
        roleName: null,
        agentId: profile.id,
        agentName: profile.name,
        mode: 'read-only',
        instructions: '',
        label: m.label || `@${profile.name}`,
        start,
        end,
      });
    }
  }

  return resolved;
}

/**
 * Parse inline @Role or @Agent mentions from text when the caller didn't pass structured mentions.
 */
export function extractMentionsFromText(text, roles, profiles) {
  if (typeof text !== 'string' || !text.includes('@')) return [];
  const candidates = [
    ...roles.map(r => ({ kind: 'role', id: r.id, token: `@${r.name}` })),
    ...roles.map(r => ({ kind: 'role', id: r.id, token: `@${r.id}` })),
    ...profiles.map(p => ({ kind: 'agent', id: p.id, token: `@${p.name}` })),
    ...profiles.map(p => ({ kind: 'agent', id: p.id, token: `@${p.id}` })),
  ].sort((a, b) => b.token.length - a.token.length);

  const found = [];
  const occupied = [];
  for (const item of candidates) {
    let idx = text.indexOf(item.token);
    while (idx !== -1) {
      const end = idx + item.token.length;
      const overlaps = occupied.some(([s, e]) => idx < e && end > s);
      const boundaryAfter = end === text.length || /[\s,，。.:：;；!！?？)\]）】]/.test(text[end]);
      if (!overlaps && boundaryAfter) {
        occupied.push([idx, end]);
        found.push({ kind: item.kind, id: item.id, label: item.token, start: idx, end });
      }
      idx = text.indexOf(item.token, idx + 1);
    }
  }
  return found.sort((a, b) => a.start - b.start);
}
