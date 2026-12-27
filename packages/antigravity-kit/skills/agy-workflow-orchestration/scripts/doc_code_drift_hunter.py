"""Portable zero-drift documentation-to-code hunter workflow for `run_workflow`.

Self-contained single-file blueprint (no local imports required) that audits
declared contracts in ``README.md``, ``SKILL.md``, and ``docs/`` against real
source implementations and emits exact line-level correction patches.

Three-phase orchestration:
1. Phase 1 (``pipeline`` + stateful ``auditor`` handle): extract declared CLI
   flags, environment variables, file paths, and JSON fields in bounded doc
   batches, then normalize and deduplicate contracts in Python.
2. Phase 2 (``parallel`` + single-shot ``flash`` verifiers): fan out read-only
   verifier agents across bounded contract batches to compare each contract
   against source code implementations.
3. Phase 3 (``pipeline`` + same stateful ``auditor`` handle): generate exact
   drifted line ranges and replacement patches for confirmed mismatches, then
   release the handle with ``del``.

Example invocation via Antigravity ``run_workflow``:
    run_workflow(
        ScriptPath="packages/antigravity-kit/skills/agy-workflow-orchestration/scripts/doc_code_drift_hunter.py",
        Description="Audit documentation contracts against source code",
        Args={
            "repo_root": "/path/to/repo",
            "doc_paths": ["README.md", "docs/cli.md"],
            "source_roots": ["src", "scripts"],
            "verifier_model": "flash",
            "include_trajectory": False,
        },
    )

Mock injection contract for unit tests (compile with
``ast.PyCF_ALLOW_TOP_LEVEL_AWAIT``):
    Call ``await run_workflow_main(primitives, wf_args)`` with a dict providing
    ``agent``, ``parallel``, ``pipeline``, ``phase``, ``log``, and ``trajectory``.
    The same ``agent`` handle is never both awaited directly and called across
    turns: the stateful ``auditor`` handle is only called via
    ``await auditor(prompt, schema=...)`` and released via ``del auditor``,
    while Phase 2 verifier handles are single-shot ``await agent(...)`` values
    passed to ``parallel``.
"""

import json
import math
import os
import re
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Set, Tuple

REQUIRED_PRIMITIVES = ("agent", "parallel", "pipeline", "phase", "log", "trajectory")
ALLOWED_MODELS = ("flash_lite", "flash", "pro", "inherit")
CONTRACT_KINDS = ("cli_flag", "env_var", "file_path", "json_field")
VERIFICATION_STATUSES = ("verified", "drifted", "missing_in_code", "ambiguous")
CONFIDENCE_LEVELS = ("high", "medium", "low")
DEFAULT_DOC_BATCH_SIZE = 5
DEFAULT_VERIFY_BATCH_SIZE = 8
DEFAULT_PATCH_BATCH_SIZE = 12
DEFAULT_MAX_DOC_FILES = 40
DEFAULT_MAX_CONTRACTS = 120
DEFAULT_MAX_PARALLEL_BATCHES = 16
DEFAULT_MAX_CONCURRENT_VERIFIERS = 4
HARD_MAX_DOC_FILES = 200
HARD_MAX_DOC_BATCH_SIZE = 20
HARD_MAX_VERIFY_BATCH_SIZE = 25
HARD_MAX_PATCH_BATCH_SIZE = 25
HARD_MAX_PATCH_BATCHES = 16
HARD_MAX_CONTRACTS = 200
HARD_MAX_PARALLEL_BATCHES = 16
HARD_MAX_CONCURRENT_VERIFIERS = 8
HARD_MAX_TRAJECTORY_LAST = 100
HARD_MAX_TRAJECTORY_HINTS = 20
HARD_MAX_HINT_CHARS = 2000
MAX_DOC_SCAN_BYTES = 2 * 1024 * 1024
MAX_SYMBOL_CHARS = 256
MAX_TEXT_CHARS = 2000
MAX_PATCH_TEXT_CHARS = 16000
MAX_LINE_NUMBER = 10_000_000

_FENCE_OPEN_RE = re.compile(r"^[ ]{0,3}(`{3,}|~{3,})(.*)$")
_URL_SPAN_RE = re.compile(
    r"(?:[a-z][a-z0-9+.\-]*://[^\s<>'\"`)\]}]+|mailto:[^\s<>'\"`)\]}]+)",
    re.IGNORECASE,
)
_URL_PREFIX_RE = re.compile(
    r"^(?:https?|ftps?|wss?|mailto|file|data|ssh)://|^mailto:|^git@",
    re.IGNORECASE,
)
_EXAMPLE_HOST_RE = re.compile(
    r"(?:^|[/@.:])(?:"
    r"example\.(?:com|org|net)|"
    r"[a-z0-9\-]+\.example\.(?:com|org|net)|"
    r"[a-z0-9\-]+\.(?:example|test|invalid|localhost)|"
    r"your[-_](?:domain|host|server|org|api|tenant)(?:\.[a-z0-9\-]+)*|"
    r"mydomain\.[a-z0-9\-]+|"
    r"placeholder\.[a-z0-9\-]+|"
    r"foo\.bar|"
    r"domain\.tld|"
    r"localhost(?::\d+)?|"
    r"127\.0\.0\.1(?::\d+)?|"
    r"0\.0\.0\.0(?::\d+)?|"
    r"(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}(?::\d+)?"
    r")(?:$|[/:?#\s])",
    re.IGNORECASE,
)
_ANGLE_PLACEHOLDER_RE = re.compile(r"<[A-Za-z_][A-Za-z0-9_.:/\- ]*>|<>")
_DOUBLE_BRACE_PLACEHOLDER_RE = re.compile(r"\{\{[^{}]{1,64}\}\}")
_DOLLAR_BRACE_PLACEHOLDER_RE = re.compile(r"\$\{[A-Za-z_][A-Za-z0-9_.:/\-]*\}")
_SINGLE_BRACE_PLACEHOLDER_RE = re.compile(r"\{[A-Za-z_][A-Za-z0-9_.\-]*\}")
_BRACKET_PLACEHOLDER_RE = re.compile(
    r"\[(?:your[-_][^\]]{1,40}|id|user[-_]?id|token|api[-_]?key|secret|key|path|file|name|env|placeholder|example|slug|uuid|org|repo|project|host|domain|url|port)\]",
    re.IGNORECASE,
)
_PATH_PLACEHOLDER_RE = re.compile(
    r"(?:^|/)(?:path/to|your/path|your[-_](?:repo|project|dir|directory|config))(?:/|$)",
    re.IGNORECASE,
)
_YOUR_TOKEN_RE = re.compile(
    r"\byour[-_](?:api[-_]?key|token|secret|password|key|id|domain|host|url|org|repo|project|bucket|endpoint|tenant|user|email|path|name)\b",
    re.IGNORECASE,
)
_PURE_PUNCT_OR_ELLIPSIS_RE = re.compile(r"^[\s.\-_/\\:;,`'\"]+$|^…+$")
_GENERIC_PLACEHOLDER_SYMBOLS = frozenset(
    {
        "example",
        "sample",
        "placeholder",
        "changeme",
        "replace_me",
        "replace-me",
        "tbd",
        "todo",
        "n/a",
        "none",
        "foo",
        "bar",
        "baz",
        "dummy",
        "xxx",
        "your_api_key",
        "your-api-key",
        "your_token",
        "your-token",
        "my_token",
        "my-token",
        "example_token",
        "example_key",
        "example_url",
    }
)
IGNORED_DIRS = frozenset(
    {
        ".git",
        ".hg",
        ".svn",
        "node_modules",
        ".venv",
        "venv",
        "__pycache__",
        ".mypy_cache",
        ".pytest_cache",
        "dist",
        "build",
        "target",
        "coverage",
    }
)

