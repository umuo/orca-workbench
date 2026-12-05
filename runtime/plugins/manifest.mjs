import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseFrontmatter } from '../skills.mjs';
import { redactText } from '../policy.mjs';

export const CURRENT_MANIFEST_VERSION = 1;

export const CAPABILITY_LABELS = Object.freeze({
  'conversation:read': '读取会话内容',
  'tasks:read': '读取任务与进度',
  'tasks:control': '调度、取消与重试任务',
  'approvals:read': '读取审批记录',
  'approvals:resolve': '审批确认与交付验收',
  'workflows:control': '暂停、恢复与引导双 Agent 协作',
  'git:read': '读取分支与提交（只读）',
  'messages:write': '写入会话结果消息',
  'skills:provide': '提供本地 Skill 规范',
  'workspace:view': '注册左侧工作区视图',
  'events:subscribe': '订阅任务状态事件',
});

export const ALLOWED_CAPABILITIES = new Set(Object.keys(CAPABILITY_LABELS));
export const ALLOWED_ENTRY_POINTS = new Set(['slash', 'thread_menu']);
export const ALLOWED_VIEW_LOCATIONS = new Set(['sidebar']);
const PLUGIN_ID_RE = /^[a-z][a-z0-9_-]{1,47}$/;
const COMMAND_ID_RE = /^[a-z][a-z0-9_-]{0,47}$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

export function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const match = version.trim().match(SEMVER_RE);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function matchesVersionClause(hostVersion, clause) {
  const host = parseSemver(hostVersion);
  if (!host) return false;
  const trimmed = clause.trim();
  if (!trimmed) return true;

  if (trimmed.startsWith('^')) {
    const target = parseSemver(trimmed.slice(1));
    if (!target) return false;
    const cmp = compareSemver(hostVersion, trimmed.slice(1));
    if (cmp === null || cmp < 0) return false;
    if (target[0] > 0) return host[0] === target[0];
    if (target[1] > 0) return host[0] === 0 && host[1] === target[1];
    return host[0] === 0 && host[1] === 0 && host[2] === target[2];
  }

  const opMatch = trimmed.match(/^(>=|<=|>|<|=)?(.+)$/);
  if (!opMatch) return false;
  const op = opMatch[1] || '=';
  const cmp = compareSemver(hostVersion, opMatch[2].trim());
  if (cmp === null) return false;
  if (op === '>=') return cmp >= 0;
  if (op === '<=') return cmp <= 0;
  if (op === '>') return cmp > 0;
  if (op === '<') return cmp < 0;
  return cmp === 0;
}

export function checkHostVersionCompatibility(manifest, hostVersion = '0.1.0') {
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, reason: '插件清单不是有效的 JSON 对象' };
  }
  if (manifest.manifestVersion !== CURRENT_MANIFEST_VERSION) {
    return {
      ok: false,
      reason: `不兼容的插件清单版本：manifestVersion=${manifest.manifestVersion ?? '缺失'}（当前宿主仅支持 v${CURRENT_MANIFEST_VERSION}）`,
    };
  }
  if (manifest.minHostVersion !== undefined) {
    const cmp = compareSemver(hostVersion, String(manifest.minHostVersion));
    if (cmp === null) {
      return { ok: false, reason: `minHostVersion 格式无效：${manifest.minHostVersion}` };
    }
    if (cmp < 0) {
      return {
        ok: false,
        reason: `需要宿主版本 >= ${manifest.minHostVersion}（当前宿主为 v${hostVersion}）`,
      };
    }
  }
  if (manifest.maxHostVersion !== undefined) {
    const cmp = compareSemver(hostVersion, String(manifest.maxHostVersion));
    if (cmp === null) {
      return { ok: false, reason: `maxHostVersion 格式无效：${manifest.maxHostVersion}` };
    }
    if (cmp > 0) {
      return {
        ok: false,
        reason: `仅支持宿主版本 <= ${manifest.maxHostVersion}（当前宿主为 v${hostVersion}）`,
      };
    }
  }
  const range = manifest.engine?.superAgent;
  if (range !== undefined) {
    if (typeof range !== 'string' || !range.trim()) {
      return { ok: false, reason: 'engine.superAgent 版本约束格式无效' };
    }
    const clauses = range.trim().split(/\s+/).filter(Boolean);
    for (const clause of clauses) {
      if (!matchesVersionClause(hostVersion, clause)) {
        return {
          ok: false,
          reason: `插件声明兼容宿主 ${range}，与当前宿主 v${hostVersion} 不兼容`,
        };
      }
    }
  }
  return { ok: true, reason: null };
}

