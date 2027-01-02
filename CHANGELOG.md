# Changelog

All notable releases of **agent-delivery-kit** are documented in this file.

## [1.5.6] - 2027-01-02

### Added
- **Trajectory Retry Pivot Attribution (`scripts/antigravity-trajectory.mjs`)**: Added `resolvedAfter` boolean per `retrySpirals.items` entry and `unresolvedCount` summary field (preserving `retrySpirals.count` backward compatibility) to distinguish pivoted recoveries from unresolved retry spirals.

### Changed
- **GitHub Actions Node-24 `@v7` Upgrade (`.github/workflows/{ci,refinery,release}.yml`)**: Upgraded all 27 workflow steps from `actions/checkout@v4`, `actions/setup-node@v4`, and `actions/setup-python@v5` to `@v7`.

## [1.5.5] - 2027-01-02

### Changed
- **Banner-Free Pure-Chat Scaffold Default (`scripts/antigravity-scaffold.mjs`)**: Gated the generated `pre-invocation-debounce.mjs` turn-0 `metadata.user_markdown` canary behind `AGY_HOOK_ENABLE_USER_MARKDOWN === '1'` (matching `habit-coach.cjs`), returning `{}` by default so newly scaffolded workspaces keep chat UI 100% free of status banners.

## [1.5.4] - 2027-01-02

### Added
- **Portable Large-Text `read_file` Auto-Bounding (`packages/antigravity-kit/hooks/pre-read-flood-guard.cjs`)**: Automatically bounds completely unbounded `read_file` calls (`StartLine`/`EndLine`/`ByteOffset` omitted) on eligible source/log/config text files `> 32 KiB` via `PreToolUse.overwrite` (`{ StartLine: 1, EndLine: 250 }`), preventing 40K+ single-step context spikes across Windows, macOS, and Linux (configurable via `readAutoBound` or `AGY_READ_AUTOBOUND`).
- **Expanded `make test/check/build` Command Auto-Slimming (`packages/antigravity-kit/hooks/pre-command-bloat-guard.cjs`)**: Added `make test`, `make check`, and `make build` to unbounded dump detection and `slim-run.cjs` auto-wrapping when `commandSlimming.enabled` is true.

