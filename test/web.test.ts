import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import type { APIGatewayProxyEventV2 as Event } from 'aws-lambda';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { handler, type Session } from '../services/web';

const site = 'https://app.example.test';
const login = 'https://login.example.test';
const resource = 'https://api.example.test/mcp';
const ordersUrl = 'https://orders.example.test';
const sid = 'x'.repeat(43);
const now = () => Math.floor(Date.now() / 1000);

function setup(t: TestContext) {
  Object.assign(process.env, {
    BMA_AGENT_ID: 'agent_demo', BMA_AGENT_NAME: 'example', BMA_MODEL_ID: 'us.openai.example',
    ORDERS_URL: ordersUrl, AWS_REGION: 'us-east-1', AWS_PROFILE: '',
    AWS_ACCESS_KEY_ID: 'OFFLINEKEY', AWS_SECRET_ACCESS_KEY: 'offline-secret', AWS_SESSION_TOKEN: 'offline-session',
    RESET_NAME: 'test-reset', WORKER_NAME: 'test-worker', SITE_URL: site, LOGIN_URL: login, CLIENT_ID: 'web', SESSIONS_TABLE: 'test-table', MCP_RESOURCE: resource,
  });
  const session: Session = {
    id: 'session#' + sid, group: 'Managers', accessToken: 'test-only-token',
    sub: randomUUID(), csrf: randomUUID(), expiresAt: now() + 600, chatId: randomUUID(),
  };
  const writes: Record<string, unknown>[] = [];
  const removed: string[] = [];
  const jobs = new Map<string, Record<string, unknown>>();
  const calls: object[] = [];
  const worker = { accepted: true };
  t.mock.method(LambdaClient.prototype, 'send', async (command: InvokeCommand) => {
    if (command.input.FunctionName==='test-reset') {
      assert.equal(command.input.InvocationType, 'RequestResponse');
      assert.ok(Buffer.isBuffer(command.input.Payload)); calls.push(JSON.parse(command.input.Payload.toString()));
      return { StatusCode: 200, Payload: Buffer.from('{"restored":7}') };
    }
    assert.equal(command.input.InvocationType, 'Event');
    assert.equal(command.input.FunctionName, 'test-worker');
    assert.ok(Buffer.isBuffer(command.input.Payload));
    calls.push(JSON.parse(command.input.Payload.toString('utf8')));
    return { StatusCode: worker.accepted ? 202 : 500 };
  });
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (command: GetCommand | PutCommand | DeleteCommand | TransactWriteCommand | UpdateCommand) => {
    if (command instanceof TransactWriteCommand) {
      const [{ Update }, { Put, Delete }] = command.input.TransactItems!;
      assert.equal(Update!.Key!.id, session.id);
      const vars = Update!.ExpressionAttributeValues!;
      const current = session as Session & { activeJob?: string; activeJobUntil?: number };
      if (Put) {
        assert.match(Update!.ConditionExpression!, /expiresAt > :until AND chatId = :chat AND attribute_not_exists\(activeJob\)/);
        assert.match(Update!.ConditionExpression!, /attribute_not_exists\(chatInterrupted\) OR chatInterrupted = :clear/);
        assert.equal(vars[':until'] - Put.Item!.createdAt, 210);
        assert.equal(vars[':clear'], false);
        if (current.activeJob || current.chatInterrupted || current.chatId !== vars[':chat']) {
          throw new TransactionCanceledException({ $metadata: {}, message: 'busy', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] });
        }
        current.activeJob = vars[':job'];
        current.activeJobUntil = vars[':until'];
        jobs.set(Put.Item!.id, Put.Item!);
      } else {
        assert.equal(Update!.ConditionExpression, 'activeJob = :job');
        assert.equal(current.activeJob, vars[':job']);
        assert.equal(Delete!.Key!.id, 'job#' + current.activeJob);
        assert.match(Delete!.ConditionExpression!, /attribute_not_exists\(startedAt\)/);
        jobs.delete(Delete!.Key!.id);
        delete current.activeJob;
        delete current.activeJobUntil;
      }
      return {};
    }
    assert.equal(command.input.TableName, 'test-table');
    if (command instanceof GetCommand) {
      assert.equal(command.input.ConsistentRead, true);
      if (jobs.has(command.input.Key!.id)) return { Item: jobs.get(command.input.Key!.id) };
      return { Item: command.input.Key?.id === session.id && !removed.includes(session.id) ? session : undefined };
    }
    if (command instanceof UpdateCommand) {
      // The reset operation holds a lease until the new version replaces this chat.
      const values = command.input.ExpressionAttributeValues!;
      assert.equal(values[':expected'], session.chatId);
      assert.equal(command.input.Key!.id, session.id);
      if (!values[':next']) {
        assert.match(command.input.ConditionExpression!, /attribute_not_exists\(activeJob\) OR activeJobUntil <= :now/);
        session.activeJob = values[':owner'];
        session.activeJobUntil = values[':until'];
        return {};
      }
      assert.match(command.input.ConditionExpression!, /activeJob = :owner/);
      assert.equal(values[':owner'], session.activeJob);
      assert.equal(command.input.ReturnValues, 'ALL_OLD');
      const old = { ...session };
      session.chatId = values[':next'];
      delete session.activeJob;
      delete session.activeJobUntil;
      delete session.conversation;
      return { Attributes: old };
    }
    if (command instanceof PutCommand) writes.push(command.input.Item!);
    if (command instanceof DeleteCommand) {
      if (command.input.ConditionExpression) {
        assert.match(command.input.ConditionExpression, /#state = :state AND expiresAt > :now/);
        const vars = command.input.ExpressionAttributeValues!;
        const flow = writes.find(item => item.id === command.input.Key!.id);
        if (flow && !removed.includes(command.input.Key!.id) && flow.state === vars[':state'] &&
            Number(flow.expiresAt) > vars[':now']) {
          removed.push(command.input.Key!.id);
          return { Attributes: flow };
        }
        throw Object.assign(new Error(), { name: 'ConditionalCheckFailedException' });
      }
      removed.push(command.input.Key!.id);
    }
    return {};
  });
  function request(rawPath: string, body?: object): Event {
    return {
      headers: { origin: site, 'x-csrf-token': session.csrf },
      cookies: ['__Host-ops-session=' + sid], rawPath,
      body: JSON.stringify(body), requestContext: { http: { method: body ? 'POST' : 'GET' } },
    } as unknown as Event;
  }
  return { request, writes, session, jobs, calls, worker };
}