export function resolveContainedPath(pluginDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return null;
  if (path.isAbsolute(relPath)) return null;
  const base = path.resolve(pluginDir);
  const resolved = path.resolve(base, relPath);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) return null;
  return resolved;
}

export function normalizePluginId(rawId, fallbackName = 'plugin') {
  let clean = String(rawId || fallbackName || 'plugin')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (!clean || !/^[a-z]/.test(clean) || clean.length < 2) {
    clean = `plugin-${clean || 'item'}`;
  }
  return clean.slice(0, 48);
}

export function mapCapabilityLabels(capabilities = []) {
  return capabilities.map(cap => CAPABILITY_LABELS[cap] || cap);
}

async function readSkillEntry(skillFile, { pluginId, pluginName }) {
  try {
    const info = await stat(skillFile);
    if (!info.isFile() || info.size > 256 * 1024) return null;
    const raw = await readFile(skillFile, 'utf8');
    const { meta } = parseFrontmatter(raw);
    const dirName = path.basename(path.dirname(skillFile));
    const rawName = (meta.name || dirName || pluginName).trim();
    const id = (meta.id || meta.name || dirName || pluginId)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-');
    if (!id) return null;
    return {
      id,
      name: rawName || id,
      description: redactText((meta.description || `来自插件「${pluginName}」的 Skill 规范`).trim().slice(0, 180)),
      source: 'plugin',
      path: skillFile,
      pluginId,
      pluginName,
    };
  } catch {
    return null;
  }
}

export async function scanPluginSkillDirs(pluginDir, relDirs, pluginMeta) {
  const skills = [];
  const seenIds = new Set();
  for (const rel of relDirs) {
    const targetDir = resolveContainedPath(pluginDir, rel);
    if (!targetDir || !existsSync(targetDir)) {
      throw new Error(`Skill 目录不存在或越界：${rel}`);
    }
    const directFile = path.join(targetDir, 'SKILL.md');
    if (existsSync(directFile)) {
      const sk = await readSkillEntry(directFile, pluginMeta);
      if (sk && !seenIds.has(sk.id)) {
        seenIds.add(sk.id);
        skills.push(sk);
      }
    }
    let entries = [];
    try {
      entries = await readdir(targetDir, { withFileTypes: true });
    } catch {}
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.')) continue;
      const nestedFile = path.join(targetDir, entry.name, 'SKILL.md');
      if (!existsSync(nestedFile)) continue;
      const sk = await readSkillEntry(nestedFile, pluginMeta);
      if (sk && !seenIds.has(sk.id)) {
        seenIds.add(sk.id);
        skills.push(sk);
      }
    }
  }
  return skills;
}

function makeErrorDescriptor({
  keyBase,
  id,
  name,
  version,
  manifestVersion = null,
  description = '',
  source,
  sourcePath,
  kind = 'code',
  capabilities = [],
  status = 'invalid',
  error,
}) {
  return {
    key: `${keyBase}::${sourcePath}`,
    id,
    name: name || id,
    version: version || '0.0.0',
    manifestVersion,
    description: redactText(String(description || '').trim().slice(0, 240)),
    source,
    sourcePath,
    kind,
    capabilities,
    capabilityLabels: mapCapabilityLabels(capabilities),
    commands: [],
    skills: [],
    workspaceViews: [],
    entry: null,
    defaultEnabled: false,
    timeoutMs: 8000,
    compatible: false,
    status,
    enabled: false,
    lastError: redactText(String(error || '插件无效')),
  };
}

/**
 * Parse one local plugin directory (either versioned `plugin.json` or standalone `SKILL.md` package).
 * Returns `null` if directory contains neither `plugin.json` nor `SKILL.md`.
 */
