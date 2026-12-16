import { reportSource } from "../lib/sourceStatus.mjs";
import fs from "node:fs";
import path from "node:path";
import { readAccountConfig, canonicalAccountLabel } from "../lib/accountConfig.mjs";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";
import { withBrowser, storageStatePath, launchProfileContext } from "../lib/browser.mjs";
import { decodeUtf16Le, findColumn, tableFromCsv } from "../lib/csv.mjs";
import { cutoffDate, isUnchanged, rememberFetched } from "../lib/fetchState.mjs";

// パスワードログインは廃止したため(下記scrapeAccount参照)、認証情報は
// 使わない。EMAILの有無を「このアカウント枠を使う」目印としてのみ使い、
// 実際の認証は保存済みセッション(storage-state、accountLabelでファイルを
// 分ける)頼みになる。
export function accountsFromEnv() {
  const accounts = [];
  for (const index of [1, 2, 3, 4]) {
    const email = process.env[`PEATIX_${index}_EMAIL`];
    if (!email) continue;
    // 表記ゆれ(小宮留依 → 小宮留衣)は、ここで1つに揃える。ログイン状態の置き場所も、揃えた名前で決まる。
    const label = canonicalAccountLabel(process.env[`PEATIX_${index}_ACCOUNT_LABEL`] || `Peatix${index}`);
    if (!accounts.some((a) => a.label === label)) accounts.push({ label });
  }
  // config/accounts.json(GitHub経由で全PCに届く定義)のアカウントも対象にする。.env に書かなくても、専用PCで取得される。
  // ログイン状態(専用プロファイル)が無ければ、取得に失敗して「取得状況」に「ログイン切れ」と出る。
  for (const cfg of readAccountConfig().peatix) {
    if (!accounts.some((a) => a.label === canonicalAccountLabel(cfg.label))) accounts.push({ label: canonicalAccountLabel(cfg.label) });
  }
  return accounts;
}

// 実行環境(CI等)でログインフォームが想定通り表示されない場合に、
// 何が起きているか次回ログで分かるようにする診断ヘルパー。
async function logDiagnostics(page, label) {
  try {
    const url = page.url();
    const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 300));
    console.error(`[peatix診断:${label}] url=${url}`);
    console.error(`[peatix診断:${label}] bodyText=${JSON.stringify(bodyText)}`);
  } catch (e) {
    console.error(`[peatix診断:${label}] 診断情報の取得にも失敗: ${e.message}`);
  }
}

// ログイン後のダッシュボードURL(https://peatix.com/user/{userId}/dashboard)を
// 取得する(アカウントごとにuserIdが異なるため)。
// 実際に試したところ /user/me/dashboard は直接開くと「ページが
// 見つかりません」表示になり、ログイン済みでも/user/{数字}/dashboardへ
// リダイレクトされないことが分かった(ログイン後のリダイレクト先としてのみ
// 機能する模様)。/signinはログイン済みなら確実に/user/{数字}/dashboardへ
// リダイレクトされる(実アカウントで確認済み)ため、こちらを使う。
async function getDashboardUrl(page) {
  await page.goto("https://peatix.com/signin", { waitUntil: "domcontentloaded" }).catch(() => {});
  await page.waitForLoadState("networkidle").catch(() => {});
  const href = await page
    .locator('a[href*="/user/"][href*="/dashboard"]')
    .first()
    .getAttribute("href")
    .catch(() => null);
  console.error(`[peatix診断] getDashboardUrl: href=${href} page.url=${page.url()}`);
  // 見つかったリンクが「#tickets」付きの場合、それは参加者側の
  // 「マイチケット」画面(開催予定/終了の少数タブ)へのリンクであり、
  // 主催者側の「マイイベント」画面(公開中/編集中/終了、実件数が多い方)
  // とは別物。Browserペインで実アカウントを直接確認したところ、ハッシュを
  // 外した素のdashboard URLに遷移すると正しく「マイイベント」(主催者側)が
  // デフォルト表示されることが分かったため、ハッシュ部分は常に除去する。
  const raw = href || page.url();
  return raw.split("#")[0];
}

