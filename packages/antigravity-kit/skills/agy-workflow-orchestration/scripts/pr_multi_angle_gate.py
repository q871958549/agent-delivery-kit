# Dynamic Workflow: Five-Angle Orthogonal PR Delivery Gate
# Self-contained blueprint compatible with Antigravity `run_workflow(ScriptPath=..., Args=...)`.
# Notice: `run_workflow` scripts cannot import local modules; keep all logic in this single file.
#
# Phase 1: `parallel()` fans out 5 orthogonal read-only specialist reviewers:
#   1. security-auth           (security & auth boundaries)
#   2. db-migration-rollback   (DB migrations & rollback compatibility)
#   3. concurrency-resources   (concurrency locks & resource leaks)
#   4. test-coverage-blindspots (test coverage blindspots)
#   5. context-docs-sync       (context & documentation sync)
# Phase 2: Persistent stateful `chief_editor` handle runs a sequential `pipeline()`:
#   - Stage 1 (`dedupe_and_filter`): merges overlapping findings and strips subjective style noise
#   - Stage 2 (`finalize_verdict`): verifies concrete reproduction paths and builds P0/P1/P2 verdict
#   Followed by deterministic Python post-validation, deduplication, and gate computation.
#
# Example:
#   run_workflow(
#       ScriptPath="/path/to/pr_multi_angle_gate.py",
#       Description="Five-angle orthogonal PR delivery gate",
#       Args={"worktree": ".", "base_ref": "origin/main", "block_on_p1": True},
#   )

import json
import re
import subprocess
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

SCHEMA_VERSION = "1.0.0"

ALLOWED_MODELS = ("inherit", "flash_lite", "flash", "pro")
ALLOWED_EXECUTION_MODES = ("parallel", "pipeline")
ALLOWED_REPORT_STATUSES = ("pass", "findings", "not_applicable")
SEVERITY_ORDER = ("P0", "P1", "P2")
SEVERITY_RANK = {"P0": 0, "P1": 1, "P2": 2}
SEVERITY_ALIASES: Dict[str, str] = {
    "p0": "P0",
    "sev0": "P0",
    "s0": "P0",
    "c0": "P0",
    "0": "P0",
    "critical": "P0",
    "crit": "P0",
    "blocker": "P0",
    "fatal": "P0",
    "emergency": "P0",
    "p1": "P1",
    "sev1": "P1",
    "s1": "P1",
    "c1": "P1",
    "1": "P1",
    "high": "P1",
    "major": "P1",
    "error": "P1",
    "severe": "P1",
    "important": "P1",
    "p2": "P2",
    "p3": "P2",
    "p4": "P2",
    "sev2": "P2",
    "sev3": "P2",
    "s2": "P2",
    "s3": "P2",
    "c2": "P2",
    "2": "P2",
    "3": "P2",
    "medium": "P2",
    "med": "P2",
    "moderate": "P2",
    "warn": "P2",
    "warning": "P2",
    "low": "P2",
    "minor": "P2",
    "info": "P2",
    "informational": "P2",
    "trivial": "P2",
    "nit": "P2",
    "nitpick": "P2",
    "suggestion": "P2",
}
_SEVERITY_PREFIX_RE = re.compile(
    r"^(?:severity\s*:?\s*|sev\s*:?\s*)?"
    r"(p\s*-?\s*[0-4]|sev\s*-?\s*[0-3]|s\s*-?\s*[0-3]|c\s*-?\s*[0-2]|"
    r"critical|crit|blocker|fatal|emergency|high|major|error|severe|important|"
    r"medium|med|moderate|warn|warning|low|minor|info|informational|trivial|nit|nitpick|suggestion)"
    r"(?:$|[^a-z0-9])",
    re.IGNORECASE,
)
DEFAULT_MAX_DIFF_CHARS = 8000
MAX_DIFF_STAT_CHARS = 4000
DEFAULT_MAX_EDITOR_PAYLOAD_CHARS = 32000
MAX_FINDING_TEXT_CHARS = 2000
MAX_SHORT_TEXT_CHARS = 500
MAX_PATH_CHARS = 300
DROPPED_REASONS = (
    "subjective_style",
    "missing_repro_path",
    "duplicate",
    "out_of_scope",
    "unverified_speculation",
)

REVIEW_ANGLES: Tuple[Dict[str, str], ...] = (
    {
        "id": "security-auth",
        "title": "Security & Auth Boundaries",
        "focus": (
            "Inspect authentication/authorization enforcement, tenant or ownership checks (IDOR), "
            "privilege escalation, injection vectors (SQL/command/template/path traversal), SSRF, "
            "unsafe deserialization, CORS/CSRF exposure, and secret or credential leakage."
        ),
    },
    {
        "id": "db-migration-rollback",
        "title": "DB Migration & Rollback Compatibility",
        "focus": (
            "Inspect schema migrations, destructive DDL (drops/renames/narrowing), non-null columns "
            "without safe defaults or backfill, table-locking operations, expand-and-contract "
            "compatibility across rolling deployments, and reversible rollback/down paths."
        ),
    },
    {
        "id": "concurrency-resources",
        "title": "Concurrency Locks & Resource Leaks",
        "focus": (
            "Inspect data races, lock ordering/deadlock risks, locks held across I/O or awaits, "
            "missing timeouts, unbounded queues or retries, unclosed handles/sockets/DB connections/"
            "listeners/background tasks, and non-idempotent partial-failure cleanup."
        ),
    },
    {
        "id": "test-coverage-blindspots",
        "title": "Test Coverage Blindspots",
        "focus": (
            "Inspect untested modified branches, missing negative/error/boundary/empty/null cases, "
            "missing concurrency or rollback regression coverage, mock-only assertions that miss "
            "real contracts, and test flakiness risks (wall-clock, shared state, unseeded RNG)."
        ),
    },
    {
        "id": "context-docs-sync",
        "title": "Context & Docs Sync",
        "focus": (
            "Inspect drift between changed behavior and README, API/schema docs, CLI help text, "
            "config examples, runbooks, changelogs, and agent context/rule files; verify renamed "
            "flags, env vars, or endpoints are updated consistently with no dead links."
        ),
    },
)

ANGLE_IDS: Tuple[str, ...] = tuple(item["id"] for item in REVIEW_ANGLES)
REQUIRED_PRIMITIVES: Tuple[str, ...] = (
    "agent",
    "parallel",
    "pipeline",
    "phase",
    "log",
    "trajectory",
)

