import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { zipSync } from 'fflate';

const name = 'customer-operations';
const root = join(__dirname, '..');
const source = join(root, 'plugin', name);
const skills = ['review-order', 'request-refund', 'approve-refund'];

const endpointPattern = /^https:\/\/[a-z0-9]+\.execute-api\.us-east-1\.amazonaws\.com\/mcp$/;
const offlineEndpoint = 'https://mcp.example.invalid/mcp';

export function configureEndpoint(outputs: Record<string, { McpResource?: unknown }>) {
  const resource = (outputs.PluginAuthIdentity ?? outputs['openai-agents-api-plugin-auth-demo-identity'])?.McpResource;
  if (typeof resource !== 'string' || !endpointPattern.test(resource)) {
    throw new Error('Expected the McpResource output of PluginAuthIdentity in us-east-1.');
  }
  const path = join(source, '.mcp.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  config.mcpServers.customer_operations.url = resource;
  const tmp = path + '.new';
  writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', {flag: 'wx'});
  renameSync(tmp, path);
}

export function packagePlugin() {
  // The worker bundle stays on the server. zip-plugin.py packages the app-based workspace plugin.
  const names = ['.codex-plugin/plugin.json', '.mcp.json', ...skills.map(s => 'skills/' + s + '/SKILL.md')];
  const files = Object.fromEntries(names.map(path => [name + '/' + path, readFileSync(join(source, path))]));
  const manifest = JSON.parse(files[name + '/.codex-plugin/plugin.json'].toString('utf8'));
  const mcp = JSON.parse(files[name + '/.mcp.json'].toString('utf8'));
  const resource = mcp.mcpServers.customer_operations.url;
  if (manifest.name !== name || !manifest.description || (resource !== offlineEndpoint && !endpointPattern.test(resource))) {
    throw new Error('Unexpected plugin manifest or MCP endpoint.');
  }
  // Refuse literal authorization headers or extra servers.
  const expected = { mcpServers: { customer_operations: {
    type: 'http', url: resource, bearer_token_env_var: 'MCP_ACCESS_TOKEN',
  } } };
  if (!isDeepStrictEqual(mcp, expected)) throw new Error('Unexpected MCP configuration.');
  const archive = zipSync(files, { level: 9, mtime: new Date(2000, 0, 1) });
  const skillText = skills.map(skill => {
    const body = files[`${name}/skills/${skill}/SKILL.md`].toString('utf8');
    return `--- BEGIN SKILL: ${skill} ---\n${body}\n--- END SKILL: ${skill} ---`;
  }).join('\n\n');
  const bundle = {
    name, description: manifest.description, data: Buffer.from(archive).toString('base64'), resource, skills: skillText,
  };
  return { archive, bundle };
}

if (require.main === module) {
  if (process.argv.includes('--configure')) {
    // Validate the existing file before updating its endpoint.
    packagePlugin();
    configureEndpoint(JSON.parse(readFileSync(join(root, 'cdk-outputs-identity.json'), 'utf8')));
  }
  const { archive, bundle } = packagePlugin();
  writeFileSync(join(root, 'services', 'plugin-bundle.json'), JSON.stringify(bundle, null, 2) + '\n');
  console.log('Packaged ' + name + ' (' + archive.length + ' bytes, three skills).');
}
