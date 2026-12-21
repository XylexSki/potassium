@echo off
rem Potassium home relay for Windows: double-click to start it. README, "Roblox relay server", explains it.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js isn't installed. Get the LTS version from https://nodejs.org, then double-click this again. & pause & exit /b 1)
if not exist node_modules\express (echo Installing, once... & call npm install)
call npm run home
pause
