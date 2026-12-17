import assert from 'node:assert/strict';
import { test } from 'node:test';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { OperationsStack } from '../infra/operations';
import { IdentityStack, WebStack } from '../infra/stacks';

function synthesize() {
  const app=new App({context:{'aws:cdk:bundling-stacks':['IdentityOnly']}});
  const env={account:'123456789012',region:'us-east-1'};
  const identity=new IdentityStack(app,'IdentityOnly',{env}),web=new WebStack(app,'UI',{env});
  new OperationsStack(app,'Runtime',{env,identity,web});
  return app.synth();
}

const assembly = synthesize();

test('a partial CDK build adds the dashboard only to the MCP Lambda bundle',()=>{
  const files=JSON.parse(readFileSync(join(assembly.directory,'Runtime.assets.json'),'utf8')).files;
  const archives=Object.values<any>(files).map(v=>v.source).filter(s=>s.packaging==='zip');
  assert.equal(archives.length,6);
  const mcp = Object.values<any>(assembly.getStackArtifact('Runtime').template.Resources)
    .find(f => f.Type === 'AWS::Lambda::Function' && f.Properties.Environment.Variables.CLIENT_IDS);
  let dashboards = 0;
  for(const source of archives){
    assert.match(source.path,/^asset\.[a-f0-9]{64}$/);
    const path=join(assembly.directory,source.path);
    assert.ok(lstatSync(path).isDirectory());
    const isMcp = source.path === 'asset.' + mcp.Properties.Code.S3Key.replace(/\.zip$/, '');
    assert.deepEqual(readdirSync(path).sort(), isMcp ? ['index.js', 'orders.html'] : ['index.js']);
    if (isMcp) {
      const dashboard = join(path, 'orders.html');
      assert.ok(lstatSync(dashboard).isFile());
      const html = readFileSync(dashboard, 'utf8');
      assert.match(html, /<html\b/);
      assert.match(html, /open_orders/);
      assert.doesNotMatch(html, /<script\s+src=|ORD-1042|ORD-1099|managerSub|confirmationHash/);
      dashboards++;
    }
    assert.ok(lstatSync(join(path,'index.js')).isFile());
    assert.doesNotMatch(readFileSync(join(path, 'index.js'), 'utf8'), /--- BEGIN SKILL:/);
  }
  assert.equal(dashboards, 1);
});

test('only the web and MCP roles can invoke the four IAM-protected Orders REST routes', () => {
  const template = Template.fromJSON(assembly.getStackByName('Runtime').template);
  const functions = Object.values(template.findResources('AWS::Lambda::Function')).map(f => ({
    role: f.Properties.Role['Fn::GetAtt'][0], env: f.Properties.Environment.Variables,
  }));
  const web = functions.find(f => f.env.SITE_URL)!;
  const mcp = functions.find(f => f.env.CLIENT_IDS)!;
  const worker = functions.find(f => f.env.BMA_AGENT_ID && !f.env.WORKER_NAME)!;
  const business = functions.find(f => f.env.MCP_ROLE_NAME)!;
  assert.deepEqual(business.env.WEB_ROLE_NAME, { Ref: web.role });
  assert.deepEqual(business.env.MCP_ROLE_NAME, { Ref: mcp.role });
  assert.deepEqual(web.env.ORDERS_URL, mcp.env.ORDERS_URL);
  assert.deepEqual(web.env.SITE_URL, mcp.env.ORDERS_WEB_ORIGIN);
  assert.equal(worker.env.ORDERS_URL, undefined);
  assert.deepEqual(worker.env.MCP_RESOURCE, mcp.env.MCP_RESOURCE);
  const telemetry = template.getResourceId('AWS::DynamoDB::Table', { Properties: {
    KeySchema: [{AttributeName:'owner',KeyType:'HASH'}, {AttributeName:'eventKey',KeyType:'RANGE'}],
    TimeToLiveSpecification:{AttributeName:'expiresAt',Enabled:true},
  } });
  assert.deepEqual(web.env.TELEMETRY_TABLE, {Ref:telemetry});
  assert.deepEqual(mcp.env.TELEMETRY_TABLE, {Ref:telemetry});
  assert.deepEqual(mcp.env.WEB_CLIENT_ID,web.env.CLIENT_ID);
  assert.equal(worker.env.TELEMETRY_TABLE,undefined);
  const permissions = Object.values(template.findResources('AWS::IAM::Policy')).flatMap(({Properties}) =>
    Properties.PolicyDocument.Statement.filter((s:any)=>JSON.stringify(s.Resource).includes(telemetry))
      .map((s:any)=>[Properties.Roles[0].Ref,...[s.Action].flat().sort()]));
  assert.deepEqual(permissions.sort(),[[web.role,'dynamodb:PutItem','dynamodb:Query'],[mcp.role,'dynamodb:PutItem']].sort());
  const [api] = web.env.ORDERS_URL['Fn::GetAtt'];
  const routes = ['GET /orders', 'GET /orders/{id}', 'POST /orders/{id}/refund', 'POST /orders/{id}/approve'];
  const attached = Object.values(template.findResources('AWS::ApiGatewayV2::Route'))
    .map(r => r.Properties).filter(r => r.ApiId.Ref === api);
  assert.deepEqual(attached.map(r => r.RouteKey).sort(), [...routes].sort());
  assert.ok(attached.every(r => r.AuthorizationType === 'AWS_IAM'));
  const callers: string[] = [];
  for (const { Properties } of Object.values(template.findResources('AWS::IAM::Policy'))) {
    for (const statement of Properties.PolicyDocument.Statement) {
      if (statement.Effect !== 'Allow' || ![statement.Action].flat().some((a: string) => a === '*' || a.startsWith('execute-api:'))) continue;
      assert.equal(statement.Action, 'execute-api:Invoke');
      callers.push(...Properties.Roles.map((role: { Ref: string }) => role.Ref));
      const resources = statement.Resource.map((arn: Record<string, any>) => {
        const parts = arn['Fn::Join'][1];
        assert.deepEqual(parts.at(-2), { Ref: api });
        return parts.at(-1);
      });
      assert.deepEqual(resources.sort(), routes.map(r => '/$default/' + r.replace(' ', '').replace('{id}', '*')).sort());
    }
  }
  assert.deepEqual(callers.sort(), [web.role, mcp.role].sort());
});

test('adding the manager reset keeps each deployed application route on its original logical ID', () => {
  const routes = assembly.getStackArtifact('Runtime').template.Resources;
  const keys = [
    'GET /auth/login', 'GET /auth/callback', 'POST /auth/logout', 'GET /api/me',
    'POST /api/tool', 'POST /api/confirm', 'POST /api/chat', 'GET /api/chat/{jobId}',
    'GET /', 'GET /{asset}', 'GET /auth/signed-out', 'POST /api/reset', 'POST /api/chat/new', 'GET /api/telemetry',
  ];
  keys.forEach((key, i) => assert.equal(routes['SiteRoute' + i].Properties.RouteKey, key));
});
