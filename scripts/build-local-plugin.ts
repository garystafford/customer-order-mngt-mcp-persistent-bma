import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { readSkillInstructions } from '../infra/plugin';
import { validateConnections } from './validate-plugin';

// Generate a direct-MCP installation without changing the workspace plugin or its GitHub identity.
export function buildLocalPlugin(source = join(__dirname, '..')) {
  const root = realpathSync(source);
  const plugin = join(root, 'plugin');
  readSkillInstructions(plugin);
  const { manifest, marketplace } = validateConnections(root, { requireLocal: true });
  const { apps, name, version, skills, ...metadata } = manifest;
  const { pluginId, ...entry } = marketplace.plugins[0];
  const local = {
    name: marketplace.name.replace(/-workspace$/, '-marketplace'),
    plugins: [entry],
  };
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  if (!lstatSync(dist).isDirectory()) throw new Error('Expected a real dist directory');
  const target = join(dist, 'local-marketplace');
  const marker = '.generated-by-plugin-local';
  if (existsSync(target) && (!lstatSync(target).isDirectory() ||
      !existsSync(join(target, marker)) || readFileSync(join(target, marker), 'utf8') !== name)) {
    throw new Error('Refusing to replace an unrelated directory at ' + target);
  }
  const stage = mkdtempSync(join(dist, '.local-'));
  const output = join(stage, 'new');
  const previous = join(stage, 'previous');
  const writeJson = (file: string, value: unknown) => {
    const dest = join(output, file);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, JSON.stringify(value, null, 2) + '\n');
  };
  const copy = (file: string, relative: string) => {
    if (realpathSync(file) !== file || !lstatSync(file).isFile()) {
      throw new Error('Expected a regular plugin file without symlinks');
    }
    const dest = join(output, 'plugin', relative);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(file, dest);
  };
  try {
    writeJson('.agents/plugins/marketplace.json', local);
    writeJson('plugin/.codex-plugin/plugin.json', {
      name, version, skills, mcpServers: './.mcp.json', ...metadata,
    });
    writeFileSync(join(output, marker), name);
    copy(join(root, 'config/codex-mcp.json'), '.mcp.json');
    copy(join(plugin, 'assets/favicon.svg'), 'assets/favicon.svg');
    for (const skill of readdirSync(join(plugin, 'skills')).filter(s => !s.startsWith('.'))) {
      const file = join('skills', skill, 'SKILL.md');
      copy(join(plugin, file), file);
    }
    // Keep the last successful build available until all input files have passed validation.
    if (existsSync(target)) renameSync(target, previous);
    try {
      renameSync(output, target);
    } catch (error) {
      if (existsSync(previous)) renameSync(previous, target);
      throw error;
    }
    if (existsSync(previous)) rmSync(previous, { recursive: true });
    return target;
  } finally {
    if (!existsSync(previous)) rmSync(stage, { recursive: true, force: true });
  }
}

if (require.main === module) console.log('Built local Codex marketplace at ' + buildLocalPlugin());
