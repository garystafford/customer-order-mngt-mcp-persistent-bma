import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  DynamoDBDocumentClient, GetCommand, ScanCommand, TransactWriteCommand, UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2WithIAMAuthorizer as Event } from 'aws-lambda';
import { fixtures, type Order } from '../services/fixtures';
import { handler } from '../services/orders';

const rep = '00000000-0000-4000-8000-000000000001';
const manager = '00000000-0000-4000-8000-000000000002';
const confirmationId = 'confirmation-for-order-1042';
const accountId = '123456789012';
const trace = 'a52fb8b0-0d76-4542-a1b0-49d9c11a5a52';
const request = (path: string, sub = rep, body?: object) => ({
  version: '2.0', rawPath: path, body: body && JSON.stringify(body), isBase64Encoded: false,
  headers: { 'x-demo-trace': trace, 'x-demo-sub': sub, 'x-demo-group': sub === manager ? 'Managers' : 'Representatives' },
  requestContext: {
    accountId, requestId: 'req-1', http: { method: body ? 'POST' : 'GET' },
    authorizer: { iam: { userArn: 'arn:aws:sts::' + accountId + ':assumed-role/demo-mcp/function' } },
  },
} as unknown as Event);

type Response = { order: Order; orders: Order[]; replayed?: boolean; error?: string; traceId: string };
async function call(event: Event, expected: number): Promise<Response> {
  const response = await handler(event);
  assert.equal(response.statusCode, expected, response.body);
  assert.ok(response.body);
  const payload = JSON.parse(response.body);
  assert.equal(payload.traceId, trace);
  for (const secret of [rep, manager, confirmationId, 'tenantId', 'confirmationHash']) {
    assert.ok(!response.body.includes(secret));
  }
  return payload;
}

function setup(t: TestContext) {
  process.env.MCP_ROLE_NAME = 'demo-mcp';
  process.env.WEB_ROLE_NAME = 'demo-web';
  process.env.ORDERS_TABLE = 'orders';
  process.env.SESSIONS_TABLE = 'sessions';
  const rows = new Map(fixtures(rep, manager).map(row => [row.id, row]));
  const audit: string[] = [];
  t.mock.method(console, 'info', (message: string) => audit.push(message));
  let databaseCalls = 0;
  let approvals = 0;
  let approvedAmount = 45000;
  let expired = false;
  let proofUsed = false;
  const send = async (command: GetCommand | ScanCommand | UpdateCommand | TransactWriteCommand) => {
    databaseCalls++;
    if (command instanceof GetCommand) {
      assert.equal(command.input.ConsistentRead, true);
      return { Item: rows.get(command.input.Key!.id) };
    }
    if (command instanceof ScanCommand) {
      assert.equal(command.input.TableName, 'orders');
      // Intentionally return every assignment to check the handler's second filter.
      return { Items: [...rows.values()] };
    }
    if (command instanceof UpdateCommand) {
      const { Key, ExpressionAttributeValues: vars, ConditionExpression } = command.input;
      assert.match(ConditionExpression!, /refundStatus = :expected/);
      assert.equal(vars![':expected'], 'none');
      const row = rows.get(Key!.id)!;
      Object.assign(row, { refundStatus: 'pending', requestedBy: vars![':sub'], refundReason: vars![':reason'],
        requestedAt: vars![':timestamp'] });
      return { Attributes: row };
    }
    assert.ok(command instanceof TransactWriteCommand);
    const [{ Delete: spend }, { Update: write }] = command.input.TransactItems!;
    assert.equal(spend!.TableName, 'sessions');
    assert.equal(spend!.Key!.id, 'confirm#' + confirmationId);
    assert.match(spend!.ConditionExpression!, /#sub = :sub AND orderId = :id AND amountCents = :amount/);
    assert.match(spend!.ConditionExpression!, /expiresAt > :now AND expiresAt <= :max/);
    assert.equal(write!.TableName, 'orders');
    const condition = spend!.ExpressionAttributeValues!;
    assert.equal(condition[':sub'], manager);
    assert.equal(condition[':id'], 'ORD-1042');
    assert.equal(condition[':max'] - condition[':now'], 120);
    const run=rows.get('ORD-1042')!.resetId;
    if (run) {
      for (const step of [spend!,write!]) {
        assert.match(step.ConditionExpression!, /resetId = :run/);
        assert.equal(step.ExpressionAttributeValues![':run'],run);
      }
    }
    if (run || expired || condition[':amount'] !== approvedAmount || proofUsed) {
      throw Object.assign(new Error(), {
        name: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }],
      });
    }
    const vars = write!.ExpressionAttributeValues!;
    assert.equal(vars[':expected'], 'pending');
    assert.equal(write!.ExpressionAttributeNames!['#assigned'], 'managerSub');
    assert.notEqual(vars[':proof'], confirmationId);
    assert.match(write!.ConditionExpression!, /#assigned = :sub/);
    assert.match(write!.ConditionExpression!, /amountCents = :amount/);
    const row = rows.get(write!.Key!.id)!;
    Object.assign(row, { refundStatus: 'approved', approvedBy: vars[':sub'],
      approvedAt: vars[':timestamp'], confirmationHash: vars[':proof'] });
    approvals++;
    proofUsed = true;
    return {};
  };
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', send);
  return {
    rows, audit, calls: () => databaseCalls, approvals: () => approvals,
    expire: (value: boolean) => { expired = value; }, bindAmount: (cents: number) => { approvedAmount = cents; },
  };
}