test('login creates a browser-bound S256 flow, rejects wrong state and hides the verifier', async t => {
  const { writes, request } = setup(t);
  const response = await handler(request('/auth/login'));
  assert.equal(response.statusCode, 302);
  const url = new URL(String(response.headers!.location));
  assert.equal(url.origin, login);
  assert.equal(url.searchParams.get('resource'), resource);
  assert.equal(url.searchParams.get('scope'), 'openid ' + resource + '/invoke');
  assert.equal(url.searchParams.get('redirect_uri'), site + '/auth/callback');
  const flow = writes[0];
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(String(flow.verifier)).digest('base64url'));
  assert.equal(url.searchParams.get('state'), flow.state);
  assert.equal(url.searchParams.get('nonce'), flow.nonce);
  assert.ok(!JSON.stringify(response).includes(String(flow.verifier)));
  assert.match(response.cookies![0], /Secure; HttpOnly; SameSite=Lax; Path=\/; Max-Age=300/);
  const callback = request('/auth/callback');
  callback.cookies = [response.cookies![0].split(';')[0]];
  callback.queryStringParameters = { state: randomUUID(), code: 'test' };
  assert.equal((await handler(callback)).statusCode, 401);
});

test('anonymous order links retain only a validated order ID during sign-in', async t => {
  const { request, writes } = setup(t);
  for (const order of ['ORD-1067', 'ORD-12', 'ORD-1042&approve=1', 'ORD-1042,ORD-1099', '//evil.example']) {
    const entry = request('/');
    delete entry.cookies;
    entry.queryStringParameters = { order, next: 'https://evil.example' };
    const redirect = await handler(entry);
    const valid = order === 'ORD-1067';
    assert.equal(redirect.statusCode, 302);
    assert.equal(redirect.headers!.location, valid ? '/auth/login?order=ORD-1067' : '/auth/login');
    const begin = request('/auth/login');
    begin.queryStringParameters = entry.queryStringParameters;
    const loginRedirect = await handler(begin);
    assert.equal(writes.at(-1)!.order, valid ? order : undefined);
    assert.doesNotMatch(String(loginRedirect.headers!.location), /ORD-|evil\.example/);
  }
});

