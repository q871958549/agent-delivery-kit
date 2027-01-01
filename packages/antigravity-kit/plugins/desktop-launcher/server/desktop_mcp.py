"""Zero-dependency Windows interactive desktop MCP server (`desktop-launcher`).

Supports:
- `--stdio`: Newline-delimited JSON-RPC 2.0 MCP server (default).
  If spawned inside an isolated non-interactive Window Station, automatically
  relays launch requests to `http://127.0.0.1:17865/mcp` when active.
- `--http --port 17865`: Streamable HTTP MCP server bound to 127.0.0.1 for
  explicit interactive-desktop bridging (`start-interactive-bridge.cmd`).
- `--self-test`: Non-destructive verification of MCP protocol and XML helper.

Optional environment variable:
- `DESKTOP_LAUNCHER_EXTRA_DIRS`: OS-pathsep (`;` on Windows) list of extra folders to index.
"""

from __future__ import annotations

import argparse
import ctypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from typing import Any
import urllib.error
import urllib.request
from xml.sax.saxutils import escape as xml_escape

SERVER_NAME = "desktop-launcher"
SERVER_VERSION = "0.3.0"
DEFAULT_BRIDGE_PORT = 17865
BRIDGE_URL = f"http://127.0.0.1:{DEFAULT_BRIDGE_PORT}/mcp"
BRIDGE_HEALTH = f"http://127.0.0.1:{DEFAULT_BRIDGE_PORT}/healthz"

ALLOWED_INDEXED_EXTS = {".lnk", ".exe", ".url", ".appref-ms", ".bat", ".cmd"}
ALLOWED_DIRECT_EXTS = {".lnk", ".exe", ".url", ".appref-ms"}
SKIP_SCAN_DIRS = {"node_modules", ".git", "__pycache__", "$recycle.bin", "windowsapps"}
MAX_HTTP_BODY_BYTES = 1_048_576

UOI_NAME = 2
SW_SHOWNORMAL = 1
CREATE_NO_WINDOW = 0x08000000


def _configure_win32_apis():
    if os.name != "nt":
        return None
    from ctypes import wintypes

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    u32 = ctypes.WinDLL("user32", use_last_error=True)
    s32 = ctypes.WinDLL("shell32", use_last_error=True)

    k32.GetCurrentProcess.argtypes = []
    k32.GetCurrentProcess.restype = wintypes.HANDLE
    k32.GetCurrentProcessId.argtypes = []
    k32.GetCurrentProcessId.restype = wintypes.DWORD
    k32.GetCurrentThreadId.argtypes = []
    k32.GetCurrentThreadId.restype = wintypes.DWORD
    k32.IsProcessInJob.argtypes = [wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL)]
    k32.IsProcessInJob.restype = wintypes.BOOL
    k32.ProcessIdToSessionId.argtypes = [wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    k32.ProcessIdToSessionId.restype = wintypes.BOOL

    u32.GetProcessWindowStation.argtypes = []
    u32.GetProcessWindowStation.restype = wintypes.HANDLE
    u32.GetThreadDesktop.argtypes = [wintypes.DWORD]
    u32.GetThreadDesktop.restype = wintypes.HANDLE
    u32.GetUserObjectInformationW.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD),
    ]
    u32.GetUserObjectInformationW.restype = wintypes.BOOL
    u32.GetShellWindow.argtypes = []
    u32.GetShellWindow.restype = wintypes.HWND
    u32.GetForegroundWindow.argtypes = []
    u32.GetForegroundWindow.restype = wintypes.HWND

    s32.ShellExecuteW.argtypes = [
        wintypes.HWND,
        wintypes.LPCWSTR,
        wintypes.LPCWSTR,
        wintypes.LPCWSTR,
        wintypes.LPCWSTR,
        ctypes.c_int,
    ]
    s32.ShellExecuteW.restype = ctypes.c_void_p
    return k32, u32, s32


_WIN32 = _configure_win32_apis()


