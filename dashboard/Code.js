// Wonder+ 集客状況ダッシュボード(表示 + 名簿書き出し)
//
// データ元は wonder-plus-reservation-scraper が書き込む非公開スプレッドシート。
// 顧客氏名という個人情報を扱うため、Webアプリのデプロイ設定は
// 「リンクを知っている人のみ閲覧可(ログイン不要)」を想定している
// (Apps Scriptエディタの「デプロイを管理」>「アクセスできるユーザー」を
// "全員" に設定。検索エンジンには載らず、URLを知らない第三者からは
// 到達できない)。氏名を完全に一般公開する設定ではない点に注意。
//
// 匿名アクセスになるため Session.getActiveUser().getEmail() は基本的に
// 空になる。ALLOWED_VIEWERS を設定しない限り isAuthorized_ は常に true を
// 返す(=リンクを知っていれば誰でも閲覧・書き出しができる)設計。

const SHEET_ID_PROPERTY_KEY = "RESERVATION_SHEET_ID";
const RAW_DATA_SHEET = "RawData";
const EVENT_MASTER_SHEET = "EventMaster";
const OFFICIAL_EVENTS_SHEET = "OfficialEvents";
const PLATFORM_EVENT_MAP_SHEET = "PlatformEventMap";
const PLATFORM_EVENT_MAP_HEADERS = ["platform", "platformEventId", "officialEventId", "officialEventName", "title", "source", "updatedAt"];
const EVENT_MASTER_HEADERS = ["canonicalEventId", "canonicalEventName", "platform", "account", "rawEventName"];
const SOURCE_STATUS_SHEET = "SourceStatus";
const UPDATE_CONTROL_SHEET = "UpdateControl";
// sources: 更新を頼まれた取得先(platform名をカンマ区切り) / heartbeatAt: 専用PCの受付プログラムが生きている印(PC側が書く)
const UPDATE_CONTROL_HEADERS = ["status", "message", "requestedAt", "updatedAt", "sources", "heartbeatAt", "heartbeatInfo", "standbyAt", "standbyInfo"];
// ボタンから更新を頼める取得先(scrapers/ の名前)。これ以外は受け付けない。
const UPDATABLE_SOURCES_ = ["peatix", "wpBookings", "evemado", "juaParty", "googleForms", "kokuchpro"];

function getSheetId_() {
  const id = PropertiesService.getScriptProperties().getProperty(SHEET_ID_PROPERTY_KEY);
  if (!id) throw new Error(`スクリプトプロパティ ${SHEET_ID_PROPERTY_KEY} が未設定です`);
  return id;
}

function isAuthorized_() {
  // access:"MYSELF" の場合、そもそもここに到達する時点で所有者アカウントに
  // 限定されている。将来 access を広げた場合に備えた保険的チェック。
  const allowed = PropertiesService.getScriptProperties().getProperty("ALLOWED_VIEWERS");
  if (!allowed) return true;
  const email = Session.getActiveUser().getEmail();
  if (!email) return true; // 個人Gmailではメールが取得できないことがあるため、未設定時は許可扱い
  return allowed.split(",").map((s) => s.trim()).includes(email);
}

function readObjects_(sheet) {
  const values = sheet.getDataRange().getValues();
  if (values.length === 0) return [];
  const [headers, ...rows] = values;
  return rows
    .filter((row) => row.some((cell) => String(cell || "").trim()))
    .map((row) => Object.fromEntries(headers.map((h, i) => [h, row[i]])));
}

