import { NAME_GENDER_SHEET, readNameGender } from "./sheetsClient.mjs";
import { dictionaryGenderCounts } from "./nameDictionaryM3q.mjs";
import { guessFemaleFromName } from "./whitekeyRules.mjs";

// 媒体に性別が無い予約(公式サイト・LPのフォーム・Peatixの事前決済チケット等)の男女を、できるだけ正しく判定する(2026-12-05)。
// 根拠は、強い順に:
//   1. whitekeyの受付(スタッフが当日に確認した性別)に、同じ氏名(カナ)の人がいる  … NameGender シート(scripts/name-gender-learn.mjs)
//   2. 名(下の名前)の読みで、whitekeyの受付に男女どちらが多いか                 … 同上
//   3. お名前辞典(name.m3q.jp)に載っている名の男女の登録数                       … lib/nameDictionaryM3q.mjs
//   4. 名前の終わりの字からの推定(従来)
// 迷う(どちらとも言えない)ときは、従来どおり男性で入力し、「要確認」に出す。

const toKatakana = (t) => String(t || "").replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));

// 氏名のカナ(whitekeyの受付の表記 / こちらの読み)を、比較用のキーにする。姓名は空白で分け、媒体の頭文字・番号は除く。
export function kanaKeyOfStaffName(kana) {
  const text = String(kana || "").normalize("NFKC").replace(/^(?:JP|JA|EJ|EM|WP|MW|NY|P)(?=[ァ-ヶぁ-ゖ])/i, "");
  const parts = text.split(/[\s　]+/).map((p) => toKatakana(p.replace(/[0-9]/g, ""))).filter(Boolean);
  if (parts.length < 2 || !/^[ァ-ヶー]+$/.test(parts.join(""))) return null; // 名が無い・番号だけの受付は使わない
  const mei = parts.slice(1).join("");
  return { full: `${parts[0]} ${mei}`, mei };
}
export function kanaKeyOfName(sei, mei) {
  return kanaKeyOfStaffName(`${sei || ""} ${mei || ""}`);
}

// NameGender シートを読み、氏名カナ→性別 と 名のカナ→男女の人数 の表にする。シートが無い・読めない時は空。
export async function loadNameGender(sheetId = process.env.SHEET_ID) {
  const rows = await readNameGender(sheetId).catch(() => []);
  const full = new Map(); // 氏名カナ → "1"(男) | "2"(女) | "both"
  const mei = new Map(); // 名のカナ → { m, f }
  for (const r of rows) {
    const male = Number(r.male) ? 1 : 0, female = Number(r.female) ? 1 : 0;
    if (!male && !female) continue;
    full.set(r.kana, male && female ? "both" : female ? "2" : "1");
    if (r.mei) {
      const c = mei.get(r.mei) || { m: 0, f: 0 };
      if (female) c.f += 1;
      if (male) c.m += 1;
      mei.set(r.mei, c);
    }
  }
  return { full, mei, size: rows.length, sheet: NAME_GENDER_SHEET };
}

const logit = (p) => Math.log(p / (1 - p));

// 名前だけの根拠から、女性である確率(0〜1)と根拠を返す。evidence が全く無い時は p を従来の推定にする。
export function femaleProbability({ dict, wkMei, heurFemale }) {
  let z = 0;
  const used = [];
  // 従来の推定(終わりの字): 女性と推定した人の97%は女性、男性と推定した人の約25%は実は女性。
  z += logit(heurFemale ? 0.965 : 0.25) * 0.6;
  if (dict && dict.f + dict.m > 0) {
    z += logit((dict.f + 0.5) / (dict.f + dict.m + 1)) * 0.5; // 辞典は投稿サイトで男女が混ざる。重みは性別が分かっている500人で調整(2026-12-05)
    used.push("お名前辞典");
  }
  if (wkMei && wkMei.f + wkMei.m >= 3) {
    z += logit((wkMei.f + 0.5) / (wkMei.f + wkMei.m + 1)) * 1.0;
    used.push("whitekeyの受付");
  }
  return { p: 1 / (1 + Math.exp(-z)), used };
}

export const FEMALE_THRESHOLD = Number(process.env.GENDER_FEMALE_THRESHOLD) || 0.4;

// row: RawDataの行 / name: toWhitekeyName の結果 / ctx: { nameGender: loadNameGender() の結果 }
// 返り値: { sexkbn: "1"|"2", basis } (basis は judgeGender と同じ形式。強い根拠が無い時は null を返し、呼び出し側が従来の判定を使う)
export async function judgeGenderByName(row, name, ctx = {}) {
  let key = name && name.hasGivenName ? kanaKeyOfName(name.sei, name.mei) : null;
  // 予約名がSNSのID等で名前が決まらない時も、お客様が入力したフリガナ(「カネコ サユリ」)があれば、それで名の読みを得る。
  if (!key && row && row.readingKatakana) {
    const parts = String(row.readingKatakana).trim().split(/[\s　]+/).filter(Boolean);
    if (parts.length >= 2) key = kanaKeyOfName(parts[0], parts.slice(1).join(""));
  }
  const ng = ctx.nameGender;
  if (key && ng) {
    const g = ng.full.get(key.full);
    if (g === "1" || g === "2") return { sexkbn: g, basis: g === "2" ? "whitekeyの受付から(女性)" : "whitekeyの受付から(男性)" };
  }
  const reading = key ? key.mei : "";
  const dict = await dictionaryGenderCounts(row.reservationName, { reading, cacheOnly: ctx.cacheOnly ?? false }).catch(() => null);
  const wkMei = key && ng ? ng.mei.get(key.mei) : null;
  // 予約名がSNSのID(英字)・記号などで、名前の字が分からない時は、フリガナから分かった名(下の名)の読みで「終わりの字」を見る
  // (例: 予約名「yuri」・フリガナ「カネコ サユリ」を、男性と判断してしまった 2026-12-17)。
  const nameIsText = /[぀-ヿ㐀-鿿]/.test(String(row.reservationName || ""));
  const heurFemale = guessFemaleFromName(row.reservationName) || (!nameIsText && key ? guessFemaleFromName(key.mei) : false);
  const { p, used } = femaleProbability({ dict, wkMei, heurFemale });
  if (used.length === 0) return null; // 名前だけの根拠が無い → 従来の判定
  if (p >= FEMALE_THRESHOLD) return { sexkbn: "2", basis: `名前から推定(女性・${used.join("・")})`, p };
  return { sexkbn: "1", basis: "判断できず男性", p, used };
}
