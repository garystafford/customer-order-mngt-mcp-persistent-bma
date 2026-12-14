import { createHash } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient, GetCommand, ScanCommand, TransactWriteCommand, UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2WithIAMAuthorizer as Request, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { tenantId, type Order, type OrderRecord } from './fixtures';
import type { Principal } from './order-actions';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

class Failure extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const forbidden = () => new Failure(403, 'FORBIDDEN', 'You do not have permission for this operation.');
const invalid = () => new Failure(400, 'INVALID_REQUEST', 'Check the request parameters.');
const missing = () => new Failure(404, 'NOT_FOUND', 'Order or route not found.');
const conflict = () => new Failure(409, 'REFUND_CONFLICT', 'The refund state changed. Review the current order.');
const unconfirmed = () => new Failure(403, 'CONFIRMATION_REQUIRED', 'A fresh manager confirmation is required for this refund.');

// API Gateway has verified SigV4. Only the web and MCP Lambda roles may assert an end-user identity.
function principal(event: Request): Principal {
  const iam = event.requestContext.authorizer?.iam;
  const assumed = /^arn:aws:sts::(\d{12}):assumed-role\/([^/]+)\/[^/]+$/.exec(iam?.userArn ?? '');
  if (!assumed || assumed[1] !== event.requestContext.accountId ||
      ![process.env.MCP_ROLE_NAME, process.env.WEB_ROLE_NAME].includes(assumed[2])) {
    throw forbidden();
  }
  const auth = event.headers.authorization;
  if (auth) {
    const signed = /SignedHeaders=([^, ]+)/.exec(auth)?.[1].split(';');
    if (!['x-demo-sub', 'x-demo-group', 'x-demo-trace'].every(key => signed?.includes(key))) throw forbidden();
  }
  const sub = event.headers['x-demo-sub'] ?? '';
  const group = event.headers['x-demo-group'];
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sub) ||
      (group !== 'Representatives' && group !== 'Managers')) throw forbidden();
  return { sub, group };
}

function assignment(user: Principal) {
  return user.group === 'Managers' ? 'managerSub' : 'repSub';
}

function accessible(record: OrderRecord, user: Principal) {
  return record.tenantId === tenantId && record[assignment(user)] === user.sub;
}

// Project explicitly. Assignment subjects and approval proof never leave the business API.
function visible(record: OrderRecord): Order {
  const { id, customer, item, date, amountCents, currency, status, eligible, refundStatus,
    refundReason, requestedAt, approvedAt } = record;
  return { ...(record.resetId ? { resetId: record.resetId } : {}), id, customer, item, date, amountCents, currency, status, eligible, refundStatus,
    refundReason, requestedAt, approvedAt };
}

function textField(value: unknown, max: number): string {
  if (typeof value !== 'string' || /[\x00-\x1F\x7F]/.test(value) || !value.trim() || value.trim().length > max) throw invalid();
  return value.trim();
}

function field(event: Request, key: string): unknown {
  if (event.isBase64Encoded || !event.body || event.body.length > 2048) throw invalid();
  let body;
  try { body = JSON.parse(event.body); } catch { throw invalid(); }
  if (key === 'confirmationId' && body && typeof body === 'object' && !Object.keys(body).length) throw unconfirmed();
  if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !Object.hasOwn(body, key)) throw invalid();
  return body[key];
}

async function listOrders(user: Principal, customer: string) {
  let next: Record<string, unknown> | undefined;
  const orders: Order[] = [];
  // Bounded demo dataset. Apply both tenant and assignment to every page.
  do {
    const page = await db.send(new ScanCommand({
      TableName: process.env.ORDERS_TABLE, ExclusiveStartKey: next, ConsistentRead: true,
      FilterExpression: '#tenant = :tenant AND #assigned = :sub',
      ExpressionAttributeNames: { '#tenant': 'tenantId', '#assigned': assignment(user) },
      ExpressionAttributeValues: { ':tenant': tenantId, ':sub': user.sub },
    }));
    for (const record of (page.Items ?? []) as OrderRecord[]) {
      if (accessible(record, user) && record.customer.toLowerCase().includes(customer)) orders.push(visible(record));
    }
    next = page.LastEvaluatedKey;
  } while (next);
  orders.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
  return { orders };
}

async function getOrder(user: Principal, id: string): Promise<OrderRecord> {
  const { Item } = await db.send(new GetCommand({ TableName: process.env.ORDERS_TABLE, Key: { id }, ConsistentRead: true }));
  const row = Item as OrderRecord | undefined;
  if (!row) throw missing();
  if (!accessible(row, user)) throw forbidden();
  return row;
}

function isReplay(row: OrderRecord, user: Principal, action: 'refund' | 'approve', value: string) {
  return action === 'refund'
    ? row.refundStatus !== 'none' && row.requestedBy === user.sub && row.refundReason === value
    : row.refundStatus === 'approved' && row.approvedBy === user.sub && row.confirmationHash === digest(value);
}

