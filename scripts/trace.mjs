// Correlate only whitelisted evidence. Never print raw events, credentials or model text.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const project = 'openai-agents-api-plugin-auth-demo-operations';
const services = {
  web: 'ApplicationLogs', agent: 'AgentLogs', mcp: 'McpLogs', orders: 'OrderLogs',
};
const actions = {list:'list_orders', get:'get_order', refund:'request_refund', approve:'approve_refund'};

export function evidence(line, service, traceId) {
  const start = line.indexOf('{');
  if (start < 0) return;
  let event;
  try { event = JSON.parse(line.slice(start)); } catch { return; }
  if (event?.service !== service || (service === 'web' && event.transport !== 'rest')) return;
  const hit = service === 'agent' && Array.isArray(event.traces)
    ? event.traces.find(item => item?.traceId === traceId) : event;
  if (hit?.traceId !== traceId) return;
  const tool = service === 'orders' ? actions[hit.action] : hit.tool;
  const status = service === 'orders' ? hit.statusCode : hit.status;
  if (typeof tool !== 'string' || !/^[a-z_]{1,60}$/.test(tool) || !Number.isInteger(status)) return;
  return {service, tool, status,
    role: ['Managers','Representatives'].includes(event.group) ? event.group : '—',
    order: /^ORD-\d{4}$/.test(event.orderId) ? event.orderId : '—'};
}

export function tracePath(rows) {
  const api = rows.find(row => row.service === 'orders');
  if (!api || rows.some(row => row.status !== api.status || row.tool !== api.tool)) return;
  const has = name => rows.some(row => row.service === name);
  if (has('web')) return !has('mcp') && !has('agent') ? 'direct' : undefined;
  if (has('mcp')) return has('agent') ? 'agent' : 'mcp';
}

async function lookup(group, service, traceId) {
  if (!group?.startsWith(project+'-')) throw new Error('Unknown log group');
  const {stdout} = await run('aws', ['logs','filter-log-events','--log-group-name',group,
    '--filter-pattern','"'+traceId+'"','--query','events[].message','--output','json','--region','us-east-1'],
    {timeout:45000});
  for (const line of JSON.parse(stdout)) {
    const row = evidence(line, service, traceId);
    if (row) return row;
  }
}

async function main() {
  const [traceId, flag, ...rest] = process.argv.slice(2);
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(traceId ?? '') ||
      ![undefined,'--direct','--agent'].includes(flag) || rest.length) {
    console.error('Usage: npm run demo:trace -- <trace-id> [--direct|--agent]');
    process.exitCode = 1;
    return;
  }
  try {
    const outputs = JSON.parse(readFileSync('cdk-outputs-all.json','utf8'));
    const groups = outputs[project] ?? outputs.PluginAuthOperations;
    const events = await Promise.all(Object.entries(services).map(([service,key]) =>
      lookup(groups[key], service, traceId)));
    const rows = events.filter(Boolean);
    const path = tracePath(rows);
    console.log('Trace', traceId);
    console.table(rows);
    if (!path || (flag && flag !== '--'+path)) {
      console.error('Trace incomplete, inconsistent or on the wrong path. Check the ID and allow for CloudWatch ingestion.');
      process.exitCode = 1;
    } else {
      console.log({direct:'Web → REST API', agent:'Agent worker → MCP → REST API', mcp:'MCP → REST API'}[path]);
    }
  } catch {
    console.error('Unable to read the project logs. Check the stack outputs and AWS session.');
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
