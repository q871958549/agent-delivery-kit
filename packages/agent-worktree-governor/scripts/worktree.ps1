#Requires -Version 7.0
[CmdletBinding()]
param(
    [ValidateSet('Plan','Create','Start','Finish','Execute','Run')][string]$Action = 'Plan',
    [string]$ConfigPath = $(if ($env:WORKTREE_GOVERNANCE_CONFIG) { $env:WORKTREE_GOVERNANCE_CONFIG } else { 'C:/AcmeDev/.local/worktree-governance/AcmePlatform/config.json' }),
    [string]$Path,
    [string]$Owner,
    [string]$TaskId,
    [string]$Branch,
    [string]$PlanPath,
    [switch]$Refresh,
    [switch]$SkipWarmup,
    [switch]$WarmPnpm
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'worktree-governance/WorktreeGovernance.psm1') -Force -DisableNameChecking
if (-not (Test-Path -LiteralPath $ConfigPath)) { throw '尚未安装本机治理配置；先运行 scripts/install-worktree-governance.ps1。' }
Assert-WgSafeDestination $ConfigPath
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$handle = Open-WgLock $config
$phase = if ($Action -eq 'Execute') { 'Reclaim' } else { 'Scan' }
$receipts = @()
$reportedError = ''
$wakeReclaimer = $false
$createdLease = $null
try {
    # 每次 git 操作批次先核对共享检出与分支；不刷新 index。
    [void](Invoke-WgGit $config.Repository @('worktree','list','--porcelain'))
    [void](Invoke-WgGit $config.Repository @('branch','-vv'))
    switch ($Action) {
        'Create' {
            if ($TaskId -notmatch '^[a-z0-9][a-z0-9-]{0,63}$' -or -not $Owner) { throw 'Create 需要 Owner 和小写连字符 TaskId。' }
            $existing = @()
            $leaseHome = Join-Path $config.StateRoot 'leases'
            if (Test-Path -LiteralPath $leaseHome) {
                $existing = @(Get-ChildItem -LiteralPath $leaseHome -Filter '*.json' -File | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json } | Where-Object { $_.TaskId -ceq $TaskId -and $_.Owner -ceq $Owner -and $_.State -eq 'active' })
            }
            if ($existing.Count -gt 1) { throw '同一任务存在多棵 active 工作树，先处理归属冲突。' }
            if ($existing.Count -eq 1) {
                $registered = @(Get-WgTrees $config | Where-Object Path -IEQ $existing[0].Path)
                if ($registered.Count -ne 1 -or $registered[0].Branch -cne $existing[0].Branch) { throw '已登记任务与实际工作树不一致。' }
                $existing[0] | ConvertTo-Json
                break
            }
            if (-not $Branch) { $Branch = "codex/$TaskId" }
            [void](Invoke-WgGit $config.Repository @('check-ref-format','--branch',$Branch))
            $target = Join-Path $config.WorktreeHome $TaskId
            if (Test-Path -LiteralPath $target) { throw '目标目录已存在，不覆盖也不接管。' }
            [void][IO.Directory]::CreateDirectory($config.WorktreeHome)
            Assert-WgNoReparsePoint $config.WorktreeHome
            $base = Get-WgBase $config -Refresh
            # 登记与检出分两步：登记不落文件，Git 会自行撤掉 initializing 锁；检出被超时终止也不再留下回收器不代解的保护锁。
            [void](Invoke-WgGit $config.Repository @('worktree','add','--no-checkout','-b',$Branch,$target,$base))
            $createdLease = Set-WgLease $config $target $Owner $TaskId 'active'
        }
        'Start' {
            if (-not $Path) { throw 'Start 必须提供本会话工作树的绝对 Path。' }
            Set-WgLease $config $Path $Owner $TaskId 'active' | ConvertTo-Json
        }
        'Finish' {
            if (-not $Path) { throw 'Finish 必须提供本会话工作树的绝对 Path。' }
            Set-WgLease $config $Path $Owner $TaskId 'released' | ConvertTo-Json
            $wakeReclaimer = [bool]$config.AutoReclaim
        }
        'Execute' {
            if (-not $PlanPath) { throw 'Execute 必须提供刚生成并已审阅的 PlanPath。' }
            $plan = Get-Content -LiteralPath $PlanPath -Raw | ConvertFrom-Json
            $receipts = @(Invoke-WgExecute $config $plan)
            $phase = 'Scan'
            $health = Save-WgReport $config (New-WgPlan $config) $receipts
            $health | ConvertTo-Json
            $receipts | Format-Table Path,Outcome,Detail -Wrap
            $reportedError = (@($health.LastScanError, (Get-WgReclaimError $receipts)) | Where-Object { $_ }) -join '；'
        }
        default {
            $plan = New-WgPlan $config -Refresh:($Refresh -or $Action -eq 'Run')
            $health = $null
            $autoReleases = @()
            if ($Action -eq 'Run' -and $config.AutoReclaim -and [DateTimeOffset]::Now -ge [DateTimeOffset]::Parse($config.ObserveUntil)) {
                $hasInvalid = @($plan.Worktrees | Where-Object RegistrationInvalid).Count -gt 0
                if (-not $hasInvalid -and (Test-WgAutoReleaseMergedPrEnabled $config) -and (Test-WgPrSourceConfigured $config)) {
                    # 仅对已精确通过 PR 合入基线、无开放 PR、100% 干净且无开发进程占用的受管活跃树自动释租，并纳入同轮保全回收。
                    $autoReleases = @(Invoke-WgAutoReleaseMergedWorktrees $config $plan)
                    if (@($autoReleases | Where-Object Outcome -EQ 'auto-released').Count -gt 0) {
                        $plan = New-WgPlan $config
                    }
                }
                if ($plan.Candidates -gt 0) {
                    $health = Save-WgReport $config $plan @() $autoReleases
                    if ($health.InvalidWorktreeRegistrations) {
                        $reportedError = '存在无效工作树登记，自动回收待人工复核。'
                    } else {
                        # 各候选仍独立重查；其他树扫描失败不阻塞已核验候选，失败状态仍如实报告。
                        $phase = 'Reclaim'
                        $receipts = @(Invoke-WgExecute $config $plan)
                        $phase = 'Scan'
                        $plan = New-WgPlan $config
                        $health = $null
                    }
                }
            }
            if (-not $health) { $health = Save-WgReport $config $plan $receipts $autoReleases }
            $health | ConvertTo-Json
            $plan.Worktrees | Select-Object Branch,State,Candidate,@{n='Reason';e={$_.Reasons -join '；'}} | Format-Table -Wrap
            $reportedError = (@($reportedError, $health.LastScanError, (Get-WgAutoReleaseError $autoReleases), (Get-WgReclaimError $receipts)) | Where-Object { $_ } | Select-Object -Unique) -join '；'
        }
    }
} catch {
    if ($Action -in @('Create','Start','Finish')) {
        Save-WgCommandFailure $config $Action $_.Exception.Message
        throw
    }
    Save-WgOperationFailure $config $phase $_.Exception.Message $receipts
    throw
} finally { $handle.Dispose() }
if ($createdLease) {
    # 在治理锁外检出：大仓库落盘可超过单次 Git 调用时限，不让其他会话的登记与对账排队等待。
    # 目标工作树位于机械盘（D:/E:）时，经 FairAdmission 申请 disk:hdd0-heavy-io 互斥键，避免与同盘 pnpm install 等重随机小文件 I/O 互踩拖死磁盘。
    $checkoutTimeout = if ($config.PSObject.Properties['CheckoutTimeoutSeconds']) { [int]$config.CheckoutTimeoutSeconds } else { 900 }
    $hddLease = $null
    $fairAdmissionModule = if ($env:WORKTREE_FAIR_ADMISSION_MODULE) { $env:WORKTREE_FAIR_ADMISSION_MODULE } else { 'C:/AcmeDev/_tools/ResourceGovernance/FairAdmission.psm1' }
    $rawHddDrives = [string]$env:TMY_HDD_DRIVES
    $hddDrives = if (-not [string]::IsNullOrWhiteSpace($rawHddDrives)) { @($rawHddDrives -split '[,;\s]+' | Where-Object { $_ } | ForEach-Object { $_.TrimEnd(':').ToUpperInvariant() }) } else { @('D','E') }
    $createdFull = [IO.Path]::GetFullPath($createdLease.Path)
    $isHddTarget = ($createdFull -match '^([A-Za-z]):[\\/]') -and ($hddDrives -contains $Matches[1].ToUpperInvariant())
    try {
        if ($isHddTarget -and [string]$env:TMY_DEV_TASK_ACTIVE -ne '1' -and (Test-Path -LiteralPath $fairAdmissionModule -PathType Leaf)) {
            [void](Import-Module $fairAdmissionModule -Force)
            $hddLease = Enter-FairAdmission -Owner ("worktree-checkout:" + $Owner) -WorkingDirectory $createdFull -TimeoutSeconds $checkoutTimeout -WorkloadClass Local -ResourceKeys @('disk:hdd0-heavy-io')
        }
        [void](Invoke-WgGit $createdLease.Path @('reset','--hard','--no-recurse-submodules') -TimeoutSeconds $checkoutTimeout)
    } catch {
        $message = "工作树已建立并登记，但检出未完成：$($_.Exception.Message) 确认没有残留 git 进程后，在该目录运行 git reset --hard 补全；若提示 index.lock 已存在，先删除它。"
        Save-WgCommandFailure $config $Action $message
        throw $message
    } finally {
        if ($null -ne $hddLease) {
            try { [void](Exit-FairAdmission -Lease $hddLease) } catch {}
        }
    }
    if (-not $SkipWarmup) {
        $warmupScript = Join-Path $PSScriptRoot 'Initialize-WorktreeWarmup.ps1'
        if (Test-Path -LiteralPath $warmupScript) {
            try {
                # 锁外非阻断预热（静默写结果至 last-warmup.json，绝不污染 stdout 破坏调用方 ConvertFrom-Json）
                $warmupJson = & pwsh -NoProfile -NonInteractive -File $warmupScript -WorktreePath $createdLease.Path -SourceRepo $config.Repository -Owner $Owner -WarmPnpm:$WarmPnpm 2>$null
                if ($LASTEXITCODE -eq 0 -and $warmupJson) {
                    $warmupOut = Join-Path $config.StateRoot 'last-warmup.json'
                    [IO.File]::WriteAllText($warmupOut, ($warmupJson -join "`n"), [Text.UTF8Encoding]::new($false))
                }
            } catch {}
        }
    }
    $createdLease | ConvertTo-Json
}
if ($wakeReclaimer -and $IsWindows -and (Test-WgPrSourceConfigured $config)) {
    # 在锁外唤醒同配置的已安装任务；不将 Stop 当作 Finish，不触发隔离配置以外的任务。
    $taskName = if ($env:WORKTREE_GOVERNANCE_TASK_NAME) { $env:WORKTREE_GOVERNANCE_TASK_NAME } else { 'AcmePlatform-WorktreeGovernance' }
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task -and @($task.Actions | Where-Object {
        $_.Arguments -match '-ConfigPath\s+"([^"]+)"' -and
        (Get-WgFullPath $Matches[1]) -ieq (Get-WgFullPath $ConfigPath)
    }).Count -eq 1) {
        Start-ScheduledTask -InputObject $task
    }
}
if ($reportedError) { throw $reportedError }
