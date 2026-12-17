import { readSheetAsObjects, replaceSheetRows } from "./sheetsClient.mjs";
import { isCancelledRow, isDummyName, isExcludedPerson } from "./whitekeyRules.mjs";

// 「予約が毎日どれぐらい増えているか」を見るための記録(スプレッドシートの BookingLog シート)。
// 予約1件(予約のキー)につき1行。取得のたびに、新しく見つけた予約を追加し、状態(キャンセル等)と最後に見た日時を更新する。
//   firstSeenAt: このシステムが初めて見つけた日時(ISO)。記録を始める前から有った予約は "" (空) にして、「記録開始前」とする。
//   bookedAt:    予約が入った日時(媒体が教えてくれる場合だけ。こくちーずの「申込日時」など)。あれば、日ごとの集計は、こちらを優先する。
// 日ごとの「新規の予約」は、bookedAt があればその日、無ければ firstSeenAt の日に数える(lib 側ではなく、Apps Scriptの fetchTrendData で集計)。
export const BOOKING_LOG_SHEET = "BookingLog";
export const BOOKING_LOG_HEADERS = ["key", "platform", "account", "firstSeenAt", "bookedAt", "lastSeenAt", "status", "people", "eventId"];

// 予約の行から、予約を一意に表すキーを作る。bookingKey がある媒体はそれ、無い媒体(フォーム・イベマド・公式サイト等)は、
// 媒体+アカウント+イベント名+氏名(+チケット)で代用する。
export function bookingLogKey(row) {
  if (row.bookingKey) return String(row.bookingKey);
  return [row.platform, row.account, row.rawEventName, row.reservationName, row.ticketName || ""].join("|");
}

// 日時の文字列(「2026/12/15 13:45」「2026-12-15 13:45:10」等)を ISO(日本時間として解釈)にする。読めなければ ""。
export function toIsoJst(text) {
  const m = String(text || "").normalize("NFKC").match(/(\d{4})[\/\-.年](\d{1,2})[\/\-.月](\d{1,2})日?(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4] || 0)}:${m[5] || "00"}:${m[6] || "00"}+09:00`;
}

// rows: 今回の RawData(最終版)。now: この実行の日時。既存の BookingLog と合わせて書き直す。
// 初回(BookingLogが空)の予約は、firstSeenAt を空にして「記録開始前」とする。
export async function updateBookingLog(sheetId, rows, now = new Date()) {
  const existing = await readSheetAsObjects(sheetId, BOOKING_LOG_SHEET).catch(() => []);
  const first = existing.length === 0;
  const byKey = new Map(existing.map((r) => [String(r.key), r]));
  const nowIso = now.toISOString();
  let added = 0;
  for (const row of rows) {
    const key = bookingLogKey(row);
    if (!key) continue;
    // 集客人数に数えない予約(ダミー・対象外の個人・こむこむ交流会の確認用の予約)は、記録しない(ダッシュボードの集計と同じ扱い)。
    if (isExcludedPerson(row.reservationName)) continue;
    if (row.platform === "kokuchpro" && isDummyName(row.reservationName)) continue;
    if (/こむこむ/.test(String(row.account || "")) && String(row.reservationName || "").normalize("NFKC").replace(/[\s★☆]/g, "") === "野本祐太") continue;
    const people = Math.max(Number(row.quantity) || 1, 1);
    const bookedAt = toIsoJst(row.bookedAt);
    const cur = byKey.get(key);
    // 最初に見た時点で、すでにキャンセルになっている予約は、記録しない(「今日の新規」に混ざらないように)。
    if (!cur && isCancelledRow(row)) continue;
    if (cur) {
      cur.lastSeenAt = nowIso;
      cur.status = row.bookingStatus || cur.status || "";
      cur.people = people;
      cur.eventId = row.canonicalEventId || cur.eventId || "";
      if (bookedAt && !cur.bookedAt) cur.bookedAt = bookedAt;
    } else {
      byKey.set(key, {
        key, platform: row.platform, account: row.account,
        firstSeenAt: first ? "" : nowIso, bookedAt, lastSeenAt: nowIso,
        status: row.bookingStatus || "", people, eventId: row.canonicalEventId || ""
      });
      added += 1;
    }
  }
  const out = [...byKey.values()];
  // 安全のため: 既存より極端に少なくなる(読み取りの異常等)時は書かない。
  if (existing.length > 100 && out.length < existing.length) throw new Error(`BookingLog が減るため書き込みを中止しました(${existing.length} → ${out.length})`);
  await replaceSheetRows(sheetId, BOOKING_LOG_SHEET, BOOKING_LOG_HEADERS, out.map((r) => BOOKING_LOG_HEADERS.map((h) => r[h] ?? "")));
  return { total: out.length, added, first };
}
