// Check local and workspace connection settings offline. Only --hosted performs a synthetic OAuth test.
// The hosted harness does not use or change the desktop user's connection.
import { spawnSync } from 'node:child_process';
import { validateConnections } from './validate-plugin';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--hosted')) {
  throw Error('Usage: tsx scripts/test-codex-oauth.ts [--hosted]');
}
const root = join(__dirname, '..');
const { configured, registered } = validateConnections(root, { requireLocal: args.includes('--hosted') });
const callbacks = JSON.parse(readFileSync(join(root, 'cdk.json'), 'utf8')).context?.chatGptOAuthCallbacks;
if (!Array.isArray(callbacks) || (args.includes('--hosted') && !callbacks.length) || callbacks.some(value =>
  typeof value !== 'string' ||
  !/^https:\/\/chatgpt\.com\/(?:connector\/oauth\/[a-zA-Z0-9_-]+|connector_platform_oauth_redirect)$/.test(value))) {
  throw Error('Expected registered ChatGPT HTTPS callbacks in cdk.json.');
}
console.log('Local OAuth settings', configured ? 'configured' : 'placeholders');
console.log('Workspace app reference', registered ? 'configured' : 'placeholder');
console.log('Hosted callback URLs checked', callbacks.length);
if (!args.length) console.log('Offline configuration check only. No account connection tested.');

if (args.includes('--hosted')) {
  const check = spawnSync(process.execPath, [
    '--import', 'tsx', 'scripts/test-login.ts', '--chatgpt', '--http', '--mcp',
  ], { cwd: root, stdio: 'inherit' });
  if (check.error) throw check.error;
  process.exitCode = check.status ?? 1;
}
