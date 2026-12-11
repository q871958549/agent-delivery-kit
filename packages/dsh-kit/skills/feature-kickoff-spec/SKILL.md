---
name: feature-kickoff-spec
description: 新功能/新域开工前的只读并行侦察与规格综合：同时摸清域蓝图、后端契约与前端路由，产出可复用资产、硬红线、待确认问题清单和 swagger 分工建议，直接喂给 grill-with-docs。用户说「开局侦察 / 摸一下这个功能 / 动手前先盘一遍」时使用。
whenToUse: 接手一个陌生业务域、要做跨层新功能、或实施前需要先出影响面与待确认问题时（建议紧随 grill-with-docs）。
---

# 功能开局侦察与规格合成（feature-kickoff-spec · DSH 版）

对齐 Antigravity 的 `feature-kickoff-spec.py`：3 路只读并行侦察 → 合成一份可讨论的开局基线。**只读，不改代码，不建树。**

## 0. 入参
- `feature`（必填）：功能名或一句话需求；缺失先 `ask_user_question` 问清楚。
- `domain`（可选）：业务域目录名，如 `SalesManagement`；未给就从模块地图推断再确认。
- `worktree`（可选）：默认当前会话工作目录。

## 1. 本地 Tier 0 预取（便宜且确定）
- `docs/module-map.md` 找域职责与前后端路径；
- 域内 `CLAUDE.md`、`docs/data-scale-lessons.md`、`docs/adr/` 近邻决策；
- `node scripts/query-openapi.mjs --path <关键词>` 查契约（**禁止整读 11MB OpenAPI**）；
- `node scripts/query-i18n.mjs --search <关键词>` 查三语词典；
- `web-react/src/app/(dashboard)/<域>/**` 路由与 `nav-config.tsx`；
- `docs/ui-design-principles.md` 的前端硬约束。

## 2. 三路并行侦察（推荐一次消息内并发派 3 个 subagent，只读）
| 轴 | 让子代理看什么 | 产出字段 |
|---|---|---|
| domain-blueprint | module-map、域 CLAUDE.md、ADR、data-scale-lessons | 既有蓝图、硬红线（Outbox/AsNoTracking/权限命名/数据规模）、业务边界疑问 |
| backend-contract | Application/Domain 复用点、EF 迁移与契约缺口、query-openapi 结果 | 可复用服务/实体、迁移与契约风险、API 权限疑问 |
| frontend-ui | 路由、共享组件、布局与交互约束、i18n 词条 | 可复用组件、布局约束、UX 交互疑问 |

派发要求：每个子代理只读、限时、返回结构化短句；**并行而非串行**。上下文吃紧时改用 `cockpit_dispatch_batch` 卸载 2-3 路只读调研（`fast: true`）。
汇总时为每轴统一字段：`axis` / `existing_assets` / `constraints_and_redlines` / `ambiguous_questions` / `recommended_touchpoints`。

## 3. 综合与交接
- 去重合并 `open_questions_for_grill_me`（最多 8 条，按阻塞程度排序）；
- 给 swagger 分工建议：`backend` / `frontend` / `verifier` 三角色，各写 `owns`（目录/文件范围）与建议 `workspace`；
- 把待确认问题直接喂给 `grill-with-docs`，不要自问自答。

## 4. 输出
```json
{"feature":"","domain":"","repo_root":"","backend":"dsh","enginesUsed":{},
 "scouts":[{"axis":"","existing_assets":[],"constraints_and_redlines":[],"ambiguous_questions":[],"recommended_touchpoints":[]}],
 "open_questions_for_grill_me":[], "suggested_swarm_roles":[{"role":"backend","workspace":"","owns":[]}]}
```
后附 ≤5 行中文简报：可复用资产、最硬的 1-2 条红线、必须先拍板的 1-2 个问题。

## 红线
- 只读侦察，不写业务代码、不建 worktree。
- 不整读 OpenAPI / i18n / 大文件，走 `query-openapi.mjs` / `query-i18n.mjs`。
- 子代理默认走最便宜可用档；MCP 失效立即切内置 subagent，不反复重试。
