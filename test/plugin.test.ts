import { test, type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { savedAgentDefinition } from '../infra/agent-definition';
import { readSkillInstructions } from '../infra/plugin';
import { mcpResource } from '../services/mcp-config';
import { buildLocalPlugin } from '../scripts/build-local-plugin';
import { configureEndpoint, validateConnections } from '../scripts/validate-plugin';

const skills = readdirSync('plugin/skills').filter(name => !name.startsWith('.'));

test('each shared skill appears exactly once in the saved Bedrock instructions', () => {
  const { instructions } = savedAgentDefinition();
  assert.equal(skills.length, 3);
  for (const skill of skills) {
    const body = readFileSync(join('plugin/skills', skill, 'SKILL.md'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(instructions.split(body).length, 2, skill);
  }
  assert.ok(!instructions.includes(mcpResource));
  assert.doesNotMatch(instructions, /asdk_app_|MCP_ACCESS_TOKEN/);
});

test('the deployment reads edits directly and rejects an unexpected skill or embedded token', t => {
  const root = mkdtempSync(join(tmpdir(), 'plugin-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync('plugin', root, { recursive: true });
  const file = join(root, 'skills', skills[0], 'SKILL.md');
  const body = readFileSync(file, 'utf8');
  writeFileSync(file, body + '\nUpdated workflow\n');
  assert.match(readSkillInstructions(root), /Updated workflow/);
  writeFileSync(file, body + '\nsk-proj-' + 'example\n');
  assert.throws(() => readSkillInstructions(root), /Invalid skill/);
  writeFileSync(file, body);
  mkdirSync(join(root, 'skills', 'unreviewed'));
  assert.throws(() => readSkillInstructions(root), /differ/);
});

test('server-side configuration stays outside the plugin and matches any identity output', () => {
  validateConnections();
  assert.ok(!existsSync('plugin/.mcp.json'));
  const config = JSON.parse(readFileSync('config/mcp.json', 'utf8'));
  assert.deepEqual(config, { mcpServers: { customer_operations: {
    type: 'http', url: mcpResource, bearer_token_env_var: 'MCP_ACCESS_TOKEN',
  } } });
  if (existsSync('cdk-outputs-identity.json')) {
    const outputs = JSON.parse(readFileSync('cdk-outputs-identity.json', 'utf8'));
    const identity = outputs.PluginAuthIdentity ?? outputs['openai-agents-api-plugin-auth-demo-identity'];
    assert.equal(mcpResource, identity.McpResource);
  }
});

test('rejects missing or unrelated identity outputs before changing the worker configuration', () => {
  for (const McpResource of [undefined, 'https://unrelated.example.com/mcp', 'http://localhost:1234/mcp',
    'https://bad.execute-api.us-east-1.amazonaws.com/mcp?key=example']) {
    assert.throws(() => configureEndpoint({PluginAuthIdentity: {McpResource}}), /McpResource/);
  }
});

const fixture = {
  McpResource: 'https://example123.execute-api.us-east-1.amazonaws.com/mcp',
  CodexClientId: 'examplepublicclient',
};

function configuredSource(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'plugin-local-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['plugin', 'config', '.agents']) cpSync(dir, join(root, dir), { recursive: true });
  configureEndpoint({ PluginAuthIdentity: fixture }, root);
  return root;
}

test('the deploy step derives a scoped client and waits for the updated CDK callback', t => {
  const root = configuredSource(t);
  const read = (file: string) => readFileSync(join(root, file), 'utf8');
  const initial = { PluginAuthIdentity: { ...fixture, CodexCallbackUrl: 'http://localhost:3002/callback/initial' } };
  writeFileSync(join(root, 'cdk-outputs-identity.json'), JSON.stringify(initial));
  const client = JSON.parse(read('config/codex-mcp.json')).mcpServers.customer_operations;
  const suffix = createHash('sha256').update(fixture.McpResource).digest().subarray(0, 9).toString('base64url');
  const callback = 'http://localhost:3002/callback/' + suffix;
  assert.deepEqual(client, {
    type: 'http', url: fixture.McpResource, scopes: ['openid', fixture.McpResource + '/invoke'],
    oauth: { client_id: fixture.CodexClientId, callback_port: 3002, callback_url: callback },
  });
  assert.equal(JSON.parse(read('config/mcp.json')).mcpServers.customer_operations.url, fixture.McpResource);
  validateConnections(root);
  assert.throws(() => buildLocalPlugin(root), /Codex callback differs/);
  writeFileSync(join(root, 'cdk-outputs-all.json'), JSON.stringify({
    'openai-agents-api-plugin-auth-demo-identity': { ...fixture, CodexCallbackUrl: callback },
  }));
  assert.ok(existsSync(join(buildLocalPlugin(root), 'plugin/.mcp.json')));
});

test('a missing or invalid public client leaves both configurations unchanged', t => {
  const root = configuredSource(t);
  const read = () => ['mcp.json', 'codex-mcp.json'].map(file => readFileSync(join(root, 'config', file), 'utf8'));
  const before = read();
  for (const CodexClientId of [undefined, '', 'REPLACE_ME', 'bad/id', 'client with space']) {
    const McpResource = 'https://other123.execute-api.us-east-1.amazonaws.com/mcp';
    assert.throws(() => configureEndpoint({ PluginAuthIdentity: { McpResource, CodexClientId } }, root), /CodexClientId/);
    assert.deepEqual(read(), before);
  }
});

test('source placeholders pass static checks but cannot produce an installable direct MCP plugin', t => {
  const root = configuredSource(t);
  const url = 'https://mcp.example.invalid/mcp';
  writeFileSync(join(root, 'config/mcp.json'), JSON.stringify({ mcpServers: { customer_operations: {
    type: 'http', url, bearer_token_env_var: 'MCP_ACCESS_TOKEN',
  } } }));
  writeFileSync(join(root, 'config/codex-mcp.json'), JSON.stringify({ mcpServers: { customer_operations: {
    type: 'http', url, scopes: ['openid', url + '/invoke'],
    oauth: { client_id: 'REPLACE_ME', callback_port: 3002, callback_url: 'http://localhost:3002/callback/REPLACE_ME' },
  } } }));
  assert.equal(validateConnections(root).configured, false);
  assert.throws(() => buildLocalPlugin(root), /plugin:configure/);
  assert.ok(!existsSync(join(root, 'dist')));
});

test('reject direct MCP in the workspace plugin, alternate callbacks and embedded credentials', t => {
  const root = configuredSource(t);
  validateConnections(root);
  const file = join(root, 'config/codex-mcp.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  const server = config.mcpServers.customer_operations;
  for (const extra of [
    { oauth: { ...server.oauth, client_id: '' } },
    { oauth: { ...server.oauth, client_secret: 'fake' } },
    { oauth: { ...server.oauth, callback_url: 'http://localhost:8080/other' } },
    { headers: { Authorization: 'fake' } }, { scopes: ['openid'] },
    { url: 'https://example.invalid/mcp' },
  ]) {
    writeFileSync(file, JSON.stringify({ mcpServers: { customer_operations: { ...server, ...extra } } }));
    assert.throws(() => validateConnections(root), /Unexpected local MCP/);
  }
  writeFileSync(file, JSON.stringify(config));
  const stack = join(root, 'cdk-outputs-identity.json');
  writeFileSync(stack, JSON.stringify({ PluginAuthIdentity: {
    McpResource: fixture.McpResource, CodexClientId: 'other',
  } }));
  assert.throws(() => validateConnections(root), /OAuth client differs/);
  rmSync(stack);
  writeFileSync(join(root, 'plugin/.mcp.json'), '{}');
  assert.throws(() => validateConnections(root), /direct MCP/);
});

test('the generated marketplace keeps local identity, skills and branding without workspace bindings', t => {
  const root = configuredSource(t);
  const catalog = '.agents/plugins/marketplace.json';
  const manifest = 'plugin/.codex-plugin/plugin.json';
  const listing = JSON.parse(readFileSync(join(root, catalog), 'utf8'));
  listing.plugins[0].pluginId = 'plugin_testlisting';
  writeFileSync(join(root, catalog), JSON.stringify(listing));
  const source = readFileSync(join(root, manifest), 'utf8');
  const { apps, ...shared } = JSON.parse(source);
  assert.equal(apps, './.app.json');
  writeFileSync(join(root, 'plugin/.env'), 'NEVER_INCLUDE_ME=1');
  const output = buildLocalPlugin(root);
  assert.equal(output, join(realpathSync(root), 'dist/local-marketplace'));
  const read = (file: string) => readFileSync(join(output, file), 'utf8');
  const local = JSON.parse(read(catalog));
  const workspace = JSON.parse(readFileSync(join(root, catalog), 'utf8'));
  const { pluginId, ...entry } = workspace.plugins[0];
  assert.deepEqual(local, { name: 'orders-public-marketplace', plugins: [entry] });
  assert.deepEqual(JSON.parse(read(manifest)), { ...shared, mcpServers: './.mcp.json' });
  assert.deepEqual(readdirSync(join(output, 'plugin')).sort(), ['.codex-plugin', '.mcp.json', 'assets', 'skills']);
  assert.equal(read('plugin/.mcp.json'), readFileSync(join(root, 'config/codex-mcp.json'), 'utf8'));
  for (const rel of ['plugin/assets/favicon.svg', ...skills.map(s => 'plugin/skills/' + s + '/SKILL.md')]) {
    assert.equal(read(rel), readFileSync(join(root, rel), 'utf8'));
  }
  assert.equal(readFileSync(join(root, manifest), 'utf8'), source);
  assert.ok(!existsSync(join(root, 'plugin/.mcp.json')));
  writeFileSync(join(output, 'plugin/obsolete'), 'stale');
  delete workspace.plugins[0].pluginId;
  writeFileSync(join(root, catalog), JSON.stringify(workspace));
  buildLocalPlugin(root);
  assert.ok(!existsSync(join(output, 'plugin/obsolete')));
  workspace.plugins[0].pluginId = 'asdk_app_example';
  writeFileSync(join(root, catalog), JSON.stringify(workspace));
  assert.throws(() => buildLocalPlugin(root), /GitHub marketplace/);
  assert.deepEqual(JSON.parse(read(catalog)), local);
});
