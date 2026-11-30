import fs from "node:fs";
import path from "node:path";
import { longBreakEndingAfter } from "./jpHolidays.mjs";

// whitekeyへの自動入力・リスト更新の実行スケジュール(ユーザー指定)。専用PCのタスクが5分おきに呼び出し、
// その時点で「実行すべき枠」があるイベントだけを対象にする。
//
//  1. 夜20時: 当日の分と、曜日ごとの範囲の予約を入れる
//       月〜木: 当日・翌日 / 金: 当日・翌日・翌々日 / 土: 当日・翌日 / 日: 当日・翌日
//       連休(土日祝・年末年始が3日以上続く期間)の前の最後の平日: 当日から連休の最終日まで(2026-11-22 追加)
//  2. 当日の朝9時: 当日のイベントのリストを更新。そのあとは2時間ごと(11・13・15・17・19・21時)に、まだ始まっていない当日のイベントを更新
//  3. 当日のイベントの開始1時間前: そのイベントのリストを更新(2026-11-18 追加)
//  4. 当日のイベントの開始30分前: そのイベントのリストを更新
//  5. 当日のイベントの開始5分前: そのイベントのリストを更新
//  6. 当日のイベントの開始15分後: そのイベントのリストを更新(2026-11-30 追加。開始後に入った予約を反映する)
//
// 各枠は、予定時刻から1回実行し、全部入れ終えたら記録して閉じる。上限件数・時間切れ・失敗で終わらなかった時は、
// 次の5分おきの実行で続きを入れる(夜20時・朝9時は予定時刻から3時間まで、開始前の枠はイベント開始まで)。
// すでに始まったイベントは対象にしない。
// 夜20時・朝9時の枠は、入力が終わらなかった時(1回の上限件数・時間切れ・失敗)に、次の5分おきの実行で続きを入れられるよう、
// 3時間は「実行すべき枠」のままにする(終わった時だけ記録して閉じる)。以前は10分で閉じたため、
// 夜20時の1回目が上限(40件)で止まると、残りが翌朝まで入らなかった(2026-11-22 11/23の100人カフェ会で発生)。
// 開始前の枠(1時間前・30分前・5分前)は、イベントの開始まで続ける。
const GRACE_MINUTES = 180;
const NIGHT_HOUR = 20;
const MORNING_HOUR = 9;
const EVERY_HOURS = 2; // 朝9時のあと、当日は2時間ごとに更新する
const LAST_EVERY_HOUR = 21;
// getDay(): 日0 月1 火2 水3 木4 金5 土6 → 夜20時に対象とする日数(当日を含む)
const NIGHT_DAYS = { 0: 2, 1: 2, 2: 2, 3: 2, 4: 2, 5: 3, 6: 2 };

const STAMP_PATH = path.resolve("data", "whitekey-slots.json");

export function eventStart(event, today) {
  const [h, m] = String(event.time).split(":").map(Number);
  let date = new Date(today.getFullYear(), Number(event.month) - 1, Number(event.day), h, m || 0);
  // 公式イベントは年を持たない。2か月以上前になる日付は来年の開催とみなす。
  if (date < new Date(today.getTime() - 60 * 86400000)) date = new Date(today.getFullYear() + 1, Number(event.month) - 1, Number(event.day), h, m || 0);
  return date;
}

const dayKey = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;

export function readStamps() {
  try {
    return JSON.parse(fs.readFileSync(STAMP_PATH, "utf8"));
  } catch {
    return {};
  }
}

// 実行済みの枠を記録する(3日より古い記録は消す)。
export function writeStamps(stamps, keys, now) {
  const next = { ...stamps };
  for (const key of keys) next[key] = now.toISOString();
  const cutoff = now.getTime() - 3 * 86400000;
  for (const [key, at] of Object.entries(next)) if (new Date(at).getTime() < cutoff) delete next[key];
  fs.mkdirSync(path.dirname(STAMP_PATH), { recursive: true });
  fs.writeFileSync(STAMP_PATH, JSON.stringify(next, null, 1));
}

