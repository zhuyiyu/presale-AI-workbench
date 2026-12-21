@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
if exist "%SCRIPT_DIR%..\runtime\node.exe" (
  "%SCRIPT_DIR%..\runtime\node.exe" "%SCRIPT_DIR%wb.mjs" %*
) else (
  node "%SCRIPT_DIR%wb.mjs" %*
)
exit /b %ERRORLEVEL%
