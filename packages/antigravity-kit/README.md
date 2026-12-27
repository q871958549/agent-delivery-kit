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
| `skills/agy-workflow-orchestration/` | Dynamic `run_workflow` orchestration guide (`agent`, `parallel`, `pipeline`, `phase`, `trajectory`, stateful reviewer + `branch`), 5 fuzz-hardened blueprints (`scripts/*.py`), and `references/workflow_patterns.md` |
| `skills/agy-lifecycle-hooks/` | Six-event `hooks.json` protojson contract, `0-based` `invocationNum` debounce, `overwrite`/`overwriteResult`, `Stop` gates & `user_markdown` canary + `references/hooks_cookbook.md` |
| `skills/agy-context-hygiene/` | `24,000` B / `20,000` tokens rule budget hygiene, `.agents/skills.json` `inherits` sharing, `.antigravityignore` & tiered routing |
| `docs/01-context-economics-and-20k-budget.md` | Field Manual Vol. 1: 24,000 B truncation, 20,000-token `defaultRulesBudget` silent demotion, progressive disclosure funnel, `.agents/skills.json` reuse, and 5-tier model routing |
| `docs/02-lifecycle-hooks-harness-engineering.md` | Field Manual Vol. 2: 6 lifecycle events, Grouped vs Flat redlines, camelCase protojson contracts, `0-based` `invocationNum` debounce, `overwrite`/`overwriteResult`, `Stop` gates, and `HK001`–`HK008` |
| `docs/03-dynamic-workflows-and-subagent-patterns.md` | Field Manual Vol. 3: `run_workflow` vs `/swarm` vs `invoke_subagent`, JSON Schema `finish` contracts, stateful reviewer handles, `trajectory()`, isolated workspaces, and `WF001`–`WF008` |
| `docs/04-mcp-apps-sidecars-and-control-plane.md` | Field Manual Vol. 4: SEP-1865 MCP Apps, `ConversationService` Connect HTTP+JSON, scheduled `sidecar.json`, Python SDK streaming interception, and `SC001`–`SC003` |
| `docs/05-python-sdk-headless-ci-evals.md` | Field Manual Vol. 5: Headless `google-antigravity` Python SDK CI evaluations, dual-mode live/mock contracts, read-only `LocalAgentConfig` defaults, and JUnit XML reporting |
| `docs/06-empirical-cache-and-compaction-physics.md` | Field Manual Vol. 6: Empirical KV-cache hit physics, 4-dimension cache-bust attribution (model switch, idle TTL, post-compaction re-reads, >=20KB outputs), retry-spiral forensics, and bounded-memory streaming transcript auditing |

## Companion `agent-delivery` CLI & MCP Commands

| Command / Tool | Mode | Purpose |
| :--- | :--- | :--- |
| `agent-delivery agy-scaffold [dir] [--profile minimal\|standard\|full] [--apply]` | dry-run default | Scaffolds lean `AGENTS.md`, protojson `.agents/hooks.json` + scripts, optional `.agents/skills.json`, and stack-aware `.antigravityignore` |
| `agent-delivery agy-migrate [dir] [--dry-run\|--apply]` | dry-run default | Splits bloated `CLAUDE.md`/`.cursorrules`/`.windsurfrules`/`AGENTS.md` into lean `AGENTS.md` + `.agents/skills/*/SKILL.md` + `.agents/backups/*.bak` and normalizes workflows/hooks/plugins |
| `agent-delivery agy-mcp-app [dir] [--name <kebab>] [--title <text>] [--runtime node\|python] [--apply]` | dry-run default | Scaffolds a zero-dependency SEP-1865 MCP App plugin (`plugin.json`, `mcp_config.json`, stdio server, CSP-safe `assets/app.html`) passing strict `agy-lint` 100/100 |
| `agent-delivery antigravity-ignore [--target dir] [--audit] [--check]` | read/write | Detects monorepo stacks recursively (default `maxDepth = 3`, symlink/ELOOP-safe) and manages high-noise `.antigravityignore` patterns (`**/.next/`, `**/*.js.map`, `**/TestResults/`, etc.) |
| `agent-delivery agy-lint [dir] [--strict] [--json]` | read-only | Full-stack static linter (`HK`, `PL`, `MC`, `JS`, `SC`, `SK`, `WF`, `RB`) scoring 0–100 |
| `agent-delivery agy-doctor [dir] [--strict] [--max-depth n] [--markdown\|--json]` | read-only | Unified 0–100 readiness doctor aggregating rules budget (25), `.antigravityignore` depth-3 isolation (20), `agy-lint` contracts (25), `workflow-lint` safety (15), and pure-local MCP readiness (15) with S/A/B/C/D grades and ROI-sorted actions |
| `agent-delivery agy-sdk-harness [dir] [--suite-name slug] [--dry-run\|--apply]` | dry-run default | Generates dual-mode (Live `google-antigravity` SDK + Offline Mock Contract) Python CI eval suite, strict `eval-cases.json`, and GitHub/Gitea Actions workflow templates |
| `agent-delivery agy-trajectory <transcript.jsonl> [--strict] [--json]` | read-only | Streams `transcript.jsonl` in bounded memory (<30MB even on 100MB+ logs) to audit weighted KV-cache hit %, 4-dimension cache-bust attribution, retry spirals, Top-N token spikes, and actionable prescriptions |
| `diagnose_antigravity_setup` (MCP) | read-only | Runs unified 0–100 Antigravity readiness diagnostics and returns graded findings and ROI-sorted remediation actions |
| `audit_conversation_trajectory` (MCP) | read-only | Runs read-only streaming `.jsonl` KV-cache & compaction forensics with strict regular-file and optional `allowedRoot` containment checks |
| `plan_antigravity_migration` (MCP) | read-only | Dry-run migration planner returning token savings & split plan without touching disk |

> **Sync note**: Runtime components under `rules/`, `hooks/`, `skills/`, and `workflows/` are synced via `install.sh` / `install.ps1` (excluding `*.test.*` / `*.spec.*`) and verified by `check:kit-drift`. `docs/` is packaged with `packages/antigravity-kit` for reference and is not copied into `~/.gemini/config/plugins/antigravity-kit/`.