test('callback verifies signed Cognito claims, consumes state once, and returns only an opaque cookie', async t => {
  const { request, writes } = setup(t);
  process.env.USER_POOL_ID = 'us-east-1_Test';
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const create = CognitoJwtVerifier.create.bind(CognitoJwtVerifier);
  t.mock.method(CognitoJwtVerifier, 'create', (config: { userPoolId: string }) => {
    const verifier = create(config);
    verifier.cacheJwks({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'local', kty: 'RSA', alg: 'RS256' }] });
    return verifier;
  });
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { iss: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test', sub: randomUUID(), exp: now() + 600 };
  function token(fields: object) {
    const payload = encode({ alg: 'RS256', kid: 'local' }) + '.' + encode({ ...claims, ...fields });
    return payload + '.' + sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url');
  }
  const access = { token_use: 'access', aud: resource, client_id: 'web', scope: resource + '/invoke', 'cognito:groups': ['Managers'] };
  let tokens: Record<string, string>;
  let flow: Record<string, unknown>;
  const exchange = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, login + '/oauth2/token');
    assert.equal((init.body as URLSearchParams).get('code_verifier'), flow.verifier);
    return Response.json(tokens);
  });
  async function callback(accessChanges: object, idChanges: object, order?: string) {
    const start = request('/auth/login');
    if (order) start.queryStringParameters = { order };
    const begin = await handler(start);
    flow = writes.at(-1)!;
    const event = request('/auth/callback');
    event.cookies = [begin.cookies![0].split(';')[0]];
    event.queryStringParameters = { state: String(flow.state), code: 'test', order: 'ORD-1099' };
    tokens = {
      access_token: token({ ...access, ...accessChanges }),
      id_token: token({ token_use: 'id', aud: 'web', nonce: flow.nonce, ...idChanges }),
    };
    const result = await handler(event);
    const count = exchange.mock.callCount();
    assert.equal((await handler(event)).statusCode, 401);
    assert.equal(exchange.mock.callCount(), count);
    return result;
  }
  for (const changed of [{ aud: 'wrong' }, { client_id: 'wrong' }, { scope: 'other' }, { 'cognito:groups': ['Other'] }]) {
    assert.equal((await callback(changed, {})).statusCode, 401);
  }
  for (const changed of [{ nonce: 'wrong' }, { aud: 'wrong' }, { sub: randomUUID() }]) {
    assert.equal((await callback({}, changed)).statusCode, 401);
  }
  assert.ok(writes.every(item => String(item.id).startsWith('login#')));
  const result = await callback({}, {});
  assert.equal(result.statusCode, 302);
  assert.equal(result.headers!.location, site + '/');
  const session = writes.at(-1)!;
  assert.equal(session.sub, claims.sub);
  assert.match(String(session.chatId), /^[a-f0-9-]{36}$/);
  assert.equal(session.group, 'Managers');
  assert.equal(session.expiresAt, claims.exp);
  assert.equal(session.accessToken, token(access));
  assert.match(result.cookies![1], /^__Host-ops-session=[A-Za-z0-9_-]{43}; Secure; HttpOnly; SameSite=Lax; Path=\//);
  assert.ok(!JSON.stringify(result).includes(String(session.accessToken)));
  const linked = await callback({}, {}, 'ORD-1067');
  assert.equal(linked.headers!.location, site + '/#order=ORD-1067');
  assert.equal(writes.at(-1)!.order, undefined);
});

