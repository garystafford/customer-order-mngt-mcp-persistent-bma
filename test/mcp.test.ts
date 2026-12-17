import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DynamoDBDocumentClient, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import type {
  APIGatewayProxyEventV2WithIAMAuthorizer as OrdersEvent, APIGatewayProxyEventV2WithJWTAuthorizer as Event,
} from 'aws-lambda';
import { fixtures, type Order } from '../services/fixtures';
import { createMcpHandler } from '../services/mcp';
import { callMcpTool } from '../services/mcp-client';
import { handler as ordersHandler } from '../services/orders';

const dashboardUri = 'ui://orders/dashboard-v1.html';
const dashboardMime = 'text/html;profile=mcp-app';
const dashboardRead = { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: dashboardUri } };
const dashboardList = { jsonrpc: '2.0', id: 1, method: 'resources/list' };
const settings = {
  resource: 'https://gateway.example.test/mcp', issuer: 'https://issuer.example.test/pool',
  webClientId: 'web', clients: ['local', 'web'], origins: ['https://app.example.test'], ordersUrl: 'https://orders.example.test',
  region: 'us-east-1',
  sidebar: { html: '<!doctype html><html><body>Orders</body></html>', webOrigin: 'https://orders-ui.example.test' },
};
const sub = randomUUID();
const testIdentity = {
  token_use: 'access', iss: settings.issuer, client_id: 'local', aud: settings.resource, sub,
  scope: 'openid ' + settings.resource + '/invoke', 'cognito:groups': '[Representatives]', exp: Math.floor(Date.now() / 1000) + 300,
};

function rpc(name: string, args: object = {}) {
  return { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
}

function event(payload: object, claims: object = {}, headers = {}): Event {
  return {
    rawPath: '/mcp', isBase64Encoded: false, body: JSON.stringify(payload),
    requestContext: { http: { method: 'POST' }, authorizer: { jwt: { claims: { ...testIdentity, ...claims } } } },
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: 'Bearer test-secret', 'x-demo-sub': 'fake', 'x-demo-group': 'Managers', ...headers,
    },
  } as unknown as Event;
}

function setup() {
  const requests: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  const handler = createMcpHandler(settings, async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = init?.body && JSON.parse(String(init.body));
    requests.push({ url, headers, method: init!.method!, body });
    if (url.endsWith('/orders/ORD-1000')) throw new Error('internal details');
    const status = url.endsWith('/approve') && !body.confirmationId ? 403 : 200;
    return Response.json({ traceId: headers.get('x-demo-trace'), value: status === 403 ? 'forbidden' : 'ok' }, { status });
  }, { accessKeyId: 'test', secretAccessKey: 'test' });
  return { handler, requests };
}

test('records each validated MCP call with its own source and no refund arguments', async t => {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env.TELEMETRY_TABLE = 'activity';
  const rows: any[] = [];
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (cmd: PutCommand) => {
    assert.ok(cmd instanceof PutCommand);
    rows.push(cmd.input.Item);
    return {};
  });
  const {handler,requests} = setup();
  await handler(event(dashboardRead));
  await handler(event(rpc('list_orders'), {client_id:'web'}));
  await handler(event(rpc('list_orders')));
  await handler(event(rpc('open_orders')));
  await handler(event(rpc('request_refund',{orderId:'ORD-1042',reason:'private reason'})));
  await handler(event(rpc('approve_refund',{orderId:'ORD-1042'})));
  await handler(event(rpc('get_order',{orderId:'ORD-1000'})));
  await handler(event(rpc('list_orders'), {client_id:'unknown'}));
  assert.deepEqual(rows.map(row=>[row.source,row.tool,row.status]),[
    ['assistant','list_orders',200], ['plugin','list_orders',200], ['sidebar','open_orders',200],
    ['plugin','request_refund',200], ['plugin','approve_refund',403], ['plugin','get_order',502],
  ]);
  assert.deepEqual(rows.map(r=>r.traceId),requests.map(r=>r.headers.get('x-demo-trace')));
  assert.doesNotMatch(JSON.stringify(rows), /ORD-|private reason|test-secret|confirmationId/);
});

