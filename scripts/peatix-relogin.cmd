@echo off
chcp 65001 >nul
rem Double-click when the dashboard says a Peatix login has expired (any account: Wonder Plus / Jua Party / Komukomu / Komiya Rui).
rem It checks every account and opens a login window (right half of the screen) only for the ones that need it.
rem Type the email and the emailed code yourself; the session is saved automatically. Then Peatix is fetched.
cd /d "%~dp0.."
git pull --ff-only --quiet
"C:\Program Files\nodejs\node.exe" scripts\relogin-expired.mjs
echo.
echo === Fetching Peatix ===
"C:\Program Files\nodejs\node.exe" run.mjs --only=peatix
echo.
pause
