# Dynamic Workflow: Flaky Test Isolator (Self-Contained Blueprint)
# Usage via Antigravity run_workflow(
#   ScriptPath="<path-to>/flaky_test_isolator.py",
#   Description="Isolate flaky test failures across 3 branch sandboxes",
#   Args={
#     "repo_root": ".",
#     "test_command": "pytest tests/test_flaky.py",
#     "suspect_tests": ["tests/test_flaky.py::test_example"],
#     "verify_patches": False,
#   },
# )
#
# Constraints:
# - Self-contained single file (stdlib only; local modules are not importable).
# - Strictly LF line endings, Python 3.8+ compatible, top-level await compliant.
# - Stateful agent handles are only called (never directly awaited) and released via `del`.

import inspect
import json
import math
import re
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

REQUIRED_PRIMITIVES: Tuple[str, ...] = (
    "agent",
    "parallel",
    "pipeline",
    "phase",
    "log",
    "trajectory",
)

PROBE_DIMENSION_IDS: Tuple[str, ...] = (
    "timing_async_race",
    "shared_state_order",
    "external_port_fs_leak",
)

PROBE_DIMENSIONS: Tuple[Dict[str, str], ...] = (
    {
        "id": "timing_async_race",
        "role": "Probe Timing & Async Race",
        "label": "Clock / async timeout race",
        "strategy": (
            "Test for timer drift, sleep-based synchronization, event-loop scheduling jitter, "
            "insufficient readiness polling, and timeout races. Repeat suspect tests with "
            "varied concurrency/load, tight timeout overrides, or injected jitter without "
            "leaving untracked artifacts."
        ),
    },
    {
        "id": "shared_state_order",
        "role": "Probe Shared State & Order",
        "label": "Shared global state / test-order pollution",
        "strategy": (
            "Test for leaked globals, mutable module caches, singletons, environment variables, "
            "unreset mocks, and RNG state. Run suspect tests solo, repeated in the same process, "
            "reversed, and paired with sibling tests across different ordering seeds."
        ),
    },
    {
        "id": "external_port_fs_leak",
        "role": "Probe Port & FS Leakage",
        "label": "External port / filesystem residue",
        "strategy": (
            "Test for hardcoded TCP/UDP ports, TIME_WAIT collisions, leftover temp files, "
            "lock files, embedded DB busy errors, cwd mutations, and unclosed handles. "
            "Run suspect tests back-to-back and in parallel processes while checking port/file reuse."
        ),
    },
)

FAILURE_SIGNATURE_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "flaky_detected": {"type": "boolean"},
        "suspect_tests": {"type": "array", "items": {"type": "string"}},
        "test_commands": {"type": "array", "items": {"type": "string"}},
        "error_signatures": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "test_name": {"type": "string"},
                    "error_pattern": {"type": "string"},
                    "source_step_indices": {
                        "type": "array",
                        "items": {"type": "integer"},
                    },
                    "suspected_dimensions": {
                        "type": "array",
                        "items": {
                            "type": "string",
                            "enum": list(PROBE_DIMENSION_IDS),
                        },
                    },
                },
                "required": [
                    "id",
                    "test_name",
                    "error_pattern",
                    "source_step_indices",
                    "suspected_dimensions",
                ],
                "additionalProperties": False,
            },
        },
        "summary": {"type": "string"},
    },
    "required": [
        "flaky_detected",
        "suspect_tests",
        "test_commands",
        "error_signatures",
        "summary",
    ],
    "additionalProperties": False,
}

PROBE_RESULT_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "dimension": {
            "type": "string",
            "enum": list(PROBE_DIMENSION_IDS),
        },
        "reproduced": {"type": "boolean"},
        "attempts": {"type": "integer", "minimum": 0},
        "failures": {"type": "integer", "minimum": 0},
        "repro_rate": {"type": "number", "minimum": 0.0, "maximum": 1.0},
        "repro_command": {"type": "string"},
        "deterministic_trigger": {"type": "string"},
        "evidence_summary": {"type": "string"},
        "root_cause_hypothesis": {"type": "string"},
        "affected_files": {"type": "array", "items": {"type": "string"}},
        "proposed_patch_diff": {"type": "string"},
        "confidence": {
            "type": "string",
            "enum": ["high", "medium", "low", "none"],
        },
    },
    "required": [
        "dimension",
        "reproduced",
        "attempts",
        "failures",
        "repro_rate",
        "repro_command",
        "deterministic_trigger",
        "evidence_summary",
        "root_cause_hypothesis",
        "affected_files",
        "proposed_patch_diff",
        "confidence",
    ],
    "additionalProperties": False,
}

PATCH_VERIFICATION_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "dimension": {
            "type": "string",
            "enum": list(PROBE_DIMENSION_IDS),
        },
        "patch_applied": {"type": "boolean"},
        "runs_executed": {"type": "integer", "minimum": 0},
        "failures_after_patch": {"type": "integer", "minimum": 0},
        "verified": {"type": "boolean"},
        "notes": {"type": "string"},
    },
    "required": [
        "dimension",
        "patch_applied",
        "runs_executed",
        "failures_after_patch",
        "verified",
        "notes",
    ],
    "additionalProperties": False,
}

FINAL_REPORT_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "status": {
            "type": "string",
            "enum": ["isolated", "partial", "not_reproduced"],
        },
        "primary_root_cause": {
            "type": "string",
            "enum": list(PROBE_DIMENSION_IDS) + ["compound", "unknown"],
        },
        "deterministic_repro_command": {"type": "string"},
        "repro_conditions": {"type": "array", "items": {"type": "string"}},
        "root_cause_summary": {"type": "string"},
        "recommended_patch_diff": {"type": "string"},
        "affected_files": {"type": "array", "items": {"type": "string"}},
        "follow_up_guardrails": {"type": "array", "items": {"type": "string"}},
    },
    "required": [
        "status",
        "primary_root_cause",
        "deterministic_repro_command",
        "repro_conditions",
        "root_cause_summary",
        "recommended_patch_diff",
        "affected_files",
        "follow_up_guardrails",
    ],
    "additionalProperties": False,
}

_FLAKY_SIGNAL_RE = re.compile(
    r"(?:Command exited with code [1-9]\d*|FAILED|FAIL\b|AssertionError|"
    r"TimeoutError|Timed out|EADDRINUSE|Address already in use|"
    r"SQLITE_BUSY|Resource temporarily unavailable|race condition|"
    r"Traceback \(most recent call last\)|panic:|ERR_TEST_FAILURE)",
    re.IGNORECASE,
)

DEFAULT_PROBE_ATTEMPTS: int = 5
MIN_PROBE_ATTEMPTS: int = 1
MAX_PROBE_ATTEMPTS: int = 50
DEFAULT_HISTORY_LIMIT: int = 25
MAX_HISTORY_LIMIT: int = 500
DEFAULT_MAX_SAMPLES: int = 10
MAX_SAMPLES: int = 50
DEFAULT_MAX_OUTPUT_CHARS: int = 2400
MIN_OUTPUT_CHARS: int = 200
MAX_OUTPUT_CHARS: int = 20000
DEFAULT_VERIFY_RUNS: int = 5
MAX_VERIFY_RUNS: int = 50
MAX_LIST_ITEMS: int = 100
MAX_STR_CHARS: int = 20000
MAX_SCAN_WINDOW_CHARS: int = 65536

