import { google } from "googleapis";
import { normalizeEventName } from "./normalizeName.mjs";

const SCOPES = ["https://www.googleapis.com/auth/spreadsheets"];

export const RAW_DATA_SHEET = "RawData";
export const EVENT_MASTER_SHEET = "EventMaster";
export const SUMMARY_SHEET = "Summary";
export const UNMAPPED_SHEET = "Unmapped";
export const OFFICIAL_EVENTS_SHEET = "OfficialEvents";
export const PLATFORM_EVENT_MAP_SHEET = "PlatformEventMap";
// ダッシュボードの「未紐づけ」画面で「対象外にする」と確定した予約の印。
// PlatformEventMap/EventMasterの公式イベントIDにこの値が入っていると、
// その予約は集計にも未紐づけ一覧にも出さない(別企画のイベント・去年の回答など)。
export const IGNORE_EVENT_ID = "__ignore__";

// RawData/Unmapped の列順。GASダッシュボード側は列名で読むため順序には依存しない。
// platformEventId は媒体側のイベントID(PeatixのイベントID、こくちーずの
// 「ハッシュ/開催ID」)。タイトルは編集で変わるがIDは変わらないため、
// 公式イベントとの紐づけキーに使う。IDを持たない媒体では空。
export const RAW_DATA_HEADERS = [
  "platform",
  "account",
  "rawEventName",
  "canonicalEventId",
  "reservationName",
  "normalizedName",
  "readingKatakana",
  "referrerName",
  "obtainedAt",
  "platformEventId",
  // whitekey受付登録の自動入力用(媒体が提供する場合のみ。他は空)。
  // bookingKey: 申込ごとの不変キー(二重入力防止) / bookingStatus: 申込状態 /
  // ticketName・amount: チケット種別と金額(性別・料金の判断材料) / genderHint: 性別欄
  "bookingKey",
  "bookingStatus",
  "ticketName",
  "amount",
  "genderHint",
  "quantity",
  // 時間と会場による紐づけ用(媒体のイベントページの開始時刻 HH:MM と、会場の文字。取れる媒体だけ。他は空)
  "eventStartTime",
  "eventVenue"
];

let cachedAuth = null;

function getAuth() {
  if (cachedAuth) return cachedAuth;
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    throw new Error("環境変数 GOOGLE_SERVICE_ACCOUNT_JSON が設定されていません(サービスアカウントのJSON鍵を1行のJSON文字列で設定してください)");
  }
  const credentials = JSON.parse(raw);
  cachedAuth = new google.auth.GoogleAuth({ credentials, scopes: SCOPES });
  return cachedAuth;
}

async function getSheetsApi() {
  const auth = getAuth();
  return google.sheets({ version: "v4", auth });
}

// シート全体を読むためのA1記法range文字列を作る。スペースなどを含む
// シート名はシングルクォートが必要で、かつ引用符付きシート名を単独で
// (末尾に!A1形式のセル範囲を付けずに)渡すと Sheets API が
// "Unable to parse range" エラーを返すことを実データで確認したため、
// 常に "!A:ZZ" (全行・広めの列範囲)を付与した完全な形にする。
export function fullSheetRange(sheetName) {
  const quoted = `'${String(sheetName).replace(/'/g, "''")}'`;
  return `${quoted}!A:ZZ`;
}

// 汎用: 任意のスプレッドシート(Googleフォームの回答シートなど)を読む。
// サービスアカウントに閲覧権限を共有しておく必要がある。
export async function readSheetValues(spreadsheetId, range) {
  const sheets = await getSheetsApi();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range });
  return res.data.values || [];
}

export async function readSheetAsObjects(spreadsheetId, sheetName) {
  const values = await readSheetValues(spreadsheetId, fullSheetRange(sheetName));
  if (values.length === 0) return [];
  const [headerRow, ...rows] = values;
  return rows.map((row) => Object.fromEntries(headerRow.map((header, i) => [header, row[i] ?? ""])));
}

// 指定した名前のシートタブが無ければ作成する。values.clear/updateは
// 既存のシートタブが無いと"Unable to parse range"で失敗するため、
// OfficialEventsのような新規シートを初回実行時に自動生成できるようにする。
async function ensureSheetExists(sheets, sheetId, sheetName) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId, fields: "sheets.properties.title" });
  const exists = (meta.data.sheets || []).some((s) => s.properties.title === sheetName);
  if (exists) return;
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: sheetId,
    requestBody: { requests: [{ addSheet: { properties: { title: sheetName } } }] }
  });
}

