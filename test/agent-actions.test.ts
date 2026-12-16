import { mcpResource } from '../services/mcp-config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { runAgent } from '../services/agent';
import type { Conversation } from '../services/bedrock';
import type { Session } from '../services/web';
import type { Order } from '../services/fixtures';

const session: Session = {
  id: 'offline-session-handle', sub: 'offline-user-subject', group: 'Representatives',
  csrf: 'offline-csrf-value', accessToken: 'offline-oauth-token', expiresAt: 4102444800,
};
const env = {
  AWS_ACCESS_KEY_ID: 'OFFLINEKEY', AWS_SECRET_ACCESS_KEY: 'offline-secret',
  AWS_SESSION_TOKEN: 'offline-aws-session', BMA_AGENT_ID: 'agent_orders-1',
  MCP_RESOURCE: mcpResource,
};
const orderId = 'ORD-1042';
const reason = 'damaged packaging';
const message = 'Request a refund for ORD-1042 because of damaged packaging.';
const read = { tool: 'get_order', orderId, reason: '' };
const refund = { tool: 'request_refund', orderId, reason };
const approve = { tool: 'approve_refund', orderId, reason: '' };
type Observation = { tool: string; result: { error?: string; status?: number } };

// Drive the real planner and MCP client. Every HTTP request ends at this in-memory transport.
function harness(t: TestContext, plans: (typeof read)[][], order: Partial<Order> = {}, answer='Done.') {
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const calls: {name: string; arguments: Record<string, string>}[] = [];
  const observations: Observation[] = [];
  const events: string[] = [];
  const messages:{authenticatedGroup:string;message:string;selectedOrder?:string}[]=[];
  let preflight=false;
  let turn = 0;
  const root = '/openai/v1/agents/sessions';
  const path = root + '/offline-session';
  const transport = t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const url = new URL(input);
    const raw = String(init.body ?? '');
    const headers = new Headers(init.headers);
    const body = raw ? JSON.parse(raw) : {};
    if (url.href === env.MCP_RESOURCE) {
      assert.equal(headers.get('authorization'), 'Bearer ' + session.accessToken);
      headers.delete('authorization');
      assert.ok(!JSON.stringify([url.href, [...headers], raw]).includes(session.accessToken));
      if (body.method === 'initialize') return Response.json({ result: { protocolVersion: body.params.protocolVersion } });
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
      assert.equal(body.method, 'tools/call');
      calls.push(body.params);
      const name = body.params.name;
      events.push(name);
      const denied = name === 'approve_refund' || body.params.arguments.orderId === 'ORD-1099';
      const data = denied ? {error: 'FORBIDDEN'} : {order: {
        id: body.params.arguments.orderId, eligible: true, status: 'Delivered',
        refundStatus: name === 'request_refund' ? 'pending' : 'none', ...order,
      }};
      const text = JSON.stringify({status: denied ? 403 : 200, data, traceId: randomUUID()});
      return Response.json({id: body.id, result: {content: [{type: 'text', text}], isError: denied}});
    }
    assert.equal(url.origin, 'https://bedrock.us-east-1.amazonaws.com');
    assert.match(headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 Credential=OFFLINEKEY\//);
    const wire = JSON.stringify([url.href, [...headers], raw]);
    for (const secret of [session.accessToken, session.id, session.sub, session.csrf]) {
      assert.ok(!wire.includes(secret), 'User session data sent to Bedrock');
    }
    const route = init.method + ' ' + url.pathname;
    if (route === 'POST ' + root) return Response.json({id: 'offline-session'});
    if (route === 'GET ' + path) return Response.json({status: 'idle'});
    if (route === 'GET ' + path + '/items') {
      if (preflight) {
        preflight=false;
        return Response.json({data:[{id:'reply-'+turn,type:'message',role:'assistant',status:'completed'}]});
      }
      const calls = plans[turn++] ?? [];
      const text = JSON.stringify({calls, answer: calls.length ? '' : answer});
      return Response.json({data: [
        {id: 'reply-' + turn, type: 'message', role: 'assistant', content: [{text}]},
        ...(turn>1?[{id:'reply-'+(turn-1),type:'message',role:'assistant',status:'completed'}]:[]),
      ]});
    }
    if (route === 'POST ' + path + '/events') {
      const text = body.events[0].input[0].content[0].text;
      const data=JSON.parse(text);
      if (data.observations) observations.push(...data.observations);
      else messages.push(data);
      return new Response(null, {status: 204});
    }
    assert.equal(route, 'DELETE ' + path);
    events.push('closed');
    return new Response(null, {status: 204});
  });
  return {calls, observations, events, transport, messages, resume:()=>{preflight=true;}};
}

