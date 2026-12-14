import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { ZodError } from 'zod';
import { executePlan, ManagedAgentError, deleteConversation, probe, type Conversation, type ConversationOptions } from '../services/bedrock';

const env = {
  AWS_ACCESS_KEY_ID: 'OFFLINEKEY', AWS_SECRET_ACCESS_KEY: 'offline-secret',
  AWS_SESSION_TOKEN: 'offline-aws-session', BMA_AGENT_ID: 'agent_offline-1',
};
const host = 'bedrock.us-east-1.amazonaws.com';
const root = '/openai/v1/agents/sessions';
const path = root + '/test-session';
const create = 'POST ' + root;
const send = 'POST ' + path + '/events';
const read = ['GET ' + path, 'GET ' + path + '/items?limit=100&order=desc'];
const close = 'DELETE ' + path;
const options = {
  input: 'Check access.',
  names: ['list_records', 'get_record'], fields: ['id'],
};
const list = { tool: 'list_records', id: '' };
const get = { tool: 'get_record', id: 'record-2' };
const plan = { calls: [list], answer: '' };
const allowed = { status: 200, data: ['record-1'] };
const denied = { status: 403, data: { message: 'Not authorized for this resource.' } };

type Perform = Parameters<typeof executePlan>[0]['perform'];
type Failure = { at: string; status?: number };

// The only transport is this in-memory mock. Capture the complete sequence so a
// swallowed cleanup error or an unexpected extra POST cannot pass silently.
function harness(t: TestContext, replies: unknown[], failure?: Failure) {
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const requests: { route: string; body: string; headers: Headers; origin: string; redirect?: string }[] = [];
  let index = 0, repeat = 0, drop = false;
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const route = init.method + ' ' + url.pathname + url.search;
    requests.push({ route, body: String(init.body ?? ''), headers: new Headers(init.headers),
      origin: url.origin, redirect: init.redirect });
    if (failure?.at === route) {
      if (!failure.status) throw new TypeError('Lost acknowledgement');
      return Response.json({ error: { code: 'test_failure', message: 'internal details' } }, { status: failure.status });
    }
    if (route === create) return Response.json({ id: 'test-session' });
    if (route === read[0]) return Response.json({ status: 'idle' });
    if (route === read[1] && index < replies.length) {
      if (repeat && repeat===index) repeat=0;
      else index++;
      const reply = replies[index-1];
      const text = typeof reply === 'string' ? reply : JSON.stringify(reply);
      return Response.json({ data: [
        { id: 'reasoning-' + index, type: 'reasoning', status: 'completed' },
        { id: 'comment', type: 'message', role: 'assistant', phase: 'commentary', content: [{ text: 'Working' }] },
        { id: 'reply-' + index, type: 'message', role: 'assistant', status: 'completed', content: reply === undefined ? undefined : [{ text }] },
        ...(!drop && index>1 ? [{id:'reply-'+(index-1), type:'message', role:'assistant', status:'completed'}] : []),
      ] });
    }
    if (route === send || route === close) return new Response(null, { status: 204 });
    return Response.json({}, { status: 400 });
  });
  t.after(() => {
    for (const { body, headers, origin, redirect } of requests) {
      assert.equal(origin, 'https://' + host);
      assert.equal(redirect, 'error');
      assert.equal(headers.get('host'), host);
      assert.equal(headers.get('x-amz-security-token'), env.AWS_SESSION_TOKEN);
      assert.equal(headers.get('x-amz-content-sha256'), createHash('sha256').update(body).digest('hex'));
      const auth = headers.get('authorization') ?? '';
      assert.match(auth, /^AWS4-HMAC-SHA256 Credential=OFFLINEKEY\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/);
      assert.ok(auth.includes('x-amz-date;x-amz-security-token'));
      assert.ok(!body.includes(env.AWS_SECRET_ACCESS_KEY) && !body.includes(env.AWS_SESSION_TOKEN));
    }
  });
  const actions: Parameters<Perform>[0][] = [];
  const run = (perform: Perform = async action => action.tool === list.tool ? allowed : denied,
    session:ConversationOptions & {input?:string} = {}) =>
    executePlan({ ...options, ...session, perform: async action => { actions.push(action); return perform(action); } });
  const routes = () => requests.map(request => request.route);
  return { run, routes, requests, actions,
    repeatAfterRead:(n:number)=>{repeat=n;},dropPredecessor:()=>{drop=true;} };
}

