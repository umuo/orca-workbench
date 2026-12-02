import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePlan, planningTools } from '../runtime/planner.mjs';

const team = [{id:'codex',name:'Codex'}];
const sample = {id:'backend',agentId:'codex',objective:'提出接口设计',acceptance:'给出请求和响应示例',dependsOn:[]};
test('Super Agent tools expose only permitted members and preserve validated ownership', async () => {
  let plan;
  const tools = planningTools(team,tasks => { plan = tasks; });
  assert.deepEqual(await tools.list_agents.execute({}),team);
  await tools.create_plan.execute({tasks:[sample]});
  assert.equal(plan[0].state,'READY');
  assert.equal(plan[0].agentId,'codex');
});
test('missing, duplicate and cyclic dependencies and unauthorized members are rejected', () => {
  for (const tasks of [[{...sample,agentId:'claude'}],[sample,sample],[{...sample,dependsOn:['unknown']}],
    [{...sample,dependsOn:['next']},{...sample,id:'next',dependsOn:['backend']}]]) {
    assert.throws(() => validatePlan({tasks},team));
  }
});
