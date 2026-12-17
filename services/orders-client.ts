import { randomUUID } from 'node:crypto';
import { Sha256 } from '@aws-crypto/sha256-js';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { HttpRequest } from '@smithy/protocol-http';
import { SignatureV4 } from '@smithy/signature-v4';
import type { OrderRequest, Principal, OrderResult } from './order-actions';
import { recordCall } from './telemetry';

export type Credentials = ConstructorParameters<typeof SignatureV4>[0]['credentials'];

// Both adapters accept strict schemas. Neither accepts a caller-selected URL, verb or identity.
function route(request: OrderRequest): { path: string; payload?: object } {
  switch (request.name) {
    case 'list_orders': return { path: '/orders' };
    case 'get_order': return { path: '/orders/' + request.arguments.orderId };
    case 'request_refund': {
      const { orderId, reason } = request.arguments;
      return { path: '/orders/' + orderId + '/refund', payload: { reason } };
    }
    case 'approve_refund': {
      const { orderId, confirmationId } = request.arguments;
      return { path: '/orders/' + orderId + '/approve', payload: { confirmationId } };
    }
  }
}

export function createOrdersClient(
  config: { ordersUrl: string; region: string },
  service: 'web' | 'mcp',
  http = fetch,
  credentials: Credentials = defaultProvider(),
) {
  const orders = new URL(config.ordersUrl);
  if (orders.protocol !== 'https:' || orders.pathname !== '/' || orders.username || orders.password || orders.search || orders.hash) {
    throw new Error('Invalid orders API origin');
  }
  const signer = new SignatureV4({ credentials, service: 'execute-api', region: config.region, sha256: Sha256 });

  return async (user: Principal, request: OrderRequest, source: 'assistant' | 'plugin' | 'sidebar' = 'plugin'): Promise<OrderResult> => {
    const { path, payload } = route(request);
    const traceId = randomUUID();
    const method = payload ? 'POST' : 'GET';
    const url = new URL(path, orders);
    const body = payload ? JSON.stringify(payload) : undefined;
    let status = 502;
    let data: OrderResult['data'] = { error: 'ORDERS_UNAVAILABLE', message: 'Orders service unavailable' };
    const started = performance.now();
    try {
      const signed = await signer.sign(new HttpRequest({
        hostname: orders.hostname, protocol: orders.protocol, path: url.pathname, method, body,
        headers: {
          host: url.host, 'content-type': 'application/json',
          'x-demo-sub': user.sub, 'x-demo-group': user.group, 'x-demo-trace': traceId,
        },
      }));
      const response = await http(url, {
        method, body, headers: signed.headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      // Do not surface IAM errors, upstream headers or unexpected service responses to the caller.
      const result = await response.json() as OrderResult['data'];
      if (result?.traceId === traceId) {
        data = result;
        status = response.status;
      }
    } catch {
      // Never print exceptions that could include signing headers or payloads.
    }
    const durationMs = Math.round(performance.now() - started);
    // The sidebar launcher reads the same list as list_orders. Keep the actual REST operation in logs.
    const origin = service === 'web' ? 'direct' : source;
    await recordCall(user.sub, origin, origin === 'sidebar' ? 'open_orders' : request.name, traceId, status, durationMs);
    console.info(JSON.stringify({ service, transport: 'rest', traceId, tool: request.name, status }));
    return { status, data, traceId, isError: status >= 400,
      ...(service === 'web' ? { route: method + ' ' + path } : {}),
    };
  };
}
