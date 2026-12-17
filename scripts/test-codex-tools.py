"""Verify the installed Orders plugin and its tool metadata without using a model.

The default check calls no tools. --dashboard reads the local MCP app and
compares its orders with list_orders for the signed-in user, reporting only a count.
"""

import argparse
import json
import os
import re
import select
import subprocess
import time
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    "--workspace",
    action="store_true",
    help="Check the installed workspace plugin and its registered app",
)
parser.add_argument(
    "--app-id", help="Override the registered workspace app ID (implies --workspace)"
)
parser.add_argument(
    "--dashboard",
    action="store_true",
    help="Read the local dashboard and compare it to list_orders",
)
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
plugin = "customer-order-management"
server = "customer_operations"
workspace = args.workspace or args.app_id is not None
if workspace and args.dashboard:
    parser.error(
        "--dashboard requires direct MCP and cannot be used with --workspace or --app-id"
    )
direct_id = f"{plugin}@orders-public-marketplace"
local = root / "dist/local-marketplace"
market_file = Path(".agents/plugins/marketplace.json")
manifest_file = Path("plugin/.codex-plugin/plugin.json")
manifest = json.loads((root / manifest_file).read_text())
version = manifest["version"]
rebuild = f"Run 'npm run plugin:local', then reinstall {direct_id} from {local.relative_to(root)}."
if workspace:
    # The remote listing and a local workspace checkout share one app reference.
    market_config = json.loads((root / market_file).read_text())
    (entry,) = market_config["plugins"]
    workspace_id = f"{plugin}@{market_config['name']}"
    registered = json.loads((root / "plugin/.app.json").read_text())["apps"][server][
        "id"
    ]
    app_id = args.app_id if args.app_id is not None else registered
    if app_id == "asdk_app_REPLACE_ME" or not re.fullmatch(
        r"asdk_app_[A-Za-z0-9][A-Za-z0-9_-]*", app_id
    ):
        parser.error(
            "Set the registered app ID in plugin/.app.json or pass --app-id asdk_app_…"
        )
else:
    # Compare the generated marketplace with the current source before querying Codex.
    configure = (
        "Run 'npm run plugin:configure' with your cdk-outputs-identity.json. " + rebuild
    )
    try:
        servers = json.loads((root / "config/codex-mcp.json").read_text())["mcpServers"]
        endpoint = servers[server]["url"]
        client_id = servers[server]["oauth"]["client_id"]
    except (OSError, ValueError, KeyError, TypeError):
        parser.error(f"Missing or invalid config/codex-mcp.json. {configure}")
    if (
        not isinstance(endpoint, str)
        or not re.fullmatch(
            r"https://[a-z0-9]+\.execute-api\.us-east-1\.amazonaws\.com/mcp", endpoint
        )
        or not isinstance(client_id, str)
        or not client_id.strip()
        or client_id == "REPLACE_ME"
    ):
        parser.error(
            f"Configure the deployed MCP endpoint and Cognito client ID first. {configure}"
        )
    try:
        generated = json.loads((local / market_file).read_text())
        (entry,) = generated["plugins"]
        direct_manifest = json.loads((local / manifest_file).read_text())
        direct_servers = json.loads((local / "plugin/.mcp.json").read_text())[
            "mcpServers"
        ]
    except (OSError, ValueError, KeyError, TypeError):
        parser.error(f"Missing or invalid generated marketplace. {rebuild}")
    if (
        generated.get("name") != "orders-public-marketplace"
        or entry.get("name") != plugin
        or "pluginId" in entry
        or entry.get("source") != {"source": "local", "path": "./plugin"}
        or direct_manifest.get("name") != plugin
        or direct_manifest.get("version") != version
        or direct_manifest.get("mcpServers") != "./.mcp.json"
        or "apps" in direct_manifest
        or (local / "plugin/.app.json").exists()
        or list(servers) != [server]
        or direct_servers != servers
    ):
        parser.error(
            f"Expected the generated direct MCP plugin {direct_id} {version}. {rebuild}"
        )

dashboard_uri = "ui://orders/dashboard-v1.html"
# The hosted app's tool summaries can omit the app-only launcher.
expected = {
    "list_orders",
    "get_order",
    "request_refund",
    "approve_refund",
}
p = subprocess.Popen(
    ["codex", "app-server", "--stdio"],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.DEVNULL,
    cwd=root,
)
next_id = 0


