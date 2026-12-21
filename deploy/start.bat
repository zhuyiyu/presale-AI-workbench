@echo off
setlocal EnableExtensions
chcp 65001 >nul

set "BASE_DIR=%~dp0"
if exist "%BASE_DIR%app\server.mjs" (
  set "ROOT=%BASE_DIR%"
) else (
  for %%I in ("%BASE_DIR%..") do set "ROOT=%%~fI\"
)

set "NODE_BIN="
if exist "%ROOT%runtime\node.exe" (
  set "NODE_BIN=%ROOT%runtime\node.exe"
) else (
  for /f "delims=" %%N in ('where node 2^>nul') do (
    if not defined NODE_BIN set "NODE_BIN=%%N"
  )
)

if not defined NODE_BIN (
  echo [ERROR] Node.js 22+ not found. Please use the Windows Portable ZIP or install Node.js 22+.
  pause
  exit /b 1
)

if not defined HOST set "HOST=127.0.0.1"
if not defined PORT set "PORT=8080"
if not defined DATA_DIR set "DATA_DIR=%ROOT%data"
if not defined WB_BACKUP_DIR set "WB_BACKUP_DIR=%ROOT%backups"
if not defined WB_ENABLE_NEWS set "WB_ENABLE_NEWS=false"

if not exist "%DATA_DIR%" mkdir "%DATA_DIR%"
if not exist "%WB_BACKUP_DIR%" mkdir "%WB_BACKUP_DIR%"
if not exist "%ROOT%app\public\apps.js" (
  if exist "%ROOT%app\public\apps.example.js" copy /Y "%ROOT%app\public\apps.example.js" "%ROOT%app\public\apps.js" >nul
)

echo [presale-AI-workbench] Starting on http://%HOST%:%PORT%/
echo [presale-AI-workbench] Data dir: %DATA_DIR%
echo [presale-AI-workbench] Keep this window open while using the workbench. Press Ctrl+C to stop.

if not defined WB_NO_BROWSER start "" /B powershell -NoProfile -Command "$url='http://127.0.0.1:'+$env:PORT; for($i=0;$i -lt 30;$i++){Start-Sleep -Milliseconds 400; try{if((Invoke-RestMethod ($url+'/health') -TimeoutSec 1).ok){Start-Process $url;break}}catch{}}"
"%NODE_BIN%" "%ROOT%app\server.mjs"
endlocal
