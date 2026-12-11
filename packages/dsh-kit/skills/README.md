# DSH Skills Index

Six read-only skills, ported from the Antigravity `run_workflow` scripts in
[`packages/antigravity-kit/workflows`](../../antigravity-kit/workflows). Each
`SKILL.md` is a self-contained instruction set that DSH loads by name.

| Skill | When to use | Fan-out |
|---|---|---|
| [`pr-conflict-triage`](pr-conflict-triage/SKILL.md) | several PRs conflict, Refinery queue stuck, need merge order | 1 subagent per conflicting PR |
| [`ci-failure-diagnose`](ci-failure-diagnose/SKILL.md) | PR CI red / blocked: PR defect, master poison, or infra flake | 1 subagent per blocked PR |
| [`pre-release-impact-audit`](pre-release-impact-audit/SKILL.md) | before a release: EF migration / API contract / deploy config risk | fixed 3 axes |
| [`feature-kickoff-spec`](feature-kickoff-spec/SKILL.md) | starting a feature in an unfamiliar domain | 3 recon scouts |
| [`prod-alert-triage`](prod-alert-triage/SKILL.md) | production alert: ranked read-only root causes | 2 axes |
| [`targeted-e2e-verify`](targeted-e2e-verify/SKILL.md) | after changing `web-react` pages: targeted E2E + first-screen check | 1 selector + playwright |

## Contract

- **Read-only.** No skill edits code, pushes branches, or writes production data.
- **One JSON report** per run (same field names as the original Python workflows),
  plus a short Chinese summary for humans.
- **Graceful degradation.** If `cockpit` / `playwright` MCP servers are absent,
  the skill falls back to built-in `subagent` / `read` / git read-only commands
  and says so in the report.
- **Paths are rendered at install time** from `~/.config/dsh-kit/local.env.json`
  (`{{REPO_ROOT}}`, `{{GOVERNANCE_ROOT}}`, `{{RESOURCE_STATE_ROOT}}`,
  `{{TOOLS_ROOT}}`, `{{PLATFORM_NAME}}`, `{{GITEA_TOKEN_FILE}}`).

## Add a skill

```text
skills/<kebab-name>/SKILL.md   # YAML front matter: name, description (+ whenToUse)
```

Then run `node scripts/check-skills.mjs` and `pwsh scripts/install.ps1 -Force`.
