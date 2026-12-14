# Customer Order Management plugin and OAuth

ChatGPT and Codex use the same plugin. Its three skills describe order review, refund requests and refund approval. The [manifest](../codex-plugins/customer-order-management/.codex-plugin/plugin.json) points to an [app mapping](../codex-plugins/customer-order-management/.app.json) that requires a registered workspace app named **Customer Operations**. That app connects to the MCP server on AWS.

The web assistant uses a [separate worker configuration](../plugin/customer-operations/.mcp.json) and the web application’s own Cognito session. The [saved Bedrock agent](../README.md#saved-agent) uses the same skill instructions as the workspace plugin. The Orders API enforces record access on both paths.

## Configure another workspace

Start with a [deployed backend and seeded accounts](build-plan.md). If your workspace already has an approved app pointing to this deployment, confirm its callback and app ID, then [build the plugin](#rebuild). Otherwise, register a custom MCP server in the target workspace. You may need a workspace administrator to create the connection and grant users access.

### 1. Get the connection settings

Run this command in the project root to print the public connection settings from your deployment.

```sh
node - <<'NODE'
const outputs = require('./cdk-outputs-all.json')
const identity = outputs.PluginAuthIdentity ?? outputs['openai-agents-api-plugin-auth-demo-identity']
const { McpResource, CodexClientId } = identity
console.log('MCP server URL', McpResource)
console.log('OAuth client ID', CodexClientId)
console.log('Scopes', 'openid', McpResource + '/invoke')
NODE
```

In [Plugins](https://chatgpt.com/plugins), add a custom MCP server using these settings.

| Field          | Value                                                    |
| -------------- | -------------------------------------------------------- |
| Name           | Customer Operations                                      |
| Server URL     | The full `McpResource` URL, including `/mcp`             |
| Authentication | OAuth authorization code with PKCE (S256)                |
| Client ID      | `CodexClientId` from the identity stack                  |
| Client secret  | Leave blank. This Cognito client is public.              |
| Scopes         | `openid` and the full resource URL followed by `/invoke` |

### 2. Register the hosted redirect

Copy the exact HTTPS redirect URI supplied for the app into the `context.chatGptOAuthCallbacks` array in [cdk.json](../cdk.json). Preserve any other callbacks still in use. The project handles the Codex loopback URI separately.

Review the identity stack diff and deploy the updated allowlist. Refresh the combined output file so the verification commands can use the deployed client settings.

```sh
node scripts/aws-env.mjs node_modules/.bin/cdk diff PluginAuthIdentity --exclusively --no-lookups --no-change-set
node scripts/aws-env.mjs node_modules/.bin/cdk deploy --all --method direct --no-lookups --outputs-file cdk-outputs-all.json
```

Return to the workspace to finish creating the app and authorize a Cognito user. Confirm that the server exposes the expected tools. Record the workspace app ID beginning with `asdk_app_`. If the listing URL includes `plugin_asdk_app_…`, remove only the `plugin_` prefix. This ID identifies the registration in ChatGPT. The OAuth client ID identifies the public client in Cognito.

## Rebuild

The [GitHub repository](https://github.com/garystafford/customer-order-mngt-mcp-persistent-bma) contains the [source for the shared plugin](../codex-plugins/customer-order-management). Build the installable ZIP after registering **Customer Operations** in your workspace. Replace the placeholder with the app ID from that registration.

```sh
APP_ID='asdk_app_REPLACE_ME'
npm run plugin:zip -- --app-id "$APP_ID"
```

This command packages the manifest, app reference, icon and three skills in `dist/customer-order-management-2.2.0.zip`. It sets the app ID only in the generated ZIP. Each build replaces the ZIP for that version. Distribute it within the matching workspace.

### Updating local plugin files

If you edit the [source skills](../plugin/customer-operations/skills) or [icon](../web/favicon.svg), regenerate the marketplace files before packaging. Running the generator without an app ID preserves the existing local mapping.

```sh
python3 scripts/package-codex-plugin.py
npm run plugin:zip -- --app-id "$APP_ID"
```

For a private local marketplace installation, `python3 scripts/package-codex-plugin.py --app-id "$APP_ID"` writes the registration into the local `.app.json`. You can then run `npm run plugin:zip` without an override. Keep the public source mapping set to `asdk_app_REPLACE_ME`.

If you changed the shared skills, run `npm run plugin:build` and [redeploy the operations stack](build-plan.md#2-configure-the-worker-and-deploy-all-stacks) to update the saved agent. Run `npm run agent:verify`, then choose **New chat** in the web application to pick up the revised instructions.

## Install or update

1. In the target workspace, open [Plugins](https://chatgpt.com/plugins). Upload the generated `dist/customer-order-management-<version>.zip` as a new plugin or as an update to the existing listing.
2. Verify that the listing requires **Customer Operations**. Make both the app and plugin available to the intended users.
3. Install **Customer Order Management**. Connect **Customer Operations** and sign in with one of the Cognito accounts created during [deployment](build-plan.md).
4. Select the same workspace in Codex. Confirm the plugin is enabled and the required app is connected. Open a new session in each client and [verify a read](#verify-the-plugin).

## Refresh the sidebar

The [server](../services/sidebar.ts) publishes the dashboard and its `open_orders` launcher. After deploying changes to the operations stack, refresh the tools for **Customer Operations** in the workspace. The same plugin can continue to reference the registration. A change to the dashboard alone does not require a new plugin ZIP.

Open **Customer Order Management** from the ChatGPT sidebar. Compare the results with `list_orders` for the same login. The dashboard uses the app-only launcher, so the four business tools can appear in Codex without `open_orders`. See the [request sequence and offline preview](../README.md#chatgpt-sidebar).

## Verify the plugin

Select **Customer Order Management** in a new ChatGPT conversation and ask the following question.

> Use list_orders to count my visible orders and total their value in USD. Include cancelled orders and use the original amounts before refunds. Do not change anything.

For a signed-in Codex CLI with access to the same workspace plugin, use single quotes so the shell passes the skill name unchanged.

```sh
codex exec 'Use the customer-order-management plugin and its $review-order skill. Read only. Call list_orders and show the count and total value of all visible orders, including cancelled orders, before refunds.'
```

Check the tool activity for a fresh `list_orders` result. With the [seed data](../services/fixtures.ts), the expected values are as follows.

| Cognito account              | Orders |     Total | Direct lookup of ORD-1099 |
| ---------------------------- | -----: | --------: | ------------------------- |
| `representative@example.com` |      6 | $1,122.00 | 403 Forbidden             |
| `manager@example.com`        |      7 | $2,561.00 | 200 OK                    |

### Independent checks

| Command                                             | What it checks                                                                                                                                                                 |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `node_modules/.bin/tsx scripts/test-codex-oauth.ts` | Local app mapping and hosted callback format after configuring the private marketplace. This offline check reads the local mapping and ignores ZIP overrides.                  |
| `python3 scripts/test-codex-tools.py`               | The signed-in Codex profile has one enabled installation and the expected app exposes all four tools. It reads metadata only. For a ZIP override, append `--app-id "$APP_ID"`. |
| `npm run identity:test -- --chatgpt --http`         | The deployed Cognito callback, token checks and MCP server permissions for both seeded accounts. It exchanges its own authorization code without signing the desktop user in.  |

If a client lists the skills but cannot call a tool, check the workspace, app ID, connection status and allowed actions. If authorization fails at the redirect, compare the full URI shown by the workspace with the callback deployed to Cognito. Run the read in each client to confirm end-to-end access.

## Switch accounts

Change the linked account in the **Customer Operations** connection settings. If the hosted login reuses the previous identity, disconnect the app, sign out of that Cognito browser session and reconnect as the next user. Signing out of the web application alone leaves the workspace connection in place. Start a fresh conversation and repeat the access check.
