param(
  [string]$Url,
  [int]$DelayMs = 1500
)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

if (-not (Test-Path "node_modules\playwright")) {
  Write-Host "First-time setup: installing Playwright..."
  npm install
  npx playwright install chromium
}

$args = @("run-browser.js")
if ($Url) { $args += $Url }
if ($DelayMs -ne 1500) { $args += "--delay-ms=$DelayMs" }

node @args
