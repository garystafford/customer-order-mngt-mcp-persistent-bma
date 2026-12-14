import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { createApp } from '../infra/app';

test('owner, username and project tags cover stacks and taggable resources', () => {
  const expected = { owner: 'customer-orders', username: 'customer-orders', project: 'openai-agents-api-plugin-auth-demo' };
  const assembly = createApp().synth();
  for (const stack of assembly.stacks) {
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(stack.tags[key], value, stack.stackName + ' ' + key);
    }
  }
  const identity = Template.fromJSON(assembly.getStackArtifact('PluginAuthIdentity').template);
  identity.allResourcesProperties('AWS::Cognito::UserPool', { UserPoolTags: expected });

  identity.allResourcesProperties('AWS::ApiGatewayV2::Api', { Tags: expected });

  const web = Template.fromJSON(assembly.getStackByName('PluginAuthWeb').template);
  const runtime = Template.fromJSON(assembly.getStackArtifact('PluginAuthOperations').template);
  runtime.resourceCountIs('AWS::SQS::Queue', 1);
  runtime.hasResourceProperties('AWS::SQS::Queue', { SqsManagedSseEnabled: true, VisibilityTimeout: 1200 });
  runtime.hasResourceProperties('AWS::Lambda::EventSourceMapping', { BatchSize: 1 });
  for (const type of ['AWS::SQS::Queue', 'AWS::Lambda::EventSourceMapping']) {
    for (const [Key, Value] of Object.entries(expected)) {
      runtime.allResourcesProperties(type, { Tags: Match.arrayWith([{ Key, Value }]) });
    }
  }
  for (const type of ['AWS::S3::Bucket', 'AWS::CloudFront::Distribution']) {
    for (const [Key, Value] of Object.entries(expected)) {
      web.allResourcesProperties(type, { Tags: Match.arrayWith([{ Key, Value }]) });
    }
  }
});
