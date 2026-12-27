"""Dynamic Workflow: Dependency-Topology-Safe Layered Cross-Module Refactor.

Portable, self-contained `run_workflow` blueprint (Python 3.8+, stdlib only,
no local module imports). Execute directly via Antigravity `run_workflow`:

    run_workflow(
        ScriptPath="packages/antigravity-kit/skills/agy-workflow-orchestration/scripts/safe_layered_refactor.py",
        Description="Layered cross-module refactor with isolated branch worktrees",
        Args={
            "goal": "Rename LegacyClient.fetch() to fetch_records() returning Result DTO",
            "contract_summary": "fetch_records(req: FetchRequest) -> FetchResult",
            "target_modules": ["pkg/core", "pkg/service", "pkg/api"],
            "test_command": "pytest -q",
            "architect_model": "inherit",
            "worker_model": "flash",
            "max_parallel_per_layer": 4,
            "base_ref": "HEAD",
            "include_trajectory": False,
        },
    )

Or import/exec with `ast.PyCF_ALLOW_TOP_LEVEL_AWAIT` and call
`await run_workflow_main(primitives, wf_args)` in unit tests with mock
primitives (`agent`, `parallel`, `pipeline`, `phase`, `log`, `trajectory`).

Agent handle lifecycle invariant:
- The stateful `architect` handle is invoked ONLY via `await architect(prompt, schema=...)`
  across Phase 1 and Phase 3, never directly awaited, and always released via `del architect`.
- Each Phase 2 module worker is created inside `parallel(...)` and awaited exactly once
  in an ephemeral `workspace="branch"` worktree, returning its `unified_diff` via `finish`.
"""

import json
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

WORKFLOW_NAME = "safe-layered-refactor"
VALID_MODELS = ("inherit", "flash_lite", "flash", "pro")
DEFAULT_ARCHITECT_MODEL = "inherit"
DEFAULT_WORKER_MODEL = "flash"
DEFAULT_MAX_PARALLEL_PER_LAYER = 4
DEFAULT_MAX_LAYERS = 8
DEFAULT_MAX_DIFF_CONTEXT_CHARS = 4000
DEFAULT_TRAJECTORY_LAST = 12
MAX_TRAJECTORY_TAIL_CHARS = 1200

ARCHITECT_SYSTEM_PROMPT = (
    "You are a stateful software architect overseeing a dependency-topology-safe "
    "cross-module refactor. Operate strictly read-only: never edit files or git state. "
    "Track changed interface contracts, layer ordering, and module obligations "
    "consistently across turns. Always return schema-compliant JSON via `finish`."
)

LAYER_PLAN_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "contract_changes": {
            "type": "array",
            "items": {"type": "string"},
        },
        "layers": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "layer_index": {"type": "integer", "minimum": 0},
                    "name": {"type": "string"},
                    "depends_on_layers": {
                        "type": "array",
                        "items": {"type": "integer", "minimum": 0},
                    },
                    "modules": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "module_id": {"type": "string"},
                                "path": {"type": "string"},
                                "depends_on": {
                                    "type": "array",
                                    "items": {"type": "string"},
                                },
                                "change_scope": {"type": "string"},
                                "test_cmd": {"type": "string"},
                            },
                            "required": [
                                "module_id",
                                "path",
                                "depends_on",
                                "change_scope",
                                "test_cmd",
                            ],
                            "additionalProperties": False,
                        },
                    },
                },
                "required": ["layer_index", "name", "depends_on_layers", "modules"],
                "additionalProperties": False,
            },
        },
        "risks": {
            "type": "array",
            "items": {"type": "string"},
        },
        "has_cycle": {"type": "boolean"},
        "cycle_details": {"type": "string"},
    },
    "required": ["contract_changes", "layers", "risks", "has_cycle", "cycle_details"],
    "additionalProperties": False,
}

MODULE_MIGRATION_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "module_id": {"type": "string"},
        "layer_index": {"type": "integer", "minimum": 0},
        "status": {
            "type": "string",
            "enum": ["migrated", "no_change", "blocked", "failed"],
        },
        "changed_files": {
            "type": "array",
            "items": {"type": "string"},
        },
        "unified_diff": {"type": "string"},
        "test_cmd": {"type": "string"},
        "tests_passed": {"type": "boolean"},
        "test_summary": {"type": "string"},
        "contract_notes": {"type": "string"},
    },
    "required": [
        "module_id",
        "layer_index",
        "status",
        "changed_files",
        "unified_diff",
        "test_cmd",
        "tests_passed",
        "test_summary",
        "contract_notes",
    ],
    "additionalProperties": False,
}

CONTRACT_VERIFICATION_SCHEMA: Dict[str, Any] = {
    "type": "object",
    "properties": {
        "verdict": {
            "type": "string",
            "enum": ["pass", "warn", "block"],
        },
        "zero_breakage": {"type": "boolean"},
        "contract_consistent": {"type": "boolean"},
        "cross_layer_issues": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "severity": {
                        "type": "string",
                        "enum": ["p0", "p1", "p2"],
                    },
                    "layer_index": {"type": "integer", "minimum": -1},
                    "module_id": {"type": "string"},
                    "description": {"type": "string"},
                    "suggested_fix": {"type": "string"},
                },
                "required": [
                    "severity",
                    "layer_index",
                    "module_id",
                    "description",
                    "suggested_fix",
                ],
                "additionalProperties": False,
            },
        },
        "approved_module_ids": {
            "type": "array",
            "items": {"type": "string"},
        },
        "blocked_module_ids": {
            "type": "array",
            "items": {"type": "string"},
        },
        "summary": {"type": "string"},
    },
    "required": [
        "verdict",
        "zero_breakage",
        "contract_consistent",
        "cross_layer_issues",
        "approved_module_ids",
        "blocked_module_ids",
        "summary",
    ],
    "additionalProperties": False,
}


def _validate_model(value: Any, field_name: str, default: str) -> str:
    if value is None or str(value).strip() == "":
        return default
    model = str(value).strip()
    if model not in VALID_MODELS:
        allowed = ", ".join(VALID_MODELS)
        raise ValueError(f"Invalid '{field_name}': {model!r}. Expected one of: {allowed}.")
    return model


def _validate_positive_int(value: Any, field_name: str, default: int, upper: int) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"Invalid '{field_name}': {value!r}. Expected a positive integer.")
    return min(value, upper)


def _safe_text(value: Any, default: str = "") -> str:
    if isinstance(value, str):
        return value.strip()
    if value is None or isinstance(value, (bool, dict, list, tuple, set)):
        return default
    return str(value).strip()


