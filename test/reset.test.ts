import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { handler } from '../services/reset';
import { fixtures } from '../services/fixtures';

test('restore the exact fixture set in one assignment-guarded transaction with a new run ID',async t=>{
  process.env.ORDERS_TABLE='demo';
  const original=fixtures('rep','manager');
  const runs=new Set<string>();
  t.mock.method(DynamoDBDocumentClient.prototype,'send',async (cmd:GetCommand|TransactWriteCommand)=>{
    if(cmd instanceof GetCommand) return {Item:{...original[0],refundStatus:'approved',approvedBy:'manager'}};
    const writes=cmd.input.TransactItems!;
    const id=writes[0].Put!.Item!.resetId;
    assert.ok(id);
    runs.add(id);
    assert.deepEqual(writes.map(w=>w.Put!.Item),original.map(row=>({...row,resetId:id})));
    for(const {Put} of writes){
      assert.equal(Put!.TableName,'demo');
      assert.match(Put!.ConditionExpression!,/tenantId = :tenant AND managerSub = :manager AND .*repSub/);
    }
    return {};
  });
  assert.deepEqual(await handler({managerSub:'other'}),{restored:0});
  assert.equal(runs.size,0);
  for(let i=0;i<2;i++) assert.deepEqual(await handler({managerSub:'manager'}),{restored:7});
  assert.equal(runs.size,2);
});
