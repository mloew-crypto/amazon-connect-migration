param(
  [string]$OldUrl,
  [string]$NewUrl,
  [string]$Username,
  [string]$OldUsername,
  [string]$NewUsername,
  [int]$Limit = 0,
  [switch]$DryRun,
  [switch]$ExportOnly,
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

$args = @("migrate-quick-connects.js")
if ($OldUrl) { $args += "--old-url=$OldUrl" }
if ($NewUrl) { $args += "--new-url=$NewUrl" }
if ($Username) { $args += "--username=$Username" }
if ($OldUsername) { $args += "--old-username=$OldUsername" }
if ($NewUsername) { $args += "--new-username=$NewUsername" }
if ($Limit -gt 0) { $args += "--limit=$Limit" }
if ($DryRun) { $args += "--dry-run" }
if ($ExportOnly) { $args += "--export-only" }
if ($FreshProfile) { $args += "--fresh-profile" }
if ($KeepOpen) { $args += "--keep-open" }

node @args
