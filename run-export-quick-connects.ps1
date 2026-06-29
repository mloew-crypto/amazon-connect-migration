param(
  [string]$Url = "https://presidiohealthcare.my.connect.aws/transfer-dests/",
  [string]$Username,
  [string]$OutDir = "$PSScriptRoot",
  [switch]$KeepOpen,
  [switch]$FreshProfile
)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

if (-not (Test-Path "node_modules\playwright")) {
  Write-Host "First-time setup: installing Playwright..."
  npm install
  npx playwright install chromium
}

$args = @("export-quick-connects.js", "--url=$Url", "--out-dir=$OutDir")
if ($Username) { $args += "--username=$Username" }
if ($KeepOpen) { $args += "--keep-open" }
if ($FreshProfile) { $args += "--fresh-profile" }

node @args
