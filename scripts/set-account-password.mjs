import fs from "node:fs";
import readline from "node:readline";

// こくちーずの新アカウント(ムーンワルツ・こむこむ交流会)のログイン情報を、このPCの .env に保存する(画面で、ご自身が入力する)。
// 手動ログインのセッションは数時間で切れることが分かった(2026-11-30)ため、他のアカウント(Whitekey等)と同じ
// 「メール+パスワードで、取得のたびに自動ログイン」にする。入力したパスワードは画面に表示されず、チャットにも送られない。
// .env はこのPCの中だけのファイル(GitHubには上げない)。取得を動かすPC(専用PC)で実行すること。
//   node scripts/set-account-password.mjs
const ACCOUNTS = [
  { index: 4, label: "こくちーずPRO(こむこむ交流会)" },
  { index: 5, label: "こくちーずPRO(ムーンワルツ)" }
];
const ENV_PATH = ".env";

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // 入力した文字を画面に出さない
      rl._writeToOutput = (text) => { if (text.includes(question)) process.stdout.write(text); };
    }
    rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write("\n"); resolve(answer.trim()); });
  });
}

function setEnv(lines, key, value) {
  const i = lines.findIndex((l) => l.startsWith(`${key}=`));
  const line = `${key}=${value}`;
  if (i >= 0) lines[i] = line; else lines.push(line);
}

console.log("こくちーずのログイン情報を入力してください(空欄でEnterを押すと、そのアカウントは飛ばします)。");
console.log("パスワードは、入力しても画面には表示されません。\n");
const text = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf8") : "";
const lines = text.split(/\r?\n/);
let changed = 0;
for (const a of ACCOUNTS) {
  console.log(`=== ${a.label} ===`);
  const email = await ask("メールアドレス: ");
  if (!email) { console.log("  飛ばしました\n"); continue; }
  const password = await ask("パスワード: ", { hidden: true });
  if (!password) { console.log("  パスワードが空のため飛ばしました\n"); continue; }
  const totp = await ask("2段階認証(認証アプリ)の秘密鍵(無ければ空欄でEnter): ", { hidden: true });
  setEnv(lines, `KOKUCHPRO_${a.index}_ACCOUNT_LABEL`, a.label);
  setEnv(lines, `KOKUCHPRO_${a.index}_EMAIL`, email);
  setEnv(lines, `KOKUCHPRO_${a.index}_PASSWORD`, password);
  setEnv(lines, `KOKUCHPRO_${a.index}_TOTP_SECRET`, totp);
  changed += 1;
  console.log("  保存しました\n");
}
if (changed > 0) fs.writeFileSync(ENV_PATH, lines.join("\n").replace(/\n*$/, "\n"));
console.log(changed > 0 ? `${changed}件のアカウントのログイン情報を .env に保存しました。次の取得から、自動でログインします。` : "変更はありませんでした。");