test('reads assistant replies alongside contentless reasoning items, signs tool calls and reports denials', async t => {
  const h = harness(t, [{ calls: [list, get], answer: '' }, { calls: [], answer: 'Access denied.' }]);
  assert.equal(await h.run(), 'Access denied.');
  assert.deepEqual(h.routes(), [create, ...read, send, ...read, close]);
  const config = JSON.parse(h.requests[0].body);
  assert.deepEqual(config, {agent_id:env.BMA_AGENT_ID, environment:{type:'none'}, input:options.input});
  assert.deepEqual(h.actions, [{ tool: list.tool, args: {} }, { tool: get.tool, args: { id: get.id } }]);
  const { events } = JSON.parse(h.requests[3].body);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'agent.session.input.message');
  assert.deepEqual(JSON.parse(events[0].input[0].content[0].text), { observations: [
    { ...h.actions[0], result: allowed }, { ...h.actions[1], result: denied },
  ] });
});

test('missing or malformed saved agent IDs fail before contacting Bedrock',async t=>{
  const h=harness(t,[]);
  for (const value of [undefined,'','agent/other','id?name=role','agent.1',' a','a'.repeat(181)]) {
    if (value===undefined) delete process.env.BMA_AGENT_ID;
    else process.env.BMA_AGENT_ID=value;
    await assert.rejects(h.run(),{stage:'configuration',code:'invalid_agent_id'});
  }
  assert.deepEqual(h.routes(),[]);
});

test('the readiness probe opens and closes a session using the same saved agent', async t=>{
  const h=harness(t,[{calls:[],answer:'BMA_READY'}]);
  await probe();
  assert.deepEqual(h.routes(),[create,...read,close]);
  const { input, ...config }=JSON.parse(h.requests[0].body);
  assert.deepEqual(config,{agent_id:env.BMA_AGENT_ID,environment:{type:'none'}});
  assert.match(JSON.parse(input).message,/BMA_READY/);
});

for (const [name, invalid] of Object.entries({
  'unknown tool': { ...list, tool: 'unlisted' },
  'unexpected argument': { ...list, override: true },
  'missing argument': { tool: list.tool },
  'oversized argument': { ...get, id: 'x'.repeat(241) },
})) {
  test('rejects a plan with ' + name + ' before any dispatch and closes the session', async t => {
    const h = harness(t, [{ calls: [list, invalid], answer: '' }]);
    await assert.rejects(h.run(), ZodError);
    assert.deepEqual(h.actions, []);
    assert.deepEqual(h.routes(), [create, ...read, close]);
  });
}

test('a final assistant message without content fails closed, even after a valid tool call', async t => {
  const h = harness(t, [plan, undefined]);
  await assert.rejects(h.run(), { stage: 'turn', code: 'invalid_content' });
  assert.deepEqual(h.actions, [{ tool: list.tool, args: {} }]);
  assert.deepEqual(h.routes(), [create, ...read, send, ...read, close]);
});

test('malformed assistant JSON fails closed', async t => {
  const h = harness(t, ['not JSON']);
  await assert.rejects(h.run(), { stage: 'turn', code: 'invalid_json' });
  assert.deepEqual(h.actions, []);
  assert.deepEqual(h.routes(), [create, ...read, close]);
});

test('blocks duplicate actions across turns', async t => {
  const h = harness(t, [plan, plan]);
  await assert.rejects(h.run(), { stage: 'dispatch', code: 'call_limit' });
  assert.equal(h.actions.length, 1);
  assert.deepEqual(h.routes(), [create, ...read, send, ...read, close]);
});

test('a tool exception triggers cleanup without posting a fabricated observation', async t => {
  const h = harness(t, [plan]);
  await assert.rejects(h.run(async () => { throw new Error('Session expired'); }), /Session expired/);
  assert.deepEqual(h.routes(), [create, ...read, close]);
});

test('does not replay failed session creation or delete an unidentified session', async t => {
  const h = harness(t, [], { at: create, status: 503 });
  await assert.rejects(h.run(), error => error instanceof ManagedAgentError && error.stage === 'create' &&
    error.status === 503 && error.code === 'test_failure' && !error.message.includes('internal details'));
  assert.deepEqual(h.routes(), [create]);
});

for (const status of [503, undefined]) {
  test('does not replay tool calls or event POST after ' + (status ?? 'a lost acknowledgement'), async t => {
    const h = harness(t, [plan], { at: send, status });
    if (status) await assert.rejects(h.run(), { stage: 'send', status });
    else await assert.rejects(h.run(), /Lost acknowledgement/);
    assert.equal(h.actions.length, 1);
    assert.deepEqual(h.routes(), [create, ...read, send, close]);
  });
}


