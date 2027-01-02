@echo off
rem Double-click when the dashboard says the jua-party.com login has expired.
rem Chrome opens on the right half of the screen: just log in; it detects the reservation list and then fetches.
cd /d "%~dp0.."
"C:\Program Files\nodejs\node.exe" scripts\jua-manual-login.mjs
echo.
echo === Fetching jua-party.com reservations ===
"C:\Program Files\nodejs\node.exe" run.mjs --only=juaParty
echo.
pause
