import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { lintWorkflowPaths } from '../../../scripts/workflow-lint.mjs';

const SKILLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKFLOW_SCRIPTS_DIR = path.join(SKILLS_DIR, 'agy-workflow-orchestration', 'scripts');

const EXPECTED_BLUEPRINTS = [
  'competing_hypotheses_debug.py',
  'doc_code_drift_hunter.py',
  'flaky_test_isolator.py',
  'pr_multi_angle_gate.py',
  'safe_layered_refactor.py',
];

const PYTHON_HARNESS = String.raw`
import ast
import asyncio
import inspect
import json
import pathlib
import sys
import tempfile
import types

scripts_dir = pathlib.Path(sys.argv[1])


async def load_blueprint(filename):
    script_path = scripts_dir / filename
    source = script_path.read_text(encoding="utf-8")
    assert "\r" not in source, f"{filename} must use LF line endings"
    code = compile(source, str(script_path), "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    ns = {"__name__": f"bp_{script_path.stem}", "__file__": str(script_path)}
    res = eval(code, ns)
    if inspect.iscoroutine(res):
        await res
    assert callable(ns.get("run_workflow_main")), f"{filename} missing run_workflow_main"
    return ns


class MockAgentHandle:
    def __init__(self, runtime, prompt, schema, role, type_name, workspace, model):
        self.runtime = runtime
        self.prompt = prompt
        self.default_schema = schema
        self.role = role
        self.type_name = type_name
        self.workspace = workspace
        self.model = model
        self.conversation_id = f"conv-{runtime.next_id()}"
        self._awaited_directly = False
        self._called = False
        self.turns = []
        assert workspace in {"inherit", "branch", "share"}, f"invalid workspace: {workspace}"

    def _run_turn(self, prompt, schema):
        effective_schema = schema if schema is not None else self.default_schema
        assert effective_schema is not None, f"missing schema for role={self.role}"
        result = self.runtime.responder(self, prompt, effective_schema)
        self.turns.append({"prompt": prompt, "schema": effective_schema, "result": result})
        return result

    def __call__(self, prompt, schema=None):
        assert not self._awaited_directly, f"handle {self.role} both awaited and called"
        self._called = True

        async def _coro():
            return self._run_turn(prompt, schema)

        return _coro()

    def __await__(self):
        assert not self._called, f"handle {self.role} both called and awaited"
        self._awaited_directly = True

        async def _coro():
            return self._run_turn(self.prompt, self.default_schema)

        return _coro().__await__()


class MockRuntime:
    def __init__(self, responder, trajectory_steps=None):
        self.responder = responder
        self.trajectory_steps = list(trajectory_steps or [])
        self.phases = []
        self.logs = []
        self.handles = []
        self.events = []
        self._seq = 0

    def next_id(self):
        self._seq += 1
        return self._seq

    def primitives(self):
        def agent(prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None):
            handle = MockAgentHandle(self, prompt, schema, role, type_name, workspace, model)
            self.handles.append(handle)
            return handle

        async def parallel(items, fn):
            self.events.append(("parallel", len(items)))
            return [await fn(item) for item in items]

        async def pipeline(items, fn):
            self.events.append(("pipeline", len(items)))
            out = []
            for item in items:
                out.append(await fn(item))
            return out

        def phase(name):
            self.phases.append(name)
            self.events.append(("phase", name))

        def log(*values):
            self.logs.append(" ".join(str(v) for v in values))

        async def trajectory(last=None, types=None, tools=None, min_index=None, max_index=None):
            return list(self.trajectory_steps)

        return {
            "agent": agent,
            "parallel": parallel,
            "pipeline": pipeline,
            "phase": phase,
            "log": log,
            "trajectory": trajectory,
        }


async def test_competing_hypotheses_debug():
    ns = await load_blueprint("competing_hypotheses_debug.py")
    steps = [
        types.SimpleNamespace(
            index=4,
            status="CLEARED",
            args={"CommandLine": "npm test"},
            output=None,
        ),
        types.SimpleNamespace(
            index=7,
            status="ERROR",
            args={"CommandLine": "pytest -q"},
            output="AssertionError: expected 200 got 500\nCommand exited with code 1",
        ),
    ]
    lead_turns = []

    def responder(handle, prompt, schema):
        if handle.role == "Lead Judge":
            lead_turns.append(handle.conversation_id)
            if len(lead_turns) == 1:
                return {
                    "failure_summary": "Endpoint returns 500 after refactor",
                    "error_signatures": ["AssertionError: expected 200 got 500"],
                    "hypotheses": [
                        {
                            "id": "H1",
                            "title": "Bad config",
                            "claim": "Missing env key",
                            "falsification_test": "Check default fallback",
                            "confirmation_test": "Verify KeyError path",
                            "target_paths": ["src/config.py"],
                        },
                        {
                            "id": "H2",
                            "title": "Null DTO field",
                            "claim": "Serializer drops required field",
                            "falsification_test": "Check JSON payload",
                            "confirmation_test": "Verify handler raises ValueError",
                            "target_paths": ["src/api.py"],
                        },
                        {
                            "id": "H3",
                            "title": "Stale cache",
                            "claim": "Old key reused",
                            "falsification_test": "Check cache TTL",
                            "confirmation_test": "Verify stale hit",
                            "target_paths": ["src/cache.py"],
                        },
                    ],
                }
            return {
                "status": "resolved",
                "winning_hypothesis_id": "H2",
                "confidence": 0.91,
                "root_cause": "Serializer omits required status field",
                "evidence_chain": ["src/api.py:42 drops status field"],
                "falsified_hypotheses": [
                    {"hypothesis_id": "H1", "reason": "Fallback exists", "key_location": "src/config.py:12"},
                    {"hypothesis_id": "H3", "reason": "Cache disabled in tests", "key_location": "src/cache.py:8"},
                ],
                "minimal_fix_plan": ["Restore status field in serializer"],
                "verification_command": "pytest -q",
            }
        assert handle.model == "flash"
        assert handle.workspace == "inherit"
        hid = handle.role.split()[-1]
        is_winner = hid == "H2"
        return {
            "hypothesis_id": hid,
            "verdict": "confirmed" if is_winner else "falsified",
            "confidence": 0.9 if is_winner else 0.2,
            "confirming_evidence": (
                [{"location": "src/api.py:42", "observation": "field omitted", "relevance": "causes 500"}]
                if is_winner
                else []
            ),
            "falsifying_evidence": (
                []
                if is_winner
                else [{"location": "src/config.py:12", "observation": "not triggered", "relevance": "ruled out"}]
            ),
            "summary": f"Checked {hid}",
        }

    rt = MockRuntime(responder, trajectory_steps=steps)
    report = await ns["run_workflow_main"](rt.primitives(), {"repo_root": "."})
    assert report["status"] == "resolved"
    assert report["cleared_steps"] == [4]
    assert report["failures_captured"] == 1
    assert report["verdict_counts"] == {"confirmed": 1, "falsified": 2, "inconclusive": 0}
    assert len(lead_turns) == 2 and lead_turns[0] == lead_turns[1]
    assert report["lead_conversation_id"] == lead_turns[0]
    assert len(rt.phases) == 3
    return "competing_hypotheses_debug"


async def test_safe_layered_refactor():
    ns = await load_blueprint("safe_layered_refactor.py")
    architect_turns = []
    worker_order = []

    def responder(handle, prompt, schema):
        if handle.role == "Contract Architect":
            architect_turns.append(handle.conversation_id)
            if len(architect_turns) == 1:
                return {
                    "contract_changes": ["Rename fetch() -> fetch_records()"],
                    "layers": [
                        {
                            "layer_index": 0,
                            "name": "core",
                            "depends_on_layers": [],
                            "modules": [
                                {
                                    "module_id": "core",
                                    "path": "pkg/core",
                                    "depends_on": [],
                                    "change_scope": "Add fetch_records",
                                    "test_cmd": "pytest pkg/core",
                                }
                            ],
                        },
                        {
                            "layer_index": 1,
                            "name": "consumers",
                            "depends_on_layers": [0],
                            "modules": [
                                {
                                    "module_id": "service",
                                    "path": "pkg/service",
                                    "depends_on": ["core"],
                                    "change_scope": "Call fetch_records",
                                    "test_cmd": "pytest pkg/service",
                                },
                                {
                                    "module_id": "api",
                                    "path": "pkg/api",
                                    "depends_on": ["core"],
                                    "change_scope": "Expose fetch_records",
                                    "test_cmd": "pytest pkg/api",
                                },
                            ],
                        },
                    ],
                    "risks": [],
                    "has_cycle": False,
                    "cycle_details": "",
                }
            return {
                "verdict": "pass",
                "zero_breakage": True,
                "contract_consistent": True,
                "cross_layer_issues": [],
                "approved_module_ids": ["core", "service", "api"],
                "blocked_module_ids": [],
                "summary": "All layers migrated cleanly.",
            }
        assert handle.workspace == "branch"
        assert handle.model == "flash"
        mod_id = handle.role.split()[-1]
        layer_idx = 0 if mod_id == "core" else 1
        worker_order.append((layer_idx, mod_id))
        return {
            "module_id": mod_id,
            "layer_index": layer_idx,
            "status": "migrated",
            "changed_files": [f"pkg/{mod_id}/client.py"],
            "unified_diff": f"--- a/pkg/{mod_id}/client.py\n+++ b/pkg/{mod_id}/client.py\n",
            "test_cmd": f"pytest pkg/{mod_id}",
            "tests_passed": True,
            "test_summary": "1 passed",
            "contract_notes": "Aligned with fetch_records",
        }

    rt = MockRuntime(responder)
    report = await ns["run_workflow_main"](
        rt.primitives(),
        {"goal": "Rename fetch to fetch_records", "target_modules": ["pkg/core", "pkg/service", "pkg/api"]},
    )
    assert report["status"] == "PASSED"
    assert [idx for idx, _ in worker_order] == [0, 1, 1]
    assert len(architect_turns) == 2 and architect_turns[0] == architect_turns[1]
    assert report["architect_conversation_id"] == architect_turns[0]
    assert len(report["layers"]) == 2
    return "safe_layered_refactor"


async def test_pr_multi_angle_gate():
    ns = await load_blueprint("pr_multi_angle_gate.py")
    steps = [
        types.SimpleNamespace(index=2, status="CLEARED", args={}, output=None),
        types.SimpleNamespace(
            index=3,
            status="ERROR",
            tool="run_command",
            args={"CommandLine": "npm test"},
            output="FAIL auth middleware",
        ),
    ]
    editor_turns = []

    def responder(handle, prompt, schema):
        if handle.role == "chief_editor":
            editor_turns.append(handle.conversation_id)
            if len(editor_turns) == 1:
                return {
                    "candidates": [
                        {
                            "id": "GATE-001",
                            "severity": "P0",
                            "source_angles": ["security-auth", "test-coverage-blindspots"],
                            "merged_from_ids": ["SEC-1", "TEST-1"],
                            "title": "Missing tenant check",
                            "file": "src/auth.py",
                            "location": "L42",
                            "repro_path": "Request /items/2 with tenant A token",
                            "evidence": "src/auth.py:42 skips tenant_id comparison",
                            "impact": "Cross-tenant read",
                            "fix_suggestion": "Check item.tenant_id == user.tenant_id",
                        },
                        {
                            "id": "GATE-002",
                            "severity": "P2",
                            "source_angles": ["context-docs-sync"],
                            "merged_from_ids": ["DOC-1"],
                            "title": "CLI flag missing in README",
                            "file": "README.md",
                            "location": "L18",
                            "repro_path": "Compare --strict flag against README",
                            "evidence": "README.md omits --strict",
                            "impact": "Doc drift",
                            "fix_suggestion": "Document --strict",
                        },
                    ],
                    "dropped": [
                        {
                            "source_angle": "context-docs-sync",
                            "summary": "Prefer single quotes",
                            "reason": "subjective_style",
                        }
                    ],
                    "dedupe_notes": "Merged overlapping auth finding.",
                }
            return {
                "verdict_table": [
                    {
                        "id": "GATE-001",
                        "severity": "P0",
                        "source_angles": ["security-auth", "test-coverage-blindspots"],
                        "merged_from_ids": ["SEC-1", "TEST-1"],
                        "title": "Missing tenant check",
                        "file": "src/auth.py",
                        "location": "L42",
                        "repro_path": "Request /items/2 with tenant A token",
                        "evidence": "src/auth.py:42 skips tenant_id comparison",
                        "impact": "Cross-tenant read",
                        "fix_suggestion": "Check item.tenant_id == user.tenant_id",
                    },
                    {
                        "id": "GATE-002",
                        "severity": "P2",
                        "source_angles": ["context-docs-sync"],
                        "merged_from_ids": ["DOC-1"],
                        "title": "CLI flag missing in README",
                        "file": "README.md",
                        "location": "L18",
                        "repro_path": "Compare --strict flag against README",
                        "evidence": "README.md omits --strict",
                        "impact": "Doc drift",
                        "fix_suggestion": "Document --strict",
                    },
                ],
                "dropped": [
                    {
                        "source_angle": "context-docs-sync",
                        "summary": "Prefer single quotes",
                        "reason": "subjective_style",
                    }
                ],
                "gate_decision": "PASS",
                "executive_summary": "Deterministic gate will override to BLOCK on P0.",
            }
        assert handle.model == "flash"
        assert handle.workspace == "inherit"
        angle = handle.role.replace("review-", "")
        findings = []
        if angle == "security-auth":
            findings.append(
                {
                    "id": "SEC-1",
                    "severity": "P0",
                    "angle": angle,
                    "title": "Missing tenant check",
                    "file": "src/auth.py",
                    "location": "L42",
                    "repro_path": "Request /items/2 with tenant A token",
                    "evidence": "src/auth.py:42",
                    "impact": "Cross-tenant read",
                    "fix_suggestion": "Add tenant check",
                }
            )
        elif angle == "test-coverage-blindspots":
            findings.append(
                {
                    "id": "TEST-1",
                    "severity": "P1",
                    "angle": angle,
                    "title": "Missing tenant check",
                    "file": "src/auth.py",
                    "location": "L42",
                    "repro_path": "No negative test for tenant B",
                    "evidence": "tests/test_auth.py",
                    "impact": "Regression undetected",
                    "fix_suggestion": "Add negative auth test",
                }
            )
        return {
            "angle": angle,
            "status": "findings" if findings else "pass",
            "summary": f"Reviewed {angle}",
            "findings": findings,
            "checked_targets": ["src/auth.py"],
            "unverified_gaps": [],
        }

    rt = MockRuntime(responder, trajectory_steps=steps)
    report = await ns["run_workflow_main"](
        rt.primitives(),
        {"diff_summary": "Updated auth middleware", "collect_git_context": False},
    )
    assert report["gate"] == "BLOCK"
    assert report["passed"] is False
    assert report["counts"]["P0"] == 1
    assert report["counts"]["P2"] == 1
    assert report["counts"]["dropped"] == 1
    assert len(report["reviewer_reports"]) == 5
    assert len(editor_turns) == 2 and editor_turns[0] == editor_turns[1]
    assert report["editor_conversation_id"] == editor_turns[0]
    assert report["cleared_trajectory_steps"] == [2]
    return "pr_multi_angle_gate"


async def test_flaky_test_isolator():
    ns = await load_blueprint("flaky_test_isolator.py")
    steps = [
        types.SimpleNamespace(index=1, status="CLEARED", args={}, output=None),
        types.SimpleNamespace(
            index=5,
            status="ERROR",
            args={"CommandLine": "pytest tests/test_ws.py"},
            output="TimeoutError: timed out waiting for socket",
        ),
    ]
    inv_turns = []

    def responder(handle, prompt, schema):
        if handle.role == "Flaky Test Investigator":
            inv_turns.append(handle.conversation_id)
            if len(inv_turns) == 1:
                return {
                    "flaky_detected": True,
                    "suspect_tests": ["tests/test_ws.py::test_reconnect"],
                    "test_commands": ["pytest tests/test_ws.py::test_reconnect"],
                    "error_signatures": [
                        {
                            "id": "SIG-1",
                            "test_name": "tests/test_ws.py::test_reconnect",
                            "error_pattern": "TimeoutError",
                            "source_step_indices": [5],
                            "suspected_dimensions": ["timing_async_race"],
                        }
                    ],
                    "summary": "Intermittent timeout race.",
                }
            return {
                "status": "isolated",
                "primary_root_cause": "timing_async_race",
                "deterministic_repro_command": "pytest tests/test_ws.py::test_reconnect -k reconnect",
                "repro_conditions": ["Inject 50ms scheduler delay"],
                "root_cause_summary": "Fixed sleep shorter than async startup.",
                "recommended_patch_diff": "--- a/tests/test_ws.py\n+++ b/tests/test_ws.py\n",
                "affected_files": ["tests/test_ws.py"],
                "follow_up_guardrails": ["Await readiness event instead of sleep"],
            }
        assert handle.workspace == "branch"
        assert handle.model == "flash"
        if handle.role.startswith("Verify Patch"):
            return {
                "dimension": "timing_async_race",
                "patch_applied": True,
                "runs_executed": 5,
                "failures_after_patch": 0,
                "verified": True,
                "notes": "5/5 stable after readiness wait.",
            }
        if "Timing" in handle.role:
            return {
                "dimension": "timing_async_race",
                "reproduced": True,
                "attempts": 5,
                "failures": 4,
                "repro_rate": 0.8,
                "repro_command": "pytest tests/test_ws.py::test_reconnect",
                "deterministic_trigger": "Add 50ms delay",
                "evidence_summary": "Reproduced 4/5 times",
                "root_cause_hypothesis": "sleep(0.05) race",
                "affected_files": ["tests/test_ws.py"],
                "proposed_patch_diff": "--- a/tests/test_ws.py\n+++ b/tests/test_ws.py\n",
                "confidence": "high",
            }
        dim = "shared_state_order" if "Shared" in handle.role else "external_port_fs_leak"
        return {
            "dimension": dim,
            "reproduced": False,
            "attempts": 3,
            "failures": 0,
            "repro_rate": 0.0,
            "repro_command": "",
            "deterministic_trigger": "",
            "evidence_summary": "Not reproduced",
            "root_cause_hypothesis": "",
            "affected_files": [],
            "proposed_patch_diff": "",
            "confidence": "none",
        }

    rt = MockRuntime(responder, trajectory_steps=steps)
    report = await ns["run_workflow_main"](
        rt.primitives(),
        {"repo_root": ".", "verify_patches": True},
    )
    assert report["status"] == "isolated"
    assert report["cleared_step_indices"] == [1]
    assert len(report["probes"]) == 3
    assert len(report["verifications"]) == 1
    assert report["verifications"][0]["verified"] is True
    assert len(inv_turns) == 2 and inv_turns[0] == inv_turns[1]
    return "flaky_test_isolator"


async def test_doc_code_drift_hunter():
    ns = await load_blueprint("doc_code_drift_hunter.py")
    with tempfile.TemporaryDirectory() as tmp:
        root = pathlib.Path(tmp)
        (root / "README.md").write_text("# Demo\nUse " + chr(96) + "--strict" + chr(96) + ".\n", encoding="utf-8")
        (root / "docs").mkdir()
        (root / "docs" / "cli.md").write_text("Env " + chr(96) + "OLD_FLAG" + chr(96) + " enables mode.\n", encoding="utf-8")

        auditor_turns = []

        def responder(handle, prompt, schema):
            if handle.role == "Drift Auditor":
                auditor_turns.append(handle.conversation_id)
                if "Extract declared documentation contracts" in prompt:
                    return {
                        "contracts": [
                            {
                                "kind": "cli_flag",
                                "symbol": "--strict",
                                "doc_file": "README.md",
                                "doc_line": 2,
                                "declared_claim": "Supports --strict",
                                "excerpt": "Use " + chr(96) + "--strict" + chr(96) + ".",
                            },
                            {
                                "kind": "cli_flag",
                                "symbol": "--strict",
                                "doc_file": "README.md",
                                "doc_line": 2,
                                "declared_claim": "Duplicate entry",
                                "excerpt": "Use " + chr(96) + "--strict" + chr(96) + ".",
                            },
                            {
                                "kind": "env_var",
                                "symbol": "OLD_FLAG",
                                "doc_file": "docs/cli.md",
                                "doc_line": 1,
                                "declared_claim": "OLD_FLAG enables mode",
                                "excerpt": "Env " + chr(96) + "OLD_FLAG" + chr(96) + " enables mode.",
                            },
                        ],
                        "skipped_notes": [],
                    }
                return {
                    "patches": [
                        {
                            "contract_id": "C0002",
                            "doc_file": "docs/cli.md",
                            "start_line": 1,
                            "end_line": 1,
                            "original_snippet": "Env " + chr(96) + "OLD_FLAG" + chr(96) + " enables mode.",
                            "replacement_snippet": "Env " + chr(96) + "NEW_FLAG" + chr(96) + " enables mode.",
                            "unified_diff": "--- a/docs/cli.md\n+++ b/docs/cli.md\n",
                            "rationale": "Renamed in source.",
                        }
                    ],
                    "unpatchable_ids": [],
                }
            assert handle.model == "flash"
            assert handle.workspace == "inherit"
            return {
                "results": [
                    {
                        "contract_id": "C0001",
                        "status": "verified",
                        "evidence_file": "bin/cli.mjs",
                        "evidence_line": 10,
                        "actual_behavior": "--strict supported",
                        "mismatch_summary": "",
                        "confidence": "high",
                    },
                    {
                        "contract_id": "C0002",
                        "status": "drifted",
                        "evidence_file": "src/env.mjs",
                        "evidence_line": 4,
                        "actual_behavior": "Renamed to NEW_FLAG",
                        "mismatch_summary": "Doc references OLD_FLAG",
                        "confidence": "high",
                    },
                ]
            }

        rt = MockRuntime(responder)
        report = await ns["run_workflow_main"](
            rt.primitives(),
            {"repo_root": str(root), "source_roots": ["src", "bin"]},
        )
        assert report["status"] == "DRIFT_FOUND"
        assert report["contracts_extracted"] == 3
        assert report["contracts_deduplicated"] == 2
        assert report["summary"]["verified"] == 1
        assert report["summary"]["drifted"] == 1
        assert report["summary"]["patch_count"] == 1
        assert report["uncovered_drift_ids"] == []
        assert len(auditor_turns) == 2 and auditor_turns[0] == auditor_turns[1]
        return "doc_code_drift_hunter"


async def main():
    passed = [
        await test_competing_hypotheses_debug(),
        await test_safe_layered_refactor(),
        await test_pr_multi_angle_gate(),
        await test_flaky_test_isolator(),
        await test_doc_code_drift_hunter(),
    ]
    print(json.dumps({"passed": passed}))


asyncio.run(main())
`;