// ダッシュボード(公開中タブ)に表示されているイベントの一覧を集める。
// 実アカウントで確認したところ「公開中/編集中/終了」はJSタブ切り替えで、
// 同一ページ内にDOMがあるため、ページ内のlist_salesリンクをそのまま拾えばよい。
// 件数が多いアカウント(このアカウントは公開中だけで100件超、終了は1000件超)は
// 無限スクロール/ページネーションで一部しか読み込まれていない可能性があるため、
// 必要に応じてスクロールして追加読み込みさせる処理を足すこと(TODO)。
// 「終了」タブ等は無限スクロールで追加読み込みされる(1回のクリックでは
// 一部しか読み込まれない。実測: 終了1,174件のアカウントでスクロールなしだと
// 40件しか取れなかった)。list_salesリンクの件数が増えなくなるまで
// 下端へのスクロールを繰り返す。
// ユーザーからの指示: 過去イベントは不要で、当月分だけで良い。イベントは
// 新しい日付順(降順)に並んでいるため、読み込み済みの中の最古の日付が
// 対象月より前になった時点でスクロールを打ち切ることで、Wonder Plusのような
// 終了イベント1,000件超のアカウントでも大量アクセスを避けられる
// (WAF等のアクセス制限に引っかかるリスクを下げる目的)。
async function scrollToLoadAll(page, { maxIterations = 150, stableRounds = 3, waitMs = 600, stopBeforeMonth = null, extraMarginRounds = 15 } = {}) {
  let lastCount = -1;
  let stableStreak = 0;
  let pastBoundaryStreak = 0;
  for (let i = 0; i < maxIterations; i += 1) {
    const count = await page
      .evaluate(() => document.querySelectorAll('a[href*="/list_sales"]').length)
      .catch(() => 0);
    if (count === lastCount) {
      stableStreak += 1;
      if (stableStreak >= stableRounds) break;
    } else {
      stableStreak = 0;
    }
    lastCount = count;

    if (stopBeforeMonth) {
      const oldestKey = await page
        .evaluate(() => {
          let minKey = null;
          for (const link of document.querySelectorAll('a[href*="/list_sales"]')) {
            let el = link;
            for (let i = 0; i < 8 && el; i += 1) {
              el = el.parentElement;
              if (!el) break;
              const m = (el.textContent || "").match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
              if (m) {
                const key = Number(m[1]) * 100 + Number(m[2]);
                if (minKey === null || key < minKey) minKey = key;
                break;
              }
            }
          }
          return minKey;
        })
        .catch(() => null);
      const targetKey = stopBeforeMonth.year * 100 + stopBeforeMonth.month;
      if (oldestKey !== null && oldestKey < targetKey) {
        // 編集・再投稿されたイベントは日付順から外れて一覧の後方に
        // 紛れ込むことがある(実際に、当月開催のイベントが古い日付の
        // イベント群の中に埋もれて見つからないケースを確認した)。
        // 境界を検知した時点で即座に打ち切らず、念のため数回分は
        // 余分にスクロールしてから止める。
        pastBoundaryStreak += 1;
        if (pastBoundaryStreak >= extraMarginRounds) break;
      } else {
        pastBoundaryStreak = 0;
      }
    }

    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
    await page.waitForTimeout(waitMs);
  }
  return lastCount;
}

async function collectEventsFromDom(page) {
  return page.evaluate(() => {
    const results = [];
    const samples = [];
    for (const link of document.querySelectorAll('a[href*="/list_sales"]')) {
      const idMatch = link.href.match(/\/event\/(\d+)\/list_sales/);
      if (!idMatch) continue;
      let container = link;
      let title = "";
      let applied = 0;
      let dateYear = null;
      let dateMonth = null;
      let dateDay = null;
      // 以前は「applied か title のどちらか見つかった時点で打ち切り」だったため、
      // 見出し(title)が浅い階層で先に見つかると、より深い階層にしかない
      // 申込み数テキストへ到達する前にループが終わってしまい、applied が
      // 常に0のままになるバグがあった(実際に全イベントでapplied=0を確認)。
      // 両方揃うか8階層登り切るまで探索を続けるように修正。
      for (let i = 0; i < 8 && container; i += 1) {
        container = container.parentElement;
        if (!container) break;
        const text = container.textContent || "";
        const countMatch = text.match(/(?:申し?込み?数|参加(?:者)?数|販売数|チケット数)[:：]?\s*(\d+)/);
        if (countMatch && !applied) applied = Number(countMatch[1]);
        if (dateYear === null) {
          const dateMatch = text.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
          if (dateMatch) {
            dateYear = Number(dateMatch[1]);
            dateMonth = Number(dateMatch[2]);
            dateDay = Number(dateMatch[3]);
          }
        }
        if (!title) {
          // Browserペインで実DOM構造を確認したところ、イベント名は
          // h3.pod-event-name、日付はtime.event-datetimeという専用クラスを
          // 持っていた。以前はh1〜h3や"/view"リンクを広く拾っていたため、
          // 「参加者」「公開ページ」等の別リンクのテキストを誤って
          // イベント名として使ってしまうバグがあった(全件が実質的に
          // タイトル抽出に失敗し、公式スケジュールとの照合が成立しなかった)。
          const heading = container.querySelector("h3.pod-event-name") || container.querySelector("h1, h2, h3");
          if (heading && heading.textContent.trim()) title = heading.textContent.replace(/\s+/g, " ").trim();
        }
        if (dateYear === null) {
          const timeEl = container.querySelector("time.event-datetime");
          const timeMatch = timeEl && timeEl.textContent.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
          if (timeMatch) {
            dateYear = Number(timeMatch[1]);
            dateMonth = Number(timeMatch[2]);
            dateDay = Number(timeMatch[3]);
          }
        }
        if (applied && title && dateYear !== null) break;
      }
      if (samples.length < 2) {
        samples.push((container ? container.textContent || "" : "").replace(/\s+/g, " ").trim().slice(0, 500));
      }
      // このイベントだけのカード(他のイベントのリンクを含まない最大の親要素)から、チケットごとの
      // 設定金額を読む。カードには「0 / 15 男性 参加チケット 事前決済 ¥1,700 ¥0」の形で並ぶ
      // (チケット名の横が設定金額、その次が売上)。名前自体に「1700円」と入っている現地決済は、そちらを使う。
      let card = link;
      while (card.parentElement && card.parentElement.querySelectorAll('a[href*="/list_sales"]').length === 1) card = card.parentElement;
      const cardText = (card.textContent || "").replace(/\s+/g, " ");
      const tickets = [];
      for (const m of cardText.matchAll(/\d+\s*\/\s*\d+\s+(.+?)\s+[¥￥]\s*([\d,]+)\s+[¥￥]\s*[\d,]+/g)) {
        const name = m[1].trim();
        const inName = name.match(/([\d,]+)\s*円/);
        tickets.push({ name, price: Number((inName ? inName[1] : m[2]).replace(/,/g, "")) });
      }
      results.push({ eventId: idMatch[1], title, applied, dateYear, dateMonth, dateDay, tickets });
    }
    // 重複除去(同じイベントが複数箇所にリンクされている場合がある)
    const byId = new Map(results.map((r) => [r.eventId, r]));
    return { events: Array.from(byId.values()), sampleContainerTexts: samples };
  });
}

