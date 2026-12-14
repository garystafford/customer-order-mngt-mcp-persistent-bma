import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { handler } from '../services/worker';

test('repeated events cannot start a second agent run',async t=>{
  let attempts = 0;
  t.mock.method(DynamoDBDocumentClient.prototype,'send',async (cmd:UpdateCommand)=>{
    attempts++;
    assert.match(cmd.input.ConditionExpression!,/attribute_not_exists\(startedAt\)/);
    throw new ConditionalCheckFailedException({message:'Already running',$metadata:{}});
  });
  const calls=t.mock.method(globalThis,'fetch',async()=>{throw new Error('Unexpected request');});
  await handler({jobId:randomUUID()});
  assert.equal(attempts,1);
  assert.equal(calls.mock.callCount(),0);
});

test('a missing or replaced session prevents Bedrock and MCP calls and releases only the original lease',async t=>{
  const jobId=randomUUID(),sessionId='session#test';
  const updates:UpdateCommand[]=[];
  const calls=t.mock.method(globalThis,'fetch',async()=>{throw new Error('Unexpected request');});
  t.mock.method(console,'error',()=>{});
  t.mock.method(DynamoDBDocumentClient.prototype,'send',async(cmd:UpdateCommand|GetCommand)=>{
    if(cmd instanceof GetCommand) return {Item:{activeJob:randomUUID(),accessToken:'dummy'}};
    updates.push(cmd);
    return {Attributes:{sessionId,message:'do not repeat this prompt'}};
  });
  await handler({jobId});
  assert.equal(calls.mock.callCount(),0);
  assert.equal(updates[1].input.ExpressionAttributeValues?.[':status'],'failed');
  assert.match(updates[1].input.UpdateExpression!,/REMOVE message/);
  assert.deepEqual(updates[2].input.Key,{id:sessionId});
  assert.equal(updates[2].input.ConditionExpression,'activeJob = :job');
  assert.equal(updates[2].input.ExpressionAttributeValues?.[':job'],jobId);
});
