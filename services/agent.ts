import { buildAgentDefinition, executePlan, ManagedAgentError, type ConversationOptions } from './bedrock';
import { callMcpTool } from './mcp-client';
import type { OrderResult } from './order-actions';
import type { Session } from './web';

const plugin: { name:string; description:string; resource:string; skills:string } = require('./plugin-bundle.json');
export type Trace = { tool:string; status?:number; traceId?:string };
type Input = ConversationOptions & {
  session:Session; message:string; orderId?:string;
  ensureActive?:()=>Promise<void>;
  observe?:(tool:string,args:Record<string,unknown>,result:OrderResult)=>void;
};
type Result = { answer:string; tools:string[]; traces:Trace[] };
const names = new Set(['get_order','list_orders','request_refund','approve_refund']);
const tools={names:[...names],fields:['orderId','reason']};

export function savedAgentDefinition() {
  if (!plugin.skills?.trim()) throw new ManagedAgentError('configuration','missing_skills');
  const guidance=[
    'You are the assistant for Customer Order Management.',
    'Use customer_operations tools for order facts. The selected order is context only. Honor explicit order IDs in the request.',
    'Use the current selectedOrder for “this order”. Use the conversation for references like “those orders” or “the larger one”. If a follow-up refund lacks an order ID or an explicit reference to this selected order, ask which order to refund.',
    'list_orders takes no arguments. All other tools require orderId. For distinct IDs use one get_order per ID.',
    'Only request_refund takes reason. Require a direct request with a reason in the current message and a fresh eligible get_order in this turn. Copy the user’s exact stated reason.',
    'Never submit approval for a manager. Approval requires explicit confirmation in the Customer Order Management dashboard. Report the verified refund status without routine demo or payment disclaimers. Never claim funds were transferred.',
    plugin.skills,
  ].join('\n');
  return buildAgentDefinition(guidance,tools);
}

// Read only the outer tool response. Never derive a trace from free-form model text or order data.
export function extractTrace(name:string, output:unknown, depth=0):Trace | undefined {
  const tool = name.split('__').at(-1)!;
  if (!names.has(tool) || depth > 6) return;
  if (typeof output === 'string') {
    try { return extractTrace(tool,JSON.parse(output),depth+1); } catch { return; }
  }
  if (!output || typeof output !== 'object') return;
  const row = output as Record<string,unknown>;
  const { status, traceId } = row;
  if (typeof status === 'number' && Number.isInteger(status) && status>=100 && status<600 &&
      typeof traceId === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(traceId))
    return { tool, status, traceId };
  for (const child of Array.isArray(output) ? output : [row.content,row.text,row.result,row.output]) {
    const found = extractTrace(tool,child,depth+1);
    if (found) return found;
  }
}


// A skill can guide the model, but only the worker can authorize an MCP write.
// Accept a direct instruction and an explicit reason. Fall back to clarification on ambiguity.
function requestedRefund(message:string, selected?:string, followUp=false) {
  const text=message.trim();
  if (/\?|\b(?:never|not|without|unless|if|eligible|eligibility|hypothetical|read.only|only check|don['’]t)\b/i.test(text)) return;
  const command=/^(?:please\s+)?(?:(?:request|submit|issue|initiate|process|start|create|file)\s+(?:(?:a|the)\s+)?(?:full\s+)?refund(?:\s+request)?|refund)\b/i.exec(text);
  if (!command) return;
  const ids=text.match(/\bORD-\d{4}\b/gi) ?? [];
  const id=ids.length===1 ? ids[0].toUpperCase() : ids.length===0 ? selected : undefined;
  if (!id) return;
  const rest=text.slice(command[0].length).trim();
  // In a continued conversation an implicit target might be a previously discussed order.
  // The current request must name the order or explicitly point at the current selection.
  if (!ids.length && followUp && !/^(?:for\s+)?(?:this order|the selected order)\b/i.test(rest)) return;
  const detail=/^(?:(?:for\s+)?(?:order\s+)?(?:ORD-\d{4}|this order|the selected order)\b)?[\s.,:–-]*(?:reason\s*:\s*|because(?:\s+of)?\s+|due to\s+|for\s+)([^\r\n]{1,241})$/i.exec(rest);
  const reason=detail?.[1].trim();
  if (reason && !/\bORD-\d{4}\b/i.test(reason) && /[\p{L}\p{N}]/u.test(reason)) return {id,reason};
}

export async function runAgent({session,message,orderId,ensureActive,observe,conversation,onCreated,onComplete}:Input):Promise<Result> {
  if (process.env.MCP_RESOURCE!==plugin.resource || !plugin.skills?.trim())
    throw new ManagedAgentError('configuration','plugin_mismatch');
  const traces:Trace[]=[];
  const forbidden=[session.accessToken,session.csrf,session.sub,session.id,session.id.replace(/^session#/, '')]
    .filter(x=>x && x.length>12);
  if (conversation) forbidden.push(conversation.sessionId,conversation.lastReply);
  const safe=(text:string) => {
    if (forbidden.some(value=>text.includes(value)) || /\b(?:sk-[\w-]{25,}|eyJ[\w-]{20,}\.)/.test(text))
      throw new ManagedAgentError('dispatch','unsafe_content');
    return text;
  };
  safe(message);
  const refund=requestedRefund(message,orderId,Boolean(conversation));
  let submitted=false;
  const reviewed=new Map<string,NonNullable<OrderResult['data']['order']>>();
  const answer=await executePlan({
    conversation,onComplete,validateAnswer:safe,
    onCreated:async id=>{
      forbidden.push(id);
      await onCreated?.(id);
    },
    input:JSON.stringify({authenticatedGroup:session.group,message,selectedOrder:orderId}),...tools,
    perform:async({tool,args})=>{
      if (tool==='approve_refund' && (session.group!=='Representatives' || !/\bapprov(?:e|al)\b/i.test(message)))
        return {error:'Use the manager confirmation dialog. No action taken.'};
      if (tool==='request_refund') {
        const row=reviewed.get(args.orderId);
        const normalize=(value:string)=>value.trim().replace(/[.!]$/,'').toLowerCase();
        if (submitted || !refund || refund.id!==args.orderId || !row?.eligible || row.status!=='Delivered' ||
            row.refundStatus!=='none' || !args.reason?.trim() || normalize(refund.reason)!==normalize(args.reason))
          return {error:'No change made. Ask for a direct instruction in the form "Request a refund for ORD-1234. Reason: <reason>".'};
        submitted=true;
      }
      safe(JSON.stringify(args));
      await ensureActive?.();
      const result=await callMcpTool(plugin.resource,session,tool,args);
      if (tool==='get_order' && result.status===200 && result.data.order?.id===args.orderId)
        reviewed.set(args.orderId,result.data.order);
      const trace=extractTrace(tool,result);
      if (!trace) throw new ManagedAgentError('dispatch','missing_evidence');
      traces.push(trace);
      observe?.(tool,args,result);
      const observation={status:result.status,data:result.data};
      safe(JSON.stringify(observation));
      return observation;
    },
  });
  return {answer,traces,tools:traces.map(t=>t.tool)};
}
