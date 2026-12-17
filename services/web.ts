import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { APIGatewayProxyEventV2 as Event, APIGatewayProxyStructuredResultV2 as Reply } from 'aws-lambda';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import { z } from 'zod';
import { recentEvents } from './telemetry';
import { asset } from './assets';
import { orderId, requestSchema, type OrderRequest, type Principal } from './order-actions';
import { createOrdersClient } from './orders-client';

export type Session = Principal & {
  id: string;
  expiresAt: number; csrf: string; accessToken: string;
  chatId?: string; chatInterrupted?: boolean;
  activeJob?: string; activeJobUntil?: number;
  conversation?: { sessionId: string; lastReply: string; cleanupId: string };
};
export class WebError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
  }
}

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const now = () => Math.floor(Date.now() / 1000);
const random = () => randomBytes(32).toString('base64url');
const SID = '__Host-ops-session', FLOW = '__Host-ops-login';
const cookie = (name: string, value: string, ttl: number) =>
  name + '=' + value + '; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + Math.max(0, ttl);
const noSession = () => new WebError(401, 'AUTH_REQUIRED', 'Sign in to continue.');
const badLogin = () => new WebError(401, 'LOGIN_FAILED', 'Sign-in failed or expired. Start a new sign-in.');
const invalid = () => new WebError(400, 'INVALID_INPUT', 'Check the requested action and inputs.');
const headers = {
  'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
};
export function json(statusCode: number, body: unknown): Reply {
  return { statusCode, headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) };
}
function redirect(location: string, cookies: string[]): Reply {
  return { statusCode: 302, headers: { ...headers, location }, cookies, body: '' };
}
function readCookie(event: Event, name: string) {
  const parts = (event.cookies ?? [event.headers.cookie ?? '']).flatMap(c => c.split(/;\s*/))
    .filter(c => c.startsWith(name + '='));
  const value = parts.length === 1 ? parts[0].slice(name.length + 1) : '';
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}
function env(key: string) {
  const value = process.env[key];
  if (!value) throw new Error('Missing configuration: ' + key);
  return value;
}
function origin(key: string) {
  const target = new URL(env(key));
  if (target.protocol !== 'https:' || target.username || target.password) throw new Error('Invalid HTTPS origin');
  return target.origin;
}
function table() { return env('SESSIONS_TABLE'); }

export async function requireSession(event: Event): Promise<Session> {
  const sid = readCookie(event, SID);
  if (!sid) throw noSession();
  const { Item } = await db.send(new GetCommand({
    TableName: table(), Key: { id: 'session#' + sid }, ConsistentRead: true,
  }));
  if (!Item || !Number.isSafeInteger(Item.expiresAt) || Item.expiresAt <= now() || !Item.sub ||
      !Item.accessToken || !Item.csrf || !['Representatives', 'Managers'].includes(Item.group)) throw noSession();
  if (event.requestContext.http.method !== 'GET' &&
      (event.headers.origin !== origin('SITE_URL') || event.headers['x-csrf-token'] !== Item.csrf)) {
    throw new WebError(403, 'CSRF', 'Refresh the page and try again.');
  }
  return Item as Session;
}

// Carry only an order ID in the browser-bound flow. The OAuth callback stays fixed.
const linkedOrder = (event: Event) => orderId.safeParse(event.queryStringParameters?.order).data;

async function beginLogin(order?: string): Promise<Reply> {
  const state = random(), nonce = random(), verifier = random(), handle = random();
  await db.send(new PutCommand({
    TableName: table(), Item: {
      id: 'login#' + handle, state, nonce, verifier, expiresAt: now() + 300, ...(order ? { order } : {}),
    },
    ConditionExpression: 'attribute_not_exists(id)',
  }));
  const resource = env('MCP_RESOURCE');
  const query = new URLSearchParams({
    response_type: 'code', client_id: env('CLIENT_ID'), redirect_uri: origin('SITE_URL') + '/auth/callback',
    scope: 'openid ' + resource + '/invoke', resource, state, nonce, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });
  return redirect(origin('LOGIN_URL') + '/oauth2/authorize?' + query, [cookie(FLOW, handle, 300)]);
}

