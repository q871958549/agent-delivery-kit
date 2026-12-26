# Dynamic Workflow: Parallel CI Failure Diagnosis (Read-Only)
# Usage via run_workflow(
#   ScriptPath="~/.gemini/config/workflows/ci-failure-diagnose.py",
#   Args={"repo_root": ".", "prs": [42], "base_ref": "origin/main"}
# )

import json
import re

repo_root = str(args.get("repo_root") or (WORKSPACES[0] if WORKSPACES else ".")).strip()
base_ref = str(args.get("base_ref") or "origin/main").strip()
prs = [int(p) for p in (args.get("prs") or [])]
workflow_tokens = {
    "input_tokens": 0,
    "output_tokens": 0,
    "cache_read_tokens": 0,
    "total_tokens": 0,
}


def _redact_tokens(text: str) -> str:
    text = re.sub(r"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]+=*", "Bearer [REDACTED]", text)
    text = re.sub(r"(?i)([A-Za-z0-9_]*token\s*[=:]\s*)([^\s\"'`,;}\]]+)", r"\1[REDACTED]", text)
    return text


async def collect_recent_command_errors() -> str:
    if "trajectory" not in globals():
        return ""
    try:
        recent_steps = await trajectory(tools=["run_command"], last=12)
    except Exception:
        return ""
    failed = [
        s for s in (recent_steps or [])
        if getattr(s, "status", None) == "ERROR" and getattr(s, "output", None)
    ][-2:]
    if not failed:
        return ""
    slices = []
    for idx, s in enumerate(failed, 1):
        raw_out = str(getattr(s, "output", "") or "")
        cleaned = _redact_tokens(raw_out[-1200:])[-1000:]
        slices.append(f"--- Command Error #{idx} (step {getattr(s, 'index', '?')}) ---\n```\n{cleaned}\n```")
    return (
        "\nRecent Parent Conversation Command Error Slice (from trajectory(), reuse if relevant):\n"
        + "\n".join(slices)
        + "\n"
    )

if not prs:
    phase("No Target PRs")
    log("Pass Args={'prs': [42, 43]} to diagnose failing CI runs.")
    print(json.dumps({"diagnosed": [], "workflowTokens": workflow_tokens}, ensure_ascii=False, indent=2))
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

    recent_cmd_errors = await collect_recent_command_errors()

    def diagnose_pr(pr_num: int):
        prompt = f"""Diagnose the failing CI checks for PR #{pr_num} in `{repo_root}` in strictly READ-ONLY mode.
1. Inspect PR status and failing logs via CLI (e.g. `gh pr checks {pr_num}` / `gh run view --log-failed` or repository CI API).
2. Compare failing files against the PR diff (`{base_ref}...HEAD`) to classify `failure_scope` as `pr_defect`, `base_branch_poisoned`, `transient_infra`, or `unknown`.
3. Never modify files or git state. Call `finish` with the structured JSON result.{recent_cmd_errors}"""
        return agent(prompt, schema=CI_SCHEMA, role=f"Diagnose CI #{pr_num}", type_name="research", model="flash")

    _budget_scope = []

    async def _run_ci_diagnose(scope):
        _budget_scope.append(scope)
        return await parallel(prs, diagnose_pr)

    try:
        diagnoses = await with_budget(
            _run_ci_diagnose,
            max_tokens=int(args.get("max_tokens") or max(600_000, len(prs) * 450_000)),
            max_agents=max(2, len(prs) + 1),
            max_seconds=int(args.get("max_seconds") or 300),
        )
    except BudgetExceeded as e:
        log(f"[BUDGET_EXCEEDED] {e}")
        raise
    _usage = tokens_used(_budget_scope[0]) if _budget_scope else {}
    for _k in ("input_tokens", "output_tokens", "cache_read_tokens", "total_tokens"):
        workflow_tokens[_k] += int(_usage.get(_k, 0) or 0)
    log(f"  [budget] workflow tokens={_usage.get('total_tokens', 0)} (cache_read={_usage.get('cache_read_tokens', 0)})")

    for d in diagnoses:
        log(f"PR #{d['pr']} [{d['failure_scope']}]: {', '.join(d['failing_checks'])} -> {d['root_cause']}")
    print(json.dumps({"diagnosed": diagnoses, "workflowTokens": workflow_tokens}, ensure_ascii=False, indent=2))