function buildDashboardData_() {
  const ss = SpreadsheetApp.openById(getSheetId_());
  const rawRows = readObjects_(ss.getSheetByName(RAW_DATA_SHEET));
  // 予約データ(RawData)が空・極端に少ない時は、「0名」と表示せず、異常として知らせる(2026-12-02: RawDataが空になり、
  // 全てのイベントが0名と表示された)。復旧は scripts/restore-rawdata.mjs(RawData_backup から戻す)。
  if (rawRows.length < 50) {
    throw new Error("予約データ(RawData)が空、または極端に少ない状態です(" + rawRows.length + "行)。取得の異常の可能性があります。管理者に連絡してください(復旧: scripts/restore-rawdata.mjs)。");
  }
  // 予約者名 → カタカナ(「名前一覧をコピー」を全員カタカナにするため)。媒体のフリガナがある予約は、そちらを優先する。
  // 表は scripts/build-name-kana.mjs が作る(NameKana シート)。
  const nameKanaSheet = ss.getSheetByName("NameKana");
  const nameKana = new Map();
  if (nameKanaSheet) readObjects_(nameKanaSheet).forEach((r) => nameKana.set(String(r.name || "").trim(), String(r.katakana || "").trim()));
  function katakanaOf_(name, readingKatakana) {
    const reading = String(readingKatakana || "").trim();
    if (reading) return reading;
    const m = String(name).match(/\(同行\d+\)$/);
    const base = String(name).replace(/\(同行\d+\)$/, "").trim();
    const kana = nameKana.get(base);
    if (kana) return kana + (m ? m[0] : "");
    // 表に無い名前でも、氏名に添えられた決済済みの文言(「・事前払い済」等)は、コピーに入れない
    const stripped = base.replace(/[・･\s　(（\[【「]*(?:事前(?:払い?|支払い?|決済|入金|振込)(?:済み?|ずみ|完了)?|(?:支払い?|決済|入金|振込|払い?)(?:済み?|ずみ|完了)|先払い|前払い)[)）\]】」]*/gi, " ").replace(/\s+/g, " ").trim();
    return (stripped || base) + (m ? m[0] : "");
  }
  const eventMaster = readObjects_(ss.getSheetByName(EVENT_MASTER_SHEET));
  const officialEventsSheet = ss.getSheetByName(OFFICIAL_EVENTS_SHEET);
  const officialEvents = officialEventsSheet ? readObjects_(officialEventsSheet) : [];

  const platformMapSheet = ss.getSheetByName(PLATFORM_EVENT_MAP_SHEET);
  const platformMapRows = platformMapSheet ? readObjects_(platformMapSheet) : [];

  const eventNameById = new Map(eventMaster.map((row) => [String(row.canonicalEventId), String(row.canonicalEventName || "")]));
  const officialIds = new Set(officialEvents.map((o) => String(o.canonicalEventId || "").trim()).filter(Boolean));
  const mapByKey = new Map(
    platformMapRows.map((r) => [`${r.platform}|||${r.platformEventId}`, String(r.officialEventId || "").trim()])
  );
  // 人が紐づけた(source=manual)ものは、あり得ない組み合わせの確認の対象にしない(人の判断を尊重する)。
  const manualKeys = new Set(platformMapRows.filter((r) => String(r.source || "") === "manual").map((r) => `${r.platform}|||${r.platformEventId}`));
  // ダッシュボードで人が紐づけた直後(次回のスクレイピング前)でも即座に
  // 反映されるよう、RawDataに保存済みのcanonicalEventIdだけに頼らず、
  // 読み取り時にも「媒体のイベントID」「EventMaster」の対応表を引き直す。
  const masterLookup = new Map(
    eventMaster.map((r) => [
      `${r.platform}|||${r.account}|||${String(r.rawEventName || "").trim()}`,
      String(r.canonicalEventId || "").trim()
    ])
  );

  // 公式イベントに紐づいた行の公式イベントIDを返す。紐づいていなければnull。
  // 紐づけ先として、あり得る組み合わせか(lib/officialEventMatcher.mjs の isPlausibleMapping と同じ)。
  // 題名が恋愛・合コン・婚活・街コンのイベント、または題名の開始時刻が公式イベントと3時間を超えてずれるものは、紐づけない。
  const officialVenueById = new Map(officialEvents.map((e) => [String(e.canonicalEventId || "").trim(), String(e.venueKey || e.venue || "")]));
  const officialTimeById = new Map(officialEvents.map((e) => [String(e.canonicalEventId || "").trim(), String(e.time || "")]));
  function plausibleLink_(row, officialId) {
    const title = String(row.rawEventName || "");
    if (/合コン|恋愛|恋活|婚活|街コン/.test(title)) return false;
    // 会場(エリア): 題名の会場が、公式イベントの会場と違うものは紐づけない
    const titleVenue = detectVenueKey_(title);
    const eventVenue = officialVenueById.get(officialId) || "";
    if (titleVenue && eventVenue && titleVenue !== eventVenue) return false;
    const t = String(officialTimeById.get(officialId) || "").match(/(\d{1,2}):(\d{2})/);
    // 朝と夜: 題名が夜のイベントなら午前のイベントに、朝活なら夕方以降のイベントに紐づけない(lib/officialEventMatcher.mjs の isPlausibleMapping と同じ)
    if (t) {
      const hour = Number(t[1]);
      const night = /ナイト|night|夜の部|夜カフェ|夜の交流|ワイン|wine|ディナー|dinner|カクテル|マスカレード|masquerade|仮面|仕事帰り/i.test(title);
      const morning = /朝活|朝食|モーニング|morning|早朝/i.test(title);
      if (hour < 12 && night && !morning) return false;
      if (hour >= 17 && morning && !night) return false;
    }
    const m = title.match(/\d{1,2}\s*月\s*\d{1,2}\s*日\s*[（(][日月火水木金土][）)]\s*(\d{1,2}):(\d{2})/);
    if (!m || !t) return true;
    return Math.abs(Number(m[1]) * 60 + Number(m[2]) - (Number(t[1]) * 60 + Number(t[2]))) <= 180;
  }

  function resolveOfficialId_(row) {
    if (row.platformEventId) {
      const mapped = mapByKey.get(`${row.platform}|||${row.platformEventId}`);
      if (mapped && officialIds.has(mapped) && (manualKeys.has(`${row.platform}|||${row.platformEventId}`) || plausibleLink_(row, mapped))) return mapped;
    }
    const own = String(row.canonicalEventId || "").trim();
    // RawData の canonicalEventId は、人が紐づけた(manual)ものも含む。媒体のイベントIDで manual なら、そのまま使う
    const ownIsManual = row.platformEventId && manualKeys.has(`${row.platform}|||${row.platformEventId}`);
    if (own && officialIds.has(own) && (ownIsManual || plausibleLink_(row, own))) return own;
    const viaMaster = masterLookup.get(`${row.platform}|||${row.account}|||${String(row.rawEventName || "").trim()}`);
    if (viaMaster && officialIds.has(viaMaster) && plausibleLink_(row, viaMaster)) return viaMaster;
    return null;
  }

  function newGroup_(base) {
    return {
      ...base,
      sourceCounts: new Map(), // "platform/account" -> 件数(重複含む生の件数)
      referrerCounts: new Map(), // 担当者/紹介者名 -> 件数(値がある行のみ)
      uniqueNames: new Map(), // normalizedName -> {name, katakana, referrer, source}
      latestObtainedAt: ""
    };
  }

  // 人数 = 名前ごとの1名 + 同伴者(1件の申込に複数枚ある分)。同じ名前の別々の申込(重複)は、1名のまま。
  function headcount_(group) {
    let total = group.uniqueNames.size;
    group.uniqueNames.forEach((person) => {
      total += person.ticketCount - person.bookingKeys.length;
    });
    return total;
  }

  // 表示から外した「通し」の人数(同じ回に別の予約でも出ている人は、画面に残っているので数えない)。
  function hiddenSetCount_(group) {
    if (!group.setShadow) return 0;
    let n = 0;
    group.setShadow.uniqueNames.forEach((person, key) => {
      if (!group.uniqueNames.has(key)) n += 1 + person.ticketCount - person.bookingKeys.length;
    });
    return n;
  }

  function accumulateRow_(group, row) {
    const sourceKey = `${row.platform}/${row.account}`;
    group.sourceCounts.set(sourceKey, (group.sourceCounts.get(sourceKey) || 0) + 1);
    const referrerName = String(row.referrerName || "").trim();
    if (referrerName) {
      group.referrerCounts.set(referrerName, (group.referrerCounts.get(referrerName) || 0) + 1);
    }
    const normalizedName = String(row.normalizedName || "").trim();
    // 同じ人が複数の取得元に出る場合に備え、その人が出ている取得元を全て覚える
    // (画面の「Whitekey / Wonder+ / 全体」の切り替えで、取得元の区分ごとに数え直すため)。
    // 同じ名前でも、性別が違う予約(同じ人が男性・女性のチケットを買った予約など)は、別の人として数える(2026-12-05)。
    // 性別が媒体の情報から分かる(推定でない)場合だけ分ける。
    let personKey = normalizedName;
    let existing = normalizedName ? group.uniqueNames.get(normalizedName) : null;
    if (existing && existing.gender) {
      const infoNow = personInfo_(group, row);
      if (infoNow.gender && infoNow.gender !== existing.gender && !existing.genderGuess && !infoNow.genderGuess) {
        personKey = `${normalizedName}|${infoNow.gender}`;
        existing = group.uniqueNames.get(personKey);
      }
    }
    if (existing && existing.sources.indexOf(sourceKey) === -1) existing.sources.push(sourceKey);
    if (normalizedName && !existing) {
      const name = String(row.reservationName || "").trim();
      // カタカナ表記: ふりがな列からの変換値があればそれを使い、なければ
      // (Googleフォーム以外など、ふりがな情報が無い媒体)元の氏名表記のまま。
      const katakana = katakanaOf_(name, row.readingKatakana);
      // 金額と性別(媒体のチケット名・性別欄から判断。分からない時は空)。
      // 自動入力で男女を判定する時と同じ考え方で表示する(分からなければ男性として入力される)。
      group.uniqueNames.set(personKey, {
        name, katakana, referrer: referrerName, source: sourceKey, sources: [sourceKey],
        bookingKeys: [String(row.bookingKey || "")], ticketCount: Math.max(Number(row.quantity) || 1, 1),
        orderNo: bookingOrderNo_(row),
        ...personInfo_(group, row)
      });
    } else if (existing) {
      // 同じ名前で別の申込(予約番号が違う)があれば、申込数と枚数を足す(画面に「申込に重複あり」と出す)。
      // 同じ予約番号の行が重複して入っていても、二重には数えない。
      const bookingKey = String(row.bookingKey || "");
      if (bookingKey && existing.bookingKeys.indexOf(bookingKey) === -1) {
        existing.bookingKeys.push(bookingKey);
        existing.ticketCount += Math.max(Number(row.quantity) || 1, 1);
      }
      // 同じ人の別の行に、媒体の正しい金額・性別があれば、推定値より優先して補う
      const info = personInfo_(group, row);
      if (info.gender && (!existing.gender || (existing.genderGuess && !info.genderGuess))) {
        existing.gender = info.gender;
        existing.genderGuess = info.genderGuess;
      }
      if (info.amount !== null && (existing.amount === null || existing.amount === undefined || (existing.amountGuess && !info.amountGuess))) {
        existing.amount = info.amount;
        existing.amountGuess = info.amountGuess;
        existing.prepaid = info.prepaid;
        existing.paidAmount = info.paidAmount;
      }
    }
    if (String(row.obtainedAt || "") > group.latestObtainedAt) {
      group.latestObtainedAt = String(row.obtainedAt || "");
    }
  }

  // 主一覧(最新/過去)は、Wonder+公式サイトのイベント(OfficialEvents)だけにする。
  // 予約がまだ1件も無いイベントもプルダウンに出せるよう先に空の枠を用意する。
  // 公式に紐づいていない予約は、別イベントとして一覧に混ぜず
  // 「未紐づけ」(紐づけ待ち)と「旧データ」に分けて扱う
  // (混ぜると同じイベントが重複して見えたり、人数が分散して見えるため)。
  const eventGroups = new Map();
  for (const official of officialEvents) {
    const eventId = String(official.canonicalEventId || "").trim();
    if (!eventId) continue;
    eventGroups.set(
      eventId,
      newGroup_({
        eventId,
        eventName: String(official.canonicalEventName || eventId),
        month: Number(official.month) || null,
        day: Number(official.day) || null,
        // 公式イベントページの男性・女性の参加費(媒体に金額が無い予約の、金額の目安に使う)
        maleFee: parseAmount_(official.maleFee),
        femaleFee: parseAmount_(official.femaleFee)
      })
    );
  }

  // 土曜の昼カフェ会は、公式サイトに「第1部」「第2部」「1部&2部の両方参加(通し)」の3イベントがある。
  // こくちーずは1つのイベントにチケット(1部のみ/2部のみ/両方参加)が並ぶため、チケット名で正しいイベントに振り分ける。
  // 通し(両方参加)のお客様は、1部にも2部にも出席するので、通しイベントに加えて1部・2部の人数にも数える
  // (whitekeyの1部の予約リストにも通しのお客様が入っているため、それに合わせる)。
  const slotsByDay = new Map(); // "月/日/会場" -> { p1, p2, both } (公式イベントID)
  const slotOfEvent = new Map(); // 公式イベントID -> "p1" | "p2" | "both"
  for (const [eventId, g] of eventGroups) {
    const part = slotPartOf_(g.eventName);
    if (!part || !g.month || !g.day) continue;
    const dayKey = `${g.month}/${g.day}/${detectVenueKey_(g.eventName)}`;
    if (!slotsByDay.has(dayKey)) slotsByDay.set(dayKey, {});
    const slots = slotsByDay.get(dayKey);
    if (!slots[part]) slots[part] = eventId;
    slotOfEvent.set(eventId, { part, dayKey });
  }
  // 名前に「第1部・第2部」が無い企画(13:00と15:00の同じシリーズの2つ + 13:10開始の「セットチケット」)は、
  // セットのイベントと同じシリーズで、開始時刻の早い順に2つある時に、1部・2部とする(lib/whitekeyPlan.mjs の findSlotPair と同じ考え方)。
  const seriesOfName_ = (name) => (String(name || "").match(/Wonder[+＋]\s*([A-Za-z0-9]+)/i) || [])[1]?.toLowerCase() || "";
  for (const [dayKey, slots] of slotsByDay) {
    if (!slots.both || (slots.p1 && slots.p2)) continue;
    const setGroup = eventGroups.get(slots.both);
    const series = seriesOfName_(setGroup.eventName);
    const cands = Array.from(eventGroups.entries())
      .filter(([id, g]) => id !== slots.both && g.month === setGroup.month && g.day === setGroup.day && `${g.month}/${g.day}/${detectVenueKey_(g.eventName)}` === dayKey && !slotOfEvent.has(id) && seriesOfName_(g.eventName) === series)
      .sort((a, b) => (extractStartMinutes_(a[1].eventName) ?? 0) - (extractStartMinutes_(b[1].eventName) ?? 0));
    if (cands.length === 2) {
      slots.p1 = cands[0][0];
      slots.p2 = cands[1][0];
      slotOfEvent.set(cands[0][0], { part: "p1", dayKey });
      slotOfEvent.set(cands[1][0], { part: "p2", dayKey });
    }
  }

  // Wonder+100 の2部は、画面の表示に「通し」のお客様を含めない(ユーザー指定 2026-12-23。この日以降の全ての回)。
  // 2部 = 同じ日・会場に、より早く始まる Wonder+100 の回(セットチケット以外)がある回。
  // whitekeyへの自動入力は変えない(通しのお客様も、2部の受付に入れる)。数えなかった人数は setHidden に残し、
  // whitekey入力数との比較には含める。
  const SET_HIDDEN_FROM_ = new Date(2026, 11, 23);
  const singlePartOf100_ = Array.from(eventGroups.values())
    .filter((g) => g.month && g.day && seriesOfName_(g.eventName) === "100" && slotPartOf_(g.eventName) !== "both")
    .map((g) => ({ id: g.eventId, month: g.month, day: g.day, dayKey: `${g.month}/${g.day}/${detectVenueKey_(g.eventName)}`, start: extractStartMinutes_(g.eventName) }));
  const setHiddenIds = new Set(
    singlePartOf100_
      .filter((g) => resolveEventDate_(g.month, g.day) >= SET_HIDDEN_FROM_ && singlePartOf100_.some((o) => o.dayKey === g.dayKey && o.start < g.start))
      .map((g) => g.id)
  );
  function accumulateSetAware_(group, row, isSet) {
    if (isSet && setHiddenIds.has(group.eventId)) {
      if (!group.setShadow) group.setShadow = newGroup_({ eventId: group.eventId, eventName: group.eventName });
      accumulateRow_(group.setShadow, row);
      return false;
    }
    accumulateRow_(group, row);
    return true;
  }

  function routeToSlots_(officialId, row) {
    let targetId = officialId;
    const own = slotOfEvent.get(officialId);
    if (own && row.platform === "kokuchpro") {
      // こくちーずは、チケット名(「1部のみ」「2部のみ」「1部と2部の両方」)で振り分ける
      const wanted = ticketPartOf_(row.ticketName);
      const slots = slotsByDay.get(own.dayKey);
      if (wanted && slots && slots[wanted]) targetId = slots[wanted];
    }
    // 「1&2部」などの通し券で、直接この回に紐づいている予約(Peatixなど)も、通しとして扱う。
    accumulateSetAware_(eventGroups.get(targetId), row, ticketPartOf_(row.ticketName) === "both");
    const target = slotOfEvent.get(targetId);
    if (target && target.part === "both") {
      const slots = slotsByDay.get(target.dayKey);
      for (const part of ["p1", "p2"]) {
        if (!slots[part]) continue;
        const group = eventGroups.get(slots[part]);
        const personKey = String(row.normalizedName || "").trim();
        const alreadyThere = group.uniqueNames.has(personKey);
        if (!accumulateSetAware_(group, row, true)) continue;
        const person = group.uniqueNames.get(personKey);
        if (person && !alreadyThere) {
          person.viaSet = true; // 「通し」のお客様(画面にバッジを出す)
          // 料金は通しのイベントで数える(1部・2部で二重に合計しない)
          person.amount = null;
          person.amountGuess = false;
          person.prepaid = false;
        }
      }
    }
  }

  const legacyGroups = new Map(); // 公式サイトに無い旧イベントID(旧スプレッドシート由来等)
  const unlinkedGroups = new Map(); // どの公式イベントにも紐づいていない予約

  for (const row of rawRows) {
    // こくちーずのダミー予約(社名などを名前にした確認用の予約)は、人数にも名簿にも入れない。
    // (元の媒体の予約には何もしない。表示から外すだけ)
    if (row.platform === "kokuchpro" && isDummyName_(row.reservationName)) continue;
    // 予約一覧から外す個人(ユーザー指定)は、媒体を問わず名簿に出さない。
    if (isExcludedPerson_(row.reservationName) || isDummyBookingOfAccount_(row)) continue;
    // キャンセル・払い戻し・Peatixの不参加などは、人数に数えない(2026-11-14 人数が実際より多く出ていた)。
    if (INACTIVE_STATUS_.test(String(row.bookingStatus || ""))) continue;
    // 人が「対象外」と確定した予約は、集計にも未紐づけにも出さない。
    const mappedId = row.platformEventId ? mapByKey.get(`${row.platform}|||${row.platformEventId}`) : undefined;
    const masterId = masterLookup.get(`${row.platform}|||${row.account}|||${String(row.rawEventName || "").trim()}`);
    if (mappedId === IGNORE_EVENT_ID_ || masterId === IGNORE_EVENT_ID_) continue;

    const officialId = resolveOfficialId_(row);
    if (officialId) {
      routeToSlots_(officialId, row);
      continue;
    }
    const ownId = String(row.canonicalEventId || "").trim();
    if (ownId) {
      if (!legacyGroups.has(ownId)) {
        legacyGroups.set(ownId, newGroup_({ eventId: ownId, eventName: eventNameById.get(ownId) || ownId }));
      }
      accumulateRow_(legacyGroups.get(ownId), row);
      continue;
    }
    const key = [row.platform, row.account, row.platformEventId || row.rawEventName].join("|||");
    if (!unlinkedGroups.has(key)) {
      unlinkedGroups.set(
        key,
        newGroup_({
          platform: String(row.platform || ""),
          account: String(row.account || ""),
          platformEventId: String(row.platformEventId || ""),
          rawEventName: String(row.rawEventName || "")
        })
      );
    }
    accumulateRow_(unlinkedGroups.get(key), row);
  }

  // 会場名や日付の書式が媒体ごとにバラバラ(生テキストそのまま登録された
  // 旧来のEventMaster行が多いこと)なので、月日を取り出して表示用の
  // タイトルに整形しつつ、あわせて「最新(今日以降)」「過去(今日より前)」の
  // 2タブに分けるための日付判定も行う。
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const whitekeyCounts = readWhitekeyCounts_(ss);
  const decorated = Array.from(eventGroups.values()).map((group) => {
    let month = group.month;
    let day = group.day;
    if (!month || !day) {
      const extracted = extractMonthDayFromText_(group.eventName);
      if (extracted) {
        month = extracted.month;
        day = extracted.day;
      }
    }
    return {
      eventId: group.eventId,
      displayName: formatEventTitle_(group.eventName, month, day),
      month,
      day,
      dateObj: resolveEventDate_(month, day),
      startMinutes: extractStartMinutes_(group.eventName),
      sourceCounts: Array.from(group.sourceCounts.entries()).map(([source, count]) => ({ source, count })),
      referrerCounts: Array.from(group.referrerCounts.entries()).map(([referrer, count]) => ({ referrer, count })),
      uniqueCount: headcount_(group),
      setHidden: hiddenSetCount_(group),
      names: Array.from(group.uniqueNames.values())
        .map(({ bookingKeys, ticketCount, ...rest }) => ({ ...rest, dupApplications: bookingKeys.length, dupTickets: ticketCount, companions: ticketCount - bookingKeys.length }))
        .sort(guestOrder_),
      latestObtainedAt: group.latestObtainedAt,
      whitekey: whitekeyCounts[group.eventId] || null // whitekeyの入力人数(完了)。自動入力の実行時に更新(WhitekeyCounts)
    };
  });

  const byDateAsc = (a, b) => a.dateObj - b.dateObj || (a.startMinutes ?? 0) - (b.startMinutes ?? 0);
  const byDateDesc = (a, b) => b.dateObj - a.dateObj || (a.startMinutes ?? 0) - (b.startMinutes ?? 0);

  // 最新(今日以降): 開催日が近い順。
  const upcomingEvents = decorated.filter((e) => e.dateObj && e.dateObj >= today).sort(byDateAsc);

  // 過去(今日より前): 直近(今日に近い)ものから順。日付が読み取れなかった
  // ごく一部のイベント(「調整中」等の空データ)は末尾に更新順で残す。
  const pastKnown = decorated.filter((e) => e.dateObj && e.dateObj < today).sort(byDateDesc);
  const pastUnknown = decorated
    .filter((e) => !e.dateObj)
    .sort((a, b) => b.latestObtainedAt.localeCompare(a.latestObtainedAt));

  // dateObjはDateオブジェクトのままだとgoogle.script.runのシリアライズで
  // 失敗し、成功ハンドラにnullが渡って画面が真っ白になる事故が起きたため、
  // ソートに使い終わったらクライアントに返す前に取り除く。
  const forClient = (list) =>
    list.map(({ dateObj, startMinutes, ...rest }) => rest);

  // 紐づけ先の候補を3段階で出す(同じ日・同じ会場 → 同じ日の他会場 → 前後3日)。
  // 日付と会場が両方一致するものだけだと、日付が1日ずれていたり会場名が
  // 書かれていない予約には候補がほとんど出ず、選べなくなってしまうため。
  const officialList = [];
  for (const group of eventGroups.values()) {
    if (!group.month || !group.day) continue;
    officialList.push({
      id: group.eventId,
      name: formatEventTitle_(group.eventName, group.month, group.day),
      venueKey: detectVenueKey_(group.eventName),
      startMinutes: extractStartMinutes_(group.eventName),
      dateKey: `${group.month}/${group.day}`,
      dateObj: resolveEventDate_(group.month, group.day)
    });
  }
  function candidatesFor_(dateKey, rawEventName) {
    const md = dateKey.split("/");
    const target = resolveEventDate_(Number(md[0]), Number(md[1]));
    if (!target) return [];
    const venueKey = detectVenueKey_(rawEventName);
    const byTime = (a, b) => (a.startMinutes ?? 0) - (b.startMinutes ?? 0);
    const DAY_MS = 24 * 60 * 60 * 1000;
    const sameDate = officialList.filter((c) => c.dateKey === dateKey);
    const sameVenue = venueKey ? sameDate.filter((c) => c.venueKey === venueKey).sort(byTime) : [];
    const sameVenueIds = new Set(sameVenue.map((c) => c.id));
    const otherVenue = sameDate.filter((c) => !sameVenueIds.has(c.id)).sort(byTime);
    const nearby = officialList
      .filter((c) => c.dateKey !== dateKey && c.dateObj && Math.abs(c.dateObj - target) <= 3 * DAY_MS)
      .filter((c) => !venueKey || c.venueKey === venueKey)
      .sort((a, b) => a.dateObj - b.dateObj || byTime(a, b));
    const tag = (list, group) => list.map(({ id, name }) => ({ id, name, group }));
    return [
      ...tag(sameVenue, "同じ日・同じ会場"),
      ...tag(otherVenue, venueKey && sameVenue.length ? "同じ日の他会場" : "同じ日"),
      ...tag(nearby, "前後3日(同じ会場)")
    ];
  }

  // 去年以前の年が明記されたもの(こくちーずの旧開催回等)や、45日より前に終わった
  // イベントは、いま紐づけても確認の意味が薄いため「紐づけ待ち」には数えず、
  // 件数だけ別に出す(バッジが古いデータで膨らむのを防ぐ)。
  const STALE_MS = 45 * 24 * 60 * 60 * 1000;
  const currentYear = today.getFullYear();
  let staleCount = 0;
  const unlinkedAll = Array.from(unlinkedGroups.values()).map((group) => {
    const md = extractMonthDayFromText_(group.rawEventName);
    const dateKey = md ? `${md.month}/${md.day}` : "";
    const dateObj = md ? resolveEventDate_(md.month, md.day) : null;
    const yearMatch = group.rawEventName.match(/(\d{4})年/);
    const explicitOldYear = yearMatch && Number(yearMatch[1]) !== currentYear;
    const stale = Boolean(
      explicitOldYear || isOldYearByWeekday_(group.rawEventName) || (dateObj && today - dateObj > STALE_MS)
    );
    return {
      stale,
      platform: group.platform,
      account: group.account,
      platformEventId: group.platformEventId,
      rawEventName: group.rawEventName.replace(/\s+/g, " ").trim(),
      dateKey,
      distance: dateObj ? Math.abs(dateObj - today) : Infinity,
      rawCount: Array.from(group.sourceCounts.values()).reduce((sum, n) => sum + n, 0),
      uniqueCount: headcount_(group),
      names: Array.from(group.uniqueNames.values())
        .sort((a, b) => a.name.localeCompare(b.name, "ja"))
        .slice(0, 12)
    };
  });
  // 今日に近い日付のものを先頭に(いま確認したい予約から順に)。
  unlinkedAll.sort((a, b) => (a.distance === b.distance ? 0 : a.distance < b.distance ? -1 : 1));
  const unlinkedActive = unlinkedAll.filter((g) => !g.stale);
  staleCount = unlinkedAll.length - unlinkedActive.length;
  const unlinked = unlinkedActive.slice(0, 120).map(({ distance, stale, ...rest }) => ({
    ...rest,
    candidates: rest.dateKey ? candidatesFor_(rest.dateKey, rest.rawEventName).slice(0, 40) : []
  }));

  // 旧データ: 公式サイトに存在しない旧イベントID(旧スプレッドシート由来や、
  // 公式サイトが掲載を終了した過去イベント)。参照用に件数だけ出す。
  const legacy = Array.from(legacyGroups.values())
    .map((group) => {
      const md = extractMonthDayFromText_(group.eventName);
      return {
        eventId: group.eventId,
        title: formatEventTitle_(group.eventName, md && md.month, md && md.day),
        uniqueCount: headcount_(group),
        sortKey: md ? md.month * 100 + md.day : 0
      };
    })
    .sort((a, b) => b.sortKey - a.sortKey)
    .slice(0, 300)
    .map(({ sortKey, ...rest }) => rest);

  return {
    updatedAt: new Date().toISOString(),
    sources: readSourceStatus_(ss),
    whitekeyPending: readWhitekeyPending_(ss),
    upcomingEvents: forClient(upcomingEvents),
    pastEvents: forClient([...pastKnown, ...pastUnknown]),
    unlinked,
    unlinkedTotal: unlinkedActive.length,
    unlinkedStaleTotal: staleCount,
    legacy,
    legacyTotal: legacyGroups.size
  };
}

