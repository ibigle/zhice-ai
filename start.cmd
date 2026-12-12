@echo off
rem career-ops -- start the web app (double-click friendly)
rem Pass extra args through, e.g.:  start.cmd -NoBrowser
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
if errorlevel 1 pause
