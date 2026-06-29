param(
  [string]$OutputDir = "$env:USERPROFILE\Downloads\connect-prompts"
)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

if (-not (Test-Path "node_modules\playwright")) {
  Write-Host "Installing Playwright..."
  npm install
  npx playwright install chromium
}

node run-playwright-downloads.js $OutputDir
