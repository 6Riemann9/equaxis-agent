@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

echo ========================================================
echo   Equaxis Desktop 一键热更新开发启动器
echo   - 渲染层改动 (desktop\src\renderer): Vite HMR 实时生效
echo   - 主进程/Preload/协议改动: 自动重编译并重启桌面端
echo   - 停止方式: 关闭此控制台窗口或托盘右键点击 退出
echo ========================================================
echo.

set "EQUAXIS_DESKTOP_DIR=%~dp0desktop"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$root = $env:EQUAXIS_DESKTOP_DIR; if ($root) { $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($root, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -match 'dist[\\/]main[\\/](index|bridge-server)\.mjs|scripts[\\/]dev\.mjs|vite[\\/]bin[\\/]vite\.js' }; if ($procs) { Write-Host '[dev] 正在清理本仓库残留的旧桌面端开发进程...'; $procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 300 } }"

call npm --prefix desktop run dev
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo.
  echo [错误] 桌面端开发服务异常退出，退出码: %EXIT_CODE%
  pause
)

exit /b %EXIT_CODE%
