import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './policy.mjs';

export const MEMORY_CATEGORIES = Object.freeze([
  'architecture',
  'conventions',
  'pitfalls',
  'commands',
  'custom',
]);

const CATEGORY_LABELS = Object.freeze({
  architecture: '架构决策',
  conventions: '编码规范',
  pitfalls: '已知避坑',
  commands: '常用命令',
  custom: '自定义规则',
});

export const PROJECT_RULE_FILES = Object.freeze([
  'AGENTS.md',
  'CLAUDE.md',
  '.orca/rules.md',
]);

export function normalizeMemoryProjectRoot(projectRoot) {
  if (typeof projectRoot !== 'string') return '';
  const trimmed = projectRoot.trim();
  if (!trimmed) return '';
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '').slice(0, 512) : trimmed;
}

export function sanitizeMemoryEntry(raw = {}) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('无效的记忆条目数据');
  }
  const title = typeof raw.title === 'string'
    ? raw.title.trim().replace(/[\r\n\t\x00-\x1f]+/g, ' ').slice(0, 120)
    : '';
  if (!title) {
    throw new Error('记忆标题不能为空');
  }
  const content = typeof raw.content === 'string'
    ? raw.content.trim().slice(0, 4000)
    : '';
  if (!content) {
    throw new Error('记忆内容不能为空');
  }
  const category = MEMORY_CATEGORIES.includes(raw.category) ? raw.category : 'conventions';
  const id = typeof raw.id === 'string' && raw.id.trim()
    ? raw.id.trim().slice(0, 80)
    : '';

  return {
    id,
    projectRoot: normalizeMemoryProjectRoot(raw.projectRoot),
    category,
    title,
    content,
    enabled: raw.enabled !== false,
    pinned: Boolean(raw.pinned),
  };
}

export function discoverProjectInstructionFiles(projectRoot) {
  const root = normalizeMemoryProjectRoot(projectRoot);
  if (!root || !existsSync(root)) return [];

  const found = [];
  for (const relPath of PROJECT_RULE_FILES) {
    const fullPath = path.join(root, relPath);
    try {
      if (!existsSync(fullPath)) continue;
      const st = statSync(fullPath);
      if (!st.isFile() || st.size <= 0 || st.size > 512 * 1024) continue;
      const rawText = readFileSync(fullPath, 'utf8').trim();
      if (!rawText) continue;
      const safeText = redactSecrets(rawText);
      const excerpt = safeText.length > 2400
        ? `${safeText.slice(0, 2400)}\n...(已截断，完整内容见 ${relPath})...`
        : safeText;
      found.push({
        relPath,
        fullPath,
        bytes: st.size,
        excerpt,
      });
    } catch {}
  }
  return found;
}

export function composeProjectMemoryPrompt({
  entries = [],
  discoveredFiles = [],
  maxChars = 4800,
} = {}) {
  const activeEntries = (Array.isArray(entries) ? entries : [])
    .filter(e => e && e.enabled !== false && e.title && e.content)
    .sort((a, b) => {
      if (Boolean(b.pinned) !== Boolean(a.pinned)) return b.pinned ? 1 : -1;
      return String(b.updated || '').localeCompare(String(a.updated || ''));
    });

  const files = (Array.isArray(discoveredFiles) ? discoveredFiles : [])
    .filter(f => f && f.relPath && f.excerpt);

  if (!activeEntries.length && !files.length) return '';

  const sections = ['【项目长期记忆与规则（请严格遵守，不得违反）】'];
  for (const entry of activeEntries) {
    const label = CATEGORY_LABELS[entry.category] || CATEGORY_LABELS.custom;
    const pinPrefix = entry.pinned ? '📌 ' : '';
    sections.push(`### ${pinPrefix}[${label}] ${entry.title}\n${entry.content}`);
  }
  for (const f of files) {
    sections.push(`### [仓库规则文件 ${f.relPath}]\n${f.excerpt}`);
  }

  const combined = redactSecrets(sections.join('\n\n'));
  const cap = Math.max(500, Number(maxChars) || 4800);
  if (combined.length <= cap) return combined;
  return `${combined.slice(0, cap)}\n...(项目规则已按长度上限截断)...`;
}
