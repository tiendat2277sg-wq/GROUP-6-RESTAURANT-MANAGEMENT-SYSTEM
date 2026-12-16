# So sanh thuc don: backend C# (localhost:5080) voi backend Node (Vercel). Chi doc, khong sua gi.
$cs   = Invoke-RestMethod "http://localhost:5080/api/public/menu"
$node = Invoke-RestMethod "https://fuku-mu.vercel.app/api/public/menu"
$a = $cs   | ConvertTo-Json -Depth 6 -Compress
$b = $node | ConvertTo-Json -Depth 6 -Compress
Write-Host ("C#  : {0} mon" -f $cs.data.Count)
Write-Host ("Node: {0} mon" -f $node.data.Count)
if ($a -eq $b) { Write-Host "KET QUA: GIONG HET nhau." -ForegroundColor Green }
else {
  Write-Host "KET QUA: KHAC nhau." -ForegroundColor Red
  $n = [Math]::Min($cs.data.Count, $node.data.Count)
  $shown = 0
  for ($i = 0; $i -lt $n -and $shown -lt 3; $i++) {
    $x = $cs.data[$i] | ConvertTo-Json -Compress
    $y = $node.data[$i] | ConvertTo-Json -Compress
    if ($x -ne $y) { Write-Host "Dong $i"; Write-Host "  C#  : $x"; Write-Host "  Node: $y"; $shown++ }
  }
}
