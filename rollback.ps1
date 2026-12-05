param(
    [string]$InstallDir = "",
    [string]$WarpTunnelDir = "",
    [switch]$NoRestart,
    [switch]$RestartApp
)

$ErrorActionPreference = "Stop"

if (-not $InstallDir) {
    $InstallDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
$installDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$updatesDir = Join-Path $installDir "updates"
$logFile = Join-Path $installDir "update.log"

function Write-Log([string]$Message) {
    $line = "[{0}] {1}" -f (Get-Date).ToString("yyyy-MM-dd HH:mm:ss"), $Message
    try { Add-Content -Path $logFile -Value $line -Encoding UTF8 } catch { }
}

function Wait-ProcessGone([int]$ProcessId, [int]$TimeoutSeconds) {
    if ($ProcessId -le 0) { return $true }
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Get-BotPid {
    $lock = Join-Path $installDir "bot.lock"
    if (-not (Test-Path $lock)) { return 0 }
    $text = ""
    try { $text = (Get-Content $lock -Raw -ErrorAction SilentlyContinue).Trim() } catch { }
    if ($text -match '^\d+$') { return [int]$text }
    return 0
}

function Stop-BotAndTray {
    $botPid = Get-BotPid
    if ($botPid -gt 0 -and (Get-Process -Id $botPid -ErrorAction SilentlyContinue)) {
        Write-Log "Stopping bot PID $botPid..."
        try {
            Set-Content -Path (Join-Path $installDir "stop.flag") -Value (Get-Date).ToString("o") -Encoding UTF8
        } catch { }
        if (-not (Wait-ProcessGone $botPid 60)) {
            & taskkill.exe /PID $botPid /T /F 2>&1 | Out-Null
            Wait-ProcessGone $botPid 15 | Out-Null
        }
    }

    $trayPidFile = Join-Path $installDir "tray.pid"
    if (Test-Path $trayPidFile) {
        $trayPid = 0
        try { $trayPid = [int]((Get-Content $trayPidFile -Raw -ErrorAction SilentlyContinue).Trim()) } catch { }
        if ($trayPid -gt 0 -and (Get-Process -Id $trayPid -ErrorAction SilentlyContinue)) {
            Write-Log "Stopping tray PID $trayPid..."
            & taskkill.exe /PID $trayPid /T /F 2>&1 | Out-Null
        }
    }
    Remove-Item $trayPidFile -Force -ErrorAction SilentlyContinue
}

function Restart-Bot {
    $vbs = Join-Path $installDir "start-hidden.vbs"
    if (Test-Path $vbs) {
        Start-Process -FilePath "wscript.exe" -ArgumentList "`"$vbs`"" -WorkingDirectory $installDir
        return
    }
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

function Copy-Tree([string]$Source, [string]$Destination) {
    if (-not (Test-Path $Source)) { return }
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    & robocopy.exe $Source $Destination /E /R:2 /W:2 /NFL /NDL /NJH /NJS /NP 2>&1 | Out-Null
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy failed with code $LASTEXITCODE ($Source -> $Destination)"
    }
}

function Update-Manifest([string]$Version) {
    $manifest = Join-Path $installDir "install.json"
    if (-not (Test-Path $manifest)) { return }
    try {
        $json = Get-Content $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
        $json | Add-Member -NotePropertyName version -NotePropertyValue $Version -Force
        $json | Add-Member -NotePropertyName updatedAt -NotePropertyValue (Get-Date).ToString("o") -Force
        $text = $json | ConvertTo-Json -Depth 10
        [IO.File]::WriteAllText($manifest, $text, (New-Object Text.UTF8Encoding($false)))
    } catch {
        Write-Log "Could not update install.json: $($_.Exception.Message)"
    }
}

$rollback = $null
try {
    if (-not (Test-Path $updatesDir)) {
        throw "no updates directory: $updatesDir"
    }

    $rollback = Get-ChildItem -Path $updatesDir -Directory -Filter "rollback-*" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
    if (-not $rollback) {
        throw "no rollback snapshot found in $updatesDir"
    }
    if (-not (Test-Path (Join-Path $rollback.FullName "bot.mjs"))) {
        throw "rollback snapshot is incomplete: $($rollback.FullName)"
    }

    $meta = $null
    $metaFile = Join-Path $rollback.FullName "meta.json"
    if (Test-Path $metaFile) {
        try { $meta = Get-Content $metaFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { }
    }
    $fromVersion = if ($meta -and $meta.from) { [string]$meta.from } else { "previous" }
    $toVersion = if ($meta -and $meta.to) { [string]$meta.to } else { "current" }

    if (-not $WarpTunnelDir) {
        $configFile = Join-Path $installDir "config.json"
        if (Test-Path $configFile) {
            try {
                $cfg = Get-Content $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($cfg.warpScript) {
                    $WarpTunnelDir = Split-Path -Parent ([string]$cfg.warpScript)
                }
            } catch { }
        }
    }
    if (-not $WarpTunnelDir) { $WarpTunnelDir = Join-Path $installDir "warp-tunnel" }
    $WarpTunnelDir = [IO.Path]::GetFullPath($WarpTunnelDir).TrimEnd('\')

    Write-Log "========== Rollback $toVersion -> $fromVersion =========="
    Write-Log "InstallDir: $installDir"
    Write-Log "Snapshot: $($rollback.FullName)"
    Write-Log "WarpTunnelDir: $WarpTunnelDir"

    Stop-BotAndTray

    $exe = Join-Path $installDir "WARP AutoContinue.exe"
    $oldExe = "$exe.before-rollback"
    Remove-Item $oldExe -Force -ErrorAction SilentlyContinue
    if (Test-Path $exe) {
        try { Move-Item -Path $exe -Destination $oldExe -Force -ErrorAction Stop } catch { }
    }

    $excludeFiles = @(
        "config.json", "install.json", "state.json", "status.json", "learning.json",
        "last-warp.json", "pool.json", "bot.log", "bot.log.1", "bot.lock",
        "stop.flag", "tray.pid", "update.log", "watchdog.log", "start-error.log",
        "node-path.txt", "WARP AutoContinue.exe"
    )
    $excludeDirs = @("updates", "runtime", "configs", "warp-tunnel", ".git", "dist")
    Write-Log "Restoring application files..."
    & robocopy.exe $rollback.FullName $installDir /E /R:2 /W:2 /NFL /NDL /NJH /NJS /NP /XF @excludeFiles /XD @excludeDirs 2>&1 | Out-Null
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy failed with code $LASTEXITCODE"
    }

    $snapshotExe = Join-Path $rollback.FullName "WARP AutoContinue.exe"
    if (Test-Path $snapshotExe) {
        Copy-Item $snapshotExe $exe -Force
    } elseif (Test-Path $oldExe) {
        Move-Item $oldExe $exe -Force
    }

    $snapshotGenerator = Join-Path $rollback.FullName "warp-tunnel"
    if (Test-Path $snapshotGenerator) {
        Write-Log "Restoring warp-tunnel files to $WarpTunnelDir..."
        & robocopy.exe $snapshotGenerator $WarpTunnelDir /E /R:2 /W:2 /NFL /NDL /NJH /NJS /NP /XF "warp-history.json" "warpset.log" "warpset-settings.json" /XD "configs" "tmp" 2>&1 | Out-Null
        if ($LASTEXITCODE -ge 8) {
            throw "robocopy failed with code $LASTEXITCODE (warp-tunnel)"
        }
    }

    Update-Manifest $fromVersion
    $now = (Get-Date).ToString("o")
    $lastRollback = @{
        from = $toVersion
        to = $fromVersion
        at = $now
        ok = $true
    } | ConvertTo-Json
    [IO.File]::WriteAllText(
        (Join-Path $updatesDir "last-rollback.json"),
        $lastRollback,
        (New-Object Text.UTF8Encoding($false))
    )
    [IO.File]::WriteAllText(
        (Join-Path $updatesDir "last-update.json"),
        $lastRollback,
        (New-Object Text.UTF8Encoding($false))
    )

    Remove-Item (Join-Path $installDir "stop.flag") -Force -ErrorAction SilentlyContinue
    Remove-Item $oldExe -Force -ErrorAction SilentlyContinue

    $used = Join-Path $updatesDir ("rollback-used-" + (Get-Date).ToString("yyyyMMdd-HHmmss"))
    try { Move-Item $rollback.FullName $used -Force } catch { }

    if (-not $NoRestart) {
        Write-Log "Restarting bot..."
        Restart-Bot
        Start-Sleep -Seconds 4
    }
    if ($RestartApp) {
        $exePath = Join-Path $installDir "WARP AutoContinue.exe"
        if (Test-Path $exePath) {
            Start-Process -FilePath $exePath -WorkingDirectory $installDir
        }
    }

    Write-Log "Rollback $toVersion -> $fromVersion completed."
    exit 0
} catch {
    Write-Log "ROLLBACK ERROR: $($_.Exception.Message)"
    Write-Log $_.ScriptStackTrace
    try {
        Remove-Item (Join-Path $installDir "stop.flag") -Force -ErrorAction SilentlyContinue
        if (-not $NoRestart) { Restart-Bot }
    } catch { }
    exit 1
}
