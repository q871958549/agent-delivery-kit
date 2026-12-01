# agent-delivery-kit

> Zero-dependency engineering toolkit for multi-agent parallel coding & self-hosted Gitea/Forgejo delivery: PR merge train refinery, single-flight CI control-plane autopilot, and Git worktree lease + AI context-budget governor.

Zero third-party npm, pip, or PowerShell runtime dependencies. Extracted from real high-concurrency multi-AI-agent delivery workflows into **one self-contained Monorepo** with three composable sub-packages covering local AI coding isolation, PR merge trains, and self-hosted runner control planes.

零第三方运行时依赖的多 AI 并行研发与自托管 **Gitea / Forgejo** 交付自动化工具集（**单一 Monorepo 聚合仓**），覆盖工作站多会话 Git Worktree 租约与 AI 上下文棘轮治理、Gitea 投机合并列车精炼厂，以及自托管 CI 宿主机单飞并发队列与磁盘 GC。

## Packages / 子包一览

| Package | Stack | Purpose |
| :--- | :--- | :--- |
| [`packages/gitea-refinery-kit`](packages/gitea-refinery-kit/README.md) | `node-python` | Zero-dependency Gitea / Forgejo PR merge queue, speculative batch merge train (via git merge-tree), migration/infra risk classifier, HMAC pre-ack gate, and ephemeral zombie runner GC. |
| [`packages/gitea-runner-autopilot`](packages/gitea-runner-autopilot/README.md) | `python-shell` | Zero-dependency self-hosted Gitea / Forgejo CI control-plane autopilot: single-flight concurrency broker daemon, post-merge master branch health guard, ephemeral runner loop, and lock-safe Docker/BuildKit disk GC. |
| [`packages/agent-worktree-governor`](packages/agent-worktree-governor/README.md) | `node-pwsh` | Zero-dependency Git worktree lease lifecycle governor, fail-closed pre-push admission hook, and AI coding agent context-budget & repo-hygiene ratchets for multi-session workflows (Claude Code, Codex, Cursor, Antigravity). |

## Architecture / 全链路协同闭环

```mermaid
flowchart LR
  Dev["Multi-Agent Coding (Claude Code / Codex / Cursor)"] --> Gov["packages/agent-worktree-governor"]
  Gov --> |"Worktree Lease + Context Ratchet + Pre-Push Hook"| PR["Gitea / Forgejo PR"]
  PR --> Ref["packages/gitea-refinery-kit"]
  Ref --> |"git merge-tree Train + EF/Infra Guard + Runner GC"| CI["Self-Hosted CI Host"]
  CI --> Auto["packages/gitea-runner-autopilot"]
  Auto --> |"Broker Slots + Master Guard + Docker/BuildKit GC"| Main["Clean master Branch"]
```

## Quick Start / 快速上手

```bash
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
