import fs from "node:fs";
import path from "node:path";

// 「お名前辞典」(http://name.m3q.jp/ 、赤ちゃんの名前の投稿サイト。漢字の名から、読みと男女の候補を引ける)を、
// 名前から性別を推定する参考にする(ユーザー指定 2026-12-05)。
// サイトへの負担を避けるため、同じ名前の結果は data/m3q-cache.json に保存して再利用し、新しい問い合わせは間隔を空ける。
// 投稿サイトなので、同じ漢字に男女の両方の登録があることがある(例: 美幸=みゆき は男女どちらも)。男女の数を数えて使う。
const BASE_URL = "http://name.m3q.jp/list?s=";
const CACHE_PATH = path.resolve("data", "m3q-cache.json");
const REQUEST_INTERVAL_MS = 1200;

let cache = null;
let lastRequestAt = 0;
let dirty = 0;

function loadCache() {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
  } catch {
    cache = {};
  }
  return cache;
}

export function saveM3qCache() {
  if (!cache || !dirty) return;
  fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
  fs.writeFileSync(CACHE_PATH, JSON.stringify(cache));
  dirty = 0;
}

// 漢字(かな)の名前を引く。返り値: [{ g: "m"|"f", kana }](その名前そのものの登録だけ)。サイトに接続できない時は null。
// まだ問い合わせていない名前は、cacheOnly: true のとき null ではなく undefined を返す(通信しない)。
export async function lookupGivenName(kanji, { cacheOnly = false } = {}) {
  const store = loadCache();
  if (kanji in store) return store[kanji];
  if (cacheOnly) return undefined;

  const wait = REQUEST_INTERVAL_MS - (Date.now() - lastRequestAt);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastRequestAt = Date.now();

  let html;
  try {
    const res = await fetch(BASE_URL + encodeURIComponent(kanji), { signal: AbortSignal.timeout(20000), headers: { "User-Agent": "Mozilla/5.0 (compatible; name-lookup)" } });
    if (!res.ok) return null;
    html = await res.text();
  } catch {
    return null;
  }

  const entries = [];
  const rowPattern = /<i class="icon-(male|female)"><\/i>[\s\S]*?m=kana">([^<]*)<\/a>[\s\S]*?name\?id=\d+">([^<]*)<\/a>/g;
  for (const m of html.matchAll(rowPattern)) {
    if (m[3].trim() === kanji) entries.push({ g: m[1] === "female" ? "f" : "m", kana: m[2].trim() });
  }
  // 通信に成功したのに、一覧のつくりが想定と違う(0件で、かつ「件」の見出しも無い)ときは、保存しない。
  if (entries.length === 0 && !/名前\s*\d+件|見つかりません|0件/.test(html)) return null;
  store[kanji] = entries;
  dirty += 1;
  if (dirty >= 25) saveM3qCache();
  return entries;
}

// 氏名(漢字)から、名(下の名前)の候補を作る。空白があればその後ろ。なければ、後ろの2〜3文字・1〜2文字。
export function givenNameCandidates(fullName) {
  const text = String(fullName || "").normalize("NFKC").replace(/\(同行\d+\)$/, "").replace(/[★☆※]/g, " ").trim();
  if (!text || /^[\x00-\x7F]+$/.test(text) || !/[一-龠々ぁ-んァ-ヶ]/.test(text)) return [];
  const parts = text.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return [parts.slice(1).join("")].filter((g) => g.length >= 1 && g.length <= 5);
  const n = [...text].length;
  const chars = [...text];
  const tail = (k) => chars.slice(n - k).join("");
  if (n <= 2) return [];
  if (n === 3) return [tail(2), tail(1)];
  return [tail(3), tail(2)];
}

// 名前(漢字)から、辞典に載っている名の男女の登録数を数える。
// reading(名のひらがな)が分かっていて、その読みの登録があれば、その読みの登録だけを数える。
// 返り値: { name, f, m } または null(辞典に無い・接続できない・名の候補が無い)
export async function dictionaryGenderCounts(fullName, { reading = "", cacheOnly = false } = {}) {
  for (const cand of givenNameCandidates(fullName)) {
    const entries = await lookupGivenName(cand, { cacheOnly });
    if (!entries || entries.length === 0) continue;
    let use = entries;
    const hira = String(reading || "").replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
    if (hira) {
      const same = entries.filter((e) => e.kana === hira);
      if (same.length > 0) use = same;
    }
    return { name: cand, f: use.filter((e) => e.g === "f").length, m: use.filter((e) => e.g === "m").length };
  }
  return null;
}
