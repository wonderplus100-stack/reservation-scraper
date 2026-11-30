import fs from "node:fs";
import { chromium } from "playwright";
import { launchProfileContext, storageStatePath } from "../lib/browser.mjs";
import { rightHalfArgs } from "../lib/screenArea.mjs";
import { recordLogin } from "./session-check.mjs";

// 新しく追加したアカウント(.env の KOKUCHPRO_n / PEATIX_n に、ラベルとメール欄の目印だけ書いたもの)を、
// 画面付きのブラウザで手動ログインして、そのログイン済みセッションを保存する。パスワードはこのシステムには保存しない
// (利用者が、開いた画面に自分で入力する。2段階認証・メール確認コードも、画面で入力する)。
// ログインが完了すると自動で検知して保存し、ブラウザを閉じる(Enterキーは不要)。
//
//   node scripts/login-new-account.mjs kokuchpro "こくちーずPRO(こむこむ交流会)"
//   node scripts/login-new-account.mjs peatix "こむこむ交流会"
//
// 保存先は、取得スクリプトが使う場所と同じ(kokuchpro: storage-state/kokuchpro-<ラベル>.json、
// peatix: storage-state/peatix-<ラベル>.json と専用プロファイル)。取得は専用PCで動くので、専用PCで実行すること。
const platform = process.argv[2];
const label = process.argv[3];
if (!["kokuchpro", "peatix"].includes(platform) || !label) {
  console.error('使い方: node scripts/login-new-account.mjs <kokuchpro|peatix> "アカウントのラベル"');
  process.exit(1);
}

// このPCの .env に、このアカウントの枠(ラベルと、メール欄の目印)が無ければ追加する(専用PCでも、.env を手で編集せずに済むように)。
function ensureEnvEntry() {
  const envPath = ".env";
  const text = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const prefix = platform === "kokuchpro" ? "KOKUCHPRO" : "PEATIX";
  const indexes = platform === "kokuchpro" ? [1, 2, 3, 4, 5] : [1, 2, 3, 4];
  const lines = text.split(/\r?\n/);
  if (indexes.some((i) => lines.includes(`${prefix}_${i}_ACCOUNT_LABEL=${label}`))) return; // すでにある
  const free = indexes.find((i) => !lines.some((l) => l.startsWith(`${prefix}_${i}_EMAIL=`) && l.length > `${prefix}_${i}_EMAIL=`.length));
  if (!free) throw new Error(`${platform} のアカウント枠がいっぱいです`);
  fs.appendFileSync(envPath, `\n${prefix}_${free}_ACCOUNT_LABEL=${label}\n${prefix}_${free}_EMAIL=manual-login\n`);
  console.log(`.env に ${prefix}_${free} として「${label}」を追加しました。`);
}

const WAIT_MS = 15 * 60 * 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(test) {
  const until = Date.now() + WAIT_MS;
  while (Date.now() < until) {
    if (await test().catch(() => false)) return true;
    await sleep(3000);
  }
  return false;
}

async function main() {
  ensureEnvEntry();
  console.log(`\n${platform} の「${label}」のログイン画面を開きます。表示された画面に、メール・パスワード(2段階認証や確認コードがあればそれも)を入力してください。`);
  console.log("ログインが完了すると、自動で検知して保存します(最大15分待ちます)。\n");

  if (platform === "kokuchpro") {
    const browser = await chromium.launch({ headless: false, channel: "chrome", args: rightHalfArgs() }).catch(() => chromium.launch({ headless: false, args: rightHalfArgs() }));
    const context = await browser.newContext({ locale: "ja-JP", extraHTTPHeaders: { "Accept-Language": "ja-JP,ja;q=0.9" } });
    const page = await context.newPage();
    await page.goto("https://www.kokuchpro.com/auth/login/", { waitUntil: "domcontentloaded", timeout: 90000 });
    const ok = await waitUntil(async () => /kokuchpro\.com\/mypage\//.test(page.url()));
    if (!ok) {
      console.error("15分以内にログインを確認できませんでした。もう一度実行してください。");
      await browser.close();
      process.exit(2);
    }
    // マイページに入れた時点で、まずログイン状態を保存する(以前は、このあとの確認でページの読み込みが30秒を超えて失敗すると、
    // 保存されないまま終わっていた 2026-11-30)。そのあと、管理画面のイベント一覧に入れるか(=本当にログイン済みか)を、長めの待ち時間で確認する。
    await context.storageState({ path: storageStatePath(`kokuchpro-${label}`) });
    try {
      await page.goto("https://www.kokuchpro.com/mypage/event/", { waitUntil: "domcontentloaded", timeout: 120000 });
      if (/\/auth\/login/.test(page.url())) {
        console.error("イベント一覧を開けませんでした(ログインできていません)。もう一度実行してください。");
        await browser.close();
        process.exit(2);
      }
      await context.storageState({ path: storageStatePath(`kokuchpro-${label}`) });
    } catch (err) {
      console.error(`イベント一覧の確認は時間切れでした(ログイン状態は保存済みです): ${String(err.message).split("\n")[0]}`);
    }
    recordLogin("kokuchpro", label);
    console.log(`ログインを確認し、保存しました: ${storageStatePath(`kokuchpro-${label}`)}`);
    await browser.close();
  } else {
    const context = await launchProfileContext(`peatix-${label}`, { headless: false, extra: { args: rightHalfArgs() } });
    // --fresh: いまのログインを消して、ログインし直す(まもなく切れる前に、期限を延ばし直すため)
    if (process.argv.includes("--fresh")) await context.clearCookies();
    const page = context.pages()[0] || (await context.newPage());
    await page.goto("https://peatix.com/signin", { waitUntil: "domcontentloaded" });
    const ok = await waitUntil(async () => /peatix\.com\/user\/\d+\/dashboard/.test(page.url()));
    if (!ok) {
      console.error("15分以内にログインを確認できませんでした。もう一度実行してください。");
      await context.close();
      process.exit(2);
    }
    await context.storageState({ path: storageStatePath(`peatix-${label}`) });
    recordLogin("peatix", label);
    console.log(`ログインを確認し、保存しました: ${storageStatePath(`peatix-${label}`)}`);
    await context.close();
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("失敗:", err.message);
  process.exit(1);
});
