@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
node "%~dp0warp-tunnel.mjs" %*
set "code=%errorlevel%"
echo.
if not "%code%"=="0" echo [ERROR] exit code %code%
echo Окно закроется через 10 секунд.
ping -n 11 127.0.0.1 >nul
exit /b %code%
