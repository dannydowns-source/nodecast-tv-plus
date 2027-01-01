@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\Install-Build297Preview.ps1" %*
if errorlevel 1 pause