// RawData/Unmapped は「今回の実行時点での全件スナップショット」を書き込む。
// 以前はappendしていたが、こくちーずPRO等はログインの都度対象イベントの
// 全参加者を取得し直す仕様のため、appendのままだと実行のたびに同じ
// データが積み重なり続けてしまう(実際に30分おきの自動実行で
// 912件→21,003件まで重複が積み上がる事故が発生した)。
// 毎回クリアしてから書き直すことで、シートは常に「最新の状態」を表す。
async function replaceSheet(sheetId, sheetName, headers, values) {
  const sheets = await getSheetsApi();
  await ensureSheetExists(sheets, sheetId, sheetName);
  // 以前は「全部消してから書く」だったため、別の実行がその間に読むと、シートが空に見えた(RawDataが空のまま上書きされ、
  // ダッシュボードが全て0名になった 2026-12-02)。先に新しい内容を書き、そのあとで、余った下の行だけを消す。
  const all = [headers, ...values];
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${sheetName}!A1`,
    valueInputOption: "RAW",
    requestBody: { values: all }
  });
  // 新しい内容がシートの最終行までちょうど埋まる時は、消す範囲がシートの外になりエラーになる。余った行が無いので、そのまま進める。
  await sheets.spreadsheets.values.clear({ spreadsheetId: sheetId, range: `${sheetName}!A${all.length + 1}:AZ` }).catch((err) => {
    if (!/exceeds grid limits/.test(String(err && err.message))) throw err;
  });
}

export async function replaceRawRows(sheetId, rows) {
  const values = rows.map((row) => RAW_DATA_HEADERS.map((key) => row[key] ?? ""));
  await replaceSheet(sheetId, RAW_DATA_SHEET, RAW_DATA_HEADERS, values);
}

const UNMAPPED_HEADERS = ["platform", "account", "rawEventName", "obtainedAt", "platformEventId"];

export async function replaceUnmappedRows(sheetId, rows) {
  const values = rows.map((row) => [row.platform, row.account, row.rawEventName, row.obtainedAt, row.platformEventId ?? ""]);
  await replaceSheet(sheetId, UNMAPPED_SHEET, UNMAPPED_HEADERS, values);
}

// PlatformEventMap: 媒体側のイベントID(タイトルではなく不変のID)を
// 公式イベントのcanonicalEventIdに紐づける対応表。
// source: posting-tool(自動投稿ツールが投稿時に記録した対応) / manual(ダッシュボード
// の「未紐づけ」画面で人が確定) / auto(日付+会場+シリーズ名からの自動推測)。
// manualは自動処理で上書きしない。
const PLATFORM_EVENT_MAP_HEADERS = [
  "platform",
  "platformEventId",
  "officialEventId",
  "officialEventName",
  "title",
  "source",
  "updatedAt"
];

async function ensurePlatformEventMapSheet(sheets, sheetId) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId, fields: "sheets.properties.title" });
  const exists = (meta.data.sheets || []).some((s) => s.properties.title === PLATFORM_EVENT_MAP_SHEET);
  if (exists) return;
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: sheetId,
    requestBody: { requests: [{ addSheet: { properties: { title: PLATFORM_EVENT_MAP_SHEET } } }] }
  });
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${PLATFORM_EVENT_MAP_SHEET}!A1`,
    valueInputOption: "RAW",
    requestBody: { values: [PLATFORM_EVENT_MAP_HEADERS] }
  });
}

// SourceStatus: 媒体(アカウント)ごとの「最後に取得できた時刻・件数・失敗内容」。
// ダッシュボードの「データの取得状況」欄がこのシートを読む。失敗した回は
// 最後に成功した時刻と件数を保持したまま、失敗内容だけを更新する。
export const SOURCE_STATUS_SHEET = "SourceStatus";
const SOURCE_STATUS_HEADERS = [
  "platform",
  "account",
  "status",
  "lastAttemptAt",
  "lastSuccessAt",
  "rowCount",
  "message",
  "runner"
];