FINDING_ITEM_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "id": {"type": "string", "minLength": 1},
        "severity": {"type": "string", "enum": list(SEVERITY_ORDER)},
        "angle": {"type": "string", "enum": list(ANGLE_IDS)},
        "title": {"type": "string", "minLength": 1},
        "file": {"type": "string", "minLength": 1},
        "location": {"type": "string", "minLength": 1},
        "repro_path": {"type": "string", "minLength": 1},
        "evidence": {"type": "string", "minLength": 1},
        "impact": {"type": "string", "minLength": 1},
        "fix_suggestion": {"type": "string", "minLength": 1},
    },
    "required": [
        "id",
        "severity",
        "angle",
        "title",
        "file",
        "location",
        "repro_path",
        "evidence",
        "impact",
        "fix_suggestion",
    ],
    "additionalProperties": False,
}

VERDICT_ITEM_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "id": {"type": "string", "minLength": 1},
        "severity": {"type": "string", "enum": list(SEVERITY_ORDER)},
        "source_angles": {
            "type": "array",
            "items": {"type": "string", "enum": list(ANGLE_IDS)},
            "minItems": 1,
        },
        "merged_from_ids": {
            "type": "array",
            "items": {"type": "string"},
        },
        "title": {"type": "string", "minLength": 1},
        "file": {"type": "string", "minLength": 1},
        "location": {"type": "string", "minLength": 1},
        "repro_path": {"type": "string", "minLength": 1},
        "evidence": {"type": "string", "minLength": 1},
        "impact": {"type": "string", "minLength": 1},
        "fix_suggestion": {"type": "string", "minLength": 1},
    },
    "required": [
        "id",
        "severity",
        "source_angles",
        "merged_from_ids",
        "title",
        "file",
        "location",
        "repro_path",
        "evidence",
        "impact",
        "fix_suggestion",
    ],
    "additionalProperties": False,
}

DROPPED_ITEM_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "source_angle": {"type": "string"},
        "summary": {"type": "string"},
        "reason": {"type": "string", "enum": list(DROPPED_REASONS)},
    },
    "required": ["source_angle", "summary", "reason"],
    "additionalProperties": False,
}

REVIEWER_REPORT_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "angle": {"type": "string", "enum": list(ANGLE_IDS)},
        "status": {"type": "string", "enum": ["pass", "findings", "not_applicable"]},
        "summary": {"type": "string"},
        "findings": {"type": "array", "items": FINDING_ITEM_SCHEMA},
        "checked_targets": {"type": "array", "items": {"type": "string"}},
        "unverified_gaps": {"type": "array", "items": {"type": "string"}},
    },
    "required": [
        "angle",
        "status",
        "summary",
        "findings",
        "checked_targets",
        "unverified_gaps",
    ],
    "additionalProperties": False,
}

EDITOR_DEDUPE_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "candidates": {"type": "array", "items": VERDICT_ITEM_SCHEMA},
        "dropped": {"type": "array", "items": DROPPED_ITEM_SCHEMA},
        "dedupe_notes": {"type": "string"},
    },
    "required": ["candidates", "dropped", "dedupe_notes"],
    "additionalProperties": False,
}

FINAL_VERDICT_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "verdict_table": {"type": "array", "items": VERDICT_ITEM_SCHEMA},
        "dropped": {"type": "array", "items": DROPPED_ITEM_SCHEMA},
        "gate_decision": {"type": "string", "enum": ["PASS", "WARN", "BLOCK"]},
        "executive_summary": {"type": "string"},
    },
    "required": [
        "verdict_table",
        "dropped",
        "gate_decision",
        "executive_summary",
    ],
    "additionalProperties": False,
}


def _validate_primitives(primitives: Dict[str, Any]) -> Dict[str, Callable[..., Any]]:
    if not isinstance(primitives, dict):
        raise TypeError("primitives must be a dict containing run_workflow primitives.")
    resolved: Dict[str, Callable[..., Any]] = {}
    missing = [name for name in REQUIRED_PRIMITIVES if name not in primitives]
    if missing:
        raise KeyError(f"Missing required workflow primitive(s): {', '.join(missing)}")
    for name in REQUIRED_PRIMITIVES:
        fn = primitives[name]
        if not callable(fn):
            raise TypeError(f"Workflow primitive '{name}' must be callable.")
        resolved[name] = fn
    return resolved


