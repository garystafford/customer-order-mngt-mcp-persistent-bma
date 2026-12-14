import { DynamoDBClient, ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import type { Session } from './web';
import { runAgent } from './agent';
import { ManagedAgentError, type Conversation } from './bedrock';
import { retireChat, scheduleExpiry } from './conversation-expiry';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 2 }));
const now = () => Math.floor(Date.now() / 1000);
const groups = ['Managers', 'Representatives'];
type Event = { jobId: string } | { retireChat: string } | { Records: { body: string; eventSource: string }[] };

export async function handler(event: Event) {
  // Both event paths carry a random lookup key only. Session IDs never come from client input.
  if ('Records' in event) {
    for (const record of event.Records) {
      if (record.eventSource !== 'aws:sqs') throw new Error('Invalid cleanup source');
      await retireChat(db, record.body, true);
    }
    return;
  }
  if ('retireChat' in event) return retireChat(db, event.retireChat);
  const { jobId } = event;
  if (!z.uuidv4().safeParse(jobId).success) return;
  const TableName = process.env.SESSIONS_TABLE!, Key = { id: 'job#' + jobId };
  // Event delivery can repeat. Only the first worker can start this turn.
  const claimed = await db.send(new UpdateCommand({
    TableName, Key, ReturnValues: 'ALL_NEW', UpdateExpression: 'SET startedAt = :now',
    ConditionExpression: 'attribute_not_exists(startedAt) AND #s = :running AND expiresAt > :now',
    ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':now': now(), ':running': 'running' },
  })).catch(err => { if (!(err instanceof ConditionalCheckFailedException)) throw err; });
  const job = claimed?.Attributes;
  if (!job) return;
  const sessionKey = { id: job.sessionId };
  const loadSession = async () => (await db.send(new GetCommand({
    TableName, Key: sessionKey, ConsistentRead: true,
  }))).Item as Session | undefined;
  let cleanupId: string | undefined;
  let step = 'session';
  try {
    const user = await loadSession();
    if (!user || user.activeJob !== jobId || (user.activeJobUntil ?? 0) < now()+180 || !(user.expiresAt > now()+180) ||
        !groups.includes(user.group) || !user.accessToken || !z.uuidv4().safeParse(job.chatId).success ||
        user.chatId !== job.chatId || user.chatInterrupted) throw new Error('Expired');
    const ensureActive = async () => {
      // A tool call always uses the current login, never authority inferred from prior messages.
      const current = await loadSession();
      if (!current || current.activeJob !== jobId || current.chatId !== job.chatId || current.chatInterrupted ||
          (current.activeJobUntil ?? 0) <= now() || !(current.expiresAt > now()) || current.sub !== user.sub ||
          current.group !== user.group || current.accessToken !== user.accessToken) throw new Error('Session ended');
    };
    cleanupId = user.conversation?.cleanupId;
    let next: Conversation | undefined;
    step = 'bedrock';
    const result = await runAgent({
      session: user, message: job.message, orderId: job.orderId, conversation: user.conversation, ensureActive,
      onCreated: async id => { cleanupId = await scheduleExpiry(db, id, user.expiresAt); },
      onComplete: async state => { await ensureActive(); next = state; },
    });
    if (!next || !cleanupId) throw new ManagedAgentError('turn', 'missing_checkpoint');
    step = 'checkpoint';
    // Publish the answer and advance the cursor together. Never expose a completed
    // job before the next turn can safely acquire its lease.
    await db.send(new TransactWriteCommand({
      ClientRequestToken: jobId, TransactItems: [
        { Update: {
          TableName, Key: sessionKey,
          ConditionExpression: 'activeJob = :job AND chatId = :chat AND expiresAt > :now AND activeJobUntil > :now',
          UpdateExpression: 'SET conversation = :cursor REMOVE activeJob, activeJobUntil',
          ExpressionAttributeValues: { ':job': jobId, ':chat': job.chatId, ':now': now(), ':cursor': { ...next, cleanupId } },
        } },
        { Update: {
          TableName, Key, ConditionExpression: '#s = :running AND chatId = :chat AND expiresAt > :now',
          UpdateExpression: 'SET #s = :done, answer = :answer, tools = :tools, traces = :traces REMOVE message',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: {
            ':running': 'running', ':chat': job.chatId, ':now': now(), ':done': 'completed',
            ':answer': result.answer, ':tools': result.tools, ':traces': result.traces,
          },
        } },
      ],
    }));
    console.info(JSON.stringify({ service: 'agent', jobId, resumed: Boolean(user.conversation), traces: result.traces }));
    return;
  } catch (err) {
    // Provider errors can include model input. Keep only bounded diagnostic codes.
    const safe = (s?: string) => s && /^[a-zA-Z0-9_.-]{1,64}$/.test(s) ? s : undefined;
    const detail = err instanceof ManagedAgentError ? { stage: safe(err.stage), code: safe(err.code), status: err.status }
      : { code: err instanceof Error ? safe(err.name) : 'unknown' };
    console.error(JSON.stringify({ service: 'agent', jobId, step, ...detail }));
  }

  // An acknowledgement may have been lost. Never invalidate an already committed answer.
  const failed = await db.send(new UpdateCommand({
    TableName, Key, ConditionExpression: '#s = :running',
    UpdateExpression: 'SET #s = :status REMOVE message',
    ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':status': 'failed', ':running': 'running' },
  })).then(() => true).catch(err => {
    if (err instanceof ConditionalCheckFailedException) return false;
    throw err;
  });
  if (!failed) return;
  await db.send(new UpdateCommand({
    TableName, Key: sessionKey, ConditionExpression: 'activeJob = :job',
    UpdateExpression: 'SET chatInterrupted = :yes REMOVE activeJob, activeJobUntil, conversation',
    ExpressionAttributeValues: { ':job': jobId, ':yes': true },
  })).catch(err => { if (!(err instanceof ConditionalCheckFailedException)) throw err; });
  if (cleanupId) await retireChat(db, cleanupId).catch(() => console.warn('Conversation cleanup deferred until expiry'));
}