def _query_object_name(u32: Any, handle: Any) -> str:
    if not handle:
        return ""
    from ctypes import wintypes

    buf = ctypes.create_unicode_buffer(256)
    needed = wintypes.DWORD(0)
    ok = u32.GetUserObjectInformationW(handle, UOI_NAME, buf, ctypes.sizeof(buf), ctypes.byref(needed))
    return buf.value if ok else ""


def is_current_process_in_job() -> bool:
    if _WIN32 is None:
        return False
    from ctypes import wintypes

    k32, _, _ = _WIN32
    in_job = wintypes.BOOL(0)
    ok = k32.IsProcessInJob(k32.GetCurrentProcess(), None, ctypes.byref(in_job))
    return bool(ok and in_job.value)


def get_desktop_context() -> dict[str, Any]:
    if _WIN32 is None:
        return {
            "platform": sys.platform,
            "is_interactive": False,
            "reason": "unsupported_os",
        }
    from ctypes import wintypes

    k32, u32, _ = _WIN32
    pid = k32.GetCurrentProcessId()
    sid = wintypes.DWORD(0)
    k32.ProcessIdToSessionId(pid, ctypes.byref(sid))
    winsta = _query_object_name(u32, u32.GetProcessWindowStation())
    desktop = _query_object_name(u32, u32.GetThreadDesktop(k32.GetCurrentThreadId()))
    shell_hwnd = int(u32.GetShellWindow() or 0)
    fg_hwnd = int(u32.GetForegroundWindow() or 0)
    is_interactive = winsta.lower() == "winsta0" and desktop.lower() == "default" and shell_hwnd != 0
    return {
        "pid": pid,
        "session_id": int(sid.value),
        "window_station": winsta,
        "desktop": desktop,
        "shell_hwnd": shell_hwnd,
        "foreground_hwnd": fg_hwnd,
        "is_interactive": is_interactive,
        "in_job_object": is_current_process_in_job(),
    }


def _scan_dirs() -> list[tuple[str, Path, int]]:
    user_prof = Path(os.environ.get("USERPROFILE", "")) if os.environ.get("USERPROFILE") else None
    public_dir = Path(os.environ.get("PUBLIC", "")) if os.environ.get("PUBLIC") else None
    app_data = Path(os.environ.get("APPDATA", "")) if os.environ.get("APPDATA") else None
    prog_data = Path(os.environ.get("PROGRAMDATA", "")) if os.environ.get("PROGRAMDATA") else None

    dirs: list[tuple[str, Path, int]] = []
    if user_prof:
        dirs.append(("Desktop", user_prof / "Desktop", 2))
    if public_dir:
        dirs.append(("PublicDesktop", public_dir / "Desktop", 2))
    extra_raw = os.environ.get("DESKTOP_LAUNCHER_EXTRA_DIRS", "").strip()
    if extra_raw:
        for seg in extra_raw.split(os.pathsep):
            seg = seg.strip()
            if seg:
                dirs.append(("CustomDir", Path(seg), 3))
    if app_data:
        dirs.append(("StartMenu", app_data / "Microsoft" / "Windows" / "Start Menu", 5))
    if prog_data:
        dirs.append(("CommonStartMenu", prog_data / "Microsoft" / "Windows" / "Start Menu", 5))

    seen: set[str] = set()
    deduped: list[tuple[str, Path, int]] = []
    for source, path, depth in dirs:
        try:
            key = str(path.resolve()).lower()
        except OSError:
            key = str(path).lower()
        if path.is_dir() and key not in seen:
            seen.add(key)
            deduped.append((source, path, depth))
    return deduped


def _walk_limited(root: Path, max_depth: int):
    stack: list[tuple[Path, int]] = [(root, 0)]
    while stack:
        cur, depth = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    name_low = entry.name.lower()
                    if entry.is_dir(follow_symlinks=False):
                        if depth < max_depth and not name_low.startswith(".") and name_low not in SKIP_SCAN_DIRS:
                            stack.append((Path(entry.path), depth + 1))
                    elif entry.is_file(follow_symlinks=False):
                        yield Path(entry.path)
        except OSError:
            continue


