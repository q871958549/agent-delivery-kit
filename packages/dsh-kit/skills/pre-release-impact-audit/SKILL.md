---
name: pre-release-impact-audit
description: 对指定 commit 区间做发版前三维并行只读审计（EF 迁移风险 / API 契约破坏 / 部署配置与环境风险），汇总总体风险与回滚清单。用户说「发版前审一遍 / 这批改动风险多大 / 出个回滚清单」时使用。
whenToUse: 发布前评估某批 master 提交的影响面、需要回滚清单或预部署动作清单时（只读，不执行发布）。
---

# 发版前影响与回滚审计（pre-release-impact-audit · DSH 版）

对齐 Antigravity 的 `pre-release-impact-audit.py`：固定 3 轴并行只读审计 → 风险矩阵与回滚清单。**只读，不发布、不改配置。**

## 0. 入参
- `worktree`（可选）：默认当前会话工作目录。
- `base_ref`（可选）：默认取 `.../refinery/deploy-dispatch-state.json` 的 `LastDispatchedMasterSha`（须 40 位 hex 且 ≠ head），否则 `HEAD~20`。
- `head_ref`（可选）：默认 `origin/master`。

## 1. Diff 范围
```bash
git -C <worktree> fetch origin master
git -C <worktree> diff --name-only <base>..<head>
git -C <worktree> log --oneline -n 40 <base>..<head>
```
变更文件超过 200 个时只取样本 + 按目录聚合，不整读 diff。

## 2. 三轴并行（一次消息内并发派 3 个只读 subagent）
| axis | 审什么 | 重点证据 |
|---|---|---|
| ef-migration-risk | Migrations、DbContext、ModelSnapshot、DbMigrator 种子、破坏性 SQL 与 PG 锁风险 | `git diff <base>..<head> -- src/**/Migrations` |
| api-contract-breaking-risk | Application.Contracts、Controller、OpenAPI 快照、i18n key、web-react 与 HttpApi.Host 会话/鉴权兼容 | `node scripts/query-openapi.mjs`、生成物 diff |
| deploy-config-env-risk | `docker/`、`Caddyfile`、appsettings 骨架、`scripts/deploy`、healthcheck、运行时 env/密钥轮换 | 配置 diff、镜像 tag/digest |

统一字段：`axis, risk_level(low|medium|high), findings[], rollback_checks[], pre_deploy_actions[]`。

## 3. 风险矩阵
`overallRisk = max(risk_level)`；high 项逐条给「触发条件 → 影响 → 回滚动作 → 验证方式」。回滚清单要能直接照着做，不写空话。

## 4. 输出
先一段 3 行中文结论（总体风险 + 最危险的一轴 + 是否有 blocking 项），再输出 JSON：
```json
{"range":"<base>..<head>","changedFileCount":0,"overallRisk":"low|medium|high","backend":"dsh","enginesUsed":{},
 "axes":[{"axis":"","risk_level":"","findings":[],"rollback_checks":[],"pre_deploy_actions":[]}]}
```

## 红线
- 只读：不发布、不部署、不改 appsettings/Caddyfile/docker。
- 生产真值只留 gitignore 的 `appsettings.Development.json`，审计报告里不得出现真实密钥/连接串。
- 发布动作交专职发布会话（`deploy-release` 仅供部署会话），本技能止步于审计结论。
