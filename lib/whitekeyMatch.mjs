// 予約(入力予定の1件)を、whitekeyの一覧に出ているパーティーに結びつける。
// 日付 + 都市 + 開始時刻 で探す(日付は一覧の表示日で絞り込み済みの前提)。
const CITY_WORDS = [
  ["銀座", ["銀座", "有楽町"]],
  ["新宿", ["新宿"]],
  ["大阪", ["梅田", "大阪"]],
  ["名古屋", ["名駅", "名古屋"]],
  ["札幌", ["札幌"]],
  ["神戸", ["神戸"]],
  ["京都", ["京都"]],
  ["横浜", ["横浜"]],
  ["福岡", ["福岡", "博多"]],
  ["熊本", ["熊本"]],
  ["仙台", ["仙台"]],
  ["船橋", ["船橋"]],
  ["宇都宮", ["宇都宮"]],
  // 公式イベントの会場(OfficialEvents の venue)と同じ名前の都市は、全て判定できるようにする。
  // 以前は大宮などが無く、whitekeyのホール名「【レフ大宮byベッセルホテルズ】…」の都市を判定できず、
  // 大宮のイベントが「whitekeyにパーティーなし」のまま、1件も自動入力されなかった(2026-11-30)。
  ["大宮", ["大宮"]],
  ["静岡", ["静岡"]],
  ["浜松", ["浜松"]],
  ["高崎", ["高崎"]],
  ["前橋", ["前橋"]],
  ["北九州", ["北九州", "小倉"]],
  ["久留米", ["久留米"]],
  ["郡山", ["郡山"]],
  ["金沢", ["金沢"]],
  ["新潟", ["新潟"]],
  ["町田", ["町田"]],
  ["甲府", ["甲府"]],
  ["千葉", ["千葉"]],
  ["福島", ["福島"]],
  ["岡山", ["岡山"]],
  ["広島", ["広島"]]
];

export function cityOfHall(hall) {
  const hit = CITY_WORDS.find(([, words]) => words.some((w) => hall.includes(w)));
  return hit ? hit[0] : "";
}

export function startTime(text) {
  const m = String(text).match(/(\d{1,2}):(\d{2})/);
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : "";
}

// readParties() の結果に、都市と開始時刻を付ける。
export function annotateParties(parties) {
  // 都市は、まずホール名から判定する。ホール名に都市が無い・空のパーティー(宇都宮は空欄、熊本は「未来会議室 MTG BOX」)は、題名の「Wonder+宇都宮」「《熊本》」から判定する。
  return parties.map((p) => ({ ...p, city: cityOfHall(p.hall) || cityOfHall(p.title || ""), start: startTime(p.time) }));
}

