param(
  [string]$OldUrl = "https://hopescholarship.my.connect.aws/queues",
  [string]$NewUrl = "https://sft-hope.my.connect.aws/queues",
  [string]$Username,
  [string]$OldUsername,
  [string]$NewUsername,
  [string]$DefaultHours = "Office hours",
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

$args = @("migrate-queues.js")
if ($OldUrl) { $args += "--old-url=$OldUrl" }
if ($NewUrl) { $args += "--new-url=$NewUrl" }
if ($Username) { $args += "--username=$Username" }
if ($OldUsername) { $args += "--old-username=$OldUsername" }
if ($NewUsername) { $args += "--new-username=$NewUsername" }
if ($DefaultHours) { $args += "--default-hours=$DefaultHours" }
if ($Limit -gt 0) { $args += "--limit=$Limit" }
if ($DryRun) { $args += "--dry-run" }
if ($ExportOnly) { $args += "--export-only" }
if ($FreshProfile) { $args += "--fresh-profile" }
if ($KeepOpen) { $args += "--keep-open" }

node @args
