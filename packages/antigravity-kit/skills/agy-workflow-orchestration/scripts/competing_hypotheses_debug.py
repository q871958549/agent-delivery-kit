"""Dynamic workflow: Competing-Hypotheses Falsification Debugger.

Three-phase self-contained ``run_workflow`` blueprint:
1. Phase 1 mines recent failed ``run_command`` steps via ``trajectory()`` and
   asks a persistent ``lead_judge`` handle to propose 3-4 mutually exclusive,
   falsifiable root-cause hypotheses.
2. Phase 2 fans out independent read-only ``flash`` investigators via
   ``parallel()`` (or optional ``pipeline()``) to collect confirming and
   falsifying ``file:line`` evidence for each hypothesis.
3. Phase 3 returns to the same ``lead_judge`` handle to cross-examine the
   evidence chain and adjudicate the single highest-confidence root cause and
   minimal fix plan.

Usage via Antigravity ``run_workflow`` tool:
    run_workflow(
        ScriptPath="packages/antigravity-kit/skills/agy-workflow-orchestration/scripts/competing_hypotheses_debug.py",
        Description="Competing-hypotheses root-cause debugging",
        Args={"problem_summary": "Unit tests fail after refactor"},
    )
"""

import json
import math
import re
from typing import Any, Dict, List, Optional, Sequence, Tuple

NON_ZERO_EXIT_RE = re.compile(r"Command exited with code\s+(?!0+\b)-?\d+")
BACKTICK_RUN_RE = re.compile(r"`+")
TRACEBACK_MARKERS = (
    "Traceback (most recent call last):",
    "AssertionError:",
    "SyntaxError:",
    "TypeError:",
    "FAIL ",
)

REQUIRED_PRIMITIVES = ("agent", "parallel", "pipeline", "phase", "log", "trajectory")
VALID_VERDICTS = ("confirmed", "falsified", "inconclusive")
VALID_ADJUDICATION_STATUSES = ("resolved", "inconclusive")

HYPOTHESIS_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "id": {"type": "string"},
        "title": {"type": "string"},
        "claim": {"type": "string"},
        "falsification_test": {"type": "string"},
        "confirmation_test": {"type": "string"},
        "target_paths": {"type": "array", "items": {"type": "string"}},
    },
    "required": [
        "id",
        "title",
        "claim",
        "falsification_test",
        "confirmation_test",
        "target_paths",
    ],
    "additionalProperties": False,
}

HYPOTHESIS_SET_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "failure_summary": {"type": "string"},
        "error_signatures": {"type": "array", "items": {"type": "string"}},
        "hypotheses": {
            "type": "array",
            "items": HYPOTHESIS_SCHEMA,
            "minItems": 3,
            "maxItems": 4,
        },
    },
    "required": ["failure_summary", "error_signatures", "hypotheses"],
    "additionalProperties": False,
}

EVIDENCE_ITEM_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "location": {"type": "string"},
        "observation": {"type": "string"},
        "relevance": {"type": "string"},
    },
    "required": ["location", "observation", "relevance"],
    "additionalProperties": False,
}

INVESTIGATION_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "hypothesis_id": {"type": "string"},
        "verdict": {
            "type": "string",
            "enum": ["confirmed", "falsified", "inconclusive"],
        },
        "confidence": {"type": "number", "minimum": 0.0, "maximum": 1.0},
        "confirming_evidence": {"type": "array", "items": EVIDENCE_ITEM_SCHEMA},
        "falsifying_evidence": {"type": "array", "items": EVIDENCE_ITEM_SCHEMA},
        "summary": {"type": "string"},
    },
    "required": [
        "hypothesis_id",
        "verdict",
        "confidence",
        "confirming_evidence",
        "falsifying_evidence",
        "summary",
    ],
    "additionalProperties": False,
}

DISCARDED_HYPOTHESIS_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "hypothesis_id": {"type": "string"},
        "reason": {"type": "string"},
        "key_location": {"type": "string"},
    },
    "required": ["hypothesis_id", "reason", "key_location"],
    "additionalProperties": False,
}

ADJUDICATION_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "status": {"type": "string", "enum": ["resolved", "inconclusive"]},
        "winning_hypothesis_id": {"type": "string"},
        "confidence": {"type": "number", "minimum": 0.0, "maximum": 1.0},
        "root_cause": {"type": "string"},
        "evidence_chain": {"type": "array", "items": {"type": "string"}},
        "falsified_hypotheses": {
            "type": "array",
            "items": DISCARDED_HYPOTHESIS_SCHEMA,
        },
        "minimal_fix_plan": {"type": "array", "items": {"type": "string"}},
        "verification_command": {"type": "string"},
    },
    "required": [
        "status",
        "winning_hypothesis_id",
        "confidence",
        "root_cause",
        "evidence_chain",
        "falsified_hypotheses",
        "minimal_fix_plan",
        "verification_command",
    ],
    "additionalProperties": False,
}

LEAD_SYSTEM_PROMPT = (
    "You are a disciplined, read-only debugging Lead Judge running a "
    "competing-hypotheses falsification investigation. Never edit files or "
    "modify git state. Keep hypotheses mutually exclusive, falsifiable, and "
    "grounded in concrete `file:line` evidence across turns."
)


def _safe_text(value: Any) -> str:
    """Convert any value to UTF-8-safe text without null bytes or lone surrogates."""
    if value is None:
        return ""
    if isinstance(value, (bytes, bytearray)):
        text = bytes(value).decode("utf-8", errors="replace")
    elif isinstance(value, str):
        text = value
    else:
        try:
            text = str(value)
        except Exception:
            return ""
    if "\x00" in text:
        text = text.replace("\x00", "")
    try:
        text.encode("utf-8", errors="strict")
    except UnicodeEncodeError:
        text = text.encode("utf-8", errors="replace").decode("utf-8", errors="replace")
    return text


