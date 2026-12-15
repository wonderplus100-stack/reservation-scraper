@echo off
chcp 65001 >nul
rem Run ONCE on the PC that runs the scheduled fetch (the dedicated PC). Account definitions come from GitHub (config\accounts.json);
rem passwords and login sessions are per-PC secrets, so they are entered here, by you:
rem   1) Kokuchpro (Komu-komu, Moon Waltz): email / password (hidden) -> saved in this PC's .env
rem   2) Peatix (Komu-komu): a login window opens; type the email and the emailed code -> the session is saved automatically
cd /d "%~dp0.."
git pull --ff-only --quiet
call npm install --no-audit --no-fund --silent
echo.
echo === 1/2: Kokuchpro (Komu-komu / Moon Waltz): enter the email and password ===
"C:\Program Files\nodejs\node.exe" scripts\set-account-password.mjs
echo.
echo === 2/3: Peatix (Komu-komu): log in in the window ===
"C:\Program Files\nodejs\node.exe" scripts\login-new-account.mjs peatix "こむこむ交流会"
echo.
echo === 3/3: Peatix (Komiya Rui = KR): log in in the window ===
"C:\Program Files\nodejs\node.exe" scripts\login-new-account.mjs peatix "小宮留衣"
echo.
echo === Fetching ===
"C:\Program Files\nodejs\node.exe" run.mjs --only=kokuchpro,peatix
echo.
pause
