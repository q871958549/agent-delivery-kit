#Requires -Version 7.0
# 所有提交/分支/删除仅在 _scratch 下新建的隔离 Git 仓库发生。
[CmdletBinding()]
param([string]$ScratchRoot = $(if ($env:WORKTREE_GOVERNANCE_SCRATCH_ROOT) { $env:WORKTREE_GOVERNANCE_SCRATCH_ROOT } else { Join-Path ([IO.Path]::GetTempPath()) 'worktree-governance-test' }))
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'worktree-governance/WorktreeGovernance.psm1') -Force -DisableNameChecking
$root = Join-Path $ScratchRoot ('verification-' + [guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($root)
$repo = Join-Path $root 'repo'
$bare = Join-Path $root 'origin.git'
[void](Invoke-WgProcess git @('init','--bare',$bare) $root)
[void](Invoke-WgProcess git @('init','-b','master',$repo) $root)
function Test-Git([string[]]$Arguments) { (Invoke-WgGit $repo $Arguments).Output.Trim() }
[void](Test-Git @('config','user.name','工作树治理隔离测试'))
[void](Test-Git @('config','user.email','governance-test@example.invalid'))
[IO.File]::WriteAllText((Join-Path $repo 'base.txt'),'base')
[IO.File]::WriteAllText((Join-Path $repo '.gitignore'),"local.secret`nweb-react/node_modules/`n")
[void][IO.Directory]::CreateDirectory((Join-Path $repo 'web-react'))
[IO.File]::WriteAllText((Join-Path $repo 'web-react/tracked.txt'),'tracked anchor')
[void](Test-Git @('add','.'))
[void](Test-Git @('commit','-m','隔离基线'))
[void](Test-Git @('remote','add','origin',$bare))
[void](Test-Git @('push','origin','master'))
$config = [pscustomobject]@{ Repository=$repo; WorktreeHome=(Join-Path $root 'trees'); StateRoot=(Join-Path $root 'state'); ReportRoot=(Join-Path $root 'reports'); BaseBranch='master'; GitHubRepository=''; CheckProcesses=$false; ObserveUntil='2000-01-01T00:00:00+08:00'; AutoReclaim=$true }
[void][IO.Directory]::CreateDirectory($config.WorktreeHome)
$results = [Collections.Generic.List[object]]::new()
function Check([string]$Name, [scriptblock]$Assertion) {
    & $Assertion
    $results.Add([pscustomobject]@{ Name=$Name; Passed=$true })
    Write-Output "通过：$Name"
}
function Assert-True([bool]$Value) { if (-not $Value) { throw '断言失败' } }
function Assert-Throws([scriptblock]$Body) {
    $thrown = $false
    try { & $Body | Out-Null } catch { $thrown = $true }
    Assert-True $thrown
}
function New-TestTree([string]$Name) {
    $target = Join-Path $config.WorktreeHome $Name
    [void](Test-Git @('worktree','add','-b',"test/$Name",$target,'master'))
    return $target
}
function Get-TestRow([string]$Path) { New-WgPlan $config | Select-Object -ExpandProperty Worktrees | Where-Object Path -EQ $Path }

$configFile=Join-Path $root 'cli-config.json'
Write-WgJson $configFile $config
$entry=Join-Path $PSScriptRoot 'worktree.ps1'
$cliArgs=@('-NoProfile','-File',$entry,'-ConfigPath',$configFile,'-Owner','chat-cli','-TaskId','cli-task')
$created=(Invoke-WgProcess pwsh ($cliArgs+@('-Action','Create')) $repo).Output|ConvertFrom-Json
Check '真实 CLI Create 会建立目录并登记任务' { Assert-True (Test-Path -LiteralPath $created.Path); Assert-True ($created.State -eq 'active') }
Check '真实 CLI Create 分步建树后文件已检出且不留 Git 保护锁' {
    Assert-True (Test-Path -LiteralPath (Join-Path $created.Path 'base.txt'))
    Assert-True (-not (Get-WgStatus $created.Path))
    Assert-True (-not @(Get-WgTrees $config|Where-Object Path -EQ $created.Path)[0].Locked)
}
$reused=(Invoke-WgProcess pwsh ($cliArgs+@('-Action','Create')) $repo).Output|ConvertFrom-Json
Check '真实 CLI Create 重试复用同一工作树' { Assert-True ($reused.Path -eq $created.Path); Assert-True (@(Get-WgTrees $config|Where-Object Branch -EQ 'codex/cli-task').Count -eq 1) }
$finished=(Invoke-WgProcess pwsh ($cliArgs+@('-Action','Finish','-Path',$created.Path)) $repo).Output|ConvertFrom-Json
Check '真实 CLI Finish 释放持有者自己的任务' { Assert-True ($finished.State -eq 'released') }
[void](Invoke-WgProcess pwsh ($cliArgs+@('-Action','Start','-Path',$created.Path)) $repo)
$rejected=Invoke-WgProcess pwsh ($cliArgs+@('-Action','Start','-Path',$repo)) $repo -AllowFailure
Check '首次登记拒绝不伪造全局健康故障' { Assert-True ($rejected.Code -ne 0); Assert-True (-not (Test-Path -LiteralPath (Join-Path $config.StateRoot 'health.json'))) }
[void](Save-WgReport $config (New-WgPlan $config))
$previousHealth=[IO.File]::ReadAllText((Join-Path $config.StateRoot 'health.json'))
$rejected=Invoke-WgProcess pwsh ($cliArgs+@('-Action','Start','-Path',$repo)) $repo -AllowFailure
Check '登记校验拒绝不改写上次对账健康状态' { Assert-True ($rejected.Code -ne 0); Assert-True ([IO.File]::ReadAllText((Join-Path $config.StateRoot 'health.json')) -ceq $previousHealth) }
Check '登记拒绝保留独立的命令失败回执' { Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $config.ReportRoot 'commands') -Filter '*.json' -File).Count -eq 2) }

# 使用隔离仓库中不存在的基线触发真实CLI异常，不访问外部网络。
$badConfig=$config|ConvertTo-Json -Depth 12|ConvertFrom-Json
$badConfig.BaseBranch='missing-governance-test-base'
Write-WgJson $configFile $badConfig
$healthFile=Join-Path $config.StateRoot 'health.json'
$lastSuccessful=(Get-Content -LiteralPath $healthFile -Raw|ConvertFrom-Json).LastSuccessAt
Check '真实CLI对账失败覆盖旧healthy但保留最后成功时间' {
    $failure=Invoke-WgProcess pwsh ($cliArgs+@('-Action','Plan')) $repo -AllowFailure
    $failed=Get-Content -LiteralPath $healthFile -Raw|ConvertFrom-Json
    Assert-True ($failure.Code -ne 0 -and $failed.ExecutionStatus -eq 'failed')
    Assert-True ($failed.ConvergenceStatus -eq 'action-required' -and [bool]$failed.LastError)
    Assert-True ($failed.LastSuccessAt -ceq $lastSuccessful -and $failed.MeaningfulChange)
}
Check '首次真实CLI对账失败同样明确输出failed且不伪造成功时间' {
    # 仅删除本harness隔离目录中的健康文件，模拟首次执行。
    Remove-Item -LiteralPath $healthFile
    $failure=Invoke-WgProcess pwsh ($cliArgs+@('-Action','Plan')) $repo -AllowFailure
    $failed=Get-Content -LiteralPath $healthFile -Raw|ConvertFrom-Json
    Assert-True ($failure.Code -ne 0 -and $failed.ExecutionStatus -eq 'failed')
    Assert-True ($null -eq $failed.LastSuccessAt -and [bool]$failed.LastError)
}
Write-WgJson $configFile $config
Check '异常后的完整CLI对账成功才恢复healthy和成功时间' {
    [void](Invoke-WgProcess pwsh ($cliArgs+@('-Action','Plan')) $repo)
    $recovered=Get-Content -LiteralPath $healthFile -Raw|ConvertFrom-Json
    Assert-True ($recovered.ExecutionStatus -eq 'healthy' -and -not $recovered.LastError)
    Assert-True ([bool]$recovered.LastSuccessAt)
}