// いま実行すべき枠と、その対象イベントを返す。
// 返り値: { events: Set<canonicalEventId>, keys: string[](実行する枠の記録キー), slots: string[](表示用) }
export function dueSlots(official, now, stamps) {
  const today0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const events = new Set();
  const keys = [];
  const slots = [];
  const inWindow = (time, graceMinutes = GRACE_MINUTES) => now >= time && now < new Date(time.getTime() + graceMinutes * 60000);
  const notStarted = (e) => eventStart(e, now) > now;
  const dated = official.map((e) => ({ e, start: eventStart(e, now) }));

  // 当日のイベント
  const todays = dated.filter(({ start }) => dayKey(start) === dayKey(now)).map(({ e }) => e);

  // 夜20時: 曜日ごとの範囲
  const nightTime = new Date(today0.getTime() + NIGHT_HOUR * 3600000);
  const nightKey = `${dayKey(now)}-night`;
  if (inWindow(nightTime) && !stamps[nightKey]) {
    let days = NIGHT_DAYS[now.getDay()];
    // 連休(土日祝が3日以上続く期間)の前の最後の平日は、連休の最終日までの分を入れる(ユーザー指定 2026-11-22)。
    const breakEnd = longBreakEndingAfter(today0);
    const breakDays = breakEnd ? Math.round((breakEnd - today0) / 86400000) + 1 : 0;
    const longBreak = breakDays > days;
    if (longBreak) days = breakDays;
    const horizon = new Date(today0.getTime() + days * 86400000);
    const targets = dated.filter(({ start, e }) => start >= today0 && start < horizon && notStarted(e));
    targets.forEach(({ e }) => events.add(e.canonicalEventId));
    keys.push(nightKey);
    slots.push(`夜${NIGHT_HOUR}時(${days}日分${longBreak ? "・連休前" : ""})`);
  }

  // 朝9時: 当日のイベント
  const morningTime = new Date(today0.getTime() + MORNING_HOUR * 3600000);
  const morningKey = `${dayKey(now)}-morning`;
  if (inWindow(morningTime) && !stamps[morningKey]) {
    todays.filter(notStarted).forEach((e) => events.add(e.canonicalEventId));
    keys.push(morningKey);
    slots.push(`朝${MORNING_HOUR}時`);
  }

  // 朝9時のあとは、2時間ごと(11時・13時・15時・17時・19時・21時): 当日のまだ始まっていないイベント(ユーザー指定 2026-11-26)。
  // 1つの枠は予定時刻から1時間は続きを実行できる(終わったら記録して閉じる)。
  for (let hour = MORNING_HOUR + EVERY_HOURS; hour <= LAST_EVERY_HOUR; hour += EVERY_HOURS) {
    const time = new Date(today0.getTime() + hour * 3600000);
    const key = `${dayKey(now)}-every${hour}`;
    if (inWindow(time, 60) && !stamps[key]) {
      todays.filter(notStarted).forEach((e) => events.add(e.canonicalEventId));
      keys.push(key);
      slots.push(`${hour}時(2時間ごと)`);
    }
  }

  // 開始1時間前・30分前・5分前: そのイベント
  for (const e of todays) {
    const start = eventStart(e, now);
    for (const [label, minutes] of [["1時間前", 60], ["30分前", 30], ["5分前", 5]]) {
      const key = `${dayKey(now)}-pre${minutes}-${e.canonicalEventId}`;
      if (inWindow(new Date(start.getTime() - minutes * 60000), minutes) && notStarted(e) && !stamps[key]) {
        events.add(e.canonicalEventId);
        keys.push(key);
        slots.push(`${e.venue}${e.time}の${label}`);
      }
    }
  }
  // 開始15分後: 開始後に入った予約(直前・開始後の申込)も反映する(ユーザー指定 2026-11-30)。開始後でも受付画面は開けるため、同じように入力できる。
  // 予定時刻から30分は続きを実行できる。
  for (const e of todays) {
    const start = eventStart(e, now);
    const key = `${dayKey(now)}-post15-${e.canonicalEventId}`;
    if (inWindow(new Date(start.getTime() + 15 * 60000), 30) && !notStarted(e) && !stamps[key]) {
      events.add(e.canonicalEventId);
      keys.push(key);
      slots.push(`${e.venue}${e.time}の開始15分後`);
    }
  }
  return { events, keys, slots };
}