def _safe_json_dumps(value: Any, indent: Optional[int] = None) -> str:
    try:
        return json.dumps(value, ensure_ascii=False, indent=indent, default=str)
    except (ValueError, TypeError):
        return json.dumps(
            {"serialization_error": _truncate_text(repr(value), 500)},
            ensure_ascii=False,
            indent=indent,
        )


def _normalize_string_list(value: Any) -> List[str]:
    if not isinstance(value, list):
        return []
    seen: Set[str] = set()
    cleaned: List[str] = []
    for item in value:
        if not isinstance(item, str):
            continue
        text = item.strip()
        if text and text not in seen:
            seen.add(text)
            cleaned.append(text)
    return cleaned


def _dedupe_strings(items: Sequence[str]) -> List[str]:
    seen: Set[str] = set()
    result: List[str] = []
    for item in items:
        if item and item not in seen:
            seen.add(item)
            result.append(item)
    return result


def _truncate_text(text: Any, limit: int) -> str:
    safe_text = text if isinstance(text, str) else _safe_text(text)
    safe_limit = max(0, int(limit))
    if len(safe_text) <= safe_limit:
        return safe_text
    omitted = len(safe_text) - safe_limit
    return f"{safe_text[:safe_limit]}\n... [truncated {omitted} chars]"


def _chunk_items(items: Sequence[Any], size: int) -> List[List[Any]]:
    if size < 1:
        return [list(items)] if items else []
    return [list(items[i : i + size]) for i in range(0, len(items), size)]


def _is_non_bool_non_negative_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _step_field(step: Any, name: str, default: Any = None) -> Any:
    if isinstance(step, dict):
        return step.get(name, default)
    return getattr(step, name, default)


async def _collect_trajectory_errors(
    trajectory_fn: Any,
    last_n: int,
    log_fn: Any,
) -> List[Dict[str, Any]]:
    errors: List[Dict[str, Any]] = []
    try:
        steps = await trajectory_fn(tools=["run_command"], last=last_n)
    except Exception as exc:
        log_fn(f"Trajectory fetch failed ({type(exc).__name__}): {exc}; continuing without it.")
        return errors
    if not isinstance(steps, (list, tuple)):
        return errors
    for step in steps:
        status = _step_field(step, "status")
        step_index = _step_field(step, "index")
        output = _step_field(step, "output")
        if status == "ERROR" and output:
            step_args = _step_field(step, "args")
            cmd = (
                str(step_args.get("CommandLine", ""))[:160]
                if isinstance(step_args, dict)
                else ""
            )
            errors.append(
                {
                    "step": step_index,
                    "command": cmd,
                    "output_tail": str(output)[-MAX_TRAJECTORY_TAIL_CHARS:],
                }
            )
        elif status == "CLEARED":
            log_fn(f"Trajectory step {step_index} output is CLEARED; skipped.")
    return errors


def _find_cycles_iterative(
    graph: Dict[Any, List[Any]],
    max_cycles: int = 10,
) -> List[List[Any]]:
    """Detect directed cycles iteratively (O(V+E), zero recursion risk)."""
    # state: 0=unvisited, 1=visiting (active DFS stack), 2=done
    state: Dict[Any, int] = {}
    cycles: List[List[Any]] = []
    seen_keys: Set[Tuple[Any, ...]] = set()
    for start in sorted(graph.keys(), key=lambda x: (type(x).__name__, str(x))):
        if state.get(start, 0) != 0:
            continue
        path: List[Any] = [start]
        pos_in_path: Dict[Any, int] = {start: 0}
        state[start] = 1
        stack: List[Tuple[Any, int]] = [(start, 0)]
        while stack:
            node, idx = stack[-1]
            neighbors = graph.get(node) or []
            if idx < len(neighbors):
                stack[-1] = (node, idx + 1)
                nxt = neighbors[idx]
                if nxt not in graph:
                    continue
                nxt_state = state.get(nxt, 0)
                if nxt_state == 0:
                    state[nxt] = 1
                    pos_in_path[nxt] = len(path)
                    path.append(nxt)
                    stack.append((nxt, 0))
                elif nxt_state == 1:
                    cycle_start = pos_in_path[nxt]
                    cycle = path[cycle_start:] + [nxt]
                    core = cycle[:-1]
                    min_idx = min(
                        range(len(core)),
                        key=lambda i: (type(core[i]).__name__, str(core[i]), i),
                    )
                    canonical = tuple(core[min_idx:] + core[:min_idx])
                    if canonical not in seen_keys:
                        seen_keys.add(canonical)
                        cycles.append(cycle)
                        if len(cycles) >= max_cycles:
                            return cycles
            else:
                stack.pop()
                path.pop()
                pos_in_path.pop(node, None)
                state[node] = 2
    return cycles