$tree = New-TestTree 'released'
Check '主检出属于保护角色，不计作未认领开发任务' { Assert-True ((Get-TestRow $repo).State -eq 'protected') }
Check '未登记的零提交新树不会被当作垃圾' { Assert-True (-not (Get-TestRow $tree).Candidate) }
Check '未认领工作树在执行阶段仍须通过授权校验' {
    $unclaimedPlan=New-WgPlan $config
    $unclaimedPlan.Worktrees=@($unclaimedPlan.Worktrees | Where-Object Path -EQ $tree)
    $unclaimedPlan.Worktrees[0].Candidate=$true
    $receipts=@(Invoke-WgExecute $config $unclaimedPlan)
    Assert-True ($receipts[0].Outcome -eq 'skipped' -and (Test-Path -LiteralPath $tree))
}
[void](Set-WgLease $config $tree 'chat-1' 'task-1' 'active')
Check '活跃任务即使 HEAD 已在 master 也保留' { Assert-True (-not (Get-TestRow $tree).Candidate) }
Check '另一负责人不能接管活跃任务' { Assert-Throws { Set-WgLease $config $tree 'chat-2' 'task-2' 'active' } }
Check '另一负责人不能释放任务' { Assert-Throws { Set-WgLease $config $tree 'chat-2' 'task-2' 'released' } }
$second = New-TestTree 'same-task'
Check '同任务通过 Start 也不能登记第二棵活跃树' { Assert-Throws { Set-WgLease $config $second 'chat-1' 'task-1' 'active' } }
$index = (Invoke-WgGit $tree @('rev-parse','--git-path','index')).Output.Trim()
if (-not [IO.Path]::IsPathFullyQualified($index)) { $index = Join-Path $tree $index }
$indexTime = (Get-Item -LiteralPath $index).LastWriteTimeUtc
Check '巡检不会写回 index 制造活动时间' { [void](Get-TestRow $tree); Assert-True ((Get-Item -LiteralPath $index).LastWriteTimeUtc -eq $indexTime) }
[IO.File]::WriteAllText((Join-Path $tree 'local.secret'),'测试占位，无真实密钥')
Check 'ignored 本地配置阻止释放' { Assert-Throws { Set-WgLease $config $tree 'chat-1' 'task-1' 'released' } }
Remove-Item -LiteralPath (Join-Path $tree 'local.secret')
[IO.File]::WriteAllText((Join-Path $tree 'types.generated.ts'),'尚未提交的生成物')
Check '生成物不再作为可丢弃噪声豁免' { Assert-Throws { Set-WgLease $config $tree 'chat-1' 'task-1' 'released' } }
Remove-Item -LiteralPath (Join-Path $tree 'types.generated.ts')
[IO.File]::WriteAllText((Join-Path $tree '.mcp.json.bak-test'),'测试占位')
Check '未知未跟踪备份阻止释放' { Assert-Throws { Set-WgLease $config $tree 'chat-1' 'task-1' 'released' } }
Remove-Item -LiteralPath (Join-Path $tree '.mcp.json.bak-test')
[void](Set-WgLease $config $tree 'chat-1' 'task-1' 'released')
Check '已释放且已合入的干净工作树进入候选' { Assert-True (Get-TestRow $tree).Candidate }
[void](Test-Git @('worktree','lock','--reason','测试保护锁',$tree))
Check '显式 git 锁不会被自动解开' { Assert-True (-not (Get-TestRow $tree).Candidate) }
[void](Test-Git @('worktree','unlock',$tree))
Check '无效登记单列为待处理，并阻止定时回收' {
    $valid=New-TestTree 'valid-while-invalid'
    [void](Set-WgLease $config $valid 'chat-valid' 'task-valid' 'active')
    [void](Set-WgLease $config $valid 'chat-valid' 'task-valid' 'released')
    $pointer=Join-Path $tree '.git'
    $savedPointer=Join-Path $root 'invalid-tree-git-pointer'
    [IO.File]::Move($pointer,$savedPointer)
    try {
        $run=Invoke-WgProcess pwsh ($cliArgs+@('-Action','Run')) $repo -AllowFailure
        $h=Read-WgHealth $config
        $latest=Get-Content -LiteralPath (Join-Path $config.StateRoot 'latest-plan.json') -Raw|ConvertFrom-Json
        $row=$latest.Worktrees|Where-Object Path -EQ $tree
        Assert-True ($row.RegistrationInvalid -and -not $row.CheckFailed -and -not $row.Candidate -and $row.Dirty -eq -1)
        Assert-True ($run.Code -ne 0 -and $h.ScanStatus -eq 'healthy' -and $h.InvalidWorktreeRegistrations -eq 1)
        Assert-True ($h.ConvergenceStatus -eq 'action-required' -and (Test-Path -LiteralPath $valid))
    } finally {
        [IO.File]::Move($savedPointer,$pointer)
        [void](Set-WgLease $config $valid 'chat-valid' 'task-valid' 'active')
    }
}
$plan = New-WgPlan $config
$config.ObserveUntil = [DateTimeOffset]::Now.AddDays(7).ToString('o')
Check '观察期禁止回收，即使计划里有候选' { Assert-Throws { Invoke-WgExecute $config $plan }; Assert-True (Test-Path -LiteralPath $tree) }
$config.ObserveUntil = '2000-01-01T00:00:00+08:00'
$oldPlan = $plan | ConvertTo-Json -Depth 12 | ConvertFrom-Json
$oldPlan.CreatedAt = [DateTimeOffset]::Now.AddMinutes(-16).ToString('o')
Check '过期计划不能执行' { Assert-Throws { Invoke-WgExecute $config $oldPlan } }
[IO.File]::WriteAllText((Join-Path $tree 'later.txt'),'later')
[void](Invoke-WgGit $tree @('add','later.txt'))
[void](Invoke-WgGit $tree @('commit','-m','释放后的新增提交'))
Check '计划生成后 HEAD 变化会跳过，新增工作不丢' { $r=@(Invoke-WgExecute $config $plan); Assert-True ($r[0].Outcome -eq 'skipped'); Assert-True (Test-Path -LiteralPath $tree) }
[void](Set-WgLease $config $tree 'chat-1' 'task-1' 'active')
[void](Set-WgLease $config $tree 'chat-1' 'task-1' 'released')
Check '有新增提交但未合入的释放任务仍保留' { Assert-True (-not (Get-TestRow $tree).Candidate) }
[void](Test-Git @('merge','--ff-only','test/released'))
[void](Test-Git @('push','origin','master'))
$plan = New-WgPlan $config
Check '移除工作树失败仍返回阶段和精确恢复回执' {
    $module=Get-Module WorktreeGovernance
    & $module {
        $script:WgPartialTestGit=(Get-Command Invoke-WgGit).ScriptBlock
        function script:Invoke-WgGit {
            param([string]$Repository,[string[]]$Arguments,[switch]$AllowFailure,[int]$TimeoutSeconds=90)
            if($Arguments[0] -ceq 'worktree' -and $Arguments[1] -ceq 'remove'){throw '隔离测试注入工作树移除失败'}
            & $script:WgPartialTestGit -Repository $Repository -Arguments $Arguments -AllowFailure:$AllowFailure -TimeoutSeconds $TimeoutSeconds
        }
    }
    try {
        $r=@(Invoke-WgExecute $config $plan)
        Assert-True ($r[0].Outcome -eq 'failed' -and $r[0].Stage -eq 'worktree-remove' -and $r[0].RecoveryReceiptId)
        $proof=Get-Content -LiteralPath (Join-Path $config.StateRoot "recovery/$($r[0].RecoveryReceiptId).json") -Raw|ConvertFrom-Json
        Assert-True ($proof.Head -ceq $r[0].Head -and $proof.Branch -ceq 'test/released' -and (Test-Path -LiteralPath $tree))
    } finally {
        & $module { Set-Item Function:script:Invoke-WgGit -Value $script:WgPartialTestGit }
    }
}
Check '安全回收会移除工作树和分支并留恢复回执' {
    $r=@(Invoke-WgExecute $config $plan)
    Assert-True ($r[0].Outcome -eq 'removed-worktree-and-branch')
    Assert-True (-not (Test-Path -LiteralPath $tree))
    Assert-True ((Invoke-WgGit $repo @('show-ref','--verify','--quiet','refs/heads/test/released') -AllowFailure).Code -eq 1)
    Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $config.StateRoot 'recovery') -Filter '*.json').Count -gt 0)
}
Check '读取失败不会被当作 clean' { Assert-Throws { Get-WgStatus (Join-Path $root 'missing') } }
Check '路径前缀相似的其他目录不会越界' { Assert-True (-not (Test-WgChildPath ($config.WorktreeHome+'-other/evil') $config.WorktreeHome)) }
$handle = Open-WgLock $config
try { Check '跨进程互斥锁不能重复获得' { Assert-Throws { Open-WgLock $config } } } finally { $handle.Dispose() }
$detached = Join-Path $config.WorktreeHome 'detached'
[void](Test-Git @('worktree','add','--detach',$detached,'master'))
Check 'detached 树不会自动回收' { Assert-True (-not (Get-TestRow $detached).Candidate) }
$squash = New-TestTree 'squash'
[IO.File]::WriteAllText((Join-Path $squash 'squash.txt'),'squash')
[void](Invoke-WgGit $squash @('add','.'))
[void](Invoke-WgGit $squash @('commit','-m','squash 源提交'))
$sourceHead=(Invoke-WgGit $squash @('rev-parse','HEAD')).Output.Trim()
[void](Test-Git @('merge','--squash','test/squash'))
[void](Test-Git @('commit','-m','squash 合入'))
[void](Test-Git @('push','origin','master'))
$base=Get-WgBase $config
$pr=[pscustomobject]@{ number=7; headRefName='test/squash'; headRefOid=$sourceHead; mergeCommit=[pscustomobject]@{oid=$base} }
Check 'squash 必须校验准确源 SHA 和合并提交' { Assert-True ((Get-WgMergeEvidence $config $sourceHead $base @($pr)) -like 'pr#7:*') }
$pr.headRefOid='0000000000000000000000000000000000000000'
Check '同名历史 MERGED 不能授权删除当前 SHA' { Assert-True (-not (Get-WgMergeEvidence $config $sourceHead $base @($pr))) }
# 快照窗口外的已合并 PR 按分支定向补查；替身代替 gh，不访问 GitHub。
$evidenceConfig=$config|ConvertTo-Json -Depth 12|ConvertFrom-Json
$evidenceConfig.GitHubRepository='isolated/governance-test'
$evidenceModule=Get-Module WorktreeGovernance
& $evidenceModule {
    $script:WgTestOriginalMergedPr=(Get-Command Get-WgMergedPullRequests).ScriptBlock
    $script:WgTestMergedPrHeads=[Collections.Generic.List[string]]::new()
    $script:WgTestMergedPrRows=@()
    function script:Get-WgMergedPullRequests($Config,[string]$Branch){$script:WgTestMergedPrHeads.Add($Branch);return $script:WgTestMergedPrRows}
}
try {
    $pr.headRefOid=$sourceHead
    & $evidenceModule {param($rows) $script:WgTestMergedPrRows=$rows} @($pr)
    Check '快照窗口外的已合并 PR 按分支定向补查，判据仍是精确 SHA' {
        Assert-True ((Get-WgMergeEvidence $evidenceConfig $sourceHead $base @() 'test/squash') -like 'pr#7:*')
        Assert-True ((& $evidenceModule {$script:WgTestMergedPrHeads -join '|'}) -ceq 'test/squash')
    }
    $pr.headRefOid='0000000000000000000000000000000000000000'
    Check '定向补查到的同名旧 PR 头提交不符时仍不授权' { Assert-True (-not (Get-WgMergeEvidence $evidenceConfig $sourceHead $base @() 'test/squash')) }
    $pr.headRefOid=$sourceHead
    & $evidenceModule {$script:WgTestMergedPrHeads.Clear()}
    Check '快照已命中、已是基线祖先或未配置 GitHub 时不发起定向查询' {
        Assert-True ((Get-WgMergeEvidence $evidenceConfig $sourceHead $base @($pr) 'test/squash') -like 'pr#7:*')
        Assert-True ((Get-WgMergeEvidence $evidenceConfig $base $base @() 'master') -eq 'ancestor')
        Assert-True (-not (Get-WgMergeEvidence $config $sourceHead $base @() 'test/squash'))
        Assert-True ((& $evidenceModule {$script:WgTestMergedPrHeads.Count}) -eq 0)
    }
} finally {
    & $evidenceModule {Set-Item Function:script:Get-WgMergedPullRequests -Value $script:WgTestOriginalMergedPr}
}
& $evidenceModule {
    $script:WgTestOriginalProcess=(Get-Command Invoke-WgProcess).ScriptBlock
    $script:WgTestGhCalls=[Collections.Generic.List[string]]::new()
    function script:Invoke-WgProcess {
        param([string]$File,[string[]]$Arguments,[string]$Directory,[int]$TimeoutSeconds=90,[switch]$AllowFailure)
        if($File -ceq 'gh'){$script:WgTestGhCalls.Add($Arguments -join ' ');return [pscustomobject]@{Code=0;Output='[]';Error=''}}
        & $script:WgTestOriginalProcess -File $File -Arguments $Arguments -Directory $Directory -TimeoutSeconds $TimeoutSeconds -AllowFailure:$AllowFailure
    }
}
try {
    Check '定向补查只多带分支过滤，仍限定已合并且目标为基线' {
        Assert-True (@(Get-WgMergedPullRequests $evidenceConfig).Count -eq 0)
        Assert-True (@(Get-WgMergedPullRequests $evidenceConfig 'test/squash').Count -eq 0)
        $calls=@(& $evidenceModule {$script:WgTestGhCalls})
        Assert-True ($calls.Count -eq 2 -and $calls[0] -notmatch '--head')
        Assert-True ($calls[1] -match '--state merged --base master .*--head test/squash$')
    }
} finally {
    & $evidenceModule {Set-Item Function:script:Invoke-WgProcess -Value $script:WgTestOriginalProcess}
}
[void](Test-Git @('branch','test/cas','master'))
$before=Test-Git @('rev-parse','test/cas')
[void](Test-Git @('update-ref','refs/heads/test/cas',$sourceHead))
Check '删除分支前核验 SHA，拒绝删掉被推进的指针' { Assert-Throws { Remove-WgReleasedBranch $config 'test/cas' $before }; Assert-True ((Test-Git @('rev-parse','test/cas')) -eq $sourceHead) }
Check '正在检出的分支无法经游离分支入口删除' { Assert-Throws { Remove-WgReleasedBranch $config 'test/squash' $sourceHead } }
$junction=Join-Path $config.WorktreeHome 'junction'
if ($IsWindows) {
    [void](New-Item -ItemType Junction -Path $junction -Target $repo)
    Check 'junction 路径被拒绝' { Assert-Throws { Assert-WgNoReparsePoint $junction } }
}
$plan=New-WgPlan $config
$health=Save-WgReport $config $plan
$health2=Save-WgReport $config $plan
Check '状态不变的第二轮不会重复标为有变化' { Assert-True (-not $health2.MeaningfulChange) }
Check '扫描成功但存在历史欠账不能标记治理达标' { Assert-True ($health2.ExecutionStatus -eq 'healthy'); Assert-True ($health2.ConvergenceStatus -eq 'action-required') }
$failedPlan = $plan | ConvertTo-Json -Depth 12 | ConvertFrom-Json
$failedPlan.Worktrees[0].CheckFailed = $true
Check '部分检查失败不能刷新最后成功时间' { $h=Save-WgReport $config $failedPlan; Assert-True ($h.LastSuccessAt -eq $health2.LastSuccessAt); Assert-True ([bool]$h.LastError) }
Check '回收命令失败与部分删除均不能假绿' {
    foreach($outcome in @('failed','removed-worktree')) {
        $h=Save-WgReport $config $plan @([pscustomobject]@{Outcome=$outcome;Detail='隔离故障注入'})
        Assert-True ($h.ScanStatus -eq 'healthy' -and [bool]$h.LastScanSuccessAt)
        Assert-True ($h.ReclaimStatus -eq 'failed' -and $h.ExecutionStatus -eq 'failed')
        Assert-True ($null -eq $h.LastReclaimSuccessAt -and [bool]$h.LastReclaimError)
    }
}
Check '只读 CLI 规划成功仍保留上次回收失败' {
    $before=Read-WgHealth $config
    [void](Invoke-WgProcess pwsh ($cliArgs+@('-Action','Plan')) $repo)
    $after=Read-WgHealth $config
    Assert-True ($after.ScanStatus -eq 'healthy' -and $after.LastScanSuccessAt -gt $before.LastScanSuccessAt)
    Assert-True ($after.ReclaimStatus -eq 'failed' -and $after.LastReclaimAttemptAt -eq $before.LastReclaimAttemptAt)
}
Check '真实 CLI 执行前置失败只更新回收状态' {
    $before=Read-WgHealth $config
    $result=Invoke-WgProcess pwsh ($cliArgs+@('-Action','Execute')) $repo -AllowFailure
    $after=Read-WgHealth $config
    Assert-True ($result.Code -ne 0 -and $after.ReclaimStatus -eq 'failed' -and $after.LastReclaimAttemptAt -gt $before.LastReclaimAttemptAt)
    Assert-True ($after.ScanStatus -eq 'healthy' -and $after.LastScanSuccessAt -eq $before.LastScanSuccessAt)
}
Check '回收成功时间只由实际退出推进' {
    $h=Save-WgReport $config $plan @([pscustomobject]@{Outcome='skipped'})
    Assert-True ($h.ReclaimStatus -eq 'skipped' -and $null -eq $h.LastReclaimSuccessAt)
    $h=Save-WgReport $config $plan @([pscustomobject]@{Outcome='removed-branch'})
    Assert-True ($h.ReclaimStatus -eq 'healthy' -and [bool]$h.LastReclaimSuccessAt)
    $after=Save-WgReport $config $failedPlan
    Assert-True ($after.ScanStatus -eq 'failed' -and $after.LastScanSuccessAt -eq $h.LastScanSuccessAt)
    Assert-True ($after.ReclaimStatus -eq 'healthy' -and $after.LastReclaimSuccessAt -eq $h.LastReclaimSuccessAt)
}
Check '定时 Run 的扫描成功与回收前置失败分别记账' {
    $runTree=New-TestTree 'health-run'
    $runHead=(Get-WgTrees $config | Where-Object Path -EQ $runTree).Head
    $futureGrant=Join-Path $root 'future-health-authorization.json'
    Write-WgJson $futureGrant ([pscustomobject]@{
        SchemaVersion=1; Approved=$true; DeletionPerformed=$false; ObserveUntil=[DateTimeOffset]::Now.AddDays(1).ToString('o')
        LegacyMergedWorktrees=[pscustomobject]@{ Scope=@([pscustomobject]@{ Path=$runTree; Branch='test/health-run'; ExpectedHead=$runHead; OwnerState='unclaimed' }) }
    })
    $runConfig=$config | ConvertTo-Json -Depth 12 | ConvertFrom-Json
    $runConfig | Add-Member LegacyAuthorizationPath $futureGrant
    $runConfig | Add-Member LegacyAuthorizationSha256 (Get-FileHash -LiteralPath $futureGrant).Hash
    Write-WgJson $configFile $runConfig
    try {
        $result=Invoke-WgProcess pwsh ($cliArgs+@('-Action','Run')) $repo -AllowFailure
        $after=Read-WgHealth $config
        Assert-True ($result.Code -ne 0 -and (Test-Path -LiteralPath $runTree))
        Assert-True ($after.ScanStatus -eq 'healthy' -and $after.ReclaimStatus -eq 'failed' -and $after.LastReclaimError -match '观察期')
    } finally { Write-WgJson $configFile $config }
}
Check '兼容入口拒绝忽略 KeepPath 保护参数' { Assert-Throws { & (Join-Path $PSScriptRoot 'gc-worktrees.ps1') -Execute -KeepPath $second } }
Check 'squash 增量恢复包可以校验' { $id=Save-WgRecovery $config 'test/squash' $sourceHead $base; $r=Get-Content -LiteralPath (Join-Path $config.StateRoot "recovery/$id.json") -Raw|ConvertFrom-Json; Assert-True (Test-Path -LiteralPath $r.Bundle); [void](Invoke-WgGit $repo @('bundle','verify',$r.Bundle)) }
Check '保全不能把已变化引用记作预期 SHA' { Assert-Throws { Save-WgRecovery $config 'test/squash' ('1'*40) $base } }
. (Join-Path $PSScriptRoot 'worktree-governance/test-history.ps1')
# 原生 Git hook 回归：真实 push 到隔离 bare 仓，不访问 GitHub。
$pushTree=New-TestTree 'admission'
$installArgs=@('-NoProfile','-File',(Join-Path $PSScriptRoot 'install-worktree-admission.ps1'),'-ConfigPath',$configFile)
[void](Invoke-WgProcess pwsh $installArgs $repo)
$policyFile=Join-Path $root 'admission/policy.json'
$pushPolicy=Get-Content -LiteralPath $policyFile -Raw|ConvertFrom-Json
$pushPolicy.RemoteIdentities=@('local:'+(Get-WgFullPath $bare).ToLowerInvariant())
$pushPolicy.RetiredBranches=@('test/retired')
Write-WgJson $policyFile $pushPolicy
function Push-Test([string[]]$Arguments){Invoke-WgGit $pushTree $Arguments -AllowFailure}
Check '原生 pre-push 阻止未登记的新远端分支' { Assert-True ((Push-Test @('push','origin','test/admission')).Code -ne 0); Assert-True (-not (Test-Git @('ls-remote','--heads','origin','test/admission'))) }
[void](Set-WgLease $config $pushTree 'push-owner' 'push-task' 'active')
Check '登记 active 后真实原生 push 可以成功' { Assert-True ((Push-Test @('push','origin','test/admission')).Code -eq 0); Assert-True ([bool](Test-Git @('ls-remote','--heads','origin','test/admission'))) }
[IO.File]::WriteAllText((Join-Path $pushTree 'push.txt'),'隔离新增工作')
[void](Invoke-WgGit $pushTree @('add','push.txt'))
[void](Invoke-WgGit $pushTree @('commit','-m','入口验证工作'))
Check 'active 任务可用 HEAD 推同名分支且不需每次重写租约 HEAD' { Assert-True ((Push-Test @('push','origin','HEAD:refs/heads/test/admission')).Code -eq 0) }
Check '普通任务不能把分支重推到其他名字' { Assert-True ((Push-Test @('push','origin','HEAD:refs/heads/test/wrong-target')).Code -ne 0) }
Check '普通任务不能跨分支推 master' { Assert-True ((Push-Test @('push','origin','HEAD:master')).Code -ne 0) }
Check '批量推旧分支在任何远端写入前整体拒绝' { Assert-True ((Push-Test @('push','origin','--all')).Code -ne 0); Assert-True (-not (Test-Git @('ls-remote','--heads','origin','test/squash'))) }
Check '普通任务不能删除远端分支' { Assert-True ((Push-Test @('push','origin','--delete','test/admission')).Code -ne 0); Assert-True ([bool](Test-Git @('ls-remote','--heads','origin','test/admission'))) }
[void](Set-WgLease $config $pushTree 'push-owner' 'push-task' 'released')
[IO.File]::WriteAllText((Join-Path $pushTree 'after-release.txt'),'故障注入：释放后继续写')
[void](Invoke-WgGit $pushTree @('add','after-release.txt'))
[void](Invoke-WgGit $pushTree @('commit','-m','故障注入'))
Check '已 Finish 的任务不能继续推送同名分支' { Assert-True ((Push-Test @('push','origin','test/admission')).Code -ne 0) }
[void](Set-WgLease $config $pushTree 'push-owner' 'push-task' 'active')
$retired=New-TestTree 'retired'
[void](Set-WgLease $config $retired 'retired-owner' 'retired-task' 'active')
Check '已合并旧源分支不得借新登记重新创建' { Assert-True ((Invoke-WgGit $retired @('push','origin','test/retired') -AllowFailure).Code -ne 0) }
$savedPolicy=[IO.File]::ReadAllText($policyFile)
try {
    [IO.File]::WriteAllText($policyFile,'{ "broken": "SECRET_PLACEHOLDER_DO_NOT_PRINT", invalid }')
    Check '损坏策略拒绝推送且不回显原始内容片段' { $rejected=Push-Test @('push','origin','test/admission'); Assert-True ($rejected.Code -ne 0); Assert-True (-not $rejected.Error.Contains('SECRET_PLACEHOLDER_DO_NOT_PRINT')) }
}finally{[IO.File]::WriteAllText($policyFile,$savedPolicy,[Text.UTF8Encoding]::new($false))}
$legacy=New-TestTree 'legacy-push'
# 构造“安装前已存在的远端分支”，不绕过 hook：由合法 active 任务先创建。
[void](Set-WgLease $config $legacy 'legacy-owner' 'legacy-task' 'active')
[void](Invoke-WgGit $legacy @('push','origin','test/legacy-push'))
Remove-Item -LiteralPath (Get-WgLeasePath $config $legacy)
$pushPolicy=Get-Content -LiteralPath $policyFile -Raw|ConvertFrom-Json
$pushPolicy.LegacyWorktrees+=@([pscustomobject]@{Path=$legacy;Branch='test/legacy-push'})
Write-WgJson $policyFile $pushPolicy
[IO.File]::WriteAllText((Join-Path $legacy 'legacy.txt'),'既有会话工作')
[void](Invoke-WgGit $legacy @('add','legacy.txt'))
[void](Invoke-WgGit $legacy @('commit','-m','既有任务继续'))
Check '安装前既有会话可继续更新同名远端分支' { Assert-True ((Invoke-WgGit $legacy @('push','origin','test/legacy-push') -AllowFailure).Code -eq 0) }
Check '既有会话豁免不能创建新远端名字' { Assert-True ((Invoke-WgGit $legacy @('push','origin','HEAD:refs/heads/test/new-legacy') -AllowFailure).Code -ne 0) }
$oldLegacyCount=$pushPolicy.LegacyWorktrees.Count
[void](Invoke-WgProcess pwsh $installArgs $repo)
$reinstalled=Get-Content -LiteralPath $policyFile -Raw|ConvertFrom-Json
Check '重装不会把绕过入口的新树补成历史豁免' { Assert-True ($reinstalled.LegacyWorktrees.Count -eq $oldLegacyCount) }
$tagTree=Join-Path $config.WorktreeHome 'tag-detached'
[void](Test-Git @('worktree','add','--detach',$tagTree,'master'))
[void](Invoke-WgGit $tagTree @('tag','test-release-tag'))
Check 'detached 发布检出仅推标签保持既有流程' { Assert-True ((Invoke-WgGit $tagTree @('push','origin','refs/tags/test-release-tag') -AllowFailure).Code -eq 0) }
$foreignHooks=Join-Path $root 'foreign-hooks'
[void][IO.Directory]::CreateDirectory($foreignHooks)
[void](Test-Git @('config','core.hooksPath',$foreignHooks))
Check '安装器拒绝覆盖其他会话的 hook 配置' { Assert-True ((Invoke-WgProcess pwsh $installArgs $repo -AllowFailure).Code -ne 0); Assert-True ((Test-Git @('config','core.hooksPath')) -eq $foreignHooks) }
[void](Test-Git @('config','--local','--unset','core.hooksPath'))
$globalConfig=Join-Path $root 'isolated-global-config'
$previousGlobal=$env:GIT_CONFIG_GLOBAL
try {
    $env:GIT_CONFIG_GLOBAL=$globalConfig
    [void](Test-Git @('config','--global','core.hooksPath',$foreignHooks))
    Check '安装器也拒绝隐式覆盖全局生效的 hook' { Assert-True ((Invoke-WgProcess pwsh $installArgs $repo -AllowFailure).Code -ne 0); Assert-True ((Test-Git @('config','--get','core.hooksPath')) -eq $foreignHooks) }
}finally{if($null -eq $previousGlobal){Remove-Item Env:GIT_CONFIG_GLOBAL -ErrorAction SilentlyContinue}else{$env:GIT_CONFIG_GLOBAL=$previousGlobal}}
[void](Test-Git @('config','extensions.worktreeConfig','true'))
[void](Test-Git @('config','--worktree','core.hooksPath',$foreignHooks))
Check '安装器拒绝覆盖 worktree 层生效的 hook' { Assert-True ((Invoke-WgProcess pwsh $installArgs $repo -AllowFailure).Code -ne 0) }
[void](Invoke-WgProcess node @('--test',(Join-Path $PSScriptRoot 'worktree-governance/test-admission.cjs')) $repo)
Check '实时 PR 历史与远端身份回归通过' { Assert-True $true }
# Windows Junction 的目标必须在普通 Git 回收中保持完整。
$cacheTree=New-TestTree 'cache-junction-safe'
$external=Join-Path $root 'external-cache-target'
[void][IO.Directory]::CreateDirectory($external)
[IO.File]::WriteAllText((Join-Path $external 'sentinel.txt'),'preserve')
$cacheRoot=Join-Path $cacheTree 'web-react/node_modules'
[void][IO.Directory]::CreateDirectory($cacheRoot)
[void](New-Item -ItemType Junction -Path (Join-Path $cacheRoot 'external-link') -Target $external)
[void](Set-WgLease $config $cacheTree 'cache-owner' 'cache-task' 'active')
[void](Set-WgLease $config $cacheTree 'cache-owner' 'cache-task' 'released')
$cachePlan=New-WgPlan $config
$cachePlan.Worktrees=@($cachePlan.Worktrees|Where-Object Path -EQ $cacheTree)
$cachePlan.FreeBranches=@()
$cacheReceipts=@(Invoke-WgExecute $config $cachePlan)
Check '缓存先原子隔离，Junction外部目标在普通Git回收后仍完整' {
    Assert-True ($cacheReceipts.Count -eq 1)
    Assert-True ($cacheReceipts[0].Outcome -eq 'removed-worktree-and-branch')
    Assert-True (Test-Path -LiteralPath (Join-Path $external 'sentinel.txt'))
    Assert-True (-not (Test-Path -LiteralPath $cacheTree))
    Assert-True (Test-Path -LiteralPath (Join-Path $config.StateRoot ('cache-quarantine/'+$cacheReceipts[0].RecoveryReceiptId+'/receipt.json')))
}
# Python 可再生缓存（__pycache__/.pytest_cache）必须放行，非缓存 ignored 文件（如 local-secret.json）仍必须阻断。
$pyCacheTree=New-TestTree 'pycache-whitelist'
$pyAnchor=Join-Path $pyCacheTree 'scripts/ops/gitea-control-plane/anchor.py'
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $pyAnchor))
[IO.File]::WriteAllText($pyAnchor,'# tracked anchor')
[void](Invoke-WgGit $pyCacheTree @('add','scripts/ops/gitea-control-plane/anchor.py'))
[void](Invoke-WgGit $pyCacheTree @('commit','-m','add python cache tracked anchor'))
[void](Test-Git @('merge','--ff-only','test/pycache-whitelist'))
[void](Test-Git @('push','origin','master'))
$pyExcludePath=(Invoke-WgGit $pyCacheTree @('rev-parse','--path-format=absolute','--git-path','info/exclude')).Output.Trim()
[void][IO.Directory]::CreateDirectory((Split-Path -Parent $pyExcludePath))
[IO.File]::AppendAllText($pyExcludePath,"`n__pycache__/`n.pytest_cache/`nlocal-secret.json`n")
$pyCacheDir=Join-Path $pyCacheTree 'scripts/ops/gitea-control-plane/__pycache__'
$pytestCacheDir=Join-Path $pyCacheTree '.pytest_cache/v/cache'
[void][IO.Directory]::CreateDirectory($pyCacheDir)
[void][IO.Directory]::CreateDirectory($pytestCacheDir)
[IO.File]::WriteAllBytes((Join-Path $pyCacheDir 'sample.pyc'),[byte[]](1,2,3,4))
[IO.File]::WriteAllText((Join-Path $pytestCacheDir 'nodeids'),'[]')
$pySecretFile=Join-Path $pyCacheTree 'scripts/ops/gitea-control-plane/local-secret.json'
[IO.File]::WriteAllText($pySecretFile,'{"token":"do-not-leak"}')
Check '非缓存 ignored 文件仍被拦截，禁止静默放行' {
    $unknown=@(Get-WgUnknownIgnored $pyCacheTree $config)
    Assert-True ($unknown.Count -eq 1 -and $unknown[0] -eq 'scripts/ops/gitea-control-plane/local-secret.json')
}
Remove-Item -LiteralPath $pySecretFile -Force
Check 'Python __pycache__ 与 .pytest_cache 在隔离工作树中被白名单放行' {
    $unknown=@(Get-WgUnknownIgnored $pyCacheTree $config)
    Assert-True ($unknown.Count -eq 0)
}
[void](Set-WgLease $config $pyCacheTree 'pycache-owner' 'pycache-task' 'active')
[void](Set-WgLease $config $pyCacheTree 'pycache-owner' 'pycache-task' 'released')
$pyPlan=New-WgPlan $config
$pyPlan.Worktrees=@($pyPlan.Worktrees|Where-Object Path -EQ $pyCacheTree)
$pyPlan.FreeBranches=@()
$pyReceipts=@(Invoke-WgExecute $config $pyPlan)
Check '仅含 Python 可再生缓存的已释放工作树可完成原子隔离并正常回收' {
    Assert-True ($pyReceipts.Count -eq 1)
    Assert-True ($pyReceipts[0].Outcome -eq 'removed-worktree-and-branch')
    Assert-True (-not (Test-Path -LiteralPath $pyCacheTree))
    Assert-True (Test-Path -LiteralPath (Join-Path $config.StateRoot ('cache-quarantine/'+$pyReceipts[0].RecoveryReceiptId+'/receipt.json')))
}
# 独立损坏登记不应让其他已释放且已合入的候选一直积压。
$badScanTree=New-TestTree 'unrelated-scan-failure'
[void](Set-WgLease $config $badScanTree 'bad-scan-owner' 'bad-scan-task' 'active')
[void](Set-WgLease $config $badScanTree 'bad-scan-owner' 'bad-scan-task' 'released')
$badGitFile=(Invoke-WgGit $badScanTree @('rev-parse','--path-format=absolute','--git-path','index')).Output.Trim()
$originalGit=[IO.File]::ReadAllBytes($badGitFile)
[IO.File]::WriteAllText($badGitFile,'bad-index-fixture')
$goodScanTree=New-TestTree 'good-despite-scan-failure'
[void](Set-WgLease $config $goodScanTree 'good-scan-owner' 'good-scan-task' 'active')
[void](Set-WgLease $config $goodScanTree 'good-scan-owner' 'good-scan-task' 'released')
try {
    Write-WgJson $configFile $config
    $run=Invoke-WgProcess pwsh @('-NoProfile','-File',$entry,'-ConfigPath',$configFile,'-Action','Run') $repo -AllowFailure
    Check '其他树扫描失败仍回收安全候选，同时保留真实失败状态' {
        Assert-True ($run.Code -ne 0)
        Assert-True (-not (Test-Path -LiteralPath $goodScanTree))
        Assert-True (Test-Path -LiteralPath $badScanTree)
        $health=Get-Content (Join-Path $config.StateRoot 'health.json') -Raw|ConvertFrom-Json
        Assert-True ($health.ScanStatus -eq 'failed')
    }
} finally { [IO.File]::WriteAllBytes($badGitFile,$originalGit) }
$repairTree=New-TestTree 'interrupted-removal'
[void](Set-WgLease $config $repairTree 'repair-owner' 'repair-task' 'active')
[void](Set-WgLease $config $repairTree 'repair-owner' 'repair-task' 'released')
$repairRow=@(Get-WgTrees $config|Where-Object Path -EQ $repairTree)[0]
$repairId=Save-WgRecovery $config $repairRow.Branch $repairRow.Head (Get-WgBase $config)
[IO.File]::Move((Join-Path $repairTree '.git'),(Join-Path $root 'removed-pointer'))
[void](Complete-WgInterruptedRemoval $config $repairRow $repairId)
[void](Remove-WgReleasedBranch $config $repairRow.Branch $repairRow.Head)
Check '已授权删除中断时完整隔离残留并仅清除该失效登记' {
    Assert-True (-not (Test-Path $repairTree))
    Assert-True (Test-Path (Join-Path $config.StateRoot "partial-removal/$repairId/tree/base.txt"))
    Assert-True (@(Get-WgTrees $config|Where-Object Path -EQ $repairTree).Count -eq 0)
}
$repairTree=New-TestTree 'interrupted-with-foreign'
$foreignTree=New-TestTree 'foreign-invalid'
[void](Set-WgLease $config $repairTree 'repair-owner-2' 'repair-task-2' 'active')
[void](Set-WgLease $config $repairTree 'repair-owner-2' 'repair-task-2' 'released')
$repairRow=@(Get-WgTrees $config|Where-Object Path -EQ $repairTree)[0]
$repairId=Save-WgRecovery $config $repairRow.Branch $repairRow.Head (Get-WgBase $config)
$p1=Join-Path $root 'repair-pointer';$p2=Join-Path $root 'foreign-pointer'
[IO.File]::Move((Join-Path $repairTree '.git'),$p1)
[IO.File]::Move((Join-Path $foreignTree '.git'),$p2)
try {
    Check '出现陌生异常登记时绝不全局prune或移动目标' {
        Assert-Throws { Complete-WgInterruptedRemoval $config $repairRow $repairId }
        Assert-True (Test-Path $repairTree)
        Assert-True (Test-Path $foreignTree)
        Assert-True (@(Get-WgTrees $config|Where-Object Prunable).Count -eq 2)
    }
} finally { [IO.File]::Move($p1,(Join-Path $repairTree '.git'));[IO.File]::Move($p2,(Join-Path $foreignTree '.git')) }
[void](Set-WgLease $config $repairTree 'repair-owner-2' 'repair-task-2' 'active')
[IO.File]::Move((Join-Path $repairTree '.git'),$p1)
try {
    Check '持有者重新active后禁止中断修复' {
        Assert-Throws { Complete-WgInterruptedRemoval $config $repairRow $repairId }
        Assert-True (Test-Path $repairTree)
    }
} finally { [IO.File]::Move($p1,(Join-Path $repairTree '.git')) }
# 检出被超时终止的建树：登记阶段已正常结束，不得留下回收器不代解的 initializing 锁。
$slowConfig=$config|ConvertTo-Json -Depth 12|ConvertFrom-Json
$slowConfig|Add-Member CheckoutTimeoutSeconds 0
$slowConfigFile=Join-Path $root 'cli-slow-checkout-config.json'
Write-WgJson $slowConfigFile $slowConfig
$slowArgs=@('-NoProfile','-File',$entry,'-ConfigPath',$slowConfigFile,'-Owner','chat-slow','-TaskId','cli-slow-checkout')
$commandReceipts=Join-Path $config.ReportRoot 'commands'
$receiptsBefore=@(Get-ChildItem -LiteralPath $commandReceipts -Filter '*.json' -File).Count
$slow=Invoke-WgProcess pwsh ($slowArgs+@('-Action','Create')) $repo -AllowFailure
$slowTree=Join-Path $config.WorktreeHome 'cli-slow-checkout'
Check '检出超时的建树仍完成登记且不留 Git 保护锁' {
    Assert-True ($slow.Code -ne 0)
    $row=@(Get-WgTrees $config|Where-Object Path -EQ $slowTree)
    Assert-True ($row.Count -eq 1 -and $row[0].Branch -ceq 'codex/cli-slow-checkout' -and -not $row[0].Locked)
    Assert-True ((Get-WgLease $config $slowTree).State -eq 'active')
    $receipts=@(Get-ChildItem -LiteralPath $commandReceipts -Filter '*.json' -File|Sort-Object Name)
    $receipt=Get-Content -LiteralPath $receipts[-1].FullName -Raw|ConvertFrom-Json
    Assert-True ($receipts.Count -eq $receiptsBefore+1 -and $receipt.Action -eq 'Create' -and $receipt.Error -match '检出未完成')
}
# 按回执指引补全：只清理本断言刚被终止的隔离检出留下的索引锁。
$slowIndexLock=(Invoke-WgGit $slowTree @('rev-parse','--path-format=absolute','--git-path','index.lock')).Output.Trim()
for($attempt=0;$attempt -lt 20;$attempt++){
    if(Test-Path -LiteralPath $slowIndexLock){try{Remove-Item -LiteralPath $slowIndexLock -ErrorAction Stop}catch{}}
    if((Invoke-WgGit $slowTree @('reset','--hard') -AllowFailure).Code -eq 0){break}
    Start-Sleep -Milliseconds 250
}
[void](Invoke-WgProcess pwsh ($slowArgs+@('-Action','Finish','-Path',$slowTree)) $repo)
Check '补全检出并结案后可被正常回收' {
    $slowPlan=New-WgPlan $config
    $slowPlan.Worktrees=@($slowPlan.Worktrees|Where-Object Path -EQ $slowTree); $slowPlan.FreeBranches=@()
    $r=@(Invoke-WgExecute $config $slowPlan)
    Assert-True ($r.Count -eq 1 -and $r[0].Outcome -eq 'removed-worktree-and-branch')
    Assert-True (-not (Test-Path -LiteralPath $slowTree))
}
# 扩展可再生缓存白名单（ABP Host Logs/node_modules/wwwroot/libs、Taro .swc、TestResults 与监控/契约纯生成物），同时仍严格拦截私钥/本地配置。
$hostCacheTree=New-TestTree 'abp-taro-caches'
[IO.File]::WriteAllText((Join-Path $hostCacheTree '.gitignore'),"local.secret`nweb-react/node_modules/`nsrc/Host/Logs/*`nsrc/Host/node_modules/`n**/wwwroot/libs/*`nweapp-taro/.swc/`nweapp-taro/project.private.config.json`nsrc/Host/appsettings.Development.json`ntest/Sample.Tests/TestResults/`ndocker/monitoring/prometheus/targets/ci-node.json`ndocker/monitoring/prometheus/targets/external-deps.json`ndocker/monitoring/alertmanager/alertmanager.yml`ndocs/api/openapi.html`n")
foreach($anchor in @('src/Host/tracked.txt','src/Host/wwwroot/tracked.txt','weapp-taro/tracked.txt','test/Sample.Tests/tracked.txt','docker/monitoring/prometheus/targets/tracked.txt','docker/monitoring/alertmanager/tracked.txt','docs/api/tracked.txt')){
    $ap=Join-Path $hostCacheTree $anchor
    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $ap))
    [IO.File]::WriteAllText($ap,'tracked anchor')
}
[void](Invoke-WgGit $hostCacheTree @('add','.gitignore','src/Host/tracked.txt','src/Host/wwwroot/tracked.txt','weapp-taro/tracked.txt','test/Sample.Tests/tracked.txt','docker/monitoring/prometheus/targets/tracked.txt','docker/monitoring/alertmanager/tracked.txt','docs/api/tracked.txt'))
[void](Invoke-WgGit $hostCacheTree @('commit','-m','扩展缓存测试 ignore 规则'))
[void](Test-Git @('merge','--ff-only','test/abp-taro-caches'))
[void](Test-Git @('push','origin','master'))
[void](Set-WgLease $config $hostCacheTree 'cache-ext-owner' 'cache-ext-task' 'active')
foreach($relDir in @('src/Host/Logs','src/Host/node_modules/pkg','src/Host/wwwroot/libs/abp','src/Host/wwwroot/libs/@fortawesome','weapp-taro/.swc','test/Sample.Tests/TestResults')){
    [void][IO.Directory]::CreateDirectory((Join-Path $hostCacheTree $relDir))
}
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'src/Host/Logs/logs.txt'),'runtime-log')
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'src/Host/node_modules/pkg/index.js'),'lib')
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'src/Host/wwwroot/libs/abp/abp.js'),'abp')
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'src/Host/wwwroot/libs/@fortawesome/fa.css'),'fa')
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'weapp-taro/.swc/cache.bin'),'swc')
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'test/Sample.Tests/TestResults/sample.trx'),'<TestRun/>')
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'docker/monitoring/prometheus/targets/ci-node.json'),'[]')
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'docs/api/openapi.html'),'<html></html>')
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'weapp-taro/project.private.config.json'),'{"private":true}')
Check 'Taro 私有配置文件仍阻止释放' { Assert-Throws { Set-WgLease $config $hostCacheTree 'cache-ext-owner' 'cache-ext-task' 'released' } }
Remove-Item -LiteralPath (Join-Path $hostCacheTree 'weapp-taro/project.private.config.json')
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'src/Host/appsettings.Development.json'),'{"dev":true}')
Check 'Host 本地开发配置仍阻止释放' { Assert-Throws { Set-WgLease $config $hostCacheTree 'cache-ext-owner' 'cache-ext-task' 'released' } }
Remove-Item -LiteralPath (Join-Path $hostCacheTree 'src/Host/appsettings.Development.json')
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'docker/monitoring/alertmanager/alertmanager.yml'),'route: {}')
Check 'Alertmanager 现网配置仍阻止释放' { Assert-Throws { Set-WgLease $config $hostCacheTree 'cache-ext-owner' 'cache-ext-task' 'released' } }
Remove-Item -LiteralPath (Join-Path $hostCacheTree 'docker/monitoring/alertmanager/alertmanager.yml')
[IO.File]::WriteAllText((Join-Path $hostCacheTree 'docker/monitoring/prometheus/targets/external-deps.json'),'[]')
Check 'Prometheus 外部依赖配置仍阻止释放' { Assert-Throws { Set-WgLease $config $hostCacheTree 'cache-ext-owner' 'cache-ext-task' 'released' } }
Remove-Item -LiteralPath (Join-Path $hostCacheTree 'docker/monitoring/prometheus/targets/external-deps.json')
[void](Set-WgLease $config $hostCacheTree 'cache-ext-owner' 'cache-ext-task' 'released')
Check 'ABP Host/Taro/TestResults/ci-node.json/openapi.html 允许释放并原子隔离回收' {
    $p=New-WgPlan $config
    $p.Worktrees=@($p.Worktrees|Where-Object Path -EQ $hostCacheTree); $p.FreeBranches=@()
    Assert-True ($p.Worktrees.Count -eq 1 -and $p.Worktrees[0].Candidate)
    $r=@(Invoke-WgExecute $config $p)
    Assert-True ($r.Count -eq 1 -and $r[0].Outcome -eq 'removed-worktree-and-branch')
    Assert-True (-not (Test-Path -LiteralPath $hostCacheTree))
    $qRoot=Join-Path $config.StateRoot ('cache-quarantine/'+$r[0].RecoveryReceiptId)
    Assert-True (Test-Path -LiteralPath (Join-Path $qRoot 'src/Host/Logs/logs.txt'))
    Assert-True (Test-Path -LiteralPath (Join-Path $qRoot 'src/Host/wwwroot/libs/abp/abp.js'))
    Assert-True (Test-Path -LiteralPath (Join-Path $qRoot 'weapp-taro/.swc/cache.bin'))
    Assert-True (Test-Path -LiteralPath (Join-Path $qRoot 'test/Sample.Tests/TestResults/sample.trx'))
    Assert-True (Test-Path -LiteralPath (Join-Path $qRoot 'docker/monitoring/prometheus/targets/ci-node.json'))
    Assert-True (Test-Path -LiteralPath (Join-Path $qRoot 'docs/api/openapi.html'))
}
# 验证 RemoveTimeoutSeconds 透传给 worktree remove（默认 600s，可配置），其他 git 调用维持默认 90s。
$timeoutTree=New-TestTree 'remove-timeout-check'
[void](Set-WgLease $config $timeoutTree 'to-owner' 'to-task' 'active')
[void](Set-WgLease $config $timeoutTree 'to-owner' 'to-task' 'released')
$timeoutConfig=$config|ConvertTo-Json -Depth 12|ConvertFrom-Json
$timeoutConfig|Add-Member RemoveTimeoutSeconds 420 -Force
$timeoutModule=Get-Module WorktreeGovernance
& $timeoutModule {
    $script:WgTimeoutTestOrig=(Get-Command Invoke-WgGit).ScriptBlock
    $script:WgObservedRemoveTimeout=$null
    function script:Invoke-WgGit {
        param([string]$Repository,[string[]]$Arguments,[switch]$AllowFailure,[int]$TimeoutSeconds=90)
        if($Arguments.Count -ge 2 -and $Arguments[0] -ceq 'worktree' -and $Arguments[1] -ceq 'remove'){$script:WgObservedRemoveTimeout=$TimeoutSeconds}
        & $script:WgTimeoutTestOrig -Repository $Repository -Arguments $Arguments -AllowFailure:$AllowFailure -TimeoutSeconds $TimeoutSeconds
    }
}
try {
    $toPlan=New-WgPlan $timeoutConfig
    $toPlan.Worktrees=@($toPlan.Worktrees|Where-Object Path -EQ $timeoutTree); $toPlan.FreeBranches=@()
    $toReceipts=@(Invoke-WgExecute $timeoutConfig $toPlan)
    Check 'worktree remove 透传配置项 RemoveTimeoutSeconds 并完成回收' {
        Assert-True ($toReceipts.Count -eq 1 -and $toReceipts[0].Outcome -eq 'removed-worktree-and-branch')
        Assert-True ((& $timeoutModule { $script:WgObservedRemoveTimeout }) -eq 420)
    }
} finally {
    & $timeoutModule { Set-Item Function:script:Invoke-WgGit -Value $script:WgTimeoutTestOrig }
}
# 中断移除未自动修复并留下异常登记时，同批立即停止后续工作树移除，防止连环异常。
$cascade1=New-TestTree 'cascade-first'
$cascade2=New-TestTree 'cascade-second'
[void](Set-WgLease $config $cascade1 'cas-owner' 'cas-task-1' 'active')
[void](Set-WgLease $config $cascade1 'cas-owner' 'cas-task-1' 'released')
[void](Set-WgLease $config $cascade2 'cas-owner' 'cas-task-2' 'active')
[void](Set-WgLease $config $cascade2 'cas-owner' 'cas-task-2' 'released')
$casPlan=New-WgPlan $config
$casPlan.Worktrees=@($casPlan.Worktrees|Where-Object { $_.Path -eq $cascade1 -or $_.Path -eq $cascade2 })
$casPlan.FreeBranches=@()
$casPointerBackup=Join-Path $root 'cascade1-git-pointer'
$casModule=Get-Module WorktreeGovernance
& $casModule {
    $script:WgCasOrigGit=(Get-Command Invoke-WgGit).ScriptBlock
    $script:WgCasOrigRepair=(Get-Command Complete-WgInterruptedRemoval).ScriptBlock
    function script:Invoke-WgGit {
        param([string]$Repository,[string[]]$Arguments,[switch]$AllowFailure,[int]$TimeoutSeconds=90)
        if($Arguments.Count -ge 4 -and $Arguments[0] -ceq 'worktree' -and $Arguments[1] -ceq 'remove' -and $Arguments[3] -ieq $script:WgCasFirstPath){
            [IO.File]::Move((Join-Path $script:WgCasFirstPath '.git'), $script:WgCasPointerBackup)
            throw '模拟移除超时中断'
        }
        & $script:WgCasOrigGit -Repository $Repository -Arguments $Arguments -AllowFailure:$AllowFailure -TimeoutSeconds $TimeoutSeconds
    }
    function script:Complete-WgInterruptedRemoval($Config,$Row,[string]$ReceiptId){ throw '模拟中断修复遇到瞬时故障' }
}
& $casModule { param($p,$b) $script:WgCasFirstPath=$p; $script:WgCasPointerBackup=$b } $cascade1 $casPointerBackup
try {
    $casReceipts=@(Invoke-WgExecute $config $casPlan)
    Check '中断移除残留异常登记时立即中止同批后续树移除，不连环损坏下一棵' {
        Assert-True ($casReceipts.Count -eq 1 -and $casReceipts[0].Path -eq $cascade1 -and $casReceipts[0].Outcome -eq 'failed')
        Assert-True (Test-Path -LiteralPath (Join-Path $cascade2 '.git'))
    }
} finally {
    & $casModule {
        Set-Item Function:script:Invoke-WgGit -Value $script:WgCasOrigGit
        Set-Item Function:script:Complete-WgInterruptedRemoval -Value $script:WgCasOrigRepair
    }
    if(Test-Path -LiteralPath $casPointerBackup){ [IO.File]::Move($casPointerBackup,(Join-Path $cascade1 '.git')) }
}
# Gitea 主仓接入、协议安全校验与已合入 PR 端到端全自动释租/回收回归（本机回环 mock，零外网依赖）。
Check 'Gitea 地址拒绝明文 HTTP、URL 内嵌凭据及子路径/查询串' {
    Assert-Throws { Get-WgGiteaBaseUrl ([pscustomobject]@{ GiteaBaseUrl='http://git.example.com:3443'; GiteaRepository='ACME/TestRepo' }) }
    Assert-Throws { Get-WgGiteaBaseUrl ([pscustomobject]@{ GiteaBaseUrl='https://user:secret@git.example.com:3443'; GiteaRepository='ACME/TestRepo' }) }
    Assert-Throws { Get-WgGiteaBaseUrl ([pscustomobject]@{ GiteaBaseUrl='https://git.example.com:3443/subpath'; GiteaRepository='ACME/TestRepo' }) }
    Assert-Throws { Get-WgGiteaBaseUrl ([pscustomobject]@{ GiteaBaseUrl='https://git.example.com:3443/?a=1'; GiteaRepository='ACME/TestRepo' }) }
    Assert-Throws { Get-WgGiteaRepoSlug ([pscustomobject]@{ GiteaBaseUrl='https://git.example.com:3443'; GiteaRepository='bad/repo/extra' }) }
    Assert-True ((Get-WgGiteaBaseUrl ([pscustomobject]@{ GiteaBaseUrl='https://git.example.com:3443/'; GiteaRepository='acme/demo-platform.git' })) -ceq 'https://git.example.com:3443')
    Assert-True ((Get-WgGiteaRepoSlug ([pscustomobject]@{ GiteaBaseUrl='https://git.example.com:3443/'; GiteaRepository='acme/demo-platform.git' })) -ceq 'acme/demo-platform')
}
Check 'Test-WgWarmupUnmodifiedCopy 仅放行与主仓字节完全一致的预热配置，修改 1 字节即拦截' {
    $wmTree = New-TestTree 'warmup-copy-guard'
    $srcEnv = Join-Path $repo 'web-react/.env.local'
    $dstEnv = Join-Path $wmTree 'web-react/.env.local'
    [IO.File]::WriteAllText($srcEnv, 'NEXT_PUBLIC_API=mock')
    [IO.File]::WriteAllText($dstEnv, 'NEXT_PUBLIC_API=mock')
    try {
        Assert-True (Test-WgWarmupUnmodifiedCopy $config $wmTree 'web-react/.env.local')
        [IO.File]::WriteAllText($dstEnv, 'NEXT_PUBLIC_API=mock2')
        Assert-True (-not (Test-WgWarmupUnmodifiedCopy $config $wmTree 'web-react/.env.local'))
    } finally {
        Remove-Item -LiteralPath $srcEnv -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $dstEnv -Force -ErrorAction SilentlyContinue
        [void](Invoke-WgGit $repo @('worktree', 'remove', '--', $wmTree))
        [void](Invoke-WgGit $repo @('branch', '-D', '--', 'test/warmup-copy-guard'))
    }
}
$giteaAutoTree = New-TestTree 'gitea-auto-merged'
[IO.File]::WriteAllText((Join-Path $giteaAutoTree 'gitea-auto.txt'), 'auto-merged-work')
[void](Invoke-WgGit $giteaAutoTree @('add', 'gitea-auto.txt'))
[void](Invoke-WgGit $giteaAutoTree @('commit', '-m', 'Gitea 自动释租源提交'))
$giteaAutoHead = (Invoke-WgGit $giteaAutoTree @('rev-parse', 'HEAD')).Output.Trim()
[void](Test-Git @('merge', '--squash', 'test/gitea-auto-merged'))
[void](Test-Git @('commit', '-m', 'squash: Gitea PR #101'))
$giteaAutoMergeSha = Test-Git @('rev-parse', 'HEAD')

