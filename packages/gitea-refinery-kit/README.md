# gitea-refinery-kit

> Zero-dependency Gitea / Forgejo / GitHub multi-forge adapter, PR merge queue, speculative batch merge train (via git merge-tree), migration/infra risk classifier, HMAC pre-ack gate, and ephemeral zombie runner GC.

Zero third-party npm or pip dependencies. Designed for self-hosted **Gitea / Forgejo** teams that want deterministic merge queues, speculative batch trains, static migration/Dockerfile risk gates, signed pre-ack tickets, and zombie ephemeral runner GC without heavy external services.

零第三方 npm/pip 依赖、面向自托管 **Gitea / Forgejo** 团队的可组合工程套件：覆盖原子化 PR CLI、无状态工作区投机合并列车（`git merge-tree`）、自动合入精炼厂、迁移与构建面风险分级、HMAC 事前审批票据与 Ephemeral 僵尸 Runner 垃圾回收。

## Modules / 核心模块

| Module | Purpose | Entrypoint |
| :--- | :--- | :--- |
| Multi-Forge Adapter | Unified Gitea / Forgejo / GitHub client, normalized Check Runs & status CLI | `src/ci/forge-adapter.mjs` |
| Gitea PR CLI | Dependency-free Gitea PR CRUD, status polling, overlap guard & queue CLI | `src/gitea-pr.mjs` |
| PR CI Status | Deterministic Gitea / GitHub commit status collector & gate evaluator | `src/ci/pr-ci-status.mjs` |
| Batch Merge Train | In-memory `git merge-tree` conflict planner & L0 speculative batch executor | `src/ci/batch-merge-train.mjs` |
| Linux Refinery | Stateless cron/systemd auto-merge controller with L2 migration freeze gate | `src/ci/han-linux-refinery.mjs` |
| EF Migration Guard | Lexical EF Core C# migration risk classifier (`L0`/`L1`/`L2`, monotonic timestamp check) | `src/ci/classify-ef-migrations.mjs` |
| Infra Surface Classifier | Fail-closed Dockerfile & deploy surface classifier (`I0`/`I1`/`I2`) | `src/ci/classify-infra-surface.mjs` |
| Pre-Ack Ticket | `HMAC-SHA256` constant-time pre-acknowledgement signer & verifier | `src/ci/pre-ack-ticket.mjs` |
| Runner GC | 4-guard fail-closed offline ephemeral Gitea runner reaper & Prometheus textfile exporter | `python/gitea_runner_gc.py` |

## Workflow / 合入控制流

```mermaid
flowchart LR
  PR["Open PR"] --> Status["pr-ci-status"]
  Status --> Risk["classify-ef-migrations + classify-infra-surface"]
  Risk --> PreAck["pre-ack-ticket (HMAC-SHA256)"]
  Risk --> Refinery["han-linux-refinery"]
  Refinery --> Train["batch-merge-train (git merge-tree)"]
  Train --> Merge["Idempotent Squash Merge"]
  RunnerGC["gitea_runner_gc.py"] --> Prom["Prometheus textfile"]
```

## Quick Start / 快速上手

```bash
# Run full Node.js unit suite (zero npm install needed)
node --test src/*.test.mjs src/ci/*.test.mjs

# Run Python Runner GC unit suite
python -m unittest discover -s python -p "test_*.py" -v

# Check PR commit statuses & Check Runs across Gitea / Forgejo / GitHub
node src/ci/forge-adapter.mjs check-pr --forge github --repo acme/demo-platform --pr 12 --json

# Plan a speculative merge train for open Gitea PRs
export GITEA_URL="https://git.example.com"
export GITEA_REPO="acme/demo-platform"
export GITEA_TOKEN_FILE="$HOME/.config/gitea/token"
node src/ci/batch-merge-train.mjs plan --base main --format markdown
```

## Key Environment Variables / 关键环境变量

| Variable | Description |
| :--- | :--- |
| `GITEA_URL` / `GITEA_REPO` | Trusted HTTPS Gitea instance URL & `owner/repo` slug |
| `GITEA_TOKEN_FILE` | Path to least-privilege API token file (preferred over CLI args) |
| `GITEA_REQUIRED_CONTEXT` | Required CI check context enforced before auto-merge |
| `EF_MIGRATION_ROOT` | Custom EF Core migrations path prefix (default parameterized) |
| `MERGE_TRAIN_GIT_NAME` / `_EMAIL` | Synthetic commit author identity used by `git merge-tree` |

## License

Licensed under the [Apache License 2.0](LICENSE).
