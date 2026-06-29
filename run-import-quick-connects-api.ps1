param(
  [string]$SourceFile = "$PSScriptRoot\quick-connects-export.json",
  [string]$Url = "https://sft-hope.my.connect.aws/transfer-dests/",
  [string]$InstanceId = "0e45bb21-638e-4a99-8c2b-c126ed083148",
  [int]$Skip = 0,
  [int]$Limit = 0,
  [switch]$FreshProfile
)

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here

if (-not (Test-Path "node_modules\playwright")) {
  Write-Host "First-time setup: installing Playwright..."
  npm install
  npx playwright install chromium
}

$args = @("import-quick-connects-api.js", "--source-file=$SourceFile", "--url=$Url", "--instance-id=$InstanceId")
if ($Skip -gt 0) { $args += "--skip=$Skip" }
if ($Limit -gt 0) { $args += "--limit=$Limit" }
if ($FreshProfile) { $args += "--fresh-profile" }

node @args