$giteaDirtyTree = New-TestTree 'gitea-dirty-merged'
[IO.File]::WriteAllText((Join-Path $giteaDirtyTree 'gitea-dirty.txt'), 'dirty-merged-work')
[void](Invoke-WgGit $giteaDirtyTree @('add', 'gitea-dirty.txt'))
[void](Invoke-WgGit $giteaDirtyTree @('commit', '-m', 'Gitea 脏树源提交'))
$giteaDirtyHead = (Invoke-WgGit $giteaDirtyTree @('rev-parse', 'HEAD')).Output.Trim()
[void](Test-Git @('merge', '--squash', 'test/gitea-dirty-merged'))
[void](Test-Git @('commit', '-m', 'squash: Gitea PR #102'))
$giteaDirtyMergeSha = Test-Git @('rev-parse', 'HEAD')
[IO.File]::WriteAllText((Join-Path $giteaDirtyTree 'uncommitted-note.txt'), 'keep-me')

$giteaAdvTree = New-TestTree 'gitea-advanced-after-merge'
[IO.File]::WriteAllText((Join-Path $giteaAdvTree 'gitea-adv-1.txt'), 'adv-work-1')
[void](Invoke-WgGit $giteaAdvTree @('add', 'gitea-adv-1.txt'))
[void](Invoke-WgGit $giteaAdvTree @('commit', '-m', 'Gitea 已合提交'))
$giteaAdvMergedHead = (Invoke-WgGit $giteaAdvTree @('rev-parse', 'HEAD')).Output.Trim()
[void](Test-Git @('merge', '--squash', 'test/gitea-advanced-after-merge'))
[void](Test-Git @('commit', '-m', 'squash: Gitea PR #103'))
$giteaAdvMergeSha = Test-Git @('rev-parse', 'HEAD')
[IO.File]::WriteAllText((Join-Path $giteaAdvTree 'gitea-adv-2.txt'), 'adv-work-2')
[void](Invoke-WgGit $giteaAdvTree @('add', 'gitea-adv-2.txt'))
[void](Invoke-WgGit $giteaAdvTree @('commit', '-m', '合入后新增本地提交'))