def collect_apps(
    query: str = "",
    limit: int = 50,
    scan_dirs: list[tuple[str, Path, int]] | None = None,
) -> list[dict[str, str]]:
    apps: list[dict[str, Any]] = []
    seen_paths: set[str] = set()

    effective_dirs = scan_dirs if scan_dirs is not None else _scan_dirs()
    for source, root, depth in effective_dirs:
        prio = 2 if source in ("Desktop", "CustomDir", "PublicDesktop") else 1
        for fp in _walk_limited(root, depth):
            ext = fp.suffix.lower()
            if ext not in ALLOWED_INDEXED_EXTS:
                continue
            name = fp.stem
            if name.lower().startswith("uninstall") or "卸载" in name:
                continue
            key = str(fp).lower()
            if key in seen_paths:
                continue
            seen_paths.add(key)
            apps.append({
                "name": name,
                "path": str(fp),
                "source": source,
                "ext": ext,
                "priority": prio,
            })

    q = query.strip().lower()
    if q:
        scored: list[tuple[int, dict[str, Any]]] = []
        for item in apps:
            nl = item["name"].lower()
            pl = item["path"].lower()
            if nl == q:
                score = 1000
            elif nl.startswith(q):
                score = 700
            elif q in nl:
                score = 450
            elif q in pl:
                score = 200
            else:
                continue
            score += item["priority"] * 25 + (15 if item["ext"] == ".lnk" else 0)
            scored.append((score, item))
        scored.sort(key=lambda pair: (-pair[0], len(pair[1]["name"]), pair[1]["name"].lower()))
        results = [item for _, item in scored[: max(1, min(limit, 200))]]
    else:
        apps.sort(key=lambda item: (-item["priority"], item["name"].lower()))
        results = apps[: max(1, min(limit, 200))]

    return [{"name": a["name"], "path": a["path"], "source": a["source"]} for a in results]


def _shell_execute(target: str, args: str | None = None, working_dir: str | None = None) -> tuple[bool, int]:
    assert _WIN32 is not None
    _, _, s32 = _WIN32
    cwd = working_dir or (str(Path(target).parent) if Path(target).exists() else None)
    ret = s32.ShellExecuteW(None, "open", target, args, cwd, SW_SHOWNORMAL)
    code = int(ret or 0)
    return code > 32, code


def _current_windows_user_id() -> str:
    user = os.environ.get("USERNAME", "").strip()
    if not user:
        return ""
    domain = os.environ.get("USERDOMAIN", "").strip()
    return f"{domain}\\{user}" if domain else user


def _build_detached_task_xml(
    command: str,
    args: str | None = None,
    working_dir: str | None = None,
    run_level: str = "HighestAvailable",
) -> str:
    user_id = _current_windows_user_id()
    user_tag = f"      <UserId>{xml_escape(user_id)}</UserId>\n" if user_id else ""
    args_tag = f"      <Arguments>{xml_escape(args)}</Arguments>\n" if args else ""
    dir_tag = f"      <WorkingDirectory>{xml_escape(working_dir)}</WorkingDirectory>\n" if working_dir else ""
    return (
        '<?xml version="1.0" encoding="UTF-16"?>\n'
        '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\n'
        "  <RegistrationInfo><Description>Detached interactive launch via desktop-launcher</Description></RegistrationInfo>\n"
        "  <Triggers />\n"
        "  <Principals>\n"
        '    <Principal id="Author">\n'
        f"{user_tag}"
        "      <LogonType>InteractiveToken</LogonType>\n"
        f"      <RunLevel>{xml_escape(run_level)}</RunLevel>\n"
        "    </Principal>\n"
        "  </Principals>\n"
        "  <Settings>\n"
        "    <MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>\n"
        "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\n"
        "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\n"
        "    <AllowHardTerminate>false</AllowHardTerminate>\n"
        "    <StartWhenAvailable>false</StartWhenAvailable>\n"
        "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>\n"
        "    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>\n"
        "    <AllowStartOnDemand>true</AllowStartOnDemand>\n"
        "    <Enabled>true</Enabled>\n"
        "    <Hidden>false</Hidden>\n"
        "    <RunOnlyIfIdle>false</RunOnlyIfIdle>\n"
        "    <WakeToRun>false</WakeToRun>\n"
        "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\n"
        "    <Priority>5</Priority>\n"
        "  </Settings>\n"
        '  <Actions Context="Author">\n'
        "    <Exec>\n"
        f"      <Command>{xml_escape(command)}</Command>\n"
        f"{args_tag}"
        f"{dir_tag}"
        "    </Exec>\n"
        "  </Actions>\n"
        "</Task>\n"
    )


