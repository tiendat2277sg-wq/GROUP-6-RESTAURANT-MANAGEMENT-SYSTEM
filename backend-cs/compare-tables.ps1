# So sanh danh sach ban: C# (localhost:5080) voi Node (Vercel). Chi doc, khong sua gi.
# Neu khong dua -Token, script se hoi email + mat khau tai khoan Staff/Manager. Ban tu go, script chi dung
# de dang nhap vao backend Node roi lay token; mat khau khong duoc luu lai.
param([string]$Token = "", [string]$NodeUrl = "https://fuku-mu.vercel.app")
if (-not $Token) {
  $email = Read-Host "Email tai khoan Staff/Manager/Admin"
  $sec = Read-Host "Mat khau" -AsSecureString
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
  $body = @{ email = $email; password = $plain } | ConvertTo-Json
  $plain = $null
  try { $login = Invoke-RestMethod -Method Post -Uri "$NodeUrl/api/auth/login" -ContentType "application/json" -Body $body }
  catch { Write-Host "Dang nhap that bai: $($_.Exception.Message)" -ForegroundColor Red; exit 1 }
  $body = $null
  if (-not $login.token -or $login.requirePasswordReset) { Write-Host "Tai khoan nay can doi mat khau / OTP, khong dung duoc cho script. Hay dung tai khoan khac." -ForegroundColor Red; exit 1 }
  $Token = $login.token
}
$h = @{ Authorization = "Bearer $Token" }
try { $cs = Invoke-RestMethod "http://localhost:5080/api/staff/tables" -Headers $h }
catch {
  Write-Host "C# tra loi loi: $($_.Exception.Message)" -ForegroundColor Red
  try { $sr = New-Object IO.StreamReader($_.Exception.Response.GetResponseStream()); Write-Host ("Noi dung loi tu C#: " + $sr.ReadToEnd()) -ForegroundColor Yellow } catch {}
  exit 1
}
$node = Invoke-RestMethod "$NodeUrl/api/staff/tables" -Headers $h
Write-Host ("C#  : {0} ban" -f $cs.data.Count)
Write-Host ("Node: {0} ban" -f $node.data.Count)
$a = $cs   | ConvertTo-Json -Depth 6 -Compress
$b = $node | ConvertTo-Json -Depth 6 -Compress
if ($a -eq $b) { Write-Host "KET QUA: GIONG HET nhau." -ForegroundColor Green; exit 0 }
Write-Host "KET QUA: KHAC nhau." -ForegroundColor Red
$n = [Math]::Min($cs.data.Count, $node.data.Count); $shown = 0
for ($i = 0; $i -lt $n -and $shown -lt 5; $i++) {
  $x = $cs.data[$i]; $y = $node.data[$i]
  foreach ($p in $x.PSObject.Properties) {
    $vx = ($p.Value | ConvertTo-Json -Compress); $vy = ($y.($p.Name) | ConvertTo-Json -Compress)
    if ($vx -ne $vy) { Write-Host ("Ban {0} - truong {1}: C#={2}  Node={3}" -f $x.table_number, $p.Name, $vx, $vy); $shown++ }
  }
}
