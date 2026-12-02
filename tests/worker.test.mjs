import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

test('Mastra ACP worker receives its own session and returns streamed public text', {timeout:150000}, async t => {
  const fixture = fileURLToPath(new URL('./fixtures/acp-agent.mjs',import.meta.url));
  const worker = fork(new URL('../runtime/worker.mjs',import.meta.url),{
    execArgv:[],cwd:tmpdir(),env:{PATH:process.env.PATH},stdio:['ignore','ignore','ignore','ipc'],
  });
  t.after(() => worker.kill());
  const messages=[];
  worker.on('message',message => messages.push(message));
  const done=once(worker,'exit');
  worker.send({profile:{id:'fixture',name:'Fixture',command:process.execPath,args:[fixture]},cwd:tmpdir(),context:{objective:'expected text'}});
  const [code]=await done;
  assert.equal(code,0);
  assert.ok(messages.some(m => m.type==='activity' && m.text==='expected text'));
  assert.ok(messages.some(m => m.type==='result' && m.session==='fixture-session' && m.text==='expected text'));
});