def _analyze_and_normalize_plan(
    plan: Any,
    max_layers: int,
) -> Tuple[List[Dict[str, Any]], List[str], List[Dict[str, Any]]]:
    errors: List[str] = []
    cycles: List[Dict[str, Any]] = []
    if not isinstance(plan, dict):
        return [], ["Phase 1 plan must be a JSON object."], []

    raw_has_cycle = plan.get("has_cycle")
    if raw_has_cycle is not None and not isinstance(raw_has_cycle, bool):
        errors.append(f"Phase 1 plan field 'has_cycle' must be a boolean, got {raw_has_cycle!r}.")
    has_cycle_flag = raw_has_cycle is True

    raw_layers = plan.get("layers")
    if not isinstance(raw_layers, list):
        if has_cycle_flag:
            detail = _safe_text(plan.get("cycle_details"))
            msg = "Dependency cycle detected in refactor plan."
            if detail:
                msg = f"{msg} Details: {detail}"
            errors.append(msg)
        errors.append("Phase 1 plan field 'layers' must be a list.")
        return [], _dedupe_strings(errors), cycles

    if not raw_layers:
        if has_cycle_flag:
            detail = _safe_text(plan.get("cycle_details"))
            msg = "Dependency cycle detected in refactor plan."
            if detail:
                msg = f"{msg} Details: {detail}"
            errors.append(msg)
            return [], _dedupe_strings(errors), cycles
        if errors:
            return [], _dedupe_strings(errors), cycles
        return [], [], cycles

    if len(raw_layers) > max_layers:
        errors.append(f"Plan defines {len(raw_layers)} layers, exceeding max_layers={max_layers}.")
        if has_cycle_flag:
            detail = _safe_text(plan.get("cycle_details"))
            msg = "Dependency cycle detected in refactor plan."
            if detail:
                msg = f"{msg} Details: {detail}"
            errors.append(msg)
        return [], _dedupe_strings(errors), cycles

    # Build directed layer & module graphs up front for safe iterative cycle detection
    # even when structural validation also encounters duplicates or invalid entries.
    layer_graph: Dict[int, List[int]] = {}
    module_graph: Dict[str, List[str]] = {}
    for layer in raw_layers:
        if not isinstance(layer, dict):
            continue
        layer_idx = layer.get("layer_index")
        if _is_non_bool_non_negative_int(layer_idx):
            deps_for_layer = layer_graph.setdefault(layer_idx, [])
            raw_dep_layers = layer.get("depends_on_layers")
            if isinstance(raw_dep_layers, list):
                for dep in raw_dep_layers:
                    if _is_non_bool_non_negative_int(dep) and dep not in deps_for_layer:
                        deps_for_layer.append(dep)
        raw_mods = layer.get("modules")
        if isinstance(raw_mods, list):
            for mod in raw_mods:
                if not isinstance(mod, dict):
                    continue
                raw_mid = mod.get("module_id")
                if not isinstance(raw_mid, str):
                    continue
                mid = raw_mid.strip()
                if not mid:
                    continue
                deps_for_mod = module_graph.setdefault(mid, [])
                raw_mdeps = mod.get("depends_on")
                if isinstance(raw_mdeps, list):
                    for dep_item in raw_mdeps:
                        if isinstance(dep_item, str):
                            dep_id = dep_item.strip()
                            if dep_id and dep_id not in deps_for_mod:
                                deps_for_mod.append(dep_id)

    for layer_cycle in _find_cycles_iterative(layer_graph):
        cycles.append({"scope": "layer", "path": layer_cycle})
        cycle_text = " -> ".join(str(idx) for idx in layer_cycle)
        errors.append(f"Dependency cycle detected in layers: {cycle_text}.")

    for mod_cycle in _find_cycles_iterative(module_graph):
        cycles.append({"scope": "module", "path": mod_cycle})
        cycle_text = " -> ".join(str(mid) for mid in mod_cycle)
        errors.append(f"Dependency cycle detected in modules: {cycle_text}.")

    if has_cycle_flag and not cycles:
        detail = _safe_text(plan.get("cycle_details"))
        msg = "Dependency cycle detected in refactor plan."
        if detail:
            msg = f"{msg} Details: {detail}"
        errors.append(msg)

    seen_layer_indices: Set[int] = set()
    sortable_layers: List[Tuple[int, Dict[str, Any]]] = []
    for pos, layer in enumerate(raw_layers):
        if not isinstance(layer, dict):
            errors.append(f"Layer entry at position {pos} is not an object.")
            continue
        layer_idx = layer.get("layer_index")
        if not _is_non_bool_non_negative_int(layer_idx):
            errors.append(f"Layer at position {pos} has invalid layer_index: {layer_idx!r}.")
            continue
        if layer_idx in seen_layer_indices:
            errors.append(f"Duplicate layer_index detected: {layer_idx}.")
            continue
        seen_layer_indices.add(layer_idx)
        sortable_layers.append((layer_idx, layer))

    if has_cycle_flag or cycles:
        return [], _dedupe_strings(errors), cycles

    sortable_layers.sort(key=lambda pair: pair[0])

    normalized_layers: List[Dict[str, Any]] = []
    module_to_layer: Dict[str, int] = {}
    prior_layer_indices: Set[int] = set()

    for layer_idx, layer in sortable_layers:
        name = _safe_text(layer.get("name")) or f"layer-{layer_idx}"
        raw_dep_layers = layer.get("depends_on_layers")
        if not isinstance(raw_dep_layers, list):
            errors.append(f"Layer {layer_idx} field 'depends_on_layers' must be a list.")
            dep_layers: List[int] = []
        else:
            dep_layers = []
            for dep in raw_dep_layers:
                if not _is_non_bool_non_negative_int(dep):
                    errors.append(f"Layer {layer_idx} has invalid layer dependency: {dep!r}.")
                elif dep >= layer_idx or dep not in prior_layer_indices:
                    errors.append(
                        f"Layer {layer_idx} depends on non-preceding or unknown layer {dep}."
                    )
                else:
                    dep_layers.append(dep)

        raw_modules = layer.get("modules")
        if not isinstance(raw_modules, list) or not raw_modules:
            errors.append(f"Layer {layer_idx} ({name}) must contain at least one module.")
            prior_layer_indices.add(layer_idx)
            continue

        normalized_modules: List[Dict[str, Any]] = []
        seen_in_layer: Set[str] = set()
        for m_pos, mod in enumerate(raw_modules):
            if not isinstance(mod, dict):
                errors.append(f"Layer {layer_idx} module at position {m_pos} is not an object.")
                continue
            raw_module_id = mod.get("module_id")
            raw_module_path = mod.get("path")
            module_id = raw_module_id.strip() if isinstance(raw_module_id, str) else ""
            module_path = raw_module_path.strip() if isinstance(raw_module_path, str) else ""
            if not module_id:
                errors.append(f"Layer {layer_idx} module at position {m_pos} is missing module_id.")
                continue
            if not module_path:
                errors.append(f"Module '{module_id}' in layer {layer_idx} is missing path.")
                continue
            if module_id in module_to_layer:
                errors.append(
                    f"Duplicate module_id '{module_id}' across layers "
                    f"{module_to_layer[module_id]} and {layer_idx}."
                )
                continue
            if module_id in seen_in_layer:
                errors.append(f"Duplicate module_id '{module_id}' within layer {layer_idx}.")
                continue
            seen_in_layer.add(module_id)

            raw_deps = mod.get("depends_on")
            deps: List[str] = []
            if raw_deps is not None and not isinstance(raw_deps, list):
                errors.append(
                    f"Module '{module_id}' (layer {layer_idx}) field 'depends_on' must be a list."
                )
            elif isinstance(raw_deps, list):
                seen_deps: Set[str] = set()
                for dep_item in raw_deps:
                    if not isinstance(dep_item, str) or not dep_item.strip():
                        errors.append(
                            f"Module '{module_id}' (layer {layer_idx}) has invalid dependency entry: {dep_item!r}."
                        )
                        continue
                    dep_id = dep_item.strip()
                    if dep_id in seen_deps:
                        continue
                    seen_deps.add(dep_id)
                    deps.append(dep_id)
                    if dep_id not in module_to_layer:
                        errors.append(
                            f"Module '{module_id}' (layer {layer_idx}) depends on '{dep_id}', "
                            "which is not defined in a strictly earlier layer."
                        )

            normalized_modules.append(
                {
                    "module_id": module_id,
                    "path": module_path,
                    "depends_on": deps,
                    "change_scope": _safe_text(mod.get("change_scope")),
                    "test_cmd": _safe_text(mod.get("test_cmd")),
                }
            )

        if not normalized_modules:
            errors.append(f"Layer {layer_idx} ({name}) contains no valid modules.")

        for mod in normalized_modules:
            module_to_layer[mod["module_id"]] = layer_idx

        normalized_layers.append(
            {
                "layer_index": layer_idx,
                "name": name,
                "depends_on_layers": sorted(set(dep_layers)),
                "modules": normalized_modules,
            }
        )
        prior_layer_indices.add(layer_idx)

    if errors:
        return [], _dedupe_strings(errors), cycles
    return normalized_layers, [], cycles