const PYTHON_BOUNDARY_HARNESS = String.raw`
import ast
import asyncio
import inspect
import json
import pathlib
import sys
import tempfile
import types

scripts_dir = pathlib.Path(sys.argv[1])


async def load_blueprint(filename):
    script_path = scripts_dir / filename
    source = script_path.read_text(encoding="utf-8")
    code = compile(source, str(script_path), "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)
    ns = {"__name__": f"bp_edge_{script_path.stem}", "__file__": str(script_path)}
    res = eval(code, ns)
    if inspect.iscoroutine(res):
        await res
    return ns


class EdgeAgentHandle:
    def __init__(self, runtime, prompt, schema, role, type_name, workspace, model):
        self.runtime = runtime
        self.prompt = prompt
        self.default_schema = schema
        self.role = role
        self.type_name = type_name
        self.workspace = workspace
        self.model = model
        self.conversation_id = f"edge-conv-{runtime.next_id()}"

    def __call__(self, prompt, schema=None):
        async def _coro():
            return self.runtime.responder(self, prompt, schema if schema is not None else self.default_schema)

        return _coro()

    def __await__(self):
        async def _coro():
            return self.runtime.responder(self, self.prompt, self.default_schema)

        return _coro().__await__()


class EdgeRuntime:
    def __init__(self, responder, trajectory_steps=None):
        self.responder = responder
        self.trajectory_steps = list(trajectory_steps or [])
        self.roles = []
        self._seq = 0

    def next_id(self):
        self._seq += 1
        return self._seq

    def primitives(self):
        def agent(prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None):
            self.roles.append(role)
            return EdgeAgentHandle(self, prompt, schema, role, type_name, workspace, model)

        async def parallel(items, fn):
            return [await fn(item) for item in items]

        async def pipeline(items, fn):
            return [await fn(item) for item in items]

        async def trajectory(**_kwargs):
            return list(self.trajectory_steps)

        return {
            "agent": agent,
            "parallel": parallel,
            "pipeline": pipeline,
            "phase": lambda _name: None,
            "log": lambda *_args: None,
            "trajectory": trajectory,
        }


async def test_chd_empty_and_cleared_trajectory():
    ns = await load_blueprint("competing_hypotheses_debug.py")
    rt_empty = EdgeRuntime(lambda *_args: (_ for _ in ()).throw(AssertionError("agent should not run")), trajectory_steps=[])
    rep_empty = await ns["run_workflow_main"](rt_empty.primitives(), {"repo_root": ".", "max_hypotheses": 1})
    assert rep_empty["status"] == "no_failures"
    assert rep_empty["failures_captured"] == 0
    assert rep_empty["lead_conversation_id"] is None
    assert rep_empty["single_hypothesis_degraded"] is False

    cleared = [types.SimpleNamespace(index=9, status="CLEARED", args={"CommandLine": "npm test"}, output=None)]
    rt_cleared = EdgeRuntime(lambda *_args: (_ for _ in ()).throw(AssertionError("agent should not run")), trajectory_steps=cleared)
    rep_cleared = await ns["run_workflow_main"](rt_cleared.primitives(), {"repo_root": "."})
    assert rep_cleared["status"] == "no_failures"
    assert rep_cleared["cleared_steps"] == [9]
    assert rep_cleared["failures_captured"] == 0
    return "chd_empty_trajectory"


async def test_slr_circular_dependency():
    ns = await load_blueprint("safe_layered_refactor.py")

    def responder(_handle, _prompt, _schema):
        return {
            "contract_changes": ["breaking change"],
            "layers": [
                {
                    "layer_index": 0,
                    "name": "cycle",
                    "depends_on_layers": [],
                    "modules": [
                        {"module_id": "a", "path": "pkg/a", "depends_on": ["b"], "change_scope": "x", "test_cmd": "true"},
                        {"module_id": "b", "path": "pkg/b", "depends_on": ["a"], "change_scope": "y", "test_cmd": "true"},
                    ],
                }
            ],
            "risks": [],
            "has_cycle": False,
            "cycle_details": "",
        }

    rt = EdgeRuntime(responder)
    rep = await ns["run_workflow_main"](rt.primitives(), {"goal": "refactor", "target_modules": ["pkg/a", "pkg/b"]})
    assert rep["status"] == "PLAN_INVALID"
    assert rep["has_cycle"] is True
    assert rep["halted_reason"] == "dependency_cycle"
    assert rep["cycles"] and rep["cycles"][0]["path"] == ["a", "b", "a"]
    return "slr_circular_dependency"


async def test_pr_gate_severity_normalization_and_fast_pass():
    ns = await load_blueprint("pr_multi_angle_gate.py")
    assert ns["_normalize_severity"]("p0") == ("P0", True)
    assert ns["_normalize_severity"]("CRITICAL") == ("P0", True)
    assert ns["_normalize_severity"]("p1") == ("P1", True)
    assert ns["_normalize_severity"]("low") == ("P2", True)
    assert ns["_normalize_severity"]("unknown-sev") == ("P2", False)

    # 0-finding fast green-light skips chief_editor completely.
    def pass_responder(handle, _prompt, _schema):
        return {
            "angle": handle.role.replace("review-", ""),
            "status": "pass",
            "summary": "clean",
            "findings": [],
            "checked_targets": [],
            "unverified_gaps": [],
        }

    rt_clean = EdgeRuntime(pass_responder)
    rep_clean = await ns["run_workflow_main"](rt_clean.primitives(), {"diff_summary": "clean", "collect_git_context": False})
    assert rep_clean["gate"] == "PASS"
    assert rep_clean["passed"] is True
    assert "chief_editor" not in rt_clean.roles
    assert rep_clean["editor_conversation_id"] is None

    # Mixed-case severity normalization + deduplication retaining highest severity.
    editor_turns = []

    def mixed_responder(handle, _prompt, _schema):
        if handle.role == "chief_editor":
            editor_turns.append(handle.conversation_id)
            if len(editor_turns) == 1:
                return {
                    "candidates": [
                        {"id": "G1", "severity": "critical", "source_angles": ["security-auth"], "merged_from_ids": ["S1"], "title": "Bug", "file": "a.py", "location": "L1", "repro_path": "r", "evidence": "e", "impact": "i", "fix_suggestion": "f"},
                        {"id": "G2", "severity": "p1", "source_angles": ["correctness"], "merged_from_ids": ["C1"], "title": "Bug", "file": "a.py", "location": "L1", "repro_path": "r", "evidence": "e", "impact": "i", "fix_suggestion": "f"},
                        {"id": "G3", "severity": "weird", "source_angles": ["docs"], "merged_from_ids": ["D1"], "title": "Doc", "file": "README.md", "location": "L2", "repro_path": "r", "evidence": "e", "impact": "i", "fix_suggestion": "f"},
                    ],
                    "dropped": [],
                    "dedupe_notes": "",
                }
            return {
                "verdict_table": [
                    {"id": "G1", "severity": "critical", "source_angles": ["security-auth"], "merged_from_ids": ["S1"], "title": "Bug", "file": "a.py", "location": "L1", "repro_path": "r", "evidence": "e", "impact": "i", "fix_suggestion": "f"},
                    {"id": "G2", "severity": "p1", "source_angles": ["correctness"], "merged_from_ids": ["C1"], "title": "Bug", "file": "a.py", "location": "L1", "repro_path": "r", "evidence": "e", "impact": "i", "fix_suggestion": "f"},
                    {"id": "G3", "severity": "weird", "source_angles": ["docs"], "merged_from_ids": ["D1"], "title": "Doc", "file": "README.md", "location": "L2", "repro_path": "r", "evidence": "e", "impact": "i", "fix_suggestion": "f"},
                ],
                "dropped": [],
                "gate_decision": "PASS",
                "executive_summary": "test override",
            }
        angle = handle.role.replace("review-", "")
        if angle == "security-auth":
            return {
                "angle": angle,
                "status": "findings",
                "summary": "found",
                "findings": [
                    {"id": "S1", "severity": "p0", "angle": angle, "title": "Bug", "file": "a.py", "location": "L1", "repro_path": "r", "evidence": "e", "impact": "i", "fix_suggestion": "f"}
                ],
                "checked_targets": [],
                "unverified_gaps": [],
            }
        return {"angle": angle, "status": "pass", "summary": "ok", "findings": [], "checked_targets": [], "unverified_gaps": []}

    rt_mixed = EdgeRuntime(mixed_responder)
    rep_mixed = await ns["run_workflow_main"](rt_mixed.primitives(), {"diff_summary": "mixed", "collect_git_context": False})
    assert rep_mixed["gate"] == "BLOCK"
    assert rep_mixed["passed"] is False
    assert rep_mixed["counts"]["P0"] == 1
    assert rep_mixed["counts"]["P1"] == 0
    assert rep_mixed["counts"]["P2"] == 1
    assert [item["severity"] for item in rep_mixed["verdict_table"]] == ["P0", "P2"]
    return "pr_gate_severity_normalization"


async def test_flaky_cold_start_and_attempt_clamping():
    ns = await load_blueprint("flaky_test_isolator.py")

    def responder(handle, _prompt, _schema):
        if handle.role == "Flaky Test Investigator":
            return {
                "flaky_detected": False,
                "suspect_tests": ["tests/t.py"],
                "test_commands": ["pytest tests/t.py"],
                "error_signatures": [],
                "summary": "cold start",
            }
        return {
            "dimension": "timing_async_race",
            "reproduced": False,
            "attempts": 1,
            "failures": 0,
            "repro_rate": 0.0,
            "repro_command": "",
            "deterministic_trigger": "",
            "evidence_summary": "not reproduced",
            "root_cause_hypothesis": "",
            "affected_files": [],
            "proposed_patch_diff": "",
            "confidence": "none",
        }

    rt_high = EdgeRuntime(responder, trajectory_steps=[])
    rep_high = await ns["run_workflow_main"](rt_high.primitives(), {"repo_root": ".", "max_attempts": 999})
    assert rep_high["cold_start"] is True
    assert rep_high["status"] == "no_failures_detected"
    assert rep_high["diagnosis_confidence"] == "none"
    assert rep_high["effective_max_attempts"] == 50

    rt_low = EdgeRuntime(responder, trajectory_steps=[])
    rep_low = await ns["run_workflow_main"](rt_low.primitives(), {"repo_root": ".", "max_attempts": 0})
    assert rep_low["effective_max_attempts"] == 1
    return "flaky_cold_start_and_clamping"


async def test_doc_drift_oversized_batch_caps():
    ns = await load_blueprint("doc_code_drift_hunter.py")
    with tempfile.TemporaryDirectory() as tmp:
        root = pathlib.Path(tmp)
        (root / "README.md").write_text(
            "# Demo\n" + "\n".join(f"Use " + chr(96) + f"--flag-{i}" + chr(96) + "." for i in range(260)) + "\n",
            encoding="utf-8",
        )

        def responder(handle, prompt, _schema):
            if handle.role == "Drift Auditor":
                if "Extract declared documentation contracts" in prompt:
                    return {
                        "contracts": [
                            {
                                "kind": "cli_flag",
                                "symbol": f"--flag-{i}",
                                "doc_file": "README.md",
                                "doc_line": i + 2,
                                "declared_claim": f"supports --flag-{i}",
                                "excerpt": chr(96) + f"--flag-{i}" + chr(96),
                            }
                            for i in range(260)
                        ],
                        "skipped_notes": [],
                    }
                return {"patches": [], "unpatchable_ids": []}
            return {"results": []}

        rt = EdgeRuntime(responder)
        rep = await ns["run_workflow_main"](
            rt.primitives(),
            {"repo_root": str(root), "max_contracts": 999, "max_parallel_batches": 999},
        )
        assert rep["contracts_extracted"] == 260
        assert rep["contracts_deduplicated"] == 200
        assert rep["truncated_contracts"] == 60
        assert rep["fanout_guard"]["max_parallel_batches"] == 16
        assert rep["fanout_guard"]["verify_batches_dispatched"] == 16
        assert rep["fanout_guard"]["peak_wave_size"] <= 4
        return "doc_drift_oversized_batch_caps"


async def main():
    passed = [
        await test_chd_empty_and_cleared_trajectory(),
        await test_slr_circular_dependency(),
        await test_pr_gate_severity_normalization_and_fast_pass(),
        await test_flaky_cold_start_and_attempt_clamping(),
        await test_doc_drift_oversized_batch_caps(),
    ]
    print(json.dumps({"passed": passed}))


asyncio.run(main())
`;

