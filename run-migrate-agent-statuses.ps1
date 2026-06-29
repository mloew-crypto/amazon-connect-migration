param(
  [string]$OldUrl = "https://hopescholarship.my.connect.aws/agent-states",
  [string]$NewUrl = "https://sft-hope.my.connect.aws/agent-states",
  [int]$Limit = 0,
  [switch]$DryRun,
  [switch]$IncludeDisabled,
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

$args = @("migrate-agent-statuses.js")
if ($OldUrl) { $args += "--old-url=$OldUrl" }
if ($NewUrl) { $args += "--new-url=$NewUrl" }
if ($Limit -gt 0) { $args += "--limit=$Limit" }
if ($DryRun) { $args += "--dry-run" }
if ($IncludeDisabled) { $args += "--include-disabled" }
if ($FreshProfile) { $args += "--fresh-profile" }
if ($KeepOpen) { $args += "--keep-open" }

node @args