def _clean_str(value: Any, allow_int: bool = False) -> str:
    """Accept string/bytes (and optionally non-bool int) and reject container garbage."""
    if isinstance(value, (str, bytes, bytearray)):
        return _safe_text(value).strip()
    if allow_int and isinstance(value, int) and not isinstance(value, bool):
        return str(value)
    return ""


def _sanitize_single_line(value: Any) -> str:
    """Collapse CR/LF into spaces while preserving CJK, spaces, and quotes."""
    text = _safe_text(value).replace("\r", " ").replace("\n", " ")
    return text.strip()


def _safe_inline_code(value: Any) -> str:
    """Wrap arbitrary paths in a collision-free markdown inline-code span."""
    text = _sanitize_single_line(value)
    if not text:
        return "``"
    runs = [len(m.group(0)) for m in BACKTICK_RUN_RE.finditer(text)]
    fence = "`" * (max(runs) + 1 if runs else 1)
    if text.startswith("`") or text.endswith("`"):
        return f"{fence} {text} {fence}"
    return f"{fence}{text}{fence}"


def _safe_int(
    value: Any,
    default: int,
    minimum: Optional[int] = None,
    maximum: Optional[int] = None,
) -> int:
    """Parse an integer safely, rejecting bool, NaN, Inf, and unparseable values."""
    if value is None or isinstance(value, bool):
        parsed = default
    elif isinstance(value, int):
        parsed = value
    elif isinstance(value, float):
        parsed = int(value) if math.isfinite(value) else default
    else:
        try:
            text = _safe_text(value).strip()
            parsed = int(text) if text else default
        except (TypeError, ValueError, OverflowError):
            parsed = default
    if minimum is not None:
        parsed = max(minimum, parsed)
    if maximum is not None:
        parsed = min(maximum, parsed)
    return parsed


def _safe_float(
    value: Any,
    default: float = 0.0,
    minimum: float = 0.0,
    maximum: float = 1.0,
) -> float:
    """Parse a finite float safely and clamp it to [minimum, maximum]."""
    if value is None or isinstance(value, bool):
        parsed = default
    elif isinstance(value, (int, float)):
        parsed = float(value)
    else:
        try:
            text = _safe_text(value).strip()
            parsed = float(text) if text else default
        except (TypeError, ValueError, OverflowError):
            parsed = default
    if not math.isfinite(parsed):
        parsed = default
    return min(maximum, max(minimum, parsed))


def _coerce_sequence(value: Any) -> Tuple[List[Any], bool]:
    """Coerce an iterable into a list while rejecting bare strings, bytes, and dicts."""
    if value is None:
        return [], False
    if isinstance(value, (str, bytes, bytearray, dict)):
        return [], True
    if isinstance(value, (list, tuple)):
        return list(value), False
    try:
        return list(value), False
    except TypeError:
        return [], True


def _normalize_str_list(value: Any, default: Sequence[str] = ()) -> List[str]:
    """Normalize a string or sequence of strings, preserving CJK, spaces, and quotes."""
    if value is None:
        return list(default)
    if isinstance(value, (str, bytes, bytearray)):
        single = _safe_text(value).strip()
        return [single] if single else list(default)
    items, malformed = _coerce_sequence(value)
    if malformed:
        return list(default)
    out: List[str] = []
    for item in items:
        cleaned = _clean_str(item)
        if cleaned:
            out.append(cleaned)
    return out


def _format_exception(exc: BaseException) -> Dict[str, Any]:
    """Format ToolError-like and standard exceptions into a JSON-safe dict."""
    raw_message = getattr(exc, "message", None)
    message = _safe_text(raw_message if raw_message is not None else exc).strip()
    info: Dict[str, Any] = {
        "type": type(exc).__name__,
        "message": message or type(exc).__name__,
    }
    tool = getattr(exc, "tool", None)
    if tool is not None:
        tool_text = _safe_text(tool).strip()
        if tool_text:
            info["tool"] = tool_text
    denied = getattr(exc, "denied", None)
    if isinstance(denied, bool):
        info["denied"] = denied
    return info


def _build_hypothesis_set_schema(max_hypotheses: int) -> Dict[str, Any]:
    """Build a hypothesis proposal schema whose bounds never contradict each other."""
    clamped_max = min(4, max(1, max_hypotheses))
    clamped_min = min(3, clamped_max)
    if clamped_min == 3 and clamped_max == 4:
        return HYPOTHESIS_SET_SCHEMA
    return {
        **HYPOTHESIS_SET_SCHEMA,
        "properties": {
            **HYPOTHESIS_SET_SCHEMA["properties"],
            "hypotheses": {
                **HYPOTHESIS_SET_SCHEMA["properties"]["hypotheses"],
                "minItems": clamped_min,
                "maxItems": clamped_max,
            },
        },
    }


def _step_get(step: Any, key: str, default: Any = None) -> Any:
    """Read a field from either a dict-like Step or an attribute-based Step."""
    if step is None:
        return default
    if isinstance(step, dict):
        return step.get(key, default)
    return getattr(step, key, default)


def _looks_like_failure(status: str, output: str) -> bool:
    """Return True when a command step represents a failure worth mining."""
    norm_status = _safe_text(status).strip().upper()
    norm_output = _safe_text(output)
    if norm_status == "ERROR":
        return True
    if norm_status == "DONE" and norm_output:
        if NON_ZERO_EXIT_RE.search(norm_output):
            return True
        return any(marker in norm_output for marker in TRACEBACK_MARKERS)
    return False


