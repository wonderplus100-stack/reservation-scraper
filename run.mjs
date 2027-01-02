import "dotenv/config";
import os from "node:os";
import { normalizeEventName, normalizeName } from "./lib/normalizeName.mjs";
import { extractYear, isOldYearByWeekday, isPlausibleMapping, matchOfficialEvent } from "./lib/officialEventMatcher.mjs";
import {
  RAW_DATA_SHEET,
  UNMAPPED_SHEET,
  appendEventMasterRows,
  appendPlatformEventMapRows,
  IGNORE_EVENT_ID,
  platformEventKey,
  readEventMaster,
  readOfficialEvents,
  readPlatformEventMap,
  readPostedEvents,
  readSheetAsObjects,
  replaceRawRows,
  backupRawRowsIfDue,
  removeAutoPlatformEventMapRows,
  repinAutoPlatformEventMapRows,
  replaceUnmappedRows,
  resolveCanonicalEventId,
  updateSourceStatus,
  writeSummary
} from "./lib/sheetsClient.mjs";
import { resolvePostedEvents } from "./lib/postedEvents.mjs";
import { revalidateAutoPins } from "./lib/pinRevalidate.mjs";
import { updateBookingLog } from "./lib/bookingLog.mjs";
import { betterTimeMatch, isConsistentWithTimeVenue, matchByTimeAndVenue } from "./lib/timeVenueMatcher.mjs";

// 行から、時間と会場による紐づけに使う情報(月日・開始時刻・会場の文字)を取り出す。月日は、題名の最後の「○月○日」。
function timeVenueOf(row) {
  const dates = [...String(row.rawEventName || "").matchAll(/(\d{1,2})月\s*(\d{1,2})日/g)];
  const last = dates[dates.length - 1];
  return { month: last ? Number(last[1]) : null, day: last ? Number(last[2]) : null, startTime: row.eventStartTime || "", venueText: row.eventVenue || "" };
}
import { getSourceReports, reportSource } from "./lib/sourceStatus.mjs";
import * as evemado from "./scrapers/evemado.mjs";
import * as googleForms from "./scrapers/googleForms.mjs";
import * as jimoty from "./scrapers/jimoty.mjs";
import * as juaParty from "./scrapers/juaParty.mjs";
import * as kokuchpro from "./scrapers/kokuchpro.mjs";
import * as peatix from "./scrapers/peatix.mjs";
import * as tunagate from "./scrapers/tunagate.mjs";
import * as wpBookings from "./scrapers/wpBookings.mjs";

const SCRAPERS = { evemado, googleForms, jimoty, juaParty, kokuchpro, peatix, tunagate, wpBookings };

