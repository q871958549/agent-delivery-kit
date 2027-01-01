import json
from pathlib import Path
import tempfile
import unittest

import desktop_mcp


class DesktopMcpTests(unittest.TestCase):
    def test_jsonrpc_handshake_and_tools_list(self) -> None:
        init_resp = desktop_mcp.handle_jsonrpc(
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}}
        )
        self.assertIsNotNone(init_resp)
        self.assertEqual(init_resp["result"]["serverInfo"]["name"], "desktop-launcher")

        self.assertIsNone(desktop_mcp.handle_jsonrpc({"jsonrpc": "2.0", "method": "notifications/initialized"}))

        list_resp = desktop_mcp.handle_jsonrpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
        tools = list_resp["result"]["tools"]
        tool_names = [t["name"] for t in tools]
        self.assertEqual(
            tool_names,
            ["desktop_session_info", "list_desktop_apps", "launch_app", "open_file_or_folder"],
        )
        by_name = {t["name"]: t["annotations"] for t in tools}
        self.assertTrue(by_name["desktop_session_info"]["readOnlyHint"])
        self.assertTrue(by_name["list_desktop_apps"]["readOnlyHint"])
        self.assertFalse(by_name["launch_app"]["readOnlyHint"])
        self.assertFalse(by_name["open_file_or_folder"]["readOnlyHint"])
        for ann in by_name.values():
            self.assertFalse(ann["destructiveHint"])

    def test_collect_apps_prioritizes_exact_and_shortcut_and_skips_uninstallers(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            desktop = Path(td) / "Desktop"
            start_menu = Path(td) / "StartMenu"
            desktop.mkdir()
            start_menu.mkdir()

            (desktop / "MyEditor.lnk").write_text("stub", encoding="utf-8")
            (desktop / "Uninstall MyEditor.lnk").write_text("stub", encoding="utf-8")
            (start_menu / "MyEditor Helper.exe").write_text("stub", encoding="utf-8")
            (start_menu / "Calculator.lnk").write_text("stub", encoding="utf-8")

            matches = desktop_mcp.collect_apps(
                query="myeditor",
                limit=10,
                scan_dirs=[("Desktop", desktop, 2), ("StartMenu", start_menu, 3)],
            )
            names = [m["name"] for m in matches]
            self.assertEqual(names, ["MyEditor", "MyEditor Helper"])
            self.assertNotIn("Uninstall MyEditor", names)

    def test_detached_task_xml_escapes_and_utf16_bom(self) -> None:
        xml_sample = desktop_mcp._build_detached_task_xml(
            r"C:\Apps\MyApp & Tools\myapp.exe",
            args="--silent <tag>",
            working_dir=r"C:\Apps\MyApp & Tools",
        )
        self.assertIn('encoding="UTF-16"', xml_sample)
        self.assertIn("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>", xml_sample)
        self.assertIn("MyApp &amp; Tools\\myapp.exe", xml_sample)
        self.assertIn("--silent &lt;tag&gt;", xml_sample)
        self.assertTrue(xml_sample.encode("utf-16").startswith(b"\xff\xfe"))

    def test_non_interactive_launch_fails_honestly(self) -> None:
        orig = desktop_mcp.get_desktop_context
        try:
            desktop_mcp.get_desktop_context = lambda: {
                "platform": "test",
                "is_interactive": False,
                "reason": "isolated",
            }
            res = desktop_mcp.execute_tool(
                "launch_app",
                {"name_or_path": "Notepad"},
                allow_relay=False,
            )
            self.assertTrue(res["isError"])
            payload = json.loads(res["content"][0]["text"])
            self.assertEqual(payload["reason"], "isolated_window_station")
        finally:
            desktop_mcp.get_desktop_context = orig

    def test_http_host_and_content_length_guards(self) -> None:
        self.assertTrue(desktop_mcp._is_allowed_local_host("127.0.0.1:17865"))
        self.assertTrue(desktop_mcp._is_allowed_local_host("localhost:17865"))
        self.assertFalse(desktop_mcp._is_allowed_local_host("evil.example:17865"))
        self.assertEqual(desktop_mcp._parse_content_length("128"), 128)
        self.assertIsNone(desktop_mcp._parse_content_length("-1"))
        self.assertIsNone(desktop_mcp._parse_content_length("99999999"))
        self.assertIsNone(desktop_mcp._parse_content_length("not-a-num"))


if __name__ == "__main__":
    unittest.main()
