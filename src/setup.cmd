@echo off
rem First start: installs what Clanban needs, and makes its shortcut. Called by Clanban.cmd.
where node >nul 2>nul || (
  echo Clanban needs Node.js 20 or newer. Install it from https://nodejs.org and start Clanban again.
  goto :eof
)
echo Installing Clanban. This happens once and can take a few minutes.
call npm ci --no-fund --no-audit
if errorlevel 1 goto :eof
powershell -NoProfile -ExecutionPolicy Bypass -File src\shortcut.ps1
