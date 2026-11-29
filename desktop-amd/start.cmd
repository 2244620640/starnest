@echo off
chcp 65001 >nul
setlocal

rem ============================================================
rem  StarNest (xing chao) - Windows one-click launcher
rem  NOTE: keep this file ASCII-only. cmd.exe mis-parses batch files
rem  that contain multi-byte (Chinese) characters and splits lines,
rem  which produced "xxx is not recognized as an internal command".
rem  Node/tsx print UTF-8 Chinese fine after "chcp 65001".
rem  Priority: node in PATH -> node bundled with DeepSeek Harness
rem ============================================================

cd /d "%~dp0"

set "NODE_EXE="
where node >nul 2>nul
if %errorlevel%==0 (
  for /f "delims=" %%i in ('where node') do (
    set "NODE_EXE=%%i"
    goto :found
  )
)

if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" (
  set "NODE_EXE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
)

:found
if "%NODE_EXE%"=="" (
  echo [ERROR] Node.js not found.
  echo         Install Node.js 22+ or add node.exe to PATH.
  pause
  exit /b 1
)

echo.
echo   StarNest - private AI workbench
echo   Node: %NODE_EXE%
echo.

"%NODE_EXE%" scripts\start.mjs %*

if errorlevel 1 (
  echo.
  echo [HINT] Startup failed. Run: "%NODE_EXE%" scripts\doctor.mjs
  pause
)
endlocal
