import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  OFFICIAL_EVENTS_SHEET,
  RAW_DATA_SHEET,
  appendWhitekeyCancelled,
  appendWhitekeyLedger,
  appendWhitekeyRunLog,
  replaceWhitekeyCounts,
  WHITEKEY_COUNTS_SHEET,
  getConfigValue,
  readPlatformEventMap,
  readSheetAsObjects,
  readWhitekeyCancelled,
  readWhitekeyLedger,
  replaceWhitekeyPending,
  updateSourceStatus
} from "../lib/sheetsClient.mjs";
import { fetchEventPostIds } from "../lib/eventPrices.mjs";
import { executeCancels, findCancelCandidates, findUnledgeredCancelCandidates } from "../lib/whitekeyCancelSync.mjs";
import { buildEntries, expandSetGroup, isUpcoming } from "../lib/whitekeyPlan.mjs";
import { annotateParties, findDuplicate, ledgerExplainedSameSei, matchParty, normKana } from "../lib/whitekeyMatch.mjs";
import { ensureSession, openPartyList, openWhitekey, readParties, readRegistrants, showDate } from "../lib/whitekeyClient.mjs";
import { fillRegistration, leaveWithoutRegistering, openRegistration, readBackRegistration, returnToList, submitRegistration } from "../lib/whitekeyEntry.mjs";
import { collectForEvents } from "../scrapers/wpBookings.mjs";
import { collectForPlatformEventIds } from "../scrapers/kokuchpro.mjs";
import { collectForPeatixEvents } from "../scrapers/peatix.mjs";
import { peatixCategoryOf } from "../lib/whitekeyRules.mjs";
import { dueSlots, eventStart, readStamps, writeStamps } from "../lib/whitekeySchedule.mjs";
import { warmDashboardCache } from "../lib/dashboardWarm.mjs";

// whitekeyの受付登録への自動入力(リスト更新)。専用PCのタスクスケジューラが5分おきに呼び出し、
// lib/whitekeySchedule.mjs のスケジュールに当たったイベントだけを処理する:
//   夜20時(当日+曜日ごとの範囲) / 当日の朝9時 / 当日のイベントの開始1時間前 / 開始30分前 / 開始5分前
//  - 対象のイベントについて、まず最新の予約を取り直し、台帳(WhitekeyLedger)に無い予約だけを入力する(二重入力しない)。
//  - whitekeyに該当パーティーが無い予約は入れず、未入力一覧(WhitekeyPending)に残してダッシュボードに出す。
//  - 登録(書き込み)は --commit、.env の WHITEKEY_COMMIT=true、またはスプレッドシート Config の whitekeyCommit=true のときだけ。
//    それ以外は「入れる予定」を表示するだけ。Config 側は scripts/whitekey-switch.mjs on|off で、どのPCからでも切り替えられる(専用PCの.envを触らずに止められる)。
//  - 動かすPCは1台だけにする: .env に WHITEKEY_ENABLED=true があるPCでのみ動く(他のPCは何もしない)。
//
// 使い方: node scripts/whitekey-sync.mjs [--commit] [--now=2026-11-30T20:00] [--event=<公式イベントID>] [--limit=N]
//   --event: スケジュールに関係なく、そのイベントを対象にする(試験用。カンマ区切りで複数指定できる)。--now: 時刻を指定して確認する(記録はしない)。
const PENDING_REFRESH_MS = 60 * 60 * 1000;
const RUNNER = "このPC";
// 入力する取得先。Peatixは、カフェ会系・朝活・レギュラー異業種交流会のイベントだけ(lib/whitekeyRules.mjs)。
const SOURCES = ["kokuchpro", "wpBookings", "peatix", "googleForms", "evemado", "juaParty"];

function arg(name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : "";
}

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) for (let j = 1; j <= b.length; j += 1) dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

const ymd = (d) => `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}`;

async function reportStatus(sheetId, { ok, message, rowCount }) {
  try {
    await updateSourceStatus(sheetId, [
      { platform: "whitekey", account: "自動入力", status: ok ? "ok" : "error", lastAttemptAt: new Date().toISOString(), rowCount, message: message || "", runner: RUNNER }
    ]);
  } catch (err) {
    console.warn("SourceStatus の更新に失敗しました:", err.message);
  }
}