def _launch_via_scheduled_task(
    command: str,
    args: str | None = None,
    working_dir: str | None = None,
) -> tuple[bool, str]:
    task_name = f"DesktopLauncherDetached_{os.getpid()}_{int(time.time() * 1000) % 1000000}"
    last_err = ""
    for run_level in ("HighestAvailable", "LeastPrivilege"):
        xml_text = _build_detached_task_xml(
            command=command,
            args=args,
            working_dir=working_dir,
            run_level=run_level,
        )
        tmp_path: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb",
                prefix="desktop_launcher_",
                suffix=".xml",
                delete=False,
            ) as fh:
                fh.write(xml_text.encode("utf-16"))
                tmp_path = fh.name
            create_res = subprocess.run(
                ["schtasks.exe", "/Create", "/F", "/TN", task_name, "/XML", tmp_path],
                capture_output=True,
                creationflags=CREATE_NO_WINDOW,
                check=False,
            )
            if create_res.returncode != 0:
                stderr = create_res.stderr.decode("utf-8", errors="replace").strip()
                stdout = create_res.stdout.decode("utf-8", errors="replace").strip()
                last_err = stderr or stdout or f"schtasks /Create exit {create_res.returncode}"
                continue
            run_res = subprocess.run(
                ["schtasks.exe", "/Run", "/TN", task_name],
                capture_output=True,
                creationflags=CREATE_NO_WINDOW,
                check=False,
            )
            if run_res.returncode != 0:
                stderr = run_res.stderr.decode("utf-8", errors="replace").strip()
                stdout = run_res.stdout.decode("utf-8", errors="replace").strip()
                last_err = stderr or stdout or f"schtasks /Run exit {run_res.returncode}"
                continue
            time.sleep(0.35)
            return True, run_level
        finally:
            if tmp_path:
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
            subprocess.run(
                ["schtasks.exe", "/Delete", "/F", "/TN", task_name],
                capture_output=True,
                creationflags=CREATE_NO_WINDOW,
                check=False,
            )
    return False, last_err or "schtasks launch failed"


def _launch_detached_or_shell(
    target: str,
    args: str | None = None,
    working_dir: str | None = None,
) -> dict[str, Any]:
    target_path = Path(target)
    cwd = working_dir or (str(target_path.parent) if target_path.exists() else None)
    if is_current_process_in_job():
        if target_path.suffix.lower() == ".exe":
            det_ok, detail = _launch_via_scheduled_task(target, args=args, working_dir=cwd)
        else:
            explorer = str(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "explorer.exe")
            det_ok, detail = _launch_via_scheduled_task(explorer, args=f'"{target}"', working_dir=cwd)
        if det_ok:
            return {
                "ok": True,
                "launch_mode": "scheduled_task_detached",
                "run_level": detail,
                "detached_from_job": True,
            }
        ok, code = _shell_execute(target, args=args, working_dir=cwd)
        return {
            "ok": ok,
            "shell_execute_code": code,
            "launch_mode": "shell_execute_fallback",
            "detached_from_job": False,
            "detach_error": detail,
        }
    ok, code = _shell_execute(target, args=args, working_dir=cwd)
    return {
        "ok": ok,
        "shell_execute_code": code,
        "launch_mode": "shell_execute_direct",
        "detached_from_job": True,
    }


def _http_post_json(url: str, payload: dict[str, Any], timeout: float = 2.5) -> dict[str, Any] | None:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw.strip() else {}
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return None