// 1媒体あたりの上限時間。こくちーずPRO等がCI環境でハングし、
// GitHub Actionsのジョブ上限を使い切って強制キャンセルされる事故が
// 繰り返し発生したため、1媒体が固まっても他の媒体・シート更新へ確実に
// 進めるように上限を設ける。こくちーずPROは実データで40イベント×複数開催回を
// 1件ずつCSVダウンロードするため他の媒体より本質的に時間がかかる
// (実測で40イベントに約5分)ことが確認できたため、個別に長めの上限を設ける。
const SCRAPER_TIMEOUT_MS = 3 * 60 * 1000;
const SCRAPER_TIMEOUT_OVERRIDES_MS = {
  // 「申込ありのイベント」に絞り込んでもなお83件あり(実測で10分でも
  // 完走しない)、イベントごとの開催回数(セッション数)にもばらつきが
  // 大きいため、余裕を持って15分の上限にする。
  kokuchpro: 21 * 60 * 1000,
  // 公式サイト管理画面の予約一覧は1ページ300件のHTMLを5ページと、これから開催のイベントごとの参加者名簿を読む(合計で7分前後)。
  wpBookings: 20 * 60 * 1000,
  // Peatixは「終了」タブだけで1,000件超のイベント履歴があり、申込み数>0の
  // イベントだけに絞ってもなお実測で数百件規模になる(1アカウントあたり)。
  // 1件ずつ参加者一覧ページへ遷移してCSVをダウンロードする都合上、
  // 相応に時間がかかるため大きめの上限を設ける。
  peatix: 60 * 60 * 1000,
  // 問い合わせのある投稿ごとに「スレッド一覧ページ」+「記事ページ」の
  // 2回遷移が必要(実測82投稿)なため、既定の3分では完走しない。
  jimoty: 20 * 60 * 1000
};

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: ${ms / 1000}秒でタイムアウトしました`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 去年以前のイベントの文言かどうか。
function isStaleEventText(text) {
  const year = extractYear(text);
  if (year && year < new Date().getFullYear()) return true;
  return isOldYearByWeekday(text);
}

function parseOnlyArg() {
  const arg = process.argv.find((a) => a.startsWith("--only="));
  if (!arg) return Object.keys(SCRAPERS);
  return arg.replace("--only=", "").split(",").map((s) => s.trim());
}

// 各媒体は互いに独立して並列に取得する。以前は1媒体ずつ順番に実行していたため、
// 先頭の媒体が固まる(例: ログイン待ち)と、その上限時間の分だけ後続の媒体の
// 取得が遅れ、GitHub Actionsの実行上限(25分)に達すると、どの媒体のデータも
// 書き込まれないまま実行が打ち切られる構造だった。
async function collectAll(targets, context = {}) {
  const results = await Promise.all(
    targets.map(async (name) => {
      const scraper = SCRAPERS[name];
      if (!scraper) {
        console.warn(`未知のスクレイパー指定です: ${name}`);
        return [];
      }
      console.log(`--- collecting: ${name} ---`);
      try {
        const timeoutMs = SCRAPER_TIMEOUT_OVERRIDES_MS[name] || SCRAPER_TIMEOUT_MS;
        const collected = await withTimeout(scraper.collect(context), timeoutMs, name);
        console.log(`${name}: ${collected.length}件`);
        return collected;
      } catch (err) {
        console.error(`${name} の取得に失敗しました:`, err);
        // 媒体全体の失敗(タイムアウト等)。アカウント単位で報告済みでない場合に備える。
        reportSource(name, "(全体)", { ok: false, message: err.message });
        return [];
      }
    })
  );
  return results.flat();
}

function buildSummary(resolvedRows) {
  // canonicalEventId + platform_account ごとに、正規化した氏名でユニーク集計する。
  const groups = new Map();
  for (const row of resolvedRows) {
    const key = `${row.canonicalEventId}${row.platform}/${row.account}`;
    if (!groups.has(key)) {
      groups.set(key, {
        canonicalEventId: row.canonicalEventId,
        canonicalEventName: row.canonicalEventName,
        platform_account: `${row.platform}/${row.account}`,
        names: new Set()
      });
    }
    groups.get(key).names.add(row.normalizedName);
  }
  const updatedAt = new Date().toISOString();
  return Array.from(groups.values()).map((group) => ({
    canonicalEventId: group.canonicalEventId,
    canonicalEventName: group.canonicalEventName,
    platform_account: group.platform_account,
    uniqueReservationCount: group.names.size,
    updatedAt
  }));
}

async function main() {
  const sheetId = process.env.SHEET_ID;
  if (!sheetId) throw new Error("環境変数 SHEET_ID が設定されていません");

  const targets = parseOnlyArg();
  // 取得を軽くするため、スクレイパーには「前回までの予約データ」も渡す(古い・変化のないイベントを開かずに、
  // その分の前回のデータを引き継ぐ。lib/fetchState.mjs)。
  // 読み込みに失敗した時に、空として続けない(以前は .catch(() => []) で空として進み、安全装置が働かないまま、取得できた分だけで
  // RawDataを上書きしていた)。失敗したら、この実行を止める。
  const previousRaw = await readSheetAsObjects(sheetId, RAW_DATA_SHEET);
  const rawRows = await collectAll(targets, { existingRaw: previousRaw });

  const eventMaster = await readEventMaster(sheetId);
  const officialEvents = await readOfficialEvents(sheetId);
  const platformEventMap = await readPlatformEventMap(sheetId);
  const eventMasterById = new Map(eventMaster.map((row) => [row.canonicalEventId, row]));
  const officialById = new Map(officialEvents.map((event) => [event.canonicalEventId, event]));
  const mapByKey = new Map(platformEventMap.map((row) => [platformEventKey(row.platform, row.platformEventId), row]));

  // 自動の紐づけを、いまの公式イベント一覧で確かめ直す(あとから同じ日・会場に別のイベントが載った時に、古い紐づけが残らないように)。
  {
    const { repins, removals } = revalidateAutoPins(platformEventMap, officialEvents);
    if (repins.length > 0 || removals.length > 0) {
      await repinAutoPlatformEventMapRows(sheetId, repins.map(({ pin, next }) => ({ platform: pin.platform, platformEventId: pin.platformEventId, officialEventId: next.canonicalEventId, officialEventName: next.canonicalEventName })));
      await removeAutoPlatformEventMapRows(sheetId, removals.map((p) => ({ platform: p.platform, platformEventId: p.platformEventId })));
      for (const { pin, next } of repins) {
        mapByKey.set(platformEventKey(pin.platform, pin.platformEventId), { ...pin, officialEventId: next.canonicalEventId, officialEventName: next.canonicalEventName });
      }
      for (const p of removals) mapByKey.delete(platformEventKey(p.platform, p.platformEventId));
      console.log(`自動の紐づけの見直し: 付け替え ${repins.length}件 / 外した ${removals.length}件`);
    }
  }

  // 解決の優先順位:
  //  1) 媒体側のイベントID(PlatformEventMap)  ← タイトルが編集されても外れない
  //  2) 旧来のEventMaster(生イベント名の一致)
  //  3) 公式スケジュール(OfficialEvents)との日付+会場+シリーズ名による自動推測
  // 2)・3)で解決できたものは、イベントIDがあればPlatformEventMapに
  // (source=auto)として固定しておき、次回以降はタイトルに依存しない。
  // IDを持たない媒体(Googleフォーム・ジモティ等)の3)はEventMasterへ追記する。
  const coveredKeys = new Set(
    eventMaster.map((row) => `${row.platform}|||${row.account}|||${normalizeEventName(row.rawEventName)}`)
  );
  const newEventMasterRows = [];
  const newMapRows = [];
  const nowIso = new Date().toISOString();

  // 自動投稿ツールが投稿時に記録した媒体イベントID(PostedEvents)を、行の解決より
  // 前に取り込む。推測ではなく「このIDのイベントを、この日時に投稿した」という
  // 確かな記録なので、auto(自動推測)より優先して公式イベントに紐づける。
  const postedAdded = resolvePostedEvents({
    postedRows: await readPostedEvents(sheetId),
    officialEvents,
    mapByKey,
    nowIso
  });
  newMapRows.push(...postedAdded);
  if (postedAdded.length > 0) {
    console.log(`自動投稿ツールの投稿記録から${postedAdded.length}件を公式イベントに紐づけました。`);
  }

  function pinToPlatformEventMap(row, canonicalEventId, canonicalEventName) {
    if (!row.platformEventId) return;
    const key = platformEventKey(row.platform, row.platformEventId);
    if (mapByKey.has(key)) return;
    const entry = {
      platform: row.platform,
      platformEventId: row.platformEventId,
      officialEventId: canonicalEventId,
      officialEventName: canonicalEventName,
      title: row.rawEventName,
      source: "auto",
      updatedAt: nowIso
    };
    mapByKey.set(key, entry);
    newMapRows.push(entry);
  }

  const resolved = [];
  const timeRepins = new Map(); // 開始時刻が合う別の公式イベントに付け替えた、固定済みの紐づけ
  const unmapped = [];
  const unresolvedRaw = []; // 紐づけ未確定でもダッシュボードの「未紐づけ」画面で扱えるよう、RawDataにも残す

  for (const row of rawRows) {
    let canonicalEventId = null;
    let canonicalEventName = null;

    if (row.platformEventId) {
      const mapped = mapByKey.get(platformEventKey(row.platform, row.platformEventId));
      if (mapped && mapped.officialEventId === IGNORE_EVENT_ID) continue; // 人が「対象外」と確定済み
      let official = mapped ? officialById.get(mapped.officialEventId) : null;
      // 自動で固定した紐づけ(人が確定した manual は除く)が、あり得ない組み合わせ(恋愛・合コン系の題名・開始時刻が3時間超ずれる)なら、使わない
      if (official && mapped.source !== "manual" && !(isPlausibleMapping(row.rawEventName, official) && isConsistentWithTimeVenue(timeVenueOf(row), official))) official = null;
      // 開始時刻が5分を超えてずれ、同じ日・会場の別の公式イベントの開始時刻がぴったり合う時は、そちらに付け替える(人が確定した manual は除く)
      if (official && mapped.source !== "manual") {
        const better = betterTimeMatch(timeVenueOf(row), official, officialEvents);
        if (better) {
          timeRepins.set(platformEventKey(row.platform, row.platformEventId), { pin: mapped, next: better });
          official = better;
        }
      }
      if (official) {
        canonicalEventId = official.canonicalEventId;
        canonicalEventName = official.canonicalEventName;
      }
    }

    if (!canonicalEventId) {
      canonicalEventId = resolveCanonicalEventId(eventMaster, row.platform, row.account, row.rawEventName);
      if (canonicalEventId === IGNORE_EVENT_ID) continue; // 人が「対象外」と確定済み
      // EventMaster(イベント名→公式イベントの対応表)の紐づけも、あり得ない組み合わせ(恋愛・合コン系・開始時刻が3時間超ずれる・会場が違う)なら使わない
      // (2026-11-21: 100人合コンの予約者が、10:00のMorningBizに紐づいていた)。
      if (canonicalEventId && officialById.has(canonicalEventId) && !(isPlausibleMapping(row.rawEventName, officialById.get(canonicalEventId)) && isConsistentWithTimeVenue(timeVenueOf(row), officialById.get(canonicalEventId)))) canonicalEventId = null;
      if (canonicalEventId && officialById.has(canonicalEventId)) {
        const better = betterTimeMatch(timeVenueOf(row), officialById.get(canonicalEventId), officialEvents);
        if (better) canonicalEventId = better.canonicalEventId;
      }
      canonicalEventName = canonicalEventId ? (eventMasterById.get(canonicalEventId)?.canonicalEventName || officialById.get(canonicalEventId)?.canonicalEventName) : null;
      if (canonicalEventId && officialById.has(canonicalEventId)) {
        pinToPlatformEventMap(row, canonicalEventId, canonicalEventName);
      }
    }

    if (!canonicalEventId) {
      // 題名から決める。決まらない、または媒体のイベントページの開始時刻・会場と食い違う時は、「開始時刻+会場+日付」で決める
      // (題名が公式サイトと違うイベント向け。2026-11-29)。
      let officialMatch = matchOfficialEvent(row.rawEventName, officialEvents);
      if (officialMatch && !isConsistentWithTimeVenue(timeVenueOf(row), officialMatch)) officialMatch = null;
      if (!officialMatch) officialMatch = matchByTimeAndVenue(timeVenueOf(row), officialEvents);
      if (officialMatch) officialMatch = betterTimeMatch(timeVenueOf(row), officialMatch, officialEvents) || officialMatch;
      if (officialMatch) {
        canonicalEventId = officialMatch.canonicalEventId;
        canonicalEventName = officialMatch.canonicalEventName;
        if (row.platformEventId) {
          pinToPlatformEventMap(row, canonicalEventId, canonicalEventName);
        } else {
          const key = `${row.platform}|||${row.account}|||${normalizeEventName(row.rawEventName)}`;
          if (!coveredKeys.has(key)) {
            coveredKeys.add(key);
            newEventMasterRows.push({
              canonicalEventId,
              canonicalEventName,
              platform: row.platform,
              account: row.account,
              rawEventName: row.rawEventName
            });
          }
        }
      }
    }

    // 去年以前の開催回(「2025年11月11日」のように年が明記されている / 曜日が去年の暦と合う)は、今年の公式
    // イベントに存在しないのが当然なので、「未紐づけ」に積まず取り込まない(今年の未対応分が埋もれるため)。
    if (!canonicalEventId && isStaleEventText(row.rawEventName)) continue;

    if (!canonicalEventId) {
      unmapped.push(row);
      unresolvedRaw.push({ ...row, canonicalEventId: "", normalizedName: normalizeName(row.reservationName) });
      continue;
    }
    resolved.push({
      ...row,
      canonicalEventId,
      canonicalEventName: canonicalEventName || row.rawEventName,
      normalizedName: normalizeName(row.reservationName)
    });
  }

  // 開始時刻が合う別の公式イベントに付け替えた、固定済み(source=auto)の紐づけは、保存し直す(人が確定した manual は変えない)
  if (timeRepins.size > 0) {
    const changes = [...timeRepins.values()].filter(({ pin }) => pin.source === "auto").map(({ pin, next }) => ({ platform: pin.platform, platformEventId: pin.platformEventId, officialEventId: next.canonicalEventId, officialEventName: next.canonicalEventName }));
    const n = await repinAutoPlatformEventMapRows(sheetId, changes).catch(() => 0);
    console.log(`開始時刻が合う公式イベントへの付け替え: ${timeRepins.size}件(紐づけを保存し直した: ${n}件)`);
  }

  if (newEventMasterRows.length > 0) {
    await appendEventMasterRows(sheetId, newEventMasterRows);
    console.log(`公式スケジュールとの突き合わせでEventMasterに${newEventMasterRows.length}件追加しました。`);
  }
  if (newMapRows.length > 0) {
    await appendPlatformEventMapRows(sheetId, newMapRows);
    console.log(`媒体のイベントIDによる紐づけ(PlatformEventMap)に${newMapRows.length}件追加しました。`);
  }

  console.log(`resolved: ${resolved.length}, unmapped(要イベントマスタ登録): ${unmapped.length}`);

  // RawData/Unmapped は「今回の実行時点でのスナップショット」として書き直す
  // (appendすると実行のたびに重複が積み上がるため)。ただし --only で一部の
  // 媒体だけを実行した場合、対象外の媒体の直近データを消してしまわないよう、
  // 既存シートから対象外媒体の行だけ残して合成する。
  //
  // 重要: 対象媒体であっても、(セッション切れ等で)今回1件も取得できな
  // かった「media+account」の組み合わせは、「今回のスナップショットで
  // 置き換える」対象から除外し、既存の行をそのまま残す。
  // 媒体単位(platformのみ)で判定すると、例えばPeatixのWonder Plusだけ
  // ログイン失敗してJua Partyは成功した場合に、「peatixは今回データが
  // あった」と判定されてWonder Plus側の既存データだけが失われてしまう
  // (媒体単位の判定だけでは防げなかった実際の事故)。platform+account の
  // 組み合わせ単位で判定することで、これを防ぐ。
  const [existingRaw, existingUnmapped] = await Promise.all([
    readSheetAsObjects(sheetId, RAW_DATA_SHEET),
    readSheetAsObjects(sheetId, UNMAPPED_SHEET)
  ]);
  const targetSet = new Set(targets);
  const accountKey = (row) => `${row.platform}|||${row.account}`;
  const accountsWithFreshData = new Set(rawRows.map(accountKey));
  const shouldReplace = (row) => targetSet.has(row.platform) && accountsWithFreshData.has(accountKey(row));

  const existingAccountKeys = new Set([...existingRaw, ...existingUnmapped].map(accountKey));
  const skippedAccounts = [...existingAccountKeys].filter(
    (key) => targetSet.has(key.split("|||")[0]) && !accountsWithFreshData.has(key)
  );
  if (skippedAccounts.length > 0) {
    console.warn(
      `今回0件だったため既存データを維持したアカウント: ${skippedAccounts.map((k) => k.replace("|||", "/")).join(", ")}(取得失敗の可能性があります)`
    );
  }
  const keptRaw = existingRaw.filter((row) => !shouldReplace(row));
  const keptUnmapped = existingUnmapped.filter((row) => !shouldReplace(row));

  const finalRaw = [...keptRaw, ...resolved, ...unresolvedRaw];
  const finalUnmapped = [...keptUnmapped, ...unmapped];

  // 媒体ごとの取得状況をダッシュボードに表示するため SourceStatus に書き出す。
  // 「0件取得」と「取得失敗」を区別できるよう、各スクレイパーの報告(reportSource)
  // と今回の取得件数を突き合わせる。書き込み失敗で本処理を止めない。
  try {
    const freshCounts = new Map();
    for (const row of rawRows) freshCounts.set(accountKey(row), (freshCounts.get(accountKey(row)) || 0) + 1);
    const runner = process.env.GITHUB_ACTIONS ? "GitHub" : os.hostname();
    const attemptedAt = new Date().toISOString();
    const updates = getSourceReports().map((report) => ({
      platform: report.platform,
      account: report.account,
      status: report.ok ? "ok" : "error",
      lastAttemptAt: attemptedAt,
      rowCount: freshCounts.get(`${report.platform}|||${report.account}`) || 0,
      message: report.ok ? "" : report.message || "",
      runner
    }));
    if (updates.length > 0) await updateSourceStatus(sheetId, updates);
  } catch (err) {
    console.warn("SourceStatus の更新に失敗しました(本処理は継続):", err.message);
  }

  // 安全装置: 既存データが急に4割以上消える書き込みは、取得側の不具合
  // (ログイン切れ・サイト側ブロック等)の可能性が高いので中止する。
  // 意図した大幅削減のときだけ FORCE_WRITE=1 で実行する。
  // 判定には、書き込み直前の行数だけでなく、取得を始めた時の行数(previousRaw)も使う。別の実行がシートを書き換えている最中に
  // 読んで、空・少ない行数に見えた場合も、止まるようにする(2026-12-02)。
  const baselineRows = Math.max(existingRaw.length, previousRaw.length);
  if (baselineRows >= 50 && finalRaw.length < baselineRows * 0.6 && process.env.FORCE_WRITE !== "1") {
    throw new Error(
      `RawDataの書き込みを中止しました: 既存${baselineRows}行(書き込み直前${existingRaw.length}行) → 新${finalRaw.length}行に急減します。取得失敗・別の実行との重なりの可能性があります(意図した場合は FORCE_WRITE=1)。`
    );
  }

  await replaceRawRows(sheetId, finalRaw);
  await replaceUnmappedRows(sheetId, finalUnmapped);
  // 「予約が毎日どれぐらい増えているか」の記録(BookingLog)を更新する。失敗しても本処理は続ける。
  try {
    const log = await updateBookingLog(sheetId, finalRaw);
    console.log(`BookingLog: 全${log.total}件(今回の新規 ${log.added}件${log.first ? "。初回のため、既存の予約は「記録開始前」として登録" : ""})`);
  } catch (err) {
    console.warn("BookingLog の更新に失敗しました(本処理は継続):", err.message);
  }
  // 書き込みが成功したら、6時間に1回、RawData のバックアップ(別シート)を保存する。失敗しても本処理は続ける。
  try {
    if (await backupRawRowsIfDue(sheetId, finalRaw)) console.log("RawData のバックアップ(RawData_backup)を保存しました。");
  } catch (err) {
    console.warn("RawData のバックアップに失敗しました(本処理は継続):", err.message);
  }

  // Summaryはfinalの全件から再集計する(EventMasterの名称変更にも追従させる)。
  const summarySource = finalRaw
    .filter((row) => row.canonicalEventId)
    .filter((row) => !(["wpBookings", "juaParty"].includes(row.platform) && /キャンセル/.test(String(row.bookingStatus || "")))) // 公式サイト・jua-party.comのキャンセル行は、集計に数えない
    .map((row) => ({
      ...row,
      canonicalEventName: eventMasterById.get(row.canonicalEventId)?.canonicalEventName || row.rawEventName,
      normalizedName: row.normalizedName || normalizeName(row.reservationName)
    }));
  const summary = buildSummary(summarySource);
  await writeSummary(sheetId, summary);

  console.log(`Summary更新: ${summary.length}行`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    // タイムアウトで見捨てたスクレイパーのブラウザが残っている場合、
    // そのハンドルがイベントループを掴んだままプロセスが終了しない
    // ことがあるため、明示的に終了させる。
    process.exit(process.exitCode ?? 0);
  });
