param(
    [string]$InstallDir = $PSScriptRoot,
    [switch]$Quiet,
    [switch]$KeepWarpTunnels
)

$ErrorActionPreference = "Stop"
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
$installDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')

function Write-Step([string]$Message) { Write-Host "== $Message" -ForegroundColor Cyan }
function Write-Warn([string]$Message) { Write-Host "   [!] $Message" -ForegroundColor Yellow }

if (-not $Quiet) {
    Write-Host "Удаление WARP AutoContinue из $installDir" -ForegroundColor Yellow
    $answer = Read-Host "Продолжить? [y/N]"
    if ($answer -notmatch '^[yYдД]') {
        Write-Host "Отменено."
        exit 0
    }
}

Write-Step "Останавливаю бота и трей"
$lock = Join-Path $installDir "bot.lock"
if (Test-Path $lock) {
    $botPid = 0
    try { $botPid = [int]((Get-Content $lock -Raw).Trim()) } catch { }
    if ($botPid -gt 0 -and (Get-Process -Id $botPid -ErrorAction SilentlyContinue)) {
        Set-Content -Path (Join-Path $installDir "stop.flag") -Value (Get-Date).ToString("o") -Encoding UTF8
        $deadline = (Get-Date).AddSeconds(45)
        while ((Get-Date) -lt $deadline -and (Get-Process -Id $botPid -ErrorAction SilentlyContinue)) {
            Start-Sleep -Milliseconds 500
        }
        if (Get-Process -Id $botPid -ErrorAction SilentlyContinue) {
            & taskkill.exe /PID $botPid /T /F 2>&1 | Out-Null
        }
    }
}

$trayPidFile = Join-Path $installDir "tray.pid"
if (Test-Path $trayPidFile) {
    $trayPid = 0
    try { $trayPid = [int]((Get-Content $trayPidFile -Raw).Trim()) } catch { }
    if ($trayPid -gt 0 -and (Get-Process -Id $trayPid -ErrorAction SilentlyContinue)) {
        & taskkill.exe /PID $trayPid /T /F 2>&1 | Out-Null
    }
}
Remove-Item $trayPidFile -Force -ErrorAction SilentlyContinue

# Remove the per-user watchdog task so it cannot restart a removed install.
& schtasks.exe /Delete /TN "WARP AutoContinue Watchdog" /F 2>&1 | Out-Null

Get-Process -Name "WARP AutoContinue" -ErrorAction SilentlyContinue | ForEach-Object {
    try {
        if ($_.Path -and $_.Path.StartsWith($installDir, [StringComparison]::OrdinalIgnoreCase)) {
            & taskkill.exe /PID $_.Id /T /F 2>&1 | Out-Null
        }
    } catch { }
}

Write-Step "Удаляю ярлыки и автозапуск"
$desktop = [Environment]::GetFolderPath("Desktop")
$startup = [Environment]::GetFolderPath("Startup")
$startMenu = Join-Path ([Environment]::GetFolderPath("Programs")) "WARP AutoContinue"
$shortcuts = @(
    (Join-Path $desktop "WARP AutoContinue.lnk"),
    (Join-Path $startup "WARP AutoContinue (бот).lnk")
)
foreach ($shortcut in $shortcuts) {
    if ($shortcut -and (Test-Path $shortcut)) {
        Remove-Item $shortcut -Force -ErrorAction SilentlyContinue
    }
}
if (Test-Path $startMenu) {
    Remove-Item $startMenu -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Step "Удаляю записи реестра"
Remove-Item -Path "HKCU:\Software\WARPAutoContinue" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\WARPAutoContinue" -Recurse -Force -ErrorAction SilentlyContinue

Write-Step "Удаляю файлы"
if (Test-Path $installDir) {
    try {
        Set-Location $env:TEMP
        Remove-Item $installDir -Recurse -Force -ErrorAction Stop
        Write-Host "Удалено: $installDir" -ForegroundColor Green
    } catch {
        Write-Warn "Не удалось удалить всё сразу: $($_.Exception.Message)"
        Write-Warn "Перезапусти PowerShell и удали папку вручную: $installDir"
    }
}

if (-not $KeepWarpTunnels) {
    Write-Host ""
    Write-Host "Туннели и база WG Tunnel не тронуты." -ForegroundColor Green
}
Write-Host "WARP AutoContinue удалён." -ForegroundColor Green
if (-not $Quiet) {
    Write-Host "Нажми Enter, чтобы закрыть..."
    Read-Host | Out-Null
}
exit 0
