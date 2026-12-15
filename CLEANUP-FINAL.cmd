@echo off
chcp 65001 >nul
REM ============================================================
REM  CLEANUP-FINAL.cmd - Don dep du an FUKU de toi uu khi deploy Vercel.
REM  Chay trong thu muc fuku-ui (bam dup file nay). XOA that cac muc ben duoi.
REM  Khong dung vao: node_modules, database, local-data, runtime, .env*.
REM ============================================================
cd /d "%~dp0"
echo Se XOA: file Docker thua, thu muc _to_delete, dist (build cu), cache Vite/npm.
echo Se CHUYEN cac bao cao cu (*-AUDIT, *-RETEST...) vao docs\archive.
set /p OK=Go Y de tiep tuc: 
if /i not "%OK%"=="Y" goto :end

echo.
echo === 1. File Docker thua (khong co Dockerfile, deploy bang Vercel) ===
if exist "..\.github\workflows\docker-publish.yml" del /f /q "..\.github\workflows\docker-publish.yml"
if exist "..\.github\workflows" rmdir "..\.github\workflows" 2>nul
if exist "..\.github" rmdir "..\.github" 2>nul
if exist ".dockerignore" del /f /q ".dockerignore"

echo === 2. Thu muc rac cu va build sinh ra lai duoc ===
if exist "_to_delete" rd /s /q "_to_delete"
if exist "dist" rd /s /q "dist"
if exist "frontend\dist" rd /s /q "frontend\dist"
if exist "frontend\dist-check" rd /s /q "frontend\dist-check"
if exist "scratch" rd /s /q "scratch"

if exist "KDS_TEST_PIN.txt" del /f /q "KDS_TEST_PIN.txt"

echo === 3. Cache cong cu ===
if exist "node_modules\.vite" rd /s /q "node_modules\.vite"
if exist "frontend\node_modules\.vite" rd /s /q "frontend\node_modules\.vite"
if exist "node_modules\.cache" rd /s /q "node_modules\.cache"
if exist "frontend\node_modules\.cache" rd /s /q "frontend\node_modules\.cache"
call npm cache clean --force

echo === 4. File he thong / log lac ===
if exist ".DS_Store" del /f /q ".DS_Store"
if exist "..\.DS_Store" del /f /q "..\.DS_Store"
for %%F in (*.log) do del /f /q "%%F"
if exist "backend\*.log" del /f /q "backend\*.log"

echo === 5. Chuyen bao cao cu vao docs\archive (khong xoa) ===
if not exist "docs\archive" mkdir "docs\archive"
for %%F in (ADMIN-AUDIT-2026-11-09.md AUTH-REDESIGN-2026-11-10.md BACKEND_API_IMPLEMENTATION_PLAN.md ENVIRONMENT-AUDIT.md KDS-FIX-2026-11-09.md MANAGER-AUDIT-2026-11-09.md PAYMENT-RETEST-2026-11-08.md PAYOS-MIGRATION-PLAN.md QA-API-FLOW.md QA-FUKU-2026-11-08.md REAL_TIME_PAYMENT_SYSTEM_IMPLEMENTATION_PLAN.md STAFF-AUDIT-2026-11-09.md STAFF-PAYMENT-POPUP-RETEST.md SYSTEM_AUDIT_REPORT.md TABLE-PICKER-UPDATE-2026-11-10.md VIETQR-INTEGRATION-AUDIT.md VIETQR-UAT-RESULTS.md WALK-IN-RETEST-2026-11-08.md) do if exist "%%F" move /y "%%F" "docs\archive\" >nul

echo.
echo Xong. Kiem tra lai bang:  npm run build   va   npm run check:deploy
echo Sau do commit: git add -A  roi  git commit -m "Don dep du an, bo file Docker"
:end
pause
