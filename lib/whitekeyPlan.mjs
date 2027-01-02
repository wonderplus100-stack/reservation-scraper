import { fetchEventPrices } from "./eventPrices.mjs";
import { hasPaymentWords, toWhitekeyName } from "./whitekeyName.mjs";
import { isPlausibleMapping } from "./officialEventMatcher.mjs";
import { betterTimeMatch, isConsistentWithTimeVenue } from "./timeVenueMatcher.mjs";
import { ensureLearnedLoaded } from "./nameReadings.mjs";
import { judgeGenderByName, loadNameGender } from "./nameGender.mjs";
import { DUMMY_MIN_COUNT, INACTIVE_STATUS, isAutoEntryExcludedAccount, findDummyNames, guessFemaleFromName, isDummyName, extraSourceEventOk, isExcludedPerson, isWhitekeyKokuchproAccount, mediaPrefix, peatixCategoryOf, slotPartOf, ticketPartOf } from "./whitekeyRules.mjs";

// 予約データ(RawData)から、whitekey「パーティー受付登録」に入れる内容(1予約=1件)を組み立てる。
// scripts/whitekey-plan.mjs(確認用の一覧)と scripts/whitekey-sync.mjs(開始35分前の自動入力)が共有する。
//
// ルール(ユーザー指定):
//  - 電話番号は 00000000000 / 生年月日 2000/1/1・年齢25 / 予約状況は「完了」
//  - 氏名はひらがな。名前(下の名)が分からなければ苗字のみ+名欄に番号(1,2,…)。同行者は同伴者欄
//  - 性別は媒体の情報(性別欄・チケット名)から判断、分からなければ男性
//  - 料金は予約元の金額(無ければ公式イベントページの参加費)。きっかけは取得先の媒体で決める
export const KEIYU_BY_PLATFORM = {
  kokuchpro: { value: "102", label: "こくちーず" },
  wpBookings: { value: "109", label: "Wonder+公式サイト" },
  peatix: { value: "104", label: "Peatix" },
  tunagate: { value: "103", label: "つなげーと" }
};
export const KEIYU_OTHER = { value: "9", label: "その他" };
const COMPANION_SUFFIX = /\(同行(\d+)\)$/;

// 公式イベントは年を持たないため、「次にその月日が来る日」が今日から150日以内なら
// これから開催されるイベントとみなす(数日前に終わったイベントは約1年後になるので除外される)。
export function isUpcoming(event, today) {
  const month = Number(event.month);
  const day = Number(event.day);
  let next = new Date(today.getFullYear(), month - 1, day);
  if (next < today) next = new Date(today.getFullYear() + 1, month - 1, day);
  return (next - today) / 86400000 <= 150;
}

// チケット名に「事前決済」を含む予約、または Peatix「Jua Party」・こむこむ・小宮留衣の予約(全て事前決済。ユーザー指定 2026-11-16 / 小宮留衣は 2026-12-16)は、媒体で支払い済み。
// Apps Script側(dashboard/Code.js の personInfo_)にも同じ判定がある。
// 予約者名に決済済みの文言(「事前決済」「事前払い済」「支払い済み」など)が入っている予約も、事前決済と同じ扱い(ユーザー指定 2026-11-20)。
export function isPrepaid(row) {
  if (!row) return false;
  return /事前決済/.test(String(row.ticketName || "")) || hasPaymentWords(row.reservationName) || (String(row.platform || "") === "peatix" && /jua|こむこむ|小宮留/i.test(String(row.account || "")));
}

const seriesOf = (name) => (String(name).match(/Wonder[+＋]s*([A-Za-z0-9]+)/i) || [])[1]?.toLowerCase() || "";

