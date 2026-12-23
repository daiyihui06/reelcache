@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================================
echo  Reelcache - 本机审阅台
echo  启动后浏览器自动打开 http://127.0.0.1:8765/ （仅本机可访问）
echo  关闭窗口或按 Ctrl+C 停止服务
echo ============================================================
echo.
python run.py --project projects/demo
echo.
pause