def _try_relay_to_bridge(tool_name: str, arguments: dict[str, Any]) -> dict[str, Any] | None:
    try:
        with urllib.request.urlopen(BRIDGE_HEALTH, timeout=0.6) as resp:
            health = json.loads(resp.read().decode("utf-8"))
            if not health.get("session", {}).get("is_interactive"):
                return None
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return None

    rpc_res = _http_post_json(
        BRIDGE_URL,
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": tool_name, "arguments": arguments},
        },
        timeout=5.0,
    )
    if not isinstance(rpc_res, dict) or "result" not in rpc_res:
        return None
    return rpc_res["result"]


def _launch_app_local(
    name_or_path: str,
    args: str | None = None,
) -> dict[str, Any]:
    ctx = get_desktop_context()
    if not ctx.get("is_interactive"):
        return {
            "ok": False,
            "reason": "isolated_window_station",
            "session": ctx,
            "hint": (
                "Current MCP host process is isolated from WinSta0\\Default. "
                "Double-click start-interactive-bridge.cmd inside the desktop-launcher plugin directory "
                f"to start the local interactive HTTP bridge on {BRIDGE_URL}."
            ),
        }

    q = name_or_path.strip().strip('"')
    if not q:
        return {"ok": False, "reason": "empty_query"}

    target_path: Path | None = None
    matched_entry: dict[str, str] | None = None
    cand = Path(q)
    if cand.exists():
        if cand.is_dir() or cand.suffix.lower() in ALLOWED_DIRECT_EXTS:
            target_path = cand
    if target_path is None:
        matches = collect_apps(q, limit=5)
        if not matches:
            return {"ok": False, "reason": "not_found", "query": name_or_path}
        matched_entry = matches[0]
        target_path = Path(matched_entry["path"])

    launch_info = _launch_detached_or_shell(str(target_path), args=args)
    return {
        **launch_info,
        "launched": str(target_path),
        "matched": matched_entry,
        "session": get_desktop_context(),
    }


def _open_file_or_folder_local(path: str, reveal: bool = False) -> dict[str, Any]:
    ctx = get_desktop_context()
    if not ctx.get("is_interactive"):
        return {
            "ok": False,
            "reason": "isolated_window_station",
            "session": ctx,
            "hint": "Double-click start-interactive-bridge.cmd to open paths inside your interactive desktop.",
        }

    target = Path(path.strip().strip('"'))
    if not target.exists():
        return {"ok": False, "reason": "path_not_found", "path": path}

    abs_target = str(target.resolve())
    if reveal:
        explorer = str(Path(os.environ.get("SystemRoot", r"C:\Windows")) / "explorer.exe")
        launch_info = _launch_detached_or_shell(
            explorer,
            args=f'/select,"{abs_target}"',
            working_dir=str(target.parent),
        )
    else:
        launch_info = _launch_detached_or_shell(abs_target)
    return {
        **launch_info,
        "path": abs_target,
        "reveal": reveal,
        "session": ctx,
    }


TOOLS_SCHEMA: list[dict[str, Any]] = [
    {
        "name": "desktop_session_info",
        "description": "Inspect Windows desktop session/WindowStation status and check if the interactive HTTP bridge is active.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "annotations": {
            "readOnlyHint": True,
            "destructiveHint": False,
            "idempotentHint": True,
            "openWorldHint": False,
        },
    },
    {
        "name": "list_desktop_apps",
        "description": "Search indexed Windows applications across Desktop, Start Menu, and DESKTOP_LAUNCHER_EXTRA_DIRS.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Optional app name filter (e.g. 'notepad', 'code')."},
                "limit": {"type": "integer", "minimum": 1, "maximum": 200, "default": 40},
            },
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": True,
            "destructiveHint": False,
            "idempotentHint": True,
            "openWorldHint": False,
        },
    },
    {
        "name": "launch_app",
        "description": "Launch a desktop application or shortcut visibly on the user's interactive Windows desktop by name or path.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "name_or_path": {"type": "string", "description": "Application name (e.g. 'Notepad', 'Code') or full path to .lnk/.exe."},
                "args": {"type": "string", "description": "Optional launch arguments."},
            },
            "required": ["name_or_path"],
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": False,
            "destructiveHint": False,
            "idempotentHint": False,
            "openWorldHint": False,
        },
    },
    {
        "name": "open_file_or_folder",
        "description": "Open a local file with its default Windows handler or open/select it in File Explorer.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Existing local file or folder path."},
                "reveal": {"type": "boolean", "description": "Open Explorer and select the item instead of executing it.", "default": False},
            },
            "required": ["path"],
            "additionalProperties": False,
        },
        "annotations": {
            "readOnlyHint": False,
            "destructiveHint": False,
            "idempotentHint": False,
            "openWorldHint": False,
        },
    },
]


