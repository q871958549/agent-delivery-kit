---
name: pr-conflict-triage
description: 从 Refinery 状态筛出冲突/阻塞 PR，逐个只读诊断冲突文件、CI、EF 迁移与架构棘轮风险，产出合入顺序、共享冲突热点与工作树计划。用户说「PR 冲突排一下 / 谁先合 / 合入顺序 / Refinery 堵了」时使用。
whenToUse: 多个 PR 互相冲突、Refinery 队列阻塞、需要决定合入顺序或判断某个 PR 是否已被 master 覆盖时。
---

# PR 冲突分诊与合入排序（pr-conflict-triage · DSH 版）

对齐 Antigravity 的 `pr-conflict-triage.py`：Refinery 快照 → 每 PR 一个只读诊断 → 合入拓扑与工作树计划。**只读，不 checkout、不 rebase、不改任何 git 状态。**

## 0. 入参
- `prs`（可选）：PR 号数组，空 = 全部冲突/阻塞 PR。
- `worktree`（可选）：默认取治理 `config.json` 的 `Repository`。
- `backend`（可选）：`auto|external|flash`，DSH 下默认走 `subagent` 或 `cockpit_dispatch_batch`。

## 1. 快照采集（Tier 0）
- `{{GOVERNANCE_ROOT}}/refinery/status.json`：`Results[]` 取 `Pr/Branch/HeadSha/Reason/Decision/CiFailure`，以及 `OpenPrCount`；
- 治理 `config.json` 的 `Repository`（缺省 `{{REPO_ROOT}}`）；
- `{{GOVERNANCE_ROOT}}/{{PLATFORM_NAME}}/leases/*.json`：`State=="active"` 的 `Branch` → `Path` 映射成工作树；
- git 只读三件套：`merge-base origin/master origin/<branch>`、`diff --name-only`、`log --no-merges -n 25`（算已被 master 覆盖比例，累计或单提交 ≥0.70 才判 superseded）。

## 2. 每 PR 一个只读诊断（并行派 subagent，最多 3 路并发）
诊断者必须完成七步、且只用只读命令：
1. `origin/master...origin/<branch>` diff；冲突时用 `git merge-tree --write-tree` 列冲突文件，不改索引；
2. CI 状态：`commits/<head_sha>/statuses`、`actions/runs?limit=20`、失败 job 日志；DSH 下可直接用 `cockpit_get_pr_diagnostics(pr, includeLogTail)` 更快；
3. 触及 `Migrations/**` 或 `ef-version-boundary.allow` 时跑 `node scripts/classify-ef-migrations.mjs --check-history` 定 `migration_risk_level`；
4. 核净增量，判是否 `superseded`（已被 master 覆盖）；
5. 架构棘轮：`HrQueryReferenceRatchetTests.cs` 的 `LegacyAllowedFiles` 禁扩；新 domain 必须在 `DomainClusterBoundaryTests.DomainClusters` 与 `scripts/dev-han.mjs` 的 `DOMAIN_CLUSTER_MAP` 双登记；
6. 识别高碰撞热点：`ModelSnapshot`、`openapi.generated.json`、`api-doc-data.generated.ts`、`messages/*.d/*.json`、`docs/planning-status.json`、`translation-state.json`；
7. 按 1-5 给 `priority_score`。

统一字段：`pr, branch, status_type, conflicting_files, root_cause, priority_score, recommended_action, superseded_candidate, superseded_by_commits, net_delta_summary, recommended_disposition(resolve|cherry_pick|close_superseded|escalate_manual), ci_status, failing_ci_checks, ci_failure_root_cause, migration_risk_level(L0|L1|L2|unknown), arch_ratchet_risks`。

## 3. 合入拓扑
- 按冲突文件重叠聚类出 `shared_hotspots`；
- 按 `priority_score` 降序、冲突少者先合并给出 `ordered_prs`；
- 给 `worktrees`：branch → 现有工作树路径，无租约的标 `needs_worktree`（只提示，不代建）。

## 4. 输出
先三段中文日志：共享冲突热点 / 推荐合入顺序 `P{n} | disposition | 文件数 | WT` / 每条下一步动作；再输出 JSON：
```json
{"ordered_prs":[{"pr":0,"branch":"","priority_score":0,"recommended_disposition":"resolve","conflicting_files":[]}],
 "shared_hotspots":[{"file":"","prs":[]}],
 "worktrees":[{"branch":"","path":"","state":"active|missing"}],
 "enginesUsed":{}}
```
无目标时输出 `{"targets":0}`。

## 红线
- 只读：不 checkout、不 rebase、不 push、不删分支。
- Gitea token 只从 `{{GITEA_TOKEN_FILE}}` 读，**禁止打印**；自签证书跳过仅限内网地址。
- EF 迁移同一时刻只允许一人改，分诊只标注风险，不代改。
