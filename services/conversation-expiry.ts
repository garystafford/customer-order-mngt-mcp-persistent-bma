import { randomUUID } from 'node:crypto';
import { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { z } from 'zod';
import { deleteConversation, ManagedAgentError } from './bedrock';

const queue = new SQSClient({ maxAttempts: 2 });
const now = () => Math.floor(Date.now() / 1000);
const key = (id: string) => ({ id: 'cleanup#' + z.uuidv4().parse(id) });

// The login may be removed before the expiry job runs. Keep only the handle
// needed for DELETE, independently of both the login and the transcript.
export async function scheduleExpiry(db: DynamoDBDocumentClient, sessionId: string, expiresAt: number) {
  const delay = expiresAt - now() + 1;
  if (!Number.isSafeInteger(delay) || delay < 1 || delay > 900 || !process.env.CHAT_EXPIRY_QUEUE)
    throw new ManagedAgentError('cleanup', 'invalid_expiry');
  const cleanupId = randomUUID();
  await db.send(new PutCommand({
    TableName: process.env.SESSIONS_TABLE!, ConditionExpression: 'attribute_not_exists(id)',
    Item: { ...key(cleanupId), sessionId, dueAt: expiresAt, expiresAt: expiresAt + 5 * 86400 },
  }));
  // The agent closes the new session on any error, including a failed enqueue.
  await queue.send(new SendMessageCommand({
    QueueUrl: process.env.CHAT_EXPIRY_QUEUE, MessageBody: cleanupId, DelaySeconds: delay,
  }));
  return cleanupId;
}

export async function retireChat(db: DynamoDBDocumentClient, cleanupId: string, atExpiry = false) {
  const TableName = process.env.SESSIONS_TABLE!, Key = key(cleanupId);
  const { Item } = await db.send(new GetCommand({ TableName, Key, ConsistentRead: true }));
  if (!Item) return; // Already deleted by New chat, sign-out, or an earlier delivery.
  if (atExpiry && !(Item.dueAt <= now())) throw new ManagedAgentError('cleanup', 'early_delivery');
  await deleteConversation(Item.sessionId);
  await db.send(new DeleteCommand({ TableName, Key }));
}