EXTRACTION_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "contracts": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": list(CONTRACT_KINDS)},
                    "symbol": {"type": "string"},
                    "doc_file": {"type": "string"},
                    "doc_line": {"type": "integer", "minimum": 1},
                    "declared_claim": {"type": "string"},
                    "excerpt": {"type": "string"},
                },
                "required": [
                    "kind",
                    "symbol",
                    "doc_file",
                    "doc_line",
                    "declared_claim",
                    "excerpt",
                ],
                "additionalProperties": False,
            },
        },
        "skipped_notes": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["contracts", "skipped_notes"],
    "additionalProperties": False,
}

VERIFICATION_BATCH_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "results": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "contract_id": {"type": "string"},
                    "status": {"type": "string", "enum": list(VERIFICATION_STATUSES)},
                    "evidence_file": {"type": "string"},
                    "evidence_line": {"type": "integer", "minimum": 0},
                    "actual_behavior": {"type": "string"},
                    "mismatch_summary": {"type": "string"},
                    "confidence": {"type": "string", "enum": list(CONFIDENCE_LEVELS)},
                },
                "required": [
                    "contract_id",
                    "status",
                    "evidence_file",
                    "evidence_line",
                    "actual_behavior",
                    "mismatch_summary",
                    "confidence",
                ],
                "additionalProperties": False,
            },
        }
    },
    "required": ["results"],
    "additionalProperties": False,
}

PATCH_PLAN_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "patches": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "contract_id": {"type": "string"},
                    "doc_file": {"type": "string"},
                    "start_line": {"type": "integer", "minimum": 1},
                    "end_line": {"type": "integer", "minimum": 1},
                    "original_snippet": {"type": "string"},
                    "replacement_snippet": {"type": "string"},
                    "unified_diff": {"type": "string"},
                    "rationale": {"type": "string"},
                },
                "required": [
                    "contract_id",
                    "doc_file",
                    "start_line",
                    "end_line",
                    "original_snippet",
                    "replacement_snippet",
                    "unified_diff",
                    "rationale",
                ],
                "additionalProperties": False,
            },
        },
        "unpatchable_ids": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["patches", "unpatchable_ids"],
    "additionalProperties": False,
}


def _require_primitives(primitives: Dict[str, Any]) -> Dict[str, Callable[..., Any]]:
    """Validate and extract required workflow runtime primitives."""
    if not isinstance(primitives, dict):
        raise ValueError("primitives must be a dict containing run_workflow globals.")
    missing = [name for name in REQUIRED_PRIMITIVES if name not in primitives or not callable(primitives[name])]
    if missing:
        raise ValueError("Missing or non-callable workflow primitives: " + ", ".join(missing))
    return {name: primitives[name] for name in REQUIRED_PRIMITIVES}


def _safe_int(
    raw: Any,
    default: int,
    minimum: int = 0,
    maximum: int = MAX_LINE_NUMBER,
) -> int:
    """Coerce a potentially malformed value into a bounded integer."""
    if isinstance(raw, bool) or raw is None:
        return default
    if isinstance(raw, float) and not math.isfinite(raw):
        return default
    try:
        value = int(raw)
    except (TypeError, ValueError, OverflowError):
        return default
    if value < minimum:
        return minimum
    if value > maximum:
        return maximum
    return value


def _safe_text(raw: Any, max_chars: int = MAX_TEXT_CHARS, strip: bool = True) -> str:
    """Safely extract bounded text without coercing arbitrary containers."""
    if isinstance(raw, str):
        text = raw.replace("\x00", "")
    elif isinstance(raw, (int, float)) and not isinstance(raw, bool):
        if isinstance(raw, float) and not math.isfinite(raw):
            return ""
        text = str(raw)
    else:
        return ""
    if strip:
        text = text.strip()
    if len(text) > max_chars:
        return text[:max_chars]
    return text


def _positive_int(
    wf_args: Dict[str, Any],
    key: str,
    default: int,
    max_value: Optional[int] = None,
    log: Optional[Callable[..., Any]] = None,
) -> int:
    """Parse a positive integer workflow argument with strict validation and hard ceiling."""
    raw = wf_args.get(key, default)
    if raw is None:
        return min(default, max_value) if max_value is not None else default
    if isinstance(raw, bool):
        raise ValueError(f"wf_args['{key}'] must be a positive integer, got bool.")
    if isinstance(raw, float) and not math.isfinite(raw):
        raise ValueError(f"wf_args['{key}'] must be a finite positive integer, got {raw!r}.")
    try:
        value = int(raw)
    except (TypeError, ValueError, OverflowError) as exc:
        raise ValueError(f"wf_args['{key}'] must be a positive integer, got {raw!r}.") from exc
    if value <= 0:
        raise ValueError(f"wf_args['{key}'] must be >= 1, got {value}.")
    if max_value is not None and value > max_value:
        if log is not None:
            log(f"Capping wf_args['{key}'] from {value} to hard limit {max_value}.")
        return max_value
    return value


def _validate_model(wf_args: Dict[str, Any], key: str, default: str) -> str:
    """Validate an agent model tier name."""
    raw = wf_args.get(key)
    model = (raw.strip() if isinstance(raw, str) else "") or default
    if raw is not None and not isinstance(raw, str):
        model = str(raw).strip() or default
    if model not in ALLOWED_MODELS:
        allowed = ", ".join(ALLOWED_MODELS)
        raise ValueError(f"Invalid wf_args['{key}']: {model!r}. Expected one of: {allowed}.")
    return model


