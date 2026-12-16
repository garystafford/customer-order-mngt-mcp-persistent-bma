import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readSkillInstructions } from '../infra/plugin';
import { endpointPattern } from '../services/mcp-config';

const root = join(__dirname, '..');
const server = 'customer_operations';
const placeholder = 'https://mcp.example.invalid/mcp';
const identityFile = 'cdk-outputs-identity.json';
const allFile = 'cdk-outputs-all.json';
type Outputs = Record<string, { McpResource?: unknown; CodexClientId?: unknown; CodexCallbackUrl?: unknown }>;

function identity(outputs: Outputs) {
  return outputs.PluginAuthIdentity ?? outputs['openai-agents-api-plugin-auth-demo-identity'];
}

function workerConfig(url: string) {
  return { mcpServers: { [server]: { type: 'http', url, bearer_token_env_var: 'MCP_ACCESS_TOKEN' } } };
}

// The first identity deployment may still use the example URL for its callback.
// Derive the callback for the next deployment from the new API endpoint, as CDK does.
function codexConfig(url: string, clientId: string) {
  const suffix = url === placeholder ? 'REPLACE_ME' :
    createHash('sha256').update(url).digest().subarray(0, 9).toString('base64url');
  return { mcpServers: { [server]: {
    type: 'http', url, scopes: ['openid', url + '/invoke'],
    oauth: { client_id: clientId, callback_port: 3002, callback_url: 'http://localhost:3002/callback/' + suffix },
  } } };
}

function validClient(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9]{1,128}$/.test(value);
}

export function configureEndpoint(outputs: Outputs, source = root) {
  const { McpResource: url, CodexClientId: clientId } = identity(outputs) ?? {};
  if (typeof url !== 'string' || !endpointPattern.test(url)) {
    throw new Error('Expected the McpResource output of PluginAuthIdentity in us-east-1.');
  }
  if (!validClient(clientId)) throw new Error('Expected the public CodexClientId from PluginAuthIdentity.');
  // Write only the public client settings and the worker's environment variable name.
  const settings = { 'mcp.json': workerConfig(url), 'codex-mcp.json': codexConfig(url, clientId) };
  for (const [name, config] of Object.entries(settings)) {
    const path = join(source, 'config', name);
    const tmp = path + '.new';
    writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
    renameSync(tmp, path);
  }
}

export function validateConnections(source = root, { requireLocal = false } = {}) {
  const read = (file: string) => JSON.parse(readFileSync(join(source, file), 'utf8'));
  const manifest = read('plugin/.codex-plugin/plugin.json');
  if (manifest.apps !== './.app.json' || 'mcpServers' in manifest ||
      ['.mcp.json', 'mcp.json', 'plugin.json'].some(file => existsSync(join(source, 'plugin', file)))) {
    throw new Error('The workspace plugin must use the registered app without direct MCP or shadow manifests.');
  }
  const marketplace = read('.agents/plugins/marketplace.json');
  const entry = marketplace.plugins?.[0];
  if (marketplace.name !== 'orders-public-workspace' || marketplace.plugins?.length !== 1 ||
      !entry || entry.name !== manifest.name ||
      !isDeepStrictEqual(entry.source, { source: 'local', path: './plugin' }) ||
      ('pluginId' in entry && (typeof entry.pluginId !== 'string' || !/^plugin_[a-z0-9_-]+$/i.test(entry.pluginId)))) {
    throw new Error('Unexpected GitHub marketplace name, source or plugin ID.');
  }
  const binding = read('plugin/.app.json');
  const id = binding.apps?.[server]?.id;
  if (typeof id !== 'string' || !/^asdk_app_[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id) ||
      !isDeepStrictEqual(binding, { apps: { [server]: { id, required: true } } })) {
    throw new Error('Expected one required workspace app for ' + server);
  }
  const worker = read('config/mcp.json');
  const url = worker.mcpServers?.[server]?.url;
  const configured = url !== placeholder;
  if (typeof url !== 'string' || (configured && !endpointPattern.test(url)) ||
      !isDeepStrictEqual(worker, workerConfig(url))) {
    throw new Error('Unexpected server configuration in config/mcp.json');
  }
  const local = read('config/codex-mcp.json');
  const clientId = local.mcpServers?.[server]?.oauth?.client_id;
  if ((configured ? !validClient(clientId) : clientId !== 'REPLACE_ME') ||
      !isDeepStrictEqual(local, codexConfig(url, clientId))) {
    throw new Error('Unexpected local MCP endpoint, OAuth settings or scopes. Run npm run plugin:configure.');
  }
  if (requireLocal && !configured) {
    throw new Error('Run npm run plugin:configure after deploying the identity stack, then deploy all stacks.');
  }
  // During bootstrap the first stack output can have a stale callback until the second deploy.
  const deploymentFile = requireLocal && existsSync(join(source, allFile)) ? allFile : identityFile;
  if (existsSync(join(source, deploymentFile))) {
    const stack = identity(read(deploymentFile));
    if (url !== stack?.McpResource || clientId !== stack?.CodexClientId) {
      throw new Error('The MCP endpoint or OAuth client differs from the identity stack. Run npm run plugin:configure.');
    }
    if (requireLocal && stack.CodexCallbackUrl !== local.mcpServers[server].oauth.callback_url) {
      throw new Error('Codex callback differs from the deployment. Deploy all stacks and refresh cdk-outputs-all.json.');
    }
  }
  return { manifest, marketplace, configured, registered: id !== 'asdk_app_REPLACE_ME' };
}

if (require.main === module) {
  readSkillInstructions();
  if (process.argv.includes('--configure')) {
    const path = join(root, identityFile);
    if (!existsSync(path)) throw new Error('Deploy PluginAuthIdentity first to create ' + identityFile);
    configureEndpoint(JSON.parse(readFileSync(path, 'utf8')));
    console.log('Updated config/mcp.json and config/codex-mcp.json from the identity stack.');
  }
  const { configured } = validateConnections();
  console.log('Validated shared skills, workspace app mapping and MCP settings' +
    (configured ? '.' : ' with public placeholders.'));
}
