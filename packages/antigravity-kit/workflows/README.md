# Reusable Antigravity Dynamic Workflows (`run_workflow`)

These Python workflow scripts use Antigravity's `run_workflow` primitives (`phase`, `parallel`, `agent`, `log`, `args`) and are meant to be invoked via `run_workflow(ScriptPath=..., Args=...)` (they use top-level `await`, which Antigravity executes via `ast.PyCF_ALLOW_TOP_LEVEL_AWAIT`).

## 1. `pre-pr-tri-review.py`

Fans out 3 parallel read-only `flash` review agents (`api-contract`, `security`, `tests-and-quality`) against a clean committed worktree (`base_ref...HEAD`) and writes an optional local review stamp on `PASS`.

```text
run_workflow(
  ScriptPath="~/.gemini/config/workflows/pre-pr-tri-review.py",
  Description="Parallel pre-PR 3-perspective review",
  Args={"worktree": "/path/to/worktree", "base_ref": "origin/main"}
)
```

## 2. `pr-conflict-triage.py`

Runs read-only `git merge-tree` probes across a list of branches (`Args={"branches": ["feat/a", "feat/b"], "base_ref": "origin/main"}`) or reads PR status from a configurable JSON file (`Args={"status_file": "..."}`), fans out parallel `flash` triage agents, and returns an ordered conflict resolution plan.

## 3. `ci-failure-diagnose.py`

Diagnoses failing CI checks across one or more PRs (`Args={"prs": [42, 43], "forge": "github"}`) in strictly read-only mode, attributing root causes to `pr_defect`, `base_branch_poisoned`, or `transient_infra`.

## 4. `auto-fix-and-verify.py`

Self-contained stateful self-healing workflow (`Plan -> Targeted Fix & Verify -> Stateful Review`) supporting `Args={"worktree", "error_summary", "verify_cmd", "dry_run", "max_tokens", "max_seconds"}`. Demonstrates `await trajectory(tools=["run_command"], last=15)`, `with_budget`, a multi-turn `reviewer = agent(...)` handle cleaned up in `finally: del reviewer`, and `workflowTokens` telemetry.

## 5. `targeted-e2e-verify.py`

Self-contained targeted Playwright E2E and optional live browser visual verification workflow (`Args={"worktree", "specs", "routes", "base_url", "reference_image", "artifact_dir", "visual_check", "max_tokens", "max_seconds"}`). Stages `reference_image` into `browser_sandbox/references/` and verifies reported screenshots on disk (`verified_screenshots`, `missing_screenshots`, `integrityWarning`) alongside `with_budget` / `workflowTokens`.
