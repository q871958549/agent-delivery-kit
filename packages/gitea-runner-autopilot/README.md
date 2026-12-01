# gitea-runner-autopilot

> Zero-dependency self-hosted Gitea / Forgejo CI control-plane autopilot: single-flight concurrency broker daemon, post-merge master branch health guard, ephemeral runner loop, and lock-safe Docker/BuildKit disk GC.

Zero third-party Python or shell runtime dependencies. Extracted for self-hosted **Gitea / Forgejo** CI control planes that need deterministic single-flight concurrency queueing, post-merge `master` health monitoring, isolated ephemeral runner loops, and container/BuildKit disk GC.

零第三方运行时依赖的 **Gitea / Forgejo** 自托管 CI 控制面自动化套件：涵盖单飞并发队列守护进程（`han-p0-brokerd.py`）、合入后主干健康守卫与异常熔断（`han-gitea-master-guard.py`）、Ephemeral 无状态 Runner 回收循环及加锁安全 Docker/BuildKit 磁盘清理。

## Modules / 核心模块

| Module | Purpose | Entrypoint |
| :--- | :--- | :--- |
| P0 Concurrency Broker | Unix-socket single-flight CI slot queue with PR priority & preemption | `src/han-p0-brokerd.py` |
| Master Health Guard | Post-merge master CI failure detector with webhook alerts & cooldown | `src/han-gitea-master-guard.py` |
| Ephemeral Runner Loop | Single-shot ephemeral runner supervisor loop with clean workspace reset | `src/run-ephemeral-loop.sh` |
| Docker & BuildKit GC | `flock`-locked image tag retention & anonymous volume/BuildKit reaper | `src/han-ci15-docker-gc.sh` |
| Systemd Timers | Ready-to-adapt daily low-peak Docker GC service & timer templates | `src/systemd/` |

## Architecture / 控制流

```mermaid
flowchart LR
  Hook["Gitea Runner Hook"] --> Broker["han-p0-brokerd.py (Priority Slots)"]
  Broker --> Loop["run-ephemeral-loop.sh"]
  Master["master Branch Push"] --> Guard["han-gitea-master-guard.py"]
  Guard --> Prom["Prometheus textfile / Webhook"]
  Timer["systemd Timer"] --> DockerGC["han-ci15-docker-gc.sh (flock)"]
```

## Quick Start / 快速上手

```bash
# Run full unit test suite with zero bytecode artifacts
python3 -B -m unittest discover -s src -p "test_*.py" -v

# Syntax-check shell scripts
bash -n src/han-ci15-docker-gc.sh src/run-ephemeral-loop.sh
```

## Key Environment Variables / 关键环境变量

| Variable | Description |
| :--- | :--- |
| `GITEA_BASE_URL` / `GITEA_REPO` | Trusted HTTPS Gitea instance URL & `owner/repo` slug |
| `HAN_BROKER_ALLOWED_REPOS` | Comma-separated `owner/repo` allowlist accepted by broker daemon |
| `HAN_DOCKER_GC_REPOS` | Comma-separated Docker image repositories managed by `han-ci15-docker-gc.sh` |
| `HAN_DOCKER_GC_KEEP_PER_REPO` | Recent non-`<none>` tags retained per repository (default `5`) |
| `ALERT_WEBHOOK_FILE` | Path to alert webhook URL file read by `han-gitea-master-guard.py` |

## License

Licensed under the [Apache License 2.0](LICENSE).
