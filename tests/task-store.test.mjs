import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TaskStore } from '../runtime/task-store.mjs';

test('a dependency must finish before its dependent can be claimed, even after duplicate dispatch', () => {
  const store = new TaskStore(':memory:');
  const [first,next] = store.record('goal',[
    {id:'plan', state:'READY', dependsOn:[]},
    {id:'execute', state:'BLOCKED', dependsOn:['plan']},
  ]);
  assert.throws(() => store.start(next.taskId));
  const attempt = store.start(first.taskId);
  assert.throws(() => store.start(first.taskId));
  store.complete(first.taskId,attempt,'SUCCEEDED','contract');
  assert.equal(store.get(next.taskId).state,'READY');
  assert.equal(store.context(store.get(next.taskId)).dependencies[0].result,'contract');
  store.complete(first.taskId,attempt,'FAILED','duplicate exit');
  assert.equal(store.get(first.taskId).result,'contract');
  store.db.close();
});

test('restarting marks uncertain attempts interrupted without replay', () => {
  const dir = mkdtempSync(join(tmpdir(),'super-agent-test-'));
  try {
    const file = join(dir,'task.db');
    const first = new TaskStore(file);
    const [task] = first.record('test',[{id:'a',state:'READY',dependsOn:[]}]);
    first.start(task.taskId);
    first.db.close();
    const reopened = new TaskStore(file);
    assert.equal(reopened.get(task.taskId).state,'INTERRUPTED');
    assert.throws(() => reopened.start(task.taskId));
    assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM sa_attempts').get().n,1);
    reopened.db.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
