export const DEFAULT_ROLES = [
  {
    id: 'architect',
    name: '架构师',
    description: '负责方案设计、模块拆分与接口契约定义（只读规划）',
    profileId: 'codex',
    instructions: '先明确目标、边界与接口契约，输出清晰可执行的结构化方案与验收标准。',
    mode: 'read-only',
  },
  {
    id: 'backend',
    name: '后端工程师',
    description: '负责服务端逻辑、数据模型、接口实现与单元测试',
    profileId: 'codex',
    instructions: '严格遵循已确认的接口契约实现后端代码，保证错误处理与测试覆盖。',
    mode: 'workspace-write',
  },
  {
    id: 'frontend',
    name: '前端工程师',
    description: '负责界面交互、状态同步、样式规范与组件实现',
    profileId: 'codex',
    instructions: '严格遵循已确认的接口契约与桌面交互规范实现前端代码。',
    mode: 'workspace-write',
  },
  {
    id: 'reviewer',
    name: '审查官',
    description: '负责独立代码审查、验收核对与测试验证（只读审查）',
    profileId: 'codex',
    instructions: '基于真实产物、Diff 与验收标准执行独立审查；如发现阻塞问题请明确列出修复项并以 REVIEW_FAILED 标注，否则以 REVIEW_PASSED 标注。',
    mode: 'read-only',
  },
];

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