async function writeRefund(user: Principal, row: OrderRecord, action: 'refund' | 'approve', value: string) {
  if (isReplay(row, user, action, value)) return { order: visible(row), replayed: true };
  if (!row.eligible || row.status !== 'Delivered') {
    throw new Failure(409, 'NOT_ELIGIBLE', 'This order is not eligible for a refund.');
  }
  const now = new Date();
  const expected = action === 'refund' ? 'none' : 'pending';
  if (row.refundStatus !== expected) throw conflict();
  // Both the order and the one-time approval must belong to the same demo run.
  const sameRun = row.resetId ? ' AND resetId = :run' : ' AND attribute_not_exists(resetId)';
  const run = row.resetId ? { ':run': row.resetId } : {};
  const update = {
    TableName: process.env.ORDERS_TABLE!, Key: { id: row.id },
    ConditionExpression: '#tenant = :tenant AND #assigned = :sub AND #status = :delivered AND eligible = :yes AND amountCents = :amount AND refundStatus = :expected' + sameRun,
    ExpressionAttributeNames: { '#tenant': 'tenantId', '#assigned': assignment(user), '#status': 'status' },
    ExpressionAttributeValues: {
      ...run, ':tenant': tenantId, ':sub': user.sub, ':amount': row.amountCents, ':delivered': 'Delivered',
      ':yes': true, ':expected': expected, ':timestamp': now.toISOString(),
    },
  };
  try {
    if (action === 'refund') {
      const { Attributes } = await db.send(new UpdateCommand({
        ...update, ReturnValues: 'ALL_NEW',
        UpdateExpression: 'SET refundStatus = :pending, refundReason = :reason, requestedBy = :sub, requestedAt = :timestamp',
        ExpressionAttributeValues: { ...update.ExpressionAttributeValues, ':pending': 'pending', ':reason': value },
      }));
      return { order: visible(Attributes as OrderRecord), replayed: false };
    }

    // The trusted application, outside the model, creates this short-lived authorization.
    // Spending it and approving the order succeed or fail together.
    const seconds = Math.floor(now.getTime() / 1000);
    await db.send(new TransactWriteCommand({
      TransactItems: [
        { Delete: {
          TableName: process.env.SESSIONS_TABLE!, Key: { id: 'confirm#' + value },
          ConditionExpression: '#sub = :sub AND orderId = :id AND amountCents = :amount AND expiresAt > :now AND expiresAt <= :max' + sameRun,
          ExpressionAttributeNames: { '#sub': 'sub' },
          ExpressionAttributeValues: {
            ...run, ':sub': user.sub, ':id': row.id, ':amount': row.amountCents, ':now': seconds, ':max': seconds + 120,
          },
        } },
        { Update: {
          ...update,
          UpdateExpression: 'SET refundStatus = :approved, approvedBy = :sub, approvedAt = :timestamp, confirmationHash = :proof',
          ExpressionAttributeValues: { ...update.ExpressionAttributeValues, ':approved': 'approved', ':proof': digest(value) },
        } },
      ],
    }));
    return { order: visible({ ...row, refundStatus: 'approved', approvedAt: now.toISOString() }), replayed: false };
  } catch (error) {
    if (!(error instanceof Error) ||
        !['ConditionalCheckFailedException', 'TransactionCanceledException'].includes(error.name)) throw error;
    const latest = await getOrder(user, row.id);
    if (isReplay(latest, user, action, value)) return { order: visible(latest), replayed: true };
    if (action === 'approve' && latest.refundStatus === 'pending') {
      const reasons = (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
      if (reasons?.[0]?.Code === 'ConditionalCheckFailed') throw unconfirmed();
    }
    throw conflict();
  }
}

async function route(event: Request, user: Principal, id?: string, action?: string) {
  const method = event.requestContext.http.method;
  const query = event.queryStringParameters ?? {};
  if (method === 'GET' && !action && !id) {
    if (Object.keys(query).some(key => key !== 'customer')) throw invalid();
    return listOrders(user, query.customer === undefined ? '' : textField(query.customer, 80).toLowerCase());
  }
  if (!id || Object.keys(query).length) throw invalid();
  if (method === 'GET' && !action) return { order: visible(await getOrder(user, id)) };
  if (method !== 'POST' || (action !== 'refund' && action !== 'approve')) throw missing();
  if (action === 'approve' && user.group !== 'Managers') throw forbidden();
  const value = action === 'refund' ? textField(field(event, 'reason'), 240) : field(event, 'confirmationId');
  if (typeof value !== 'string' || (action === 'approve' && !/^[A-Za-z0-9_-]{16,160}$/.test(value))) throw invalid();
  return writeRefund(user, await getOrder(user, id), action, value);
}

export async function handler(event: Request): Promise<APIGatewayProxyStructuredResultV2> {
  const trace = event.headers['x-demo-trace'] ?? '';
  const traceId = /^[A-Za-z0-9_-]{1,100}$/.test(trace) ? trace : event.requestContext.requestId;
  const path = /^\/orders(?:\/(ORD-[0-9]{4})(?:\/(refund|approve))?)?$/.exec(event.rawPath);
  let user: Principal | undefined;
  let statusCode = 200;
  let result: Record<string, unknown>;
  try {
    user = principal(event);
    if (!path) throw missing();
    result = await route(event, user, path[1], path[2]);
  } catch (error) {
    const failure = error instanceof Failure ? error : new Failure(500, 'SERVICE_ERROR', 'The orders service is unavailable.');
    statusCode = failure.status;
    result = { error: failure.code, message: failure.message };
    if (statusCode === 500) console.error('Orders request failed', traceId, error instanceof Error ? error.name : 'Unknown');
  }
  console.info(JSON.stringify({
    service: 'orders', traceId, actor: user && digest(user.sub).slice(0, 16), group: user?.group,
    orderId: path?.[1], action: path?.[2] ?? (path?.[1] ? 'get' : 'list'),
    statusCode, replayed: result.replayed, error: result.error,
  }));
  return {
    statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: JSON.stringify({ ...result, traceId }),
  };
}
