import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactText } from './policy.mjs';

const BUILTIN_SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'skills');
const SAFE_SKILL_ID_RE = /^[a-z0-9_-]+$/i;

function parseSkillScopeMeta(meta = {}) {
  const scope = typeof meta.scope === 'string' ? meta.scope.trim().toLowerCase() : '';
  const coordinatorOnly = scope === 'coordinator'
    || String(meta.coordinatorOnly ?? meta.coordinator_only ?? '').trim().toLowerCase() === 'true';
  return { scope, coordinatorOnly };
}

export function isCoordinatorOnlySkill(skill) {
  if (!skill || typeof skill !== 'object') return false;
  if (skill.coordinatorOnly === true) return true;
  const scope = typeof skill.scope === 'string' ? skill.scope.trim().toLowerCase() : '';
  if (scope === 'coordinator') return true;
  const id = typeof skill.id === 'string' ? skill.id.trim().toLowerCase() : '';
  const name = typeof skill.name === 'string' ? skill.name.trim().toLowerCase() : '';
  return skill.source === 'builtin' && (id === 'orchestration' || name === 'orchestration');
}

export function filterWorkerSkillContexts(skillContexts = []) {
  if (!Array.isArray(skillContexts)) return [];
  return skillContexts.filter(s => s && !isCoordinatorOnlySkill(s));
}

export function parseFrontmatter(content) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: content.trim() };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) meta[key] = val;
  }
  return { meta, body: match[2].trim() };
}

async function scanSkillsRoot(rootDir, source) {
  if (!rootDir || !existsSync(rootDir)) return [];
  const results = [];
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name.startsWith('.')) continue;
    const skillFile = path.join(rootDir, entry.name, 'SKILL.md');
    try {
      const info = await stat(skillFile);
      if (!info.isFile() || info.size > 256 * 1024) continue;
      const raw = await readFile(skillFile, 'utf8');
      const { meta } = parseFrontmatter(raw);
      const { scope, coordinatorOnly } = parseSkillScopeMeta(meta);
      const id = (meta.name || entry.name).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
      results.push({
        id,
        name: (meta.name || entry.name).trim(),
        description: redactText((meta.description || '本地 Skill 技能规范').trim().slice(0, 180)),
        source,
        path: skillFile,
        ...(scope ? { scope } : {}),
        ...(coordinatorOnly ? { coordinatorOnly: true } : {}),
      });
    } catch {
      // Skip unreadable entries
    }
  }
  return results;
}

/**
 * Discover installed local Skills (project-level, user-level, and enabled plugin skill packs).
 * Project skills take precedence over user and plugin skills on duplicate IDs.
 */
export async function discoverSkills(projectRoot = null, options = {}) {
  const home = homedir();
  const roots = [];
  if (projectRoot && typeof projectRoot === 'string') {
    roots.push(
      { dir: path.join(projectRoot, '.agents', 'skills'), source: 'project' },
      { dir: path.join(projectRoot, '.codex', 'skills'), source: 'project' },
      { dir: path.join(projectRoot, '.claude', 'skills'), source: 'project' },
    );
  }
  roots.push(
    { dir: path.join(home, '.agents', 'skills'), source: 'user' },
    { dir: path.join(home, '.codex', 'skills'), source: 'user' },
    { dir: path.join(home, '.claude', 'skills'), source: 'user' },
  );

  const byId = new Map();
  for (const { dir, source } of roots) {
    const found = await scanSkillsRoot(dir, source);
    for (const s of found) {
      if (!byId.has(s.id)) byId.set(s.id, s);
    }
  }
  const extraSkills = Array.isArray(options?.extraSkills) ? options.extraSkills : [];
  for (const s of extraSkills) {
    if (!s || typeof s.id !== 'string' || !s.id || typeof s.path !== 'string' || !s.path) continue;
    if (!byId.has(s.id)) {
      byId.set(s.id, {
        id: s.id,
        name: s.name || s.id,
        description: redactText(String(s.description || '插件 Skill 技能规范').trim().slice(0, 180)),
        source: s.source || 'plugin',
        path: s.path,
        ...(s.scope ? { scope: s.scope } : {}),
        ...(s.coordinatorOnly ? { coordinatorOnly: true } : {}),
        ...(s.pluginId ? { pluginId: s.pluginId } : {}),
        ...(s.pluginName ? { pluginName: s.pluginName } : {}),
      });
    }
  }
  if (options?.includeBuiltin === true) {
    const builtins = await scanSkillsRoot(BUILTIN_SKILLS_DIR, 'builtin');
    for (const s of builtins) {
      if (!byId.has(s.id)) byId.set(s.id, s);
    }
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Load a built-in Orca Workbench skill from `runtime/skills/<skillId>/SKILL.md`.
 */
export async function loadBuiltinSkill(skillId, maxChars = 6000) {
  const safeId = typeof skillId === 'string' ? skillId.trim().toLowerCase() : '';
  if (!safeId || !SAFE_SKILL_ID_RE.test(safeId)) return null;
  const skillFile = path.join(BUILTIN_SKILLS_DIR, safeId, 'SKILL.md');
  if (!existsSync(skillFile)) return null;
  try {
    const info = await stat(skillFile);
    if (!info.isFile() || info.size > 256 * 1024) return null;
    const raw = await readFile(skillFile, 'utf8');
    const { meta, body } = parseFrontmatter(raw);
    const { scope, coordinatorOnly } = parseSkillScopeMeta(meta);
    return {
      id: (meta.name || safeId).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-'),
      name: (meta.name || safeId).trim(),
      description: redactText((meta.description || '内置 Skill 技能规范').trim().slice(0, 180)),
      source: 'builtin',
      path: skillFile,
      ...(scope ? { scope } : {}),
      ...(coordinatorOnly ? { coordinatorOnly: true } : {}),
      instructions: redactText(body).slice(0, maxChars),
    };
  } catch {
    return null;
  }
}

/**
 * Load sanitized Skill instructions by ID from discovered skill roots and enabled plugin skills.
 */
export async function loadSkillBody(skillId, projectRoot = null, maxChars = 6000, options = {}) {
  const skills = await discoverSkills(projectRoot, options);
  const found = skills.find(s => s.id === skillId || s.name === skillId);
  if (!found) return null;
  const raw = await readFile(found.path, 'utf8');
  const { meta, body } = parseFrontmatter(raw);
  const { scope, coordinatorOnly } = parseSkillScopeMeta(meta);
  return {
    ...found,
    ...(scope ? { scope } : {}),
    ...(coordinatorOnly || found.coordinatorOnly ? { coordinatorOnly: true } : {}),
    instructions: redactText(body).slice(0, maxChars),
  };
}
