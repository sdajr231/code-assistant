@echo off
setlocal
cd /d "%~dp0"

where node.exe >nul 2>nul
if errorlevel 1 goto missing_node
where npm.cmd >nul 2>nul
if errorlevel 1 goto missing_node
where git.exe >nul 2>nul
if errorlevel 1 goto missing_git

if not exist "node_modules\next\package.json" (
  call npm.cmd ci
  if errorlevel 1 goto failed
)

echo Open the Local address printed by Next.js in your browser.
echo Keep this window open while using Coding Agent. Press Ctrl+C to stop it.
call npm.cmd run dev
if errorlevel 1 goto failed
exit /b 0

:missing_node
echo Install Node.js 22.18 or newer with npm, then run this file again.
pause
exit /b 1

:missing_git
echo Install Git and add it to PATH, then run this file again.
pause
exit /b 1

:failed
echo Coding Agent could not start. Review the output above.
pause
exit /b 1
