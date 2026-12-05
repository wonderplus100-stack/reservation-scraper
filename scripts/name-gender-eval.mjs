import "dotenv/config";
import { RAW_DATA_SHEET, readSheetAsObjects } from "../lib/sheetsClient.mjs";
import { buildKnownGenderMap, nameKeyForGender } from "../lib/whitekeyPlan.mjs";
import { guessFemaleFromName } from "../lib/whitekeyRules.mjs";
import { dictionaryGenderCounts, saveM3qCache } from "../lib/nameDictionaryM3q.mjs";

// 性別が分かっている人(媒体の情報)を使って、名前からの推定の当たる率を測る。
//   node scripts/name-gender-eval.mjs [--n=500] [--cache-only]
const n = Number((process.argv.find((a) => a.startsWith("--n=")) || "--n=500").slice(4));
const cacheOnly = process.argv.includes("--cache-only");
const raw = await readSheetAsObjects(process.env.SHEET_ID, RAW_DATA_SHEET);
const known = buildKnownGenderMap(raw);
const people = [];
const seen = new Set();
for (const r of raw) {
  const k = nameKeyForGender(r.reservationName);
  if (!known.has(k) || seen.has(k)) continue;
  seen.add(k);
  people.push({ name: r.reservationName, truth: known.get(k), kana: r.readingKatakana });
}
// 並びは固定(名前順)にして、何度実行しても同じ人で測る
people.sort((a, b) => a.name.localeCompare(b.name));
const step = Math.max(1, Math.floor(people.length / n));
const sample = people.filter((_, i) => i % step === 0).slice(0, n);
const rows = [];
for (const p of sample) {
  const d = await dictionaryGenderCounts(p.name, { cacheOnly });
  rows.push({ ...p, heur: guessFemaleFromName(p.name), dict: d });
}
saveM3qCache();
const acc = (pred) => { let ok = 0, tot = 0; for (const r of rows) { const g = pred(r); if (g == null) continue; tot += 1; if (g === r.truth) ok += 1; } return `${ok}/${tot} (${tot ? (ok / tot * 100).toFixed(1) : "-"}%)`; };
console.log("対象", rows.length, "人 / 辞典に載っていた", rows.filter((r) => r.dict).length);
console.log("現行(終わりの字)       ", acc((r) => (r.heur ? "2" : "1")));
const dg = (r) => (r.dict && r.dict.f + r.dict.m > 0 ? (r.dict.f > r.dict.m ? "2" : r.dict.m > r.dict.f ? "1" : null) : null);
console.log("辞典(多い方・同数は除く)", acc(dg), "※載っていて同数でない人だけ");
console.log("辞典なし→現行           ", acc((r) => dg(r) ?? (r.heur ? "2" : "1")));
console.log("辞典→同数なら現行→男    ", acc((r) => dg(r) ?? (r.dict ? (r.heur ? "2" : "1") : (r.heur ? "2" : "1"))));
// 辞典の女性比率別の当たり
for (const [lo, hi] of [[0, 0.01], [0.01, 0.4], [0.4, 0.6], [0.6, 0.99], [0.99, 1.01]]) {
  const sub = rows.filter((r) => r.dict && r.dict.f + r.dict.m > 0 && r.dict.f / (r.dict.f + r.dict.m) >= lo && r.dict.f / (r.dict.f + r.dict.m) < hi);
  console.log(`辞典の女性比率 ${lo}〜${hi}: ${sub.length}人, 実際の女性 ${sub.filter((r) => r.truth === "2").length}人`);
}
// 現行が「男」と判断した人のうち、辞典が女性と言う人
const miss = rows.filter((r) => !r.heur && dg(r) === "2");
console.log("現行が男と判断→辞典は女:", miss.length, "人、うち実際に女", miss.filter((r) => r.truth === "2").length);
const fp = rows.filter((r) => r.heur && dg(r) === "1");
console.log("現行が女と判断→辞典は男:", fp.length, "人、うち実際に男", fp.filter((r) => r.truth === "1").length);
