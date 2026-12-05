@echo off
setlocal
set "NODE=node.exe"
if exist "%~dp0node-path.txt" (
  for /f "usebackq delims=" %%p in ("%~dp0node-path.txt") do set "NODE=%%p"
)
if not exist "%NODE%" set "NODE=node.exe"
"%NODE%" %*
exit /b %errorlevel%
