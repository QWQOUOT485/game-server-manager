@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "node_modules" (
  echo [Info] 首次執行，正在安裝相依套件...
  call npm install
)
if not exist "apps\desktop\dist\main.js" (
  echo [Info] 正在編譯程式...
  call npm run build
)
start "" cmd /c "npm --workspace=@gsm/desktop run start"
