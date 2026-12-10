#Requires -Version 7.0
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$installer = Join-Path $PSScriptRoot 'install.ps1'
$tmpRoot = Join-Path ([IO.Path]::GetTempPath()) ('agy-kit-install-test-' + [Guid]::NewGuid().ToString('N'))

function Assert-True {
  param([bool]$Cond, [string]$Message)
  if (-not $Cond) { throw "Assertion failed: $Message" }
}

try {
  $target = Join-Path $tmpRoot 'agy-config'
  $cfgFile = Join-Path $tmpRoot 'local.env.json'

  # 1. Dry-run must make zero filesystem mutations
  $dryJson = & $installer -Profile personal -TargetRoot $target -ConfigFile $cfgFile -DryRun -AsJson | ConvertFrom-Json
  Assert-True ($dryJson.dryRun -eq $true) 'dryRun flag expected'
  Assert-True (-not (Test-Path -LiteralPath $target)) 'DryRun must not create target directory'
  Assert-True (-not (Test-Path -LiteralPath $cfgFile)) 'DryRun must not create config file'

  # 2. Fresh personal install
  $instJson = & $installer -Profile personal -TargetRoot $target -ConfigFile $cfgFile -AsJson | ConvertFrom-Json
  Assert-True ($instJson.counts.created -gt 0) 'Fresh install should create files'
  Assert-True (Test-Path -LiteralPath (Join-Path $target 'plugins\antigravity-kit\hooks.json')) 'hooks.json installed'
  Assert-True (Test-Path -LiteralPath (Join-Path $target 'plugins\antigravity-kit\rules\communication-style.md')) 'communication-style.md installed'
  Assert-True (Test-Path -LiteralPath $cfgFile) 'local.env.json created'

  # 3. Check alignment immediately passes with exit code 0
  $chkJson = & $installer -Profile personal -TargetRoot $target -ConfigFile $cfgFile -Check -AsJson | ConvertFrom-Json
  Assert-True ($LASTEXITCODE -eq 0) "Check should exit 0 after clean install, got $LASTEXITCODE"
  Assert-True ($chkJson.status -eq 'aligned') 'Status should be aligned'

  # 4. Simulate drift in one rule file -> Check must fail (exit 2) and report drift
  $rulePath = Join-Path $target 'plugins\antigravity-kit\rules\quota-and-routing.md'
  Add-Content -LiteralPath $rulePath -Value "`n# drifted line"
  $driftOut = & $installer -Profile personal -TargetRoot $target -ConfigFile $cfgFile -Check -AsJson
  $driftExit = $LASTEXITCODE
  $driftJson = $driftOut | ConvertFrom-Json
  Assert-True ($driftExit -eq 2) "Check on drifted file should exit 2, got $driftExit"
  Assert-True ($driftJson.counts.drifted -eq 1) 'Expected 1 drifted file'

  # 5. Force re-sync creates timestamped backup and restores alignment
  $forceJson = & $installer -Profile personal -TargetRoot $target -ConfigFile $cfgFile -Force -AsJson | ConvertFrom-Json
  Assert-True ($forceJson.counts.updated -eq 1) 'Force should update 1 drifted file'
  $backupRoot = Join-Path $target '.antigravity-kit-backups'
  Assert-True (Test-Path -LiteralPath $backupRoot) 'Backup folder created on -Force update'
  $recheck = & $installer -Profile personal -TargetRoot $target -ConfigFile $cfgFile -Check -AsJson | ConvertFrom-Json
  Assert-True ($LASTEXITCODE -eq 0 -and $recheck.status -eq 'aligned') 'Re-check after -Force should pass'

  # 6. ConfigOnly enterprise mode only initializes/verifies local.env.json without touching plugins dir
  $entTarget = Join-Path $tmpRoot 'ent-config'
  $entCfg = Join-Path $tmpRoot 'ent.local.env.json'
  $entJson = & $installer -Profile enterprise -TargetRoot $entTarget -ConfigFile $entCfg -ConfigOnly -AsJson | ConvertFrom-Json
  Assert-True ($entJson.counts.total -eq 0) 'ConfigOnly should skip file copy plan'
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $entTarget 'plugins'))) 'ConfigOnly must not create plugins dir'
  $entParsed = Get-Content -LiteralPath $entCfg -Raw | ConvertFrom-Json
  Assert-True ($entParsed.profile -eq 'enterprise' -and $entParsed.externalOffload.enabled -eq $true) 'Enterprise config initialized'

  # 7. -Update -SkipPull auto-heals drifted files, creates backup, and re-verifies alignment
  Add-Content -LiteralPath $rulePath -Value "`n# another drift before update"
  $updJson = & $installer -Profile personal -TargetRoot $target -ConfigFile $cfgFile -Update -SkipPull -AsJson | ConvertFrom-Json
  Assert-True ($LASTEXITCODE -eq 0) "Update should exit 0, got $LASTEXITCODE"
  Assert-True ($updJson.status -eq 'aligned') 'Update status should be aligned'
  Assert-True ($updJson.counts.updated -eq 1) 'Update should overwrite 1 drifted file'
  Assert-True ($null -ne $updJson.update -and $updJson.update.verifiedAligned -eq $true -and $updJson.update.pulled -eq $false) 'Update summary should report verifiedAligned=true and pulled=false'

  # 8. kitVersion matches packages/antigravity-kit/package.json dynamically
  $kitPkgPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'package.json'
  $expectedVer = [string]((Get-Content -LiteralPath $kitPkgPath -Raw | ConvertFrom-Json).version)
  Assert-True ($chkJson.kitVersion -eq $expectedVer) "Expected dynamic kitVersion '$expectedVer', got '$($chkJson.kitVersion)'"

  Write-Output 'antigravity-kit installer contract tests PASSED (8/8).'
} finally {
  if (Test-Path -LiteralPath $tmpRoot) {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -Confirm:$false
  }
}