def _normalize_relpath(repo_root: Path, candidate: Path) -> Optional[str]:
    """Return a POSIX path relative to ``repo_root``, or ``None`` if outside/invalid."""
    try:
        rel = candidate.resolve().relative_to(repo_root.resolve())
    except (OSError, ValueError):
        return None
    posix = rel.as_posix()
    if "\x00" in posix:
        return None
    return posix


def _to_posix_rel(raw_path: Any) -> str:
    """Normalize a model-emitted relative path string, rejecting unsafe or URL paths."""
    if not isinstance(raw_path, str) or "\x00" in raw_path:
        return ""
    cleaned = raw_path.strip().replace("\\", "/")
    if not cleaned or _URL_PREFIX_RE.match(cleaned):
        return ""
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    if not cleaned or cleaned.startswith("/") or re.match(r"^[A-Za-z]:/", cleaned):
        return ""
    parts = [part for part in cleaned.split("/") if part and part != "."]
    if not parts or any(part == ".." for part in parts):
        return ""
    return "/".join(parts)


def _chunk(items: Sequence[Any], size: int) -> List[List[Any]]:
    """Split a sequence into fixed-size non-empty lists."""
    safe_size = max(1, size)
    return [list(items[idx : idx + safe_size]) for idx in range(0, len(items), safe_size)]


def _normalize_string_list(raw: Any) -> List[str]:
    """Normalize an optional list of path/label strings, dropping blanks and invalid items."""
    if not isinstance(raw, (list, tuple)):
        return []
    result: List[str] = []
    seen: Set[str] = set()
    for item in raw:
        if not isinstance(item, (str, Path)):
            continue
        text = str(item).strip()
        if not text or "\x00" in text:
            continue
        if text not in seen:
            seen.add(text)
            result.append(text)
    return result


def _is_example_or_placeholder_url(url_text: str) -> bool:
    """Return True if a URL string uses an example/reserved host or placeholder token."""
    return bool(
        _EXAMPLE_HOST_RE.search(url_text)
        or _ANGLE_PLACEHOLDER_RE.search(url_text)
        or _DOUBLE_BRACE_PLACEHOLDER_RE.search(url_text)
        or _DOLLAR_BRACE_PLACEHOLDER_RE.search(url_text)
        or _SINGLE_BRACE_PLACEHOLDER_RE.search(url_text)
        or _YOUR_TOKEN_RE.search(url_text)
    )


def _symbol_inside_url_spans(symbol: str, text: str) -> Tuple[bool, bool]:
    """Check whether every match of ``symbol`` in ``text`` falls inside URL spans.

    Returns ``(only_in_urls, touches_example_url)``.
    """
    if not symbol or not text:
        return False, False
    url_spans = [(m.start(), m.end(), m.group(0)) for m in _URL_SPAN_RE.finditer(text)]
    if not url_spans:
        return False, False
    pos = text.find(symbol)
    if pos < 0:
        return False, False
    found_any = False
    touches_example = False
    while pos >= 0:
        found_any = True
        end = pos + len(symbol)
        containing = [span for span in url_spans if span[0] <= pos and end <= span[1]]
        if not containing:
            return False, touches_example
        if any(_is_example_or_placeholder_url(span[2]) for span in containing):
            touches_example = True
        pos = text.find(symbol, pos + 1)
    return found_any, touches_example


def _build_doc_context(repo_root: Path, rel_path: str) -> Dict[str, Any]:
    """Read bounded doc lines and detect fenced code block line numbers."""
    try:
        resolved_root = repo_root.resolve()
        target = (resolved_root / rel_path).resolve()
        if _normalize_relpath(resolved_root, target) is None or not target.is_file():
            return {"is_empty": True, "line_count": 0, "lines": [], "code_fence_lines": set()}
        with target.open("rb") as fh:
            raw = fh.read(MAX_DOC_SCAN_BYTES)
    except (OSError, ValueError):
        return {"is_empty": True, "line_count": 0, "lines": [], "code_fence_lines": set()}

    text = raw.decode("utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n").replace("\x00", "")
    if not text.strip():
        return {"is_empty": True, "line_count": 0, "lines": [], "code_fence_lines": set()}

    raw_lines = text.split("\n")
    lines: List[str] = []
    code_fence_lines: Set[int] = set()
    fence_char = ""
    fence_len = 0

    for idx, line in enumerate(raw_lines, start=1):
        lines.append(line[:MAX_TEXT_CHARS])
        if fence_char:
            code_fence_lines.add(idx)
            stripped = line.lstrip(" ")
            leading_spaces = len(line) - len(stripped)
            if leading_spaces <= 3 and stripped.startswith(fence_char * fence_len):
                rest = stripped[fence_len:].lstrip(fence_char)
                if not rest.strip(" \t"):
                    fence_char = ""
                    fence_len = 0
        else:
            match = _FENCE_OPEN_RE.match(line)
            if match:
                marker, info = match.group(1), match.group(2)
                if not (marker[0] == "`" and "`" in info):
                    fence_char = marker[0]
                    fence_len = len(marker)
                    code_fence_lines.add(idx)

    return {
        "is_empty": False,
        "line_count": len(lines),
        "lines": lines,
        "code_fence_lines": code_fence_lines,
    }


def _classify_false_positive(
    kind: str,
    symbol: str,
    excerpt: str,
    doc_line_text: str = "",
    in_code_fence: bool = False,
) -> Optional[str]:
    """Return a filter reason if a contract candidate is a placeholder or fake URL."""
    if not symbol or "\n" in symbol or "\r" in symbol or "\x00" in symbol:
        return "invalid_symbol"
    if len(symbol) > MAX_SYMBOL_CHARS:
        return "oversized_symbol"
    if _PURE_PUNCT_OR_ELLIPSIS_RE.match(symbol):
        return "punctuation_or_ellipsis"

    lowered = symbol.lower()
    bare = lowered.lstrip("-.").strip()
    if bare in _GENERIC_PLACEHOLDER_SYMBOLS or lowered in _GENERIC_PLACEHOLDER_SYMBOLS:
        return "generic_placeholder"

    if (
        _ANGLE_PLACEHOLDER_RE.search(symbol)
        or _DOUBLE_BRACE_PLACEHOLDER_RE.search(symbol)
        or _DOLLAR_BRACE_PLACEHOLDER_RE.search(symbol)
        or _SINGLE_BRACE_PLACEHOLDER_RE.search(symbol)
        or _BRACKET_PLACEHOLDER_RE.search(symbol)
        or _PATH_PLACEHOLDER_RE.search(symbol)
        or _YOUR_TOKEN_RE.search(symbol)
    ):
        return "placeholder_token"

    if _URL_PREFIX_RE.match(symbol):
        if kind == "file_path":
            return "url_as_file_path"
        if _is_example_or_placeholder_url(symbol):
            return "example_url"

    if _EXAMPLE_HOST_RE.search(symbol):
        if kind == "file_path" or "." in symbol or ":" in symbol or "/" in symbol:
            return "example_host"

    combined_context = doc_line_text or excerpt
    if combined_context:
        only_in_urls, touches_example = _symbol_inside_url_spans(symbol, combined_context)
        if only_in_urls and (kind == "file_path" or touches_example or in_code_fence):
            return "code_block_example_url_fragment" if in_code_fence else "url_fragment"

    if excerpt and excerpt != combined_context:
        only_in_urls, touches_example = _symbol_inside_url_spans(symbol, excerpt)
        if only_in_urls and (kind == "file_path" or touches_example or in_code_fence):
            return "code_block_example_url_fragment" if in_code_fence else "url_fragment"

    return None


