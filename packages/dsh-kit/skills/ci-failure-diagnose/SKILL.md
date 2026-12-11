---
name: ci-failure-diagnose
description: 对 blocked / CI 失败的 PR 并行只读诊断，判失败阶段与责任归属（PR 自身缺陷、master 被污染、基础设施抖动），给出最小修复步骤。用户说「CI 红了 / 查一下失败的 job / 为什么过不了门禁」时使用。
whenToUse: PR 的 Gitea CI 失败或被 Refinery 判 blocked、需要定位失败 stage/job 与是否 master 污染时。
---

# CI 失败并行诊断（ci-failure-diagnose · DSH 版）

对齐 Antigravity 的 `ci-failure-diagnose.py`：筛 blocked PR → 每 PR 一个只读诊断 → 责任归属与最小修复。**只读，只出方案不改文件。**

## 0. 入参
- `prs`（可选）：PR 号数组，空 = 全部 blocked。
- `worktree`（可选）：默认当前会话工作目录。

## 1. 筛目标（Tier 0）
- `{{GOVERNANCE_ROOT}}/refinery/status.json` 中 `Decision=="blocked"` 或 `Reason` 含 `gitea_status_failed` 的 PR；
- 已有失败修复 PR 的先去重，避免重复诊断。

## 2. 每 PR 一个只读诊断（并行 subagent，最多 3 路）
优先用 `cockpit_get_pr_diagnostics(pr=<n>, includeLogTail=true, maxLogLines=120)` 直接拿变更文件摘要与失败 job 日志尾巴；需要更细时再走 Gitea 只读 API。
五步：
1. 只读查 PR、`commits/<head_sha>/statuses`、`actions/runs?limit=20` 与失败 job 日志；
2. 定位失败 stage/job、失败 check 名、错误消息、文件名与行号；
3. **Master Poison 归因**：失败文件不在本 PR diff，或命中整仓 guard（`check-backend-i18n.mjs` / `check-doc-links.mjs` / `check-unused-ratchet.mjs`）→ 查 `origin/master` 历史定 `failure_scope=master_poisoned` 与 `master_culprit_sha`；若 master 已修复则建议 `POST /actions/runs/<id>/rerun`（列出命令给人执行，不自己打）；仍污染则查 open PR 查重 `existing_fix_pr`；
4. 给最小修复步骤，**不改文件**；
5. 返回结构化结果。

统一字段：`pr, branch, failing_stage, failing_checks, failure_scope(pr_defect|master_poisoned|transient_infra|unknown), master_culprit_sha, master_poison_probe, existing_fix_pr, root_cause, minimal_fix_steps, affected_files`。

## 3. 汇总
按 scope 分组：能自修的 `pr_defect` 排前面，`master_poisoned` 单独列并标注是否等待 master 修复，`transient_infra` 给重跑建议。

## 4. 输出
每 PR 一行中文：`PR# / Scope / Stage / Checks / Root cause`；再输出 JSON：
```json
{"diagnosed":[{"pr":0,"failure_scope":"","failing_stage":"","root_cause":"","minimal_fix_steps":[],"existing_fix_pr":0}],
 "enginesUsed":{}}
```
无目标输出 `{"blocked":0}`。

## 红线
- 只读：不改代码、不 push、不自动重跑 CI、不删日志。
- Gitea token 只在环境内使用，**禁止打印或写入报告**；`-SkipCertificateCheck` 仅对内网地址。
- 修复动作交 `worktree-pr-flow` 与三审流程执行，本技能只产方案。
