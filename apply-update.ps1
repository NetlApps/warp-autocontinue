param(
    [Parameter(Mandatory = $true)][string]$InstallDir,
    [Parameter(Mandatory = $true)][string]$StagingDir,
    [string]$WarpTunnelDir = "",
    [string]$FromVersion = "",
    [string]$ToVersion = "",
    [int]$WaitPid = 0,
    [switch]$NoRestartBot,
    [switch]$RestartApp,
    [switch]$KeepStaging
)

$ErrorActionPreference = "Stop"
$installDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$staging = [IO.Path]::GetFullPath($StagingDir).TrimEnd('\')
$logFile = Join-Path $installDir "update.log"
$updatesDir = Join-Path $installDir "updates"
$nodeExe = "node.exe"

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

function Stop-Bot {
    $botPid = Get-BotPid
    if ($botPid -gt 0 -and (Get-Process -Id $botPid -ErrorAction SilentlyContinue)) {
        Write-Log "Stopping bot PID $botPid..."
        try {
            Set-Content -Path (Join-Path $installDir "stop.flag") -Value (Get-Date).ToString("o") -Encoding UTF8
        } catch { }
        if (-not (Wait-ProcessGone $botPid 90)) {
            Write-Log "Bot did not stop in time, killing PID $botPid."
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

function Find-Node {
    $candidates = @(
        (Join-Path $installDir "runtime\node\node.exe"),
        (Join-Path $installDir "node-path.txt")
    )
    foreach ($candidate in $candidates) {
        if (-not $candidate) { continue }
        if ($candidate.EndsWith("node-path.txt")) {
            if (Test-Path $candidate) {
                $value = (Get-Content $candidate -Raw -ErrorAction SilentlyContinue).Trim()
                if ($value -and (Test-Path $value)) { return $value }
            }
        } elseif (Test-Path $candidate) {
            return $candidate
        }
    }
    try {
        $registry = Get-ItemProperty -Path "HKCU:\Software\WARPAutoContinue" -ErrorAction Stop
        if ($registry.NodePath -and (Test-Path $registry.NodePath)) { return $registry.NodePath }
    } catch { }
    $command = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    return "node.exe"
}

function Copy-Tree([string]$Source, [string]$Destination, [string[]]$ExcludeFiles, [string[]]$ExcludeDirs) {
    if (-not (Test-Path $Source)) { return }
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    $arguments = @(
        $Source,
        $Destination,
        "/E", "/R:2", "/W:2",
        "/NFL", "/NDL", "/NJH", "/NJS", "/NP"
    )
    if ($ExcludeFiles.Count -gt 0) {
        $arguments += "/XF"
        $arguments += $ExcludeFiles
    }
    if ($ExcludeDirs.Count -gt 0) {
        $arguments += "/XD"
        $arguments += $ExcludeDirs
    }
    & robocopy.exe @arguments 2>&1 | Out-Null
    $code = $LASTEXITCODE
    if ($code -ge 8) {
        throw "robocopy failed with code $code ($Source -> $Destination)"
    }
}

function Update-Manifest {
    $manifest = Join-Path $installDir "install.json"
    if (-not (Test-Path $manifest)) { return }
    try {
        $json = Get-Content $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
        $json | Add-Member -NotePropertyName version -NotePropertyValue $ToVersion -Force
        $json | Add-Member -NotePropertyName updatedAt -NotePropertyValue (Get-Date).ToString("o") -Force
        $text = $json | ConvertTo-Json -Depth 10
        [IO.File]::WriteAllText($manifest, $text, (New-Object Text.UTF8Encoding($false)))
    } catch {
        Write-Log "Could not update install.json: $($_.Exception.Message)"
    }
}

function Restart-Bot {
    $vbs = Join-Path $installDir "start-hidden.vbs"
    if (Test-Path $vbs) {
        Start-Process -FilePath "wscript.exe" -ArgumentList "`"$vbs`"" -WorkingDirectory $installDir
        return
    }
    $node = Find-Node
    $bot = Join-Path $installDir "bot.mjs"
    if (Test-Path $bot) {
        Start-Process -FilePath $node -ArgumentList "`"$bot`"" -WorkingDirectory $installDir -WindowStyle Hidden
    }
}

function Complete-Update {
    $oldExe = Join-Path $installDir "WARP AutoContinue.exe.old"
    $exe = Join-Path $installDir "WARP AutoContinue.exe"
    if ((Test-Path $oldExe) -and (Test-Path $exe)) {
        Remove-Item $oldExe -Force -ErrorAction SilentlyContinue
    }

    New-Item -ItemType Directory -Path $updatesDir -Force | Out-Null
    $lastUpdate = @{
        from = $FromVersion
        to = $ToVersion
        at = (Get-Date).ToString("o")
        ok = $true
    } | ConvertTo-Json
    [IO.File]::WriteAllText(
        (Join-Path $updatesDir "last-update.json"),
        $lastUpdate,
        (New-Object Text.UTF8Encoding($false))
    )

    Remove-Item (Join-Path $installDir "stop.flag") -Force -ErrorAction SilentlyContinue

    if (-not $NoRestartBot) {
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

    if (-not $KeepStaging) {
        Remove-Item $staging -Recurse -Force -ErrorAction SilentlyContinue
    }
    Write-Log "Update $FromVersion -> $ToVersion completed."
}

Write-Log "========== Update $FromVersion -> $ToVersion =========="
Write-Log "InstallDir: $installDir"
Write-Log "StagingDir: $staging"
Write-Log "WarpTunnelDir: $WarpTunnelDir"

try {
    if (-not (Test-Path (Join-Path $staging "bot.mjs"))) {
        throw "staging does not contain bot.mjs: $staging"
    }
    if ($WarpTunnelDir -eq "") {
        $WarpTunnelDir = Join-Path $installDir "warp-tunnel"
    }
    $WarpTunnelDir = [IO.Path]::GetFullPath($WarpTunnelDir).TrimEnd('\')

    if ($WaitPid -gt 0) {
        Write-Log "Waiting for PID $WaitPid to exit..."
        if (-not (Wait-ProcessGone $WaitPid 60)) {
            Write-Log "PID $WaitPid is still running, continuing anyway."
        }
    }

    Stop-Bot

    # Windows lets us rename a running EXE but not overwrite it. Rename the
    # current application first, then copy the new one into place.
    $exe = Join-Path $installDir "WARP AutoContinue.exe"
    $oldExe = "$exe.old"
    Remove-Item $oldExe -Force -ErrorAction SilentlyContinue
    if (Test-Path $exe) {
        try {
            Move-Item -Path $exe -Destination $oldExe -Force -ErrorAction Stop
            Write-Log "Renamed the running EXE to .old."
        } catch {
            Write-Log "Could not rename EXE (it may be locked): $($_.Exception.Message)"
        }
    }

    $excludeFiles = @(
        "config.json",
        "install.json",
        "state.json",
        "status.json",
        "learning.json",
        "last-warp.json",
        "bot.log",
        "bot.log.1",
        "bot.lock",
        "stop.flag",
        "tray.pid",
        "update.log",
        "start-error.log",
        "node-path.txt",
        "WARP AutoContinue.exe"
    )
    $excludeDirs = @("updates", "runtime", "configs", "warp-tunnel")

    Write-Log "Copying bot files..."
    Copy-Tree -Source $staging -Destination $installDir -ExcludeFiles $excludeFiles -ExcludeDirs $excludeDirs

    $newExe = Join-Path $staging "WARP AutoContinue.exe"
    if (Test-Path $newExe) {
        try {
            Copy-Item -Path $newExe -Destination $exe -Force -ErrorAction Stop
            Write-Log "Application EXE updated."
        } catch {
            Write-Log "WARN: could not replace the running EXE: $($_.Exception.Message)"
            if ((-not (Test-Path $exe)) -and (Test-Path $oldExe)) {
                Move-Item -Path $oldExe -Destination $exe -Force
            }
        }
    }

    $generatorSource = Join-Path $staging "warp-tunnel"
    if (Test-Path $generatorSource) {
        Write-Log "Copying warp-tunnel files to $WarpTunnelDir..."
        Copy-Tree -Source $generatorSource -Destination $WarpTunnelDir -ExcludeFiles @(
            "warp-history.json",
            "warpset.log",
            "warpset-settings.json"
        ) -ExcludeDirs @("configs", "tmp")
    }

    $nodePathFile = Join-Path $installDir "node-path.txt"
    $node = Find-Node
    if ($node -and $node -ne "node.exe") {
        Set-Content -Path $nodePathFile -Value $node -Encoding ASCII
    }

    Update-Manifest
    Complete-Update
    exit 0
} catch {
    Write-Log "ERROR: $($_.Exception.Message)"
    Write-Log $_.ScriptStackTrace
    try {
        $exe = Join-Path $installDir "WARP AutoContinue.exe"
        $oldExe = "$exe.old"
        if (-not (Test-Path $exe) -and (Test-Path $oldExe)) {
            Move-Item $oldExe $exe -Force
        }
    } catch { }
    try {
        Remove-Item (Join-Path $installDir "stop.flag") -Force -ErrorAction SilentlyContinue
        if (-not $NoRestartBot) { Restart-Bot }
    } catch { }
    exit 1
}