def _extract_failures(
    steps: Any,
    max_log_chars: int = 1600,
    max_failures: int = 6,
) -> Tuple[List[Dict[str, Any]], List[int]]:
    """Extract compact failure slices and evicted step indices from trajectory."""
    safe_steps, _ = _coerce_sequence(steps)
    failures: List[Dict[str, Any]] = []
    cleared_steps: List[int] = []
    limit_chars = _safe_int(max_log_chars, default=1600, minimum=0)
    limit_failures = _safe_int(max_failures, default=6, minimum=0)

    for step in safe_steps:
        if step is None or isinstance(step, (str, bytes, bytearray, int, float, bool)):
            continue
        index = _safe_int(_step_get(step, "index", -1), default=-1)
        status = _safe_text(_step_get(step, "status")).strip().upper()
        output = _safe_text(_step_get(step, "output"))
        step_args = _step_get(step, "args")
        cmd = ""
        if isinstance(step_args, dict):
            cmd = _safe_text(step_args.get("CommandLine"))

        if status == "CLEARED":
            cleared_steps.append(index)
            continue

        if _looks_like_failure(status, output):
            if output and limit_chars > 0:
                tail = output[-limit_chars:]
            else:
                tail = "(no output captured)"
            failures.append(
                {
                    "step": index,
                    "status": status,
                    "command": cmd[:200],
                    "output_tail": tail,
                }
            )

    if limit_failures <= 0:
        return [], cleared_steps
    return failures[-limit_failures:], cleared_steps


def _normalize_hypotheses(
    raw_hypotheses: Any,
    max_count: int = 4,
) -> List[Dict[str, Any]]:
    """Deduplicate hypotheses defensively and clamp fan-out count."""
    limit = _safe_int(max_count, default=4, minimum=0)
    if limit <= 0:
        return []
    if isinstance(raw_hypotheses, dict):
        items: List[Any] = [raw_hypotheses]
    else:
        items, _ = _coerce_sequence(raw_hypotheses)

    seen_ids = set()
    seen_claims = set()
    normalized: List[Dict[str, Any]] = []

    for idx, item in enumerate(items, start=1):
        if not isinstance(item, dict):
            continue
        title = _clean_str(item.get("title"))
        claim = _clean_str(item.get("claim"))
        if not title or not claim:
            continue

        claim_key = (
            " ".join(title.lower().split()),
            " ".join(claim.lower().split()),
        )
        if claim_key in seen_claims:
            continue

        raw_id = _sanitize_single_line(_clean_str(item.get("id"), allow_int=True))
        h_id = raw_id or f"H{idx}"
        if h_id.lower() in seen_ids:
            seq = len(normalized) + 1
            while f"h{seq}" in seen_ids:
                seq += 1
            h_id = f"H{seq}"

        seen_ids.add(h_id.lower())
        seen_claims.add(claim_key)
        normalized.append(
            {
                "id": h_id,
                "title": title,
                "claim": claim,
                "falsification_test": _clean_str(item.get("falsification_test")),
                "confirmation_test": _clean_str(item.get("confirmation_test")),
                "target_paths": _normalize_str_list(item.get("target_paths")),
            }
        )
        if len(normalized) >= limit:
            break

    return normalized


def _normalize_evidence_list(raw_evidence: Any) -> List[Dict[str, str]]:
    """Normalize evidence arrays and drop entries lacking a concrete location."""
    if isinstance(raw_evidence, dict):
        items: List[Any] = [raw_evidence]
    else:
        items, _ = _coerce_sequence(raw_evidence)
    normalized: List[Dict[str, str]] = []
    for entry in items:
        if not isinstance(entry, dict):
            continue
        location = _clean_str(entry.get("location"))
        if not location:
            continue
        normalized.append(
            {
                "location": location,
                "observation": _clean_str(entry.get("observation")),
                "relevance": _clean_str(entry.get("relevance")),
            }
        )
    return normalized


def _make_failed_investigation(
    hypothesis_id: str,
    error: Dict[str, Any],
) -> Dict[str, Any]:
    """Build a structured inconclusive fallback report when an investigator fails."""
    detail = error.get("message") or error.get("type") or "unknown error"
    if error.get("denied"):
        reason = f"Investigator denied ({error['type']}): {detail}"
    else:
        reason = f"Investigator failed ({error['type']}): {detail}"
    return {
        "hypothesis_id": hypothesis_id,
        "verdict": "inconclusive",
        "confidence": 0.0,
        "confirming_evidence": [],
        "falsifying_evidence": [],
        "summary": reason,
        "error": error,
    }


