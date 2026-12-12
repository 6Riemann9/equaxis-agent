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
set "EQUAXIS_REFRESH_BRAND_ICON=1"
node "%~dp0scripts\hub-daemon.mjs" stop >nul 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -Command "$root = $env:EQUAXIS_DESKTOP_DIR; $repo = Split-Path -Parent $root; if ($root) { $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.IndexOf($root, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.Name -match '^(equaxis-desktop|EquaxisDesktop)\.exe$') -or ($_.CommandLine -and (($_.CommandLine.IndexOf($root, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -match 'dist[\\/]main[\\/](index|bridge-server)\.mjs|scripts[\\/](dev|start)\.mjs|vite[\\/]bin[\\/]vite\.js|(equaxis-desktop|EquaxisDesktop)\.exe') -or ($repo -and $_.CommandLine.IndexOf($repo, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -match 'scripts[\\/]hub-daemon\.mjs'))) }; if ($procs) { Write-Host '[dev] 正在清理本仓库残留的旧桌面端开发进程...'; $procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 300 } }"

echo [dev] 正在刷新品牌开发二进制与 Windows 图标缓存，并启动 Equaxis Desktop...
call npm --prefix desktop run dev
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
  echo.
  echo [错误] 桌面端开发服务异常退出，退出码: %EXIT_CODE%
  pause
)

exit /b %EXIT_CODE%
