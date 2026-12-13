# agent-delivery-kit

[![CI](https://github.com/q871958549/agent-delivery-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/q871958549/agent-delivery-kit/actions/workflows/ci.yml) [![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE) ![Gitea / Forgejo / GitHub Compatible](https://img.shields.io/badge/Gitea%20%2F%20Forgejo%20%2F%20GitHub-Compatible-brightgreen)

> Zero-dependency engineering toolkit for multi-agent parallel coding & multi-forge Gitea/Forgejo/GitHub delivery: unified agent-delivery CLI (doctor/init/risk), multi-forge PR merge train refinery, single-flight CI control-plane autopilot, Git worktree lease + AI context-budget governor, 7-tool stdio MCP server, and Tier 2B blue-green & Prometheus templates.

Zero third-party npm, pip, or PowerShell runtime dependencies. Extracted from real high-concurrency multi-AI-agent delivery workflows into **one self-contained Monorepo** with a unified `agent-delivery` CLI, three composable sub-packages, a **7-tool Stdio MCP Server**, Tier 2B blue-green & Prometheus templates, and ready-to-adapt **3-minute onboarding examples**.

零第三方运行时依赖的多 AI 并行研发与自托管 **Gitea / Forgejo / GitHub** 交付自动化工具集（**单一 Monorepo 聚合仓**），包含统一入口 CLI（`bin/agent-delivery.mjs`）、三大独立子包、零依赖 **7 工具 Stdio MCP Server**、Tier 2B 蓝绿/北极星模板与 `examples/` 快速接入样板。

## Packages, CLI & MCP Server / 核心组件

| Component | Stack | Purpose |
| :--- | :--- | :--- |
| [`bin/agent-delivery.mjs`](bin/agent-delivery.mjs) | `node-cli` | Unified bootstrap CLI: `doctor` (env + repo audit), `init` (MCP / Actions / blue-green scaffold), `risk` (EF + infra gate) |
| [`packages/gitea-refinery-kit`](packages/gitea-refinery-kit/README.md) | `node-python` | Zero-dependency Gitea / Forgejo / GitHub multi-forge adapter, PR merge queue, speculative batch merge train (via git merge-tree), migration/infra risk classifier, HMAC pre-ack gate, and ephemeral zombie runner GC. |
| [`packages/gitea-runner-autopilot`](packages/gitea-runner-autopilot/README.md) | `python-shell` | Zero-dependency self-hosted Gitea / Forgejo CI control-plane autopilot: single-flight concurrency broker daemon, post-merge master branch health guard, ephemeral runner loop, and lock-safe Docker/BuildKit disk GC. |
| [`packages/agent-worktree-governor`](packages/agent-worktree-governor/README.md) | `node-pwsh` | Zero-dependency Git worktree lease lifecycle governor, fail-closed pre-push admission hook, and AI coding agent context-budget & repo-hygiene ratchets for multi-session workflows (Claude Code, Codex, Cursor, Antigravity). |
| [`packages/antigravity-kit`](packages/antigravity-kit/README.md) | `node-py-pwsh` | Portable **Antigravity** optimization kit: concise communication style, quota-aware routing & silent context self-control, fail-open safety/model-downgrade hooks, Windows interactive `desktop-launcher` MCP, reusable workflows, and cross-machine sync installer (`install.ps1` / `install.sh`). |
| [`packages/dsh-kit`](packages/dsh-kit/README.md) | `markdown-pwsh` | Portable **DeepSeek Harness (DSH)** kit: six native skills ported from Antigravity `run_workflow` multi-agent workflows (PR conflict triage, CI failure diagnosis, pre-release impact audit, feature kickoff recon, prod alert triage, targeted E2E + playwright visual check), plus a render-and-install script for `~/.dsh/skills`. |
| [`mcp/agent-delivery-mcp.mjs`](mcp/agent-delivery-mcp.mjs) | `node-mcp` | Zero-dependency 7-tool Stdio MCP Server (context budget, repo hygiene, EF/infra risk, pre-ack verify, speculative merge train) |

## Zero-Touch Auto-Merge Pipeline / 零人工自动合入

This repository dogfoods its own refinery: [`.github/workflows/refinery.yml`](.github/workflows/refinery.yml) runs `packages/gitea-refinery-kit` against GitHub as soon as CI finishes (plus a 10-minute reconcile), squash-merges every green PR and deletes the merged branch. Fork PRs and PRs carrying `hotfix` / `do-not-merge` / `blocked` / `hold` / `wip` / `manual-merge` are never auto-merged; the EF migration freeze gate still applies.

本仓库使用自己的 Refinery 实现零人工交付：CI 一绿即自动 squash 合入并删除已合并分支；定时任务兜底已绿的存量 PR。fork PR 与带禁用标签的 PR 不会被自动合入。

## CLI Quick Start / 统一 CLI 快速上手

```bash
# Check local Node/Git/Python/pwsh/bash prerequisites and repository governance health
node bin/agent-delivery.mjs doctor --repo . --json

# Scaffold MCP config, GitHub/Gitea/Forgejo risk gate workflows, and blue-green/Prometheus templates
node bin/agent-delivery.mjs init --target /path/to/your-repo --profile all

# Classify EF migrations (L0/L1/L2) and infra surface (I0/I1/I2); exits 2 when manual approval is required
node bin/agent-delivery.mjs risk --repo . --base origin/main --head HEAD --json
```

## MCP Tools Reference / MCP 7 工具速查与接入指南

Point Claude Code, Cursor, Codex, or Antigravity at [`mcp/agent-delivery-mcp.mjs`](mcp/agent-delivery-mcp.mjs) via stdio (`node`, zero install step):

```json
{
  "mcpServers": {
    "agent-delivery": {
      "command": "node",
      "args": ["/path/to/agent-delivery-kit/mcp/agent-delivery-mcp.mjs"]
    }
  }
}
```

| Tool | Required Args | Purpose |
| :--- | :--- | :--- |
| `check_agent_context_budget` | `repoRoot` | Audit auto-loaded `AGENTS.md` / `CLAUDE.md` / `rules/*.md` against byte caps & headroom |
| `check_repo_hygiene` | `repoRoot` | Enforce repository anti-bloat hygiene ratchets (no root dated audit notes or unprefixed scripts) |
| `classify_ef_migrations` | `repoRoot`, `baseRef` | Classify EF Core C# migrations into `L0` (none), `L1` (additive), or `L2` (blocking) |
| `classify_infra_surface` | `repoRoot`, `baseRef` | Classify Dockerfile / deploy surface changes into `I0`, `I1`, or `I2` |
| `assess_change_risk` | `repoRoot`, `baseRef` | Combined migration + infra evaluation returning `autoDeployEligible` & `recommendedAction` |
| `verify_pre_ack_ticket` | `ticketPath` | Constant-time fail-closed verification of HMAC-SHA256 pre-ack release approval tickets |
| `plan_speculative_merge_train` | `repoRoot`, `baseRef`, `candidates` | Offline `git merge-tree` speculative conflict & batch merge train planner |

## Architecture / 全链路协同闭环

```mermaid
flowchart LR
  Dev["Multi-Agent Coding (Claude Code / Codex / Cursor)"] --> MCP["mcp/agent-delivery-mcp.mjs"]
  Dev --> Gov["packages/agent-worktree-governor"]
  Gov --> |"Worktree Lease + Context Ratchet + Pre-Push Hook"| PR["Gitea / Forgejo / GitHub PR"]
  PR --> Ref["packages/gitea-refinery-kit"]
  Ref --> |"Multi-Forge Adapter + git merge-tree + EF/Infra Guard"| CI["CI / Actions Host"]
  CI --> Auto["packages/gitea-runner-autopilot"]
  Auto --> |"Broker Slots + Master Guard + Docker/BuildKit GC"| Main["Clean main/master Branch"]
```

## 3-Minute Onboarding Examples / 3 分钟接入样板

- [`examples/claude-code-mcp.json`](examples/claude-code-mcp.json): Drop-in MCP client config for Claude Code / Cursor / Codex.
- [`examples/gitea-refinery.yml`](examples/gitea-refinery.yml): Scheduled Gitea Actions workflow for automatic batch merge trains.
- [`examples/forgejo-actions-refinery.yml`](examples/forgejo-actions-refinery.yml): Scheduled Forgejo Actions workflow with `FORGEJO_TOKEN` / `forge-adapter` integration.
- [`examples/github-actions-refinery.yml`](examples/github-actions-refinery.yml): Scheduled GitHub Actions refinery workflow using `han-linux-refinery.mjs --forge github`.
- [`examples/github-actions-risk-gate.yml`](examples/github-actions-risk-gate.yml): GitHub Actions PR risk gate combining EF migration + infra classification with `forge-adapter`.
- [`examples/worktree-config.example.json`](examples/worktree-config.example.json): Workstation worktree lease governor configuration template.
- [`examples/runner-autopilot.env.example`](examples/runner-autopilot.env.example): Linux self-hosted CI broker, master guard & Docker GC environment template.

## Tier 2B Generic Blue-Green & Prometheus Templates / 通用蓝绿发布与监控模板

- [`templates/README.md`](templates/README.md): Guide for adapting the zero-downtime blue-green cutover skeleton and north-star Prometheus rules to any Docker Compose + Caddy host.
- [`templates/blue-green/docker-compose.bluegreen.example.yml`](templates/blue-green/docker-compose.bluegreen.example.yml): Dual-slot `app-blue` / `app-green` service topology with healthchecks.
- [`templates/blue-green/Caddyfile.example`](templates/blue-green/Caddyfile.example): Atomic upstream import (`active-slot.caddy`) with `/health/live` active probing.
- [`templates/blue-green/cutover.sh`](templates/blue-green/cutover.sh): Safe POSIX/bash cutover skeleton (preflight, warm-up probe, atomic symlink/file switch, Caddy reload, automatic rollback on failure, `--dry-run`).
- [`templates/monitoring/delivery-north-star.rules.yml`](templates/monitoring/delivery-north-star.rules.yml): Four north-star delivery Prometheus alert rules with 24h exporter freshness gating.

## Quick Start / 快速上手

### Sync Antigravity Experience Across Machines (Work & Home)

Keep one public kit in this repository and keep machine-only settings in `~/.config/antigravity-kit/local.env.json` (never committed):

```powershell
# Windows (Home / Personal machine)
pwsh -NoProfile -NonInteractive -File ./packages/antigravity-kit/scripts/install.ps1 -Profile personal -Force

# Windows (Work machine with existing custom plugins — manage local override only)
pwsh -NoProfile -NonInteractive -File ./packages/antigravity-kit/scripts/install.ps1 -Profile enterprise -ConfigOnly
```

```bash
# macOS / Linux (Bash) & Drift Audit
bash ./packages/antigravity-kit/scripts/install.sh --profile personal --force
bash ./packages/antigravity-kit/scripts/install.sh --check
```

### Run Verification Suites

```bash
# 0. Public Sanitization Gate, CLI & MCP Server Verification
npm run test:sanitize && npm run check:sanitize
npm run test:mcp && npm run test:antigravity-kit

# 1. Agent Worktree Governor (Git worktree leases + pre-push + AI context/hygiene ratchets)
npm run test:governor
npm run test:governor:worktree

# 2. Gitea Refinery Kit (multi-forge adapter + merge train + migration/infra classifier + runner GC)
npm run test:refinery
npm run test:refinery:python

# 3. Gitea Runner Autopilot (broker daemon + master health guard + docker GC)
npm run test:autopilot
```

## Releases, Security & License

- Release history: [`CHANGELOG.md`](CHANGELOG.md)
- Security & contributing: [`SECURITY.md`](SECURITY.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md)
- Licensed under the [Apache License 2.0](LICENSE)

## Local Codex and Antigravity

After installing the Antigravity kit, run the following from a trusted checkout.
This opt-in bridge requires Python 3.11+ and Node. It does not contact a model.

```sh
node bin/agent-delivery.mjs clients --skills --probe
node bin/agent-delivery.mjs clients --skills --probe --apply
node bin/agent-delivery.mjs clients --skills --probe
```

The first invocation previews drift (exit 2). Use `--profile personal` or
`--profile enterprise` if a legacy configuration has no profile. The installer
moves legacy threshold names to their Tokens equivalents, refuses conflicting
values, reports unknown keys and saves local backups. It registers the checkout's
read-only server in Codex TOML and Antigravity plugin JSON. Keep the checkout at
that location. Use `--client codex` or `--client antigravity` for just one client.
The optional skills provide resume, diagnosis and delivery checklists. Keep project
rules in the repository root AGENTS.md. Keep permissions and live task data local.
Verify native discovery in both clients as well as the independent stdio probe.
The generic `init --profile mcp` scaffold remains separate.