$giteaClosedTree = New-TestTree 'gitea-closed-not-merged'
[IO.File]::WriteAllText((Join-Path $giteaClosedTree 'gitea-closed.txt'), 'closed-unmerged')
[void](Invoke-WgGit $giteaClosedTree @('add', 'gitea-closed.txt'))
[void](Invoke-WgGit $giteaClosedTree @('commit', '-m', '仅关闭未合入提交'))
$giteaClosedHead = (Invoke-WgGit $giteaClosedTree @('rev-parse', 'HEAD')).Output.Trim()

$giteaOpenTree = New-TestTree 'gitea-still-open'
[IO.File]::WriteAllText((Join-Path $giteaOpenTree 'gitea-open.txt'), 'open-pr-work')
[void](Invoke-WgGit $giteaOpenTree @('add', 'gitea-open.txt'))
[void](Invoke-WgGit $giteaOpenTree @('commit', '-m', '在途开放 PR 提交'))
$giteaOpenHead = (Invoke-WgGit $giteaOpenTree @('rev-parse', 'HEAD')).Output.Trim()

# 同分支既有已合并 PR 又开了新开放 PR、目标分支非 master、锁定树、未知 ignored、合入后重新 Start 五类负向现场
$giteaMergedAndOpenTree = New-TestTree 'gitea-merged-and-open'
[IO.File]::WriteAllText((Join-Path $giteaMergedAndOpenTree 'mao.txt'), 'mao')
[void](Invoke-WgGit $giteaMergedAndOpenTree @('add', 'mao.txt'))
[void](Invoke-WgGit $giteaMergedAndOpenTree @('commit', '-m', '已合并又有新开放PR'))
$giteaMaoHead = (Invoke-WgGit $giteaMergedAndOpenTree @('rev-parse', 'HEAD')).Output.Trim()
[void](Test-Git @('merge', '--squash', 'test/gitea-merged-and-open'))
[void](Test-Git @('commit', '-m', 'squash: Gitea PR #105'))
$giteaMaoMergeSha = Test-Git @('rev-parse', 'HEAD')