def rpc(method, params):
    global next_id
    next_id += 1
    ident = next_id
    request = {"jsonrpc": "2.0", "id": ident, "method": method, "params": params}
    p.stdin.write(json.dumps(request).encode() + b"\n")
    p.stdin.flush()
    until = time.monotonic() + 45
    # Notifications and responses can share a read from the pipe.
    pending = b""
    while time.monotonic() < until:
        if not select.select([p.stdout], [], [], 1)[0]:
            continue
        chunk = os.read(p.stdout.fileno(), 65536)
        if not chunk:
            break
        *lines, pending = (pending + chunk).split(b"\n")
        for line in lines:
            msg = json.loads(line)
            if msg.get("id") == ident and "method" not in msg:
                if "error" in msg:
                    code = msg["error"].get("code")
                    raise RuntimeError(
                        f"{method} failed"
                        + (f" ({code})" if isinstance(code, int) else "")
                    )
                return msg["result"]
    if method == "initialize":
        raise RuntimeError(
            "Codex app-server did not start. Check CLI access and that CODEX_HOME is writable."
        )
    raise RuntimeError(method + ": no response")


def verify_launcher(tools):
    launcher = tools.get("open_orders", {})
    meta = launcher.get("_meta") or {}
    ui = meta.get("ui") or {}
    entries = (meta.get("openai/ui") or {}).get("entrypoints") or []
    if (
        not any(entry.get("type") == "global" for entry in entries)
        or ui.get("resourceUri") != dashboard_uri
        or ui.get("visibility") != ["app"]
        or (launcher.get("annotations") or {}).get("readOnlyHint") is not True
    ):
        raise RuntimeError(
            "Missing or invalid read-only open_orders global dashboard entrypoint."
        )
    print("Verified open_orders global dashboard entrypoint.")


def order_ids(orders):
    if not isinstance(orders, list):
        raise RuntimeError("Expected a list of orders.")
    ids = [order["id"] for order in orders]
    if any(not isinstance(value, str) or not value for value in ids) or len(
        set(ids)
    ) != len(ids):
        raise RuntimeError("Missing or duplicate order IDs.")
    return set(ids)


def check_dashboard(thread_id):
    target = {"threadId": thread_id, "server": server}
    page = rpc("mcpServer/resource/read", {**target, "uri": dashboard_uri})["contents"][
        0
    ]
    if (
        page["uri"] != dashboard_uri
        or page["mimeType"] != "text/html;profile=mcp-app"
        or "<html" not in page["text"]
    ):
        raise RuntimeError("Invalid Orders dashboard resource.")
    dashboard = rpc(
        "mcpServer/tool/call", {**target, "tool": "open_orders", "arguments": {}}
    )
    if dashboard.get("isError"):
        raise RuntimeError("open_orders failed.")
    visible = order_ids(dashboard["structuredContent"]["orders"])
    listing = rpc(
        "mcpServer/tool/call", {**target, "tool": "list_orders", "arguments": {}}
    )
    if listing.get("isError"):
        raise RuntimeError("list_orders failed.")
    result = json.loads(listing["content"][0]["text"])
    if result["status"] != 200 or visible != order_ids(result["data"]["orders"]):
        raise RuntimeError("Dashboard and list_orders disagree.")
    print(
        f"Verified dashboard HTML and matching order IDs. Visible orders: {len(visible)}."
    )


