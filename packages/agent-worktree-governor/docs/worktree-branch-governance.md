# 工作树与分支生命周期（唯一仓库事实源）

工作区规范只规定目录位置；任务归属、回收判据、各助手入口统一引用本文。
本机入口：`C:/AcmeDev/_tools/WorktreeGovernance/worktree.ps1`。
源码：`scripts/worktree.ps1`、`scripts/worktree-governance/WorktreeGovernance.psm1`。

## 任务开始、续接与结束

- 只读调查默认不建工作树、不安装依赖。已有同一任务的树就续用；真正并行写入各用独立树。
- 创建使用 `-Action Create -Owner <真实会话标识> -TaskId <小写任务名>`，从实查远端默认分支创建并登记；同一 owner/task 重试复用原树。
- Create 分两步：治理锁内只登记不落文件，随后在锁外检出（上限默认 900 秒，配置项 `CheckoutTimeoutSeconds` 可调，其余 Git 调用时限不变）。检出被终止时树已登记且不带 Git 保护锁，按失败回执在该目录 `git reset --hard` 补全即可。
- 已有功能树开工先 `-Action Start -Path <绝对路径> -Owner <会话标识> -TaskId <任务名>`。另一任务持有时禁止接管。主检出和默认分支不能登记开发任务。
- 同任务后续变更继续原分支；PR 合并后需要新任务时先 Finish，原树交统一回收，再 Create 新任务。禁止长期以历史聊天为单位保留工作树。
- 完成后先推送/合并或保全工作，停本任务的开发进程，再运行相同 owner/task 的 `-Action Finish -Path <绝对路径>`。有 tracked/untracked 改动或非缓存 ignored 文件会拒绝释放。
- Stop/一轮聊天结束不等于任务完成，禁止 Stop hook 自动 Finish。暂停/过期只提醒复核，不授权删除。
- Codex 应用管理的检出沿用应用创建/归档生命周期；回收器不直接删除该目录。既有应用树可登记归属，按应用归档后记录处理结果。

