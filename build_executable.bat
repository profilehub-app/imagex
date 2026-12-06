@echo off
setlocal
chcp 65001 > nul
set PYTHONUTF8=1
cd /d "%~dp0"
echo ==============================================
echo  Building IMAGEX (Frontend + Executable)
echo ==============================================
echo.

echo [1/3] Building Frontend with Vite...
cd frontend-mobile-preview
call npm.cmd install
if errorlevel 1 goto :error
call npm.cmd run build
if errorlevel 1 goto :error
cd ..

echo.
echo [2/3] Installing Python and build dependencies...
if "%IMAGEX_OFFLINE_BUILD%"=="1" (
    python scripts\install_dependencies.py --build --offline
) else (
    python scripts\install_dependencies.py --build
)
if errorlevel 1 goto :error

echo.
echo [3/3] Generating executable with PyInstaller...
set "IMAGEX_BUILD_STAGE=%TEMP%\imagex-build-%RANDOM%-%RANDOM%"
mkdir "%IMAGEX_BUILD_STAGE%" > nul 2>&1
set "IMAGEX_PREPARED_CONNECTORS_FILE=%IMAGEX_BUILD_STAGE%\connectors.defaults.json"
python -m scripts.prepare_distribution_connectors --output "%IMAGEX_PREPARED_CONNECTORS_FILE%"
if errorlevel 1 goto :error
set "IMAGEX_VERSION_INFO_FILE=%IMAGEX_BUILD_STAGE%\version_info.py"
python scripts\generate_windows_version_info.py --output "%IMAGEX_VERSION_INFO_FILE%" > nul
if errorlevel 1 goto :error
python -m PyInstaller imagex-build.spec --noconfirm
if errorlevel 1 goto :error

echo.
echo ==============================================
echo  Done! Executable generated at dist\IMAGEX.exe
echo ==============================================
pause
exit /b 0

:error
echo.
echo [ERROR] Build failed. Check the messages above.
pause
exit /b 1