def _clamp_int(value: Any, default: int, minimum: int, maximum: int) -> int:
    if value is None or isinstance(value, bool):
        return default
    try:
        parsed = int(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return max(minimum, min(maximum, parsed))


def _coerce_bool(value: Any, default: bool) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        token = value.strip().lower()
        if token in ("true", "1", "yes", "on"):
            return True
        if token in ("false", "0", "no", "off", ""):
            return False
    return default


def _coerce_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, (bytes, bytearray)):
        text = value.decode("utf-8", errors="replace")
    elif isinstance(value, str):
        text = value
    elif isinstance(value, (dict, list, tuple)):
        try:
            text = json.dumps(value, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            text = str(value)
    else:
        text = str(value)
    return text.replace("\x00", "")


def _collapse_ws(value: Any) -> str:
    return " ".join(_coerce_text(value).split())


def _normalize_file_path(value: Any) -> str:
    path_text = _coerce_text(value).strip().replace("\\", "/")
    path_text = re.sub(r"/{2,}", "/", path_text)
    while path_text.startswith("./"):
        path_text = path_text[2:]
    return path_text[:MAX_PATH_CHARS]


def _truncate_text(value: Any, max_chars: int, label: str = "content") -> Tuple[str, bool]:
    text = _coerce_text(value)
    if max_chars <= 0:
        return "", bool(text)
    if len(text) <= max_chars:
        return text, False
    omitted = len(text) - max_chars
    suffix = f"\n... [truncated {label}: omitted {omitted} of {len(text)} chars]"
    if len(suffix) >= max_chars:
        return text[:max_chars], True
    head_len = max_chars - len(suffix)
    omitted = len(text) - head_len
    suffix = f"\n... [truncated {label}: omitted {omitted} of {len(text)} chars]"
    if len(suffix) >= max_chars:
        return text[:max_chars], True
    return text[: max_chars - len(suffix)] + suffix, True


def _as_list(value: Any) -> List[Any]:
    if isinstance(value, list):
        return value
    if isinstance(value, tuple):
        return list(value)
    return []


def _normalize_severity(value: Any) -> Tuple[str, bool]:
    """Normalize arbitrary severity labels to P0/P1/P2.

    Returns (normalized_severity, recognized). Unrecognized values conservatively
    default to P2 so findings remain visible without crashing the gate.
    """
    if value is None or isinstance(value, bool):
        return "P2", False
    raw = _coerce_text(value).strip()
    if not raw:
        return "P2", False
    compact = re.sub(r"[^a-z0-9]+", "", raw.lower())
    if compact in SEVERITY_ALIASES:
        return SEVERITY_ALIASES[compact], True
    stripped = raw.strip("[](){}<>*_`\"' \t\r\n")
    match = _SEVERITY_PREFIX_RE.match(stripped)
    if match:
        token = re.sub(r"[^a-z0-9]+", "", match.group(1).lower())
        if token in SEVERITY_ALIASES:
            return SEVERITY_ALIASES[token], True
    return "P2", False


def _validate_model(value: Any, default: str, field_name: str) -> str:
    chosen = _coerce_text(value if value is not None else default).strip()
    if chosen not in ALLOWED_MODELS:
        raise ValueError(
            f"Invalid {field_name} '{chosen}'; expected one of: {', '.join(ALLOWED_MODELS)}"
        )
    return chosen


def _bounded_json(payload: Any, max_chars: int, label: str) -> Tuple[str, bool]:
    rendered = json.dumps(payload, ensure_ascii=False, indent=2, default=str)
    if len(rendered) <= max_chars:
        return rendered, False
    compact = json.dumps(payload, ensure_ascii=False, separators=(",", ":"), default=str)
    return _truncate_text(compact, max_chars, label)


def _step_attr(step: Any, name: str, default: Any = None) -> Any:
    if isinstance(step, dict):
        return step.get(name, default)
    return getattr(step, name, default)


def _run_git(worktree: str, git_args: Sequence[str], timeout_sec: int = 15) -> str:
    proc = subprocess.run(
        ["git", "-C", worktree, *git_args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout_sec,
        check=False,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or f"exit {proc.returncode}").strip()
        raise RuntimeError(f"git {' '.join(git_args)} failed: {err[:300]}")
    return proc.stdout.strip()


def _collect_git_context(
    worktree: str,
    base_ref: str,
    timeout_sec: int = 15,
) -> Dict[str, Any]:
    ctx: Dict[str, Any] = {
        "available": False,
        "toplevel": "",
        "head_sha": "",
        "dirty_at_review": False,
        "dirty_files": [],
        "changed_files": [],
        "diff_stat": "",
        "error": None,
    }
    try:
        safe_worktree = _coerce_text(worktree).strip()
        safe_base_ref = _coerce_text(base_ref).strip()
        toplevel = _run_git(safe_worktree, ["rev-parse", "--show-toplevel"], timeout_sec).replace("\\", "/")
        head_sha = _run_git(toplevel, ["rev-parse", "HEAD"], timeout_sec)
        dirty_raw = _run_git(toplevel, ["status", "--porcelain"], timeout_sec)
        dirty_files = [line[:MAX_PATH_CHARS] for line in dirty_raw.splitlines() if line.strip()][:50]

        ctx["available"] = True
        ctx["toplevel"] = toplevel
        ctx["head_sha"] = head_sha
        ctx["dirty_at_review"] = bool(dirty_files)
        ctx["dirty_files"] = dirty_files

        if not safe_base_ref or safe_base_ref.startswith("-"):
            ctx["error"] = f"Invalid base_ref '{safe_base_ref[:80]}'"
        else:
            try:
                diff_range = f"{safe_base_ref}...HEAD"
                changed_raw = _run_git(toplevel, ["diff", "--name-only", diff_range], timeout_sec)
                ctx["changed_files"] = [
                    _normalize_file_path(line) for line in changed_raw.splitlines() if line.strip()
                ][:200]
                diff_stat_raw = _run_git(toplevel, ["diff", "--stat", diff_range], timeout_sec)
                ctx["diff_stat"], _ = _truncate_text(diff_stat_raw, MAX_DIFF_STAT_CHARS, "diff_stat")
            except (OSError, RuntimeError, subprocess.SubprocessError, ValueError) as diff_exc:
                ctx["error"] = str(diff_exc)
    except (OSError, RuntimeError, subprocess.SubprocessError, ValueError) as exc:
        ctx["error"] = str(exc)
    return ctx


def _extract_trajectory_errors(
    steps: Any,
    max_items: int = 8,
    max_tail_chars: int = 1200,
) -> Tuple[List[Dict[str, Any]], List[Any]]:
    if steps is None or isinstance(steps, (str, bytes, bytearray, dict)):
        return [], []
    try:
        iterator = iter(steps)
    except TypeError:
        return [], []
    errors: List[Dict[str, Any]] = []
    cleared_indices: List[Any] = []
    for step in iterator:
        if step is None:
            continue
        status = _step_attr(step, "status")
        index = _step_attr(step, "index")
        if status == "CLEARED":
            cleared_indices.append(index)
            continue
        output = _step_attr(step, "output")
        if status == "ERROR" and output:
            step_args = _step_attr(step, "args") or {}
            cmd = ""
            if isinstance(step_args, dict):
                cmd = _coerce_text(step_args.get("CommandLine") or step_args.get("cmd"))[:180]
            errors.append(
                {
                    "step": index,
                    "tool": _coerce_text(_step_attr(step, "tool")),
                    "cmd": cmd,
                    "tail": _coerce_text(output)[-max_tail_chars:],
                }
            )
    return errors[-max_items:], cleared_indices


def _escape_md_cell(value: Any) -> str:
    text = " ".join(str(value or "").splitlines()).strip()
    return text.replace("|", "\\|")


def _build_reviewer_prompt(
    angle: Dict[str, str],
    scope_text: str,
    git_context: Dict[str, Any],
    base_ref: str,
    diff_summary: str,
    trajectory_errors: List[Dict[str, Any]],
    max_findings: int,
    max_diff_chars: int = DEFAULT_MAX_DIFF_CHARS,
) -> str:
    changed_files = _as_list(git_context.get("changed_files"))
    changed_block = (
        "\n".join(f"- {_coerce_text(path)[:MAX_PATH_CHARS]}" for path in changed_files[:80])
        if changed_files
        else "(inspect diff directly)"
    )
    diff_stat, _ = _truncate_text(_coerce_text(git_context.get("diff_stat")).strip(), MAX_DIFF_STAT_CHARS, "diff_stat")
    bounded_diff, _ = _truncate_text(diff_summary, max_diff_chars, "diff_summary")
    lines: List[str] = [
        f"Role: Specialist PR Reviewer — {angle['title']} (`{angle['id']}`).",
        f"Scope: {scope_text}",
        f"Base comparison ref: `{base_ref}`",
        "",
        "Strict rules:",
        "- Strictly READ-ONLY: never edit files, write temp artifacts, or alter git state.",
        f"- Focus exclusively on `{angle['id']}`: {angle['focus']}",
        "- Ignore subjective style preferences, naming nitpicks, or speculative theories.",
        "- Report ONLY concrete defects supported by direct code/diff evidence AND a step-by-step `repro_path`.",
        f"- Emit at most {max_findings} highest-impact findings (severity P0 / P1 / P2).",
        "- If this angle does not apply to the diff, set `status` to `not_applicable` and `findings` to `[]`.",
        "- Call `finish` with JSON strictly matching the required schema.",
        "",
        "Changed files:",
        changed_block,
    ]
    if diff_stat:
        lines.extend(["", "Diff stat:", diff_stat])
    if bounded_diff:
        lines.extend(["", "Provided PR/diff context:", bounded_diff])
    if trajectory_errors:
        lines.extend(
            [
                "",
                "Prior failed command tails from this conversation:",
                json.dumps(trajectory_errors, ensure_ascii=False, indent=2, default=str),
            ]
        )
    return "\n".join(lines)


def _build_editor_system_prompt(block_on_p1: bool) -> str:
    p1_rule = "BLOCK" if block_on_p1 else "WARN"
    return (
        "You are the persistent Chief Editor adjudicating a five-angle PR delivery gate.\n"
        "Strict standards:\n"
        "1. Strictly READ-ONLY; never modify files or git state.\n"
        "2. Deduplicate and merge overlapping findings reported across specialist angles.\n"
        "3. Strip subjective style preferences, formatting opinions, and speculative comments.\n"
        "4. Retain ONLY P0/P1/P2 findings backed by concrete evidence AND a reproducible `repro_path`.\n"
        "5. Move every rejected item into `dropped` with an explicit reason enum.\n"
        f"6. Gate policy: any P0 -> BLOCK; any P1 -> {p1_rule}; P2 only -> WARN; none -> PASS.\n"
        "7. Track finding IDs consistently across turns and call `finish` with strict JSON."
    )


def _normalize_str_list(values: Any) -> List[str]:
    if isinstance(values, str):
        items: List[Any] = [values]
    elif isinstance(values, (list, tuple, set)):
        items = list(values)
    else:
        return []
    seen = set()
    out: List[str] = []
    for raw in items:
        item = _coerce_text(raw).strip()
        if item and item not in seen:
            seen.add(item)
            out.append(item)
    return out


def _normalize_dropped_item(raw: Any) -> Optional[Dict[str, str]]:
    if not isinstance(raw, dict):
        return None
    reason = _coerce_text(raw.get("reason") or "unverified_speculation").strip().lower()
    if reason not in DROPPED_REASONS:
        reason = "unverified_speculation"
    return {
        "source_angle": _coerce_text(raw.get("source_angle") or "unknown").strip()[:MAX_SHORT_TEXT_CHARS] or "unknown",
        "summary": _coerce_text(raw.get("summary")).strip()[:MAX_FINDING_TEXT_CHARS],
        "reason": reason,
    }


def _dedupe_key(file_path: str, location: str, title: str, repro_path: str = "") -> Tuple[str, str, str, str]:
    f_key = file_path.lower()
    l_key = _collapse_ws(location).lower()
    t_key = _collapse_ws(title).lower()
    r_key = _collapse_ws(repro_path).lower() if not (f_key or l_key or t_key) else ""
    return (f_key, l_key, t_key, r_key)


def _normalize_reviewer_reports(
    raw_reports: Any,
    max_findings_per_angle: int,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, str]], int, int]:
    """Normalize, severity-canonicalize, and intra-report deduplicate reviewer outputs.

    Returns (normalized_reports, pre_dropped, raw_findings_count, normalized_findings_count).
    """
    reports_in = _as_list(raw_reports)
    normalized_reports: List[Dict[str, Any]] = []
    pre_dropped: List[Dict[str, str]] = []
    raw_findings_count = 0
    normalized_findings_count = 0

    for report_idx, raw_report in enumerate(reports_in):
        if not isinstance(raw_report, dict):
            pre_dropped.append(
                {
                    "source_angle": "unknown",
                    "summary": f"Malformed non-dict reviewer report at index {report_idx}",
                    "reason": "unverified_speculation",
                }
            )
            normalized_reports.append(
                {
                    "angle": "unknown",
                    "status": "not_applicable",
                    "summary": "Malformed reviewer report ignored.",
                    "findings": [],
                    "checked_targets": [],
                    "unverified_gaps": [f"Malformed non-dict reviewer report at index {report_idx}"],
                }
            )
            continue

        angle_raw = _coerce_text(raw_report.get("angle")).strip().lower()
        angle = angle_raw if angle_raw in ANGLE_IDS else (angle_raw[:MAX_SHORT_TEXT_CHARS] or "unknown")
        status_raw = _coerce_text(raw_report.get("status")).strip().lower()
        summary = _coerce_text(raw_report.get("summary")).strip()[:MAX_FINDING_TEXT_CHARS]
        checked_targets = [t[:MAX_PATH_CHARS] for t in _normalize_str_list(raw_report.get("checked_targets"))[:80]]
        unverified_gaps = [g[:MAX_SHORT_TEXT_CHARS] for g in _normalize_str_list(raw_report.get("unverified_gaps"))[:40]]

        raw_findings_field = raw_report.get("findings")
        if raw_findings_field is None:
            raw_findings: List[Any] = []
        elif isinstance(raw_findings_field, (list, tuple)):
            raw_findings = list(raw_findings_field)
        else:
            raw_findings = []
            unverified_gaps.append("Malformed non-list findings field ignored.")
            pre_dropped.append(
                {
                    "source_angle": angle,
                    "summary": "Malformed non-list findings field in reviewer report",
                    "reason": "unverified_speculation",
                }
            )

        deduped_findings: Dict[Tuple[str, str, str, str], Dict[str, Any]] = {}
        for f_idx, raw_finding in enumerate(raw_findings):
            if not isinstance(raw_finding, dict):
                pre_dropped.append(
                    {
                        "source_angle": angle,
                        "summary": f"Malformed non-dict finding at index {f_idx}",
                        "reason": "unverified_speculation",
                    }
                )
                continue
            raw_findings_count += 1
            severity, recognized = _normalize_severity(raw_finding.get("severity"))
            if not recognized:
                unverified_gaps.append(
                    f"Unrecognized severity '{_coerce_text(raw_finding.get('severity'))[:40]}' defaulted to P2."
                )
            f_angle_raw = _coerce_text(raw_finding.get("angle")).strip().lower()
            f_angle = f_angle_raw if f_angle_raw in ANGLE_IDS else angle
            file_path = _normalize_file_path(raw_finding.get("file"))
            location = _coerce_text(raw_finding.get("location")).strip()[:MAX_SHORT_TEXT_CHARS]
            title = _coerce_text(raw_finding.get("title")).strip()[:MAX_SHORT_TEXT_CHARS]
            repro_path = _coerce_text(raw_finding.get("repro_path")).strip()[:MAX_FINDING_TEXT_CHARS]
            evidence = _coerce_text(raw_finding.get("evidence")).strip()[:MAX_FINDING_TEXT_CHARS]
            impact = _coerce_text(raw_finding.get("impact")).strip()[:MAX_FINDING_TEXT_CHARS]
            fix_suggestion = _coerce_text(raw_finding.get("fix_suggestion")).strip()[:MAX_FINDING_TEXT_CHARS]
            finding_id = _coerce_text(raw_finding.get("id")).strip()[:MAX_SHORT_TEXT_CHARS] or f"{angle.upper()}-{f_idx + 1}"

            key = _dedupe_key(file_path, location, title, repro_path)
            if key in deduped_findings:
                existing = deduped_findings[key]
                if SEVERITY_RANK[severity] < SEVERITY_RANK[existing["severity"]]:
                    existing["severity"] = severity
                for field_name, val in (
                    ("repro_path", repro_path),
                    ("evidence", evidence),
                    ("impact", impact),
                    ("fix_suggestion", fix_suggestion),
                ):
                    if not existing[field_name] and val:
                        existing[field_name] = val
                pre_dropped.append(
                    {
                        "source_angle": f_angle,
                        "summary": f"Duplicate finding within {angle} merged into {existing['id']}: {title or file_path}",
                        "reason": "duplicate",
                    }
                )
                continue

            deduped_findings[key] = {
                "id": finding_id,
                "severity": severity,
                "angle": f_angle,
                "title": title,
                "file": file_path,
                "location": location,
                "repro_path": repro_path,
                "evidence": evidence,
                "impact": impact,
                "fix_suggestion": fix_suggestion,
            }

        ordered_findings = sorted(
            deduped_findings.values(),
            key=lambda item: (
                SEVERITY_RANK[item["severity"]],
                item["file"],
                item["location"],
                item["id"],
            ),
        )
        if len(ordered_findings) > max_findings_per_angle:
            for overflow in ordered_findings[max_findings_per_angle:]:
                pre_dropped.append(
                    {
                        "source_angle": overflow["angle"],
                        "summary": f"Truncated beyond max_findings_per_angle: {overflow['title'] or overflow['file']}",
                        "reason": "out_of_scope",
                    }
                )
            ordered_findings = ordered_findings[:max_findings_per_angle]

        normalized_findings_count += len(ordered_findings)
        if ordered_findings:
            status = "findings"
        elif status_raw in ALLOWED_REPORT_STATUSES:
            status = "pass" if status_raw == "findings" else status_raw
        else:
            status = "pass"

        normalized_reports.append(
            {
                "angle": angle,
                "status": status,
                "summary": summary,
                "findings": ordered_findings,
                "checked_targets": checked_targets,
                "unverified_gaps": unverified_gaps,
            }
        )

    return normalized_reports, pre_dropped, raw_findings_count, normalized_findings_count