test('session data stays server-side, mutations require origin and CSRF, and logout invalidates access', async t => {
  const { session, request } = setup(t);
  const me = await handler(request('/api/me'));
  assert.equal(me.statusCode, 200);
  assert.deepEqual(JSON.parse(me.body!), {
    group: session.group, expiresAt: session.expiresAt, csrf: session.csrf,
    bedrockAgent: { id: 'agent_demo', name: 'example', model: 'us.openai.example' },
    chatId: session.chatId, hasConversation: false, chatInterrupted: false,
  });
  const logout = request('/auth/logout', {});
  logout.headers.origin = 'https://wrong.example.test';
  assert.equal((await handler(logout)).statusCode, 403);
  logout.headers.origin = site;
  delete logout.headers['x-csrf-token'];
  assert.equal((await handler(logout)).statusCode, 403);
  const response = await handler(request('/auth/logout', {}));
  assert.equal(response.statusCode, 200);
  assert.equal(new URL(JSON.parse(response.body!).url).searchParams.get('logout_uri'), site + '/auth/signed-out');
  assert.equal((await handler(request('/api/me'))).statusCode, 401);
});

test('protected pages redirect to sign-in while scripts and styles reject anonymous requests', async t => {
  const { request, session } = setup(t);
  process.env.ASSETS_BUCKET = 'private-app';
  const keys: string[] = [];
  t.mock.method(S3Client.prototype, 'send', async (command: GetObjectCommand) => {
    assert.equal(command.input.Bucket, 'private-app');
    keys.push(command.input.Key!);
    return { Body: { transformToString: async () => 'asset' } };
  });
  for (const path of ['/', '/index.html', '/app.js', '/assistant.js', '/styles.css', '/favicon.svg']) {
    const event = request(path);
    delete event.cookies;
    const response = await handler(event);
    if (path === '/' || path === '/index.html') {
      assert.equal(response.statusCode, 302);
      assert.equal(response.headers!.location, '/auth/login');
    } else assert.equal(response.statusCode, 401);
  }
  assert.equal((await handler(request('/unlisted.js'))).statusCode, 404);
  assert.equal((await handler(request('/../index.html'))).statusCode, 404);
  assert.deepEqual(keys, []);
  for (const path of ['/', '/index.html', '/app.js', '/assistant.js', '/styles.css', '/favicon.svg']) {
    const response = await handler(request(path));
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, 'asset');
    if (path === '/favicon.svg') assert.equal(response.headers!['content-type'], 'image/svg+xml; charset=utf-8');
    assert.equal(response.headers!['cache-control'], 'private, no-store');
  }
  assert.deepEqual(keys, ['index.html', 'index.html', 'app.js', 'assistant.js', 'styles.css', 'favicon.svg']);
  session.expiresAt = now();
  assert.equal((await handler(request('/'))).statusCode, 302);
  const signedOut = request('/auth/signed-out');
  delete signedOut.cookies;
  const response = await handler(signedOut);
  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers!['content-type']), /text\/html/);
  assert.match(response.body!, /href="\/auth\/login"/);
  assert.ok(!response.body!.includes('<script'));
});

