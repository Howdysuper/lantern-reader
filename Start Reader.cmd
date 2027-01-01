@echo off
title Lantern Reader (keep this window open while you listen)
cd /d "%~dp0"
start "" /min cmd /c "timeout /t 2 /nobreak >nul & start chrome http://localhost:4820 || start http://localhost:4820"
node server.mjs
pause