export async function updateSourceStatus(sheetId, updates) {
  if (updates.length === 0) return;
  const sheets = await getSheetsApi();
  await ensureSheetExists(sheets, sheetId, SOURCE_STATUS_SHEET);
  const existing = await readSheetAsObjects(sheetId, SOURCE_STATUS_SHEET).catch(() => []);
  const byKey = new Map(existing.map((row) => [`${row.platform}|||${row.account}`, row]));
  for (const update of updates) {
    const key = `${update.platform}|||${update.account}`;
    const prev = byKey.get(key) || {};
    byKey.set(key, {
      platform: update.platform,
      account: update.account,
      status: update.status,
      lastAttemptAt: update.lastAttemptAt,
      lastSuccessAt: update.status === "ok" ? update.lastAttemptAt : prev.lastSuccessAt || "",
      rowCount: update.status === "ok" ? update.rowCount : prev.rowCount ?? "",
      message: update.status === "ok" ? "" : update.message || "",
      runner: update.runner
    });
  }
  // 媒体全体の失敗(タイムアウト等)の行「(全体)」は、その媒体が今回「全体」失敗を
  // 出さずに動いたなら過去の失敗の名残なので消す(消さないと、成功後も警告が残り続ける)。
  const failedOverall = new Set(updates.filter((u) => u.account === "(全体)").map((u) => u.platform));
  for (const platform of new Set(updates.map((u) => u.platform))) {
    if (!failedOverall.has(platform)) byKey.delete(`${platform}|||(全体)`);
  }
  const values = Array.from(byKey.values()).map((row) => SOURCE_STATUS_HEADERS.map((key) => row[key] ?? ""));
  await replaceSheet(sheetId, SOURCE_STATUS_SHEET, SOURCE_STATUS_HEADERS, values);
}

// PostedEvents: 自動投稿ツール(ローカルPC)が投稿に成功した時点で追記する
// 「媒体 / 媒体のイベントID / タイトル / 開始日時」の記録。ツール側は照合を
// せず記録だけを行い、公式イベントへの特定はこちら(run.mjs)で行う。
export const POSTED_EVENTS_SHEET = "PostedEvents";
const POSTED_EVENTS_HEADERS = ["platform", "platformEventId", "title", "startAt", "postedAt", "source"];

export async function readPostedEvents(sheetId) {
  const sheets = await getSheetsApi();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId, fields: "sheets.properties.title" });
  const exists = (meta.data.sheets || []).some((s) => s.properties.title === POSTED_EVENTS_SHEET);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: sheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: POSTED_EVENTS_SHEET } } }] }
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: sheetId,
      range: `${POSTED_EVENTS_SHEET}!A1`,
      valueInputOption: "RAW",
      requestBody: { values: [POSTED_EVENTS_HEADERS] }
    });
    return [];
  }
  return readSheetAsObjects(sheetId, POSTED_EVENTS_SHEET);
}

export async function readPlatformEventMap(sheetId) {
  const sheets = await getSheetsApi();
  await ensurePlatformEventMapSheet(sheets, sheetId);
  return readSheetAsObjects(sheetId, PLATFORM_EVENT_MAP_SHEET);
}

// 自動処理の追加分は上書き(replace)ではなく追記する。ダッシュボードで
// 人が確定した行(source=manual)と同時に書き込んでも消してしまわないため。
export async function appendPlatformEventMapRows(sheetId, rows) {
  if (rows.length === 0) return;
  const sheets = await getSheetsApi();
  await ensurePlatformEventMapSheet(sheets, sheetId);
  const values = rows.map((row) => PLATFORM_EVENT_MAP_HEADERS.map((key) => row[key] ?? ""));
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: PLATFORM_EVENT_MAP_SHEET,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values }
  });
}

export async function replacePlatformEventMapRows(sheetId, rows) {
  const values = rows.map((row) => PLATFORM_EVENT_MAP_HEADERS.map((key) => row[key] ?? ""));
  await replaceSheet(sheetId, PLATFORM_EVENT_MAP_SHEET, PLATFORM_EVENT_MAP_HEADERS, values);
}

export function platformEventKey(platform, platformEventId) {
  return `${platform}|||${platformEventId}`;
}

// EventMaster: canonicalEventId, canonicalEventName, platform, account, rawEventName の5列を想定。
export async function readEventMaster(sheetId) {
  return readSheetAsObjects(sheetId, EVENT_MASTER_SHEET);
}

const EVENT_MASTER_HEADERS = ["canonicalEventId", "canonicalEventName", "platform", "account", "rawEventName"];

// EventMasterは手動で名前を編集している可能性があるため、RawData/Unmappedと
// 違って上書き(replace)はせず、末尾に追記(append)する。
export async function appendEventMasterRows(sheetId, rows) {
  if (rows.length === 0) return;
  const sheets = await getSheetsApi();
  const values = rows.map((row) => EVENT_MASTER_HEADERS.map((key) => row[key] ?? ""));
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: EVENT_MASTER_SHEET,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values }
  });
}

