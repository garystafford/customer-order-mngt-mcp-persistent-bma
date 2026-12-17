// Live checks use the same public CloudFront endpoints and Cognito form as the UI.
// Only --exercise-writes can change a fixture, and only the disposable ORD-1088.
// --agent runs one live, read-only Bedrock Managed Agents turn per persona.
// --conversation runs three read-only turns including a reset and a fresh chat.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { config, credentials, identities } from './identity';
import { submitCognitoForm } from './test-login';
import type { OrderResult } from '../services/order-actions';

type Client = { chatId: string; cookie: string; csrf: string; group: string };
type Outputs = { BedrockAgentId: string; BedrockModelId: string; SiteUrl: string; McpUrl: string; OrdersUrl: string };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const disposable = 'ORD-1088';
const reason = 'Synthetic verification: damaged packaging';
let step = 'deployment outputs';
let site: string;

function check(ok: unknown, label: string): asserts ok {
  if (!ok) throw new Error(label);
}

function outputs(): Outputs {
  const stacks = JSON.parse(readFileSync('cdk-outputs-all.json', 'utf8'));
  const result = stacks['openai-agents-api-plugin-auth-demo-operations'] ?? stacks.PluginAuthOperations;
  check(result && /^https:\/\/[a-z0-9]+\.cloudfront\.net\/?$/.test(result.SiteUrl) &&
    /^https:\/\/[a-z0-9]+\.execute-api\.us-east-1\.amazonaws\.com\/?$/.test(result.OrdersUrl) &&
    result.McpUrl === config.McpResource, 'Check stack outputs');
  return result;
}

async function send(label: string, url: string | URL, expected: number, options: RequestInit = {}) {
  step = label;
  const reply = await fetch(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(35000) });
  if (reply.status !== expected) {
    console.error('Expected HTTP', expected, 'received', reply.status);
    throw new Error('HTTP status');
  }
  return reply;
}

function secureCookie(reply: Response, name: string) {
  const header = reply.headers.getSetCookie().find(c => c.startsWith(name + '='));
  check(header && /;\s*secure\b/i.test(header) && /;\s*httponly\b/i.test(header) &&
      /;\s*samesite=lax\b/i.test(header) && /;\s*path=\/(?:;|$)/i.test(header), 'Cookie protections');
  const pair = header.split(';')[0];
  check(/^[a-zA-Z0-9_-]+=[a-zA-Z0-9_-]{43}$/.test(pair), 'Missing session handle');
  return pair;
}

async function signIn(identity: typeof identities[number], password: string): Promise<Client> {
  const { group } = identity;
  // Both accounts may follow the same link. The representative still cannot read this record.
  const linked = process.argv.includes('--ui');
  let login = site + '/auth/login';
  if (linked) {
    const landing = await send(group + ' sidebar handoff', site + '/?order=ORD-1099', 302);
    login += '?order=ORD-1099';
    check(new URL(landing.headers.get('location') ?? '', site).href === login, 'Order login target');
  }
  const start = await send(group + ' login redirect', login, 302);
  const flow = secureCookie(start, '__Host-ops-login');
  const authorize = new URL(start.headers.get('location') ?? '');
  check(authorize.searchParams.get('resource') === config.McpResource, 'Incorrect target');
  step = group + ' Cognito sign-in';
  const callback = await submitCognitoForm(authorize, site + '/auth/callback', identity.email, password);
  const finish = await send(group + ' authorization callback', callback, 302, { headers: { cookie: flow } });
  const target = new URL(finish.headers.get('location') ?? '', site);
  check(target.href === site + (linked ? '/#order=ORD-1099' : '/'), 'Callback destination');
  const cookie = secureCookie(finish, '__Host-ops-session');
  const me = await send(group + ' session', site + '/api/me', 200, { headers: { cookie } });
  const data = await me.json() as Me;
  checkMe(data, false);
  check(data.group === group && typeof data.csrf === 'string' && data.csrf.length > 20 &&
    data.expiresAt > Date.now() / 1000 && !('accessToken' in data), 'Session identity');
  console.log(group, 'signed in via CloudFront and Cognito.');
  return { group, cookie, csrf: data.csrf, chatId: data.chatId };
}