test('invalid or unauthorized web actions stop before any network request', async t => {
  const { session, request, calls } = setup(t);
  const transport = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 500 }));
  session.group = 'Representatives';
  const list = { name: 'list_orders', arguments: {} };
  assert.equal((await handler(request('/api/confirm', { orderId: 'ORD-1042', amountCents: 45000 }))).statusCode, 403);
  for (const body of [
    { ...list, arguments: { role: 'Managers' } }, { ...list, sub: randomUUID() },
    { name: 'get_order', arguments: { orderId: '../admin' } },
    { name: 'approve_refund', arguments: { orderId: 'ORD-1042', confirmationId: 'invalid' } },
    { name: 'request_refund', arguments: { orderId: 'ORD-1042', reason: '  ' } },
    { name: 'tools/call', arguments: {} },
  ]) assert.equal((await handler(request('/api/tool', body))).statusCode, 400);
  const forged = request('/api/tool', list);
  forged.headers['x-csrf-token'] = 'wrong';
  assert.equal((await handler(forged)).statusCode, 403);
  session.expiresAt = now() - 1;
  assert.equal((await handler(request('/api/me'))).statusCode, 401);
  assert.equal((await handler(request('/api/tool', list))).statusCode, 401);
  assert.equal(transport.mock.calls.length, 0);
  assert.deepEqual(calls, []);
});

test('web reads and refund requests go directly to signed Orders REST routes with session identity', async t => {
  const { session, request, calls } = setup(t);
  session.group = 'Representatives';
  const requests: unknown[] = [], logs: unknown[] = [];
  t.mock.method(console, 'info', (line: string) => logs.push(JSON.parse(line)));
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    requests.push([init.method, url.href, init.body]);
    assert.equal(init.redirect, 'error');
    assert.match(headers.get('authorization')!, /^AWS4-HMAC-SHA256 Credential=OFFLINEKEY\/\d+\/us-east-1\/execute-api\/aws4_request.*x-demo-group;x-demo-sub;x-demo-trace/);
    assert.equal(headers.get('x-demo-sub'), session.sub);
    assert.equal(headers.get('x-demo-group'), session.group);
    assert.ok(!JSON.stringify([...headers]).includes(session.accessToken));
    const traceId = headers.get('x-demo-trace');
    if (url.pathname.endsWith('ORD-1099')) return Response.json({ traceId, error: 'FORBIDDEN' }, { status: 403 });
    return Response.json({ traceId, orders: [] });
  });
  const orderId = 'ORD-1042';
  for (const [name, args, status] of [
    ['list_orders', {}, 200], ['get_order', { orderId }, 200],
    ['request_refund', { orderId, reason: ' Damaged ' }, 200], ['get_order', { orderId: 'ORD-1099' }, 403],
  ] as const) {
    const action = request('/api/tool', { name, arguments: args });
    action.headers['x-demo-group'] = 'Managers';
    action.headers['x-demo-sub'] = randomUUID();
    const response = await handler(action);
    assert.equal(response.statusCode, 200);
    const result = JSON.parse(response.body!);
    assert.equal(result.status, status);
    assert.equal(result.isError, status === 403);
    assert.equal(result.data.traceId, result.traceId);
    const [method, target] = requests.at(-1) as [string, string];
    assert.equal(result.route, method + ' ' + new URL(target).pathname);
    assert.deepEqual(logs.at(-1), { service: 'web', transport: 'rest', traceId: result.traceId, tool: name, status });
    if (status === 403) assert.equal(result.data.error, 'FORBIDDEN');
  }
  assert.deepEqual(requests, [
    ['GET', ordersUrl + '/orders', undefined], ['GET', ordersUrl + '/orders/ORD-1042', undefined],
    ['POST', ordersUrl + '/orders/ORD-1042/refund', '{"reason":"Damaged"}'],
    ['GET', ordersUrl + '/orders/ORD-1099', undefined],
  ]);
  assert.deepEqual(calls, []);
});

test('a failed direct Orders call is sanitized with no fallback to MCP or the worker', async t => {
  const { request, calls } = setup(t);
  const targets: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    targets.push(url.href);
    return Response.json({ traceId: randomUUID(), error: 'internal details' }, { status: 403 });
  });
  const response = await handler(request('/api/tool', { name: 'list_orders', arguments: {} }));
  assert.equal(JSON.parse(response.body!).status, 502);
  assert.equal(JSON.parse(response.body!).data.error, 'ORDERS_UNAVAILABLE');
  assert.ok(!response.body!.includes('internal details'));
  assert.deepEqual(targets, [ordersUrl + '/orders']);
  assert.deepEqual(calls, []);
});