VALID_CONFIDENCE_LEVELS: Tuple[str, ...] = ("high", "medium", "low", "none")
VALID_REPORT_STATUSES: Tuple[str, ...] = ("isolated", "partial", "not_reproduced")
VALID_ROOT_CAUSES: Tuple[str, ...] = PROBE_DIMENSION_IDS + ("compound", "unknown")


def _safe_str(value: Any, default: str = "", max_chars: int = MAX_STR_CHARS, strip: bool = True) -> str:
    """Safely normalize untrusted text input without crashing on malformed types."""
    if not isinstance(value, str):
        return default
    cleaned = value.replace("\x00", "").replace("\r\n", "\n").replace("\r", "\n")
    if strip:
        cleaned = cleaned.strip()
    if max_chars > 0 and len(cleaned) > max_chars:
        cleaned = cleaned[:max_chars]
    return cleaned if cleaned else default


def _safe_str_tail(value: Any, max_chars: int) -> str:
    """Safely normalize text and retain its trailing window."""
    if not isinstance(value, str):
        return ""
    cleaned = value.replace("\x00", "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not cleaned:
        return ""
    if max_chars > 0 and len(cleaned) > max_chars:
        return cleaned[-max_chars:]
    return cleaned


def _safe_bool(value: Any, default: bool = False) -> bool:
    """Parse strict booleans or standard string/int boolean tokens safely."""
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and value in (0, 1):
        return bool(value)
    if isinstance(value, str):
        token = value.replace("\x00", "").strip().lower()
        if token in ("true", "1", "yes", "on"):
            return True
        if token in ("false", "0", "no", "off"):
            return False
    return default


def _safe_bounded_int(
    value: Any,
    default: int,
    minimum: int = 1,
    maximum: Optional[int] = None,
) -> Tuple[int, Optional[str]]:
    """Parse an integer safely, rejecting bool/NaN/Inf/non-integral floats, and clamp bounds."""
    if value is None:
        return default, None
    if isinstance(value, bool):
        return default, f"rejected boolean value {value!r}; using default {default}"
    parsed: Optional[int] = None
    if isinstance(value, int):
        parsed = value
    elif isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            return default, f"rejected non-integral float {value!r}; using default {default}"
        parsed = int(value)
    elif isinstance(value, str):
        token = value.replace("\x00", "").strip()
        if not token:
            return default, f"rejected empty integer string; using default {default}"
        try:
            parsed = int(token, 10)
        except (TypeError, ValueError, OverflowError):
            return default, f"rejected non-integer string {token[:40]!r}; using default {default}"
    else:
        return default, f"rejected invalid integer type {type(value).__name__}; using default {default}"

    if parsed < minimum:
        return minimum, f"clamped {parsed} up to minimum {minimum}"
    if maximum is not None and parsed > maximum:
        return maximum, f"clamped {parsed} down to maximum {maximum}"
    return parsed, None


def _safe_float_unit(value: Any, fallback: float = 0.0) -> float:
    """Normalize a numeric reproduction rate into the finite [0.0, 1.0] interval."""
    if isinstance(value, bool) or value is None:
        return fallback
    try:
        parsed = float(value)
    except (TypeError, ValueError, OverflowError):
        return fallback
    if not math.isfinite(parsed):
        return fallback
    if parsed < 0.0:
        return 0.0
    if parsed > 1.0:
        return 1.0
    return parsed


def _make_json_safe(value: Any, _seen: Optional[set] = None, _depth: int = 0) -> Any:
    """Convert arbitrary or cyclic structures into JSON-safe values."""
    if _depth > 16:
        return "<max-depth>"
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else str(value)
    if isinstance(value, str):
        return value.replace("\x00", "")
    if _seen is None:
        _seen = set()
    obj_id = id(value)
    if isinstance(value, Mapping):
        if obj_id in _seen:
            return "<circular-mapping>"
        _seen.add(obj_id)
        try:
            return {
                _safe_str(str(k), default="<key>", max_chars=256): _make_json_safe(v, _seen, _depth + 1)
                for k, v in list(value.items())[:200]
            }
        except Exception:
            return "<unserializable-mapping>"
        finally:
            _seen.discard(obj_id)
    if isinstance(value, (list, tuple, set, frozenset)):
        if obj_id in _seen:
            return "<circular-sequence>"
        _seen.add(obj_id)
        try:
            return [_make_json_safe(item, _seen, _depth + 1) for item in list(value)[:200]]
        except Exception:
            return "<unserializable-sequence>"
        finally:
            _seen.discard(obj_id)
    try:
        return str(value).replace("\x00", "")[:MAX_STR_CHARS]
    except Exception:
        return f"<{type(value).__name__}>"


def _safe_json_dumps(value: Any) -> str:
    """Serialize prompt payloads reliably even when inputs contain cycles, NaN, or custom objects."""
    try:
        return json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False)
    except (TypeError, ValueError, OverflowError):
        return json.dumps(_make_json_safe(value), ensure_ascii=False, indent=2)


def _safe_log(log_fn: Callable[..., Any], message: str) -> None:
    try:
        log_fn(message)
    except Exception:
        return


def _safe_phase(phase_fn: Callable[..., Any], name: str) -> None:
    try:
        phase_fn(name)
    except Exception:
        return


async def _maybe_await(value: Any) -> Any:
    if inspect.isawaitable(value):
        return await value
    return value


def _is_non_string_iterable(value: Any) -> bool:
    return isinstance(value, Iterable) and not isinstance(value, (str, bytes, bytearray, memoryview, Mapping))


def _step_get(step: Any, key: str, default: Any = None) -> Any:
    """Read a field from either a workflow Step mapping or attribute object."""
    try:
        if isinstance(step, Mapping):
            return step.get(key, default)
        return getattr(step, key, default)
    except Exception:
        return default