def _normalize_investigation(
    raw_inv: Any,
    fallback_hypothesis_id: str,
    warnings: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Normalize one investigator result and guard against empty evidence arrays."""
    if isinstance(raw_inv, Exception):
        err = _format_exception(raw_inv)
        if warnings is not None:
            warnings.append(
                f"Hypothesis {fallback_hypothesis_id} investigator raised {err['type']}."
            )
        return _make_failed_investigation(fallback_hypothesis_id, err)

    if not isinstance(raw_inv, dict):
        err = {
            "type": "MalformedInvestigation",
            "message": f"Expected dict investigation payload, got {type(raw_inv).__name__}.",
        }
        if warnings is not None:
            warnings.append(
                f"Hypothesis {fallback_hypothesis_id} returned malformed investigation payload."
            )
        return _make_failed_investigation(fallback_hypothesis_id, err)

    h_id = (
        _sanitize_single_line(_clean_str(raw_inv.get("hypothesis_id"), allow_int=True))
        or fallback_hypothesis_id
    )
    raw_verdict = _clean_str(raw_inv.get("verdict")).lower()
    verdict = raw_verdict if raw_verdict in VALID_VERDICTS else "inconclusive"
    confidence = _safe_float(raw_inv.get("confidence"), default=0.0, minimum=0.0, maximum=1.0)
    confirming = _normalize_evidence_list(raw_inv.get("confirming_evidence"))
    falsifying = _normalize_evidence_list(raw_inv.get("falsifying_evidence"))
    summary = _clean_str(raw_inv.get("summary"))

    notes: List[str] = []
    if not confirming and not falsifying:
        if verdict != "inconclusive":
            notes.append(
                f"Downgraded verdict '{verdict}' to 'inconclusive' because no concrete evidence was returned."
            )
            verdict = "inconclusive"
            confidence = 0.0
            if warnings is not None:
                warnings.append(
                    f"Hypothesis {h_id} returned empty evidence arrays; downgraded to inconclusive."
                )
        elif not summary:
            summary = "No concrete confirming or falsifying evidence returned."
    elif verdict == "confirmed" and not confirming:
        notes.append(
            "Downgraded verdict 'confirmed' to 'inconclusive' because confirming_evidence is empty."
        )
        verdict = "inconclusive"
        confidence = 0.0
        if warnings is not None:
            warnings.append(
                f"Hypothesis {h_id} lacked confirming_evidence; downgraded to inconclusive."
            )
    elif verdict == "falsified" and not falsifying:
        notes.append(
            "Downgraded verdict 'falsified' to 'inconclusive' because falsifying_evidence is empty."
        )
        verdict = "inconclusive"
        confidence = 0.0
        if warnings is not None:
            warnings.append(
                f"Hypothesis {h_id} lacked falsifying_evidence; downgraded to inconclusive."
            )

    if notes:
        joined = " ".join(notes)
        summary = f"{summary} ({joined})" if summary else joined

    normalized: Dict[str, Any] = {
        "hypothesis_id": h_id,
        "verdict": verdict,
        "confidence": confidence,
        "confirming_evidence": confirming,
        "falsifying_evidence": falsifying,
        "summary": summary,
    }
    raw_error = raw_inv.get("error")
    if isinstance(raw_error, dict):
        normalized["error"] = raw_error
    return normalized


def _align_investigations(
    raw_investigations: Any,
    hypotheses: Sequence[Dict[str, Any]],
    warnings: List[str],
) -> List[Dict[str, Any]]:
    """Align raw investigator outputs to hypotheses and fill missing entries safely."""
    raw_items, malformed = _coerce_sequence(raw_investigations)
    if malformed:
        warnings.append("Investigator dispatch returned a non-sequence result; synthesizing inconclusive entries.")
        raw_items = []

    exact_map: Dict[str, Tuple[int, Any]] = {}
    lower_map: Dict[str, Tuple[int, Any]] = {}
    for idx, item in enumerate(raw_items):
        if isinstance(item, dict):
            item_id = _sanitize_single_line(_clean_str(item.get("hypothesis_id"), allow_int=True))
            if item_id:
                exact_map.setdefault(item_id, (idx, item))
                lower_map.setdefault(item_id.lower(), (idx, item))

    used_indices = set()
    aligned: List[Dict[str, Any]] = []
    for pos, hyp in enumerate(hypotheses):
        h_id = hyp["id"]
        matched: Any = None
        matched_idx: Optional[int] = None

        if h_id in exact_map and exact_map[h_id][0] not in used_indices:
            matched_idx, matched = exact_map[h_id]
        elif h_id.lower() in lower_map and lower_map[h_id.lower()][0] not in used_indices:
            matched_idx, matched = lower_map[h_id.lower()]
        elif pos < len(raw_items) and pos not in used_indices:
            matched_idx, matched = pos, raw_items[pos]

        if matched_idx is None:
            warnings.append(f"Missing investigator result for hypothesis {h_id}.")
            aligned.append(
                _make_failed_investigation(
                    h_id,
                    {"type": "MissingInvestigation", "message": "No investigator result returned."},
                )
            )
            continue

        used_indices.add(matched_idx)
        aligned.append(_normalize_investigation(matched, fallback_hypothesis_id=h_id, warnings=warnings))

    return aligned


def _make_inconclusive_adjudication(
    reason: str,
    next_step: str = "Inspect logs and collect concrete file:line evidence before retrying.",
) -> Dict[str, Any]:
    """Build a schema-valid inconclusive adjudication fallback."""
    return {
        "status": "inconclusive",
        "winning_hypothesis_id": "",
        "confidence": 0.0,
        "root_cause": reason,
        "evidence_chain": [],
        "falsified_hypotheses": [],
        "minimal_fix_plan": [next_step] if next_step else [],
        "verification_command": "",
    }


def _normalize_adjudication(
    raw_adj: Any,
    hypotheses: Sequence[Dict[str, Any]],
    investigations: Sequence[Dict[str, Any]],
    warnings: List[str],
) -> Dict[str, Any]:
    """Normalize Lead Judge adjudication and reject ungrounded resolved verdicts."""
    if not isinstance(raw_adj, dict):
        warnings.append("Lead Judge returned malformed adjudication payload; marking inconclusive.")
        return _make_inconclusive_adjudication(
            f"Malformed adjudication payload ({type(raw_adj).__name__})."
        )

    raw_status = _clean_str(raw_adj.get("status")).lower()
    status = raw_status if raw_status in VALID_ADJUDICATION_STATUSES else "inconclusive"
    winning_id = _sanitize_single_line(
        _clean_str(raw_adj.get("winning_hypothesis_id"), allow_int=True)
    )
    confidence = _safe_float(raw_adj.get("confidence"), default=0.0, minimum=0.0, maximum=1.0)
    root_cause = _clean_str(raw_adj.get("root_cause"))
    evidence_chain = _normalize_str_list(raw_adj.get("evidence_chain"))
    minimal_fix_plan = _normalize_str_list(raw_adj.get("minimal_fix_plan"))
    verification_command = _clean_str(raw_adj.get("verification_command"))

    falsified_raw, _ = _coerce_sequence(raw_adj.get("falsified_hypotheses"))
    falsified_hypotheses: List[Dict[str, str]] = []
    for entry in falsified_raw:
        if not isinstance(entry, dict):
            continue
        f_id = _sanitize_single_line(_clean_str(entry.get("hypothesis_id"), allow_int=True))
        f_reason = _clean_str(entry.get("reason"))
        f_loc = _clean_str(entry.get("key_location"))
        if f_id or f_reason or f_loc:
            falsified_hypotheses.append(
                {
                    "hypothesis_id": f_id,
                    "reason": f_reason,
                    "key_location": f_loc,
                }
            )

    if status == "resolved":
        inv_by_id = {inv["hypothesis_id"]: inv for inv in investigations}
        inv_by_lower = {inv["hypothesis_id"].lower(): inv for inv in investigations}
        valid_ids = {h["id"] for h in hypotheses}
        valid_lower = {h["id"].lower(): h["id"] for h in hypotheses}

        canonical_id = ""
        if winning_id in valid_ids:
            canonical_id = winning_id
        elif winning_id.lower() in valid_lower:
            canonical_id = valid_lower[winning_id.lower()]

        winning_inv = inv_by_id.get(canonical_id) or inv_by_lower.get(canonical_id.lower())
        downgrade_reason = ""
        if not winning_id or not canonical_id:
            downgrade_reason = "Resolved verdict lacked a valid winning_hypothesis_id."
        elif winning_inv is None or winning_inv.get("error"):
            downgrade_reason = (
                f"Winning hypothesis {canonical_id} did not complete investigation cleanly."
            )
        elif not winning_inv.get("confirming_evidence"):
            downgrade_reason = (
                f"Winning hypothesis {canonical_id} lacks concrete confirming_evidence."
            )

        if downgrade_reason:
            warnings.append(f"Downgraded adjudication to inconclusive: {downgrade_reason}")
            status = "inconclusive"
            winning_id = ""
            confidence = 0.0
            root_cause = f"{root_cause} ({downgrade_reason})" if root_cause else downgrade_reason
            if not minimal_fix_plan:
                minimal_fix_plan = [
                    "Collect concrete file:line confirming evidence for the leading hypothesis."
                ]
        else:
            winning_id = canonical_id
    else:
        winning_id = ""

    return {
        "status": status,
        "winning_hypothesis_id": winning_id,
        "confidence": confidence,
        "root_cause": root_cause,
        "evidence_chain": evidence_chain,
        "falsified_hypotheses": falsified_hypotheses,
        "minimal_fix_plan": minimal_fix_plan,
        "verification_command": verification_command,
    }


def _build_phase1_prompt(
    repo_root: str,
    failures: Sequence[Dict[str, Any]],
    problem_summary: str,
    max_hypotheses: int,
    cleared_steps: Sequence[int] = (),
) -> str:
    """Build the Phase 1 prompt asking Lead Judge for competing hypotheses."""
    sections = [
        f"Target repository: {_safe_inline_code(repo_root)} (READ-ONLY).",
    ]
    if problem_summary:
        sections.append(f"Reported symptom:\n{problem_summary}")
    if failures:
        sections.append(
            "Recent failed `run_command` steps captured from trajectory:\n"
            + json.dumps(list(failures), ensure_ascii=False, indent=2, default=str)
        )
    elif cleared_steps:
        sections.append(
            "Note: No active failure logs were captured; earlier trajectory step(s) "
            f"{list(cleared_steps)} were evicted (`CLEARED`). Do not fabricate logs."
        )

    clamped_max = min(4, max(1, _safe_int(max_hypotheses, default=4, minimum=1, maximum=4)))
    if clamped_max == 1:
        count_instruction = "Propose 1 falsifiable root-cause hypothesis (ID H1)."
    elif clamped_max < 3:
        count_instruction = (
            f"Propose 1 to {clamped_max} mutually exclusive, falsifiable root-cause "
            f"hypotheses (IDs H1..H{clamped_max})."
        )
    else:
        count_instruction = (
            f"Propose 3 to {clamped_max} mutually exclusive, falsifiable root-cause "
            f"hypotheses (IDs H1..H{clamped_max})."
        )

    sections.append(
        f"{count_instruction} For each hypothesis define:\n"
        "- a crisp single-cause `claim`,\n"
        "- a `falsification_test` describing concrete evidence that disproves it,\n"
        "- a `confirmation_test` describing concrete evidence that confirms it,\n"
        "- candidate `target_paths` to inspect in read-only mode.\n"
        "Call `finish` matching the required schema."
    )
    return "\n\n".join(sections)


def _build_investigator_prompt(
    repo_root: str,
    failure_summary: str,
    error_signatures: Sequence[str],
    hypothesis: Dict[str, Any],
) -> str:
    """Build a self-contained read-only falsification prompt for one hypothesis."""
    payload = {
        "repo_root": repo_root,
        "failure_summary": failure_summary,
        "error_signatures": list(error_signatures),
        "hypothesis": hypothesis,
    }
    h_id = _sanitize_single_line(hypothesis.get("id") or "H?")
    h_title = _sanitize_single_line(hypothesis.get("title") or "Untitled hypothesis")
    return (
        f"Investigate hypothesis {h_id} ({h_title}) in "
        f"{_safe_inline_code(repo_root)} in strictly READ-ONLY mode.\n"
        "Never edit files or run mutating commands.\n\n"
        "Context:\n"
        + json.dumps(payload, ensure_ascii=False, indent=2, default=str)
        + "\n\nInstructions:\n"
        "1. Try to FALSIFY this hypothesis first by checking the codebase.\n"
        "2. Collect concrete `file:line` citations for both `falsifying_evidence` "
        "and `confirming_evidence` (empty list only if none exists; do not invent citations).\n"
        "3. Mark `verdict` as `falsified`, `confirmed`, or `inconclusive` with "
        "calibrated `confidence` in [0.0, 1.0]. Use `inconclusive` if evidence is empty.\n"
        "4. Call `finish` matching the required schema."
    )


def _build_phase3_prompt(
    hypotheses: Sequence[Dict[str, Any]],
    investigations: Sequence[Dict[str, Any]],
    single_hypothesis: bool = False,
) -> str:
    """Build the Phase 3 cross-examination prompt for the persistent Lead Judge."""
    if single_hypothesis:
        intro = (
            "DEGENERATE SINGLE-HYPOTHESIS MODE: Only one unique hypothesis was proposed, "
            "so no competing alternatives were tested. Scrutinize the single investigator "
            "report strictly and return `status='inconclusive'` if evidence is empty, weak, "
            "or failed.\n\n"
        )
    else:
        intro = (
            "Cross-examine the parallel investigators' findings against your original "
            "competing hypotheses. Reject claims lacking concrete `file:line` backing "
            "or contradicted by stronger counter-evidence.\n\n"
        )
    return (
        intro
        + "Original hypotheses:\n"
        + json.dumps(list(hypotheses), ensure_ascii=False, indent=2, default=str)
        + "\n\nInvestigator evidence reports:\n"
        + json.dumps(list(investigations), ensure_ascii=False, indent=2, default=str)
        + "\n\nDecision rules:\n"
        "- Return `status='resolved'` and set `winning_hypothesis_id` only when "
        "one hypothesis clearly survives falsification with concrete `file:line` "
        "confirming evidence.\n"
        "- Otherwise return `status='inconclusive'`, set `winning_hypothesis_id=''`, "
        "and give the next discriminative check in `minimal_fix_plan`.\n"
        "- Summarize each rejected hypothesis in `falsified_hypotheses` with its "
        "decisive `key_location`.\n"
        "- Provide a minimal, targeted `minimal_fix_plan` and a single "
        "`verification_command`.\n"
        "Call `finish` matching the required schema."
    )


def _count_verdicts(investigations: Sequence[Dict[str, Any]]) -> Dict[str, int]:
    """Count investigation verdicts using fixed keys."""
    counts = {"confirmed": 0, "falsified": 0, "inconclusive": 0}
    for inv in investigations:
        if not isinstance(inv, dict):
            counts["inconclusive"] += 1
            continue
        verdict = _clean_str(inv.get("verdict")).lower() or "inconclusive"
        if verdict not in counts:
            verdict = "inconclusive"
        counts[verdict] += 1
    return counts


def _make_report(
    *,
    status: str,
    repo_root: str,
    trajectory_steps: int,
    cleared_steps: List[int],
    failures_captured: int,
    failure_summary: str,
    error_signatures: List[str],
    hypotheses: List[Dict[str, Any]],
    investigations: List[Dict[str, Any]],
    adjudication: Optional[Dict[str, Any]],
    lead_conversation_id: Optional[str],
    warnings: List[str],
    errors: List[Dict[str, Any]],
) -> Dict[str, Any]:
    """Construct a consistent JSON-safe workflow report dictionary."""
    return {
        "status": status,
        "repo_root": repo_root,
        "trajectory_steps": trajectory_steps,
        "cleared_steps": cleared_steps,
        "failures_captured": failures_captured,
        "failure_summary": failure_summary,
        "error_signatures": error_signatures,
        "hypotheses": hypotheses,
        "investigations": investigations,
        "verdict_counts": _count_verdicts(investigations),
        "adjudication": adjudication,
        "lead_conversation_id": lead_conversation_id,
        "single_hypothesis_degraded": len(hypotheses) == 1,
        "warnings": warnings,
        "errors": errors,
    }


async def run_workflow_main(primitives: Dict[str, Any], wf_args: Dict[str, Any]) -> Dict[str, Any]:
    """Execute the 3-phase competing-hypotheses debugging workflow.

    Args:
        primitives: Mapping providing ``agent``, ``parallel``, ``pipeline``,
            ``phase``, ``log``, and ``trajectory``.
        wf_args: Optional workflow arguments dict (``repo_root``,
            ``problem_summary``, ``trajectory_tools``, ``trajectory_last``,
            ``max_log_chars``, ``max_hypotheses``, ``execution_mode``,
            ``lead_type``, ``lead_model``, ``investigator_type``,
            ``investigator_model``).
    """
    missing = [name for name in REQUIRED_PRIMITIVES if name not in primitives]
    if missing:
        raise KeyError(f"Missing required workflow primitive(s): {', '.join(missing)}")

    agent_fn = primitives["agent"]
    parallel_fn = primitives["parallel"]
    pipeline_fn = primitives["pipeline"]
    phase_fn = primitives["phase"]
    log_fn = primitives["log"]
    trajectory_fn = primitives["trajectory"]

    opts = wf_args if isinstance(wf_args, dict) else {}
    repo_root = _safe_text(opts.get("repo_root")).strip() or "."
    problem_summary = _safe_text(opts.get("problem_summary")).strip()
    trajectory_tools = _normalize_str_list(opts.get("trajectory_tools"), ["run_command"])
    if not trajectory_tools:
        trajectory_tools = ["run_command"]
    trajectory_last = _safe_int(opts.get("trajectory_last"), default=20, minimum=1)
    max_log_chars = _safe_int(opts.get("max_log_chars"), default=1600, minimum=200)
    max_hypotheses = _safe_int(opts.get("max_hypotheses"), default=4, minimum=1, maximum=4)
    execution_mode = _safe_text(opts.get("execution_mode")).strip().lower() or "parallel"
    lead_type = _safe_text(opts.get("lead_type")).strip() or "research"
    lead_model = _safe_text(opts.get("lead_model")).strip() or "inherit"
    investigator_type = _safe_text(opts.get("investigator_type")).strip() or "research"
    investigator_model = _safe_text(opts.get("investigator_model")).strip() or "flash"

    warnings: List[str] = []
    errors: List[Dict[str, Any]] = []

    phase_fn("Phase 1: Collect Failures & Propose Hypotheses")
    steps: List[Any] = []
    try:
        raw_steps = await trajectory_fn(tools=trajectory_tools, last=trajectory_last)
        steps, malformed_steps = _coerce_sequence(raw_steps)
        if malformed_steps:
            warnings.append(
                f"trajectory() returned unexpected type {type(raw_steps).__name__}; treating as empty."
            )
    except Exception as exc:
        err = _format_exception(exc)
        errors.append({"stage": "trajectory", **err})
        warnings.append(f"trajectory() failed ({err['type']}): {err['message']}")
        log_fn(f"trajectory() failed ({err['type']}): {err['message']}")

    failures, cleared_steps = _extract_failures(steps, max_log_chars=max_log_chars)

    if cleared_steps:
        cleared_msg = (
            f"Skipped {len(cleared_steps)} evicted CLEARED step(s): {cleared_steps}; "
            "read transcript.jsonl if deeper history is required."
        )
        warnings.append(cleared_msg)
        log_fn(cleared_msg)

    if not failures and not problem_summary:
        if errors:
            log_fn(
                "trajectory() failed and no problem_summary provided; stopping cleanly."
            )
            return _make_report(
                status="trajectory_error",
                repo_root=repo_root,
                trajectory_steps=len(steps),
                cleared_steps=cleared_steps,
                failures_captured=0,
                failure_summary="",
                error_signatures=[],
                hypotheses=[],
                investigations=[],
                adjudication=None,
                lead_conversation_id=None,
                warnings=warnings,
                errors=errors,
            )
        log_fn(
            f"No failed {trajectory_tools} steps found in last {len(steps)} step(s) "
            "and no problem_summary provided."
        )
        return _make_report(
            status="no_failures",
            repo_root=repo_root,
            trajectory_steps=len(steps),
            cleared_steps=cleared_steps,
            failures_captured=0,
            failure_summary="",
            error_signatures=[],
            hypotheses=[],
            investigations=[],
            adjudication=None,
            lead_conversation_id=None,
            warnings=warnings,
            errors=errors,
        )

    log_fn(
        f"Collected {len(failures)} failure signal(s) from {len(steps)} "
        f"{trajectory_tools} step(s)."
    )

    lead_judge: Any = None
    lead_conversation_id: Optional[str] = None
    try:
        try:
            lead_judge = agent_fn(
                LEAD_SYSTEM_PROMPT,
                role="Lead Judge",
                type_name=lead_type,
                model=lead_model,
            )
            proposal = await lead_judge(
                _build_phase1_prompt(
                    repo_root,
                    failures,
                    problem_summary,
                    max_hypotheses,
                    cleared_steps=cleared_steps,
                ),
                _build_hypothesis_set_schema(max_hypotheses),
            )
        except Exception as exc:
            err = _format_exception(exc)
            errors.append({"stage": "phase1_lead", **err})
            warnings.append(f"Lead Judge Phase 1 failed ({err['type']}): {err['message']}")
            log_fn(f"Lead Judge Phase 1 failed ({err['type']}): {err['message']}")
            lead_conversation_id = (
                getattr(lead_judge, "conversation_id", None)
                if lead_judge is not None
                else None
            )
            return _make_report(
                status="lead_error",
                repo_root=repo_root,
                trajectory_steps=len(steps),
                cleared_steps=cleared_steps,
                failures_captured=len(failures),
                failure_summary=problem_summary,
                error_signatures=[],
                hypotheses=[],
                investigations=[],
                adjudication=None,
                lead_conversation_id=lead_conversation_id,
                warnings=warnings,
                errors=errors,
            )

        if not isinstance(proposal, dict):
            warnings.append(
                f"Lead Judge Phase 1 returned malformed proposal ({type(proposal).__name__})."
            )
            proposal = {}

        failure_summary = _clean_str(proposal.get("failure_summary")) or problem_summary
        error_signatures = _normalize_str_list(proposal.get("error_signatures"))
        hypotheses = _normalize_hypotheses(
            proposal.get("hypotheses"),
            max_count=max_hypotheses,
        )
        if not hypotheses:
            lead_conversation_id = getattr(lead_judge, "conversation_id", None)
            log_fn("Lead Judge returned zero usable hypotheses; stopping cleanly.")
            return _make_report(
                status="no_hypotheses",
                repo_root=repo_root,
                trajectory_steps=len(steps),
                cleared_steps=cleared_steps,
                failures_captured=len(failures),
                failure_summary=failure_summary,
                error_signatures=error_signatures,
                hypotheses=[],
                investigations=[],
                adjudication=None,
                lead_conversation_id=lead_conversation_id,
                warnings=warnings,
                errors=errors,
            )

        single_hypothesis = len(hypotheses) == 1
        if single_hypothesis:
            single_msg = (
                "Only 1 unique hypothesis survived normalization; running degraded "
                "single-hypothesis falsification without competing alternatives."
            )
            warnings.append(single_msg)
            log_fn(single_msg)

        log_fn(
            "Proposed hypotheses: "
            + ", ".join(
                f"{_sanitize_single_line(h['id'])} ({_sanitize_single_line(h['title'])})"
                for h in hypotheses
            )
        )

        phase_fn("Phase 2: Parallel Hypothesis Investigation")
        dispatch_fn = pipeline_fn if execution_mode == "pipeline" else parallel_fn
        dispatch_label = "pipeline" if execution_mode == "pipeline" else "parallel"
        log_fn(
            f"Dispatching {len(hypotheses)} read-only investigator(s) via "
            f"{dispatch_label}() on model={investigator_model}."
        )

        async def investigate_hypothesis(hypothesis: Dict[str, Any]) -> Dict[str, Any]:
            h_id = _sanitize_single_line(hypothesis.get("id") or "H?")
            try:
                prompt = _build_investigator_prompt(
                    repo_root=repo_root,
                    failure_summary=failure_summary,
                    error_signatures=error_signatures,
                    hypothesis=hypothesis,
                )
                raw_inv = await agent_fn(
                    prompt,
                    schema=INVESTIGATION_SCHEMA,
                    role=_sanitize_single_line(f"Investigate {h_id}"),
                    type_name=investigator_type,
                    model=investigator_model,
                )
                return _normalize_investigation(
                    raw_inv,
                    fallback_hypothesis_id=h_id,
                    warnings=warnings,
                )
            except Exception as exc:
                err = _format_exception(exc)
                errors.append({"stage": f"investigate:{h_id}", **err})
                warnings.append(
                    f"Investigator {h_id} failed ({err['type']}): {err['message']}"
                )
                log_fn(f"Investigator {h_id} failed ({err['type']}): {err['message']}")
                return _make_failed_investigation(h_id, err)

        try:
            raw_investigations = await dispatch_fn(hypotheses, investigate_hypothesis)
            investigations = _align_investigations(raw_investigations, hypotheses, warnings)
        except Exception as exc:
            err = _format_exception(exc)
            errors.append({"stage": f"dispatch:{dispatch_label}", **err})
            warnings.append(
                f"Investigator dispatch ({dispatch_label}) failed ({err['type']}): {err['message']}"
            )
            log_fn(
                f"Investigator dispatch ({dispatch_label}) failed ({err['type']}): {err['message']}"
            )
            investigations = [
                _make_failed_investigation(h["id"], err) for h in hypotheses
            ]

        for inv in investigations:
            log_fn(
                f"{inv['hypothesis_id']} [{inv['verdict']}] "
                f"conf={inv['confidence']:.2f} "
                f"(+{len(inv['confirming_evidence'])}/-{len(inv['falsifying_evidence'])})"
            )

        phase_fn("Phase 3: Cross-Examine & Adjudicate Root Cause")
        try:
            raw_adjudication = await lead_judge(
                _build_phase3_prompt(
                    hypotheses,
                    investigations,
                    single_hypothesis=single_hypothesis,
                ),
                ADJUDICATION_SCHEMA,
            )
            adjudication = _normalize_adjudication(
                raw_adjudication,
                hypotheses=hypotheses,
                investigations=investigations,
                warnings=warnings,
            )
        except Exception as exc:
            err = _format_exception(exc)
            errors.append({"stage": "phase3_lead", **err})
            warnings.append(f"Lead Judge Phase 3 failed ({err['type']}): {err['message']}")
            log_fn(f"Lead Judge Phase 3 failed ({err['type']}): {err['message']}")
            adjudication = _make_inconclusive_adjudication(
                f"Lead Judge adjudication failed ({err['type']}): {err['message']}"
            )

        lead_conversation_id = getattr(lead_judge, "conversation_id", None)
        log_fn(
            f"Verdict={adjudication['status']} "
            f"winner={adjudication['winning_hypothesis_id'] or 'none'} "
            f"conf={adjudication['confidence']:.2f}"
        )

        return _make_report(
            status=adjudication["status"],
            repo_root=repo_root,
            trajectory_steps=len(steps),
            cleared_steps=cleared_steps,
            failures_captured=len(failures),
            failure_summary=failure_summary,
            error_signatures=error_signatures,
            hypotheses=hypotheses,
            investigations=investigations,
            adjudication=adjudication,
            lead_conversation_id=lead_conversation_id,
            warnings=warnings,
            errors=errors,
        )
    finally:
        if lead_judge is not None:
            del lead_judge


if "agent" in globals():
    _g = globals()
    _primitives = {
        "agent": _g["agent"],
        "parallel": _g["parallel"],
        "pipeline": _g["pipeline"],
        "phase": _g["phase"],
        "log": _g["log"],
        "trajectory": _g["trajectory"],
    }
    _raw_args = _g.get("args")
    _wf_args = dict(_raw_args) if isinstance(_raw_args, dict) else {}
    _workspaces = _g.get("WORKSPACES")
    if (
        not _wf_args.get("repo_root")
        and isinstance(_workspaces, (list, tuple))
        and _workspaces
    ):
        _wf_args["repo_root"] = _safe_text(_workspaces[0])
    _report = await run_workflow_main(_primitives, _wf_args)
    print(json.dumps(_report, ensure_ascii=False, indent=2))