// 実アカウントのダッシュボードをBrowserペインで直接確認したところ、タブは
// 「公開中|84」「編集中|166」「終了|1,174」の3種類(開催予定/終了、ではない)。
// 初期表示は「公開中」タブのみDOMにあり、他タブはクリックして初めてAjaxで
// 丸ごと読み込まれる(ページネーション/無限スクロールは不要。クリック後は
// 該当タブの全件が一度にDOMへ挿入されることを実測で確認: 終了1,174件クリック後
// document.querySelectorAll('a[href*="list_sales"]').length が公開中+終了の
// 合計とほぼ一致した)。編集中(下書き)には参加者がいないため対象外とする。
// 「終了」タブのリンクは href="javascript:void(0);" かつ表示名が
// 「終了 | 1,174」の形式。ページ内には「受付終了」(個別イベントの状態表示)や
// href="#finished" の別リンクも「終了」を含むテキストとして存在し、単純な
// 完全一致(exact:"終了")だとそちらを誤クリックしてしまうバグがあったため、
// 「終了 | 数字」の形に一致するものだけを狙う。
async function listEvents(page, dashboardUrl) {
  await page.goto(dashboardUrl, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle").catch(() => {});

  // dashboard(SPA)は「グループ」(主催者イベント一覧)と「チケット」(参加者
  // 側のマイチケット)の2大タブを持ち、直接同じURLへ遷移しても、ブラウザの
  // localStorage等に残った直前の選択タブの状態次第で「チケット」側が
  // デフォルト表示されてしまうケースを実機で確認した(公開中/編集中/終了の
  // 主催者イベント一覧ではなく、開催予定/終了の参加者チケット一覧が出てしまう)。
  // 確実に主催者イベント一覧を表示させるため、明示的に「グループ」タブを
  // クリックする。
  const groupTab = page.getByRole("link", { name: "グループ", exact: true }).or(page.getByRole("button", { name: "グループ", exact: true }));
  const groupTabCount = await groupTab.count().catch(() => 0);
  if (groupTabCount > 0) {
    await groupTab.first().click().catch((e) => console.error(`[peatix診断] グループタブのクリックに失敗: ${e.message}`));
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(1500);
  } else {
    console.error("[peatix診断] グループタブが見つかりませんでした");
  }

  const allEvents = new Map();
  let lastSamples = [];

  // 取得するのは「終了から30日以内のイベント」と「これから開催のイベント(来月以降も全て)」。
  // 以前は当月に開催のものだけで、来月以降のイベントの予約が反映されていなかった。
  // 30日以上前のイベントは開かない(前回までのデータは、そのまま残す)。
  const cutoff = cutoffDate();
  const targetMonth = { year: cutoff.getFullYear(), month: cutoff.getMonth() + 1 };

  // 1つのアカウントに複数のグループがある場合(例: こむこむ交流会のアカウントは「こむこむ会」と「こむこむ交流会」の2グループ)、
  // ダッシュボードにはグループごとに「公開中|N」「終了|N」のタブが並ぶ。以前は最初のグループしか読まず、2つ目のグループの
  // 39件+216件のイベントが取り込まれていなかった(2026-11-29)。全てのグループのタブを順に開いて集める。
  const publishedTabs = page.getByRole("link", { name: /^公開中\s*\|/ });
  const groupCount = Math.max(await publishedTabs.count().catch(() => 0), 1);
  for (let g = 0; g < groupCount; g += 1) {
    if (groupCount > 1 || g > 0) {
      await publishedTabs.nth(g).click().catch((e) => console.error(`[peatix診断] 公開中タブ(${g + 1}つ目)のクリックに失敗: ${e.message}`));
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.waitForTimeout(2000);
    }
    await scrollToLoadAll(page, { stopBeforeMonth: targetMonth });
    const { events: publishedEvents, sampleContainerTexts: publishedSamples } = await collectEventsFromDom(page);
    for (const ev of publishedEvents) allEvents.set(ev.eventId, ev);
    lastSamples = publishedSamples;
    console.error(`[peatix診断] 公開中タブ(グループ${g + 1}/${groupCount}) イベント件数=${publishedEvents.length}`);
  }

  const endedTab = page.getByRole("link", { name: /^終了\s*\|/ });
  const endedTabCount = await endedTab.count().catch(() => 0);
  for (let g = 0; g < endedTabCount; g += 1) {
    await endedTab.nth(g).click().catch((e) => console.error(`[peatix診断] 終了タブ(${g + 1}つ目)のクリックに失敗: ${e.message}`));
    await page.waitForLoadState("networkidle").catch(() => {});
    await page.waitForTimeout(2000);
    await scrollToLoadAll(page, { stopBeforeMonth: targetMonth });
    const { events: endedEvents, sampleContainerTexts: endedSamples } = await collectEventsFromDom(page);
    for (const ev of endedEvents) allEvents.set(ev.eventId, ev);
    lastSamples = endedSamples;
    console.error(`[peatix診断] 終了タブ(グループ${g + 1}/${endedTabCount}) イベント件数=${endedEvents.length}`);
  }
  if (endedTabCount === 0) console.error("[peatix診断] 終了タブが見つかりませんでした");

  const beforeFilterCount = allEvents.size;
  const cutoffKey = cutoff.getFullYear() * 10000 + (cutoff.getMonth() + 1) * 100 + cutoff.getDate();
  const events = Array.from(allEvents.values()).filter(
    (e) => e.dateYear !== null && e.dateYear * 10000 + e.dateMonth * 100 + (e.dateDay || 1) >= cutoffKey
  );
  console.error(
    `[peatix診断] 対象期間(${cutoff.getFullYear()}年${cutoff.getMonth() + 1}月${cutoff.getDate()}日以降)の絞り込み: ${beforeFilterCount}件 → ${events.length}件`
  );
  console.error(`[peatix診断] dashboardUrl=${dashboardUrl} 実際のURL=${page.url()} 合計イベント件数=${events.length}`);
  const appliedZeroCount = events.filter((e) => !e.applied).length;
  if (appliedZeroCount > 0) {
    console.error(`[peatix診断] applied=0のイベント数=${appliedZeroCount}/${events.length}`);
    lastSamples.forEach((t, i) => console.error(`[peatix診断] サンプルコンテナtext[${i}]=${JSON.stringify(t)}`));
  }
  if (events.length === 0) {
    await logDiagnostics(page, "ダッシュボードでイベントが0件");
  }
  return events;
}

// 参加者一覧ページで氏名を取得する。まずCSVダウンロードを試み、
// 取得できなければ画面上の表示から拾う(フォールバック)。
// 注意: 実アカウントで確認したところ、まとめ買いされたチケットは
// 購入者名がグループ表示され個々の参加者名までは判別できないケースがある
// (例:「ワンダー プラス 10 x 男性チケット」のような表示)。
// これは決済時に個別の参加者名を収集していないイベントである可能性が高く、
// 氏名ベースの正確なユニーク集計ができない場合がある点に注意。
async function scrapeEventAttendees(page, eventId) {
  // 実アカウントのスクリーンショットで確認したところ、管理画面の
  // 「注文/参加者一覧」リンクは /list_attendees ではなく /list_sales を
  // 指していた(list_attendeesは存在しない/別物のURLだった可能性が高く、
  // これが集客0件の原因と考えられる)。
  await page.goto(`https://peatix.com/event/${eventId}/list_sales`, { waitUntil: "domcontentloaded" });
  await page.waitForLoadState("networkidle").catch(() => {});

  const csvLink = page.getByText("参加者リスト(CSV)", { exact: false });
  const csvLinkCount = await csvLink.count();
  if (csvLinkCount === 0) {
    await logDiagnostics(page, `list_salesにCSVリンクが見つからない(eventId=${eventId})`);
  }
  if (csvLinkCount > 0) {
    try {
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 5000 }),
        csvLink.first().click()
      ]);
      const path = await download.path();
      if (path) {
        const fileBuffer = await readFile(path);
        // 実アカウントで確認済み: Content-Type: text/csv; charset=UTF-16LE、
        // タブ区切り。以前はShift JIS・カンマ区切りと誤って想定しており、
        // これが名前抽出が常に0件になっていた実際の原因だった。
        // 列は「名前」(カタカナ読み)と「表示名」(本人が入力した表示名、
        // 漢字/ニックネーム/英字など)に分かれている。
        const text = decodeUtf16Le(fileBuffer);
        const rows = tableFromCsv(text, "\t");
        const headers = rows[0] ? Object.keys(rows[0]) : [];
        const displayNameColumn = findColumn(headers, ["表示名"]) || findColumn(headers, ["氏名", "お名前", "名前", "Name"]);
        const katakanaColumn = findColumn(headers, ["名前"]);
        if (displayNameColumn) {
          // whitekeyへの自動入力に使う付随情報(チケット名に「男性/女性」と金額が入る)。
          // 例: 「事前決済　参加チケット 3000円」「女性チケット事前決済 1800円」
          const ticketColumn = findColumn(headers, ["チケット名"]);
          const statusColumn = findColumn(headers, ["ステータス"]);
          const orderColumn = findColumn(headers, ["注文番号"]);
          const bookedAtColumn = findColumn(headers, ["購入日時", "申込日時", "注文日時", "購入日", "申込日"]); // 予約が入った日時(あれば。日ごとの推移用)
          const ticketNoColumn = findColumn(headers, ["チケット番号"]);
          const cell = (row, column) => (column ? String(row[column] || "").trim() : "");
          return rows
            .map((row) => ({
              name: String(row[displayNameColumn] || "").trim(),
              readingKatakana: katakanaColumn ? String(row[katakanaColumn] || "").trim() : "",
              ticketName: cell(row, ticketColumn),
              amount: (cell(row, ticketColumn).match(/([\d,]+)\s*円/) || [])[1]?.replace(/,/g, "") || "",
              status: cell(row, statusColumn),
              bookedAt: cell(row, bookedAtColumn),
              orderKey: [cell(row, orderColumn), cell(row, ticketNoColumn)].filter(Boolean).join("-")
            }))
            .filter((r) => r.name);
        }
      }
    } catch {
      // ダウンロードが発生しなかった場合は画面表示のフォールバックへ。
    }
  }

  // フォールバック: 画面上に表示されている購入者名を拾う。
  // TODO(要確認): 個々の参加者行の正確なセレクタ。ここでは大まかな推定。
  const fallbackNames = await page.evaluate(() => {
    const names = [];
    for (const el of document.querySelectorAll("li, tr")) {
      const text = (el.textContent || "").trim();
      const match = text.match(/^([^\d]{2,20}?)\s*\d+\s*x\s*/);
      if (match) names.push(match[1].trim());
    }
    return names;
  });
  return fallbackNames.map((name) => ({ name, readingKatakana: "" }));
}

