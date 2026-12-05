@echo off
chcp 65001 >nul
cd /d "%~dp0"
call "%~dp0node.cmd" bot.mjs --status
pause