test('all 5 run_workflow blueprint scripts exist and pass strict AST workflow-lint', () => {
  const files = fs
    .readdirSync(WORKFLOW_SCRIPTS_DIR)
    .filter((name) => name.endsWith('.py'))
    .sort();
  assert.deepEqual(files, EXPECTED_BLUEPRINTS);

  const report = lintWorkflowPaths([WORKFLOW_SCRIPTS_DIR], { strict: true });
  assert.equal(report.engine, 'python-ast');
  assert.equal(report.counts.files, 5);
  assert.equal(report.counts.error, 0, JSON.stringify(report.findings));
  assert.equal(report.counts.warn, 0, JSON.stringify(report.findings));
  assert.equal(report.ok, true);
});

test('all 5 run_workflow blueprints pass 3-phase async mock primitive closed-loop execution', () => {
  const proc = spawnSync('python3', ['-B', '-', WORKFLOW_SCRIPTS_DIR], {
    input: PYTHON_HARNESS,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(proc.status, 0, `stdout:\n${proc.stdout}\nstderr:\n${proc.stderr}`);
  const summary = JSON.parse(proc.stdout.trim());
  assert.deepEqual(summary.passed, [
    'competing_hypotheses_debug',
    'safe_layered_refactor',
    'pr_multi_angle_gate',
    'flaky_test_isolator',
    'doc_code_drift_hunter',
  ]);
});

test('all 5 run_workflow blueprints handle extreme boundary inputs safely', () => {
  const proc = spawnSync('python3', ['-B', '-', WORKFLOW_SCRIPTS_DIR], {
    input: PYTHON_BOUNDARY_HARNESS,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(proc.status, 0, `stdout:\n${proc.stdout}\nstderr:\n${proc.stderr}`);
  const summary = JSON.parse(proc.stdout.trim());
  assert.deepEqual(summary.passed, [
    'chd_empty_trajectory',
    'slr_circular_dependency',
    'pr_gate_severity_normalization',
    'flaky_cold_start_and_clamping',
    'doc_drift_oversized_batch_caps',
  ]);
});
