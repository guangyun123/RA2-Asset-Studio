@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   红警2素材工坊 · 桌面版
echo ============================================
if not exist "dist\src\cli.js" (
  echo 正在编译 TypeScript...
  call npx tsc -p tsconfig.json
  if errorlevel 1 ( echo 编译失败 & pause & exit /b 1 )
)
if not exist "node_modules\electron\dist\electron.exe" (
  echo 正在安装 Electron 运行时...
  call npm install
  if not exist "node_modules\electron\dist\electron.exe" (
    echo 下载 Electron 二进制...
    set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
    node node_modules\electron\install.js
  )
)
node scripts\desktop.js
if errorlevel 1 pause