$giteaWrongBaseTree = New-TestTree 'gitea-wrong-base'
[IO.File]::WriteAllText((Join-Path $giteaWrongBaseTree 'wb.txt'), 'wb')
[void](Invoke-WgGit $giteaWrongBaseTree @('add', 'wb.txt'))
[void](Invoke-WgGit $giteaWrongBaseTree @('commit', '-m', '合入非master分支'))
$giteaWbHead = (Invoke-WgGit $giteaWrongBaseTree @('rev-parse', 'HEAD')).Output.Trim()
[void](Test-Git @('merge', '--squash', 'test/gitea-wrong-base'))
[void](Test-Git @('commit', '-m', 'squash: Gitea PR #106'))
$giteaWbMergeSha = Test-Git @('rev-parse', 'HEAD')

$giteaLockedTree = New-TestTree 'gitea-locked-merged'
[IO.File]::WriteAllText((Join-Path $giteaLockedTree 'lk.txt'), 'lk')
[void](Invoke-WgGit $giteaLockedTree @('add', 'lk.txt'))
[void](Invoke-WgGit $giteaLockedTree @('commit', '-m', '锁定已合入'))
$giteaLkHead = (Invoke-WgGit $giteaLockedTree @('rev-parse', 'HEAD')).Output.Trim()
[void](Test-Git @('merge', '--squash', 'test/gitea-locked-merged'))
[void](Test-Git @('commit', '-m', 'squash: Gitea PR #107'))
$giteaLkMergeSha = Test-Git @('rev-parse', 'HEAD')
[void](Test-Git @('worktree', 'lock', '--reason', '测试保护锁', $giteaLockedTree))

