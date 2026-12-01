# agent-worktree-governor

> Zero-dependency Git worktree lease lifecycle governor, fail-closed pre-push admission hook, and AI coding agent context-budget & repo-hygiene ratchets for multi-session workflows (Claude Code, Codex, Cursor, Antigravity).

Zero third-party npm or PowerShell runtime dependencies. Designed for multi-session AI coding teams (**Claude Code / Codex / Cursor / Antigravity**) to govern parallel `git worktree` leases, guarantee crash-safe recovery bundle preservation before cleanup, fail-closed `pre-push` admission checks, and enforce monotonic byte ratchets on `AGENTS.md` / `CLAUDE.md` / rule pools and repository hygiene.

零第三方运行时依赖的多 AI 会话协同治理套件：提供受管 Git Worktree 租约自动代谢、回收前增量 Recovery Bundle 强保全、Fail-Closed `pre-push` 远端准入钩子，以及 `AGENTS.md` / `CLAUDE.md` / Rules 上下文体积棘轮与仓库卫生守卫。

## Modules / 核心模块

| Module | Purpose | Entrypoint |
| :--- | :--- | :--- |
| Worktree Lifecycle Governor | Lease registry, recovery bundle preservation & fail-closed reclamation | `scripts/worktree.ps1` |
| Worktree Governance Core Engine | Stateful worktree lease scanner, orphan detector & Gitea PR auto-reconciler | `scripts/worktree-governance/WorktreeGovernance.psm1` |
| Fail-Closed Pre-Push Hook | Enforces trusted HTTPS remote identity & blocks history rewrites/force pushes | `scripts/worktree-governance/pre-push.cjs` |
| AI Context Budget Ratchet | Byte budget & 24-file/96KiB rule pool ratchet for auto-loaded AI instructions | `scripts/check-agent-context-budget.mjs` |
| Repo Hygiene Ratchet | Prevents root ad-hoc reports, oversized screenshots & unprefixed scratch scripts | `scripts/check-repo-hygiene-ratchet.mjs` |

## Workflow / 治理闭环

```mermaid
flowchart LR
  Session["AI Coding Session"] --> Create["worktree.ps1 -Action Create"]
  Create --> Dev["Isolated NVMe Worktree"]
  Dev --> Ratchet["Context Budget + Hygiene Ratchet"]
  Dev --> PrePush["pre-push.cjs Admission Gate"]
  PrePush --> Reclaim["WorktreeGovernance.psm1 (Bundle -> Clean -> Remove)"]
```

## Quick Start / 快速上手

```bash
# Run Node.js ratchet and pre-push admission tests
npm test

# Run PowerShell worktree lifecycle contract suite (120+ checks)
npm run test:worktree
```

## Key Environment Variables / 关键环境变量

| Variable | Description |
| :--- | :--- |
| `WORKTREE_GOVERNANCE_CONFIG` | Path to local worktree governance `config.json` |
| `WORKTREE_FAIR_ADMISSION_MODULE` | Optional path to disk IO fair-admission scheduler module |
| `WORKTREE_GOVERNANCE_TASK_NAME` | Windows scheduled task name woken after `Finish` lease release |

## License

Licensed under the [Apache License 2.0](LICENSE).
