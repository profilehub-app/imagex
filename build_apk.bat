@echo off
setlocal enabledelayedexpansion
set "PROJECT_ROOT=%~dp0"
chcp 65001 > nul
cd /d "%PROJECT_ROOT%"

set "BUILD_MODE=debug"
set "NO_GUI=0"
for %%A in (%*) do (
    if /I "%%~A"=="release" set "BUILD_MODE=release"
    if /I "%%~A"=="nogui" set "NO_GUI=1"
)

echo ========================================================
echo   IMAGEX - Compilador de APK Android [%BUILD_MODE%]
echo ========================================================
echo.

call "%PROJECT_ROOT%scripts\setup_android_env.bat"
if errorlevel 1 (
    if "%NO_GUI%"=="0" pause
    exit /b 1
)

where npm >nul 2>nul
if %errorlevel% neq 0 (
    echo.
    echo [ERRO] Node.js / npm nao encontrado no PATH do sistema!
    echo [ERROR] Node.js / npm not found in system PATH.
    echo.
    if "%NO_GUI%"=="0" pause
    exit /b 1
)

if not exist "%PROJECT_ROOT%frontend-mobile-preview" (
    echo.
    echo [ERRO] Pasta frontend-mobile-preview nao encontrada!
    echo [ERROR] frontend-mobile-preview folder not found.
    echo.
    if "%NO_GUI%"=="0" pause
    exit /b 1
)

echo.
echo [1/4] Compilando Bundle Web do Frontend (TypeScript + Vite)...
echo [1/4] Building Frontend Web Bundle...
cd /d "%PROJECT_ROOT%frontend-mobile-preview" || exit /b 1
if not exist node_modules\.bin\vite.cmd (
    call npm ci
    if errorlevel 1 exit /b 1
)
call npm run build
if !errorlevel! neq 0 (
    echo.
    echo [ERRO] Falha na compilacao do frontend.
    echo [ERROR] Frontend build failed.
    echo.
    cd /d "%PROJECT_ROOT%"
    if "%NO_GUI%"=="0" pause
    exit /b 1
)

echo.
echo [2/4] Empacotando Bundle Web em android-app\app\src\main\assets\web...
echo [2/4] Syncing Web Bundle into android-app\app\src\main\assets\web...
cd /d "%PROJECT_ROOT%" || exit /b 1
set "WEB_DIST_DIR=%PROJECT_ROOT%frontend-mobile-preview\dist"
set "WEB_ASSETS_DIR=%PROJECT_ROOT%android-app\app\src\main\assets\web"
if not exist "!WEB_DIST_DIR!\index.html" (
    echo.
    echo [ERRO] index.html nao encontrado em !WEB_DIST_DIR!
    echo [ERROR] index.html not found in !WEB_DIST_DIR!
    echo.
    if "%NO_GUI%"=="0" pause
    exit /b 1
)
if not exist "!WEB_ASSETS_DIR!" mkdir "!WEB_ASSETS_DIR!"
robocopy "!WEB_DIST_DIR!" "!WEB_ASSETS_DIR!" /MIR /NFL /NDL /NJH /NJS /NC /NS /NP > nul
if !errorlevel! geq 8 (
    echo.
    echo [ERRO] Falha ao copiar bundle web para assets\web robocopy exit !errorlevel!
    echo [ERROR] Failed to mirror web bundle to assets\web.
    echo.
    if "%NO_GUI%"=="0" pause
    exit /b 1
)
if not exist "!WEB_ASSETS_DIR!\index.html" (
    echo.
    echo [ERRO] Falha na validacao de !WEB_ASSETS_DIR!\index.html!
    echo [ERROR] Validation failed for !WEB_ASSETS_DIR!\index.html!
    echo.
    if "%NO_GUI%"=="0" pause
    exit /b 1
)

set "GRADLE_TASK=assembleDebug"
set "SOURCE_APK=%PROJECT_ROOT%android-app\app\build\outputs\apk\debug\app-debug.apk"
set "TARGET_APK=%PROJECT_ROOT%dist\IMAGEX-app-debug.apk"
set "TARGET_LABEL=dist\IMAGEX-app-debug.apk"
if /I "%BUILD_MODE%"=="release" (
    set "GRADLE_TASK=assembleRelease"
    set "SOURCE_APK=%PROJECT_ROOT%android-app\app\build\outputs\apk\release\app-release.apk"
    set "TARGET_APK=%PROJECT_ROOT%dist\IMAGEX-app-release.apk"
    set "TARGET_LABEL=dist\IMAGEX-app-release.apk"
)

echo.
echo [3/4] Compilando APK Android com Gradle (%GRADLE_TASK%)...
echo [3/4] Assembling Android APK with Gradle (%GRADLE_TASK%)...
cd /d "%PROJECT_ROOT%android-app" || exit /b 1
set "GRADLE_OFFLINE_FLAG="
if "%IMAGEX_GRADLE_OFFLINE%"=="1" set "GRADLE_OFFLINE_FLAG=--offline"
call "%PROJECT_ROOT%android-app\gradlew.bat" %GRADLE_TASK% --rerun-tasks %GRADLE_OFFLINE_FLAG%
if !errorlevel! neq 0 (
    echo.
    echo [ERRO] Falha ao compilar o APK no Gradle.
    echo [ERROR] Gradle APK build failed.
    echo.
    cd /d "%PROJECT_ROOT%"
    if "%NO_GUI%"=="0" pause
    exit /b 1
)

echo.
echo [4/4] Copiando APK para a pasta dist e atualizando data...
echo [4/4] Copying APK to dist folder and updating timestamp...
cd /d "%PROJECT_ROOT%"
if not exist "%PROJECT_ROOT%dist" mkdir "%PROJECT_ROOT%dist"

if not exist "!SOURCE_APK!" (
    echo.
    echo [ERRO] Arquivo APK gerado nao foi localizado em !SOURCE_APK!
    echo [ERROR] Generated APK file not found at !SOURCE_APK!
    echo.
    if "%NO_GUI%"=="0" pause
    exit /b 1
)

copy /Y "!SOURCE_APK!" "!TARGET_APK!" > nul
if !errorlevel! neq 0 (
    echo.
    echo [ERRO] Falha ao copiar o APK para a pasta dist!
    echo [ERROR] Failed to copy APK to dist folder!
    echo.
    if "%NO_GUI%"=="0" pause
    exit /b 1
)

powershell -NoProfile -Command "(Get-Item '!TARGET_APK!').LastWriteTime = Get-Date" 2>nul

echo.
echo ========================================================
echo   [SUCESSO / SUCCESS] APK Gerado e Atualizado
echo   Local: !TARGET_LABEL!
echo ========================================================
echo.
if "%NO_GUI%"=="0" pause
exit /b 0
