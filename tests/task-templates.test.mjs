import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUILTIN_TASK_TEMPLATES,
  extractTemplateVariables,
  renderTemplatePrompt,
  parseBatchTasksInput,
  sanitizeTaskTemplate,
} from '../runtime/task-templates.mjs';
import { TaskStore } from '../runtime/task-store.mjs';

test('Task template variable extraction, prompt rendering, sanitization, and batch input parsing', () => {
  assert.ok(BUILTIN_TASK_TEMPLATES.length >= 4);

  const vars = extractTemplateVariables('实现 {{feature}} 并限制在 {{ scope }}，再次引用 {{feature}} 与 {{模块_1}}');
  assert.deepEqual(vars, ['feature', 'scope', '模块_1']);

  const rendered = renderTemplatePrompt('实现 {{feature}} ({{scope}}) / {{missing}}', {
    feature: ' CSV 导出 ',
    scope: '仅限前端',
  });
  assert.equal(rendered, '实现 CSV 导出 (仅限前端) / {{missing}}');

  assert.throws(() => sanitizeTaskTemplate({ name: '', prompt: 'x' }), /模板名称/);
  assert.throws(() => sanitizeTaskTemplate({ name: 'test', prompt: '   ' }), /模板提示词/);
  const clean = sanitizeTaskTemplate({
    name: '  API 模板  ',
    description: 'desc',
    prompt: '开发 {{api}}',
    roleId: 'backend',
    autopilotMode: 1,
    tags: ['api', '  ', 'backend'],
  });
  assert.equal(clean.name, 'API 模板');
  assert.equal(clean.autopilotMode, true);
  assert.deepEqual(clean.tags, ['api', 'backend']);

  // Line-based batch parsing strips bullets, skips comments, and caps at 20 items
  const lineParsed = parseBatchTasksInput(`
    # 注释行应跳过
    1. 完成模块 A 单测
    - 修复列表滚动闪烁
    * 增加深色模式对比度检查
    2) 清理无用样式
  `);
  assert.deepEqual(lineParsed, [
    { goal: '完成模块 A 单测' },
    { goal: '修复列表滚动闪烁' },
    { goal: '增加深色模式对比度检查' },
    { goal: '清理无用样式' },
  ]);

  // --- separator parses multiline task blocks cleanly
  const blockParsed = parseBatchTasksInput(`
任务一：
第一段详细约束
---
任务二：
第二段详细约束
  `);
  assert.equal(blockParsed.length, 2);
  assert.ok(blockParsed[0].goal.includes('任务一'));
  assert.ok(blockParsed[1].goal.includes('任务二'));

  // Caps cleanly at maxItems (20)
  const manyLines = Array.from({ length: 28 }, (_, i) => `- Task ${i + 1}`).join('\n');
  assert.equal(parseBatchTasksInput(manyLines).length, 20);
});

test('TaskStore persists custom templates, updates in place, and protects built-in templates from overwrite or delete', () => {
  const store = new TaskStore(':memory:');
  try {
    const initial = store.listTaskTemplates();
    assert.equal(initial.length, BUILTIN_TASK_TEMPLATES.length);
    assert.ok(initial.every(t => t.builtin === true));

    const saved = store.saveTaskTemplate({
      name: '并发性能调优',
      description: '分析热点并优化锁粒度',
      prompt: '优化 {{module}} 并发瓶颈',
      roleId: 'backend',
      autopilotMode: true,
      tags: ['性能', '并发'],
    });
    assert.ok(saved.id.startsWith('tpl-'));
    assert.equal(saved.builtin, false);
    assert.equal(saved.autopilotMode, true);

    // Update existing template preserves id
    const updated = store.saveTaskTemplate({
      id: saved.id,
      name: '并发性能调优 v2',
      description: '补充基准测试',
      prompt: '优化 {{module}} 并运行 {{bench}}',
      autopilotMode: false,
    });
    assert.equal(updated.id, saved.id);
    assert.equal(updated.autopilotMode, false);

    const listAfterSave = store.listTaskTemplates();
    assert.equal(listAfterSave.length, BUILTIN_TASK_TEMPLATES.length + 1);
    assert.equal(listAfterSave[0].id, saved.id);
    assert.equal(listAfterSave[0].name, '并发性能调优 v2');

    // Protect built-in templates
    assert.throws(
      () => store.saveTaskTemplate({ id: BUILTIN_TASK_TEMPLATES[0].id, name: 'hack', prompt: 'hack' }),
      /内置模板/,
    );
    assert.throws(
      () => store.deleteTaskTemplate(BUILTIN_TASK_TEMPLATES[0].id),
      /内置模板/,
    );

    const del = store.deleteTaskTemplate(saved.id);
    assert.equal(del.deleted, true);
    assert.equal(store.listTaskTemplates().length, BUILTIN_TASK_TEMPLATES.length);
  } finally {
    store.db.close();
  }
});
