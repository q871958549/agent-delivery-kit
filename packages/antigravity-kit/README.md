# antigravity-kit

Portable, zero-dependency optimization kit for **Antigravity** across machines (personal & enterprise): concise communication style, quota-aware routing, silent context self-control, fail-open safety hooks, interactive desktop app launcher MCP, and reusable multi-agent workflows.

## Architecture: Public Core + Private Machine Override

- **Public Core (`packages/antigravity-kit/`)**: Sanitized rules, quota-saving hooks, desktop launcher, and workflows tracked in this single open-source repository.
- **Private Machine Override (`~/.config/antigravity-kit/local.env.json`)**: Machine-local settings (never committed) for optional external headless offload engines, selective `disabledHooks` overrides (e.g. `["habit-coach:context-guard", "pre-command-bloat-guard"]`), opt-in `commandSlimming` auto-wrapping, custom secret patterns, or enterprise worktree claim anchors.

## Quick Sync (Work Machine & Home Machine)

### Windows (PowerShell 7+)

```powershell
# Preview changes without modifying disk
pwsh -NoProfile -NonInteractive -File ./packages/antigravity-kit/scripts/install.ps1 -Profile personal -DryRun

# Install / update rules, hooks, workflows, and desktop-launcher
pwsh -NoProfile -NonInteractive -File ./packages/antigravity-kit/scripts/install.ps1 -Profile personal -Force

# One-command pull + force sync + re-verify (home machine upgrade)
pwsh -NoProfile -NonInteractive -File ./packages/antigravity-kit/scripts/install.ps1 -Profile personal -Update

# Audit local config against repository SHA256 (non-zero exit on drift)
pwsh -NoProfile -NonInteractive -File ./packages/antigravity-kit/scripts/install.ps1 -Check
```

### macOS / Linux (Bash)

```bash
# Dry-run preview
bash ./packages/antigravity-kit/scripts/install.sh --profile personal --dry-run

# Install / update
bash ./packages/antigravity-kit/scripts/install.sh --profile personal --force

# One-command pull + force sync + re-verify
bash ./packages/antigravity-kit/scripts/install.sh --profile personal --update

# Drift check
bash ./packages/antigravity-kit/scripts/install.sh --check
```

### Dual-Machine Drift Verification (`check:kit-drift`)

Audit kit self-consistency (`--self`), personal installs, or enterprise `driftSync.mirrors` (`exact` SHA256 or `invariants` snippet checks configured in `~/.config/antigravity-kit/local.env.json`):

```bash
# Self-consistency & invariant check (runs in CI)
npm run check:kit-drift -- --self --json

# Full machine drift audit (exit 2 on drift)
npm run check:kit-drift -- --json
```

### Enterprise Workstations with Bespoke Internal Plugins (`-ConfigOnly`)

If a work machine already runs custom domain-specific plugins, initialize and audit only the local override file (`~/.config/antigravity-kit/local.env.json`) to avoid duplicate hooks:

```powershell
pwsh -NoProfile -NonInteractive -File ./packages/antigravity-kit/scripts/install.ps1 -Profile enterprise -ConfigOnly
pwsh -NoProfile -NonInteractive -File ./packages/antigravity-kit/scripts/install.ps1 -Profile enterprise -ConfigOnly -Check
```

## Included Components

| Path | Purpose |
| :--- | :--- |
| `rules/communication-style.md` | High-signal 3-part response skeleton, strict word/line limits, zero noise |
| `rules/quota-and-routing.md` | Model tiering (`flash`/`flash_lite`), automatic clarification/fan-out, MCP circuit breaker, silent context self-control (never asks users to run `/compact`) |
| `hooks/habit-coach.cjs` | Post-compact git anchor, high-watermark & step-depth silent offload guardrails |
| `hooks/pre-subagent-model-guard.cjs` | Blocks un-downgraded `inherit` / un-tagged `pro` subagent invocations |
| `hooks/pre-read-flood-guard.cjs` | Soft brake against high-token unbounded `read_file` bursts and >40KB full reads |
| `hooks/pre-command-bloat-guard.cjs` | Soft brake against unbounded command dumps (with opt-in `commandSlimming` rewrite) and rapid repeated command bursts |
| `hooks/slim-run.cjs` | Cross-platform verbose-output archival & compact signal digest wrapper preserving exit codes |
| `hooks/mcp-circuit-breaker.cjs` | 30-minute per-session MCP timeout/broken-pipe breaker & missing-directory guard |
| `hooks/guard-secrets.cjs` | Prevents `git add` / `git commit` on `.env.prod`, keys, certs, and custom patterns |
| `plugins/desktop-launcher/` | Windows `WinSta0\Default` bridge & MCP server to open/reveal apps and paths visibly |
| `workflows/` | `run_workflow` templates for parallel pre-PR review, conflict triage, and CI diagnosis |
