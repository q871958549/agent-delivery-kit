# agent-delivery-kit

[![CI](https://github.com/q871958549/agent-delivery-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/q871958549/agent-delivery-kit/actions/workflows/ci.yml) [![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE) ![Gitea / Forgejo / GitHub Compatible](https://img.shields.io/badge/Gitea%20%2F%20Forgejo%20%2F%20GitHub-Compatible-brightgreen)

> Zero-dependency engineering toolkit for multi-agent parallel coding & multi-forge Gitea/Forgejo/GitHub delivery: multi-forge PR merge train refinery, single-flight CI control-plane autopilot, Git worktree lease + AI context-budget governor, 6-tool stdio MCP server, and Tier 2B blue-green & Prometheus templates.

Zero third-party npm, pip, or PowerShell runtime dependencies. Extracted from real high-concurrency multi-AI-agent delivery workflows into **one self-contained Monorepo** with three composable sub-packages, a 6-tool **Stdio MCP Server**, and ready-to-adapt **3-minute onboarding examples**.

零第三方运行时依赖的多 AI 并行研发与自托管 **Gitea / Forgejo / GitHub** 交付自动化工具集（**单一 Monorepo 聚合仓**），包含三大独立子包、零依赖 **6 工具 Stdio MCP Server** 以及拿来即用的 `examples/` 快速接入样板。

## Packages & MCP Server / 核心组件

| Component | Stack | Purpose |
| :--- | :--- | :--- |
| [`packages/gitea-refinery-kit`](packages/gitea-refinery-kit/README.md) | `node-python` | Zero-dependency Gitea / Forgejo / GitHub multi-forge adapter, PR merge queue, speculative batch merge train (via git merge-tree), migration/infra risk classifier, HMAC pre-ack gate, and ephemeral zombie runner GC. |
| [`packages/gitea-runner-autopilot`](packages/gitea-runner-autopilot/README.md) | `python-shell` | Zero-dependency self-hosted Gitea / Forgejo CI control-plane autopilot: single-flight concurrency broker daemon, post-merge master branch health guard, ephemeral runner loop, and lock-safe Docker/BuildKit disk GC. |
| [`packages/agent-worktree-governor`](packages/agent-worktree-governor/README.md) | `node-pwsh` | Zero-dependency Git worktree lease lifecycle governor, fail-closed pre-push admission hook, and AI coding agent context-budget & repo-hygiene ratchets for multi-session workflows (Claude Code, Codex, Cursor, Antigravity). |
| [`mcp/agent-delivery-mcp.mjs`](mcp/agent-delivery-mcp.mjs) | `node-mcp` | Zero-dependency Stdio MCP Server exposing `check_agent_context_budget`, `check_repo_hygiene`, `classify_ef_migrations`, `classify_infra_surface`, `assess_change_risk`, `verify_pre_ack_ticket` |

## MCP Tools Reference / MCP 工具速查与接入指南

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

```bash
# 0. MCP Server & Tools Verification
npm run test:mcp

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
