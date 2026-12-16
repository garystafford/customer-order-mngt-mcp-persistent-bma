import { mcpResource } from '../services/mcp-config';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { handler } from '../services/worker';

const now = () => Math.floor(Date.now() / 1000);
function harness(t: TestContext) {
  const env = {
    SESSIONS_TABLE: 'offline', CHAT_EXPIRY_QUEUE: 'https://example.test/expiry',
    AWS_ACCESS_KEY_ID: 'OFFLINEKEY', AWS_SECRET_ACCESS_KEY: 'test', AWS_SESSION_TOKEN: 'test',
    BMA_AGENT_ID: 'agent_offline-1',
    MCP_RESOURCE: mcpResource,
  };
  for (const [name, value] of Object.entries(env)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before; });
  }
  const user: Record<string, any> = {
    id: 'session#' + randomUUID(), sub: randomUUID(), chatId: randomUUID(), accessToken: randomUUID(),
    csrf: randomUUID(), group: 'Managers', expiresAt: now() + 540,
  };
  const job: Record<string, any> = { chatId: user.chatId, sessionId: user.id, message: 'Remember this phrase.' };
  const queue: string[] = [], calls: string[] = [], logs: string[] = [];
  const controls = { queueDown: false, loseSession: false };
  const provider = 'session-' + randomUUID();
  let cleanup: Record<string, any> | undefined;
  let turn = 0;
  t.mock.method(console, 'info', (text: string) => logs.push(text));
  t.mock.method(console, 'error', (text: string) => logs.push(text));
  t.mock.method(SQSClient.prototype, 'send', async (cmd: SendMessageCommand) => {
    assert.equal(cmd.input.QueueUrl, env.CHAT_EXPIRY_QUEUE);
    assert.ok(cmd.input.DelaySeconds! >= 530 && cmd.input.DelaySeconds! <= 541);
    assert.match(cmd.input.MessageBody!, /^[0-9a-f-]{36}$/);
    assert.equal(cleanup?.id, 'cleanup#' + cmd.input.MessageBody);
    if (controls.queueDown) throw Error('Queue unavailable');
    queue.push(cmd.input.MessageBody!);
    return {};
  });
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (cmd: any) => {
    const p = cmd.input;
    if (cmd instanceof GetCommand) {
      if (p.Key.id === user.id) return { Item: { ...user } };
      assert.match(p.Key.id, /^cleanup#/);
      return { Item: cleanup?.id === p.Key.id ? cleanup : undefined };
    }
    if (cmd instanceof PutCommand) {
      cleanup = p.Item;
      assert.deepEqual(Object.keys(p.Item).sort(), ['dueAt', 'expiresAt', 'id', 'sessionId']);
      assert.equal(p.Item.sessionId, provider);
      return {};
    }
    if (cmd instanceof DeleteCommand) {
      assert.equal(p.Key.id, cleanup?.id);
      cleanup = undefined;
      return {};
    }
    if (cmd instanceof TransactWriteCommand) {
      const [{Update: login},{Update: reply}] = p.TransactItems;
      assert.equal(p.ClientRequestToken, user.activeJob);
      assert.equal(login.ExpressionAttributeValues[':chat'], user.chatId);
      assert.match(login.ConditionExpression, /activeJob = :job AND chatId = :chat/);
      assert.match(reply.UpdateExpression, /REMOVE message/);
      assert.equal(reply.ExpressionAttributeValues[':done'], 'completed');
      assert.equal(reply.ExpressionAttributeValues[':answer'], 'reply ' + turn);
      user.conversation = login.ExpressionAttributeValues[':cursor'];
      delete user.activeJob;
      return {};
    }
    assert.ok(cmd instanceof UpdateCommand);
    if (p.ReturnValues === 'ALL_NEW') return { Attributes: { ...job } };
    if (p.Key.id === user.id) {
      assert.equal(p.ExpressionAttributeValues[':job'], user.activeJob);
      assert.match(p.UpdateExpression, /chatInterrupted/);
      user.chatInterrupted = true;
      delete user.conversation;
    } else assert.equal(p.ExpressionAttributeValues[':status'], 'failed');
    return {};
  });
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.hostname, 'bedrock.us-east-1.amazonaws.com');
    const route = init.method + ' ' + url.pathname.split('/').pop();
    calls.push(route);
    if (route === 'POST sessions' || route === 'POST events') {
      const body = JSON.parse(String(init.body));
      const expected = {authenticatedGroup:user.group, message:job.message};
      if (route === 'POST sessions') {
        const {input,...config} = body;
        assert.deepEqual(config,{agent_id:env.BMA_AGENT_ID,environment:{type:'none'}});
        assert.deepEqual(JSON.parse(input),expected);
        turn++;
        return Response.json({ id: provider });
      }
      assert.deepEqual(JSON.parse(body.events[0].input[0].content[0].text),expected);
      turn++;
      return new Response(null, { status: 204 });
    }
    if (route === 'GET ' + provider) return Response.json({ status: 'idle' });
    if (route === 'GET items') {
      if (controls.loseSession) user.chatId = randomUUID();
      return Response.json({ data: Array.from({ length: turn }, (_, i) => ({
        type: 'message', role: 'assistant', id: 'reply-' + (turn-i),
        content: [{ text: JSON.stringify({ calls: [], answer: 'reply ' + (turn-i) }) }],
      })) });
    }
    assert.equal(route, 'DELETE ' + provider);
    return new Response(null, { status: 204 });
  });
  async function submit() {
    user.activeJob = randomUUID();
    user.activeJobUntil = now() + 210;
    await handler({ jobId: user.activeJob });
  }
  const expire = () => handler({ Records: [{ eventSource: 'aws:sqs', body: queue[0] }] });
  return { user, job, cleanup: () => cleanup, queue, calls, logs, provider, controls, submit, expire };
}

