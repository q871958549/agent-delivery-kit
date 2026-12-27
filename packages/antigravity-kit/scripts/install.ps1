<#
.SYNOPSIS
  Install, sync, or audit-drift antigravity-kit across machines (work & personal).
.DESCRIPTION
  Zero-dependency cross-machine installer for antigravity-kit:
  - Installs plugin files (rules, hooks, hooks.json, plugin.json), reusable workflows,
    and optional desktop-launcher MCP plugin into $TargetRoot (default: ~/.gemini/config).
  - Separates public kit files from machine-local overrides (~/.config/antigravity-kit/local.env.json)
    so work-only endpoints/tools never enter the public repository.
  - Supports -DryRun, -Check (SHA256 drift detection), -Update (git pull --ff-only + force sync + re-verify),
    -ConfigOnly (for work machines that already run bespoke internal plugins), -Force (with timestamped backups), and -AsJson.
#>
[CmdletBinding()]
param(
  [ValidateSet('personal', 'enterprise')]
  [string]$Profile = 'personal',
  [string]$TargetRoot = '',
  [string]$ConfigFile = '',
  [bool]$IncludeWorkflows = $true,
  [bool]$IncludeDesktopLauncher = ($IsWindows -or $env:OS -eq 'Windows_NT'),
  [switch]$ConfigOnly,
  [switch]$DryRun,
  [switch]$Check,
  [switch]$Force,
  [switch]$Update,
  [switch]$SkipPull,
  [switch]$AsJson
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$KitRoot = Split-Path $PSScriptRoot -Parent
$RepoRoot = Split-Path (Split-Path $KitRoot -Parent) -Parent
$kitPkgPath = Join-Path $KitRoot 'package.json'
if (-not (Test-Path -LiteralPath $kitPkgPath -PathType Leaf)) {
  throw "Missing package.json under KitRoot: $kitPkgPath"
}
$kitVersion = [string]((Get-Content -LiteralPath $kitPkgPath -Raw -Encoding UTF8 | ConvertFrom-Json).version)
if (-not $kitVersion) {
  throw "Empty version in $kitPkgPath"
}
$HomeDir = if ($env:USERPROFILE) { $env:USERPROFILE } elseif ($env:HOME) { $env:HOME } else { [Environment]::GetFolderPath('UserProfile') }

if (-not $TargetRoot) {
  $TargetRoot = Join-Path (Join-Path $HomeDir '.gemini') 'config'
}
if (-not $ConfigFile) {
  $ConfigFile = Join-Path (Join-Path (Join-Path $HomeDir '.config') 'antigravity-kit') 'local.env.json'
}

function Get-FileSha256 {
  param([string]$FilePath)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $stream = [System.IO.File]::OpenRead($FilePath)
    try {
      $bytes = $sha.ComputeHash($stream)
      return ([System.BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()
    } finally {
      $stream.Dispose()
    }
  } finally {
    $sha.Dispose()
  }
}

function Build-InstallPlan {
  $items = [System.Collections.Generic.List[object]]::new()

  if (-not $ConfigOnly) {
    $pluginDst = Join-Path (Join-Path $TargetRoot 'plugins') 'antigravity-kit'
    $fixedFiles = @('plugin.json', 'hooks.json', 'hooks/lib/config-loader.cjs')
    foreach ($rel in $fixedFiles) {
      $src = Join-Path $KitRoot $rel
      if (Test-Path -LiteralPath $src -PathType Leaf) {
        $items.Add([pscustomobject]@{
          Rel = "plugins/antigravity-kit/$rel"
          Src = $src
          Dst = (Join-Path $pluginDst $rel)
        }) | Out-Null
      }
    }

    foreach ($subDir in @('rules', 'hooks')) {
      $srcDir = Join-Path $KitRoot $subDir
      if (Test-Path -LiteralPath $srcDir -PathType Container) {
        $files = Get-ChildItem -LiteralPath $srcDir -File -ErrorAction SilentlyContinue
        foreach ($f in $files) {
          $rel = "plugins/antigravity-kit/$subDir/$($f.Name)"
          $items.Add([pscustomobject]@{
            Rel = $rel
            Src = $f.FullName
            Dst = (Join-Path (Join-Path $pluginDst $subDir) $f.Name)
          }) | Out-Null
        }
      }
    }

    $skillsSrc = Join-Path $KitRoot 'skills'
    $skillsDst = Join-Path $pluginDst 'skills'
    if (Test-Path -LiteralPath $skillsSrc -PathType Container) {
      $skillFiles = Get-ChildItem -LiteralPath $skillsSrc -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object {
          -not $_.Name.StartsWith('.') -and $_.Name -notmatch '\.(test|spec)\.[cm]?[jt]s$'
        }
      foreach ($f in $skillFiles) {
        $rel = $f.FullName.Substring($skillsSrc.Length).TrimStart('\', '/').Replace('\', '/')
        $items.Add([pscustomobject]@{
          Rel = "plugins/antigravity-kit/skills/$rel"
          Src = $f.FullName
          Dst = (Join-Path $skillsDst $rel)
        }) | Out-Null
      }
    }

    if ($IncludeWorkflows) {
      $wfSrc = Join-Path $KitRoot 'workflows'
      $wfDst = Join-Path $TargetRoot 'workflows'
      if (Test-Path -LiteralPath $wfSrc -PathType Container) {
        $wfFiles = Get-ChildItem -LiteralPath $wfSrc -File -ErrorAction SilentlyContinue
        foreach ($f in $wfFiles) {
          $items.Add([pscustomobject]@{
            Rel = "workflows/$($f.Name)"
            Src = $f.FullName
            Dst = (Join-Path $wfDst $f.Name)
          }) | Out-Null
        }
      }
    }

    if ($IncludeDesktopLauncher) {
      $dlSrc = Join-Path (Join-Path $KitRoot 'plugins') 'desktop-launcher'
      $dlDst = Join-Path (Join-Path $TargetRoot 'plugins') 'desktop-launcher'
      if (Test-Path -LiteralPath $dlSrc -PathType Container) {
        $dlFiles = Get-ChildItem -LiteralPath $dlSrc -Recurse -Depth 3 -File -ErrorAction SilentlyContinue |
          Where-Object {
            $_.FullName -notmatch '__pycache__|\.pyc$|mcp_config\.example\.json$|[\\/]server[\\/]test_'
          }
        foreach ($f in $dlFiles) {
          $rel = $f.FullName.Substring($dlSrc.Length).TrimStart('\', '/').Replace('\', '/')
          $items.Add([pscustomobject]@{
            Rel = "plugins/desktop-launcher/$rel"
            Src = $f.FullName
            Dst = (Join-Path $dlDst $rel)
          }) | Out-Null
        }
      }
    }
  }

  return $items
}

function Ensure-LocalConfig {
  param([switch]$CheckOnly, [switch]$PreviewOnly)
  $examplePath = Join-Path (Join-Path $KitRoot 'config') 'local.env.example.json'
  if (-not (Test-Path -LiteralPath $ConfigFile -PathType Leaf)) {
    if ($CheckOnly) {
      return [ordered]@{ status = 'missing'; path = $ConfigFile }
    }
    if ($PreviewOnly) {
      return [ordered]@{ status = 'would_create'; path = $ConfigFile; profile = $Profile }
    }
    $cfgDir = Split-Path $ConfigFile -Parent
    New-Item -ItemType Directory -Force -Path $cfgDir | Out-Null
    $baseObj = (Get-Content -LiteralPath $examplePath -Raw -Encoding UTF8) | ConvertFrom-Json
    $baseObj.profile = $Profile
    if ($Profile -eq 'enterprise') {
      $baseObj.externalOffload.enabled = $true
    }
    $jsonOut = ($baseObj | ConvertTo-Json -Depth 8) + "`n"
    [System.IO.File]::WriteAllText($ConfigFile, $jsonOut, [System.Text.UTF8Encoding]::new($false))
    return [ordered]@{ status = 'created'; path = $ConfigFile; profile = $Profile }
  }

  try {
    $existing = (Get-Content -LiteralPath $ConfigFile -Raw -Encoding UTF8) | ConvertFrom-Json
    if (-not $existing.profile) {
      return [ordered]@{ status = 'drifted'; path = $ConfigFile; reason = 'missing_profile_field' }
    }
    return [ordered]@{ status = 'aligned'; path = $ConfigFile; profile = [string]$existing.profile }
  } catch {
    return [ordered]@{ status = 'drifted'; path = $ConfigFile; reason = 'invalid_json' }
  }
}

if ($Update -and ($Check -or $DryRun)) {
  throw '-Update cannot be combined with -Check or -DryRun.'
}

$didPull = $false
if ($Update) {
  if (-not $SkipPull -and (Test-Path -LiteralPath (Join-Path $RepoRoot '.git'))) {
    $dirty = @(& git -C $RepoRoot status --porcelain)
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to inspect git working tree in $RepoRoot"
    }
    if ($dirty.Count -gt 0) {
      throw "Refusing to auto-pull: working tree in $RepoRoot has uncommitted changes. Pass -SkipPull or commit/stash changes first."
    }
    & git -C $RepoRoot fetch origin
    if ($LASTEXITCODE -ne 0) {
      throw "git fetch origin failed in $RepoRoot"
    }
    & git -C $RepoRoot pull --ff-only
    if ($LASTEXITCODE -ne 0) {
      throw "git pull --ff-only failed in $RepoRoot"
    }
    $didPull = $true
  }
  $Force = $true
}

$plan = @(Build-InstallPlan)
$backupDir = Join-Path (Join-Path $TargetRoot '.antigravity-kit-backups') (Get-Date -Format 'yyyyMMdd-HHmmss')

$summary = [ordered]@{
  kitVersion = $kitVersion
  profile = $Profile
  configOnly = [bool]$ConfigOnly
  dryRun = [bool]$DryRun
  check = [bool]$Check
  targetRoot = $TargetRoot
  configFile = $ConfigFile
  status = 'aligned'
  counts = [ordered]@{
    total = $plan.Count
    aligned = 0
    created = 0
    updated = 0
    drifted = 0
    missing = 0
    skipped = 0
  }
  configStatus = $null
  driftedFiles = [System.Collections.Generic.List[string]]::new()
  missingFiles = [System.Collections.Generic.List[string]]::new()
  desktopMcpConfig = $null
  update = $null
}

$summary.configStatus = Ensure-LocalConfig -CheckOnly:$Check -PreviewOnly:$DryRun
if ($summary.configStatus.status -in @('missing', 'drifted')) {
  if ($Check) { $summary.status = 'drifted' }
}

foreach ($entry in $plan) {
  $srcHash = Get-FileSha256 -FilePath $entry.Src
  $dstExists = Test-Path -LiteralPath $entry.Dst -PathType Leaf
  if (-not $dstExists) {
    if ($Check) {
      $summary.counts.missing += 1
      $summary.missingFiles.Add($entry.Rel) | Out-Null
      $summary.status = 'drifted'
    } elseif ($DryRun) {
      $summary.counts.created += 1
    } else {
      $parentDir = Split-Path $entry.Dst -Parent
      New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
      Copy-Item -LiteralPath $entry.Src -Destination $entry.Dst -Force
      $summary.counts.created += 1
    }
    continue
  }

  $dstHash = Get-FileSha256 -FilePath $entry.Dst
  if ($srcHash -eq $dstHash) {
    $summary.counts.aligned += 1
    continue
  }

  if ($Check) {
    $summary.counts.drifted += 1
    $summary.driftedFiles.Add($entry.Rel) | Out-Null
    $summary.status = 'drifted'
  } elseif ($DryRun) {
    $summary.counts.updated += 1
  } elseif ($Force) {
    $bkFile = Join-Path $backupDir $entry.Rel
    New-Item -ItemType Directory -Force -Path (Split-Path $bkFile -Parent) | Out-Null
    Copy-Item -LiteralPath $entry.Dst -Destination $bkFile -Force
    Copy-Item -LiteralPath $entry.Src -Destination $entry.Dst -Force
    $summary.counts.updated += 1
  } else {
    $summary.counts.skipped += 1
    $summary.driftedFiles.Add($entry.Rel) | Out-Null
    $summary.status = 'drifted'
  }
}

if (-not $ConfigOnly -and $IncludeDesktopLauncher -and -not $Check) {
  $dlDst = Join-Path (Join-Path $TargetRoot 'plugins') 'desktop-launcher'
  $mcpPath = Join-Path $dlDst 'mcp_config.json'
  if (-not $DryRun) {
    if (-not (Test-Path -LiteralPath $mcpPath -PathType Leaf) -or $Force) {
      $pyCmd = Get-Command python -ErrorAction SilentlyContinue
      $pyBin = if ($pyCmd) { $pyCmd.Source } else { 'python' }
      $serverPy = Join-Path (Join-Path $dlDst 'server') 'desktop_mcp.py'
      $mcpObj = [ordered]@{
        mcpServers = [ordered]@{
          'desktop-launcher' = [ordered]@{
            command = $pyBin
            args = @('-u', $serverPy, '--stdio')
            env = [ordered]@{
              PYTHONUTF8 = '1'
              PYTHONIOENCODING = 'utf-8'
            }
          }
        }
      }
      New-Item -ItemType Directory -Force -Path $dlDst | Out-Null
      if (Test-Path -LiteralPath $mcpPath -PathType Leaf) {
        $bkMcp = Join-Path $backupDir 'plugins/desktop-launcher/mcp_config.json'
        New-Item -ItemType Directory -Force -Path (Split-Path $bkMcp -Parent) | Out-Null
        Copy-Item -LiteralPath $mcpPath -Destination $bkMcp -Force
      }
      [System.IO.File]::WriteAllText($mcpPath, (($mcpObj | ConvertTo-Json -Depth 6) + "`n"), [System.Text.UTF8Encoding]::new($false))
      $summary.desktopMcpConfig = 'written'
    } else {
      $summary.desktopMcpConfig = 'preserved'
    }
  } else {
    $summary.desktopMcpConfig = 'would_configure'
  }
}

if ($Update) {
  $recheckCfg = Ensure-LocalConfig -CheckOnly
  $recheckAligned = ($recheckCfg.status -eq 'aligned')
  foreach ($entry in $plan) {
    if (-not (Test-Path -LiteralPath $entry.Dst -PathType Leaf)) {
      $recheckAligned = $false
      if (-not $summary.missingFiles.Contains($entry.Rel)) {
        $summary.missingFiles.Add($entry.Rel) | Out-Null
      }
      continue
    }
    if ((Get-FileSha256 -FilePath $entry.Src) -ne (Get-FileSha256 -FilePath $entry.Dst)) {
      $recheckAligned = $false
      if (-not $summary.driftedFiles.Contains($entry.Rel)) {
        $summary.driftedFiles.Add($entry.Rel) | Out-Null
      }
    }
  }
  if (-not $recheckAligned) {
    $summary.status = 'drifted'
  }
  $summary.update = [ordered]@{
    enabled = $true
    pulled = $didPull
    verifiedAligned = $recheckAligned
  }
}

if ($AsJson) {
  $summary | ConvertTo-Json -Depth 8
} else {
  Write-Output ("antigravity-kit v{0} | profile={1} | status={2} | target={3}" -f $summary.kitVersion, $summary.profile, $summary.status, $summary.targetRoot)
  Write-Output ("  files: total={0} aligned={1} created={2} updated={3} drifted={4} missing={5} skipped={6}" -f $summary.counts.total, $summary.counts.aligned, $summary.counts.created, $summary.counts.updated, $summary.counts.drifted, $summary.counts.missing, $summary.counts.skipped)
  Write-Output ("  config: {0} ({1})" -f $summary.configStatus.status, $summary.configStatus.path)
  if ($summary.update) {
    Write-Output ("  update: pulled={0} verifiedAligned={1}" -f $summary.update.pulled, $summary.update.verifiedAligned)
  }
  if ($summary.driftedFiles.Count -gt 0) {
    Write-Output ("  drifted: {0}" -f ($summary.driftedFiles -join ', '))
  }
  if ($summary.missingFiles.Count -gt 0) {
    Write-Output ("  missing: {0}" -f ($summary.missingFiles -join ', '))
  }
}

if (($Check -or $Update) -and $summary.status -ne 'aligned') {
  exit 2
}
exit 0