// 誤って登録された行の是正など、追記ではなく全体を書き直したい場合に使う。
export async function replaceEventMasterRows(sheetId, rows) {
  const values = rows.map((row) => EVENT_MASTER_HEADERS.map((key) => row[key] ?? ""));
  await replaceSheet(sheetId, EVENT_MASTER_SHEET, EVENT_MASTER_HEADERS, values);
}

// 媒体・アカウント・生イベント名から canonicalEventId を解決する。
// 1) platform+account+rawEventName の完全一致(正規化後)を優先
// 2) 見つからなければ canonicalEventName との正規化一致にフォールバック
export function resolveCanonicalEventId(eventMaster, platform, account, rawEventName) {
  const normalizedRaw = normalizeEventName(rawEventName);
  const exact = eventMaster.find(
    (row) =>
      row.platform === platform &&
      row.account === account &&
      normalizeEventName(row.rawEventName) === normalizedRaw
  );
  if (exact) return exact.canonicalEventId;

  const byName = eventMaster.find((row) => normalizeEventName(row.canonicalEventName) === normalizedRaw);
  return byName ? byName.canonicalEventId : null;
}

// OfficialEvents: Wonder+公式HP(の裏側のスケジュール表)から取り込んだ、
// 「本来あるべきイベント一覧」。予約が1件も無いイベントもダッシュボードの
// プルダウンに出すための正となるリスト。毎回スケジュール表から作り直す
// スナップショットなので、他のスナップショット系シートと同じくreplaceする。
// maleFee・femaleFee: 公式イベントページの男性・女性の参加費(媒体に金額が無い予約の金額の目安に使う)
const OFFICIAL_EVENTS_HEADERS = ["canonicalEventId", "canonicalEventName", "month", "day", "venue", "venueKey", "time", "capacity", "maleFee", "femaleFee"];

export async function readOfficialEvents(sheetId) {
  return readSheetAsObjects(sheetId, OFFICIAL_EVENTS_SHEET);
}

export async function replaceOfficialEvents(sheetId, events) {
  const values = events.map((event) => OFFICIAL_EVENTS_HEADERS.map((key) => event[key] ?? ""));
  await replaceSheet(sheetId, OFFICIAL_EVENTS_SHEET, OFFICIAL_EVENTS_HEADERS, values);
}

// UpdateControl: ダッシュボードの「今すぐ更新」ボタン(Code.js)と、
// PC側の常駐ポーリングスクリプト(peatix-update-watcher.mjs)が同じ
// スプレッドシートの1行を介してやり取りするための簡易な指示・状態欄。
// GAS側はSpreadsheetAppで直接同じシートを読み書きするため、専用のAPIは
// 不要(ポーリング間隔が数秒〜十数秒と粗いため、厳密な排他制御はしない)。
export const UPDATE_CONTROL_SHEET = "UpdateControl";
// sources: 更新を頼まれた取得先(platform名のカンマ区切り) / heartbeatAt(F列): この受付プログラムが生きている印。
// ボタンの依頼(A〜E列)とは別のセルに書くので、依頼を上書きして消すことがない。
const UPDATE_CONTROL_HEADERS = ["status", "message", "requestedAt", "updatedAt", "sources"];

export async function readUpdateControl(sheetId) {
  const rows = await readSheetAsObjects(sheetId, UPDATE_CONTROL_SHEET).catch(() => []);
  if (rows.length === 0) {
    return { status: "idle", message: "", requestedAt: "", updatedAt: "", sources: "", heartbeatAt: "" };
  }
  return rows[0];
}

export async function writeUpdateControl(sheetId, { status, message = "", requestedAt, sources }) {
  const sheets = await getSheetsApi();
  await ensureSheetExists(sheets, sheetId, UPDATE_CONTROL_SHEET);
  const current = await readUpdateControl(sheetId);
  const row = {
    status,
    message,
    requestedAt: requestedAt !== undefined ? requestedAt : current.requestedAt || "",
    updatedAt: new Date().toISOString(),
    sources: sources !== undefined ? sources : current.sources || ""
  };
  const values = [UPDATE_CONTROL_HEADERS, UPDATE_CONTROL_HEADERS.map((key) => row[key] ?? "")];
  // A〜E列だけを書き直す(F列の heartbeatAt は残す)
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${UPDATE_CONTROL_SHEET}!A1`,
    valueInputOption: "RAW",
    requestBody: { values }
  });
}

// 受付プログラムが動いている印(F2に現在時刻)。ダッシュボードは、これが古ければ
// 「受付のPCが止まっています」と案内する。
// G列(heartbeatInfo)には、PC名・動いているプログラムの版などを入れる(ダッシュボードの「専用PCの状態」表示用)。
export async function writeUpdateHeartbeat(sheetId, info = "") {
  const sheets = await getSheetsApi();
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${UPDATE_CONTROL_SHEET}!F1:G2`,
    valueInputOption: "RAW",
    requestBody: { values: [["heartbeatAt", "heartbeatInfo"], [new Date().toISOString(), info]] }
  });
}