def _validate_and_normalize_layers(
    plan: Dict[str, Any],
    max_layers: int,
) -> Tuple[List[Dict[str, Any]], List[str]]:
    layers, errors, _cycles = _analyze_and_normalize_plan(plan, max_layers)
    return layers, errors


def _normalize_module_result(
    raw_result: Any,
    expected_mod: Dict[str, Any],
    layer_idx: int,
) -> Dict[str, Any]:
    expected_id = str(expected_mod.get("module_id") or "unknown")
    if not isinstance(raw_result, dict):
        return {
            "module_id": expected_id,
            "layer_index": layer_idx,
            "status": "failed",
            "changed_files": [],
            "unified_diff": "",
            "test_cmd": _safe_text(expected_mod.get("test_cmd")),
            "tests_passed": False,
            "test_summary": (
                f"Malformed worker result: expected JSON object, got {type(raw_result).__name__}."
            ),
            "contract_notes": "",
            "failure_reasons": ["malformed_result"],
            "blocking": True,
        }

    raw_status = raw_result.get("status")
    status = raw_status.strip() if isinstance(raw_status, str) else ""
    raw_mod_id = raw_result.get("module_id")
    reported_mod_id = raw_mod_id.strip() if isinstance(raw_mod_id, str) else ""
    module_id = reported_mod_id or expected_id
    raw_layer_idx = raw_result.get("layer_index")
    effective_layer_idx = (
        raw_layer_idx if _is_non_bool_non_negative_int(raw_layer_idx) else layer_idx
    )
    changed_files = _normalize_string_list(raw_result.get("changed_files"))
    raw_diff = raw_result.get("unified_diff")
    unified_diff = raw_diff if isinstance(raw_diff, str) else ""

    has_plural = "tests_passed" in raw_result
    has_singular = "test_passed" in raw_result
    plural_val = raw_result.get("tests_passed")
    singular_val = raw_result.get("test_passed")
    if has_plural:
        tests_passed = plural_val is True
    elif has_singular:
        tests_passed = singular_val is True
    else:
        tests_passed = False
    if has_singular and singular_val is not True:
        tests_passed = False

    reasons: List[str] = []
    if status in ("blocked", "failed"):
        reasons.append(f"status:{status}")
    elif status not in ("migrated", "no_change"):
        reasons.append(f"invalid_status:{raw_status!r}")

    if not reported_mod_id:
        reasons.append("missing_module_id")
    elif reported_mod_id != expected_id:
        reasons.append(f"module_id_mismatch:expected={expected_id},got={reported_mod_id}")

    if raw_diff is not None and not isinstance(raw_diff, str):
        reasons.append("invalid_unified_diff")
    if status == "migrated" and not unified_diff.strip():
        reasons.append("empty_diff")
    elif status == "no_change" and changed_files and not unified_diff.strip():
        reasons.append("empty_diff")

    if not tests_passed:
        if not has_plural and not has_singular:
            reasons.append("missing_tests_passed")
        else:
            reasons.append("tests_failed")

    deduped_reasons = _dedupe_strings(reasons)
    return {
        "module_id": module_id,
        "layer_index": effective_layer_idx,
        "status": status or "failed",
        "changed_files": changed_files,
        "unified_diff": unified_diff,
        "test_cmd": _safe_text(raw_result.get("test_cmd"), _safe_text(expected_mod.get("test_cmd"))),
        "tests_passed": tests_passed,
        "test_summary": _safe_text(raw_result.get("test_summary")),
        "contract_notes": _safe_text(raw_result.get("contract_notes")),
        "failure_reasons": deduped_reasons,
        "blocking": len(deduped_reasons) > 0,
    }


def _is_module_failure(result: Any) -> bool:
    if not isinstance(result, dict):
        return True
    if result.get("blocking") is True:
        return True
    existing_reasons = result.get("failure_reasons")
    if isinstance(existing_reasons, list) and existing_reasons:
        return True
    raw_status = result.get("status")
    status = raw_status.strip() if isinstance(raw_status, str) else ""
    if status in ("blocked", "failed"):
        return True
    if status not in ("migrated", "no_change"):
        return True
    has_plural = "tests_passed" in result
    has_singular = "test_passed" in result
    if not has_plural and not has_singular:
        return True
    if has_plural and result.get("tests_passed") is not True:
        return True
    if has_singular and result.get("test_passed") is not True:
        return True
    raw_diff = result.get("unified_diff")
    diff_text = raw_diff if isinstance(raw_diff, str) else ""
    changed_files = _normalize_string_list(result.get("changed_files"))
    if status == "migrated" and not diff_text.strip():
        return True
    if status == "no_change" and changed_files and not diff_text.strip():
        return True
    return False


def _summarize_completed_layers(
    layer_reports: Sequence[Any],
    diff_limit: int,
) -> List[Dict[str, Any]]:
    digest: List[Dict[str, Any]] = []
    for layer in layer_reports:
        if not isinstance(layer, dict):
            continue
        mod_summaries = []
        raw_mods = layer.get("modules")
        for mod in raw_mods if isinstance(raw_mods, list) else []:
            if not isinstance(mod, dict):
                continue
            mod_summaries.append(
                {
                    "module_id": mod.get("module_id"),
                    "status": mod.get("status"),
                    "changed_files": _normalize_string_list(mod.get("changed_files")),
                    "tests_passed": mod.get("tests_passed") is True,
                    "test_summary": _safe_text(mod.get("test_summary")),
                    "contract_notes": _safe_text(mod.get("contract_notes")),
                    "failure_reasons": _normalize_string_list(mod.get("failure_reasons")),
                    "unified_diff_excerpt": _truncate_text(
                        mod.get("unified_diff") if isinstance(mod.get("unified_diff"), str) else "",
                        diff_limit,
                    ),
                }
            )
        digest.append(
            {
                "layer_index": layer.get("layer_index"),
                "name": layer.get("name"),
                "passed": layer.get("passed") is True,
                "skipped": layer.get("skipped") is True,
                "skip_reason": layer.get("skip_reason"),
                "failed_modules": layer.get("failed_modules") or [],
                "modules": mod_summaries,
            }
        )
    return digest


