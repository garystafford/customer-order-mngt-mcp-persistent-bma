import { createHash } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import type { OrderRequest } from './order-actions';

// One event per signed Orders REST attempt. Never store order IDs, reasons, confirmations or responses.
type Source = 'direct' | 'assistant' | 'plugin' | 'sidebar';
type Operation = OrderRequest['name'] | 'open_orders';
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 1 }));
const windowSeconds = 900;
const owner = (sub: string) => createHash('sha256').update(sub).digest('hex');
const eventSchema = z.object({
  traceId: z.uuid(), timestamp: z.int().positive(), durationMs: z.int().nonnegative(),
  status: z.int().min(100).max(599), source: z.enum(['direct', 'assistant', 'sidebar', 'plugin']),
  tool: z.enum(['list_orders', 'get_order', 'request_refund', 'approve_refund', 'open_orders']),
});

export async function recordCall(sub: string, source: Source, tool: Operation, traceId: string, status: number, durationMs: number) {
  const TableName = process.env.TELEMETRY_TABLE;
  if (!TableName) return;
  const timestamp = Date.now();
  try {
    await db.send(new PutCommand({
      TableName, Item: {
        owner: owner(sub), eventKey: timestamp + '#' + traceId,
        expiresAt: Math.floor(timestamp / 1000) + windowSeconds,
        timestamp, source, tool, durationMs, status, traceId,
      },
    }), { abortSignal: AbortSignal.timeout(800) });
  } catch {
    console.warn('Orders telemetry unavailable');
  }
}

export async function recentEvents(sub: string) {
  const TableName = process.env.TELEMETRY_TABLE;
  if (!TableName) throw new Error('Telemetry is not configured');
  const key = owner(sub);
  const now = Date.now();
  const cutoff = now - windowSeconds * 1000;
  const { Items = [] } = await db.send(new QueryCommand({
    TableName, KeyConditionExpression: '#owner = :owner AND eventKey >= :start',
    ExpressionAttributeNames: { '#owner': 'owner' },
    ExpressionAttributeValues: { ':owner': key, ':start': String(cutoff) },
    Limit: 50, ScanIndexForward: false, ConsistentRead: true,
  }), { abortSignal: AbortSignal.timeout(3000) });
  return Items.flatMap(row => {
    if (row.owner !== key || !(row.expiresAt > now / 1000)) return [];
    const parsed = eventSchema.safeParse(row);
    return parsed.success && parsed.data.timestamp >= cutoff && parsed.data.timestamp <= now ? [parsed.data] : [];
  });
}
