#Requires -Version 7.0
<# 兼容旧入口。所有判定委托统一治理器；不再自行扫描、强删、解锁或清远程。 #>
[CmdletBinding()]
param(
    [switch]$Execute,
    [switch]$PruneRemote,
    [switch]$CleanArtifacts,
    [string]$Base = 'master',
    [int]$StaleAfter = 50,
    [int]$ActiveWithinHours = 24,
    [string[]]$ActiveMarker,
    [string[]]$RemoteKeepPrefix,
    [string[]]$KeepPath,
    [string]$ConfigPath = $(if ($env:WORKTREE_GOVERNANCE_CONFIG) { $env:WORKTREE_GOVERNANCE_CONFIG } else { 'C:/AcmeDev/.local/worktree-governance/AcmePlatform/config.json' })
)
$ErrorActionPreference = 'Stop'
if ($PruneRemote -or $CleanArtifacts) { throw '旧式远程清理/直接删产物已停用。请先由任务持有者处理本地文件并 Finish，再由统一治理器回收。' }
foreach ($option in @('KeepPath','ActiveWithinHours','ActiveMarker','RemoteKeepPrefix','StaleAfter')) {
    if ($PSBoundParameters.ContainsKey($option)) { throw "旧参数 -$option 已停用，未执行任何清理；保护目录请用 git worktree lock，归属使用 Start/Finish。" }
}
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
if ($Base -ne $config.BaseBranch) { throw 'Base 与已安装治理配置不一致，禁止临时换基线执行。' }
$entry = Join-Path $PSScriptRoot 'worktree.ps1'
& $entry -Action Plan -ConfigPath $ConfigPath -Refresh
if ($Execute) {
    & $entry -Action Execute -ConfigPath $ConfigPath -PlanPath (Join-Path $config.StateRoot 'latest-plan.json')
}
