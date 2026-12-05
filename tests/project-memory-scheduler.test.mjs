import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TaskStore } from '../runtime/task-store.mjs';
import { discoverProjectInstructionFiles } from '../runtime/project-memory.mjs';
import { createTaskScheduler, validateCronExpression } from '../runtime/scheduler.mjs';

test('Project memory CRUD, repo AGENTS.md discovery, secret redaction, and buildContextPackage injection', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-mem-test-'));
  const dbPath = path.join(dir, 'store.db');
  const store = new TaskStore(dbPath);
  try {
    writeFileSync(
      path.join(dir, 'AGENTS.md'),
      '# Repo Rules\nAlways run tests.\nLEAK_TOKEN=sk-proj-secret1234567890abcdef123456\n',
      'utf8',
    );
    const files = discoverProjectInstructionFiles(dir);
    assert.equal(files.length, 1);
    assert.equal(files[0].relPath, 'AGENTS.md');
    assert.ok(!files[0].excerpt.includes('sk-proj-secret'));

    const saved = store.saveProjectMemory({
      projectRoot: dir,
      category: 'conventions',
      title: '禁止手写框架',
      content: '优先使用现成库，密钥示例 sk-abc123456789012345678901234 需自动脱敏',
      pinned: true,
    });
    assert.ok(saved.id.startsWith('mem-'));

    const disabledEntry = store.saveProjectMemory({
      projectRoot: dir,
      category: 'pitfalls',
      title: '停用测试规则',
      content: 'SHOULD_NOT_APPEAR_WHEN_DISABLED',
      enabled: true,
    });
    store.toggleProjectMemory(disabledEntry.id, false);

    const prompt = store.getEffectiveProjectMemoryPrompt(dir);
    assert.ok(prompt.includes('禁止手写框架'));
    assert.ok(prompt.includes('AGENTS.md'));
    assert.ok(!prompt.includes('SHOULD_NOT_APPEAR_WHEN_DISABLED'));
    assert.ok(!prompt.includes('sk-abc123456789012345678901234'));
    assert.ok(!prompt.includes('sk-proj-secret'));

    const tasks = store.record(
      '实现功能',
      [{
        id: 't1',
        agentId: 'codex',
        objective: '编写测试',
        acceptance: '测试通过',
        dependsOn: [],
        mode: 'workspace-write',
      }],
      'req-mem-1',
      { projectRoot: dir },
    );
    const ctx = store.buildContextPackage(tasks[0]);
    const mergedInstructions = ctx.instructions.join('\n');
    assert.ok(mergedInstructions.includes('禁止手写框架'));
    assert.ok(mergedInstructions.includes('AGENTS.md'));

    store.deleteProjectMemory(saved.id);
    assert.equal(store.listProjectMemory(dir).length, 1);
  } finally {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateCronExpression and createTaskScheduler lifecycle (save, runNow, toggle, dispose)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-sched-test-'));
  const dbPath = path.join(dir, 'store.db');
  const store = new TaskStore(dbPath);
  const triggered = [];
  let scheduler = null;
  try {
    const valid = validateCronExpression('0 9 * * *');
    assert.equal(valid.valid, true);
    assert.equal(valid.nextRuns.length, 3);

    const invalid = validateCronExpression('invalid-cron-expr');
    assert.equal(invalid.valid, false);
    assert.ok(invalid.error);

    const saved = store.saveScheduledTask({
      name: '每日回归测试',
      projectRoot: dir,
      cronExpr: '0 9 * * *',
      prompt: '运行单元测试并摘要',
      autopilotMode: true,
      enabled: true,
      nextRunAt: valid.nextRuns[0],
    });
    assert.ok(saved.id.startsWith('sched-'));

    scheduler = createTaskScheduler({
      store,
      disabled: true,
      onTriggerTask: async task => {
        triggered.push(task.id);
        return { runId: 'run-sched-test-1' };
      },
    });
    assert.equal(scheduler.getActiveCount(), 0); // disabled=true keeps timers off cleanly

    const runRes = await scheduler.runNow(saved.id);
    assert.equal(runRes.ok, true);
    assert.deepEqual(triggered, [saved.id]);

    const after = store.getScheduledTask(saved.id);
    assert.equal(after.lastRunStatus, 'succeeded');
    assert.ok(after.lastRunAt);

    store.deleteScheduledTask(saved.id);
    scheduler.syncAll();
    assert.equal(store.listScheduledTasks().length, 0);
  } finally {
    scheduler?.dispose();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