$giteaSecretTree = New-TestTree 'gitea-secret-merged'
[IO.File]::WriteAllText((Join-Path $giteaSecretTree 'sec.txt'), 'sec')
[void](Invoke-WgGit $giteaSecretTree @('add', 'sec.txt'))
[void](Invoke-WgGit $giteaSecretTree @('commit', '-m', '含本地配置已合入'))
$giteaSecHead = (Invoke-WgGit $giteaSecretTree @('rev-parse', 'HEAD')).Output.Trim()
[void](Test-Git @('merge', '--squash', 'test/gitea-secret-merged'))
[void](Test-Git @('commit', '-m', 'squash: Gitea PR #108'))
$giteaSecMergeSha = Test-Git @('rev-parse', 'HEAD')
[IO.File]::WriteAllText((Join-Path $giteaSecretTree 'local.secret'), 'local-only-secret')

$giteaRestartedTree = New-TestTree 'gitea-restarted-after-merge'
[IO.File]::WriteAllText((Join-Path $giteaRestartedTree 'rs.txt'), 'rs')
[void](Invoke-WgGit $giteaRestartedTree @('add', 'rs.txt'))
[void](Invoke-WgGit $giteaRestartedTree @('commit', '-m', '合入后重激活'))
$giteaRsHead = (Invoke-WgGit $giteaRestartedTree @('rev-parse', 'HEAD')).Output.Trim()
[void](Test-Git @('merge', '--squash', 'test/gitea-restarted-after-merge'))
[void](Test-Git @('commit', '-m', 'squash: Gitea PR #109'))
$giteaRsMergeSha = Test-Git @('rev-parse', 'HEAD')

# Gitea 合并并自动删除源分支后（head.ref 变为 refs/pull/<n>/head，原始分支名留在 head.label）的正向自动释租 + 跨 fork 冒充负向保护
$giteaDeletedSrcTree = New-TestTree 'gitea-deleted-source'
[IO.File]::WriteAllText((Join-Path $giteaDeletedSrcTree 'delsrc.txt'), 'delsrc')
[void](Invoke-WgGit $giteaDeletedSrcTree @('add', 'delsrc.txt'))
[void](Invoke-WgGit $giteaDeletedSrcTree @('commit', '-m', 'Gitea 删源分支自动释租'))
$giteaDelSrcHead = (Invoke-WgGit $giteaDeletedSrcTree @('rev-parse', 'HEAD')).Output.Trim()
[void](Test-Git @('merge', '--squash', 'test/gitea-deleted-source'))
[void](Test-Git @('commit', '-m', 'squash: Gitea PR #110'))
$giteaDelSrcMergeSha = Test-Git @('rev-parse', 'HEAD')

$giteaForkGuardTree = New-TestTree 'gitea-fork-guard'
[IO.File]::WriteAllText((Join-Path $giteaForkGuardTree 'fork.txt'), 'fork')
[void](Invoke-WgGit $giteaForkGuardTree @('add', 'fork.txt'))
[void](Invoke-WgGit $giteaForkGuardTree @('commit', '-m', '异属主 fork 防冒充'))
$giteaForkHead = (Invoke-WgGit $giteaForkGuardTree @('rev-parse', 'HEAD')).Output.Trim()
[void](Test-Git @('merge', '--squash', 'test/gitea-fork-guard'))
[void](Test-Git @('commit', '-m', 'squash: Gitea PR #111'))
$giteaForkMergeSha = Test-Git @('rev-parse', 'HEAD')

