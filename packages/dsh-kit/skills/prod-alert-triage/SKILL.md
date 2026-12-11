---
name: prod-alert-triage
description: 生产告警/异常只读分诊：把近期合入、Refinery 与巡检证据、代码失效模式放在一起，产出按可能性排序的根因假设与安全只读核查清单。用户说「线上报错 / 生产告警 / Seq 飙红 / 这个异常什么原因」时使用。
whenToUse: 出现生产告警、异常堆栈、Seq 日志突增，或需要在不写生产库的前提下定位根因时。
---

# 生产告警只读分诊（prod-alert-triage · DSH 版）

对齐 Antigravity 的 `prod-alert-triage.py`：2 路只读并行（发布关联 / 代码根因）→ 合成排序假设 + 只读核查清单。**严禁写生产库、严禁改生产配置、严禁碰 OA `ecology` 库。**

## 0. 入参
- `alert`（必填）：告警摘要或异常堆栈；缺失先问用户，并附上最近一次派发的 master SHA。
- `service`（可选）：服务或业务域提示。
- `worktree`（可选）：默认当前会话工作目录。

## 1. 证据预取（Tier 0，先跑确定性命令）
- `{{GOVERNANCE_ROOT}}/refinery/deploy-dispatch-state.json` → `LastDispatchedMasterSha`；
- `.../refinery/status.json` → `CheckedAtUtc` / `OpenPrCount` / `AttentionCount`，以及 `Decision` ∈ `blocked|pr_error|merge_error` 的前 5 条；
- `.../refinery/latest-notifications.md` 前 1500 字；
- `~/.dsh/logs/ops-patrol/latest-receipt.json` → `checkedAtUtc` / `status` / `anomalyCount` / `anomalies[:5]`；
- 仓库 `docs/metrics/*.csv` 末行（截 160 字）；
- `git -C <repo> log -n 15 --oneline origin/master`。
证据 JSON 压到 2800 字内再注入，不要贴原始大段。
也可直接调 `cockpit_get_ops_evidence` / `cockpit_get_pr_diagnostics` 作为更快只读源。

## 2. 两路并行分诊（subagent 只读，或 cockpit_dispatch_batch 卸载）
| 轴 | 要它看什么 | 产出字段 |
|---|---|---|
| recent-release-correlator | 近期提交、`docs/deploy-and-ops/`、`docs/monitoring/`、`docker/`，把提交与发版 SHA 关联 | `hypotheses`、`related_commits_or_files` |
| code-root-cause-scout | error code / handler / AppService / Outbox / 前端代理，列 timeout、并发、空守卫、连接池、外部服务失效模式 | `hypotheses`、`file:line`、`readonly_verification_steps` |

统一字段：`axis` / `hypotheses` / `related_commits_or_files` / `readonly_verification_steps`。
提示词里必须写明：严格只读、禁止写生产 DB 与 OA、禁止重启服务、验证命令默认只读（查询类 SQL 也只读副本/只读账号）。

## 3. 合成
- 按可能性排序 `top_hypotheses`（每条带证据与 `file:line`）；
- 给 `safe_readonly_checks`：可直接执行的只读命令/查询清单；
- 明确写出 `zero_prod_write_reminder`。

## 4. 输出
```json
{"alert":"","service":"","last_dispatched_master_sha":"","backend":"dsh","enginesUsed":{},
 "ops_evidence_summary":{"opsPatrol":{},"refinery":{},"metricsCsvCount":0},
 "axes":[], "top_hypotheses":[], "safe_readonly_checks":[], "zero_prod_write_reminder":"..."}
```
后附 ≤6 行中文：最可能根因、证据强度、建议的下一步只读核查、是否需要升级为紧急修复。

## 红线
- 只读：不改代码、不写生产库、不改配置、不重启服务。
- 不把真实生产凭据/连接串写进报告或对话。
- 需要写库的修复动作一律出方案交人工/发布会话执行。
