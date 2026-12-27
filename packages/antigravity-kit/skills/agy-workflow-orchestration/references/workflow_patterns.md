# Dynamic Workflow Patterns (`run_workflow` Reference)

Companion cookbook for [agy-workflow-orchestration](../SKILL.md). All templates are self-contained, strictly LF, and use `ast.PyCF_ALLOW_TOP_LEVEL_AWAIT` syntax.

## Pattern 1: Stateful Reviewer + Isolated `branch` Trial-Fix Loop

Keep one reviewer handle alive so it verifies proposed patches against the exact findings it raised, while parallel fixers operate inside ephemeral `workspace="branch"` clones without clobbering the main working tree.

```python
import json

FINDINGS_SCHEMA = {
    "type": "array",
    "items": {
        "type": "object",
        "properties": {
            "id": {"type": "string"},
            "file": {"type": "string"},
            "issue": {"type": "string"},
        },
        "required": ["id", "file", "issue"],
    },
}

PATCH_SCHEMA = {
    "type": "object",
    "properties": {
        "id": {"type": "string"},
        "patch_diff": {"type": "string"},
        "tests_passed": {"type": "boolean"},
    },
    "required": ["id", "patch_diff", "tests_passed"],
}

VERDICT_SCHEMA = {
    "type": "object",
    "properties": {
        "approved_ids": {"type": "array", "items": {"type": "string"}},
        "rejected": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["approved_ids", "rejected"],
}

phase("Initial Read-Only Audit")
target_diff = str(args.get("diff_cmd") or "git diff origin/main...HEAD")
reviewer = agent(
    "You are a stateful code reviewer. Track finding IDs across turns. Never edit files.",
    role="Lead Reviewer",
    type_name="research",
    model="flash",
)
findings = await reviewer(
    f"Inspect `{target_diff}` and return actionable P0/P1 findings (max 5).",
    schema=FINDINGS_SCHEMA,
)

# Deduplicate defensively before fan-out
seen = set()
unique_findings = []
for f in findings:
    key = (f["file"], f["issue"].strip().lower())
    if key not in seen:
        seen.add(key)
        unique_findings.append(f)

if not unique_findings:
    log("No P0/P1 findings.")
    del reviewer
    print(json.dumps({"approved": [], "rejected": []}, indent=2))
else:
    phase("Isolated Parallel Trial Fixes")
    patches = await parallel(
        unique_findings[:4],  # Cap fan-out to control quota & contention
        lambda item: agent(
            f"Fix finding {item['id']} in `{item['file']}`: {item['issue']}.\n"
            "Run targeted tests only. Because this branch workspace is ephemeral, "
            "return the unified `git diff` via `patch_diff` in `finish`.",
            schema=PATCH_SCHEMA,
            role=f"Trial Fix {item['id']}",
            workspace="branch",
            model="flash",
        ),
    )

    phase("Closed-Loop Verification")
    verdict = await reviewer(
        "Re-check each proposed patch against your original findings:\n"
        + json.dumps(patches, ensure_ascii=False, indent=2),
        schema=VERDICT_SCHEMA,
    )
    del reviewer
    print(json.dumps(verdict, ensure_ascii=False, indent=2))
```

Key rules for stateful handles:
- An agent is either awaited once (`await agent(...)`) **or** called across turns (`a = agent(...); await a(...)`), never both.
- Call `del reviewer` once verification completes so resources are released early; all agents also terminate when the workflow ends.
- Ephemeral `"branch"` and `"share"` worktrees disappear when the agent exits—return `git diff` patches or pushed refs in `finish`.

## Pattern 2: Read-Only `trajectory()` Failure Mining

Mine prior failed tool outputs without re-running expensive commands. Filter tightly and truncate large logs before feeding child prompts.

