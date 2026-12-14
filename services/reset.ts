import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { fixtures, tenantId } from './fixtures';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 1 }));

// Only the web Lambda can invoke this function. Never accept records or assignments from the browser.
export async function handler({ managerSub }: { managerSub: string }) {
  const TableName = process.env.ORDERS_TABLE!;
  const { Item } = await db.send(new GetCommand({
    TableName, Key: { id: 'ORD-1042' }, ConsistentRead: true,
  }));
  if (!managerSub || Item?.tenantId !== tenantId || Item.managerSub !== managerSub ||
      typeof Item.repSub !== 'string' || !Item.repSub || Item.repSub === managerSub) {
    return { restored: 0 };
  }
  const resetId = randomUUID();
  const rows = fixtures(Item.repSub, managerSub);
  await db.send(new TransactWriteCommand({
    TransactItems: rows.map(row => ({
      Put: {
        TableName, Item: { ...row, resetId },
        ConditionExpression: 'tenantId = :tenant AND managerSub = :manager AND ' +
          (row.repSub ? 'repSub = :rep' : 'attribute_not_exists(repSub)'),
        ExpressionAttributeValues: {
          ':tenant': tenantId, ':manager': managerSub, ...(row.repSub ? { ':rep': row.repSub } : {}),
        },
      },
    })),
  }));
  console.info(JSON.stringify({ service: 'reset', resetId, restored: rows.length }));
  return { restored: rows.length };
}
