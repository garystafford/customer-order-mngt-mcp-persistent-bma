// Read-only checks of the three Customer Order Management stacks.
import { readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { strict as assert } from 'node:assert';

const exec = promisify(execFile);
const region='us-east-1';
async function query(service, operation, selection, ...args) {
  const {stdout} = await exec('aws',[service,operation,...args,'--region',region,'--query',selection,
    '--no-cli-pager','--output','json'],{timeout:60000,maxBuffer:2*1024*1024});
  return JSON.parse(stdout);
}
const project = 'openai-agents-api-plugin-auth-demo';
const stacks = [project + '-identity', 'PluginAuthWeb', project + '-operations'];
const name = 'Customer Order Management';

function deployment() {
  const outputs = JSON.parse(readFileSync(new URL('../cdk-outputs-all.json', import.meta.url), 'utf8'));
  const operations = outputs[project + '-operations'] ?? outputs.PluginAuthOperations;
  const account = /^arn:aws:iam::(\d{12}):role\/[\w+=,.@\/-]+$/.exec(operations?.BedrockSessionRoleArn)?.[1];
  assert.ok(account, 'Expected BedrockSessionRoleArn in cdk-outputs-all.json.');
  const config = JSON.parse(readFileSync(new URL('../cdk.json', import.meta.url), 'utf8'));
  const model = config.context?.bedrockModelId;
  assert.ok(typeof model === 'string' && model.trim(), 'Set context.bedrockModelId in cdk.json.');
  return { account, model };
}

async function verify(model) {
  const templates=await Promise.all(stacks.map(async stack=>{
    const data=await query('cloudformation','get-template','TemplateBody','--stack-name',stack);
    return typeof data==='string'?JSON.parse(data):data;
  }));
  const resources=templates.flatMap(t=>Object.values(t.Resources));
  const of=type=>resources.filter(r=>r.Type==='AWS::'+type).map(r=>r.Properties);
  const one=type=>{ const set=of(type);assert.equal(set.length,1,name+' '+type);return set[0]; };
  const front=one('CloudFront::Distribution').DistributionConfig;
  assert.equal(front.Origins.length,1);
  assert.equal(front.Origins[0].CustomOriginConfig?.OriginProtocolPolicy,'https-only');
  assert.equal(front.Origins[0].S3OriginConfig,undefined);
  assert.equal(front.CacheBehaviors?.length??0,0);
  const edge=front.DefaultCacheBehavior;
  assert.equal(edge.TargetOriginId,front.Origins[0].Id);
  assert.equal(edge.ViewerProtocolPolicy,'https-only');
  assert.equal(edge.CachePolicyId,'4135ea2d-6df8-44a3-9df3-4b5a84be39ad');
  assert.equal(edge.OriginRequestPolicyId,'b689b0a8-53d0-40ab-baf2-68738e2966ac');
  const block=one('S3::Bucket').PublicAccessBlockConfiguration;
  for(const k of ['BlockPublicAcls','IgnorePublicAcls','BlockPublicPolicy','RestrictPublicBuckets'])assert.equal(block[k],true);
  assert.ok(one('S3::BucketPolicy').PolicyDocument.Statement.every(s=>s.Effect==='Deny'));
  assert.equal(one('Cognito::UserPool').AdminCreateUserConfig.AllowAdminCreateUserOnly,true);
  const web=of('Cognito::UserPoolClient').filter(c=>JSON.stringify(c.CallbackURLs).includes('/auth/callback'));
  assert.equal(web.length,1);
  assert.deepEqual(web[0].AllowedOAuthFlows,['code']);
  assert.equal(web[0].GenerateSecret,false);
  assert.equal(web[0].AccessTokenValidity,10);
  assert.equal(of('ApiGatewayV2::Api').length,3);
  const stages=of('ApiGatewayV2::Stage');
  assert.equal(stages.length,3);
  for(const s of stages){
    assert.equal(s.DefaultRouteSettings?.ThrottlingRateLimit,10);
    assert.equal(s.DefaultRouteSettings?.ThrottlingBurstLimit,20);
  }
  const routes=of('ApiGatewayV2::Route');
  for(const key of ['GET /','GET /{asset}','GET /auth/login','GET /auth/callback','POST /auth/logout',
    'GET /api/me','POST /api/chat','POST /api/chat/new','GET /api/chat/{jobId}','POST /api/tool'])
    assert.ok(routes.some(r=>r.RouteKey===key),name+' '+key);
  // Discovery is public. All three transport methods require the Cognito JWT.
  for(const method of ['GET','POST','DELETE']){
    const transport=routes.find(r=>r.RouteKey===method+' /mcp');
    assert.equal(transport?.AuthorizationType,'JWT');
    assert.ok(JSON.stringify(transport.AuthorizationScopes).includes('/invoke'));
  }
  for(const suffix of ['','/mcp']){
    const metadata=routes.find(r=>r.RouteKey==='GET /.well-known/oauth-protected-resource'+suffix);
    assert.ok(metadata && (metadata.AuthorizationType??'NONE')==='NONE');
  }
  const auth=one('ApiGatewayV2::Authorizer');
  assert.equal(auth.AuthorizerType,'JWT');
  assert.ok(auth.JwtConfiguration?.Issuer && auth.JwtConfiguration.Audience?.length===1);
  const serviceRoutes = [
    'GET /orders', 'GET /orders/{id}', 'POST /orders/{id}/refund', 'POST /orders/{id}/approve',
  ];
  const apiId = routes.find(r=>r.RouteKey===serviceRoutes[0])?.ApiId?.Ref;
  assert.ok(apiId, name+' REST API');
  const business = routes.filter(r=>r.ApiId?.Ref===apiId);
  assert.deepEqual(business.map(r=>r.RouteKey).sort(), [...serviceRoutes].sort(), name+' REST routes');
  assert.ok(business.every(r=>r.AuthorizationType==='AWS_IAM'), name+' REST IAM');

  const functions = of('Lambda::Function');
  const vars = fn => fn?.Environment?.Variables ?? {};
  const role = fn => fn?.Role?.['Fn::GetAtt']?.[0];
  // The web backend displays the same agent as the worker. Resolve the
  // function and agent references inside the stack that owns them.
  const saved = templates.flatMap(stack=>Object.entries(stack.Resources)
    .filter(([,r])=>r.Type==='Custom::OpenAIAgent')
    .map(([id,r])=>({stack,id,properties:r.Properties})));
  assert.equal(saved.length,1,name+' saved agent');
  const [{stack,id,properties:agent}] = saved;
  const lambda = key=>stack.Resources[key]?.Type==='AWS::Lambda::Function' ? stack.Resources[key].Properties : undefined;
  const backend = functions.find(f=>vars(f).WORKER_NAME);
  const worker = lambda(vars(backend).WORKER_NAME?.Ref);
  const manager = lambda(agent.ServiceToken?.['Fn::GetAtt']?.[0]);
  const mcp = functions.find(f=>vars(f).CLIENT_IDS);
  const api = functions.find(f=>vars(f).MCP_ROLE_NAME);
  assert.equal(functions.length,6); // Orders also has an isolated reset Lambda.
  assert.equal(new Set(functions.map(role)).size,functions.length);
  assert.ok([worker,backend,manager,mcp,api].every(f=>role(f)),name+' service roles');
  assert.equal(agent.ServiceToken['Fn::GetAtt'][1],'Arn');
  assert.match(manager.Runtime,/^nodejs[0-9]+\.x$/);
  assert.deepEqual(vars(manager).BMA_STACK_ID,{Ref:'AWS::StackId'});
  assert.equal(agent.Name,'customer-order-management');
  assert.equal(agent.Model,model,'Saved agent model does not match context.bedrockModelId.');
  assert.deepEqual(stack.Outputs?.BedrockAgentId?.Value,{Ref:id});
  for (const fn of [worker,backend]) {
    assert.deepEqual(vars(fn).BMA_AGENT_ID,{Ref:id},name+' saved agent reference');
    assert.equal(vars(fn).BMA_AGENT_NAME,agent.Name);
    assert.equal(vars(fn).BMA_MODEL_ID,agent.Model);
    assert.ok(!('BMA_ROLE_ARN' in vars(fn)),name+' runtime has a session role');
  }
  assert.ok(vars(worker).MCP_RESOURCE && vars(worker).SESSIONS_TABLE);
  assert.ok(functions.every(f=>!Object.keys(vars(f)).some(k=>/OPENAI_API_KEY|SECRET_ARN|VAULT/.test(k))));
  assert.ok(vars(backend).ASSETS_BUCKET && vars(backend).USER_POOL_ID && vars(backend).SESSIONS_TABLE);
  assert.ok(vars(mcp).ISSUER && vars(mcp).MCP_RESOURCE);
  assert.ok(!vars(worker).ORDERS_URL, name + ' worker must use MCP');
  assert.deepEqual(vars(mcp).ORDERS_URL?.['Fn::GetAtt'], [apiId, 'ApiEndpoint']);
  assert.deepEqual(vars(backend).ORDERS_URL, vars(mcp).ORDERS_URL);
  assert.equal(vars(api).WEB_ROLE_NAME?.Ref, role(backend));
  assert.equal(vars(api).MCP_ROLE_NAME?.Ref, role(mcp));

  // Only the dedicated web and MCP roles may invoke the Orders API.
  const expected = new Set([role(backend), role(mcp)]);
  const actual = new Map();
  for (const policy of of('IAM::Policy')) for (const statement of policy.PolicyDocument.Statement) {
    if (statement.Effect!=='Allow' || ![statement.Action].flat().includes('execute-api:Invoke')) continue;
    assert.equal(policy.Roles?.length,1,name+' REST signer policy');
    const signer = policy.Roles[0].Ref;
    assert.ok(expected.has(signer),name+' unexpected REST signer');
    const arns = actual.get(signer) ?? [];
    for (const value of [statement.Resource].flat()) {
      const parts = typeof value==='string' ? [value] : value['Fn::Join'][1];
      const arn = parts.map(p=>typeof p==='string' ? p : p.Ref).join('');
      const marker = ':'+apiId+'/$default/';
      assert.ok(arn.includes(marker),name+' scoped API and stage');
      arns.push(arn.split(marker)[1]);
    }
    actual.set(signer,arns);
  }
  for (const signer of expected) {
    const allowed = serviceRoutes.map(key=>key.replace(' ','').replace(/\{[^}]+\}/g,'*')).sort();
    assert.deepEqual(actual.get(signer)?.sort(),allowed,name+' REST method grants');
  }
  const policies=[...of('IAM::Policy'),...of('IAM::ManagedPolicy')]
    .flatMap(p=>p.PolicyDocument.Statement.map(s=>({...s,roles:p.Roles})));
  for (const template of templates) for (const [key,r] of Object.entries(template.Resources)) {
    if (r.Type!=='AWS::IAM::Role') continue;
    for (const policy of r.Properties.Policies ?? []) {
      for (const s of policy.PolicyDocument.Statement) policies.push({...s,roles:[{Ref:key}]});
    }
  }
  // Wildcard or inverse grants would bypass an exact action count.
  const allowed=policies.filter(p=>p.Effect==='Allow');
  for (const p of allowed) {
    assert.ok(!p.NotAction && [p.Action].flat().every(a=>typeof a==='string' &&
      !(/^(?:iam:|bedrock:|[*?])/i.test(a) && /[*?]/.test(a))),name+' unexpected broad IAM or Bedrock grant');
  }
  const grants=action=>allowed.filter(p=>[p.Action].flat().some(a=>a.toLowerCase()===action.toLowerCase()));
  const exclusive=(action,fn,count=1)=>{
    const matches=grants(action);
    assert.equal(matches.length,count,name+' '+action);
    for (const grant of matches) assert.deepEqual(grant.roles,[{Ref:role(fn)}],name+' '+action+' principal');
    return matches;
  };
  // Keep the agent Ref distinct from a wildcard or a copy of a physical ID.
  const projectArn=(path,...refs)=>({'Fn::Join':['',[
    'arn:',{Ref:'AWS::Partition'},':bedrock:'+region+':',{Ref:'AWS::AccountId'},':project/default/'+path,...refs,
  ]]});
  const sessions=projectArn('openai-session/*');
  const create=exclusive('bedrock:CreateOpenAISession',worker,2);
  const scoped=create.find(s=>s.Condition?.Bool);
  assert.ok(scoped,name+' missing saved agent conditions');
  assert.deepEqual(scoped.Resource,projectArn('openai-agent/',{Ref:id}),name+' saved agent scope');
  assert.deepEqual(create.find(s=>s!==scoped).Resource,sessions,name+' session creation scope');
  for (const field of ['Model','Instructions','Tools','MultiAgent']) {
    assert.equal(scoped.Condition.Bool['bedrock:OpenAIAgentsOverride'+field],'false',name+' override '+field);
  }
  for (const action of ['GetOpenAISession','SendOpenAISessionEvents','GetOpenAISessionItems','DeleteOpenAISession']) {
    assert.deepEqual(exclusive('bedrock:'+action,worker)[0].Resource,sessions,name+' '+action+' scope');
  }
  for (const action of ['CreateOpenAIAgent','GetOpenAIAgent','UpdateOpenAIAgent','DeleteOpenAIAgent','ListOpenAIAgents']) {
    exclusive('bedrock:'+action,manager);
  }
  const [pass]=exclusive('iam:PassRole',manager);
  assert.ok(agent.RoleArn?.['Fn::GetAtt']?.[1]==='Arn',name+' session role');
  assert.deepEqual(pass.Resource,agent.RoleArn,name+' PassRole target');
  assert.equal(pass.Condition?.StringEquals?.['iam:PassedToService'],'bedrock.amazonaws.com');
  assert.deepEqual(pass.Condition?.ArnLike?.['iam:AssociatedResourceArn'],projectArn('openai-agent/*'));
  assert.equal(grants('s3:GetObject').length,1);
  assert.equal(grants('secretsmanager:GetSecretValue').length,0);
  assert.ok(grants('dynamodb:UpdateItem').some(p=>
    p.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys']?.join(',')==='job#*,session#*'));
  const expiry=one('SQS::Queue');
  assert.equal(expiry.SqsManagedSseEnabled,true);
  assert.ok(vars(worker).CHAT_EXPIRY_QUEUE && !vars(backend).CHAT_EXPIRY_QUEUE);
  assert.equal(one('Lambda::EventSourceMapping').BatchSize,1);
  assert.equal(grants('sqs:SendMessage').length,1);
  assert.ok(grants('dynamodb:DeleteItem').some(p=>
    p.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys']?.join(',')==='cleanup#*'));
  assert.equal(of('DynamoDB::Table').length,3);
  const telemetry = of('DynamoDB::Table').find(t=>t.KeySchema?.[0]?.AttributeName==='owner');
  assert.equal(telemetry?.TimeToLiveSpecification?.AttributeName,'expiresAt');
  assert.equal(telemetry?.TimeToLiveSpecification?.Enabled,true);
  assert.ok(vars(mcp).TELEMETRY_TABLE && vars(backend).TELEMETRY_TABLE);
  assert.ok(routes.some(r=>r.RouteKey==='GET /api/telemetry'));
  assert.ok(of('DynamoDB::Table').some(t=>t.TimeToLiveSpecification?.AttributeName==='expiresAt'));
  console.log(name,'passed. Private UI, OAuth code flow, saved Bedrock agent, isolated deployment and worker roles, authenticated MCP, signed direct and agent REST paths and session controls match.');
}

try {
  const { account, model } = deployment();
  const current = await query('sts', 'get-caller-identity', 'Account');
  assert.ok(current === account, 'AWS account does not match cdk-outputs-all.json. Check your profile.');
  await verify(model);
} catch(error) {
  if (error.code === 'ENOENT' && error.path?.endsWith('cdk-outputs-all.json')) {
    console.error('Missing cdk-outputs-all.json. Save the outputs from the full CDK deployment first.');
  } else if (error.code==='ERR_ASSERTION') console.error(error.stack?.split('\n').filter(l=>l.includes('verify-architecture.mjs')).slice(0,1)[0]??'Architecture check',error.message.slice(0,150));
  else console.error('Read-only stack inspection failed. Check the AWS session and stack availability.');
  process.exitCode=1;
}