// 同じ日・会場の第1部・第2部の公式イベント。名前に「第1部・第2部」が無い企画(13:00と15:00の同じシリーズの2つ)は、
// 「セットチケット」(1部+2部)のイベントと同じシリーズで、時刻の早い順に2つある時に、1部・2部とする。
export function findSlotPair(official, mapped) {
  const sameDay = (e) => e.month === mapped.month && e.day === mapped.day && e.venue === mapped.venue;
  let first = official.find((e) => sameDay(e) && slotPartOf(e.canonicalEventName) === "p1");
  let second = official.find((e) => sameDay(e) && slotPartOf(e.canonicalEventName) === "p2");
  const set = official.find((e) => sameDay(e) && slotPartOf(e.canonicalEventName) === "both") || null;
  if ((!first || !second) && set) {
    const series = seriesOf(set.canonicalEventName);
    const cands = official.filter((e) => sameDay(e) && e !== set && slotPartOf(e.canonicalEventName) !== "both" && seriesOf(e.canonicalEventName) === series).sort((x, y) => String(x.time).localeCompare(String(y.time)));
    if (cands.length === 2) [first, second] = cands;
  }
  return { first: first || null, second: second || null, set };
}

// 実行する枠のイベント(dueIds)に、セット(1部+2部)の関係にあるイベントを加える。
// セットのイベントの予約は、1部・2部のパーティーに入れるため、どれか1つが対象の時は、セット・1部・2部の3つとも
// 最新の予約を取り直し、入力の対象にする(セットのイベントは開始時刻が13:10などで、1部・2部と違うため)。
export function expandSetGroup(official, dueIds) {
  const out = new Set(dueIds);
  for (const e of official) {
    if (slotPartOf(e.canonicalEventName) !== "both") continue;
    const { first, second } = findSlotPair(official, e);
    const group = [e, first, second].filter(Boolean);
    if (group.some((g) => dueIds.has(g.canonicalEventId))) group.forEach((g) => out.add(g.canonicalEventId));
  }
  // 名前に「第1部・第2部」がある日は、同じ日・会場の1部・2部・両方のイベントをまとめて対象にする
  for (const e of official) {
    if (!dueIds.has(e.canonicalEventId) || !slotPartOf(e.canonicalEventName)) continue;
    for (const o of official) {
      if (o.month === e.month && o.day === e.day && o.venue === e.venue && slotPartOf(o.canonicalEventName)) out.add(o.canonicalEventId);
    }
  }
  return out;
}

// 過去の予約で性別が分かっている人(同じ名前)の一覧。リピートのお客様は、チケット名に性別が無い予約(公式サイト・Peatixの
// 事前決済チケット等)でも、前回の性別で入力できる。同じ名前で男女の両方があった場合・名前が短すぎる場合は使わない。
export function nameKeyForGender(name) {
  return String(name || "").normalize("NFKC").replace(/\(同行\d+\)$/, "").replace(/[★☆\s]/g, "");
}
export function buildKnownGenderMap(raw) {
  const seen = new Map();
  for (const row of raw) {
    const key = nameKeyForGender(row.reservationName);
    if (key.length < 3 || /紹介|テスト|他社|他団体|キャンセル/.test(key)) continue;
    const text = `${row.genderHint || ""} ${row.ticketName || ""}`;
    const g = /女/.test(text) && !/男/.test(text) ? "2" : /男/.test(text) && !/女/.test(text) ? "1" : "";
    if (!g) continue;
    const cur = seen.get(key);
    if (!cur) seen.set(key, g);
    else if (cur !== g) seen.set(key, "conflict");
  }
  for (const [k, v] of [...seen]) if (v === "conflict") seen.delete(k);
  return seen;
}