try:
    rpc(
        "initialize",
        {
            "clientInfo": {"name": "demo-plugin-discovery", "version": "1.0"},
            "capabilities": {"experimentalApi": True},
        },
    )
    p.stdin.write(b'{"jsonrpc":"2.0","method":"initialized"}\n')
    p.stdin.flush()
    installed = rpc("plugin/installed", {"cwds": [str(root if workspace else local)]})
    matches = []
    for market in installed["marketplaces"]:
        for item in market["plugins"]:
            if item["name"] != plugin or not item["installed"] or not item["enabled"]:
                continue
            if workspace:
                if item["id"] == direct_id:
                    continue
                if item.get("remotePluginId"):
                    if (
                        app_id == registered
                        and entry.get("pluginId")
                        and item["remotePluginId"] != entry["pluginId"]
                    ):
                        continue
                elif market.get("path"):
                    if (
                        item["id"] != workspace_id
                        or Path(market["path"]).resolve() != root / market_file
                    ):
                        continue
                elif app_id == registered and entry.get("pluginId"):
                    continue
            elif (
                item["id"] != direct_id
                or not market.get("path")
                or Path(market["path"]).resolve() != local / market_file
            ):
                continue
            source = (
                {"marketplacePath": market["path"]}
                if market.get("path")
                else {"remoteMarketplaceName": market["name"]}
            )
            detail = rpc("plugin/read", {**source, "pluginName": plugin})["plugin"]
            if workspace and (
                detail["mcpServers"]
                or [app["id"] for app in detail["apps"]] != [app_id]
            ):
                continue
            matches.append((item, detail))
    if len(matches) != 1:
        if workspace:
            raise RuntimeError(
                f"Expected one enabled {plugin} for {app_id}, found {len(matches)}. Check workspace access."
            )
        raise RuntimeError(
            f"Expected one enabled {direct_id}, found {len(matches)}. {rebuild}"
        )
    item, detail = matches[0]
    if detail["summary"]["id"] != item["id"]:
        raise RuntimeError("Codex returned details for a different plugin")
    if workspace:
        catalog = rpc("app/read", {"appIds": [app_id], "includeTools": True})
        apps = [app for app in catalog["apps"] if app["id"] == app_id]
        if len(apps) != 1 or not apps[0].get("toolSummaries"):
            raise RuntimeError(
                "No tool metadata. Check workspace access and the app connection."
            )
        enabled = {
            tool["name"] for tool in apps[0]["toolSummaries"] if tool["isEnabled"]
        }
        print(f"{item['id']}: verified workspace app {app_id}.")
    else:
        if (
            item["localVersion"] != version
            or detail["apps"]
            or detail["mcpServers"] != [server]
        ):
            raise RuntimeError(
                f"Expected {direct_id} {version} with only the {server} MCP server. {rebuild}"
            )
        print(
            f"{direct_id} {item['localVersion']}: enabled with only {server}.",
            flush=True,
        )
        params = {"serverName": server, "detail": "toolsAndAuthOnly"}
        if args.dashboard:
            thread = rpc(
                "thread/start",
                {"cwd": str(root), "ephemeral": True, "sandbox": "read-only"},
            )
            params["threadId"] = thread["thread"]["id"]
        page = rpc("mcpServerStatus/list", params)
        rows = [row for row in page["data"] if row["name"] == server]
        if (
            len(rows) != 1
            or rows[0]["pluginId"] != direct_id
            or rows[0].get("httpUrl") != endpoint
        ):
            raise RuntimeError(
                f"Could not verify {server} ownership and endpoint. Check for conflicting MCP registrations."
            )
        status = rows[0]
        print(
            f"Verified {server} ownership and endpoint. Authentication: {status['authStatus']}.",
            flush=True,
        )
        if (
            status["authStatus"] == "notLoggedIn"
            or status.get("runtimeStatus") == "authenticationRequired"
        ):
            raise RuntimeError(
                f"Tools unverified. Run 'codex mcp login {server}', then rerun this check."
            )
        if status.get("toolsError") or not status["tools"]:
            raise RuntimeError(
                f"Tools unverified. Check {server} connectivity and run 'codex mcp login {server}'."
            )
        tools = {tool["name"]: tool for tool in status["tools"].values()}
        verify_launcher(tools)
        enabled = set(tools)
    missing = expected - enabled
    if missing:
        raise RuntimeError("Missing or disabled tools: " + ", ".join(sorted(missing)))
    print("Verified tool metadata: " + ", ".join(sorted(expected)))
    if args.dashboard:
        if (tools["list_orders"].get("annotations") or {}).get(
            "readOnlyHint"
        ) is not True:
            raise RuntimeError("list_orders must advertise read-only access.")
        check_dashboard(params["threadId"])
except (KeyError, IndexError, TypeError, AttributeError, ValueError):
    raise SystemExit("Unexpected Codex or Orders response format.") from None
except RuntimeError as exc:
    raise SystemExit(str(exc)) from None
finally:
    p.terminate()
    try:
        p.wait(timeout=5)
    except subprocess.TimeoutExpired:
        p.kill()
        p.wait()
