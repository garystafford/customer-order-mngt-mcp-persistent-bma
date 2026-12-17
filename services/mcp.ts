import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerSidebar, type Sidebar } from './sidebar';
import type { APIGatewayProxyEventV2WithJWTAuthorizer as Event, APIGatewayProxyStructuredResultV2 as Reply } from 'aws-lambda';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { orderId, reason, type OrderRequest, type Principal } from './order-actions';
import { createOrdersClient, type Credentials } from './orders-client';

type Settings = {
  resource: string;
  issuer: string;
  clients: string[];
  webClientId?: string;
  origins: string[];
  ordersUrl: string;
  sidebar: Sidebar;
  region: string;
};

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const confirmationId = z.string().regex(/^[A-Za-z0-9_-]{16,160}$/).optional();

function failure(statusCode: number, message: string): Reply {
  return {
    statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    body: JSON.stringify({ error: message }),
  };
}

// HTTP API may stringify Cognito's singleton group array as "[Managers]".
function single(value: unknown, expected: string): boolean {
  return value === expected || value === '[' + expected + ']' || value === JSON.stringify([expected]) ||
    (Array.isArray(value) && value.length === 1 && value[0] === expected);
}

// Signature validation is performed by the HTTP API JWT authorizer. Never use a
// caller-supplied subject, group, or role from tool arguments or request headers.
function principal(event: Event, config: Settings): Principal | Reply {
  const claims = event.requestContext.authorizer?.jwt?.claims;
  if (!claims || claims.token_use !== 'access' || claims.iss !== config.issuer ||
      !single(claims.aud, config.resource) || typeof claims.client_id !== 'string' ||
      !claims.client_id || !config.clients.includes(claims.client_id) ||
      typeof claims.sub !== 'string' || !uuid.test(claims.sub) ||
      !Number.isSafeInteger(Number(claims.exp)) || Number(claims.exp) <= Date.now() / 1000) {
    return failure(401, 'Invalid access token');
  }
  const group = (['Representatives', 'Managers'] as const).find(name => single(claims['cognito:groups'], name));
  if (!group || typeof claims.scope !== 'string' || !claims.scope.split(/\s+/).includes(config.resource + '/invoke')) {
    return failure(403, 'Insufficient permissions');
  }
  return { sub: claims.sub, group };
}

export function createMcpHandler(config: Settings, http = fetch, credentials?: Credentials) {
  const orders = createOrdersClient(config, 'mcp', http, credentials);

  return async (event: Event): Promise<Reply> => {
    if (event.requestContext.http.method !== 'POST') return failure(405, 'POST required');
    const headers = new Headers();
    for (const [key, value] of Object.entries(event.headers)) {
      if (value !== undefined) headers.set(key, value);
    }
    const origin = headers.get('origin');
    if (origin !== null && (!origin || !config.origins.includes(origin))) return failure(403, 'Origin denied');
    const user = principal(event, config);
    if (!('sub' in user)) return user;
    const body = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : event.body ?? '';
    if (Buffer.byteLength(body) > 65536) return failure(413, 'Request too large');
    if (body.trimStart().startsWith('[')) return failure(400, 'One MCP message per request');

    // No process-global session data. A warm Lambda can serve different users on successive requests.
    const server = new McpServer({ name: 'customer-operations', version: '1.0.0' });
    // Only the web worker uses the web OAuth client. Classify each validated request independently.
    const clientId = event.requestContext.authorizer.jwt.claims.client_id;
    const source = clientId === config.webClientId ? 'assistant' : 'plugin';
    const call = async (request: OrderRequest): Promise<CallToolResult> => {
      const { isError, ...result } = await orders(user, request, source);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], isError };
    };
    const read = { readOnlyHint: true, openWorldHint: false };
    server.registerTool('list_orders', {
      description: 'List the orders visible to the signed-in user.',
      inputSchema: z.strictObject({}), annotations: read,
    }, args => call({ name: 'list_orders', arguments: args }));
    server.registerTool('get_order', {
      description: 'Review one order, its refund eligibility and current refund status.',
      inputSchema: z.strictObject({ orderId }), annotations: read,
    }, args => call({ name: 'get_order', arguments: args }));
    server.registerTool('request_refund', {
      description: 'Submit a refund request for the full order amount with an explicit user-provided reason.',
      inputSchema: z.strictObject({ orderId, reason }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, args => call({ name: 'request_refund', arguments: args }));
    server.registerTool('approve_refund', {
      description: 'Approve a pending refund. Requires a manager and a fresh confirmation from the app. Never invent a confirmation.',
      inputSchema: z.strictObject({ orderId, confirmationId }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, args => call({ name: 'approve_refund', arguments: args }));

    registerSidebar(server, config.sidebar, user, Number(event.requestContext.authorizer.jwt.claims.exp),
      () => orders(user, { name: 'list_orders', arguments: {} }, 'sidebar'));

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: 65536,
    });
    try {
      await server.connect(transport);
      const forwarded = new Headers();
      for (const key of ['accept', 'content-type', 'mcp-protocol-version']) {
        const value = headers.get(key);
        if (value !== null) forwarded.set(key, value);
      }
      const response = await transport.handleRequest(new Request(config.resource, {
        method: 'POST', headers: forwarded, body,
      }));
      return {
        statusCode: response.status,
        headers: { 'content-type': response.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' },
        body: await response.text(),
      };
    } catch {
      return failure(500, 'MCP request failed');
    } finally {
      await server.close();
    }
  };
}

let handle: ReturnType<typeof createMcpHandler> | undefined;
export const handler = async (event: Event): Promise<Reply> => {
  const { MCP_RESOURCE, ISSUER, CLIENT_IDS, ALLOWED_ORIGINS, ORDERS_URL, AWS_REGION, ORDERS_WEB_ORIGIN } = process.env;
  if (!MCP_RESOURCE || !ISSUER || !CLIENT_IDS || !ORDERS_URL || !AWS_REGION || !ORDERS_WEB_ORIGIN) return failure(500, 'Configuration missing');
  if (event.requestContext.http.method === 'GET' && ['/.well-known/oauth-protected-resource/mcp','/.well-known/oauth-protected-resource'].includes(event.rawPath)) {
    return {statusCode:200,headers:{'content-type':'application/json','cache-control':'no-store'},
      body:JSON.stringify({resource:MCP_RESOURCE,authorization_servers:[ISSUER],scopes_supported:[MCP_RESOURCE+'/invoke'],bearer_methods_supported:['header']})};
  }
  handle ??= createMcpHandler({
    sidebar: { html: readFileSync(join(__dirname, 'orders.html'), 'utf8'), webOrigin: ORDERS_WEB_ORIGIN },
    region: AWS_REGION, resource: MCP_RESOURCE, issuer: ISSUER, ordersUrl: ORDERS_URL,
    webClientId: process.env.WEB_CLIENT_ID,
    clients: CLIENT_IDS.split(',').map(value => value.trim()),
    origins: (ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean),
  });
  return handle(event);
};
