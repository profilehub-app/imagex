@echo off
rem Called by the build launcher; keep environment changes in its setlocal scope.
if not defined ANDROID_HOME if defined ANDROID_SDK_ROOT set "ANDROID_HOME=%ANDROID_SDK_ROOT%"
if not defined ANDROID_HOME if exist "%LOCALAPPDATA%\Android\Sdk\platforms" set "ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk"
if not defined ANDROID_HOME goto sdk_error
if defined ANDROID_SDK_ROOT if /I not "%ANDROID_SDK_ROOT%"=="%ANDROID_HOME%" (
    echo [ERROR] ANDROID_HOME and ANDROID_SDK_ROOT point to different directories.
    exit /b 1
)
set "ANDROID_SDK_ROOT=%ANDROID_HOME%"
if not exist "%ANDROID_HOME%\platforms\android-36\android.jar" goto sdk_error
if not exist "%ANDROID_HOME%\build-tools\36.0.0\aapt2.exe" goto sdk_error
if defined JAVA_HOME goto check_java_home
where java >nul 2>nul
if not errorlevel 1 exit /b 0
if exist "%ProgramFiles%\Android\Android Studio\jbr\bin\java.exe" set "JAVA_HOME=%ProgramFiles%\Android\Android Studio\jbr"
:check_java_home
if defined JAVA_HOME if exist "%JAVA_HOME%\bin\java.exe" exit /b 0
echo [ERROR] Java not found. Set JAVA_HOME to a compatible JDK, preferably JDK 17.
exit /b 1
:sdk_error
echo [ERROR] Android SDK Platform 36 or Build Tools 36.0.0 missing. Set ANDROID_HOME and install them using SDK Manager.
exit /b 1