[void](Test-Git @('push', 'origin', 'master'))
$giteaFreshTree = New-TestTree 'gitea-fresh-zero-commit'

$leaseBeforeMerge = [DateTimeOffset]::UtcNow.AddMinutes(-10).ToString('o')
$mergedTimeUtc = [DateTimeOffset]::UtcNow.AddMinutes(-2).ToString('o')
$leaseAfterMerge = [DateTimeOffset]::UtcNow.AddMinutes(1).ToString('o')
function Set-TestLeaseAt([string]$TreePath, [string]$TaskId, [string]$UpdatedAtIso) {
    $l = Set-WgLease $config $TreePath 'gitea-owner' $TaskId 'active'
    $l.UpdatedAt = $UpdatedAtIso
    Write-WgJson (Get-WgLeasePath $config $TreePath) $l
}
Set-TestLeaseAt $giteaAutoTree 'gitea-task-auto' $leaseBeforeMerge
Set-TestLeaseAt $giteaDirtyTree 'gitea-task-dirty' $leaseBeforeMerge
Set-TestLeaseAt $giteaAdvTree 'gitea-task-adv' $leaseBeforeMerge
Set-TestLeaseAt $giteaClosedTree 'gitea-task-closed' $leaseBeforeMerge
Set-TestLeaseAt $giteaOpenTree 'gitea-task-open' $leaseBeforeMerge
Set-TestLeaseAt $giteaFreshTree 'gitea-task-fresh' $leaseBeforeMerge
Set-TestLeaseAt $giteaMergedAndOpenTree 'gitea-task-mao' $leaseBeforeMerge
Set-TestLeaseAt $giteaWrongBaseTree 'gitea-task-wb' $leaseBeforeMerge
Set-TestLeaseAt $giteaLockedTree 'gitea-task-lk' $leaseBeforeMerge
Set-TestLeaseAt $giteaSecretTree 'gitea-task-sec' $leaseBeforeMerge
Set-TestLeaseAt $giteaRestartedTree 'gitea-task-rs' $leaseAfterMerge
Set-TestLeaseAt $giteaDeletedSrcTree 'gitea-task-delsrc' $leaseBeforeMerge
Set-TestLeaseAt $giteaForkGuardTree 'gitea-task-fork' $leaseBeforeMerge
[void](Invoke-WgGit $giteaOpenTree @('push', 'origin', 'test/gitea-still-open'))

Check 'Set-WgLease 传入 ExpectedHead/ExpectedBranch 不符时拒绝写租约（消除 TOCTOU）' {
    Assert-Throws { Set-WgLease $config $giteaAutoTree 'gitea-owner' 'gitea-task-auto' 'released' -ExpectedBranch 'test/gitea-auto-merged' -ExpectedHead ('0' * 40) }
    Assert-Throws { Set-WgLease $config $giteaAutoTree 'gitea-owner' 'gitea-task-auto' 'released' -ExpectedBranch 'test/wrong-branch' -ExpectedHead $giteaAutoHead }
    Assert-True ((Get-WgLease $config $giteaAutoTree).State -ceq 'active')
}

