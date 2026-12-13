---
name: delivery-verify
description: Check project-specific validation and delivery boundaries before a commit, push or release. 交付前验证、分支与发版检查。
---
<!-- managed by agent-delivery-kit -->

- Determine analysis-only, local edit or authorized delivery from the latest request and repository rules. A one-task no-push instruction wins over defaults. Never infer release permission from routine delivery.
- Check the actual branch, remote, staged paths and concurrent edits. Follow the repository's gates. Inspect failures before retrying.
- For a read-only preflight use check_agent_context_budget and check_repo_hygiene if available. Otherwise run the local agent-delivery doctor command with the target repository. If a gate is unavailable, name it and leave it pending.
- Verify exactly the intended diff. Do not stage unrelated files. If authorized, verify remote state after delivery. Never force-push. Report the outcome, test evidence and remaining user decision briefly.
