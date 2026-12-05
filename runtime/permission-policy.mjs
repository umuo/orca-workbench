import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

export const RUNTIME_MODES = Object.freeze([
  'approval-required',
  'auto-accept-edits',
  'auto',
  'full-access',
]);

export const DEFAULT_RUNTIME_MODE = 'auto-accept-edits';

export const INTERACTION_MODES = Object.freeze([
  'default',
  'plan',
]);

export const DEFAULT_INTERACTION_MODE = 'default';

export const APPROVAL_DECISIONS = Object.freeze([
  'accept',
  'acceptForSession',
  'decline',
  'cancel',
  'approved',
  'rejected',
]);

export function normalizeRuntimeMode(value, fallback = DEFAULT_RUNTIME_MODE) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return RUNTIME_MODES.includes(trimmed) ? trimmed : fallback;
}

export function normalizeInteractionMode(value, fallback = DEFAULT_INTERACTION_MODE) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return INTERACTION_MODES.includes(trimmed) ? trimmed : fallback;
}

export function resolveAutopilotEnabled({ explicit, conversationModes, policy } = {}) {
  if (typeof explicit === 'boolean') return explicit;
  if (typeof conversationModes?.autopilotMode === 'boolean') return conversationModes.autopilotMode;
  return Boolean(policy?.autopilotMode);
}

export function normalizeApprovalDecision(decision) {
  if (decision === 'accept' || decision === 'approved') {
    return { storedDecision: 'approved', rawDecision: 'accept', grantSession: false };
  }
  if (decision === 'acceptForSession') {
    return { storedDecision: 'approved', rawDecision: 'acceptForSession', grantSession: true };
  }
  if (decision === 'decline') {
    return { storedDecision: 'rejected', rawDecision: 'decline', grantSession: false };
  }
  if (decision === 'cancel' || decision === 'rejected') {
    return { storedDecision: 'rejected', rawDecision: 'cancel', grantSession: false };
  }
  const err = new Error(`INVALID_APPROVAL_DECISION: ${String(decision)}`);
  err.code = 'INVALID_APPROVAL_DECISION';
  throw err;
}

function asRecord(val) {
  return val && typeof val === 'object' && !Array.isArray(val) ? val : null;
}

export function resolvePermissionPath(targetPath, cwd) {
  if (typeof targetPath !== 'string') return null;
  const trimmed = targetPath.trim();
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  return path.resolve(cwd.trim(), trimmed);
}

/**
 * Resolve canonical realpath even when leaf path doesn't exist yet (mirrors T3 Code clientPolicy.ts).
 * Fails closed (returns null) if an error other than ENOENT occurs or a symlink target cannot be resolved.
 */
export function canonicalPathForContainment(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  let candidate = path.resolve(targetPath.trim());
  const missingSuffix = [];

  while (true) {
    try {
      const real = realpathSync.native ? realpathSync.native(candidate) : realpathSync(candidate);
      return path.resolve(real, ...missingSuffix);
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
    }

    try {
      lstatSync(candidate);
      return null;
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
    }

    const parent = path.dirname(candidate);
    if (parent === candidate) return null;
    missingSuffix.unshift(path.basename(candidate));
    candidate = parent;
  }
}

export function isPathWithinRoots(targetPath, roots = [], cwd = null) {
  const validRoots = [];
  for (const r of roots) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const canonicalRoot = canonicalPathForContainment(r);
    if (canonicalRoot) validRoots.push(canonicalRoot);
  }
  if (!validRoots.length) return false;
  const resolved = resolvePermissionPath(targetPath, cwd || validRoots[0]);
  if (!resolved) return false;
  const canonicalTarget = canonicalPathForContainment(resolved);
  if (!canonicalTarget) return false;
  return validRoots.some(root => {
    const rel = path.relative(root, canonicalTarget);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  });
}

function extractCommandText(toolCall) {
  const rawInput = asRecord(toolCall?.rawInput) || asRecord(toolCall?.input) || asRecord(toolCall?.arguments);
  const direct = rawInput?.command ?? rawInput?.cmd ?? rawInput?.script ?? toolCall?.command ?? null;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (Array.isArray(rawInput?.argv) && rawInput.argv.length) {
    return rawInput.argv.map(s => String(s)).join(' ').trim();
  }
  return null;
}