function verifiers() {
  const config = { userPoolId: env('USER_POOL_ID'), clientId: env('CLIENT_ID') };
  return {
    access: CognitoJwtVerifier.create({ ...config, tokenUse: 'access', scope: env('MCP_RESOURCE') + '/invoke' }),
    id: CognitoJwtVerifier.create({ ...config, tokenUse: 'id' }),
  };
}
let jwt: ReturnType<typeof verifiers> | undefined;

async function finishLogin(event: Event): Promise<Reply> {
  const handle = readCookie(event, FLOW);
  const { state, code } = event.queryStringParameters ?? {};
  if (!handle || !state || !code) throw badLogin();
  // Consume the transaction atomically, including its browser-bound state and expiration.
  const { Attributes: flow } = await db.send(new DeleteCommand({
    TableName: table(), Key: { id: 'login#' + handle }, ReturnValues: 'ALL_OLD',
    ConditionExpression: '#state = :state AND expiresAt > :now',
    ExpressionAttributeNames: { '#state': 'state' }, ExpressionAttributeValues: { ':state': state, ':now': now() },
  })).catch(error => {
    if (error.name === 'ConditionalCheckFailedException') throw badLogin();
    throw error;
  });
  if (!flow) throw badLogin();
  const site = origin('SITE_URL');
  const response = await fetch(origin('LOGIN_URL') + '/oauth2/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: env('CLIENT_ID'), code,
      code_verifier: flow.verifier, redirect_uri: site + '/auth/callback',
    }),
  });
  if (!response.ok) throw badLogin();
  const tokens = await response.json() as { access_token: string; id_token: string };
  jwt ??= verifiers();
  const [access, identity] = await Promise.all([
    jwt.access.verify(tokens.access_token), jwt.id.verify(tokens.id_token),
  ]).catch(() => { throw badLogin(); });
  const groups = access['cognito:groups'] ?? [];
  if (identity.nonce !== flow.nonce || identity.sub !== access.sub || access.aud !== env('MCP_RESOURCE') ||
      groups.length !== 1 || (groups[0] !== 'Representatives' && groups[0] !== 'Managers')) throw badLogin();
  const previous = readCookie(event, SID);
  if (previous) await endSession('session#' + previous);
  const sid = random();
  const session: Session = {
    id: 'session#' + sid, accessToken: tokens.access_token, csrf: random(), group: groups[0], sub: access.sub,
    expiresAt: Math.min(access.exp, identity.exp), chatId: randomUUID(),
  };
  await db.send(new PutCommand({ TableName: table(), Item: session, ConditionExpression: 'attribute_not_exists(id)' }));
  const order = orderId.safeParse(flow.order).data;
  return redirect(site + '/' + (order ? '#order=' + order : ''), [
    cookie(FLOW, '', 0), cookie(SID, sid, session.expiresAt - now()),
  ]);
}

// Invalidate access first. The worker's delayed cleanup also covers a lost invocation.
async function retireChat(cleanupId?: string) {
  if (!cleanupId) return;
  try {
    const result = await worker.send(new InvokeCommand({
      FunctionName: env('WORKER_NAME'), InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({ retireChat: cleanupId })),
    }), { abortSignal: AbortSignal.timeout(3000) });
    if (result.StatusCode === 202) return;
  } catch { /* No request content or provider handles in logs. */ }
  console.warn('Immediate chat cleanup unavailable. The expiry task will retry.');
}

async function endSession(id: string) {
  const { Attributes } = await db.send(new DeleteCommand({
    TableName: table(), Key: { id }, ReturnValues: 'ALL_OLD',
  }));
  await retireChat(Attributes?.conversation?.cleanupId);
}

