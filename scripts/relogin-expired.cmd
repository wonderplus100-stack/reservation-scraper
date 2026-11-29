@echo off
chcp 65001 >nul
rem Double-click when the dashboard says a login has expired (or is about to).
rem It checks every Peatix / manual-login Kokuchpro account, and opens a login window (right half of the screen)
rem only for the accounts that need it. Type the email / password / code yourself; it saves automatically.
cd /d "%~dp0.."
"C:\Program Files\nodejs\node.exe" scripts\relogin-expired.mjs
echo.
pause