export function extractLocations(toolCall) {
  const out = [];
  const seen = new Set();
  const pushPath = val => {
    if (typeof val !== 'string' || !val.trim()) return;
    const p = val.trim();
    if (!seen.has(p)) {
      seen.add(p);
      out.push({ path: p });
    }
  };
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (typeof loc === 'string') pushPath(loc);
      else if (loc && typeof loc.path === 'string') pushPath(loc.path);
    }
  }
  const rawInput = asRecord(toolCall?.rawInput) || asRecord(toolCall?.input) || asRecord(toolCall?.arguments);
  if (rawInput) {
    for (const key of ['path', 'filePath', 'file_path', 'targetFile', 'target_file', 'targetPath', 'target_path', 'destination']) {
      pushPath(rawInput[key]);
    }
    if (Array.isArray(rawInput.paths)) {
      for (const p of rawInput.paths) pushPath(p);
    }
  }
  return out;
}

const SHELL_UNSAFE_CHAIN_RE = /[;&|><`$()\r\n]/;
const FIND_MUTATING_RE = /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fprint\w*|fls)\b/i;
const SAFE_GIT_SUBCMD_RE = /^git\s+(?:--no-pager\s+)?(?:status|diff|log|show|rev-parse|ls-files|remote(?:\s+-v)?|tag(?:\s+-l)?|branch(?:\s+(?:--list|-a|-r|-v|--show-current))?)(?:\s|$)/i;
const SAFE_SIMPLE_BINS = new Set([
  'ls', 'dir', 'pwd', 'whoami', 'id', 'date', 'uname', 'which', 'whereis',
  'type', 'file', 'stat', 'readlink', 'tree', 'wc', 'cat', 'head', 'tail',
  'rg', 'ag', 'ack', 'grep', 'echo', 'basename', 'dirname',
]);

function stripLeadingEnvAssignments(commandText) {
  let parts = commandText.trim().split(/\s+/);
  if (parts[0] === 'env') parts = parts.slice(1);
  while (parts.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[0])) {
    parts.shift();
  }
  return parts;
}

export function isSafeReadOnlyCommand(commandText) {
  if (typeof commandText !== 'string') return false;
  const trimmed = commandText.trim();
  if (!trimmed || SHELL_UNSAFE_CHAIN_RE.test(trimmed)) return false;
  if (SAFE_GIT_SUBCMD_RE.test(trimmed)) return true;

  const parts = stripLeadingEnvAssignments(trimmed);
  if (!parts.length) return false;
  const bin = path.basename(parts[0]).toLowerCase();
  if (bin === 'find') {
    return !FIND_MUTATING_RE.test(trimmed);
  }
  if (bin === 'sed') {
    return !/\s-i\b/i.test(trimmed) && /\s-n\b/i.test(trimmed);
  }
  return SAFE_SIMPLE_BINS.has(bin);
}

const READ_KINDS = new Set(['read', 'search', 'think', 'fetch']);
const EDIT_KINDS = new Set(['edit', 'write', 'delete', 'move']);

export function classifyToolCall(toolCall) {
  const tc = asRecord(toolCall) || {};
  const rawKind = typeof tc.kind === 'string' ? tc.kind.trim().toLowerCase() : '';
  const title = typeof tc.title === 'string' ? tc.title.trim() : '';
  const toolName = typeof tc.toolName === 'string' ? tc.toolName.trim() : '';
  const locations = extractLocations(tc);
  const rawCmd = extractCommandText(tc);
  const commandText = rawCmd || (rawKind === 'execute' ? title : null);

  let category = 'other';
  if (READ_KINDS.has(rawKind)) {
    category = commandText && !isSafeReadOnlyCommand(commandText) ? 'command' : 'read';
  } else if (EDIT_KINDS.has(rawKind)) {
    category = 'edit';
  } else if (rawKind === 'execute') {
    category = commandText && isSafeReadOnlyCommand(commandText) ? 'read' : 'command';
  } else if (commandText) {
    category = isSafeReadOnlyCommand(commandText) ? 'read' : 'command';
  } else if (/^(?:read|view|list|search|grep|glob|find|think|fetch|ls|cat)\b/i.test(toolName || title)) {
    category = 'read';
  } else if (/^(?:edit|write|create|patch|replace|delete|remove|move|rename|unlink|mkdir)\b/i.test(toolName || title)) {
    category = 'edit';
  } else if (/^(?:run|exec|bash|sh|zsh|shell|command|terminal)\b/i.test(toolName || title)) {
    category = 'command';
  }

  let toolKey = 'other:unknown';
  if (category === 'read') {
    toolKey = 'read:safe';
  } else if (category === 'edit') {
    toolKey = 'edit:workspace';
  } else if (category === 'command') {
    const parts = stripLeadingEnvAssignments(commandText || title || toolName || 'shell');
    const bin = path.basename(parts[0] || 'shell').toLowerCase().replace(/[^a-z0-9_.-]/g, '') || 'shell';
    toolKey = `command:${bin}`;
  } else {
    const norm = (toolName || title || rawKind || 'unknown').toLowerCase().replace(/[^a-z0-9_.:-]/g, '_').slice(0, 64);
    toolKey = `other:${norm || 'unknown'}`;
  }

  let summary = title || toolName || '外部 Agent 操作';
  if (category === 'command' && commandText) {
    summary = `运行命令：${commandText.slice(0, 140)}`;
  } else if (category === 'edit') {
    const firstFile = locations[0]?.path ? path.basename(locations[0].path) : '';
    summary = firstFile ? `修改文件：${firstFile}` : (title || '修改工作区文件');
  } else if (category === 'read') {
    const target = commandText || locations[0]?.path || title || toolName || '工作区';
    summary = `读取查看：${String(target).slice(0, 120)}`;
  }

  return {
    category,
    rawKind: rawKind || 'other',
    title,
    toolName,
    commandText,
    locations,
    toolKey,
    summary,
  };
}

const GIT_PUSH_RE = /\bgit\s+(?:-[^\s]+\s+)*(?:-c\s+\S+\s+)*push\b/i;
const DESTRUCTIVE_WIPE_RE = /\brm\s+-[a-z]*[rf][a-z]*\s+(?:["']?\/(?:\*|\s|$|["'])|["']?~(?:\/|\s|$|["'])|\$HOME\b|\.\.(?:\/|\s|$))/i;
const SYSTEM_DESTRUCTIVE_RE = /\b(?:mkfs(?:\.[a-z0-9]+)?|shutdown|reboot|halt)\b|\bdd\s+if=.*\bof=\/dev\/|:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/i;
const HIGH_RISK_CMD_WITHOUT_RM_RE = /(?:\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s+\.|branch\s+-D|rebase\b)|\bsudo\b|\bchmod\s+(?:-R\s+)?777\b|\bchown\b|(?:curl|wget)[^|\n]*\|\s*(?:sh|bash|zsh)\b|\b(?:kill\s+-9|killall|pkill|npm\s+publish|yarn\s+publish|pnpm\s+publish)\b)/i;
const SAFE_RELATIVE_RM_ARG_RE = /^[A-Za-z0-9_.\-/]+$/;

function hasRiskyRmUsage(commandText) {
  const segments = String(commandText || '').split(/(?:&&|\|\||[;\n|])+/);
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const head = path.basename(tokens[0]);
    if (head !== 'rm') continue;
    const hasRecursiveOrForce = tokens.slice(1).some(t => t.startsWith('-') && /[rf]/i.test(t));
    if (!hasRecursiveOrForce) continue;
    const targets = tokens.slice(1).filter(t => !t.startsWith('-'));
    if (!targets.length) return true;
    for (const rawTarget of targets) {
      const target = rawTarget.replace(/^["']|["']$/g, '');
      if (
        !target ||
        target === '.' ||
        target === '..' ||
        target.startsWith('/') ||
        target.startsWith('~') ||
        target.startsWith('..') ||
        target.includes('/..') ||
        target.includes('$') ||
        target.includes('*') ||
        target.includes('?') ||
        !SAFE_RELATIVE_RM_ARG_RE.test(target)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isHighRiskCommand(commandText) {
  if (typeof commandText !== 'string' || !commandText.trim()) return false;
  return HIGH_RISK_CMD_WITHOUT_RM_RE.test(commandText) || hasRiskyRmUsage(commandText);
}

export function checkHardSecurityRedline(toolCall, { cwd = null, extraRoots = [], classified = null } = {}) {
  const info = classified || classifyToolCall(toolCall);
  const cmdHaystack = [info.commandText, info.title].filter(Boolean).join('\n');

  if (cmdHaystack && GIT_PUSH_RE.test(cmdHaystack)) {
    return { blocked: true, reason: '安全硬红线：禁止自动批准 git push，请人工确认。' };
  }
  if (cmdHaystack && (DESTRUCTIVE_WIPE_RE.test(cmdHaystack) || SYSTEM_DESTRUCTIVE_RE.test(cmdHaystack))) {
    return { blocked: true, reason: '安全硬红线：检测到高危破坏性系统命令，禁止自动放行。' };
  }

  const roots = [cwd, ...extraRoots].filter(r => typeof r === 'string' && r.trim());
  if (info.category === 'edit' && info.locations.length > 0 && roots.length > 0) {
    for (const loc of info.locations) {
      if (!isPathWithinRoots(loc.path, roots, cwd || roots[0])) {
        return {
          blocked: true,
          reason: `安全硬红线：目标路径越出当前工作区边界（${loc.path}）。`,
        };
      }
    }
  }

  return { blocked: false, reason: null };
}

const LEAD_SAFE_VERIFY_COMMAND_RE = /^(?:(?:npm|pnpm|yarn)\s+(?:test|run\s+test(?::[a-z0-9_-]+)?)|node\s+(?:--test|-e|-c|--check)|pytest\b|cargo\s+test\b|go\s+test\b|vitest\b|jest\b|git\s+(?:status|diff|log|show|rev-parse)\b|ls\b|cat\b|head\b|tail\b|wc\b|rg\b|grep\b|find\b)/i;

export function evaluatePermissionRequest(
  toolCall,
  {
    runtimeMode = DEFAULT_RUNTIME_MODE,
    interactionMode = DEFAULT_INTERACTION_MODE,
    cwd = null,
    extraRoots = [],
    sessionGrants = null,
    scopeKey = null,
    role = null,
  } = {},
) {
  const normRuntime = normalizeRuntimeMode(runtimeMode);
  const normInteraction = normalizeInteractionMode(interactionMode);
  const info = classifyToolCall(toolCall);
  const redline = checkHardSecurityRedline(toolCall, { cwd, extraRoots, classified: info });

  if (redline.blocked) {
    return {
      disposition: 'ask',
      hardRedline: true,
      isSessionGranted: false,
      reason: redline.reason,
      ...info,
    };
  }

  if (normInteraction === 'plan') {
    if (info.category === 'read') {
      return {
        disposition: 'allow',
        hardRedline: false,
        isSessionGranted: false,
        reason: 'Plan 模式允许只读查看工作区',
        ...info,
      };
    }
    return {
      disposition: 'deny',
      hardRedline: false,
      isSessionGranted: false,
      reason: '当前处于 Plan 仅规划模式，已阻止文件修改与命令执行',
      ...info,
    };
  }

  if (info.category === 'read') {
    return {
      disposition: 'allow',
      hardRedline: false,
      isSessionGranted: false,
      reason: '安全只读操作自动放行',
      ...info,
    };
  }

  if (role === 'lead') {
    if (info.category === 'edit') {
      return {
        disposition: 'deny',
        hardRedline: false,
        isSessionGranted: false,
        reason: '主导者仅负责只读检查与下发指令，禁止直接修改施工工作区文件',
        ...info,
      };
    }
    if (info.category === 'command') {
      const cmdText = String(info.commandText || info.title || '').trim();
      if (cmdText && !isHighRiskCommand(cmdText) && !SHELL_UNSAFE_CHAIN_RE.test(cmdText) && LEAD_SAFE_VERIFY_COMMAND_RE.test(cmdText)) {
        return {
          disposition: 'allow',
          hardRedline: false,
          isSessionGranted: false,
          reason: '主导者模式：只读检查与测试命令自动放行',
          ...info,
        };
      }
      if (normRuntime === 'full-access' || (normRuntime === 'auto' && cmdText && !isHighRiskCommand(cmdText))) {
        return {
          disposition: 'allow',
          hardRedline: false,
          isSessionGranted: false,
          reason: '主导者自动放行：只读检查与验证命令',
          ...info,
        };
      }
      return {
        disposition: 'ask',
        hardRedline: false,
        isSessionGranted: false,
        reason: '主导者执行非标准测试命令，需人工确认',
        ...info,
      };
    }
  }

  const hasSessionGrant = Boolean(
    sessionGrants &&
    (typeof sessionGrants.has === 'function'
      ? (scopeKey ? sessionGrants.has(scopeKey, info.toolKey) : sessionGrants.has(info.toolKey))
      : false),
  );
  if (hasSessionGrant) {
    return {
      disposition: 'allow',
      hardRedline: false,
      isSessionGranted: true,
      reason: `已在本会话授权同类操作 (${info.toolKey})`,
      ...info,
    };
  }

  if (normRuntime === 'approval-required') {
    return {
      disposition: 'ask',
      hardRedline: false,
      isSessionGranted: false,
      reason: '监督模式：执行前需要人工确认',
      ...info,
    };
  }

  if (normRuntime === 'auto-accept-edits') {
    if (info.category === 'edit') {
      const roots = [cwd, ...extraRoots].filter(r => typeof r === 'string' && r.trim());
      // Fail closed if workspace roots are known and no file path can be verified or paths escape
      if (roots.length > 0 && info.locations.length > 0) {
        const allInside = info.locations.every(loc => isPathWithinRoots(loc.path, roots, cwd || roots[0]));
        if (!allInside) {
          return {
            disposition: 'ask',
            hardRedline: true,
            isSessionGranted: false,
            reason: '修改路径超出工作区范围，需要确认',
            ...info,
          };
        }
      }
      return {
        disposition: 'allow',
        hardRedline: false,
        isSessionGranted: false,
        reason: '自动改文件模式：工作区内编辑自动放行',
        ...info,
      };
    }
    return {
      disposition: 'ask',
      hardRedline: false,
      isSessionGranted: false,
      reason: '自动改文件模式：执行命令需要确认',
      ...info,
    };
  }

  if (normRuntime === 'auto') {
    if (info.category === 'edit') {
      return {
        disposition: 'allow',
        hardRedline: false,
        isSessionGranted: false,
        reason: '自动模式：工作区内编辑自动放行',
        ...info,
      };
    }
    if (info.category === 'command') {
      if (isHighRiskCommand(info.commandText || info.title || '')) {
        return {
          disposition: 'ask',
          hardRedline: false,
          isSessionGranted: false,
          reason: '检测到高风险命令，需人工确认',
          ...info,
        };
      }
      return {
        disposition: 'allow',
        hardRedline: false,
        isSessionGranted: false,
        reason: '自动模式：常规开发命令自动放行',
        ...info,
      };
    }
    return {
      disposition: 'ask',
      hardRedline: false,
      isSessionGranted: false,
      reason: '自动模式：未知操作需人工确认',
      ...info,
    };
  }

  // 'full-access' (hard redlines already handled above)
  return {
    disposition: 'allow',
    hardRedline: false,
    isSessionGranted: false,
    reason: '完全放行模式：自动批准执行',
    ...info,
  };
}

export function selectPermissionOptionId(options, decision = 'accept') {
  if (!Array.isArray(options) || options.length === 0) return null;
  const { rawDecision } = (() => {
    try {
      return normalizeApprovalDecision(decision);
    } catch {
      return { rawDecision: 'cancel' };
    }
  })();

  if (rawDecision === 'acceptForSession') {
    const always = options.find(o => o?.kind === 'allow_always' || /allow_always/i.test(String(o?.kind || o?.optionId || '')));
    if (always?.optionId) return always.optionId;
    const once = options.find(o => o?.kind === 'allow_once' || /allow_once|\ballow\b/i.test(String(o?.kind || o?.optionId || '')));
    return once?.optionId ?? options[0]?.optionId ?? null;
  }

  if (rawDecision === 'accept') {
    const once = options.find(o => o?.kind === 'allow_once' || /allow_once/i.test(String(o?.kind || o?.optionId || '')));
    if (once?.optionId) return once.optionId;
    const anyAllow = options.find(o => /allow/i.test(String(o?.kind || o?.optionId || '')));
    return anyAllow?.optionId ?? options[0]?.optionId ?? null;
  }

  if (rawDecision === 'decline') {
    const reject = options.find(o => o?.kind === 'reject_once' || /reject|deny/i.test(String(o?.kind || o?.optionId || '')));
    return reject?.optionId ?? null;
  }

  return null;
}

export class SessionPermissionGrants {
  constructor() {
    this.byScope = new Map();
  }

  grant(scopeKey, toolKey) {
    if (!scopeKey || !toolKey) return;
    let set = this.byScope.get(scopeKey);
    if (!set) {
      set = new Set();
      this.byScope.set(scopeKey, set);
    }
    set.add(String(toolKey));
  }

  has(scopeKey, toolKey) {
    if (!scopeKey || !toolKey) return false;
    return Boolean(this.byScope.get(scopeKey)?.has(String(toolKey)));
  }

  list(scopeKey) {
    return [...(this.byScope.get(scopeKey) || [])];
  }

  clear(scopeKey) {
    if (scopeKey) this.byScope.delete(scopeKey);
    else this.byScope.clear();
  }
}