def _has_flaky_signal(text: str) -> bool:
    """Scan bounded head/tail windows to avoid excessive work on huge single-line logs."""
    if len(text) <= MAX_SCAN_WINDOW_CHARS:
        return bool(_FLAKY_SIGNAL_RE.search(text))
    head = text[: MAX_SCAN_WINDOW_CHARS // 4]
    tail = text[-(MAX_SCAN_WINDOW_CHARS * 3 // 4) :]
    return bool(_FLAKY_SIGNAL_RE.search(head) or _FLAKY_SIGNAL_RE.search(tail))


def _validate_primitives(primitives: Mapping[str, Any]) -> Dict[str, Callable[..., Any]]:
    """Validate and extract the required run_workflow primitive callables."""
    if not isinstance(primitives, Mapping):
        raise TypeError("primitives must be a mapping containing run_workflow callables.")
    resolved: Dict[str, Callable[..., Any]] = {}
    for name in REQUIRED_PRIMITIVES:
        fn = primitives.get(name)
        if fn is None:
            raise KeyError(f"Missing required workflow primitive: {name}")
        if not callable(fn):
            raise TypeError(f"Workflow primitive '{name}' must be callable.")
        resolved[name] = fn
    return resolved


def _normalize_str_list(
    value: Any,
    max_items: int = MAX_LIST_ITEMS,
    max_item_chars: int = MAX_STR_CHARS,
    keep_tail: bool = False,
) -> List[str]:
    """Keep bounded non-empty string entries while ignoring malformed elements and raw byte buffers."""
    if not isinstance(value, Sequence) or isinstance(value, (str, bytes, bytearray, memoryview)):
        return []
    items: List[str] = []
    for entry in value:
        if len(items) >= max_items:
            break
        if not isinstance(entry, str):
            continue
        text = (
            _safe_str_tail(entry, max_item_chars)
            if keep_tail
            else _safe_str(entry, default="", max_chars=max_item_chars)
        )
        if text:
            items.append(text)
    return items


def _resolve_max_attempts(cfg: Mapping[str, Any], log_fn: Callable[..., Any]) -> int:
    """Validate custom `max_attempts` (with fallback to legacy `probe_attempts`)."""
    if "max_attempts" in cfg and cfg.get("max_attempts") is not None:
        raw_value = cfg.get("max_attempts")
        key_name = "max_attempts"
    elif "probe_attempts" in cfg and cfg.get("probe_attempts") is not None:
        raw_value = cfg.get("probe_attempts")
        key_name = "probe_attempts"
    else:
        return DEFAULT_PROBE_ATTEMPTS

    resolved, note = _safe_bounded_int(
        raw_value,
        default=DEFAULT_PROBE_ATTEMPTS,
        minimum=MIN_PROBE_ATTEMPTS,
        maximum=MAX_PROBE_ATTEMPTS,
    )
    if note:
        _safe_log(log_fn, f"Adjusted {key_name}: {note}.")
    return resolved


def _collect_failure_samples(
    steps: Any,
    explicit_logs: Sequence[str],
    max_samples: int = DEFAULT_MAX_SAMPLES,
    max_output_chars: int = DEFAULT_MAX_OUTPUT_CHARS,
    max_cmd_chars: int = 240,
) -> Tuple[List[Dict[str, Any]], List[int]]:
    """Extract bounded failure slices from trajectory steps and explicit log inputs."""
    samples: List[Dict[str, Any]] = []
    cleared_indices: List[int] = []
    bounded_samples, _ = _safe_bounded_int(max_samples, DEFAULT_MAX_SAMPLES, 1, MAX_SAMPLES)
    bounded_output_chars, _ = _safe_bounded_int(
        max_output_chars, DEFAULT_MAX_OUTPUT_CHARS, MIN_OUTPUT_CHARS, MAX_OUTPUT_CHARS
    )
    bounded_cmd_chars, _ = _safe_bounded_int(max_cmd_chars, 240, 16, 1000)

    iterable_steps = steps if _is_non_string_iterable(steps) else ()
    for step in iterable_steps:
        if step is None:
            continue
        raw_index = _step_get(step, "index", -1)
        step_index = raw_index if isinstance(raw_index, int) and not isinstance(raw_index, bool) else -1
        status = _safe_str(_step_get(step, "status", ""), default="", max_chars=64).upper()
        output = _step_get(step, "output")
        output_text = output.replace("\x00", "") if isinstance(output, str) else ""

        if status == "CLEARED":
            if step_index >= 0:
                cleared_indices.append(step_index)
            continue

        if not output_text:
            continue

        is_failure = status == "ERROR" or _has_flaky_signal(output_text)
        if not is_failure:
            continue

        step_args = _step_get(step, "args")
        cmd_line = ""
        if isinstance(step_args, Mapping):
            cmd_line = _safe_str(step_args.get("CommandLine"), default="", max_chars=bounded_cmd_chars)

        samples.append(
            {
                "source": "trajectory",
                "step_index": step_index,
                "status": status,
                "command": cmd_line,
                "output_tail": _safe_str_tail(output_text, bounded_output_chars),
            }
        )

    for idx, entry in enumerate(explicit_logs):
        text = _safe_str_tail(entry, bounded_output_chars)
        if not text:
            continue
        samples.append(
            {
                "source": "args.failure_logs",
                "step_index": -(idx + 1),
                "status": "PROVIDED",
                "command": "",
                "output_tail": text,
            }
        )

    if len(samples) > bounded_samples:
        samples = samples[-bounded_samples:]

    return samples, cleared_indices


def _build_cold_start_signatures(
    explicit_test_cmd: str,
    explicit_suspect_tests: Sequence[str],
    cold_start_reason: str,
    flaky_detected: bool,
) -> Dict[str, Any]:
    """Construct a schema-valid fallback signature payload when history lacks failure steps."""
    test_commands = [explicit_test_cmd] if explicit_test_cmd else []
    suspect_tests = list(explicit_suspect_tests)
    if flaky_detected:
        summary = (
            f"Cold-start fallback ({cold_start_reason}): no historical failing step matched; "
            "probing explicit target test(s) directly without inventing stack traces."
        )
    else:
        summary = (
            f"Cold-start fallback ({cold_start_reason}): no failing trajectory steps, failure logs, "
            "or explicit target tests were provided."
        )
    return {
        "flaky_detected": flaky_detected,
        "suspect_tests": suspect_tests,
        "test_commands": test_commands,
        "error_signatures": [],
        "summary": summary,
    }


def _normalize_signatures(
    raw_signatures: Any,
    explicit_test_cmd: str,
    explicit_suspect_tests: Sequence[str],
    samples: Sequence[Mapping[str, Any]],
    cold_start: bool,
    cold_start_reason: str,
) -> Tuple[Dict[str, Any], bool]:
    """Normalize investigator signature output; synthesize safe fallback when malformed."""
    has_explicit_targets = bool(explicit_test_cmd or explicit_suspect_tests)
    if not isinstance(raw_signatures, Mapping):
        should_probe = has_explicit_targets or bool(samples)
        fallback = _build_cold_start_signatures(
            explicit_test_cmd=explicit_test_cmd,
            explicit_suspect_tests=explicit_suspect_tests,
            cold_start_reason=cold_start_reason or "malformed_extractor_output",
            flaky_detected=should_probe,
        )
        if not cold_start and samples:
            fallback["summary"] = (
                "Fallback signature synthesized from collected failure samples because "
                "the extractor returned malformed output."
            )
        return fallback, True

    suspect_tests = _normalize_str_list(raw_signatures.get("suspect_tests"), max_item_chars=512)
    for target in explicit_suspect_tests:
        if target not in suspect_tests:
            suspect_tests.append(target)

    test_commands = _normalize_str_list(raw_signatures.get("test_commands"), max_item_chars=512)
    if explicit_test_cmd and explicit_test_cmd not in test_commands:
        test_commands.append(explicit_test_cmd)

    normalized_sigs: List[Dict[str, Any]] = []
    raw_sigs = raw_signatures.get("error_signatures")
    if isinstance(raw_sigs, Sequence) and not isinstance(raw_sigs, (str, bytes, bytearray, memoryview)):
        for idx, entry in enumerate(raw_sigs[:MAX_LIST_ITEMS]):
            if not isinstance(entry, Mapping):
                continue
            raw_indices = entry.get("source_step_indices")
            step_indices: List[int] = []
            if isinstance(raw_indices, Sequence) and not isinstance(raw_indices, (str, bytes, bytearray, memoryview)):
                for item in raw_indices[:50]:
                    if isinstance(item, int) and not isinstance(item, bool):
                        step_indices.append(item)
            raw_dims = entry.get("suspected_dimensions")
            dims = [
                d
                for d in _normalize_str_list(raw_dims, max_items=len(PROBE_DIMENSION_IDS), max_item_chars=64)
                if d in PROBE_DIMENSION_IDS
            ]
            normalized_sigs.append(
                {
                    "id": _safe_str(entry.get("id"), default=f"SIG-{idx + 1}", max_chars=64),
                    "test_name": _safe_str(entry.get("test_name"), default="", max_chars=512),
                    "error_pattern": _safe_str(entry.get("error_pattern"), default="", max_chars=1024),
                    "source_step_indices": step_indices,
                    "suspected_dimensions": dims,
                }
            )

    raw_flaky = raw_signatures.get("flaky_detected")
    flaky_detected = _safe_bool(raw_flaky, default=bool(normalized_sigs or samples or has_explicit_targets))
    used_fallback = False
    if cold_start and has_explicit_targets and not flaky_detected:
        flaky_detected = True
        used_fallback = True

    summary = _safe_str(raw_signatures.get("summary"), default="", max_chars=2000)
    if not summary:
        summary = (
            f"Cold-start target probe ({cold_start_reason})."
            if cold_start
            else "Extracted failure signatures."
        )

    return (
        {
            "flaky_detected": flaky_detected,
            "suspect_tests": suspect_tests,
            "test_commands": test_commands,
            "error_signatures": normalized_sigs,
            "summary": summary,
        },
        used_fallback,
    )


def _normalize_probe_result(raw_probe: Any, fallback_dimension: str) -> Tuple[Dict[str, Any], bool]:
    """Validate a single sandbox probe result and prevent contradictory evidence."""
    if not isinstance(raw_probe, Mapping):
        return (
            {
                "dimension": fallback_dimension,
                "reproduced": False,
                "attempts": 0,
                "failures": 0,
                "repro_rate": 0.0,
                "repro_command": "",
                "deterministic_trigger": "",
                "evidence_summary": (
                    f"Sandbox probe for '{fallback_dimension}' failed or returned malformed output; "
                    "treated as not reproduced."
                ),
                "root_cause_hypothesis": "",
                "affected_files": [],
                "proposed_patch_diff": "",
                "confidence": "none",
            },
            True,
        )

    raw_dim = _safe_str(raw_probe.get("dimension"), default="", max_chars=64)
    dimension = raw_dim if raw_dim in PROBE_DIMENSION_IDS else fallback_dimension

    attempts, _ = _safe_bounded_int(raw_probe.get("attempts"), default=0, minimum=0, maximum=10000)
    failures, _ = _safe_bounded_int(raw_probe.get("failures"), default=0, minimum=0, maximum=10000)
    if attempts > 0 and failures > attempts:
        failures = attempts
    elif attempts == 0 and failures > 0:
        attempts = failures

    computed_rate = (failures / attempts) if attempts > 0 else 0.0
    repro_rate = _safe_float_unit(raw_probe.get("repro_rate"), fallback=computed_rate)
    if attempts > 0 and failures == 0 and raw_probe.get("repro_rate") is None:
        repro_rate = 0.0

    raw_repro = raw_probe.get("reproduced")
    reproduced = _safe_bool(raw_repro, default=(failures > 0 or repro_rate > 0.0))
    evidence_summary = _safe_str(raw_probe.get("evidence_summary"), default="", max_chars=4000)

    if reproduced and attempts > 0 and failures == 0 and repro_rate <= 0.0:
        reproduced = False
        note = "Probe reported reproduced=true with 0 failures; downgraded to not reproduced."
        evidence_summary = f"{evidence_summary} ({note})".strip() if evidence_summary else note

    raw_conf = _safe_str(raw_probe.get("confidence"), default="", max_chars=32).lower()
    if not reproduced:
        confidence = "none"
    elif raw_conf in VALID_CONFIDENCE_LEVELS and raw_conf != "none":
        confidence = raw_conf
    elif repro_rate >= 0.7:
        confidence = "high"
    elif repro_rate >= 0.3:
        confidence = "medium"
    else:
        confidence = "low"

    if not evidence_summary:
        evidence_summary = (
            f"Reproduced {failures}/{attempts} attempt(s)."
            if reproduced
            else f"Not reproduced across {attempts} attempt(s)."
        )

    return (
        {
            "dimension": dimension,
            "reproduced": reproduced,
            "attempts": attempts,
            "failures": failures,
            "repro_rate": repro_rate,
            "repro_command": _safe_str(raw_probe.get("repro_command"), default="", max_chars=1000),
            "deterministic_trigger": _safe_str(raw_probe.get("deterministic_trigger"), default="", max_chars=1000),
            "evidence_summary": evidence_summary,
            "root_cause_hypothesis": _safe_str(raw_probe.get("root_cause_hypothesis"), default="", max_chars=2000),
            "affected_files": _normalize_str_list(raw_probe.get("affected_files"), max_item_chars=512),
            "proposed_patch_diff": _safe_str(
                raw_probe.get("proposed_patch_diff"), default="", max_chars=MAX_STR_CHARS
            ),
            "confidence": confidence,
        },
        False,
    )


def _normalize_probe_results(raw_probes: Any) -> Tuple[List[Dict[str, Any]], int]:
    """Ensure exactly 3 normalized probe records covering every isolation dimension."""
    items = list(raw_probes) if _is_non_string_iterable(raw_probes) else []
    by_dim: Dict[str, Dict[str, Any]] = {}
    invalid_count = 0

    for idx, entry in enumerate(items[: MAX_LIST_ITEMS]):
        raw_dim = _safe_str(_step_get(entry, "dimension", ""), default="", max_chars=64)
        fallback_dim = (
            raw_dim
            if raw_dim in PROBE_DIMENSION_IDS
            else (PROBE_DIMENSION_IDS[idx] if idx < len(PROBE_DIMENSION_IDS) else PROBE_DIMENSION_IDS[0])
        )
        normalized, was_invalid = _normalize_probe_result(entry, fallback_dim)
        if was_invalid:
            invalid_count += 1
        dim = normalized["dimension"]
        existing = by_dim.get(dim)
        if existing is None:
            by_dim[dim] = normalized
        elif (normalized["reproduced"] and not existing["reproduced"]) or (
            normalized["reproduced"] == existing["reproduced"]
            and normalized["attempts"] > existing["attempts"]
        ):
            by_dim[dim] = normalized

    results: List[Dict[str, Any]] = []
    for dim in PROBE_DIMENSION_IDS:
        if dim in by_dim:
            results.append(by_dim[dim])
        else:
            invalid_count += 1
            missing_probe, _ = _normalize_probe_result(None, dim)
            results.append(missing_probe)
    return results, invalid_count


def _normalize_verification(raw_ver: Any, fallback_dimension: str) -> Dict[str, Any]:
    """Validate a single patch verification record against contradictory flags."""
    if not isinstance(raw_ver, Mapping):
        return {
            "dimension": fallback_dimension,
            "patch_applied": False,
            "runs_executed": 0,
            "failures_after_patch": 0,
            "verified": False,
            "notes": f"Verification for '{fallback_dimension}' failed or returned malformed output.",
        }

    raw_dim = _safe_str(raw_ver.get("dimension"), default="", max_chars=64)
    dimension = raw_dim if raw_dim in PROBE_DIMENSION_IDS else fallback_dimension
    patch_applied = _safe_bool(raw_ver.get("patch_applied"), default=False)
    runs_executed, _ = _safe_bounded_int(raw_ver.get("runs_executed"), default=0, minimum=0, maximum=10000)
    failures_after_patch, _ = _safe_bounded_int(
        raw_ver.get("failures_after_patch"), default=0, minimum=0, maximum=10000
    )
    if runs_executed > 0 and failures_after_patch > runs_executed:
        failures_after_patch = runs_executed
    verified = _safe_bool(raw_ver.get("verified"), default=False)
    if not patch_applied or runs_executed == 0 or failures_after_patch > 0:
        verified = False
    return {
        "dimension": dimension,
        "patch_applied": patch_applied,
        "runs_executed": runs_executed,
        "failures_after_patch": failures_after_patch,
        "verified": verified,
        "notes": _safe_str(raw_ver.get("notes"), default="", max_chars=2000),
    }


def _build_cold_start_report(
    cold_start_reason: str,
    cleared_indices: Sequence[int],
    max_attempts: int,
) -> Dict[str, Any]:
    """Return an honest low/no-confidence report when no failure inputs exist at startup."""
    guardrails = [
        "No failure history or explicit target was available; do not infer a root cause or apply patches.",
        f"Re-run with explicit `test_command`, `suspect_tests`, or `failure_logs` (max_attempts={max_attempts}).",
    ]
    if cleared_indices:
        guardrails.append(
            f"Inspect evicted (CLEARED) trajectory steps {list(cleared_indices)} via transcript.jsonl if needed."
        )
    if cold_start_reason == "trajectory_unavailable":
        guardrails.append("Trajectory retrieval failed during cold start; supply explicit failure logs or target tests.")
    return {
        "status": "not_reproduced",
        "primary_root_cause": "unknown",
        "deterministic_repro_command": "",
        "repro_conditions": [],
        "root_cause_summary": (
            f"Low/no-confidence cold-start exit ({cold_start_reason}): no failing trajectory steps, "
            "explicit failure logs, or target tests were available to probe."
        ),
        "recommended_patch_diff": "",
        "affected_files": [],
        "follow_up_guardrails": guardrails,
    }


def _build_not_reproduced_report(
    probes: Sequence[Mapping[str, Any]],
    invalid_probe_count: int,
    max_attempts: int,
    cold_start: bool,
    cleared_indices: Sequence[int],
    raw_report: Optional[Mapping[str, Any]] = None,
) -> Tuple[Dict[str, Any], str]:
    """Generate an honest low-confidence diagnostic report when all 3 sandboxes fail to reproduce."""
    total_attempts = sum(int(p.get("attempts") or 0) for p in probes)
    valid_sandboxes = len(probes) - invalid_probe_count
    confidence = "low" if total_attempts > 0 else "none"

    conditions: List[str] = []
    if isinstance(raw_report, Mapping):
        conditions = _normalize_str_list(raw_report.get("repro_conditions"), max_item_chars=512)
    if not conditions:
        conditions = [
            f"{p.get('dimension')}: 0/{p.get('attempts', 0)} reproduced"
            for p in probes
        ]

    guardrails: List[str] = [
        "Do not apply speculative patches; none of the 3 isolated branch sandboxes reproduced the failure.",
        f"Low-confidence diagnosis: increase `max_attempts` beyond {max_attempts} or inject stronger load/jitter/ordering seeds.",
        "Verify whether the failure depends on external CI environment, network latency, OS, clock skew, or non-cloned services.",
    ]
    if cold_start:
        guardrails.append(
            "Cold-start probe had no prior failing trajectory steps; supply concrete `failure_logs` to narrow the trigger."
        )
    if cleared_indices:
        guardrails.append(
            f"Trajectory omitted {len(cleared_indices)} CLEARED step(s) {list(cleared_indices)}; inspect transcript.jsonl for older stack traces."
        )
    if invalid_probe_count > 0:
        guardrails.append(
            f"{invalid_probe_count}/{len(probes)} sandbox probe(s) returned missing or malformed output; re-run those dimensions before drawing conclusions."
        )
    if isinstance(raw_report, Mapping):
        for note in _normalize_str_list(raw_report.get("follow_up_guardrails"), max_item_chars=512):
            if note not in guardrails:
                guardrails.append(note)

    mode_note = " (cold-start run)" if cold_start else ""
    summary = (
        f"Low-confidence honest diagnosis{mode_note}: none of the 3 isolated branch sandboxes reproduced "
        f"the failure across {total_attempts} recorded attempt(s) "
        f"({valid_sandboxes}/{len(probes)} sandbox probe(s) returned valid output; confidence={confidence}). "
        "Root cause remains unknown and no patch is recommended."
    )
    return (
        {
            "status": "not_reproduced",
            "primary_root_cause": "unknown",
            "deterministic_repro_command": "",
            "repro_conditions": conditions,
            "root_cause_summary": summary,
            "recommended_patch_diff": "",
            "affected_files": [],
            "follow_up_guardrails": guardrails,
        },
        confidence,
    )


def _enforce_honest_final_report(
    raw_report: Any,
    probes: Sequence[Mapping[str, Any]],
    verifications: Sequence[Mapping[str, Any]],
    invalid_probe_count: int,
    max_attempts: int,
    cold_start: bool,
    cleared_indices: Sequence[int],
) -> Tuple[Dict[str, Any], str, bool]:
    """Guarantee schema-valid, evidence-backed final reports without inflated confidence."""
    reproduced_probes = [p for p in probes if p.get("reproduced")]
    if not reproduced_probes:
        overridden = False
        if isinstance(raw_report, Mapping):
            raw_status = _safe_str(raw_report.get("status"), default="", max_chars=64)
            raw_cause = _safe_str(raw_report.get("primary_root_cause"), default="", max_chars=64)
            raw_cmd = _safe_str(raw_report.get("deterministic_repro_command"), default="", max_chars=1000)
            raw_patch = _safe_str(raw_report.get("recommended_patch_diff"), default="", max_chars=MAX_STR_CHARS)
            raw_files = _normalize_str_list(raw_report.get("affected_files"), max_item_chars=512)
            overridden = (
                raw_status != "not_reproduced"
                or raw_cause != "unknown"
                or bool(raw_cmd)
                or bool(raw_patch)
                or bool(raw_files)
            )
        else:
            overridden = True
        honest_report, confidence = _build_not_reproduced_report(
            probes=probes,
            invalid_probe_count=invalid_probe_count,
            max_attempts=max_attempts,
            cold_start=cold_start,
            cleared_indices=cleared_indices,
            raw_report=raw_report if isinstance(raw_report, Mapping) else None,
        )
        return honest_report, confidence, overridden

    overridden = not isinstance(raw_report, Mapping)
    src = raw_report if isinstance(raw_report, Mapping) else {}
    repro_dims = [str(p.get("dimension")) for p in reproduced_probes]
    expected_cause = "compound" if len(repro_dims) >= 2 else repro_dims[0]

    raw_status = _safe_str(src.get("status"), default="", max_chars=64)
    status = raw_status if raw_status in VALID_REPORT_STATUSES else "partial"
    if status != raw_status:
        overridden = True

    raw_cause = _safe_str(src.get("primary_root_cause"), default="", max_chars=64)
    primary_root_cause = raw_cause if raw_cause in VALID_ROOT_CAUSES else expected_cause
    if primary_root_cause == "unknown" or (len(repro_dims) >= 2 and primary_root_cause not in repro_dims and primary_root_cause != "compound"):
        primary_root_cause = expected_cause
        overridden = True

    recommended_patch_diff = _safe_str(src.get("recommended_patch_diff"), default="", max_chars=MAX_STR_CHARS)
    deterministic_repro_command = _safe_str(
        src.get("deterministic_repro_command"), default="", max_chars=1000
    )
    if not deterministic_repro_command:
        for p in reproduced_probes:
            cmd = _safe_str(p.get("repro_command"), default="", max_chars=1000)
            if cmd:
                deterministic_repro_command = cmd
                break

    if status == "not_reproduced":
        status = "partial"
        overridden = True
    if status == "isolated":
        has_any_patch = bool(recommended_patch_diff) or any(
            bool(_safe_str(p.get("proposed_patch_diff"), default="")) for p in reproduced_probes
        )
        all_verifications_failed = bool(verifications) and not any(v.get("verified") for v in verifications)
        if not has_any_patch or all_verifications_failed:
            status = "partial"
            overridden = True

    affected_files = _normalize_str_list(src.get("affected_files"), max_item_chars=512)
    if not affected_files:
        deduped: List[str] = []
        for p in reproduced_probes:
            for f in _normalize_str_list(p.get("affected_files"), max_item_chars=512):
                if f not in deduped:
                    deduped.append(f)
        affected_files = deduped

    repro_conditions = _normalize_str_list(src.get("repro_conditions"), max_item_chars=512)
    if not repro_conditions:
        repro_conditions = [
            f"{p.get('dimension')}: {p.get('failures', 0)}/{p.get('attempts', 0)} reproduced"
            for p in reproduced_probes
        ]

    root_cause_summary = _safe_str(src.get("root_cause_summary"), default="", max_chars=4000)
    if not root_cause_summary:
        root_cause_summary = (
            f"Reproduced by {len(repro_dims)}/{len(probes)} sandbox probe(s) ({', '.join(repro_dims)})."
        )

    follow_up_guardrails = _normalize_str_list(src.get("follow_up_guardrails"), max_item_chars=512)

    if any(v.get("verified") for v in verifications):
        confidence = "high"
    elif status == "isolated" and any(p.get("confidence") == "high" for p in reproduced_probes):
        confidence = "high"
    elif status == "isolated" or any(p.get("confidence") == "medium" for p in reproduced_probes):
        confidence = "medium"
    else:
        confidence = "low"

    return (
        {
            "status": status,
            "primary_root_cause": primary_root_cause,
            "deterministic_repro_command": deterministic_repro_command,
            "repro_conditions": repro_conditions,
            "root_cause_summary": root_cause_summary,
            "recommended_patch_diff": recommended_patch_diff,
            "affected_files": affected_files,
            "follow_up_guardrails": follow_up_guardrails,
        },
        confidence,
        overridden,
    )


def _build_extract_prompt(
    repo_root: str,
    samples: Sequence[Dict[str, Any]],
    explicit_test_cmd: str,
    explicit_suspect_tests: Sequence[str],
    cold_start: bool = False,
    cold_start_reason: str = "",
) -> str:
    payload = {
        "repo_root": repo_root,
        "cold_start": cold_start,
        "cold_start_reason": cold_start_reason,
        "explicit_test_command": explicit_test_cmd,
        "explicit_suspect_tests": list(explicit_suspect_tests),
        "failure_samples": list(samples),
    }
    return (
        "Extract flaky test failure signatures from the provided trajectory slices and inputs.\n"
        "Stay strictly read-only. Deduplicate identical stack traces or repeated assertions.\n"
        "If cold_start=true or explicit_test_command / explicit_suspect_tests are present, "
        "include them even when no prior failure matched and set flaky_detected=true without "
        "inventing stack traces. Set flaky_detected=false only if there is no plausible "
        "test failure or intermittency target to probe.\n"
        "Return JSON matching the required schema via finish.\n\n"
        "Context:\n"
        + _safe_json_dumps(payload)
    )


def _build_probe_prompt(
    repo_root: str,
    dimension: Mapping[str, str],
    signatures: Mapping[str, Any],
    max_attempts: int,
    cold_start: bool = False,
) -> str:
    bounded_attempts, _ = _safe_bounded_int(
        max_attempts,
        default=DEFAULT_PROBE_ATTEMPTS,
        minimum=MIN_PROBE_ATTEMPTS,
        maximum=MAX_PROBE_ATTEMPTS,
    )
    cold_start_note = (
        "This is a cold-start run with no prior failing trajectory step; probe the explicit "
        "target(s) actively and do not fabricate historical failure patterns.\n"
        if cold_start
        else ""
    )
    return (
        f"Isolate flaky test failures in `{repo_root}` for dimension: "
        f"{dimension['id']} ({dimension['label']}).\n"
        "You are running inside an ephemeral isolated `branch` workspace that will be deleted "
        "when this agent exits.\n"
        f"{cold_start_note}"
        f"Strategy: {dimension['strategy']}\n"
        f"Budget: run up to {bounded_attempts} focused reproduction attempts with explicit command "
        "timeouts. Never push commits or mutate shared remotes.\n"
        "If you craft a minimal root-cause fix inside this branch, verify it against your "
        "reproduction command and return the unified `git diff` via `proposed_patch_diff` in finish.\n"
        f"Set `dimension` to exactly `{dimension['id']}`. If this dimension cannot reproduce the "
        "failure, report `reproduced=false`, `confidence='none'`, and summarize what you ruled out.\n\n"
        "Extracted Failure Signatures:\n"
        + _safe_json_dumps(signatures)
    )


def _build_verify_prompt(
    repo_root: str,
    probe: Mapping[str, Any],
    verify_runs: int,
) -> str:
    bounded_runs, _ = _safe_bounded_int(
        verify_runs,
        default=DEFAULT_VERIFY_RUNS,
        minimum=1,
        maximum=MAX_VERIFY_RUNS,
    )
    return (
        f"Verify a candidate flaky-test patch in `{repo_root}` inside an ephemeral isolated "
        "`branch` workspace.\n"
        "1. Apply the unified diff below cleanly (if it fails to apply, set patch_applied=false "
        "and verified=false).\n"
        f"2. Run `{_safe_str(probe.get('repro_command'), default='')}` up to {bounded_runs} times with explicit timeouts.\n"
        "3. Never push commits or modify shared remotes. Return structured verification results "
        "via finish.\n\n"
        "Candidate Probe:\n"
        + _safe_json_dumps(
            {
                "dimension": probe.get("dimension"),
                "repro_command": probe.get("repro_command"),
                "deterministic_trigger": probe.get("deterministic_trigger"),
                "proposed_patch_diff": probe.get("proposed_patch_diff"),
            }
        )
    )


def _build_synthesis_prompt(
    repo_root: str,
    signatures: Mapping[str, Any],
    probes: Sequence[Mapping[str, Any]],
    verifications: Sequence[Mapping[str, Any]],
) -> str:
    return (
        f"Synthesize the final flaky-test isolation report for `{repo_root}`.\n"
        "Compare evidence across all three isolated branch probes and any sequential patch "
        "verifications. Do not invent reproduction rates or files not backed by probe evidence.\n"
        "- Set `status='isolated'` when at least one probe deterministically reproduces the failure "
        "with a root cause and actionable patch.\n"
        "- Set `status='partial'` when reproduction or root cause is inconclusive/incomplete.\n"
        "- Set `status='not_reproduced'` when none of the probes reproduced the failure; explicitly "
        "state low confidence, set `primary_root_cause='unknown'`, and leave patch/repro fields empty.\n"
        "- Set `primary_root_cause='compound'` if two or more distinct dimensions independently "
        "reproduced the failure; `'unknown'` if none did.\n"
        "Return JSON matching the required schema via finish.\n\n"
        "Signatures:\n"
        + _safe_json_dumps(signatures)
        + "\n\nProbe Results:\n"
        + _safe_json_dumps(list(probes))
        + "\n\nPatch Verifications:\n"
        + _safe_json_dumps(list(verifications))
    )


def _safe_int(value: Any, default: int, minimum: int = 1) -> int:
    parsed, _ = _safe_bounded_int(value, default=default, minimum=minimum, maximum=None)
    return parsed


async def run_workflow_main(
    primitives: Mapping[str, Any],
    wf_args: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    """Run the 3-phase flaky-test isolation workflow using injected primitives."""
    ops = _validate_primitives(primitives)
    agent_fn = ops["agent"]
    parallel_fn = ops["parallel"]
    pipeline_fn = ops["pipeline"]
    phase_fn = ops["phase"]
    log_fn = ops["log"]
    trajectory_fn = ops["trajectory"]

    cfg = dict(wf_args) if isinstance(wf_args, Mapping) else {}
    repo_root = _safe_str(cfg.get("repo_root"), default=".", max_chars=1024)
    explicit_test_cmd = _safe_str(cfg.get("test_command"), default="", max_chars=1024)
    explicit_suspect_tests = _normalize_str_list(cfg.get("suspect_tests"), max_item_chars=512)

    history_limit, hl_note = _safe_bounded_int(
        cfg.get("history_limit"), DEFAULT_HISTORY_LIMIT, 1, MAX_HISTORY_LIMIT
    )
    max_samples, ms_note = _safe_bounded_int(
        cfg.get("max_samples"), DEFAULT_MAX_SAMPLES, 1, MAX_SAMPLES
    )
    max_output_chars, mo_note = _safe_bounded_int(
        cfg.get("max_output_chars"), DEFAULT_MAX_OUTPUT_CHARS, MIN_OUTPUT_CHARS, MAX_OUTPUT_CHARS
    )
    max_attempts = _resolve_max_attempts(cfg, log_fn)
    verify_patches = _safe_bool(cfg.get("verify_patches", False), default=False)
    verify_runs, vr_note = _safe_bounded_int(
        cfg.get("verify_runs"), DEFAULT_VERIFY_RUNS, 1, MAX_VERIFY_RUNS
    )
    for key_name, note in (
        ("history_limit", hl_note),
        ("max_samples", ms_note),
        ("max_output_chars", mo_note),
        ("verify_runs", vr_note),
    ):
        if note:
            _safe_log(log_fn, f"Adjusted {key_name}: {note}.")

    explicit_logs = _normalize_str_list(
        cfg.get("failure_logs"),
        max_items=max_samples,
        max_item_chars=max_output_chars,
        keep_tail=True,
    )

    probe_model = _safe_str(cfg.get("probe_model"), default="flash", max_chars=128)
    synthesis_model = _safe_str(cfg.get("synthesis_model"), default="flash", max_chars=128)
    verify_model = _safe_str(cfg.get("verify_model"), default=probe_model, max_chars=128)

    _safe_phase(phase_fn, "Phase 1: Extract Flaky Failure Signatures")
    trajectory_unavailable = False
    raw_steps: Any = ()
    try:
        raw_steps = await _maybe_await(trajectory_fn(tools=["run_command"], last=history_limit))
    except Exception as exc:
        trajectory_unavailable = True
        raw_steps = ()
        _safe_log(
            log_fn,
            f"Trajectory lookup failed ({type(exc).__name__}); falling back to cold-start inputs.",
        )

    steps = raw_steps if _is_non_string_iterable(raw_steps) else ()
    samples, cleared_indices = _collect_failure_samples(
        steps=steps,
        explicit_logs=explicit_logs,
        max_samples=max_samples,
        max_output_chars=max_output_chars,
    )

    has_trajectory_failures = any(s.get("source") == "trajectory" for s in samples)
    has_explicit_targets = bool(explicit_test_cmd or explicit_suspect_tests)
    cold_start = not has_trajectory_failures
    cold_start_reason = ""
    if cold_start:
        if trajectory_unavailable:
            cold_start_reason = (
                "trajectory_unavailable_using_explicit_targets"
                if has_explicit_targets
                else ("trajectory_unavailable_using_failure_logs" if samples else "trajectory_unavailable")
            )
        elif cleared_indices and not samples:
            cold_start_reason = (
                "evicted_history_using_explicit_targets"
                if has_explicit_targets
                else "evicted_history_only"
            )
        elif has_explicit_targets and not samples:
            cold_start_reason = "no_prior_failure_steps_using_explicit_targets"
        elif samples:
            cold_start_reason = "no_prior_trajectory_failures_using_failure_logs"
        else:
            cold_start_reason = "no_failure_history_or_targets"

    if cleared_indices:
        _safe_log(
            log_fn,
            f"Skipped {len(cleared_indices)} evicted (CLEARED) trajectory step(s): "
            f"{cleared_indices}; consult transcript.jsonl if older logs are needed.",
        )

    if not samples and not has_explicit_targets:
        _safe_log(
            log_fn,
            f"No failing run_command outputs or target tests found ({cold_start_reason}); "
            "returning cold-start fallback report.",
        )
        cold_signatures = _build_cold_start_signatures(
            explicit_test_cmd="",
            explicit_suspect_tests=(),
            cold_start_reason=cold_start_reason,
            flaky_detected=False,
        )
        cold_report = _build_cold_start_report(
            cold_start_reason=cold_start_reason,
            cleared_indices=cleared_indices,
            max_attempts=max_attempts,
        )
        return {
            "status": "no_failures_detected",
            "repo_root": repo_root,
            "cold_start": True,
            "cold_start_reason": cold_start_reason,
            "effective_max_attempts": max_attempts,
            "diagnosis_confidence": "none",
            "honesty_guardrail_applied": False,
            "cleared_step_indices": cleared_indices,
            "failure_samples_count": 0,
            "signatures": cold_signatures,
            "probes": [],
            "verifications": [],
            "report": cold_report,
        }

    # Stateful investigator handle: only invoked via call syntax (never directly awaited).
    investigator: Any = None
    try:
        try:
            investigator = agent_fn(
                (
                    "You are a stateful flaky-test investigator. Track failure signatures across turns, "
                    "stay strictly read-only, cite only concrete evidence from inputs and probe results, "
                    "and always return valid JSON via finish."
                ),
                role="Flaky Test Investigator",
                type_name="research",
                workspace="inherit",
                model=synthesis_model,
            )
        except Exception as exc:
            investigator = None
            _safe_log(
                log_fn,
                f"Failed to initialize investigator handle ({type(exc).__name__}); using fallback logic.",
            )

        extract_prompt = _build_extract_prompt(
            repo_root=repo_root,
            samples=samples,
            explicit_test_cmd=explicit_test_cmd,
            explicit_suspect_tests=explicit_suspect_tests,
            cold_start=cold_start,
            cold_start_reason=cold_start_reason,
        )
        raw_signatures: Any = None
        if callable(investigator):
            try:
                raw_signatures = await _maybe_await(
                    investigator(extract_prompt, FAILURE_SIGNATURE_SCHEMA)
                )
            except Exception as exc:
                raw_signatures = None
                _safe_log(
                    log_fn,
                    f"Signature extraction failed ({type(exc).__name__}); applying fallback signature.",
                )
        else:
            _safe_log(log_fn, "Investigator handle unavailable; applying fallback signature.")

        signatures, sig_fallback = _normalize_signatures(
            raw_signatures=raw_signatures,
            explicit_test_cmd=explicit_test_cmd,
            explicit_suspect_tests=explicit_suspect_tests,
            samples=samples,
            cold_start=cold_start,
            cold_start_reason=cold_start_reason,
        )
        if sig_fallback:
            _safe_log(
                log_fn,
                f"Cold-start/fallback signatures synthesized ({cold_start_reason or 'extractor_fallback'}).",
            )

        if not signatures.get("flaky_detected"):
            _safe_log(log_fn, "No actionable flaky-test signature extracted; stopping early.")
            return {
                "status": "not_flaky",
                "repo_root": repo_root,
                "cold_start": cold_start,
                "cold_start_reason": cold_start_reason,
                "effective_max_attempts": max_attempts,
                "diagnosis_confidence": "none",
                "honesty_guardrail_applied": False,
                "cleared_step_indices": cleared_indices,
                "failure_samples_count": len(samples),
                "signatures": signatures,
                "probes": [],
                "verifications": [],
                "report": None,
            }

        _safe_log(
            log_fn,
            f"Extracted {len(signatures.get('error_signatures') or [])} failure signature(s) "
            f"across {len(signatures.get('suspect_tests') or [])} suspect test(s).",
        )

        _safe_phase(phase_fn, "Phase 2: Parallel Isolated Branch Probes")

        async def _empty_probe() -> None:
            return None

        def _launch_probe(dimension: Dict[str, str]) -> Any:
            try:
                return agent_fn(
                    _build_probe_prompt(
                        repo_root=repo_root,
                        dimension=dimension,
                        signatures=signatures,
                        max_attempts=max_attempts,
                        cold_start=cold_start,
                    ),
                    schema=PROBE_RESULT_SCHEMA,
                    role=dimension["role"],
                    type_name="self",
                    workspace="branch",
                    model=probe_model,
                )
            except Exception as exc:
                _safe_log(
                    log_fn,
                    f"Failed to launch probe [{dimension.get('id')}] ({type(exc).__name__}).",
                )
                return _empty_probe()

        raw_probes: Any = []
        try:
            raw_probes = await _maybe_await(parallel_fn(list(PROBE_DIMENSIONS), _launch_probe))
        except Exception as exc:
            raw_probes = []
            _safe_log(
                log_fn,
                f"Parallel probe execution failed ({type(exc).__name__}); marking sandboxes not reproduced.",
            )

        probes, invalid_probe_count = _normalize_probe_results(raw_probes)
        for probe in probes:
            _safe_log(
                log_fn,
                f"Probe [{probe['dimension']}] reproduced={probe['reproduced']} "
                f"rate={probe['repro_rate']} confidence={probe['confidence']}",
            )

        verifications: List[Dict[str, Any]] = []
        if verify_patches:
            candidates = [
                p
                for p in probes
                if p.get("reproduced")
                and str(p.get("proposed_patch_diff") or "").strip()
                and str(p.get("repro_command") or "").strip()
            ]
            if candidates:
                _safe_phase(phase_fn, "Phase 3a: Sequential Patch Verification")

                async def _empty_verification() -> None:
                    return None

                def _launch_verify(probe: Mapping[str, Any]) -> Any:
                    dim = _safe_str(probe.get("dimension"), default="unknown", max_chars=64)
                    try:
                        return agent_fn(
                            _build_verify_prompt(
                                repo_root=repo_root,
                                probe=probe,
                                verify_runs=verify_runs,
                            ),
                            schema=PATCH_VERIFICATION_SCHEMA,
                            role=f"Verify Patch ({dim})",
                            type_name="self",
                            workspace="branch",
                            model=verify_model,
                        )
                    except Exception as exc:
                        _safe_log(
                            log_fn,
                            f"Failed to launch verification [{dim}] ({type(exc).__name__}).",
                        )
                        return _empty_verification()

                raw_verifications: Any = []
                try:
                    raw_verifications = await _maybe_await(pipeline_fn(candidates, _launch_verify))
                except Exception as exc:
                    raw_verifications = []
                    _safe_log(
                        log_fn,
                        f"Patch verification pipeline failed ({type(exc).__name__}).",
                    )

                raw_ver_list = list(raw_verifications) if _is_non_string_iterable(raw_verifications) else []
                for idx, candidate in enumerate(candidates):
                    raw_ver = raw_ver_list[idx] if idx < len(raw_ver_list) else None
                    ver = _normalize_verification(raw_ver, str(candidate.get("dimension") or "unknown"))
                    verifications.append(ver)
                    _safe_log(
                        log_fn,
                        f"Verify [{ver['dimension']}] applied={ver['patch_applied']} "
                        f"verified={ver['verified']} "
                        f"failures={ver['failures_after_patch']}/{ver['runs_executed']}",
                    )

        _safe_phase(phase_fn, "Phase 3: Synthesize Deterministic Repro & Patch")
        synthesis_prompt = _build_synthesis_prompt(
            repo_root=repo_root,
            signatures=signatures,
            probes=probes,
            verifications=verifications,
        )
        raw_report: Any = None
        if callable(investigator):
            try:
                raw_report = await _maybe_await(investigator(synthesis_prompt, FINAL_REPORT_SCHEMA))
            except Exception as exc:
                raw_report = None
                _safe_log(
                    log_fn,
                    f"Synthesis call failed ({type(exc).__name__}); using deterministic fallback report.",
                )

        report, diagnosis_confidence, guardrail_applied = _enforce_honest_final_report(
            raw_report=raw_report,
            probes=probes,
            verifications=verifications,
            invalid_probe_count=invalid_probe_count,
            max_attempts=max_attempts,
            cold_start=cold_start,
            cleared_indices=cleared_indices,
        )
        if guardrail_applied:
            _safe_log(
                log_fn,
                f"Honesty guardrail normalized report: status={report['status']} "
                f"root_cause={report['primary_root_cause']} confidence={diagnosis_confidence}.",
            )
        _safe_log(
            log_fn,
            f"Isolation complete: status={report['status']} "
            f"root_cause={report['primary_root_cause']} confidence={diagnosis_confidence}",
        )

        return {
            "status": report["status"],
            "repo_root": repo_root,
            "cold_start": cold_start,
            "cold_start_reason": cold_start_reason,
            "effective_max_attempts": max_attempts,
            "diagnosis_confidence": diagnosis_confidence,
            "honesty_guardrail_applied": guardrail_applied,
            "cleared_step_indices": cleared_indices,
            "failure_samples_count": len(samples),
            "signatures": signatures,
            "probes": probes,
            "verifications": verifications,
            "report": report,
        }
    finally:
        if investigator is not None:
            del investigator


if "agent" in globals():
    _globals = globals()
    _runtime_primitives: Dict[str, Any] = {
        name: _globals[name] for name in REQUIRED_PRIMITIVES
    }
    _raw_args = _globals.get("args")
    _runtime_args: Dict[str, Any] = (
        dict(_raw_args) if isinstance(_raw_args, Mapping) else {}
    )
    if not _safe_str(_runtime_args.get("repo_root"), default=""):
        _workspaces = _globals.get("WORKSPACES")
        if isinstance(_workspaces, Sequence) and not isinstance(_workspaces, (str, bytes, bytearray, memoryview)) and len(_workspaces) > 0:
            _ws_candidate = _safe_str(_workspaces[0], default="", max_chars=1024)
            if _ws_candidate:
                _runtime_args["repo_root"] = _ws_candidate
    _result = await run_workflow_main(_runtime_primitives, _runtime_args)
    print(_safe_json_dumps(_result))
