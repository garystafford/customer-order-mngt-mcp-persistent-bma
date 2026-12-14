// Read-only audit of this project's three stacks.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const pending = [];

const project = 'openai-agents-api-plugin-auth-demo';
const region = 'us-east-1';
const expected = { project, owner: 'customer-orders', username: 'customer-orders' };
const stacks = ['PluginAuthWeb', project + '-identity', project + '-operations'];
const failures = [];
let checked = 0;
let buckets = 0;

async function aws(service, operation, query, ...args) {
  try {
    const { stdout } = await execute('aws', [
      service, operation, ...args, '--region', region, '--query', query, '--output', 'json', '--no-cli-pager',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 45000 });
    return JSON.parse(stdout);
  } catch (error) {
    // CLI errors can contain account metadata. Include the AWS error code only.
    const code = error.stderr?.match(/occurred \(([\w.-]+)\)/)?.[1] ?? error.code ?? 'request failed';
    throw new Error([service, operation, code].join(' '));
  }
}

function verify(label, readTags) {
  pending.push(async () => {
    try {
      const result = await readTags();
      const tags = Array.isArray(result) ? Object.fromEntries(result.map(t => [t.Key, t.Value])) : result;
      const wrong = Object.keys(expected).filter(key => tags?.[key] !== expected[key]);
      if (wrong.length) throw new Error('missing or incorrect tags ' + wrong.join(', '));
      checked++;
    } catch (error) {
      failures.push(label + ' — ' + error.message);
    }
  });
}

async function checkBucket(id) {
  const settings = await aws('s3api', 'get-public-access-block', 'PublicAccessBlockConfiguration', '--bucket', id);
  const required = ['BlockPublicAcls', 'IgnorePublicAcls', 'BlockPublicPolicy', 'RestrictPublicBuckets'];
  const missing = required.filter(key => settings?.[key] !== true);
  if (missing.length) throw new Error('S3 protection missing ' + missing.join(', '));
  if (await aws('s3api', 'get-bucket-policy-status', 'PolicyStatus.IsPublic', '--bucket', id) !== false) {
    throw new Error('S3 bucket policy is public or unknown');
  }
  buckets++;
  return aws('s3api', 'get-bucket-tagging', 'TagSet', '--bucket', id);
}

const readers = {
  'AWS::Cognito::UserPool': id => aws('cognito-idp', 'describe-user-pool', 'UserPool.UserPoolTags', '--user-pool-id', id),
  'AWS::ApiGatewayV2::Api': id => aws('apigatewayv2', 'get-api', 'Tags', '--api-id', id),
  'AWS::Lambda::Function': (id, account) => aws('lambda', 'list-tags', 'Tags', '--resource',
    'arn:aws:lambda:' + region + ':' + account + ':function:' + id),
  'AWS::DynamoDB::Table': (id, account) => aws('dynamodb', 'list-tags-of-resource', 'Tags', '--resource-arn',
    'arn:aws:dynamodb:' + region + ':' + account + ':table/' + id),
  'AWS::IAM::Role': id => aws('iam', 'list-role-tags', 'Tags', '--role-name', id),
  'AWS::Logs::LogGroup': (id, account) => aws('logs', 'list-tags-for-resource', 'tags', '--resource-arn',
    'arn:aws:logs:' + region + ':' + account + ':log-group:' + id),
  'AWS::S3::Bucket': checkBucket,
  'AWS::CloudFront::Distribution': (id, account) => aws('cloudfront', 'list-tags-for-resource', 'Tags.Items', '--resource',
    'arn:aws:cloudfront::' + account + ':distribution/' + id),
};

const seen = new Set();
await Promise.all(stacks.map(async stackName => {
  try {
    const stack = await aws('cloudformation', 'describe-stacks', 'Stacks[0].{id:StackId,status:StackStatus,tags:Tags}', '--stack-name', stackName);
    if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(stack?.status)) {
      failures.push(stackName + ' — unexpected stack status ' + stack?.status);
    }
    verify(stackName, () => stack.tags);
    const account = stack.id.split(':')[4];
    const resources = await aws('cloudformation', 'list-stack-resources',
      "StackResourceSummaries[?ResourceStatus!='DELETE_COMPLETE'].[ResourceType,LogicalResourceId,PhysicalResourceId]", '--stack-name', stack.id);
    for (const [type, logical, id] of resources) {
      if (!readers[type]) continue;
      const label = stackName + '/' + logical;
      seen.add(type);
      verify(label, () => readers[type](id, account));
      // Stages belong to the operations stack but use their corresponding HTTP API IDs.
      if (type === 'AWS::ApiGatewayV2::Api') {
        verify(label + '/$default', () => aws('apigatewayv2', 'get-stage', 'Tags', '--api-id', id, '--stage-name', '$default'));
      }
    }
  } catch (error) {
    failures.push(stackName + ' — ' + error.message);
  }
}));
for (const type of Object.keys(readers)) {
  if (!seen.has(type)) failures.push('Missing resource type ' + type);
}
await Promise.all(Array.from({length:4}, async () => {
  while (pending.length) await pending.shift()();
}));
console.log('Verified tags on', checked, 'stacks and resources. Private S3 buckets verified:', buckets);
if (failures.length) {
  for (const failure of failures) console.error(failure);
  process.exitCode = 1;
}