export function judgeGender({ genderHint, ticketName, reservationName, readingKatakana }, knownGender) {
  const text = `${genderHint || ""} ${ticketName || ""}`;
  if (/女/.test(text) && !/男/.test(text)) return { sexkbn: "2", basis: "媒体の情報(女性)" };
  if (/男/.test(text) && !/女/.test(text)) return { sexkbn: "1", basis: "媒体の情報(男性)" };
  // 媒体に性別が無い時は、まず過去の予約の同じ名前の人の性別を使う。
  const past = knownGender && knownGender.get(nameKeyForGender(reservationName));
  if (past) return { sexkbn: past, basis: past === "2" ? "過去の予約から(女性)" : "過去の予約から(男性)" };
  // それも無い時は、名前の終わりの字から女性らしいかを推定する(男性とは推定しない)。
  if (guessFemaleFromName(reservationName)) return { sexkbn: "2", basis: "名前から推定(女性)" };
  // 予約名がSNSのID(英字)等で名前の字が分からない時は、お客様が入力したフリガナの「名(下の名)」の読みで見る(2026-12-17:
  // 予約名「yuri」・フリガナ「カネコ サユリ」の女性が、男性枠に入っていた)。
  if (!/[぀-ヿ㐀-鿿]/.test(String(reservationName || "")) && readingKatakana) {
    const parts = String(readingKatakana).trim().split(/[\s　]+/).filter(Boolean);
    if (parts.length >= 2 && guessFemaleFromName(parts.slice(1).join(""))) return { sexkbn: "2", basis: "名前から推定(女性)" };
  }
  return { sexkbn: "1", basis: "判断できず男性" };
}

