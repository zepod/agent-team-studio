@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Install Node.js 20 or later first. & pause & exit /b 1)
node src/open.mjs
if errorlevel 1 pause
