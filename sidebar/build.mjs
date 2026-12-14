import { buildSync } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Produce a self-contained MCP App. No external assets or authenticated order data in the resource.
const here = fileURLToPath(new URL('.', import.meta.url));
const read = path => readFileSync(join(here, path), 'utf8');
const { outputFiles } = buildSync({
  entryPoints: [join(here, 'dashboard.mts')], platform: 'browser', target: 'es2022',
  bundle: true, format: 'iife', minify: true, write: false, legalComments: 'inline',
});
const html = read('index.html')
  .replace('<!-- logo -->', () => read('../web/favicon.svg'))
  .replace('<!-- styles -->', () => '<style>' + read('styles.css') + '</style>')
  .replace('<!-- app -->', () => '<script>' + outputFiles[0].text.replace(/<\/script/gi, '<\\/script') + '</script>');
writeFileSync(join(process.argv[2], 'orders.html'), html);
