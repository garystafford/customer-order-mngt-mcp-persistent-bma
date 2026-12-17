# Customer Order Management plugin and OAuth

**Customer Order Management 2.2.1** shares three skills for order review, refund requests and refund approval. First [deploy the backend and seed the demo users](build-plan.md#deploy-the-stacks). Then choose one installation per client.

| Installation                                              | Connection                                                                                                                                                                                  |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ChatGPT and managed Codex](#configure-another-workspace) | The [source manifest](../plugin/.codex-plugin/plugin.json) sets `apps` to [`./.app.json`](../plugin/.app.json). The required **Customer Operations** app handles the hosted OAuth callback. |
| [Local Codex desktop and CLI](#local-codex)               | The generated plugin connects directly to `customer_operations` using Cognito OAuth with PKCE and a loopback callback. It works without a workspace app.                                    |

The web assistant uses a [separate worker configuration](../config/mcp.json) and the web application’s own Cognito session. The [saved Bedrock agent](../README.md#saved-agent) uses the same skill instructions as the workspace plugin. The Orders API enforces record access for every client.

## Configure another workspace

If your workspace already has an approved app pointing to this deployment, confirm its callback and app ID, then [package a ZIP](#rebuild) or [configure GitHub sync](#private-github-import). Otherwise, register a custom MCP server in the target workspace. You may need a workspace administrator to create the connection and grant users access.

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

The [GitHub repository](https://github.com/garystafford/customer-order-mngt-mcp-persistent-bma) contains the [source for the shared plugin](../plugin). Build the installable ZIP after registering **Customer Operations** in your workspace. Replace the placeholder with the app ID from that registration.

```sh
APP_ID='asdk_app_REPLACE_ME'
npm run plugin:zip -- --app-id "$APP_ID"
```

This command packages the manifest, app reference, icon and three skills in `dist/customer-order-management-2.2.1.zip`. It sets the app ID only in the generated ZIP. Each build replaces the ZIP for that version. Distribute it within the matching workspace.

### Updating local plugin files

Edit the [skills](../plugin/skills), [manifest](../plugin/.codex-plugin/plugin.json) or [plugin icon](../plugin/assets/favicon.svg) directly in [`plugin/`](../plugin). The [workspace marketplace](../.agents/plugins/marketplace.json), the ZIP command and the local build all read this directory. If you add, remove or rename a skill, update the [ordered skill list](../infra/plugin.ts) for Bedrock as well.

For a ZIP listing, rerun the ZIP command after editing. For GitHub sync, update your private source. For local Codex, regenerate and reinstall the [local marketplace](#local-codex). Keep the public source mapping set to `asdk_app_REPLACE_ME`.

If you changed the shared skills, run `npm run plugin:build` and [redeploy the operations stack](build-plan.md#2-configure-the-worker-and-deploy-all-stacks) to update the saved agent. Run `npm run agent:verify`, then choose **New chat** in the web application to pick up the revised instructions.

## Install or update

### Workspace ZIP

In the target workspace, open [Plugins](https://chatgpt.com/plugins). Upload the generated `dist/customer-order-management-2.2.1.zip` as a new plugin or an update to a listing managed by ZIP. [Configure access](#workspace-access) before testing.

### Private GitHub import

A workspace administrator can [import and sync a marketplace from GitHub](https://learn.chatgpt.com/docs/enterprise/plugin-management) instead of uploading a ZIP. Use a private copy of the source that the importing administrator can read.

1. Set your registered app ID in [`plugin/.app.json`](../plugin/.app.json) in the private copy. The ZIP override does not affect GitHub imports. The [root marketplace](../.agents/plugins/marketplace.json), `orders-public-workspace`, points to `./plugin`.
2. Leave `pluginId` absent for a new listing. To migrate an existing listing, confirm the same workspace, the exact name `customer-order-management` and the listing’s ID after `/plugins/` in its admin URL. Add that ID as `pluginId` beside `name` in the private marketplace entry only. A listing managed by another GitHub source cannot migrate this way. **Migration preserves sharing and settings but prevents future ZIP updates to that listing.**
3. In **Admin → Plugins → Add → Import marketplace**, enter the private repository URL, leave **Path** empty and select the branch to follow. Authorize access, import and check the result. Review later sync reports for individual plugin errors.

### Workspace access

Set installation and authentication policies in the workspace. Enable both **Customer Order Management** and **Customer Operations** for the intended roles and review allowed actions. Importing a plugin does not grant app access. Install the plugin, connect the app and sign in with a [seeded Cognito account](build-plan.md#3-seed-accounts-and-orders-then-publish-the-ui). Select the same workspace in managed Codex. Keep one installation enabled per client and [verify a read](#verify-the-plugin).

### Local Codex

After [configuring and deploying all stacks](build-plan.md#2-configure-the-worker-and-deploy-all-stacks), follow the [local installation commands](../README.md#install-and-sign-in). The command `npm run plugin:local` creates `dist/local-marketplace/.agents/plugins/marketplace.json` and `dist/local-marketplace/plugin/`. The generated manifest sets `mcpServers` to `./.mcp.json` from [`config/codex-mcp.json`](../config/codex-mcp.json) and omits the workspace app reference. Use the generated marketplace for `customer-order-management@orders-public-marketplace`. Installing from the repository root selects the workspace configuration.

### Local desktop dashboard

After signing in locally, open **More → Customer Order Management** in the desktop sidebar. Restart the desktop app if a newly installed plugin does not appear. On macOS, open the local dashboard directly with the following command.

```sh
open 'codex://plugins/customer-order-management@orders-public-marketplace/app/open_orders'
```

Run `python3 scripts/test-codex-tools.py --dashboard` for a read-only check of the local server’s `open_orders` launcher, HTML resource and visible order IDs against `list_orders`. This reads orders and cannot confirm sidebar placement or rendering. The CLI has no sidebar.

## Refresh the sidebar

The [server](../services/sidebar.ts) publishes the dashboard and its `open_orders` launcher. After deploying changes to the operations stack, refresh the tools for **Customer Operations** in the workspace. The same plugin can continue to reference the registration. A change to the dashboard alone does not require a new plugin ZIP.

Open **Customer Order Management** from the ChatGPT sidebar. Compare the results with `list_orders` for the same login. The dashboard uses the app-only launcher, so the four business tools can appear in Codex without `open_orders`. See the [request sequence and offline preview](../README.md#chatgpt-sidebar).

## Verify the plugin

Select **Customer Order Management** in a new ChatGPT conversation and ask the following question.

> Use list_orders to count my visible orders and total their value in USD. Include cancelled orders and use the original amounts before refunds. Do not change anything.

In a signed-in Codex CLI using either installation, keep the single quotes so the shell passes the skill name unchanged.

```sh
codex exec 'Use the customer-order-management plugin and its $review-order skill. Read only. Call list_orders and show the count and total value of all visible orders, including cancelled orders, before refunds.'
```

Check the tool activity for a fresh `list_orders` result. With the [seed data](../services/fixtures.ts), the expected values are as follows.

| Cognito account              | Orders |     Total | Direct lookup of ORD-1099 |
| ---------------------------- | -----: | --------: | ------------------------- |
| `representative@example.com` |      6 | $1,122.00 | 403 Forbidden             |
| `manager@example.com`        |      7 | $2,561.00 | 200 OK                    |

### Independent checks

| Command                                             | What it checks                                                                                                                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node_modules/.bin/tsx scripts/test-codex-oauth.ts` | Checks the local configuration and any configured hosted callbacks offline. It reports unconfigured placeholders. Append `--hosted` to exercise hosted login after configuring the endpoint and registering the HTTPS callback. |
| `python3 scripts/test-codex-tools.py`               | Checks the signed-in local Codex installation and tool metadata for `customer_operations`. Use `--dashboard` only for the direct connection.                                                                                    |
| `python3 scripts/test-codex-tools.py --workspace`   | Checks the registered app and its tools using the configured private mapping. For a ZIP override or the public placeholder, use `python3 scripts/test-codex-tools.py --app-id "$APP_ID"`.                                       |
| `npm run identity:test -- --chatgpt --http`         | Checks the deployed hosted callback, tokens and MCP permissions for both seeded accounts. It exchanges its own authorization code without signing the desktop user in.                                                          |

If only skills appear locally, check `codex mcp list` for `customer_operations`, the enabled marketplace and its OAuth status. For workspace installs, check the app ID, connection and allowed actions. If a redirect fails, compare the client’s full callback URI with the Cognito allowlist. [Verify a read](#verify-the-plugin) in each client.

## Switch accounts

For a workspace installation, change the linked account in the **Customer Operations** connection settings. If the hosted login reuses the previous identity, disconnect the app, sign out of that Cognito browser session and reconnect as the next user. Signing out of the web application alone leaves the workspace connection in place. Start a fresh conversation and repeat the access check.

For local Codex, run `codex mcp logout customer_operations`, sign out of the prior Cognito browser session and run `codex mcp login customer_operations`. Open a fresh session and verify the visible orders.
