import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { strFromU8, unzipSync } from 'fflate';
import { configureEndpoint, packagePlugin } from '../scripts/package-plugin';

const root = 'customer-operations/';
const skills = ['review-order', 'request-refund', 'approve-refund'];
const { bundle } = packagePlugin();
const files = unzipSync(Buffer.from(bundle.data, 'base64'));

test('internal bundle has a single directory, manifest, HTTP MCP config and three named skills', () => {
  const expected = ['.codex-plugin/plugin.json', '.mcp.json', ...skills.map(s => 'skills/' + s + '/SKILL.md')];
  assert.deepEqual(Object.keys(files).sort(), expected.map(path => root + path).sort());
  const manifest = JSON.parse(strFromU8(files[root + '.codex-plugin/plugin.json']));
  assert.equal(manifest.name, bundle.name);
  assert.equal(manifest.description, bundle.description);
  assert.equal(manifest.skills, './skills/');
  assert.equal(manifest.mcpServers, './.mcp.json');
  for (const skill of skills) {
    const body = strFromU8(files[root + 'skills/' + skill + '/SKILL.md']);
    assert.ok(body.startsWith('---\nname: ' + skill + '\ndescription: '));
    assert.match(body, /customer_operations/);
  }
});

test('plugin targets the deployed MCP resource and contains only a reference to the bearer token', () => {
  const config = JSON.parse(strFromU8(files[root + '.mcp.json']));
  assert.deepEqual(config, { mcpServers: { customer_operations: {
    type: 'http', url: bundle.resource, bearer_token_env_var: 'MCP_ACCESS_TOKEN',
  } } });
  if (existsSync('cdk-outputs-identity.json')) {
    const outputs = JSON.parse(readFileSync('cdk-outputs-identity.json', 'utf8'));
    const identity = outputs.PluginAuthIdentity ?? outputs['openai-agents-api-plugin-auth-demo-identity'];
    assert.equal(bundle.resource, identity.McpResource);
  }
  for (const file of Object.values(files)) {
    assert.ok(!/(?:sk-proj-|AKIA[A-Z0-9]{16}|ASIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{20,}\.)/.test(strFromU8(file)));
  }
});

test('generated Lambda plugin bundle exactly matches the current source and ZIP bytes', () => {
  const generated = JSON.parse(readFileSync('services/plugin-bundle.json', 'utf8'));
  assert.ok(isDeepStrictEqual(generated, bundle), 'Rebuild the plugin before deploying.');
});

test('rejects missing or unrelated identity outputs before changing the worker configuration', () => {
  for (const McpResource of [undefined, 'https://unrelated.example.com/mcp', 'http://localhost:1234/mcp',
    'https://bad.execute-api.us-east-1.amazonaws.com/mcp?key=example']) {
    assert.throws(() => configureEndpoint({PluginAuthIdentity: {McpResource}}), /McpResource/);
  }
});
