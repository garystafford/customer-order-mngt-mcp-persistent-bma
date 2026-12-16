import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Preserve the instruction order of the saved agent. Review new skills before deployment.
const skills = ['review-order', 'request-refund', 'approve-refund'];
const plugin = join(__dirname, '..', 'plugin');

export function readSkillInstructions(source = plugin): string {
  const manifest = JSON.parse(readFileSync(join(source, '.codex-plugin', 'plugin.json'), 'utf8'));
  if (manifest.name !== 'customer-order-management' || manifest.skills !== './skills/' ||
      manifest.apps !== './.app.json' || 'mcpServers' in manifest || !manifest.description) {
    throw new Error('Unexpected workspace plugin manifest');
  }
  const folder = join(source, 'skills');
  const entries = readdirSync(folder, { withFileTypes: true }).filter(e => !e.name.startsWith('.'));
  if (!lstatSync(folder).isDirectory() || entries.length !== skills.length ||
      entries.some(e => !e.isDirectory() || !skills.includes(e.name))) {
    throw new Error('The plugin skills differ from the saved agent skill list');
  }
  return skills.map(skill => {
    const file = join(folder, skill, 'SKILL.md');
    if (!lstatSync(file).isFile()) throw new Error('Expected a regular skill file for ' + skill);
    const body = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (!body.startsWith('---\nname: ' + skill + '\ndescription: ') || !body.includes('customer_operations') ||
        /(?:sk-proj-|AKIA[A-Z0-9]{16}|ASIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{20,}\.)/.test(body)) {
      throw new Error('Invalid skill instructions for ' + skill);
    }
    return `--- BEGIN SKILL: ${skill} ---\n${body}\n--- END SKILL: ${skill} ---`;
  }).join('\n\n');
}
