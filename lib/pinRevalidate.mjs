import { isPlausibleMapping, matchOfficialEvent } from "./officialEventMatcher.mjs";

// 自動の紐づけ(PlatformEventMap の source=auto)を、毎回いまの公式イベント一覧で確かめ直す。
// 紐づけた時点では候補が1つだった(例: 11/29銀座は朝活の10:00だけ)が、あとから同じ日・会場に別のイベント
// (19:30のマスカレード)が公式サイトに載ると、古い紐づけが残って、夜のイベントの予約者が朝のイベントに入ってしまう
// (2026-11-28 Peatixの夜のイベントが、翌朝10時のイベントに紐づいていた)。
//   ・いまの照合で、別の公式イベントに決まる → そちらに付け替える
//   ・いまの照合で決まらず、同じ日・会場に公式イベントが複数ある(または、あり得ない組み合わせ) → 紐づけを外す(「未紐づけ」で人が決める)
// manual(人が確定)と posting-tool(投稿ツールの記録)は、変更しない。
export function revalidateAutoPins(pins, official, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const byId = new Map(official.map((e) => [e.canonicalEventId, e]));
  const repins = [];
  const removals = [];
  for (const p of pins) {
    if (p.source !== "auto") continue;
    const e = byId.get(p.officialEventId);
    if (!e) continue; // 公式イベント自体が無い場合は、既存の処理に任せる
    // 終わって2日以上たったイベントは、過去の集計を変えないため、触らない
    if (new Date(today.getFullYear(), Number(e.month) - 1, Number(e.day)) < new Date(today.getTime() - 2 * 86400000)) continue;
    const next = matchOfficialEvent(p.title, official);
    if (next && next.canonicalEventId !== p.officialEventId) {
      repins.push({ pin: p, next });
    } else if (!next) {
      const sameDay = official.filter((o) => o.month === e.month && o.day === e.day && o.venue === e.venue);
      if (sameDay.length > 1 || !isPlausibleMapping(p.title, e)) removals.push(p);
    }
  }
  return { repins, removals };
}
