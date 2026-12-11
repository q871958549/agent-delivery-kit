<#
.SYNOPSIS
  Render-install dsh-kit into a temp directory and assert the result is clean.
#>
[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$KitRoot = Split-Path $PSScriptRoot -Parent
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("dsh-kit-test-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
try {
  $out = & pwsh -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'install.ps1') `
    -TargetRoot $tmp `
    -RepoRoot 'C:/example/repo' `
    -GovernanceRoot 'C:/example/governance' `
    -ResourceStateRoot 'C:/example/resource-state' `
    -ToolsRoot 'C:/example/tools' `
    -PlatformName 'ExamplePlatform' `
    -GiteaTokenFile '~/.config/gitea/token' `
    -ConfigFile (Join-Path $tmp 'nonexistent.json') `
    -Force -AsJson
  if ($LASTEXITCODE -ne 0) { throw "install.ps1 exited $LASTEXITCODE" }
  $json = ($out | Out-String) | ConvertFrom-Json
  if (-not $json.ok) { throw 'install.ps1 reported not ok' }
  $files = Get-ChildItem -LiteralPath $tmp -Recurse -Filter 'SKILL.md'
  if ($files.Count -ne 6) { throw "expected 6 skills, got $($files.Count)" }
  foreach ($f in $files) {
    $text = Get-Content -LiteralPath $f.FullName -Raw -Encoding UTF8
    if ($text -match '\{\{[A-Z0-9_]+\}\}') { throw "unresolved placeholder in $($f.FullName)" }
    if ($text -notmatch '^---') { throw "missing front matter in $($f.FullName)" }
  }
  $checkOut = & pwsh -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'install.ps1') `
    -TargetRoot $tmp `
    -RepoRoot 'C:/example/repo' -GovernanceRoot 'C:/example/governance' -PlatformName 'ExamplePlatform' -GiteaTokenFile '~/.config/gitea/token' `
    -ResourceStateRoot 'C:/example/resource-state' -ToolsRoot 'C:/example/tools' `
    -ConfigFile (Join-Path $tmp 'nonexistent.json') -Check -AsJson
  if ($LASTEXITCODE -ne 0) { throw "drift check after install exited $LASTEXITCODE" }
  Write-Output "OK dsh-kit install render ($($files.Count) skills)"
} finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
