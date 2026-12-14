import { FetchHttpHandler } from '@smithy/fetch-http-handler';
import { readFileSync } from 'node:fs';
import {
  AdminGetUserCommand, AdminListGroupsForUserCommand, CognitoIdentityProviderClient, DescribeUserPoolCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  ConditionalCheckFailedException, DescribeTableCommand, DynamoDBClient, ListTagsOfResourceCommand,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { config, identities, region } from './identity';
import { fixtures } from '../services/fixtures';

const project = 'openai-agents-api-plugin-auth-demo';
const expected = { project, owner: 'customer-orders', username: 'customer-orders' };

function verifyTags(tags: Record<string, string> | undefined, resource: string) {
  if (Object.entries(expected).some(([key, value]) => tags?.[key] !== value)) {
    throw new Error('Unexpected project or ownership tags on ' + resource);
  }
}

async function main() {
  const outputs = JSON.parse(readFileSync('cdk-outputs-all.json', 'utf8'));
  const TableName = (outputs[project + '-operations'] ?? outputs.PluginAuthOperations)?.OrdersTable;
  if (typeof TableName !== 'string' || !TableName) throw new Error('Missing OrdersTable deployment output');
  const api = new CognitoIdentityProviderClient({ region, requestHandler: new FetchHttpHandler({requestTimeout:35000}) });
  const db = new DynamoDBClient({ region, requestHandler: new FetchHttpHandler({requestTimeout:35000}) });
  const UserPoolId = config.UserPoolId;

  const [{ Table }, { UserPool }] = await Promise.all([
    db.send(new DescribeTableCommand({ TableName })),
    api.send(new DescribeUserPoolCommand({ UserPoolId })),
  ]);
  verifyTags(UserPool?.UserPoolTags, 'Cognito pool');
  if (!Table?.TableArn || Table.TableStatus !== 'ACTIVE' || Table.KeySchema?.length !== 1 ||
      Table.KeySchema[0].AttributeName !== 'id' || Table.KeySchema[0].KeyType !== 'HASH' ||
      Table.TableArn.split(':')[4] !== UserPool?.Arn?.split(':')[4]) {
    throw new Error('Unexpected orders table or account');
  }
  const { Tags } = await db.send(new ListTagsOfResourceCommand({ ResourceArn: Table.TableArn }));
  verifyTags(Object.fromEntries((Tags ?? []).map(tag => [tag.Key, tag.Value])), 'orders table');

  const subjects = new Map<string, string>();
  for (const { email, group } of identities) {
    const user = { UserPoolId, Username: email };
    const [record, membership] = await Promise.all([
      api.send(new AdminGetUserCommand(user)), api.send(new AdminListGroupsForUserCommand(user)),
    ]);
    const sub = record.UserAttributes?.find(x => x.Name === 'sub')?.Value;
    if (!sub || !record.Enabled || record.UserStatus !== 'CONFIRMED' ||
        !record.UserAttributes?.some(x => x.Name === 'email' && x.Value === email) ||
        membership.NextToken || membership.Groups?.length !== 1 || membership.Groups[0].GroupName !== group) {
      throw new Error('Unexpected demo identity for ' + group);
    }
    subjects.set(group, sub);
  }
  const rows = fixtures(subjects.get('Representatives')!, subjects.get('Managers')!);
  console.log('Verified table, pool, ownership tags and distinct demo identities in', region);
  const document = DynamoDBDocumentClient.from(db);
  let added = 0;
  for (const Item of rows) {
    try {
      await document.send(new PutCommand({ TableName, Item, ConditionExpression: 'attribute_not_exists(id)' }));
      added++;
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }
  console.log('Synthetic orders added:', added, 'Existing orders preserved:', rows.length - added);
}

main().catch(error => {
  console.error('Order seed failed', error.name, error.name === 'Error' ? error.message : error.$metadata?.httpStatusCode);
  process.exitCode = 1;
});
