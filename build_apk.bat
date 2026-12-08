@echo off
setlocal enabledelayedexpansion
set "PROJECT_ROOT=%~dp0"
chcp 65001 > nul
cd /d "%PROJECT_ROOT%"

echo ========================================================
echo   IMAGEX - Compilador de APK Android / Android APK Build
echo ========================================================
echo.

call "%PROJECT_ROOT%scripts\setup_android_env.bat"
if errorlevel 1 (
    if "%~1"=="" pause
    exit /b 1
)

where npm >nul 2>nul
if %errorlevel% neq 0 (
    echo.
    echo [ERRO] Node.js / npm nao encontrado no PATH do sistema!
    echo [ERROR] Node.js / npm not found in system PATH.
    echo.
    if "%~1"=="" pause
    exit /b 1
)

if not exist "%PROJECT_ROOT%frontend-mobile-preview" (
    echo.
    echo [ERRO] Pasta frontend-mobile-preview nao encontrada!
    echo [ERROR] frontend-mobile-preview folder not found.
    echo.
    if "%~1"=="" pause
    exit /b 1
)

echo.
echo [1/3] Compilando Bundle Web do Frontend (TypeScript + Vite)...
echo [1/3] Building Frontend Web Bundle...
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
    if "%~1"=="" pause
    exit /b 1
)

echo.
echo [2/3] Compilando APK Android com Gradle (forçando montagem nova)...
echo [2/3] Assembling Android APK with Gradle (fresh packaging)...
cd /d "%PROJECT_ROOT%android-app" || exit /b 1
set "GRADLE_OFFLINE_FLAG="
if "%IMAGEX_GRADLE_OFFLINE%"=="1" set "GRADLE_OFFLINE_FLAG=--offline"
call "%PROJECT_ROOT%android-app\gradlew.bat" assembleDebug --rerun-tasks %GRADLE_OFFLINE_FLAG%
if !errorlevel! neq 0 (
    echo.
    echo [ERRO] Falha ao compilar o APK no Gradle.
    echo [ERROR] Gradle APK build failed.
    echo.
    cd /d "%PROJECT_ROOT%"
    if "%~1"=="" pause
    exit /b 1
)

echo.
echo [3/3] Copiando APK para a pasta dist e atualizando data...
echo [3/3] Copying APK to dist folder and updating timestamp...
cd /d "%PROJECT_ROOT%"
if not exist "%PROJECT_ROOT%dist" mkdir "%PROJECT_ROOT%dist"

set "SOURCE_APK=%PROJECT_ROOT%android-app\app\build\outputs\apk\debug\app-debug.apk"
set "TARGET_APK=%PROJECT_ROOT%dist\IMAGEX-app-debug.apk"

if not exist "!SOURCE_APK!" (
    echo.
    echo [ERRO] Arquivo APK gerado nao foi localizado em !SOURCE_APK!
    echo [ERROR] Generated APK file not found at !SOURCE_APK!
    echo.
    if "%~1"=="" pause
    exit /b 1
)

copy /Y "!SOURCE_APK!" "!TARGET_APK!" > nul
if !errorlevel! neq 0 (
    echo.
    echo [ERRO] Falha ao copiar o APK para a pasta dist!
    echo [ERROR] Failed to copy APK to dist folder!
    echo.
    if "%~1"=="" pause
    exit /b 1
)

:: Atualiza a data/hora do arquivo no Windows para o momento exato da conclusao
powershell -NoProfile -Command "(Get-Item '!TARGET_APK!').LastWriteTime = Get-Date" 2>nul

echo.
echo ========================================================
echo   [SUCESSO / SUCCESS] APK Gerado e Atualizado!
echo   Local: dist\IMAGEX-app-debug.apk
echo ========================================================
echo.
echo O instalador APK esta pronto na pasta dist com data e hora atualizadas.
echo.
if "%~1"=="" pause
exit /b 0
