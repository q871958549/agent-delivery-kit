---
name: agy-workflow-orchestration
description: >-
  Orchestrates multi-agent dynamic workflows via `run_workflow` using `agent`,
  `parallel`, `pipeline`, `phase`, `trajectory`, and stateful reviewer handles
  with isolated `workspace="branch"` worktrees. Use when running parallel code
  reviews, PR conflict triage, CI failure diagnosis, cross-file batch audits,
  or authoring and debugging `run_workflow` Python scripts.
---

# Antigravity Workflow Orchestration (`run_workflow`)

Replace fragile free-form multi-agent chat and serial manual delegation with deterministic Python orchestration scripts executed via `run_workflow(ScriptPath=..., Args=...)`.

## 1. Boundary: `run_workflow` vs `invoke_subagent`

| Scenario | Recommended Tool | Reason |
| :--- | :--- | :--- |
| Single independent lookup or task | `invoke_subagent` | Zero script overhead; returns once |
| Multi-target fan-out, staged pipelines, cross-checks | `run_workflow` | Deterministic loops, strict JSON `schema`, atomic cancellation |
| Fix-and-reverify with memory of prior findings | `run_workflow` stateful handle | `reviewer = agent(...)` called across turns keeps context |

## 2. Primitives & Execution Model

Scripts run in a standalone `python3` (3.8+) process supporting top-level `await` (`ast.PyCF_ALLOW_TOP_LEVEL_AWAIT`). Context globals: `args` (from `Args`), `WORKSPACES`, `CONVERSATION_ID`, `STEP_INDEX`.

- `phase(name)`: Groups subsequent logs and agent cards in the UI.
- `log(*values)`: Streams concise progress lines into the tool output (`Logs:`).
- `agent(prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None)`: Lazy definition. `await agent(...)` runs once; calling `a = agent(...)` then `await a(prompt, schema)` preserves context across turns (`a.conversation_id` records the ID; `del a` releases it).
- `parallel(items, fn)` / `pipeline(items, fn)`: Concurrent fan-out (fail-fast cancels siblings) vs serial item-by-item execution; results preserve input order.
- `trajectory(last=None, types=None, tools=None, min_index=None, max_index=None)`: Reads steps prior to workflow start (e.g. mining failed `run_command` output without re-running). Evicted steps show `status == "CLEARED"` (`output == None`); fall back to `transcript.jsonl`.
- `schema` is mandatory on every run; agents must call `finish` with matching JSON or the workflow fails.

## 3. Model Tiering, Templates & Blueprints

Default read-only reviews, searches, and classification to `model="flash"` or `"flash_lite"`; reserve higher tiers only for complex architecture planning or final adjudication. Never omit `model` on high-fan-out stages.

| Template (`~/.gemini/config/workflows/`) | Pattern | Default Tier |
| :--- | :--- | :--- |
| `pre-pr-tri-review.py` | Clean-worktree guard + 3-angle parallel review (`api-contract`, `security`, `tests-and-quality`) | `flash` |
| `pr-conflict-triage.py` | Read-only `git merge-tree --write-tree` probes + parallel conflict plans | `flash` |
| `ci-failure-diagnose.py` | Parallel read-only root-cause attribution (`pr_defect`, `base_branch_poisoned`, `transient_infra`) | `flash` |

| Runnable Blueprint (`./scripts/`) | Pattern | Default Tier |
| :--- | :--- | :--- |
| [competing_hypotheses_debug.py](./scripts/competing_hypotheses_debug.py) | Trajectory mining + Lead Judge + parallel falsification probes | `flash` |
| [safe_layered_refactor.py](./scripts/safe_layered_refactor.py) | DAG layer plan + pipeline/parallel `branch` workers + contract check | `flash` |
| [pr_multi_angle_gate.py](./scripts/pr_multi_angle_gate.py) | 5-angle parallel PR gate + stateful `chief_editor` reconciliation | `flash` |
| [flaky_test_isolator.py](./scripts/flaky_test_isolator.py) | 3-dimension `branch` probes + optional sequential patch verification | `flash` |
| [doc_code_drift_hunter.py](./scripts/doc_code_drift_hunter.py) | Doc contract extraction + parallel code verify + line-level patches | `flash` |

## 4. Workspace Isolation & Stateful Aggregation

- **Read-only inspection**: Use `workspace="inherit"` with `type_name="research"`.
- **Parallel trial edits / tests**: Use `workspace="branch"` (isolated clone) or `"share"` (shared repo storage) to avoid file races. Both are ephemeral and deleted on exit—return patches, diffs, or pushed refs via `finish`.
- **Recommended loop**: Parallel read-only scan (`flash`) → Python deduplication/aggregation → stateful `reviewer` handle verifies fixes made in isolated `"branch"` worktrees.

## 5. Minimal Skeleton & Detailed Patterns

```python
phase("Triage & Verify")
steps = await trajectory(tools=["run_command"], last=10)
errs = [s.output[:1200] for s in steps if s.status == "ERROR" and s.output]
reviewer = agent("Review diffs strictly; return concise JSON.", role="Lead Reviewer", model="flash")
issues = await reviewer(f"Deduplicate failures:\n{errs}", {"type": "array", "items": {"type": "string"}})
fixes = await parallel(issues, lambda i: agent(f"Trial-fix in isolation: {i}", {"type": "string"}, role="Fixer", workspace="branch", model="flash"))
passed = await reviewer(f"Verify trial patches:\n{fixes}", {"type": "boolean"})
del reviewer
log(f"issues={len(issues)} passed={passed}")
```

For full copy-ready patterns (tri-review, conflict triage, CI diagnosis, `call_tool` error handling, and concurrency limits), read [workflow_patterns.md](./references/workflow_patterns.md).

## 6. Validation & Troubleshooting Checklist

1. **Static lint & syntax (`ast.PyCF_ALLOW_TOP_LEVEL_AWAIT`)**: Run `agent-delivery workflow-lint --strict <script.py>` (checks WF001–WF008 via Python AST with JS fallback).
2. **Line endings**: Enforce LF (`\n`); reject CR (`\r`) before saving.
3. **Failure hygiene**: Cap fan-out batch size, pass explicit `timeout` to `subprocess.run`, slice `trajectory` outputs to avoid prompt bloat, and never loop infinite agent retries on identical errors.
4. **Silent errors**: Remember `await agent(...)` only returns what was passed to `finish`; agents cannot see the Python script or sibling outputs unless injected in the prompt.