def discover_doc_files(
    repo_root: Path,
    explicit_doc_paths: Optional[Sequence[str]],
    max_doc_files: int,
    include_nested_skills: bool,
    log: Callable[..., Any],
) -> Tuple[List[str], int]:
    """Discover documentation files to audit inside ``repo_root``.

    Returns ``(selected_relative_paths, truncated_doc_count)``.
    """
    resolved_root = repo_root.resolve()
    candidates: List[str] = []
    seen: Set[str] = set()

    def _add(path_obj: Path) -> None:
        try:
            if not path_obj.is_file():
                return
        except OSError:
            return
        rel = _normalize_relpath(resolved_root, path_obj)
        if rel and rel not in seen:
            seen.add(rel)
            candidates.append(rel)

    if explicit_doc_paths:
        for raw in explicit_doc_paths:
            if not isinstance(raw, str) or "\x00" in raw:
                continue
            cleaned = raw.strip().replace("\\", "/")
            if not cleaned or _URL_PREFIX_RE.match(cleaned):
                continue
            try:
                target = (resolved_root / cleaned).resolve()
            except (OSError, ValueError):
                log(f"Skipping invalid doc_paths entry: {raw}")
                continue
            rel = _normalize_relpath(resolved_root, target)
            if rel is None:
                log(f"Skipping doc_paths entry outside repo_root: {raw}")
                continue
            try:
                if not target.is_file():
                    log(f"Skipping missing doc_paths entry: {rel}")
                    continue
            except OSError:
                log(f"Skipping unreadable doc_paths entry: {rel}")
                continue
            _add(target)
    else:
        for root_doc in ("README.md", "SKILL.md"):
            _add(resolved_root / root_doc)

        docs_dir = resolved_root / "docs"
        try:
            has_docs_dir = docs_dir.is_dir()
        except OSError:
            has_docs_dir = False
        if has_docs_dir:
            for dirpath, dirnames, filenames in os.walk(docs_dir, onerror=lambda _err: None):
                dirnames[:] = sorted(d for d in dirnames if d not in IGNORED_DIRS)
                for filename in sorted(filenames):
                    if filename.lower().endswith(".md"):
                        _add(Path(dirpath) / filename)

        if include_nested_skills:
            for dirpath, dirnames, filenames in os.walk(resolved_root, onerror=lambda _err: None):
                dirnames[:] = sorted(d for d in dirnames if d not in IGNORED_DIRS)
                for filename in sorted(filenames):
                    if filename == "SKILL.md":
                        _add(Path(dirpath) / filename)

    candidates.sort()
    truncated = max(0, len(candidates) - max_doc_files)
    if truncated > 0:
        log(f"Capping discovered doc files to {max_doc_files} (truncated {truncated}).")
        candidates = candidates[:max_doc_files]
    return candidates, truncated


def normalize_and_dedupe_contracts(
    extraction_batches: Any,
    max_contracts: int,
    doc_contexts: Optional[Dict[str, Dict[str, Any]]] = None,
    allowed_doc_files: Optional[Set[str]] = None,
    stats: Optional[Dict[str, Any]] = None,
) -> Tuple[List[Dict[str, Any]], int, int]:
    """Filter placeholders, normalize, deduplicate, assign stable IDs, and cap contracts.

    Returns ``(selected_contracts, raw_valid_count, truncated_count)``.
    """
    raw_valid = 0
    filtered_count = 0
    invalid_count = 0
    filtered_reasons: Dict[str, int] = {}
    seen_keys: Set[Tuple[str, str, str, int]] = set()
    unique: List[Dict[str, Any]] = []
    safe_cap = max(1, min(_safe_int(max_contracts, DEFAULT_MAX_CONTRACTS, 1, HARD_MAX_CONTRACTS), HARD_MAX_CONTRACTS))

    if isinstance(extraction_batches, (list, tuple)):
        for batch in extraction_batches:
            if not isinstance(batch, dict):
                invalid_count += 1
                continue
            items = batch.get("contracts")
            if not isinstance(items, (list, tuple)):
                if items is not None:
                    invalid_count += 1
                continue
            for item in items:
                if not isinstance(item, dict):
                    invalid_count += 1
                    continue
                raw_kind = item.get("kind")
                raw_symbol = item.get("symbol")
                raw_doc_file = item.get("doc_file")
                if not isinstance(raw_kind, str) or not isinstance(raw_symbol, str) or not isinstance(raw_doc_file, str):
                    invalid_count += 1
                    continue
                kind = raw_kind.strip()
                symbol = raw_symbol.strip()
                doc_file = _to_posix_rel(raw_doc_file)
                if kind not in CONTRACT_KINDS or not symbol or not doc_file:
                    invalid_count += 1
                    continue
                if allowed_doc_files is not None and doc_file not in allowed_doc_files:
                    filtered_count += 1
                    filtered_reasons["out_of_scope_doc"] = filtered_reasons.get("out_of_scope_doc", 0) + 1
                    continue

                ctx = (doc_contexts or {}).get(doc_file)
                line_count = int(ctx.get("line_count", 0)) if isinstance(ctx, dict) else 0
                max_line = line_count if line_count > 0 else MAX_LINE_NUMBER
                doc_line = _safe_int(item.get("doc_line"), default=1, minimum=1, maximum=max_line)
                declared_claim = _safe_text(item.get("declared_claim"), max_chars=MAX_TEXT_CHARS)
                excerpt = _safe_text(item.get("excerpt"), max_chars=MAX_TEXT_CHARS)

                doc_line_text = ""
                in_code_fence = False
                if isinstance(ctx, dict):
                    lines = ctx.get("lines") or []
                    if 1 <= doc_line <= len(lines):
                        doc_line_text = lines[doc_line - 1]
                    code_lines = ctx.get("code_fence_lines") or set()
                    in_code_fence = doc_line in code_lines

                fp_reason = _classify_false_positive(
                    kind=kind,
                    symbol=symbol,
                    excerpt=excerpt,
                    doc_line_text=doc_line_text,
                    in_code_fence=in_code_fence,
                )
                if fp_reason is not None:
                    filtered_count += 1
                    filtered_reasons[fp_reason] = filtered_reasons.get(fp_reason, 0) + 1
                    continue

                raw_valid += 1
                dedupe_key = (kind, symbol, doc_file, doc_line)
                if dedupe_key in seen_keys:
                    continue
                seen_keys.add(dedupe_key)
                unique.append(
                    {
                        "kind": kind,
                        "symbol": symbol,
                        "doc_file": doc_file,
                        "doc_line": doc_line,
                        "declared_claim": declared_claim,
                        "excerpt": excerpt,
                    }
                )
    elif extraction_batches is not None:
        invalid_count += 1

    unique.sort(key=lambda c: (c["doc_file"], c["doc_line"], c["kind"], c["symbol"]))
    truncated = max(0, len(unique) - safe_cap)
    selected = unique[:safe_cap]
    for idx, contract in enumerate(selected, start=1):
        contract["contract_id"] = f"C{idx:04d}"

    if isinstance(stats, dict):
        stats["filtered_count"] = filtered_count
        stats["invalid_count"] = invalid_count
        stats["filtered_reasons"] = filtered_reasons
    return selected, raw_valid, truncated