// スクレイパーが書き出す SourceStatus(媒体・アカウントごとの最終取得結果)を読む。
// シート上で日時が Date に変換されていても文字列でも扱えるよう、ISO文字列に揃えて返す
// (Dateオブジェクトは google.script.run で null になるため)。
// whitekeyに入れられていない予約(パーティーが無い等)。whitekey自動入力(scripts/whitekey-sync.mjs)が
// WhitekeyPending シートに書く。
// ダミー判定(lib/whitekeyRules.mjs の isDummyName と同じ規則。変える時は両方そろえること)。
const DUMMY_NAME_PATTERN_ = /ウィル|ウイル|うぃる|ういる|ホワイトキー|ほわいとき|ﾎﾜｲﾄｷｰ|whitekey|wonder|ワンダー|他団体|多団体|他社送客/i;
const SYMBOL_ONLY_PATTERN_ = /^[\d\s\-_.・★☆※]+$/;
// 公式イベント名から、昼カフェ会の「どの部か」を判定する。両方参加(通し)=both / 第2部=p2 / 第1部=p1 / それ以外は空。
function slotPartOf_(eventName) {
  const text = String(eventName || "");
  if (/両方|セット|通し/.test(text)) return "both";
  if (/第2部/.test(text)) return "p2";
  if (/第1部/.test(text)) return "p1";
  return "";
}

