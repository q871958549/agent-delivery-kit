# Dynamic Workflow: Parallel Pre-PR 3-Perspective Review (`api-contract`, `security`, `tests-and-quality`)
# Usage via run_workflow(
#   ScriptPath="~/.gemini/config/workflows/pre-pr-tri-review.py",
#   Args={"worktree": "/path/to/repo", "base_ref": "origin/main"}
# )

from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess

DEFAULT_REVIEWERS = ["api-contract", "security", "tests-and-quality"]

worktree = str(args.get("worktree") or (WORKSPACES[0] if WORKSPACES else "")).strip()
if not worktree:
    raise ValueError("Missing Args['worktree'] and no active workspace found.")

base_ref = str(args.get("base_ref") or "origin/main").strip()
allow_dirty = bool(args.get("allowDirty"))
workflow_tokens = {
    "input_tokens": 0,
    "output_tokens": 0,
    "cache_read_tokens": 0,
    "total_tokens": 0,
}
req_reviewers = args.get("reviewers")
if isinstance(req_reviewers, list) and len(req_reviewers) > 0:
    REVIEWERS = [str(r).strip() for r in req_reviewers if str(r).strip()]
else:
    REVIEWERS = list(DEFAULT_REVIEWERS)


def _git(wt: str, *git_args: str) -> str:
    return subprocess.check_output(
        ["git", "-C", wt, *git_args],
        text=True,
        encoding="utf-8",
        errors="replace",
    ).strip()


toplevel = _git(worktree, "rev-parse", "--show-toplevel").replace("\\", "/")
head_sha = _git(toplevel, "rev-parse", "HEAD")
dirty_raw = _git(toplevel, "status", "--porcelain")
dirty_at_review = bool(dirty_raw.strip())

if dirty_at_review and not allow_dirty:
    phase("Dirty Worktree Blocked")
    dirty_files = [line for line in dirty_raw.splitlines() if line.strip()][:30]
    log(f"Blocked pre-PR review on {toplevel} (HEAD={head_sha[:10]}): {len(dirty_files)} dirty paths.")
    print(json.dumps({
        "worktree": toplevel,
        "headSha": head_sha,
        "dirtyAtReview": True,
        "dirtyFiles": dirty_files,
        "gate": "DIRTY_WORKTREE",
        "reports": [],
        "workflowTokens": workflow_tokens,
    }, ensure_ascii=False, indent=2))
else:
    REVIEW_SCHEMA = {
        "type": "object",
        "properties": {
            "reviewer": {"type": "string"},
            "verdict": {"type": "string", "enum": ["pass", "warn", "block"]},
            "blockers": {"type": "array", "items": {"type": "string"}},
            "warnings": {"type": "array", "items": {"type": "string"}},
            "evidence_paths": {"type": "array", "items": {"type": "string"}},
        },
        "required": ["reviewer", "verdict", "blockers", "warnings", "evidence_paths"],
    }

    FOCUS_HINTS = {
        "api-contract": "Check API schema/DTO/endpoint breaking changes, backward compatibility, and docs sync.",
        "security": "Check authentication/authorization boundaries, injection/SQL parameterization, and secret leakage risks.",
        "tests-and-quality": "Check edge-case error handling, regression tests covering modified code, and code duplication.",
    }

    phase("Parallel Pre-PR Review")
    log(f"Worktree: {toplevel} | HEAD: {head_sha[:10]} | Base: {base_ref}")
    log(f"Reviewers: {', '.join(REVIEWERS)}")

    def run_flash_reviewer(name: str):
        focus = FOCUS_HINTS.get(name, f"Run read-only {name} checklist.")
        prompt = f"""Anchor strictly to `{toplevel}` at HEAD `{head_sha}` (comparing `{base_ref}...HEAD`).
Perform a strictly READ-ONLY review from perspective `{name}`:
- Focus: {focus}
- Inspect `git -C "{toplevel}" diff --stat {base_ref}...HEAD` and read modified files directly.
- Never modify files or git state.
Call `finish` with the structured JSON summary."""
        return agent(prompt, schema=REVIEW_SCHEMA, role=f"review-{name}", type_name="research", model="flash")

    _budget_scope = []

    async def _run_flash_review(scope):
        _budget_scope.append(scope)
        return await parallel(REVIEWERS, run_flash_reviewer)

    try:
        reports = await with_budget(
            _run_flash_review,
            max_tokens=int(args.get("max_tokens") or max(600_000, len(REVIEWERS) * 450_000)),
            max_agents=max(2, len(REVIEWERS) + 1),
            max_seconds=int(args.get("max_seconds") or 300),
        )
    except BudgetExceeded as e:
        log(f"[BUDGET_EXCEEDED] {e}")
        raise
    _usage = tokens_used(_budget_scope[0]) if _budget_scope else {}
    for _k in ("input_tokens", "output_tokens", "cache_read_tokens", "total_tokens"):
        workflow_tokens[_k] += int(_usage.get(_k, 0) or 0)
    log(f"  [budget] workflow tokens={_usage.get('total_tokens', 0)} (cache_read={_usage.get('cache_read_tokens', 0)})")

    phase("Review Summary")
    overall_block = any(r.get("verdict") == "block" or len(r.get("blockers") or []) > 0 for r in reports)
    for r in reports:
        log(f"- {r['reviewer']}: {r['verdict']} (blockers={len(r['blockers'])}, warnings={len(r['warnings'])})")
        for b in r.get("blockers") or []:
            log(f"  [BLOCK] {b}")

    stamp_path = None
    stamp_dir_raw = str(args.get("stamp_dir") or "").strip()
    if not overall_block and not dirty_at_review and stamp_dir_raw:
        stamp_dir = Path(stamp_dir_raw)
        stamp_dir.mkdir(parents=True, exist_ok=True)
        stamp_file = stamp_dir / f"{head_sha}.json"
        stamp_file.write_text(
            json.dumps({
                "headSha": head_sha,
                "worktree": toplevel,
                "reviewers": sorted(REVIEWERS),
                "gate": "PASSED",
                "dirtyAtReview": False,
                "createdAtUtc": datetime.now(timezone.utc).isoformat(),
            }, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        stamp_path = str(stamp_file).replace("\\", "/")

    print(json.dumps({
        "worktree": toplevel,
        "headSha": head_sha,
        "baseRef": base_ref,
        "gate": "BLOCKED" if overall_block else "PASSED",
        "stampPath": stamp_path,
        "reports": reports,
        "workflowTokens": workflow_tokens,
    }, ensure_ascii=False, indent=2))
