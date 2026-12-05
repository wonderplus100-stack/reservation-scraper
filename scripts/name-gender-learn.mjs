import "dotenv/config";
import { NAME_GENDER_SHEET, readNameGender, replaceNameGender } from "../lib/sheetsClient.mjs";
import { openPartyList, openWhitekey, readParties, readRegistrants, showDate } from "../lib/whitekeyClient.mjs";
import { kanaKeyOfStaffName } from "../lib/nameGender.mjs";

// whitekeyの受付(スタッフが当日に確認した男女)から「氏名のカナ → 性別」を集めて、NameGender シートに足す(ユーザー指定 2026-12-05)。
// whitekeyは読むだけ(受付ボタンも登録も押さない)。既存の学習は残して、新しく見た人・性別を足す。
// 使い方: node scripts/name-gender-learn.mjs [--days=30] [--dry]
const days = Number((process.argv.find((a) => a.startsWith("--days=")) || "--days=30").slice(7));
const dry = process.argv.includes("--dry");
const ymd = (d) => `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;
const sheetId = process.env.SHEET_ID;

const existing = await readNameGender(sheetId).catch(() => []);
const people = new Map(); // カナ → { mei, male, female, lastSeen }
for (const r of existing) people.set(r.kana, { mei: r.mei, male: Number(r.male) ? 1 : 0, female: Number(r.female) ? 1 : 0, lastSeen: r.lastSeen || "" });
const before = people.size;

const today = new Date(); today.setHours(0, 0, 0, 0);
const wk = await openWhitekey();
let parties = 0, regs = 0;
try {
  await openPartyList(wk.page);
  for (let i = 1; i <= days; i += 1) { // 昨日から過去へ(当日分は、入力途中の人が混ざるため除く)
    const d = new Date(today); d.setDate(d.getDate() - i);
    const date = ymd(d);
    await showDate(wk.page, date);
    const list = (await readParties(wk.page)).filter((p) => p.doneMen + p.doneWomen > 0);
    for (const p of list) {
      try {
        await showDate(wk.page, date);
        const rows = await readRegistrants(wk.page, p.partycode);
        parties += 1;
        for (const r of rows) {
          if (r.status && r.status !== "完了") continue;
          const k = kanaKeyOfStaffName(r.kana);
          if (!k) continue;
          const cur = people.get(k.full) || { mei: k.mei, male: 0, female: 0, lastSeen: "" };
          if (r.gender === "女") cur.female = 1; else cur.male = 1;
          cur.lastSeen = date;
          people.set(k.full, cur);
          regs += 1;
        }
      } catch (err) {
        // 画面の読み込みが止まったパーティーは飛ばして続ける(読むだけなので、飛ばしても安全)。一覧画面に戻して次へ。
        console.warn(`${date} ${p.partycode} を読めませんでした: ${String(err.message).slice(0, 100).replace(/\s+/g, " ")}`);
        await openPartyList(wk.page).catch(() => {});
        await showDate(wk.page, date).catch(() => {});
      }
    }
    if (!dry && i % 3 === 0) await replaceNameGender(sheetId, [...people].map(([kana, v]) => ({ kana, ...v }))).catch(() => {});
    console.log(`${date}: パーティー ${list.length} / 累計 ${people.size}人`);
  }
} finally {
  await wk.close();
}
console.log(`読んだパーティー ${parties}、受付 ${regs}件。学習済みの人数 ${before} → ${people.size}`);
if (dry) { console.log("(--dry のため保存しません)"); process.exit(0); }
await replaceNameGender(sheetId, [...people].map(([kana, v]) => ({ kana, ...v })));
console.log(`${NAME_GENDER_SHEET} シートに保存しました`);
