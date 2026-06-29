param(
  [string]$Url = "https://sft-hope.my.connect.aws/queues",
  [string]$InstanceId = "0e45bb21-638e-4a99-8c2b-c126ed083148",
  [string]$Username,
  [string]$Keep = "englishqueue,spanishqueue",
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

$args = @("disable-queues-except.js")
if ($Url) { $args += "--url=$Url" }
if ($InstanceId) { $args += "--instance-id=$InstanceId" }
if ($Username) { $args += "--username=$Username" }
if ($Keep) { $args += "--keep=$Keep" }
if ($DryRun) { $args += "--dry-run" }
if ($FreshProfile) { $args += "--fresh-profile" }
if ($KeepOpen) { $args += "--keep-open" }

node @args