// 予備のPCの「生きている印」(H1:I2)。専用PCの印(F:G)とは別のセルに書き、お互いを上書きしない。
export async function writeStandbyHeartbeat(sheetId, info = "") {
  const sheets = await getSheetsApi();
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${UPDATE_CONTROL_SHEET}!H1:I2`,
    valueInputOption: "RAW",
    requestBody: { values: [["standbyAt", "standbyInfo"], [new Date().toISOString(), info]] }
  });
}

// Summary シートを全消去して集計結果で書き直す。
export async function writeSummary(sheetId, summaryRows) {
  const sheets = await getSheetsApi();
  const headers = ["canonicalEventId", "canonicalEventName", "platform_account", "uniqueReservationCount", "updatedAt"];
  const values = [headers, ...summaryRows.map((row) => headers.map((key) => row[key] ?? ""))];
  await sheets.spreadsheets.values.clear({ spreadsheetId: sheetId, range: SUMMARY_SHEET });
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `${SUMMARY_SHEET}!A1`,
    valueInputOption: "RAW",
    requestBody: { values }
  });
}

// ---- whitekey自動入力 ----
// WhitekeyLedger: whitekeyに入力済みの予約の台帳(二重入力を防ぐ)。bookingKeyが一意キー。
//   スプレッドシートに置くので、どのPCから動かしても同じ台帳を見る。
// WhitekeyPending: 今回入力できなかった(まだ入れていない)予約の一覧。毎回作り直す。
//   ダッシュボードが「whitekey未入力の予約」として表示する。
export const WHITEKEY_LEDGER_SHEET = "WhitekeyLedger";
export const WHITEKEY_PENDING_SHEET = "WhitekeyPending";
export const WHITEKEY_LEDGER_HEADERS = ["bookingKey", "partycode", "eventDate", "venue", "time", "platform", "name", "sei", "meiNumber", "people", "fee", "enteredAt", "runner"];
export const WHITEKEY_PENDING_HEADERS = ["eventDate", "venue", "time", "platform", "name", "reason", "bookingKey", "updatedAt"];

export async function readWhitekeyLedger(sheetId) {
  const rows = await readSheetAsObjects(sheetId, WHITEKEY_LEDGER_SHEET).catch(() => []);
  return Object.fromEntries(rows.filter((r) => r.bookingKey).map((r) => [r.bookingKey, r]));
}

export async function appendWhitekeyLedger(sheetId, rows) {
  if (rows.length === 0) return;
  const sheets = await getSheetsApi();
  await ensureSheetExists(sheets, sheetId, WHITEKEY_LEDGER_SHEET);
  const existing = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: `${WHITEKEY_LEDGER_SHEET}!A1:A1` }).catch(() => ({ data: {} }));
  if (!existing.data.values) {
    await sheets.spreadsheets.values.update({ spreadsheetId: sheetId, range: `${WHITEKEY_LEDGER_SHEET}!A1`, valueInputOption: "RAW", requestBody: { values: [WHITEKEY_LEDGER_HEADERS] } });
  }
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: WHITEKEY_LEDGER_SHEET,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: rows.map((row) => WHITEKEY_LEDGER_HEADERS.map((key) => row[key] ?? "")) }
  });
}

export async function replaceWhitekeyPending(sheetId, rows) {
  await replaceSheet(sheetId, WHITEKEY_PENDING_SHEET, WHITEKEY_PENDING_HEADERS, rows.map((row) => WHITEKEY_PENDING_HEADERS.map((key) => row[key] ?? "")));
}

// PlatformEventMap の「自動(source=auto)」の行だけ、紐づけ先の公式イベントを付け替える。
// 人が確定した行(manual)と、自動投稿ツールの記録(posting-tool)は変更しない。
// changes: [{ platform, platformEventId, officialEventId, officialEventName }]。付け替えた件数を返す。
export async function repinAutoPlatformEventMapRows(sheetId, changes) {
  if (changes.length === 0) return 0;
  const sheets = await getSheetsApi();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: `${PLATFORM_EVENT_MAP_SHEET}!A:G` });
  const rows = res.data.values || [];
  const header = rows[0] || [];
  const col = (name) => header.indexOf(name);
  const idx = { platform: col("platform"), id: col("platformEventId"), off: col("officialEventId"), name: col("officialEventName"), source: col("source"), at: col("updatedAt") };
  const letter = (i) => String.fromCharCode(65 + i);
  const data = [];
  const wanted = new Map(changes.map((c) => [`${c.platform}|||${c.platformEventId}`, c]));
  rows.forEach((row, i) => {
    if (i === 0) return;
    const change = wanted.get(`${row[idx.platform]}|||${row[idx.id]}`);
    if (!change || row[idx.source] !== "auto") return;
    const r = i + 1;
    data.push({ range: `${PLATFORM_EVENT_MAP_SHEET}!${letter(idx.off)}${r}`, values: [[change.officialEventId]] });
    data.push({ range: `${PLATFORM_EVENT_MAP_SHEET}!${letter(idx.name)}${r}`, values: [[change.officialEventName]] });
    data.push({ range: `${PLATFORM_EVENT_MAP_SHEET}!${letter(idx.at)}${r}`, values: [[new Date().toISOString()]] });
  });
  if (data.length === 0) return 0;
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: sheetId, requestBody: { valueInputOption: "RAW", data } });
  return data.length / 3;
}

// NameReadings: スタッフが whitekey に入れた実際のカナから学習した「漢字 → 読み」の対応表(lib/nameReadings.mjs)。
export const NAME_READINGS_SHEET = "NameReadings";
const NAME_READINGS_HEADERS = ["kind", "kanji", "reading", "count", "updatedAt"];

export async function readNameReadings(sheetId) {
  return readSheetAsObjects(sheetId, NAME_READINGS_SHEET);
}

export async function replaceNameReadings(sheetId, rows) {
  await replaceSheet(sheetId, NAME_READINGS_SHEET, NAME_READINGS_HEADERS, rows.map((row) => NAME_READINGS_HEADERS.map((key) => row[key] ?? "")));
}

// Config シート(A列=キー、B列=値)の1項目を読む・書く。専用PCの設定(.env)を、スプレッドシート側から遠隔で切り替えるために使う
// (例: whitekeyCommit=true で、whitekeyへの本番登録を有効にする)。キーが無ければ末尾に追加する。
export async function getConfigValue(sheetId, key) {
  const rows = await readSheetValues(sheetId, "Config!A1:B50").catch(() => []);
  const row = rows.find((r) => String(r[0] || "").trim() === key);
  return row ? String(row[1] ?? "").trim() : "";
}

export async function setConfigValue(sheetId, key, value) {
  const sheets = await getSheetsApi();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: "Config!A1:B50" });
  const rows = res.data.values || [];
  const index = rows.findIndex((r) => String(r[0] || "").trim() === key);
  const rowNumber = index >= 0 ? index + 1 : rows.length + 1;
  await sheets.spreadsheets.values.update({
    spreadsheetId: sheetId,
    range: `Config!A${rowNumber}:B${rowNumber}`,
    valueInputOption: "RAW",
    requestBody: { values: [[key, value]] }
  });
}

// NameKana: 予約者名 → カタカナ(「セイ メイ」)の対応表。ダッシュボードの「名前一覧をコピー」を、全員カタカナにするために使う
// (scripts/build-name-kana.mjs が、氏名の読みの推定・学習した読みから作る。媒体にフリガナがある予約は、そちらを使う)。
export const NAME_KANA_SHEET = "NameKana";
const NAME_KANA_HEADERS = ["name", "katakana", "updatedAt"];

export async function readNameKana(sheetId) {
  return readSheetAsObjects(sheetId, NAME_KANA_SHEET);
}

export async function replaceNameKana(sheetId, rows) {
  await replaceSheet(sheetId, NAME_KANA_SHEET, NAME_KANA_HEADERS, rows.map((row) => NAME_KANA_HEADERS.map((key) => row[key] ?? "")));
}

// 台帳(WhitekeyLedger)から、指定した予約の行を削除する。入力先のパーティーを取り違えていた予約を、正しいパーティーに入れ直す時に使う
// (台帳にある予約は、システムが「入力済み」として飛ばすため)。行の削除だけを行い、他の行(同時に追記された行)には触れない。
export async function removeWhitekeyLedgerRows(sheetId, bookingKeys) {
  const wanted = new Set(bookingKeys);
  const sheets = await getSheetsApi();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId, fields: "sheets.properties" });
  const sheet = (meta.data.sheets || []).find((s) => s.properties.title === WHITEKEY_LEDGER_SHEET);
  if (!sheet) return [];
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: `${WHITEKEY_LEDGER_SHEET}!A:M` });
  const rows = res.data.values || [];
  const removed = [];
  const requests = [];
  for (let i = rows.length - 1; i >= 1; i -= 1) {
    if (wanted.has(String(rows[i][0] || ""))) {
      removed.push(Object.fromEntries(WHITEKEY_LEDGER_HEADERS.map((h, c) => [h, rows[i][c] ?? ""])));
      requests.push({ deleteDimension: { range: { sheetId: sheet.properties.sheetId, dimension: "ROWS", startIndex: i, endIndex: i + 1 } } });
    }
  }
  if (requests.length > 0) await sheets.spreadsheets.batchUpdate({ spreadsheetId: sheetId, requestBody: { requests } });
  return removed;
}

// WhitekeyCancelled: 予約側がキャンセルになった予約について、whitekeyの受付を「キャンセル」にした記録(二重にキャンセルしないため)。
export const WHITEKEY_CANCELLED_SHEET = "WhitekeyCancelled";
export const WHITEKEY_CANCELLED_HEADERS = ["bookingKey", "partycode", "eventDate", "name", "result", "cancelledAt"];

export async function readWhitekeyCancelled(sheetId) {
  const rows = await readSheetAsObjects(sheetId, WHITEKEY_CANCELLED_SHEET).catch(() => []);
  return Object.fromEntries(rows.filter((r) => r.bookingKey).map((r) => [r.bookingKey, r]));
}

export async function appendWhitekeyCancelled(sheetId, rows) {
  if (rows.length === 0) return;
  const sheets = await getSheetsApi();
  await ensureSheetExists(sheets, sheetId, WHITEKEY_CANCELLED_SHEET);
  const existing = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: `${WHITEKEY_CANCELLED_SHEET}!A1:A1` }).catch(() => ({ data: {} }));
  if (!existing.data.values) {
    await sheets.spreadsheets.values.update({ spreadsheetId: sheetId, range: `${WHITEKEY_CANCELLED_SHEET}!A1`, valueInputOption: "RAW", requestBody: { values: [WHITEKEY_CANCELLED_HEADERS] } });
  }
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: WHITEKEY_CANCELLED_SHEET,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: rows.map((row) => WHITEKEY_CANCELLED_HEADERS.map((key) => row[key] ?? "")) }
  });
}

// PlatformEventMap の「自動(source=auto)」の行を削除する(あり得ない紐づけの取り除き用)。人が確定した行(manual)と投稿ツールの記録(posting-tool)は消さない。
// keys: [{ platform, platformEventId }]。削除した行の内容を返す。
export async function removeAutoPlatformEventMapRows(sheetId, keys) {
  const wanted = new Set(keys.map((k) => `${k.platform}|||${k.platformEventId}`));
  const sheets = await getSheetsApi();
  const meta = await sheets.spreadsheets.get({ spreadsheetId: sheetId, fields: "sheets.properties" });
  const sheet = (meta.data.sheets || []).find((s) => s.properties.title === PLATFORM_EVENT_MAP_SHEET);
  if (!sheet) return [];
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: `${PLATFORM_EVENT_MAP_SHEET}!A:G` });
  const rows = res.data.values || [];
  const header = rows[0] || [];
  const col = (n) => header.indexOf(n);
  const removed = [];
  const requests = [];
  for (let i = rows.length - 1; i >= 1; i -= 1) {
    const key = `${rows[i][col("platform")]}|||${rows[i][col("platformEventId")]}`;
    if (wanted.has(key) && rows[i][col("source")] === "auto") {
      removed.push(Object.fromEntries(header.map((h, c) => [h, rows[i][c] ?? ""])));
      requests.push({ deleteDimension: { range: { sheetId: sheet.properties.sheetId, dimension: "ROWS", startIndex: i, endIndex: i + 1 } } });
    }
  }
  if (requests.length > 0) await sheets.spreadsheets.batchUpdate({ spreadsheetId: sheetId, requestBody: { requests } });
  return removed;
}

// WhitekeyRunLog: 自動入力の実行ごとの記録(「なぜ入っていないか」を後から調べるため。枠のある実行だけ記録する)。
export const WHITEKEY_RUNLOG_SHEET = "WhitekeyRunLog";
export const WHITEKEY_RUNLOG_HEADERS = ["at", "slots", "events", "unentered", "entered", "duplicates", "held", "cancelled", "result", "notes", "seconds"];

export async function appendWhitekeyRunLog(sheetId, row) {
  const sheets = await getSheetsApi();
  await ensureSheetExists(sheets, sheetId, WHITEKEY_RUNLOG_SHEET);
  const existing = await sheets.spreadsheets.values.get({ spreadsheetId: sheetId, range: `${WHITEKEY_RUNLOG_SHEET}!A1:A1` }).catch(() => ({ data: {} }));
  if (!existing.data.values) {
    await sheets.spreadsheets.values.update({ spreadsheetId: sheetId, range: `${WHITEKEY_RUNLOG_SHEET}!A1`, valueInputOption: "RAW", requestBody: { values: [WHITEKEY_RUNLOG_HEADERS] } });
  }
  await sheets.spreadsheets.values.append({
    spreadsheetId: sheetId,
    range: WHITEKEY_RUNLOG_SHEET,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: [WHITEKEY_RUNLOG_HEADERS.map((key) => String(row[key] ?? "").slice(0, 1500))] }
  });
}

// SourceStatus から、指定した媒体の行を全て消す(取得をやめた媒体を、ダッシュボードの「取得状況」欄から外すため)。
export async function removeSourceStatusRows(sheetId, platform) {
  const rows = await readSheetAsObjects(sheetId, SOURCE_STATUS_SHEET).catch(() => []);
  const keep = rows.filter((r) => r.platform !== platform);
  if (keep.length === rows.length) return 0;
  await replaceSheet(sheetId, SOURCE_STATUS_SHEET, SOURCE_STATUS_HEADERS, keep.map((row) => SOURCE_STATUS_HEADERS.map((key) => row[key] ?? "")));
  return rows.length - keep.length;
}

// WhitekeyCounts: whitekeyのパーティー一覧に出ている「完了」人数(男性・女性)。イベントごと。
// 自動入力の実行でwhitekeyにログインしている時に、追加のログインなしで更新する(ダッシュボードの「whitekey入力人数」の表示用)。
export const WHITEKEY_COUNTS_SHEET = "WhitekeyCounts";
export const WHITEKEY_COUNTS_HEADERS = ["eventId", "eventDate", "venue", "time", "partycode", "men", "women", "total", "updatedAt", "entered", "target"];
export async function replaceWhitekeyCounts(sheetId, rows) {
  await replaceSheet(sheetId, WHITEKEY_COUNTS_SHEET, WHITEKEY_COUNTS_HEADERS, rows.map((row) => WHITEKEY_COUNTS_HEADERS.map((key) => row[key] ?? "")));
}

// RawData のバックアップ(別シート RawData_backup)。RawData が空・極端に少なくなる事故(2026-12-02)の時に、すぐ戻せるように、
// 書き込みが成功したあと、前回から6時間以上たっていれば、その時点の内容を保存する(Config の rawBackupAt に時刻を記録)。
export const RAW_BACKUP_SHEET = "RawData_backup";
export async function backupRawRowsIfDue(sheetId, rows, minHours = 6) {
  if (rows.length < 50) return false; // 少なすぎる内容は、バックアップにしない
  const last = Date.parse(await getConfigValue(sheetId, "rawBackupAt").catch(() => "")) || 0;
  if (Date.now() - last < minHours * 3600000) return false;
  const values = rows.map((row) => RAW_DATA_HEADERS.map((key) => row[key] ?? ""));
  await replaceSheet(sheetId, RAW_BACKUP_SHEET, RAW_DATA_HEADERS, values);
  await setConfigValue(sheetId, "rawBackupAt", new Date().toISOString());
  return true;
}

// NameGender: whitekeyの受付(スタッフが当日に確認した性別)から集めた「氏名のカナ → 性別」の対応表(lib/nameGender.mjs)。
// 1人1行。male / female は、その名前でその性別の受付を見たら 1。
export const NAME_GENDER_SHEET = "NameGender";
const NAME_GENDER_HEADERS = ["kana", "mei", "male", "female", "lastSeen"];

export async function readNameGender(sheetId) {
  return readSheetAsObjects(sheetId, NAME_GENDER_SHEET);
}

export async function replaceNameGender(sheetId, rows) {
  await replaceSheet(sheetId, NAME_GENDER_SHEET, NAME_GENDER_HEADERS, rows.map((row) => NAME_GENDER_HEADERS.map((key) => row[key] ?? "")));
}

// 汎用: 指定シートを、見出し+行で書き直す(先に書いてから余りを消す安全な方式。BookingLog 等の記録用)。
export async function replaceSheetRows(sheetId, sheetName, headers, values) {
  await replaceSheet(sheetId, sheetName, headers, values);
}
