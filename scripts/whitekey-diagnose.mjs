import "dotenv/config";
import { OFFICIAL_EVENTS_SHEET, RAW_DATA_SHEET, readSheetAsObjects, readWhitekeyLedger } from "../lib/sheetsClient.mjs";
import { buildEntries } from "../lib/whitekeyPlan.mjs";
import { annotateParties, findDuplicate, ledgerExplainedSameSei, matchParty, normKana } from "../lib/whitekeyMatch.mjs";
import { openPartyList, openWhitekey, readParties, readRegistrants, showDate } from "../lib/whitekeyClient.mjs";

// 「なぜこの予約がwhitekeyに入っていないか」を調べる診断(読み取りだけ。whitekeyには何も登録しない)。
// 自動入力(scripts/whitekey-sync.mjs)と同じ判定(台帳・パーティー照合・重複・保留)を、指定のイベントについて表示する。
//   使い方: node scripts/whitekey-diagnose.mjs --event=official-11-25-新宿-1300[,…] [--year=2026]
const arg = (name) => (process.argv.find((a) => a.startsWith(`--${name}=`)) || "").slice(name.length + 3);
const ids = new Set(arg("event").split(",").map((s) => s.trim()).filter(Boolean));
if (ids.size === 0) throw new Error("--event=公式イベントID を指定してください");
const year = Number(arg("year")) || new Date().getFullYear();
const SOURCES = ["kokuchpro", "wpBookings", "peatix", "googleForms", "evemado", "juaParty", "tunagate"];

const [official, raw, ledger] = await Promise.all([readSheetAsObjects(process.env.SHEET_ID, OFFICIAL_EVENTS_SHEET), readSheetAsObjects(process.env.SHEET_ID, RAW_DATA_SHEET), readWhitekeyLedger(process.env.SHEET_ID)]);
const { entries } = await buildEntries({ raw, official, ledger, sources: SOURCES, eventFilter: (e) => ids.has(e.canonicalEventId) });
console.log(`未入力(台帳に無い)の予約: ${entries.length}件`);

const wk = await openWhitekey();
try {
  await openPartyList(wk.page);
  const partiesByDate = new Map();
  const regsByParty = new Map();
  for (const entry of entries) {
    const date = `${year}/${String(entry.month).padStart(2, "0")}/${String(entry.day).padStart(2, "0")}`;
    if (!partiesByDate.has(date)) {
      await showDate(wk.page, date);
      // 開催後のパーティーは受付ボタンが無くなるため、診断では「ある」ものとして照合する(開催前の実際の入力時は、ボタンがある)
      partiesByDate.set(date, annotateParties(await readParties(wk.page)).map((p) => ({ ...p, hasReceptionButton: true })));
    }
    const { party, state } = matchParty(entry, partiesByDate.get(date));
    const label = `${entry.month}/${entry.day} ${entry.venue} ${entry.time} ${entry.platform}/${String(entry.account).replace("こくちーずPRO", "")} ${entry.originalName} → ${entry.people.map((p) => p.sei + p.mei).join("+")}`;
    if (!party) { console.log(`  × 入れられません(${state}): ${label}`); continue; }
    if (!regsByParty.has(party.partycode)) {
      await showDate(wk.page, date);
      regsByParty.set(party.partycode, await readRegistrants(wk.page, party.partycode));
      await showDate(wk.page, date);
    }
    const regs = regsByParty.get(party.partycode);
    const dup = findDuplicate(entry, regs);
    if (dup) { console.log(`  = すでにあり(完全一致): ${label} / 既存 ${dup.kana}(${dup.keiyu}/${dup.status})`); continue; }
    const sei = normKana(entry.people[0].sei);
    let explained = ledgerExplainedSameSei(entry, party.partycode, ledger);
    const same = regs.find((r) => {
      if (!(r.status === "完了" && normKana(String(r.kana).split(/[\s　]/)[0]) === sei)) return false;
      if (explained > 0) { explained -= 1; return false; }
      return true;
    });
    if (same) { console.log(`  ? 同じ姓があり保留: ${label} / 既存 ${same.kana}(${same.keiyu})`); continue; }
    console.log(`  ○ 入力対象(次の実行で入る): ${label} (${party.partycode})`);
  }
} finally {
  await wk.close();
}
