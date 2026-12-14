import { spawnSync } from 'node:child_process';

// Use the AWS CLI/SDK credential chain, including named profiles and SSO.
const env = {
  ...process.env,
  AWS_REGION: 'us-east-1',
  AWS_DEFAULT_REGION: 'us-east-1',
  CDK_DEFAULT_REGION: 'us-east-1',
  AWS_PAGER: '',
  AWS_EC2_METADATA_DISABLED: 'true',
  AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true',
};
for (const key of Object.keys(env)) {
  if (/^AWS_ENDPOINT_URL(?:_|$)/.test(key)) delete env[key];
}
const [command, ...args] = process.argv.slice(2);
if (!command) throw new Error('Usage: node scripts/aws-env.mjs <command> [args...]');
const result = spawnSync(command, args, { stdio: 'inherit', env });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
