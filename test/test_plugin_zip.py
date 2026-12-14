"""Exercise the registered-app plugin builder without touching a user's real distribution files."""

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]


class PluginZipTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        catalog = ".agents/plugins/marketplace.json"
        for rel in ["scripts/zip-plugin.py", catalog]:
            (self.root / rel).parent.mkdir(parents=True)
            shutil.copyfile(ROOT / rel, self.root / rel)
        (entry,) = json.loads((ROOT / catalog).read_text())["plugins"]
        self.plugin = self.root / entry["source"]["path"]
        shutil.copytree(ROOT / entry["source"]["path"], self.plugin)
        mapping = self.plugin / ".app.json"
        data = json.loads(mapping.read_text())
        data["apps"]["customer_operations"]["id"] = "asdk_app_offline_test"
        mapping.write_text(json.dumps(data, indent=2) + "\n")

    def test_unconfigured_app_requires_explicit_override(self):
        mapping = self.plugin / ".app.json"
        data = json.loads(mapping.read_text())
        data["apps"]["customer_operations"]["id"] = "asdk_app_REPLACE_ME"
        mapping.write_text(json.dumps(data))
        self.build(success=False)
        self.build(args=["--app-id", "asdk_app_fixture"])
        with ZipFile(next((self.root / "dist").glob("*.zip"))) as archive:
            self.assertEqual(
                json.loads(archive.read(".app.json"))["apps"]["customer_operations"][
                    "id"
                ],
                "asdk_app_fixture",
            )

    def build(self, success=True, args=()):
        run = subprocess.run(
            [sys.executable, "scripts/zip-plugin.py", *args],
            cwd=self.root,
            capture_output=True,
            text=True,
        )
        if success:
            self.assertEqual(run.returncode, 0, run.stderr)
        else:
            self.assertNotEqual(run.returncode, 0)
            self.assertFalse(list((self.root / "dist").glob("*.zip")))

    def test_reproducible_plugin_root_and_source_parity(self):
        (source,) = (ROOT / "plugin").glob("*/.mcp.json")
        expected = {
            p.relative_to(source.parent).as_posix(): p.read_bytes()
            for p in source.parent.glob("skills/*/SKILL.md")
        }
        self.assertTrue(expected)
        for name in [".codex-plugin/plugin.json", ".app.json"]:
            expected[name] = (self.plugin / name).read_bytes()
        manifest = json.loads(expected[".codex-plugin/plugin.json"])
        for key in ("logo", "composerIcon"):
            self.assertEqual(manifest["interface"][key], "./assets/favicon.svg")
        favicon = ElementTree.parse(ROOT / "web/favicon.svg").getroot()
        favicon.set("width", "512")
        favicon.set("height", "512")
        icon = (self.plugin / "assets/favicon.svg").read_bytes()
        self.assertEqual(
            ElementTree.tostring(ElementTree.fromstring(icon)),
            ElementTree.tostring(favicon),
        )
        expected["assets/favicon.svg"] = icon
        self.assertEqual(manifest["apps"], "./.app.json")
        self.assertNotIn("mcpServers", manifest)
        app = json.loads(expected[".app.json"])
        self.assertEqual(set(app), {"apps"})
        self.assertEqual(
            app["apps"].keys(), json.loads(source.read_text())["mcpServers"].keys()
        )
        (registration,) = app["apps"].values()
        self.assertEqual(set(registration), {"id", "required"})
        self.assertRegex(registration["id"], r"^asdk_app_[A-Za-z0-9_-]+$")
        self.assertIs(registration["required"], True)
        (self.plugin / ".env").write_text("NEVER_INCLUDE_ME=1")
        self.build()
        (archive,) = (self.root / "dist").iterdir()
        self.assertEqual(archive.name, f"{manifest['name']}-{manifest['version']}.zip")
        with ZipFile(archive) as z:
            self.assertCountEqual(z.namelist(), list(expected))
            for name, contents in expected.items():
                self.assertEqual(z.read(name), contents, name)
        first = archive.read_bytes()
        archive.unlink()
        self.build()
        self.assertEqual(archive.read_bytes(), first)

    def test_marketplace_regenerates_without_aws_configuration(self):
        generated = self.root / "generated"
        script = "scripts/package-codex-plugin.py"
        catalog = ".agents/plugins/marketplace.json"
        for rel in [script, "web/favicon.svg"]:
            (generated / rel).parent.mkdir(parents=True)
            shutil.copyfile(ROOT / rel, generated / rel)
        (skills,) = (ROOT / "plugin").glob("*/skills")
        shutil.copytree(skills, generated / skills.relative_to(ROOT))
        subprocess.run(
            [sys.executable, script, "--app-id", "asdk_app_offline_test"],
            cwd=generated,
            check=True,
            capture_output=True,
        )
        self.assertEqual(
            (generated / catalog).read_bytes(), (ROOT / catalog).read_bytes()
        )
        target = generated / self.plugin.relative_to(self.root)

        def contents(folder):
            return {
                p.relative_to(folder): p.read_bytes()
                for p in folder.rglob("*")
                if p.is_file() and p.name != ".DS_Store"
            }

        self.assertEqual(contents(target), contents(self.plugin))

    def test_workspace_override_only_changes_registered_app(self):
        for invalid in [
            "",
            "plugin_asdk_app_abc",
            "https://example.com/",
            "asdk_app_x/y",
        ]:
            self.build(success=False, args=["--app-id", invalid])
        self.build()
        (archive,) = (self.root / "dist").glob("*.zip")
        with ZipFile(archive) as z:
            original = {k: z.read(k) for k in z.namelist()}
        self.build(args=["--app-id", "asdk_app_example"])
        with ZipFile(archive) as z:
            self.assertEqual(
                [k for k, v in original.items() if z.read(k) != v], [".app.json"]
            )
            (entry,) = json.loads(z.read(".app.json"))["apps"].values()
            self.assertEqual(entry, {"id": "asdk_app_example", "required": True})

        self.assertEqual(
            (self.plugin / ".app.json").read_bytes(), original[".app.json"]
        )

    def test_rejects_missing_or_unlisted_icon(self):
        path = self.plugin / ".codex-plugin/plugin.json"
        manifest = json.loads(path.read_text())
        manifest["interface"]["logo"] = "../web/favicon.svg"
        path.write_text(json.dumps(manifest))
        self.build(success=False)
        manifest["interface"]["logo"] = "./assets/favicon.svg"
        path.write_text(json.dumps(manifest))
        (self.plugin / "assets/favicon.svg").unlink()
        self.build(success=False)

    def test_rejects_secrets_and_links(self):
        skill = next(self.plugin.glob("skills/*/SKILL.md"))
        skill.write_text("Bearer a-fake-token-for-a-test")
        self.build(success=False)
        skill.unlink()
        skill.symlink_to(self.plugin / ".app.json")
        self.build(success=False)

    def test_rejects_direct_mcp_and_shadow_manifests(self):
        for legacy in (".mcp.json", "mcp.json", "plugin.json"):
            path = self.plugin / legacy
            path.write_text("{}")
            self.build(success=False)
            path.unlink()
        path = self.plugin / ".codex-plugin/plugin.json"
        manifest = json.loads(path.read_text())
        manifest["mcpServers"] = "./.mcp.json"
        path.write_text(json.dumps(manifest))
        self.build(success=False)

    def test_rejects_incorrect_or_unsafe_app_bindings(self):
        path = self.plugin / ".app.json"
        data = json.loads(path.read_text())
        (server,) = data["apps"]
        valid = data["apps"][server]
        for apps in [
            {},
            {"unrelated": valid},
            {server: valid, "second": valid},
            {server: {**valid, "required": False}},
            {server: {**valid, "id": "plugin_asdk_app_example"}},
            {server: {**valid, "password": "test-only"}},
        ]:
            with self.subTest(apps=apps):
                path.write_text(json.dumps({"apps": apps}))
                self.build(success=False)


if __name__ == "__main__":
    unittest.main()