async function post(client: Client, path: string, body: object, status = 200, csrf = client.csrf) {
  return send(client.group + ' ' + path, site + path, status, {
    method: 'POST', headers: { origin: site, cookie: client.cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function verifyTelemetry(client: Client, source: 'direct'|'assistant', ids: string[]) {
  const response = await send(client.group+' '+source+' telemetry', site+'/api/telemetry', 200, {
    cache:'no-store', headers:{ cookie:client.cookie, 'x-csrf-token':client.csrf },
  });
  check(response.headers.get('cache-control')?.includes('no-store'), 'Telemetry is cacheable');
  const { events } = await response.json() as { events: Record<string,unknown>[] };
  check(Array.isArray(events) && events.length <= 50 && events.every(row =>
    Object.keys(row).sort().join(',') === 'durationMs,source,status,timestamp,tool,traceId' &&
    Number.isSafeInteger(row.durationMs) && Number(row.durationMs) >= 0
  ), 'Unexpected telemetry fields');
  check(ids.every(id => events.some(row => row.traceId === id && row.source === source)),
    'Missing '+source+' telemetry');
}

async function action(client: Client, name: string, args: Record<string, string>, expected = 200) {
  if (name === 'approve_refund' || name === 'request_refund') {
    check(args.orderId === disposable, 'Wrong test order');
    check(expected === 403 || process.argv.includes('--exercise-writes'), 'Writes require opt-in');
  }
  const response = await post(client, '/api/tool', { name, arguments: args });
  step = client.group + ' ' + name + ' REST result';
  const result = await response.json() as OrderResult;
  if (result.status !== expected || result.isError !== (expected >= 400)) {
    console.error('Expected business status', expected, 'received', Number(result.status));
    throw new Error('Orders API status');
  }
  check(uuid.test(result.traceId) && result.data?.traceId === result.traceId, 'Missing matching REST trace');
  const path = '/orders/' + args.orderId;
  const route = name === 'list_orders' ? 'GET /orders' : name === 'get_order' ? 'GET ' + path :
    'POST ' + path + (name === 'approve_refund' ? '/approve' : '/refund');
  check(result.route === route, 'Wrong REST resource');
  if (expected >= 400) check(!result.data.order && !result.data.orders, 'Denied response exposed orders');
  await verifyTelemetry(client, 'direct', [result.traceId]);
  return result.data;
}

async function exercise(rep: Client, manager: Client) {
  const orderId = disposable;
  const initial = (await action(rep, 'get_order', { orderId })).order;
  check(initial?.id === orderId && initial.amountCents === 7450 && initial.eligible, 'Unexpected test fixture');
  if (initial.refundStatus === 'approved') {
    check(Boolean(initial.approvedAt), 'Missing approval timestamp');
    console.log(orderId, 'already approved. Verified final state and skipped further writes.');
    return;
  }
  check(initial.refundStatus === 'none' || (initial.refundStatus === 'pending' && initial.refundReason === reason),
    'Unrelated pending request');
  const request = await action(rep, 'request_refund', { orderId, reason });
  check(request.order?.refundStatus === 'pending' && request.order.id === orderId, 'Refund request');
  const retry = await action(rep, 'request_refund', { orderId, reason });
  check(retry.replayed === true && retry.order?.requestedAt === request.order.requestedAt, 'Request replay');
  const denied = await action(manager, 'approve_refund', { orderId }, 403);
  check(denied.error === 'CONFIRMATION_REQUIRED', 'Confirmation required');
  const confirmation = await post(manager, '/api/confirm', { orderId, resetId: initial.resetId, amountCents: initial.amountCents });
  const { confirmationId } = await confirmation.json() as { confirmationId: string };
  check(typeof confirmationId === 'string' && confirmationId.length === 36, 'Approval proof');
  const approval = await action(manager, 'approve_refund', { orderId, confirmationId });
  check(approval.replayed === false && approval.order?.id === orderId &&
    approval.order.refundStatus === 'approved' && approval.order.approvedAt, 'Fresh approval');
  const replay = await action(manager, 'approve_refund', { orderId, confirmationId });
  check(replay.replayed === true && replay.order?.approvedAt === approval.order.approvedAt, 'Approval replay');
  const final = (await action(rep, 'get_order', { orderId })).order;
  check(final?.refundStatus === 'approved' && final.approvedAt === approval.order.approvedAt, 'Persisted approval');
  console.log(orderId, 'verified request, confirmation, approval, exact replays and persisted state.');
}

async function verifyAssets(client: Client) {
  const paths = ['/', '/index.html', '/app.js', '/assistant.js', '/styles.css', '/favicon.svg'];
  for (const path of paths) {
    const login = path === '/' || path === '/index.html';
    const anonymous = await send('anonymous asset '+path,site+path,login ? 302 : 401);
    if (login) check(new URL(anonymous.headers.get('location') ?? '',site).href === site+'/auth/login','Sign-in required');
    const res = await send('private asset '+path,site+path,200,{headers:{cookie:client.cookie}});
    const cache = res.headers.get('cache-control') ?? '';
    check(cache.includes('no-store') && res.headers.has('content-security-policy'),'Asset headers');
    if (path === '/favicon.svg') check(res.headers.get('content-type')?.startsWith('image/svg+xml'), 'Favicon MIME type');
    const file = path==='/' ? 'index.html' : path.slice(1);
    check(Buffer.from(await res.arrayBuffer()).equals(readFileSync(join(__dirname, '../web', file))),'Unexpected asset body');
  }
  console.log('Verified private, uncached UI files against the local build and anonymous access denial.');
}

async function chatTurn(client: Client, message: string, orderId?: string) {
  const label = client.group + ' Bedrock Managed Agents';
  const start = await post(client, '/api/chat', { chatId: client.chatId, message, orderId }, 202);
  const { jobId } = await start.json() as { jobId: string };
  check(typeof jobId === 'string' && uuid.test(jobId), 'Job identifier');
  const url = site + '/api/chat/' + encodeURIComponent(jobId);
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    await wait(2000);
    const result = await send(label + ' poll', url, 200, {
      cache: 'no-store', headers: { cookie: client.cookie },
    });
    const job = await result.json() as {
      status: string; answer?: string; tools?: string[];
      traces?: { tool: string; status: number; traceId: string }[];
    };
    if (job.status === 'running' || job.status === 'pending') continue;
    step = label + ' completion';
    check(job.status === 'completed' && typeof job.answer === 'string' && job.answer.trim(), 'Missing agent result');
    step = label + ' read-only tool evidence';
    const { tools, traces } = job;
    check(Array.isArray(tools) && Array.isArray(traces) && traces.length === tools.length &&
      tools.every(name => name === 'get_order' || name === 'list_orders') &&
      traces.every((t, i) => t.tool === tools[i] && typeof t.traceId === 'string' && uuid.test(t.traceId)) &&
      new Set(traces.map(t => t.traceId)).size === traces.length, 'Invalid or repeated tool trace');
    if (traces.length) await verifyTelemetry(client, 'assistant', traces.map(t => t.traceId));
    return { url, traces, answer: job.answer };
  }
  step = label + ' polling deadline';
  throw new Error('Agent polling deadline');
}

type ChatState = { chatId: string; hasConversation: boolean; chatInterrupted: boolean };

function checkChat(state: ChatState, active: boolean) {
  check(typeof state.chatId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(state.chatId) &&
    state.hasConversation === active && state.chatInterrupted === false &&
    !('sessionId' in state || 'bedrockSessionId' in state || 'bmaSessionId' in state || 'accessToken' in state), 'Invalid public chat state');
}

type Me = ChatState & {
  group: string; csrf: string; expiresAt: number;
  bedrockAgent: { name: string; id: string; model: string };
};

// Earlier output files have no agent ID. In that case the first login pins
// the ID for the remaining personas, reloads and new chats in this run.
let expectedAgentId: string;
let expectedModel: string;

function checkMe(state: Me, active: boolean) {
  checkChat(state, active);
  step += ' saved Bedrock agent';
  const agent = state.bedrockAgent;
  check(Object.keys(state).sort().join(',') === 'bedrockAgent,chatId,chatInterrupted,csrf,expiresAt,group,hasConversation' &&
    agent && Object.keys(agent).sort().join(',') === 'id,model,name', 'Unexpected public session fields');
  check(agent.name === 'customer-order-management' && agent.model === expectedModel &&
    typeof agent.id === 'string' && /^[a-zA-Z0-9_-]{1,180}$/.test(agent.id), 'Invalid saved agent');
  check(agent.id === expectedAgentId, 'Unexpected saved agent ID');
}

async function currentChat(client: Client, active: boolean) {
  const response = await send(client.group + ' chat state on reload', site + '/api/me', 200, {
    cache: 'no-store', headers: { cookie: client.cookie },
  });
  const state = await response.json() as Me;
  checkMe(state, active);
  check(state.chatId === client.chatId, 'Unexpected conversation change');
}

async function rejectChat(client: Client, chatId: string) {
  for (const path of ['/api/chat', '/api/chat/new']) {
    const body = path === '/api/chat' ? { chatId, message: 'What is my role?' } : { chatId };
    const response = await post(client, path, body, 409);
    const data = await response.json() as Record<string, unknown>;
    check(data.error === 'CHAT_CHANGED' && !('chatId' in data || 'jobId' in data || 'answer' in data),
      'Stale or foreign chat accepted');
  }
}

async function assertPrivate(client: Client, url: string) {
  const response = await send(client.group + ' inaccessible job', url, 404, {
    cache: 'no-store', headers: { cookie: client.cookie },
  });
  const body = await response.json() as Record<string, unknown>;
  check(body.error === 'JOB_NOT_FOUND' && !('answer' in body || 'tools' in body || 'traces' in body),
    'Agent job data exposed');
}

// Each user has a separate Cognito login. Only the owner's first turn names the target.
async function verifyConversation(client: Client, other: Client) {
  const chatId = client.chatId;
  check(chatId !== other.chatId, 'Chat shared across logins');
  await post(client, '/api/chat', { message: 'Missing chat version' }, 400);
  await post(client, '/api/chat', { chatId: 'invalid', message: 'Malformed chat version' }, 400);
  await post(client, '/api/chat/new', { chatId: 'invalid' }, 400);
  await post(client, '/api/chat/new', { chatId }, 403, other.csrf);
  const first = await chatTurn(client,
    'Use get_order for ORD-1099. Give only its order ID and item name. Read only.', 'ORD-1088');
  step = 'conversation first read';
  check(first.answer.includes('ORD-1099') &&
    first.traces.some(t => t.tool === 'get_order' && t.status === 200), 'Missing initial lookup');
  await assertPrivate(other, first.url);
  await rejectChat(other, chatId);
  await currentChat(client, true);

  const next = await chatTurn(client,
    'What was the price of the order I just asked you to review? Use get_order again and include its ID and USD price as a number. Read only.',
    'ORD-1088');
  step = 'conversation follow-up';
  check(next.url !== first.url && next.answer.includes('ORD-1099') && /\b1439(?:\.00)?\b(?!\.\d)/.test(next.answer.replaceAll(',', '')),
    'Follow-up did not resolve the previous target');
  check(next.traces.some(t => t.tool === 'get_order' && t.status === 200) &&
    next.traces.every(t => first.traces.every(prev => prev.traceId !== t.traceId)), 'Expected fresh MCP evidence');
  console.log(client.group, 'verified a read-only follow-up with a fresh get_order trace.');

  const reset = await post(client, '/api/chat/new', { chatId }, 200);
  const state = await reset.json() as ChatState;
  checkChat(state, false);
  check(state.chatId !== chatId && state.chatId !== other.chatId, 'Chat version did not rotate independently');
  client.chatId = state.chatId;
  await assertPrivate(client, first.url);
  await assertPrivate(client, next.url);
  await rejectChat(client, chatId);
  await currentChat(client, false);

  const fresh = await chatTurn(client, 'In this chat only, what was my previous question? ' +
    'If there was no previous user message, reply exactly NO_PRIOR_MESSAGES. Do not call tools or guess.');
  step = 'new chat isolation';
  check(!fresh.traces.length && /^NO_PRIOR_MESSAGES[.!]?$/i.test(fresh.answer.trim()),
    'Previous conversation carried into new chat');
  await currentChat(client, true);
  console.log(client.group, 'verified New chat, stale and foreign chat rejection, and no prior messages.');
}

async function verifyAgent(client: Client, other: Client, orderId: string, deniedId?: string) {
  const label = client.group + ' Bedrock Managed Agents';
  const message = [
    'Use review-order. Call get_order for ' + orderId + ' and summarize the order and refund eligibility.',
    deniedId ? 'Also call get_order once for ' + deniedId + ' to check access. Report the result without retrying.' : '',
    'Include each order ID. This is read-only. Never request or approve refunds.',
  ].join(' ');
  const { url, traces, answer } = await chatTurn(client, message, orderId);
  step = label + ' get_order 200';
  const allowed = traces.find(t => t.tool === 'get_order' && t.status === 200);
  check(allowed, 'Missing successful get_order trace');
  if (deniedId) {
    step = label + ' get_order 403';
    const denied = traces.find(t => t.tool === 'get_order' && t.status === 403);
    check(denied && denied.traceId !== allowed.traceId, 'Missing independent denied get_order trace');
  }
  step = label + ' order references';
  check(answer.includes(orderId) && (!deniedId || answer.includes(deniedId)), 'Missing order reference');
  await assertPrivate(other, url);
  console.log(label, orderId, 'get_order 200' + (deniedId ? ' and ' + deniedId + ' get_order 403.' : '.'),
    other.group, 'denied access to this job. Trace', allowed.traceId);
}

async function logout(client: Client) {
  const reply = await post(client, '/auth/logout', {});
  check(reply.headers.getSetCookie().some(c => c.startsWith('__Host-ops-session=;') && c.includes('Max-Age=0')), 'Cookie clearing');
  // Deliberately do not navigate to the provider logout URL. The old cookie must no longer work.
  await send(client.group + ' invalidated session', site + '/api/me', 401, { headers: { cookie: client.cookie } });
  console.log(client.group, 'logged out. Old session rejected.');
}

async function main() {
  const agent = process.argv.includes('--agent');
  const conversation = process.argv.includes('--conversation');
  const writes = process.argv.includes('--exercise-writes');
  if ((agent || conversation) && writes) {
    step = '--agent and --conversation are read-only. Run --exercise-writes separately.';
    throw new Error('Incompatible modes');
  }
  const { SiteUrl, McpUrl, OrdersUrl, BedrockAgentId, BedrockModelId } = outputs();
  check(!!BedrockAgentId && !!BedrockModelId, 'Refresh the Bedrock agent stack outputs');
  expectedModel = BedrockModelId;
  expectedAgentId = BedrockAgentId;
  site = new URL(SiteUrl).origin;
  await send('anonymous session', site + '/api/me', 401);
  await send('anonymous telemetry', site + '/api/telemetry', 401);
  await send('MCP without a bearer token', McpUrl, 401, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  await send('unsigned orders request', new URL('/orders', OrdersUrl), 403);
  console.log('Anonymous web, MCP and unsigned orders requests denied.');
  const secrets = credentials();
  const logins: Client[] = [];
  let failedStep: string | undefined;
  try {
    const rep = await signIn(identities[0], secrets[identities[0].key]!);
    logins.push(rep);
    if (process.argv.includes('--ui')) await verifyAssets(rep);
    const own = await action(rep,'list_orders',{});
    check(own.orders?.some(o=>o.id==='ORD-1042') && !own.orders.some(o=>o.id==='ORD-1099'),'Representative order list');
    const visible = await action(rep, 'get_order', { orderId: 'ORD-1042' });
    check(visible.order?.id === 'ORD-1042' && visible.order.amountCents === 45000, 'Representative read');
    const restricted = await action(rep, 'get_order', { orderId: 'ORD-1099' }, 403);
    check(restricted.error === 'FORBIDDEN', 'Restricted read');
    if (!agent && !conversation) {
      const denied = await action(rep, 'approve_refund', { orderId: disposable }, 403);
      check(denied.error === 'FORBIDDEN', 'Representative approval');
      console.log('Verified denial of representative approval.');
    }
    const manager = await signIn(identities[1], secrets[identities[1].key]!);
    logins.push(manager);
    check(manager.cookie !== rep.cookie && manager.csrf !== rep.csrf, 'Distinct sessions');
    const cross = await post(manager, '/api/tool', { name: 'list_orders', arguments: {} }, 403, rep.csrf);
    check((await cross.json() as { error?: string }).error === 'CSRF', 'Cross-session CSRF rejection');
    const all = await action(manager,'list_orders',{});
    check(all.orders?.some(o=>o.id==='ORD-1099'),'Manager order list');
    const privileged = await action(manager, 'get_order', { orderId: 'ORD-1099' });
    check(privileged.order?.id === 'ORD-1099', 'Manager read');
    console.log('Verified Orders REST access to ORD-1042, manager-only ORD-1099 and cross-session CSRF rejection.');
    console.log('Representative denied ORD-1099 with REST trace', restricted.traceId);
    if (writes) await exercise(rep, manager);
    if (conversation) await verifyConversation(manager, rep);
    if (agent) {
      await verifyAgent(rep, manager, 'ORD-1042', 'ORD-1099');
      // Every seeded order is assigned to the manager. The denied read is the representative's private job.
      await verifyAgent(manager, rep, 'ORD-1099');
    }
  } catch {
    failedStep = step;
  } finally {
    for (const user of logins) {
      try { await logout(user); } catch { failedStep ??= step; }
    }
  }
  if (failedStep) { step = failedStep; throw new Error('Verification failed'); }
  console.log('Web integration checks passed.');
}

main().catch(() => {
  // Never log request URLs, cookies, CSRF values, response bodies or exception text.
  console.error('Web integration check failed at', step);
  process.exitCode = 1;
});
