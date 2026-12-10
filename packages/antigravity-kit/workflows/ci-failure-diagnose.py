# Dynamic Workflow: Parallel CI Failure Diagnosis (Read-Only)
# Usage via run_workflow(
#   ScriptPath="~/.gemini/config/workflows/ci-failure-diagnose.py",
#   Args={"repo_root": ".", "prs": [42], "base_ref": "origin/main"}
# )

import json

repo_root = str(args.get("repo_root") or (WORKSPACES[0] if WORKSPACES else ".")).strip()
base_ref = str(args.get("base_ref") or "origin/main").strip()
prs = [int(p) for p in (args.get("prs") or [])]

if not prs:
    phase("No Target PRs")
    log("Pass Args={'prs': [42, 43]} to diagnose failing CI runs.")
    print(json.dumps({"diagnosed": []}, ensure_ascii=False, indent=2))
else:
    CI_SCHEMA = {
        "type": "object",
        "properties": {
            "pr": {"type": "integer"},
            "failing_checks": {"type": "array", "items": {"type": "string"}},
            "failure_scope": {
                "type": "string",
                "enum": ["pr_defect", "base_branch_poisoned", "transient_infra", "unknown"],
            },
            "root_cause": {"type": "string"},
            "minimal_fix_steps": {"type": "array", "items": {"type": "string"}},
        },
        "required": ["pr", "failing_checks", "failure_scope", "root_cause", "minimal_fix_steps"],
    }

    phase("Parallel CI Failure Diagnosis")
    log(f"Diagnosing PRs={prs} in {repo_root} (base={base_ref})")

    def diagnose_pr(pr_num: int):
        prompt = f"""Diagnose the failing CI checks for PR #{pr_num} in `{repo_root}` in strictly READ-ONLY mode.
1. Inspect PR status and failing logs via CLI (e.g. `gh pr checks {pr_num}` / `gh run view --log-failed` or repository CI API).
2. Compare failing files against the PR diff (`{base_ref}...HEAD`) to classify `failure_scope` as `pr_defect`, `base_branch_poisoned`, `transient_infra`, or `unknown`.
3. Never modify files or git state. Call `finish` with the structured JSON result."""
        return agent(prompt, schema=CI_SCHEMA, role=f"Diagnose CI #{pr_num}", type_name="research", model="flash")

    diagnoses = await parallel(prs, diagnose_pr)
    for d in diagnoses:
        log(f"PR #{d['pr']} [{d['failure_scope']}]: {', '.join(d['failing_checks'])} -> {d['root_cause']}")
    print(json.dumps({"diagnosed": diagnoses}, ensure_ascii=False, indent=2))
