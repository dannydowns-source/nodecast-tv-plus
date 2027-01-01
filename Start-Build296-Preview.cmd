@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\Install-Build296Preview.ps1" %*
if errorlevel 1 pause
