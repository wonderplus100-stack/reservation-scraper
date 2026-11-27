@echo off
chcp 65001 >nul
rem Double-click on the PC that runs the scheduled fetch. Opens a browser for each new account:
rem type the email / password (and the 2-step code or emailed code) yourself. It saves the session automatically.
rem Accounts: Komu-komu (Kokuchpro + Peatix), Moon Waltz (Kokuchpro).
cd /d "%~dp0.."
git pull --ff-only --quiet
call npm install --no-audit --no-fund --silent
echo.
echo === 1/3: kokuchpro: Komu-komu ===
"C:\Program Files\nodejs\node.exe" scripts\login-new-account.mjs kokuchpro "こくちーずPRO(こむこむ交流会)"
echo.
echo === 2/3: kokuchpro: Moon Waltz ===
"C:\Program Files\nodejs\node.exe" scripts\login-new-account.mjs kokuchpro "こくちーずPRO(ムーンワルツ)"
echo.
echo === 3/3: Peatix: Komu-komu ===
"C:\Program Files\nodejs\node.exe" scripts\login-new-account.mjs peatix "こむこむ交流会"
echo.
echo === Fetching ===
"C:\Program Files\nodejs\node.exe" run.mjs --only=kokuchpro,peatix
echo.
pause
