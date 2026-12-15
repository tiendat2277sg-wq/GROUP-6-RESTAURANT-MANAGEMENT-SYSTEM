param()
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $root
& "$PSScriptRoot/open-local.ps1" -NoBrowser
if (-not (Test-Path runtime/cloudflared.exe)) {
  Invoke-WebRequest 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile runtime/cloudflared.exe
}
if (-not (Get-NetTCPConnection -LocalPort 5002 -State Listen -ErrorAction SilentlyContinue)) {
  Start-Process -FilePath "$root/runtime/node.exe" -ArgumentList 'scripts/vietqr-gateway.mjs' -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput "$root/local-data/logs/vietqr-gateway.log" -RedirectStandardError "$root/local-data/logs/vietqr-gateway-error.log"
}
$tunnelPath = (Resolve-Path "$root/runtime/cloudflared.exe").Path
$tunnel = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $tunnelPath -and $_.CommandLine -like '*127.0.0.1:5002*' }
if (-not $tunnel) {
  Start-Process -FilePath "$root/runtime/cloudflared.exe" -ArgumentList 'tunnel --url http://127.0.0.1:5002 --no-autoupdate' -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput "$root/local-data/logs/vietqr-tunnel.log" -RedirectStandardError "$root/local-data/logs/vietqr-tunnel-error.log"
}
Write-Host 'Find the HTTPS URL in local-data/logs/vietqr-tunnel-error.log. The URL changes when a new tunnel starts.'
