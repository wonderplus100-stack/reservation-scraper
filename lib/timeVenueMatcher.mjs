import { findVenueKeys } from "./venues.mjs";

// 「開始時刻」と「会場」で、媒体のイベントを公式イベントに紐づける(題名に日付・会場・時刻が無い、または題名が違う場合の補助。
// ユーザー指定 2026-11-29: こむこむ交流会のPeatixのように、題名が公式サイトと違うイベントが多いため)。
// 媒体のイベントページから取れる「開始時刻(HH:MM)」と「会場の文字(市区町村・会場名)」を使う。
//  ・Peatix: イベントページの見出し「(日) 10:00 東京都千代田区」「場所」欄
//  ・こくちーず: 一覧の「開催日 … 19:30〜21:00」「開催場所 名古屋コンファレンスホール名駅 (愛知県)」

// 会場の文字(市区町村・会場名)から、公式イベントの会場キーを求める。題名で使う会場の別名に加えて、市区町村の名前も使う。
const AREA_WORDS = [
  ["銀座", ["千代田区", "中央区", "港区", "日比谷", "有楽町", "銀座", "新橋"]],
  ["新宿", ["新宿区", "西新宿", "新宿"]],
  ["船橋", ["船橋市", "船橋"]],
  ["大宮", ["さいたま市", "大宮"]],
  ["横浜", ["横浜市", "横浜"]],
  ["大阪", ["大阪市", "大阪", "梅田"]],
  ["名古屋", ["名古屋市", "名古屋", "名駅"]],
  ["福岡", ["福岡市", "博多", "福岡"]],
  ["札幌", ["札幌市", "札幌"]],
  ["神戸", ["神戸市", "神戸", "三宮"]],
  ["京都", ["京都市", "京都"]],
  ["仙台", ["仙台市", "仙台"]],
  ["熊本", ["熊本市", "熊本"]],
  ["広島", ["広島市", "広島"]],
  ["岡山", ["岡山市", "岡山"]]
];

// 会場名から判断できるもの(市区町村が書かれていない会場名)。
const VENUE_NAME_WORDS = [
  ["新宿", ["コンファレンス東京", "コンファレンスセンター東京"]],
  ["銀座", ["whitekey ginza", "ginza"]],
  ["大阪", ["ヒカリラウンジ", "hikari lounge"]],
  ["名古屋", ["名古屋コンファレンス"]],
  ["浜松", ["遠鉄百貨店"]]
];

export function venueKeyOfText(text) {
  // 都道府県名の「東京都」「京都府」「大阪府」は、会場の判定に使わない(「東京都」の中に「京都」が含まれ、京都と誤判定していた)。
  const value = String(text || "").normalize("NFKC").replace(/東京都|京都府|大阪府|北海道|愛知県|神奈川県|埼玉県|千葉県|兵庫県|福岡県|宮城県|静岡県/g, " ");
  if (!value.trim()) return "";
  const lower = value.toLowerCase();
  for (const [key, words] of VENUE_NAME_WORDS) if (words.some((w) => lower.includes(w))) return key;
  for (const [key, words] of AREA_WORDS) if (words.some((w) => value.includes(w))) return key;
  return findVenueKeys(value)[0] || "";
}

const minutesOf = (time) => {
  const m = String(time || "").match(/(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

const TIME_TOLERANCE_MINUTES = 15; // 開始時刻のずれの許容(13:00と13:10のセットなど、別イベントを取り違えないため狭くする)

// row: { month, day, startTime("HH:MM"), venueText }。同じ日・同じ会場で、開始時刻がほぼ一致する公式イベントが「ちょうど1つ」の時だけ返す。
export function matchByTimeAndVenue(row, officialEvents) {
  const start = minutesOf(row.startTime);
  const venueKey = venueKeyOfText(row.venueText);
  if (!row.month || !row.day || start === null || !venueKey) return null;
  const found = officialEvents.filter((e) => {
    if (Number(e.month) !== Number(row.month) || Number(e.day) !== Number(row.day)) return false;
    const eventVenue = String(e.venueKey || e.venue || "");
    if (eventVenue !== venueKey) return false;
    const t = minutesOf(e.time);
    return t !== null && Math.abs(t - start) <= TIME_TOLERANCE_MINUTES;
  });
  return found.length === 1 ? found[0] : null;
}

// 既に決まった紐づけ先(題名・EventMaster・固定した紐づけ)が、媒体のイベントページの「開始時刻」「会場」と食い違わないか。
// 食い違う(開始時刻が90分以上違う、または会場が違う)なら false。情報が無ければ true(確認できないものは弾かない)。
export function isConsistentWithTimeVenue(row, event) {
  const start = minutesOf(row.startTime);
  const t = minutesOf(event && event.time);
  if (start !== null && t !== null && Math.abs(t - start) > 90) return false;
  const venueKey = venueKeyOfText(row.venueText);
  const eventVenue = String((event && (event.venueKey || event.venue)) || "");
  if (venueKey && eventVenue && venueKey !== eventVenue && eventVenue !== "オンライン") return false;
  return true;
}

// 決まった紐づけ先(current)の開始時刻が、媒体のイベントページの開始時刻と5分を超えてずれ、同じ日・同じ会場の別の公式イベントの
// 開始時刻がぴったり合う時は、そちらを返す(なければ null)。
// 2026-12-11: 大阪の同じ日に14:30と15:00のイベントが並び、公式サイトの時刻が入れ替わったのに、古い紐づけが残って、
// 15:00のイベントの予約者が14:30のイベントに入っていた。旧来の許容(90分)では、30分のずれを見逃す。
export function betterTimeMatch(row, current, officialEvents) {
  const start = minutesOf(row.startTime);
  const t = minutesOf(current && current.time);
  if (start === null || t === null || Math.abs(t - start) <= 5) return null;
  const alt = matchByTimeAndVenue(row, officialEvents);
  if (!alt || alt.canonicalEventId === current.canonicalEventId) return null;
  const ta = minutesOf(alt.time);
  return ta !== null && Math.abs(ta - start) <= 5 ? alt : null;
}
