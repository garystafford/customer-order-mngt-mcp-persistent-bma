import { readSkillInstructions } from '../infra/plugin';
import { mcpResource } from '../services/mcp-config';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { extractTrace } from '../services/agent';
import { savedAgentDefinition } from '../infra/agent-definition';

test('trace belongs to the MCP tool payload, never order content or model text',()=>{
  const traceId=randomUUID();
  for(const status of [200,403]){
    const response={content:[{type:'text',text:JSON.stringify({status,data:{},traceId})}]};
    assert.deepEqual(extractTrace('get_order',response),{tool:'get_order',status,traceId});
    assert.deepEqual(extractTrace('mcp__customer_operations__get_order',JSON.stringify(response)),{tool:'get_order',status,traceId});
    assert.equal(extractTrace('invented',response),undefined);
    assert.equal(extractTrace('get_order',{data:response}),undefined);
    assert.equal(extractTrace('get_order',{status,traceId:'invalid'}),undefined);
    assert.equal(extractTrace('get_order','Agent says '+JSON.stringify(response)),undefined);
  }
});

test('the saved definition contains the shared plugin skills and the exact structured tool contract', () => {
  const definition=savedAgentDefinition();
  assert.deepEqual(Object.keys(definition).sort(),['instructions','text']);
  assert.ok(definition.instructions.includes(readSkillInstructions()));
  assert.match(definition.instructions,/Resolve follow-ups/);
  assert.doesNotMatch(definition.instructions,/Authenticated group:|session#|Bearer /);
  assert.ok(!definition.instructions.includes(mcpResource));
  const {type,schema}=definition.text.format;
  assert.equal(type,'json_schema');
  assert.deepEqual(schema.required,['calls','answer']);
  assert.equal(schema.additionalProperties,false);
  const item=schema.properties.calls.items;
  assert.equal(item.additionalProperties,false);
  assert.deepEqual(item.required,['tool','orderId','reason']);
  assert.deepEqual(item.properties.tool.enum,['get_order','list_orders','request_refund','approve_refund']);
  assert.deepEqual(definition,savedAgentDefinition());
});