test('two jobs share a checkpoint, and New chat cleanup is idempotent with delayed delivery', async t => {
  const h = harness(t);
  await h.submit();
  assert.equal(h.user.conversation?.lastReply, 'reply-1');
  h.job.message = 'Repeat that phrase.';
  await h.submit();
  assert.deepEqual(h.user.conversation, { sessionId: h.provider, lastReply: 'reply-2', cleanupId: h.queue[0] });
  assert.deepEqual(h.calls.filter(op => !op.startsWith('GET')), ['POST sessions', 'POST events']);
  assert.equal(h.queue.length, 1);
  for (const secret of [h.provider, h.user.id, h.user.accessToken, h.job.message])
    assert.ok(!JSON.stringify([h.logs, h.queue]).includes(secret));
  await handler({ retireChat: h.queue[0] });
  await h.expire();
  assert.equal(h.calls.filter(op => op.startsWith('DELETE')).length, 1);
  assert.equal(h.cleanup(), undefined);
});

test('expiry works independently of a browser and cannot delete a live session early', async t => {
  const h = harness(t);
  await h.submit();
  await assert.rejects(h.expire(), { code: 'early_delivery' });
  assert.ok(h.cleanup());
  h.cleanup()!.dueAt = now() - 1;
  await h.expire();
  assert.equal(h.calls.at(-1), 'DELETE ' + h.provider);
  assert.equal(h.cleanup(), undefined);
});

test('no checkpoint is retained when scheduling expiry fails', async t => {
  const h = harness(t);
  h.controls.queueDown = true;
  await h.submit();
  assert.equal(h.user.conversation, undefined);
  assert.equal(h.user.chatInterrupted, true);
  assert.equal(h.calls.at(-1), 'DELETE ' + h.provider);
});

test('a replaced conversation cannot publish a late reply', async t => {
  const h = harness(t);
  h.controls.loseSession = true;
  await h.submit();
  assert.equal(h.user.conversation, undefined);
  assert.equal(h.user.chatInterrupted, true);
  assert.ok(h.calls.some(c => c.startsWith('DELETE')));
});