$giteaTokenSecret = 'mock-gitea-pat-SECRET-987654'
$giteaTokenFile = Join-Path $root 'gitea-mock-token.txt'
[IO.File]::WriteAllText($giteaTokenFile, $giteaTokenSecret, [Text.UTF8Encoding]::new($false))
$giteaOpenPayload = @(
    [ordered]@{
        number = 201; state = 'open'; merged = $false; merge_commit_sha = $null; merged_at = $null
        base = [ordered]@{ ref = 'master' }
        head = [ordered]@{ ref = 'test/gitea-still-open'; sha = $giteaOpenHead }
    }
    [ordered]@{
        number = 202; state = 'open'; merged = $false; merge_commit_sha = $null; merged_at = $null
        base = [ordered]@{ ref = 'master' }
        head = [ordered]@{ ref = 'test/gitea-merged-and-open'; sha = $giteaMaoHead }
    }
) | ConvertTo-Json -Depth 6 -AsArray
$giteaClosedPayload = @(
    [ordered]@{
        number = 101; state = 'closed'; merged = $true; merge_commit_sha = $giteaAutoMergeSha; merged_at = $mergedTimeUtc
        base = [ordered]@{ ref = 'master' }; head = [ordered]@{ ref = 'test/gitea-auto-merged'; sha = $giteaAutoHead }
    }
    [ordered]@{
        number = 102; state = 'closed'; merged = $true; merge_commit_sha = $giteaDirtyMergeSha; merged_at = $mergedTimeUtc
        base = [ordered]@{ ref = 'master' }; head = [ordered]@{ ref = 'test/gitea-dirty-merged'; sha = $giteaDirtyHead }
    }
    [ordered]@{
        number = 103; state = 'closed'; merged = $true; merge_commit_sha = $giteaAdvMergeSha; merged_at = $mergedTimeUtc
        base = [ordered]@{ ref = 'master' }; head = [ordered]@{ ref = 'test/gitea-advanced-after-merge'; sha = $giteaAdvMergedHead }
    }
    [ordered]@{
        number = 104; state = 'closed'; merged = $false; merge_commit_sha = $null; merged_at = $null
        base = [ordered]@{ ref = 'master' }; head = [ordered]@{ ref = 'test/gitea-closed-not-merged'; sha = $giteaClosedHead }
    }
    [ordered]@{
        number = 105; state = 'closed'; merged = $true; merge_commit_sha = $giteaMaoMergeSha; merged_at = $mergedTimeUtc
        base = [ordered]@{ ref = 'master' }; head = [ordered]@{ ref = 'test/gitea-merged-and-open'; sha = $giteaMaoHead }
    }
    [ordered]@{
        number = 106; state = 'closed'; merged = $true; merge_commit_sha = $giteaWbMergeSha; merged_at = $mergedTimeUtc
        base = [ordered]@{ ref = 'release' }; head = [ordered]@{ ref = 'test/gitea-wrong-base'; sha = $giteaWbHead }
    }
    [ordered]@{
        number = 107; state = 'closed'; merged = $true; merge_commit_sha = $giteaLkMergeSha; merged_at = $mergedTimeUtc
        base = [ordered]@{ ref = 'master' }; head = [ordered]@{ ref = 'test/gitea-locked-merged'; sha = $giteaLkHead }
    }
    [ordered]@{
        number = 108; state = 'closed'; merged = $true; merge_commit_sha = $giteaSecMergeSha; merged_at = $mergedTimeUtc
        base = [ordered]@{ ref = 'master' }; head = [ordered]@{ ref = 'test/gitea-secret-merged'; sha = $giteaSecHead }
    }
    [ordered]@{
        number = 109; state = 'closed'; merged = $true; merge_commit_sha = $giteaRsMergeSha; merged_at = $mergedTimeUtc
        base = [ordered]@{ ref = 'master' }; head = [ordered]@{ ref = 'test/gitea-restarted-after-merge'; sha = $giteaRsHead }
    }
    [ordered]@{
        number = 110; state = 'closed'; merged = $true; merge_commit_sha = $giteaDelSrcMergeSha; merged_at = $mergedTimeUtc
        base = [ordered]@{ ref = 'master' }; head = [ordered]@{ ref = 'refs/pull/110/head'; label = 'test/gitea-deleted-source'; sha = $giteaDelSrcHead }
    }
    [ordered]@{
        number = 111; state = 'closed'; merged = $true; merge_commit_sha = $giteaForkMergeSha; merged_at = $mergedTimeUtc
        base = [ordered]@{ ref = 'master' }; head = [ordered]@{ ref = 'refs/pull/111/head'; label = 'evilfork:test/gitea-fork-guard'; sha = $giteaForkHead }
    }
) | ConvertTo-Json -Depth 6 -AsArray
$giteaOpenFile = Join-Path $root 'gitea-mock-open.json'
$giteaClosedFile = Join-Path $root 'gitea-mock-closed.json'
[IO.File]::WriteAllText($giteaOpenFile, $giteaOpenPayload, [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText($giteaClosedFile, $giteaClosedPayload, [Text.UTF8Encoding]::new($false))

$tcpProbe = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$tcpProbe.Start()
$mockPort = ([System.Net.IPEndPoint]$tcpProbe.LocalEndpoint).Port
$tcpProbe.Stop()

$mockServerScript = @'
param([int]$Port, [string]$ExpectedToken, [string]$OpenFile, [string]$ClosedFile)
$openJson = [IO.File]::ReadAllText($OpenFile, [Text.Encoding]::UTF8)
$closedJson = [IO.File]::ReadAllText($ClosedFile, [Text.Encoding]::UTF8)
$openCount = ($openJson | ConvertFrom-Json -NoEnumerate).Count
$closedCount = ($closedJson | ConvertFrom-Json -NoEnumerate).Count
$listener = [System.Net.HttpListener]::new()
$listener.Prefixes.Add("http://127.0.0.1:$Port/")
$listener.Start()
try {
    while ($listener.IsListening) {
        $ctx = $listener.GetContext()
        try {
            $auth = $ctx.Request.Headers['Authorization']
            $qs = $ctx.Request.QueryString
            $path = $ctx.Request.Url.AbsolutePath
            if ($auth -cne "token $ExpectedToken") {
                $ctx.Response.StatusCode = 401
                $bytes = [Text.Encoding]::UTF8.GetBytes(('{"message":"SENSITIVE_BODY_LEAK_GUARD ' + $ExpectedToken + '"}'))
            } elseif ($path -ceq '/api/v1/repos/ACME/BadEmpty/pulls') {
                $ctx.Response.StatusCode = 200
                $bytes = [byte[]]@()
            } elseif ($path -ceq '/api/v1/repos/ACME/BadObject/pulls') {
                $ctx.Response.StatusCode = 200
                $bytes = [Text.Encoding]::UTF8.GetBytes('{"error":"not_an_array"}')
            } elseif ($path -ceq '/api/v1/repos/ACME/BadRedirect/pulls') {
                $ctx.Response.StatusCode = 302
                $ctx.Response.Headers['Location'] = "http://127.0.0.1:$Port/api/v1/repos/ACME/TestRepo/pulls?state=open&page=1"
                $bytes = [Text.Encoding]::UTF8.GetBytes('redirect')
            } elseif ($path -ceq '/api/v1/repos/ACME/BadTruncated/pulls') {
                $ctx.Response.StatusCode = 200
                $ctx.Response.Headers['X-Total-Count'] = '99'
                $bytes = [Text.Encoding]::UTF8.GetBytes($(if ($qs['page'] -eq '1') { $openJson } else { '[]' }))
            } elseif ($path -ceq '/api/v1/repos/ACME/TestRepo/pulls' -and $qs['state'] -ceq 'open') {
                $ctx.Response.StatusCode = 200
                $ctx.Response.Headers['X-Total-Count'] = "$openCount"
                $bytes = [Text.Encoding]::UTF8.GetBytes($(if ($qs['page'] -eq '1') { $openJson } else { '[]' }))
            } elseif ($path -ceq '/api/v1/repos/ACME/TestRepo/pulls' -and $qs['state'] -ceq 'closed') {
                $ctx.Response.StatusCode = 200
                $ctx.Response.Headers['X-Total-Count'] = "$closedCount"
                $bytes = [Text.Encoding]::UTF8.GetBytes($(if ($qs['page'] -eq '1') { $closedJson } else { '[]' }))
            } else {
                $ctx.Response.StatusCode = 404
                $bytes = [Text.Encoding]::UTF8.GetBytes('{"message":"not found"}')
            }
            $ctx.Response.ContentType = 'application/json'
            $ctx.Response.ContentLength64 = $bytes.Length
            if ($bytes.Length -gt 0) { $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length) }
        } finally { $ctx.Response.Close() }
    }
} catch {} finally { $listener.Stop(); $listener.Close() }
'@
$mockServerFile = Join-Path $root 'gitea-mock-server.ps1'
[IO.File]::WriteAllText($mockServerFile, $mockServerScript, [Text.UTF8Encoding]::new($false))
$mockProc = Start-Process pwsh -ArgumentList @(
    '-NoProfile', '-NonInteractive', '-File', $mockServerFile,
    '-Port', "$mockPort",
    '-ExpectedToken', $giteaTokenSecret,
    '-OpenFile', $giteaOpenFile,
    '-ClosedFile', $giteaClosedFile
) -WindowStyle Hidden -PassThru
$mockReady = $false
for ($wait = 0; $wait -lt 40; $wait++) {
    try {
        $probeClient = [System.Net.Sockets.TcpClient]::new()
        $probeClient.Connect('127.0.0.1', $mockPort)
        $probeClient.Dispose()
        $mockReady = $true
        break
    } catch { Start-Sleep -Milliseconds 100 }
}
if (-not $mockReady) { throw '隔离 Gitea mock server 未就绪，中止测试。' }
try {
    $giteaConfig = $config | ConvertTo-Json -Depth 12 | ConvertFrom-Json
    $giteaConfig.GitHubRepository = ''
    $giteaConfig | Add-Member GiteaBaseUrl "http://127.0.0.1:$mockPort" -Force
    $giteaConfig | Add-Member GiteaRepository 'ACME/TestRepo' -Force
    $giteaConfig | Add-Member GiteaTokenFile $giteaTokenFile -Force
    $giteaConfig | Add-Member AutoReleaseMergedPr $true -Force
    $giteaConfig | Add-Member AllowInsecureLoopbackGiteaForTests $true -Force
    $giteaConfigFile = Join-Path $root 'gitea-cli-config.json'
    Write-WgJson $giteaConfigFile $giteaConfig

    Check 'Gitea 异常响应（空体/非数组JSON/302重定向/X-Total-Count截断/401脱敏）全部 fail-closed 且精确命中预期错误与零令牌泄露' {
        $expectedErrs = [ordered]@{
            'ACME/BadEmpty'     = '返回空响应体'
            'ACME/BadObject'    = '非 JSON 数组'
            'ACME/BadRedirect'  = 'HTTP 302'
            'ACME/BadTruncated' = '结果可能截断'
        }
        foreach ($badSlug in $expectedErrs.Keys) {
            $badCfg = $giteaConfig | ConvertTo-Json -Depth 12 | ConvertFrom-Json
            $badCfg.GiteaRepository = $badSlug
            $caught = ''
            try { [void](Get-WgOpenPullRequests $badCfg) } catch { $caught = $_.Exception.Message }
            Assert-True ($caught -match $expectedErrs[$badSlug])
        }
        $badTokFile = Join-Path $root 'gitea-bad-token.txt'
        [IO.File]::WriteAllText($badTokFile, 'wrong-token-000', [Text.UTF8Encoding]::new($false))
        $badTokCfg = $giteaConfig | ConvertTo-Json -Depth 12 | ConvertFrom-Json
        $badTokCfg.GiteaTokenFile = $badTokFile
        $badTokCfgFile = Join-Path $root 'gitea-bad-tok-config.json'
        Write-WgJson $badTokCfgFile $badTokCfg
        $failRun = Invoke-WgProcess pwsh @('-NoProfile', '-File', $entry, '-ConfigPath', $badTokCfgFile, '-Action', 'Plan') $repo -AllowFailure
        $healthRaw = [IO.File]::ReadAllText((Join-Path $config.StateRoot 'health.json'))
        Assert-True ($failRun.Code -ne 0)
        Assert-True ($healthRaw -match 'HTTP 401')
        Assert-True (-not $failRun.Error.Contains($giteaTokenSecret) -and -not $failRun.Error.Contains('SENSITIVE_BODY_LEAK_GUARD'))
        Assert-True (-not $healthRaw.Contains($giteaTokenSecret) -and -not $healthRaw.Contains('SENSITIVE_BODY_LEAK_GUARD'))
    }

    Check 'Gitea 已合并 PR 查询在 0 命中时严守 StrictMode 返回空数组不抛异常' {
        Assert-True (@(Get-WgGiteaMergedPullRequests $giteaConfig 'test/non-existent-branch').Count -eq 0)
    }

    Check 'Gitea 只读 Plan 与纯 Execute 均不改写活跃租约，并精准识别开放 PR 在途短支' {
        $planOut = Invoke-WgProcess pwsh @('-NoProfile', '-File', $entry, '-ConfigPath', $giteaConfigFile, '-Action', 'Plan', '-Refresh') $repo
        Assert-True ($planOut.Code -eq 0)
        $latest = Get-Content -LiteralPath (Join-Path $config.StateRoot 'latest-plan.json') -Raw | ConvertFrom-Json
        $openRemote = @($latest.RemoteBranches | Where-Object Branch -CEQ 'test/gitea-still-open')
        Assert-True ($openRemote.Count -eq 1 -and $openRemote[0].Classification -ceq 'owned-inflight')
        Assert-True ((Get-WgLease $giteaConfig $giteaAutoTree).State -ceq 'active')
        $execPlan = $latest | ConvertTo-Json -Depth 12 | ConvertFrom-Json
        $execPlan.Worktrees = @($execPlan.Worktrees | Where-Object Path -EQ $giteaAutoTree)
        $execPlan.FreeBranches = @()
        [void](Invoke-WgExecute $giteaConfig $execPlan)
        Assert-True ((Get-WgLease $giteaConfig $giteaAutoTree).State -ceq 'active' -and (Test-Path -LiteralPath $giteaAutoTree))
    }

    Check '关闭 AutoReleaseMergedPr、观察期内、或全仓存在异常登记时均严格禁止自动释租' {
        $offCfg = $giteaConfig | ConvertTo-Json -Depth 12 | ConvertFrom-Json
        $offCfg.AutoReleaseMergedPr = $false
        $offCfgFile = Join-Path $root 'gitea-off-config.json'
        Write-WgJson $offCfgFile $offCfg
        [void](Invoke-WgProcess pwsh @('-NoProfile', '-File', $entry, '-ConfigPath', $offCfgFile, '-Action', 'Run') $repo)
        Assert-True ((Get-WgLease $giteaConfig $giteaAutoTree).State -ceq 'active' -and (Test-Path -LiteralPath $giteaAutoTree))

        $obsCfg = $giteaConfig | ConvertTo-Json -Depth 12 | ConvertFrom-Json
        $obsCfg.ObserveUntil = [DateTimeOffset]::Now.AddDays(3).ToString('o')
        $obsCfgFile = Join-Path $root 'gitea-obs-config.json'
        Write-WgJson $obsCfgFile $obsCfg
        [void](Invoke-WgProcess pwsh @('-NoProfile', '-File', $entry, '-ConfigPath', $obsCfgFile, '-Action', 'Run') $repo)
        Assert-True ((Get-WgLease $giteaConfig $giteaAutoTree).State -ceq 'active' -and (Test-Path -LiteralPath $giteaAutoTree))

        $invPointer = Join-Path $giteaFreshTree '.git'
        $invBackup = Join-Path $root 'gitea-invalid-pointer'
        [IO.File]::Move($invPointer, $invBackup)
        try {
            $invRun = Invoke-WgProcess pwsh @('-NoProfile', '-File', $entry, '-ConfigPath', $giteaConfigFile, '-Action', 'Run') $repo -AllowFailure
            Assert-True ((Get-WgLease $giteaConfig $giteaAutoTree).State -ceq 'active' -and (Test-Path -LiteralPath $giteaAutoTree))
        } finally { [IO.File]::Move($invBackup, $invPointer) }
    }

    Check 'Gitea PR 合入（含自动删源分支 head.label 还原）后 Run 自动释租并同轮完成增量恢复包保全与工作树/分支回收，同时严格保护全部 11 类负向现场' {
        $recBefore = @(Get-ChildItem -LiteralPath (Join-Path $config.StateRoot 'recovery') -Filter '*.json' -File -ErrorAction SilentlyContinue | ForEach-Object Name)
        $runOut = Invoke-WgProcess pwsh @('-NoProfile', '-File', $entry, '-ConfigPath', $giteaConfigFile, '-Action', 'Run') $repo
        Assert-True ($runOut.Code -eq 0)
        $autoLease = Get-WgLease $giteaConfig $giteaAutoTree
        Assert-True ($autoLease.State -ceq 'released')
        Assert-True ($autoLease.AutoReleasedBy -ceq 'merged-pr')
        Assert-True ($autoLease.AutoReleaseEvidence -ceq "pr#101:$giteaAutoHead")
        Assert-True (-not (Test-Path -LiteralPath $giteaAutoTree))
        Assert-True ((Invoke-WgGit $repo @('show-ref', '--verify', '--quiet', 'refs/heads/test/gitea-auto-merged') -AllowFailure).Code -eq 1)
        $newRec = @(Get-ChildItem -LiteralPath (Join-Path $config.StateRoot 'recovery') -Filter '*.json' -File | Where-Object { $recBefore -notcontains $_.Name } | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json } | Where-Object { $_.Branch -ceq 'test/gitea-auto-merged' -and $_.Head -ceq $giteaAutoHead })
        Assert-True ($newRec.Count -eq 1 -and $newRec[0].Bundle -and (Test-Path -LiteralPath $newRec[0].Bundle))
        [void](Invoke-WgGit $repo @('bundle', 'verify', $newRec[0].Bundle))

        # Gitea 合并并自动删除源分支（head.ref = refs/pull/110/head, head.label = test/gitea-deleted-source）同样全自动释租回收
        $delSrcLease = Get-WgLease $giteaConfig $giteaDeletedSrcTree
        Assert-True ($delSrcLease.State -ceq 'released')
        Assert-True ($delSrcLease.AutoReleasedBy -ceq 'merged-pr')
        Assert-True ($delSrcLease.AutoReleaseEvidence -ceq "pr#110:$giteaDelSrcHead")
        Assert-True (-not (Test-Path -LiteralPath $giteaDeletedSrcTree))
        Assert-True ((Invoke-WgGit $repo @('show-ref', '--verify', '--quiet', 'refs/heads/test/gitea-deleted-source') -AllowFailure).Code -eq 1)

        foreach ($kept in @($giteaFreshTree, $giteaDirtyTree, $giteaAdvTree, $giteaClosedTree, $giteaOpenTree, $giteaMergedAndOpenTree, $giteaWrongBaseTree, $giteaLockedTree, $giteaSecretTree, $giteaRestartedTree, $giteaForkGuardTree)) {
            Assert-True (Test-Path -LiteralPath $kept)
            Assert-True ((Get-WgLease $giteaConfig $kept).State -ceq 'active')
        }
    }

    Check '自动释租阶段发生单树异常时绝不假绿，health.json 如实记录 failed' {
        $errPlan = New-WgPlan $giteaConfig
        $errHealth = Save-WgReport $giteaConfig $errPlan @() @([pscustomobject]@{ Outcome='auto-release-error'; Detail='隔离故障注入' })
        Assert-True ($errHealth.ScanStatus -ceq 'failed' -and $errHealth.ExecutionStatus -ceq 'failed' -and $errHealth.LastScanError -match '自动释租失败 1 项')
    }
    Check 'Gitea merged_at 为 DateTime(Utc) 时保留 Z 时区偏移，防止 8 小时内合入 PR 自动释租误阻塞' {
        $fakePr = [pscustomobject]@{
            number = 999
            head = [pscustomobject]@{ ref = 'codex/tz-check'; label = 'codex/tz-check'; sha = ('a' * 40) }
            base = [pscustomobject]@{ ref = 'master' }
            merged = $true
            merge_commit_sha = ('b' * 40)
            merged_at = [DateTime]::new(2026, 11, 30, 1, 42, 10, [DateTimeKind]::Utc)
        }
        $conv = Convert-WgGiteaPullRequestRow $fakePr 'ACME'
        Assert-True ($null -ne $conv -and $conv.mergedAt -match 'Z$')
        $parsed = [DateTimeOffset]::Parse($conv.mergedAt)
        Assert-True ($parsed -eq [DateTimeOffset]::new(2026, 11, 30, 1, 42, 10, [TimeSpan]::Zero))
    }
} finally {
    if ($mockProc -and -not $mockProc.HasExited) {
        try { Stop-Process -Id $mockProc.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
    [void](Test-Git @('worktree', 'unlock', $giteaLockedTree))
}
$results | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $root 'results.json') -Encoding utf8
Write-Output ("全部通过：{0} 项；隔离证据目录：{1}" -f $results.Count,$root)