// "/user/{数字}/dashboard"の形なら本物のログイン後ダッシュボード、
// それ以外(未ログイン時に飛ばされる公開ページ等)は未ログインとみなす。
function isAuthenticatedDashboardUrl(url) {
  return /\/user\/\d+\/dashboard/.test(String(url || ""));
}

// ダッシュボードの「今すぐ更新」ボタンからの遠隔トリガー向け。
// 保存済みセッションが有効ならブラウザを一瞬開いてCookieを更新するだけで
// すぐ戻る。無効な場合は画面付き(headed)ブラウザを開いたまま待機し、
// 手元でメール確認コードを使ってログインが完了するのを検知する。
// 注意: manual-login.mjsと違いEnterキー入力を待たない。ログイン中の
// フォーム操作を妨げないよう、ページの再読み込みは行わずpage.url()の
// 変化だけを受動的に監視する。
export async function ensureLoggedIn(accountLabel, { onStatus, timeoutMs = 15 * 60 * 1000 } = {}) {
  const statePath = storageStatePath(`peatix-${accountLabel}`);
  // 専用のChromeプロファイルで開く(ログインしたままの状態が次回以降も残る)。
  const context = await launchProfileContext(`peatix-${accountLabel}`, { headless: false });
  try {
    const page = context.pages()[0] || (await context.newPage());
    const dashboardUrl = await getDashboardUrl(page);
    if (isAuthenticatedDashboardUrl(dashboardUrl)) {
      await context.storageState({ path: statePath });
      return { loggedIn: true, wasAlreadyValid: true };
    }
    onStatus?.(`「${accountLabel}」アカウントの認証コードをGmailで確認し、開いたブラウザ画面でログインしてください`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await page.waitForTimeout(2000);
      if (isAuthenticatedDashboardUrl(page.url())) {
        await context.storageState({ path: statePath });
        return { loggedIn: true, wasAlreadyValid: false };
      }
    }
    return { loggedIn: false, wasAlreadyValid: false, timedOut: true };
  } finally {
    await context.close();
  }
}

