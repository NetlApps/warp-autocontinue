param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "WARP AutoContinue"),
    [string]$WarpTunnelDir = "",
    [string]$SourceDir = $PSScriptRoot,
    [string]$Repo = "NetlApps/warp-autocontinue",
    [switch]$FromGitHub,
    [switch]$NoAutostart,
    [switch]$NoLaunch,
    [switch]$NoShortcuts,
    [switch]$SkipNodeInstall,
    [switch]$SkipOpenCodeInstall,
    [switch]$ForceConfig,
    [switch]$NonInteractive
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = "SilentlyContinue"
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }

$script:tempDirs = @()
$installDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$warpTunnelDir = if ($WarpTunnelDir) { [IO.Path]::GetFullPath($WarpTunnelDir).TrimEnd('\') } else { "" }
$version = "1.1.0"
$source = ""

function Write-Step([string]$Message) { Write-Host ""; Write-Host "== $Message" -ForegroundColor Cyan }
function Write-Info([string]$Message) { Write-Host "   $Message" }
function Write-Warn([string]$Message) { Write-Host "   [!] $Message" -ForegroundColor Yellow }
function Write-Ok([string]$Message) { Write-Host "   [OK] $Message" -ForegroundColor Green }
function Fail([string]$Message) { throw $Message }

function Download-File([string]$Url, [string]$Destination) {
    $parent = Split-Path -Parent $Destination
    if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    Invoke-WebRequest -Uri $Url -OutFile $Destination -UseBasicParsing
}

function Get-LatestRelease {
    $headers = @{ "User-Agent" = "WARP-AutoContinue-Installer" }
    if ($env:GITHUB_TOKEN) { $headers["Authorization"] = "Bearer $($env:GITHUB_TOKEN)" }
    try {
        return Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $headers
    } catch {
        Write-Warn "GitHub API недоступен ($($_.Exception.Message.Trim()))."
        Write-Warn "Пробую прямые ссылки релиза..."
        return Get-LatestReleaseViaWeb
    }
}

function Test-RemoteFile([string]$Url) {
    try {
        $response = Invoke-WebRequest -Uri $Url -Method Head -UseBasicParsing -MaximumRedirection 5
        return ($response.StatusCode -ge 200 -and $response.StatusCode -lt 300)
    } catch {
        return $false
    }
}

function Get-LatestReleaseViaWeb {
    $request = [System.Net.HttpWebRequest]::Create("https://github.com/$Repo/releases/latest")
    $request.AllowAutoRedirect = $false
    $request.UserAgent = "WARP-AutoContinue-Installer"
    $request.Timeout = 25000
    $response = $null
    try {
        $response = $request.GetResponse()
    } catch [System.Net.WebException] {
        $response = $_.Exception.Response
    }
    if (-not $response) { throw "Не удалось открыть страницу релизов $Repo." }
    $location = $response.Headers["Location"]
    $response.Close()
    if (-not $location -or $location -notmatch '/releases/tag/([^/?#]+)') {
        throw "Не удалось определить последний тег релиза $Repo."
    }
    $tag = [Uri]::UnescapeDataString($Matches[1])
    $version = $tag -replace '^v', ''
    $base = "https://github.com/$Repo/releases/download/$tag"

    $assets = @()
    $zipName = "warp-autocontinue-$version.zip"
    $zipUrl = "$base/$zipName"
    if (-not (Test-RemoteFile $zipUrl)) {
        $alternate = "warp-autocontinue-$tag.zip"
        if (Test-RemoteFile "$base/$alternate") {
            $zipName = $alternate
            $zipUrl = "$base/$alternate"
        }
    }
    $assets += [pscustomobject]@{ name = $zipName; browser_download_url = $zipUrl }

    foreach ($checksumName in @("$zipName.sha256", "checksums.txt", "SHA256SUMS.txt")) {
        $checksumUrl = "$base/$checksumName"
        if (Test-RemoteFile $checksumUrl) {
            $assets += [pscustomobject]@{ name = $checksumName; browser_download_url = $checksumUrl }
            break
        }
    }

    return [pscustomobject]@{
        tag_name = $tag
        name = "WARP AutoContinue $version"
        body = ""
        html_url = "https://github.com/$Repo/releases/tag/$tag"
        assets = $assets
    }
}

function Get-ChecksumFor([string]$ChecksumFile, [string]$FileName) {
    if (-not (Test-Path $ChecksumFile)) { return "" }
    foreach ($line in Get-Content $ChecksumFile) {
        if ($line -match '^([a-fA-F0-9]{64})\s+\*?(.+)$') {
            if ((Split-Path -Leaf $matches[2].Trim()) -eq $FileName) {
                return $matches[1].ToLowerInvariant()
            }
        }
    }
    foreach ($line in Get-Content $ChecksumFile) {
        if ($line -match '^([a-fA-F0-9]{64})$') { return $matches[1].ToLowerInvariant() }
    }
    return ""
}

function Download-ReleaseFromGitHub {
    Write-Step "Скачиваю последний релиз с GitHub ($Repo)"
    $release = Get-LatestRelease
    $asset = @($release.assets | Where-Object { $_.name -match '^warp-autocontinue-.*\.zip$' }) | Select-Object -First 1
    if (-not $asset) { Fail "В последнем релизе нет файла warp-autocontinue-*.zip." }
    $temp = Join-Path $env:TEMP ("warp-install-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $temp -Force | Out-Null
    $script:tempDirs += $temp
    $zip = Join-Path $temp $asset.name
    Download-File $asset.browser_download_url $zip

    $checksumAsset = @($release.assets | Where-Object {
        $_.name -eq "$($asset.name).sha256" -or $_.name -match '^(checksums|sha256sums)(\.txt)?$'
    }) | Select-Object -First 1
    if ($checksumAsset) {
        $checksumFile = Join-Path $temp $checksumAsset.name
        Download-File $checksumAsset.browser_download_url $checksumFile
        $expected = Get-ChecksumFor $checksumFile $asset.name
        if ($expected) {
            $actual = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($actual -ne $expected) { Fail "SHA256 обновления не совпал." }
            Write-Ok "SHA256 проверен."
        }
    } else {
        Write-Warn "В релизе нет checksums.txt — проверяю version.json после распаковки."
    }

    $extract = Join-Path $temp "payload"
    Expand-Archive -LiteralPath $zip -DestinationPath $extract -Force
    $botFile = Get-ChildItem -Path $extract -Recurse -Filter "bot.mjs" -File | Select-Object -First 1
    if (-not $botFile) { Fail "В архиве нет bot.mjs." }
    return $botFile.Directory.FullName
}

function Find-WorkingNode {
    $candidates = @()
    $command = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($command) { $candidates += $command.Source }
    if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles "nodejs\node.exe") }
    if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} "nodejs\node.exe") }
    $candidates += (Join-Path $installDir "runtime\node\node.exe")
    try {
        $registry = Get-ItemProperty -Path "HKCU:\Software\WARPAutoContinue" -ErrorAction Stop
        if ($registry.NodePath) { $candidates += $registry.NodePath }
    } catch { }

    foreach ($candidate in ($candidates | Select-Object -Unique)) {
        if (-not $candidate -or -not (Test-Path $candidate)) { continue }
        try {
            $check = & $candidate -e "const {DatabaseSync}=require('node:sqlite'); new DatabaseSync(':memory:').close(); console.log('ok')" 2>&1
            if ($LASTEXITCODE -eq 0 -and ($check -join " ") -match "ok") {
                return $candidate
            }
        } catch { }
    }
    return ""
}

