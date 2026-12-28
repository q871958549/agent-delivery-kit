# Dynamic Workflow: Targeted Playwright E2E + Optional Browser Visual Verification
# Usage via run_workflow(
#   ScriptPath="~/.gemini/config/workflows/targeted-e2e-verify.py",
#   Args={"worktree": "/path/to/worktree", "base_url": "http://localhost:3000"}
# )

import json
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys

TOKEN_USAGE_KEYS = ("input_tokens", "output_tokens", "cache_read_tokens", "total_tokens")


def _ensure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if stream is not None and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def empty_token_usage() -> dict[str, int]:
    return {k: 0 for k in TOKEN_USAGE_KEYS}


def sum_token_usage(*usages) -> dict[str, int]:
    total = empty_token_usage()
    for usage in usages:
        if not isinstance(usage, dict):
            continue
        for key in TOKEN_USAGE_KEYS:
            try:
                total[key] += int(usage.get(key, 0) or 0)
            except (TypeError, ValueError):
                continue
    return total


_ensure_utf8_stdio()
workflow_tokens = empty_token_usage()


def _normalize_local_path(raw_path: str) -> str:
    p = str(raw_path or "").strip()
    if p.lower().startswith("file:///"):
        rest = p[8:]
        if len(rest) >= 2 and rest[1] == ":":
            return rest
        return "/" + rest
    if p.lower().startswith("file://"):
        return p[7:]
    return p


def extract_ui_routes(files, explicit_routes=None):
    if explicit_routes:
        if isinstance(explicit_routes, str):
            raw = [x.strip() for x in explicit_routes.split(",") if x.strip()]
        else:
            raw = [str(x).strip() for x in explicit_routes if str(x).strip()]
        return [r if r.startswith("/") else f"/{r}" for r in raw][:5]

    routes = []
    seen = set()
    for f in files:
        norm = str(f or "").replace("\\", "/")
        m = re.match(r"^(?:[^/]+/)?src/app/(?:[^/]+/)?(.+)$", norm) or re.match(
            r"^(?:[^/]+/)?app/(.+)$", norm
        )
        if not m:
            continue
        rel = m.group(1)
        parts = [p for p in rel.split("/") if p]
        if parts and "." in parts[-1]:
            parts = parts[:-1]
        parts = [
            p
            for p in parts
            if not (p.startswith("(") and p.endswith(")"))
            and not (p.startswith("[") and p.endswith("]"))
        ]
        route = "/" + "/".join(parts) if parts else "/"
        if route not in seen:
            seen.add(route)
            routes.append(route)
        if len(routes) >= 5:
            break
    return routes


def resolve_live_base_url(explicit_url=""):
    url = str(explicit_url or "").strip().rstrip("/")
    if url:
        return url

    for port in (3000, 5173, 4173, 8080):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return f"http://localhost:{port}"
        except OSError:
            continue
    return ""


def _resolve_web_root(wt_path: Path) -> Path:
    for candidate in (wt_path / "web", wt_path / "web-react", wt_path / "frontend", wt_path):
        if (candidate / "package.json").is_file() or (candidate / "e2e").is_dir():
            return candidate
    return wt_path