// チケット名(参加者リストCSVの表記)から、イベントのチケット設定の金額を引く。空白・全角空白の違いは無視する。
// イベントページの「開始時刻」と「会場(市区町村)」を読む。見出しは「(日) 10:00 東京都千代田区 By 主催者」の形。
// 題名に日付・会場・時刻が無い、または題名が公式サイトと違うイベントを、時間と会場で公式イベントに紐づけるために使う
// (lib/timeVenueMatcher.mjs。2026-11-29 こむこむ交流会の対応)。結果は data/peatix-event-meta.json に覚え、同じイベントは開き直さない。
const META_PATH = path.resolve("data", "peatix-event-meta.json");
function readMetaCache() {
  try { return JSON.parse(fs.readFileSync(META_PATH, "utf8")); } catch { return {}; }
}
function writeMetaCache(cache) {
  fs.mkdirSync(path.dirname(META_PATH), { recursive: true });
  fs.writeFileSync(META_PATH, JSON.stringify(cache));
}
export function cachedEventMeta(eventId) {
  return readMetaCache()[String(eventId)] || null;
}

async function readEventMeta(page, eventId) {
  await page.goto(`https://peatix.com/event/${eventId}`, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  const text = await page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
  const m = text.match(/\([日月火水木金土]\)\s*(\d{1,2}:\d{2})\s+(.+?)\s+By\s/);
  return m ? { startTime: m[1].padStart(5, "0"), venue: m[2].trim() } : null;
}

async function loadEventMetas(page, events, maxFetch = 80) {
  const cache = readMetaCache();
  let fetched = 0;
  for (const event of events) {
    const id = String(event.eventId);
    if (cache[id] || fetched >= maxFetch) continue;
    try {
      const meta = await readEventMeta(page, id);
      if (meta) cache[id] = { ...meta, fetchedAt: new Date().toISOString() };
    } catch (err) {
      console.error(`[peatix診断] イベントページ(${id})の時刻・会場の取得に失敗: ${String(err.message).split("\n")[0]}`);
    }
    fetched += 1;
    await page.waitForTimeout(300);
  }
  if (fetched > 0) writeMetaCache(cache);
  return cache;
}

// 1人の参加者行に複数のチケットがまとまっている時(チケット番号が「#1, #2」のように並ぶ=1つの注文で2枚)は、その枚数。
// 以前は枚数を数えず、「2名予約」が1名として登録されていた(12/4 新宿13:00 のヒロオカさん 2026-12-05)。1枚なら空(従来どおり)。
function peatixQuantity(orderKey) {
  const n = (String(orderKey || "").match(/#\d+/g) || []).length;
  return n > 1 ? String(n) : "";
}

function ticketPrice(tickets, ticketName) {
  const norm = (t) => String(t || "").replace(/[\s　]+/g, "");
  const target = norm(ticketName);
  if (!target || !Array.isArray(tickets)) return "";
  const hit = tickets.find((t) => norm(t.name) === target) || tickets.find((t) => norm(t.name).includes(target) || target.includes(norm(t.name)));
  return hit && hit.price ? String(hit.price) : "";
}

async function scrapeAccount(account) {
  return withBrowser(`peatix-${account.label}`, async (page, { hasSavedState }) => {
    // ユーザーからの確認事項: Peatixはパスワードだけでのログインを常に
    // 受け付けず、メール確認(ワンタイムコード)を都度要求する仕様であり、
    // 自動化では突破できない。そのため、保存済みセッションが有効な間は
    // それを使い回し、無効になった(=誰かが手動でメールコードを使って
    // 再ログインし、そのセッションが更新されるまで待つ必要がある)場合は
    // 無駄なパスワードログインを試みず、はっきり分かるログを出して
    // 即座にあきらめる(通知目的)。
    const dashboardUrl = hasSavedState ? await getDashboardUrl(page) : null;
    if (!isAuthenticatedDashboardUrl(dashboardUrl)) {
      throw new Error(
        `Peatix(${account.label}): 保存済みセッションが無効です。手動でメール確認コードを使って再ログインしてください(パスワードのみでの自動ログインはPeatixの仕様上できません)。`
      );
    }
    const events = await listEvents(page, dashboardUrl);
    // 申込のあるイベントの、開始時刻と会場(時間と会場による紐づけ用)。同じイベントは覚えていて開き直さない。
    const metas = await loadEventMetas(page, events.filter((e) => e.applied));

    const reservations = [];
    const skippedUnchanged = new Set();
    reservations.listedEventIds = new Set(events.map((e) => String(e.eventId)));
    reservations.skippedUnchanged = skippedUnchanged;
    for (const event of events) {
      if (!event.applied) continue; // 申込み0件のイベントはスキップ
      // 申込数が前回と同じで、前回の取得から6時間以内なら開かない(前回までのデータを引き継ぐ)。
      const stateKey = `peatix|${account.label}|${event.eventId}`;
      if (isUnchanged(stateKey, event.applied)) {
        skippedUnchanged.add(String(event.eventId));
        continue;
      }
      // WAF等のアクセス制限を刺激しないよう、イベントページ間に短い間隔を空ける。
      await page.waitForTimeout(400);
      let attendees = await scrapeEventAttendees(page, event.eventId);
      // 申込数より取れた参加者が少ない時は、画面の読み込みが途中だった可能性があるため、1回だけ取り直す。
      // 取れた人数が申込数に届かないうちは「取得済み」と記録しない(以前は、一部しか取れなくても記録して、
      // 6時間は取り直さず、こむこむ交流会の3名が漏れたままになった 2026-11-30)。
      if (attendees.length < event.applied) {
        await page.waitForTimeout(2000);
        const again = await scrapeEventAttendees(page, event.eventId);
        if (again.length > attendees.length) attendees = again;
      }
      if (attendees.length >= event.applied) rememberFetched(stateKey, event.applied);
      // 公式スケジュール(matchOfficialEvent)は日付+会場をrawEventNameの
      // テキストから抽出するため、Peatixのイベントタイトル自体には日付が
      // 含まれない(ダッシュボード上は別欄表示)点を補って埋め込む。
      // これが無いと、こくちーずPROの旧不具合と同様に常に「未マッピング」に
      // なってしまう。
      const dateSuffix = event.dateMonth && event.dateDay ? `｜${event.dateMonth}月${event.dateDay}日` : "";
      const rawEventName = `${event.title || event.eventId}${dateSuffix}`;
      for (const attendee of attendees) {
        reservations.push({
          rawEventName,
          platformEventId: String(event.eventId),
          eventStartTime: (metas[String(event.eventId)] || {}).startTime || "",
          eventVenue: (metas[String(event.eventId)] || {}).venue || "",
          reservationName: attendee.name,
          readingKatakana: attendee.readingKatakana,
          bookingKey: `peatix|${event.eventId}|${attendee.orderKey || attendee.name}`,
          bookingStatus: attendee.status,
          bookedAt: attendee.bookedAt || "",
          ticketName: attendee.ticketName,
          quantity: peatixQuantity(attendee.orderKey),
          // 金額は、イベントのチケット設定(チケット名の横の設定金額)を優先し、無ければチケット名の「○円」。
          amount: ticketPrice(event.tickets, attendee.ticketName) || attendee.amount
        });
      }
    }
    return reservations;
  }, { persistent: true });
}

export async function collect(context = {}) {
  const accounts = accountsFromEnv();
  const obtainedAt = new Date().toISOString();
  const rows = [];

  for (const account of accounts) {
    // 複数アカウント(Wonder+/Jua Party等)を扱うため、1アカウントの
    // セッション切れ等の失敗が他アカウントの取得まで止めないようにする。
    let reservations = [];
    try {
      // 画面の読み込み中に切り替わる等の一時的なエラー("Execution context was destroyed"など)が
      // 実際に出るため、最大3回までやり直す。ログイン切れは、やり直しても直らないので、すぐ諦める。
      for (let attempt = 1; ; attempt += 1) {
        try {
          reservations = await scrapeAccount(account);
          break;
        } catch (err) {
          if (attempt >= 3 || /セッションが無効/.test(String(err.message))) throw err;
          console.warn(`peatix(${account.label}) 取得をやり直します(${attempt}/2): ${String(err.message).slice(0, 120)}`);
        }
      }
      reportSource("peatix", account.label, { ok: true });
    } catch (err) {
      console.error(`peatix(${account.label}) の取得に失敗しました:`, err.message);
      reportSource("peatix", account.label, { ok: false, message: err.message });
      continue;
    }
    for (const reservation of reservations) {
      rows.push({
        platform: "peatix",
        account: canonicalAccountLabel(account.label),
        rawEventName: reservation.rawEventName,
        platformEventId: reservation.platformEventId,
        eventStartTime: reservation.eventStartTime || "",
        eventVenue: reservation.eventVenue || "",
        reservationName: reservation.reservationName,
        readingKatakana: reservation.readingKatakana || "",
        bookingKey: reservation.bookingKey,
        bookingStatus: reservation.bookingStatus,
        bookedAt: reservation.bookedAt || "",
        ticketName: reservation.ticketName,
        quantity: reservation.quantity || "",
        amount: reservation.amount,
        obtainedAt
      });
    }
    // 今回開かなかったイベント(30日以上前・申込数が変わっていない)の予約は、前回までのデータを引き継ぐ。
    // 一覧にあって申込0件になったイベントは引き継がない(取り消しで0件になったものを残さないため)。
    const listed = reservations.listedEventIds || new Set();
    const unchanged = reservations.skippedUnchanged || new Set();
    for (const row of context.existingRaw || []) {
      if (row.platform !== "peatix" || row.account !== account.label) continue;
      const id = String(row.platformEventId);
      if (!listed.has(id) || unchanged.has(id)) {
        // 引き継ぐ行にも、開始時刻・会場が無ければ補う(覚えているイベントの分)
        if (!row.eventStartTime) {
          const meta = cachedEventMeta(id);
          if (meta) { row.eventStartTime = meta.startTime; row.eventVenue = meta.venue; }
        }
        rows.push(row);
      }
    }
  }
  // Peatixは、イベントが始まったあと、チェックインしていない「参加待ち」の人が、全員「不参加」に変わる(開催後に16件が
  // 参加待ち→不参加になったのを確認)。実際に参加した人も含まれるため、開催前に「参加待ち」などだった人は、開催後に「不参加」に
  // なっても、元の状態のままにする(以前は、開催後の「不参加」をキャンセルと受け取り、whitekeyの受付をキャンセルにしていた
  // 2026-12-05)。開催前の本当のキャンセル(開催前に「不参加」になったもの)は、そのまま「不参加」。
  const previous = new Map((context.existingRaw || []).filter((r) => r.platform === "peatix").map((r) => [r.bookingKey, r]));
  const now = Date.now();
  for (const row of rows) {
    if (row.bookingStatus !== "不参加") continue;
    const dates = [...String(row.rawEventName || "").matchAll(/(\d{1,2})月\s*(\d{1,2})日/g)];
    const last = dates[dates.length - 1];
    const time = String(row.eventStartTime || "").match(/(\d{1,2}):(\d{2})/);
    if (!last) continue;
    const started = new Date(new Date().getFullYear(), Number(last[1]) - 1, Number(last[2]), time ? Number(time[1]) : 0, time ? Number(time[2]) : 0).getTime();
    if (started > now) continue; // まだ始まっていないイベントの「不参加」は、本当のキャンセル
    const old = previous.get(row.bookingKey);
    if (old && old.bookingStatus && !/不参加|キャンセル|取消|払い戻|払戻|返金/.test(old.bookingStatus)) row.bookingStatus = old.bookingStatus;
  }
  return rows;
}

// 開始直前の自動入力(scripts/whitekey-sync.mjs)用: 指定したPeatixイベントの参加者だけを、その場で取得する。
// items: [{ platformEventId, account }]  保存済みのログイン状態(専用プロファイル)を使う。
// 返り値は RawData と同じ形の行(platformEventId 付き。公式イベントへの紐づけは呼び出し側)。
export async function collectForPeatixEvents(items) {
  const obtainedAt = new Date().toISOString();
  const byAccount = new Map();
  for (const { platformEventId, account } of items) {
    if (!byAccount.has(account)) byAccount.set(account, new Set());
    byAccount.get(account).add(String(platformEventId));
  }
  const rows = [];
  for (const [account, eventIds] of byAccount) {
    await withBrowser(`peatix-${account}`, async (page, { hasSavedState }) => {
      const dashboardUrl = hasSavedState ? await getDashboardUrl(page) : null;
      if (!isAuthenticatedDashboardUrl(dashboardUrl)) {
        throw new Error(`Peatix(${account}): 保存済みセッションが無効です。メール確認コードで再ログインしてください(scripts/peatix-relogin.cmd)`);
      }
      for (const eventId of eventIds) {
        await page.waitForTimeout(400);
        for (const attendee of await scrapeEventAttendees(page, eventId)) {
          rows.push({
            platform: "peatix",
            account,
            platformEventId: eventId,
            reservationName: attendee.name,
            readingKatakana: attendee.readingKatakana || "",
            bookingKey: `peatix|${eventId}|${attendee.orderKey || attendee.name}`,
            bookingStatus: attendee.status || "",
            bookedAt: attendee.bookedAt || "",
            ticketName: attendee.ticketName || "",
            quantity: peatixQuantity(attendee.orderKey),
            amount: attendee.amount || "",
            obtainedAt
          });
        }
      }
    }, { persistent: true });
  }
  return rows;
}