test('reuses one managed session and executes fresh reads for a follow-up without replaying the thread', async t => {
  const first = { calls: [], answer: 'An eligible record.' };
  const second = { calls: [], answer: 'A fresh answer.' };
  const h = harness(t, [plan, first, plan, second]);
  const created:string[] = [], checkpoints:Conversation[] = [];
  const callbacks = {
    onCreated: async (id:string) => { created.push(id); },
    onComplete: async (state:Conversation) => { checkpoints.push(state); },
  };
  assert.equal(await h.run(undefined, callbacks), first.answer);
  const state = {sessionId:'test-session', lastReply:'reply-2'};
  assert.deepEqual(checkpoints,[state]);
  h.repeatAfterRead(2); // Resume sees the previous final answer before the new message is posted.
  const input = JSON.stringify({ message:'Which one?', selectedOrder:'ORD-1042' });
  assert.equal(await h.run(undefined, { ...callbacks, conversation:checkpoints[0], input }), second.answer);
  assert.deepEqual(created, ['test-session']);
  assert.deepEqual(checkpoints,[state,{...state,lastReply:'reply-4'}]);
  assert.deepEqual(h.actions, [{tool:list.tool,args:{}},{tool:list.tool,args:{}}]);
  assert.deepEqual(h.routes(), [create,...read,send,...read, ...read,send,...read,send,...read]);
  const post = JSON.parse(h.requests.filter(r=>r.route===send)[1].body);
  assert.deepEqual(post.events, [{type:'agent.session.input.message',
    input:[{role:'user',content:[{type:'input_text',text:input}]}]}]);
});

test('a stale checkpoint cannot append input or dispatch a previously proposed action', async t => {
  const h=harness(t,[plan]);
  await assert.rejects(h.run(undefined,{ conversation:{sessionId:'test-session',lastReply:'stale'} }),
    {stage:'resume',code:'cursor_mismatch'});
  assert.deepEqual(h.routes(),[...read,close]);
  assert.deepEqual(h.actions,[]);
});

test('an unchanged item page after send cannot replay an old answer or action', async t => {
  const h=harness(t,[plan, {calls:[],answer:'A new answer.'}]);
  h.repeatAfterRead(1);
  const answer=await h.run(undefined,{ conversation:{sessionId:'test-session',lastReply:'reply-1'} });
  assert.equal(answer,'A new answer.');
  assert.deepEqual(h.actions,[]);
  assert.deepEqual(h.routes(),[...read,send,...read,...read,close]);
});

test('an unexpected predecessor after send fails before any tool runs', async t => {
  const h=harness(t,[{calls:[],answer:'Previous'},plan]);
  h.dropPredecessor();
  await assert.rejects(h.run(undefined,{ conversation:{sessionId:'test-session',lastReply:'reply-1'} }),
    {stage:'turn',code:'cursor_mismatch'});
  assert.deepEqual(h.routes(),[...read,send,...read,close]);
  assert.deepEqual(h.actions,[]);
});

test('ambiguous event acknowledgement closes the resumed session without retrying or recreating',async t=>{
  const h=harness(t,[{calls:[],answer:'Previous'}],{at:send});
  await assert.rejects(h.run(undefined,{conversation:{sessionId:'test-session',lastReply:'reply-1'}}),/Lost acknowledgement/);
  assert.deepEqual(h.routes(),[...read,send,close]);
});

test('failed creation bookkeeping deletes the new session before dispatch',async t=>{
  const h=harness(t,[plan]);
  await assert.rejects(h.run(undefined,{onCreated:async()=>{throw Error('Lost lease');}}),/Lost lease/);
  assert.deepEqual(h.routes(),[create,close]);
});

test('failed persistence deletes the conversation on finalization', async t => {
  const h=harness(t,[{calls:[],answer:'Answer'}]);
  await assert.rejects(h.run(undefined,{onComplete:async()=>{throw Error('Revoked');}}),/Revoked/);
  assert.deepEqual(h.routes(),[create,...read,close]);
});

test('conversation deletion validates the identifier and treats an already absent session as closed', async t => {
  const h=harness(t,[],{at:close,status:404});
  for (const value of ['','../other','session?param=x','/absolute','abc%2fdef']) {
    await assert.rejects(deleteConversation(value),{code:'invalid_session_id'});
  }
  await deleteConversation('test-session');
  assert.deepEqual(h.routes(),[close]);
});

test('cleanup reports persistent deletion failure without including the provider ID', async t => {
  const h=harness(t,[],{at:close,status:503});
  await assert.rejects(deleteConversation('test-session'), e=>e instanceof ManagedAgentError &&
    e.stage==='cleanup' && e.code==='delete_failed' && !e.message.includes('test-session'));
  assert.deepEqual(h.routes(),[close,close,close]);
});
