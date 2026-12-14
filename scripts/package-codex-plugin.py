"""Build the shared ChatGPT and Codex plugin and local marketplace."""

import argparse
import json
import re
import shutil
from pathlib import Path

root = Path(__file__).resolve().parent.parent
name = "customer-order-management"
server = "customer_operations"
marketplace = "orders-marketplace"
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--app-id", help="ID of the registered MCP app in your workspace")
app_id = parser.parse_args().app_id
mapping = root / "codex-plugins" / name / ".app.json"
if app_id is None:
    app_id = (
        json.loads(mapping.read_text())["apps"][server]["id"]
        if mapping.exists()
        else "asdk_app_REPLACE_ME"
    )
if not re.fullmatch(r"asdk_app_[A-Za-z0-9][A-Za-z0-9_-]*", app_id):
    parser.error("Use the registered app ID without the plugin_ prefix")
source = root / "plugin" / "customer-operations"
target = root / "codex-plugins" / name
target.mkdir(parents=True, exist_ok=True)
shutil.copytree(source / "skills", target / "skills", dirs_exist_ok=True)
(target / ".codex-plugin").mkdir(exist_ok=True)
manifest = {
    "name": name,
    "version": "2.2.0",
    "skills": "./skills/",
    "apps": "./.app.json",
    "author": {"name": "Customer Order Management"},
}
manifest["description"] = (
    "Check delivery status, review refund eligibility, and submit refund requests for orders you can access."
)
manifest["interface"] = {
    "displayName": "Customer Order Management",
    "shortDescription": "Track orders and refunds",
    "longDescription": "Find orders by ID, check delivery details, and request a refund with a reason. Managers review pending requests and confirm approvals in the web app.",
    "developerName": "Customer Order Management",
    "category": "Productivity",
    "capabilities": ["Interactive"],
    "logo": "./assets/favicon.svg",
    "composerIcon": "./assets/favicon.svg",
}
# Keep the web artwork and viewBox, increasing only the intrinsic size for plugins.
header, artwork = (root / "web/favicon.svg").read_text().split(">", 1)
header, dimensions = re.subn(r'\b(width|height)="[^"]+"', r'\1="512"', header)
if not header.startswith("<svg ") or dimensions != 2 or "viewBox=" not in header:
    raise ValueError("Expected an SVG favicon with width, height and viewBox")
(target / "assets").mkdir(exist_ok=True)
(target / "assets/favicon.svg").write_text(header + ">" + artwork)
(target / ".codex-plugin/plugin.json").write_text(json.dumps(manifest, indent=2) + "\n")
config = {"apps": {server: {"id": app_id, "required": True}}}
(target / ".app.json").write_text(json.dumps(config, indent=2) + "\n")
catalog = root / ".agents/plugins/marketplace.json"
catalog.parent.mkdir(parents=True, exist_ok=True)
catalog.write_text(
    json.dumps(
        {
            "name": marketplace,
            "plugins": [
                {
                    "name": name,
                    "source": {"source": "local", "path": "./codex-plugins/" + name},
                    "policy": {
                        "installation": "AVAILABLE",
                        "authentication": "ON_INSTALL",
                    },
                    "category": "Productivity",
                }
            ],
        },
        indent=2,
    )
    + "\n"
)
print("Built", name, "in", marketplace)
if app_id == "asdk_app_REPLACE_ME":
    print("Set --app-id to your registered workspace app before packaging.")