def _build_plan_prompt(
    goal: str,
    contract_summary: str,
    target_modules: List[str],
    default_test_cmd: str,
    base_ref: str,
    max_layers: int,
    workspaces: List[str],
    trajectory_errors: List[Dict[str, Any]],
) -> str:
    sections = [
        "Phase 1: Analyze changed interface contracts and partition affected modules "
        "into strictly ordered topological layers (from lowest-level foundations at "
        "layer_index 0 to highest-level consumers).",
        f"Refactor goal: {goal}",
        f"Base git ref: {base_ref}",
        f"Maximum layers allowed: {max_layers}",
    ]
    if workspaces:
        sections.append(f"Active workspace roots: {_safe_json_dumps(workspaces)}")
    if contract_summary:
        sections.append(f"Declared contract summary:\n{contract_summary}")
    if target_modules:
        sections.append(
            f"Candidate target modules: {_safe_json_dumps(target_modules)}"
        )
    if default_test_cmd:
        sections.append(f"Default test command hint: `{default_test_cmd}`")
    if trajectory_errors:
        sections.append(
            "Recent failed command context from prior steps:\n"
            + _safe_json_dumps(trajectory_errors, indent=2)
        )
    sections.append(
        "Topological rules:\n"
        "- Modules in the same layer MUST be independent so they can execute in parallel "
        "inside isolated `workspace=\"branch\"` worktrees.\n"
        "- Every entry in `depends_on_layers` and `depends_on` MUST reference a strictly "
        "earlier layer.\n"
        "- If a dependency cycle prevents safe layering, set `has_cycle=true` and describe "
        "it in `cycle_details`.\n"
        "- If no modules require changes, return `layers: []` with `has_cycle: false`.\n"
        "- Do not modify files. Return strictly structured JSON via `finish`."
    )
    return "\n\n".join(sections)


def _build_worker_prompt(
    goal: str,
    contract_summary: str,
    contract_changes: List[str],
    layer: Dict[str, Any],
    mod: Dict[str, Any],
    default_test_cmd: str,
    base_ref: str,
    upstream_digest: List[Dict[str, Any]],
) -> str:
    test_cmd = mod.get("test_cmd") or default_test_cmd
    test_line = (
        f"Run targeted unit tests using: `{test_cmd}`."
        if test_cmd
        else "Run the smallest relevant unit test command for this module."
    )
    parts = [
        f"Migrate module `{mod['module_id']}` (layer {layer['layer_index']}: {layer['name']}).",
        f"Refactor goal: {goal}",
        f"Target path: `{mod['path']}`",
        f"Change scope: {mod['change_scope'] or 'Apply minimal contract migration for this module.'}",
    ]
    if contract_summary:
        parts.append(f"Declared contract summary:\n{contract_summary}")
    if contract_changes:
        parts.append(
            "Approved contract changes:\n"
            + _safe_json_dumps(contract_changes, indent=2)
        )
    if upstream_digest:
        parts.append(
            "Completed upstream layers (respect these interfaces and patch excerpts):\n"
            + _safe_json_dumps(upstream_digest, indent=2)
        )
    parts.append(
        "Execution rules:\n"
        f"- Work strictly inside `{mod['path']}` and minimal directly-owned tests.\n"
        f"- {test_line}\n"
        "- Do NOT commit or push. This `workspace=\"branch\"` worktree is ephemeral and will be deleted.\n"
        f"- Collect the exact unified diff (`git diff {base_ref}` plus any untracked new files if needed) "
        "and return it in `unified_diff`.\n"
        "- Always call `finish` with schema-compliant JSON (`module_id`, `layer_index`, `status`, "
        "`changed_files`, `unified_diff`, `test_cmd`, `tests_passed`, `test_summary`, `contract_notes`)."
    )
    return "\n\n".join(parts)


def _build_verification_prompt(
    goal: str,
    contract_changes: List[str],
    layer_digest: List[Dict[str, Any]],
    halted_reason: Optional[str],
) -> str:
    sections = [
        "Phase 3: Verify cross-layer contract consistency and zero breakage across all "
        "completed layer migrations.",
        f"Refactor goal: {goal}",
        "Planned contract changes:\n" + _safe_json_dumps(contract_changes, indent=2),
        "Layer execution digest and patch excerpts:\n"
        + _safe_json_dumps(layer_digest, indent=2),
    ]
    if halted_reason:
        sections.append(
            f"Note: Layer pipeline halted early due to `{halted_reason}`; account for skipped "
            "downstream layers in your verdict and `blocked_module_ids`."
        )
    sections.append(
        "Verification checklist:\n"
        "- Check every producer/consumer boundary matches the planned contract changes.\n"
        "- Confirm no breaking change leaked across layers and all migrated modules pass tests.\n"
        "- Flag any mismatch, missing adaptation, or skipped module with exact `severity` "
        "(`p0`, `p1`, or `p2`), `layer_index`, and `module_id`.\n"
        "- Set `verdict` to `block` whenever `zero_breakage` is false, `contract_consistent` is false, "
        "or any `p0`/`p1` issue exists.\n"
        "- Remain strictly read-only and call `finish` with schema-compliant JSON."
    )
    return "\n\n".join(sections)


