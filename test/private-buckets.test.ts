import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Stack } from 'aws-cdk-lib';
import { CfnBucket } from 'aws-cdk-lib/aws-s3';
import { createApp } from '../infra/app';

test('all project buckets block public access, including buckets added to new stacks', () => {
  const app = createApp();
  new CfnBucket(new Stack(app, 'TestOnly'), 'AdditionalBucket');
  for (const stack of app.synth().stacks) {
    for (const [id, resource] of Object.entries<any>(stack.template.Resources)) {
      if (resource.Type !== 'AWS::S3::Bucket') continue;
      assert.deepEqual(resource.Properties.PublicAccessBlockConfiguration, {
        BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true,
      }, stack.stackName + '/' + id);
    }
  }
});

test('only the authenticated application reads the allowlisted S3 assets or dispatches the worker and reset functions', () => {
  const app = createApp().synth();
  const resources = app.getStackByName('PluginAuthWeb').template.Resources;
  const [policy] = Object.values<any>(resources).filter(r=>r.Type==='AWS::S3::BucketPolicy');
  assert.ok(policy.Properties.PolicyDocument.Statement.every((s:any)=>s.Effect==='Deny'));
  const operations = app.getStackArtifact('PluginAuthOperations').template.Resources;
  const actions = (name:string) => Object.entries<any>(operations).filter(([,r])=>r.Type==='AWS::IAM::Policy')
    .flatMap(([role,r])=>r.Properties.PolicyDocument.Statement.filter((s:any)=>[s.Action].flat().includes(name))
    .map((statement:any)=>({role,statement})));
  const reads=actions('s3:GetObject');
  assert.equal(reads.length,1);
  assert.match(reads[0].role,/^ApplicationRole/);
  assert.deepEqual(reads[0].statement.Resource.map((r:any)=>r['Fn::Join'][1].at(-1)).sort(),
    ['/app.js','/assistant.js','/favicon.svg','/index.html','/styles.css']);
  const invokes=actions('lambda:InvokeFunction');
  assert.deepEqual(invokes.map(a=>a.role),[reads[0].role,reads[0].role]);
  for (const name of ['Reset','Agent']) {
    assert.ok(invokes.some(a=>JSON.stringify(a.statement.Resource).includes(name)));
  }
  const resetWrites=actions('dynamodb:PutItem').filter(a=>a.role.startsWith('ResetRole'));
  assert.equal(resetWrites.length,1);
  assert.equal(resetWrites[0].statement.Condition['ForAllValues:StringEquals']['dynamodb:LeadingKeys'].length,7);
  assert.equal(actions('secretsmanager:GetSecretValue').length,0);
  const creates=actions('bedrock:CreateOpenAISession');
  assert.equal(creates.length,2);
  assert.ok(creates.every(c=>c.role.startsWith('AgentRole')));
  assert.equal(actions('iam:PassRole').length,1);
  assert.match(actions('iam:PassRole')[0].role,/^SavedAgentManagerRole/);
});