def _reconcile_verdict(
    raw_items: Any,
    raw_dropped: Any,
    block_on_p1: bool,
    max_verdict_items: int,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, str]], Dict[str, int], str]:
    dropped: List[Dict[str, str]] = []
    for entry in _as_list(raw_dropped):
        norm = _normalize_dropped_item(entry)
        if norm is not None:
            dropped.append(norm)

    merged_by_key: Dict[Tuple[str, str, str, str], Dict[str, Any]] = {}
    used_ids = set()

    for idx, raw in enumerate(_as_list(raw_items)):
        if not isinstance(raw, dict):
            dropped.append(
                {
                    "source_angle": "unknown",
                    "summary": f"Malformed non-dict verdict item at index {idx}",
                    "reason": "unverified_speculation",
                }
            )
            continue
        severity, _ = _normalize_severity(raw.get("severity"))

        title = _coerce_text(raw.get("title")).strip()[:MAX_SHORT_TEXT_CHARS]
        file_path = _normalize_file_path(raw.get("file"))
        location = _coerce_text(raw.get("location")).strip()[:MAX_SHORT_TEXT_CHARS]
        repro_path = _coerce_text(raw.get("repro_path")).strip()[:MAX_FINDING_TEXT_CHARS]
        evidence = _coerce_text(raw.get("evidence")).strip()[:MAX_FINDING_TEXT_CHARS]
        impact = _coerce_text(raw.get("impact")).strip()[:MAX_FINDING_TEXT_CHARS]
        fix_suggestion = _coerce_text(raw.get("fix_suggestion")).strip()[:MAX_FINDING_TEXT_CHARS]
        source_angles = [
            a.lower()
            for a in _normalize_str_list(raw.get("source_angles"))
            if a.lower() in ANGLE_IDS
        ]
        source_angles = _normalize_str_list(source_angles)
        if not source_angles:
            single_angle = _coerce_text(raw.get("angle")).strip().lower()
            if single_angle in ANGLE_IDS:
                source_angles = [single_angle]
        merged_from_ids = _normalize_str_list(raw.get("merged_from_ids"))
        item_id = _coerce_text(raw.get("id")).strip()[:MAX_SHORT_TEXT_CHARS]

        if not repro_path:
            dropped.append(
                {
                    "source_angle": source_angles[0] if source_angles else "unknown",
                    "summary": f"{title or file_path} (missing reproduction path)".strip(),
                    "reason": "missing_repro_path",
                }
            )
            continue

        dedupe_key = _dedupe_key(file_path, location, title, repro_path)
        if dedupe_key in merged_by_key:
            existing = merged_by_key[dedupe_key]
            if SEVERITY_RANK[severity] < SEVERITY_RANK[existing["severity"]]:
                existing["severity"] = severity
            existing["source_angles"] = _normalize_str_list(
                list(existing["source_angles"]) + source_angles
            )
            extra_ids = merged_from_ids + ([item_id] if item_id else [])
            existing["merged_from_ids"] = _normalize_str_list(
                list(existing["merged_from_ids"]) + extra_ids
            )
            for field_name, val in (
                ("evidence", evidence),
                ("impact", impact),
                ("fix_suggestion", fix_suggestion),
            ):
                if not existing[field_name] and val:
                    existing[field_name] = val
            dropped.append(
                {
                    "source_angle": source_angles[0] if source_angles else "unknown",
                    "summary": f"Duplicate merged into {existing['id']}: {title}",
                    "reason": "duplicate",
                }
            )
            continue

        if not item_id or item_id in used_ids:
            seq = len(used_ids) + 1
            while f"GATE-{seq:03d}" in used_ids:
                seq += 1
            item_id = f"GATE-{seq:03d}"
        used_ids.add(item_id)

        merged_by_key[dedupe_key] = {
            "id": item_id,
            "severity": severity,
            "source_angles": source_angles,
            "merged_from_ids": merged_from_ids,
            "title": title,
            "file": file_path,
            "location": location,
            "repro_path": repro_path,
            "evidence": evidence,
            "impact": impact,
            "fix_suggestion": fix_suggestion,
        }

    ordered = sorted(
        merged_by_key.values(),
        key=lambda item: (
            SEVERITY_RANK[item["severity"]],
            item["file"],
            item["location"],
            item["id"],
        ),
    )
    if len(ordered) > max_verdict_items:
        for overflow in ordered[max_verdict_items:]:
            dropped.append(
                {
                    "source_angle": overflow["source_angles"][0] if overflow["source_angles"] else "unknown",
                    "summary": f"Truncated beyond max_verdict_items: {overflow['title']}",
                    "reason": "out_of_scope",
                }
            )
        ordered = ordered[:max_verdict_items]

    counts = {
        "P0": sum(1 for item in ordered if item["severity"] == "P0"),
        "P1": sum(1 for item in ordered if item["severity"] == "P1"),
        "P2": sum(1 for item in ordered if item["severity"] == "P2"),
        "total": len(ordered),
        "dropped": len(dropped),
    }

    if counts["P0"] > 0 or (block_on_p1 and counts["P1"] > 0):
        gate = "BLOCK"
    elif counts["P1"] > 0 or counts["P2"] > 0:
        gate = "WARN"
    else:
        gate = "PASS"

    return ordered, dropped, counts, gate


