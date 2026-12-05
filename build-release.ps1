param(
    [string]$Version = "",
    [string]$Repo = "NetlApps/warp-autocontinue",
    [switch]$NoUpload,
    [switch]$NoBuildExe,
    [switch]$Clean
)

$ErrorActionPreference = "Stop"
$botDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $botDir

$versionFile = Join-Path $botDir "version.json"
if (-not (Test-Path $versionFile)) { throw "Не найден version.json" }
$versionData = Get-Content $versionFile -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Version) {
    $versionData.version = $Version
    $versionData | ConvertTo-Json -Depth 5 | Set-Content $versionFile -Encoding UTF8
}
$version = $versionData.version
if (-not $version) { throw "В version.json нет поля version" }

$distRoot = Join-Path $botDir "dist"
$packageName = "warp-autocontinue-$version"
$packageDir = Join-Path $distRoot $packageName
$zipPath = Join-Path $distRoot "$packageName.zip"
$shaPath = "$zipPath.sha256"
$checksumsPath = Join-Path $distRoot "checksums.txt"

if ($Clean -and (Test-Path $distRoot)) {
    Remove-Item $distRoot -Recurse -Force
}
if (Test-Path $packageDir) {
    Remove-Item $packageDir -Recurse -Force
}
New-Item -ItemType Directory -Path $packageDir -Force | Out-Null

if (-not $NoBuildExe) {
    Write-Host "Собираю WARP AutoContinue.exe..." -ForegroundColor Cyan
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $botDir "app\build-toggle.ps1")
    if ($LASTEXITCODE -ne 0) { throw "Ошибка сборки EXE" }
}

$rootFiles = @(
    "bot.mjs",
    "version.json",
    "README.md",
    "CHANGELOG.md",
    "install.ps1",
    "uninstall.ps1",
    "apply-update.ps1",
    "setup.cmd",
    "start-hidden.vbs",
    "stop-hidden.vbs",
    "start-bot.cmd",
    "check.cmd",
    "status.cmd",
    "node.cmd",
    "tray.ps1",
    "watchdog.ps1",
    "rollback.ps1",
    "WARP AutoContinue.exe"
)
foreach ($file in $rootFiles) {
    $full = Join-Path $botDir $file
    if (Test-Path $full) {
        Copy-Item $full (Join-Path $packageDir $file) -Force
    } else {
        Write-Warning "Пропускаю отсутствующий файл: $file"
    }
}

foreach ($dir in @("lib", "app")) {
    $source = Join-Path $botDir $dir
    if (Test-Path $source) {
        Copy-Item $source (Join-Path $packageDir $dir) -Recurse -Force
    }
}

# Only runtime files of the generator: no user tunnels, history, logs or tmp.
$generatorSource = Join-Path $botDir "warp-tunnel"
$generatorTarget = Join-Path $packageDir "warp-tunnel"
if (Test-Path $generatorSource) {
    New-Item -ItemType Directory -Path $generatorTarget -Force | Out-Null
    $generatorFiles = @(
        "warp-tunnel.mjs",
        "warp-tunnel.cmd",
        "awg-constants.mjs",
        "warp-diversity.mjs",
        "quic.js",
        "read-secret.ps1",
        "warpset-settings.json",
        "README.md"
    )
    foreach ($file in $generatorFiles) {
        $full = Join-Path $generatorSource $file
        if (Test-Path $full) {
            Copy-Item $full (Join-Path $generatorTarget $file) -Force
        }
    }
}

# Never ship machine-specific data, even if it appears in the working tree.
$forbidden = @(
    "config.json",
    "install.json",
    "state.json",
    "status.json",
    "learning.json",
    "last-warp.json",
    "pool.json",
    "bot.log",
    "bot.lock",
    "stop.flag",
    "tray.pid",
    "update.log",
    "start-error.log",
    "node-path.txt"
)
foreach ($file in $forbidden) {
    $full = Join-Path $packageDir $file
    if (Test-Path $full) { Remove-Item $full -Force }
}
foreach ($dir in @("updates", "dist", ".git", "warp-tunnel\configs", "warp-tunnel\tmp")) {
    $full = Join-Path $packageDir $dir
    if (Test-Path $full) { Remove-Item $full -Recurse -Force }
}

$checkVersion = Get-Content (Join-Path $packageDir "version.json") -Raw -Encoding UTF8 | ConvertFrom-Json
if ($checkVersion.version -ne $version) { throw "version.json в пакете не совпадает с $version" }
if (-not (Test-Path (Join-Path $packageDir "bot.mjs"))) { throw "В пакете нет bot.mjs" }
if (-not (Test-Path (Join-Path $packageDir "WARP AutoContinue.exe"))) {
    Write-Warning "В пакете нет WARP AutoContinue.exe — установщик попробует собрать его на месте."
}

if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
Write-Host "Упаковываю $zipPath..." -ForegroundColor Cyan
Compress-Archive -Path (Join-Path $packageDir "*") -DestinationPath $zipPath -CompressionLevel Optimal

$hash = (Get-FileHash $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
"$hash  $packageName.zip" | Set-Content $shaPath -Encoding ASCII
Copy-Item $shaPath $checksumsPath -Force

Write-Host ""
Write-Host "Готово: $zipPath" -ForegroundColor Green
Write-Host "SHA256: $hash"
Write-Host "Размер: $([Math]::Round((Get-Item $zipPath).Length / 1MB, 2)) МБ"

if (-not $NoUpload) {
    Write-Host ""
    Write-Host "Публикую релиз v$version в GitHub ($Repo)..." -ForegroundColor Cyan
    $repoCheck = & gh repo view $Repo --json name 2>$null
    if ($LASTEXITCODE -ne 0) {
        throw "Репозиторий $Repo не найден. Создай его или укажи другой -Repo."
    }

    $tag = "v$version"
    $notes = "WARP AutoContinue $version"
    $changelog = Join-Path $botDir "CHANGELOG.md"
    if (Test-Path $changelog) {
        $notes = Get-Content $changelog -Raw -Encoding UTF8
    }

    $savedErrorAction = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    & gh release view $tag --repo $Repo 2>&1 | Out-Null
    $releaseExists = ($LASTEXITCODE -eq 0)
    if ($releaseExists) {
        & gh release edit $tag --repo $Repo --title "WARP AutoContinue $version" --notes $notes 2>&1 | Out-Null
        & gh release upload $tag $zipPath $shaPath $checksumsPath --repo $Repo --clobber 2>&1 | Out-Null
    } else {
        & gh release create $tag $zipPath $shaPath $checksumsPath --repo $Repo --title "WARP AutoContinue $version" --notes $notes 2>&1 | Out-Null
    }
    $releaseCode = $LASTEXITCODE
    $ErrorActionPreference = $savedErrorAction
    if ($releaseCode -ne 0) { throw "Не удалось опубликовать релиз" }
    Write-Host "Релиз опубликован: https://github.com/$Repo/releases/tag/$tag" -ForegroundColor Green
}