### Fixed
- **Swarm Tier-Alias Sanitization & Silent Read-Burst Auto-Clip (PR #15)**: Stopped injecting invalid `model: "flash"` tier aliases into `swarm(action="add")` in `pre-subagent-model-guard.cjs`, and replaced high-watermark `read_file` burst `deny` bounces with zero-extra-turn `PreToolUse.overwrite` line clipping (`140`/`200` lines).
- **Trajectory `CHECKPOINT` Cumulative Rollup Exclusion (PR #13)**: Excluded cumulative `CHECKPOINT` / `COMPACTION` / `SUMMARY` rollup records from per-turn active context peaks and spike statistics in `scripts/antigravity-trajectory.mjs`.
- **Session-Rememberable `ask` for Runtime Plugin Config Guard (PR #14)**: Switched `protected-guard-config` decisions in `packages/antigravity-kit/hooks/guard-secrets.cjs` from hard `deny` to session-rememberable `ask` while keeping real credential/secret matches strictly `deny`.

## [1.5.3] - 2027-01-02

### Added
- **Skill Index Budget Guards (`SK003` & `SK004`, PR #11+)**: Added `SK003` warning when an individual `SKILL.md` frontmatter description exceeds `1,200 B` and `SK004` warning when aggregate non-placeholder skill descriptions in a skills root exceed `16 KiB` (both customizable via options and surfaced in `agy-lint` hints).
- **Trajectory `sameTargetChurn` Separation (`scripts/antigravity-trajectory.mjs`)**: Classified consecutive successful `edit_file`/`write_file` iterations on the same target file (`>= 3`) under `sameTargetChurn` rather than conflating them with failure-backed `retrySpirals`.

## [1.5.2] - 2027-01-01

### Added
- **Zero-Touch Auto-Release Pipeline (`.github/workflows/release.yml`)**: Automatically tags and publishes a GitHub Release whenever `main` advances to a new verified semver version (triggered on `push`, `PR Merge Refinery` completion, or `workflow_dispatch`), with strict cross-manifest version checks, test/sanitization gates, and idempotent tag/release creation.
- **MCP Tool Annotations (PR #7)**: Added standard `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` annotations to all 14 read-only tools in `mcp/agent-delivery-mcp.mjs` and all 4 tools in `desktop-launcher` (`desktop_mcp.py`).
- **Disjoint Line-Slice Exemption & Plan-Mode Denial Guidance (PR #8)**: Exempted non-overlapping post-compaction `StartLine`/`EndLine` slices from `postCompactionDuplicateReads`, preserved `plan mode is on` / `tool call denied` details inside `detectToolFailure`, and emitted `plan_mode_denial_retry` guidance to call `exit_plan_mode` before retrying edits.
- **Orchestrator Handoff Attribution (PR #7)**: Separated legitimate Orchestrator `planner<->executor` transitions into `orchestratorHandoffBusts` so `modelSwitchBusts` reflects only genuine manual switches.

### Changed
- **Slim Always-On Rules (PR #7)**: Reduced `communication-style.md` and `quota-and-routing.md` from `6,512 B` to `3,098 B` (-52.4%) while preserving every drift-check invariant.
- **Expanded Command Auto-Slimming (PR #8)**: Recognized standalone `dotnet test/build`, `node --test`, and `go test` inside `pre-command-bloat-guard.cjs` when `commandSlimming.enabled` is true.
- **Slim MCP `tools/list` Schema Payload (PR #9)**: Tightened redundant prose in `mcp/agent-delivery-mcp.mjs` `TOOLS` descriptions (`14,991 B` → `8,662 B`, -42.2%) while keeping all tool names, property schemas, constraints, `_meta`, and `annotations` unchanged.

## [1.5.1] - 2026-12-28

### Added
- **Single-Process `PreToolUse(run_command)` Hook Bus (`packages/antigravity-kit/hooks/pre-run-command-bus.cjs`)**: Evaluates `./guard-secrets.cjs` and `./pre-command-bloat-guard.cjs` sequentially in one Node process while preserving `deny`/`force_ask`/`ask` short-circuit decisions verbatim, shallow-merging `overwrite` across stages, and maintaining fail-open stdin behavior.
- **Stateful Auto-Fix & Visual E2E Verification Workflows (`packages/antigravity-kit/workflows/`)**: Backported self-contained `auto-fix-and-verify.py` (trajectory error slicing, multi-turn `reviewer` handle, `with_budget`/`workflowTokens`) and `targeted-e2e-verify.py` (`browser_sandbox/references/` staging + `verified_screenshots`/`integrityWarning` false-green guard).

### Fixed
- **Windows Cross-Platform Python AST Probe (`scripts/workflow-lint.mjs`)**: Wrote `PYTHON_AST_PROBE` to a content-hashed temp file instead of passing ~32KB via `-c` (preventing Windows `CreateProcessW` `ENAMETOOLONG`) and added automatic fallback to `python` when default `python3` returns `ENOENT` or Windows Store stub exit `9009`.

## [1.5.0] - 2026-12-27

### Added
- **Portable Output Sandbox (`scripts/antigravity-sandbox.mjs` / `agent-delivery agy-sandbox`)**: Zero-dependency command output indexer preferring built-in `node:sqlite` (`DatabaseSync` + FTS5 + BM25) with scoped `ExperimentalWarning` suppression and pure-JS JSONL 40-line chunked BM25 inverted-index fallback; passes outputs `<16384` bytes through verbatim and replaces larger outputs with `<600B` redacted UTF-8 summaries.
- **14th Read-Only MCP Tool (`query_sandboxed_output`)**: Exposed `search`, `slice`, and `stats` lookups over indexed sandbox runs in `mcp/agent-delivery-mcp.mjs` with strict validation and symlink/path-traversal guards.
- **`.agents/AGENTS.md` & `.agents/GEMINI.md` Context Budget Coverage**: Extended `check-agent-context-budget.mjs` to track and budget `.agents/AGENTS.md` and `.agents/GEMINI.md` alongside root and scoped rules.
- **Repository `.agents/` Example Configuration**: Added lightweight tracked `.agents/AGENTS.md` demonstrating progressive-disclosure setup cleanly within budget.

### Security & Fixed
- **Delivery Cockpit & SEP-1865 Scaffolder Hardening**: Pinned `event.origin` after `ui/initialize` (with session handshake nonce for opaque `'null'` origins and queued pre-handshake notifications), added explicit `_meta.ui.csp` and `<meta http-equiv="Content-Security-Policy">`, allowlisted `applyHostContext` CSS variables and sanitized values, validated `file://` URIs and pinned `snapshot.repoRoot`, added `window.parent !== window` and pending-timeout cleanup to scaffolded `app.html`, validated `requestedId` and escaped Markdown table cells, stripped control chars/newlines in `buildCapsuleText`, filtered `el()` `on*` and dangerous URL attrs, and restricted `*_APP_HTML` / `AGENT_DELIVERY_COCKPIT_HTML` overrides to non-symlink regular files inside `assets/`.
- **Hook Guard Hardening (`guard-secrets.cjs`, `config-loader.cjs`, `pre-command-bloat-guard.cjs`)**: Upgraded shell lexer (`\\\n` continuation, unquoted `#` comments, `( )` and backtick boundaries, quote/escape folding, collapsed slashes, tightened `.env*` boundaries), added `.env`/`.env.local`/`id_dsa`/`id_ecdsa`/`.p12` patterns, expanded `hooks.json` coverage (`read_file`/`write_file`/`edit_file` PreToolUse, `PostToolUse` secret redaction, `--pre-commit` diff scan, protected hook/config tamper blocking), switched `guard-secrets.cjs` parse errors / `argsParseError` to fail-closed, added `parseEventStdinStrict` and regular-file config checks, and segmented `pre-command-bloat-guard.cjs` per command with explicit non-security documentation.
- **MCP & Refinery Path/Argument Hardening**: Rejected symlinks and enforced default approved brain roots in `audit_conversation_trajectory`; enforced `lstat`/`O_NOFOLLOW`/regular-file/size-cap/root containment in `verify_pre_ack_ticket` & `pre-ack-ticket.mjs` (prioritizing env HMAC secret); enforced contained non-symlink baseline JSON reads in `check_agent_context_budget` and `check_repo_hygiene`; added `--end-of-options`, trailing `--`, `SHA40_RE` enforcement, and leading-`-` CLI rejection across `agent-delivery-mcp.mjs`, `classify-infra-surface.mjs`, `batch-merge-train.mjs`, and `classify-ef-migrations.mjs`.

## [Unreleased]

### Added
- **DSH Optimization Kit (`packages/dsh-kit`)**: Ported six Antigravity `run_workflow` multi-agent workflows into native DeepSeek Harness skills (`pr-conflict-triage`, `ci-failure-diagnose`, `pre-release-impact-audit`, `feature-kickoff-spec`, `prod-alert-triage`, `targeted-e2e-verify`). The workflows' `phase()/parallel()/agent()` fan-out is re-expressed with DSH `subagent` fan-out, `cockpit` MCP offload and `playwright` MCP visual checks, keeping the original JSON report contracts.
- **Render-and-Install Script (`packages/dsh-kit/scripts/install.ps1`)**: Renders `{{REPO_ROOT}}` / `{{GOVERNANCE_ROOT}}` / `{{RESOURCE_STATE_ROOT}}` / `{{TOOLS_ROOT}}` from `~/.config/dsh-kit/local.env.json` into `~/.dsh/skills`, with `-DryRun`, `-Check` SHA256 drift audit, timestamped backups and `-AsJson`.
- **Skill Source Validator (`packages/dsh-kit/scripts/check-skills.mjs`)**: Zero-dependency front-matter / placeholder validation for template mode and rendered-install mode.

### Fixed
- **GitHub auto-merge never triggered (`han-linux-refinery.mjs`)**: The Linux Refinery defaulted `requiredContext` to the Gitea-specific `DEFAULT_REQUIRED_CONTEXT`, so on a GitHub forge no check ever matched and every PR stayed in `checks_pending`. The new `resolveRequiredContext()` leaves the context unset for GitHub (overallState gate: every check must be success) while Gitea/Forgejo keep the legacy default. Explicit `--required-context` / `GITEA_REQUIRED_CONTEXT` still win. Found by dogfooding the repository's own auto-merge workflow.

### Changed
- **Zero-Touch Auto-Merge Pipeline (`.github/workflows/refinery.yml`)**: The repository now dogfoods `packages/gitea-refinery-kit` against GitHub. A PR whose CI checks are all green is squash-merged and its branch deleted automatically (triggered by `workflow_run` on CI completion plus a 10-minute reconcile schedule). Fork PRs and PRs labeled `hotfix`/`do-not-merge`/`blocked`/`hold`/`wip`/`manual-merge` are excluded; the EF migration freeze gate still applies.

## [1.4.0] - 2026-12-27

### Added
- **Streaming Trajectory Forensics Engine (`scripts/antigravity-trajectory.mjs` / `agent-delivery agy-trajectory`)**: Zero-dependency `node:readline` streaming JSONL analyzer with bounded memory (<30MB on 100MB+ logs), computing weighted KV-cache hit %, 4-dimension cache-bust attribution (model switches, idle TTL cliffs, post-compaction duplicate reads, `>=20KB` tool outputs), self-correction retry spirals, Top-N token spike steps, and actionable prescriptions for `hooks.json`, `.antigravityignore`, and `run_workflow`.
- **13th Read-Only MCP Tool (`audit_conversation_trajectory`)**: Exposed streaming `.jsonl` forensics in `mcp/agent-delivery-mcp.mjs` with strict regular-file `.jsonl` verification, NUL/length guards, and optional `allowedRoot` realpath containment enforcement.
- **Field Manual Vol. 6 (`packages/antigravity-kit/docs/06-empirical-cache-and-compaction-physics.md`)**: Empirical engineering guide detailing KV-cache physics, compaction cliffs, retry-spiral diagnostics, and streaming forensics workflows.

### Fixed
- **`workflow-lint.mjs` & `antigravity-lint.mjs` Red-Team Hardening**: Replaced recursive AST visitors with explicit iterative stacks + `RecursionError` diagnostics and single-pass `ast.walk()`; capped findings per file (`500`) and stopped silent fallback on probe runtime errors (`ENOBUFS`/`ETIMEDOUT`); replaced `O(N^2)` lexical `parenDepthAt` with `O(N)` precomputed bracket/depth tables; caught `EACCES` across `readdirSync`/`readFileSync` paths for valid `--json` output; unified `parseJsonc` + BOM stripping across `hooks.json`, `mcp_config.json`, `skills.json`, `plugins.json`, and `sidecar.json` while suppressing duplicate `RB001` JSON errors; ignored unrelated non-`.py` dangling symlinks; added contained symlinked-file discovery with dedup + directory/size/time caps; handled `entry.path === '.'` cleanly in `check-agent-context-budget.mjs`; allowed optional determiners before `ask_question` in negation checks.
- **`antigravity-migrate.mjs`, `antigravity-scaffold.mjs` & `antigravity-mcp-app.mjs` Red-Team Hardening**: Enforced `lstat`/`realpath` containment and ancestor writability preflight with rollback on failure across writes, backups, and unlinks; resolved artifact paths from `realRoot`/`realTarget`; preserved original `AGENTS.md` via `.agents/backups/AGENTS.md.bak` across re-runs and fixed `budget_trim` duplicate heading drops; deduplicated hooks by canonical normalized spec JSON across suffixed keys and slugified hook keys; validated plugin `name` (strict kebab-case `<=63` chars) and `logo` traversal; rejected external/traversal `teamSkillsPath` by default; hardened generated Node/Python MCP app default data dirs (`0700`, `O_EXCL`/`wx` `0600`, non-symlink checks) and repaired executable mode drift; sanitized ANSI/control characters in errors and emitted structured JSON errors in `antigravity-migrate --json`.
- **`mcp/agent-delivery-mcp.mjs` & Hygiene Ratchet Red-Team Hardening**: Replaced `readline` with a streaming byte-bounded line reader (`MAX_STDIO_LINE_BYTES = 2 MiB`); separated JSON parse errors (`-32700`) from handler errors (`-32603` preserving `id`); enforced strict string checks (`protocolVersion`, `uri`, NUL, `maxLength`), echoed-value truncation, `minimum: 1` schema guards with `rpcCode` propagation, `notifications/initialized` with `id` rejection, JSON-RPC 2.0 batch dispatch (capped at 50), strict tool-name whitespace checks, single-pass `lintAntigravity` reuse inside `buildCockpitSnapshot`, and `stdio`/`timeout` isolation on `git ls-files` in `check-repo-hygiene-ratchet.mjs`.

## [1.3.0] - 2026-12-27

### Added
- **Unified 0–100 Readiness Doctor (`scripts/antigravity-doctor.mjs` / `agent-delivery agy-doctor`)**: Zero-dependency health & maturity diagnostics aggregating 20K/24KB rules budget (25 pts), depth-3 `.antigravityignore` isolation (20 pts), `agy-lint` customization contracts (25 pts), `workflow-lint` Python safety (15 pts), and pure-local `<50ms` MCP transport/binary readiness (15 pts), with S/A/B/C/D grades, JSON/Markdown output, and ROI-sorted `recommendedActions`.
- **12th Read-Only MCP Tool & Cockpit Score Badge (`diagnose_antigravity_setup`)**: Exposed the unified doctor via `mcp/agent-delivery-mcp.mjs`, enriched `open_delivery_cockpit` / `cockpit_refresh_audit` snapshots with `agyDoctor` summaries, and rendered a topbar score badge inside `mcp/assets/delivery-cockpit.html`.
- **Headless Python SDK CI Eval Harness (`templates/antigravity-sdk-eval.py`, `scripts/antigravity-sdk-harness.mjs` / `agent-delivery agy-sdk-harness`)**: Dual-mode evaluator (Live `google-antigravity` SDK + Offline Mock Contract) with strict schema validation, read-only `LocalAgentConfig` defaults, JUnit XML/JSON reporting, GitHub/Gitea Actions workflow templates, and symlink/`O_NOFOLLOW` write guards (dry-run default).
- **Field Manual Vol. 5 (`packages/antigravity-kit/docs/05-python-sdk-headless-ci-evals.md`)**: Sanitized guide covering headless Python SDK CI evals, streaming assertions, safety defaults, and offline contract gates.

### Fixed
- **Self-Repo Hygiene & Doc/Skill Drift**: Added `antigravity-` and `workflow-` prefixes to `STANDARD_TOP_SCRIPT_RE` in `check-repo-hygiene-ratchet.mjs` (zero self-repo hygiene violations) and resolved 11 doc/skill drift items across `docs/01`, `docs/02`, `docs/04`, `agy-context-hygiene`, and `hooks_cookbook.md` against official builtin contracts.
- **Red-Team Security & Edge-Case Hardening**: Blocked intra-root/sibling symlink escapes and added `O_NOFOLLOW` + two-phase validation + dry-run counter separation (`wouldCreate`/`wouldOverwrite`) in `antigravity-sdk-harness.mjs`; added `${PLUGIN_ROOT}` and workspace containment checks, Chinese fullwidth colon path extraction, documented `trigger: model_decision` advice, shell-quoted `workflow-lint` recommendations, and Windows/POSIX path fixes in `antigravity-doctor.mjs`; rejected empty `--target=` in both CLIs; rejected non-finite `Infinity`/`NaN` timeouts and added sibling task cancellation cleanup in `templates/antigravity-sdk-eval.py`.

## [1.2.0] - 2026-12-26

### Added
- **SEP-1865 MCP App Plugin Scaffolder (`scripts/antigravity-mcp-app.mjs` / `agent-delivery agy-mcp-app`)**: Zero-dependency plugin generator defaulting to dry-run preview with `--name`, `--title`, `--runtime node|python`, `--target`, `--apply`, `--force`, and `--json`. Emits allowlisted `plugin.json`, `${PLUGIN_ROOT}`/`${PLUGIN_DATA}` `mcp_config.json`, stdlib JSON-RPC 2.0 stdio servers (`ui://` + status summary resources, `open_<snake_name>` entrypoint, app-only persistent state tools), and CSP-safe self-contained `assets/app.html` passing strict `agy-lint` 100/100.

### Changed
- **Monorepo Depth-3 Ignore Detection (`scripts/antigravity-ignore.mjs`)**: Upgraded stack detection and ignore auditing to safe recursive traversal (`maxDepth = 3`, skipping heavy/noise dirs, symlink directories, `ELOOP`, and cycles) and added recursive high-noise patterns including `**/.next/`, `**/*.js.map`, `**/TestResults/`, `**/target/`, `**/target-*/`, `**/.vs/`, `**/dist/`, `**/build/`, `**/.nuxt/`, `**/.turbo/`, `**/.vite/`, `**/coverage/`, `**/venv/`, and `**/.conda/`.

### Fixed
- **Five `run_workflow` Blueprints Fuzz Hardening (`packages/antigravity-kit/skills/agy-workflow-orchestration/scripts/*.py`)**: Hardened `competing_hypotheses_debug.py` (empty/all-CLEARED trajectories, `ToolError` degradation, evidence guardrails, path escaping, single-hypothesis mode), `safe_layered_refactor.py` (circular dependency rejection, malformed payloads, cycle-safe JSON), `pr_multi_angle_gate.py` (diff/payload truncation, case-insensitive severity normalization with highest-severity dedupe, 0-finding fast pass skipping `chief_editor`), `flaky_test_isolator.py` (cold-start fallback, honesty guardrails when all 3 sandboxes fail to reproduce, `max_attempts` clamped to `1..50`), and `doc_code_drift_hunter.py` (CommonMark fence parsing, placeholder/example filtering, hard fan-out batch caps at 200 contracts / 16 batches / 4–8 wave concurrency). Added automated boundary regression assertions to `packages/antigravity-kit/skills/workflows-pack.test.mjs`.

## [1.1.0] - 2026-12-26

### Added
- **Progressive Workspace Scaffolder (`scripts/antigravity-scaffold.mjs` / `agent-delivery agy-scaffold`)**: Zero-dependency scaffolder defaulting to dry-run preview across `minimal`, `standard`, and `full` profiles to generate lean `AGENTS.md`, protojson-compliant `.agents/hooks.json` + scripts, optional `.agents/skills.json` + stack verification skills, and stack-aware `.antigravityignore` with symlink/non-overwrite guards.
- **Progressive-Disclosure Migrator (`scripts/antigravity-migrate.mjs` / `agent-delivery agy-migrate`)**: Converts bloated `CLAUDE.md`/`.cursorrules`/`.windsurfrules`/`AGENTS.md` files into lean `<4KB` `AGENTS.md` + `.agents/skills/<slug>/SKILL.md` + `references/`, upgrades legacy `.agent/workflows/*.md`, normalizes `hooks.json`/`plugin.json` contracts, and saves lossless `.agents/backups/*.bak` backups on `--apply`.
- **Read-Only MCP Migration Planner (`plan_antigravity_migration`)**: Exposed as the 11th MCP tool in `mcp/agent-delivery-mcp.mjs`, strictly enforcing dry-run preview (`apply: false, dryRun: true`) and rejecting write-capable parameters via schema validation.
- **4-Volume Antigravity Engineering Field Manual (`packages/antigravity-kit/docs/01..04`)**: Added sanitized open-source guides covering context economics & 20K budget (`01`), lifecycle hooks harness engineering (`02`), dynamic `run_workflow`/subagent patterns (`03`), and SEP-1865 MCP Apps, `ConversationService`, sidecars & Python SDK (`04`), indexed from `packages/antigravity-kit/README.md`.

## [1.0.0] - 2026-12-26

### Added
- **Full-Stack Antigravity Customization Linter (`scripts/antigravity-lint.mjs` / `agent-delivery agy-lint`)**: Zero-dependency facade unifying hooks (`HK001`–`HK008`), plugins/MCP/discovery JSON configs (`PL001`–`PL004`, `MC001`, `JS001`), sidecars/skills (`SC001`–`SC003`, `SK001`–`SK002`), workflow scripts (`WF001`–`WF008`), and the Antigravity 20K/24KB rules budget (`RB001`–`RB002`), returning a 0–100 score, graded findings, and remediation suggestions.
- **MCP Tool & Cockpit Diagnostics Card (`lint_antigravity_customizations`)**: Exposed the linter as the 10th MCP tool (read-only) and rendered an `agy-lint` silent-failure diagnostics card inside `mcp/assets/delivery-cockpit.html`.

### Fixed
- **Plugin Manifest Allowlist Alignment (`packages/antigravity-kit/plugin.json`)**: Removed the non-allowlisted `keywords` top-level key so `packages/antigravity-kit` passes strict `PL001` validation with 0 errors and 0 warnings.

## [0.9.0] - 2026-12-26

### Added
- **Five Reusable `run_workflow` Blueprints**: Added `competing_hypotheses_debug.py`, `doc_code_drift_hunter.py`, `flaky_test_isolator.py`, `pr_multi_angle_gate.py`, and `safe_layered_refactor.py` under `packages/antigravity-kit/skills/agy-workflow-orchestration/scripts/` with contract tests.
- **AST-Backed `workflow-lint` CLI (`scripts/workflow-lint.mjs` / `agent-delivery workflow-lint`)**: Detects workflow syntax errors, forbidden imports, missing schemas, handle misuse, invalid workspaces, unawaited calls, `ask_question` calls, and missing lightweight model tiers (`WF001`–`WF008`).

## [0.8.0] - 2026-12-26

### Added
- **SEP-1865 Delivery Governance MCP App UI (`mcp/assets/delivery-cockpit.html`)**: Added interactive zero-external-dependency governance cockpit (`open_delivery_cockpit` / `cockpit_refresh_audit`) covering 20K rules pool, 24KB truncation caps, `.antigravityignore` stack coverage, repo hygiene ratchet, and live diff risk lookup.

### Changed
- **Cross-Platform Hook & Budget Hardening**: Hardened `packages/antigravity-kit` guard/coach hooks, `check-agent-context-budget.mjs`, `antigravity-ignore.mjs`, and `check-kit-drift.mjs` across Linux/Windows.

## [0.7.0] - 2026-12-26

### Added
- **Antigravity 20K Rules Budget Audit & Stack-Aware `.antigravityignore` CLI**: Extended `check-agent-context-budget.mjs` with 24,000-byte per-file expansion checks and 20,000-token rules pool estimates; added `scripts/antigravity-ignore.mjs` and `agent-delivery antigravity-ignore`.
- **Portable Mastery Skills**: Added `agy-context-hygiene`, `agy-lifecycle-hooks`, and `agy-workflow-orchestration` skills under `packages/antigravity-kit/skills/` and deduplicated `PreInvocation` reminders with 0-based `invocationNum` handling.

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
