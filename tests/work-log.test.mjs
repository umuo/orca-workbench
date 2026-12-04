import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const workLogPath = fileURLToPath(new URL('../ui/work-log.js', import.meta.url));

function loadWorkLogApi() {
  const sandbox = { globalThis: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readFileSync(workLogPath, 'utf8'), sandbox, { filename: 'ui/work-log.js' });
  return sandbox.OrcaWorkLog;
}

test('OrcaWorkLog aggregates live and settled command/file/approval events cleanly', () => {
  const api = loadWorkLogApi();
  assert.ok(api);

  assert.equal(api.formatDurationLabel(450), '<1s');
  assert.equal(api.formatDurationLabel(4200), '4s');
  assert.equal(api.formatDurationLabel(65000), '1m 05s');

  const events = [
    { kind: 'tool', phase: 'started', toolCallId: 't1', toolName: 'ls -la', toolKind: 'read', ts: 1000 },
    { kind: 'tool', phase: 'finished', toolCallId: 't1', toolName: 'ls -la', toolKind: 'read', ts: 1600 },
    { kind: 'tool', phase: 'started', toolCallId: 't2', toolName: '编辑 bubble_sort.py', toolKind: 'edit', locations: ['bubble_sort.py'], ts: 2000 },
    { kind: 'permission', phase: 'auto_approved', toolName: '编辑 bubble_sort.py', actionKind: 'edit', summary: '工作区内置信编辑', ts: 2100 },
    { kind: 'tool', phase: 'finished', toolCallId: 't2', toolName: '编辑 bubble_sort.py', toolKind: 'edit', locations: ['bubble_sort.py'], ts: 2900 },
    { kind: 'tool', phase: 'started', toolCallId: 't3', toolName: 'python3 bubble_sort.py', toolKind: 'execute', ts: 3000 },
    { kind: 'tool', phase: 'finished', toolCallId: 't3', toolName: 'python3 bubble_sort.py', toolKind: 'execute', ts: 5000 },
  ];

  const entries = api.buildWorkLogEntries(events);
  assert.equal(entries.length, 4);
  assert.equal(entries[0].kind, 'read');
  assert.equal(entries[1].kind, 'edit');
  assert.equal(entries[2].kind, 'approval');
  assert.equal(entries[2].status, 'auto_approved');
  assert.equal(entries[3].kind, 'command');
  assert.equal(entries[3].durationMs, 2000);

  const settled = api.summarizeWorkLog(entries, { isRunning: false });
  assert.match(settled.headline, /运行了 1 条命令/);
  assert.match(settled.headline, /修改了 1 个文件/);
  assert.match(settled.headline, /耗时 4s/);
  assert.equal(settled.counts.commands, 1);
  assert.equal(settled.counts.editedFiles, 1);
  assert.equal(settled.counts.autoApproved, 1);

  const runningEntries = api.buildWorkLogEntries([
    { kind: 'tool', phase: 'started', toolCallId: 'run1', toolName: 'pytest -q', toolKind: 'execute', ts: Date.now() - 2500 },
  ]);
  const live = api.summarizeWorkLog(runningEntries, { isRunning: true });
  assert.match(live.headline, /正在运行 pytest -q/);
});
