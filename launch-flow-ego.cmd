@echo off
setlocal
cd /d "%~dp0"
if not exist "dist\scripts\launch-browser.js" (
  call npm run build
)
set "FLOW_BROWSER_BACKEND=ego"
node "dist\scripts\launch-browser.js" %*