// こくちーずのチケット名(「女性・1部のみ参加…」「男性・2部のみ参加…」「…1部と2部のお得な両方参加…」)から、どの部かを判定する。
function ticketPartOf_(ticketName) {
  const text = String(ticketName || "");
  // lib/whitekeyRules.mjs の ticketPartOf と同じ判定(変える時は両方そろえること)
  if (/両方|通し|連続|1s*[&＆・～〜~-－]s*2部|1部s*[と＋+]?s*2部|(?<!ティー|ドリンク|スナック|スイーツ|ケーキ|ランチ|コーヒー)セット/.test(text)) return "both";
  if (/2部/.test(text)) return "p2";
  if (/1部/.test(text)) return "p1";
  return "";
}

function isDummyName_(name) {
  const text = String(name || "").normalize("NFKC").trim();
  if (!text) return false;
  // 「紹介」「紹介1」…: ムーンワルツのこくちーずの紹介用ダミー予約(lib/whitekeyRules.mjs の isDummyName と同じ。変える時は両方そろえること)
  return DUMMY_NAME_PATTERN_.test(text) || SYMBOL_ONLY_PATTERN_.test(text) || /^(?:紹介[0-9]*|他|他社|他団体)$/.test(text.replace(/[\s★☆]/g, ""));
}

