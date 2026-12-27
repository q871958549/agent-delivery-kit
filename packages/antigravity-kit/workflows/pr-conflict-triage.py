# Dynamic Workflow: Generic PR / Branch Conflict Triage & Merge Order Planner
# Usage via run_workflow(
#   ScriptPath="~/.gemini/config/workflows/pr-conflict-triage.py",
#   Args={"repo_root": ".", "base_ref": "origin/main", "branches": ["feat/a", "feat/b"]}
# )

import json
from pathlib import Path
import subprocess

repo_root = str(args.get("repo_root") or (WORKSPACES[0] if WORKSPACES else ".")).strip()
base_ref = str(args.get("base_ref") or "origin/main").strip()
status_file = str(args.get("status_file") or "").strip()
explicit_branches = [str(b).strip() for b in (args.get("branches") or []) if str(b).strip()]
workflow_tokens = {
    "input_tokens": 0,
    "output_tokens": 0,
    "cache_read_tokens": 0,
    "total_tokens": 0,
}


def _run_merge_tree(root: str, base: str, branch: str) -> dict:
    ref = branch if "/" in branch and branch.startswith("origin/") else f"origin/{branch}"
    probe = subprocess.run(
        ["git", "-C", root, "merge-tree", "--write-tree", base, ref],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=20,
    )
    if probe.returncode == 0:
        return {"branch": branch, "conflicted": False, "details": "clean merge-tree"}
    lines = [ln.strip() for ln in (probe.stdout + "\n" + probe.stderr).splitlines() if ln.strip()]
    return {"branch": branch, "conflicted": True, "details": "\n".join(lines[:30])}


phase("Collect Conflict Candidates")
candidates = []
if explicit_branches:
    for br in explicit_branches:
        candidates.append(_run_merge_tree(repo_root, base_ref, br))
elif status_file and Path(status_file).is_file():
    data = json.loads(Path(status_file).read_text(encoding="utf-8-sig"))
    for item in data.get("Results") or data.get("results") or []:
        dec = str(item.get("Decision") or item.get("decision") or "").lower()
        if dec in ("conflict", "skip", "blocked"):
            br = str(item.get("Branch") or item.get("branch") or "")
            if br:
                info = _run_merge_tree(repo_root, base_ref, br)
                info["pr"] = item.get("Pr") or item.get("pr")
                info["reason"] = item.get("Reason") or item.get("reason") or ""
                candidates.append(info)

conflicted = [c for c in candidates if c.get("conflicted")]
log(f"Inspected {len(candidates)} branch(es); conflicted={len(conflicted)} against {base_ref}")

if not conflicted:
    print(json.dumps({"total": len(candidates), "conflicted": 0, "plans": [], "workflowTokens": workflow_tokens}, ensure_ascii=False, indent=2))
else:
    TRIAGE_SCHEMA = {
        "type": "object",
        "properties": {
            "branch": {"type": "string"},
            "conflicting_files": {"type": "array", "items": {"type": "string"}},
            "complexity": {"type": "string", "enum": ["trivial", "moderate", "complex"]},
            "resolution_strategy": {"type": "string"},
        },
        "required": ["branch", "conflicting_files", "complexity", "resolution_strategy"],
    }

    phase("Parallel Conflict Triage")

    def triage_branch(item):
        prompt = f"""Analyze git merge conflicts in READ-ONLY mode for branch `{item['branch']}` against `{base_ref}` in `{repo_root}`.
Merge-tree output:
{item.get('details', '')}

Inspect touched files with `git -C "{repo_root}" diff --name-only {base_ref}...origin/{item['branch']}` if needed.
Never modify files or git refs. Call `finish` with the JSON summary."""
        return agent(prompt, schema=TRIAGE_SCHEMA, role=f"Triage {item['branch']}", type_name="research", model="flash")

    _budget_scope = []

    async def _run_conflict_triage(scope):
        _budget_scope.append(scope)
        return await parallel(conflicted, triage_branch)

    try:
        plans = await with_budget(
            _run_conflict_triage,
            max_tokens=int(args.get("max_tokens") or max(600_000, len(conflicted) * 450_000)),
            max_agents=max(2, len(conflicted) + 1),
            max_seconds=int(args.get("max_seconds") or 300),
        )
    except BudgetExceeded as e:
        log(f"[BUDGET_EXCEEDED] {e}")
        raise
    _usage = tokens_used(_budget_scope[0]) if _budget_scope else {}
    for _k in ("input_tokens", "output_tokens", "cache_read_tokens", "total_tokens"):
        workflow_tokens[_k] += int(_usage.get(_k, 0) or 0)
    log(f"  [budget] workflow tokens={_usage.get('total_tokens', 0)} (cache_read={_usage.get('cache_read_tokens', 0)})")

    for p in plans:
        log(f"- {p['branch']} [{p['complexity']}]: {', '.join(p['conflicting_files'][:5])}")
    print(json.dumps({"total": len(candidates), "conflicted": len(conflicted), "plans": plans, "workflowTokens": workflow_tokens}, ensure_ascii=False, indent=2))