// raw: RawDataの行 / official: OfficialEventsの行 / ledger: 入力済みの台帳(bookingKeyをキーにしたオブジェクト)
// eventFilter(event): 対象にする公式イベントを絞る関数
export async function buildEntries({ raw, official, ledger, sources, eventFilter }) {
  await ensureLearnedLoaded(); // スタッフが入れた実際のカナから学習した読み(NameReadings シート)
  const officialById = new Map(official.map((e) => [e.canonicalEventId, e]));
  const groups = new Map();
  const knownGender = buildKnownGenderMap(raw);
  const nameGender = await loadNameGender().catch(() => null); // whitekeyの受付から学習した氏名→性別(NameGender シート)
  let liveLookups = Number(process.env.M3Q_LIVE_LOOKUPS ?? 12); // お名前辞典への新しい問い合わせは、1回の実行で最大この回数(あとは保存済みの結果だけ使う)
  const skipped = { cancelled: 0, noEvent: 0, outOfScope: 0, entered: 0, dummy: 0, category: 0 };
  // こくちーずのダミー予約(同じ名前の予約が多数ある)は、全データから数えて除外する。
  const dummyNames = findDummyNames(raw, DUMMY_MIN_COUNT);
  const pendingCompanions = new Map(); // "名前のキー" -> 同行者の数
  const mainByBase = new Map(); // "名前のキー" -> 最初の予約のグループのキー
  for (const row of raw) {
    if (!sources.includes(row.platform)) continue;
    if (INACTIVE_STATUS.test(row.bookingStatus || "")) {
      skipped.cancelled += 1;
      continue;
    }
    // 集計だけに使う取得元(こむこむ交流会)は、whitekeyに入力しない。
    if (isAutoEntryExcludedAccount(row.account)) {
      skipped.outOfScope += 1;
      continue;
    }
    // 予約一覧から外す個人(ユーザー指定)は、媒体を問わず入力しない。
    if (isExcludedPerson(row.reservationName)) {
      skipped.dummy += 1;
      continue;
    }
    const mapped = officialById.get(row.canonicalEventId);
    if (!mapped) {
      skipped.noEvent += 1;
      continue;
    }
    // 入力先のパーティー(複数になることがある)。suffix は、同じ予約を複数のパーティーに入れる時の台帳キーの区別。
    //  ・こくちーずの「2部のみ」チケットは、同じ日・会場の第2部のイベント(whitekeyの2部のパーティー)に入力する。
    //  ・「両方参加(セット)」チケットは、同じ日・会場の第1部と第2部の両方のパーティーに入力する(ユーザー指定 2026-11-25。
    //    以前は第1部だけで、2部の受付リストに入っていなかった)。第1部の台帳キーは従来どおり(二重入力を避けるため)、第2部だけ「#p2」を付ける。
    const targets = [{ event: mapped, suffix: "" }];
    {
      const mappedIsSet = slotPartOf(mapped.canonicalEventName) === "both"; // 公式イベント自体が「セットチケット」(1部+2部)
      const { first, second } = findSlotPair(official, mapped);
      const inGroup = Boolean(first && second && (mappedIsSet || mapped === first || mapped === second));
      // チケット名から、1部のみ / 2部のみ / 両方 を判断する(こくちーずの「<2部のみ>」「<1部2部セット>」、
      // 他の媒体の「2部参加チケット」「1~2部連続」など)。1部・2部に分かれた日だけ、入力先のパーティーを変える。
      const part = ticketPartOf(row.ticketName);
      if (inGroup) {
        // ・「2部のみ」のチケットは第2部、「1部のみ」は第1部のパーティーに入力する(以前は、紐づけ先の第1部のパーティーに入ってしまっていた 2026-11-26)。
        // ・「両方」のチケット、またはセットのイベントの予約は、第1部と第2部の両方に入力する(第1部の台帳キーは従来どおり、第2部だけ「#p2」を付ける)。
        if (part === "p2") targets[0] = { event: second, suffix: "" };
        else if (part === "p1") targets[0] = { event: first, suffix: "" };
        else if (part === "both" || mappedIsSet) {
          targets.length = 0;
          targets.push({ event: first, suffix: "" }, { event: second, suffix: "#p2" });
        }
      } else if (row.platform === "kokuchpro" && part === "p2" && slotPartOf(mapped.canonicalEventName) !== "p2" && second) {
        targets[0] = { event: second, suffix: "" };
      }
    }
    for (const { event, suffix } of targets) {
    // 予約の媒体側のイベント(題名)が、紐づけ先の公式イベントとして、あり得ない組み合わせなら入力しない
    // (恋愛・合コン系の別イベントの予約者を、同じ日・同じ都市のWonder+のパーティーに入れてしまった 2026-11-21)。
    // 媒体のイベントページの開始時刻・会場(RawDataの eventStartTime / eventVenue)が、入力先の公式イベントと食い違う場合も入力しない。
    if (!isPlausibleMapping(row.rawEventName, event) || !isConsistentWithTimeVenue({ startTime: row.eventStartTime, venueText: row.eventVenue }, mapped)) { // 1部・2部に振り分けた場合も、媒体のイベントと紐づけ先(mapped)を比べる
      skipped.outOfScope += 1;
      continue;
    }
    // 媒体のイベントの開始時刻が、紐づけ先と5分を超えてずれ、同じ日・会場の別の公式イベントの開始時刻にぴったり合う時は、
    // 紐づけが取り違えられている(2026-12-11 大阪の14:30と15:00のイベントが入れ替わり、15:00の予約者が14:30のパーティーに入った)。
    // 取り違えたまま入力しないよう、この予約は入力しない(RawDataの紐づけが直るまで待つ)。
    if (betterTimeMatch({ month: Number(mapped.month), day: Number(mapped.day), startTime: row.eventStartTime, venueText: row.eventVenue }, mapped, official)) {
      skipped.outOfScope += 1;
      continue;
    }
    if (eventFilter && !eventFilter(event)) {
      skipped.outOfScope += 1;
      continue;
    }
    // こくちーずのWhitekey・Enjoy Japanと、Wonder+公式サイト・Peatixは、従来どおり入力する。
    // Googleフォーム・こくちーずのWonder+自身(wonderplus100)・イベマドは、カフェ会系と銀座のレギュラー異業種交流会だけ入力する
    // (ユーザー指定 2026-11-17)。
    const isExtraSource = row.platform === "googleForms" || row.platform === "evemado" || row.platform === "juaParty" || (row.platform === "kokuchpro" && !isWhitekeyKokuchproAccount(row.account));
    if (isExtraSource && !extraSourceEventOk(event)) {
      skipped.outOfScope += 1;
      continue;
    }
    if (row.platform === "kokuchpro" && (isDummyName(row.reservationName) || dummyNames.has(String(row.normalizedName || row.reservationName || "").trim()))) {
      skipped.dummy += 1;
      continue;
    }
    // Peatixは、カフェ会系・朝活異業種交流会・レギュラー異業種交流会のイベントだけ入力する。
    if (row.platform === "peatix" && !peatixCategoryOf(event)) {
      skipped.category += 1;
      continue;
    }
    const companion = String(row.reservationName).match(COMPANION_SUFFIX);
    const baseName = String(row.reservationName).replace(COMPANION_SUFFIX, "");
    // 取得元のアカウントも含める(同じこくちーずでも、Whitekey用とEnjoy Japan用で同じ名前の別の人がいると、1件に混ざって落ちていた)。
    const baseKey = `${row.platform}|${row.account}|${row.canonicalEventId}|${baseName}${suffix}`;
    // 同じ名前でも、別の予約(予約番号・チケットが違うもの)は、別の人として数える。以前は名前だけでまとめていたため、
    // 同じ人が男性チケットと女性チケットを買った予約(オオハラタクヤさん 12/4 銀座)で、片方が落ちた(2026-12-05)。
    // 同じ名前・同じ性別の予約が2件ある場合は、入力の時に、すでに入っている受付と同じ人として飛ばされる(二重入力にはならない)。
    if (companion) {
      pendingCompanions.set(baseKey, (pendingCompanions.get(baseKey) || 0) + 1);
      continue;
    }
    const key = `${baseKey}|${row.bookingKey || ""}`;
    if (!mainByBase.has(baseKey)) mainByBase.set(baseKey, key);
    if (!groups.has(key)) groups.set(key, { row: null, event, baseName, companions: 0, key, suffix });
    const group = groups.get(key);
    group.row = row;
    // こくちーずの「枚数」(1申込で複数枚=複数人)も同行者として数える。
    group.quantity = Math.max(Number(row.quantity) || 1, 1);
    }
  }
  // 同行者(「氏名(同行N)」の行)は、同じ名前の最初の予約に付ける
  for (const [baseKey, n] of pendingCompanions) {
    const groupKey = mainByBase.get(baseKey);
    if (groupKey && groups.has(groupKey)) groups.get(groupKey).companions += n;
  }

  // 苗字ごとの通し番号(別人が同じ「姓+名の番号」にならないように、台帳の最大値から続ける)
  const seiCounter = new Map();
  for (const entry of Object.values(ledger)) {
    const n = Number(entry.meiNumber);
    if (entry.sei && n) seiCounter.set(entry.sei, Math.max(seiCounter.get(entry.sei) || 0, n));
  }
  const numberedMei = (sei) => {
    const next = (seiCounter.get(sei) || 0) + 1;
    seiCounter.set(sei, next);
    return { mei: String(next), meiNumber: next };
  };

  // 媒体に金額が無い予約(公式サイト等)は、公式イベントページの「男性/女性」の参加費を使う。
  const needPrice = [...groups.values()]
    .filter((g) => g.row && !ledger[g.row.bookingKey || g.key] && !String(g.row.amount || "").trim())
    .map((g) => g.event.canonicalEventId);
  const eventPrices = needPrice.length > 0 ? await fetchEventPrices(new Set(needPrice)) : new Map();

  const entries = [];
  for (const group of groups.values()) {
    if (!group.row) continue; // 代表者の行が無い(同行者だけ)ことは通常ない
    const bookingKey = (group.row.bookingKey || group.key) + (group.row.bookingKey ? group.suffix : "");
    if (ledger[bookingKey]) {
      skipped.entered += 1;
      continue;
    }
    const name = await toWhitekeyName(group.baseName, group.row.readingKatakana);
    const reasons = [];
    // 読みが空のまま登録すると、whitekeyの画面が受け付けず、入力が止まる(氏名がメールアドレスの予約で発生 2026-11-20)。
    // 空のときは「ふめい」で入れる(要確認に出す)。
    if (!name.sei) {
      name.sei = "ふめい";
      reasons.push("氏名を変換できない(「ふめい」で入力)");
    }
    if (name.fromEmail) reasons.push("氏名がメールアドレス(アドレスの英字部分から作成)");
    if (name.fromHandle) reasons.push("氏名がSNSのID(英数字をそのまま入力)");
    if (hasPaymentWords(group.baseName)) reasons.push("氏名に決済済みの文言あり(事前決済として0円)");
    if (name.splitGuessed) reasons.push("姓名の区切りを辞書で推定");
    let gender = judgeGender(group.row, knownGender);
    if (gender.basis === "判断できず男性" || gender.basis === "名前から推定(女性)") {
      // 媒体にも過去の予約にも性別が無い人は、whitekeyの受付(スタッフ確認済み)・お名前辞典・名前の字で推定する。
      const better = await judgeGenderByName(group.row, name, { nameGender, cacheOnly: liveLookups <= 0 });
      liveLookups -= 1;
      if (better) gender = better;
    }
    if (gender.basis === "判断できず男性") reasons.push("性別を判断できず男性");
    if (gender.basis.startsWith("名前から推定")) reasons.push(`性別を${gender.basis}`);
    let amount = String(group.row.amount || "").trim();
    let feeBasis = amount ? "媒体の金額" : "";
    if (!amount) {
      const price = eventPrices.get(group.event.canonicalEventId);
      if (price) {
        amount = String(gender.sexkbn === "2" ? price.female : price.male);
        feeBasis = "公式イベントページの参加費";
      } else {
        reasons.push("金額が不明(0円で入力)");
      }
    }
    // セット(1部+2部)の予約は、料金を第1部で計上し、第2部の受付は0円にする(同じ料金を二重に計上しないため)。
    if (group.suffix === "#p2") {
      amount = "0";
      feeBasis = "セット参加の第2部(料金は第1部で計上)";
    }
    // 事前決済のお客様は、すでに支払い済みなので、whitekeyの料金は0円にする(ユーザー指定 2026-11-14)。
    if (isPrepaid(group.row)) {
      amount = "0";
      feeBasis = "事前決済のため0円";
    }
    // 姓の前に、媒体の頭文字を付ける(Peatix=P 等。付けない媒体もある)。
    const sei = mediaPrefix(group.row.platform, group.row.account) + name.sei;
    const people = [];
    const rep = name.hasGivenName ? { mei: name.mei, meiNumber: 0 } : numberedMei(sei);
    people.push({ sei, ...rep });
    const companionCount = Math.max(group.companions, (group.quantity || 1) - 1);
    for (let i = 0; i < companionCount; i += 1) people.push({ sei, ...numberedMei(sei) });

    entries.push({
      bookingKey,
      platform: group.row.platform,
      account: group.row.account,
      canonicalEventId: group.event.canonicalEventId,
      eventName: group.event.canonicalEventName,
      month: group.event.month,
      day: group.event.day,
      venue: group.event.venue,
      time: group.event.time,
      originalName: group.baseName,
      people,
      sexkbn: gender.sexkbn,
      genderBasis: gender.basis,
      fee: amount ? Number(amount) : 0,
      feeBasis,
      keiyu: KEIYU_BY_PLATFORM[group.row.platform] || KEIYU_OTHER,
      tel: "00000000000",
      birth: { year: "2000", month: "1", day: "1", age: "25" },
      status: "完了",
      reasons
    });
  }
  entries.sort((a, b) => Number(a.month) - Number(b.month) || Number(a.day) - Number(b.day) || a.time.localeCompare(b.time));
  return { entries, skipped };
}
