import "dotenv/config";
import { spawnSync } from "node:child_process";
import { checkSessions } from "./session-check.mjs";

// ログインが切れている(または、まもなく切れる)アカウントだけを調べて、ログイン画面を画面の右半分に出し、再ログインしてもらう。
// 画面でメール・パスワード・確認コードを入力すると、自動で検知して保存し、次のアカウントへ進む。
// 使い方: scripts/relogin-expired.cmd をダブルクリック(または node scripts/relogin-expired.mjs)。
//   --all : 有効なアカウントも、ログインし直す(期限を延ばす)
const all = process.argv.includes("--all");
console.log("ログインの状態を確認しています…");
const results = await checkSessions();
for (const r of results) console.log(`  ${r.platform}/${r.label}: ${!r.valid ? "ログイン切れ" : r.expiring ? `まもなく切れます(${r.ageDays}日経過)` : "有効"}`);
const targets = results.filter((r) => !r.valid || r.expiring || all);
if (targets.length === 0) {
  console.log("再ログインが必要なアカウントはありません。");
  process.exit(0);
}
for (const t of targets) {
  console.log(`\n=== ${t.platform} / ${t.label} のログイン画面を開きます ===`);
  const args = ["scripts/login-new-account.mjs", t.platform, t.label];
  if (t.valid) args.push("--fresh"); // まもなく切れる分は、いまのログインを消して入れ直す
  spawnSync(process.execPath, args, { stdio: "inherit" });
}
console.log("\n完了しました。");