// 2つの文章の似ている度合い(0〜1)。空白・記号を除いた、文字の2文字組の一致(Dice係数)。
function titleSimilarity(a, b) {
  const grams = (t) => {
    const s = String(t || "").normalize("NFKC").toLowerCase().replace(/[\s　!-/:-@\[-`{-~、。・「」『』（）()★☆♪♬♥♡～〜…]/g, "");
    const set = new Set();
    for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
    return set;
  };
  const A = grams(a), B = grams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let common = 0;
  for (const g of A) if (B.has(g)) common += 1;
  return (2 * common) / (A.size + B.size);
}

// 一致するパーティーを返す。{ party, state }  state: 一致 / whitekeyにパーティーなし / 候補が複数
// 公式イベントのシリーズ名(「Wonder+WomensCafe」の WomensCafe など)と、whitekeyのパーティーの題名に出る言葉の対応。
// 同じ日・同じ会場・同じ時刻に、題名に「Wonder+」を含まないパーティーがある時の取り違えを防ぐ(2026-12-22:
// 12/22 新宿13:00 の女子会(WomensCafe)が、題名に「Wonder+RealEstate」を含む不動産のパーティーに入った。
// 女子会の題名は「女性限定「女子会」…」で「Wonder+」を含まず、「Wonder+を含むものに絞る」処理で外れていた)。
const SERIES_TITLE_HINTS = {
  womenscafe: /女子会|女性限定/,
  realestate: /不動産|RealEstate/i,
  freelance: /フリーランス|Freelance/i
};

export function matchParty(entry, parties) {
  // whitekeyには婚活パーティーやホワイトマリッジの相談会も並ぶ。ホワイトマリッジは除き、同じ都市・時刻に
  // 複数ある場合は、タイトルに「Wonder+」を含むもの、さらに公式イベント名のシリーズ名(Business・Gravity 等)で絞る。
  let candidates = parties.filter(
    (p) => p.city === entry.venue && p.start === startTime(entry.time) && p.hasReceptionButton && !p.hall.includes("ホワイトマリッジ")
  );
  const ownSeries = (String(entry.eventName || "").match(/Wonder[+＋]\s*([A-Za-z0-9]+)/i) || [])[1]?.toLowerCase();
  const ownHint = ownSeries ? SERIES_TITLE_HINTS[ownSeries] : null;
  const startedWithSeveral = candidates.length > 1;
  if (startedWithSeveral && ownHint) {
    // 題名の言葉が、自分のシリーズにだけ当てはまるパーティーが1つなら、それに決める。
    const hit = candidates.filter((p) => ownHint.test(p.title));
    if (hit.length === 1) return { party: hit[0], state: "一致", candidates: hit };
  }
  if (candidates.length > 1) {
    // Wonder+のパーティーだけに絞る。題名に「Wonder+」が無いWonder+のパーティーがある(2026-11-18 新宿15:00のCafeBiz:
    // 題名は「カジュアルタイプの異業種交流会 …カフェ会形式…」で、「Wonder+」を含まず、同じ時刻の「Beauty Lounge」に
    // 取り違えられて入力された)ため、「Wonder+」を含む、または「交流会」を含み婚活・恋・結婚の語を含まないもの、とする。
    const biz = candidates.filter((p) => /Wonder[+＋]/i.test(p.title) || (/交流会/.test(p.title) && !/婚活|恋|結婚/.test(p.title)));
    if (biz.length >= 1) candidates = biz;
  }
  if (candidates.length > 1) {
    const series = (entry.eventName.match(/Wonder[+＋]\s*([A-Za-z0-9]+)/i) || [])[1]?.toLowerCase();
    const narrowed = series ? candidates.filter((p) => p.title.toLowerCase().includes(series)) : [];
    if (narrowed.length >= 1) candidates = narrowed;
  }
  if (candidates.length > 1) {
    // それでも複数なら、イベント名とパーティーの題名の似ている度合い(文字の2文字組の一致)で選ぶ。差が小さければ選ばない
    // (間違ったパーティーに入れるより、「候補が複数」で入力を止める)。
    const scored = candidates.map((p) => ({ p, s: titleSimilarity(entry.eventName, p.title) })).sort((a, b) => b.s - a.s);
    if (scored[0].s - scored[1].s >= 0.05) candidates = [scored[0].p];
  }
  // 同じ時刻に複数のパーティーがあり、1つに絞れた結果が「別のシリーズ」の題名(不動産・フリーランス・女子会)なら、取り違えなので決めない。
  // (間違ったパーティーに入れるより、入力を止めて要確認に出す。パーティーが1つしかない時は、従来どおり。)
  if (startedWithSeveral && candidates.length === 1 && ownSeries) {
    const title = candidates[0].title;
    const clashes = Object.entries(SERIES_TITLE_HINTS).some(([k, re]) => k !== ownSeries && re.test(title) && !(ownHint && ownHint.test(title)));
    if (clashes) return { party: null, state: "候補が複数", candidates: [] };
  }
  if (candidates.length === 1) return { party: candidates[0], state: "一致", candidates };
  return { party: null, state: candidates.length === 0 ? "whitekeyにパーティーなし" : "候補が複数", candidates };
}

// ---- すでにwhitekeyに入っている予約との重複判定 ----
// whitekeyの「姓名」はカタカナで入る(スタッフの手入力では、Peatixの人に先頭「P」を付ける運用)。
// ひらがな/カタカナ・空白・「P」の先頭・番号(1,2…)の違いを無視して比べる。
export function normKana(text) {
  return String(text || "")
    .normalize("NFKC")
    .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    // 媒体の頭文字(P/JP/EJ/EM/WP)は、同じ人かの比較では無視する
    .replace(/^(?:JP|JA|EJ|EM|WP|MW|NY|P)(?=[ァ-ヶ])/i, "")
    .replace(/[\s　0-9０-９]/g, "");
}

// entry(代表者)が、すでにwhitekeyにある予約(registrants)と同じ人かを返す。同じなら、その予約を返す。
//  ・姓名(カナ)が一致する → 同じ人
//  ・こちらが名前不明(名の欄が番号)の場合は、姓が一致し、きっかけ(取得先)も同じ予約があれば同じ人とみなす
export function findDuplicate(entry, registrants) {
  const rep = entry.people[0];
  const nameUnknown = /^\d+$/.test(rep.mei);
  const ours = normKana(rep.sei + (nameUnknown ? "" : rep.mei));
  if (!ours) return null;
  const ourGender = entry.sexkbn === "2" ? "女" : entry.sexkbn === "1" ? "男" : "";
  for (const r of registrants) {
    // 性別が違う受付は、同じ名前でも別の人(同じ人が男性・女性のチケットを買った予約など)。重複とみなさない。
    if (ourGender && r.gender && r.gender !== ourGender) continue;
    const theirs = normKana(r.kana);
    if (theirs === ours) return r;
    if (nameUnknown && theirs.startsWith(ours) && r.keiyu === entry.keiyu.label) return r;
  }
  return null;
}

// 同じ姓の受付が、すでに「別の予約(別の氏名)の自動入力」で説明がつく数を返す。
// 例: 同じパーティーに「横山真也」を自動入力済みなら、whitekeyの「ヨコヤマ」の受付はその人のもの。
// 新しく「横山達郎」が来ても、同じ姓の受付は説明がつくので、「同じ人かも」と保留しない(2026-12-17。保留のまま入らなかった)。
// 台帳の氏名が同じ(申し直し等)なら、別人とは言えないので数えない。
export function ledgerExplainedSameSei(entry, partycode, ledger) {
  const sei = normKana(entry.people[0].sei);
  const ourName = String(entry.originalName || "").replace(/[\s　]/g, "");
  let n = 0;
  for (const l of Object.values(ledger || {})) {
    if (String(l.partycode) !== String(partycode) || l.bookingKey === entry.bookingKey) continue;
    if (normKana(l.sei) !== sei) continue;
    if (String(l.name || "").replace(/[\s　]/g, "") === ourName) continue;
    n += 1;
  }
  return n;
}