def reconcile_verifications(
    dispatched_contracts: Sequence[Dict[str, Any]],
    verification_batches: Any,
) -> List[Dict[str, Any]]:
    """Merge verifier outputs back onto original contracts without silent drops."""
    by_id: Dict[str, Dict[str, Any]] = {}
    if isinstance(verification_batches, (list, tuple)):
        for batch in verification_batches:
            if not isinstance(batch, dict):
                continue
            results = batch.get("results")
            if not isinstance(results, (list, tuple)):
                continue
            for res in results:
                if not isinstance(res, dict):
                    continue
                raw_cid = res.get("contract_id")
                cid = raw_cid.strip() if isinstance(raw_cid, str) else ""
                if cid and cid not in by_id:
                    by_id[cid] = res

    merged: List[Dict[str, Any]] = []
    for contract in dispatched_contracts:
        cid = contract["contract_id"]
        raw = by_id.get(cid)
        if raw is None:
            merged.append(
                {
                    **contract,
                    "status": "ambiguous",
                    "evidence_file": "",
                    "evidence_line": 0,
                    "actual_behavior": "",
                    "mismatch_summary": "Verifier did not return a result for this contract.",
                    "confidence": "low",
                }
            )
            continue

        raw_status = raw.get("status")
        status = raw_status.strip() if isinstance(raw_status, str) else "ambiguous"
        if status not in VERIFICATION_STATUSES:
            status = "ambiguous"
        raw_confidence = raw.get("confidence")
        confidence = raw_confidence.strip() if isinstance(raw_confidence, str) else "low"
        if confidence not in CONFIDENCE_LEVELS:
            confidence = "low"
        evidence_line = _safe_int(raw.get("evidence_line"), default=0, minimum=0, maximum=MAX_LINE_NUMBER)

        merged.append(
            {
                **contract,
                "status": status,
                "evidence_file": _to_posix_rel(raw.get("evidence_file")),
                "evidence_line": evidence_line,
                "actual_behavior": _safe_text(raw.get("actual_behavior"), max_chars=MAX_TEXT_CHARS),
                "mismatch_summary": _safe_text(raw.get("mismatch_summary"), max_chars=MAX_TEXT_CHARS),
                "confidence": confidence,
            }
        )
    return merged


def merge_patch_plans(
    drifted_items: Sequence[Dict[str, Any]],
    patch_batches: Any,
    allowed_doc_files: Optional[Set[str]] = None,
) -> Tuple[List[Dict[str, Any]], List[str], List[str]]:
    """Deduplicate patches and report unpatchable or uncovered drift IDs."""
    valid_ids = {item["contract_id"] for item in drifted_items}
    seen_patches: Set[Tuple[str, int, int, str]] = set()
    covered_ids: Set[str] = set()
    unpatchable_ids: Set[str] = set()
    patches: List[Dict[str, Any]] = []

    if isinstance(patch_batches, (list, tuple)):
        for batch in patch_batches:
            if not isinstance(batch, dict):
                continue
            raw_unpatchables = batch.get("unpatchable_ids")
            if isinstance(raw_unpatchables, (list, tuple)):
                for raw_unpatchable in raw_unpatchables:
                    if not isinstance(raw_unpatchable, str):
                        continue
                    uid = raw_unpatchable.strip()
                    if uid in valid_ids:
                        unpatchable_ids.add(uid)
            raw_patches = batch.get("patches")
            if not isinstance(raw_patches, (list, tuple)):
                continue
            for patch in raw_patches:
                if not isinstance(patch, dict):
                    continue
                raw_cid = patch.get("contract_id")
                cid = raw_cid.strip() if isinstance(raw_cid, str) else ""
                doc_file = _to_posix_rel(patch.get("doc_file"))
                if not doc_file:
                    continue
                if allowed_doc_files is not None and doc_file not in allowed_doc_files:
                    continue
                start_line = _safe_int(patch.get("start_line"), default=1, minimum=1, maximum=MAX_LINE_NUMBER)
                end_line = _safe_int(patch.get("end_line"), default=start_line, minimum=start_line, maximum=MAX_LINE_NUMBER)
                replacement = _safe_text(patch.get("replacement_snippet"), max_chars=MAX_PATCH_TEXT_CHARS, strip=False)
                patch_key = (doc_file, start_line, end_line, replacement)
                if patch_key in seen_patches:
                    if cid in valid_ids:
                        covered_ids.add(cid)
                    continue
                seen_patches.add(patch_key)
                if cid in valid_ids:
                    covered_ids.add(cid)
                patches.append(
                    {
                        "contract_id": cid,
                        "doc_file": doc_file,
                        "start_line": start_line,
                        "end_line": end_line,
                        "original_snippet": _safe_text(patch.get("original_snippet"), max_chars=MAX_PATCH_TEXT_CHARS, strip=False),
                        "replacement_snippet": replacement,
                        "unified_diff": _safe_text(patch.get("unified_diff"), max_chars=MAX_PATCH_TEXT_CHARS, strip=False),
                        "rationale": _safe_text(patch.get("rationale"), max_chars=MAX_TEXT_CHARS),
                    }
                )

    patches.sort(key=lambda p: (p["doc_file"], p["start_line"], p["end_line"], p["contract_id"]))
    unpatchable = sorted(unpatchable_ids - covered_ids)
    uncovered = sorted(cid for cid in valid_ids if cid not in covered_ids and cid not in unpatchable_ids)
    return patches, unpatchable, uncovered