```python
import json

phase("Mine Prior Failures")
steps = await trajectory(tools=["run_command"], last=15)
failed = []
for s in steps:
    if s.status == "ERROR" and s.output:
        failed.append({
            "step": s.index,
            "cmd": str((s.args or {}).get("CommandLine", ""))[:160],
            "tail": s.output[-1500:],
        })
    elif s.status == "CLEARED":
        log(f"Step {s.index} output was evicted (CLEARED); read transcript.jsonl if needed.")

if not failed:
    log("No recent failed run_command steps found.")
else:
    TRIAGE_SCHEMA = {
        "type": "object",
        "properties": {
            "category": {"type": "string", "enum": ["syntax", "test", "env", "timeout", "other"]},
            "summary": {"type": "string"},
            "next_action": {"type": "string"},
        },
        "required": ["category", "summary", "next_action"],
    }
    results = await parallel(
        failed[:5],
        lambda item: agent(
            f"Classify this failed command (step {item['step']}): `{item['cmd']}`\n"
            f"Output tail:\n{item['tail']}",
            schema=TRIAGE_SCHEMA,
            role=f"Triage step {item['step']}",
            type_name="research",
            model="flash_lite",
        ),
    )
    print(json.dumps(results, ensure_ascii=False, indent=2))
```

## Pattern 3: Invoking Built-in Kit Workflows

Installed kit workflows live under `~/.gemini/config/workflows/`:

### A. `pre-pr-tri-review.py`

Runs 3 parallel read-only `flash` reviewers (`api-contract`, `security`, `tests-and-quality`) on a clean worktree (`base_ref...HEAD`) and optionally writes a stamp file on `PASSED`:

```text
run_workflow(
  ScriptPath="~/.gemini/config/workflows/pre-pr-tri-review.py",
  Description="Parallel pre-PR 3-perspective review",
  Args={
    "worktree": "/path/to/repo",
    "base_ref": "origin/main",
    "allowDirty": false,
    "stamp_dir": "/path/to/stamps"
  }
)
```

### B. `pr-conflict-triage.py`

Runs read-only `git merge-tree --write-tree` probes (`timeout=20`) across branches or a status JSON file, then fans out parallel `flash` triage agents for conflicted branches only:

```text
run_workflow(
  ScriptPath="~/.gemini/config/workflows/pr-conflict-triage.py",
  Description="Triage merge conflicts across candidate branches",
  Args={
    "repo_root": ".",
    "base_ref": "origin/main",
    "branches": ["feat/alpha", "feat/beta"]
  }
)
```

### C. `ci-failure-diagnose.py`

Classifies failing PR CI checks read-only into `pr_defect`, `base_branch_poisoned`, `transient_infra`, or `unknown`:

```text
run_workflow(
  ScriptPath="~/.gemini/config/workflows/ci-failure-diagnose.py",
  Description="Diagnose failing PR CI checks",
  Args={"repo_root": ".", "base_ref": "origin/main", "prs": [42, 43]}
)
```

## Pattern 4: Safe `parallel` + `call_tool` Hygiene

- Remember `parallel` is fail-fast: if one agent errors or omits `finish`, sibling agents are cancelled. For independent optional checks, use `pipeline` or catch `ToolError` when invoking `call_tool`:

```python
try:
    out = await call_tool("read_file", Path="/path/to/file", StartLine=1, EndLine=80)
except ToolError as exc:
    if exc.denied:
        log(f"Skipped denied call: {exc.tool}")
    else:
        raise
```

- Validate any workflow file before running:
  ```bash
  python3 -c 'import ast, pathlib, sys; p = sys.argv[1]; compile(pathlib.Path(p).read_text("utf-8"), p, "exec", flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT | ast.PyCF_ONLY_AST)' ~/.gemini/config/workflows/pre-pr-tri-review.py
  ```
- Keep prompts self-contained: agents do not see the script source, `args`, or sibling results unless explicitly interpolated.
- Avoid hidden retry loops: fail loudly after one clean retry budget rather than re-spawning agents indefinitely.
