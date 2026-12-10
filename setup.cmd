@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is not installed, and this tool needs it.
  echo Install the LTS build from https://nodejs.org/ and run this file again.
  echo.
  pause
  exit /b 1
)
node setup.mjs
echo.
pause