test('stateless Streamable HTTP initialization, notification and tool discovery work without a session ID', async () => {
  const { handler, requests } = setup();
  const init = await handler(event({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  } }));
  assert.equal(init.statusCode, 200);
  assert.equal(JSON.parse(init.body!).result.serverInfo.name, 'customer-operations');
  assert.equal(init.headers?.['mcp-session-id'], undefined);
  const notify = await handler(event({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.equal(notify.statusCode, 202);
  const list = event({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  list.isBase64Encoded = true;
  list.body = Buffer.from(list.body!).toString('base64');
  const tools = JSON.parse((await handler(list)).body!).result.tools;
  assert.deepEqual(tools.map((tool: { name: string }) => tool.name).sort(),
    ['approve_refund', 'get_order', 'list_orders', 'open_orders', 'request_refund']);
  const launcher = tools.find((tool: { name: string }) => tool.name === 'open_orders');
  assert.equal(launcher.annotations.readOnlyHint, true);
  assert.equal(launcher._meta.ui.resourceUri, dashboardUri);
  assert.deepEqual(launcher._meta.ui.visibility, ['app']);
  assert.deepEqual(launcher._meta['openai/ui'].entrypoints, [{ type: 'global' }]);
  assert.equal(requests.length, 0);
});

test('dashboard discovery and resource reads return static HTML without accessing orders', async () => {
  const { handler, requests } = setup();
  const list = JSON.parse((await handler(event(dashboardList))).body!).result.resources;
  assert.deepEqual(list.map(({ uri, mimeType }: { uri: string; mimeType: string }) => [uri, mimeType]),
    [[dashboardUri, dashboardMime]]);
  const manager = randomUUID();
  for (const claims of [{}, { sub: manager, 'cognito:groups': ['Managers'] }]) {
    const response = await handler(event(dashboardRead, claims));
    assert.equal(response.statusCode, 200);
    const { contents } = JSON.parse(response.body!).result;
    assert.equal(contents.length, 1);
    assert.equal(contents[0].uri, dashboardUri);
    assert.equal(contents[0].mimeType, dashboardMime);
    assert.equal(contents[0].text, settings.sidebar.html);
    assert.deepEqual(contents[0]._meta.ui.csp, {
      connectDomains: [], resourceDomains: [], frameDomains: [], redirectDomains: [settings.sidebar.webOrigin],
    });
    for (const privateValue of [sub, manager, 'test-secret', 'ORD-', 'confirmationId']) {
      assert.ok(!response.body!.includes(privateValue));
    }
  }
  const missing = await handler(event({ ...dashboardRead, params: { uri: 'ui://orders/unknown.html' } }));
  assert.ok(JSON.parse(missing.body!).error);
  assert.equal(requests.length, 0);
});

test('dashboard metadata, HTML and launch all require an authorized principal', async () => {
  const { handler, requests } = setup();
  for (const payload of [dashboardList, dashboardRead, rpc('open_orders')]) {
    const anonymous = event(payload);
    Reflect.deleteProperty(anonymous.requestContext, 'authorizer');
    assert.equal((await handler(anonymous)).statusCode, 401);
    assert.equal((await handler(event(payload, { token_use: 'id' }))).statusCode, 401);
    assert.equal((await handler(event(payload, { scope: 'openid' }))).statusCode, 403);
    assert.equal((await handler(event(payload, { 'cognito:groups': ['Other'] }))).statusCode, 403);
  }
  assert.equal(requests.length, 0);
});

test('open_orders signs a read for the verified principal and returns only assigned orders', async t => {
  for (const [key, value] of Object.entries({ MCP_ROLE_NAME: 'demo-mcp', ORDERS_TABLE: 'orders' })) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    });
  }
  const manager = randomUUID();
  const rows = fixtures(sub, manager);
  rows[0].resetId = randomUUID();
  // Return the entire table so the real REST handler has to enforce tenant and assignment.
  const scans = t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (command: ScanCommand) => {
    assert.ok(command instanceof ScanCommand);
    assert.equal(command.input.TableName, 'orders');
    return { Items: [...rows, { ...rows[0], id: 'ORD-9999', tenantId: 'other' }] };
  });
  const accountId = '123456789012';
  const requests: Headers[] = [];
  const handler = createMcpHandler(settings, async (input, init) => {
    assert.equal(String(input), settings.ordersUrl + '/orders');
    assert.equal(init?.method, 'GET');
    assert.equal(init.body, undefined);
    const headers = new Headers(init.headers);
    requests.push(headers);
    const reply = await ordersHandler({
      rawPath: '/orders', headers: Object.fromEntries(headers),
      requestContext: {
        accountId, http: { method: init.method },
        authorizer: { iam: { userArn: 'arn:aws:sts::' + accountId + ':assumed-role/demo-mcp/function' } },
      },
    } as unknown as OrdersEvent);
    return new Response(reply.body, { status: reply.statusCode });
  }, { accessKeyId: 'test', secretAccessKey: 'test' });

  for (const [group, subject, count] of [['Managers', manager, 7], ['Representatives', sub, 6]] as const) {
    const response = await handler(event(rpc('open_orders'), { sub: subject, 'cognito:groups': [group] }));
    assert.equal(response.statusCode, 200);
    const { result } = JSON.parse(response.body!);
    assert.ok(!result.isError);
    assert.equal(result.structuredContent.role, group);
    assert.equal(result.structuredContent.webOrigin, settings.sidebar.webOrigin);
    assert.equal(result.structuredContent.expiresAt, testIdentity.exp);
    const orders: Order[] = result.structuredContent.orders;
    assert.equal(orders.length, count);
    assert.deepEqual(orders.map(row => row.id).sort(),
      rows.filter(row => group === 'Managers' || row.repSub === subject).map(row => row.id).sort());
    if (group === 'Representatives') assert.ok(!response.body!.includes('ORD-1099'));
    for (const privateValue of [manager, sub, 'test-secret', 'tenantId', 'confirmationHash', 'resetId', 'ORD-9999']) {
      assert.ok(!response.body!.includes(privateValue));
    }
    const headers = requests.at(-1)!;
    assert.equal(headers.get('x-demo-sub'), subject);
    assert.equal(headers.get('x-demo-group'), group);
    assert.match(headers.get('authorization')!, /^AWS4-HMAC-SHA256 .*x-demo-group;x-demo-sub;x-demo-trace/);
    assert.ok(!JSON.stringify([...headers]).includes('test-secret'));
  }
  assert.equal(requests.length, 2);
  assert.equal(scans.mock.callCount(), 2);
});

