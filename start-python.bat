@echo off
cd /d "%~dp0"
echo Starting Mini FPS server on http://localhost:3000
py server.py
if errorlevel 1 python server.py
pause
