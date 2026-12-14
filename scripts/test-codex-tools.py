"""Read the installed plugin and its app tool metadata in the signed-in Codex profile.

No model is invoked and no business operations are called. Use test-login.ts
with --codex --http to exercise the backend under the synthetic demo identities.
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
parser.add_argument("--app-id", help="Expected app for a different workspace")
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
plugin = "customer-order-management"
app_file = root / "codex-plugins" / plugin / ".app.json"
app_id = (
    args.app_id or json.loads(app_file.read_text())["apps"]["customer_operations"]["id"]
)
if app_id == "asdk_app_REPLACE_ME" or not re.fullmatch(
    r"asdk_app_[A-Za-z0-9][A-Za-z0-9_-]*", app_id
):
    parser.error("Use a registered asdk_app_ ID")

# The app-only open_orders launcher may be omitted from the CLI's tool summaries.
business_tools = {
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
                    raise RuntimeError(method + ": " + str(msg["error"].get("code")))
                return msg["result"]
    if method == "initialize":
        raise RuntimeError(
            "Codex app-server did not start. Check CLI access and that CODEX_HOME is writable."
        )
    raise RuntimeError(method + ": no response")


try:
    rpc(
        "initialize",
        {
            "clientInfo": {"name": "demo-app-discovery", "version": "1.0"},
            "capabilities": {"experimentalApi": True},
        },
    )
    p.stdin.write(b'{"jsonrpc":"2.0","method":"initialized"}\n')
    p.stdin.flush()
    installed = rpc("plugin/installed", {"cwds": [str(root)]})
    matches = [
        market
        for market in installed["marketplaces"]
        for item in market["plugins"]
        if item["name"] == plugin and item["installed"] and item["enabled"]
    ]
    if len(matches) != 1:
        raise RuntimeError(
            f"Expected one enabled installation of {plugin}, found {len(matches)}"
        )
    market = matches[0]
    source = (
        {"marketplacePath": market["path"]}
        if market.get("path")
        else {"remoteMarketplaceName": market["name"]}
    )
    detail = rpc("plugin/read", {**source, "pluginName": plugin})["plugin"]
    if not detail["apps"] and not detail["mcpServers"]:
        raise RuntimeError(
            "Codex did not resolve the app. Check your signed-in workspace and app access."
        )
    if detail["mcpServers"] or [app["id"] for app in detail["apps"]] != [app_id]:
        raise RuntimeError(
            "Installed plugin does not reference the expected app exclusively"
        )
    catalog = rpc("app/read", {"appIds": [app_id], "includeTools": True})
    apps = [app for app in catalog["apps"] if app["id"] == app_id]
    if len(apps) != 1 or not apps[0].get("toolSummaries"):
        raise RuntimeError(
            "No tool metadata. Check workspace access and the app connection."
        )
    enabled = {tool["name"] for tool in apps[0]["toolSummaries"] if tool["isEnabled"]}
    missing = business_tools - enabled
    if missing:
        raise RuntimeError("Missing or disabled tools: " + ", ".join(sorted(missing)))
    print(
        f"{plugin}: Codex reports all {len(business_tools)} business tools enabled. Metadata only."
    )
except RuntimeError as exc:
    raise SystemExit(str(exc)) from None
finally:
    p.terminate()
    try:
        p.wait(timeout=5)
    except subprocess.TimeoutExpired:
        p.kill()
        p.wait()
