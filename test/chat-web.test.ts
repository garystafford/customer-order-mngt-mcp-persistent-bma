import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { APIGatewayProxyEventV2 as Event } from 'aws-lambda';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand, DeleteCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { handler, type Session } from '../services/web';

const now = () => Math.floor(Date.now() / 1000);
function setup(t: TestContext) {
  const site = 'https://site.example.test';
  const sid = randomBytes(32).toString('base64url');
  const session: Session = {
    id: 'session#' + sid, sub: randomUUID(), group: 'Managers', accessToken: randomUUID(),
    csrf: randomUUID(), expiresAt: now() + 600, chatId: randomUUID(),
    conversation: { sessionId: randomUUID(), lastReply: randomUUID(), cleanupId: randomUUID() },
  };
  Object.assign(process.env, {
    BMA_AGENT_ID: 'agent_demo', BMA_AGENT_NAME: 'example', BMA_MODEL_ID: 'us.openai.example', SITE_URL: site, LOGIN_URL: 'https://login.example.test', CLIENT_ID: 'demo',
    SESSIONS_TABLE: 'test-sessions', WORKER_NAME: 'test-agent' });
  const job = { id: 'job#' + randomUUID(), sessionId: session.id, chatId: session.chatId,
    expiresAt: session.expiresAt, status: 'completed', answer: 'Previous answer' };
  const calls: unknown[] = [];
  const state = { retired: false, race: false, workerUnavailable: false };
  t.mock.method(LambdaClient.prototype, 'send', async (cmd: InvokeCommand) => {
    assert.equal(cmd.input.FunctionName, 'test-agent');
    assert.equal(cmd.input.InvocationType, 'Event');
    assert.ok(Buffer.isBuffer(cmd.input.Payload));
    calls.push(JSON.parse(cmd.input.Payload.toString()));
    if (state.workerUnavailable) throw Error('unavailable');
    return { StatusCode: 202 };
  });
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (
    cmd: GetCommand | UpdateCommand | DeleteCommand | TransactWriteCommand,
  ) => {
    if (cmd instanceof TransactWriteCommand) {
      const [{ Update }, { Put }] = cmd.input.TransactItems!;
      assert.equal(Update!.Key!.id, session.id);
      assert.equal(Update!.ExpressionAttributeValues![':chat'], session.chatId);
      assert.match(Update!.ConditionExpression!, /chatId = :chat AND attribute_not_exists\(activeJob\)/);
      assert.match(Update!.ConditionExpression!, /chatInterrupted = :clear/);
      assert.equal(Put!.Item!.chatId, session.chatId);
      assert.equal(Put!.Item!.sessionId, session.id);
      assert.equal(Put!.Item!.conversation, undefined);
      return {};
    }
    if (cmd instanceof GetCommand) {
      assert.equal(cmd.input.ConsistentRead, true);
      if (cmd.input.Key!.id === job.id) return { Item: job };
      assert.equal(cmd.input.Key!.id, session.id);
      return { Item: state.retired ? undefined : { ...session } };
    }
    const old = { ...session };
    assert.equal(cmd.input.Key!.id, session.id);
    if (cmd instanceof DeleteCommand) {
      state.retired = true;
    } else {
      const values = cmd.input.ExpressionAttributeValues!;
      assert.match(cmd.input.ConditionExpression!, /expiresAt > :now/);
      if (!session.chatId) {
        assert.match(cmd.input.UpdateExpression!, /if_not_exists\(chatId, :id\)/);
        assert.equal(cmd.input.ReturnValues, 'ALL_NEW');
        session.chatId = values[':id'];
        return { Attributes: { ...session } };
      }
      assert.match(cmd.input.ConditionExpression!, /chatId = :expected/);
      assert.equal(values[':expected'], session.chatId);
      assert.match(cmd.input.ConditionExpression!, /attribute_not_exists\(activeJob\) OR activeJobUntil <= :now/);
      if (state.race) {
        session.chatId = randomUUID();
        throw new ConditionalCheckFailedException({ $metadata: {}, message: 'Concurrent change' });
      }
      assert.match(cmd.input.UpdateExpression!, /REMOVE conversation, chatInterrupted, activeJob, activeJobUntil/);
      session.chatId = values[':next'];
      delete session.conversation;
      delete session.chatInterrupted;
      delete session.activeJob;
      delete session.activeJobUntil;
    }
    assert.equal(cmd.input.ReturnValues, 'ALL_OLD');
    return { Attributes: old };
  });
  const request = (rawPath: string, body?: object, csrf = session.csrf) => handler({
    rawPath, headers: { origin: site, 'x-csrf-token': csrf }, body: JSON.stringify(body),
    cookies: ['__Host-ops-session=' + sid], requestContext: { http: { method: body ? 'POST' : 'GET' } },
  } as unknown as Event);
  return { request, state, session, calls, jobUrl: '/api/chat/' + job.id.slice(4) };
}

