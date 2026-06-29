param(
  [string]$SourceFile = "$PSScriptRoot\quick-connects-source.json",
  [string]$NewUrl = "https://sft-hope.my.connect.aws/transfer-dests/",
  [string]$Username,
  [int]$Skip = 0,
  [int]$Limit = 0,
  [switch]$KeepOpen,
  [switch]$FreshProfile,
  [switch]$IncludeIncomplete
)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

if (-not (Test-Path "node_modules\playwright")) {
  Write-Host "First-time setup: installing Playwright..."
  npm install
  npx playwright install chromium
}

$args = @("create-quick-connects-from-file.js", "--source-file=$SourceFile", "--new-url=$NewUrl")
if ($Username) { $args += "--username=$Username" }
if ($Skip -gt 0) { $args += "--skip=$Skip" }
if ($Limit -gt 0) { $args += "--limit=$Limit" }
if ($KeepOpen) { $args += "--keep-open" }
if ($FreshProfile) { $args += "--fresh-profile" }
if ($IncludeIncomplete) { $args += "--include-incomplete" }

node @args