def _render_markdown_table(verdict_table: Sequence[Dict[str, Any]]) -> str:
    if not verdict_table:
        return "No reproducible P0/P1/P2 findings."
    lines = [
        "| ID | Severity | Angles | Location | Title | Repro Path | Fix |",
        "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
    ]
    for item in verdict_table:
        angles = ", ".join(item.get("source_angles") or [])
        loc = f"{item.get('file', '')}:{item.get('location', '')}".strip(":")
        lines.append(
            "| "
            + " | ".join(
                [
                    _escape_md_cell(item.get("id")),
                    _escape_md_cell(item.get("severity")),
                    _escape_md_cell(angles),
                    _escape_md_cell(loc),
                    _escape_md_cell(item.get("title")),
                    _escape_md_cell(item.get("repro_path")),
                    _escape_md_cell(item.get("fix_suggestion")),
                ]
            )
            + " |"
        )
    return "\n".join(lines)


async def run_workflow_main(primitives: Dict[str, Any], wf_args: Dict[str, Any]) -> Dict[str, Any]:
    """Execute the five-angle orthogonal PR delivery gate workflow."""
    prim = _validate_primitives(primitives)
    wf_agent = prim["agent"]
    wf_parallel = prim["parallel"]
    wf_pipeline = prim["pipeline"]
    wf_phase = prim["phase"]
    wf_log = prim["log"]
    wf_trajectory = prim["trajectory"]

    opts = wf_args if isinstance(wf_args, dict) else {}
    worktree = _coerce_text(opts.get("worktree")).strip()
    raw_diff_input = opts.get("diff_summary")
    if raw_diff_input is None or (isinstance(raw_diff_input, str) and not raw_diff_input.strip()):
        raw_diff_input = opts.get("pr_context")
    raw_diff_summary = _coerce_text(raw_diff_input).strip()
    if not worktree and not raw_diff_summary:
        raise ValueError("Provide Args['worktree'] or Args['diff_summary'] (or active workspace).")

    base_ref = _coerce_text(opts.get("base_ref") or "origin/main").strip() or "origin/main"
    execution_mode = _coerce_text(opts.get("execution_mode") or "parallel").strip().lower()
    if execution_mode not in ALLOWED_EXECUTION_MODES:
        raise ValueError(
            f"Invalid execution_mode '{execution_mode}'; expected one of: {', '.join(ALLOWED_EXECUTION_MODES)}"
        )

    reviewer_model = _validate_model(opts.get("reviewer_model"), "flash", "reviewer_model")
    editor_model = _validate_model(opts.get("editor_model"), "inherit", "editor_model")
    reviewer_type = _coerce_text(opts.get("reviewer_type_name") or "research").strip() or "research"
    editor_type = _coerce_text(opts.get("editor_type_name") or "research").strip() or "research"
    block_on_p1 = _coerce_bool(opts.get("block_on_p1"), True)
    allow_dirty = _coerce_bool(opts.get("allow_dirty"), True)
    collect_git = _coerce_bool(opts.get("collect_git_context"), bool(worktree))
    include_trajectory = _coerce_bool(opts.get("include_trajectory"), True)
    trajectory_last = _clamp_int(opts.get("trajectory_last"), 15, 1, 100)
    max_findings_per_angle = _clamp_int(opts.get("max_findings_per_angle"), 10, 1, 30)
    max_verdict_items = _clamp_int(opts.get("max_verdict_items"), 25, 1, 100)
    max_diff_chars = _clamp_int(opts.get("max_diff_chars"), DEFAULT_MAX_DIFF_CHARS, 200, 100000)
    max_editor_payload_chars = _clamp_int(
        opts.get("max_editor_payload_chars"),
        DEFAULT_MAX_EDITOR_PAYLOAD_CHARS,
        1000,
        200000,
    )
    diff_summary, diff_truncated = _truncate_text(raw_diff_summary, max_diff_chars, "diff_summary")

    wf_phase("Context Collection")
    if diff_truncated:
        wf_log(
            f"Truncated oversized diff_summary from {len(raw_diff_summary)} to {len(diff_summary)} "
            f"chars (max_diff_chars={max_diff_chars})."
        )
    if collect_git and worktree:
        git_context = _collect_git_context(worktree, base_ref)
    else:
        git_context = {
            "available": False,
            "toplevel": worktree.replace("\\", "/") if worktree else "",
            "head_sha": "",
            "dirty_at_review": False,
            "dirty_files": [],
            "changed_files": [],
            "diff_stat": "",
            "error": None,
        }

    scope_text = (
        f"worktree `{git_context['toplevel']}` at HEAD `{git_context['head_sha']}`"
        if git_context.get("available") and git_context.get("head_sha")
        else (f"worktree `{worktree}`" if worktree else "provided diff summary only")
    )

    if git_context.get("dirty_at_review") and not allow_dirty:
        wf_phase("Dirty Worktree Blocked")
        dirty_files = list(git_context.get("dirty_files") or [])
        wf_log(f"Blocked PR gate on dirty worktree: {len(dirty_files)} dirty path(s).")
        return {
            "schema_version": SCHEMA_VERSION,
            "gate": "DIRTY_WORKTREE",
            "passed": False,
            "worktree": git_context.get("toplevel") or worktree,
            "base_ref": base_ref,
            "head_sha": git_context.get("head_sha") or "",
            "dirty_at_review": True,
            "dirty_files": dirty_files,
            "execution_mode": execution_mode,
            "block_on_p1": block_on_p1,
            "review_angles": list(ANGLE_IDS),
            "reviewer_reports": [],
            "verdict_table": [],
            "markdown_table": "Blocked: worktree has uncommitted changes.",
            "dropped": [],
            "counts": {
                "P0": 0,
                "P1": 0,
                "P2": 0,
                "total": 0,
                "raw_findings": 0,
                "dropped": 0,
            },
            "editor_summary": "Skipped review because allow_dirty=False and worktree is dirty.",
            "editor_conversation_id": None,
            "fast_path": False,
            "diff_truncated": diff_truncated,
            "trajectory_errors": [],
            "cleared_trajectory_steps": [],
            "git_context": {
                "available": git_context["available"],
                "changed_files": git_context["changed_files"],
                "diff_stat": git_context["diff_stat"],
                "error": git_context["error"],
            },
        }

    trajectory_errors: List[Dict[str, Any]] = []
    cleared_steps: List[Any] = []
    if include_trajectory:
        steps = await wf_trajectory(tools=["run_command"], last=trajectory_last)
        trajectory_errors, cleared_steps = _extract_trajectory_errors(steps)
        if cleared_steps:
            wf_log(f"Skipped {len(cleared_steps)} cleared trajectory step(s).")

    wf_log(
        f"Scope={scope_text} | base={base_ref} | mode={execution_mode} "
        f"| reviewer_model={reviewer_model} | editor_model={editor_model}"
    )

    wf_phase("Phase 1: Five-Angle Specialist Review")

    def _spawn_reviewer(angle: Dict[str, str]) -> Any:
        prompt = _build_reviewer_prompt(
            angle=angle,
            scope_text=scope_text,
            git_context=git_context,
            base_ref=base_ref,
            diff_summary=diff_summary,
            trajectory_errors=trajectory_errors,
            max_findings=max_findings_per_angle,
            max_diff_chars=max_diff_chars,
        )
        return wf_agent(
            prompt,
            schema=REVIEWER_REPORT_SCHEMA,
            role=f"review-{angle['id']}",
            type_name=reviewer_type,
            workspace="inherit",
            model=reviewer_model,
        )

    runner = wf_parallel if execution_mode == "parallel" else wf_pipeline
    raw_reviewer_reports = await runner(list(REVIEW_ANGLES), _spawn_reviewer)
    reviewer_reports, pre_dropped, raw_findings_count, normalized_findings_count = (
        _normalize_reviewer_reports(raw_reviewer_reports, max_findings_per_angle)
    )
    for report in reviewer_reports:
        wf_log(
            f"- {report['angle']}: status={report['status']}, "
            f"findings={len(report['findings'])}"
        )

    editor_conversation_id: Optional[str] = None
    fast_path = False

    if normalized_findings_count == 0:
        fast_path = True
        wf_phase("Phase 2: Fast-Path PASS (0 Findings)")
        dropped = []
        seen_pre = set()
        for entry in pre_dropped:
            norm = _normalize_dropped_item(entry)
            if norm is not None:
                dkey = (norm["source_angle"], norm["summary"], norm["reason"])
                if dkey not in seen_pre:
                    seen_pre.add(dkey)
                    dropped.append(norm)
        verdict_table: List[Dict[str, Any]] = []
        counts = {
            "P0": 0,
            "P1": 0,
            "P2": 0,
            "total": 0,
            "raw_findings": raw_findings_count,
            "dropped": len(dropped),
        }
        gate = "PASS"
        markdown_table = _render_markdown_table(verdict_table)
        if dropped:
            executive_summary = (
                f"Fast-path PASS: {len(reviewer_reports)} angle report(s) yielded zero valid findings "
                f"({len(dropped)} malformed/dropped entry noted); skipped Chief Editor."
            )
        else:
            executive_summary = (
                f"Fast-path PASS: all {len(reviewer_reports)} angle report(s) completed with zero findings; "
                "skipped Chief Editor."
            )
        wf_log(f"Gate=PASS (fast_path=True) | P0=0 P1=0 P2=0 | raw={raw_findings_count} dropped={len(dropped)}")
    else:
        wf_phase("Phase 2: Chief Editor Adjudication")
        chief_editor = wf_agent(
            _build_editor_system_prompt(block_on_p1=block_on_p1),
            role="chief_editor",
            type_name=editor_type,
            workspace="inherit",
            model=editor_model,
        )
        editor_state: Dict[str, Any] = {
            "dedupe": None,
            "final": None,
        }
        _run_editor_stage: Optional[Callable[[str], Any]] = None

        try:
            async def _stage_runner(stage: str) -> Dict[str, Any]:
                if stage == "dedupe_and_filter":
                    reports_json, reports_truncated = _bounded_json(
                        reviewer_reports,
                        max_editor_payload_chars,
                        "reviewer_reports",
                    )
                    if reports_truncated:
                        wf_log(
                            f"Truncated reviewer_reports payload for Chief Editor to "
                            f"{len(reports_json)} chars."
                        )
                    dedupe_prompt = (
                        "Stage 1 (Deduplicate & Filter Noise):\n"
                        "Review all five specialist reports below.\n"
                        "- Merge overlapping defects across angles (populate `source_angles` and `merged_from_ids`).\n"
                        "- Drop subjective style preferences, speculation, or items lacking a concrete `repro_path`.\n"
                        "- Emit strictly structured candidate findings (P0/P1/P2) and `dropped` entries.\n\n"
                        + reports_json
                    )
                    result = await chief_editor(dedupe_prompt, schema=EDITOR_DEDUPE_SCHEMA)
                    safe_result = result if isinstance(result, dict) else {}
                    editor_state["dedupe"] = safe_result
                    return safe_result

                dedupe_result = editor_state["dedupe"] if isinstance(editor_state["dedupe"], dict) else {}
                candidates = _as_list(dedupe_result.get("candidates"))
                prior_dropped = _as_list(dedupe_result.get("dropped"))
                if not candidates:
                    final_fast = {
                        "verdict_table": [],
                        "dropped": list(prior_dropped),
                        "gate_decision": "PASS",
                        "executive_summary": (
                            "All five angles completed with zero reproducible P0/P1/P2 defects."
                        ),
                    }
                    editor_state["final"] = final_fast
                    return final_fast

                finalize_json, _ = _bounded_json(
                    {"candidates": candidates, "prior_dropped": prior_dropped},
                    max_editor_payload_chars,
                    "editor_candidates",
                )
                finalize_prompt = (
                    "Stage 2 (Final Adjudication & Repro Verification):\n"
                    "Cross-check every candidate from Stage 1 against the gate policy:\n"
                    "- Remove any remaining duplicate or any item whose `repro_path` is vague or non-actionable.\n"
                    "- Verify severity strictly reflects real user/data/production impact (P0/P1/P2).\n"
                    "- Preserve all dropped records from Stage 1 and append any newly dropped items.\n"
                    "- Return the final `verdict_table`, `dropped`, `gate_decision`, and concise `executive_summary`.\n\n"
                    + finalize_json
                )
                result = await chief_editor(finalize_prompt, schema=FINAL_VERDICT_SCHEMA)
                safe_result = result if isinstance(result, dict) else {}
                editor_state["final"] = safe_result
                return safe_result

            _run_editor_stage = _stage_runner
            await wf_pipeline(["dedupe_and_filter", "finalize_verdict"], _run_editor_stage)
            editor_conversation_id = getattr(chief_editor, "conversation_id", None)
        finally:
            _run_editor_stage = None
            del _run_editor_stage
            if "_stage_runner" in locals():
                del _stage_runner
            del chief_editor

        final_raw = editor_state["final"] if isinstance(editor_state["final"], dict) else {}
        dedupe_raw = editor_state["dedupe"] if isinstance(editor_state["dedupe"], dict) else {}
        dedupe_dropped = _as_list(dedupe_raw.get("dropped"))
        final_dropped = _as_list(final_raw.get("dropped"))
        combined_dropped_input: List[Dict[str, str]] = []
        seen_dropped = set()
        for entry in list(pre_dropped) + dedupe_dropped + final_dropped:
            norm = _normalize_dropped_item(entry)
            if norm is None:
                continue
            key = (norm["source_angle"], norm["summary"], norm["reason"])
            if key not in seen_dropped:
                seen_dropped.add(key)
                combined_dropped_input.append(norm)

        verdict_table, dropped, counts, gate = _reconcile_verdict(
            raw_items=final_raw.get("verdict_table"),
            raw_dropped=combined_dropped_input,
            block_on_p1=block_on_p1,
            max_verdict_items=max_verdict_items,
        )
        counts["raw_findings"] = raw_findings_count
        markdown_table = _render_markdown_table(verdict_table)
        executive_summary = _coerce_text(final_raw.get("executive_summary")).strip()[:MAX_FINDING_TEXT_CHARS]

        wf_log(
            f"Gate={gate} | P0={counts['P0']} P1={counts['P1']} P2={counts['P2']} "
            f"| raw={raw_findings_count} dropped={counts['dropped']}"
        )

    return {
        "schema_version": SCHEMA_VERSION,
        "gate": gate,
        "passed": gate != "BLOCK",
        "worktree": git_context.get("toplevel") or worktree,
        "base_ref": base_ref,
        "head_sha": git_context.get("head_sha") or "",
        "dirty_at_review": bool(git_context.get("dirty_at_review")),
        "dirty_files": [],
        "execution_mode": execution_mode,
        "block_on_p1": block_on_p1,
        "review_angles": list(ANGLE_IDS),
        "reviewer_reports": reviewer_reports,
        "verdict_table": verdict_table,
        "markdown_table": markdown_table,
        "dropped": dropped,
        "counts": counts,
        "editor_summary": executive_summary,
        "editor_conversation_id": editor_conversation_id,
        "fast_path": fast_path,
        "diff_truncated": diff_truncated,
        "trajectory_errors": trajectory_errors,
        "cleared_trajectory_steps": cleared_steps,
        "git_context": {
            "available": git_context["available"],
            "changed_files": git_context["changed_files"],
            "diff_stat": git_context["diff_stat"],
            "error": git_context["error"],
        },
    }


if "agent" in globals():
    _runtime_primitives = {
        "agent": globals()["agent"],
        "parallel": globals()["parallel"],
        "pipeline": globals()["pipeline"],
        "phase": globals()["phase"],
        "log": globals()["log"],
        "trajectory": globals()["trajectory"],
    }
    _runtime_args = dict(globals().get("args") or {})
    _runtime_workspaces = tuple(globals().get("WORKSPACES") or ())
    if not _runtime_args.get("worktree") and _runtime_workspaces:
        _runtime_args["worktree"] = _runtime_workspaces[0]
    _workflow_result = await run_workflow_main(_runtime_primitives, _runtime_args)
    print(json.dumps(_workflow_result, ensure_ascii=False, indent=2))
