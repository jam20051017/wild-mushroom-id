@echo off
chcp 65001 >nul
cd /d "%~dp0"

where python >nul 2>nul
if %errorlevel%==0 (
    python server.py %*
    goto :end
)

where py >nul 2>nul
if %errorlevel%==0 (
    py -3 server.py %*
    goto :end
)

echo [ERROR] 未找到 Python。请先安装 Python 3.9 或更高版本。
pause

:end
