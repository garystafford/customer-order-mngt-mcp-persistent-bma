// Run node scripts/embed-diagrams.mjs after updating docs/diagrams.
import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const file = new URL('../web/index.html',import.meta.url);
const html = readFileSync(file,'utf8');
const names = ['web-architecture','web-direct','web-request','work-architecture','work-oauth','work-sidebar','codex-architecture','codex-oauth','authorization','telemetry'];
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const diagrams = [...readme.matchAll(/!\[[^\]]*\]\(docs\/diagrams\/([a-z-]+)\.svg\)/g)].map(match => match[1]);
assert.deepEqual(diagrams.sort(), [...names].sort(), 'The README and viewer must use the same diagrams');
const templates = names.map(name=>{
  const url = new URL('../docs/diagrams/'+name+'.svg',import.meta.url);
  let source = readFileSync(url,'utf8').trim();
  assert(source.startsWith('<svg ') && !/<(script|foreignObject|image|use|style)\b|\son\w+=|href\s*=/i.test(source));
  if (/direct|request|oauth|sidebar|telemetry/.test(name)) {
    let steps = 0;
    source = source.replace(/<path d="M[\d.]+ [\d.]+ L[\d.]+ [\d.]+" [^>]*stroke-width="1\.9"[^>]*\/>\s*<path transform="[^>]*\/>\s*(?:<rect [^>]*\/>\s*)?<text [^>]*>[^<]+<\/text>/g, row=>{
      steps++;
      return row.replace('<path ', '<path data-flow-step="'+steps+'" ');
    });
    assert(steps>3 && steps===(source.match(/stroke-width="1\.9"/g)||[]).length,name+' sequence format changed');
  }
  return '<template id="av-'+name+'">'+source+'</template>';
}).join('\n');
const section = /<!-- diagrams:start -->[\s\S]*?<!-- diagrams:end -->/;
assert(section.test(html));
const updated = html.replace(section,()=> '<!-- diagrams:start -->\n'+templates+'\n<!-- diagrams:end -->');
if (process.argv.includes('--check')) assert(updated===html,'Run node scripts/embed-diagrams.mjs');
else writeFileSync(file,updated);
