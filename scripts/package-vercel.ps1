param([string]$OutputDirectory = (Join-Path $PSScriptRoot '../../../local-packages'))
$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$outputRoot = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $outputRoot | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipPath = Join-Path $outputRoot ('phurai-vercel-source-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.zip')
$files = [Collections.Generic.List[IO.FileInfo]]::new()
foreach ($folder in @('frontend','backend/src','backend/scripts','backend/seeds','scripts','database')) {
  $source = Join-Path $projectRoot $folder
  if (Test-Path -LiteralPath $source) {
    foreach ($file in Get-ChildItem -LiteralPath $source -Recurse -File) {
      $relative = $file.FullName.Substring($projectRoot.Length + 1).Replace('\','/')
      if ($relative -match '(^|/)(node_modules|dist|uploads|local-data|\.git)(/|$)' -or $file.Name -match '^\.env' -or $file.Extension -in @('.log','.bak','.zip','.orig','.rej')) { continue }
      $files.Add($file)
    }
  }
}
foreach ($name in @('package.json','package-lock.json','vercel.json','.vercelignore','.gitignore','.env.vercel.example','VERCEL-DEPLOY.md','PROJECT-INDEX.md','LOCAL-GUIDE.md','WINDOWS-ENVIRONMENT.md','ENVIRONMENT-AUDIT.md')) {
  $files.Add((Get-Item -LiteralPath (Join-Path $projectRoot $name)))
}
$archive = [IO.Compression.ZipFile]::Open($zipPath,[IO.Compression.ZipArchiveMode]::Create)
try {
  foreach ($file in $files) {
    $relative = $file.FullName.Substring($projectRoot.Length + 1).Replace('\','/')
    [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive,$file.FullName,$relative,[IO.Compression.CompressionLevel]::Fastest) | Out-Null
  }
} finally { $archive.Dispose() }
$check = [IO.Compression.ZipFile]::OpenRead($zipPath)
try {
  if ($check.Entries.Count -ne $files.Count) { throw 'Archive count mismatch' }
  $forbidden = @($check.Entries | Where-Object { $_.FullName -match '(^|/)(node_modules|runtime|uploads|local-data|dist)/' -or ($_.Name -match '^\.env' -and $_.Name -ne '.env.vercel.example') })
  if ($forbidden.Count) { throw 'Private/runtime entries found in source archive' }
} finally { $check.Dispose() }
$hash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash
Set-Content -Encoding ascii -LiteralPath ($zipPath + '.sha256') -Value ($hash + '  ' + [IO.Path]::GetFileName($zipPath))
[pscustomobject]@{Archive=$zipPath;Files=$files.Count;Bytes=(Get-Item -LiteralPath $zipPath).Length;SHA256=$hash} | ConvertTo-Json