async function logout(session: Session): Promise<Reply> {
  await endSession(session.id);
  const query = new URLSearchParams({ client_id: env('CLIENT_ID'), logout_uri: origin('SITE_URL') + '/auth/signed-out' });
  return { ...json(200, { url: origin('LOGIN_URL') + '/logout?' + query }), cookies: [cookie(SID, '', 0), cookie(FLOW, '', 0)] };
}

function signedOut(): Reply {
  const style = 'body{font:16px/1.5 system-ui;color:#142e2d;background:#f8faf9;margin:0;display:grid;place-items:center;min-height:100vh;text-align:center}h1{letter-spacing:-.04em;margin:.4em 0 1em}a{display:inline-block;color:white;background:#086b5e;border-radius:8px;padding:.65em 1.2em;text-decoration:none}';
  const hash = createHash('sha256').update(style).digest('base64');
  return {
    statusCode: 200,
    headers: {
      ...headers, 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    },
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <title>Signed out · Customer Order Management</title><style>${style}</style></head><body>
      <main>Customer Order Management<h1>You’re signed out.</h1><a href="/auth/login">Sign in again</a></main></body></html>`,
  };
}

// The web action adapter signs REST calls with the identity from the verified OAuth session.
function directOrder(session: Session, request: OrderRequest) {
  if (session.expiresAt <= now()) throw noSession();
  const orders = createOrdersClient({ ordersUrl: env('ORDERS_URL'), region: env('AWS_REGION') }, 'web');
  return orders({ sub: session.sub, group: session.group }, request);
}

function readBody(event: Event, limit = 4096) {
  const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : event.body ?? '';
  if (Buffer.byteLength(body) > limit) throw invalid();
  try { return JSON.parse(body) as unknown; } catch { throw invalid(); }
}

async function resetDemo(session: Session, event: Event) {
  if (session.group !== 'Managers') throw new WebError(403, 'MANAGER_REQUIRED', 'Only a manager can reset this demo.');
  if (!z.strictObject({ confirm: z.literal('RESET') }).safeParse(readBody(event)).success) throw invalid();
  if ((session.activeJobUntil ?? 0) > now()) throw new WebError(409, 'BUSY', 'Wait for your assistant request to finish.');
  if (!session.chatId) throw changed();
  // Reserve the same per-login lease used by chat. No turn can begin with pre-reset context
  // while the fixtures are being replaced. A lost reset acknowledgement requires a fresh chat.
  const owner = 'reset#' + randomUUID();
  await db.send(new UpdateCommand({
    TableName: table(), Key: { id: session.id },
    ConditionExpression: 'expiresAt > :now AND chatId = :expected AND (attribute_not_exists(activeJob) OR activeJobUntil <= :now)',
    UpdateExpression: 'SET activeJob = :owner, activeJobUntil = :until',
    ExpressionAttributeValues: { ':now': now(), ':expected': session.chatId, ':owner': owner, ':until': now() + 30 },
  })).catch(error => {
    if (error.name === 'ConditionalCheckFailedException') throw changed();
    throw error;
  });
  const result = await worker.send(new InvokeCommand({
    FunctionName: env('RESET_NAME'), InvocationType: 'RequestResponse',
    Payload: Buffer.from(JSON.stringify({ managerSub: session.sub })),
  }));
  if (result.StatusCode !== 200 || result.FunctionError || !result.Payload)
    throw new WebError(503, 'RESET_FAILED', 'Could not verify the reset. Refresh to check order status.');
  const { restored } = JSON.parse(Buffer.from(result.Payload).toString());
  if (!Number.isSafeInteger(restored) || restored < 1)
    throw new WebError(403, 'RESET_DENIED', 'No matching demo assignments.');
  await rotateChat(session, session.chatId, owner);
  return json(200, { restored });
}

async function confirm(session: Session, event: Event) {
  if (session.group !== 'Managers') throw new WebError(403, 'MANAGER_REQUIRED', 'Only a manager can confirm a refund.');
  const body = z.strictObject({ orderId, resetId: z.uuid().optional(), amountCents: z.number().int().positive() }).safeParse(readBody(event));
  if (!body.success) throw invalid();
  const result = await directOrder(session, { name: 'get_order', arguments: { orderId: body.data.orderId } });
  const order = result.data.order;
  if (result.isError || !order || order.id !== body.data.orderId ||
      order.refundStatus !== 'pending' || order.resetId !== body.data.resetId || order.amountCents !== body.data.amountCents) {
    throw new WebError(409, 'STALE_ORDER', 'Refresh the order and review the pending refund amount.');
  }
  const confirmationId = randomUUID(), expiresAt = Math.min(now() + 120, session.expiresAt);
  if (expiresAt <= now()) throw noSession();
  await db.send(new PutCommand({
    TableName: table(), ConditionExpression: 'attribute_not_exists(id)',
    Item: { ...(order.resetId ? { resetId: order.resetId } : {}), id: 'confirm#' + confirmationId, sub: session.sub, orderId: order.id, amountCents: order.amountCents, expiresAt },
  }));
  return json(200, { confirmationId, expiresAt });
}

const worker = new LambdaClient({ maxAttempts: 1 });
const lease = 210;
const jobSchema = z.strictObject({
  chatId: z.uuidv4(),
  message: z.string().trim().min(1).max(1500).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+$/),
  orderId: orderId.optional(),
});
const busy = () => new WebError(429, 'CHAT_BUSY', 'Wait for the current request to finish.');
const missingJob = () => new WebError(404, 'JOB_NOT_FOUND', 'Request not found.');

// The public ID detects stale tabs. Only the server can select a Bedrock session.
const changed = () => new WebError(409, 'CHAT_CHANGED', 'The conversation changed. Refresh the page.');
const interrupted = () => new WebError(409, 'CHAT_INTERRUPTED', 'Start a new chat before sending another message.');
function chatInterrupted(session: Session) {
  return session.chatInterrupted === true || Boolean(session.activeJob && (session.activeJobUntil ?? 0) <= now());
}
function checkChat(session: Session, chatId: string, allowInterrupted = false) {
  if (chatId !== session.chatId) throw changed();
  if ((session.activeJobUntil ?? 0) > now()) throw busy();
  if (!allowInterrupted && chatInterrupted(session)) throw interrupted();
}

async function me(session: Session) {
  // Existing logins may have been issued before chat IDs were added. Concurrent tabs share the winner.
  if (!session.chatId) {
    const { Attributes } = await db.send(new UpdateCommand({
      TableName: table(), Key: { id: session.id }, ReturnValues: 'ALL_NEW',
      ConditionExpression: 'expiresAt > :now',
      UpdateExpression: 'SET chatId = if_not_exists(chatId, :id)',
      ExpressionAttributeValues: { ':now': now(), ':id': randomUUID() },
    })).catch(error => {
      if (error.name === 'ConditionalCheckFailedException') throw noSession();
      throw error;
    });
    if (!Attributes?.chatId) throw noSession();
    session = Attributes as Session;
  }
  return json(200, {
    group: session.group, expiresAt: session.expiresAt, csrf: session.csrf,
    bedrockAgent: { name: process.env.BMA_AGENT_NAME, id: process.env.BMA_AGENT_ID, model: process.env.BMA_MODEL_ID },
    chatId: session.chatId, hasConversation: Boolean(session.conversation), chatInterrupted: chatInterrupted(session),
  });
}

async function rotateChat(session: Session, expectedId: string, resetJob?: string) {
  if (!resetJob) checkChat(session, expectedId, true);
  const chatId = randomUUID();
  const { Attributes } = await db.send(new UpdateCommand({
    TableName: table(), Key: { id: session.id }, ReturnValues: 'ALL_OLD',
    ConditionExpression: 'expiresAt > :now AND chatId = :expected AND ' +
      (resetJob ? 'activeJob = :owner' : '(attribute_not_exists(activeJob) OR activeJobUntil <= :now)'),
    UpdateExpression: 'SET chatId = :next REMOVE conversation, chatInterrupted, activeJob, activeJobUntil',
    ExpressionAttributeValues: {
      ':now': now(), ':expected': expectedId, ':next': chatId, ...(resetJob ? { ':owner': resetJob } : {}),
    },
  })).catch(async error => {
    if (error.name !== 'ConditionalCheckFailedException') throw error;
    // Another tab may have submitted a message, signed out or already rotated this chat.
    const { Item } = await db.send(new GetCommand({
      TableName: table(), Key: { id: session.id }, ConsistentRead: true,
    }));
    if (!Item || Item.expiresAt <= now()) throw noSession();
    checkChat(Item as Session, expectedId, true);
    throw busy();
  });
  await retireChat(Attributes?.conversation?.cleanupId);
  return chatId;
}

async function newChat(session: Session, event: Event) {
  const input = z.strictObject({ chatId: z.uuidv4() }).safeParse(readBody(event));
  if (!input.success) throw invalid();
  const chatId = await rotateChat(session, input.data.chatId);
  return json(200, { chatId, hasConversation: false, chatInterrupted: false });
}

async function enqueue(session: Session, event: Event): Promise<Reply> {
  const input = jobSchema.safeParse(readBody(event, 8192));
  if (!input.success) throw new WebError(400, 'INVALID_MESSAGE', 'Enter a message of up to 1,500 characters.');
  checkChat(session, input.data.chatId);
  const createdAt = now();
  const until = createdAt + lease;
  if (session.expiresAt <= until) throw noSession();
  const FunctionName = env('WORKER_NAME');
  const TableName = table();
  const jobId = randomUUID();
  const item = {
    id: 'job#' + jobId, sessionId: session.id, status: 'running',
    createdAt, expiresAt: session.expiresAt, ...input.data,
  };
  // Claim the session and write the job atomically. Never recreate a logged-out session.
  try {
    await db.send(new TransactWriteCommand({ TransactItems: [
      { Update: {
        TableName, Key: { id: session.id },
        ConditionExpression: 'expiresAt > :until AND chatId = :chat AND attribute_not_exists(activeJob) AND ' +
          '(attribute_not_exists(chatInterrupted) OR chatInterrupted = :clear)',
        UpdateExpression: 'SET activeJob = :job, activeJobUntil = :until',
        ExpressionAttributeValues: { ':job': jobId, ':until': until, ':chat': input.data.chatId, ':clear': false },
      } },
      { Put: { TableName, Item: item, ConditionExpression: 'attribute_not_exists(id)' } },
    ] }));
  } catch (error) {
    if (error instanceof TransactionCanceledException &&
        ['ConditionalCheckFailed', 'TransactionConflict'].includes(error.CancellationReasons?.[0]?.Code ?? '')) {
      checkChat(await requireSession(event), input.data.chatId);
      throw busy();
    }
    throw error;
  }

  try {
    const response = await worker.send(new InvokeCommand({
      FunctionName, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ jobId })),
    }), { abortSignal: AbortSignal.timeout(8000) });
    if (response.StatusCode !== 202) throw new Error('Not accepted');
  } catch {
    // Roll back only before a worker has claimed the job. An acknowledgement can be lost.
    await db.send(new TransactWriteCommand({ TransactItems: [
      { Update: {
        TableName, Key: { id: session.id }, ConditionExpression: 'activeJob = :job',
        UpdateExpression: 'REMOVE activeJob, activeJobUntil',
        ExpressionAttributeValues: { ':job': jobId },
      } },
      { Delete: {
        TableName, Key: { id: item.id }, ConditionExpression: '#status = :running AND attribute_not_exists(startedAt)',
        ExpressionAttributeNames: { '#status': 'status' }, ExpressionAttributeValues: { ':running': 'running' },
      } },
    ] })).catch(() => { /* Lease and job expire independently if cleanup races the worker. */ });
    throw new WebError(503, 'CHAT_UNAVAILABLE', 'The assistant is unavailable.');
  }
  return json(202, { jobId });
}

const toolName = z.string().regex(/^[a-z0-9._-]{1,110}$/i);
const trace = z.object({
  tool: toolName, status: z.number().int().min(100).max(599).optional(),
  traceId: z.string().regex(/^[a-zA-Z0-9_=-]{1,100}$/).optional(),
});

async function poll(session: Session, jobId: string): Promise<Reply> {
  if (!z.uuidv4().safeParse(jobId).success) throw missingJob();
  const { Item: job } = await db.send(new GetCommand({
    TableName: table(), Key: { id: 'job#' + jobId }, ConsistentRead: true,
  }));
  if (!job || !session.chatId || job.chatId !== session.chatId || job.sessionId !== session.id ||
      !Number.isSafeInteger(job.expiresAt) || job.expiresAt <= now()) {
    throw missingJob();
  }
  if (job.status === 'running' && job.createdAt + lease > now()) return json(200, { status: 'running' });
  // Never forward raw prompts, worker exceptions, argument objects or session attributes.
  const tools = z.array(toolName).safeParse(job.tools).data?.slice(0, 24);
  const traces = z.array(trace).safeParse(job.traces).data?.slice(0, 24);
  if (job.status !== 'completed' || typeof job.answer !== 'string') {
    return json(200, { status: 'failed', chatInterrupted: true, error: 'The assistant could not finish this request.', tools, traces });
  }
  let answer = job.answer;
  for (const secret of [session.accessToken, session.csrf, session.id.slice('session#'.length), session.sub]) {
    answer = answer.replaceAll(secret, '[redacted]');
  }
  return json(200, { status: 'completed', answer: answer.slice(0, 16000), tools, traces });
}

export async function handler(event: Event): Promise<Reply> {
  const route = event.requestContext.http.method + ' ' + event.rawPath;
  try {
    if (route === 'GET /auth/login') return await beginLogin(linkedOrder(event));
    if (route === 'GET /auth/callback') return await finishLogin(event);
    if (route === 'GET /auth/signed-out') return signedOut();
    const session = await requireSession(event);
    if (route.startsWith('GET /api/chat/')) return await poll(session, event.rawPath.slice('/api/chat/'.length));
    switch (route) {
      case 'GET /':
      case 'GET /index.html':
      case 'GET /favicon.svg':
      case 'GET /styles.css':
      case 'GET /app.js':
      case 'GET /assistant.js':
        return await asset(event.rawPath);
      case 'POST /api/chat':
        return await enqueue(session, event);
      case 'POST /api/chat/new':
        return await newChat(session, event);
      case 'GET /api/telemetry': {
        if (event.rawQueryString) throw invalid();
        // A second tab may have replaced the cookie since this page signed in.
        if (event.headers['x-csrf-token'] !== session.csrf) throw noSession();
        const events = await recentEvents(session.sub);
        if (session.expiresAt <= now()) throw noSession();
        return json(200, { events });
      }
      case 'GET /api/me':
        return await me(session);
      case 'POST /auth/logout':
        return await logout(session);
      case 'POST /api/reset': return await resetDemo(session, event);
      case 'POST /api/confirm':
        return await confirm(session, event);
      case 'POST /api/tool': {
        const request = requestSchema.safeParse(readBody(event));
        if (!request.success) throw invalid();
        return json(200, await directOrder(session, request.data));
      }
      default: return json(404, { error: 'NOT_FOUND', message: 'Unknown endpoint.' });
    }
  } catch (error) {
    if (error instanceof WebError && error.code === 'AUTH_REQUIRED' && (route === 'GET /' || route === 'GET /index.html')) {
      const order = linkedOrder(event);
      return redirect(order ? '/auth/login?order=' + order : '/auth/login', []);
    }
    if (error instanceof WebError) return json(error.statusCode, { error: error.code, message: error.message });
    console.error(JSON.stringify({ service: 'web', requestId: event.requestContext.requestId, failure: 'request_failed' }));
    return json(500, { error: 'SERVICE_UNAVAILABLE', message: 'The request could not be completed.' });
  }
}
