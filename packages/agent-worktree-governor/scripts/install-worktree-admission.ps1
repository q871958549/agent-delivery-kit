#Requires -Version 7.0
[CmdletBinding()]
param(
    [string]$ConfigPath=$(if ($env:WORKTREE_GOVERNANCE_CONFIG) { $env:WORKTREE_GOVERNANCE_CONFIG } else { 'C:/AcmeDev/.local/worktree-governance/AcmePlatform/config.json' }),
    [string]$GiteaBaseUrl='',
    [string]$GiteaRepository=''
)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot 'worktree-governance/WorktreeGovernance.psm1') -Force -DisableNameChecking
$config=Get-Content -LiteralPath $ConfigPath -Raw|ConvertFrom-Json
$lock=Open-WgLock $config
try {
    [void](Invoke-WgGit $config.Repository @('worktree','list'))
    [void](Invoke-WgGit $config.Repository @('branch','-vv'))
    $common=(Invoke-WgGit $config.Repository @('rev-parse','--path-format=absolute','--git-common-dir')).Output.Trim()
    $runtime=Join-Path (Split-Path $ConfigPath -Parent) 'admission'
    $hooks=Join-Path $runtime 'hooks'
    $policyFile=Join-Path $runtime 'policy.json'
    Assert-WgSafeDestination $runtime
    # 查询最终生效值，包含 system/global/worktree；只查 --local 会隐式停用已有全局 hook。
    $current=(Invoke-WgGit $config.Repository @('config','--get','core.hooksPath') -AllowFailure)
    if ($current.Code -notin @(0,1)) {throw '不能查询现有 Git hook 配置。'}
    if ($current.Code -eq 0 -and $current.Output.Trim() -ine $hooks) {throw '已有其他 core.hooksPath，禁止覆盖；先设计兼容安装。'}
    $defaultHooks=Join-Path $common 'hooks'
    if ($current.Code -eq 1 -and (Test-Path -LiteralPath $defaultHooks)) {
        $existing=@(Get-ChildItem -LiteralPath $defaultHooks -File|Where-Object Name -NotLike '*.sample')
        if($existing.Count){throw '共享仓库已有生效 hook，禁止隐式停用。'}
    }
    $node=(Get-Command node -ErrorAction Stop).Source.Replace('\','/')
    $target=Join-Path $runtime 'pre-push.cjs'
    $trees=@(Get-WgTrees $config)
    $prs=@(Get-WgMergedPullRequests $config)
    $policy=if(Test-Path -LiteralPath $policyFile){Get-Content -LiteralPath $policyFile -Raw|ConvertFrom-Json}else{
        [pscustomobject]@{SchemaVersion=1;Mode='registered-new-branches';InstalledAt=[DateTimeOffset]::Now.ToString('o');GitCommonDirectory=$common;StateRoot=$config.StateRoot;GitHubRepository=$config.GitHubRepository;BaseBranch=$config.BaseBranch;RemoteIdentities=@('github:'+ $config.GitHubRepository.ToLowerInvariant());LegacyWorktrees=@($trees|Select-Object Path,Branch);IntegrationPaths=@($trees|Where-Object Branch -CEQ $config.BaseBranch|ForEach-Object Path);RetiredBranches=@();RetiredHeads=@()}
    }
    if($policy.GitCommonDirectory -ine $common -or $policy.StateRoot -ine $config.StateRoot){throw '已有入口策略不属于当前仓库。'}
    $resolvedGiteaUrl = if ($GiteaBaseUrl.Trim()) { $GiteaBaseUrl.Trim().TrimEnd('/') } elseif ($config.PSObject.Properties['GiteaBaseUrl'] -and $config.GiteaBaseUrl) { ([string]$config.GiteaBaseUrl).Trim().TrimEnd('/') } elseif ($policy.PSObject.Properties['GiteaBaseUrl'] -and $policy.GiteaBaseUrl) { ([string]$policy.GiteaBaseUrl).Trim().TrimEnd('/') } else { '' }
    $resolvedGiteaRepo = if ($GiteaRepository.Trim()) { $GiteaRepository.Trim() } elseif ($config.PSObject.Properties['GiteaRepository'] -and $config.GiteaRepository) { ([string]$config.GiteaRepository).Trim() } elseif ($policy.PSObject.Properties['GiteaRepository'] -and $policy.GiteaRepository) { ([string]$policy.GiteaRepository).Trim() } else { '' }
    if ($resolvedGiteaUrl -or $resolvedGiteaRepo) {
        if (-not $resolvedGiteaUrl -or -not $resolvedGiteaRepo) { throw 'GiteaBaseUrl 与 GiteaRepository 必须成对配置。' }
        $giteaUri = [Uri]$resolvedGiteaUrl
        if ($giteaUri.Scheme -ine 'https' -or $giteaUri.UserInfo) { throw 'GiteaBaseUrl 必须为无内嵌凭据的 HTTPS 地址。' }
        if ($resolvedGiteaRepo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$') { throw 'GiteaRepository 必须为 OWNER/REPO 格式。' }
        $giteaIdentity = 'gitea:' + $giteaUri.Authority.ToLowerInvariant() + '/' + $resolvedGiteaRepo.ToLowerInvariant()
        if ($policy.PSObject.Properties['GiteaBaseUrl']) { $policy.GiteaBaseUrl = $resolvedGiteaUrl } else { $policy | Add-Member -NotePropertyName GiteaBaseUrl -NotePropertyValue $resolvedGiteaUrl }
        if ($policy.PSObject.Properties['GiteaRepository']) { $policy.GiteaRepository = $resolvedGiteaRepo } else { $policy | Add-Member -NotePropertyName GiteaRepository -NotePropertyValue $resolvedGiteaRepo }
        $policy.RemoteIdentities = @(@($policy.RemoteIdentities) + @($giteaIdentity) | Sort-Object -Unique)
    }
    # 升级不把后来绕过登记的新树自动补进过渡豁免。
    $policy.RetiredBranches=@(@($policy.RetiredBranches)+@($prs|ForEach-Object headRefName)|Sort-Object -Unique)
    $policy.RetiredHeads=@(@($policy.RetiredHeads)+@($prs|ForEach-Object headRefOid)|Where-Object {$_}|Sort-Object -Unique)
    [void][IO.Directory]::CreateDirectory($hooks)
    Assert-WgNoReparsePoint $hooks
    Assert-WgSafeDestination $target
    $staging=Join-Path $runtime ('.install-'+[guid]::NewGuid().ToString('N'))
    try {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'worktree-governance/pre-push.cjs') -Destination $staging
        [IO.File]::Move($staging,$target,$true)
    } finally {if(Test-Path -LiteralPath $staging){Remove-Item -LiteralPath $staging}}
    Write-WgJson $policyFile $policy
    $ruleFile=Join-Path $runtime 'governance-policy.md'
    Assert-WgSafeDestination $ruleFile
    $ruleSource=Join-Path (Split-Path $PSScriptRoot -Parent) 'docs/worktree-branch-governance.md'
    $ruleText="# 本机治理稳定规则（入口版本 2）`n`n此文件由已验证安装器发布，独立于旧工作树。master 唯一常驻；仅允许有任务归属的在途 PR 短分支，完成即退出。新增远端分支必须登记 active；安装前既有任务只获同名远端更新过渡，不获得创建新名字的豁免。Git hook 是本机防误操作约束，可被本机有权操作者绕过，不替代服务端权限。`n`n"+[IO.File]::ReadAllText($ruleSource)
    $staging=Join-Path $runtime ('.rules-'+[guid]::NewGuid().ToString('N'))
    try{[IO.File]::WriteAllText($staging,$ruleText,[Text.UTF8Encoding]::new($false));[IO.File]::Move($staging,$ruleFile,$true)}finally{if(Test-Path -LiteralPath $staging){Remove-Item -LiteralPath $staging}}
    function Quote-Sh([string]$Value){if($Value -match "['`r`n]"){throw 'hook 路径包含不支持的字符。'}; "'"+$Value.Replace('\','/')+"'"}
    $wrapper="#!/bin/sh`nexec " +(Quote-Sh $node)+' '+(Quote-Sh $target)+' --policy '+(Quote-Sh $policyFile)+' "$@"'+"`n"
    $hook=Join-Path $hooks 'pre-push'
    Assert-WgSafeDestination $hook
    $staging=Join-Path $hooks ('.hook-'+[guid]::NewGuid().ToString('N'))
    try{[IO.File]::WriteAllText($staging,$wrapper,[Text.UTF8Encoding]::new($false));[IO.File]::Move($staging,$hook,$true)}finally{if(Test-Path -LiteralPath $staging){Remove-Item -LiteralPath $staging}}
    # 只用 Git 原生配置接口，不改写 .git 文件。
    [void](Invoke-WgGit $config.Repository @('config','--local','core.hooksPath',$hooks))
    Write-WgJson (Join-Path $runtime 'installation.json') ([pscustomobject]@{At=[DateTimeOffset]::Now.ToString('o');HooksPath=$hooks;Files=@($target,$hook,$policyFile)|ForEach-Object {[pscustomobject]@{Path=$_;SHA256=(Get-FileHash -LiteralPath $_).Hash}}})
    [pscustomobject]@{HooksPath=$hooks;Mode=$policy.Mode;LegacyWorktrees=$policy.LegacyWorktrees.Count;ObserveUntil=$config.ObserveUntil}|ConvertTo-Json
}finally{$lock.Dispose()}