def _tool_text_result(payload: dict[str, Any], is_error: bool = False) -> dict[str, Any]:
    return {
        "content": [{"type": "text", "text": json.dumps(payload, ensure_ascii=False, indent=2)}],
        "isError": is_error,
    }


def execute_tool(name: str, arguments: dict[str, Any], allow_relay: bool = True) -> dict[str, Any]:
    if name == "desktop_session_info":
        ctx = get_desktop_context()
        bridge_alive = False
        if allow_relay:
            try:
                with urllib.request.urlopen(BRIDGE_HEALTH, timeout=0.4) as resp:
                    bridge_alive = resp.status == 200
            except (urllib.error.URLError, TimeoutError, OSError):
                bridge_alive = False
        ctx["interactive_bridge_reachable"] = bridge_alive
        return _tool_text_result(ctx, is_error=False)

    if name == "list_desktop_apps":
        query = str(arguments.get("query", ""))
        limit = int(arguments.get("limit", 40) or 40)
        items = collect_apps(query=query, limit=limit)
        return _tool_text_result({"count": len(items), "apps": items}, is_error=False)

    if name == "launch_app":
        if allow_relay and not get_desktop_context().get("is_interactive"):
            relayed = _try_relay_to_bridge(name, arguments)
            if relayed is not None:
                return relayed
        res = _launch_app_local(
            str(arguments.get("name_or_path", "")),
            args=arguments.get("args"),
        )
        return _tool_text_result(res, is_error=not res.get("ok", False))

    if name == "open_file_or_folder":
        if allow_relay and not get_desktop_context().get("is_interactive"):
            relayed = _try_relay_to_bridge(name, arguments)
            if relayed is not None:
                return relayed
        res = _open_file_or_folder_local(
            str(arguments.get("path", "")),
            reveal=bool(arguments.get("reveal", False)),
        )
        return _tool_text_result(res, is_error=not res.get("ok", False))

    return _tool_text_result({"ok": False, "error": f"Unknown tool: {name}"}, is_error=True)


def handle_jsonrpc(msg: dict[str, Any], allow_relay: bool = True) -> dict[str, Any] | None:
    msg_id = msg.get("id")
    method = msg.get("method", "")
    params = msg.get("params") or {}

    if msg_id is None:
        return None

    if method == "initialize":
        req_ver = params.get("protocolVersion") or "2025-03-26"
        return {
            "jsonrpc": "2.0",
            "id": msg_id,
            "result": {
                "protocolVersion": req_ver,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            },
        }
    if method == "ping":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS_SCHEMA}}
    if method == "tools/call":
        t_name = str(params.get("name", ""))
        t_args = params.get("arguments") or {}
        return {"jsonrpc": "2.0", "id": msg_id, "result": execute_tool(t_name, t_args, allow_relay=allow_relay)}

    return {
        "jsonrpc": "2.0",
        "id": msg_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def serve_stdio() -> None:
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer
    while True:
        raw = stdin.readline()
        if not raw:
            break
        line = raw.decode("utf-8", errors="replace").strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError as exc:
            err = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {exc}"},
            }
            stdout.write((json.dumps(err) + "\n").encode("utf-8"))
            stdout.flush()
            continue

        resp = handle_jsonrpc(msg, allow_relay=True)
        if resp is not None:
            stdout.write((json.dumps(resp, ensure_ascii=False) + "\n").encode("utf-8"))
            stdout.flush()


