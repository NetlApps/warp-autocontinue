$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace Win32 -Name NativeMethods -MemberDefinition @'
[DllImport("user32.dll", SetLastError = true)]
public static extern bool DestroyIcon(IntPtr hIcon);
'@

$script:scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:statusFile = Join-Path $script:scriptDir "status.json"
$script:lockFile = Join-Path $script:scriptDir "bot.lock"
$script:logFile = Join-Path $script:scriptDir "bot.log"
$script:stopFlag = Join-Path $script:scriptDir "stop.flag"
$script:pidFile = Join-Path $script:scriptDir "tray.pid"
$script:botScript = Join-Path $script:scriptDir "bot.mjs"
$script:version = "1.2.1"
try {
  $script:version = (Get-Content (Join-Path $script:scriptDir "version.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version
} catch { }

function Find-Node {
  $candidates = @()
  $candidates += (Join-Path $script:scriptDir "runtime\node\node.exe")
  $nodePathFile = Join-Path $script:scriptDir "node-path.txt"
  if (Test-Path $nodePathFile) {
    $candidates += (Get-Content $nodePathFile -Raw -ErrorAction SilentlyContinue).Trim()
  }
  try {
    $candidates += (Get-ItemProperty -Path "HKCU:\Software\WARPAutoContinue" -ErrorAction Stop).NodePath
  } catch { }
  if ($env:ProgramFiles) {
    $candidates += (Join-Path $env:ProgramFiles "nodejs\node.exe")
  }
  if (${env:ProgramFiles(x86)}) {
    $candidates += (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe")
  }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }
  $command = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($command) { return $command.Source }
  return "node.exe"
}

$script:nodeExe = Find-Node

function New-BotIcon {
  $size = 32
  $bmp = New-Object System.Drawing.Bitmap -ArgumentList $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)

  $red = New-Object System.Drawing.SolidBrush -ArgumentList ([System.Drawing.Color]::FromArgb(255, 220, 38, 38))
  $dark = New-Object System.Drawing.Pen -ArgumentList ([System.Drawing.Color]::FromArgb(255, 127, 29, 29)), 2
  $white = New-Object System.Drawing.SolidBrush -ArgumentList ([System.Drawing.Color]::White)
  $font = New-Object System.Drawing.Font -ArgumentList "Segoe UI", 16, ([System.Drawing.FontStyle]::Bold), ([System.Drawing.GraphicsUnit]::Pixel)
  $format = New-Object System.Drawing.StringFormat
  $format.Alignment = [System.Drawing.StringAlignment]::Center
  $format.LineAlignment = [System.Drawing.StringAlignment]::Center

  try {
    $g.FillEllipse($red, 1, 1, 29, 29)
    $g.DrawEllipse($dark, 1, 1, 29, 29)
    $rect = New-Object System.Drawing.RectangleF -ArgumentList 0, 0, 32, 32
    $g.DrawString("W", $font, $white, $rect, $format)
    $script:hIcon = $bmp.GetHicon()
    return [System.Drawing.Icon]::FromHandle($script:hIcon)
  } finally {
    $g.Dispose()
    $bmp.Dispose()
    $red.Dispose()
    $dark.Dispose()
    $white.Dispose()
    $font.Dispose()
    $format.Dispose()
  }
}

$script:hIcon = [IntPtr]::Zero
$script:icon = New-BotIcon
if ($null -eq $script:icon) {
  $script:icon = [System.Drawing.SystemIcons]::Application
}

$script:notify = New-Object System.Windows.Forms.NotifyIcon
$script:notify.Icon = $script:icon
$script:notify.Text = "WARP AutoContinue: запуск..."
$script:notify.Visible = $true
Set-Content -Path $script:pidFile -Value $PID -Encoding ASCII

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$statusItem = $menu.Items.Add("WARP AutoContinue v$($script:version)")
$statusItem.Enabled = $false
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$logItem = $menu.Items.Add("Открыть лог")
$statsItem = $menu.Items.Add("Статистика профилей")
$lastRotationItem = $menu.Items.Add("Последняя ротация")
$folderItem = $menu.Items.Add("Открыть папку")
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$diagnoseItem = $menu.Items.Add("Проверить соединение")
$updateItem = $menu.Items.Add("Проверить обновления")
$rollbackItem = $menu.Items.Add("Откатить обновление")
$stopItem = $menu.Items.Add("Остановить бота")

$logItem.add_Click({
  if (Test-Path $script:logFile) {
    Start-Process -FilePath "notepad.exe" -ArgumentList $script:logFile
  } else {
    [System.Windows.Forms.MessageBox]::Show("Лог пока пуст.", "WARP AutoContinue") | Out-Null
  }
})
$statsItem.add_Click({
  $file = Join-Path $script:scriptDir "learning.json"
  if (Test-Path $file) {
    Start-Process -FilePath "notepad.exe" -ArgumentList $file
  } else {
    [System.Windows.Forms.MessageBox]::Show("Статистика пока не накоплена.", "WARP AutoContinue") | Out-Null
  }
})
$lastRotationItem.add_Click({
  try {
    $stateFile = Join-Path $script:scriptDir "state.json"
    if (-not (Test-Path $stateFile)) { throw "state.json ещё не создан." }
    $state = Get-Content $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $r = $state.lastRotation
    if (-not $r) { throw "Успешных ротаций пока не было." }
    $lines = @(
      "Время: $([DateTimeOffset]::FromUnixTimeMilliseconds([long]$r.at).LocalDateTime.ToString('dd.MM.yyyy HH:mm:ss'))",
      "Туннель: $($r.name) (id $($r.id)), режим $($r.mode), попытка $($r.attempt)",
      "IP до: $($r.beforeIp)",
      "IP после: $($r.ip)",
      "DNS: $($r.dns) · endpoint $($r.endpoint) · I1 v$($r.variant) · AWG $($r.awg)"
    )
    if ($null -ne $r.latencyMs) { $lines += "Проверка связи: $($r.latencyMs) мс" }
    [System.Windows.Forms.MessageBox]::Show(
      ($lines -join "`n"),
      "WARP AutoContinue — последняя ротация",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Information
    ) | Out-Null
  } catch {
    [System.Windows.Forms.MessageBox]::Show(
      $_.Exception.Message,
      "WARP AutoContinue",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Information
    ) | Out-Null
  }
})
$folderItem.add_Click({
  Start-Process -FilePath "explorer.exe" -ArgumentList $script:scriptDir
})
$diagnoseItem.add_Click({
  $previousCursor = [System.Windows.Forms.Cursor]::Current
  try {
    [System.Windows.Forms.Cursor]::Current = [System.Windows.Forms.Cursors]::WaitCursor
    $output = & $script:nodeExe $script:botScript --diagnose --json 2>&1 | Out-String
    $start = $output.IndexOf("{")
    $end = $output.LastIndexOf("}")
    if ($start -lt 0 -or $end -le $start) { throw "Диагностика не вернула JSON:`n$output" }
    $result = $output.Substring($start, $end - $start + 1) | ConvertFrom-Json
    $lines = @("WARP AutoContinue v$($result.version)", "")
    foreach ($check in @($result.checks)) {
      $mark = if ($check.ok) { "[OK]" } else { "[!]" }
      $lines += "$mark $($check.name): $($check.detail)"
    }
    $quarantine = @($result.quarantine)
    if ($quarantine.Count -gt 0) {
      $lines += ""
      $lines += "В карантине: $(($quarantine | ForEach-Object { $_.key }) -join ', ')"
    }
    $lines += ""
    $lines += "Пул готовых конфигов: $($result.pool)"
    $icon = if ($result.ok) {
      [System.Windows.Forms.MessageBoxIcon]::Information
    } else {
      [System.Windows.Forms.MessageBoxIcon]::Warning
    }
    [System.Windows.Forms.MessageBox]::Show(
      ($lines -join "`n"),
      "WARP AutoContinue — проверка соединения",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      $icon
    ) | Out-Null
  } catch {
    [System.Windows.Forms.MessageBox]::Show(
      "Ошибка диагностики:`n$($_.Exception.Message)",
      "WARP AutoContinue",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
  } finally {
    [System.Windows.Forms.Cursor]::Current = $previousCursor
  }
})
$rollbackItem.add_Click({
  try {
    $updates = Join-Path $script:scriptDir "updates"
    $snapshot = Get-ChildItem -Path $updates -Directory -Filter "rollback-*" -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending |
      Select-Object -First 1
    if (-not $snapshot) {
      [System.Windows.Forms.MessageBox]::Show(
        "Нет резервной копии предыдущей версии. Откат доступен после первого OTA-обновления.",
        "WARP AutoContinue",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Information
      ) | Out-Null
      return
    }
    $from = "предыдущая версия"
    try {
      $meta = Get-Content (Join-Path $snapshot.FullName "meta.json") -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($meta.from) { $from = [string]$meta.from }
    } catch { }
    $answer = [System.Windows.Forms.MessageBox]::Show(
      "Откатить WARP AutoContinue на версию $from?`n`nБот будет перезапущен.",
      "WARP AutoContinue",
      [System.Windows.Forms.MessageBoxButtons]::YesNo,
      [System.Windows.Forms.MessageBoxIcon]::Question
    )
    if ($answer -eq [System.Windows.Forms.DialogResult]::Yes) {
      $script = Join-Path $script:scriptDir "rollback.ps1"
      $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$script`" -InstallDir `"$($script:scriptDir)`""
      Start-Process -FilePath "powershell.exe" -ArgumentList $arguments -WorkingDirectory $script:scriptDir -WindowStyle Hidden
      [System.Windows.Forms.MessageBox]::Show(
        "Откат запущен. Бот перезапустится автоматически.",
        "WARP AutoContinue",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Information
      ) | Out-Null
    }
  } catch {
    [System.Windows.Forms.MessageBox]::Show(
      "Ошибка отката:`n$($_.Exception.Message)",
      "WARP AutoContinue",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
  }
})
$updateItem.add_Click({
  try {
    $output = & $script:nodeExe $script:botScript --update-check --json 2>&1 | Out-String
    $result = $output | ConvertFrom-Json
    if (-not $result.ok) {
      [System.Windows.Forms.MessageBox]::Show(
        "Не удалось проверить обновления:`n$($result.error)",
        "WARP AutoContinue",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Warning
      ) | Out-Null
      return
    }
    if (-not $result.available) {
      [System.Windows.Forms.MessageBox]::Show(
        "У вас последняя версия: $($result.current).",
        "WARP AutoContinue",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Information
      ) | Out-Null
      return
    }
    $answer = [System.Windows.Forms.MessageBox]::Show(
      "Доступна версия $($result.latest) (у вас $($result.current)).`n`nУстановить сейчас? Бот будет перезапущен.",
      "WARP AutoContinue",
      [System.Windows.Forms.MessageBoxButtons]::YesNo,
      [System.Windows.Forms.MessageBoxIcon]::Question
    )
    if ($answer -eq [System.Windows.Forms.DialogResult]::Yes) {
      $arguments = @("`"$($script:botScript)`"", "--update")
      Start-Process -FilePath $script:nodeExe -ArgumentList $arguments -WorkingDirectory $script:scriptDir -WindowStyle Hidden
      [System.Windows.Forms.MessageBox]::Show(
        "Обновление запущено. Бот перезапустится автоматически.",
        "WARP AutoContinue",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Information
      ) | Out-Null
    }
  } catch {
    [System.Windows.Forms.MessageBox]::Show(
      "Ошибка проверки обновлений:`n$($_.Exception.Message)",
      "WARP AutoContinue",
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
  }
})
$stopItem.add_Click({
  try {
    Set-Content -Path $script:stopFlag -Value (Get-Date).ToString("o") -Encoding UTF8
  } catch { }
  $script:notify.Text = "WARP AutoContinue: остановка..."
})
$script:notify.ContextMenuStrip = $menu
$script:notify.add_MouseDoubleClick({
  if (Test-Path $script:logFile) {
    Start-Process -FilePath "notepad.exe" -ArgumentList $script:logFile
  }
})

function Exit-Tray {
  try {
    $script:timer.Stop()
  } catch { }
  try {
    $script:notify.Visible = $false
    $script:notify.Dispose()
  } catch { }
  Remove-Item $script:pidFile -Force -ErrorAction SilentlyContinue
  [System.Windows.Forms.Application]::Exit()
}

$script:timer = New-Object System.Windows.Forms.Timer
$script:timer.Interval = 2000
$script:lastNotifyState = ""
$script:restartAt = [DateTime]::MinValue
$script:timer.add_Tick({
  if (-not (Test-Path $script:lockFile)) {
    if (Test-Path $script:stopFlag) { Exit-Tray; return }
    if ((Get-Date) -gt $script:restartAt) {
      $script:restartAt = (Get-Date).AddSeconds(30)
      $watchdog = Join-Path $script:scriptDir "watchdog.ps1"
      if (Test-Path $watchdog) {
        $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$watchdog`" -InstallDir `"$($script:scriptDir)`""
        Start-Process -FilePath "powershell.exe" -ArgumentList $arguments -WorkingDirectory $script:scriptDir -WindowStyle Hidden
      }
    }
    $script:notify.Text = "WARP AutoContinue: перезапуск бота..."
    return
  }

  $pidText = ""
  try {
    $pidText = (Get-Content $script:lockFile -Raw -ErrorAction Stop).Trim()
  } catch { }

  $alive = $false
  if ($pidText -match '^\d+$') {
    $alive = $null -ne (Get-Process -Id ([int]$pidText) -ErrorAction SilentlyContinue)
  }
  if (-not $alive) {
    if (Test-Path $script:stopFlag) { Exit-Tray; return }
    if ((Get-Date) -gt $script:restartAt) {
      $script:restartAt = (Get-Date).AddSeconds(30)
      $watchdog = Join-Path $script:scriptDir "watchdog.ps1"
      if (Test-Path $watchdog) {
        $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$watchdog`" -InstallDir `"$($script:scriptDir)`""
        Start-Process -FilePath "powershell.exe" -ArgumentList $arguments -WorkingDirectory $script:scriptDir -WindowStyle Hidden
      }
    }
    $script:notify.Text = "WARP AutoContinue: перезапуск бота..."
    return
  }
  $script:restartAt = [DateTime]::MinValue

  $state = "watching"
  $attempt = 0
  $dns = ""
  $endpoint = ""
  $best = ""
  $mode = ""
  $provider = ""
  $ip = ""
  $sessionsCount = 0
  $pendingCount = 0
  try {
    $s = Get-Content $script:statusFile -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
    if ($s.state) { $state = [string]$s.state }
    if ($s.attempt) { $attempt = [int]$s.attempt }
    if ($s.dns) { $dns = [string]$s.dns }
    if ($s.endpoint) { $endpoint = [string]$s.endpoint }
    if ($s.bestDns) { $best = [string]$s.bestDns }
    if ($s.mode) { $mode = [string]$s.mode }
    if ($s.provider) { $provider = [string]$s.provider }
    if ($s.ip) { $ip = [string]$s.ip }
    if ($null -ne $s.sessionsCount) { $sessionsCount = [int]$s.sessionsCount }
    elseif ($s.sessions) { $sessionsCount = @($s.sessions).Count }
    if ($null -ne $s.pending) { $pendingCount = [int]$s.pending }
  } catch { }

  $profile = (@($dns, $endpoint) | Where-Object { $_ }) -join " · "
  if ($profile) { $profile = " · $profile" }
  $bestLabel = if ($best) { " · лучший $best" } else { "" }
  $ipLabel = if ($ip) { " · IP $ip" } else { "" }
  $via = if ($provider -eq "warp-cli") { "Cloudflare WARP" } else { "WG Tunnel" }

  $text = switch ($state) {
    "starting"    { "WARP AutoContinue: запуск..." }
    "watching"    {
      $queueLabel = if ($pendingCount -gt 0) { " · очередь $pendingCount" } else { "" }
      if ($mode -eq "ip-only") { "WARP AutoContinue: наблюдает · сессий $sessionsCount$queueLabel · IP сменён$bestLabel" }
      else { "WARP AutoContinue: наблюдает · сессий $sessionsCount$queueLabel$bestLabel" }
    }
    "limit"       { "WARP AutoContinue: лимит, готовлюсь" }
    "rotating"    {
      if ($mode -eq "ip-only") { "WARP AutoContinue: меняет IP · $via$ipLabel (попытка $attempt)" }
      else { "WARP AutoContinue: WARP$profile (попытка $attempt)" }
    }
    "limit-again" { "WARP AutoContinue: снова лимит$profile (попытка $attempt)" }
    "error"       { "WARP AutoContinue: ошибка$profile, повторяю" }
    "watch-error" { "WARP AutoContinue: ошибка наблюдения" }
    "cooldown"    { "WARP AutoContinue: пауза после неудачных попыток" }
    "stopped"     { "WARP AutoContinue: остановлен" }
    default       { "WARP AutoContinue: $state" }
  }

  if ($text.Length -gt 63) {
    $text = $text.Substring(0, 63)
  }
  $script:notify.Text = $text

  if ($state -ne $script:lastNotifyState) {
    $balloon = ""
    switch ($state) {
      "cooldown"    { $balloon = "Лимит не снят после нескольких попыток. Бот вернётся к сессии позже." }
      "watch-error" { $balloon = "Ошибка наблюдения за OpenCode. Подробности в логе." }
    }
    if ($balloon) {
      $script:notify.ShowBalloonTip(5000, "WARP AutoContinue", $balloon, [System.Windows.Forms.ToolTipIcon]::Warning)
    }
    $script:lastNotifyState = $state
  }
})
$script:timer.Start()

[System.Windows.Forms.Application]::Run()

try {
  $script:notify.Visible = $false
  $script:notify.Dispose()
} catch { }
try {
  if ($script:hIcon -ne [IntPtr]::Zero) {
    [Win32.NativeMethods]::DestroyIcon($script:hIcon) | Out-Null
    $script:hIcon = [IntPtr]::Zero
  }
} catch { }
Remove-Item $script:pidFile -Force -ErrorAction SilentlyContinue
