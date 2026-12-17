import { fixtures } from '../services/fixtures';
import { bindManagedAgent } from './bedrock';
import { CfnOutput, Duration, Stack, StackProps, RemovalPolicy } from 'aws-cdk-lib';
import * as api from 'aws-cdk-lib/aws-apigatewayv2';
import * as dynamo from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { Construct } from 'constructs';
import { IdentityStack, WebStack } from './stacks';

export class OperationsStack extends Stack {
  // A stack-specific CDK command can otherwise leave a project-root ZIP source
  // in a sibling asset manifest. Always stage the esbuild output for our Lambdas.
  override get bundlingRequired(): boolean { return true; }

  constructor(scope: Construct, id: string, props: StackProps & { identity: IdentityStack; web: WebStack }) {
    super(scope, id, props);
    const { identity, web } = props;
    const table = (name: string, ttl?: string) => new dynamo.Table(this, name, {
      partitionKey: {name:'id', type:dynamo.AttributeType.STRING}, billingMode: dynamo.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: ttl, removalPolicy: RemovalPolicy.RETAIN,
    });
    const orders = table('Orders');
    const sessions = table('Sessions', 'expiresAt');
    const telemetry = new dynamo.Table(this, 'Telemetry', {
      partitionKey: { name: 'owner', type: dynamo.AttributeType.STRING },
      sortKey: { name: 'eventKey', type: dynamo.AttributeType.STRING },
      billingMode: dynamo.BillingMode.PAY_PER_REQUEST,
      encryption: dynamo.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: 'expiresAt',
    });
    const ordersApi = new api.HttpApi(this, 'OrdersApi', {
      apiName: 'openai-agents-api-plugin-auth-demo-orders', createDefaultStage: false,
    });
    const invokeScope = identity.resource + '/invoke';
    const webClient = new cognito.CfnUserPoolClient(this, 'WebClient', {
      userPoolId: identity.pool.userPoolId, generateSecret: false, clientName:'Customer Order Management',
      allowedOAuthFlowsUserPoolClient: true, allowedOAuthFlows: ['code'],
      accessTokenValidity: 10, tokenValidityUnits: {accessToken:'minutes'},
      preventUserExistenceErrors: 'ENABLED', supportedIdentityProviders: ['COGNITO'],
      allowedOAuthScopes: ['openid', invokeScope],
      callbackUrLs: [web.siteUrl+'/auth/callback'], logoutUrLs:[web.siteUrl+'/auth/signed-out'],
    });
    new cognito.CfnManagedLoginBranding(this,'WebLoginStyle',{
      userPoolId:identity.pool.userPoolId,clientId:webClient.ref,useCognitoProvidedValues:true,
    });
    const fn = (name:string, entry:string, environment: Record<string,string>, timeout=22) => {
      const group = new logs.LogGroup(this,name+'LogGroup',{retention:logs.RetentionDays.ONE_WEEK});
      const role = new iam.Role(this,name+'Role',{assumedBy:new iam.ServicePrincipal('lambda.amazonaws.com')});
      group.grantWrite(role);
      return new NodejsFunction(this,name,{
        role, entry: 'services/'+entry+'.ts', handler:'handler', runtime:lambda.Runtime.NODEJS_24_X,
        timeout:Duration.seconds(timeout), memorySize:512, logGroup:group,environment,
        bundling:{
          target:'node24',bundleAwsSDK:true,minify:true,sourceMap:false,
          commandHooks: entry === 'mcp' ? {
            beforeBundling: () => [], beforeInstall: () => [],
            afterBundling: (input, output) => [`node "${input}/sidebar/build.mjs" "${output}"`],
          } : undefined,
        },
      });
    };
    const mcp = fn('Mcp','mcp',{
      ISSUER:identity.pool.userPoolProviderUrl, MCP_RESOURCE:identity.resource,
      WEB_CLIENT_ID:webClient.ref, TELEMETRY_TABLE:telemetry.tableName,
      CLIENT_IDS:identity.localClient.userPoolClientId+','+identity.codexClient.userPoolClientId+','+webClient.ref,
      ORDERS_URL:ordersApi.apiEndpoint, ORDERS_WEB_ORIGIN:web.siteUrl,
    });
    const business = fn('Business','orders',{
      ORDERS_TABLE:orders.tableName,SESSIONS_TABLE:sessions.tableName,MCP_ROLE_NAME:mcp.role!.roleName,
    },12);
    const worker = fn('Agent','worker',{SESSIONS_TABLE:sessions.tableName,MCP_RESOURCE:identity.resource},200);
    const agentDisplay=bindManagedAgent(this,worker,sessions.tableArn);
    worker.addToRolePolicy(new iam.PolicyStatement({
      actions:['dynamodb:GetItem','dynamodb:UpdateItem'], resources:[sessions.tableArn],
      conditions:{'ForAllValues:StringLike':{'dynamodb:LeadingKeys':['job#*','session#*']}},
    }));
    const reset = fn('Reset','reset',{ ORDERS_TABLE:orders.tableName },12);
    reset.addToRolePolicy(new iam.PolicyStatement({
      actions:['dynamodb:GetItem','dynamodb:PutItem'], resources:[orders.tableArn],
      conditions:{'ForAllValues:StringEquals':{'dynamodb:LeadingKeys':fixtures('rep','manager').map(row=>row.id)}},
    }));
    const backend = fn('Application','web',{
      TELEMETRY_TABLE:telemetry.tableName,
      SESSIONS_TABLE:sessions.tableName, MCP_RESOURCE:identity.resource, SITE_URL:web.siteUrl, ORDERS_URL:ordersApi.apiEndpoint,
      ASSETS_BUCKET:web.bucket.bucketName,WORKER_NAME:worker.functionName,...agentDisplay,RESET_NAME:reset.functionName,
      CLIENT_ID:webClient.ref,USER_POOL_ID:identity.pool.userPoolId,LOGIN_URL:identity.domain.baseUrl(),
    },28);
    business.addEnvironment('WEB_ROLE_NAME',backend.role!.roleName);
    backend.node.addDependency(business);
    worker.grantInvoke(backend);
    reset.grantInvoke(backend);
    backend.addToRolePolicy(new iam.PolicyStatement({
      actions:['s3:GetObject'],
      resources:['index.html','styles.css','app.js','assistant.js','favicon.svg'].map(key=>web.bucket.arnForObjects(key)),
    }));
    orders.grant(business, 'dynamodb:GetItem','dynamodb:Scan','dynamodb:UpdateItem');
    business.addToRolePolicy(new iam.PolicyStatement({
      actions:['dynamodb:DeleteItem'], resources:[sessions.tableArn],
      conditions:{'ForAllValues:StringLike':{'dynamodb:LeadingKeys':['confirm#*']}},
    }));
    telemetry.grant(mcp, 'dynamodb:PutItem');
    telemetry.grant(backend, 'dynamodb:PutItem', 'dynamodb:Query');
    sessions.grant(backend, 'dynamodb:GetItem','dynamodb:PutItem','dynamodb:UpdateItem','dynamodb:DeleteItem');
    const apiArn=(apiId:string)=>`arn:${this.partition}:execute-api:${this.region}:${this.account}:${apiId}`;
    for (const caller of [mcp,backend]) caller.addToRolePolicy(new iam.PolicyStatement({
      actions:['execute-api:Invoke'],
      resources:['GET/orders','GET/orders/*','POST/orders/*/refund','POST/orders/*/approve']
        .map(path=>apiArn(ordersApi.apiId)+'/$default/'+path),
    }));

    const jwt = new api.CfnAuthorizer(this,'McpJwt',{
      apiId:identity.endpoint.apiId, name:'Cognito',authorizerType:'JWT',
      identitySource:['$request.header.Authorization'],
      jwtConfiguration:{audience:[identity.resource],issuer:identity.pool.userPoolProviderUrl},
    });
    function attach(parent:OperationsStack,name:string,apiId:string,handler:lambda.IFunction,paths:string[],auth:string) {
      const integration = new api.CfnIntegration(parent,name+'Integration',{
        apiId, integrationType:'AWS_PROXY', integrationUri:handler.functionArn,
        payloadFormatVersion:'2.0',integrationMethod:'POST',timeoutInMillis:29000,
      });
      const permission = new lambda.CfnPermission(parent,name+'Permission',{
        functionName:handler.functionName,action:'lambda:InvokeFunction',principal:'apigateway.amazonaws.com',
        sourceArn:apiArn(apiId)+'/$default/*/*',sourceAccount:parent.account,
      });
      const stage=new api.CfnStage(parent,name+'Stage',{
        apiId,stageName:'$default',autoDeploy:true,
        defaultRouteSettings:{throttlingBurstLimit:20,throttlingRateLimit:10},
      });
      paths.forEach((routeKey,i)=>{
        const route=new api.CfnRoute(parent,name+'Route'+i,{
          apiId,routeKey,authorizationType:routeKey.startsWith('GET /.well-known/')?'NONE':auth,target:'integrations/'+integration.ref,
          ...(auth==='JWT'&&!routeKey.startsWith('GET /.well-known/')?{authorizerId:jwt.ref,authorizationScopes:[invokeScope]}:{}),
        });
        stage.addResourceDependency(route);
      });
      stage.addResourceDependency(permission);
    }
    attach(this,'Orders',ordersApi.apiId,business,
      ['GET /orders','GET /orders/{id}','POST /orders/{id}/refund','POST /orders/{id}/approve'],'AWS_IAM');
    attach(this,'Gateway',identity.endpoint.apiId,mcp,['POST /mcp','GET /mcp','DELETE /mcp','GET /.well-known/oauth-protected-resource/mcp','GET /.well-known/oauth-protected-resource'],'JWT');
    // Site route logical IDs use array indexes. Append routes to preserve the deployed keys.
    attach(this,'Site',web.api.apiId,backend,['GET /auth/login','GET /auth/callback','POST /auth/logout','GET /api/me','POST /api/tool','POST /api/confirm',
      'POST /api/chat','GET /api/chat/{jobId}','GET /','GET /{asset}','GET /auth/signed-out','POST /api/reset','POST /api/chat/new','GET /api/telemetry'],'NONE');
    for (const [key,value] of Object.entries({
      OrdersUrl:ordersApi.apiEndpoint,OrdersTable:orders.tableName,SiteUrl:web.siteUrl,WebClientId:webClient.ref,
      McpUrl:identity.resource,OrderLogs:business.logGroup.logGroupName,McpLogs:mcp.logGroup.logGroupName,
      ApplicationLogs:backend.logGroup.logGroupName,AgentLogs:worker.logGroup.logGroupName,
    })) new CfnOutput(this,key,{value});
  }
}
