# Copies the browser script to your clipboard — paste into DevTools Console (Ctrl+V)
$path = Join-Path $PSScriptRoot "download-prompts-browser.js"
Get-Content $path -Raw | Set-Clipboard
Write-Host "Copied to clipboard."
Write-Host "1. Open Amazon Connect -> Prompts"
Write-Host "2. F12 -> Console"
Write-Host "3. If Chrome says 'allow pasting', type: allow pasting"
Write-Host "4. Ctrl+V then Enter"
Write-Host ""
Write-Host "Do NOT type the file path in the console."
