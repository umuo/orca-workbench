/**
 * Reusable Task Templates & Batch Delegation Queue helpers (Stage 4).
 * Pure, dependency-free so UI, runtime, and tests share identical validation/parsing.
 */

export const BUILTIN_TASK_TEMPLATES = Object.freeze([
  Object.freeze({
    id: 'builtin-feature-impl',
    name: '功能开发 + 测试交付',
    description: '按需求规格实现模块功能，补齐单元/集成测试并完成本地检查交付。',
    prompt: '请基于目标在当前项目中实现「{{feature}}」：\n1. 关键约束与范围：{{scope}}\n2. 先梳理涉及模块边界与接口契约，再分步实现并保持结构清晰。\n3. 补充对应的自动化测试并运行验证，全部通过后汇总改动文件与测试结果。',
    roleId: '',
    autopilotMode: true,
    tags: ['开发', '测试'],
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin-bugfix-rca',
    name: '缺陷根因定位与修复',
    description: '先复现并定位根因，再最小化修复并增加回归测试，避免引入副作用。',
    prompt: '请排查并修复以下问题：「{{issue}}」\n影响范围与复现路径：{{repro}}\n要求：先定位根因并说明触发链路，再实施最小化修复，补充回归测试用例验证通过。',
    roleId: '',
    autopilotMode: false,
    tags: ['排障', '修复'],
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin-code-review',
    name: '深度代码审查与重构建议',
    description: '围绕安全性、正确性、性能与可维护性进行全面审阅并输出具体改进清单。',
    prompt: '请对「{{target}}」进行全面代码审查，重点关注：{{focus}}\n输出按严重程度分级的问题列表、准确文件路径/行号引用以及可落地的改进方案。',
    roleId: 'reviewer',
    autopilotMode: false,
    tags: ['审查', '只读'],
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin-test-hardening',
    name: '测试补强与边界覆盖',
    description: '围绕指定模块补充异常路径、并发与边界测试用例并运行全套测试验证。',
    prompt: '请为「{{module}}」补充高质量自动化测试，重点覆盖场景：{{scenarios}}\n运行对应测试套件并确保零失败后，汇总新增覆盖点与验证输出。',
    roleId: '',
    autopilotMode: true,
    tags: ['测试', '无人值守'],
    builtin: true,
  }),
]);

const VAR_RE = /\{\{\s*([a-zA-Z0-9_\-\u4e00-\u9fa5]+)\s*\}\}/g;

export function extractTemplateVariables(promptText) {
  const text = String(promptText ?? '');
  const seen = new Set();
  const vars = [];
  for (const match of text.matchAll(VAR_RE)) {
    const key = match[1];
    if (key && !seen.has(key)) {
      seen.add(key);
      vars.push(key);
    }
  }
  return vars;
}

export function renderTemplatePrompt(promptText, values = {}) {
  const text = String(promptText ?? '');
  const map = values && typeof values === 'object' ? values : {};
  return text.replace(VAR_RE, (full, key) => {
    if (!Object.hasOwn(map, key)) return full;
    const raw = map[key];
    return raw == null ? '' : String(raw).trim();
  });
}

export function parseBatchTasksInput(rawText, { maxItems = 20 } = {}) {
  const raw = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
  if (!raw) return [];

  const hasSeparator = /^\s*---\s*$/m.test(raw);
  const candidates = hasSeparator
    ? raw.split(/^\s*---\s*$/m)
    : raw.split('\n');

  const items = [];
  for (const entry of candidates) {
    let text = String(entry ?? '').trim();
    if (!text) continue;
    if (!hasSeparator && text.startsWith('#')) continue;
    if (!hasSeparator) {
      text = text.replace(/^(?:[-*•]\s+|\d+[.)、]\s*)/, '').trim();
    }
    if (!text) continue;
    items.push({ goal: text.slice(0, 4000) });
    if (items.length >= maxItems) break;
  }
  return items;
}

export function sanitizeTaskTemplate(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('无效的任务模板数据');
  }
  const id = raw.id ? String(raw.id).trim().slice(0, 80) : '';
  const name = String(raw.name ?? '').trim().slice(0, 80);
  const description = String(raw.description ?? '').trim().slice(0, 240);
  const prompt = String(raw.prompt ?? '').replace(/\r\n/g, '\n').trim().slice(0, 12000);
  const roleId = raw.roleId ? String(raw.roleId).trim().slice(0, 80) : '';
  const autopilotMode = Boolean(raw.autopilotMode);
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map(t => String(t ?? '').trim().slice(0, 24)).filter(Boolean).slice(0, 6)
    : [];

  if (!name) throw new Error('请输入模板名称');
  if (!prompt) throw new Error('请输入模板提示词内容');

  return { id, name, description, prompt, roleId, autopilotMode, tags };
}
