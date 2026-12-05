param(
  [switch]$CopyToDesktop,
  [string]$OutputDir = ""
)

$ErrorActionPreference = "Stop"

$appDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$botDir = Split-Path -Parent $appDir
$source = Join-Path $appDir "WarpBotToggle.cs"
$icon = Join-Path $appDir "warp-bot.ico"
$outDir = if ($OutputDir) { $OutputDir } else { $botDir }
$out = Join-Path $outDir "WARP AutoContinue.exe"

$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
  $csc = "C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe"
}
if (-not (Test-Path $csc)) {
  throw "csc.exe не найден. Нужен .NET Framework 4.x."
}

& $csc /nologo /target:winexe /codepage:65001 `
  "/out:$out" `
  "/win32icon:$icon" `
  /r:System.dll /r:System.Core.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll /r:System.Web.Extensions.dll `
  "$source"

if ($LASTEXITCODE -ne 0) {
  throw "Ошибка компиляции: $LASTEXITCODE"
}

Write-Host "Готово: $out"
if ($CopyToDesktop) {
  $desktop = [Environment]::GetFolderPath("Desktop")
  if (Test-Path $desktop) {
    Copy-Item $out (Join-Path $desktop "WARP AutoContinue.exe") -Force
    Write-Host "Скопировано на рабочий стол: $desktop"
  }
}
