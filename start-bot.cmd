@echo off
chcp 65001 >nul
title WARP AutoContinue
cd /d "%~dp0"
node bot.mjs --console %*
if errorlevel 1 pause