def _normalize_verification(
    raw_verification: Any,
    layer_reports: Sequence[Dict[str, Any]],
    failed_module_ids: Sequence[str],
    skipped_module_ids: Sequence[str],
) -> Dict[str, Any]:
    any_layer_failed = any(not (isinstance(layer, dict) and layer.get("passed") is True) for layer in layer_reports)
    forced_blocked_ids = _dedupe_strings(list(failed_module_ids) + list(skipped_module_ids))
    if not isinstance(raw_verification, dict):
        return {
            "verdict": "block",
            "zero_breakage": False,
            "contract_consistent": False,
            "cross_layer_issues": [
                {
                    "severity": "p0",
                    "layer_index": -1,
                    "module_id": "verification",
                    "description": (
                        "Malformed Phase 3 verification result: expected JSON object, "
                        f"got {type(raw_verification).__name__}."
                    ),
                    "suggested_fix": "Re-run contract verification with schema-compliant JSON.",
                }
            ],
            "approved_module_ids": [],
            "blocked_module_ids": forced_blocked_ids,
            "summary": "Blocked due to malformed Phase 3 verification response.",
        }

    raw_verdict = raw_verification.get("verdict")
    verdict = raw_verdict.strip() if isinstance(raw_verdict, str) else "block"
    if verdict not in ("pass", "warn", "block"):
        verdict = "block"
    zero_breakage = raw_verification.get("zero_breakage") is True
    contract_consistent = raw_verification.get("contract_consistent") is True

    raw_issues = raw_verification.get("cross_layer_issues")
    issues: List[Dict[str, Any]] = []
    if not isinstance(raw_issues, list):
        issues.append(
            {
                "severity": "p0",
                "layer_index": -1,
                "module_id": "verification",
                "description": (
                    "Malformed verification field 'cross_layer_issues': "
                    f"expected list, got {type(raw_issues).__name__}."
                ),
                "suggested_fix": "Return cross_layer_issues as a list of issue objects.",
            }
        )
    else:
        for item in raw_issues:
            if not isinstance(item, dict):
                issues.append(
                    {
                        "severity": "p0",
                        "layer_index": -1,
                        "module_id": "verification",
                        "description": f"Malformed cross_layer_issues entry: {item!r}.",
                        "suggested_fix": "Return each issue as a schema-compliant JSON object.",
                    }
                )
                continue
            raw_sev = item.get("severity")
            sev = raw_sev.strip() if isinstance(raw_sev, str) else "p0"
            if sev not in ("p0", "p1", "p2"):
                sev = "p0"
            raw_lidx = item.get("layer_index")
            lidx = (
                raw_lidx
                if isinstance(raw_lidx, int) and not isinstance(raw_lidx, bool) and raw_lidx >= -1
                else -1
            )
            issues.append(
                {
                    "severity": sev,
                    "layer_index": lidx,
                    "module_id": _safe_text(item.get("module_id"), "unknown"),
                    "description": _safe_text(item.get("description")),
                    "suggested_fix": _safe_text(item.get("suggested_fix")),
                }
            )

    blocked_ids = _dedupe_strings(
        _normalize_string_list(raw_verification.get("blocked_module_ids")) + forced_blocked_ids
    )
    blocked_set = set(blocked_ids)
    approved_ids = [
        mid
        for mid in _normalize_string_list(raw_verification.get("approved_module_ids"))
        if mid not in blocked_set
    ]
    summary = _safe_text(raw_verification.get("summary"))

    has_blocking_issue = any(item.get("severity") in ("p0", "p1") for item in issues)
    if any_layer_failed or has_blocking_issue or not zero_breakage or not contract_consistent:
        if any_layer_failed and verdict != "block":
            suffix = "Overridden to 'block' because one or more layers failed or were skipped."
            summary = f"{summary} {suffix}".strip()
        verdict = "block"
        if any_layer_failed:
            zero_breakage = False

    return {
        "verdict": verdict,
        "zero_breakage": zero_breakage,
        "contract_consistent": contract_consistent,
        "cross_layer_issues": issues,
        "approved_module_ids": approved_ids,
        "blocked_module_ids": blocked_ids,
        "summary": summary,
    }


def _derive_overall_status(
    layer_reports: Sequence[Any],
    verification: Any,
) -> str:
    any_layer_failed = any(not (isinstance(layer, dict) and layer.get("passed") is True) for layer in layer_reports)
    if not isinstance(verification, dict):
        return "BLOCKED"
    raw_verdict = verification.get("verdict")
    verdict = raw_verdict.strip() if isinstance(raw_verdict, str) else "block"
    zero_breakage = verification.get("zero_breakage") is True
    contract_consistent = verification.get("contract_consistent") is True
    raw_issues = verification.get("cross_layer_issues")
    if not isinstance(raw_issues, list):
        return "BLOCKED"
    has_blocking_issue = any(
        not isinstance(item, dict)
        or _safe_text(item.get("severity")) not in ("p2",)
        for item in raw_issues
    )

    if (
        any_layer_failed
        or verdict not in ("pass", "warn")
        or not zero_breakage
        or not contract_consistent
        or has_blocking_issue
    ):
        return "BLOCKED"
    if verdict == "warn" or raw_issues:
        return "PASSED_WITH_WARNINGS"
    return "PASSED"


