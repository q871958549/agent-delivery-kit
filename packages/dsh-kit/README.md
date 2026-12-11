# dsh-kit

Portable **DeepSeek Harness (DSH)** optimization kit. It turns the Antigravity
`run_workflow` multi-agent workflows into **native DSH skills**: the same
"collect facts → fan out read-only specialists → synthesize one report" shape,
re-expressed with DSH primitives (`subagent` fan-out, `cockpit` MCP offload,
`playwright` MCP visual checks) instead of Python `phase()/parallel()/agent()`.

Zero runtime dependencies. Skills are plain `SKILL.md` files; the installer only
renders path placeholders and copies them into `~/.dsh/skills`.

## Skills

| Skill | Ported from | Use when |
|---|---|---|
| `pr-conflict-triage` | `workflows/pr-conflict-triage.py` | several PRs conflict, Refinery queue is stuck, or you need a merge order |
| `ci-failure-diagnose` | `workflows/ci-failure-diagnose.py` | a PR CI run is red / blocked; decide if it is a PR defect, master poison, or infra flake |
| `pre-release-impact-audit` | `workflows/pre-release-impact-audit.py` | before a release: 3-axis (EF migration / API contract / deploy config) risk + rollback list |
| `feature-kickoff-spec` | `workflows/feature-kickoff-spec.py` | starting a feature in an unfamiliar domain; produce recon baseline + questions for `grill-with-docs` |
| `prod-alert-triage` | `workflows/prod-alert-triage.py` | production alert / exception: ranked read-only root-cause hypotheses |
| `targeted-e2e-verify` | `workflows/targeted-e2e-verify.py` | after changing `web-react` pages: pick specs by diff, run targeted E2E, verify first screen with playwright |

All six are **read-only**: they diagnose and report, they never edit code, push
branches, or write to production databases.

## Install

```powershell
# 1. create machine-local config (never committed)
Copy-Item ./config/local.env.example.json "$env:USERPROFILE/.config/dsh-kit/local.env.json"
# edit platformName / repoRoot / governanceRoot / resourceStateRoot / toolsRoot / giteaTokenFile

# 2. preview, then install
pwsh -NoProfile -NonInteractive -File ./scripts/install.ps1 -DryRun
pwsh -NoProfile -NonInteractive -File ./scripts/install.ps1 -Force

# 3. audit drift (non-zero exit on mismatch)
pwsh -NoProfile -NonInteractive -File ./scripts/install.ps1 -Check
```

Skills hot-reload in DSH: after install they appear in the next session catalog
without restarting the app.

## MCP prerequisites

Two skills use MCP servers; see [`examples/cordis.patch.example.yml`](examples/cordis.patch.example.yml):

- `cockpit` — `cockpit_get_pr_diagnostics`, `cockpit_get_ops_evidence`, `cockpit_dispatch_*` (PR/CI/ops evidence, offload).
- `playwright` — used by `targeted-e2e-verify` for first-screen visual checks.
  Disabled by default in a fresh DSH profile; flip `enabled: true`.

Every skill degrades gracefully: if the MCP server is unavailable it falls back
to built-in `subagent` / `read` / git read-only commands and says so in the report.

## Layout

```text
dsh-kit/
├── skills/<name>/SKILL.md      # skill sources with {{PLACEHOLDER}} paths
├── scripts/install.ps1         # render + install / -Check / -DryRun
├── scripts/check-skills.mjs    # front-matter + placeholder validation
├── scripts/test-install.ps1    # temporary-target render test
├── examples/cordis.patch.example.yml
└── config/local.env.example.json
```

## Verifying the auto-merge pipeline

`.github/workflows/refinery.yml` squash-merges a green PR and deletes its head
branch. To verify the wiring end-to-end, open a throwaway docs PR and watch the
`PR Merge Refinery` run triggered by `workflow_run`: the PR must end up merged
and its branch gone, without any manual merge click.

## Sanitization

This package is public. It contains no workstation user paths, internal IPs, tokens, private project
identifiers, or production credentials. Machine-specific values (platform name,
repo/governance/tool roots, Gitea token path) live only in
`~/.config/dsh-kit/local.env.json` and are injected at install time.
