import { launchProfileContext } from "../lib/browser.mjs";
import { LIST_URL, PROFILE_LABEL } from "../scrapers/juaParty.mjs";

// jua-party.com の管理画面に、自動取得用の専用Chromeプロファイルでログインしておくためのスクリプト。
// 画面の右半分にChromeが開くので、普段どおりログインする。「予約管理」の一覧が出たら自動で終了する。
// パスワードは保存・入力しない。使い方: scripts\jua-relogin.cmd
const WAIT_LIMIT_MS = 15 * 60 * 1000;

async function main() {
  const context = await launchProfileContext(PROFILE_LABEL, {
    headless: false,
    extra: { viewport: null, args: ["--window-position=960,0", "--window-size=960,1040"] }
  });
  const page = context.pages()[0] || (await context.newPage());
  await page.goto(LIST_URL, { waitUntil: "domcontentloaded" }).catch(() => {});

  console.log("開いたChromeで、jua-party.com の管理画面にログインしてください(最大15分待ちます)。");

  const deadline = Date.now() + WAIT_LIMIT_MS;
  let done = false;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await page.locator("#rememberme:not(:checked)").check({ timeout: 800 }).catch(() => {});
    if (/edit\.php\?post_type=jua_reservation/.test(page.url()) && !/wp-login/.test(page.url())) {
      done = (await page.locator('a.button[href*="action=jua_rsv_csv"]').count().catch(() => 0)) > 0;
      if (done) break;
    }
  }
  await context.close();
  console.log(done ? "ログインを保存しました。" : "ログインを確認できませんでした。もう一度実行してください。");
  process.exit(done ? 0 : 1);
}

main().catch((err) => {
  console.error("失敗しました:", err.message);
  process.exit(1);
});