function Install-PortableNode {
    if ($SkipNodeInstall) { Fail "Node.js 22+ с node:sqlite не найден. Установи Node.js вручную." }
    Write-Step "Устанавливаю переносимый Node.js"
    $index = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json"
    $release = $index | Where-Object {
        $_.lts -ne $false -and $_.version -match '^v(\d+)\.' -and [int]$matches[1] -ge 24
    } | Select-Object -First 1
    if (-not $release) {
        $release = $index | Where-Object {
            $_.version -match '^v(\d+)\.' -and [int]$matches[1] -ge 24
        } | Select-Object -First 1
    }
    if (-not $release) { Fail "Не удалось найти подходящий Node.js на nodejs.org." }

    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
    $fileName = "node-$($release.version)-win-$arch.zip"
    $url = "https://nodejs.org/dist/$($release.version)/$fileName"
    $temp = Join-Path $env:TEMP ("warp-node-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $temp -Force | Out-Null
    $script:tempDirs += $temp
    $zip = Join-Path $temp $fileName
    Write-Info "Скачиваю $($release.version) ($arch)..."
    Download-File $url $zip

    $shasums = Join-Path $temp "SHASUMS256.txt"
    Download-File "https://nodejs.org/dist/$($release.version)/SHASUMS256.txt" $shasums
    $expected = Get-ChecksumFor $shasums $fileName
    if ($expected) {
        $actual = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actual -ne $expected) { Fail "SHA256 Node.js не совпал." }
        Write-Ok "SHA256 Node.js проверен."
    }

    $extract = Join-Path $temp "node"
    Expand-Archive -LiteralPath $zip -DestinationPath $extract -Force
    $nodeDir = Get-ChildItem -Path $extract -Directory |
        Where-Object { Test-Path (Join-Path $_.FullName "node.exe") } |
        Select-Object -First 1
    if (-not $nodeDir) { Fail "В архиве Node.js нет node.exe." }

    $runtime = Join-Path $installDir "runtime"
    $target = Join-Path $runtime "node"
    New-Item -ItemType Directory -Path $runtime -Force | Out-Null
    if (Test-Path $target) { Remove-Item $target -Recurse -Force }
    Move-Item -Path $nodeDir.FullName -Destination $target -Force
    $node = Join-Path $target "node.exe"
    if (-not (Test-Path $node)) { Fail "Не удалось установить Node.js в $target." }
    Write-Ok "Node.js установлен: $node"
    return $node
}

