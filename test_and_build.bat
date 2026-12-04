@echo off
chcp 65001 > nul
setlocal enabledelayedexpansion
set PYTHONUTF8=1
set PYTHONIOENCODING=utf-8
cd /d "%~dp0"

echo ==============================================================
echo       IMAGEX - Automated Verification and Build Tool
echo ==============================================================
echo.

echo [1/5] Checking Python syntax across core modules...
python -m py_compile src\main.py src\server\server.py src\core\models.py src\core\network_profiles.py src\server\safe_downloader.py src\validator\validator.py src\server\video_service.py src\server\music_router.py src\server\music_library.py src\server\music_import_service.py
if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Syntax errors detected in Python files!
    echo Please resolve the error above before continuing.
    echo.
    pause
    exit /b %errorlevel%
)
echo [OK] All Python files compiled with zero syntax errors!
echo.

echo [2/5] Running SRE i18n, Localization Parity and Music Regression Gatekeeper...
python scripts\verify_full_app_translations.py
if %errorlevel% neq 0 (
    echo.
    echo [ERROR] i18n Translation verification failed!
    echo Build blocked by SRE Gatekeeper due to missing keys or unlocalized text.
    echo.
    pause
    exit /b %errorlevel%
)
python -m pytest tests\test_music_ui_regression.py tests\test_music_library.py tests\test_music_router.py tests\test_music_catalog_router.py -q -p no:cacheprovider
if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Music regression suite failed!
    echo Build blocked to prevent regressions in the Music module.
    echo.
    pause
    exit /b %errorlevel%
)
echo [OK] Localization parity and Music regression suite verified: zero regressions!
echo.

echo [3/5] Building Frontend with Vite and TypeScript...
if exist "frontend-mobile-preview" (
    cd frontend-mobile-preview
    if not exist "node_modules" (
        echo Installing npm dependencies...
        call npm install
    )
    call npm run build
    if !errorlevel! neq 0 (
        set "build_error=!errorlevel!"
        echo.
        echo [ERROR] Frontend build failed with Vite / TypeScript!
        cd ..
        pause
        exit /b !build_error!
    )
    cd ..
    echo [OK] Frontend compiled successfully into the dist folder!
) else (
    echo [WARNING] Directory frontend-mobile-preview not found, skipping...
)
echo.

echo [4/5] Installing Python and build dependencies...
python scripts\install_dependencies.py --build
if errorlevel 1 (
    echo [ERROR] Python or Chromium dependency installation failed!
    pause
    exit /b 1
)
echo [OK] Playwright / Chromium engine ready!
echo.

echo ==============================================================
echo  Would you like to build the standalone executable (.exe) now?
echo  [1] Yes - Build complete binary with PyInstaller (Default)
echo  [2] No  - Verification only, keep ready for "start_server.bat"
echo ==============================================================
set /p CHOICE="Enter choice [1 or 2] (press ENTER for 1): "
if "%CHOICE%"=="" set CHOICE=1
if "%CHOICE%"=="2" (
    python scripts\install_dependencies.py
    if errorlevel 1 exit /b 1
    echo.
    echo ==============================================================
    echo  Verification complete! The application is tested and ready.
    echo  To launch in development server mode, run "start_server.bat".
    echo ==============================================================
    pause
    exit /b 0
)

echo.
echo [5/5] Building standalone executable with PyInstaller...
set "IMAGEX_PREPARED_CONNECTORS_FILE=%TEMP%\imagex-build-%RANDOM%-%RANDOM%\connectors.defaults.json"
python -m scripts.prepare_distribution_connectors --output "%IMAGEX_PREPARED_CONNECTORS_FILE%"
if errorlevel 1 exit /b 1
python -m PyInstaller imagex-build.spec --noconfirm

if %errorlevel% neq 0 (
    echo.
    echo [ERROR] PyInstaller executable build failed!
    pause
    exit /b %errorlevel%
)

echo.
echo ==============================================================
echo  SUCCESS! Executable built and available at: dist\IMAGEX.exe
echo ==============================================================
pause