async def run_workflow_main(primitives: Dict[str, Any], wf_args: Dict[str, Any]) -> Dict[str, Any]:
    """Execute the 3-phase dependency-topology-safe layered refactor workflow.

    Args:
        primitives: Mapping containing `agent`, `parallel`, `pipeline`, `phase`,
            `log`, and `trajectory` callables matching the `run_workflow` contract.
        wf_args: Workflow configuration dictionary. Requires non-empty `"goal"`.

    Returns:
        Structured report dictionary including plan, per-layer module results
        (with full `unified_diff` strings), verification verdict, and final status.
    """
    agent = primitives["agent"]
    parallel = primitives["parallel"]
    pipeline = primitives["pipeline"]
    phase = primitives["phase"]
    log = primitives["log"]
    trajectory = primitives["trajectory"]

    cfg = wf_args if isinstance(wf_args, dict) else {}
    goal = str(cfg.get("goal") or "").strip()
    if not goal:
        raise ValueError("Missing required workflow arg: 'goal'.")

    contract_summary = _safe_text(cfg.get("contract_summary"))
    target_modules = _normalize_string_list(cfg.get("target_modules"))
    default_test_cmd = _safe_text(cfg.get("test_command"))
    base_ref = _safe_text(cfg.get("base_ref"), "HEAD") or "HEAD"
    workspaces = _normalize_string_list(cfg.get("workspaces"))
    architect_model = _validate_model(
        cfg.get("architect_model"),
        "architect_model",
        DEFAULT_ARCHITECT_MODEL,
    )
    worker_model = _validate_model(
        cfg.get("worker_model"),
        "worker_model",
        DEFAULT_WORKER_MODEL,
    )
    max_parallel_per_layer = _validate_positive_int(
        cfg.get("max_parallel_per_layer"),
        "max_parallel_per_layer",
        DEFAULT_MAX_PARALLEL_PER_LAYER,
        12,
    )
    max_layers = _validate_positive_int(
        cfg.get("max_layers"),
        "max_layers",
        DEFAULT_MAX_LAYERS,
        32,
    )
    diff_context_limit = _validate_positive_int(
        cfg.get("max_diff_context_chars"),
        "max_diff_context_chars",
        DEFAULT_MAX_DIFF_CONTEXT_CHARS,
        40000,
    )
    include_trajectory = bool(cfg.get("include_trajectory", False))
    trajectory_last = _validate_positive_int(
        cfg.get("trajectory_last"),
        "trajectory_last",
        DEFAULT_TRAJECTORY_LAST,
        100,
    )

    architect = agent(
        prompt=ARCHITECT_SYSTEM_PROMPT,
        role="Contract Architect",
        type_name="research",
        workspace="inherit",
        model=architect_model,
    )
    try:
        # Phase 1: Contract analysis and topological layer partitioning.
        phase("Phase 1: Contract Analysis & Topological Layering")
        trajectory_errors: List[Dict[str, Any]] = []
        if include_trajectory:
            trajectory_errors = await _collect_trajectory_errors(
                trajectory,
                trajectory_last,
                log,
            )
            log(f"Loaded {len(trajectory_errors)} failed command step(s) from trajectory.")

        plan_prompt = _build_plan_prompt(
            goal=goal,
            contract_summary=contract_summary,
            target_modules=target_modules,
            default_test_cmd=default_test_cmd,
            base_ref=base_ref,
            max_layers=max_layers,
            workspaces=workspaces,
            trajectory_errors=trajectory_errors,
        )
        try:
            plan = await architect(plan_prompt, schema=LAYER_PLAN_SCHEMA)
        except Exception as exc:
            err = f"Phase 1 architect invocation failed ({type(exc).__name__}): {exc}"
            log(f"[PLAN_INVALID] {err}")
            return {
                "workflow": WORKFLOW_NAME,
                "goal": goal,
                "base_ref": base_ref,
                "status": "PLAN_INVALID",
                "plan_errors": [err],
                "blocking_reasons": [err],
                "has_cycle": False,
                "cycles": [],
                "halted_reason": "architect_plan_exception",
                "plan": None,
                "layers": [],
                "verification": None,
                "architect_conversation_id": getattr(architect, "conversation_id", None),
            }

        normalized_layers, plan_errors, plan_cycles = _analyze_and_normalize_plan(plan, max_layers)
        plan_has_cycle = bool(plan_cycles) or (isinstance(plan, dict) and plan.get("has_cycle") is True)

        if plan_errors:
            for err in plan_errors:
                log(f"[PLAN_INVALID] {err}")
            return {
                "workflow": WORKFLOW_NAME,
                "goal": goal,
                "base_ref": base_ref,
                "status": "PLAN_INVALID",
                "plan_errors": plan_errors,
                "blocking_reasons": list(plan_errors),
                "has_cycle": plan_has_cycle,
                "cycles": plan_cycles,
                "halted_reason": "dependency_cycle" if plan_has_cycle else "plan_invalid",
                "plan": plan,
                "layers": [],
                "verification": None,
                "architect_conversation_id": getattr(architect, "conversation_id", None),
            }

        contract_changes = _normalize_string_list(plan.get("contract_changes"))
        if not normalized_layers:
            log("No modules require migration; finishing with NO_OP.")
            return {
                "workflow": WORKFLOW_NAME,
                "goal": goal,
                "base_ref": base_ref,
                "status": "NO_OP",
                "plan_errors": [],
                "blocking_reasons": [],
                "has_cycle": False,
                "cycles": [],
                "halted_reason": None,
                "plan": plan,
                "layers": [],
                "verification": None,
                "architect_conversation_id": getattr(architect, "conversation_id", None),
            }

        total_modules = sum(len(layer["modules"]) for layer in normalized_layers)
        log(
            f"Validated DAG: {len(normalized_layers)} layer(s), {total_modules} module(s), "
            f"max_parallel={max_parallel_per_layer}, worker_model={worker_model}."
        )

        # Phase 2: Serial outer pipeline over layers; parallel isolated branch workers per layer.
        completed_layers: List[Dict[str, Any]] = []
        halted_reason: List[Optional[str]] = [None]
        failed_module_ids: List[str] = []
        skipped_module_ids: List[str] = []
        blocking_reasons: List[str] = []

        def _make_worker(
            layer: Dict[str, Any],
            mod: Dict[str, Any],
            upstream_digest: List[Dict[str, Any]],
        ) -> Any:
            worker_prompt = _build_worker_prompt(
                goal=goal,
                contract_summary=contract_summary,
                contract_changes=contract_changes,
                layer=layer,
                mod=mod,
                default_test_cmd=default_test_cmd,
                base_ref=base_ref,
                upstream_digest=upstream_digest,
            )
            return agent(
                prompt=worker_prompt,
                schema=MODULE_MIGRATION_SCHEMA,
                role=f"L{layer['layer_index']} Migrate {mod['module_id']}",
                type_name="self",
                workspace="branch",
                model=worker_model,
            )

        async def _run_layer(layer: Dict[str, Any]) -> Dict[str, Any]:
            layer_idx = layer["layer_index"]
            layer_name = layer["name"]
            layer_modules = layer.get("modules") if isinstance(layer.get("modules"), list) else []
            phase(f"Phase 2: Layer {layer_idx} - {layer_name}")

            if halted_reason[0] is not None:
                log(f"Skipping layer {layer_idx} ({layer_name}) due to {halted_reason[0]}.")
                for mod in layer_modules:
                    if isinstance(mod, dict) and mod.get("module_id"):
                        skipped_module_ids.append(str(mod["module_id"]))
                report = {
                    "layer_index": layer_idx,
                    "name": layer_name,
                    "depends_on_layers": layer["depends_on_layers"],
                    "skipped": True,
                    "skip_reason": halted_reason[0],
                    "passed": False,
                    "failed_modules": [],
                    "modules": [],
                }
                completed_layers.append(report)
                return report

            if not layer_modules:
                reason = f"layer_{layer_idx}_empty_modules"
                halted_reason[0] = reason
                blocking_reasons.append(f"Layer {layer_idx} ({layer_name}) has an empty module list.")
                report = {
                    "layer_index": layer_idx,
                    "name": layer_name,
                    "depends_on_layers": layer["depends_on_layers"],
                    "skipped": False,
                    "skip_reason": reason,
                    "passed": False,
                    "failed_modules": [],
                    "modules": [],
                }
                completed_layers.append(report)
                return report

            upstream_digest = _summarize_completed_layers(completed_layers, diff_context_limit)
            module_results: List[Dict[str, Any]] = []
            batches = _chunk_items(layer_modules, max_parallel_per_layer)
            for batch in batches:
                try:
                    raw_batch_results = await parallel(
                        batch,
                        lambda mod, _layer=layer, _ctx=upstream_digest: _make_worker(_layer, mod, _ctx),
                    )
                except Exception as exc:
                    for mod in batch:
                        module_results.append(
                            {
                                "module_id": str(mod.get("module_id") or "unknown"),
                                "layer_index": layer_idx,
                                "status": "failed",
                                "changed_files": [],
                                "unified_diff": "",
                                "test_cmd": _safe_text(mod.get("test_cmd")),
                                "tests_passed": False,
                                "test_summary": (
                                    f"Branch worker execution failed ({type(exc).__name__}): {exc}"
                                ),
                                "contract_notes": "",
                                "failure_reasons": [f"worker_exception:{type(exc).__name__}"],
                                "blocking": True,
                            }
                        )
                    continue

                if not isinstance(raw_batch_results, (list, tuple)):
                    for mod in batch:
                        module_results.append(
                            {
                                "module_id": str(mod.get("module_id") or "unknown"),
                                "layer_index": layer_idx,
                                "status": "failed",
                                "changed_files": [],
                                "unified_diff": "",
                                "test_cmd": _safe_text(mod.get("test_cmd")),
                                "tests_passed": False,
                                "test_summary": (
                                    "Malformed parallel() return value: expected list, "
                                    f"got {type(raw_batch_results).__name__}."
                                ),
                                "contract_notes": "",
                                "failure_reasons": ["malformed_parallel_result"],
                                "blocking": True,
                            }
                        )
                    continue

                for idx, mod in enumerate(batch):
                    if idx < len(raw_batch_results):
                        module_results.append(
                            _normalize_module_result(raw_batch_results[idx], mod, layer_idx)
                        )
                    else:
                        module_results.append(
                            {
                                "module_id": str(mod.get("module_id") or "unknown"),
                                "layer_index": layer_idx,
                                "status": "failed",
                                "changed_files": [],
                                "unified_diff": "",
                                "test_cmd": _safe_text(mod.get("test_cmd")),
                                "tests_passed": False,
                                "test_summary": "Missing branch worker result for scheduled module.",
                                "contract_notes": "",
                                "failure_reasons": ["missing_worker_result"],
                                "blocking": True,
                            }
                        )

                for extra_idx in range(len(batch), len(raw_batch_results)):
                    extra_mod = {"module_id": f"unexpected-{extra_idx}", "test_cmd": ""}
                    normalized_extra = _normalize_module_result(
                        raw_batch_results[extra_idx],
                        extra_mod,
                        layer_idx,
                    )
                    normalized_extra["failure_reasons"] = _dedupe_strings(
                        normalized_extra["failure_reasons"] + ["unexpected_worker_result"]
                    )
                    normalized_extra["blocking"] = True
                    module_results.append(normalized_extra)

            failed_modules: List[Dict[str, Any]] = []
            for res in module_results:
                if _is_module_failure(res):
                    mid = str(res.get("module_id") or "unknown")
                    reasons = list(res.get("failure_reasons") or ["unknown_failure"])
                    failed_modules.append({"module_id": mid, "reasons": reasons})
                    failed_module_ids.append(mid)
                    blocking_reasons.append(
                        f"Layer {layer_idx} module '{mid}' blocked ({', '.join(reasons)})."
                    )

            layer_passed = len(failed_modules) == 0
            if not layer_passed:
                summary_tokens = [
                    f"{entry['module_id']}[{','.join(entry['reasons'])}]"
                    for entry in failed_modules
                ]
                halted_reason[0] = f"layer_{layer_idx}_failed:{','.join(summary_tokens)}"
                log(
                    f"Layer {layer_idx} ({layer_name}) blocked modules: "
                    f"{', '.join(summary_tokens)}."
                )
            else:
                log(f"Layer {layer_idx} ({layer_name}) completed ({len(module_results)} module(s)).")

            report = {
                "layer_index": layer_idx,
                "name": layer_name,
                "depends_on_layers": layer["depends_on_layers"],
                "skipped": False,
                "skip_reason": None,
                "passed": layer_passed,
                "failed_modules": failed_modules,
                "modules": module_results,
            }
            completed_layers.append(report)
            return report

        layer_reports = await pipeline(normalized_layers, _run_layer)
        if not isinstance(layer_reports, list):
            layer_reports = list(completed_layers)

        # Phase 3: Stateful architect verifies cross-layer contract consistency & zero breakage.
        phase("Phase 3: Cross-Layer Contract Verification")
        verification_digest = _summarize_completed_layers(layer_reports, diff_context_limit)
        verify_prompt = _build_verification_prompt(
            goal=goal,
            contract_changes=contract_changes,
            layer_digest=verification_digest,
            halted_reason=halted_reason[0],
        )
        try:
            raw_verification = await architect(verify_prompt, schema=CONTRACT_VERIFICATION_SCHEMA)
        except Exception as exc:
            err = f"Phase 3 architect verification failed ({type(exc).__name__}): {exc}"
            blocking_reasons.append(err)
            raw_verification = {
                "verdict": "block",
                "zero_breakage": False,
                "contract_consistent": False,
                "cross_layer_issues": [
                    {
                        "severity": "p0",
                        "layer_index": -1,
                        "module_id": "verification",
                        "description": err,
                        "suggested_fix": "Inspect architect logs and retry verification.",
                    }
                ],
                "approved_module_ids": [],
                "blocked_module_ids": _dedupe_strings(failed_module_ids + skipped_module_ids),
                "summary": err,
            }

        verification = _normalize_verification(
            raw_verification,
            layer_reports,
            failed_module_ids,
            skipped_module_ids,
        )
        overall_status = _derive_overall_status(layer_reports, verification)
        if overall_status == "BLOCKED" and not blocking_reasons:
            summary_note = _safe_text(verification.get("summary"))
            if summary_note:
                blocking_reasons.append(summary_note)
            else:
                blocking_reasons.append("Phase 3 contract verification returned BLOCKED.")
        log(
            f"Verification verdict={verification.get('verdict')} "
            f"zero_breakage={verification.get('zero_breakage')} "
            f"contract_consistent={verification.get('contract_consistent')} "
            f"status={overall_status}"
        )

        return {
            "workflow": WORKFLOW_NAME,
            "goal": goal,
            "base_ref": base_ref,
            "status": overall_status,
            "plan_errors": [],
            "blocking_reasons": _dedupe_strings(blocking_reasons),
            "has_cycle": False,
            "cycles": [],
            "halted_reason": halted_reason[0],
            "plan": plan,
            "layers": layer_reports,
            "verification": verification,
            "architect_conversation_id": getattr(architect, "conversation_id", None),
        }
    finally:
        del architect


if "agent" in globals():
    _primitives = {
        "agent": agent,
        "parallel": parallel,
        "pipeline": pipeline,
        "phase": phase,
        "log": log,
        "trajectory": trajectory,
    }
    _wf_args = dict(args) if "args" in globals() and isinstance(args, dict) else {}
    if "workspaces" not in _wf_args and "WORKSPACES" in globals() and WORKSPACES:
        _wf_args["workspaces"] = list(WORKSPACES)
    _report = await run_workflow_main(_primitives, _wf_args)
    print(_safe_json_dumps(_report, indent=2))