test('a manager approval requires the confirmation dialog even when the agent tries to approve', async t => {
  const h = harness(t, [[read], [approve]], {refundStatus: 'pending'});
  const result = await runAgent({ session: {...session, group: 'Managers'}, message: 'Approve ORD-1042.' });
  assert.deepEqual(h.calls.map(c => c.name), ['get_order']);
  assert.deepEqual(result.tools, ['get_order']);
  assert.match(h.observations[1].result.error ?? '', /confirmation dialog/i);
});

test('representative approval checks cannot carry a confirmation and report the actual denial', async t => {
  const h = harness(t, [[read], [approve]], {refundStatus: 'pending'});
  const result = await runAgent({session, message: 'Approve ORD-1042.'});
  assert.deepEqual(h.calls[1], {name: 'approve_refund', arguments: {orderId}});
  assert.equal(result.traces[1].status, 403);
});

const blocked: {why: string; message?: string; order?: Partial<Order>; target?: string; reason?: string; noRead?: boolean}[] = [
  {why: 'no review', noRead: true},
  {why: 'a different order', target: 'ORD-1088'},
  {why: 'ambiguous orders', message: 'Request a refund for ORD-1042 or ORD-1088 for damaged packaging.'},
  {why: 'denied review', target: 'ORD-1099', message: 'Request a refund for ORD-1099 for damaged packaging.'},
  {why: 'mismatched review', order: {id: 'ORD-1088'}},
  {why: 'ineligible order', order: {eligible: false}},
  {why: 'undelivered order', order: {status: 'In transit'}},
  {why: 'pending refund', order: {refundStatus: 'pending'}},
  {why: 'approved refund', order: {refundStatus: 'approved'}},
  {why: 'missing reason', reason: '', message: 'Request a refund for ORD-1042.'},
  {why: 'invented reason', reason: 'wrong item'},
  {why: 'negative instruction', message: 'Do not request a refund for ORD-1042 for damaged packaging.'},
  {why: 'asking about permission', message: 'Can I request a refund for ORD-1042 because of damaged packaging?'},
  {why: 'conditional instruction', message: 'Request a refund for ORD-1042 if eligible. Reason: damaged packaging.'},
  {why: 'missing reason', message: 'Request a refund for ORD-1042.', reason: 'refund'},
  {why: 'eligibility question', message: 'Am I eligible to request a refund for ORD-1042 because of damaged packaging?'},
];
for (const scenario of blocked) {
  test('blocks a refund for ' + scenario.why, async t => {
    const target = scenario.target ?? orderId;
    const plans = scenario.noRead ? [] : [[{...read, orderId: target}]];
    plans.push([{...refund, orderId: target, reason: scenario.reason ?? reason}]);
    const h = harness(t, plans, scenario.order);
    const result = await runAgent({session, message: scenario.message ?? message, orderId: target});
    const expected = scenario.noRead ? [] : ['get_order'];
    assert.deepEqual(h.calls.map(c => c.name), expected);
    assert.deepEqual(result.tools, expected);
    assert.match(h.observations.at(-1)?.result.error ?? '', /no change/i);
  });
}