def _is_allowed_local_host(host_header: str) -> bool:
    if not host_header:
        return True
    host = host_header.strip().lower()
    if host.startswith("[::1]"):
        host = "::1"
    elif ":" in host:
        host = host.rsplit(":", 1)[0]
    return host in {"127.0.0.1", "localhost", "::1"}


def _parse_content_length(raw_value: str | None) -> int | None:
    if raw_value is None or raw_value == "":
        return 0
    try:
        val = int(raw_value)
    except ValueError:
        return None
    if val < 0 or val > MAX_HTTP_BODY_BYTES:
        return None
    return val


class _McpHttpHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        return

    def _send_json(self, code: int, body: dict[str, Any] | None) -> None:
        data = b"" if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        if body is not None:
            self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if data:
            self.wfile.write(data)

    def _reject_disallowed_host(self) -> bool:
        if not _is_allowed_local_host(self.headers.get("Host", "")):
            self._send_json(403, {"ok": False, "error": "Forbidden host header"})
            return True
        return False

    def do_GET(self) -> None:
        if self._reject_disallowed_host():
            return
        if self.path == "/healthz":
            self._send_json(200, {"ok": True, "server": SERVER_NAME, "session": get_desktop_context()})
        else:
            self._send_json(404, {"ok": False, "error": "Not found"})

    def do_DELETE(self) -> None:
        if self._reject_disallowed_host():
            return
        self._send_json(204, None)

    def do_POST(self) -> None:
        if self._reject_disallowed_host():
            return
        if self.path != "/mcp":
            self._send_json(404, {"ok": False, "error": "Not found"})
            return
        length = _parse_content_length(self.headers.get("Content-Length"))
        if length is None:
            self._send_json(413, {"jsonrpc": "2.0", "id": None, "error": {"code": -32000, "message": "Invalid or oversized Content-Length"}})
            return
        raw = self.rfile.read(length) if length > 0 else b""
        try:
            msg = json.loads(raw.decode("utf-8"))
        except ValueError as exc:
            self._send_json(400, {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": str(exc)}})
            return
        resp = handle_jsonrpc(msg, allow_relay=False)
        if resp is None:
            self._send_json(202, None)
        else:
            self._send_json(200, resp)


def serve_http(port: int) -> None:
    server = ThreadingHTTPServer(("127.0.0.1", port), _McpHttpHandler)
    print(f"[{SERVER_NAME}] Streamable HTTP MCP listening on http://127.0.0.1:{port}/mcp", file=sys.stderr, flush=True)
    server.serve_forever()


def run_self_test() -> None:
    init_resp = handle_jsonrpc(
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}}
    )
    assert init_resp and init_resp["result"]["serverInfo"]["name"] == SERVER_NAME
    assert handle_jsonrpc({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None
    list_resp = handle_jsonrpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    assert list_resp and len(list_resp["result"]["tools"]) == 4

    xml_sample = _build_detached_task_xml(
        r"C:\Apps\MyApp & Tools\myapp.exe",
        args="--silent <tag>",
        working_dir=r"C:\Apps\MyApp & Tools",
    )
    assert 'encoding="UTF-16"' in xml_sample
    assert "<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>" in xml_sample
    assert "<Priority>5</Priority>" in xml_sample
    assert "MyApp &amp; Tools\\myapp.exe" in xml_sample
    assert "--silent &lt;tag&gt;" in xml_sample
    assert xml_sample.encode("utf-16").startswith(b"\xff\xfe")

    print(
        json.dumps(
            {
                "self_test": "PASSED",
                "version": SERVER_VERSION,
                "context": get_desktop_context(),
            },
            ensure_ascii=False,
            indent=2,
        )
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="Desktop App Launcher MCP Server")
    parser.add_argument("--stdio", action="store_true", help="Run over stdio (default)")
    parser.add_argument("--http", action="store_true", help="Run Streamable HTTP on 127.0.0.1")
    parser.add_argument("--port", type=int, default=DEFAULT_BRIDGE_PORT)
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()

    if args.self_test:
        run_self_test()
    elif args.http:
        serve_http(args.port)
    else:
        serve_stdio()


if __name__ == "__main__":
    main()
