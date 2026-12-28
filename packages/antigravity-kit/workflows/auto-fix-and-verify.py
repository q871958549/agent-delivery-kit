# Dynamic Workflow: Stateful Self-Healing Loop (Plan -> Targeted Fix & Verify -> Stateful Review)
# Usage via run_workflow(
#   ScriptPath="~/.gemini/config/workflows/auto-fix-and-verify.py",
#   Args={"worktree": "/path/to/worktree", "error_summary": "...", "verify_cmd": "npm test"}
# )

import json
from pathlib import Path
import re
import sys

TOKEN_USAGE_KEYS = ("input_tokens", "output_tokens", "cache_read_tokens", "total_tokens")
_BEARER_RE = re.compile(r"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]+=*")
_BASIC_RE = re.compile(r"(?i)\bBasic\s+[A-Za-z0-9+/=]+")
_KV_SECRET_RE = re.compile(
    r"(?i)([A-Za-z0-9_]*(?:token|api_key|apikey|secret|password|passwd|auth_key)\s*[=:]\s*)([\"']?)([^\s\"'`,;}\]]+)\2"
)


def _ensure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if stream is not None and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def sanitize_slice(text, max_chars: int = 1000) -> str:
    if text is None or max_chars <= 0:
        return ""
    raw = str(text)
    if not raw:
        return ""
    window = raw[-(max_chars + 512) :] if len(raw) > max_chars + 512 else raw
    cleaned = _BEARER_RE.sub("Bearer [REDACTED]", window)
    cleaned = _BASIC_RE.sub("Basic [REDACTED]", cleaned)
    cleaned = _KV_SECRET_RE.sub(r"\1\2[REDACTED]\2", cleaned)
    return cleaned[-max_chars:] if len(cleaned) > max_chars else cleaned


def format_trajectory_error_block(steps, max_items: int = 2, max_chars: int = 1000) -> str:
    if not steps or max_items <= 0:
        return ""
    failed = [
        s
        for s in steps
        if (s.get("status") if isinstance(s, dict) else getattr(s, "status", None)) == "ERROR"
        and (s.get("output") if isinstance(s, dict) else getattr(s, "output", None))
    ][-max_items:]
    if not failed:
        return ""
    slices = []
    for idx, step in enumerate(failed, 1):
        raw_out = str((step.get("output") if isinstance(step, dict) else getattr(step, "output", None)) or "")
        cleaned = sanitize_slice(raw_out, max_chars=max_chars)
        step_idx = step.get("index") if isinstance(step, dict) else getattr(step, "index", None)
        step_label = step_idx if step_idx is not None else "?"
        slices.append(f"--- Command Error #{idx} (step {step_label}) ---\n```\n{cleaned}\n```")
    return (
        "\nRecent Parent Conversation Command Error Slice (from trajectory(), reuse if relevant):\n"
        + "\n".join(slices)
        + "\n"
    )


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

worktree = str(args.get("worktree") or "").strip().replace("\\", "/")
error_summary = str(args.get("error_summary") or "").strip()
verify_cmd = str(args.get("verify_cmd") or "npm test").strip()
dry_run = bool(args.get("dry_run", False))

