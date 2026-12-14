import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CachePolicy } from 'aws-cdk-lib/aws-cloudfront';

const root = fileURLToPath(new URL('../', import.meta.url));
// Stop before any upload if the protected viewer has stale or missing diagrams.
execFileSync(process.execPath, ['scripts/embed-diagrams.mjs', '--check'], {cwd: root, stdio: 'inherit'});
const region = 'us-east-1';
if (process.env.AWS_REGION !== region || (process.env.AWS_DEFAULT_REGION && process.env.AWS_DEFAULT_REGION !== region)) {
  throw new Error('Run the publisher with the project AWS wrapper in us-east-1.');
}

function webOutputs() {
  for (const name of ['cdk-outputs-all.json', 'cdk-outputs-web.json']) {
    const file = new URL('../' + name, import.meta.url);
    if (!existsSync(file)) continue;
    const outputs = JSON.parse(readFileSync(file, 'utf8')).PluginAuthWeb;
    if (outputs) return outputs;
  }
  throw new Error('Missing CDK outputs for PluginAuthWeb.');
}

const { AssetsBucket: bucket, DistributionId: distribution, SiteUrl: site } = webOutputs();
if (typeof bucket !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) ||
    typeof distribution !== 'string' || !/^[A-Z0-9]+$/.test(distribution)) {
  throw new Error('Invalid web distribution or bucket output.');
}
const files = [
  ['favicon.svg', 'image/svg+xml; charset=utf-8'],
  ['styles.css', 'text/css; charset=utf-8'],
  ['app.js', 'text/javascript; charset=utf-8'],
  ['assistant.js', 'text/javascript; charset=utf-8'],
  ['index.html', 'text/html; charset=utf-8'],
];
for (const [name] of files) {
  const file = lstatSync(new URL('../web/' + name, import.meta.url));
  if (!file.isFile() || !file.size) throw new Error('Expected a nonempty regular file at web/' + name);
}

function aws(...args) {
  const result = execFileSync('aws', [...args, '--region', region, '--output', 'json', '--no-cli-pager'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  }).trim();
  return result ? JSON.parse(result) : {};
}
const inspect = action => aws('s3api', action, '--bucket', bucket);
const { LocationConstraint } = inspect('get-bucket-location');
// S3 represents the original us-east-1 Region as a null LocationConstraint.
if (LocationConstraint !== null && LocationConstraint !== region) throw new Error('Unexpected bucket region.');
const block = inspect('get-public-access-block').PublicAccessBlockConfiguration;
for (const key of ['BlockPublicAcls', 'IgnorePublicAcls', 'BlockPublicPolicy', 'RestrictPublicBuckets']) {
  if (block?.[key] !== true) throw new Error('Missing S3 access protection: ' + key);
}
const tags = Object.fromEntries(inspect('get-bucket-tagging').TagSet.map(({ Key, Value }) => [Key, Value]));
if (tags.project !== 'openai-agents-api-plugin-auth-demo' || tags.owner !== 'customer-orders' || tags.username !== 'customer-orders') {
  throw new Error('Unexpected bucket ownership or project tags.');
}

// Never publish while a direct bucket origin or a cacheable behavior is deployed.
const { Distribution: live } = aws('cloudfront', 'get-distribution', '--id', distribution);
const config = live?.DistributionConfig;
if (live?.Id !== distribution || live.Status !== 'Deployed' || config?.Enabled !== true ||
    !/^[a-z0-9]+\.cloudfront\.net$/.test(live.DomainName) || site !== 'https://' + live.DomainName) {
  throw new Error('The expected CloudFront distribution must be enabled and fully deployed.');
}
const origins = config.Origins?.Items ?? [];
if (!origins.length || origins.length !== config.Origins?.Quantity ||
    origins.some(o => !/^[a-z0-9]+\.execute-api\.us-east-1\.amazonaws\.com$/.test(o.DomainName) ||
      o.S3OriginConfig || o.CustomOriginConfig?.OriginProtocolPolicy !== 'https-only')) {
  throw new Error('Only HTTPS API Gateway origins in us-east-1 are allowed.');
}
const additional = config.CacheBehaviors?.Items ?? [];
const behaviors = [config.DefaultCacheBehavior, ...additional];
if (additional.length !== config.CacheBehaviors?.Quantity || behaviors.some(b =>
  !b || b.CachePolicyId !== CachePolicy.CACHING_DISABLED.cachePolicyId ||
  !origins.some(o => o.Id === b.TargetOriginId))) {
  throw new Error('Every CloudFront behavior must disable caching and target an approved origin.');
}

// Use a clean, unauthenticated request for the entry point and each exact asset.
// Never follow redirects. A public login page with a 200 response is not proof of protection.
async function verifyAuthentication(path) {
  const response = await fetch(site + path, {
    method: 'GET', credentials: 'omit', redirect: 'manual', cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  });
  await response.body?.cancel();
  if (response.status === 401) return;
  if (response.status === 302) {
    const location = response.headers.get('location');
    if (location && new URL(location, site).href === site + '/auth/login') return;
  }
  throw new Error('Expected a protected asset at ' + path + ', received HTTP ' + response.status);
}
await Promise.all(['/', ...files.map(([name]) => '/' + name)].map(verifyAuthentication));
console.log('Verified private S3, API-only origins, disabled caching and anonymous access denial.');
for (const [name, mime] of files) {
  aws('s3', 'cp', 'web/' + name, 's3://' + bucket + '/' + name, '--only-show-errors',
    '--content-type', mime, '--cache-control', 'no-cache, max-age=0, must-revalidate');
  console.log('Published', name);
}
const { Invalidation } = aws('cloudfront', 'create-invalidation', '--distribution-id', distribution, '--paths', '/*');
console.log('CloudFront invalidation', Invalidation.Id, Invalidation.Status);