function Find-WgTunnel {
    $db = Join-Path $env:APPDATA "WGTunnel\wg_tunnel.db"
    if (-not (Test-Path $db)) { $db = Join-Path $env:LOCALAPPDATA "WGTunnel\wg_tunnel.db" }
    $key = Join-Path $env:APPDATA "WGTunnel\ipc.key"
    if (-not (Test-Path $key)) { $key = Join-Path $env:LOCALAPPDATA "WGTunnel\ipc.key" }
    $socket = Join-Path $env:ProgramData "wgtunnel\daemon.sock"
    if (-not (Test-Path $socket)) { $socket = Join-Path $env:LOCALAPPDATA "wgtunnel\daemon.sock" }

    $exe = ""
    $registryKeys = @(
        "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
        "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*",
        "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*"
    )
    $entry = Get-ItemProperty $registryKeys -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -like "WG Tunnel*" } |
        Select-Object -First 1
    if ($entry -and $entry.InstallLocation) {
        $candidate = Join-Path $entry.InstallLocation "wgtunnel.exe"
        if (Test-Path $candidate) { $exe = $candidate }
        if (-not $exe) {
            $candidate = Join-Path $entry.InstallLocation "wgtunnel\wgtunnel.exe"
            if (Test-Path $candidate) { $exe = $candidate }
        }
    }
    if (-not $exe) {
        $candidates = @()
        if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles "WG Tunnel\wgtunnel\wgtunnel.exe") }
        if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} "WG Tunnel\wgtunnel\wgtunnel.exe") }
        if ($env:LOCALAPPDATA) {
            $candidates += (Join-Path $env:LOCALAPPDATA "Programs\WG Tunnel\wgtunnel.exe")
            $candidates += (Join-Path $env:LOCALAPPDATA "WG Tunnel\wgtunnel.exe")
        }
        foreach ($candidate in $candidates) {
            if ($candidate -and (Test-Path $candidate)) { $exe = $candidate; break }
        }
    }
    return [pscustomobject]@{ Db = $db; Key = $key; Socket = $socket; Exe = $exe }
}

