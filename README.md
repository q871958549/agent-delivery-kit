# agent-delivery-kit

[![CI](https://github.com/q871958549/agent-delivery-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/q871958549/agent-delivery-kit/actions/workflows/ci.yml) [![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE) ![Gitea & Forgejo Compatible](https://img.shields.io/badge/Gitea%20%2F%20Forgejo-Compatible-brightgreen)

> Zero-dependency engineering toolkit for multi-agent parallel coding & self-hosted Gitea/Forgejo delivery: PR merge train refinery, single-flight CI control-plane autopilot, Git worktree lease + AI context-budget governor, and stdio MCP server.

Zero third-party npm, pip, or PowerShell runtime dependencies. Extracted from real high-concurrency multi-AI-agent delivery workflows into **one self-contained Monorepo** with three composable sub-packages, a zero-dependency **Stdio MCP Server**, and ready-to-adapt **3-minute onboarding examples**.

零第三方运行时依赖的多 AI 并行研发与自托管 **Gitea / Forgejo** 交付自动化工具集（**单一 Monorepo 聚合仓**），包含三大独立子包、零依赖 **Stdio MCP Server** 以及拿来即用的 `examples/` 快速接入样板。

## Packages & MCP Server / 核心组件

| Component | Stack | Purpose |
| :--- | :--- | :--- |
| [`packages/gitea-refinery-kit`](packages/gitea-refinery-kit/README.md) | `node-python` | Zero-dependency Gitea / Forgejo PR merge queue, speculative batch merge train (via git merge-tree), migration/infra risk classifier, HMAC pre-ack gate, and ephemeral zombie runner GC. |
| [`packages/gitea-runner-autopilot`](packages/gitea-runner-autopilot/README.md) | `python-shell` | Zero-dependency self-hosted Gitea / Forgejo CI control-plane autopilot: single-flight concurrency broker daemon, post-merge master branch health guard, ephemeral runner loop, and lock-safe Docker/BuildKit disk GC. |
| [`packages/agent-worktree-governor`](packages/agent-worktree-governor/README.md) | `node-pwsh` | Zero-dependency Git worktree lease lifecycle governor, fail-closed pre-push admission hook, and AI coding agent context-budget & repo-hygiene ratchets for multi-session workflows (Claude Code, Codex, Cursor, Antigravity). |
| [`mcp/agent-delivery-mcp.mjs`](mcp/agent-delivery-mcp.mjs) | `node-mcp` | Zero-dependency Stdio MCP Server exposing `check_agent_context_budget`, `check_repo_hygiene`, `classify_ef_migrations`, `classify_infra_surface` |

## Architecture / 全链路协同闭环

```mermaid
flowchart LR
  Dev["Multi-Agent Coding (Claude Code / Codex / Cursor)"] --> MCP["mcp/agent-delivery-mcp.mjs"]
  Dev --> Gov["packages/agent-worktree-governor"]
  Gov --> |"Worktree Lease + Context Ratchet + Pre-Push Hook"| PR["Gitea / Forgejo PR"]
  PR --> Ref["packages/gitea-refinery-kit"]
  Ref --> |"git merge-tree Train + EF/Infra Guard + Runner GC"| CI["Self-Hosted CI Host"]
  CI --> Auto["packages/gitea-runner-autopilot"]
  Auto --> |"Broker Slots + Master Guard + Docker/BuildKit GC"| Main["Clean master Branch"]
```

## 3-Minute Onboarding Examples / 3 分钟接入样板

- [`examples/claude-code-mcp.json`](examples/claude-code-mcp.json): Drop-in MCP client config for Claude Code / Cursor / Codex.
- [`examples/gitea-refinery.yml`](examples/gitea-refinery.yml): Scheduled Gitea / Forgejo Actions workflow for automatic batch merge trains.
- [`examples/worktree-config.example.json`](examples/worktree-config.example.json): Workstation worktree lease governor configuration template.
- [`examples/runner-autopilot.env.example`](examples/runner-autopilot.env.example): Linux self-hosted CI broker, master guard & Docker GC environment template.

## Quick Start / 快速上手

```bash
# 0. MCP Server & Tools Verification
npm run test:mcp

# 1. Agent Worktree Governor (Git worktree leases + pre-push + AI context/hygiene ratchets)
npm run test:governor
npm run test:governor:worktree

# 2. Gitea Refinery Kit (merge train + migration/infra classifier + runner GC)
npm run test:refinery
npm run test:refinery:python

# 3. Gitea Runner Autopilot (broker daemon + master health guard + docker GC)
npm run test:autopilot
```

## Security & License

- See [`SECURITY.md`](SECURITY.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md).
- Licensed under the [Apache License 2.0](LICENSE).
