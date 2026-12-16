import { ManagedAgentError } from './bedrock';
import { requestSchema, type OrderResult } from './order-actions';
import type { Session } from './web';

const noSession = () => new ManagedAgentError('dispatch', 'auth_required', 401);
const unavailable = () => new ManagedAgentError('dispatch', 'mcp_unavailable', 502);

// Only the agent worker imports this client. Its configured resource is checked against config/mcp.json.
export async function callMcpTool(
  resource: string, session: Session, name: string, args: Record<string, unknown> = {},
): Promise<OrderResult> {
  const parsed = requestSchema.safeParse({ name, arguments: args });
  if (!parsed.success) throw new ManagedAgentError('dispatch', 'invalid_input');
  if (session.expiresAt <= Math.floor(Date.now() / 1000)) throw noSession();
  const target = new URL(resource);
  if (target.protocol !== 'https:' || target.pathname !== '/mcp' || target.username || target.password || target.search || target.hash) throw unavailable();
  const signal = AbortSignal.timeout(22000);
  const protocol = '2025-11-25';
  const post = async (message: object) => {
    const response = await fetch(target, {
      method: 'POST', signal, redirect: 'error', body: JSON.stringify({ jsonrpc: '2.0', ...message }),
      headers: {
        authorization: 'Bearer ' + session.accessToken, 'mcp-protocol-version': protocol,
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
      },
    });
    if (response.status === 401) throw noSession();
    if (response.status === 403) throw new ManagedAgentError('dispatch', 'mcp_forbidden', 403);
    if (!response.ok) throw unavailable();
    return response;
  };
  try {
    const init = await post({ id: 1, method: 'initialize', params: {
      protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'customer-operations-agent', version: '1.0.0' },
    } });
    const first = await init.json() as { result?: { protocolVersion?: string } };
    if (first.result?.protocolVersion !== protocol) throw unavailable();
    const ack = await post({ method: 'notifications/initialized' });
    await ack.text();
    const result = await post({ id: 2, method: 'tools/call', params: parsed.data });
    const reply = await result.json() as { id: number; result?: { content?: { text: string }[]; isError?: boolean } };
    const text = reply.result?.content?.[0]?.text;
    if (reply.id !== 2 || !text) throw unavailable();
    const { status, data, traceId } = JSON.parse(text);
    if (!Number.isInteger(status) || typeof traceId !== 'string' || !data || typeof data !== 'object') throw unavailable();
    return { status, data, traceId, isError: Boolean(reply.result?.isError || status >= 400) };
  } catch (error) {
    if (error instanceof ManagedAgentError) throw error;
    throw unavailable();
  }
}
