import { isDeepStrictEqual } from 'node:util';

// This endpoint is pinned independently of the workspace app registration.
export const endpointPattern = /^https:\/\/[a-z0-9]+\.execute-api\.us-east-1\.amazonaws\.com\/mcp$/;
const config = require('../config/mcp.json');
export const mcpResource: string = config.mcpServers?.customer_operations?.url;
const expected = { mcpServers: { customer_operations: {
  type: 'http', url: mcpResource, bearer_token_env_var: 'MCP_ACCESS_TOKEN',
} } };
if (typeof mcpResource !== 'string' || (mcpResource !== 'https://mcp.example.invalid/mcp' && !endpointPattern.test(mcpResource)) ||
    !isDeepStrictEqual(config, expected)) {
  throw new Error('Unexpected server configuration in config/mcp.json');
}
