@echo off
REM Requires Node.js LTS: https://nodejs.org
set CSC_IDENTITY_AUTO_DISCOVERY=false
echo === Installing dependencies ===
call npm install || goto :error
echo === Building the .exe ===
call npm run dist || goto :error
echo.
echo Done. Check the "dist" folder:
echo   - Clipboard Pro Setup 1.0.0.exe  (installer)
pause
exit /b 0
:error
echo Something went wrong. See the messages above.
pause
exit /b 1
