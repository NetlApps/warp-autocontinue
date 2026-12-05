param(
    [string]$InstallDir = "",
    [switch]$Quiet
)

$ErrorActionPreference = "SilentlyContinue"

if (-not $InstallDir) {
    $InstallDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
$installDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$logFile = Join-Path $installDir "watchdog.log"

function Write-WatchdogLog([string]$Message) {
    if ($Quiet) { return }
    $line = "[{0}] {1}" -f (Get-Date).ToString("yyyy-MM-dd HH:mm:ss"), $Message
    try { Add-Content -Path $logFile -Value $line -Encoding UTF8 } catch { }
}

# A deliberate stop must never be undone by the watchdog.
if (Test-Path (Join-Path $installDir "stop.flag")) {
    exit 0
}

function Test-ProcessFromPidFile([string]$PidFile) {
    if (-not (Test-Path $PidFile)) { return $false }
    $text = ""
    try { $text = (Get-Content $PidFile -Raw -ErrorAction SilentlyContinue).Trim() } catch { }
    if ($text -notmatch '^\d+$') { return $false }
    return [bool](Get-Process -Id ([int]$text) -ErrorAction SilentlyContinue)
}

$botAlive = Test-ProcessFromPidFile (Join-Path $installDir "bot.lock")
if (-not $botAlive) {
    Write-WatchdogLog "Bot is not running; starting it."
    $vbs = Join-Path $installDir "start-hidden.vbs"
    if (Test-Path $vbs) {
        Start-Process -FilePath "wscript.exe" -ArgumentList "`"$vbs`"" -WorkingDirectory $installDir -WindowStyle Hidden
    } else {
        $node = "node.exe"
        $nodePathFile = Join-Path $installDir "node-path.txt"
        if (Test-Path $nodePathFile) {
            $candidate = (Get-Content $nodePathFile -Raw -ErrorAction SilentlyContinue).Trim()
            if ($candidate -and (Test-Path $candidate)) { $node = $candidate }
        }
        $bot = Join-Path $installDir "bot.mjs"
        if (Test-Path $bot) {
            Start-Process -FilePath $node -ArgumentList "`"$bot`"" -WorkingDirectory $installDir -WindowStyle Hidden
        }
    }
    Start-Sleep -Seconds 2
}

$trayAlive = Test-ProcessFromPidFile (Join-Path $installDir "tray.pid")
if (-not $trayAlive) {
    $tray = Join-Path $installDir "tray.ps1"
    if (Test-Path $tray) {
        Write-WatchdogLog "Tray is not running; starting it."
        Start-Process -FilePath "powershell.exe" -ArgumentList @(
            "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
            "-ExecutionPolicy", "Bypass", "-File", "`"$tray`""
        ) -WorkingDirectory $installDir -WindowStyle Hidden
    }
}

exit 0