test('open_orders never exposes denied or malformed REST results to the dashboard', async () => {
  for (const [status, data] of [[403, { orders: [{ id: 'ORD-1099' }] }], [200, { orders: 'invalid' }], [200, { orders: [{ id: 'ORD-1099' }] }]] as const) {
    const handler = createMcpHandler(settings, async (_, init) => Response.json({
      ...data, message: 'internal details', traceId: new Headers(init?.headers).get('x-demo-trace'),
    }, { status }), { accessKeyId: 'test', secretAccessKey: 'test' });
    const response = await handler(event(rpc('open_orders')));
    const { result } = JSON.parse(response.body!);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.doesNotMatch(response.body!, /ORD-1099|internal details|test-secret/);
  }
});

test('agent calls authenticate to MCP, which signs REST calls and fails closed on revoked scope', async t => {
  const { handler, requests } = setup();
  const session = {
    id: 'test-session', csrf: 'test-csrf', sub, group: 'Representatives' as const,
    accessToken: 'test-secret', expiresAt: testIdentity.exp,
  };
  const methods: string[] = [];
  let scope = testIdentity.scope;
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    assert.equal(input.href, settings.resource);
    const headers = Object.fromEntries(new Headers(init.headers));
    assert.equal(headers.authorization, 'Bearer ' + session.accessToken);
    const message = JSON.parse(String(init.body));
    methods.push(message.method);
    const result = await handler(event(message, { client_id: 'web', scope }, headers));
    return new Response(result.body || null, { status: result.statusCode, headers: result.headers as Record<string, string> });
  });
  const read = () => callMcpTool(settings.resource, session, 'get_order', { orderId: 'ORD-1042' });
  const result = await read();
  assert.equal(result.status, 200);
  assert.equal(requests[0].url, settings.ordersUrl + '/orders/ORD-1042');
  assert.equal(requests[0].headers.get('x-demo-trace'), result.traceId);
  assert.equal(requests[0].headers.get('x-demo-sub'), session.sub);
  assert.match(requests[0].headers.get('authorization')!, /^AWS4-HMAC-SHA256 /);
  scope = 'openid';
  await assert.rejects(read(), { code: 'mcp_forbidden', status: 403 });
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/call', 'initialize']);
  assert.equal(requests.length, 1);
});

