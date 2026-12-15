import fs from "node:fs";
import path from "node:path";

// config/accounts.json(GitHubに載る、秘密ではないアカウント定義)を読む。.env が無いPC(専用PC)でも、新しいアカウントを
// 取得の対象にし、ログイン情報が未設定なら「取得状況」に出すため。パスワード・ログイン状態は含めない。
export function readAccountConfig() {
  try {
    const data = JSON.parse(fs.readFileSync(path.resolve("config", "accounts.json"), "utf8"));
    return { peatix: data.peatix || [], kokuchpro: data.kokuchpro || [] };
  } catch {
    return { peatix: [], kokuchpro: [] };
  }
}

// 表記ゆれ(小宮留依 → 小宮留衣)を、保存・集計では1つのアカウントに揃える。ログイン状態の置き場所(プロファイル名)は元の表記のまま。
export function canonicalAccountLabel(label) {
  return String(label || "").replace(/小宮留[衣依]/g, "小宮留衣");
}
