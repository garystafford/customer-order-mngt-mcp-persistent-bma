import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

export const region = 'us-east-1';
export const identities = [
  { email: 'representative@example.com', group: 'Representatives', key: 'DEMO_REP_PASSWORD' },
  { email: 'manager@example.com', group: 'Managers', key: 'DEMO_MANAGER_PASSWORD' },
];
const outputs = JSON.parse(readFileSync('cdk-outputs-identity.json', 'utf8'));
export const config = (outputs.PluginAuthIdentity ?? outputs['openai-agents-api-plugin-auth-demo-identity']) as {
  UserPoolId: string; LoginBaseUrl: string; LocalClientId: string; McpResource: string; Issuer: string;
};
if (!/^https:\/\/[a-z0-9]+\.execute-api\.us-east-1\.amazonaws\.com\/mcp$/.test(config.McpResource) ||
    !/^us-east-1_[a-zA-Z0-9]+$/.test(config.UserPoolId) ||
    !/^https:\/\/plugin-auth-\d{12}-us-east-1\.auth\.us-east-1\.amazoncognito\.com$/.test(config.LoginBaseUrl) ||
    config.Issuer !== 'https://cognito-idp.us-east-1.amazonaws.com/' + config.UserPoolId) {
  throw new Error('Unexpected Cognito deployment outputs');
}

export function credentials(create = false) {
  const path = '.env.demo-users';
  if (create && !existsSync(path)) {
    const lines = identities.map(({ key }) => key + '=Aa1!' + randomBytes(24).toString('hex'));
    writeFileSync(path, ['DEMO_POOL_ID=' + config.UserPoolId, ...lines, ''].join('\n'), { mode: 0o600, flag: 'wx' });
  }
  const values = parseEnv(readFileSync(path, 'utf8'));
  if (values.DEMO_POOL_ID !== config.UserPoolId || identities.some(({ key }) => !values[key])) {
    throw new Error('Check synthetic credentials for this pool');
  }
  return values;
}
