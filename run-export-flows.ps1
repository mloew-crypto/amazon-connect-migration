param(
  [string]$OutputDir = "$env:USERPROFILE\Downloads\connect-flows",
  [string]$Url,
  [int]$DelayMs = 1500,
  [int]$Limit = 0
)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

if (-not (Test-Path "node_modules\playwright")) {
  Write-Host "First-time setup: installing Playwright..."
  npm install
  npx playwright install chromium
}

$args = @("export-connect-flows.js", $OutputDir)
if ($Url) { $args += "--url=$Url" }
if ($DelayMs -ne 1500) { $args += "--delay-ms=$DelayMs" }
if ($Limit -gt 0) { $args += "--limit=$Limit" }

node @args