test('the authorizer claims are mandatory and role, audience, client, lifetime, scope and origin are checked', async () => {
  const { handler, requests } = setup();
  const call = rpc('list_orders');
  const anonymous = event(call);
  Reflect.deleteProperty(anonymous.requestContext, 'authorizer');
  assert.equal((await handler(anonymous)).statusCode, 401);
  for (const bad of [
    { token_use: 'id' }, { client_id: 'unknown' }, { sub: '' }, { aud: 'wrong' }, { iss: 'wrong' },
    { exp: '0' }, { exp: 'NaN' }, { exp: undefined },
  ]) assert.equal((await handler(event(call, bad))).statusCode, 401);
  for (const bad of [
    { scope: 'other' }, { scope: settings.resource + '/invoke-more' }, { 'cognito:groups': '[Representatives Managers]' },
    { 'cognito:groups': ['Managers', 'Representatives'] }, { 'cognito:groups': undefined },
  ]) assert.equal((await handler(event(call, bad))).statusCode, 403);
  assert.equal((await handler(event(call, {}, { origin: 'https://untrusted.example.test' }))).statusCode, 403);
  assert.equal((await handler(event(call, {}, { accept: 'application/json' }))).statusCode, 406);
  assert.equal((await handler(event([call, call]))).statusCode, 400);
  assert.equal(requests.length, 0);
});

test('each call sends only the verified identity, signed route and arguments, with an independently generated trace', async () => {
  const { handler, requests } = setup();
  const orderId = 'ORD-1042';
  const manager = randomUUID();
  const managerClaims = { client_id: 'web', 'cognito:groups': ['Managers'], sub: manager };
  const cases = [
    event(rpc('list_orders')),
    event(rpc('get_order', { orderId })),
    event(rpc('request_refund', { orderId, reason: ' Damaged ' })),
    event(rpc('approve_refund', { orderId })),
    event(rpc('approve_refund', { orderId, confirmationId: 'verified-confirmation' }), managerClaims, { origin: settings.origins[0] }),
  ];
  for (const [index, input] of cases.entries()) {
    const response = await handler(input);
    assert.equal(response.statusCode, 200);
    const result = JSON.parse(response.body!).result;
    assert.equal(result.isError, index === 3);
    const message = JSON.parse(result.content[0].text);
    assert.equal(message.status, index === 3 ? 403 : 200);
    const { headers } = requests[index];
    assert.equal(message.traceId, headers.get('x-demo-trace'));
    assert.equal(message.data.traceId, message.traceId);
    assert.equal(headers.get('x-demo-group'), index === 4 ? 'Managers' : 'Representatives');
    assert.equal(headers.get('x-demo-sub'), index === 4 ? manager : sub);
    assert.match(headers.get('authorization')!, /^AWS4-HMAC-SHA256 .*us-east-1\/execute-api\/aws4_request.*x-demo-group;x-demo-sub;x-demo-trace/);
    assert.ok(!JSON.stringify([...headers]).includes('test-secret'));
  }
  assert.equal(new Set(requests.map(r => r.headers.get('x-demo-trace'))).size, 5);
  assert.deepEqual(requests.map(r => [r.method, new URL(r.url).pathname, r.body]), [
    ['GET', '/orders', undefined], ['GET', '/orders/ORD-1042', undefined],
    ['POST', '/orders/ORD-1042/refund', { reason: 'Damaged' }], ['POST', '/orders/ORD-1042/approve', {}],
    ['POST', '/orders/ORD-1042/approve', { confirmationId: 'verified-confirmation' }],
  ]);
});

test('invalid tool input never reaches the orders API and upstream failures are sanitized', async () => {
  const { handler, requests } = setup();
  for (const bad of [
    rpc('get_order', { orderId: 'ORD-1' }), rpc('list_orders', { role: 'Managers' }),
    rpc('open_orders', { role: 'Managers' }), rpc('open_orders', { orderId: 'ORD-1099' }),
    rpc('request_refund', { orderId: 'ORD-1042', reason: '  ' }),
    rpc('approve_refund', { orderId: 'ORD-1042', confirmationId: 'bad' }),
  ]) {
    const response = JSON.parse((await handler(event(bad))).body!);
    assert.ok(response.result?.isError || response.error);
  }
  assert.equal(requests.length, 0);
  const response = await handler(event(rpc('get_order', { orderId: 'ORD-1000' })));
  assert.ok(!response.body!.includes('internal details'));
  assert.match(response.body!, /ORDERS_UNAVAILABLE/);
});
