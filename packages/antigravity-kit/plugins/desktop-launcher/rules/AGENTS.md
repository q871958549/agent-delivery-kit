When the user asks to open or launch a Windows desktop application (for example `Notepad`, `Code`, browsers, or utilities), or to open/reveal a local file or folder in Explorer:

1. Prefer the `desktop-launcher` MCP tools (`launch_app`, `list_desktop_apps`, `open_file_or_folder`, `desktop_session_info`) instead of `run_command`. Subprocesses started by `run_command` may execute in a restricted non-interactive desktop context where GUI windows cannot appear on the user's visible screen.
2. Check the returned `ok` and `session` fields honestly:
   - If `reason` is `"isolated_window_station"`, tell the user transparently that the MCP host process lacks access to `WinSta0\Default` and instruct them to double-click `start-interactive-bridge.cmd` (inside the `desktop-launcher` plugin directory) once on their desktop so `desktop-launcher` can relay launches via `http://127.0.0.1:17865/mcp`.
   - Never claim an app was opened visibly unless `launch_app` returned `ok: true`.