if not worktree:
    print(
        json.dumps(
            {
                "error": "missing_required_arg",
                "usage": (
                    'Args={"worktree": "/path/to/worktree", '
                    '"error_summary": "<optional; extracted from trajectory() if omitted>", '
                    '"verify_cmd": "<optional; default npm test>", '
                    '"dry_run": false}'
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

    phase("Collect Error Context")
    trajectory_block = ""
    if "trajectory" in globals():
        try:
            recent_steps = await trajectory(tools=["run_command"], last=15)
            trajectory_block = format_trajectory_error_block(
                recent_steps, max_items=2, max_chars=1000
            )
        except Exception:
            trajectory_block = ""

    combined_error_parts = []
    if error_summary:
        combined_error_parts.append(
            "Explicit Error Summary:\n```\n"
            + sanitize_slice(error_summary, max_chars=2000)
            + "\n```"
        )
    if trajectory_block:
        combined_error_parts.append(trajectory_block.strip())
    combined_error_context = "\n\n".join(combined_error_parts) or (
        "(No explicit error_summary or failed trajectory command output was provided; "
        "inspect git status, git diff, and run the verification check to diagnose.)"
    )
    log(
        f"Worktree={worktree}, dry_run={dry_run}, verify_cmd=`{verify_cmd}`, "
        f"has_trajectory_slice={bool(trajectory_block)}"
    )

    PLAN_SCHEMA = {
        "type": "object",
        "properties": {
            "root_cause": {"type": "string"},
            "target_files": {"type": "array", "items": {"type": "string"}},
            "minimal_fix_steps": {"type": "array", "items": {"type": "string"}},
            "verification_focus": {"type": "string"},
        },
        "required": ["root_cause", "target_files", "minimal_fix_steps", "verification_focus"],
    }

    FIX_SCHEMA = {
        "type": "object",
        "properties": {
            "applied": {"type": "boolean"},
            "modified_files": {"type": "array", "items": {"type": "string"}},
            "fix_summary": {"type": "string"},
            "verify_command": {"type": "string"},
            "verify_passed": {"type": "boolean"},
            "verify_output_tail": {"type": "string"},
        },
        "required": [
            "applied",
            "modified_files",
            "fix_summary",
            "verify_command",
            "verify_passed",
            "verify_output_tail",
        ],
    }

    VERDICT_SCHEMA = {
        "type": "object",
        "properties": {
            "approved": {"type": "boolean"},
            "regression_risk": {"type": "string", "enum": ["none", "low", "medium", "high"]},
            "remaining_issues": {"type": "array", "items": {"type": "string"}},
            "summary": {"type": "string"},
        },
        "required": ["approved", "regression_risk", "remaining_issues", "summary"],
    }

    phase("Stateful Diagnosis, Fix & Review")
    _budget_scope = []

    async def _run(scope):
        _budget_scope.append(scope)
        reviewer = agent(
            "You are a strict, evidence-driven root-cause analyst and code reviewer.",
            role="Stateful Reviewer",
            model="flash",
        )
        try:
            plan = await reviewer(
                f"""Anchor strictly in READ-ONLY mode to `{worktree}` and diagnose the root cause for the errors below:

{combined_error_context}

Requirements:
1. Inspect relevant files, tests, and `git -C "{worktree}" status` / `diff` without modifying any file.
2. Identify the exact root cause, target files, minimal fix steps, and verification focus for `{verify_cmd}`.
3. Return structured JSON via `finish`.""",
                schema=PLAN_SCHEMA,
            )

            if dry_run:
                fix_res = {
                    "applied": False,
                    "modified_files": [],
                    "fix_summary": "Skipped because Args['dry_run'] is true.",
                    "verify_command": verify_cmd,
                    "verify_passed": False,
                    "verify_output_tail": "",
                }
                verdict = {
                    "approved": False,
                    "regression_risk": "none",
                    "remaining_issues": ["dry_run=True: fix and verification were not executed."],
                    "summary": "Dry-run diagnosis completed; no edits or verification executed.",
                }
                return plan, fix_res, verdict

            fix_res = await agent(
                f"""Apply the minimal fix inside `{worktree}` and run verification (never edit outside `{worktree}` and never commit/push):

Verification command: `{verify_cmd}`
Diagnosis & fix plan:
```json
{json.dumps(plan, ensure_ascii=False, indent=2)}
```

Requirements:
1. Make only the minimal necessary edits inside `{worktree}` matching existing code style.
2. Run `{verify_cmd}` inside `{worktree}` and capture pass/fail status plus trailing output.
3. Return modified files, verification result, and output tail via `finish`.""",
                schema=FIX_SCHEMA,
                role="Targeted Fixer",
                model="flash",
            )

            verdict = await reviewer(
                f"Review the following fix and verification summary for completeness and regression risk: {json.dumps(fix_res, ensure_ascii=False)}",
                schema=VERDICT_SCHEMA,
            )
            return plan, fix_res, verdict
        finally:
            del reviewer

    try:
        plan, fix_res, verdict = await with_budget(
            _run,
            max_tokens=int(args.get("max_tokens") or 900_000),
            max_agents=3,
            max_seconds=int(args.get("max_seconds") or 420),
        )
    except BudgetExceeded as e:
        log(f"[BUDGET_EXCEEDED] {e}")
        raise

    _usage = tokens_used(_budget_scope[0]) if _budget_scope else {}
    workflow_tokens = sum_token_usage(workflow_tokens, _usage)
    log(
        f"  [budget] workflow tokens={workflow_tokens['total_tokens']} "
        f"(cache_read={workflow_tokens['cache_read_tokens']})"
    )

    phase("Summary")
    log(
        f"Auto-fix verdict: approved={verdict.get('approved')}, "
        f"verify_passed={fix_res.get('verify_passed')}, risk={verdict.get('regression_risk')}"
    )
    print(
        json.dumps(
            {
                "worktree": worktree,
                "dryRun": dry_run,
                "verifyCmd": verify_cmd,
                "usedTrajectorySlice": bool(trajectory_block),
                "plan": plan,
                "fix": fix_res,
                "verdict": verdict,
                "workflowTokens": workflow_tokens,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
