import "dotenv/config";
import { RAW_DATA_SHEET, readSheetAsObjects } from "../lib/sheetsClient.mjs";
import { buildKnownGenderMap, nameKeyForGender } from "../lib/whitekeyPlan.mjs";
import { dictionaryGenderCounts, saveM3qCache } from "../lib/nameDictionaryM3q.mjs";

// 性別が分からない予約の名前を、お名前辞典(name.m3q.jp)で先に引いて、結果を data/m3q-cache.json に保存する。
// 1件ずつ間隔を空けて問い合わせる(サイトへの負担を避ける)。保存済みの名前は引かない。
//   node scripts/name-gender-warm.mjs [--max=300]
const max = Number((process.argv.find((a) => a.startsWith("--max=")) || "--max=300").slice(6));
const raw = await readSheetAsObjects(process.env.SHEET_ID, RAW_DATA_SHEET);
const known = buildKnownGenderMap(raw);
const names = [];
const seen = new Set();
// 新しい予約(取得が新しい順)から先に引く
for (const r of [...raw].reverse()) {
  const text = `${r.genderHint || ""} ${r.ticketName || ""}`;
  if (/男|女/.test(text)) continue;
  const k = nameKeyForGender(r.reservationName);
  if (!k || known.has(k) || seen.has(k)) continue;
  seen.add(k);
  names.push(r.reservationName);
}
console.log(`性別が不明の人: ${names.length}人`);
let done = 0;
for (const name of names) {
  if (done >= max) break;
  const before = Date.now();
  await dictionaryGenderCounts(name);
  if (Date.now() - before > 500) done += 1; // 実際に問い合わせた分だけ数える
}
saveM3qCache();
console.log(`今回、新しく問い合わせた名前: ${done}`);
