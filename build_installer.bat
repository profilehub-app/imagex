@echo off
setlocal
chcp 65001 > nul
set PYTHONUTF8=1
cd /d "%~dp0"
echo ==============================================
echo  Building IMAGEX Windows Installer (Setup.exe)
echo ==============================================
echo.

echo [1/4] Building Frontend with Vite...
cd frontend-mobile-preview
if not exist "node_modules" (
    call npm.cmd install
    if errorlevel 1 goto :error
)
call npm.cmd run build
if errorlevel 1 goto :error
cd ..

echo.
echo [2/4] Installing Python and build dependencies...
if "%IMAGEX_OFFLINE_BUILD%"=="1" (
    python scripts\install_dependencies.py --build --offline
) else (
    python scripts\install_dependencies.py --build
)
if errorlevel 1 goto :error

echo.
echo [3/4] Building onedir distribution with PyInstaller...
set "IMAGEX_STAGE_DIR=%TEMP%\imagex-installer-build-%RANDOM%-%RANDOM%"
mkdir "%IMAGEX_STAGE_DIR%" > nul 2>&1
set "IMAGEX_PREPARED_CONNECTORS_FILE=%IMAGEX_STAGE_DIR%\connectors.defaults.json"
python -m scripts.prepare_distribution_connectors --output "%IMAGEX_PREPARED_CONNECTORS_FILE%"
if errorlevel 1 goto :error

set "IMAGEX_VERSION_INFO_FILE=%IMAGEX_STAGE_DIR%\version_info.py"
for /f "usebackq delims=" %%V in (`python scripts\generate_windows_version_info.py --output "%IMAGEX_VERSION_INFO_FILE%" --print-version`) do set "APP_VERSION=%%V"
if errorlevel 1 goto :error
if "%APP_VERSION%"=="" goto :error

set "IMAGEX_BUILD_MODE=onedir"
python -m PyInstaller imagex-build.spec --noconfirm
if errorlevel 1 goto :error

if not exist "dist\IMAGEX\IMAGEX.exe" (
    echo [ERROR] Expected onedir output at dist\IMAGEX\IMAGEX.exe was not produced.
    goto :error
)
echo installed> "dist\IMAGEX\.imagex-installed"

echo.
echo [4/4] Compiling Inno Setup installer (IMAGEX-Setup-%APP_VERSION%.exe)...
set "ISCC_EXE="
for %%I in (ISCC.exe) do if not "%%~$PATH:I"=="" set "ISCC_EXE=%%~$PATH:I"
if not defined ISCC_EXE if exist "%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe" set "ISCC_EXE=%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe"
if not defined ISCC_EXE if exist "%ProgramFiles%\Inno Setup 6\ISCC.exe" set "ISCC_EXE=%ProgramFiles%\Inno Setup 6\ISCC.exe"
if not defined ISCC_EXE if exist "%LocalAppData%\Programs\Inno Setup 6\ISCC.exe" set "ISCC_EXE=%LocalAppData%\Programs\Inno Setup 6\ISCC.exe"

if not defined ISCC_EXE (
    echo.
    echo [ERROR] Inno Setup 6 ^(ISCC.exe^) was not found on this machine.
    echo Install it with: winget install JRSoftware.InnoSetup
    echo Then re-run build_installer.bat.
    goto :error
)

"%ISCC_EXE%" /DMyAppVersion=%APP_VERSION% installer\imagex.iss
if errorlevel 1 goto :error

echo.
echo ==============================================
echo  Done! Installer generated at:
echo  dist\installer\IMAGEX-Setup-%APP_VERSION%.exe
echo ==============================================
if not "%IMAGEX_NO_PAUSE%"=="1" pause
exit /b 0

:error
echo.
echo [ERROR] Installer build failed. Check the messages above.
if not "%IMAGEX_NO_PAUSE%"=="1" pause
exit /b 1
