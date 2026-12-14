import assert from 'node:assert/strict';
import test from 'node:test';

test('correlate manual REST calls and agent or plugin MCP calls without leaking raw events', async () => {
  const modulePath = '../scripts/trace.mjs';
  const {evidence, tracePath} = await import(modulePath);
  const traceId = '62f79be5-81da-4340-9aba-eefe32b9e01d';
  const hit = {traceId, tool:'get_order', status:403};
  const parse = (service:string, event:object) =>
    evidence('2026 INFO ' + JSON.stringify({service, ...event, message:'private'}), service, traceId);
  const api = parse('orders', {traceId, action:'get', statusCode:403});
  const web = parse('web', {...hit, transport:'rest'});
  const agent = parse('agent', {traces:[{...hit, traceId:'other'}, hit]});
  const mcp = parse('mcp', hit);
  assert.ok(api && web && mcp && agent);
  assert.equal(tracePath([web,api]), 'direct');
  assert.equal(tracePath([agent,mcp,api]), 'agent');
  assert.equal(tracePath([mcp,api]), 'mcp');
  assert.equal(tracePath([agent,api]), undefined);
  assert.equal(tracePath([web,mcp,api]), undefined);
  assert.equal(tracePath([web]), undefined);
  assert.equal(tracePath([web,{...api, status:200}]), undefined);
  assert.equal(tracePath([mcp,{...api, tool:'different'}]), undefined);
  assert.equal(parse('web', hit), undefined);
  assert.equal(parse('mcp', {...hit, traceId:'other'}), undefined);
  assert.doesNotMatch(JSON.stringify([web,agent,mcp,api]), /private/);
});
