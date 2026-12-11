<#
.SYNOPSIS
  Render and install dsh-kit skills into a DeepSeek Harness skills directory.
.DESCRIPTION
  Zero-dependency installer for the DSH skill suite:
  - Reads machine-local roots from ~/.config/dsh-kit/local.env.json
    (repoRoot / governanceRoot / resourceStateRoot / toolsRoot) or explicit parameters.
  - Replaces {{REPO_ROOT}}, {{GOVERNANCE_ROOT}}, {{RESOURCE_STATE_ROOT}}, {{TOOLS_ROOT}}
    placeholders in skills/*/SKILL.md.
  - Copies rendered skills into $TargetRoot (default: ~/.dsh/skills).
  - Supports -DryRun, -Check (SHA256 drift audit), -Force (timestamped backup), -AsJson.
#>
[CmdletBinding()]
param(
  [string]$TargetRoot = '',
  [string]$ConfigFile = '',
  [string]$RepoRoot = '',
  [string]$GovernanceRoot = '',
  [string]$ResourceStateRoot = '',
  [string]$ToolsRoot = '',
  [string]$PlatformName = '',
  [string]$GiteaTokenFile = '',
  [switch]$DryRun,
  [switch]$Check,
  [switch]$Force,
  [switch]$AsJson
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$KitRoot = Split-Path $PSScriptRoot -Parent
$HomeDir = if ($env:USERPROFILE) { $env:USERPROFILE } elseif ($env:HOME) { $env:HOME } else { [Environment]::GetFolderPath('UserProfile') }

if (-not $TargetRoot) { $TargetRoot = Join-Path (Join-Path $HomeDir '.dsh') 'skills' }
if (-not $ConfigFile) { $ConfigFile = Join-Path (Join-Path (Join-Path $HomeDir '.config') 'dsh-kit') 'local.env.json' }

$cfg = @{}
if (Test-Path -LiteralPath $ConfigFile -PathType Leaf) {
  $cfg = Get-Content -LiteralPath $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable
}

function Resolve-Root {
  param([string]$Explicit, [string]$Key, [string]$Label)
  $value = $Explicit
  if (-not $value -and $cfg.ContainsKey($Key)) { $value = [string]$cfg[$Key] }
  if (-not $value) { return $null }
  return $value.Trim().TrimEnd('/').TrimEnd('\\')
}

$resolved = [ordered]@{
  REPO_ROOT             = Resolve-Root -Explicit $RepoRoot -Key 'repoRoot' -Label 'RepoRoot'
  GOVERNANCE_ROOT       = Resolve-Root -Explicit $GovernanceRoot -Key 'governanceRoot' -Label 'GovernanceRoot'
  RESOURCE_STATE_ROOT   = Resolve-Root -Explicit $ResourceStateRoot -Key 'resourceStateRoot' -Label 'ResourceStateRoot'
  TOOLS_ROOT            = Resolve-Root -Explicit $ToolsRoot -Key 'toolsRoot' -Label 'ToolsRoot'
  PLATFORM_NAME         = Resolve-Root -Explicit $PlatformName -Key 'platformName' -Label 'PlatformName'
  GITEA_TOKEN_FILE      = Resolve-Root -Explicit $GiteaTokenFile -Key 'giteaTokenFile' -Label 'GiteaTokenFile'
}

$skillsDir = Join-Path $KitRoot 'skills'
$skillNames = Get-ChildItem -LiteralPath $skillsDir -Directory | Select-Object -ExpandProperty Name | Sort-Object
if (-not $skillNames) { throw "No skills found under $skillsDir" }

$missing = @()
foreach ($skill in $skillNames) {
  $raw = Get-Content -LiteralPath (Join-Path $skillsDir "$skill/SKILL.md") -Raw -Encoding UTF8
  foreach ($token in [regex]::Matches($raw, '\{\{([A-Z0-9_]+)\}\}') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique) {
    if ($resolved.Contains($token) -and -not $resolved[$token]) { $missing += "$token (required by $skill)" }
  }
}
if ($missing.Count -and -not $DryRun) {
  throw ("Missing path config: " + (($missing | Select-Object -Unique) -join ', ') + ". Fill $ConfigFile or pass -RepoRoot/-GovernanceRoot/-ResourceStateRoot/-ToolsRoot/-PlatformName/-GiteaTokenFile.")
}

$plan = @()
foreach ($skill in $skillNames) {
  $raw = Get-Content -LiteralPath (Join-Path $skillsDir "$skill/SKILL.md") -Raw -Encoding UTF8
  $rendered = $raw
  foreach ($token in $resolved.Keys) {
    if ($resolved[$token]) { $rendered = $rendered.Replace('{{' + $token + '}}', $resolved[$token]) }
  }
  $leftover = [regex]::Matches($rendered, '\{\{[A-Z0-9_]+\}\}') | ForEach-Object { $_.Value } | Select-Object -Unique
  $dest = Join-Path (Join-Path $TargetRoot $skill) 'SKILL.md'
  $plan += [pscustomobject]@{
    Skill      = $skill
    Destination = $dest
    Bytes      = [System.Text.Encoding]::UTF8.GetByteCount($rendered)
    Leftover   = if ($leftover) { $leftover -join ',' } else { '' }
    Content    = $rendered
  }
}

$blocked = $plan | Where-Object { $_.Leftover }
if ($blocked) {
  throw ("Unresolved placeholders after render: " + (($blocked | ForEach-Object { "$($_.Skill): $($_.Leftover)" }) -join '; '))
}

function Get-TextSha256 {
  param([string]$Text)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
    return ([System.BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
  } finally { $sha.Dispose() }
}

$results = @()
foreach ($item in $plan) {
  $exists = Test-Path -LiteralPath $item.Destination -PathType Leaf
  $same = $false
  if ($exists) {
    $current = Get-Content -LiteralPath $item.Destination -Raw -Encoding UTF8
    $same = ((Get-TextSha256 -Text $current) -eq (Get-TextSha256 -Text $item.Content))
  }
  $action = if (-not $exists) { 'create' } elseif ($same) { 'unchanged' } elseif ($Check) { 'drift' } else { 'update' }
  $results += [pscustomobject]@{
    skill = $item.Skill
    destination = $item.Destination
    action = $action
    bytes = $item.Bytes
  }
  if ($Check -or $DryRun) { continue }
  if ($same) { continue }
  if ($exists) {
    if (-not $Force) {
      # default behaviour is an explicit update with a timestamped backup
    }
    $backup = "$($item.Destination).bak.$((Get-Date).ToString('yyyyMMdd-HHmmss'))"
    Copy-Item -LiteralPath $item.Destination -Destination $backup -Force
  }
  $parent = Split-Path -Parent $item.Destination
  if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  [System.IO.File]::WriteAllText($item.Destination, $item.Content, (New-Object System.Text.UTF8Encoding($false)))
}

$drift = @($results | Where-Object { $_.action -eq 'drift' })
$exit = 0
if ($Check -and $drift.Count) { $exit = 1 }

if ($AsJson) {
  [pscustomobject]@{ ok = ($exit -eq 0); mode = $(if ($Check) { 'check' } elseif ($DryRun) { 'dry-run' } else { 'install' }); targetRoot = $TargetRoot; skills = $results } | ConvertTo-Json -Depth 5
} else {
  $summary = $results | Group-Object action | ForEach-Object { "$($_.Name)=$($_.Count)" }
  Write-Output ("dsh-kit install mode={0} target={1} skills={2} ({3})" -f $(if ($Check) { 'check' } elseif ($DryRun) { 'dry-run' } else { 'install' }), $TargetRoot, $results.Count, ($summary -join ', '))
  foreach ($row in $results) { Write-Output ("  {0,-28} {1,-10} {2}" -f $row.skill, $row.action, $row.destination) }
  if ($drift.Count) { Write-Output 'DRIFT detected; rerun with -Force to update.' }
}
exit $exit
