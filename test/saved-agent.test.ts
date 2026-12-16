import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {CloudFormationCustomResourceEvent as Event} from 'aws-lambda';
import {agentId,ApiError,reconcile,type Request} from '../services/saved-agent';
import {savedAgentDefinition} from '../infra/agent-definition';

const stack='arn:aws:cloudformation:us-east-1:123456789012:stack/test/unique';
process.env.BMA_STACK_ID=stack;
const event=(RequestType:Event['RequestType'],revision='v1')=>({
  RequestType,StackId:stack,LogicalResourceId:'SavedBedrockAgent',ResourceType:'Custom::OpenAIAgent',
  PhysicalResourceId:'agent_test',ResourceProperties:{
    Name:'demo',Model:'model',RoleArn:'role',Project:'test',Owner:'demo',Username:'demo',
    Definition:JSON.stringify({...savedAgentDefinition(),instructions:revision}),
  }
} as unknown as Event);

test('the same stack owns one stable saved agent through retries, changes and rollback',async()=>{
  let current:any;
  const writes:string[]=[];
  const call:Request=async(method,id,body,after)=>{
    if(method==='GET' && !id) {
      if(!after) return {data:[{id:'agent_other',name:'demo',metadata:{deployment:'other'}}],has_more:true};
      assert.equal(after,'agent_other');
      return {data:current?[current]:[],has_more:false};
    }
    if(method==='GET') {
      if(!current) throw new ApiError(404,'not_found');
      return current;
    }
    writes.push(method+' '+(id??'create'));
    if(method==='POST') return current={id:'agent_test',...body};
    current=undefined;
    return {deleted:true};
  };
  assert.equal(await reconcile(event('Create'),call),'agent_test');
  assert.equal(current.metadata.owner,'demo');
  assert.equal(current.role_arn,'role');
  assert.deepEqual(current.text,savedAgentDefinition().text);
  assert.equal(await reconcile(event('Create'),call),'agent_test');
  assert.equal(await reconcile(event('Update','v2'),call),'agent_test');
  assert.equal(current.instructions,'v2');
  await reconcile(event('Update','v1'),call);
  assert.equal(current.instructions,'v1');
  await reconcile(event('Delete'),call);
  await reconcile(event('Delete'),call);
  assert.deepEqual(writes,['POST create','POST agent_test','POST agent_test','DELETE agent_test']);
});

test('provisioner refuses unrelated resources and unsafe IDs',async()=>{
  for(const bad of ['','../sessions','a/b','sessions','?limit=1']) assert.throws(()=>agentId(bad));
  for (const type of ['Update','Delete'] as const) {
    await assert.rejects(reconcile(event(type),async(method)=>{
      assert.equal(method,'GET');
      return {id:'agent_test',metadata:{deployment:'unrelated'}} as any;
    }),/ownership/);
  }
  await assert.rejects(reconcile({...event('Create'),StackId:'foreign'} as Event),/Wrong agent stack/);
});
