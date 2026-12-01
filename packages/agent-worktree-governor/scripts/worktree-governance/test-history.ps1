# 由隔离 harness 调用；沿用其临时仓库、断言及证据，不访问业务或 GitHub。
$wgModule=Get-Module WorktreeGovernance
& $wgModule {
    $script:WgTestOriginalGit=(Get-Command Invoke-WgGit).ScriptBlock
    $script:WgTestFormatCalls=0
    function script:Invoke-WgGit {
        param([string]$Repository,[string[]]$Arguments,[switch]$AllowFailure)
        if($Arguments[0] -ceq 'check-ref-format'){$script:WgTestFormatCalls++}
        & $script:WgTestOriginalGit -Repository $Repository -Arguments $Arguments -AllowFailure:$AllowFailure
    }
}
try {
    Check '字面分支格式复用纯语法结果，不反复启动Git子进程' {
        Assert-WgLiteralBranch $config 'test/format-cache-probe'
        Assert-WgLiteralBranch $config 'test/format-cache-probe'
        Assert-True ((& $wgModule {$script:WgTestFormatCalls}) -eq 1)
    }
    Check '无效格式不缓存为成功，reflog表达式不能作为字面授权' {
        Assert-Throws {Assert-WgLiteralBranch $config 'test/invalid..probe'}
        Assert-Throws {Assert-WgLiteralBranch $config 'test/invalid..probe'}
        Assert-Throws {Assert-WgLiteralBranch $config '@{-1}'}
        Assert-True ((& $wgModule {$script:WgTestFormatCalls}) -eq 3)
    }
} finally {
    & $wgModule {Set-Item Function:script:Invoke-WgGit -Value $script:WgTestOriginalGit}
}
$historyTree = New-TestTree 'history-authorized'
$historyHead = (Invoke-WgGit $historyTree @('rev-parse','HEAD')).Output.Trim()
$grantFile = Join-Path $root 'history-authorization.json'
$grant = [pscustomobject]@{SchemaVersion=1;Approved=$true;DeletionPerformed=$false;ObserveUntil='2000-01-01T00:00:00+08:00';LegacyMergedWorktrees=[pscustomobject]@{Scope=@([pscustomobject]@{Path=$historyTree;Branch='test/history-authorized';ExpectedHead=$historyHead;OwnerState='unclaimed'})}}
function Set-TestGrant {
    Write-WgJson $grantFile $grant
    $config | Add-Member LegacyAuthorizationPath $grantFile -Force
    $config | Add-Member LegacyAuthorizationSha256 (Get-FileHash -LiteralPath $grantFile -Algorithm SHA256).Hash -Force
}
Set-TestGrant
Check '明确历史授权无需伪造owner释放即可成为候选' { $r=Get-TestRow $historyTree; Assert-True ($r.Candidate -and $r.State -eq 'legacy-authorized'); Assert-True (-not (Get-WgLease $config $historyTree)) }
& $wgModule {
    $script:WgTestOriginalOpenPr=(Get-Command Get-WgOpenPullRequests).ScriptBlock
    $script:WgTestOpenPrCalls=0
    $script:WgTestOpenPrRows=@()
    function script:Get-WgOpenPullRequests($Config){$script:WgTestOpenPrCalls++;return $script:WgTestOpenPrRows}
}
try {
    $snapshotPlan=New-WgPlan $config
    Check '一轮只读规划仅查询一次开放PR' {Assert-True ((& $wgModule {$script:WgTestOpenPrCalls}) -eq 1)}
    & $wgModule {$script:WgTestOpenPrRows=@([pscustomobject]@{headRefName='test/history-authorized'})}
    Check '规划后新出现开放PR时执行仍实时阻止删除' {
        $snapshotPlan.Worktrees=@($snapshotPlan.Worktrees|Where-Object Path -EQ $historyTree)
        $snapshotPlan.FreeBranches=@()
        $r=@(Invoke-WgExecute $config $snapshotPlan)
        Assert-True ($r.Count -eq 1 -and $r[0].Outcome -eq 'skipped')
        Assert-True (Test-Path -LiteralPath $historyTree)
        Assert-True ((& $wgModule {$script:WgTestOpenPrCalls}) -gt 1)
    }
} finally {
    & $wgModule {Set-Item Function:script:Get-WgOpenPullRequests -Value $script:WgTestOriginalOpenPr}
}
$historyPlan=New-WgPlan $config
Check '历史授权不能缩短观察期' {
    $config.ObserveUntil=[DateTimeOffset]::Now.AddDays(7).ToString('o')
    Assert-Throws { Get-WgLegacyAuthorization $config }
    Assert-Throws { Invoke-WgExecute $config $historyPlan }
    $config.ObserveUntil='2000-01-01T00:00:00+08:00'
}
Check '文件改变即使仍有授权也不回收' {
    [IO.File]::WriteAllText((Join-Path $historyTree 'unmerged.txt'),'保全我')
    Assert-True (-not (Get-TestRow $historyTree).Candidate)
    # 仅删除本断言刚创建的隔离临时文件。
    Remove-Item -LiteralPath (Join-Path $historyTree 'unmerged.txt')
}
Check '重新active优先于历史授权且不被扫描器释放' {
    [void](Set-WgLease $config $historyTree 'actual-owner' 'actual-task' 'active')
    Assert-True (-not (Get-TestRow $historyTree).Candidate)
    Assert-True ((Get-WgLease $config $historyTree).State -eq 'active')
    Remove-Item -LiteralPath (Get-WgLeasePath $config $historyTree)
}
Check 'SHA不匹配不能复用批准' {
    $grant.LegacyMergedWorktrees.Scope[0].ExpectedHead='1'*40; Set-TestGrant
    Assert-True (-not (Get-TestRow $historyTree).Candidate)
    $grant.LegacyMergedWorktrees.Scope[0].ExpectedHead=$historyHead; Set-TestGrant
}
Check '授权文件被改写但未重新明确固定hash时拒绝' {
    [IO.File]::AppendAllText($grantFile,' ')
    Assert-Throws { Get-WgLegacyAuthorization $config }
    Set-TestGrant
}
Check '重复路径授权拒绝' {
    $savedRows=$grant.LegacyMergedWorktrees.Scope
    $grant.LegacyMergedWorktrees.Scope=@($savedRows)+@($savedRows); Set-TestGrant
    Assert-Throws { Get-WgLegacyAuthorization $config }
    $grant.LegacyMergedWorktrees.Scope=$savedRows; Set-TestGrant
}
Check 'managed范围外路径不因授权而进入git回收' {
    $grant.LegacyMergedWorktrees.Scope[0].Path=Join-Path (Split-Path $root -Parent) 'managed-test'
    Set-TestGrant; Assert-Throws { Get-WgLegacyAuthorization $config }
    $grant.LegacyMergedWorktrees.Scope[0].Path=$historyTree; Set-TestGrant
}
Check '锁定工作树在授权后仍受保护' {
    [void](Test-Git @('worktree','lock',$historyTree))
    Assert-True (-not (Get-TestRow $historyTree).Candidate)
    [void](Test-Git @('worktree','unlock',$historyTree))
}
Check '授权变化使既有执行计划失效' {
    $grant.ObserveUntil='2000-01-02T00:00:00+08:00'; Set-TestGrant
    Assert-Throws { Invoke-WgExecute $config $historyPlan }
    $grant.ObserveUntil='2000-01-01T00:00:00+08:00'; Set-TestGrant
}
Check '明确授权历史对象经真实Git安全回收且恢复回执保留' {
    $p=New-WgPlan $config
    $receipts=@(Invoke-WgExecute $config $p)
    $r=@($receipts|Where-Object Path -EQ $historyTree)
    Assert-True ($r.Count -eq 1 -and $r[0].Outcome -eq 'removed-worktree-and-branch')
    Assert-True (-not (Test-Path -LiteralPath $historyTree))
}
$config.PSObject.Properties.Remove('LegacyAuthorizationPath')
$config.PSObject.Properties.Remove('LegacyAuthorizationSha256')
$remoteRow=[pscustomobject]@{Branch='test/inflight';Head=$historyHead}
$remoteOwner=[pscustomobject]@{Branch=$remoteRow.Branch;Path=$repo;Owner='owner';TaskId='task';State='active'}
$remoteTree=[pscustomobject]@{Branch=$remoteRow.Branch;Path=$repo}
$openPr=[pscustomobject]@{headRefName=$remoteRow.Branch;headRefOid=$historyHead;baseRefName='master'}
Check '精确PR及唯一真实任务归属的在途短支不算积压' { Assert-True ((Get-WgRemoteClassification $config $remoteRow @($remoteOwner) @($remoteTree) @($openPr)) -eq 'owned-inflight') }
Check '仅有active或旧PR提交不能豁免远端积压' {
    Assert-True ((Get-WgRemoteClassification $config $remoteRow @($remoteOwner) @($remoteTree) @()) -eq 'action-required')
    $openPr.headRefOid='1'*40
    Assert-True ((Get-WgRemoteClassification $config $remoteRow @($remoteOwner) @($remoteTree) @($openPr)) -eq 'action-required')
    $openPr.headRefOid=$historyHead
}
Check '未知owner与重复登记不能伪装真实在途' {
    Assert-True ((Get-WgRemoteClassification $config $remoteRow @() @($remoteTree) @($openPr)) -eq 'action-required')
    Assert-True ((Get-WgRemoteClassification $config $remoteRow @($remoteOwner,$remoteOwner) @($remoteTree) @($openPr)) -eq 'action-required')
}
Check '默认master不受短支积压判定影响' { Assert-True ((Get-WgRemoteClassification $config ([pscustomobject]@{Branch='master';Head=$historyHead}) @() @() @()) -eq 'default') }
Check 'PR状态变化但分支和SHA相同仍触发实质变化' {
    $p=New-WgPlan $config
    $p.RemoteBranches=@([pscustomobject]@{Branch='test/inflight';Head=$historyHead;Classification='owned-inflight'})
    [void](Save-WgReport $config $p)
    $p.RemoteBranches[0].Classification='action-required'
    $h=Save-WgReport $config $p
    Assert-True $h.MeaningfulChange
    Assert-True ($h.RemoteBranchBacklog -eq 1 -and $h.OwnedInFlightRemoteBranches -eq 0)
}
Check '超期指标只计仍存在现场，成功回收后的租约不再算欠账' {
    $before=(New-WgPlan $config).ReleasedOver72Hours
    $ageTree=New-TestTree 'release-age'
    [void](Set-WgLease $config $ageTree 'age-owner' 'age-task' 'active')
    $ageLease=Set-WgLease $config $ageTree 'age-owner' 'age-task' 'released'
    $ageLease.UpdatedAt=[DateTimeOffset]::Now.AddHours(-80).ToString('o')
    Write-WgJson (Get-WgLeasePath $config $ageTree) $ageLease
    $p=New-WgPlan $config
    Assert-True ($p.ReleasedOver72Hours -eq $before+1)
    $p.Worktrees=@($p.Worktrees|Where-Object Path -EQ $ageTree); $p.FreeBranches=@()
    $r=@(Invoke-WgExecute $config $p)
    Assert-True ($r[0].Outcome -eq 'removed-worktree-and-branch')
    Assert-True ((New-WgPlan $config).ReleasedOver72Hours -eq $before)
    Assert-True ([bool](Get-WgLease $config $ageTree))
}