test('manager confirmation re-reads the order directly and binds approval to order, amount and manager', async t => {
  const { writes, session, request, calls } = setup(t);
  const order = { id: 'ORD-1042', amountCents: 45000, refundStatus: 'pending' };
  const routes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    const headers = new Headers(init.headers);
    routes.push(init.method + ' ' + url.pathname);
    assert.equal(url.origin, ordersUrl);
    assert.equal(headers.get('x-demo-sub'), session.sub);
    assert.equal(headers.get('x-demo-group'), 'Managers');
    const traceId = headers.get('x-demo-trace');
    if (init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      if (!body.confirmationId) return Response.json({ error: 'CONFIRMATION_REQUIRED', traceId }, { status: 403 });
      assert.deepEqual(body, { confirmationId: String(writes[0].id).slice('confirm#'.length) });
      return Response.json({ traceId, order: { ...order, refundStatus: 'approved' } });
    }
    return Response.json({ traceId, order });
  });
  const orderId = order.id;
  const denied = await handler(request('/api/tool', { name: 'approve_refund', arguments: { orderId } }));
  assert.equal(denied.statusCode, 200);
  assert.equal(JSON.parse(denied.body!).status, 403);
  assert.equal(JSON.parse(denied.body!).isError, true);
  assert.equal((await handler(request('/api/confirm', { orderId, amountCents: 2 }))).statusCode, 409);
  assert.equal(writes.length, 0);
  assert.equal((await handler(request('/api/confirm', { orderId, amountCents: order.amountCents, resetId: randomUUID() }))).statusCode,409);
  const approved = await handler(request('/api/confirm', { orderId, amountCents: order.amountCents }));
  assert.equal(approved.statusCode, 200);
  const { confirmationId, expiresAt } = JSON.parse(approved.body!);
  assert.ok(expiresAt > now() && expiresAt <= now() + 120);
  assert.deepEqual(writes, [{ id: 'confirm#' + confirmationId, orderId, amountCents: 45000, sub: session.sub, expiresAt }]);
  const result = await handler(request('/api/tool', { name: 'approve_refund', arguments: { orderId, confirmationId } }));
  assert.equal(JSON.parse(result.body!).data.order.refundStatus, 'approved');
  assert.deepEqual(routes, [
    'POST /orders/ORD-1042/approve', 'GET /orders/ORD-1042', 'GET /orders/ORD-1042',
    'GET /orders/ORD-1042', 'POST /orders/ORD-1042/approve',
  ]);
  assert.deepEqual(calls, []);
});