const PENDING_STAMP = path.resolve("data", "whitekey-pending-at.txt");
function pendingIsStale() {
  try {
    return Date.now() - Number(fs.readFileSync(PENDING_STAMP, "utf8")) >= PENDING_REFRESH_MS;
  } catch {
    return true;
  }
}

// 未入力一覧の作り直し(1時間に1回まで): これから150日以内の予約のうち、whitekeyにパーティーが無いもの。
async function refreshPending({ sheetId, raw, official, ledger, wk }) {
  const stamp = PENDING_STAMP;
  if (!pendingIsStale()) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const { entries } = await buildEntries({ raw, official, ledger, sources: SOURCES, eventFilter: (e) => isUpcoming(e, today) });
  const partiesByDate = new Map();
  const pending = [];
  // イベントごとの「入力対象で、まだ入っていない人数」(ダッシュボードの「入力対象」の計算用)。
  // 同じ人の重複予約(同じ名前・同じ性別の予約が複数。入力の時は、すでに入っている受付と同じ人として飛ばされる)は、1人と数える。
  const plannedByEvent = new Map();
  const plannedSeen = new Set();
  for (const entry of entries) {
    const dupKey = `${entry.canonicalEventId}|${String(entry.originalName).replace(/[\s　]/g, "")}|${entry.sexkbn}`;
    if (plannedSeen.has(dupKey)) continue;
    plannedSeen.add(dupKey);
    plannedByEvent.set(entry.canonicalEventId, (plannedByEvent.get(entry.canonicalEventId) || 0) + entry.people.length);
  }
  for (const entry of entries) {
    let date = new Date(today.getFullYear(), Number(entry.month) - 1, Number(entry.day));
    if (date < today) date = new Date(today.getFullYear() + 1, Number(entry.month) - 1, Number(entry.day));
    const key = ymd(date);
    if (!partiesByDate.has(key)) {
      await showDate(wk.page, key);
      // 開始後のパーティーは「受付」ボタンが無くなる。未入力一覧では、パーティーが「ある」ものとして扱う
      // (以前は、今日開催済みのパーティーが「whitekeyにパーティーなし」と誤って並んだ)。
      partiesByDate.set(key, annotateParties(await readParties(wk.page)).map((p) => ({ ...p, hasReceptionButton: true })));
    }
    const { state } = matchParty(entry, partiesByDate.get(key));
    if (state !== "一致") {
      pending.push({ eventDate: key, venue: entry.venue, time: entry.time, platform: entry.platform, name: entry.originalName, reason: state, bookingKey: entry.bookingKey, updatedAt: new Date().toISOString() });
    }
  }
  await replaceWhitekeyPending(sheetId, pending);
  fs.mkdirSync(path.dirname(stamp), { recursive: true });
  fs.writeFileSync(stamp, String(Date.now()));
  console.log(`未入力一覧を更新しました: ${pending.length}件`);
  return plannedByEvent;
}

