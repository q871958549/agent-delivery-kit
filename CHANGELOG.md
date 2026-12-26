# Changelog

All notable releases of **agent-delivery-kit** are documented in this file.

## [Unreleased]

### Added
- **DSH Optimization Kit (`packages/dsh-kit`)**: Ported six Antigravity `run_workflow` multi-agent workflows into native DeepSeek Harness skills (`pr-conflict-triage`, `ci-failure-diagnose`, `pre-release-impact-audit`, `feature-kickoff-spec`, `prod-alert-triage`, `targeted-e2e-verify`). The workflows' `phase()/parallel()/agent()` fan-out is re-expressed with DSH `subagent` fan-out, `cockpit` MCP offload and `playwright` MCP visual checks, keeping the original JSON report contracts.
- **Render-and-Install Script (`packages/dsh-kit/scripts/install.ps1`)**: Renders `{{REPO_ROOT}}` / `{{GOVERNANCE_ROOT}}` / `{{RESOURCE_STATE_ROOT}}` / `{{TOOLS_ROOT}}` from `~/.config/dsh-kit/local.env.json` into `~/.dsh/skills`, with `-DryRun`, `-Check` SHA256 drift audit, timestamped backups and `-AsJson`.
- **Skill Source Validator (`packages/dsh-kit/scripts/check-skills.mjs`)**: Zero-dependency front-matter / placeholder validation for template mode and rendered-install mode.

### Fixed
- **GitHub auto-merge never triggered (`han-linux-refinery.mjs`)**: The Linux Refinery defaulted `requiredContext` to the Gitea-specific `DEFAULT_REQUIRED_CONTEXT`, so on a GitHub forge no check ever matched and every PR stayed in `checks_pending`. The new `resolveRequiredContext()` leaves the context unset for GitHub (overallState gate: every check must be success) while Gitea/Forgejo keep the legacy default. Explicit `--required-context` / `GITEA_REQUIRED_CONTEXT` still win. Found by dogfooding the repository's own auto-merge workflow.`


### Changed
- **Zero-Touch Auto-Merge Pipeline (`.github/workflows/refinery.yml`)**: The repository now dogfoods `packages/gitea-refinery-kit` against GitHub. A PR whose CI checks are all green is squash-merged and its branch deleted automatically (triggered by `workflow_run` on CI completion plus a 10-minute reconcile schedule). Fork PRs and PRs labeled `hotfix`/`do-not-merge`/`blocked`/`hold`/`wip`/`manual-merge` are excluded; the EF migration freeze gate still applies.

## [0.6.2] - 2026-12-26

### Added
- **Frontier Display Model Auto-Downgrade (`pre-subagent-model-guard.cjs`)**: Added `FRONTIER_DISPLAY_MODEL_RE` (`Neon`/`Carbon`/`Helium`/`Orchestrator`) and `LIGHT_DISPLAY_MODEL_RE` (`Hydrogen`) so unannotated frontier display models automatically downgrade via `PreToolUse.overwrite` to `flash` / `flash_lite`.
- **Zero-Turn Command Auto-Bounding (`pre-command-bloat-guard.cjs`)**: Added `tryBuildAutoBoundedCommand` to rewrite standalone unbounded `git log` / `git -C <dir> log` calls to `-n 30 --oneline` via `PreToolUse.overwrite` at high context, while passing retries untouched inside the 10-minute cooldown.
- **0-Based `PreInvocation` Compatibility (`habit-coach.cjs`)**: Supported both `invocationNum === 0` and `1` for first-turn coaching with follow-up turn throttling.
- **Workflow Token Budgets & Error Slicing (`workflows/*.py`)**: Wrapped dynamic `parallel()` stages with `with_budget(...)` + `tokens_used(...)` telemetry, and added `await trajectory(tools=["run_command"], last=12)` redacted error slicing to `ci-failure-diagnose.py`.

## [0.6.1] - 2026-12-10

### Added
- **Dual-Machine Drift Audit (`scripts/check-kit-drift.mjs`)**: Verifies package/CLI version alignment (`root`, `packages/antigravity-kit`, `bin/agent-delivery.mjs`), enforces core silent-context & communication invariants (`--self`), and checks personal installs (LF-normalized SHA256) or enterprise `driftSync.mirrors` (`exact` / `invariants`) from `~/.config/antigravity-kit/local.env.json`.
- **One-Command Cross-Machine Updater (`install.ps1 -Update` / `install.sh --update`)**: Performs clean working-tree checks, `git pull --ff-only` (skippable via `-SkipPull` / `--skip-pull`), timestamped backup overwrite, and immediate post-sync SHA256 alignment verification; removes hardcoded kit versions in favor of reading `packages/antigravity-kit/package.json`.

## [0.6.0] - 2026-12-10

