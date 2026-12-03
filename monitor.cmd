@echo off
cd /d "%~dp0"
where pyw.exe >nul 2>nul
if not errorlevel 1 (
    start "" pyw.exe -3 "%~dp0monitor.py"
    exit /b
)
py -3 "%~dp0monitor.py"