// whitekeyのパーティー一覧に出ている「完了」人数を、イベントごとにシート(WhitekeyCounts)へ書く。
// 自動入力の実行でwhitekeyにログインしている時に、その場で更新する(追加のログインは増やさない)。今日から3日先までのイベントが対象。
// ダッシュボードの「whitekey入力 N名 / 予約 M名」の表示に使う。一覧画面を日付ごとに1回読むだけで、受付の中身は読まない(軽い)。
async function refreshCounts({ sheetId, official, wk, now, ledger, plannedByEvent }) {
  // 台帳(自動入力した記録)の、パーティーごとの人数。whitekeyにログインしなくても分かる。
  const enteredByParty = new Map();
  for (const l of Object.values(ledger || {})) {
    if (!l.partycode) continue;
    enteredByParty.set(String(l.partycode), (enteredByParty.get(String(l.partycode)) || 0) + (Number(l.people) || 1));
  }
  // 前回の「入力対象」(予約のうち、whitekeyに入力する対象の人数)。未入力一覧を作り直さない回は、これを使う。
  const prevTarget = new Map();
  if (!plannedByEvent) {
    try { for (const r of await readSheetAsObjects(sheetId, WHITEKEY_COUNTS_SHEET)) if (r.eventId && r.target !== "" && r.target !== undefined) prevTarget.set(String(r.eventId), Number(r.target) || 0); } catch {}
  }
  const today0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const horizon = new Date(today0.getTime() + 4 * 86400000);
  const events = official.filter((e) => { const st = eventStart(e, now); return st >= today0 && st < horizon; });
  const partiesByDate = new Map();
  const rows = [];
  for (const e of events) {
    const date = ymd(eventStart(e, now));
    if (!partiesByDate.has(date)) {
      await showDate(wk.page, date);
      partiesByDate.set(date, annotateParties(await readParties(wk.page)).map((p) => ({ ...p, hasReceptionButton: true })));
    }
    const { party, state } = matchParty({ venue: e.venue, time: e.time, eventName: e.canonicalEventName }, partiesByDate.get(date));
    if (state !== "一致") continue;
    // entered: 自動入力した記録の人数 / target: 入力対象の人数(入力済み+これから入れる分)。
    // 予約の人数との差は、「入力対象外(こむこむ交流会・対象外のイベントなど)」「whitekey側のキャンセル・取消」「手で入れた分」で説明できる。
    const entered = enteredByParty.get(String(party.partycode)) || 0;
    const target = plannedByEvent ? entered + (plannedByEvent.get(e.canonicalEventId) || 0) : Math.max(prevTarget.get(e.canonicalEventId) ?? entered, entered);
    rows.push({ eventId: e.canonicalEventId, eventDate: `${e.month}/${e.day}`, venue: e.venue, time: e.time, partycode: party.partycode, men: party.doneMen, women: party.doneWomen, total: party.doneMen + party.doneWomen, updatedAt: new Date().toISOString(), entered, target });
  }
  await replaceWhitekeyCounts(sheetId, rows);
  console.log(`whitekey入力人数を更新しました: ${rows.length}イベント`);
}

