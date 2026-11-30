@echo off
setlocal
chcp 65001 > nul
cd /d "%~dp0"

echo ========================================================
echo  ImageX - Cloudflare Tunnel (acesso por link)
echo ========================================================
echo.

if exist "venv\Scripts\python.exe" (
    "venv\Scripts\python.exe" "scripts\start_mobile_tunnel.py"
) else if exist "%LOCALAPPDATA%\Python\pythoncore-3.14-64\python.exe" (
    "%LOCALAPPDATA%\Python\pythoncore-3.14-64\python.exe" "scripts\start_mobile_tunnel.py"
) else (
    where py >nul 2>nul
    if not errorlevel 1 (
        py "scripts\start_mobile_tunnel.py"
    ) else (
        python "scripts\start_mobile_tunnel.py"
    )
)

set "RESULT=%errorlevel%"
if /i not "%~1"=="--no-pause" pause
exit /b %RESULT%
