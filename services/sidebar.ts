import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { dashboard } from './sidebar-schema';
import type { OrderResult, Principal } from './order-actions';

const uri = 'ui://orders/dashboard-v1.html';
const mimeType = 'text/html;profile=mcp-app';
export type Sidebar = { html: string; webOrigin: string };

export function registerSidebar(
  server: McpServer, sidebar: Sidebar, user: Principal, expiresAt: number, list: () => Promise<OrderResult>,
) {
  const { html, webOrigin } = sidebar;
  if (new URL(webOrigin).origin !== webOrigin || !webOrigin.startsWith('https://')) {
    throw new Error('Invalid order dashboard origin');
  }

  // Only the bridge talks to MCP. The separate web application handles approval in its own session.
  server.registerResource('orders-dashboard', uri, {
    title: 'Customer Order Management', mimeType,
  }, () => ({
    contents: [{
      uri, mimeType, text: html,
      _meta: { ui: { prefersBorder: false, csp: {
        connectDomains: [], resourceDomains: [], frameDomains: [], redirectDomains: [webOrigin],
      } } },
    }],
  }));

  // Opening from global navigation sends {}. Keep this tool out of model/worker planning.
  server.registerTool('open_orders', {
    title: 'Customer Order Management',
    description: 'Open the signed-in user’s orders and pending refunds in the sidebar.',
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
    _meta: {
      ui: { resourceUri: uri, visibility: ['app'] },
      'openai/ui': { entrypoints: [{ type: 'global' }] },
    },
  }, async () => {
    const { data, isError, status } = await list();
    const parsed = dashboard.safeParse({ role: user.group, orders: data.orders, webOrigin, expiresAt });
    if (isError || status !== 200 || !parsed.success) {
      return { isError: true, content: [{ type: 'text', text: 'Unable to load orders for this account.' }] };
    }
    return {
      content: [{ type: 'text', text: 'Customer Order Management' }],
      structuredContent: parsed.data,
    };
  });
}