普通新树固定放 `C:\AcmeDev\.worktrees\<任务名>\`（受管 NVMe 热区；历史旧 E 盘主仓 `C:/AcmeDev/AcmePlatform` 逐步退役收口）。
严禁在 `.gemini/antigravity/worktrees`、`.codex/worktrees`、`.claude/worktrees` 等工具盲区或项目同级再建 `AcmePlatform-*`。
现有主仓可能 detached，master 由发布树持有；这是 Git 布局，不据此迁移、切换或删除任何已有树。

## 回收的充分条件

必须同时满足：路径属于允许目录且不经过 junction/symlink；非主仓/默认分支；任务由持有者显式 released；释放时与现在的分支和 HEAD 相同；tracked/untracked 为空；只有具名构建缓存可忽略；无 Git 保护锁、无异常登记、无已识别开发进程；当前 SHA 已进入目标基线。

合入证据只接受：当前 SHA 是基线祖先；或主仓 PR 平台（已配置受信 HTTPS Gitea 时直连内网 Gitea API，未配置 Gitea 时兼容 GitHub `gh`）已合并 PR（`merged=true` 且目标分支为基线）的 head SHA 精确相同且其 merge commit 已在基线内。`CLOSED`（未合并）、历史同名分支、`git cherry`、时间长短、远程同名分支不存在均不足以授权删除。已合并 PR 先取最近 300 条快照，未命中且快照未见底时按分支名定向补查并套用同一判据；分支名只缩小查询范围，不构成授权。

## 已合入 PR 的自动释租与周期回收

- 当本机配置了受信 HTTPS Gitea（或 GitHub）主仓 PR 源且 `AutoReleaseMergedPr=true`（默认开启）时，周期执行的 `worktree.ps1 -Action Run` 会自动对受管目录内处于 `active` 状态的工作树执行 **8 重 fail-closed 校验**，全部满足即**自动将租约转为 `released`（记录 `AutoReleasedBy="merged-pr"` 与 `AutoReleaseEvidence="pr#<编号>:<SHA>"`）并在同轮直接完成增量恢复包保全与普通 Git 回收，无需人工执行 `Finish`**：
  1. 位于受管目录 `WorktreeHome` 内、非主仓、非默认分支、无 `git worktree lock`、无异常登记、无符号链接/junction；
  2. 租约 `State=active`、分支名与当前检出一致、具备真实 `Owner/TaskId`；
  3. 该分支当前无开放 PR（Gitea API 禁止 HTTP 重定向、严格校验 JSON 数组与 `X-Total-Count` 分页完整度，防假阴性）；
  4. **精确 PR 合入证据**：存在 `merged=true`、目标为基线、源分支名与当前分支精确一致、源 `head SHA` 与当前 `HEAD` 精确一致、具备有效 `mergedAt` 且 `merge commit` 已在最新远端基线内的 PR（**严禁仅凭裸 `ancestor` 自动释租，确保刚 `Create` 的零提交活跃新树绝不被误删**）；
  5. **防复建/重激活时间序护栏**：`lease.UpdatedAt <= pr.mergedAt`，防止 Fast-Forward 合入后立即复用同 `TaskId` 建树或合入后显式 `-Action Start` 重激活的工作树被误释租；
  6. 工作区 100% 干净（tracked/untracked 为空）且无非缓存未知 ignored 文件（仅白名单构建缓存与未修改的预热配置副本放行）；
  7. 无已识别开发进程占用该目录；
  8. 全仓无 `InvalidWorktreeRegistrations`，观察期已结束，且写入租约时向 `Set-WgLease` 传入预期 `ExpectedBranch/ExpectedHead` 消除 TOCTOU 竞态；单棵树自动释租异常会如实记入 `health.json` 失败状态与非零退出码，绝不假绿。
- 只读 `Plan` 与纯执行 `Execute` 保持严格无副作用，绝不改写租约；手动 `Finish` 仍保留用于任务主动放弃或立即唤醒回收的场景。

所有操作共用文件锁；执行使用 15 分钟内计划，基线变化则重扫；执行前再校验 HEAD/归属/状态。使用普通 `git worktree remove`（上限默认 600 秒，配置项 `RemoveTimeoutSeconds` 可调，其余 Git 调用保持 90 秒默认时限），不自动 unlock、不 --force、不递归强删、不杀用户进程；若某项中断移除未自动修复并残留异常登记，同批立即停止后续工作树移除以免扩大异常面。删除分支先核验 expected SHA，再使用 Git 自带的 checked-out 保护；回执若显示并发推进，保全实际 tip 并告警。所有写入会话必须先 Start，禁止绕过已释放任务的登记继续写。

tracked 生成物、`.agents`/`.codex` 自定义资产同样是工作，不能按“噪声”跳过。
ignored 配置（如 `.env.local`、`appsettings.Development.json`、`weapp-taro/project.private.config.json`）如有任何自定义修改或主仓无对应副本，均阻止释放并需先迁至安全位置，禁止复制到日志或恢复包；仅与主仓同路径 SHA-256 精确一致的未修改预热副本允许放行（回收时随具名构建缓存同卷原子隔离至 `StateRoot/cache-quarantine/`，定期可统一清理隔离区）。默认白名单放行 `node_modules`、`.next`、`bin/obj`、`src/*/Logs`、`src/*/wwwroot/libs`、`weapp-taro/.swc|.temp|.rn_temp` 以及 `**/__pycache__`、`.pytest_cache` 等 Python 可再生测试/字节码缓存等具名可再生构建/运行产物。

已合并远程分支被 GitHub 自动删除是正常结果，禁止为了通过回收校验重新推送全部旧分支。
未合并工作的远端保全须核验 SHA，而非只看 upstream 配置；无明确合入证据时保留并单独考古。

## 安装、运行与观察期

```powershell
pwsh scripts/install-worktree-governance.ps1 -RegisterTask
pwsh C:/AcmeDev/_tools/WorktreeGovernance/worktree.ps1 -Action Plan -Refresh
```

安装到工作区 `_tools`，不依赖临时开发树存在。配置、任务登记、健康状态和增量恢复包位于 `.local/worktree-governance/AcmePlatform/`；报告位于 `_logs/worktree-governance/`。任何真实密钥不得写入登记或报告。

Windows 本机调度采用无截止期限的无限周期重复触发（安装后立即生效，默认每 15 分钟巡检一次，并显式关闭 `StopAtDurationEnd` 防止跨点强杀运行中的回收进程），同时保留用户登录时触发。错过后补跑，同一任务不重入。任务使用当前用户交互身份，登录后补跑，执行窗口隐藏。满足自动释租和回收条件的工作树由周期任务处理。验收以同一工作树的自动释租证据、恢复凭据和实际移除回执为准。

首次安装观察 7 天；升级不重置观察期。观察期后也只回收符合充分条件的 released 条目。历史树默认 unclaimed，绝不能由扫描器自动认领/释放。

### 独立历史处置授权

已获用户明确批准的旧树可使用独立授权，不写入或伪造 owner 的 released 登记。管理员安装时显式传入 `-LegacyAuthorizationPath <绝对路径> -LegacyAuthorizationSha256 <文件SHA256>`，将具体清单固定到配置；后续升级保留固定值。损坏、hash 变化、重复路径/分支、默认分支及范围外路径均拒绝。配置与授权是本机信任边界，不宣称抵御有权修改本机配置的操作者。

授权格式版本 1：`SchemaVersion=1`、布尔 `Approved=true`、布尔 `DeletionPerformed=false`、`ObserveUntil`，以及 `LegacyMergedWorktrees.Scope` 数组。每项必须含绝对 `Path`、`Branch`、40 位 `ExpectedHead`、`OwnerState=unclaimed`。只接受治理目录或主仓同级的精确旧路径；应用管理的 C 盘工作树仍由应用原生归档，不进入 Git 自动删除通路。

计划绑定授权 hash。执行时与最终删除前均重新读取授权及工作树状态；任何现存租约优先于历史授权，重新 active 不会被接管。仍须当前 SHA 合入、无 tracked/untracked 和非白名单 ignored、无保护锁/异常/重解析点/已识别进程、无同源开放 PR，且配置和授权的观察期都结束。保全成功后使用普通 Git 工作树移除，绝不强删或自动解锁。授权清单本身不会被扫描器改写为已执行。

只读规划在一轮中复用开放 PR 快照，执行前与最终删除前重新查询；规划快照不提供执行豁免。进程内仅复用字面分支名的 Git 纯语法校验成功结果，拒绝 `@{-1}` 等 reflog 表达式；不缓存授权字节、正文、hash或现场状态。每次读取授权仍以同一字节快照计算固定 hash、解析并验证路径/SHA/范围/观察期，授权更改会阻止旧计划执行。

旧未合入工作只保全和分类，本通路不因存在归档而豁免合入条件；后续逐项档案验收处置必须单独实现相应审查，不强合业务、不批量删除现场。

`Plan` 默认只扫；`-Refresh` 只把远端基线获取到专用 ref，不移动 master/origin/master，不写共享 FETCH_HEAD。
`scripts/gc-worktrees.ps1` 和工作区 WorktreeReclaim 只是兼容入口，不再维护第二套判断。
`-PruneRemote`、`-CleanArtifacts` 已停用；不把远程清理和任意目录瘦身混入默认回收。

磁盘维护和历史清理脚本只盘点检出及维护已确认可再生的缓存。普通工作树移除及其失效登记修复由统一治理入口执行，Codex 应用托管检出由应用原生归档。

## 健康、恢复与验收

### 本机新增入口约束

验证后运行 `pwsh scripts/install-worktree-admission.ps1` 安装共享仓库的 Git 原生 pre-push。安装器遇到其他生效 hook 或 `core.hooksPath` 会拒绝覆盖。稳定规则位于 `.local/worktree-governance/AcmePlatform/admission/governance-policy.md`，从旧检出启动也先读取该版本；重装不重置观察期，也不把新出现的未登记树补入历史豁免。

新增远端分支要求当前工作树已有 active 的 owner/task 登记，且源、目标、当前分支及 HEAD 对应；禁止批量重推旧分支、重新创建已合并源分支、跨分支推 master 或普通任务直接删除远端分支。安装前的既有工作树可以继续更新已有同名远端引用，避免中断在途工作；创建新名字仍需登记。主分支推送只保留安装时持有默认分支的集成检出。

验收目标为 master 唯一常驻，允许有归属的在途 PR 短分支，完成即退出。Git hook 能被本机有权操作者绕过，不能作为服务器权限替代品；不得向普通会话分发治理管理员凭据。

`ExecutionStatus` 表示扫描/动作是否成功；`ConvergenceStatus` 单独表示目标是否达成。远端短支仅在唯一 active owner/task、实际同分支工作树、以 master 为目标且 head SHA 精确匹配的唯一开放 PR 同时存在时分类 `owned-inflight`，不计远端积压。仅有 active、旧同名 PR 或缺失归属均计积压；PR 查询失败或截断会停止对账，不能假绿。

健康回执分别输出 `RemoteNonDefaultBranches`（数量事实）、`OwnedInFlightRemoteBranches`、`RemoteBranchBacklog`、`LegacyAuthorizedBacklog`、`ReleasedOver24Hours`、`ReleasedOver72Hours`。未认领、历史授权未退出、released、项目同级旧树、游离引用或远端积压任一存在仍标记 `action-required`；扫描成功不代表清零。超期只产生运营指标，不授权删除。

- `health.json` 分别记录 `ScanStatus`、`ReclaimStatus` 和各自的尝试时间、成功时间、错误。只读规划更新扫描状态。回收全跳过时记录 `skipped`，实际退出成功才推进回收成功时间。兼容字段 `LastSuccessAt` 以扫描成功时间为准，`ExecutionStatus` 汇总两侧失败。
- 无效登记单列为 `InvalidWorktreeRegistrations`，待人工复核期间保留登记并暂停定时回收。执行回执记录失败阶段，完成保全后即关联 `RecoveryReceiptId`。
- Create/Start/Finish 的登记拒绝单独写入报告目录 `commands/` 并返回失败，不覆盖周期对账健康；Plan/Run/Execute 的运行故障仍进入 `health.json`。
- SessionStart 只在治理失败或成功时间超过 24 小时时提示，避免每轮把全部历史树列为“并行会话”。
- 回收前留恢复回执；非祖先的 squash 源使用相对基线的增量 bundle 并验证。祖先源提交可直接从基线恢复。回执含 SHA，不含工作区文件。
- 恢复示例：`git branch <恢复分支> <回执.Head>`；对象缺失时先 `git fetch <回执.Bundle> refs/heads/<原分支>`，再按回执 HEAD 建分支。不要导入到正在检出的同名分支。
- 不自动删除未知孤儿目录、shared stash、外部路径、保护锁或未认领分支。旧目录搬迁必须由持有者用 `git worktree move`，不能普通 Move-Item。
- 建议运营目标：已合并且 released 后 24 小时内回收，超过 72 小时积压为零；数量 10 只作提示，不拒绝有归属的真实并行。
- 回归命令：`pwsh scripts/test-worktree-governance.ps1`。仅在 `_scratch` 的隔离本地 Git 仓库测试，不连接业务环境。
- 停用：`Disable-ScheduledTask -TaskName AcmePlatform-WorktreeGovernance`；保留登记/恢复资料，源码仍可只读扫描。

### 完成事件与逐项回收（2026-11）

`Finish` 仍只由任务持有者显式释放。释放后在治理锁外唤醒已安装、且 ConfigPath 完全匹配的计划任务，不再仅等待次日 09:15。Stop 不会自动释放；active 超时也不自动变成 released。

日常 Run 对每个候选独立执行完整核验。其他目录的扫描错误仍记为失败，但不阻止已经确认安全的候选退出；无效工作树登记的全局保护继续保留。

普通 Git 删除前，先将 Git 确认为 ignored、且完全没有 tracked 文件的具名缓存同卷原子移至 `StateRoot/cache-quarantine/<恢复凭据ID>/`。每一步先写 pending 再记 quarantined；隔离之后再次核验 HEAD、任务归属、修改和占用，失败保留现场和隔离资料供恢复。隔离不代表空间已释放，不递归删除 Junction/符号链接的目标，也不自动清空隔离区。非缓存配置仍须单独保全。

过期登记的专项处置保留原登记与授权证据，不伪造 owner Finish。已退出工作树的登记移入 retired-leases，恢复引用保护原提交。真正有进程、未提交修改、开放 PR、保护锁或应用托管边界的任务继续保留；不能用时间长短单独授权删除。

普通 Git 删除失败后，仅在 .git 已消失、释放凭据和恢复凭据的完整 SHA 一致、无占用/开放 PR，且全仓异常登记集合恰好只有本次删除对象时，允许修复本次中断：同卷隔离完整残留目录，写持久回执，再用原生 prune 清除唯一已授权的失效登记，最后使用原生分支删除。任一其他异常登记、有效 .git 或保护锁均停止修复。不放宽 Git/CI 超时，不递归强删残留，不以历史失败回执授权陌生对象。

### NVMe 热区切主与全自动代谢闭环（2026-11 升级）

- **主仓与热区收口**：本机唯一权威主检出与受管开发目录已切至 `C:\AcmeDev\AcmePlatform` 与 `C:\AcmeDev\.worktrees`，C 盘剩余 `<70 GB` 或受管工作树 `>=24` 棵时触发建树熔断，并与 `C:\.han-web-nm` 前端金样本池配合实现秒级预热。
- **幽灵租约自动退役**：`WorktreeGovernance.psm1` 的 `Invoke-WgRetireStaleLeases` 在每次周期 `Run` 时自动将“状态为 `released` 且物理目录已不存在、本地也无游离分支对应”的历史租约归档至 `retired-leases/<yyyyMM>/`，避免 `leases/` 无限积压。
- **隔离区与外围垃圾 TTL 代谢**：`Invoke-CDiskHygiene.ps1` 自动清理超 3 天的 C/E 盘 `cache-quarantine`、超 14 天的非 `kept-*` `_scratch` 项、超 14 天的巡检日志与 `.gemini/antigravity/brain/*/.system_generated` 历史会话临时输出，形成全流程代谢闭环。