// 予約一覧から外す個人(lib/whitekeyRules.mjs の isExcludedPerson と同じ。変える時は両方そろえること)。
const EXCLUDED_PERSON_PATTERN_ = /高杉裕輔|タカスギユウスケ|たかすぎゆうすけ|yusuketakasugi|takasugiyusuke/i;
// アカウントごとのダミー予約(動作確認用の予約)。こむこむ交流会のアカウントにある「野本祐太」(代表者の確認用の予約。
// 1つのイベントに5〜12件ずつ入っている)は、ダミーとして集客人数に数えない(ユーザー指定 2026-11-30)。
// 他のアカウント(Whitekey等)の「野本 祐太」は、対象外(別の予約として数える)。
function isDummyBookingOfAccount_(row) {
  const account = String(row.account || "");
  const name = String(row.reservationName || "").normalize("NFKC").replace(/[\s★☆]/g, "");
  return /こむこむ/.test(account) && name === "野本祐太";
}

function isExcludedPerson_(name) {
  const text = String(name || "").normalize("NFKC").replace(/\s/g, "");
  // 氏名欄がURL(「https://share.google/…」等)のお客様は、一覧から外す(ユーザー指定 2026-11-17)
  if (/^https?:\/\//i.test(text)) return true;
  return Boolean(text) && EXCLUDED_PERSON_PATTERN_.test(text);
}

// 金額の文字列("3,000円"等)を数にする。空・不明は null。
function parseAmount_(value) {
  const text = String(value === undefined || value === null ? "" : value).replace(/[^\d]/g, "");
  return text ? Number(text) : null;
}

// 性別の判断(lib/whitekeyPlan.mjs の judgeGender と同じ考え方)。媒体の性別欄・チケット名から。
// 戻り値: "女性" / "男性" / ""(判断できない=自動入力では男性として入力される)
// 名前の終わりの字から、女性らしい名前かを推定する(lib/whitekeyRules.mjs の guessFemaleFromName と同じ規則)。
const FEMALE_KANJI_END_ = /[子美香奈菜花恵絵梨彩咲乃衣織瑠莉穂萌凛華楓桜紗里代沙愛佳理江枝那苗]$/;
const FEMALE_KANA_END_ = /[こみかなえりほよね]$/;
function guessFemaleFromName_(name) {
  const text = String(name || "").normalize("NFKC").replace(/\(同行\d+\)$/, "").replace(/[★☆\s]/g, "");
  if (!text || /^[A-Za-z.'-]+$/.test(text)) return false;
  const kana = text.replace(/[ァ-ヶ]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0x60); });
  if (/[ぁ-ん]/.test(kana)) return FEMALE_KANA_END_.test(kana);
  return FEMALE_KANJI_END_.test(text);
}

// 1人分の金額・性別。媒体の情報があればそれを使い、無ければ推定する(推定は guess のフラグで見分けられる)。
//  性別: 媒体に無ければ、名前から女性らしいかを推定(男性とは推定しない)。
//  金額: 媒体に無ければ、公式イベントページの参加費(性別が分からなければ男性の参加費)。
// お客様リストの並び順(ユーザー指定 2026-11-23):
//  - こくちーずは、申込番号の順(上から入力された順)。アカウントごとにまとめる(Whitekey → Enjoy Japan → その他)
//  - そのほか(公式サイト・Peatix・Googleフォーム・イベマド等)は、取得元ごとにまとめて表示(同じ取得元の中は、取得した順)
function sourceRank_(source) {
  const text = String(source || "");
  const platform = text.split("/")[0];
  if (platform === "kokuchpro") return /whitekey/i.test(text) ? 0 : /enjoy/i.test(text) ? 1 : 2;
  const order = ["wpBookings", "peatix", "googleForms", "evemado", "juaParty", "tunagate"];
  const i = order.indexOf(platform);
  return 3 + (i < 0 ? order.length : i);
}

// こくちーずの申込番号(bookingKey の末尾「E001f」など。16進数)を数値にする。それ以外は null。
function bookingOrderNo_(row) {
  if (String(row.platform || "") !== "kokuchpro") return null;
  const tail = String(row.bookingKey || "").split("|").pop();
  const m = tail.match(/^[A-Za-z]([0-9a-fA-F]+)$/);
  return m ? parseInt(m[1], 16) : null;
}

function guestOrder_(a, b) {
  const ra = sourceRank_(a.source);
  const rb = sourceRank_(b.source);
  if (ra !== rb) return ra - rb;
  // 同じ取得元の中: 申込番号があれば番号順(こくちーず)。無ければ、取得した順のまま(並べ替えない)
  if (typeof a.orderNo === "number" && typeof b.orderNo === "number") return a.orderNo - b.orderNo;
  return 0;
}

function personInfo_(group, row) {
  let gender = judgeGender_(row);
  let genderGuess = false;
  if (!gender && guessFemaleFromName_(row.reservationName)) {
    gender = "女性";
    genderGuess = true;
  }
  let amount = parseAmount_(row.amount);
  let amountGuess = false;
  let paidAmount = null; // 事前決済で支払い済みの金額(表示の補足用)
  if (amount === null) {
    const fee = gender === "女性" ? group.femaleFee : group.maleFee;
    if (fee !== null && fee !== undefined) {
      amount = fee;
      amountGuess = true;
    }
  }
  // 事前決済(チケット名に「事前決済」を含む / Peatix「Jua Party」は全て事前決済)は支払い済みなので、料金は0円(lib/whitekeyPlan.mjs の isPrepaid と同じ)。
  // 予約者名に決済済みの文言(「事前決済」「事前払い済」「支払い済み」など)が入っている予約も、事前決済と同じ扱い(lib/whitekeyName.mjs の hasPaymentWords と同じ)。
  const paymentWords = /(?:事前(?:払い?|支払い?|決済|入金|振込)(?:済み?|ずみ|完了)?|(?:支払い?|決済|入金|振込|払い?)(?:済み?|ずみ|完了)|先払い|前払い)/i;
  const prepaid = /事前決済/.test(String(row.ticketName || "")) || paymentWords.test(String(row.reservationName || "")) || (String(row.platform || "") === "peatix" && /jua|こむこむ|小宮留/i.test(String(row.account || "")));
  if (prepaid) {
    paidAmount = amount;
    amount = 0;
    amountGuess = false;
  }
  return { amount, amountGuess, prepaid, paidAmount, gender, genderGuess };
}

function judgeGender_(row) {
  const text = `${row.genderHint || ""} ${row.ticketName || ""}`;
  if (/女/.test(text) && !/男/.test(text)) return "女性";
  if (/男/.test(text) && !/女/.test(text)) return "男性";
  return "";
}

// whitekeyの入力人数(完了)。イベントIDごと。自動入力の実行(専用PC)がwhitekeyにログインした時に WhitekeyCounts シートを更新する。
function readWhitekeyCounts_(ss) {
  const sheet = ss.getSheetByName("WhitekeyCounts");
  const out = {};
  if (!sheet) return out;
  readObjects_(sheet).forEach((r) => {
    const id = String(r.eventId || "");
    if (!id) return;
    const iso = (v) => (Object.prototype.toString.call(v) === "[object Date]" ? v.toISOString() : String(v || ""));
    // entered: 自動入力した記録の人数 / target: 入力対象の人数(入力済み+これから入れる分)。空なら null(古い行)。
    const numOrNull = (v) => (v === "" || v === null || v === undefined ? null : Number(v) || 0);
    out[id] = { men: Number(r.men) || 0, women: Number(r.women) || 0, total: Number(r.total) || 0, updatedAt: iso(r.updatedAt), entered: numOrNull(r.entered), target: numOrNull(r.target) };
  });
  return out;
}

function readWhitekeyPending_(ss) {
  const sheet = ss.getSheetByName("WhitekeyPending");
  if (!sheet) return [];
  return readObjects_(sheet).map((r) => ({
    eventDate: String(r.eventDate || ""),
    venue: String(r.venue || ""),
    time: String(r.time || ""),
    platform: String(r.platform || ""),
    name: String(r.name || ""),
    reason: String(r.reason || "")
  }));
}

function readSourceStatus_(ss) {
  const sheet = ss.getSheetByName(SOURCE_STATUS_SHEET);
  if (!sheet) return [];
  const iso = (v) => {
    if (!v) return "";
    if (Object.prototype.toString.call(v) === "[object Date]") return v.toISOString();
    return String(v);
  };
  return readObjects_(sheet).map((r) => ({
    platform: String(r.platform || ""),
    account: String(r.account || ""),
    status: String(r.status || ""),
    lastAttemptAt: iso(r.lastAttemptAt),
    lastSuccessAt: iso(r.lastSuccessAt),
    rowCount: Number(r.rowCount) || 0,
    message: String(r.message || ""),
    runner: String(r.runner || "")
  }));
}

// 「未紐づけ」画面から、媒体のイベントを公式イベントに紐づけて確定する。
// 媒体のイベントID(Peatix/こくちーず)があればPlatformEventMapに、無い媒体
// (Googleフォーム等)は生イベント名をキーにEventMasterに記録する。
// どちらも次回のスクレイピング以降はタイトルが変わっても外れず、
// 読み取り時にも対応表を引き直すためダッシュボードには即座に反映される。
// 人が確定した行(source=manual)は、自動処理では上書きされない。
function linkEvent(platform, account, platformEventId, rawEventName, officialEventId) {
  if (!isAuthorized_()) throw new Error("アクセス権がありません");
  const ss = SpreadsheetApp.openById(getSheetId_());
  let official;
  if (officialEventId === IGNORE_EVENT_ID_) {
    // 「対象外にする」: 別企画のイベントや去年の回答など、集計に含めない確定。
    // 元に戻すときは、PlatformEventMap/EventMasterのこの行を削除する。
    official = { canonicalEventId: IGNORE_EVENT_ID_, canonicalEventName: "対象外" };
  } else {
    const officialSheet = ss.getSheetByName(OFFICIAL_EVENTS_SHEET);
    official = (officialSheet ? readObjects_(officialSheet) : []).find(
      (o) => String(o.canonicalEventId || "").trim() === String(officialEventId || "").trim()
    );
    if (!official) throw new Error("紐づけ先の公式イベントが見つかりません: " + officialEventId);
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const nowIso = new Date().toISOString();
    if (platformEventId) {
      const sheet = getOrCreateSheet_(ss, PLATFORM_EVENT_MAP_SHEET, PLATFORM_EVENT_MAP_HEADERS);
      const values = sheet.getDataRange().getValues();
      const headers = values[0];
      const col = (name) => headers.indexOf(name);
      const rowValues = {
        platform,
        platformEventId,
        officialEventId: String(official.canonicalEventId),
        officialEventName: String(official.canonicalEventName),
        title: rawEventName,
        source: "manual",
        updatedAt: nowIso
      };
      const out = headers.map((h) => (rowValues[h] !== undefined ? rowValues[h] : ""));
      let rowIndex = -1;
      for (let i = 1; i < values.length; i += 1) {
        if (String(values[i][col("platform")]) === platform && String(values[i][col("platformEventId")]) === platformEventId) {
          rowIndex = i + 1;
          break;
        }
      }
      if (rowIndex > 0) sheet.getRange(rowIndex, 1, 1, headers.length).setValues([out]);
      else sheet.appendRow(out);
    } else {
      const sheet = getOrCreateSheet_(ss, EVENT_MASTER_SHEET, EVENT_MASTER_HEADERS);
      const values = sheet.getDataRange().getValues();
      const headers = values[0];
      const col = (name) => headers.indexOf(name);
      const rowValues = {
        canonicalEventId: String(official.canonicalEventId),
        canonicalEventName: String(official.canonicalEventName),
        platform,
        account,
        rawEventName
      };
      const out = headers.map((h) => (rowValues[h] !== undefined ? rowValues[h] : ""));
      let rowIndex = -1;
      for (let i = 1; i < values.length; i += 1) {
        if (
          String(values[i][col("platform")]) === platform &&
          String(values[i][col("account")]) === account &&
          String(values[i][col("rawEventName")]).trim() === String(rawEventName).trim()
        ) {
          rowIndex = i + 1;
          break;
        }
      }
      if (rowIndex > 0) sheet.getRange(rowIndex, 1, 1, headers.length).setValues([out]);
      else sheet.appendRow(out);
    }
  } finally {
    lock.releaseLock();
  }
  clearDashboardCache_(); // 紐づけを変えたら、キャッシュした画面データを捨てて、すぐ反映する
  return { ok: true, officialEventName: String(official.canonicalEventName) };
}

function getOrCreateSheet_(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  return sheet;
}

// 会場名の表記ゆれ(日本語/英語/隣接エリア)を同一会場として扱うための表。
// wonder-plus-reservation-scraper側のlib/venues.mjsと同じ内容。
const VENUE_ALIASES_ = [
  ["北九州", "小倉", "kitakyushu", "kitakyusyu", "kokura"],
  ["福岡", "博多", "fukuoka", "hakata"],
  ["熊本", "kumamoto"],
  ["銀座", "ginza", "有楽町", "yurakucho"],
  ["新宿", "shinjuku"],
  ["名古屋", "nagoya"],
  ["大阪", "osaka"],
  ["岡山", "okayama"],
  ["広島", "hiroshima"],
  ["京都", "kyoto"],
  ["神戸", "kobe"],
  ["横浜", "yokohama"],
  ["船橋", "funabashi"],
  ["千葉", "chiba"],
  ["仙台", "sendai"],
  ["郡山", "koriyama"],
  ["福島", "fukushima", "fukushim"],
  ["金沢", "kanazawa"],
  ["新潟", "niigata"],
  ["浜松", "hamamatsu"],
  ["久留米", "kurume"],
  ["前橋", "maebashi"],
  ["高崎", "takasaki", "labi"],
  ["静岡", "shizuoka"],
  ["札幌", "sapporo", "saporo"],
  ["宇都宮", "utsunomiya", "utunomiya"],
  ["町田", "machida"],
  ["甲府", "kofu"],
  ["大宮", "omiya"],
  ["オンライン", "online"]
];

// 「対象外にする」で確定した予約の印(scraper側のIGNORE_EVENT_IDと同じ値)。
const IGNORE_EVENT_ID_ = "__ignore__";

// scraper側lib/officialEventMatcher.mjsのisOldYearByWeekdayと同じ判定。
// 「10月16日（木）」のように曜日つきで、その曜日が今年の暦と合わず去年の暦なら
// 合う場合は、去年の開催回(フォームに残っている去年の選択肢)とみなす。
function isOldYearByWeekday_(text) {
  const match = String(text || "").match(/(\d{1,2})\s*[\/月]\s*(\d{1,2})\s*日?\s*[（(]([日月火水木金土])[）)]/);
  if (!match) return false;
  const month = Number(match[1]);
  const day = Number(match[2]);
  const weekday = "日月火水木金土".indexOf(match[3]);
  const now = new Date();
  const year = now.getFullYear();
  if (new Date(year, month - 1, day).getDay() === weekday) return false;
  const lastYear = new Date(year - 1, month - 1, day);
  if (lastYear.getDay() !== weekday) return false;
  return now - lastYear > 60 * 24 * 60 * 60 * 1000;
}

function detectVenueKey_(text) {
  const normalized = String(text || "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  const hits = VENUE_ALIASES_.filter((aliases) =>
    aliases.some((alias) => normalized.indexOf(alias.normalize("NFKC").toLowerCase()) !== -1)
  ).map((aliases) => aliases[0]);
  if (hits.indexOf("高崎") !== -1) return "高崎";
  if (hits.indexOf("前橋") !== -1) return "前橋";
  return hits[0] || "";
}

// "6/24" "6月24日" のような表記から月日を取り出す
// (wonder-plus-reservation-scraper側のofficialEventMatcher.mjsと同じロジック)。
function extractMonthDayFromText_(text) {
  const match = String(text || "").match(/(\d{1,2})\s*[\/月]\s*(\d{1,2})\s*日?/);
  if (!match) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return { month, day };
}

// "19:30" のような開始時刻を分単位に変換する(同日内の並び替え用)。
function extractStartMinutes_(text) {
  const match = String(text || "").match(/(\d{1,2})[:：](\d{2})/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

// 月日から実際の日付を推定する。年の記載が無い前提のため、今日から
// 極端に離れている(約10か月以上前/後)場合は年をまたいでいるとみなして
// 補正する(例: 12月に来年1月のイベントが「過去」に落ちてしまわないように)。
function resolveEventDate_(month, day) {
  if (!month || !day) return null;
  const now = new Date();
  const year = now.getFullYear();
  let candidate = new Date(year, month - 1, day);
  const diffDays = (candidate - now) / 86400000;
  if (diffDays < -300) candidate = new Date(year + 1, month - 1, day);
  else if (diffDays > 300) candidate = new Date(year - 1, month - 1, day);
  candidate.setHours(0, 0, 0, 0);
  return candidate;
}

// 媒体ごとにバラバラな生イベント名を、表示用に
// 「M/D 会場 イベント名 時刻」の形に近づけて整える。
// canonicalEventId/canonicalEventName自体は変更しないので、
// 予約の突き合わせ・集計には一切影響しない(見た目の整形のみ)。
function formatEventTitle_(rawName, month, day) {
  let text = String(rawName || "").trim();
  // 先頭の日付(+曜日があれば曜日も)("6/24（水）"や"10月30日（木）"、
  // 曜日無しの"9/29 "単体も)を取り除く。曜日部分を必須にしてしまうと、
  // 曜日の無い公式イベント名("9/29 北九州 ...")で日付が残ったままになり、
  // 後段でmonth/dayを付け直した際に日付が二重表示されてしまう。
  text = text.replace(/^\d{1,2}\s*[\/月]\s*\d{1,2}\s*日?\s*(?:（[月火水木金土日]）)?\s*/, "");
  // 残った曜日だけの括弧表記はまとめて除去
  text = text.replace(/（[月火水木金土日]）/g, "");
  // 「新宿会場」のような鉤括弧+「会場」表記を会場名だけに整える
  text = text.replace(/「([^」]*?)会場」/g, "$1 ");
  // 価格・キャンペーン表記("￥"以降)をまとめて除去
  text = text.replace(/￥[\s\S]*$/, "");
  // 会場名とタイトルの区切りの"/"を読みやすいスペースに変換(先頭1箇所のみ)
  text = text.replace(/\//, " ");
  // "会Wonder+" のように直前の語とくっついている場合にスペースを補う
  text = text.replace(/([^\s])Wonder\+/g, "$1 Wonder+");
  // 時刻の波ダッシュ表記("〜","～","–","—")を統一
  text = text.replace(/(\d{1,2}[:：]\d{2})\s*[~～〜–—]\s*(\d{1,2}[:：]\d{2})/, "$1-$2");
  text = text.replace(/\s+/g, " ").trim();
  return month && day ? `${month}/${day} ${text}`.trim() : text;
}

// UpdateControlシート: スマホ等からの「今すぐ更新」ボタンと、専用PC上で
// 常駐するポーリングスクリプト(wonder-plus-reservation-scraper側の
// peatix-update-watcher.mjs)が、同じスプレッドシートの1行を介して
// やり取りするための簡易な指示・状態欄。
// status: idle → requested(ボタン押下) → running(PC側が検知して処理中。
// ログイン待ちの間もmessageで状況を更新) → done/error。
function getUpdateControlSheet_(ss) {
  let sheet = ss.getSheetByName(UPDATE_CONTROL_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(UPDATE_CONTROL_SHEET);
    sheet.getRange(1, 1, 1, UPDATE_CONTROL_HEADERS.length).setValues([UPDATE_CONTROL_HEADERS]);
    sheet.getRange(2, 1, 1, 5).setValues([["idle", "", "", "", ""]]);
  } else if (String(sheet.getRange(1, 5).getValue()) !== "sources") {
    // 以前の4列のシートに、新しい列の見出しを足す
    sheet.getRange(1, 1, 1, UPDATE_CONTROL_HEADERS.length).setValues([UPDATE_CONTROL_HEADERS]);
  }
  return sheet;
}

function readUpdateControl_() {
  const ss = SpreadsheetApp.openById(getSheetId_());
  const sheet = getUpdateControlSheet_(ss);
  const values = sheet.getRange(2, 1, 1, UPDATE_CONTROL_HEADERS.length).getValues()[0];
  const iso = (v) => (Object.prototype.toString.call(v) === "[object Date]" ? v.toISOString() : String(v || ""));
  return {
    status: values[0] || "idle",
    message: values[1] || "",
    requestedAt: iso(values[2]),
    updatedAt: iso(values[3]),
    sources: String(values[4] || ""),
    heartbeatAt: iso(values[5]),
    heartbeatInfo: String(values[6] || ""), // 専用PCの受付プログラムが書く: PC名・動いている版(JSON)
    standbyAt: iso(values[7]), // 予備のPCの受付プログラムが書く「生きている印」(専用PCが止まった時だけ代わりに動く)
    standbyInfo: String(values[8] || "")
  };
}

// このダッシュボードのボタンから呼ばれる。専用PC側の受付プログラムが
// status="requested" を検知して処理するので、ここでは指示(どの取得先を更新するか)を
// 書き込むだけで即座に返る(実際の取得完了は fetchUpdateStatus のポーリングで確認する)。
// sources を省略すると Peatix だけ(以前の「今すぐ更新(Peatix)」と同じ)。
function requestUpdate(sources) {
  if (!isAuthorized_()) throw new Error("アクセス権がありません");
  const list = (Array.isArray(sources) && sources.length ? sources : ["peatix"])
    .map((s) => String(s))
    .filter((s, i, a) => UPDATABLE_SOURCES_.indexOf(s) !== -1 && a.indexOf(s) === i);
  if (list.length === 0) throw new Error("更新する取得先が選ばれていません");
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const current = readUpdateControl_();
    if (current.status === "requested" || current.status === "running") {
      return current; // 既に処理中なら二重リクエストしない
    }
    const ss = SpreadsheetApp.openById(getSheetId_());
    const sheet = getUpdateControlSheet_(ss);
    const now = new Date().toISOString();
    sheet.getRange(2, 1, 1, 5).setValues([["requested", "更新をリクエストしました", now, now, list.join(",")]]);
    return readUpdateControl_();
  } finally {
    lock.releaseLock();
  }
}

function requestPeatixUpdate() {
  return requestUpdate(["peatix"]);
}

function fetchUpdateStatus() {
  if (!isAuthorized_()) throw new Error("アクセス権がありません");
  return readUpdateControl_();
}

// ?tab=unlinked のようにURLで開くタブを指定できる(未紐づけ画面のブックマーク用)。
// データはクライアントがfetchDashboardDataで取得するので、ここでは組み立てない
// (以前は使われないdataJsonのために毎回二重に組み立てており、初回表示が遅かった)。
function doGet(e) {
  // 公開ページ(GitHub Pages)からの取得用。?api=関数名&args=JSON配列&key=共有キー
  if (e && e.parameter && e.parameter.api) return apiResponse_(e.parameter.api, e.parameter.args, e.parameter.key);
  // 旧画面(鍵なしで誰でも開けた画面)は止めた。氏名を含むデータを鍵なしで見られないようにし、
  // 画面は新しい共有URL(鍵つき・GitHub Pages)に一本化している。
  return HtmlService.createHtmlOutput(
    '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      "<title>Wonder+ 集客状況ダッシュボード</title></head>" +
      '<body style="font-family:sans-serif;padding:24px;line-height:1.7">' +
      "<h1 style=\"font-size:18px\">この画面は新しいURLに移りました</h1>" +
      "<p>共有された<strong>鍵つきのURL</strong>(末尾が <code>#k=…</code>)から開いてください。</p>" +
      '<p><a href="https://wonderplus100-stack.github.io/reservation-scraper/" target="_top">新しいダッシュボードを開く</a></p>' +
      "<p style=\"color:#667085;font-size:13px\">鍵つきURLが分からない場合は、管理者にお問い合わせください。</p>" +
      "</body></html>"
  ).setTitle("Wonder+ 集客状況ダッシュボード");
}

// ---- 公開ページ(静的ページ)向けのJSON API ----
// script.google.com 上のページは、複数のGoogleアカウントでログイン中のブラウザだと
// 「ファイルを開くことができません」になることがあるため、画面は静的なページ(GitHub Pages)で
// 配信し、データだけをここから取得する。氏名を含むので、スプレッドシートの「Config」シートの
// dashboardKey(B列)と一致する共有キーが無い要求は拒否する(キーは共有URLの #k= に入れる)。
const API_FUNCTIONS_ = {
  fetchTrendData: fetchTrendData,
  fetchDashboardData: fetchDashboardData,
  fetchDashboardDataFresh: fetchDashboardDataFresh,
  fetchUpdateStatus: fetchUpdateStatus,
  requestPeatixUpdate: requestPeatixUpdate,
  requestUpdate: requestUpdate,
  linkEvent: linkEvent
};

function readDashboardKey_() {
  const sheet = SpreadsheetApp.openById(getSheetId_()).getSheetByName("Config");
  if (!sheet) return "";
  const rows = sheet.getDataRange().getValues();
  const row = rows.find((r) => String(r[0]).trim() === "dashboardKey");
  return row ? String(row[1] || "").trim() : "";
}

function apiResponse_(fnName, argsJson, key) {
  let body;
  try {
    const expected = readDashboardKey_();
    if (!expected || String(key || "") !== expected) throw new Error("共有URL(鍵つき)から開いてください");
    const fn = API_FUNCTIONS_[fnName];
    if (!fn) throw new Error("未対応の操作です: " + fnName);
    const args = argsJson ? JSON.parse(argsJson) : [];
    body = { ok: true, result: fn.apply(null, args) };
  } catch (err) {
    body = { error: true, message: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(body)).setMimeType(ContentService.MimeType.JSON);
}

// 書き込み系(紐づけの保存・更新リクエスト)は本文(JSON)で受ける。
function doPost(e) {
  let payload = {};
  try {
    payload = JSON.parse((e && e.postData && e.postData.contents) || "{}");
  } catch (err) {
    payload = {};
  }
  return apiResponse_(payload.fn, JSON.stringify(payload.args || []), payload.key);
}

// 画面データの組み立て(約8秒)の結果を、5分間キャッシュする。ページは5分おきに自動更新するため、
// 誰かが開いていれば、2回目以降はすぐ表示される。キャッシュは大きいので、小さく分割して保存する。
// 入力・集計の対象にしない予約の状態(lib/whitekeyRules.mjs の INACTIVE_STATUS と同じ。変える時は両方そろえること)。
const INACTIVE_STATUS_ = /キャンセル|払い戻し|払戻|返金|無効|取消|不参加/;
const DASH_CACHE_PREFIX_ = "dashboard_v24"; // 画面データの形を変えたら数字を上げる(古いキャッシュを使わないため)
const DASH_CACHE_SECONDS_ = 300;
const DASH_CACHE_CHUNK_ = 30000; // 文字数。1キー100KB上限に、日本語(最大3バイト/文字)でも収まる大きさ

function getDashboardDataCached_() {
  const cache = CacheService.getScriptCache();
  const count = Number(cache.get(DASH_CACHE_PREFIX_ + "_n") || 0);
  if (count > 0) {
    const keys = [];
    for (let i = 0; i < count; i += 1) keys.push(DASH_CACHE_PREFIX_ + "_" + i);
    const parts = cache.getAll(keys);
    if (keys.every((k) => parts[k] !== undefined)) {
      try {
        return JSON.parse(keys.map((k) => parts[k]).join(""));
      } catch (err) {
        // 壊れたキャッシュは使わず、作り直す
      }
    }
  }
  const data = buildDashboardData_();
  try {
    const json = JSON.stringify(data);
    const values = {};
    let n = 0;
    for (let i = 0; i < json.length; i += DASH_CACHE_CHUNK_) values[DASH_CACHE_PREFIX_ + "_" + n++] = json.slice(i, i + DASH_CACHE_CHUNK_);
    values[DASH_CACHE_PREFIX_ + "_n"] = String(n);
    cache.putAll(values, DASH_CACHE_SECONDS_);
  } catch (err) {
    // キャッシュに保存できなくても、表示は続ける
  }
  return data;
}

function clearDashboardCache_() {
  const cache = CacheService.getScriptCache();
  const count = Number(cache.get(DASH_CACHE_PREFIX_ + "_n") || 0);
  const keys = [DASH_CACHE_PREFIX_ + "_n"];
  for (let i = 0; i < count; i += 1) keys.push(DASH_CACHE_PREFIX_ + "_" + i);
  cache.removeAll(keys);
}

// 更新ボタンの完了後など、5分のキャッシュを使わずに、いまのデータで組み立て直す。
function fetchDashboardDataFresh() {
  if (!isAuthorized_()) throw new Error("アクセス権がありません");
  clearDashboardCache_();
  return fetchDashboardData();
}

// ダッシュボード側のJSからポーリングして最新化するためのAPI。
function fetchDashboardData() {
  if (!isAuthorized_()) throw new Error("アクセス権がありません");
  try {
    return getDashboardDataCached_();
  } catch (err) {
    // google.script.runはサーバー側の例外を必ずしもwithFailureHandlerに
    // 渡してくれるとは限らない(オブジェクトのシリアライズに失敗すると
    // 成功ハンドラにnullが渡ることがある)ため、原因調査用に一時的に
    // エラー内容をそのまま返す。
    return { error: true, message: String(err && err.message || err), stack: String(err && err.stack || "") };
  }
}


// ---- 予約数の推移(別ページ trend.html 用) ----
// 取得のたびに BookingLog シート(lib/bookingLog.mjs)に、予約1件ごとの「初めて見つけた日時(firstSeenAt)」と、
// 媒体が教えてくれる「予約が入った日時(bookedAt。こくちーずの申込日時など)」を記録している。
// 日ごとの新規は、bookedAt があればその日、無ければ firstSeenAt の日に数える。記録を始める前から有った予約(firstSeenAt が空で
// bookedAt も無いもの)は「記録開始前」にまとめる。
const BOOKING_LOG_SHEET_ = "BookingLog";

// 取得元(媒体+アカウント)を、画面に出すグループにまとめる。
function trendGroupOf_(platform, account) {
  const acc = String(account || "");
  if (platform === "peatix") {
    if (/jua/i.test(acc)) return { key: "peatix_jua", label: "Peatix(Jua Party)", order: 2 };
    if (/こむこむ/.test(acc)) return { key: "peatix_komukomu", label: "Peatix(こむこむ交流会 NY)", order: 3 };
    if (/小宮留[衣依]/.test(acc)) return { key: "peatix_kr", label: "Peatix(小宮留衣 KR)", order: 4 };
    return { key: "peatix_wp", label: "Peatix(Wonder+)", order: 1 };
  }
  if (platform === "kokuchpro") {
    if (/enjoy/i.test(acc)) return { key: "kokuchpro_ej", label: "こくちーず(Enjoy Japan)", order: 13 };
    if (/whitekey/i.test(acc)) return { key: "kokuchpro_wk", label: "こくちーず(Whitekey)", order: 12 };
    if (/こむこむ/.test(acc)) return { key: "kokuchpro_komukomu", label: "こくちーず(こむこむ交流会)", order: 14 };
    if (/ムーンワルツ/.test(acc)) return { key: "kokuchpro_mw", label: "こくちーず(ムーンワルツ)", order: 15 };
    return { key: "kokuchpro_wp", label: "こくちーず(Wonder+)", order: 11 };
  }
  if (platform === "googleForms") {
    if (/LP/.test(acc)) return { key: "lp", label: "LP予約(LP予約一覧)", order: 21 };
    return { key: "forms", label: "Googleフォーム(申込フォーム)", order: 22 };
  }
  if (platform === "evemado") return { key: "evemado", label: "EVEMADO", order: 31 };
  if (platform === "wpBookings") return { key: "official", label: "公式サイト予約", order: 32 };
  if (platform === "juaParty") return { key: "juasite", label: "jua-party.com", order: 33 };
  return { key: platform || "other", label: platform || "その他", order: 90 };
}

function ymdJst_(value) {
  // ISO文字列(+09:00 / Z)または Date を、日本時間の yyyy-MM-dd にする。読めなければ ""。
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(String(value));
  if (isNaN(d.getTime())) return "";
  return Utilities.formatDate(d, "Asia/Tokyo", "yyyy-MM-dd");
}

// days: 直近何日分を返すか(既定90日)。
function fetchTrendData(days) {
  const span = Math.min(Math.max(Number(days) || 90, 7), 400);
  const ss = SpreadsheetApp.openById(getSheetId_());
  const sheet = ss.getSheetByName(BOOKING_LOG_SHEET_);
  if (!sheet) return { ok: false, message: "BookingLog シートがまだありません(取得を1回実行すると作られます)" };
  const rows = readObjects_(sheet);
  const today = ymdJst_(new Date());
  const startDate = ymdJst_(new Date(Date.now() - (span - 1) * 86400000));
  const groups = {}; // key -> { key,label,order, activeBookings, activePeople, totalBookings, totalPeople, byDay:{date:{n,p,c}}, before:{n,p}, trackedBookedAt }
  let trackingStart = "";
  rows.forEach(function (r) {
    const g = trendGroupOf_(r.platform, r.account);
    const item = groups[g.key] || (groups[g.key] = { key: g.key, label: g.label, order: g.order, activeBookings: 0, activePeople: 0, totalBookings: 0, totalPeople: 0, byDay: {}, before: { n: 0, p: 0, c: 0 }, withBookedAt: 0 });
    const people = Math.max(Number(r.people) || 1, 1);
    const cancelled = INACTIVE_STATUS_.test(String(r.status || ""));
    item.totalBookings += 1;
    item.totalPeople += people;
    if (!cancelled) { item.activeBookings += 1; item.activePeople += people; }
    const booked = ymdJst_(r.bookedAt);
    const seen = ymdJst_(r.firstSeenAt);
    if (seen && (!trackingStart || seen < trackingStart)) trackingStart = seen;
    const day = booked || seen;
    if (booked) item.withBookedAt += 1;
    if (!day) { item.before.n += 1; item.before.p += people; if (cancelled) item.before.c += 1; return; }
    if (day < startDate) { item.before.n += 1; item.before.p += people; if (cancelled) item.before.c += 1; return; }
    const cell = item.byDay[day] || (item.byDay[day] = { n: 0, p: 0, c: 0 });
    cell.n += 1; cell.p += people; if (cancelled) cell.c += 1;
  });
  const dates = [];
  for (let t = Date.parse(startDate + "T00:00:00+09:00"); ymdJst_(new Date(t)) <= today; t += 86400000) dates.push(ymdJst_(new Date(t)));
  const list = Object.keys(groups).map(function (k) { return groups[k]; }).sort(function (a, b) { return a.order - b.order; });
  return { ok: true, generatedAt: new Date().toISOString(), today: today, dates: dates, trackingStart: trackingStart, groups: list };
}