function Find-OpenCode {
    $db = Join-Path $env:USERPROFILE ".local\share\opencode\opencode.db"
    if (-not (Test-Path $db)) { $db = Join-Path $env:LOCALAPPDATA "opencode\opencode.db" }
    $exeCandidates = @(
        (Join-Path $env:APPDATA "npm\node_modules\@opencode\cli\bin\opencode.exe"),
        (Join-Path $env:APPDATA "npm\opencode.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\opencode\opencode.exe"),
        (Join-Path $env:USERPROFILE ".opencode\bin\opencode.exe")
    )
    $exe = ""
    foreach ($candidate in $exeCandidates) {
        if (Test-Path $candidate) { $exe = $candidate; break }
    }
    if (-not $exe) {
        $command = Get-Command opencode.exe -ErrorAction SilentlyContinue
        if ($command) { $exe = $command.Source }
    }
    return [pscustomobject]@{ Db = $db; Exe = $exe }
}

function Stop-Existing {
    $lock = Join-Path $installDir "bot.lock"
    if (Test-Path $lock) {
        $botPid = 0
        try { $botPid = [int]((Get-Content $lock -Raw).Trim()) } catch { }
        if ($botPid -gt 0 -and (Get-Process -Id $botPid -ErrorAction SilentlyContinue)) {
            Write-Info "Останавливаю запущенного бота (PID $botPid)..."
            Set-Content -Path (Join-Path $installDir "stop.flag") -Value (Get-Date).ToString("o") -Encoding UTF8
            $deadline = (Get-Date).AddSeconds(60)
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

    Get-Process -Name "WARP AutoContinue" -ErrorAction SilentlyContinue | ForEach-Object {
        try {
            if ($_.Path -and $_.Path.StartsWith($installDir, [StringComparison]::OrdinalIgnoreCase)) {
                & taskkill.exe /PID $_.Id /T /F 2>&1 | Out-Null
            }
        } catch { }
    }
}

function Copy-BotFiles {
    if ([IO.Path]::GetFullPath($source).TrimEnd('\') -eq $installDir) {
        Write-Info "Исходная папка совпадает с папкой установки — файлы уже на месте."
        return
    }
    Write-Step "Копирую файлы в $installDir"
    New-Item -ItemType Directory -Path $installDir -Force | Out-Null
    $arguments = @(
        $source,
        $installDir,
        "/E", "/R:2", "/W:2",
        "/NFL", "/NDL", "/NJH", "/NJS", "/NP",
        "/XF", "config.json", "install.json", "state.json", "status.json",
        "learning.json", "last-warp.json", "pool.json", "bot.log", "bot.log.1", "bot.lock",
        "stop.flag", "tray.pid", "update.log", "watchdog.log", "start-error.log", "node-path.txt",
        "WARP AutoContinue.exe",
        "/XD", "updates", "runtime", "configs", "warp-tunnel", ".git", "dist"
    )
    & robocopy.exe @arguments 2>&1 | Out-Null
    if ($LASTEXITCODE -ge 8) { Fail "robocopy завершился с кодом $LASTEXITCODE." }
}

function Copy-Generator {
    $generatorSource = Join-Path $source "warp-tunnel"
    if (-not (Test-Path $generatorSource)) { return }
    if (-not $warpTunnelDir) {
        if (Test-Path (Join-Path $installDir "config.json")) {
            try {
                $current = Get-Content (Join-Path $installDir "config.json") -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($current.warpScript) {
                    $warpTunnelDir = Split-Path -Parent ([IO.Path]::GetFullPath($current.warpScript))
                }
            } catch { }
        }
    }
    if (-not $warpTunnelDir) { $warpTunnelDir = Join-Path $installDir "warp-tunnel" }
    Write-Step "Копирую WARP-генератор в $warpTunnelDir"
    New-Item -ItemType Directory -Path $warpTunnelDir -Force | Out-Null

    if ([IO.Path]::GetFullPath($generatorSource).TrimEnd('\') -ne $warpTunnelDir) {
        $arguments = @(
            $generatorSource,
            $warpTunnelDir,
            "/E", "/R:2", "/W:2",
            "/NFL", "/NDL", "/NJH", "/NJS", "/NP",
            "/XF", "warp-history.json", "warpset.log",
            "/XD", "configs", "tmp"
        )
        & robocopy.exe @arguments 2>&1 | Out-Null
        if ($LASTEXITCODE -ge 8) { Fail "robocopy генератора завершился с кодом $LASTEXITCODE." }
    }

    $settings = Join-Path $warpTunnelDir "warpset-settings.json"
    $settingsSource = Join-Path $generatorSource "warpset-settings.json"
    if ((-not (Test-Path $settings)) -and (Test-Path $settingsSource)) {
        Copy-Item $settingsSource $settings -Force
    }
}

function Install-Exe {
    $sourceExe = Join-Path $source "WARP AutoContinue.exe"
    if (-not (Test-Path $sourceExe)) { $sourceExe = Join-Path $source "app\WARP AutoContinue.exe" }
    $target = Join-Path $installDir "WARP AutoContinue.exe"

    if (Test-Path $sourceExe) {
        if ([IO.Path]::GetFullPath($sourceExe) -eq [IO.Path]::GetFullPath($target)) {
            Write-Info "EXE уже на месте."
            return
        }
        if (Test-Path $target) {
            try {
                Remove-Item $target -Force -ErrorAction Stop
            } catch {
                $old = "$target.old"
                Remove-Item $old -Force -ErrorAction SilentlyContinue
                try { Move-Item $target $old -Force -ErrorAction Stop } catch { }
            }
        }
        Copy-Item $sourceExe $target -Force
        return
    }

    $build = Join-Path $source "app\build-toggle.ps1"
    if (Test-Path $build) {
        Write-Step "Собираю WARP AutoContinue.exe"
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $build -OutputDir $installDir
        if ($LASTEXITCODE -ne 0) { Write-Warn "Не удалось собрать EXE. Бот будет работать без окна." }
        return
    }
    Write-Warn "EXE не найден — бот будет работать без окна управления."
}

function Write-Config {
    $configFile = Join-Path $installDir "config.json"
    if ((Test-Path $configFile) -and (-not $ForceConfig)) {
        Write-Info "Сохраняю существующий config.json."
        try {
            $current = Get-Content $configFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $changed = $false
            if (-not $current.updateRepo) {
                $current | Add-Member -NotePropertyName updateRepo -NotePropertyValue $Repo -Force
                $changed = $true
            }
            if ($changed) {
                $text = $current | ConvertTo-Json -Depth 20
                [IO.File]::WriteAllText($configFile, $text, (New-Object Text.UTF8Encoding($false)))
            }
        } catch { }
        return
    }

    Write-Step "Создаю config.json"
    $detected = $null
    try {
        $json = & $node (Join-Path $installDir "bot.mjs") --detect-json 2>$null
        $detected = $json | ConvertFrom-Json
    } catch { }

    $wg = Find-WgTunnel
    $oc = Find-OpenCode
    $warpScript = Join-Path $warpTunnelDir "warp-tunnel.mjs"

    $opencodeDb = if (Test-Path $oc.Db) { $oc.Db } elseif ($detected.opencodeDb) { $detected.opencodeDb } else { $oc.Db }
    $opencodeExe = if ($oc.Exe) { $oc.Exe } elseif ($detected.opencodeExe) { $detected.opencodeExe } else { "opencode.exe" }
    $wgDb = if (Test-Path $wg.Db) { $wg.Db } elseif ($detected.wgDb) { $detected.wgDb } else { $wg.Db }
    $wgSocket = if (Test-Path $wg.Socket) { $wg.Socket } elseif ($detected.wgSocket) { $detected.wgSocket } else { $wg.Socket }
    $wgKey = if (Test-Path $wg.Key) { $wg.Key } elseif ($detected.wgKey) { $detected.wgKey } else { $wg.Key }
    $wgAppExe = if ($wg.Exe) { $wg.Exe } elseif ($detected.wgAppExe) { $detected.wgAppExe } else { "wgtunnel.exe" }

    $config = [ordered]@{
        opencodeDb = $opencodeDb
        opencodeExe = $opencodeExe
        promptText = "продолжай"
        warpScript = $warpScript
        warpCmd = ($warpScript -replace '\.mjs$', '.cmd')
        wgDb = $wgDb
        wgSocket = $wgSocket
        wgKey = $wgKey
        wgAppExe = $wgAppExe
        keepWgTunnelApp = $true
        tunnelPreferIpv6 = $true
        tunnelDdnsAutoUpdate = $true
        keepTunnels = 5
        pruneConfigFiles = $true
        updateEnabled = $true
        updateRepo = $Repo
        updateAutoApply = $true
    }
    $configText = $config | ConvertTo-Json -Depth 20
    [IO.File]::WriteAllText($configFile, $configText, (New-Object Text.UTF8Encoding($false)))
    Write-Ok "config.json создан."
}

function Write-Manifest {
    $manifest = [ordered]@{
        installDir = $installDir
        warpTunnelDir = $warpTunnelDir
        nodePath = $node
        version = $version
        repo = $Repo
        autostart = (-not $NoAutostart)
        installedAt = (Get-Date).ToString("o")
    }
    $manifestText = $manifest | ConvertTo-Json -Depth 10
    [IO.File]::WriteAllText(
        (Join-Path $installDir "install.json"),
        $manifestText,
        (New-Object Text.UTF8Encoding($false))
    )
}

function Write-Registry {
    Write-Step "Регистрирую установку"
    New-Item -Path "HKCU:\Software\WARPAutoContinue" -Force | Out-Null
    Set-ItemProperty -Path "HKCU:\Software\WARPAutoContinue" -Name "InstallDir" -Value $installDir
    Set-ItemProperty -Path "HKCU:\Software\WARPAutoContinue" -Name "WarpTunnelDir" -Value $warpTunnelDir
    Set-ItemProperty -Path "HKCU:\Software\WARPAutoContinue" -Name "NodePath" -Value $node
    Set-ItemProperty -Path "HKCU:\Software\WARPAutoContinue" -Name "Version" -Value $version

    $uninstall = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\WARPAutoContinue"
    New-Item -Path $uninstall -Force | Out-Null
    Set-ItemProperty -Path $uninstall -Name "DisplayName" -Value "WARP AutoContinue"
    Set-ItemProperty -Path $uninstall -Name "DisplayVersion" -Value $version
    Set-ItemProperty -Path $uninstall -Name "Publisher" -Value "NetlApps"
    Set-ItemProperty -Path $uninstall -Name "InstallLocation" -Value $installDir
    Set-ItemProperty -Path $uninstall -Name "DisplayIcon" -Value (Join-Path $installDir "WARP AutoContinue.exe")
    Set-ItemProperty -Path $uninstall -Name "UninstallString" -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $installDir 'uninstall.ps1')`""
    Set-ItemProperty -Path $uninstall -Name "QuietUninstallString" -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$(Join-Path $installDir 'uninstall.ps1')`" -Quiet"
    Set-ItemProperty -Path $uninstall -Name "NoModify" -Value 1 -Type DWord
    Set-ItemProperty -Path $uninstall -Name "NoRepair" -Value 1 -Type DWord
    Write-Ok "Добавлено в «Программы и компоненты»."
}

function New-Shortcut([string]$Path, [string]$Target, [string]$Arguments, [string]$WorkingDirectory, [string]$IconPath, [string]$Description) {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($Path)
    $shortcut.TargetPath = $Target
    if ($Arguments) { $shortcut.Arguments = $Arguments }
    $shortcut.WorkingDirectory = $WorkingDirectory
    if ($IconPath -and (Test-Path $IconPath)) { $shortcut.IconLocation = $IconPath }
    if ($Description) { $shortcut.Description = $Description }
    $shortcut.Save()
}

function Write-Shortcuts {
    if ($NoShortcuts) { return }
    Write-Step "Создаю ярлыки"
    $exe = Join-Path $installDir "WARP AutoContinue.exe"
    $desktop = [Environment]::GetFolderPath("Desktop")
    $startMenu = Join-Path ([Environment]::GetFolderPath("Programs")) "WARP AutoContinue"
    if (Test-Path $desktop) {
        New-Shortcut -Path (Join-Path $desktop "WARP AutoContinue.lnk") -Target $exe -Arguments "" -WorkingDirectory $installDir -IconPath $exe -Description "WARP AutoContinue"
        Write-Ok "Ярлык на рабочем столе."
    }
    if (Test-Path (Split-Path -Parent $startMenu)) {
        New-Item -ItemType Directory -Path $startMenu -Force | Out-Null
        New-Shortcut -Path (Join-Path $startMenu "WARP AutoContinue.lnk") -Target $exe -Arguments "" -WorkingDirectory $installDir -IconPath $exe -Description "WARP AutoContinue"
        Write-Ok "Ярлык в меню «Пуск»."
    }
}

function Write-Autostart {
    if ($NoAutostart -or $NoShortcuts) { return }
    Write-Step "Включаю автозапуск при входе"
    $startup = [Environment]::GetFolderPath("Startup")
    if (-not (Test-Path $startup)) { return }
    $vbs = Join-Path $installDir "start-hidden.vbs"
    New-Shortcut -Path (Join-Path $startup "WARP AutoContinue (бот).lnk") -Target "wscript.exe" -Arguments "`"$vbs`" --startup" -WorkingDirectory $installDir -IconPath (Join-Path $installDir "WARP AutoContinue.exe") -Description "Запуск WARP AutoContinue при входе"
    Write-Ok "Автозапуск добавлен."
}

function Write-WatchdogTask {
    $watchdog = Join-Path $installDir "watchdog.ps1"
    if (-not (Test-Path $watchdog)) { return }
    $action = 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File \"' + $watchdog + '\"'
    $output = & schtasks.exe /Create /TN "WARP AutoContinue Watchdog" /SC MINUTE /MO 5 /TR $action /F 2>&1
    if ($LASTEXITCODE -eq 0) {
        Write-Ok "Watchdog task registered."
    } else {
        Write-Warn "Watchdog task: $($output -join ' ')"
    }
}

function Start-Installed {
    if ($NoLaunch) { return }
    Write-Step "Запускаю бота и окно управления"
    $vbs = Join-Path $installDir "start-hidden.vbs"
    if (Test-Path $vbs) {
        Start-Process -FilePath "wscript.exe" -ArgumentList "`"$vbs`"" -WorkingDirectory $installDir
    } else {
        Start-Process -FilePath $node -ArgumentList "`"$(Join-Path $installDir 'bot.mjs')`"" -WorkingDirectory $installDir -WindowStyle Hidden
    }
    Start-Sleep -Seconds 2
    $exe = Join-Path $installDir "WARP AutoContinue.exe"
    if (Test-Path $exe) { Start-Process -FilePath $exe -WorkingDirectory $installDir }
}

try {
    Write-Host "WARP AutoContinue — установка" -ForegroundColor Green
    Write-Host "Папка установки: $installDir"

    if ($FromGitHub) {
        $source = Download-ReleaseFromGitHub
    } else {
        if (-not $SourceDir) { $SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
        $source = [IO.Path]::GetFullPath($SourceDir).TrimEnd('\')
    }
    if (-not (Test-Path (Join-Path $source "bot.mjs"))) {
        Fail "В папке установки нет bot.mjs: $source"
    }
    $versionFile = Join-Path $source "version.json"
    if (Test-Path $versionFile) {
        try { $version = (Get-Content $versionFile -Raw -Encoding UTF8 | ConvertFrom-Json).version } catch { }
    }

    $node = Find-WorkingNode
    if (-not $node) {
        $node = Install-PortableNode
    } else {
        Write-Ok "Node.js: $node ($(& $node --version))"
    }
    $nodeDir = Split-Path -Parent $node
    if ($nodeDir.StartsWith($installDir, [StringComparison]::OrdinalIgnoreCase)) {
        $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
        if (-not $userPath) { $userPath = "" }
        if (-not ($userPath.Split(';') | Where-Object { $_ -and $_.TrimEnd('\') -eq $nodeDir.TrimEnd('\') })) {
            $newPath = if ($userPath) { "$nodeDir;$userPath" } else { $nodeDir }
            [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
            Write-Ok "Добавил $nodeDir в PATH пользователя."
        }
        $env:Path = "$nodeDir;$env:Path"
    }

    $wg = Find-WgTunnel
    $oc = Find-OpenCode
    if (-not (Test-Path $wg.Db)) {
        Write-Warn "База WG Tunnel не найдена: $($wg.Db)"
        Write-Warn "Установи WG Tunnel 2.6+, запусти его один раз и снова выполни установщик."
    } else {
        Write-Ok "WG Tunnel: $($wg.Db)"
    }
    if (-not $wg.Exe) {
        Write-Warn "wgtunnel.exe не найден. Бот сможет работать с демоном, но не откроет окно WG Tunnel."
    } else {
        Write-Ok "WG Tunnel app: $($wg.Exe)"
    }
    if (-not $oc.Exe) {
        Write-Warn "OpenCode CLI не найден."
        if (-not $SkipOpenCodeInstall) {
            $npm = Join-Path $nodeDir "npm.cmd"
            if (-not (Test-Path $npm)) {
                $npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue
                if ($npmCommand) { $npm = $npmCommand.Source }
            }
            if ($npm -and (Test-Path $npm)) {
                Write-Step "Устанавливаю OpenCode CLI через npm"
                & $npm install -g @opencode/cli --no-fund --no-audit
                if ($LASTEXITCODE -ne 0) { Write-Warn "npm install завершился с кодом $LASTEXITCODE." }
                $oc = Find-OpenCode
            } else {
                Write-Warn "npm не найден — установи OpenCode CLI вручную."
            }
        }
    } else {
        Write-Ok "OpenCode CLI: $($oc.Exe)"
    }
    if (-not (Test-Path $oc.Db)) {
        Write-Warn "База OpenCode ещё не создана: $($oc.Db)"
        Write-Warn "Запусти OpenCode хотя бы один раз, чтобы он создал базу."
    }

    Stop-Existing
    New-Item -ItemType Directory -Path $installDir -Force | Out-Null

    Copy-BotFiles
    if (-not $warpTunnelDir) {
        $existingConfig = Join-Path $installDir "config.json"
        if (Test-Path $existingConfig) {
            try {
                $current = Get-Content $existingConfig -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($current.warpScript) {
                    $warpTunnelDir = Split-Path -Parent ([IO.Path]::GetFullPath($current.warpScript))
                }
            } catch { }
        }
    }
    if (-not $warpTunnelDir) { $warpTunnelDir = Join-Path $installDir "warp-tunnel" }
    Copy-Generator
    Install-Exe

    Set-Content -Path (Join-Path $installDir "node-path.txt") -Value $node -Encoding ASCII
    Write-Config
    Write-Manifest
    Write-Registry
    Write-Shortcuts
    Write-Autostart
    Write-WatchdogTask

    Write-Step "Проверяю окружение"
    & $node (Join-Path $installDir "bot.mjs") --check
    if ($LASTEXITCODE -ne 0) {
        Write-Warn "Проверка нашла проблемы. Исправь их и запусти бота снова."
    }

    Start-Installed
    Write-Host ""
    Write-Host "Готово." -ForegroundColor Green
    Write-Host "Папка: $installDir"
    Write-Host "Обновления: GitHub $Repo (кнопка «Проверить обновления» в окне и трее)."
    if (-not $NonInteractive) {
        Write-Host "Нажми Enter, чтобы закрыть установщик..."
        Read-Host | Out-Null
    }
    exit 0
} catch {
    Write-Host ""
    Write-Host "ОШИБКА: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray
    if (-not $NonInteractive) {
        Write-Host "Нажми Enter, чтобы закрыть..."
        Read-Host | Out-Null
    }
    exit 1
} finally {
    foreach ($dir in $script:tempDirs) {
        Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