def _build_extraction_prompt(
    repo_root: str,
    doc_batch: Sequence[str],
    source_roots: Sequence[str],
    trajectory_hints: Sequence[str],
) -> str:
    docs_block = "\n".join(f"- `{p}`" for p in doc_batch)
    source_hint = (
        ", ".join(f"`{s}`" for s in source_roots)
        if source_roots
        else "the repository source files"
    )
    hints_block = ""
    if trajectory_hints:
        hints_lines = "\n".join(f"- {h}" for h in trajectory_hints)
        hints_block = f"\nRecent error hints from earlier steps (context only):\n{hints_lines}\n"
    return (
        f"Extract declared documentation contracts from `{repo_root}` (READ-ONLY).\n"
        f"Target documentation files in this batch:\n{docs_block}\n"
        f"Primary implementation scope hint: {source_hint}.\n"
        f"{hints_block}\n"
        "Extract every concrete contract declared in these files across four kinds:\n"
        "- `cli_flag`: CLI flags, options, or subcommands\n"
        "- `env_var`: environment variable names and stated defaults/effects\n"
        "- `file_path`: script, config, output, or resource paths referenced as real files\n"
        "- `json_field`: JSON/config schema keys, types, enums, or required fields\n\n"
        "Rules:\n"
        "- Record exact 1-based `doc_line` and verbatim short `excerpt`.\n"
        "- Skip purely illustrative placeholders (e.g. `<id>`, `{id}`, `<your-token>`) "
        "and fake example URLs (e.g. `https://example.com/...`) inside code blocks.\n"
        "- Never modify files or git state. Return JSON via `finish` matching the schema."
    )


def _build_verification_prompt(
    repo_root: str,
    contract_batch: Sequence[Dict[str, Any]],
    source_roots: Sequence[str],
) -> str:
    source_hint = (
        ", ".join(f"`{s}`" for s in source_roots)
        if source_roots
        else "the entire repository source tree"
    )
    payload = json.dumps(list(contract_batch), ensure_ascii=False, indent=2)
    return (
        f"Verify documented contracts against real source code in `{repo_root}` (READ-ONLY).\n"
        f"Search scope: {source_hint} (ignore docs when proving implementation reality).\n\n"
        "Contracts to verify:\n"
        f"{payload}\n\n"
        "For EVERY `contract_id` above, emit exactly one result entry:\n"
        "- `verified`: real code matches the documented claim\n"
        "- `drifted`: code exists, but name, default, path, type, enum, or behavior differs\n"
        "- `missing_in_code`: no matching implementation exists in source code\n"
        "- `ambiguous`: dynamic/external behavior prevents definitive proof\n\n"
        "Cite exact relative `evidence_file` and 1-based `evidence_line` (0 when missing).\n"
        "Never modify files or git state. Return JSON via `finish` matching the schema."
    )


def _build_patch_prompt(
    repo_root: str,
    drift_batch: Sequence[Dict[str, Any]],
) -> str:
    payload = json.dumps(list(drift_batch), ensure_ascii=False, indent=2)
    return (
        f"Produce exact documentation correction patches for `{repo_root}` (READ-ONLY).\n"
        "Confirmed drift and missing-implementation findings:\n"
        f"{payload}\n\n"
        "Rules:\n"
        "- Re-read the cited lines of each `doc_file` before constructing a patch.\n"
        "- Set `start_line` and `end_line` (1-based inclusive) to the exact lines to replace.\n"
        "- Provide verbatim `original_snippet`, minimal accurate `replacement_snippet`, "
        "and a clean `unified_diff`.\n"
        "- Match the actual source code behavior; never invent undocumented flags or fields.\n"
        "- If a finding cannot be patched safely without a product decision, list its ID in "
        "`unpatchable_ids`.\n"
        "- Never modify files or git state. Return JSON via `finish` matching the schema."
    )


async def _collect_trajectory_hints(
    trajectory: Callable[..., Any],
    wf_args: Dict[str, Any],
    log: Callable[..., Any],
) -> List[str]:
    """Optionally mine bounded error snippets from earlier conversation steps."""
    if not bool(wf_args.get("include_trajectory", False)):
        return []
    last_n = _positive_int(wf_args, "trajectory_last", 15, max_value=HARD_MAX_TRAJECTORY_LAST, log=log)
    max_hints = _positive_int(wf_args, "max_trajectory_hints", 6, max_value=HARD_MAX_TRAJECTORY_HINTS, log=log)
    max_chars = _positive_int(wf_args, "max_hint_chars", 400, max_value=HARD_MAX_HINT_CHARS, log=log)
    tools_filter = _normalize_string_list(wf_args.get("trajectory_tools")) or ["run_command"]
    steps = await trajectory(tools=tools_filter, last=last_n)
    if not isinstance(steps, (list, tuple)):
        return []
    hints: List[str] = []
    for step in steps:
        if step is None:
            continue
        status = step.status if hasattr(step, "status") else (step.get("status") if isinstance(step, dict) else None)
        output = step.output if hasattr(step, "output") else (step.get("output") if isinstance(step, dict) else None)
        index = step.index if hasattr(step, "index") else (step.get("index") if isinstance(step, dict) else "?")
        if not isinstance(status, str):
            continue
        if status == "CLEARED":
            log(f"Skipping cleared trajectory step {index}.")
            continue
        if status == "ERROR" and output is not None:
            if isinstance(output, bytes):
                text = output.decode("utf-8", errors="replace")
            elif isinstance(output, str):
                text = output
            else:
                try:
                    text = str(output)
                except Exception:
                    continue
            snippet = text.strip().replace("\r\n", "\n")[-max_chars:]
            if snippet:
                hints.append(f"step {index}: {snippet}")
                if len(hints) >= max_hints:
                    break
    return hints


