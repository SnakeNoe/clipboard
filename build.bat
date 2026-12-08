@echo off
REM Requires Node.js LTS: https://nodejs.org
set CSC_IDENTITY_AUTO_DISCOVERY=false
echo === Installing dependencies ===
call npm install || goto :error
echo === Building the .exe ===
call npm run dist || goto :error
echo.
echo Done. The installer is in the "dist" folder:
dir /b "dist\*.exe"
echo.
echo Installing it replaces the previous version and removes the old desktop shortcut.
pause
exit /b 0

:error
echo.
echo Something went wrong. See the messages above.
echo.
echo If the error says "Cannot create symbolic link ... winCodeSign ... libssl.dylib":
echo   Windows is refusing to unpack electron-builder's signing tools, because
echo   creating a symbolic link needs a privilege a normal account does not have.
echo   That package is what writes the app icon into the .exe, so the build stops.
echo.
echo   Fix it in either of these ways and run this again:
echo     1^) Settings ^> System ^> For developers ^> Developer Mode: ON
echo     2^) or right-click build.bat and choose "Run as administrator"
echo.
echo   It only has to work once: the tools stay in the cache afterwards.
echo   If it still fails, delete this folder first (it is only a cache) and retry:
echo     %%LOCALAPPDATA%%\electron-builder\Cache\winCodeSign
echo.
pause
exit /b 1