test('New chat rotates only the app version, invalidates old jobs and retires the private session', async t => {
  const { request, session, calls, jobUrl } = setup(t);
  const { chatId, conversation, group, csrf, expiresAt } = session;
  assert.deepEqual(JSON.parse((await request('/api/me')).body!), {
    bedrockAgent: { id: 'agent_demo', name: 'example', model: 'us.openai.example' },
    group, csrf, expiresAt, chatId, hasConversation: true, chatInterrupted: false,
  });
  assert.equal((await request(jobUrl)).statusCode, 200);
  const fresh = await request('/api/chat/new', { chatId });
  assert.equal(fresh.statusCode, 200);
  assert.notEqual(session.chatId, chatId);
  assert.deepEqual(JSON.parse(fresh.body!), { chatId: session.chatId, hasConversation: false, chatInterrupted: false });
  assert.deepEqual(calls, [{ retireChat: conversation!.cleanupId }]);
  assert.equal((await request(jobUrl)).statusCode, 404);
  assert.equal((await request('/api/chat', { chatId, message: 'Continue' })).statusCode, 409);
  assert.equal((await request('/api/chat/new', { chatId })).statusCode, 409);
  assert.equal((await request('/api/chat', { chatId: session.chatId, message: 'Hello' })).statusCode, 202);
  assert.equal(calls.length, 2);
});

test('CSRF, malformed requests, foreign versions and live leases prevent chat changes', async t => {
  const { request, session, calls } = setup(t);
  const { chatId } = session;
  for (const path of ['/api/chat', '/api/chat/new']) {
    const payload = path.endsWith('/new') ? {} : { message: 'Hello' };
    assert.equal((await request(path, { ...payload, chatId }, 'wrong')).statusCode, 403);
    for (const extra of [{}, { chatId: 'bad' }, { chatId, sessionId: 'other' }, { chatId, conversation: {} }]) {
      assert.equal((await request(path, { ...payload, ...extra })).statusCode, 400);
    }
    const foreign = await request(path, { ...payload, chatId: randomUUID() });
    assert.equal(foreign.statusCode, 409);
    assert.equal(JSON.parse(foreign.body!).error, 'CHAT_CHANGED');
    session.activeJob = randomUUID();
    session.activeJobUntil = now() + 120;
    assert.equal((await request(path, { ...payload, chatId })).statusCode, 429);
    delete session.activeJob;
    delete session.activeJobUntil;
  }
  assert.deepEqual(calls, []);
});

test('failed and expired turns require New chat before resuming', async t => {
  const { request, session } = setup(t);
  for (const expired of [false, true]) {
    const { chatId } = session;
    if (expired) Object.assign(session, { activeJob: randomUUID(), activeJobUntil: now() - 1 });
    else session.chatInterrupted = true;
    assert.equal(JSON.parse((await request('/api/me')).body!).chatInterrupted, true);
    const response = await request('/api/chat', { chatId, message: 'Continue' });
    assert.equal(response.statusCode, 409);
    assert.equal(JSON.parse(response.body!).error, 'CHAT_INTERRUPTED');
    assert.equal((await request('/api/chat/new', { chatId })).statusCode, 200);
    assert.equal(JSON.parse((await request('/api/me')).body!).chatInterrupted, false);
  }
});

test('a rotation that loses a race cannot retire the newer conversation', async t => {
  const { request, state, session, calls } = setup(t);
  state.race = true;
  const response = await request('/api/chat/new', { chatId: session.chatId });
  assert.equal(response.statusCode, 409);
  assert.equal(JSON.parse(response.body!).error, 'CHAT_CHANGED');
  assert.deepEqual(calls, []);
});

test('logout revokes access even if immediate cleanup cannot be delivered', async t => {
  const { request, state, session, calls } = setup(t);
  state.workerUnavailable = true;
  t.mock.method(console, 'warn', () => {});
  assert.equal((await request('/auth/logout', {})).statusCode, 200);
  assert.deepEqual(calls, [{ retireChat: session.conversation!.cleanupId }]);
  assert.equal((await request('/api/me')).statusCode, 401);
});

test('existing logins receive one conversation version on the first refresh', async t => {
  const { request, session } = setup(t);
  delete session.chatId;
  delete session.conversation;
  const first = JSON.parse((await request('/api/me')).body!);
  assert.match(first.chatId, /^[a-f0-9-]{36}$/);
  assert.equal(first.hasConversation, false);
  assert.equal(JSON.parse((await request('/api/me')).body!).chatId, first.chatId);
});
