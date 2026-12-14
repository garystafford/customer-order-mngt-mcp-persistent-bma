import assert from 'node:assert/strict';
import { test } from 'node:test';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { IdentityStack, WebStack } from '../infra/stacks';

test('hosted OAuth uses exact callbacks and preserves the Codex public client', () => {
  const callback = 'https://chatgpt.com/connector/oauth/demo-A_1';
  const second = 'https://chatgpt.com/connector/oauth/demo-B_2';
  const stack = (callbacks: string[]) => new IdentityStack(
    new App({ context: { chatGptOAuthCallbacks: callbacks } }), 'Identity',
  );
  Template.fromStack(stack([callback, second, callback])).hasResourceProperties('AWS::Cognito::UserPoolClient', {
    CallbackURLs: [Match.stringLikeRegexp('^http://localhost:3002/callback/[a-zA-Z0-9_-]+$'), callback, second],
    AllowedOAuthScopes: ['openid', { 'Fn::Join': ['', [{ Ref: Match.anyValue() }, '/invoke']] }],
    AllowedOAuthFlows: ['code'], GenerateSecret: false, AccessTokenValidity: 10,
  });
  for (const bad of [callback + '?redirect=bad', 'https://chatgpt.com.evil.test/connector/oauth/demo',
    'https://chatgpt.com/connector/oauth/*', 'http://chatgpt.com/connector/oauth/demo']) {
    assert.throws(() => stack([callback, bad]), /exact ChatGPT OAuth callback/);
  }
});

test('login is invite-only and the local client uses only the code grant', () => {
  const template = Template.fromStack(new IdentityStack(new App(), 'Identity'));
  template.hasResourceProperties('AWS::Cognito::UserPool', {
    AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
  });
  template.hasResourceProperties('AWS::Cognito::UserPoolDomain', { ManagedLoginVersion: 2 });
  template.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', { UseCognitoProvidedValues: true });
  template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
    AllowedOAuthFlows: ['code'], CallbackURLs: ['http://localhost:3000/callback'],
    GenerateSecret: false, AccessTokenValidity: 10,
  });
  template.hasResourceProperties('AWS::Cognito::UserPoolResourceServer', {
    Identifier: { 'Fn::Join': ['', [{ 'Fn::GetAtt': [Match.anyValue(), 'ApiEndpoint'] }, '/mcp']] },
    Scopes: [{ ScopeName: 'invoke' }],
  });
  template.hasResourceProperties('AWS::ApiGatewayV2::Api', { ProtocolType: 'HTTP' });
  template.resourceCountIs('AWS::ApiGatewayV2::Stage', 0);
  template.resourceCountIs('AWS::ApiGatewayV2::Route', 0);
  for (const group of ['Representatives', 'Managers']) {
    template.hasResourceProperties('AWS::Cognito::UserPoolGroup', { GroupName: group });
  }
});

test('the private bucket is only accessible through the session-aware application', () => {
  const template = Template.fromStack(new WebStack(new App(), 'Web'));
  template.hasResourceProperties('AWS::S3::Bucket', {
    WebsiteConfiguration: Match.absent(),
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true,
    },
  });
  template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 0);
  template.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: {
      DefaultCacheBehavior: { ViewerProtocolPolicy: 'https-only', CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad' },
      Origins: [Match.objectLike({
        S3OriginConfig: Match.absent(), CustomOriginConfig: Match.objectLike({ OriginProtocolPolicy: 'https-only' }),
      })],
    },
  });
});
