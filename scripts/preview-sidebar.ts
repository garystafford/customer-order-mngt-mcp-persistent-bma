import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { previewOrders } from './sidebar-fixtures';

const dir = 'dist/sidebar';
mkdirSync(dir, { recursive: true });
execFileSync(process.execPath, ['sidebar/build.mjs', dir], { stdio: 'inherit' });
const html = readFileSync(dir + '/orders.html', 'utf8');
const orders = { Managers: previewOrders('Managers'), Representatives: previewOrders('Representatives') };
const encode = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
const path = 'dist/Customer-Order-Management.html';
writeFileSync(path, `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Customer Order Management · Sidebar preview</title>
<style>
body{margin:0;height:100vh;height:100dvh;display:flex;flex-direction:column;font:13px system-ui,sans-serif;color:#d5e3df;background:#182d2d}
header{display:flex;align-items:center;justify-content:space-between;padding:8px 3.5%;gap:9px;flex-wrap:wrap}
select,output{font:inherit;color:white}select{background:#284342;border:1px solid #55716e;border-radius:7px;padding:5px}
iframe{width:100%;border:0;flex:1}output{padding:6px}output[hidden]{display:none}
</style></head><body>
<header><span>Sidebar preview</span><output hidden tabindex="-1"></output>
<select aria-label="Preview role"><option value="Managers">Manager</option><option value="Representatives">Representative</option></select></header>
<iframe sandbox="allow-scripts" title="Customer Order Management"></iframe>
<script>
const app = document.querySelector('iframe'), role = document.querySelector('select'), link = document.querySelector('output');
const orders = ${encode(orders)};
const webOrigin = 'https://orders.example.test';
const result = () => ({
  content: [{ type:'text', text:'Customer Order Management' }],
  structuredContent: { role:role.value, orders:orders[role.value], webOrigin, expiresAt:Math.floor(Date.now()/1000)+3600 }
});
const send = message => app.contentWindow.postMessage({ jsonrpc:'2.0', ...message }, '*');
const refresh = () => {
  link.hidden = true;
  send({ method:'ui/notifications/tool-result', params:result() });
};
role.onchange = refresh;
window.addEventListener('message', ({source,data}) => {
  if (source !== app.contentWindow || data?.jsonrpc !== '2.0') return;
  const {id,method,params} = data;
  if (method === 'ui/notifications/initialized') return refresh();
  if (id === undefined) return;
  if (method === 'ui/initialize') return send({ id, result:{
    protocolVersion:params.protocolVersion, hostInfo:{name:'Local preview',version:'1'},
    hostCapabilities:{openLinks:{},serverTools:{}},
    hostContext:{theme:matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light',displayMode:'fullscreen'}
  }});
  if (method === 'tools/call' && params.name === 'open_orders') return send({id,result:result()});
  if (method === 'ui/open-link') {
    const order = orders[role.value].find(item => webOrigin + '/?order=' + item.id === params.url);
    if (order) {
      link.textContent = 'Web app handoff for ' + order.id + ' (preview only)';
      link.hidden = false;
      link.focus();
      return send({id,result:{}});
    }
  }
  send({id,error:{code:-32601,message:'Unavailable in preview'}});
});
app.srcdoc = ${encode(html)};
</script></body></html>`);
console.log(path);
