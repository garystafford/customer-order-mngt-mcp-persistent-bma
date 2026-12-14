// Check the app dependency offline. Only --hosted performs a synthetic OAuth test.
// The hosted harness does not use or change the desktop user's connection.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.length && (args.length !== 1 || args[0] !== '--hosted')) {
  throw Error('Usage: tsx scripts/test-codex-oauth.ts [--hosted]');
}
const root = join(__dirname, '..');
const folder = join(root, 'codex-plugins', 'customer-order-management');
const manifest = JSON.parse(readFileSync(join(folder, '.codex-plugin/plugin.json'), 'utf8'));
if (manifest.apps !== './.app.json' || 'mcpServers' in manifest ||
    ['.mcp.json', 'mcp.json'].some(file => existsSync(join(folder, file)))) {
  throw Error('Expected an app-only plugin with no direct MCP declaration.');
}
const { apps } = JSON.parse(readFileSync(join(folder, '.app.json'), 'utf8'));
const app = apps?.customer_operations;
if (app?.required !== true || app.id === 'asdk_app_REPLACE_ME' || !/^asdk_app_[A-Za-z0-9][A-Za-z0-9_-]*$/.test(app.id) ||
    Object.keys(apps).length !== 1) {
  throw Error('Expected one required customer_operations app reference.');
}
const callbacks = JSON.parse(readFileSync(join(root, 'cdk.json'), 'utf8')).context?.chatGptOAuthCallbacks;
if (!Array.isArray(callbacks) || !callbacks.length || callbacks.some(value =>
  typeof value !== 'string' ||
  !/^https:\/\/chatgpt\.com\/(?:connector\/oauth\/[a-zA-Z0-9_-]+|connector_platform_oauth_redirect)$/.test(value))) {
  throw Error('Expected registered ChatGPT HTTPS callbacks in cdk.json.');
}
console.log('Verified the local app mapping and hosted callback format. No account connection tested.');

if (args.includes('--hosted')) {
  const check = spawnSync(process.execPath, [
    '--import', 'tsx', 'scripts/test-login.ts', '--chatgpt', '--http', '--mcp',
  ], { cwd: root, stdio: 'inherit' });
  if (check.error) throw check.error;
  process.exitCode = check.status ?? 1;
}
