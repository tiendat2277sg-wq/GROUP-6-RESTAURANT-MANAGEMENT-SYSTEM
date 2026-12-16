# Chay backend C# tren may (cong 5080). Doc bien moi truong tu .env.local va .env o thu muc goc du an.
# Chi doc file tren may ban, khong gui di dau.
$root = Split-Path $PSScriptRoot -Parent
foreach ($name in @(".env.local", ".env")) {
  $f = Join-Path $root $name
  if (-not (Test-Path $f)) { continue }
  Get-Content $f | ForEach-Object {
    $line = $_.Trim()
    if ($line -eq "" -or $line.StartsWith("#")) { return }
    $i = $line.IndexOf("=")
    if ($i -lt 1) { return }
    $k = $line.Substring(0, $i).Trim()
    $v = $line.Substring($i + 1).Trim().Trim('"').Trim("'")
    if (-not [Environment]::GetEnvironmentVariable($k)) { [Environment]::SetEnvironmentVariable($k, $v) }
  }
  Write-Host "Da doc $name"
}
if (-not $env:ReverseProxy__Clusters__node__Destinations__d1__Address) {
  $env:ReverseProxy__Clusters__node__Destinations__d1__Address = "https://fuku-mu.vercel.app/"
}
$env:DOTNET_ROLL_FORWARD = "LatestMajor"   # cho phep chay bang runtime moi hon (vd .NET 10) neu may khong co .NET 8
Set-Location (Join-Path $PSScriptRoot "Fuku.Api")
dotnet run --urls http://localhost:5080
