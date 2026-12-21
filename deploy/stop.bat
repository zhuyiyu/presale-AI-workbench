@echo off
setlocal
set "WB_APP=%~dp0app\server.mjs"
if not exist "%WB_APP%" for %%I in ("%~dp0..\app\server.mjs") do set "WB_APP=%%~fI"
powershell -NoProfile -Command "$pattern='(?i)\s'+[char]34+[regex]::Escape($env:WB_APP)+[char]34+'\s*$'; Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match $pattern } | ForEach-Object { Stop-Process -Id $_.ProcessId -ErrorAction Stop }"
exit /b %errorlevel%
