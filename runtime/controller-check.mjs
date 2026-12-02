import {planWithSession} from './planner.mjs';
import assert from 'node:assert/strict';

const record = { id:'plan', agentId:'codex', objective:'给出接口契约', acceptance:'包含请求和响应', dependsOn:[] };
const calls = [['list_agents',{}],['create_plan',{tasks:[record]}]];
const model = {
  specificationVersion:'v2', provider:'fixture', modelId:'contract-model',supportedUrls:{},
  async doStream() {
    const call = calls.shift();
    const parts = call ? [{type:'tool-call',toolCallId:crypto.randomUUID(),toolName:call[0],input:JSON.stringify(call[1])}] : [
      {type:'text-start',id:'done'},{type:'text-delta',id:'done',delta:'完成'},{type:'text-end',id:'done'}];
    return {stream:new ReadableStream({start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.enqueue({type:'finish',finishReason:call ? 'tool-calls':'stop',usage:{inputTokens:1,outputTokens:1,totalTokens:2}});
      controller.close();
    }})};
  },
};
const plan = await planWithSession('Plan',[{id:'codex',name:'Codex'}],model);
assert.equal(plan?.[0].agentId,'codex');
console.log('G1 AgentController Session → list_agents → create_plan verified with fixture model');