export async function parsePluginDirectory(pluginDir, { source = 'project', hostVersion = '0.1.0' } = {}) {
  const resolvedDir = path.resolve(pluginDir);
  const manifestFile = path.join(resolvedDir, 'plugin.json');
  const standaloneSkillFile = path.join(resolvedDir, 'SKILL.md');
  const folderName = path.basename(resolvedDir);

  if (existsSync(manifestFile)) {
    let raw;
    try {
      const info = await stat(manifestFile);
      if (!info.isFile() || info.size > 256 * 1024) {
        return makeErrorDescriptor({
          keyBase: folderName,
          id: normalizePluginId(folderName),
          name: folderName,
          version: '0.0.0',
          source,
          sourcePath: resolvedDir,
          status: 'invalid',
          error: 'plugin.json 不是有效文件或体积超过限制',
        });
      }
      raw = JSON.parse(await readFile(manifestFile, 'utf8'));
    } catch (err) {
      return makeErrorDescriptor({
        keyBase: folderName,
        id: normalizePluginId(folderName),
        name: folderName,
        version: '0.0.0',
        source,
        sourcePath: resolvedDir,
        status: 'invalid',
        error: `plugin.json 解析失败：${err?.message || '无效 JSON'}`,
      });
    }

    const rawId = typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim() : normalizePluginId(folderName);
    const displayName = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : rawId;
    const rawVersion = typeof raw?.version === 'string' && raw.version.trim() ? raw.version.trim() : '0.0.0';
    const rawCaps = Array.isArray(raw?.capabilities) ? raw.capabilities.filter(c => typeof c === 'string') : [];
    const hasSkillsCfg = Array.isArray(raw?.skills) && raw.skills.length > 0;
    const hasViewsCfg = Array.isArray(raw?.workspaceViews) && raw.workspaceViews.length > 0;
    const kindCount = [Boolean(raw?.entry), hasSkillsCfg, hasViewsCfg].filter(Boolean).length;
    const inferredKind = kindCount > 1
      ? 'hybrid'
      : (hasViewsCfg ? 'view' : (raw?.entry ? 'code' : 'skill-pack'));

    // 1. Version & manifest compatibility gate
    const compat = checkHostVersionCompatibility(raw, hostVersion);
    if (!compat.ok) {
      return makeErrorDescriptor({
        keyBase: rawId,
        id: rawId,
        name: displayName,
        version: rawVersion,
        manifestVersion: raw?.manifestVersion ?? null,
        description: raw?.description || '',
        source,
        sourcePath: resolvedDir,
        kind: inferredKind,
        capabilities: rawCaps,
        status: 'incompatible',
        error: compat.reason,
      });
    }

    // 2. Identity & semver validation
    if (typeof raw.id !== 'string' || !PLUGIN_ID_RE.test(raw.id.trim())) {
      return makeErrorDescriptor({
        keyBase: rawId,
        id: rawId,
        name: displayName,
        version: rawVersion,
        manifestVersion: raw.manifestVersion,
        description: raw.description,
        source,
        sourcePath: resolvedDir,
        kind: inferredKind,
        capabilities: rawCaps,
        status: 'invalid',
        error: '插件 ID 无效：需以小写字母开头，长度为 2-48 位（仅限 a-z、0-9、-、_）',
      });
    }
    if (!parseSemver(rawVersion)) {
      return makeErrorDescriptor({
        keyBase: rawId,
        id: rawId,
        name: displayName,
        version: rawVersion,
        manifestVersion: raw.manifestVersion,
        description: raw.description,
        source,
        sourcePath: resolvedDir,
        kind: inferredKind,
        capabilities: rawCaps,
        status: 'incompatible',
        error: `插件版本格式无效（需 semver，如 1.0.0）：${rawVersion}`,
      });
    }

    // 3. Capabilities allowlist check
    const capabilities = [...new Set(rawCaps)];
    const unknownCaps = capabilities.filter(c => !ALLOWED_CAPABILITIES.has(c));
    if (unknownCaps.length > 0) {
      return makeErrorDescriptor({
        keyBase: rawId,
        id: rawId,
        name: displayName,
        version: rawVersion,
        manifestVersion: raw.manifestVersion,
        description: raw.description,
        source,
        sourcePath: resolvedDir,
        kind: inferredKind,
        capabilities,
        status: 'invalid',
        error: `申请了未授权的能力标识：${unknownCaps.join(', ')}`,
      });
    }

    // 4. Entry script & commands check
    let resolvedEntry = null;
    if (raw.entry !== undefined && raw.entry !== null) {
      if (typeof raw.entry !== 'string' || !raw.entry.trim()) {
        return makeErrorDescriptor({
          keyBase: rawId,
          id: rawId,
          name: displayName,
          version: rawVersion,
          manifestVersion: raw.manifestVersion,
          description: raw.description,
          source,
          sourcePath: resolvedDir,
          kind: inferredKind,
          capabilities,
          status: 'invalid',
          error: 'plugin.json 中的 entry 必须为非空相对路径',
        });
      }
      resolvedEntry = resolveContainedPath(resolvedDir, raw.entry.trim());
      if (!resolvedEntry || !existsSync(resolvedEntry)) {
        return makeErrorDescriptor({
          keyBase: rawId,
          id: rawId,
          name: displayName,
          version: rawVersion,
          manifestVersion: raw.manifestVersion,
          description: raw.description,
          source,
          sourcePath: resolvedDir,
          kind: inferredKind,
          capabilities,
          status: 'invalid',
          error: `入口脚本不存在或超出插件目录边界：${raw.entry}`,
        });
      }
    }

    const commands = [];
    if (Array.isArray(raw.commands)) {
      const seenCmd = new Set();
      for (const cmd of raw.commands) {
        if (!cmd || typeof cmd !== 'object' || typeof cmd.id !== 'string' || !COMMAND_ID_RE.test(cmd.id.trim())) {
          return makeErrorDescriptor({
            keyBase: rawId,
            id: rawId,
            name: displayName,
            version: rawVersion,
            manifestVersion: raw.manifestVersion,
            description: raw.description,
            source,
            sourcePath: resolvedDir,
            kind: inferredKind,
            capabilities,
            status: 'invalid',
            error: `命令定义无效：${JSON.stringify(cmd)}`,
          });
        }
        const cid = cmd.id.trim();
        if (seenCmd.has(cid)) continue;
        seenCmd.add(cid);
        const entryPoints = [...new Set(
          (Array.isArray(cmd.entryPoints) && cmd.entryPoints.length ? cmd.entryPoints : ['slash'])
            .filter(ep => ALLOWED_ENTRY_POINTS.has(ep)),
        )];
        if (!entryPoints.length) {
          return makeErrorDescriptor({
            keyBase: rawId,
            id: rawId,
            name: displayName,
            version: rawVersion,
            manifestVersion: raw.manifestVersion,
            description: raw.description,
            source,
            sourcePath: resolvedDir,
            kind: inferredKind,
            capabilities,
            status: 'invalid',
            error: `命令「${cid}」缺少有效入口（仅支持 slash / thread_menu）`,
          });
        }
        const slash = String(cmd.slash || cid).trim().replace(/^\/+/, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
        commands.push({
          id: cid,
          title: redactText(String(cmd.title || cid).trim().slice(0, 60)),
          slash,
          description: redactText(String(cmd.description || '').trim().slice(0, 160)),
          entryPoints,
        });
      }
    }

    if (resolvedEntry && commands.length === 0) {
      return makeErrorDescriptor({
        keyBase: rawId,
        id: rawId,
        name: displayName,
        version: rawVersion,
        manifestVersion: raw.manifestVersion,
        description: raw.description,
        source,
        sourcePath: resolvedDir,
        kind: inferredKind,
        capabilities,
        status: 'invalid',
        error: '声明了 entry 的代码插件必须在 commands 中至少定义一个命令',
      });
    }

    // 5. Optional skills dirs inside plugin.json
    let skills = [];
    if (Array.isArray(raw.skills) && raw.skills.length > 0) {
      try {
        skills = await scanPluginSkillDirs(resolvedDir, raw.skills, { pluginId: rawId, pluginName: displayName });
        if (skills.length > 0 && !capabilities.includes('skills:provide')) {
          capabilities.push('skills:provide');
        }
      } catch (err) {
        return makeErrorDescriptor({
          keyBase: rawId,
          id: rawId,
          name: displayName,
          version: rawVersion,
          manifestVersion: raw.manifestVersion,
          description: raw.description,
          source,
          sourcePath: resolvedDir,
          kind: inferredKind,
          capabilities,
          status: 'invalid',
          error: err?.message || '读取插件 Skill 目录失败',
        });
      }
    }

    // 6. Optional workspaceViews declaration
    const workspaceViews = [];
    if (raw.workspaceViews !== undefined) {
      if (!Array.isArray(raw.workspaceViews)) {
        return makeErrorDescriptor({
          keyBase: rawId,
          id: rawId,
          name: displayName,
          version: rawVersion,
          manifestVersion: raw.manifestVersion,
          description: raw.description,
          source,
          sourcePath: resolvedDir,
          kind: inferredKind,
          capabilities,
          status: 'invalid',
          error: 'plugin.json 中的 workspaceViews 必须为数组',
        });
      }
      const seenViewIds = new Set();
      for (const view of raw.workspaceViews) {
        if (!view || typeof view !== 'object' || typeof view.id !== 'string' || !COMMAND_ID_RE.test(view.id.trim())) {
          return makeErrorDescriptor({
            keyBase: rawId,
            id: rawId,
            name: displayName,
            version: rawVersion,
            manifestVersion: raw.manifestVersion,
            description: raw.description,
            source,
            sourcePath: resolvedDir,
            kind: inferredKind,
            capabilities,
            status: 'invalid',
            error: `工作区视图定义无效：${JSON.stringify(view)}`,
          });
        }
        const vid = view.id.trim();
        if (seenViewIds.has(vid)) continue;
        seenViewIds.add(vid);
        const location = typeof view.location === 'string' && view.location.trim() ? view.location.trim() : 'sidebar';
        if (!ALLOWED_VIEW_LOCATIONS.has(location)) {
          return makeErrorDescriptor({
            keyBase: rawId,
            id: rawId,
            name: displayName,
            version: rawVersion,
            manifestVersion: raw.manifestVersion,
            description: raw.description,
            source,
            sourcePath: resolvedDir,
            kind: inferredKind,
            capabilities,
            status: 'invalid',
            error: `工作区视图「${vid}」不支持位置：${location}`,
          });
        }
        const resolvedViewEntry = typeof view.entry === 'string' ? resolveContainedPath(resolvedDir, view.entry.trim()) : null;
        if (!resolvedViewEntry || !existsSync(resolvedViewEntry)) {
          return makeErrorDescriptor({
            keyBase: rawId,
            id: rawId,
            name: displayName,
            version: rawVersion,
            manifestVersion: raw.manifestVersion,
            description: raw.description,
            source,
            sourcePath: resolvedDir,
            kind: inferredKind,
            capabilities,
            status: 'invalid',
            error: `工作区视图「${vid}」入口文件不存在或越界：${view.entry || ''}`,
          });
        }
        let resolvedStylePath = null;
        let styleRel = null;
        if (typeof view.style === 'string' && view.style.trim()) {
          resolvedStylePath = resolveContainedPath(resolvedDir, view.style.trim());
          if (!resolvedStylePath || !existsSync(resolvedStylePath)) {
            return makeErrorDescriptor({
              keyBase: rawId,
              id: rawId,
              name: displayName,
              version: rawVersion,
              manifestVersion: raw.manifestVersion,
              description: raw.description,
              source,
              sourcePath: resolvedDir,
              kind: inferredKind,
              capabilities,
              status: 'invalid',
              error: `工作区视图「${vid}」样式文件不存在或越界：${view.style}`,
            });
          }
          styleRel = path.relative(resolvedDir, resolvedStylePath).split(path.sep).join('/');
        }
        workspaceViews.push({
          id: vid,
          title: redactText(String(view.title || vid).trim().slice(0, 40)),
          icon: redactText(String(view.icon || '⊞').trim().slice(0, 24)) || '⊞',
          location,
          description: redactText(String(view.description || '').trim().slice(0, 160)),
          entryRel: path.relative(resolvedDir, resolvedViewEntry).split(path.sep).join('/'),
          entryPath: resolvedViewEntry,
          styleRel,
          stylePath: resolvedStylePath,
        });
      }
    }

    if (workspaceViews.length > 0 && !capabilities.includes('workspace:view')) {
      return makeErrorDescriptor({
        keyBase: rawId,
        id: rawId,
        name: displayName,
        version: rawVersion,
        manifestVersion: raw.manifestVersion,
        description: raw.description,
        source,
        sourcePath: resolvedDir,
        kind: inferredKind,
        capabilities,
        status: 'invalid',
        error: '声明了 workspaceViews 的插件必须在 capabilities 中包含 "workspace:view"',
      });
    }

    if (!resolvedEntry && skills.length === 0 && workspaceViews.length === 0) {
      return makeErrorDescriptor({
        keyBase: rawId,
        id: rawId,
        name: displayName,
        version: rawVersion,
        manifestVersion: raw.manifestVersion,
        description: raw.description,
        source,
        sourcePath: resolvedDir,
        kind: inferredKind,
        capabilities,
        status: 'invalid',
        error: '插件未声明可执行 entry、工作区视图或有效的 Skill 目录',
      });
    }

    const activeKinds = [Boolean(resolvedEntry), skills.length > 0, workspaceViews.length > 0].filter(Boolean).length;
    const kind = activeKinds > 1
      ? 'hybrid'
      : (workspaceViews.length > 0 ? 'view' : (resolvedEntry ? 'code' : 'skill-pack'));
    const timeoutMs = typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs)
      ? Math.min(30000, Math.max(500, Math.round(raw.timeoutMs)))
      : 8000;

    return {
      key: `${rawId}::${resolvedDir}`,
      id: rawId,
      name: displayName,
      version: rawVersion,
      manifestVersion: raw.manifestVersion,
      description: redactText(String(raw.description || '').trim().slice(0, 240)),
      source,
      sourcePath: resolvedDir,
      kind,
      capabilities,
      capabilityLabels: mapCapabilityLabels(capabilities),
      commands,
      skills,
      workspaceViews,
      entry: resolvedEntry,
      defaultEnabled: Boolean(raw.defaultEnabled),
      timeoutMs,
      compatible: true,
      status: 'ready',
      enabled: false,
      lastError: null,
    };
  }

  // Standalone SKILL.md-only plugin package
  if (existsSync(standaloneSkillFile)) {
    try {
      const info = await stat(standaloneSkillFile);
      if (!info.isFile() || info.size > 256 * 1024) return null;
      const raw = await readFile(standaloneSkillFile, 'utf8');
      const { meta } = parseFrontmatter(raw);
      const id = normalizePluginId(meta.id || meta.name || folderName, folderName);
      const name = String(meta.name || folderName).trim().slice(0, 80) || id;
      const rawVer = typeof meta.version === 'string' && parseSemver(meta.version) ? meta.version.trim() : '1.0.0';
      const capabilities = ['skills:provide'];

      if (meta.minHostVersion) {
        const cmp = compareSemver(hostVersion, String(meta.minHostVersion));
        if (cmp === null || cmp < 0) {
          return makeErrorDescriptor({
            keyBase: id,
            id,
            name,
            version: rawVer,
            manifestVersion: CURRENT_MANIFEST_VERSION,
            description: meta.description || '',
            source,
            sourcePath: resolvedDir,
            kind: 'skill-pack',
            capabilities,
            status: 'incompatible',
            error: `Skill 插件需要宿主版本 >= ${meta.minHostVersion}（当前宿主为 v${hostVersion}）`,
          });
        }
      }

      const skillId = (meta.id || meta.name || folderName).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || id;
      const description = redactText(String(meta.description || 'SKILL.md 本地技能插件包').trim().slice(0, 240));
      return {
        key: `${id}::${resolvedDir}`,
        id,
        name,
        version: rawVer,
        manifestVersion: CURRENT_MANIFEST_VERSION,
        description,
        source,
        sourcePath: resolvedDir,
        kind: 'skill-pack',
        capabilities,
        capabilityLabels: mapCapabilityLabels(capabilities),
        commands: [],
        skills: [
          {
            id: skillId,
            name,
            description,
            source: 'plugin',
            path: standaloneSkillFile,
            pluginId: id,
            pluginName: name,
          },
        ],
        workspaceViews: [],
        entry: null,
        defaultEnabled: false,
        timeoutMs: 8000,
        compatible: true,
        status: 'ready',
        enabled: false,
        lastError: null,
      };
    } catch (err) {
      return makeErrorDescriptor({
        keyBase: folderName,
        id: normalizePluginId(folderName),
        name: folderName,
        version: '0.0.0',
        source,
        sourcePath: resolvedDir,
        kind: 'skill-pack',
        capabilities: ['skills:provide'],
        status: 'invalid',
        error: `SKILL.md 解析失败：${err?.message || '无法读取'}`,
      });
    }
  }

  return null;
}
