---
name: targeted-e2e-verify
description: 按变更精准挑选 Playwright 用例并跑定向 E2E，再用内置 browser 校验 1366x768 / 1920x1080 首屏渲染与 console/network 零报错。在改完 web-react 页面、准备提交前端 PR，或用户说「跑一下定向 E2E / 验一下首屏 / 验屏」时使用。
whenToUse: 修改了 web-react/src/app/(dashboard)/** 页面或 components/** 共享件、准备提交前端 PR，或需要首屏目视验收时（配合 playwright MCP）。
---

# 定向 E2E 与首屏验屏（targeted-e2e-verify · DSH 版）

对齐 Antigravity 的 `targeted-e2e-verify.py`：先按 diff 精准挑选 spec，再用受管 runner 执行，最后用 playwright MCP 目视首屏。**全程只读**，不改业务代码、不裸跑 `pnpm build`。

## 0. 入参（先解析，缺必填先问用户）
- `worktree`（必填）：worktree 绝对路径，且必须含 `web-react` 目录；缺失直接报错，不要猜。
- `specs`（可选）：显式 spec 列表，给了就跳过选型（`spec_selector_engine=explicit`）。
- `routes`（可选）：逗号串或列表，最多 3 条。
- `base_url`（可选）：已有 DevServer 地址；未给时自动探活。
- `visual_check`（可选）：默认 `touched_routes>0` 才做视觉校验。

## 1. 阶段一：路由与用例发现
```bash
git -C <worktree> diff --name-only origin/master...HEAD
git -C <worktree> status --porcelain
```
合并去重，处理重命名 `a -> b` 取新名；正则 `^web-react/src/app/\(dashboard\)/(.+)$` 推路由：剥 `(group)`、`[param]`、文件名，最多 3 条。
候选 spec 扫 `web-react/e2e/**/*.spec.ts` 与 `web-react/tests/**/*.spec.ts`；用 `read` 看候选 spec 头部（不要整读大文件），只挑与变更路由/组件相关的。
**没有任何候选 spec 时输出 `{"skipped": true, "rationale": "..."}` 并结束**，禁止硬跑全量 E2E。

## 2. 阶段二：受管执行
```powershell
pwsh -NoProfile -NonInteractive -File {{TOOLS_ROOT}}/ResourceGovernance/Invoke-TargetedE2E.ps1 `
  -WebRoot <worktree>/web-react -Specs a.spec.ts,b.spec.ts -Owner <会话ID>
```
从输出解析 `passed/failed` 与失败 spec 摘要。退出码非 0 记录 `failure_summary`，不要重跑第二遍。

## 3. 阶段三：首屏视觉验收（touchedRoutes>0 且 DevServer 可达时）
DevServer 端口从 `{{RESOURCE_STATE_ROOT}}/dev-servers/*.json` 取（含 web/next 的服务），探活失败则回落 `http://localhost:3000`；仍不可达就标 `skipped_no_live_devserver`。
用 playwright MCP 工具逐路由执行：
1. `browser_resize` 1366x768 → `browser_navigate` → `browser_snapshot`（判首屏空白/横向溢出）→ `browser_take_screenshot`；
2. 切 1920x1080 重复一次；
3. `browser_console_messages` 与 `browser_network_requests`，过滤 `>=400` 的请求。
判定：无首屏空白、无横向溢出、console error 为 0、无 ≥400 请求 → `passed`。截图落 `.playwright-mcp/`，在报告里给路径。

## 4. 阶段四：输出（先 JSON，后 3 行中文摘要）
```json
{
  "worktree": "...", "backend": "dsh", "enginesUsed": {"specSelector": "dsh_subagent", "e2eRunner": "tier0_deterministic"},
  "skipped": false, "rationale": "...", "specs": [], "touchedRoutes": [],
  "result": {"passed": 0, "total": 0, "failed": 0, "failed_specs": [], "failure_summary": ""},
  "visualCheck": {"status": "passed|skipped_not_requested|skipped_no_live_devserver", "base_url": "", "verified_routes": [], "console_errors": 0, "network_errors": 0, "screenshots": [], "notes": ""}
}
```
摘要只讲：挑了几条 spec、过了几条、首屏是否干净、下一步。

## 红线
- 只读：不改页面、不改 spec、不提交、不推 PR。
- 长驻服务必须走 `Start-DevServer.ps1 -Action Start/Stop` 受管启停，不留孤儿进程。
- 全套重命令走 `Invoke-DevTask.ps1` / `Invoke-TargetedE2E.ps1`，不裸跑 `pnpm build/test`。
- playwright 不可用（MCP 未启用）时降级为只跑 E2E 并明确标注「视觉校验未执行」。
