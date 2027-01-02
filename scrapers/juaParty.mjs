import { reportSource } from "../lib/sourceStatus.mjs";
import { withBrowser } from "../lib/browser.mjs";

// jua-party.com(JUA AURA。WordPress + 自作プラグイン jua-party-core)のサイト内予約を取得する。
// 予約(jua_reservation)は公開APIに出ないため、管理画面「予約管理」の「CSV で出力」を読む(読み取りのみ。サイトは何も変更しない)。
// CSVにはメールアドレス・電話番号も含まれるが、このプログラムでは使わず、保存もしない。
//
// ログイン: 専用のChromeプロファイルに1回ログインしておく(scripts/jua-relogin.cmd)。切れた時は、.env の
// JUA_SITE_USER / JUA_SITE_PASSWORD(各PCの .env に自分で書く。GitHubには載せない)があれば、自動でログインし直す。
export const SITE_ORIGIN = "https://jua-party.com";
export const LIST_URL = `${SITE_ORIGIN}/wp-admin/edit.php?post_type=jua_reservation`;
export const PROFILE_LABEL = "jua-party-site";

export function accountsFromEnv() {
  if (process.env.JUA_SITE_ENABLED !== "true") return [];
  return [{ label: process.env.JUA_SITE_ACCOUNT_LABEL || "Jua Party公式サイト" }];
}

async function loginRequired(page) {
  return /wp-login\.php|[?&]redirect_to=|reauth=1/.test(page.url()) || (await page.locator("#loginform").count()) > 0;
}

async function ensureSession(page) {
  await page.goto(LIST_URL, { waitUntil: "domcontentloaded" });
  if (!(await loginRequired(page))) return true;
  const user = process.env.JUA_SITE_USER;
  const password = process.env.JUA_SITE_PASSWORD;
  if (!user || !password) return false;
  await page.locator("#user_login").fill(user, { timeout: 30000 });
  await page.locator("#user_pass").fill(password, { timeout: 30000 });
  await page.locator("#rememberme:not(:checked)").check({ timeout: 3000 }).catch(() => {});
  await Promise.all([
    page.waitForURL((url) => !/wp-login\.php/.test(url.href), { timeout: 60000 }).catch(() => {}),
    page.locator("#wp-submit").click({ timeout: 30000 })
  ]);
  await page.goto(LIST_URL, { waitUntil: "domcontentloaded" });
  return !(await loginRequired(page));
}

// 引用符つき(改行を含む)のCSVを、行と列に分ける。
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  const source = String(text || "").replace(/^﻿/, "");
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n") { row.push(field.replace(/\r$/, "")); rows.push(row); row = []; field = ""; }
    else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// WordPressの題名に入る記号(&#8211; など)を、元の文字に戻す。
function decodeEntities(value) {
  return String(value || "")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

const REQUIRED_COLUMNS = ["予約番号", "イベント", "開催日", "お名前", "ステータス"];

// CSVの本文を、RawData と同じ形の行にする。
//  - キャンセルは、直近(1週間前〜)のイベントのものだけ「キャンセル」の行として残す(whitekeyのキャンセル反映のため。集計には数えない)
//  - 人数が2人以上の予約は、同行者ぶんの行を足す(公式サイト予約と同じ)
export function rowsFromCsv(text, { account, obtainedAt, now = new Date() }) {
  const [header, ...records] = parseCsv(text);
  const missing = REQUIRED_COLUMNS.filter((name) => !(header || []).includes(name));
  if (missing.length > 0) throw new Error(`予約のCSVの列が変わっています(見つからない列: ${missing.join("・")})`);
  const rows = [];
  for (const record of records) {
    const get = (name) => String(record[header.indexOf(name)] ?? "").trim();
    const number = get("予約番号");
    const title = decodeEntities(get("イベント")).replace(/\s+/g, " ").trim();
    const date = get("開催日").match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    const reservationName = get("お名前").replace(/^[\s★☆※]+/, "").replace(/\s+/g, " ").trim();
    if (!number || !title || !date || !reservationName) continue;
    const venue = decodeEntities(get("会場"));
    const label = `${venue ? `${venue}・` : ""}${Number(date[2])}月${Number(date[3])}日`;
    const ticket = get("チケット");
    const status = get("ステータス");
    const base = {
      platform: "juaParty",
      account,
      rawEventName: `${title}（${label}）`,
      reservationName,
      obtainedAt,
      bookedAt: get("予約日時"),
      bookingKey: `juaParty|${number}`,
      bookingStatus: status,
      eventStartTime: (get("時間").match(/^\d{1,2}:\d{2}/) || [""])[0],
      eventVenue: venue
    };
    if (/キャンセル/.test(status)) {
      const eventDate = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
      if (eventDate >= new Date(now.getTime() - 8 * 86400000)) rows.push(base);
      continue;
    }
    const detail = {
      ...base,
      readingKatakana: get("フリガナ"),
      ticketName: ticket,
      genderHint: /女性/.test(ticket) ? "女性" : /男性/.test(ticket) ? "男性" : ""
    };
    rows.push(detail);
    const people = Math.min(Math.max(parseInt(get("人数"), 10) || 1, 1), 20);
    for (let companion = 1; companion < people; companion += 1) {
      rows.push({ ...detail, reservationName: `${reservationName}(同行${companion})`, bookingKey: `juaParty|${number}|c${companion}` });
    }
  }
  return rows;
}

async function readCsv(page) {
  if (!(await ensureSession(page))) {
    throw new Error("jua-party.com の管理画面にログインできていません。再ログインしてください(scripts/jua-relogin.cmd)");
  }
  const href = await page.locator('a.button[href*="action=jua_rsv_csv"]').first().getAttribute("href", { timeout: 30000 });
  const result = await page.evaluate(async (url) => {
    const res = await fetch(url, { credentials: "same-origin" });
    return { ok: res.ok, status: res.status, type: res.headers.get("content-type") || "", body: await res.text() };
  }, new URL(href, LIST_URL).href);
  if (!result.ok || !/text\/csv/i.test(result.type)) throw new Error(`予約のCSVを読めませんでした(HTTP ${result.status})`);
  return result.body;
}

export async function collect() {
  const rows = [];
  const obtainedAt = new Date().toISOString();
  for (const account of accountsFromEnv()) {
    try {
      const csv = await withBrowser(PROFILE_LABEL, readCsv, { persistent: true });
      rows.push(...rowsFromCsv(csv, { account: account.label, obtainedAt }));
      reportSource("juaParty", account.label, { ok: true });
    } catch (err) {
      console.error(`juaParty(${account.label}) の取得に失敗しました:`, err.message);
      reportSource("juaParty", account.label, { ok: false, message: err.message });
    }
  }
  return rows;
}