test('chat queues only a UUID, accepts one request, and limits results to the owning session', async t => {
  const { session, request, jobs, calls } = setup(t);
  const input = { message: '  Review it  ', orderId: 'ORD-1042', chatId: session.chatId };
  const start = await handler(request('/api/chat', input));
  assert.equal(start.statusCode, 202);
  const { jobId } = JSON.parse(start.body!);
  assert.deepEqual(calls, [{ jobId }]);
  const job = jobs.get('job#' + jobId)!;
  assert.equal(job.sessionId, session.id);
  assert.equal(job.chatId, session.chatId);
  assert.equal(job.message, 'Review it');
  assert.equal(job.orderId, input.orderId);
  assert.equal(job.expiresAt, session.expiresAt);
  assert.ok(!JSON.stringify(job).includes(session.accessToken));
  const path = '/api/chat/' + jobId;
  assert.deepEqual(JSON.parse((await handler(request(path))).body!), { status: 'running' });
  assert.equal((await handler(request('/api/chat', input))).statusCode, 429);
  assert.equal(calls.length, 1);
  job.sessionId = 'session#someone-else';
  assert.equal((await handler(request(path))).statusCode, 404);
  job.sessionId = session.id;
  const trace = { tool: 'list_orders', status: 200, traceId: randomUUID() };
  Object.assign(job, {
    status: 'completed', answer: 'Here: ' + session.accessToken, tools: ['list_orders'],
    traces: [{ ...trace, arguments: { secret: 'sensitive' } }], debug: 'internal',
  });
  assert.deepEqual(JSON.parse((await handler(request(path))).body!), {
    status: 'completed', answer: 'Here: [redacted]', tools: ['list_orders'], traces: [trace],
  });
  job.status = 'failed';
  job.error = 'sensitive';
  const failure = await handler(request(path));
  assert.ok(!failure.body!.includes('sensitive'));
  assert.equal(JSON.parse(failure.body!).status, 'failed');
  job.expiresAt = now();
  assert.equal((await handler(request(path))).statusCode, 404);
  assert.equal((await handler(request('/api/chat/not-an-id'))).statusCode, 404);
});

test('chat checks CSRF, input shape, expiration and dispatch failures before accepting work', async t => {
  const { session, request, jobs, calls, worker } = setup(t);
  for (const input of [
    {}, { message: ' ' }, { message: 'x'.repeat(1501) }, { message: 'ok', orderId: '123' },
    { message: 'ok', sessionId: 'changed' },
  ]) assert.equal((await handler(request('/api/chat', { ...input, chatId: session.chatId }))).statusCode, 400);
  const start = request('/api/chat', { message: 'Review assigned orders.', chatId: session.chatId });
  const bad = request('/api/chat', { message: 'Untrusted request', chatId: session.chatId });
  bad.headers.origin = 'https://other.example.test';
  assert.equal((await handler(bad)).statusCode, 403);
  session.expiresAt = now() + 20;
  assert.equal((await handler(start)).statusCode, 401);
  assert.deepEqual(calls, []);
  session.expiresAt = now() + 600;
  worker.accepted = false;
  assert.equal((await handler(start)).statusCode, 503);
  assert.equal(jobs.size, 0);
  worker.accepted = true;
  assert.equal((await handler(start)).statusCode, 202);
  const first = [...jobs.values()][0];
  Object.assign(session, { activeJobUntil: now() - 1 });
  first.createdAt = now() - 211;
  const stale = await handler(request('/api/chat/' + String(first.id).slice(4)));
  assert.equal(JSON.parse(stale.body!).status, 'failed');
  assert.equal(JSON.parse(stale.body!).chatInterrupted, true);
  assert.equal((await handler(start)).statusCode, 409);
  assert.equal(jobs.size, 1);
});

test('reset requires manager session, CSRF and explicit confirmation, never browser-provided identities', async t => {
  const {session,request,calls}=setup(t);
  const event=request('/api/reset',{confirm:'RESET'});
  session.group='Representatives';
  assert.equal((await handler(event)).statusCode,403);
  session.group='Managers';
  assert.equal((await handler({...event,headers:{}})).statusCode,403);
  assert.equal((await handler(request('/api/reset',{confirm:'RESET',managerSub:'other'}))).statusCode,400);
  assert.equal((await handler(request('/api/reset',{}))).statusCode,400);
  session.activeJobUntil=now()+60;
  assert.equal((await handler(event)).statusCode,409);
  delete session.activeJobUntil;
  assert.equal(calls.length,0);
  const previous = session.chatId;
  const cleanupId = randomUUID();
  session.conversation = { sessionId: 'private', lastReply: 'reply', cleanupId };
  assert.equal((await handler(event)).statusCode,200);
  assert.deepEqual(calls,[{managerSub:session.sub}, {retireChat: cleanupId}]);
  assert.notEqual(session.chatId, previous);
  assert.equal(session.conversation, undefined);
  assert.equal(session.activeJob, undefined);
});
