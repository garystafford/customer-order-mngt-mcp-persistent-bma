import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { handler } from '../services/web';
import { createOrdersClient } from '../services/orders-client';

test('only a signed-in account can read its recent call metadata', async t => {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  Object.assign(process.env, { TELEMETRY_TABLE:'activity', SESSIONS_TABLE:'sessions', SITE_URL:'https://test.example' });
  const sub = randomUUID(), sid = 'x'.repeat(43);
  const session = { id:'session#'+sid, sub, group:'Representatives' as const, csrf:'csrf', accessToken:'private', expiresAt:Math.floor(Date.now()/1000)+300 };
  const row: Record<string, any> = {};
  let queries = 0;
  const key = createHash('sha256').update(sub).digest('hex');
  t.mock.method(DynamoDBDocumentClient.prototype, 'send', async (cmd: GetCommand | PutCommand | QueryCommand) => {
    if (cmd instanceof GetCommand) return { Item:cmd.input.Key?.id === session.id ? session : undefined };
    if (cmd instanceof PutCommand) {
      Object.assign(row, cmd.input.Item);
      return {};
    }
    queries++;
    assert.equal(cmd.input.TableName,'activity');
    assert.equal(cmd.input.KeyConditionExpression,'#owner = :owner AND eventKey >= :start');
    assert.equal(cmd.input.ExpressionAttributeValues?.[':owner'], key);
    assert.equal(cmd.input.ScanIndexForward,false);
    assert.equal(cmd.input.Limit,50);
    return { Items: [
      { ...row, unexpected:'private' }, { ...row, owner:'foreign' }, { ...row, expiresAt:1 },
      { ...row, timestamp:Date.now()-901000 }, { ...row, traceId:'not-a-trace' }, { ...row, tool:'private' },
    ] };
  });
  const orders = createOrdersClient({ ordersUrl:'https://orders.example.test', region:'us-east-1' }, 'web',
    async (_,init) => Response.json({ traceId:new Headers(init?.headers).get('x-demo-trace'), message:'private' },{status:403}),
    {accessKeyId:'test',secretAccessKey:'test'});
  const { traceId } = await orders(session, {name:'approve_refund',arguments:{orderId:'ORD-1099',confirmationId:randomUUID()}});
  assert.ok(Number.isInteger(row.durationMs) && row.durationMs >= 0);
  const fields = { timestamp:row.timestamp, durationMs:row.durationMs, status:403, traceId, source:'direct', tool:'approve_refund' };
  assert.deepEqual(row, { ...fields, owner:key, eventKey:row.timestamp+'#'+traceId, expiresAt:Math.floor(row.timestamp/1000)+900 });
  const event: APIGatewayProxyEventV2 = {
    version:'2.0', routeKey:'GET /api/telemetry', isBase64Encoded:false,
    requestContext:{
      accountId:'test', apiId:'test', domainName:'test.example', domainPrefix:'test', requestId:randomUUID(),
      routeKey:'GET /api/telemetry', stage:'$default', time:'test', timeEpoch:Date.now(),
      http:{ method:'GET', path:'/api/telemetry', protocol:'HTTP/2', sourceIp:'127.0.0.1', userAgent:'test' },
    }, rawPath:'/api/telemetry', rawQueryString:'',
    headers:{ cookie:'__Host-ops-session='+sid, 'x-csrf-token':session.csrf },
  };
  assert.equal((await handler({...event,headers:{}})).statusCode,401);
  assert.equal((await handler({...event,rawQueryString:'owner=foreign'})).statusCode,400);
  assert.equal((await handler({...event,headers:{...event.headers,'x-csrf-token':'stale'}})).statusCode,401);
  assert.equal(queries,0);
  const response = await handler(event);
  assert.equal(response.statusCode,200);
  assert.match(String(response.headers?.['cache-control']),/no-store/);
  assert.deepEqual(JSON.parse(response.body!),{ events:[fields] });
  assert.equal(queries,1);
});

test('a failed telemetry write leaves the direct result available', async t => {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env.TELEMETRY_TABLE = 'activity';
  const warn = t.mock.method(console,'warn',()=>{});
  t.mock.method(DynamoDBDocumentClient.prototype,'send',async () => { throw new Error('private'); });
  const orders = createOrdersClient({ ordersUrl:'https://orders.example.test', region:'us-east-1' }, 'web',
    async (_,init) => Response.json({traceId:new Headers(init?.headers).get('x-demo-trace'),orders:[]}),
    {accessKeyId:'test',secretAccessKey:'test'});
  const result = await orders({sub:randomUUID(),group:'Managers'}, {name:'list_orders',arguments:{}});
  assert.equal(result.status,200);
  assert.deepEqual(warn.mock.calls[0].arguments,['Orders telemetry unavailable']);
});
