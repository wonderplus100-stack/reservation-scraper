import { execFileSync } from "node:child_process";

// 画面の「右半分」に、ログイン用のブラウザを出すための起動オプションを返す(ユーザー指定 2026-11-29。
// 以前は、別のウィンドウの裏に開いて、画面が出ていないように見えた)。Windows以外・取得できない時は、空(既定の位置)。
export function rightHalfArgs() {
  if (process.platform !== "win32") return [];
  try {
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; $a=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; \"$($a.X) $($a.Y) $($a.Width) $($a.Height)\""],
      { encoding: "utf8", timeout: 15000 }
    ).trim();
    const [x, y, w, h] = out.split(/\s+/).map(Number);
    if (![x, y, w, h].every(Number.isFinite) || w < 600) return [];
    const half = Math.floor(w / 2);
    return [`--window-position=${x + half},${y}`, `--window-size=${half},${h}`];
  } catch {
    return [];
  }
}
