// 日本の祝日(振替休日・国民の休日を含む)と、連休(土日祝が3日以上続く期間)の判定。
// 規則から計算するので、毎年の更新は不要(春分・秋分は2099年まで有効な近似式)。
// 年末年始(12/29〜1/3)とお盆休み(8/13〜8/16)は祝日ではないが、実際には長い休みなので、連休として扱う。

const pad = (n) => String(n).padStart(2, "0");
export const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// その月の第n月曜日の日付
function nthMonday(year, month, n) {
  const first = new Date(year, month - 1, 1).getDay(); // 0=日
  const firstMonday = 1 + ((8 - first) % 7);
  return firstMonday + (n - 1) * 7;
}

const vernal = (y) => Math.floor(20.8431 + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4));
const autumnal = (y) => Math.floor(23.2488 + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4));

const cache = new Map();

// その年の祝日(キー: YYYY-MM-DD)
export function holidaysOf(year) {
  if (cache.has(year)) return cache.get(year);
  const set = new Set();
  const add = (m, d) => set.add(`${year}-${pad(m)}-${pad(d)}`);
  add(1, 1);
  add(1, nthMonday(year, 1, 2)); // 成人の日
  add(2, 11);
  if (year >= 2020) add(2, 23);
  add(3, vernal(year));
  add(4, 29);
  add(5, 3);
  add(5, 4);
  add(5, 5);
  add(7, nthMonday(year, 7, 3)); // 海の日
  if (year >= 2016) add(8, 11);
  add(9, nthMonday(year, 9, 3)); // 敬老の日
  add(9, autumnal(year));
  add(10, nthMonday(year, 10, 2)); // スポーツの日
  add(11, 3);
  add(11, 23);
  // 国民の休日: 前後が祝日にはさまれた平日(日曜・祝日を除く)
  for (let m = 1; m <= 12; m += 1) {
    for (let d = 1; d <= 31; d += 1) {
      const dt = new Date(year, m - 1, d);
      if (dt.getMonth() !== m - 1 || dt.getDay() === 0) continue;
      const key = `${year}-${pad(m)}-${pad(d)}`;
      if (set.has(key)) continue;
      const prev = new Date(year, m - 1, d - 1);
      const next = new Date(year, m - 1, d + 1);
      if (set.has(dateKey(prev)) && set.has(dateKey(next))) set.add(key);
    }
  }
  // 振替休日: 日曜の祝日は、次の祝日でない日が休み
  for (const key of [...set]) {
    const [y, m, d] = key.split("-").map(Number);
    if (new Date(y, m - 1, d).getDay() !== 0) continue;
    let k = new Date(y, m - 1, d + 1);
    while (set.has(dateKey(k))) k = new Date(k.getFullYear(), k.getMonth(), k.getDate() + 1);
    if (k.getFullYear() === year) set.add(dateKey(k));
  }
  cache.set(year, set);
  return set;
}

export function isHoliday(date) {
  return holidaysOf(date.getFullYear()).has(dateKey(date));
}

// 年末年始(12/29〜1/3)とお盆休み(8/13〜8/16)。祝日ではないが、実際には長い休みなので連休として扱う(ユーザー指定 2026-11-22)。
function isYearEnd(date) {
  const m = date.getMonth() + 1;
  const d = date.getDate();
  return (m === 12 && d >= 29) || (m === 1 && d <= 3) || (m === 8 && d >= 13 && d <= 16);
}

// 土日・祝日・年末年始なら休み
export function isDayOff(date) {
  const w = date.getDay();
  return w === 0 || w === 6 || isHoliday(date) || isYearEnd(date);
}

export const LONG_BREAK_MIN_DAYS = 3;

// date(平日)の翌日から連休(休みが3日以上続く期間)が始まる時、その連休の最終日を返す。当てはまらなければ null。
// 「連休前の最後の平日」に当たる日だけが対象(date自身が休みの日は対象外)。
export function longBreakEndingAfter(date) {
  if (isDayOff(date)) return null;
  let last = null;
  let count = 0;
  for (let i = 1; i <= 20; i += 1) {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate() + i);
    if (!isDayOff(d)) break;
    count += 1;
    last = d;
  }
  return count >= LONG_BREAK_MIN_DAYS ? last : null;
}