worktree = str(args.get("worktree") or (WORKSPACES[0] if "WORKSPACES" in globals() and WORKSPACES else "")).strip()
if not worktree:
    print(
        json.dumps(
            {
                "error": "missing_required_arg",
                "usage": (
                    'Args={"worktree": "/path/to/worktree", '
                    '"specs": ["e2e/smoke.spec.ts"], '
                    '"routes": ["/"], '
                    '"base_url": "http://localhost:3000", '
                    '"reference_image": "/path/to/baseline.png", '
                    '"artifact_dir": "/path/to/artifacts", '
                    '"visual_check": true}'
                ),
                "workflowTokens": workflow_tokens,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
else:
    wt_path = Path(worktree)
    if not wt_path.is_dir():
        raise RuntimeError(f"Target worktree directory does not exist: {worktree}")

    web_root = _resolve_web_root(wt_path)
    base_ref = str(args.get("base_ref") or "origin/main").strip()
    explicit_specs = args.get("specs") or []
    explicit_routes = args.get("routes")
    explicit_base_url = args.get("base_url") or ""

    phase("Route & Spec Discovery")
    changed_files = []
    try:
        diff_out = subprocess.check_output(
            ["git", "-C", str(wt_path), "diff", "--name-only", f"{base_ref}...HEAD"],
            text=True,
            encoding="utf-8",
            errors="replace",
        ).strip()
        changed_files.extend([l.strip() for l in diff_out.splitlines() if l.strip()])
    except Exception:
        pass
    try:
        status_out = subprocess.check_output(
            ["git", "-C", str(wt_path), "status", "--porcelain"],
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        for raw_line in status_out.splitlines():
            if len(raw_line) < 4:
                continue
            rel = raw_line[3:].strip()
            if " -> " in rel:
                rel = rel.split(" -> ", 1)[1].strip()
            rel = rel.strip('"')
            if rel:
                changed_files.append(rel)
    except Exception:
        pass
    changed_files = sorted(set(changed_files))
    touched_routes = extract_ui_routes(changed_files, explicit_routes)

    visual_check_arg = args.get("visual_check")
    visual_check_enabled = (len(touched_routes) > 0) if visual_check_arg is None else bool(visual_check_arg)

    spec_candidates = []
    for sub in ("e2e", "tests", "test", "playwright"):
        d = web_root / sub
        if d.is_dir():
            for p in sorted(d.rglob("*.spec.*")):
                spec_candidates.append(str(p.relative_to(web_root)).replace("\\", "/"))

    log(f"Changed files: {len(changed_files)}, Available specs: {len(spec_candidates)}, Touched UI routes: {len(touched_routes)}")

    if explicit_specs:
        selected_specs = [str(s) for s in explicit_specs]
        rationale = "Explicitly requested via Args['specs']"
    elif not spec_candidates:
        selected_specs = []
        rationale = "No Playwright spec files found"
    else:
        DISCOVERY_SCHEMA = {
            "type": "object",
            "properties": {
                "specs": {"type": "array", "items": {"type": "string"}},
                "rationale": {"type": "string"},
            },
            "required": ["specs", "rationale"],
        }
        discovery_prompt = f"""Select the minimal targeted Playwright spec files to verify the changes in `{wt_path}`.
Changed files:
{json.dumps(changed_files[:120], ensure_ascii=False, indent=2)}

Available spec files (relative to `{web_root}`):
{json.dumps(spec_candidates[:150], ensure_ascii=False, indent=2)}

If no frontend routes or UI flows are affected, return an empty list `[]`.
Pick only directly relevant specs from the available list and explain briefly in `rationale`.
Return JSON via `finish`."""
        _scope_sel = []

        async def _run_spec_select(scope):
            _scope_sel.append(scope)
            return await agent(
                discovery_prompt,
                schema=DISCOVERY_SCHEMA,
                role="Select targeted E2E specs",
                model="flash_lite",
            )

        try:
            discovery = await with_budget(
                _run_spec_select,
                max_tokens=int(args.get("max_tokens") or 600_000),
                max_agents=2,
                max_seconds=int(args.get("max_seconds") or 360),
            )
        except BudgetExceeded as e:
            log(f"[BUDGET_EXCEEDED] {e}")
            raise
        _usage = tokens_used(_scope_sel[0]) if _scope_sel else {}
        workflow_tokens = sum_token_usage(workflow_tokens, _usage)
        selected_specs = [s for s in (discovery.get("specs") or []) if s in spec_candidates]
        rationale = discovery.get("rationale", "")

    log(f"Selected {len(selected_specs)} spec(s): {', '.join(selected_specs) if selected_specs else '(none)'}")

    exec_res = None
    if selected_specs:
        phase("Execute Targeted E2E")
        npx_bin = shutil.which("npx") or "npx"
        proc = subprocess.run(
            [npx_bin, "playwright", "test", *selected_specs],
            cwd=str(web_root),
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=600,
        )
        combined_out = f"{proc.stdout or ''}\n{proc.stderr or ''}".strip()
        passed_nums = [int(x) for x in re.findall(r"(\d+)\s+passed", combined_out, re.IGNORECASE)]
        failed_nums = [int(x) for x in re.findall(r"(\d+)\s+failed", combined_out, re.IGNORECASE)]
        passed_cnt = passed_nums[-1] if passed_nums else (len(selected_specs) if proc.returncode == 0 else 0)
        failed_cnt = failed_nums[-1] if failed_nums else (0 if proc.returncode == 0 else 1)
        failed_specs = [sp for sp in selected_specs if failed_cnt > 0 and sp in combined_out]
        is_ok = proc.returncode == 0 and failed_cnt == 0
        exec_res = {
            "passed": is_ok,
            "total": passed_cnt + failed_cnt,
            "failed": failed_cnt,
            "failed_specs": failed_specs,
            "failure_summary": "" if is_ok else combined_out[-800:],
        }

    visual_res = {"status": "skipped_not_requested", "touchedRoutes": touched_routes}
    if visual_check_enabled and touched_routes:
        phase("Live Browser Visual Verification")
        live_base_url = resolve_live_base_url(explicit_base_url)
        if not live_base_url:
            visual_res = {
                "status": "skipped_no_live_devserver",
                "touchedRoutes": touched_routes,
                "hint": "Start a local dev server or pass Args['base_url'] explicitly.",
            }
            log(f"Visual check skipped (no live dev server) for routes: {', '.join(touched_routes)}")
        else:
            VISUAL_SCHEMA = {
                "type": "object",
                "properties": {
                    "passed": {"type": "boolean"},
                    "base_url": {"type": "string"},
                    "verified_routes": {"type": "array", "items": {"type": "string"}},
                    "console_errors": {"type": "array", "items": {"type": "string"}},
                    "network_errors": {"type": "array", "items": {"type": "string"}},
                    "screenshots": {"type": "array", "items": {"type": "string"}},
                    "notes": {"type": "string"},
                },
                "required": [
                    "passed",
                    "base_url",
                    "verified_routes",
                    "console_errors",
                    "network_errors",
                    "screenshots",
                    "notes",
                ],
            }
            routes_text = "\n".join([f"- {live_base_url}{rt}" for rt in touched_routes])
            reference_image = str(args.get("reference_image") or "").strip()
            explicit_artifact_dir = str(args.get("artifact_dir") or "").strip()
            if explicit_artifact_dir:
                artifact_dir = Path(explicit_artifact_dir)
            elif "CONVERSATION_ID" in globals() and str(globals().get("CONVERSATION_ID") or "").strip():
                artifact_dir = (
                    Path.home()
                    / ".gemini"
                    / "antigravity"
                    / "brain"
                    / str(globals().get("CONVERSATION_ID")).strip()
                )
            else:
                artifact_dir = None

            staged_ref_path = ""
            if reference_image and artifact_dir is not None:
                ref_src = Path(_normalize_local_path(reference_image))
                if ref_src.is_file():
                    refs_dir = artifact_dir / "browser_sandbox" / "references"
                    refs_dir.mkdir(parents=True, exist_ok=True)
                    safe_filename = Path(ref_src.name).name
                    dst_path = refs_dir / safe_filename
                    try:
                        if ref_src.resolve() != dst_path.resolve():
                            shutil.copy2(ref_src, dst_path)
                    except OSError:
                        shutil.copy2(ref_src, dst_path)
                    staged_ref_path = str(dst_path).replace("\\", "/")
                    log(f"Staged visual reference image -> {staged_ref_path}")

            ref_instruction = (
                f"\n4. Read the staged reference image `{staged_ref_path}` via `read_file` and compare layout hierarchy and overflow."
                if staged_ref_path
                else ""
            )
            _scope_visual = []

            async def _run_browser_visual(scope):
                _scope_visual.append(scope)
                return await agent(
                    f"""Verify live UI rendering in the built-in browser for these routes at `{live_base_url}`:
{routes_text}

Checklist (read-only):
1. Check both `1366x768` and `1920x1080` viewports: first screen renders cleanly without blank screen or horizontal overflow.
2. Inspect browser console errors and failed network requests (>=400).
3. Record verified route URLs and screenshot paths (if captured) via `finish`.{ref_instruction}""",
                    schema=VISUAL_SCHEMA,
                    role="browser-visual-verifier",
                    type_name="browser",
                    workspace="inherit",
                    model="flash",
                )

            try:
                visual_res = await with_budget(
                    _run_browser_visual,
                    max_tokens=int(args.get("max_tokens") or 600_000),
                    max_agents=2,
                    max_seconds=int(args.get("max_seconds") or 360),
                )
            except BudgetExceeded as e:
                log(f"[BUDGET_EXCEEDED] {e}")
                raise
            _usage = tokens_used(_scope_visual[0]) if _scope_visual else {}
            workflow_tokens = sum_token_usage(workflow_tokens, _usage)
            log(
                f"  [budget] workflow tokens={_usage.get('total_tokens', 0)} "
                f"(cache_read={_usage.get('cache_read_tokens', 0)})"
            )
            if isinstance(visual_res, dict):
                raw_shots = visual_res.get("screenshots")
                shot_list = list(raw_shots) if isinstance(raw_shots, list) else []
                verified_shots = []
                missing_shots = []
                for item in shot_list:
                    raw_s = str(item or "").strip()
                    if not raw_s:
                        continue
                    norm_s = _normalize_local_path(raw_s)
                    if Path(norm_s).is_file():
                        verified_shots.append(norm_s.replace("\\", "/"))
                    else:
                        missing_shots.append(raw_s)
                visual_res["verified_screenshots"] = verified_shots
                visual_res["missing_screenshots"] = missing_shots
                if staged_ref_path:
                    visual_res["staged_reference_image"] = staged_ref_path
                if visual_res.get("passed") is True and (
                    len(missing_shots) > 0 or (len(shot_list) > 0 and len(verified_shots) == 0)
                ):
                    visual_res["integrityWarning"] = (
                        f"Browser visual check reported passed=True, but {len(missing_shots)} screenshot(s) "
                        f"do not exist on disk (verified={len(verified_shots)})."
                    )
                    log(f"[INTEGRITY_WARNING] {visual_res['integrityWarning']}")
            log(
                f"Browser visual check passed={visual_res.get('passed')} "
                f"routes={len(visual_res.get('verified_routes') or [])}"
            )

    phase("Report")
    if exec_res is not None:
        log(
            f"E2E verdict: {'PASSED' if exec_res['passed'] else 'FAILED'} "
            f"(total={exec_res['total']}, failed={exec_res['failed']})"
        )
    else:
        log("No targeted Playwright specs executed.")

    print(
        json.dumps(
            {
                "worktree": str(wt_path),
                "skipped": not bool(selected_specs),
                "rationale": rationale,
                "specs": selected_specs,
                "touchedRoutes": touched_routes,
                "result": exec_res,
                "visualCheck": visual_res,
                "workflowTokens": workflow_tokens,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
