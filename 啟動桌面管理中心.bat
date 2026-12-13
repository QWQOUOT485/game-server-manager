@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo [Info] Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo [Error] npm install failed.
    pause
    exit /b 1
  )
  if not exist "node_modules\electron\dist\electron.exe" (
    node "node_modules\electron\install.js"
    if errorlevel 1 (
      echo [Error] Electron binary install failed.
      pause
      exit /b 1
    )
  )
)
set "NEED_BUILD=0"
if not exist "packages\core\dist\index.js" set "NEED_BUILD=1"
if not exist "packages\adapters\dist\index.js" set "NEED_BUILD=1"
if not exist "packages\agent-protocol\dist\index.js" set "NEED_BUILD=1"
if not exist "packages\discord-bot\dist\index.js" set "NEED_BUILD=1"
if not exist "apps\desktop\dist\main.js" set "NEED_BUILD=1"
if "%NEED_BUILD%"=="1" (
  echo [Info] Building workspace and desktop app...
  call npm run build
  if errorlevel 1 (
    echo [Error] Build failed.
    pause
    exit /b 1
  )
)
set "ELECTRON_RUN_AS_NODE="
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0apps\desktop"
