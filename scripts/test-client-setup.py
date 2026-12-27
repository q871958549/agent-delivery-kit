"""Round-trip real CLI + stdio in an isolated home. No model calls or network."""
import json
import os
import shutil
import subprocess
import tempfile
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "bin/agent-delivery.mjs"


class Clients(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="kit test ")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.plugin = self.home / ".gemini/config/plugins/antigravity-kit"
        self.plugin.mkdir(parents=True)
        self.plugin.joinpath("plugin.json").write_text("{}")
        self.config = self.home / ".config/antigravity-kit/local.env.json"
        self.config.parent.mkdir(parents=True)
        self.config.write_text('{"contextThresholds":{"cmdDump":60000},"language":"zh-CN"}')
        self.codex = self.home / ".codex/config.toml"
        self.codex.parent.mkdir()
        self.original = '# personal\nmodel_context_window = 500000\n[mcp_servers.other]\ncommand = "untouched"\n'
        self.codex.write_text(self.original)

    def cli(self, *args, code=0):
        p = subprocess.run(["node", str(CLI), "clients", "--home", str(self.home), *args],
                           text=True, capture_output=True, timeout=30)
        self.assertEqual(p.returncode, code, p.stderr + p.stdout)
        return json.loads(p.stdout) if code != 1 else p.stderr

    def test_roundtrip(self):
        before = self.cli("--profile", "personal", "--skills", code=2)
        self.assertEqual(before["migrations"], ["cmdDump"])
        self.assertEqual(self.codex.read_text(), self.original)
        self.assertFalse((self.plugin / "mcp_config.json").exists())
        installed = self.cli("--profile", "personal", "--apply", "--skills")
        self.assertEqual(installed["thresholds"]["cmdDumpTokens"], 60000)
        self.assertEqual(json.loads(self.config.read_text())["language"], "zh-CN")
        self.assertTrue(self.codex.read_text().startswith(self.original))
        servers = tomllib.loads(self.codex.read_text())["mcp_servers"]
        plugin = json.loads((self.plugin / "mcp_config.json").read_text())
        self.assertEqual(servers["agent-delivery"], plugin["mcpServers"]["agent-delivery"])
        for name in ("delivery-resume", "delivery-verify", "delivery-diagnose"):
            a = self.home / ".agents/skills" / name / "SKILL.md"
            b = self.home / ".gemini/config/skills" / name / "SKILL.md"
            self.assertEqual(a.read_text(), b.read_text())
            self.assertIn("name: " + name, a.read_text())
        self.assertEqual(self.cli("--probe", "--skills")["probe"], {"tools": 14, "budgetCall": "ok"})
        self.assertEqual(self.cli("--skills", "--apply")["changes"], [])
        self.assertEqual(len(list(self.codex.parent.glob("*.before-clients-*"))), 1)

    def test_collision_aborts_before_writes(self):
        self.codex.write_text('[mcp_servers.agent-delivery]\ncommand = "something-else"\n')
        self.assertIn("different", self.cli("--profile", "personal", "--apply", code=1))
        self.assertFalse((self.plugin / "mcp_config.json").exists())
        self.assertNotIn("profile", self.config.read_text())

    def test_invalid_profile_and_unknown_setting(self):
        self.assertIn("profile", self.cli("--apply", code=1))
        self.config.write_text('{"profile":"enterprise","contextThresholds":{"typo":1}}')
        self.assertIn("contextThresholds.typo", self.cli("--apply", code=2)["unknownKeys"])
        self.assertEqual(self.codex.read_text(), self.original)
        self.config.write_text('{"profile":"enterprise","contextThresholds":{"cmdDump":2,"cmdDumpTokens":1}}')
        self.assertIn("conflicting", self.cli("--apply", code=1))

    def test_clean_home_after_install(self):
        shutil.rmtree(self.plugin)
        self.config.unlink()
        subprocess.run(["bash", "packages/antigravity-kit/scripts/install.sh", "--profile", "personal"],
                       cwd=ROOT, env={**os.environ, "HOME": str(self.home)}, check=True, capture_output=True)
        self.cli("--apply", "--skills")
        self.assertEqual(self.cli("--skills")["status"], "aligned")

    @unittest.skipIf(os.name == "nt", "symlink test uses a POSIX temporary directory")
    def test_symlink(self):
        for entry in (CLI, ROOT / "mcp/agent-delivery-mcp.mjs"):
            link = self.home / entry.stem
            link.symlink_to(entry)
            if entry == CLI:
                help_text = subprocess.check_output(["node", str(link), "--help"], text=True)
                self.assertIn("agent-delivery clients", help_text)
            else:
                payload = '{"id":1,"jsonrpc":"2.0","method":"tools/list"}\n'
                result = subprocess.check_output(["node", str(link)], text=True, input=payload, timeout=8)
                self.assertEqual(len(json.loads(result)["result"]["tools"]), 14)


if __name__ == "__main__":
    unittest.main()
