# Deploy Customer Order Management on AWS

First deploy the identity stack to obtain the URL of your MCP server. Then configure the worker and local Codex with the identity outputs and deploy all three stacks. The web app works independently of the [ChatGPT and Codex plugin](codex-oauth.md).

Follow the [initial setup instructions](../README.md#initial-setup) to clone the [GitHub repository](https://github.com/garystafford/customer-order-mngt-mcp-persistent-bma). Run the commands from the project root. Use Node.js 24, npm, Python 3.8 or later and AWS CLI v2. The CDK CLI is a project dependency.

## Check the source locally

```sh
npm ci
npm run check
```

The check validates the shared skills and MCP settings, type-checks the project, runs the tests and synthesizes the CDK templates. The initial configuration contains placeholders for local checks.

Run `npm run telemetry:test` separately to exercise the feed, filters, refresh controls, and session expiry with local fixtures. Set `CHROME_BIN` to your Chrome or Chromium executable if Playwright Chromium is unavailable.

## Select the AWS account and model

Use an AWS profile or temporary AWS credentials in the environment. For a profile, set `AWS_PROFILE` to its name before running the commands below. The [AWS command wrapper](../scripts/aws-env.mjs) sets the region to `us-east-1`. The worker uses IAM to call Bedrock. It requires no OpenAI API key.

```sh
node scripts/aws-env.mjs aws sts get-caller-identity
```

Verify the account and role. The stacks have fixed names. Use an isolated account or check for existing stacks before deploying. The seed and publish scripts check the project tags, including `owner=customer-orders` and `username=customer-orders`.

| CDK ID                 | CloudFormation stack                            | Resources                                                                                                 |
| ---------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `PluginAuthIdentity`   | `openai-agents-api-plugin-auth-demo-identity`   | Cognito user pool, groups, OAuth clients, resource scope and MCP HTTP API                                 |
| `PluginAuthWeb`        | `PluginAuthWeb`                                 | Private S3 bucket, CloudFront distribution and web HTTP API                                               |
| `PluginAuthOperations` | `openai-agents-api-plugin-auth-demo-operations` | Saved agent, web OAuth client, API routes, Orders REST API, Lambda functions, IAM roles, DynamoDB and SQS |

In [cdk.json](../cdk.json), replace `context.bedrockModelId` (`us.openai.example`) with a compatible `us.openai.` inference profile ID available to your account for Amazon Bedrock Managed Agents for OpenAI in `us-east-1`. Check that the destination regions for the profile match the [session role policy](../infra/bedrock.ts). Leave `context.chatGptOAuthCallbacks` empty until you register the workspace app.

AWS resources and model invocations may incur charges. If this account and region have not been bootstrapped for CDK, run this once after checking the account.

```sh
ACCOUNT_ID=$(node scripts/aws-env.mjs aws sts get-caller-identity --query Account --output text)
node scripts/aws-env.mjs node_modules/.bin/cdk bootstrap "aws://${ACCOUNT_ID}/us-east-1"
```

## Deploy the stacks

**Upgrading an existing deployment for telemetry?** Keep the deployment’s configured endpoints and model. Follow [step 2](#2-configure-the-worker-and-deploy-all-stacks) to deploy the updated operations stack before running `npm run web:publish`. The stack adds the telemetry table, Lambda permissions, and `GET /api/telemetry`. Existing accounts and orders need no reseeding.

### 1. Create the identity stack

Review the diff before deploying. The first deployment creates the MCP HTTP API and the Cognito resource scope. The operations stack adds the protected routes in the next step.

```sh
node scripts/aws-env.mjs node_modules/.bin/cdk diff PluginAuthIdentity --exclusively --no-lookups --no-change-set
node scripts/aws-env.mjs node_modules/.bin/cdk deploy PluginAuthIdentity --exclusively --no-lookups --outputs-file cdk-outputs-identity.json
```

### 2. Configure the worker and deploy all stacks

```sh
npm run plugin:configure
npm run check
node scripts/aws-env.mjs node_modules/.bin/cdk diff --all --no-lookups --no-change-set
```

`npm run plugin:configure` reads `McpResource` and `CodexClientId` from `cdk-outputs-identity.json` and updates the [web worker endpoint](../config/mcp.json) and [local Codex settings](../config/codex-mcp.json). Both files stay outside the workspace plugin. The first identity deployment can use a loopback callback derived from the example URL. The next deployment registers the callback for your actual endpoint and records it in `cdk-outputs-all.json`.

The `PluginAuthOperations` stack uses a `Custom::OpenAIAgent` CloudFormation custom resource to create the saved `customer-order-management` agent in `us-east-1`. Deployment stores the three skill instructions, the response JSON schema, your chosen inference profile and the Bedrock session role on that agent. Later deployments update the same agent in place.

Review the IAM and API changes and the private S3 bucket policy. The `SavedAgentManager` Lambda can pass only the configured session role to Bedrock. The worker opens sessions by agent ID using SigV4. It has no `iam:PassRole` permission.

```sh
node scripts/aws-env.mjs node_modules/.bin/cdk deploy --all --method direct --no-lookups --outputs-file cdk-outputs-all.json
```

Keep both output files in this working directory. The identity scripts use `cdk-outputs-identity.json`. Web tests and publishing use `cdk-outputs-all.json`. The saved agent check reads live CloudFormation outputs. Generate the [local marketplace](../README.md#install-and-sign-in) only after this second deployment. When the identity stack changes, refresh its outputs using the [identity deployment command](#1-create-the-identity-stack), rerun `npm run plugin:configure`, review and deploy any changes, then regenerate the marketplace.

Keep deployment changes to `config/mcp.json`, `config/codex-mcp.json` and `cdk.json` local. Public source retains placeholder endpoints, model and app ID, an empty hosted callback list and no marketplace `pluginId`. Keep generated outputs, credentials, the local marketplace and release ZIPs out of published source.

### 3. Seed accounts and orders, then publish the UI

```sh
npm run identity:seed
npm run orders:seed
npm run web:publish
```

The first command creates two Cognito users and writes their generated passwords to an owner-only `.env.demo-users` file. The order seed uses their Cognito subject IDs to assign records. Rerunning the seed preserves existing orders and confirmed users’ passwords. Keep the password file private and associated with its original pool.

The publisher checks the target distribution and bucket before uploading assets. Open `PluginAuthWeb.SiteUrl` from the combined outputs.

```sh
node -p "require('./cdk-outputs-all.json').PluginAuthWeb.SiteUrl"
```

| Sign-in                      | Password field in `.env.demo-users` | Expected access with fresh data  |
| ---------------------------- | ----------------------------------- | -------------------------------- |
| `representative@example.com` | `DEMO_REP_PASSWORD`                 | Six orders, excluding ORD-1099   |
| `manager@example.com`        | `DEMO_MANAGER_PASSWORD`             | Seven orders, including ORD-1099 |

### 4. Verify the deployment

First check the saved agent without sending a prompt. Run these commands from the same project build you deployed.

```sh
node scripts/aws-env.mjs aws cloudformation describe-stacks \
  --stack-name openai-agents-api-plugin-auth-demo-operations \
  --region us-east-1 \
  --query "Stacks[0].Outputs[?starts_with(OutputKey, 'Bedrock')].[OutputKey,OutputValue]" \
  --output table
npm run agent:verify
```

The read-only check compares the agent with `BedrockAgentId`, `BedrockAgentName`, `BedrockModelId` and `BedrockSessionRoleArn`. It also checks the skill instructions, response schema and ownership metadata. Expect the name `customer-order-management` and the profile you configured in `cdk.json`. In CloudTrail, look for agent creation or updates around the deployment time under the `SavedAgentManager` Lambda’s role.

Open **Architecture** in the signed-in web app. Compare **Saved Bedrock agent** with the stack outputs. **Current conversation** shows the separate application chat ID. Choose **New chat** after a deployment to start a conversation with the updated configuration.

Next check the infrastructure, sign-in and web application.

```sh
npm run aws:verify
npm run architecture:verify
npm run identity:http
npm run demo:test -- --ui
```

These checks inspect AWS resource tags and S3 access controls, exercise Cognito sign-in, and check the web app’s protected assets, session isolation, and order access. To verify [telemetry](../README.md#watch-calls-in-telemetry-new-feature-in-221) manually, refresh the order list, copy the trace ID for `GET /orders` from **Activity**, and search for that ID in **Telemetry**. Look for a **Direct REST** call to `list_orders` with HTTP 200.

To exercise the assistant, run the following checks separately. Each makes billable Bedrock calls.

```sh
npm run demo:test -- --agent
npm run demo:test -- --conversation
```

## How the Orders REST API is called

| Action                                             | Request path                                                                                                                                         |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open an order or request a refund in the dashboard | Browser → web Lambda → Orders REST API                                                                                                               |
| Confirm a refund                                   | The web Lambda reads the order and creates a short-lived confirmation. The Orders REST API checks and consumes the confirmation during approval.     |
| Ask the web assistant                              | Bedrock proposes an action. The worker validates it and calls the MCP server with the employee’s token. The MCP Lambda signs the Orders API request. |
| Open the ChatGPT sidebar                           | ChatGPT reads the dashboard resource and calls `open_orders`. The MCP server requests the connected user’s orders from the REST API.                 |
| Ask ChatGPT or managed Codex                       | The registered workspace app calls the MCP server with the connected employee’s token. The MCP Lambda signs the Orders API request.                  |
| Ask local Codex                                    | Codex calls MCP directly with the user’s Cognito token. The same MCP Lambda signs the Orders API request.                                            |

The web and MCP functions sign REST requests with separate IAM roles. The Orders API checks the caller, tenant and assignment. The [authorization diagram](diagrams/authorization.svg) shows how those checks affect the same order for two users.

## Workspace plugin

After deploying the backend, [register the workspace app](codex-oauth.md#configure-another-workspace) for ChatGPT and managed Codex. For direct MCP access, [generate and install the local marketplace](../README.md#install-and-sign-in). To update skills for both clients and the web assistant, [rebuild the applicable packages](codex-oauth.md#rebuild), run `npm run check` and redeploy the stacks. For changes to static web assets, run `npm run web:publish` after local checks. The ChatGPT sidebar is bundled with the MCP Lambda. For sidebar changes, redeploy the operations stack and [refresh the app](codex-oauth.md#refresh-the-sidebar).

## Diagnose a demo

- **Sign-in**. Check the pool ID in the local password file against the identity outputs. The browser-based alternative, `npm run identity:test`, uses Chromium and port 3000. Set `CHROME_BIN` to the browser executable if needed.
- **Authorization**. A 401 at the MCP endpoint indicates an authentication failure. A successful MCP transport response can carry a 403 from the Orders API. Check the tool result and the assigned user.
- **Tracing**. Copy the trace ID from the Activity panel for a manual request or from the assistant’s tool details. Run `npm run demo:trace -- <trace-id> --direct` or `npm run demo:trace -- <trace-id> --agent` with the actual ID. Allow time for CloudWatch log delivery.
- **Assistant**. If manual reads work but chat fails, run `npm run agent:verify` and check the worker logs, MCP endpoint, Bedrock session permissions and model access. After an interrupted write, inspect the order before retrying.
- **Agent deployment**. Check the operations stack events for custom resource failures. Verify that `SavedAgentManager` can pass the configured session role to Bedrock.

## Lifecycle

Sign-out, **New chat** and session expiry trigger cleanup of the current Bedrock session. The saved agent remains available to other signed-in users. Telemetry spans sessions for the same account and excludes calls older than 15 minutes. DynamoDB TTL removes expired session, job, confirmation, and telemetry records asynchronously. These mechanisms leave the infrastructure running.

To retire this deployment, confirm the target account and stack names, remove the operations stack first, then remove the web and identity stacks. Removing the operations stack deletes the saved agent through its custom resource. Review retained tables, S3 objects and the Cognito user pool separately. Remove workspace connections that still point to the retired MCP endpoint.
