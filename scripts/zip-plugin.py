"""Package the registered-app plugin for ChatGPT Work and Codex."""

import argparse
import json
import re
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument(
    "--app-id",
    help="ChatGPT app ID for this MCP endpoint in the destination workspace",
)
app_id = parser.parse_args().app_id
app_id_pattern = re.compile(r"asdk_app_[A-Za-z0-9][A-Za-z0-9_-]*")
if app_id is not None and not app_id_pattern.fullmatch(app_id):
    parser.error("Expected a registered asdk_app_ ID, without the plugin_ prefix")

root = Path(__file__).resolve().parents[1]
(entry,) = json.loads((root / ".agents/plugins/marketplace.json").read_text())[
    "plugins"
]
name = entry["name"]
if name != "customer-order-management" or entry["source"] != {
    "source": "local",
    "path": "./codex-plugins/" + name,
}:
    raise ValueError("Unexpected marketplace source")

# Only the plugin belongs in the ZIP. The catalog stays outside for local installs.
folder = root / "codex-plugins" / name
# Reject legacy files in the marketplace as well as excluding them from the archive.
for legacy in (".mcp.json", "mcp.json", "plugin.json"):
    if (folder / legacy).exists():
        raise ValueError(f"Unexpected legacy plugin file: {legacy}")
skills = sorted((folder / "skills").glob("*/SKILL.md"))
files = {}
for path in [
    folder / ".codex-plugin/plugin.json",
    folder / ".app.json",
    folder / "assets/favicon.svg",
    *skills,
]:
    if path.resolve() != path or not path.is_file():
        raise ValueError("Expected regular plugin files without symlinks")
    data = path.read_bytes()
    if re.search(
        rb"sk-(?:proj-|svcacct-)?[\w-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]{20,}\."
        rb"|BEGIN .*PRIVATE KEY|Bearer\s+\S{12,}|client_secret|/Users/",
        data,
        re.I,
    ):
        raise ValueError(f"Review sensitive content in {path.name}")
    files[path.relative_to(folder).as_posix()] = data

meta = json.loads(files[".codex-plugin/plugin.json"])
version = meta["version"]
if (
    meta["name"] != name
    or not re.fullmatch(r"\d+\.\d+\.\d+", version)
    or not meta.get("author", {}).get("name", "").strip()
    or meta["skills"] != "./skills/"
    or meta.get("apps") != "./.app.json"
    or "mcpServers" in meta
    or not skills
):
    raise ValueError("Invalid plugin manifest or missing skills")
info = meta["interface"]
if any(info.get(key) != "./assets/favicon.svg" for key in ("logo", "composerIcon")):
    raise ValueError("Plugin logo and composer icon must use the packaged favicon")
required = (
    "displayName",
    "shortDescription",
    "longDescription",
    "developerName",
    "category",
    "capabilities",
)
if not all(info.get(field) for field in required) or len(info["shortDescription"]) > 30:
    raise ValueError("Invalid plugin listing")

app = json.loads(files[".app.json"])
server = "customer_operations"
if set(app) != {"apps"} or set(app["apps"]) != {server}:
    raise ValueError("Expected the demo's single registered app")
registration = app["apps"][server]
if (
    set(registration) != {"id", "required"}
    or registration["required"] is not True
    or not isinstance(registration["id"], str)
    or not app_id_pattern.fullmatch(registration["id"])
):
    raise ValueError("Expected a required app with an asdk_app_ ID")
if app_id is not None:
    # An alternate workspace build must leave the marketplace source untouched.
    registration["id"] = app_id
    files[".app.json"] = (json.dumps(app, indent=2) + "\n").encode()

if registration["id"] == "asdk_app_REPLACE_ME":
    parser.error(
        "Supply your workspace app ID with --app-id or configure the marketplace first."
    )

dest = root / "dist" / f"{name}-{version}.zip"
dest.parent.mkdir(exist_ok=True)
with ZipFile(dest, "w") as archive:
    for rel, data in files.items():
        # ZipInfo uses a fixed timestamp, so rebuilding the same input is reproducible.
        archive.writestr(ZipInfo(rel), data, compress_type=ZIP_DEFLATED)
print(f"{dest}: {len(skills)} skills, {len(files)} files")
