# 兼容旧周报入口；部署到工作区 _tools，不维护第二套判断。
[CmdletBinding()]
param([int]$BatchSize=15,[int]$MaxAgeDays=14)
$ErrorActionPreference='Stop'
if($PSBoundParameters.Count -gt 0){throw '旧 BatchSize/MaxAgeDays 判据已停用；以任务释放和当前 SHA 为准。'}
$entry=Join-Path $PSScriptRoot 'WorktreeGovernance/worktree.ps1'
if(-not(Test-Path -LiteralPath $entry)){throw '先安装项目 scripts/install-worktree-governance.ps1。'}
& $entry -Action Plan -Refresh
