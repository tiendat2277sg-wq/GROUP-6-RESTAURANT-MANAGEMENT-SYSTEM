param([string]$PendingMail, [string]$Sender, [switch]$UseDialog)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)
try {
  if (-not $Sender) { $Sender = Read-Host 'Dia chi Gmail dung de GUI ma OTP' }
  $env:FUKU_SENDER = $Sender.Trim()
  if ($env:FUKU_SENDER -notmatch '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$') { throw 'Dia chi email khong hop le.' }
  if ($UseDialog) {
    Add-Type -AssemblyName System.Windows.Forms
    $dialog = New-Object System.Windows.Forms.Form
    $dialog.Text = 'FUKU - Kết nối Gmail gửi mã'
    $dialog.ClientSize = New-Object Drawing.Size(470,150)
    $dialog.StartPosition = 'CenterScreen'
    $dialog.TopMost = $true
    $label = New-Object Windows.Forms.Label
    $label.SetBounds(15,12,440,44)
    $label.Text = "Gmail gửi thư: $Sender" + [Environment]::NewLine + 'Dán mật khẩu ứng dụng 16 ký tự vào ô bên dưới.'
    $box = New-Object Windows.Forms.TextBox
    $box.SetBounds(15,62,440,30)
    $box.UseSystemPasswordChar = $true
    $ok = New-Object Windows.Forms.Button
    $ok.SetBounds(305,105,150,30)
    $ok.Text = 'Kết nối Gmail'
    $ok.DialogResult = 'OK'
    $dialog.Controls.AddRange(@($label,$box,$ok))
    $dialog.AcceptButton = $ok
    $dialog.ActiveControl = $box
    if ($dialog.ShowDialog() -ne 'OK') { return }
    $env:FUKU_APP_PASS = $box.Text -replace '\s',''
    $box.Clear()
    $dialog.Dispose()
  } else {
    $secure = Read-Host 'Mat khau ung dung Google (16 ky tu)' -AsSecureString
    $env:FUKU_APP_PASS = ([Net.NetworkCredential]::new('', $secure).Password -replace '\s','')
  }
  if ($env:FUKU_APP_PASS -notmatch '^[a-zA-Z0-9]{16}$') { throw 'Can mat khau ung dung 16 ky tu.' }
  & .\runtime\node.exe scripts/configure-gmail.mjs
  if ($LASTEXITCODE -ne 0) { throw 'Chua luu cau hinh. Kiem tra tai khoan, mat khau ung dung va ket noi Gmail.' }
  Remove-Item Env:FUKU_APP_PASS
  $node = (Resolve-Path runtime/node.exe).Path
  $listener = Get-NetTCPConnection -LocalPort 5001 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
    if ($proc.ExecutablePath -ne $node -or $proc.CommandLine -notmatch 'backend[/\\]src[/\\]index\.js"?$') { throw 'Can khoi dong lai backend FUKU thu cong.' }
    Stop-Process -Id $proc.ProcessId -Force
    Wait-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue
  }
  & "$PSScriptRoot/open-local.ps1" -NoBrowser
  if ($PendingMail -and (Test-Path -LiteralPath $PendingMail)) {
    $recipient = (Get-Content -Raw -LiteralPath $PendingMail | ConvertFrom-Json).to
    $result = Invoke-RestMethod http://127.0.0.1:5001/api/auth/resend-otp -Method Post -ContentType application/json -Body (@{email=$recipient} | ConvertTo-Json)
    if ($result.delivery -ne 'email') { throw 'Chua gui qua Gmail. Kiem tra lai cau hinh.' }
    Write-Host 'Gmail da nhan thu de chuyen den tai khoan dang cho xac minh.'
  }
  Write-Host 'Da cau hinh xong.'
} catch { Write-Host $_.Exception.Message -ForegroundColor Red }
finally { Remove-Item Env:FUKU_APP_PASS -ErrorAction SilentlyContinue; Read-Host 'Nhan Enter de dong' | Out-Null }
