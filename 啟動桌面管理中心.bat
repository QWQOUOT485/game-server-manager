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
if not exist "apps\desktop\dist\main.js" (
  echo [Info] Building desktop app...
  call npm run build
  if errorlevel 1 (
    echo [Error] Build failed.
    pause
    exit /b 1
  )
)
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0apps\desktop"