async function main() {
  if (process.env.WHITEKEY_ENABLED !== "true") {
    console.log("このPCではwhitekey自動入力は無効です(.env の WHITEKEY_ENABLED=true で有効。動かすPCは1台だけにしてください)。");
    return;
  }
  // 何かが固まっても、次の5分おきの実行を妨げないよう、15分で必ず終了する(タスクの二重起動防止は
  // 「実行中なら飛ばす」設定のため、固まったまま残ると以降の自動入力が全て止まる)。
  setTimeout(() => {
    console.error("whitekey自動入力: 制限時間を超えたため強制終了します");
    process.exit(2);
  }, (Number(arg("timeout")) || 15) * 60 * 1000).unref();
  const startedAt = Date.now();
  const sheetId = process.env.SHEET_ID;
  const configCommit = (await getConfigValue(sheetId, "whitekeyCommit")).toLowerCase() === "true";
  const commit = process.argv.includes("--commit") || process.env.WHITEKEY_COMMIT === "true" || configCommit;
  const now = arg("now") ? new Date(arg("now")) : new Date();
  const forcedEvent = arg("event");
  const limit = Number(arg("limit")) || 60; // 1回に入れる最大件数(想定外の大量入力を防ぐ上限)
  // --no-refresh: 対象イベントの予約を取り直さず、RawData(定期取得の最新)で入力する(まとめて入力する時に、取り直しの待ちを省く)
  // 保留(既定で有効。--no-hold で無効): すでに同じ姓、または姓名のカナがほぼ同じ(違い2文字以内・同性)の受付(完了)が
  //   同じパーティーにある予約は、入力せず保留して一覧に出す(読みの違いによる二重入力を避ける。
  //   姓名の完全一致での重複判定は、常に行う)。保留は data/whitekey-held.json に書き出す。
  // --timeout=分: この実行の上限時間(既定15分)
  const noRefresh = process.argv.includes("--no-refresh");
  const holdSameSei = !process.argv.includes("--no-hold"); // 既定で有効(2026-11-16)。--no-hold で無効にできる
  const held = [];

  const [official, raw, ledger, platformEventMap] = await Promise.all([
    readSheetAsObjects(sheetId, OFFICIAL_EVENTS_SHEET),
    readSheetAsObjects(sheetId, RAW_DATA_SHEET),
    readWhitekeyLedger(sheetId),
    readPlatformEventMap(sheetId)
  ]);

  // 予約データ(RawData)が空・極端に少ない時は、入力しない(取得の異常。誤った「未入力なし」の判断や、キャンセルの誤反映を避ける)。
  if (raw.length < 50) {
    console.error(`RawData が ${raw.length} 行しかないため、入力を止めました(scripts/restore-rawdata.mjs で復旧)。`);
    await reportStatus(sheetId, { ok: false, rowCount: 0, message: `RawData が空または極端に少ない(${raw.length}行)ため、入力を止めました。` });
    return;
  }

  // いま実行すべき枠(夜20時 / 朝9時 / 開始1時間前 / 開始30分前 / 開始5分前)に当たるイベント
  const simulated = Boolean(arg("now")) || Boolean(forcedEvent);
  const stamps = readStamps();
  const { events: dueEventIds, keys: slotKeys, slots } = forcedEvent
    ? { events: new Set(forcedEvent.split(",").map((s) => s.trim()).filter(Boolean)), keys: [], slots: ["指定イベント"] }
    : dueSlots(official, now, stamps);
  // セット(1部+2部)のイベントがあるときは、セット・1部・2部をまとめて対象にする(セットの予約は1部・2部のパーティーに入れるため)。
  const dueWithSets = expandSetGroup(official, dueEventIds);
  const due = official.filter((e) => dueWithSets.has(e.canonicalEventId));
  const dueIds = new Set(due.map((e) => e.canonicalEventId));
  const markDone = () => { if (!simulated && slotKeys.length > 0) writeStamps(stamps, slotKeys, now); };
  console.log(`[${now.toLocaleString("ja-JP")}] 実行する枠: ${slots.join(" / ") || "なし"} / 対象イベント: ${due.length}件 / ${commit ? "登録する" : "予定を表示するだけ(登録しない)"}`);

  // 対象のイベントが無く、未入力一覧の更新も不要なら、whitekeyにはログインしない。
  if (due.length === 0 && !pendingIsStale()) {
    markDone();
    // 動いていることがダッシュボードで分かるよう、「確認した時刻」だけは記録する。
    await reportStatus(sheetId, { ok: true, rowCount: 0, message: `実行PC ${os.hostname()}${commit ? " / 登録あり" : " / 予定表示のみ"}(確認のみ・実行する枠なし)` });
    return;
  }

  let wk = null;
  let unenteredCount = 0;
  let cancelDone = 0;
  let entered = 0;
  let duplicates = 0;
  const notes = [];
  try {
    // 1. 最新の予約を取り直す(失敗しても、直近のRawDataで続ける)
    let overlay = raw;
    if (due.length > 0 && !noRefresh) {
      const fresh = [];
      const freshPlatformEventIds = new Set();
      const freshPeatixIds = new Set();
      let wpFresh = false;
      try {
        const postIds = await fetchEventPostIds(dueIds);
        const events = [...postIds].map(([canonicalEventId, postId]) => ({ canonicalEventId, postId }));
        if (events.length > 0) {
          fresh.push(...(await collectForEvents(events)));
          wpFresh = true;
        }
      } catch (err) {
        notes.push(`公式サイト予約の最新化に失敗(直近の取得データで続行): ${err.message}`);
      }
      const kokuchproIds = platformEventMap.filter((m) => m.platform === "kokuchpro" && dueIds.has(m.officialEventId));
      if (kokuchproIds.length > 0) {
        try {
          const rows = await collectForPlatformEventIds(kokuchproIds.map((m) => m.platformEventId));
          for (const row of rows) {
            row.canonicalEventId = kokuchproIds.find((m) => m.platformEventId === row.platformEventId)?.officialEventId;
            freshPlatformEventIds.add(row.platformEventId);
            fresh.push(row);
          }
        } catch (err) {
          notes.push(`こくちーずの最新化に失敗(直近の取得データで続行): ${err.message}`);
        }
      }
      // Peatix: 入力対象の種別(カフェ会系・朝活・レギュラー)のイベントだけ、その場で取り直す。
      const eligiblePeatix = platformEventMap.filter(
        (m) => m.platform === "peatix" && dueIds.has(m.officialEventId) && peatixCategoryOf(due.find((e) => e.canonicalEventId === m.officialEventId))
      );
      if (eligiblePeatix.length > 0) {
        try {
          const items = eligiblePeatix.map((m) => ({
            platformEventId: m.platformEventId,
            account: raw.find((r) => r.platform === "peatix" && String(r.platformEventId) === String(m.platformEventId))?.account
          })).filter((i) => i.account);
          const rows = await collectForPeatixEvents(items);
          for (const row of rows) {
            if (!row.amount) {
              row.amount = raw.find((r) => r.platform === "peatix" && String(r.platformEventId) === String(row.platformEventId) && r.ticketName === row.ticketName && r.amount)?.amount || "";
            }
            row.canonicalEventId = eligiblePeatix.find((m) => String(m.platformEventId) === String(row.platformEventId))?.officialEventId;
            freshPeatixIds.add(String(row.platformEventId));
            fresh.push(row);
          }
        } catch (err) {
          notes.push(`Peatixの最新化に失敗(直近の取得データで続行): ${err.message}`);
        }
      }
      overlay = raw.filter((r) => {
        if (r.platform === "peatix" && freshPeatixIds.has(String(r.platformEventId))) return false;
        if (wpFresh && r.platform === "wpBookings" && dueIds.has(r.canonicalEventId)) return false;
        if (r.platform === "kokuchpro" && freshPlatformEventIds.has(r.platformEventId)) return false;
        return true;
      }).concat(fresh);
      notes.forEach((n) => console.warn(n));
    }

    // 2. 入れる内容を組み立てる(台帳にある予約は除く)
    const { entries } = await buildEntries({ raw: overlay, official, ledger, sources: SOURCES, eventFilter: (e) => dueIds.has(e.canonicalEventId) });
    unenteredCount = entries.length;
    console.log(`未入力の予約: ${entries.length}件`);

    // 3. whitekeyにログインして、パーティーを探して入力する
    wk = await openWhitekey();
    await openPartyList(wk.page);
    // パーティー一覧は日付ごとに読む(夜20時の枠は、翌日・翌々日のイベントも対象になる)。
    const partiesByDate = new Map();
    const registrantsByParty = new Map(); // パーティーごとの「すでにwhitekeyにある予約」(重複を入力しないための照合用)
    const entryDate = (entry) => ymd(eventStart(entry, now));
    let shownDate = null; // いま一覧に表示している日付
    const showList = async (date) => {
      if (shownDate !== date) {
        await showDate(wk.page, date);
        shownDate = date;
      }
    };
    const loadParties = async (date) => {
      if (!partiesByDate.has(date)) {
        await showList(date);
        partiesByDate.set(date, annotateParties(await readParties(wk.page)));
      }
      return partiesByDate.get(date);
    };
    const ledgerRows = [];
    let stopped = "";
    let limitHit = false;
    for (const entry of entries) {
      if (entered >= limit) { limitHit = true; break; } // 残りは、次の5分おきの実行で続ける(枠を閉じない)
      if (stopped) break;
      const date = entryDate(entry);
      const { party, state } = matchParty(entry, await loadParties(date));
      if (!party) {
        console.log(`  - 入れられません(${state}): ${entry.originalName} ${entry.month}/${entry.day} ${entry.venue} ${entry.time}`);
        continue;
      }
      // すでにwhitekeyに入っている予約(スタッフの手入力・以前の自動入力)と同じ人は、入力しない。
      if (!registrantsByParty.has(party.partycode)) {
        await showList(date);
        registrantsByParty.set(party.partycode, await readRegistrants(wk.page, party.partycode));
        shownDate = null; // 読み取り後は、一覧が今日の日付に戻る
      }
      if (holdSameSei && !findDuplicate(entry, registrantsByParty.get(party.partycode))) {
        const sei = normKana(entry.people[0].sei);
        // 同じ姓、または姓名全体のカナがほぼ同じ(違いが2文字以内・同じ性別)受付を「同じ人かもしれない」として保留する
        // (読みの違いで「イトウ/イト」「カリノ/カノ」のように少しずれた同じ人を、二重に入力しないため)
        const ours = normKana(entry.people[0].sei + (/^[0-9]+$/.test(entry.people[0].mei) ? "" : entry.people[0].mei));
        // 同じ姓の受付のうち、すでに「別の氏名の自動入力」で説明がつく数は、保留の理由にしない(同じ姓の別人を、保留のまま放置しないため)。
        let explained = ledgerExplainedSameSei(entry, party.partycode, ledger);
        const same = registrantsByParty.get(party.partycode).find((r) => {
          if (r.status !== "完了") return false;
          // 同じ姓でも、性別が違う受付は、夫婦・ご家族など別の人の可能性が高いため、保留にしない
          if (normKana(String(r.kana).split(/[\s　]/)[0]) === sei && (!r.gender || r.gender === (entry.sexkbn === "2" ? "女" : "男"))) {
            if (explained > 0) { explained -= 1; return false; }
            return true;
          }
          const theirs = normKana(String(r.kana).replace(/[0-9０-９]/g, ""));
          return r.gender === (entry.sexkbn === "2" ? "女" : "男") && ours.length >= 4 && theirs.length >= 4 && editDistance(ours, theirs) <= 2;
        });
        if (same) {
          held.push({ date: `${entry.month}/${entry.day}`, venue: entry.venue, time: entry.time, partycode: party.partycode, platform: entry.platform, name: entry.originalName, ours: entry.people.map((p) => p.sei + " " + p.mei).join(" + "), existing: `${same.kana}(${same.keiyu})` });
          console.log(`  - 同じ姓の受付があるため保留(要確認): ${entry.originalName} → ${entry.people[0].sei} ${entry.people[0].mei} / 既存: ${same.kana}(${same.keiyu}) ${entry.month}/${entry.day} ${entry.venue} ${entry.time}`);
          continue;
        }
      }
      const existing = findDuplicate(entry, registrantsByParty.get(party.partycode));
      if (existing) {
        duplicates += 1;
        console.log(`  - すでにwhitekeyにあるため入力しません: ${entry.originalName} ${entry.month}/${entry.day} ${entry.venue} ${entry.time} (${existing.keiyu}/${existing.status})`);
        continue;
      }
      const summary = `${entry.originalName} → ${entry.people.map((p) => p.sei + p.mei).join("+")} / ${entry.venue} ${entry.time} / ${entry.fee}円 / ${entry.keiyu.label}`;
      if (!commit) {
        console.log(`  - 入れる予定: ${summary} (${party.partycode})`);
        continue;
      }
      const before = party;
      try {
        // 登録ボタンを押す前の準備(受付画面を開く・入力・確認)は、失敗しても何も登録されていないので、1回だけやり直す
        // (別の実行のログインで外れた・画面の切り替えが遅い時に、途中で止まっていた 2026-11-22)。
        let back;
        for (let attempt = 1; ; attempt += 1) {
          try {
            await showList(date);
            await openRegistration(wk.page, party.partycode);
            await fillRegistration(wk.page, entry);
            back = await readBackRegistration(wk.page, entry.people.length);
            if (!back.registerEnabled || back.people[0].sei !== entry.people[0].sei) throw new Error("入力内容を画面で確認できませんでした");
            break;
          } catch (prepErr) {
            if (attempt >= 2) throw prepErr;
            console.warn(`  ! 受付画面の準備に失敗したため、やり直します: ${String(prepErr.message).split("\n")[0]} (${entry.originalName})`);
            try { await leaveWithoutRegistering(wk.page); } catch {}
            await ensureSession(wk.page).catch(() => {});
            await wk.page.waitForTimeout(3000);
            shownDate = null;
          }
        }
        const result = await submitRegistration(wk.page, { commit });
        console.log(`  - 登録しました: ${summary} / 確認ダイアログ: ${result.dialogs.join(" | ")}`);
        // 登録ボタンを押した時点で台帳に記録する(このあとの確認が失敗しても、同じ予約を二重に入れないため)。
        const ledgerRow = {
          bookingKey: entry.bookingKey, partycode: party.partycode, eventDate: `${entry.month}/${entry.day}`, venue: entry.venue, time: entry.time,
          platform: entry.platform, name: entry.originalName, sei: entry.people[0].sei, meiNumber: Math.max(...entry.people.map((p) => p.meiNumber || 0)),
          people: entry.people.length, fee: entry.fee, enteredAt: new Date().toISOString(), runner: RUNNER
        };
        await appendWhitekeyLedger(sheetId, [ledgerRow]);
        ledger[entry.bookingKey] = ledgerRow;
        entered += 1;
        // 同じ実行の中で、同じ人が別の取得元(フォーム・こくちーず・イベマド等)にもいた時に、二重に入れないよう、
        // いま入れた受付を、このパーティーの「すでにある受付」に加える(完全一致・保留の判定に使われる)。
        registrantsByParty.get(party.partycode).push({
          kana: entry.people[0].sei + " " + entry.people[0].mei,
          gender: entry.sexkbn === "2" ? "女" : "男", keiyu: entry.keiyu.label, status: "完了"
        });
        // 一覧に戻り、完了人数が増えたかで登録を確認する
        await returnToList(wk.page);
        shownDate = null;
        partiesByDate.delete(date);
        const after = (await loadParties(date)).find((p) => p.partycode === party.partycode);
        const increase = entry.sexkbn === "2" ? after.doneWomen - before.doneWomen : after.doneMen - before.doneMen;
        if (increase < entry.people.length) throw new Error(`登録後に完了人数が増えていません(増加${increase}/期待${entry.people.length})`);
      } catch (err) {
        stopped = err.message;
        console.error(`  ! 入力に失敗したため、このあとの入力を止めます: ${err.message} (${entry.originalName})`);
        try { await leaveWithoutRegistering(wk.page); } catch {}
      }
    }
    // 3.5 予約側でキャンセルになった予約を、whitekeyでも「キャンセル」にする(自動入力した予約だけ。登録する設定の時だけ)。
    // 1回の実行で最大8件。残りは、次の5分おきの実行で行う。結果は、WhitekeyCancelled シートに記録する。
    let cancelNote = "";
    if (commit && !stopped) {
      try {
        const cancelled = await readWhitekeyCancelled(sheetId);
        const cancelledSet = new Set(Object.keys(cancelled));
        const found = findCancelCandidates({ raw: overlay, ledger, cancelledSet });
        // 台帳に無い予約(スタッフが手で入れた受付など)のキャンセルも反映する(姓名のカナが完全に一致する1件だけ)
        const candidates = [...found.candidates, ...(await findUnledgeredCancelCandidates({ raw: overlay, official, ledger, cancelledSet }))];
        const doable = candidates.filter((c) => !c.manual);
        const manual = candidates.filter((c) => c.manual);
        if (doable.length > 0) {
          console.log(`キャンセルの反映: 候補 ${doable.length}件`);
          const results = await executeCancels(wk.page, doable, { commit: true, limit: 8 });
          const rows = results.filter((r) => ["キャンセル", "既にキャンセル済み", "whitekeyに見つかりません"].includes(r.result)).map((r) => ({ bookingKey: r.ledger.bookingKey, partycode: r.ledger.partycode, eventDate: r.ledger.eventDate, name: r.ledger.name, result: r.result, cancelledAt: new Date().toISOString() }));
          await appendWhitekeyCancelled(sheetId, rows);
          const did = results.filter((r) => r.result === "キャンセル").length;
          cancelDone = did;
          if (did > 0) cancelNote = `キャンセル反映${did}件`;
          const failed = results.filter((r) => /失敗|確認できません|決まりません/.test(r.result));
          if (failed.length > 0) cancelNote += (cancelNote ? " / " : "") + `キャンセル反映の要確認${failed.length}件`;
        }
        if (manual.length > 0) cancelNote += (cancelNote ? " / " : "") + `同伴者ありのキャンセル(手作業)${manual.length}件: ` + manual.slice(0, 3).map((m) => `${m.ledger.eventDate} ${m.ledger.venue}${m.ledger.time} ${m.ledger.name}`).join(" / ");
      } catch (err) {
        console.warn("キャンセルの反映に失敗しました:", err.message);
      }
    }
    // 3.8 未入力一覧の更新(1時間に1回まで)。イベントごとの「入力対象の人数」も、ここで分かる。
    let plannedByEvent = null;
    try {
      plannedByEvent = await refreshPending({ sheetId, raw: overlay, official, ledger, wk });
    } catch (err) {
      console.warn("未入力一覧の更新に失敗しました:", err.message);
    }
    // 4. whitekeyの入力人数(完了)の更新(ログインしている今のうちに。失敗しても入力処理には影響させない)
    try {
      await refreshCounts({ sheetId, official, wk, now, ledger, plannedByEvent });
    } catch (err) {
      console.warn("入力人数の更新に失敗しました:", err.message);
    }
    // 上限件数で止まった時は、枠を閉じない(次の5分おきの実行で、残りを入れる)。
    if (!stopped && !limitHit) markDone();
    if (limitHit) console.log(`1回の上限(${limit}件)に達したため、残りは次の実行で入力します。`);
    const ok = !stopped;
    const heldNote = held.length ? `保留(同じ人の可能性・要確認)${held.length}件: ` + held.slice(0, 6).map((h) => `${h.date} ${h.venue}${h.time} ${h.name}`).join(" / ") + (held.length > 6 ? " ほか" : "") : "";
    await reportStatus(sheetId, { ok, rowCount: entered, message: stopped || [`実行PC ${os.hostname()}${commit ? " / 登録あり" : " / 予定表示のみ"}`, ...notes, heldNote, cancelNote].filter(Boolean).join(" / ") });
    if (held.length > 0) {
      fs.mkdirSync("data", { recursive: true });
      const heldPath = path.resolve("data", "whitekey-held.json");
      let all = [];
      try { all = JSON.parse(fs.readFileSync(heldPath, "utf8")); } catch {}
      fs.writeFileSync(heldPath, JSON.stringify([...all, ...held], null, 1));
      console.log(`保留(要確認): ${held.length}件(data/whitekey-held.json)`);
    }
    if (due.length > 0) await appendWhitekeyRunLog(sheetId, { at: new Date().toISOString(), slots: slots.join(" / "), events: due.length, unentered: unenteredCount, entered, duplicates, held: held.length, cancelled: cancelDone, result: stopped ? "停止" : limitHit ? "上限で中断(続きは次の実行)" : "完了", notes: [stopped, ...notes, held.length ? "保留: " + held.map((h) => h.name).join(" / ") : ""].filter(Boolean).join(" / "), seconds: Math.round((Date.now() - startedAt) / 1000) }).catch((e) => console.warn("実行記録の保存に失敗:", e.message));
    console.log(`完了: 登録${entered}件 / すでにあるため入力しない${duplicates}件${stopped ? " / 停止: " + stopped : ""}`);
    if (stopped) process.exitCode = 1;
  } catch (err) {
    console.error("whitekey自動入力でエラー:", err.message);
    if (due.length > 0) await appendWhitekeyRunLog(sheetId, { at: new Date().toISOString(), slots: slots.join(" / "), events: due.length, unentered: unenteredCount, entered, result: "エラー", notes: err.message, seconds: Math.round((Date.now() - startedAt) / 1000) }).catch(() => {});
    await reportStatus(sheetId, { ok: false, rowCount: entered, message: err.message });
    process.exitCode = 1;
  } finally {
    if (wk) await wk.close();
  }
}

// ダッシュボードの画面データのキャッシュを温めておく(失敗しても入力処理には影響させない)。
const warm = warmDashboardCache().catch((err) => console.warn("ダッシュボードのキャッシュ更新に失敗しました:", err.message));
main().finally(() => warm);
