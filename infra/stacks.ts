import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CfnOutput, Duration, Stack, StackProps, Fn } from 'aws-cdk-lib';
import { HttpApi } from 'aws-cdk-lib/aws-apigatewayv2';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as cf from 'aws-cdk-lib/aws-cloudfront';
import { HttpOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export class IdentityStack extends Stack {
  readonly pool: cognito.UserPool;
  readonly endpoint: HttpApi;
  readonly resource: string;
  readonly domain: cognito.UserPoolDomain;
  readonly localClient: cognito.UserPoolClient;
  readonly codexClient: cognito.UserPoolClient;
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);
    const pool = new cognito.UserPool(this, 'Users', {
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
    });
    for (const groupName of ['Representatives', 'Managers']) {
      new cognito.CfnUserPoolGroup(this, groupName, { userPoolId: pool.userPoolId, groupName });
    }
    const domain = pool.addDomain('Login', {
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
      cognitoDomain: { domainPrefix: `plugin-auth-${this.account}-${this.region}` },
    });
    // A separate stack owns the protected route and stage.
    const endpoint = new HttpApi(this, 'McpEndpoint', {
      apiName: 'openai-agents-api-plugin-auth-demo-mcp',
      createDefaultStage: false,
    });
    const resource = endpoint.apiEndpoint + '/mcp';
    new CfnOutput(this, 'McpResource', { value: resource });
    const invoke = new cognito.ResourceServerScope({
      scopeName: 'invoke', scopeDescription: 'Connect to the customer operations MCP server',
    });
    const server = pool.addResourceServer('Mcp', { identifier: resource, userPoolResourceServerName: 'Customer operations MCP', scopes: [invoke] });
    // The local test client must generate a new PKCE verifier and state for every login.
    const client = pool.addClient('LocalTestClient', {
      generateSecret: false,
      preventUserExistenceErrors: true,
      accessTokenValidity: Duration.minutes(10),
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.resourceServer(server, invoke)],
        callbackUrls: ['http://localhost:3000/callback'],
        logoutUrls: ['http://localhost:3000/'],
      },
    });
    // Keep the deployed public client and the Codex loopback login. ChatGPT
    // supplies a separate, exact HTTPS callback for each hosted connection.
    const hostedCallbacks: unknown = this.node.tryGetContext('chatGptOAuthCallbacks') ?? [];
    if (!Array.isArray(hostedCallbacks) || hostedCallbacks.some(value =>
      typeof value !== 'string' || !/^https:\/\/chatgpt\.com\/(?:connector\/oauth\/[a-zA-Z0-9_-]+|connector_platform_oauth_redirect)$/.test(value))) {
      throw new Error('Expected exact ChatGPT OAuth callback URLs');
    }
    const installedResource = JSON.parse(readFileSync('plugin/customer-operations/.mcp.json','utf8')).mcpServers.customer_operations.url as string;
    const callbackId = createHash('sha256').update(installedResource).digest().subarray(0,9).toString('base64url');
    const codexCallback = 'http://localhost:3002/callback/' + callbackId;
    const codexClient = pool.addClient('CodexClient', {
      generateSecret: false, preventUserExistenceErrors: true,
      accessTokenValidity: Duration.minutes(10), refreshTokenValidity: Duration.days(1),
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      oAuth: { flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.resourceServer(server, invoke)],
        callbackUrls: [codexCallback, ...new Set<string>(hostedCallbacks)] },
    });
    const codexBranding = new cognito.CfnManagedLoginBranding(this,'CodexLoginStyle', {
      userPoolId:pool.userPoolId, clientId:codexClient.userPoolClientId, useCognitoProvidedValues:true,
    });
    codexBranding.node.addDependency(domain);
    new CfnOutput(this,'CodexClientId',{value:codexClient.userPoolClientId});
    new CfnOutput(this,'CodexCallbackUrl',{value:codexCallback});
    const branding = new cognito.CfnManagedLoginBranding(this, 'LocalLoginStyle', {
      userPoolId: pool.userPoolId,
      clientId: client.userPoolClientId,
      useCognitoProvidedValues: true,
    });
    branding.node.addDependency(domain);
    this.pool = pool;
    this.endpoint = endpoint;
    this.resource = resource;
    this.domain = domain;
    this.localClient = client;
    this.codexClient = codexClient;
    new CfnOutput(this, 'UserPoolId', { value: pool.userPoolId });
    new CfnOutput(this, 'Issuer', { value: pool.userPoolProviderUrl });
    new CfnOutput(this, 'LoginBaseUrl', { value: domain.baseUrl() });
    new CfnOutput(this, 'LocalClientId', { value: client.userPoolClientId });
  }
}

export class WebStack extends Stack {
  readonly api: HttpApi;
  readonly bucket: s3.Bucket;
  readonly siteUrl: string;
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);
    const bucket = new s3.Bucket(this, 'Site', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
    });
    this.bucket = bucket;
    this.api = new HttpApi(this, 'Application', {
      apiName: 'openai-agents-api-plugin-auth-demo-application', createDefaultStage: false,
    });
    const apiOrigin = new HttpOrigin(Fn.select(2, Fn.split('/', this.api.apiEndpoint)), {
      protocolPolicy: cf.OriginProtocolPolicy.HTTPS_ONLY,
    });
    const dynamic: cf.BehaviorOptions = {
      origin: apiOrigin,
      cachePolicy: cf.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cf.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      allowedMethods: cf.AllowedMethods.ALLOW_ALL,
      viewerProtocolPolicy: cf.ViewerProtocolPolicy.HTTPS_ONLY,
      responseHeadersPolicy: cf.ResponseHeadersPolicy.SECURITY_HEADERS,
    };
    const distribution = new cf.Distribution(this, 'Web', {
      // Every request reaches the session-aware backend. S3 is never directly routable.
      defaultBehavior: dynamic,
    });
    this.siteUrl = `https://${distribution.distributionDomainName}`;
    new CfnOutput(this, 'DistributionId', { value: distribution.distributionId });
    new CfnOutput(this, 'AssetsBucket', { value: bucket.bucketName });
    new CfnOutput(this, 'SiteUrl', { value: `https://${distribution.distributionDomainName}` });
  }
}