async def run_workflow_main(primitives: Dict[str, Any], wf_args: Dict[str, Any]) -> Dict[str, Any]:
    """Execute the 3-phase doc-to-code zero-drift hunter workflow.

    Args:
        primitives: Mapping containing ``agent``, ``parallel``, ``pipeline``,
            ``phase``, ``log``, and ``trajectory``.
        wf_args: Optional workflow inputs (``repo_root``, ``doc_paths``,
            ``source_roots``, ``extractor_model``, ``verifier_model``,
            ``agent_type``, ``doc_batch_size``, ``verify_batch_size``,
            ``patch_batch_size``, ``max_doc_files``, ``max_contracts``,
            ``max_parallel_batches``, ``include_nested_skills``,
            ``include_trajectory``).

    Returns:
        Structured audit report with drift counts, ambiguous items, and patches.
    """
    rt = _require_primitives(primitives)
    agent = rt["agent"]
    parallel = rt["parallel"]
    pipeline = rt["pipeline"]
    phase = rt["phase"]
    log = rt["log"]
    trajectory = rt["trajectory"]

    opts = dict(wf_args) if isinstance(wf_args, dict) else {}
    raw_root = opts.get("repo_root")
    repo_root_raw = (raw_root.strip() if isinstance(raw_root, str) else "") or "."
    if "\x00" in repo_root_raw:
        raise ValueError("repo_root contains an embedded NUL byte.")
    try:
        repo_root = Path(repo_root_raw).expanduser().resolve()
        is_valid_dir = repo_root.is_dir()
    except (OSError, ValueError) as exc:
        raise ValueError(f"repo_root cannot be resolved: {repo_root_raw}") from exc
    if not is_valid_dir:
        raise ValueError(f"repo_root does not exist or is not a directory: {repo_root_raw}")
    repo_root_str = repo_root.as_posix()

    extractor_model = _validate_model(opts, "extractor_model", "flash")
    verifier_model = _validate_model(opts, "verifier_model", "flash")
    raw_agent_type = opts.get("agent_type")
    agent_type = (raw_agent_type.strip() if isinstance(raw_agent_type, str) else "") or "research"

    doc_batch_size = _positive_int(opts, "doc_batch_size", DEFAULT_DOC_BATCH_SIZE, max_value=HARD_MAX_DOC_BATCH_SIZE, log=log)
    verify_batch_size = _positive_int(opts, "verify_batch_size", DEFAULT_VERIFY_BATCH_SIZE, max_value=HARD_MAX_VERIFY_BATCH_SIZE, log=log)
    patch_batch_size = _positive_int(opts, "patch_batch_size", DEFAULT_PATCH_BATCH_SIZE, max_value=HARD_MAX_PATCH_BATCH_SIZE, log=log)
    max_doc_files = _positive_int(opts, "max_doc_files", DEFAULT_MAX_DOC_FILES, max_value=HARD_MAX_DOC_FILES, log=log)
    max_contracts = _positive_int(opts, "max_contracts", DEFAULT_MAX_CONTRACTS, max_value=HARD_MAX_CONTRACTS, log=log)
    max_parallel_batches = _positive_int(opts, "max_parallel_batches", DEFAULT_MAX_PARALLEL_BATCHES, max_value=HARD_MAX_PARALLEL_BATCHES, log=log)
    max_concurrent_verifiers = _positive_int(
        opts,
        "max_concurrent_verifiers",
        DEFAULT_MAX_CONCURRENT_VERIFIERS,
        max_value=HARD_MAX_CONCURRENT_VERIFIERS,
        log=log,
    )
    include_nested_skills = bool(opts.get("include_nested_skills", True))
    explicit_doc_paths = _normalize_string_list(opts.get("doc_paths")) or None
    source_roots = _normalize_string_list(opts.get("source_roots"))

    def _empty_report(
        report_status: str,
        docs_scanned: List[str],
        hints_count: int = 0,
        extracted_count: int = 0,
        filtered_count: int = 0,
        truncated_contracts_count: int = 0,
    ) -> Dict[str, Any]:
        return {
            "repo_root": repo_root_str,
            "status": report_status,
            "docs_scanned": docs_scanned,
            "truncated_docs": truncated_docs,
            "trajectory_hints_count": hints_count,
            "contracts_extracted": extracted_count,
            "contracts_filtered": filtered_count,
            "contracts_deduplicated": 0,
            "contracts_verified": 0,
            "contracts_unverified": 0,
            "truncated_contracts": truncated_contracts_count,
            "fanout_guard": {
                "max_parallel_batches": max_parallel_batches,
                "max_concurrent_verifiers": max_concurrent_verifiers,
                "verify_batches_total": 0,
                "verify_batches_dispatched": 0,
                "verify_waves": 0,
                "peak_wave_size": 0,
            },
            "summary": {
                "verified": 0,
                "drifted": 0,
                "missing_in_code": 0,
                "ambiguous": 0,
                "patch_count": 0,
            },
            "drifts": [],
            "ambiguous": [],
            "patches": [],
            "unpatchable_drift_ids": [],
            "uncovered_drift_ids": [],
            "models": {"extractor": extractor_model, "verifier": verifier_model},
        }

    phase("Discover Docs")
    doc_files, truncated_docs = discover_doc_files(
        repo_root=repo_root,
        explicit_doc_paths=explicit_doc_paths,
        max_doc_files=max_doc_files,
        include_nested_skills=include_nested_skills,
        log=log,
    )
    if not doc_files:
        log("No documentation files found to audit.")
        return _empty_report("NO_DOCS", [])

    doc_contexts: Dict[str, Dict[str, Any]] = {}
    non_empty_docs: List[str] = []
    for rel_doc in doc_files:
        ctx = _build_doc_context(repo_root, rel_doc)
        doc_contexts[rel_doc] = ctx
        if ctx["is_empty"]:
            log(f"Skipping empty or unreadable doc file: {rel_doc}")
        else:
            non_empty_docs.append(rel_doc)

    if not non_empty_docs:
        log("All discovered documentation files are empty or unreadable.")
        return _empty_report("NO_CONTRACTS", doc_files)

    allowed_doc_files = set(non_empty_docs)
    trajectory_hints = await _collect_trajectory_hints(trajectory, opts, log)
    doc_groups = _chunk(non_empty_docs, doc_batch_size)
    log(
        f"Auditing {len(non_empty_docs)} non-empty doc file(s) in {len(doc_groups)} extraction batch(es) "
        f"(extractor={extractor_model}, verifier={verifier_model})."
    )

    auditor = agent(
        "You are a strictly READ-ONLY documentation-to-code contract auditor. "
        "Track exact relative paths, 1-based line numbers, and verbatim excerpts across turns. "
        "Never edit files or run mutating git commands.",
        role="Drift Auditor",
        type_name=agent_type,
        model=extractor_model,
    )

    try:
        phase("Phase 1: Extract Doc Contracts")
        extraction_batches = await pipeline(
            doc_groups,
            lambda group: auditor(
                _build_extraction_prompt(repo_root_str, group, source_roots, trajectory_hints),
                schema=EXTRACTION_SCHEMA,
            ),
        )
        extraction_stats: Dict[str, Any] = {}
        contracts, raw_valid_count, truncated_contracts = normalize_and_dedupe_contracts(
            extraction_batches,
            max_contracts=max_contracts,
            doc_contexts=doc_contexts,
            allowed_doc_files=allowed_doc_files,
            stats=extraction_stats,
        )
        contracts_filtered = int(extraction_stats.get("filtered_count", 0))
        log(
            f"Extracted {raw_valid_count} contract(s); filtered {contracts_filtered} placeholder/invalid; "
            f"{len(contracts)} selected after dedupe (truncated={truncated_contracts})."
        )

        if not contracts:
            return _empty_report(
                "NO_CONTRACTS",
                doc_files,
                hints_count=len(trajectory_hints),
                extracted_count=raw_valid_count,
                filtered_count=contracts_filtered,
                truncated_contracts_count=truncated_contracts,
            )

        phase("Phase 2: Parallel Source Verification")
        all_verify_batches = _chunk(contracts, verify_batch_size)
        selected_batches = all_verify_batches[:max_parallel_batches]
        dispatched_contracts = [item for batch in selected_batches for item in batch]
        contracts_unverified = len(contracts) - len(dispatched_contracts)
        if contracts_unverified > 0:
            log(
                f"Fan-out capped at {max_parallel_batches} batch(es); "
                f"{contracts_unverified} contract(s) left unverified."
            )

        indexed_batches = list(enumerate(selected_batches, start=1))
        batch_waves = _chunk(indexed_batches, max_concurrent_verifiers)
        peak_wave_size = max((len(wave) for wave in batch_waves), default=0)
        if len(batch_waves) > 1:
            log(
                f"Dispatching {len(indexed_batches)} verification batch(es) in "
                f"{len(batch_waves)} bounded wave(s) (max_concurrent={max_concurrent_verifiers})."
            )

        verification_batches: List[Any] = []
        for wave in batch_waves:
            wave_results = await parallel(
                wave,
                lambda pair: agent(
                    _build_verification_prompt(repo_root_str, pair[1], source_roots),
                    schema=VERIFICATION_BATCH_SCHEMA,
                    role=f"verify-drift-{pair[0]}",
                    type_name=agent_type,
                    model=verifier_model,
                ),
            )
            if isinstance(wave_results, (list, tuple)):
                verification_batches.extend(wave_results)
            elif isinstance(wave_results, dict):
                verification_batches.append(wave_results)

        verifications = reconcile_verifications(dispatched_contracts, verification_batches)

        verified_items = [v for v in verifications if v["status"] == "verified"]
        drifted_only = [v for v in verifications if v["status"] == "drifted"]
        missing_only = [v for v in verifications if v["status"] == "missing_in_code"]
        ambiguous_items = [v for v in verifications if v["status"] == "ambiguous"]
        drift_items = drifted_only + missing_only
        drift_items.sort(key=lambda d: (d["doc_file"], d["doc_line"], d["kind"], d["symbol"]))

        log(
            f"Verification complete: verified={len(verified_items)}, "
            f"drifted={len(drifted_only)}, missing={len(missing_only)}, "
            f"ambiguous={len(ambiguous_items)}."
        )

        phase("Phase 3: Drift Report & Patches")
        patches: List[Dict[str, Any]] = []
        unpatchable_ids: List[str] = []
        uncovered_ids: List[str] = []
        if not drift_items:
            status = "INCONCLUSIVE" if (ambiguous_items or contracts_unverified > 0) else "PASS"
            log(f"No confirmed doc-to-code drift found (status={status}).")
        else:
            status = "DRIFT_FOUND"
            all_patch_groups = _chunk(drift_items, patch_batch_size)
            patch_groups = all_patch_groups[:HARD_MAX_PATCH_BATCHES]
            if len(all_patch_groups) > HARD_MAX_PATCH_BATCHES:
                log(
                    f"Capping patch generation batches from {len(all_patch_groups)} "
                    f"to hard limit {HARD_MAX_PATCH_BATCHES}."
                )
            patch_batches = await pipeline(
                patch_groups,
                lambda group: auditor(
                    _build_patch_prompt(repo_root_str, group),
                    schema=PATCH_PLAN_SCHEMA,
                ),
            )
            patches, unpatchable_ids, uncovered_ids = merge_patch_plans(
                drift_items,
                patch_batches,
                allowed_doc_files=allowed_doc_files,
            )
            log(
                f"Generated {len(patches)} patch(es) for {len(drift_items)} drift item(s) "
                f"(unpatchable={len(unpatchable_ids)}, uncovered={len(uncovered_ids)})."
            )

        return {
            "repo_root": repo_root_str,
            "status": status,
            "docs_scanned": doc_files,
            "truncated_docs": truncated_docs,
            "trajectory_hints_count": len(trajectory_hints),
            "contracts_extracted": raw_valid_count,
            "contracts_filtered": contracts_filtered,
            "contracts_deduplicated": len(contracts),
            "contracts_verified": len(verifications),
            "contracts_unverified": contracts_unverified,
            "truncated_contracts": truncated_contracts,
            "fanout_guard": {
                "max_parallel_batches": max_parallel_batches,
                "max_concurrent_verifiers": max_concurrent_verifiers,
                "verify_batches_total": len(all_verify_batches),
                "verify_batches_dispatched": len(selected_batches),
                "verify_waves": len(batch_waves),
                "peak_wave_size": peak_wave_size,
            },
            "summary": {
                "verified": len(verified_items),
                "drifted": len(drifted_only),
                "missing_in_code": len(missing_only),
                "ambiguous": len(ambiguous_items),
                "patch_count": len(patches),
            },
            "drifts": drift_items,
            "ambiguous": ambiguous_items,
            "patches": patches,
            "unpatchable_drift_ids": unpatchable_ids,
            "uncovered_drift_ids": uncovered_ids,
            "models": {"extractor": extractor_model, "verifier": verifier_model},
        }
    finally:
        del auditor


if "agent" in globals():
    _runtime_args: Dict[str, Any] = dict(args) if "args" in globals() and isinstance(args, dict) else {}
    if not _runtime_args.get("repo_root"):
        _workspaces = globals().get("WORKSPACES") or ()
        if _workspaces:
            _runtime_args["repo_root"] = str(_workspaces[0])
    _runtime_primitives: Dict[str, Any] = {
        "agent": agent,
        "parallel": parallel,
        "pipeline": pipeline,
        "phase": phase,
        "log": log,
        "trajectory": trajectory,
    }
    _report = await run_workflow_main(_runtime_primitives, _runtime_args)
    print(json.dumps(_report, ensure_ascii=False, indent=2))
