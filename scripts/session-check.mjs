import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { launchProfileContext, storageStatePath } from "../lib/browser.mjs";
import { updateSourceStatus } from "../lib/sheetsClient.mjs";
import { accountsFromEnv as peatixAccounts } from "../scrapers/peatix.mjs";

// ログイン状態の確認と、ログイン切れの早期発見(Peatixなど、メール確認コードが必要で自動ログインできない取得元用)。
//  ・各アカウントが、いまもログイン済みかを、ブラウザで開いて確かめる(切れていれば、取得を待たずに「取得状況」に出す)。
//  ・有効なら、ログイン状態(cookie)を保存し直す(使うたびに更新される種類のセッションを、長持ちさせる)。
//  ・Peatixのログインは、最後に画面でログインしてから約2週間で切れることが分かっている(2026-11-29: Jua Party が 11/15 → 11/29)。
//    最後にログインした日を data/session-info.json に記録し、10日を過ぎたら「まもなく切れます」と出して、切れる前の再ログインを促す。
//  ・切れている/まもなく切れるアカウントは、scripts/relogin-expired.mjs(relogin-expired.cmd)で、画面の右半分にログイン画面を出して直す。
// 専用PCの2時間おきの取得(run-peatix-scheduled.cmd)の最初に実行される。使い方: node scripts/session-check.mjs [--no-report]
const INFO_PATH = path.resolve("data", "session-info.json");
const WARN_DAYS = 10;
const report = !process.argv.includes("--no-report");
const RUNNER = os.hostname();

function readInfo() {
  try { return JSON.parse(fs.readFileSync(INFO_PATH, "utf8")); } catch { return {}; }
}
function writeInfo(info) {
  fs.mkdirSync(path.dirname(INFO_PATH), { recursive: true });
  fs.writeFileSync(INFO_PATH, JSON.stringify(info, null, 1));
}

// 手動ログインのこくちーずアカウント(.env で、メール欄が manual-login のもの)
function manualKokuchproAccounts() {
  const out = [];
  for (const i of [1, 2, 3, 4, 5]) {
    if (process.env[`KOKUCHPRO_${i}_EMAIL`] === "manual-login" && !process.env[`KOKUCHPRO_${i}_PASSWORD`]) {
      const label = process.env[`KOKUCHPRO_${i}_ACCOUNT_LABEL`];
      if (label) out.push(label);
    }
  }
  return out;
}

async function checkPeatix(label) {
  const context = await launchProfileContext(`peatix-${label}`, { headless: true });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto("https://peatix.com/signin", { waitUntil: "domcontentloaded", timeout: 60000 }).catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    const ok = /peatix\.com\/user\/\d+\/dashboard/.test(page.url());
    if (ok) await context.storageState({ path: storageStatePath(`peatix-${label}`) });
    return ok;
  } finally {
    await context.close();
  }
}

async function checkKokuchpro(label) {
  const statePath = storageStatePath(`kokuchpro-${label}`);
  if (!fs.existsSync(statePath)) return false;
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ storageState: statePath, locale: "ja-JP" });
    const page = await context.newPage();
    await page.goto("https://www.kokuchpro.com/mypage/event/", { waitUntil: "domcontentloaded", timeout: 90000 });
    const ok = !/\/auth\/login/.test(page.url());
    if (ok) await context.storageState({ path: statePath });
    return ok;
  } finally {
    await browser.close();
  }
}

export async function checkSessions() {
  const info = readInfo();
  const results = [];
  const targets = [
    ...peatixAccounts().map((a) => ({ platform: "peatix", label: a.label })),
    ...manualKokuchproAccounts().map((label) => ({ platform: "kokuchpro", label }))
  ];
  for (const t of targets) {
    const key = `${t.platform}|${t.label}`;
    let valid = false;
    let error = "";
    try {
      valid = t.platform === "peatix" ? await checkPeatix(t.label) : await checkKokuchpro(t.label);
    } catch (err) {
      error = String(err.message).split("\n")[0];
    }
    const record = info[key] || {};
    if (valid && !record.loggedInAt) record.loggedInAt = new Date().toISOString(); // 初めて確認した日(ログイン日が分からない場合の目安)
    if (!valid) delete record.loggedInAt; // 切れたら、次に再ログインした日から数え直す
    record.checkedAt = new Date().toISOString();
    record.valid = valid;
    info[key] = record;
    const ageDays = record.loggedInAt ? Math.floor((Date.now() - new Date(record.loggedInAt).getTime()) / 86400000) : null;
    results.push({ ...t, valid, error, ageDays, expiring: valid && platformMayExpire(t.platform) && ageDays !== null && ageDays >= WARN_DAYS });
  }
  writeInfo(info);
  return results;
}

// ログイン日の記録(画面でログインし直した時に、ログイン用スクリプトから呼ぶ)
export function recordLogin(platform, label) {
  const info = readInfo();
  info[`${platform}|${label}`] = { loggedInAt: new Date().toISOString(), checkedAt: new Date().toISOString(), valid: true };
  writeInfo(info);
}

const platformMayExpire = (platform) => platform === "peatix" || platform === "kokuchpro";

async function main() {
  const results = await checkSessions();
  for (const r of results) {
    const state = !r.valid ? "ログイン切れ" : r.expiring ? `まもなく切れます(ログイン後${r.ageDays}日)` : `有効${r.ageDays !== null ? `(ログイン後${r.ageDays}日)` : ""}`;
    console.log(`${r.platform}/${r.label}: ${state}${r.error ? " / " + r.error : ""}`);
  }
  if (report && process.env.SHEET_ID) {
    const bad = results.filter((r) => !r.valid || r.expiring);
    if (bad.length > 0) {
      await updateSourceStatus(process.env.SHEET_ID, bad.map((r) => ({
        platform: r.platform, account: r.label, status: "error", lastAttemptAt: new Date().toISOString(), rowCount: 0, runner: RUNNER,
        message: r.valid ? `まもなくログインが切れます(ログイン後${r.ageDays}日)。scripts/relogin-expired.cmd で、切れる前に再ログインしてください` : "ログイン切れです。scripts/relogin-expired.cmd で再ログインしてください"
      }))).catch((err) => console.warn("取得状況の更新に失敗:", err.message));
    }
  }
  fs.mkdirSync("data", { recursive: true });
  fs.writeFileSync("data/session-check.json", JSON.stringify(results, null, 1));
  process.exitCode = results.some((r) => !r.valid) ? 3 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(() => process.exit(process.exitCode || 0)).catch((err) => { console.error("失敗:", err.message); process.exit(1); });
}