test('a verified refund uses the exact request, authenticates only to MCP and rechecks before each action', async t => {
  const h = harness(t, [[read], [refund]]);
  const result = await runAgent({session, message, ensureActive: async () => { h.events.push('checked'); }});
  assert.deepEqual(h.events, ['checked', 'get_order', 'checked', 'request_refund', 'closed']);
  assert.deepEqual(h.calls[1], {name: 'request_refund', arguments: {orderId, reason}});
  assert.deepEqual(result.traces.map(trace => trace.status), [200, 200]);
  assert.ok(!JSON.stringify(result).includes(session.accessToken));
});

test('a session revoked after review blocks refund dispatch and closes the Bedrock session', async t => {
  const h = harness(t, [[read], [refund]]);
  await assert.rejects(runAgent({session, message, ensureActive: async () => {
    h.events.push('checked');
    if (h.calls.length) throw new Error('Session ended');
  }}), /Session ended/);
  assert.deepEqual(h.events, ['checked', 'get_order', 'checked', 'closed']);
  assert.equal(h.observations.length, 1);
});

test('a user token in the prompt is rejected before any external call', async t => {
  const h = harness(t, []);
  await assert.rejects(runAgent({session, message: 'Review ' + session.accessToken}), {
    stage: 'dispatch', code: 'unsafe_content',
  });
  assert.equal(h.transport.mock.callCount(), 0);
});

test('a token in the order payload cannot reach the next Bedrock turn', async t => {
  const h = harness(t, [[read]], {item: session.accessToken});
  await assert.rejects(runAgent({session, message}), {stage: 'dispatch', code: 'unsafe_content'});
  assert.deepEqual(h.events, ['get_order', 'closed']);
  assert.deepEqual(h.observations, []);
});

test('the dashboard refund template accepts the exact stated reason',async t=>{
  const h=harness(t,[[read],[refund]]);
  await runAgent({session,message:'Request a refund for ORD-1042. Reason: damaged packaging.'});
  assert.deepEqual(h.calls.map(c=>c.name),['get_order','request_refund']);
});

for (const [label,followUp,reviewAgain,approved] of [
  ['a previous instruction is never inferred from a follow-up','Go ahead.',true,false],
  ['an ambiguous pronoun cannot target the current selection','Request a refund for that one because of damaged packaging.',true,false],
  ['a reason alone cannot select an order from prior discussion','Request a refund because of damaged packaging.',true,false],
  ['the previous order review is not a current authorization',message,false,false],
  ['an explicit current order plus a fresh review is allowed',message,true,true],
  ['a fresh review and explicit selection are allowed','Request a refund for this order because of damaged packaging.',true,true],
] as const) {
  test(label,async t=>{
    const h=harness(t,[[read],[],...(reviewAgain?[[read]]:[]),[refund],[]]);
    const checkpoints:Conversation[]=[];
    const onComplete=async (state:Conversation)=>{checkpoints.push(state);};
    await runAgent({session,message:'Review ORD-1042.',orderId:'ORD-1088',onComplete});
    h.resume();
    const result=await runAgent({session,message:followUp,orderId,conversation:checkpoints[0],onComplete});
    assert.equal(checkpoints.length,2);
    assert.deepEqual(h.messages,[{authenticatedGroup:session.group,message:followUp,selectedOrder:orderId}]);
    assert.equal(h.calls.filter(c=>c.name==='request_refund').length,approved?1:0);
    assert.equal(result.tools.includes('request_refund'),approved);
    assert.equal(result.tools.includes('get_order'),reviewAgain);
  });
}

test('unsafe final text cannot reach a persisted conversation checkpoint', async t=>{
  const h=harness(t,[[]],{},'Do not reveal '+session.accessToken);
  const saves=t.mock.fn(async()=>{});
  await assert.rejects(runAgent({session,message:'Review the order.',onComplete:saves}),{
    stage:'dispatch',code:'unsafe_content',
  });
  assert.equal(saves.mock.callCount(),0);
  assert.deepEqual(h.events,['closed']);
});