### Added
- **Portable Antigravity Optimization Kit (`packages/antigravity-kit`)**: Unified all Antigravity rules (`communication-style.md`, `quota-and-routing.md`), silent context self-control & quota-saving hooks (`habit-coach.cjs`, `pre-subagent-model-guard.cjs`, `pre-read-flood-guard.cjs`, `pre-command-bloat-guard.cjs`, `mcp-circuit-breaker.cjs`, `guard-secrets.cjs`), sanitized Windows interactive `desktop-launcher` MCP server, and reusable `workflows/*.py` into one public Monorepo package.
- **Cross-Machine Sync Installer (`install.ps1` / `install.sh`)**: Added `--profile personal|enterprise`, `--check` SHA256 drift detection, `--dry-run`, `--config-only` (avoids duplicate hooks on workstations with bespoke internal plugins), and machine-local override separation (`~/.config/antigravity-kit/local.env.json`).
- **Public Sanitization Gate (`scripts/check-public-sanitization.mjs`)**: Added automated zero-leakage scanning for internal domains, identifiers, workstation paths, internal/prod IPs, and credential patterns, enforced via GitHub Actions CI (`public-sanitization-gate`, `antigravity-kit-node`, `antigravity-kit-pwsh`).

## [0.5.0] - 2026-12-02

### Added
- **Unified Zero-Dependency CLI (`bin/agent-delivery.mjs`)**: Added `agent-delivery doctor`, `agent-delivery init --profile <mcp|github|gitea|forgejo|blue-green|all>`, and `agent-delivery risk --base <ref>` with exit code `2` for manual-approval risk gates.
- **MCP Server v0.5.0 (6 -> 7 Read-Only Tools)**: Added `plan_speculative_merge_train` delegating to `git merge-tree` offline conflict & speculative train planning without modifying the working tree or hitting the network.
- **npm Pack Readiness & 7th CI Job (`cli-and-pack-check`)**: Added clean `files` allowlists and repository metadata to Node packages plus automated `npm pack --dry-run` and CLI doctor verification in `.github/workflows/ci.yml`.
- **Docker GC Runtime Base Retention (`packages/gitea-runner-autopilot` v0.2.0)**: Added sanitized `acme-api-runtime-base` tag retention to `han-ci15-docker-gc.sh`.

## [0.4.0] - 2026-12-02

### Added
- **Multi-Forge Refinery (`packages/gitea-refinery-kit/src/ci/han-linux-refinery.mjs`)**: Integrated `forge-adapter.mjs` (`forgeType` / `--forge`) so the stateless merge refinery runs seamlessly against **Gitea**, **Forgejo**, and **GitHub** (including unified Check Runs gating, `/files` L2 migration inspection, and squash/merge dispatch).
- **Tier 2B Generic Delivery & Monitoring Templates (`templates/`)**: Added vendor-neutral zero-downtime **Caddy + Compose Blue-Green Cutover Skeleton** (`docker-compose.bluegreen.example.yml`, `Caddyfile.example`, `cutover.sh` with `--dry-run` & rollback) and **Four North-Star Prometheus Alert Rules** (`delivery-north-star.rules.yml`).
- **GitHub Actions Refinery Example & CI**: Added `examples/github-actions-refinery.yml` and a 6th CI verification job `templates-check`.

## [0.3.0] - 2026-12-02

### Added
- **Multi-Forge Adapter (`packages/gitea-refinery-kit/src/ci/forge-adapter.mjs`)**: Zero-dependency unified client and CLI (`detect`, `list-prs`, `check-pr`) supporting Gitea, Forgejo, and GitHub (including GHES `/api/v3` and combined Status + Check Runs normalization).
- **MCP Server v0.3.0 (4 -> 6 Read-Only Tools)**: Added `assess_change_risk` (combined EF Core migration + Dockerfile/deploy surface risk assessment) and `verify_pre_ack_ticket` (HMAC-SHA256 pre-ack ticket verification without accepting plaintext keys).
- **Onboarding & Docs**: Added `examples/github-actions-risk-gate.yml`, `examples/forgejo-actions-refinery.yml`, interactive MCP tools reference table in `README.md`, and this `CHANGELOG.md`.

## [0.2.0] - 2026-12-01

### Added
- **Zero-Dependency Stdio MCP Server (`mcp/agent-delivery-mcp.mjs`)**: JSON-RPC 2.0 MCP server exposing `check_agent_context_budget`, `check_repo_hygiene`, `classify_ef_migrations`, and `classify_infra_surface`, plus root `npm run test:mcp` and CI job `mcp-server`.
- **3-Minute Onboarding Templates (`examples/`)**: Added `claude-code-mcp.json`, `gitea-refinery.yml`, `worktree-config.example.json`, and `runner-autopilot.env.example`.
- **Cross-Platform Temp Path & Metadata**: Parameterized scratch directory handling in `agent-worktree-governor` contract tests using `[IO.Path]::GetTempPath()`, plus repository metadata and status badges.

## [0.1.0] - 2026-12-01

### Added
- Initial public Monorepo release under `Apache-2.0` unifying `packages/gitea-refinery-kit`, `packages/gitea-runner-autopilot`, and `packages/agent-worktree-governor` with a 4-job cross-platform GitHub Actions CI matrix.
