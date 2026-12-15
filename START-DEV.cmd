@echo off
cd /d "%~dp0"
echo Dang tat cac tien trinh node cu...
taskkill /F /IM node.exe >nul 2>&1
timeout /t 2 /nobreak >nul
echo Dang chay npm run dev:full...
call npm run dev:full
echo.
echo Da dung. Bam phim bat ky de dong.
pause
