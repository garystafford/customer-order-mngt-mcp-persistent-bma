# Customer Order Management

[Architecture](#architecture) · [Telemetry](#watch-calls-in-telemetry-new-feature-in-221) · [Shared plugin](#one-plugin-for-chatgpt-work-and-codex) · [Codex](#codex-architecture) · [ChatGPT Work](#plugin-flow-in-chatgpt-work) · [Sidebar](#chatgpt-sidebar) · [Demo identities](#demo-identities) · [Authentication](#credentials-and-authentication) · [Run the demo](#run-the-demo) · [Follow-ups](#try-a-follow-up) · [Setup](#initial-setup) · [Verification](#verify-an-existing-deployment) · [Changelog](CHANGELOG.md)

A custom web assistant, ChatGPT and Codex share three order-management skills and an AWS-hosted Model Context Protocol (MCP) server. The Orders REST API applies the same access rules to every client. Sign in as a manager to see seven orders, then as a representative to see six. The missing order illustrates where the API enforces assignment.

The web assistant uses one [saved agent](#saved-agent) in Amazon Bedrock Managed Agents for OpenAI. Each signed-in conversation has its own Bedrock session. ChatGPT and managed Codex connect through a registered workspace app. Local Codex can connect directly to the same MCP server.

## Initial setup

Clone the [GitHub repository](https://github.com/garystafford/customer-order-mngt-mcp-persistent-bma) and open the project directory.

```sh
git clone https://github.com/garystafford/customer-order-mngt-mcp-persistent-bma.git
cd customer-order-mngt-mcp-persistent-bma
```

Use Node.js 24, npm and Python 3.8 or later. Run the local checks before connecting an AWS account.

```sh
npm ci
npm run check
```

This validates the shared skills and MCP settings, runs the TypeScript and Python tests and synthesizes three AWS CDK stacks. The source uses placeholders for the MCP server URL, Bedrock model and registered app. You can [preview the ChatGPT sidebar](#chatgpt-sidebar) locally without an AWS account.

1. [Deploy on AWS](docs/build-plan.md) in `us-east-1`. Select a compatible Bedrock profile, create the identity stack and run `npm run plugin:configure` to use its MCP endpoint. Deploy all three stacks to create the saved agent, then seed the two users and publish the web assets.
2. Open the `PluginAuthWeb.SiteUrl` output from your deployment. [Compare the two accounts](#run-the-demo) in separate browser profiles.
3. For ChatGPT or managed Codex, [register the workspace app](docs/codex-oauth.md#configure-another-workspace). For [local Codex](#install-and-sign-in), generate the direct MCP installation. The web application and local Codex work independently of workspace registration.

The [source skills](plugin/skills), [AWS infrastructure](infra), [Lambda handlers](services), [web UI](web) and [tests](test) are included. Deployment outputs and generated credentials stay local.

## Architecture

The Orders REST API runs behind Amazon API Gateway. It checks the user’s tenant, role and assignment on every request. The client determines how a request reaches that API.

| Starting point                                                                       | How an order lookup works                                                                                                                                                  |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Web application](#direct-request)                                                   | The web Lambda checks the browser session and signs the REST request directly.                                                                                             |
| [Web assistant](#web-assistant-flow)                                                 | A Lambda worker validates each tool request from Amazon Bedrock Managed Agents and calls the Model Context Protocol (MCP) server with the web user’s Cognito access token. |
| [ChatGPT Work](#plugin-flow-in-chatgpt-work) or managed [Codex](#codex-architecture) | The registered **Customer Operations** app calls the MCP server with the connected user’s access token.                                                                    |
| [Local Codex](#install-and-sign-in)                                                  | Codex calls the same MCP server directly with the Cognito access token for `customer_operations`.                                                                          |
| [ChatGPT sidebar](#chatgpt-sidebar)                                                  | ChatGPT opens the dashboard from the MCP server and calls `open_orders` for the connected user. Search and filters run locally. No prompt or model call is needed.         |

The MCP Lambda signs its own requests to the Orders API. The web Lambda and MCP Lambda use separate IAM roles and include the verified user ID and group in the signature. The business API applies the same record checks to both callers.

[![Customer Order Management · Web architecture. The web Lambda calls the Orders REST API directly for manual actions. One saved agent serves all users. Each chat has its own Bedrock session. Each message starts a separate job. The worker calls the MCP server, which reaches the same REST API.](docs/diagrams/web-architecture.svg)](docs/diagrams/web-architecture.svg)

### Explore the diagrams

Sign in to the web application and open **Architecture** in the header.

- **Web application** shows the infrastructure, a direct REST request and an assistant request through Bedrock and the MCP server.
- **Plugin → ChatGPT Work** shows the shared plugin and its registered app. Compare **Chat request** with **ChatGPT sidebar** to see which steps require a model.
- **Plugin → Codex** follows a managed workspace lookup through the same app registration.
- **Security & authorization** shows where the services check the caller and the user’s access to an order.
- **Telemetry** follows a denied order lookup and a successful sidebar refresh through the two Lambdas, the telemetry table, and the signed-in browser.

The **Web application** architecture diagram includes a **Saved Bedrock agent** panel with the name, ID and model from your deployment. **Current conversation** shows the chat state and application chat ID. These live values stay out of the SVG download.

Use **Play** to follow a request. Zoom with **+** and **−**, drag to pan or press **0** to fit. The **SVG** button downloads the selected diagram. After editing files in `docs/diagrams/`, run `node scripts/embed-diagrams.mjs` to update the protected page.

### Direct request

The browser sends `POST /api/tool` to the web app. This endpoint handles manual actions without speaking MCP. The web Lambda checks the session, origin and CSRF token, validates the action and selects a fixed REST route. It takes the Cognito subject and group from the session and signs the request with its IAM role using AWS Signature Version 4 (SigV4). AWS credentials stay on the server.

[![Customer Order Management · Direct request. The web Lambda validates the session and signs GET /orders/{id}. The Orders REST API checks record access and returns the result without MCP or Bedrock.](docs/diagrams/web-direct.svg)](docs/diagrams/web-direct.svg)

### Orders REST routes

| REST route                  | Direct web action          | Agent tool via MCP |
| --------------------------- | -------------------------- | ------------------ |
| `GET /orders`               | Refresh the order list     | `list_orders`      |
| `GET /orders/{id}`          | Open an order              | `get_order`        |
| `POST /orders/{id}/refund`  | Request a refund           | `request_refund`   |
| `POST /orders/{id}/approve` | Approve a confirmed refund | `approve_refund`   |

The [sidebar](#chatgpt-sidebar) calls an app-only launcher that reuses the `GET /orders` operation behind `list_orders`. It adds no REST route or IAM permission.

The web and MCP Lambda roles can invoke all four routes. The Orders API checks assignments and requires a manager’s confirmation for every approval. On `POST /api/confirm`, the web Lambda rereads the order over REST before issuing a single-use confirmation. [Reset demo](#reset-the-shared-demo) uses a separate manager-only Lambda.

For [assistant requests](#web-assistant-flow), the worker sends the user’s Cognito access token to the MCP endpoint from your deployment over **MCP Streamable HTTP** (`POST /mcp`). The MCP server runs in Lambda behind API Gateway. It validates each tool call and signs the downstream REST request with its own IAM role. ChatGPT Work and managed Codex use the **Customer Operations** app. Local Codex sends the signed-in user’s Cognito access token directly to that endpoint.

## Demo identities

The command `npm run identity:seed` creates the local `.env.demo-users` file. Use the password field that matches the sign-in email and keep this file private.

| Role           | Sign-in email                | Local password field    | Access                               |
| -------------- | ---------------------------- | ----------------------- | ------------------------------------ |
| Representative | `representative@example.com` | `DEMO_REP_PASSWORD`     | Assigned orders and refund requests  |
| Manager        | `manager@example.com`        | `DEMO_MANAGER_PASSWORD` | Assigned orders and refund approvals |

## Credentials and authentication

**Demo users** need only the Cognito email and password listed by role above. **Operators** need temporary AWS credentials for deployment and AWS administration.

### One plugin for ChatGPT Work and Codex

**Customer Order Management 2.2.1** shares three skills across the workspace plugin, local Codex and the web assistant. The [workspace manifest](plugin/.codex-plugin/plugin.json) references the required **Customer Operations** app in [`plugin/.app.json`](plugin/.app.json). The public source uses `asdk_app_REPLACE_ME` for its ID.

- [`review-order`](plugin/skills/review-order/SKILL.md) looks up an order or lists the records the user can access.
- [`request-refund`](plugin/skills/request-refund/SKILL.md) checks eligibility and requires an explicit request and reason.
- [`approve-refund`](plugin/skills/approve-refund/SKILL.md) guides a manager to the web confirmation step.

The web assistant uses the same three files in [`plugin/skills/`](plugin/skills). CDK reads them during synthesis and saves their instructions on the Bedrock agent at deployment. The [worker’s MCP configuration](config/mcp.json) gets the server URL from the AWS deployment. The worker sends the access token to the MCP server and returns only the tool result to Bedrock.

| Component            | Configuration                                                 | When it is needed                                       |
| -------------------- | ------------------------------------------------------------- | ------------------------------------------------------- |
| Workspace plugin     | `.app.json` references the registered Customer Operations app | When packaging a ZIP or importing a private marketplace |
| Cognito OAuth client | `CodexClientId` and the hosted redirect URI                   | When connecting the registered app to the MCP server    |
| Local Codex          | `config/codex-mcp.json` supplies the direct MCP settings      | When generating the local marketplace                   |
| Web assistant        | `config/mcp.json` points to the deployed MCP server           | When deploying the web app                              |

For **ChatGPT Work and managed Codex**, [register the app and its HTTPS callback](docs/codex-oauth.md#configure-another-workspace). [Package a ZIP](docs/codex-oauth.md#rebuild) with `npm run plugin:zip -- --app-id "$APP_ID"` to write `dist/customer-order-management-2.2.1.zip` without changing the public mapping. Alternatively, [import the marketplace from a private GitHub repository](docs/codex-oauth.md#private-github-import) after setting your app ID in that copy.

For **[local Codex](#install-and-sign-in)**, `npm run plugin:local` generates a separate marketplace under `dist/local-marketplace/`. This installation uses direct MCP with Cognito OAuth and PKCE. No workspace app ID is required.

### Web application and backend

| Access path            | Credential and authentication method                                                                                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web application        | Cognito issues the access token through the same OAuth flow. The server stores it and gives the browser a Secure, HttpOnly session cookie.                                                                                                  |
| Customer Operations    | The connected account authorizes ChatGPT and managed Codex to call MCP. The sidebar receives authorized order data through ChatGPT. The access token stays out of the dashboard.                                                            |
| MCP endpoint           | API Gateway and the MCP Lambda check the bearer access token’s issuer, expiry, audience, invoke scope, client, token type and group.                                                                                                        |
| Orders REST API        | The web and MCP Lambdas each sign REST requests with their own IAM credentials, including the verified user ID and group in the signature. The Orders API checks order assignments, the user’s role and any required approval confirmation. |
| Bedrock Managed Agents | The worker signs Bedrock requests using its execution role. Bedrock receives tool results without the user’s access token.                                                                                                                  |

[![Customer Order Management · Cognito authenticates the user. The Orders REST API enforces record access for both direct and MCP requests. For ORD-1099, a representative receives a 403 and a manager gets the order.](docs/diagrams/authorization.svg)](docs/diagrams/authorization.svg)

For AWS operations, select an AWS profile or use temporary session credentials in the environment. Confirm the active account with `node scripts/aws-env.mjs aws sts get-caller-identity` before deploying.

## Run the demo

Use separate browser profiles to compare roles side by side, or sign out before switching accounts. Compare the direct REST response with the assistant’s answer for the same account. Assistant requests incur Bedrock usage.

1. As the representative, select **ORD-1042**. Check **Activity** for the direct REST lookup `GET /orders/ORD-1042` and its trace ID, then choose **Ask assistant**. Send “Review ORD-1042. Is it eligible for a refund?” Expect Acme’s $450 UltraWide monitor. Expand **MCP tool calls** to show `get_order`, its status and its trace ID.
2. Ask “Use review-order to look up ORD-1099.” The representative should see a 403 denial. Repeat in the manager’s window to see the $1,439 video conference system. This part can be repeated without changing data.
3. To demonstrate a write, ask the representative’s assistant “Request a refund for ORD-1042. Reason: The display arrived cracked.” Close the assistant and check that the order is pending. Select **Test approval as representative** and open **Activity** to show the API denial.
4. In the manager window, refresh, select the pending order, choose **Review refund**, review the amount and select **Confirm approval**. Refresh the representative’s window to see the approved state. **ORD-1067** is a second pre-seeded pending request. Approval changes persist.
5. Sign out of both windows when finished.

### Try a follow-up

Open **Ask assistant** and ask “List my Acme orders and their amounts.” Then ask “What is their combined value before refunds?” The three sample orders total **$708.00**. You can ask “Which is the largest?” without repeating the customer name or order IDs.

The assistant can review all orders you can access. “This order” refers to the current selection. Switching orders changes that reference and keeps the conversation. A refund request still needs a direct instruction and a reason in the current message. For a follow-up, specify the order ID or say “this order” and check the selection. The worker rechecks eligibility before submitting.

Choose **New chat** to clear the conversation and stay signed in. The selected order stays in place. The next message starts a new Bedrock session. Signing out or letting the web session expire also ends the conversation. Reloading the page during the same sign-in preserves context, but the page only displays messages exchanged since the reload. Direct REST actions stay outside the assistant’s conversation.

A web sign-in lasts up to ten minutes. The assistant needs more than 210 seconds remaining to start a turn. If prompted, sign out and sign back in. This starts a new conversation.

### Reset the shared demo

Wait for all users and assistant jobs to finish. Sign in as the **manager**, choose **Reset demo** next to Refresh, then **Reset all orders**. This replaces the seven shared synthetic orders in one DynamoDB transaction. ORD-1042 and ORD-1088 return to their original state, ORD-1067 is pending again, and previous approval confirmations no longer work. Ask other users to refresh their tabs. New or still-running requests can change the data again.

The web application checks the manager session, origin and CSRF token before invoking a dedicated reset Lambda. It can write only the seven fixture keys and checks their existing assignments. The reset ends the manager’s current chat and leaves other users’ chats alone. It runs outside MCP. **New chat** alone leaves orders and refunds unchanged. Deploy the updated operations stack before publishing the web assets.

### Watch calls in Telemetry (new feature in 2.2.1)

[![A direct order lookup returns 403 and an MCP sidebar load returns 200. Both Lambdas write call metadata to DynamoDB. The web app queries only the signed-in account’s history.](docs/diagrams/telemetry.svg)](docs/diagrams/telemetry.svg)

To compare the two paths, sign in as the representative and use the same account for the connected app. Ask the web assistant to look up `ORD-1099`, then refresh the Orders sidebar. In Telemetry, look for a denied `get_order` under **Web assistant** and an allowed `open_orders` under **Sidebar**. The diagram illustrates a direct lookup of the same restricted order. The API enforces the same assignment check on both paths.

For an assistant call, Bedrock Managed Agents selects the tool and the worker Lambda calls MCP. The MCP Lambda signs and times the Orders REST request. To match a sidebar event to the service logs, copy its trace ID. The feed shows the launcher name `open_orders`, while the REST logs show the underlying `list_orders` operation.

Open **Telemetry** in the header, or choose **Activity → Open telemetry in a new tab** to watch the workspace alongside the feed. The Activity panel keeps the current tab’s history. Telemetry refreshes every five seconds while visible and shows up to 50 calls from the last 15 minutes across sessions for the same Cognito account.

Filter by source or outcome, search by operation or trace ID, and select a call to see its REST route, status, duration, and request path. The path describes how the operation runs. REST time covers signing, sending, and reading the response. It excludes model time and telemetry storage.

| Source        | What appears                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Direct REST   | The web Lambda lists orders, checks details, or handles a refund. A manager confirmation also reads the order before issuing a confirmation code. |
| Web assistant | The worker Lambda calls a tool selected by Bedrock Managed Agents using the web OAuth client.                                                     |
| MCP tool      | A connected client calls a conversational tool. ChatGPT and Codex can share a registration.                                                       |
| Sidebar       | Opening or refreshing the dashboard calls `open_orders`. The MCP Lambda uses `list_orders` to sign `GET /orders`.                                 |

Local filters, tool discovery, and administrative resets make no Orders REST calls. A denied request that reaches the Orders API appears with HTTP 403. Requests rejected before the REST call produce no entry.

The web and MCP Lambdas write only call metadata to a dedicated DynamoDB table. The web Lambda checks the session cookie and the current tab’s session token on `GET /api/telemetry`, then queries the partition for the hashed Cognito subject. Prompts, order IDs, refund reasons, confirmations, credentials, and response bodies stay out of the table. Queries exclude expired rows even while DynamoDB TTL deletion is pending. Writes are best effort, so the feed can have gaps.

Run `npm run telemetry:test` with Playwright Chromium or `CHROME_BIN` for offline browser checks. To enable collection in an existing environment, deploy the operations stack before publishing the web assets. Only new calls are recorded.

## Web assistant flow

### Compare access to ORD-1099

Run the same lookup as the representative and the manager. The signed-in identity determines the result for the same order ID. Reading an order does not authorize a refund approval.

[![Customer Order Management · Follow-ups start another job in the same Bedrock session. The worker validates the get_order request, sends the user’s token to the MCP server and returns the result to Bedrock without the token. For ORD-1099, a representative receives a 403 and a manager gets the order.](docs/diagrams/web-request.svg)](docs/diagrams/web-request.svg)

### Saved agent

The `PluginAuthOperations` CDK stack provisions one persistent agent named `customer-order-management` in `us-east-1`. Its definition includes instructions from all three `SKILL.md` files, a JSON schema for structured responses, the Bedrock session role and the inference profile you select in [`context.bedrockModelId`](cdk.json). Each user’s record access still depends on their Cognito identity.

The `Custom::OpenAIAgent` CloudFormation custom resource creates the agent, updates it in place when the definition changes and deletes it on stack teardown. After deploying a change, choose **New chat** to use the new settings. Ending a conversation deletes its session and leaves the saved agent available.

### How the conversation works

1. **First message.** The web Lambda accepts `POST /api/chat` and queues a worker job. The worker opens a session with the saved agent. DynamoDB stores the private Bedrock session ID and the ID of the last completed reply.
2. **Follow-up.** Each message starts a separate job. The worker verifies that Bedrock is idle and its latest reply matches the saved ID. It then sends the new message to the same session. The assistant uses earlier turns to resolve references and requests fresh business data through MCP.
3. **New chat.** The browser sends `POST /api/chat/new`. The web app changes its chat ID so that a stale tab cannot continue the previous chat. The worker deletes the old Bedrock session asynchronously. If a turn fails or the reply IDs disagree, choose **New chat** before continuing.

### Web session and tool execution

The app uses authorization code flow with PKCE. An opaque, Secure, HttpOnly session cookie identifies the browser. The application checks the origin and CSRF token for POST requests. It verifies a session before reading any UI file from S3. The CloudFront distribution uses the application API as its only origin with caching disabled. All four S3 Block Public Access controls are enabled.

The worker signs `POST /openai/v1/agents/sessions` with its IAM role using SigV4. The body contains only `agent_id`, `environment` (`{"type":"none"}`) and `input`. The input includes the message, authenticated group and selected order, if any. The user’s credentials stay out of the request.

The `SavedAgentManager` Lambda can pass only the configured session role to Bedrock. The worker has no `iam:PassRole` permission and cannot override the saved model or instructions.

The Bedrock path uses no hosted plugin installation, Vault, OpenAI key or automatic fallback to the OpenAI API. A submitted action may complete before logout takes effect. Logout invalidates the web session and prevents retrieval of the result.

A manager must confirm the order and amount in the UI. The approval proof expires in at most two minutes. A DynamoDB transaction consumes it and updates the order together.

## How the worker preserves user access

The [agent definition](infra/agent-definition.ts) includes the skill instructions. The worker checks the URL in [`config/mcp.json`](config/mcp.json) against the identity stack’s `McpResource` endpoint, supplied through `MCP_RESOURCE`. This configuration stays outside the [workspace plugin](#one-plugin-for-chatgpt-work-and-codex).

For every requested tool, the worker checks the active session, allows only the configured tool names and arguments, and authenticates to the MCP server with that session’s Cognito access token. Neither a prompt nor a tool argument can supply the principal. The MCP server signs its downstream REST request using IAM and includes the verified user identity. The business API decides which records that user can access. The worker returns tool results to Bedrock and records authorization decisions from the actual responses.

Tabs in one browser profile share a sign-in. Signing out tells the other tabs to clear their order data and chat. When a tab becomes visible again, it checks its session before showing orders. Use separate browser profiles to compare roles side by side.

Tabs that share a sign-in share one active conversation. `GET /api/me` returns an application `chatId`. The browser includes it when sending a message or starting a new chat. The Bedrock session ID stays on the server. The app accepts one active job at a time per web session and rejects requests for another session’s jobs. If another tab starts a new chat, reload before sending another message.

At sign-out, the app revokes access and requests cleanup. When a conversation begins, the worker also schedules an encrypted Amazon SQS message for web session expiry. It carries only a cleanup ID, so the worker can delete the Bedrock session even if the browser has closed.

Treat the worker as a trusted service. [Bedrock’s preview permissions](https://docs.aws.amazon.com/bedrock/latest/userguide/bedrock-managed-agents-openai-security.html) operate at the IAM level and do not isolate individual application users. Demo users do not receive direct access to the Bedrock session.

## Customer Order Management in Codex

### Codex architecture

The diagrams show the managed workspace installation, where **Customer Operations** handles the hosted OAuth callback. Local Codex uses a loopback callback and calls MCP directly. Each user authorizes the selected connection separately from the web demo.

[![Customer Order Management · Codex uses the Customer Operations app to reach the MCP server. The Orders REST API checks the connected user’s access.](docs/diagrams/codex-architecture.svg)](docs/diagrams/codex-architecture.svg)

### Install and sign in

For a **managed workspace**, open **Plugins → Customer Order Management**, install the plugin if needed and connect **Customer Operations** with your demo account.

For **local Codex desktop or CLI**, complete the [AWS deployment and account setup](docs/build-plan.md#deploy-the-stacks) first. The second deployment registers the loopback callback for your endpoint. Then run these commands from the repository root.

```sh
npm run plugin:local
codex plugin marketplace add "$PWD/dist/local-marketplace"
codex plugin add customer-order-management@orders-public-marketplace
```

The repository root contains the workspace marketplace. For direct MCP access, use only the generated directory above. Skip `marketplace add` if `orders-public-marketplace` already points there. Keep just one copy of Customer Order Management enabled in each client.

If installation did not prompt for authorization, run `codex mcp login customer_operations` and sign in with a [demo account](#demo-identities). Check `codex mcp list` for `customer_operations` and OAuth. Start a new session and [verify a read](docs/codex-oauth.md#verify-the-plugin). See [Switch accounts](docs/codex-oauth.md#switch-accounts) to change roles or [check the desktop dashboard](docs/codex-oauth.md#local-desktop-dashboard).

### Codex request sequence

[![Customer Order Management · The registered app calls get_order through MCP on behalf of the signed-in user. A representative sees six orders and a manager sees seven. Only the manager can read ORD-1099.](docs/diagrams/codex-oauth.svg)](docs/diagrams/codex-oauth.svg)

### Codex CLI examples

Run these examples in the Codex CLI after [signing in](#install-and-sign-in) through your chosen installation. Each command names the `customer-order-management` plugin and requests a skill with `$skill-name`. Keep the single quotes so the shell passes the dollar sign to Codex. Run each command independently. Start with the first one to confirm which orders your account can access.

**List visible orders**

```sh
codex exec 'Use the customer-order-management plugin and its $review-order skill. Read only. Call list_orders and show the order ID, item and delivery status for each visible order.'
```

**Review an order**

```sh
codex exec 'Use the customer-order-management plugin and its $review-order skill. Read only. Call get_order for ORD-1042. Summarize the item, amount and delivery status.'
```

**Check refund eligibility**

```sh
codex exec 'Use the customer-order-management plugin and its $review-order skill. Read only. Review ORD-1042 for refund eligibility. Explain the decision without submitting a request.'
```

**Compare role permissions**

```sh
codex exec 'Use the customer-order-management plugin and its $review-order skill. Read only. Look up ORD-1099. If access is denied, report the denial and stop. Otherwise summarize the order.'
```

**Review a pending refund**

```sh
codex exec 'Use the customer-order-management plugin and its $approve-refund skill. Read only. Check whether ORD-1042 has a pending refund. If so, explain who can approve it and where to confirm it in Customer Order Management. Do not approve anything.'
```

## Plugin flow in ChatGPT Work

1. [Install the workspace plugin](docs/codex-oauth.md#install-or-update) and select **Customer Order Management** in [Plugins](https://chatgpt.com/plugins).
2. Install if needed and check the account connected to **Customer Operations**. Complete the Cognito sign-in if prompted.
3. Start a new chat, select **Customer Order Management** and ask “What is the total value of all orders, including cancelled orders, before refunds?”

With the [seed data](services/fixtures.ts), a representative sees **6 orders totaling $1,122.00** and a manager sees **7 totaling $2,561.00**. Both can read ORD-1042. Only the manager can read ORD-1099. Check the [live tool result](docs/codex-oauth.md#verify-the-plugin) in each client.

### ChatGPT Work architecture

[![Customer Order Management · ChatGPT Work uses the Customer Operations app to call the MCP server with the user’s Cognito token. The Orders REST API checks record access.](docs/diagrams/work-architecture.svg)](docs/diagrams/work-architecture.svg)

### Work request sequence

When the user asks about order ORD-1099, the `review-order` skill guides ChatGPT Work to call `get_order`. The MCP server validates the token, scope and group, then signs `GET /orders/ORD-1099` on the Orders REST API with SigV4.

[![Customer Order Management · The Customer Operations app uses OAuth with PKCE and calls get_order via MCP. For ORD-1099, a representative receives a 403 and a manager gets the order.](docs/diagrams/work-oauth.svg)](docs/diagrams/work-oauth.svg)

For ORD-1099, the representative should receive a denial and the manager should see the order. Refund approval still requires confirmation in the Customer Order Management web app.

### ChatGPT sidebar

Open **Customer Order Management** from the ChatGPT sidebar. Select **All orders** and compare the count and total with a fresh `list_orders` result for the same account. Search by customer, item or order ID. **Pending refunds** filters by refund status, independently of delivery status.

For a manager, select **ORD-1067** and choose **Review refund in web app**. Only the order ID crosses into the web application. The web application checks its own Cognito session and asks for sign-in if needed. The order opens only if the web user has access. Approval requires a separate confirmation.

[![ChatGPT reads the dashboard from the MCP server, retrieves authorized orders and opens the selected order in a separate web session.](docs/diagrams/work-sidebar.svg)](docs/diagrams/work-sidebar.svg)

The [MCP server](services/sidebar.ts) exposes `open_orders` as an app-only launcher. ChatGPT uses `resources/read` to load `ui://orders/dashboard-v1.html` and `tools/call` to fetch the authorized orders. This works without a prompt or model call. The [dashboard](sidebar/dashboard.mts) clears the records on token expiry or a failed refresh.

Try the sidebar locally after `npm ci`.

- Run `npm run sidebar:preview` and open `dist/Customer-Order-Management.html`. Switch between the manager and representative. The preview shows the order ID that would open in the web application.
- Run `npm run sidebar:test` to test both mobile and desktop layouts offline with Chrome. Set `CHROME_BIN` to use another Chromium executable.

For a deployed sidebar, [refresh the registered app](docs/codex-oauth.md#refresh-the-sidebar) after updating the server.

## Verify an existing deployment

Run `npm ci` from the project root. Use an AWS profile or temporary credentials for AWS operations. The live web tests also need your local CDK outputs and demo sign-ins. Tests that send messages incur Bedrock usage.

Start with the [saved agent check](docs/build-plan.md#4-verify-the-deployment). Compare the agent ID, name and model in **Architecture** with the `PluginAuthOperations` CloudFormation outputs. In a test conversation, choose **New chat** and reopen **Architecture**. The application chat ID changes while the saved agent ID stays the same. The private Bedrock session ID stays on the server.

To compare the two paths in CloudWatch, copy a trace ID from each example in [Run the demo](#run-the-demo). Replace `<trace-id>` with the corresponding ID. Allow time for log delivery.

- `npm run demo:trace -- <trace-id> --direct` expects matching web and business API records with no worker or MCP entry.
- `npm run demo:trace -- <trace-id> --agent` expects matching worker, MCP and business API records.

| Command                                     | What it checks                                                                                                                          |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`                             | Local TypeScript, tests and CDK synthesis                                                                                               |
| `npm run telemetry:test`                    | Offline browser checks for filtering, polling, error recovery, session expiry, and the telemetry diagram                                |
| `npm run agent:verify`                      | Read-only comparison of the deployed agent, stack outputs, skill instructions, response schema and ownership metadata                   |
| `npm run identity:http`                     | Both accounts through the Cognito hosted login form and signed JWT checks                                                               |
| `npm run identity:test -- --chatgpt --http` | Validates the [hosted callback and MCP access](docs/codex-oauth.md#verify-the-plugin) without signing you into ChatGPT                  |
| `npm run demo:test -- --ui`                 | Private assets, role boundaries, session isolation and logout                                                                           |
| `npm run demo:test -- --agent`              | Runs a billable Bedrock turn for each role and checks actual MCP traces, the denied representative read and cross-session job isolation |
| `npm run demo:test -- --exercise-writes`    | Exercises only ORD-1088, including approval and replay. Skips writes if already approved                                                |
| `npm run demo:test -- --conversation`       | Three billable turns to verify fresh MCP data, New chat and isolation                                                                   |
| `npm run demo:trace -- <trace-id>`          | Detects the request path from CloudWatch logs                                                                                           |
| `npm run aws:verify`                        | Live stack and resource tags, bucket policy and S3 public access controls                                                               |

The [deployment runbook](docs/build-plan.md) covers updates, credentials, troubleshooting and retained resources.

## Verify the AWS architecture

Run `npm run architecture:verify` after deployment. It checks the selected account against the role ARN in `cdk-outputs-all.json`, then reads the three CloudFormation templates. The checks cover OAuth, API Gateway authorization, IAM, the Bedrock worker, private storage, conversation cleanup, and the telemetry table and route.

Use a dedicated CDK output directory for each concurrent deployment. Review and deploy the same assembly. Even a partial build packages each Node.js Lambda separately. Each package contains its compiled entry point. The MCP Lambda also includes the sidebar dashboard in `orders.html`. Tests reject unexpected files and directories.
