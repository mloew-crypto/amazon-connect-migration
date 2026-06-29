param(
  [string]$Username,
  [string]$OldUsername,
  [string]$NewUsername,
  [int]$Limit = 0,
  [switch]$DryRun,
  [switch]$FreshProfile,
  [switch]$KeepOpen
)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

if (-not (Test-Path "node_modules\playwright")) {
  Write-Host "First-time setup: installing Playwright..."
  npm install
  npx playwright install chromium
}

$args = @("import-missing-users.js")
if ($Username) { $args += "--username=$Username" }
if ($OldUsername) { $args += "--old-username=$OldUsername" }
if ($NewUsername) { $args += "--new-username=$NewUsername" }
if ($Limit -gt 0) { $args += "--limit=$Limit" }
if ($DryRun) { $args += "--dry-run" }
if ($FreshProfile) { $args += "--fresh-profile" }
if ($KeepOpen) { $args += "--keep-open" }

node @args
