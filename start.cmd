@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo   红警2素材工坊 RA2 Asset Studio
echo ============================================
if not exist "node_modules" (
  echo 正在安装依赖...
  call npm install
)
if not exist "dist\src\cli.js" (
  echo 正在编译 TypeScript...
  call npx tsc -p tsconfig.json
  if errorlevel 1 (
    echo 编译失败，请检查上面的错误信息
    pause
    exit /b 1
  )
)
echo 启动 Web 服务: http://127.0.0.1:7799
node dist\src\cli.js web --port 7799
pause