test('orders reject unauthenticated or untrusted service callers before reading data', async t => {
  const db = setup(t);
  const event = request('/orders');
  event.requestContext.authorizer.iam.userArn = 'arn:aws:sts::123456789012:assumed-role/other/function';
  await call(event, 403);
  event.requestContext.authorizer.iam.userArn = 'arn:aws:sts::123456789013:assumed-role/demo-mcp/function';
  await call(event, 403);
  event.requestContext.authorizer.iam.userArn = 'arn:aws:sts::123456789013:assumed-role/demo-web/function';
  await call(event, 403);
  const unsigned = request('/orders');
  unsigned.headers.authorization = 'AWS4-HMAC-SHA256 SignedHeaders=host;x-amz-date';
  await call(unsigned, 403);
  unsigned.headers.authorization = 'AWS4-HMAC-SHA256 SignedHeaders=host;x-demo-sub;x-demo-group';
  await call(unsigned, 403);
  const unknown = request('/orders');
  unknown.headers['x-demo-group'] = 'Other';
  await call(unknown, 403);
  await call(request('/orders', ''), 403);
  assert.equal(db.calls(), 0);
});

test('web and MCP callers share assignment, role and confirmation checks', async t => {
  const db = setup(t);
  Object.assign(db.rows.get('ORD-1042')!, { refundStatus: 'pending' });
  for (const role of ['demo-web', 'demo-mcp']) {
    const invoke = (event: Event, status: number) => {
      event.requestContext.authorizer.iam.userArn = 'arn:aws:sts::' + accountId + ':assumed-role/' + role + '/function';
      event.headers.authorization = 'AWS4-HMAC-SHA256 SignedHeaders=host;x-demo-group;x-demo-sub;x-demo-trace';
      return call(event, status);
    };
    await invoke(request('/orders/ORD-1099', rep), 403);
    await invoke(request('/orders/ORD-1099', manager), 200);
    await invoke(request('/orders/ORD-1042/approve', rep, { confirmationId }), 403);
    const denied = await invoke(request('/orders/ORD-1042/approve', manager, {}), 403);
    assert.equal(denied.error, 'CONFIRMATION_REQUIRED');
  }
  assert.equal(db.approvals(), 0);
});

test('orders honor tenant and subject assignment for both list and detail reads', async t => {
  const db = setup(t);
  const representative = await call(request('/orders'), 200);
  assert.equal(representative.orders.length, 6);
  assert.ok(!representative.orders.some(order => order.id === 'ORD-1099'));
  const acme = await call({ ...request('/orders'), queryStringParameters: { customer: 'ACME' } }, 200);
  assert.equal(acme.orders.length, 3);
  const order = await call(request('/orders/ORD-1042'), 200);
  assert.equal(order.order.amountCents, 45000);
  await call(request('/orders/ORD-1099'), 403);
  await call(request('/orders/ORD-1099', manager), 200);
  await call(request('/orders/ORD-9999'), 404);
  db.rows.get('ORD-1042')!.tenantId = 'another-demo';
  await call(request('/orders/ORD-1042', manager), 403);
  assert.ok(!(await call(request('/orders', manager), 200)).orders.some(row => row.id === 'ORD-1042'));
});

test('order writes require a valid reason and an eligible order, with no caller-supplied identity', async t => {
  setup(t);
  for (const body of [{ reason: ' ' }, { reason: 'A'.repeat(241) }, { reason: 'broken', actor: manager }]) {
    await call(request('/orders/ORD-1042/refund', rep, body), 400);
  }
  await call(request('/orders/ORD-1047/refund', rep, { reason: 'broken' }), 409);
  await call(request('/orders/ORD-1099/refund', rep, { reason: 'broken' }), 403);
  await call(request('/orders/ORD-1042/approve', manager, { confirmationId }), 409);
});

test('a representative requests once and only a manager with a current matching confirmation can approve once', async t => {
  const db = setup(t);
  const requestRefund = request('/orders/ORD-1042/refund', rep, { reason: 'Scratch on display' });
  const approve = request('/orders/ORD-1042/approve', manager, { confirmationId });
  const result = await call(requestRefund, 200);
  assert.equal(result.order.refundStatus, 'pending');
  assert.equal(result.replayed, false);
  assert.equal((await call(requestRefund, 200)).replayed, true);
  await call(request('/orders/ORD-1042/refund', rep, { reason: 'new reason' }), 409);
  await call(request('/orders/ORD-1042/approve', rep, { confirmationId }), 403);
  await call(request('/orders/ORD-1042/approve', manager, {}), 403);
  db.expire(true);
  assert.equal((await call(approve, 403)).error, 'CONFIRMATION_REQUIRED');
  db.expire(false);
  db.bindAmount(44999);
  await call(approve, 403);
  assert.equal(db.approvals(), 0);
  db.bindAmount(45000);
  assert.equal((await call(approve, 200)).order.refundStatus, 'approved');
  assert.equal((await call(approve, 200)).replayed, true);
  await call(request('/orders/ORD-1042/approve', manager, { confirmationId: confirmationId + 'another' }), 409);
  assert.equal(db.approvals(), 1);
  for (const secret of [rep, manager, 'Scratch on display', confirmationId]) {
    assert.ok(!db.audit.join(' ').includes(secret));
  }
});

test('an approval proof from before a reset cannot authorize the next run',async t=>{
  const db=setup(t);
  Object.assign(db.rows.get('ORD-1042')!,{refundStatus:'pending',resetId:'new-run'});
  await call(request('/orders/ORD-1042/approve',manager,{confirmationId}),403);
  assert.equal(db.approvals(),0);
});
