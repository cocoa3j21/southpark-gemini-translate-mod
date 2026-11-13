// South Park AI Translate - Content Script v2.2.4 (Robust Async & Character Cues)

(function () {
  console.log("[SouthPark-AI] Content Script v2.2.4 loaded.");

  function getSpTranslationCache() {
    if (typeof SpTranslationCache !== "undefined") return SpTranslationCache;
    try {
      return require("./translation_revision.js");
    } catch (e) {
      throw new Error("[SouthPark-AI] SpTranslationCache module is required");
    }
  }
  const spCache = getSpTranslationCache();

  function getSpGeminiStandardModel() {
    if (typeof SpGeminiStandardModel !== "undefined") return SpGeminiStandardModel;
    try {
      return require("./gemini_standard_model.js");
    } catch (_e) {
      return { getGeminiModelIdForRequest: () => "gemini-flash-latest" };
    }
  }
  const spGemini = getSpGeminiStandardModel();

  function getGeminiModelForRequest() {
    const spSel = getSpGeminiModelSelector();
    if (isGeminiTranslationHalted()) return null;
    const active = userSettings.gemini_active_model;
    if (active && spSel && !spSel.isAllowlistedModelId(active)) {
      return spGemini.getDefaultCandidateId();
    }
    return spGemini.getGeminiModelIdForRequest(userSettings);
  }

  /** RPC modelName / 受付照合用。DeepL は Gemini active と混同しない。 */
  function getRequestModelNameForEngine(settings) {
    const cfg = settings || userSettings;
    const engine = cfg.engine || "gemini";
    if (engine === "deepl") {
      return spCache.modelTokenForCache(cfg);
    }
    return getGeminiModelForRequest();
  }

  /**
   * 送信スナップショットの model トークンと応答の usedModel を照合。
   * Gemini の activeModelId は Gemini 送信時のみ参照（DeepL 応答への混入を無視）。
   */
  function responseModelMatchesSnapshot(snapshot, response) {
    if (!snapshot || !response) return true;
    const expected = snapshot.requestModel || snapshot.model;
    if (!expected) return true;
    let got = response.usedModel || response.requestedModel;
    if (!got && (snapshot.engine || "gemini") === "gemini") {
      got = response.activeModelId;
    }
    if (!got) return true;
    return got === expected;
  }

  function getSpGeminiModelSelector() {
    if (typeof SpGeminiModelSelector !== "undefined") return SpGeminiModelSelector;
    try {
      return require("./gemini_model_selector.js");
    } catch (_e) {
      return null;
    }
  }

  function getSpGeminiSendPace() {
    if (typeof SpGeminiSendPace !== "undefined") return SpGeminiSendPace;
    try {
      return require("./gemini_send_pace.js");
    } catch (_e) {
      return null;
    }
  }

  function applyGeminiRuntimeFromStorage(row) {
    if (!row || typeof row !== "object") return;
    const spSel = getSpGeminiModelSelector();
    userSettings = {
      ...userSettings,
      gemini_halt_active: !!(row.geminiHalt && row.geminiHalt.active === true)
    };
    if (userSettings.gemini_halt_active) return;
    if (typeof row.activeModelId === "string" && row.activeModelId) {
      if (spSel && !spSel.isAllowlistedModelId(row.activeModelId)) {
        return;
      }
      const prev = userSettings.gemini_active_model;
      userSettings = { ...userSettings, gemini_active_model: row.activeModelId };
      if (currentSession && currentSession.engine === "gemini" && prev && prev !== row.activeModelId) {
        rebindEpisodeCacheContext();
      }
    }
  }

  function isGeminiTranslationHalted() {
    return userSettings.engine === "gemini" && userSettings.gemini_halt_active === true;
  }

  function getSpBracketSpeaker() {
    if (typeof SpBracketSpeaker !== "undefined") return SpBracketSpeaker;
    try {
      return require("./bracket_speaker.js");
    } catch (e) {
      throw new Error("[SouthPark-AI] SpBracketSpeaker module is required");
    }
  }
  function getSpLookupKey() {
    if (typeof SpTranslationLookupKey !== "undefined") return SpTranslationLookupKey;
    try {
      return require("./translation_lookup_key.js");
    } catch (e) {
      throw new Error("[SouthPark-AI] SpTranslationLookupKey module is required");
    }
  }
  const spBracket = getSpBracketSpeaker();
  const spLookup = getSpLookupKey();

  function getSpContextPlan() {
    if (typeof SpContextTranslationPlan !== "undefined") return SpContextTranslationPlan;
    try {
      return require("./context_translation_plan.js");
    } catch (_e) {
      return null;
    }
  }
  const spCtx = getSpContextPlan();

  function getSpBatchContract() {
    if (typeof SpBatchResponseContract !== "undefined") return SpBatchResponseContract;
    try {
      return require("./batch_response_contract.js");
    } catch (_e) {
      return null;
    }
  }
  const spBatch = getSpBatchContract();

  function getSpVocalStageDisplay() {
    if (typeof SpVocalStageDisplay !== "undefined") return SpVocalStageDisplay;
    try {
      return require("./vocal_stage_display.js");
    } catch (_e) {
      return {
        localizeVocalStageBracketsInText: (t) => (t == null ? "" : String(t))
      };
    }
  }
  const spVocalStage = getSpVocalStageDisplay();

  /** 発声説明の表示日本語化（保存・API には適用しない） */
  function applyDisplayVocalStageLocalization(text) {
    if (text == null) return "";
    return spVocalStage.localizeVocalStageBracketsInText(text);
  }

  let currentVideo = null;
  let currentPath = (typeof location !== "undefined" && location.pathname) ? location.pathname : "";
  let videoPollTimer = null;
  let prefetchPollTimer = null;
  let translatedMap = new Map(); // 旧 flat キー（読み取り互換のみ・新規保存しない）
  let translatedCueMap = new Map(); // storageKey -> { orig, trans, speaker, ... }
  const CUE_CACHE_FORMAT = "cue_v2";
  let activeTrackList = new Set();
  let inFlightTexts = new Set(); // 現在API翻訳処理中のテキスト
  const acceptedBatchKeys = new Set(); // 同一バッチ結果の二重保存抑止
  const pendingBatchAccepts = new Map(); // acceptKey -> { snapshot, items, session }
  const batchFailureCooldownUntil = new Map(); // inflightKey -> epoch ms（先読み連発抑止）

  /** 先読み連発抑止のみ。日次上限リセット推測には使わない */
  const BATCH_FAIL_COOLDOWN_MS = {
    default: 45 * 1000
  };
  let isCacheLoaded = false;
  /** sp_diag 時のみ1回: resolve 照合の限定プローブ（paste 確定 cue） */
  const RESOLVE_PROBE_CUE_IDS = new Set(["10126538807410770053955734250"]);
  const resolveProbeLogged = new Set();
  /** sp_diag 時のみ: 表示された未訳字幕サマリー（エピソード path → Map(dedupeKey → entry)） */
  const untranslatedDiagByEpisode = new Map();
  // sp_diag=1 のときだけ使う。通常再生ではログを出さない。対象は S1E11 固定診断 cue のみ。
  const DIAG_TARGET_PATH = "/episodes/44i3y3/south-park-tom-s-rhinoplasty-season-1-ep-11";
  const DIAG_TARGET_ORIG = "We should go on a cruise or something.";
  const DIAG_TARGET_SPECS = [
    {
      id: "s1e11-wendy-stan-you-know",
      label: "S1E11 ~35s user sighting (Stan, you know → なぁスタン)",
      // 台本候補。実際の cue 全文は診断ログの orig で確定する（部分一致でのキャッシュ削除は不可）。
      origExact: [
        "Stan, you know it's almost Valentine's Day.",
        "Stan, you know it’s almost Valentine's Day."
      ],
      origPrefix: "Stan, you know",
      timeMin: 33.5,
      timeMax: 37.5
    },
    {
      id: "s1e11-cruise",
      label: "S1E11 cruise line",
      origExact: [DIAG_TARGET_ORIG],
      timeMin: 38.5,
      timeMax: 41.5
    },
    {
      id: "s1e11-miss-ellen-all-right",
      label: "S1E11 ~2:31 user sighting (So you're all right? / spurious おい)",
      origExact: [
        "So you're all right?",
        "So youre all right?"
      ],
      timeMin: 146,
      timeMax: 156
    }
  ];
  const diagCacheKeys = new Set();
  const diagResponses = new Map();
  const diagLogged = new Set();
  let diagStorageEnabled = false;
  let lastRenderDiagSnapshot = null;
  let lastSubtitleRenderSignature = "";
  const attachedVideoIds = new Set();
  let attachVideoIdCounter = 0;
  const savedNativeTrackModes = new WeakMap();

  // セッション管理（エピソード識別と世代管理）
  let currentSessionId = 0;
  let currentSession = null;

  const spGeminiSendPace = getSpGeminiSendPace();
  const MAX_CONCURRENT_BATCHES = spGeminiSendPace
    ? spGeminiSendPace.MAX_CONCURRENT_GEMINI_BATCHES
    : 1;
  const MAX_GEMINI_SENDS_PER_MINUTE = spGeminiSendPace
    ? spGeminiSendPace.MAX_GEMINI_SENDS_PER_MINUTE
    : 4;
  let activeBatchCount = 0;
  let batchQueueUrgent = [];
  let batchQueueFuture = [];
  let geminiSendPauseUntil = 0;
  let geminiSendTimestamps = [];
  let geminiPaceResumeTimer = null;

  // 再試行設定
  const MAX_RETRIES = 2; // 追加再試行回数 (総試行回数は 1 + MAX_RETRIES = 3回)
  // content→background の chrome.runtime.sendMessage 応答待ち（Gemini 本体＋モデル試行を含む往復）
  const REQUEST_TIMEOUT_BASE_MS = 45000;
  const REQUEST_TIMEOUT_PER_LINE_MS = 3500;
  const REQUEST_TIMEOUT_MAX_MS = 120000;
  const REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_BASE_MS; // 既定（1行相当の下限）
  const MAX_LINES_PER_TRANSLATE_RPC = 12; // content→background 1メッセージあたりの上限
  let testRpcTimeoutOverrideMs = null; // Node テスト専用（本番では未使用）
  let testOrphanCleanupMs = null; // Node テスト専用

  function batchRequestTimeoutMs(lineCount) {
    if (testRpcTimeoutOverrideMs != null) return testRpcTimeoutOverrideMs;
    const n = typeof lineCount === "number" && lineCount > 0 ? lineCount : 1;
    return Math.min(
      REQUEST_TIMEOUT_MAX_MS,
      REQUEST_TIMEOUT_BASE_MS + n * REQUEST_TIMEOUT_PER_LINE_MS
    );
  }

  /** background 側ジョブ壁時計（content RPC 待ちとは別） */
  function batchJobDeadlineMs() {
    return REQUEST_TIMEOUT_MAX_MS;
  }

  /**
   * RPC タイムアウト後も応答が来ないとき inFlight を解放する遅延（background job 期限後の余裕）
   */
  function rpcOrphanCleanupDelayMs(lineCount) {
    if (testOrphanCleanupMs != null) return testOrphanCleanupMs;
    const n = typeof lineCount === "number" && lineCount > 0 ? lineCount : 1;
    const rpcMs = batchRequestTimeoutMs(n);
    return Math.max(5000, batchJobDeadlineMs() + 5000 - rpcMs);
  }

  function otherPendingOwnsInflightKey(inflightKey, exceptAcceptKey) {
    for (const [k, p] of pendingBatchAccepts.entries()) {
      if (k === exceptAcceptKey) continue;
      const list = Array.isArray(p.items) ? p.items : [];
      const sty = p.session && p.session.style;
      if (!sty) continue;
      if (list.some((row) => translationInflightKey(row, sty) === inflightKey)) {
        return true;
      }
    }
    return false;
  }

  function finalizeOrphanRpcPending(acceptKey, items, session, snapshot) {
    const pending = pendingBatchAccepts.get(acceptKey);
    if (!pending) return;
    if (pending.items !== items || pending.snapshot.acceptKey !== acceptKey) return;
    if (pending.session.id !== session.id) return;
    if (!isSessionActive(session)) {
      pendingBatchAccepts.delete(acceptKey);
      return;
    }
    for (const item of items) {
      const key = translationInflightKey(item, session.style);
      if (!otherPendingOwnsInflightKey(key, acceptKey)) {
        inFlightTexts.delete(key);
      }
    }
    pendingBatchAccepts.delete(acceptKey);
    if (diagOn()) {
      console.info("[SouthPark-AI][batch-orphan-cleanup]", {
        stage: "rpc_orphan_cleanup",
        engine: snapshot?.engine ?? null,
        acceptKey: clipDiag(acceptKey),
        sessionId: session.id
      });
    }
  }

  function scheduleRpcOrphanCleanup(snapshot, items, session, acceptKey, lineCount) {
    const delayMs = rpcOrphanCleanupDelayMs(lineCount);
    const timer = setTimeout(() => {
      finalizeOrphanRpcPending(acceptKey, items, session, snapshot);
    }, delayMs);
    if (timer && typeof timer.unref === "function") {
      timer.unref();
    }
  }

  /**
   * background.getBatchDedupeKey と同一キー（in-flight 重複抑止・結果二重保存抑止）
   */
  function buildBatchAcceptKey(message) {
    const texts = message.texts || [];
    const model = message.modelName || "";
    const engine = message.engine || "";
    const style = message.style || "";
    const revision = message.translationRevision != null
      ? String(message.translationRevision)
      : String(spCache.TRANSLATION_REVISION);
    let metaPart = "";
    if (Array.isArray(message.lineMeta)) {
      metaPart = message.lineMeta
        .map((row) => {
          if (!row || typeof row !== "object") return "";
          const id = row.id || "";
          const rid = row.requestId || "";
          const sp = row.speaker || "";
          const ms = row.multiSpeaker ? "1" : "0";
          return `${id}\u0003${rid}\u0003${sp}\u0003${ms}`;
        })
        .join("\u0002");
    }
    let ctxPart = ":ctx:off";
    if (message.contextTranslationEnabled === true) {
      const fps = Array.isArray(message.contextFingerprints) ? message.contextFingerprints : [];
      ctxPart = spCtx && spCtx.buildContextAwareDedupeSuffix
        ? spCtx.buildContextAwareDedupeSuffix(fps)
        : `:ctx:${fps.join("\u0004")}`;
    }
    return `r${revision}:${engine}:${model}:${style}:${metaPart}:${texts.join("\u0001")}${ctxPart}`;
  }

  function isContextTranslationEnabled(settings) {
    const s = settings || userSettings;
    return !!(s && s.context_translation_enabled === true);
  }

  function contextPacketForBatchItem(item, orderedCues) {
    if (!spCtx || !item) return { packet: null, fingerprint: "" };
    const targetCue = {
      id: item.cueId,
      text: item.text,
      start: item.start,
      end: item.end
    };
    const packet = spCtx.buildContextPacket(targetCue, orderedCues || []);
    const fingerprint = packet ? spCtx.buildContextCacheFingerprint(packet) : "";
    return { packet, fingerprint: fingerprint || "" };
  }

  function attachContextToBatchItems(items) {
    const list = Array.isArray(items) ? items : [];
    if (!isContextTranslationEnabled(userSettings)) {
      return list.map((item) => ({
        ...item,
        contextPacket: null,
        contextFingerprint: ""
      }));
    }
    const ordered = currentVideo && spCtx
      ? spCtx.collectOrderedCuesFromVideo(currentVideo)
      : [];
    return list.map((item) => {
      const { packet, fingerprint } = contextPacketForBatchItem(item, ordered);
      return { ...item, contextPacket: packet, contextFingerprint: fingerprint };
    });
  }

  function enrichLineMetaWithContextFingerprint(lineMeta) {
    if (!lineMeta || !isContextTranslationEnabled(userSettings) || !spCtx) return lineMeta;
    const ordered = currentVideo ? spCtx.collectOrderedCuesFromVideo(currentVideo) : [];
    const { fingerprint } = contextPacketForBatchItem(lineMeta, ordered);
    return { ...lineMeta, contextFingerprint: fingerprint };
  }

  function buildTranslateBatchMessage(items, session) {
    const apiKey = userSettings.engine === "gemini" ? userSettings.gemini_key : userSettings.deepl_auth;
    return {
      type: "TRANSLATE_BATCH",
      engine: userSettings.engine,
      apiKey: apiKey,
      apiType: userSettings.deepl_type,
      style: session.style,
      targetLang: "JA",
      modelName: getRequestModelNameForEngine(userSettings),
      texts: items.map((item) => textForTranslation(item, session.style)),
      lineMeta: items.map(lineMetaForTranslation),
      contextTranslationEnabled: isContextTranslationEnabled(userSettings),
      contextPackets: items.map((row) => row.contextPacket || null),
      contextFingerprints: items.map((row) => row.contextFingerprint || ""),
      translationRevision: session.revision,
      diag: batchNeedsDiagMeta(items),
      jobDeadlineMs: batchJobDeadlineMs()
    };
  }

  function rpcFailureUserMessage(response) {
    if (!response) {
      return "翻訳応答がありません（拡張の再接続を試してください）";
    }
    const kind = response.geminiErrorKind;
    const base = response.error || response.message;
    if (kind === "free_tier_limit_zero") {
      return base || "このモデルは Free Tier の割当が 0 のため字幕翻訳に使えません";
    }
    if (kind === "no_eligible_model") {
      return base || "利用可能な翻訳モデルがありません（原文表示を継続）";
    }
    if (kind === "daily_quota") {
      return base || "Gemini API の日次上限に達しました（本日は自動再試行を停止）";
    }
    if (kind === "shared_quota") {
      return base || "Gemini API のプロジェクト上限に達しました";
    }
    if (kind === "auth_failure") {
      return base || "Gemini API キーの認証に失敗しました";
    }
    if (base) return base;
    if (response.status === 429) {
      return "(429) API レート制限";
    }
    return "翻訳結果が空です";
  }

  function batchFailureCooldownMs(response) {
    const now = Date.now();
    if (typeof geminiSendPauseUntil === "number" && geminiSendPauseUntil > now) {
      return geminiSendPauseUntil - now;
    }
    if (response && typeof response.geminiSendPauseUntil === "number" && response.geminiSendPauseUntil > now) {
      return response.geminiSendPauseUntil - now;
    }
    if (response && typeof response.quotaRetryAt === "number" && response.quotaRetryAt > now) {
      return response.quotaRetryAt - now;
    }
    if (response && typeof response.retryAfterMs === "number" && response.retryAfterMs > 0) {
      return response.retryAfterMs;
    }
    return BATCH_FAIL_COOLDOWN_MS.default;
  }

  function noteGeminiSendPauseFromResponse(response) {
    const now = Date.now();
    const candidates = [
      response && response.geminiSendPauseUntil,
      response && response.quotaRetryAt
    ];
    for (const raw of candidates) {
      if (typeof raw === "number" && raw > now) {
        geminiSendPauseUntil = Math.max(geminiSendPauseUntil || 0, raw);
      }
    }
    if (geminiSendPauseUntil > now) {
      scheduleGeminiPaceResume();
    }
  }

  function scheduleGeminiPaceResume() {
    if (geminiPaceResumeTimer) clearTimeout(geminiPaceResumeTimer);
    const remain = geminiSendPauseUntil - Date.now();
    if (remain <= 0) return;
    geminiPaceResumeTimer = setTimeout(() => {
      geminiPaceResumeTimer = null;
      processBatchQueue();
    }, Math.min(remain + 50, 120000));
  }

  function pruneGeminiSendTimestamps(nowMs) {
    const now = typeof nowMs === "number" ? nowMs : Date.now();
    while (geminiSendTimestamps.length > 0 && geminiSendTimestamps[0] < now - 60000) {
      geminiSendTimestamps.shift();
    }
  }

  function geminiMinuteCapReached(nowMs) {
    if ((userSettings && userSettings.engine) !== "gemini") return false;
    const now = typeof nowMs === "number" ? nowMs : Date.now();
    pruneGeminiSendTimestamps(now);
    return geminiSendTimestamps.length >= MAX_GEMINI_SENDS_PER_MINUTE;
  }

  function recordGeminiBatchSend() {
    if ((userSettings && userSettings.engine) !== "gemini") return;
    geminiSendTimestamps.push(Date.now());
    pruneGeminiSendTimestamps();
  }

  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
  }

  function needsGeminiSendPaceWait() {
    return (
      (userSettings && userSettings.engine) === "gemini" &&
      (geminiSendPauseUntil > Date.now() || geminiMinuteCapReached())
    );
  }

  async function awaitGeminiSendPaceGates() {
    if (!needsGeminiSendPaceWait()) return;
    while (geminiSendPauseUntil > Date.now()) {
      await sleepMs(Math.min(500, geminiSendPauseUntil - Date.now()));
    }
    while (geminiMinuteCapReached()) {
      const oldest = geminiSendTimestamps[0];
      const wait = oldest ? Math.max(0, oldest + 60000 - Date.now()) : 500;
      await sleepMs(Math.min(wait, 1500));
    }
  }

  function batchRetryDelayMs(attempt, err) {
    if (spGeminiSendPace) {
      return spGeminiSendPace.delayMsForRetryAttempt(attempt, err);
    }
    const exp = Math.pow(2, attempt) * 1000;
    let apiWait = 0;
    if (err && typeof err.quotaRetryAt === "number") {
      apiWait = Math.max(0, err.quotaRetryAt - Date.now());
    } else if (err && typeof err.retryAfterMs === "number") {
      apiWait = err.retryAfterMs;
    }
    return Math.max(exp, apiWait);
  }

  function shiftNextBatchJob() {
    if (batchQueueUrgent.length > 0) return batchQueueUrgent.shift();
    if (batchQueueFuture.length > 0) return batchQueueFuture.shift();
    return null;
  }

  function pendingBatchQueueLength() {
    return batchQueueUrgent.length + batchQueueFuture.length;
  }

  function maxConcurrentBatchesForSession(session) {
    const engine = (session && session.engine) || (userSettings && userSettings.engine) || "gemini";
    if (engine === "deepl") return 2;
    return MAX_CONCURRENT_BATCHES;
  }

  function markBatchFailureCooldown(items, session, response) {
    const until = Date.now() + batchFailureCooldownMs(response);
    items.forEach((item) => {
      batchFailureCooldownUntil.set(translationInflightKey(item, session.style), until);
    });
  }

  function isBatchCooldownActive(item, style) {
    const key = translationInflightKey(item, style);
    const until = batchFailureCooldownUntil.get(key);
    if (typeof until !== "number") return false;
    if (Date.now() >= until) {
      batchFailureCooldownUntil.delete(key);
      return false;
    }
    return true;
  }

  function logBatchFailureDiag(snapshot, response, err, stage) {
    if (!diagOn()) return;
    console.info("[SouthPark-AI][batch-fail]", {
      stage: stage || err?.failureStage || response?.failureStage || "rpc",
      status: response?.status ?? err?.status ?? null,
      engine: snapshot?.engine ?? null,
      geminiErrorKind: response?.geminiErrorKind ?? err?.geminiErrorKind ?? null,
      deeplErrorKind: response?.deeplErrorKind ?? err?.deeplErrorKind ?? null,
      requestModel: snapshot?.requestModel ?? null,
      responseModel: response?.usedModel || response?.requestedModel || response?.activeModelId || null,
      attemptedModelId: response?.attemptedModelId ?? err?.attemptedModelId ?? null,
      httpSucceeded: response?.httpSucceeded ?? err?.httpSucceeded ?? null,
      responseKind: response?.responseKind ?? err?.responseKind ?? null,
      parseReason: response?.parseReason ?? err?.parseReason ?? null,
      rowIssue: response?.rowIssue ?? err?.rowIssue ?? null,
      geminiHttpSendCount: response?.geminiHttpSendCount ?? err?.geminiHttpSendCount ?? null,
      geminiModelsAttempted: response?.geminiModelsAttempted ?? err?.geminiModelsAttempted ?? null,
      modelSwitchReason: response?.modelSwitchReason ?? null,
      messageHead: clipDiag(err?.message || rpcFailureUserMessage(response))
    });
  }

  function buildBatchAcceptSnapshot(items, session) {
    const message = buildTranslateBatchMessage(items, session);
    return {
      acceptKey: buildBatchAcceptKey(message),
      sessionId: session.id,
      cacheKey: session.cacheKey,
      revision: session.revision,
      style: session.style,
      engine: session.engine,
      model: session.model,
      requestModel: message.modelName,
      path: session.path,
      contextTranslationEnabled: message.contextTranslationEnabled === true
    };
  }

  function snapshotMatchesAcceptContext(snapshot) {
    if (!snapshot || !currentSession) return false;
    if (currentSession.id !== snapshot.sessionId) return false;
    if (currentSession.cacheKey !== snapshot.cacheKey) return false;
    if (currentSession.revision !== snapshot.revision) return false;
    if (currentSession.style !== snapshot.style) return false;
    if (currentSession.engine !== snapshot.engine) return false;
    if (currentSession.model !== snapshot.model) return false;
    if (!!snapshot.contextTranslationEnabled !== isContextTranslationEnabled(userSettings)) return false;
    return isSessionActive({ ...currentSession, id: snapshot.sessionId, cacheKey: snapshot.cacheKey });
  }

  function acceptBatchTranslationResult(snapshot, items, session, response, meta = {}) {
    const acceptKey = snapshot.acceptKey;
    if (acceptedBatchKeys.has(acceptKey)) {
      releaseInflightItems(items, session);
      pendingBatchAccepts.delete(acceptKey);
      return { accepted: false, reason: "duplicate" };
    }
    if (!snapshotMatchesAcceptContext(snapshot)) {
      releaseInflightItems(items, session);
      pendingBatchAccepts.delete(acceptKey);
      return { accepted: false, reason: "context_mismatch" };
    }
    if (meta.error || !response || !response.success) {
      releaseInflightItems(items, session);
      pendingBatchAccepts.delete(acceptKey);
      return { accepted: false, reason: meta.error ? "transport_error" : "api_failure" };
    }

    if (!responseModelMatchesSnapshot(snapshot, response)) {
      releaseInflightItems(items, session);
      pendingBatchAccepts.delete(acceptKey);
      return { accepted: false, reason: "model_mismatch" };
    }

    const results = alignBatchTranslations(items, response);
    if (!results) {
      releaseInflightItems(items, session);
      pendingBatchAccepts.delete(acceptKey);
      return { accepted: false, reason: "keyed_mismatch" };
    }

    const wantDiagMeta = batchNeedsDiagMeta(items);
    if (diagOn()) {
      console.info("[SouthPark-AI][batch-accept]", {
        source: meta.source || "unknown",
        acceptKey: clipDiag(snapshot.acceptKey),
        sessionId: session.id,
        episode: session.path,
        style: session.style,
        cueIds: items.map((row) => row.cueId || null),
        textHead: items.map((row) => clipDiag(row.text)),
        resultCount: results.length
      });
    }

    items.forEach((item, idx) => {
      const beforePost = results[idx];
      const translated = applyCharacterPostprocess(beforePost, item.speaker, {
        maskKenny: false,
        style: session.style
      });
      if (wantDiagMeta && (diagOn() || isDiagCaptureItem(item))) {
        const row = Array.isArray(response.diagLines) ? response.diagLines[idx] : null;
        const diagKey = item.cueId || item.text;
        diagResponses.set(diagKey, {
          model: response.usedModel || null,
          row: row,
          beforePost: beforePost
        });
      }
      storeTranslationResult(item, translated, session.style);
      inFlightTexts.delete(translationInflightKey(item, session.style));
    });

    acceptedBatchKeys.add(acceptKey);
    pendingBatchAccepts.delete(acceptKey);
    scheduleSaveEpisodeCache(session);
    if (currentVideo && isSessionActive(session)) {
      renderActiveSubtitles(currentVideo);
    }
    if (diagOn()) tryEmitDiagForTargetLine(currentVideo);
    return { accepted: true, source: meta.source || "unknown" };
  }

  // 拡張機能コンテキストの死活判定ヘルパー
  function isContextValid() {
    return !!(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id);
  }

  function cleanupAllTimers() {
    if (prefetchPollTimer) {
      clearInterval(prefetchPollTimer);
      prefetchPollTimer = null;
    }
    if (videoPollTimer) {
      clearInterval(videoPollTimer);
      videoPollTimer = null;
    }
    if (saveCacheTimer) {
      clearTimeout(saveCacheTimer);
      saveCacheTimer = null;
    }
  }

  function characterFeaturesEnabled(style) {
    return style === "kotera";
  }

  function usesCueIdCache(style) {
    return spLookup.usesCueIdCache(style);
  }

  function translationCacheEntryMatches(item, entry) {
    if (spBatch && spBatch.translationCacheEntryMatches) {
      return spBatch.translationCacheEntryMatches(item, entry);
    }
    if (!entry || typeof entry !== "object") return false;
    const wantSp = item && item.speaker ? String(item.speaker) : "";
    const gotSp = entry.speaker != null ? String(entry.speaker) : "";
    const wantMs = !!(item && item.multiSpeaker);
    const gotMs = !!entry.multiSpeaker;
    return wantSp === gotSp && wantMs === gotMs;
  }

  function cacheEntryFromItem(item, translated) {
    return {
      orig: item && typeof item.text === "string" ? item.text : "",
      trans: translated,
      speaker: item && item.speaker ? item.speaker : null,
      multiSpeaker: !!(item && item.multiSpeaker),
      start: item && typeof item.start === "number" ? item.start : null,
      end: item && typeof item.end === "number" ? item.end : null,
      cueId: item && item.cueId ? item.cueId : null,
      contextFingerprint: item && item.contextFingerprint != null ? String(item.contextFingerprint) : ""
    };
  }

  function translationInflightKey(item, style) {
    const targetStyle = style || userSettings.style;
    return spLookup.buildTranslationLookupKey(item || {}, targetStyle);
  }

  function cacheEntryMetaMatchesExceptContextFingerprint(item, entry) {
    const mismatch = classifyCacheEntryAgainstItem(item, entry).filter(
      (reason) => reason !== "contextFingerprint"
    );
    return mismatch.length === 0;
  }

  function resolveFollowingPrefixContextReuse(item, cMap) {
    if (!item || !item.cueId || !isContextTranslationEnabled(userSettings)) return null;
    const displayFp = item.contextFingerprint != null ? String(item.contextFingerprint) : "";
    if (!displayFp || !spCtx || typeof spCtx.followingPrefixContextReuseMatch !== "function") {
      return null;
    }
    const map = cMap || translatedCueMap;
    const candidates = [];
    for (const alt of memoryEntriesForCueId(item.cueId)) {
      if (!map.has(alt.key)) continue;
      const entry = alt.entry;
      if (!entry || typeof entry.trans !== "string" || !entry.trans.trim()) continue;
      if (!cacheEntryMetaMatchesExceptContextFingerprint(item, entry)) continue;
      const storedFp = entry.contextFingerprint != null ? String(entry.contextFingerprint) : "";
      const match = spCtx.followingPrefixContextReuseMatch(displayFp, storedFp);
      if (!match || !match.ok) continue;
      candidates.push({
        key: alt.key,
        entry,
        matchedFollowingCount: match.matchedFollowingCount
      });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (b.matchedFollowingCount !== a.matchedFollowingCount) {
        return b.matchedFollowingCount - a.matchedFollowingCount;
      }
      return String(a.key).localeCompare(String(b.key));
    });
    return candidates[0];
  }

  function hasStoredTranslation(item, style) {
    const targetStyle = style || userSettings.style;
    if (!item) return false;
    const key = spLookup.buildTranslationLookupKey(item, targetStyle);
    if (translatedCueMap.has(key)) {
      return translationCacheEntryMatches(item, translatedCueMap.get(key));
    }
    if (translatedMap.has(key)) return true;
    return explainTranslationResolve(item, targetStyle).outcome === "hit";
  }

  function resolveStoredTranslation(item, style, textMap, cueMap) {
    const explained = explainTranslationResolve(item, style, textMap, cueMap);
    return explained && explained.outcome === "hit" ? explained.trans : null;
  }

  function lookupKeySnapshot(item, style) {
    if (!item) return null;
    return spLookup.buildTranslationLookupKey(item, style || userSettings.style);
  }

  function memoryEntriesForCueId(cueId) {
    if (!cueId || typeof cueId !== "string") return [];
    const sep = spLookup.FIELD_SEP || "\x1e";
    const needle = `${sep}${cueId}${sep}`;
    const hits = [];
    for (const [key, entry] of translatedCueMap.entries()) {
      if (!key.startsWith(`cue${sep}`) || !key.includes(needle)) continue;
      hits.push({ key, entry });
    }
    return hits;
  }

  function classifyCacheEntryAgainstItem(item, entry) {
    if (!item || !entry || typeof entry !== "object") return ["no_entry"];
    const reasons = [];
    const wantSp = item.speaker ? String(item.speaker) : "";
    const gotSp = entry.speaker != null ? String(entry.speaker) : "";
    if (wantSp !== gotSp) reasons.push("speaker");
    const wantMs = !!item.multiSpeaker;
    const gotMs = !!entry.multiSpeaker;
    if (wantMs !== gotMs) reasons.push("multiSpeaker");
    const wantText = typeof item.text === "string" ? item.text : "";
    const gotText = typeof entry.orig === "string" ? entry.orig : "";
    if (wantText && wantText !== gotText) reasons.push("orig");
    if (typeof item.start === "number" && typeof entry.start === "number" && item.start !== entry.start) {
      reasons.push("start");
    }
    if (typeof item.end === "number" && typeof entry.end === "number" && item.end !== entry.end) {
      reasons.push("end");
    }
    const wantCtx = item.contextFingerprint != null ? String(item.contextFingerprint) : "";
    const gotCtx = entry.contextFingerprint != null ? String(entry.contextFingerprint) : "";
    if (wantCtx !== gotCtx) reasons.push("contextFingerprint");
    return reasons;
  }

  /**
   * resolve 判定の分類（診断・テスト用。訳文全文は含めない）
   * @returns {{ outcome: string, lookupKey: string, trans?: string, mismatch?: string[], sameCueIdInMemory?: number }}
   */
  function explainTranslationResolve(item, style, textMap, cueMap) {
    const targetStyle = style || userSettings.style;
    const tMap = textMap || translatedMap;
    const cMap = cueMap || translatedCueMap;
    const base = {
      lookupKey: clipDiag(lookupKeySnapshot(item, targetStyle)),
      cueId: item && item.cueId ? item.cueId : null,
      outcome: "no_entry",
      memoryCueMapHit: false,
      memoryTextMapHit: false,
      sameCueIdInMemory: item && item.cueId ? memoryEntriesForCueId(item.cueId).length : 0
    };
    if (!item) return base;
    const key = lookupKeySnapshot(item, targetStyle);
    if (cMap.has(key)) {
      base.memoryCueMapHit = true;
      const entry = cMap.get(key);
      const trans = entry && typeof entry.trans === "string" ? entry.trans : "";
      if (!trans.trim()) {
        return { ...base, outcome: "invalid_trans" };
      }
      const mismatch = classifyCacheEntryAgainstItem(item, entry);
      if (mismatch.length > 0) {
        const origOnly = mismatch.length === 1 && mismatch[0] === "orig";
        return {
          ...base,
          outcome: origOnly ? "orig_mismatch" : "meta_mismatch",
          mismatch
        };
      }
      return { ...base, outcome: "hit", trans };
    }
    if (tMap.has(key) && typeof tMap.get(key) === "string") {
      base.memoryTextMapHit = true;
      const trans = tMap.get(key);
      if (!trans.trim()) {
        return { ...base, outcome: "invalid_trans" };
      }
      return { ...base, outcome: "hit", trans };
    }
    const prefixReuse = resolveFollowingPrefixContextReuse(item, cMap);
    if (prefixReuse && prefixReuse.entry) {
      const trans = prefixReuse.entry.trans.trim();
      if (trans) {
        return {
          ...base,
          outcome: "hit",
          trans,
          reuseKind: "following_prefix",
          reuseLookupKey: clipDiag(prefixReuse.key),
          matchedFollowingCount: prefixReuse.matchedFollowingCount
        };
      }
    }
    if (base.sameCueIdInMemory > 0) {
      const alt = memoryEntriesForCueId(item.cueId)[0];
      if (alt && alt.entry) {
        const mismatch = classifyCacheEntryAgainstItem(item, alt.entry);
        if (mismatch.length > 0) {
          base.altKeyOutcome = mismatch.includes("orig") ? "orig_mismatch" : "meta_mismatch";
          base.altKeyMismatch = mismatch;
          base.altLookupKey = clipDiag(alt.key);
        } else {
          base.altKeyOutcome = "hit_alt_key";
          base.altLookupKey = clipDiag(alt.key);
        }
      }
    }
    return base;
  }

  function pipelineFlagsForItem(item, style) {
    const targetStyle = style || userSettings.style;
    let pendingBatch = false;
    if (item && item.cueId) {
      for (const pending of pendingBatchAccepts.values()) {
        if (!pending || !Array.isArray(pending.items)) continue;
        if (pending.items.some((row) => row && row.cueId === item.cueId)) {
          pendingBatch = true;
          break;
        }
      }
    }
    return {
      inflight: !!(item && inFlightTexts.has(translationInflightKey(item, targetStyle))),
      cooldown: !!(item && isBatchCooldownActive(item, targetStyle)),
      pendingBatch
    };
  }

  async function episodeStorageHasLookupKey(session, lookupKey) {
    if (!isContextValid() || !session || !lookupKey) return null;
    try {
      const storageKey = session.cacheKey;
      const data = await chrome.storage.local.get(storageKey);
      const payload = data && data[storageKey];
      if (!payload || typeof payload !== "object") return false;
      if (payload.lines && typeof payload.lines === "object") {
        return Object.prototype.hasOwnProperty.call(payload.lines, lookupKey);
      }
      return false;
    } catch (_e) {
      return null;
    }
  }

  function untranslatedDiagDedupeKey(item) {
    if (!item || typeof item !== "object") return "";
    if (item.cueId) return `id:${item.cueId}`;
    const st = typeof item.start === "number" ? item.start : "u";
    const txt = typeof item.cacheText === "string" ? item.cacheText.slice(0, 64) : "";
    return `slot:${st}:${txt}`;
  }

  function lineMetaFromDisplayItem(item) {
    return {
      text: item.cacheText,
      cueId: item.cueId,
      speaker: item.speaker,
      multiSpeaker: item.multiSpeaker,
      start: item.start,
      end: item.end,
      contextFingerprint: item.contextFingerprint || ""
    };
  }

  const UNTRANSLATED_REASON_KEY_MISMATCH = "キー不一致（同一cueIdで別キーに保存あり）";
  const DIAG_FP_DIFF_CONTEXT = 24;

  function diagFirstStringDiff(displayValue, storedValue, contextLen = DIAG_FP_DIFF_CONTEXT) {
    const sa = displayValue == null ? "" : String(displayValue);
    const sb = storedValue == null ? "" : String(storedValue);
    if (sa === sb) {
      return { equal: true, firstDiffIndex: -1, displayLen: sa.length, storedLen: sb.length };
    }
    const max = Math.max(sa.length, sb.length);
    let i = 0;
    for (; i < max; i++) {
      if (sa[i] !== sb[i]) break;
    }
    const from = Math.max(0, i - contextLen);
    return {
      equal: false,
      firstDiffIndex: i,
      displayLen: sa.length,
      storedLen: sb.length,
      displayAround: sa.slice(from, i + contextLen),
      storedAround: sb.slice(from, i + contextLen),
      aroundStartIndex: from
    };
  }

  function parseContextCacheFingerprint(fp) {
    const s = fp == null ? "" : String(fp);
    if (!s.startsWith("ctxp")) return null;
    const firstColon = s.indexOf(":");
    const secondColon = s.indexOf(":", firstColon + 1);
    if (firstColon < 0 || secondColon < 0) return null;
    const planRevision = s.slice(0, firstColon);
    const targetCueId = s.slice(firstColon + 1, secondColon);
    const ctx = s.slice(secondColon + 1);
    const segments = ctx
      ? ctx.split("|").filter(Boolean).map((part) => {
        const ci = part.lastIndexOf(":");
        if (ci <= 0) return { cueId: part, role: "", raw: part };
        return {
          cueId: part.slice(0, ci),
          role: part.slice(ci + 1),
          raw: part
        };
      })
      : [];
    return { planRevision, targetCueId, segments };
  }

  function roleCountsForFingerprintSegments(segments) {
    const counts = { prior: 0, following: 0, anaphora_hint: 0, other: 0 };
    if (!Array.isArray(segments)) return counts;
    for (const row of segments) {
      const role = row && row.role ? String(row.role) : "";
      if (role === "prior") counts.prior++;
      else if (role === "following") counts.following++;
      else if (role === "anaphora_hint") counts.anaphora_hint++;
      else counts.other++;
    }
    return counts;
  }

  function diagFingerprintComponentDiff(displayFp, storedFp) {
    const pa = parseContextCacheFingerprint(displayFp);
    const pb = parseContextCacheFingerprint(storedFp);
    if (!pa || !pb) {
      return { parseable: false, differingParts: [] };
    }
    const differingParts = [];
    if (pa.planRevision !== pb.planRevision) {
      differingParts.push({
        part: "planRevision",
        display: pa.planRevision,
        stored: pb.planRevision
      });
    }
    if (pa.targetCueId !== pb.targetCueId) {
      differingParts.push({
        part: "targetCueId",
        display: pa.targetCueId,
        stored: pb.targetCueId
      });
    }
    const keyOf = (row) => `${row.cueId}:${row.role}`;
    const mapA = new Map(pa.segments.map((row) => [keyOf(row), row]));
    const mapB = new Map(pb.segments.map((row) => [keyOf(row), row]));
    const onlyInDisplay = pa.segments.filter((row) => !mapB.has(keyOf(row)));
    const onlyInStored = pb.segments.filter((row) => !mapA.has(keyOf(row)));
    if (onlyInDisplay.length) {
      differingParts.push({ part: "onlyInDisplay", segments: onlyInDisplay });
    }
    if (onlyInStored.length) {
      differingParts.push({ part: "onlyInStored", segments: onlyInStored });
    }
    const countsA = roleCountsForFingerprintSegments(pa.segments);
    const countsB = roleCountsForFingerprintSegments(pb.segments);
    for (const role of ["prior", "following", "anaphora_hint", "other"]) {
      if (countsA[role] !== countsB[role]) {
        differingParts.push({
          part: "roleCount",
          role,
          display: countsA[role],
          stored: countsB[role]
        });
      }
    }
    return {
      parseable: true,
      displaySegmentCount: pa.segments.length,
      storedSegmentCount: pb.segments.length,
      differingParts
    };
  }

  function summarizeStoredAltKeys(storedAlt, lookupKeyFull) {
    const keys = (storedAlt || []).map((row) => row.altLookupKey);
    const unique = new Set(keys);
    const duplicateAltKeys = keys.length > unique.size;
    return {
      altCount: keys.length,
      uniqueAltKeyCount: unique.size,
      duplicateAltKeys,
      storedAltKeyRelation: duplicateAltKeys ? "has_duplicate_alt_keys" : "all_unique_alt_keys",
      lookupKeyEqualsAnyAlt: keys.some((key) => key === lookupKeyFull)
    };
  }

  function untranslatedReasonLabel(explained, pipeline) {
    if (!explained || typeof explained !== "object") return "不明";
    const outcome = explained.outcome;
    if (outcome === "invalid_trans") return "訳が空";
    if (outcome === "orig_mismatch") return "原文不一致";
    if (outcome === "meta_mismatch") return "メタ不一致";
    if (outcome === "no_entry") {
      if (pipeline && pipeline.inflight) return "送信中";
      if (pipeline && pipeline.pendingBatch) return "応答待ち";
      if (pipeline && pipeline.cooldown) return "冷却中";
      if (explained.sameCueIdInMemory > 0 && explained.altLookupKey) {
        return UNTRANSLATED_REASON_KEY_MISMATCH;
      }
      return "保存エントリなし";
    }
    return "不明";
  }

  function storedAltDiagRowsForCue(lineMeta, lookupKeyFull, maxRows = 3) {
    if (!lineMeta || !lineMeta.cueId) return [];
    const displayFp = lineMeta.contextFingerprint != null ? String(lineMeta.contextFingerprint) : "";
    const alts = memoryEntriesForCueId(lineMeta.cueId).slice(0, maxRows);
    let priorAltKey = null;
    return alts.map((alt) => {
      const altKeyFull = alt.key;
      const sameLookupKeyAsNow = altKeyFull === lookupKeyFull;
      const duplicateOfPriorAltKey = priorAltKey !== null && altKeyFull === priorAltKey;
      priorAltKey = altKeyFull;
      const entryFp = alt.entry && alt.entry.contextFingerprint != null
        ? String(alt.entry.contextFingerprint)
        : "";
      return {
        altLookupKey: altKeyFull,
        sameLookupKeyAsNow,
        altKeyRelation: sameLookupKeyAsNow ? "same_key" : "different_key",
        duplicateOfPriorAltKey,
        entryStart: alt.entry && typeof alt.entry.start === "number" ? alt.entry.start : null,
        entryEnd: alt.entry && typeof alt.entry.end === "number" ? alt.entry.end : null,
        entryOrigHead: clipDiag(alt.entry && alt.entry.orig),
        entryContextFingerprint: entryFp,
        contextFingerprintDiff: diagFirstStringDiff(displayFp, entryFp),
        contextFingerprintComponents: diagFingerprintComponentDiff(displayFp, entryFp),
        altKeyMismatch: classifyCacheEntryAgainstItem(lineMeta, alt.entry)
      };
    });
  }

  function keyMismatchUntranslatedDiagFields(lineMeta, explained) {
    const lookupKeyFull = lookupKeySnapshot(lineMeta, userSettings.style);
    const displayFp = lineMeta.contextFingerprint != null ? String(lineMeta.contextFingerprint) : "";
    const storedAlt = storedAltDiagRowsForCue(lineMeta, lookupKeyFull, 3);
    return {
      lookupKeyNow: lookupKeyFull,
      storedAltKeySummary: summarizeStoredAltKeys(storedAlt, lookupKeyFull),
      display: {
        start: lineMeta.start,
        end: lineMeta.end,
        speaker: lineMeta.speaker || null,
        multiSpeaker: !!lineMeta.multiSpeaker,
        textHead: clipDiag(lineMeta.text),
        contextFingerprint: displayFp
      },
      storedAlt,
      context_translation_enabled: isContextTranslationEnabled(userSettings),
      style: userSettings.style || null
    };
  }

  function recordUntranslatedVisibleDiag(video, visibleItems) {
    if (!diagOn() || !visibleItems || !Array.isArray(visibleItems)) return;
    const episode = (currentSession && currentSession.path) || currentPath || "";
    if (!episode) return;
    let store = untranslatedDiagByEpisode.get(episode);
    if (!store) {
      store = new Map();
      untranslatedDiagByEpisode.set(episode, store);
    }
    const t = video && typeof video.currentTime === "number"
      ? Math.round(video.currentTime * 100) / 100
      : null;
    for (const item of visibleItems) {
      if (!item || item.isTranslated) continue;
      const explained = explainTranslationResolve(
        lineMetaFromDisplayItem(item),
        userSettings.style
      );
      if (explained.outcome === "hit") continue;
      const dedupe = untranslatedDiagDedupeKey(item);
      if (!dedupe || store.has(dedupe)) continue;
      const lineMeta = lineMetaFromDisplayItem(item);
      const pipeline = pipelineFlagsForItem(lineMeta, userSettings.style);
      const reason = untranslatedReasonLabel(explained, pipeline);
      const row = {
        episode,
        currentTime: t,
        cueId: item.cueId || null,
        orig: clipDiag(item.orig),
        reason,
        resolveOutcome: explained.outcome
      };
      if (reason === UNTRANSLATED_REASON_KEY_MISMATCH) {
        Object.assign(row, keyMismatchUntranslatedDiagFields(lineMeta, explained));
      }
      store.set(dedupe, row);
    }
  }

  function spUntranslatedReport(episodePath) {
    const episode = episodePath || (currentSession && currentSession.path) || currentPath || "";
    const store = episode ? untranslatedDiagByEpisode.get(episode) : null;
    const items = store
      ? [...store.values()].sort((a, b) => {
        const at = typeof a.currentTime === "number" ? a.currentTime : 0;
        const bt = typeof b.currentTime === "number" ? b.currentTime : 0;
        return at - bt;
      })
      : [];
    const report = { episode, count: items.length, items };
    console.info("[SouthPark-AI][untranslated-report]", report);
    return report;
  }

  function maybeLogResolveProbe(lineMeta) {
    if (!diagOn() || !lineMeta || !lineMeta.cueId) return;
    if (!RESOLVE_PROBE_CUE_IDS.has(lineMeta.cueId)) return;
    if (resolveProbeLogged.has(lineMeta.cueId)) return;
    resolveProbeLogged.add(lineMeta.cueId);
    const report = explainTranslationResolve(lineMeta, userSettings.style);
    const pipeline = pipelineFlagsForItem(lineMeta, userSettings.style);
    console.info("[SouthPark-AI][resolve-probe]", {
      cueId: lineMeta.cueId,
      time: typeof lineMeta.start === "number" ? Math.round(lineMeta.start * 10) / 10 : null,
      textHead: clipDiag(lineMeta.text),
      ...report,
      pipeline
    });
    const fullKey = lookupKeySnapshot(lineMeta, userSettings.style);
    if (currentSession && fullKey) {
      episodeStorageHasLookupKey(currentSession, fullKey).then((inStorage) => {
        if (inStorage === null) return;
        console.info("[SouthPark-AI][resolve-probe-storage]", {
          cueId: lineMeta.cueId,
          lookupKey: clipDiag(fullKey),
          inEpisodeStorage: inStorage,
          inMemoryCueMap: !!report.memoryCueMapHit
        });
      });
    }
  }

  function storeTranslationResult(item, translated, style) {
    const targetStyle = style || userSettings.style;
    const key = spLookup.buildTranslationLookupKey(item, targetStyle);
    translatedCueMap.set(key, cacheEntryFromItem(item, translated));
  }

  function ensureBatchRequestIds(items, session) {
    if (spBatch && spBatch.ensureBatchItemsHaveRequestIds) {
      return spBatch.ensureBatchItemsHaveRequestIds(items, session);
    }
    return items;
  }

  function alignBatchTranslations(items, response) {
    if (!spBatch || !spBatch.alignItemsToKeyedTranslations) return null;
    if (Array.isArray(response)) return null;
    const payload = response && typeof response === "object"
      ? response
      : null;
    if (!payload || (!payload.translationsKeyed && Array.isArray(payload.translations))) {
      return null;
    }
    const aligned = spBatch.alignItemsToKeyedTranslations(items, payload);
    if (!aligned.ok) return null;
    return aligned.translations;
  }

  function createDefaultUserSettings() {
    return {
      engine: "gemini",
      gemini_key: "",
      deepl_auth: "",
      deepl_type: "free",
      style: "simple",
      display_mode: "japanese_only",
      font_size: "medium",
      show_notifications: false,
      mask_kenny_mumble: true,
      context_translation_enabled: false
    };
  }

  // 設定キャッシュ。mask_kenny_mumble の未設定時だけ初期値ON。保存済みの false は上書きしない。
  let userSettings = createDefaultUserSettings();

  function applyStoredSettings(data) {
    if (!data || typeof data !== "object") return userSettings;
    const stored = {};
    for (const [key, value] of Object.entries(data)) {
      if (key === "sp_diag") continue;
      if (value !== undefined) stored[key] = value;
    }
    userSettings = { ...userSettings, ...stored };
    return userSettings;
  }

  /**
   * エピソードセッション生成
   */
  function createEpisodeSession(path, style, settingsSnapshot) {
    const settings = settingsSnapshot || userSettings;
    const episodeStyle = style || settings.style;
    const engine = settings.engine || "gemini";
    const model = spCache.modelTokenForCache(settings);
    const revision = spCache.TRANSLATION_REVISION;
    currentSessionId++;
    return {
      id: currentSessionId,
      path: path,
      style: episodeStyle,
      engine,
      model,
      revision,
      cacheKey: spCache.getEpisodeCacheKeyFromSettings(path, episodeStyle, settings, revision),
      contextTranslationEnabled: isContextTranslationEnabled(settings),
      cancelled: false
    };
  }

  /**
   * セッションが現在有効（未破棄・最新）か判定
   */
  function isSessionActive(session) {
    if (!session || session.cancelled || !currentSession || currentSession.id !== session.id) {
      return false;
    }
    if (session.revision !== spCache.TRANSLATION_REVISION) return false;
    if (session.cacheKey !== currentSession.cacheKey) return false;
    return true;
  }

  /**
   * エンジン等のキャッシュ文脈変更時：新 cacheKey 用にメモリ map を空にし別バケットを読み込む。
   */
  function rebindEpisodeCacheContext() {
    if (!currentSession) return;
    if (saveCacheTimer) {
      clearTimeout(saveCacheTimer);
      saveCacheTimer = null;
    }
    const settings = userSettings;
    currentSession.engine = settings.engine || "gemini";
    currentSession.model = spCache.modelTokenForCache(settings);
    currentSession.style = settings.style || currentSession.style;
    currentSession.cacheKey = spCache.getEpisodeCacheKeyFromSettings(
      currentSession.path,
      currentSession.style,
      settings,
      currentSession.revision
    );
    currentSession.contextTranslationEnabled = isContextTranslationEnabled(settings);
    translatedMap.clear();
    translatedCueMap.clear();
    acceptedBatchKeys.clear();
    pendingBatchAccepts.clear();
    isCacheLoaded = false;
    loadEpisodeCache(currentSession);
  }

  /**
   * エピソード切り替え（世代更新、旧ワーカー無効化、キューリセット）
   */
  function switchEpisodeSession(newPath, newStyle) {
    if (currentSession) {
      currentSession.cancelled = true;
    }
    currentSession = createEpisodeSession(newPath, newStyle);
    currentPath = newPath;
    translatedMap.clear();
    translatedCueMap.clear();
    inFlightTexts.clear();
    batchQueueUrgent = [];
    batchQueueFuture = [];
    isCacheLoaded = false;
    loadEpisodeCache(currentSession);
    return currentSession;
  }

  function getEpisodeCacheKey(path, style, settings) {
    const targetPath = path || currentPath;
    const targetStyle = style || (settings && settings.style) || userSettings.style;
    const snapshot = settings || userSettings;
    return spCache.getEpisodeCacheKeyFromSettings(targetPath, targetStyle, snapshot, spCache.TRANSLATION_REVISION);
  }

  function serializeEpisodeCache(session) {
    void session;
    const lines = {};
    for (const [storageKey, entry] of translatedCueMap.entries()) {
      lines[storageKey] = entry;
    }
    return { __format: CUE_CACHE_FORMAT, lines };
  }

  function importEpisodeCachePayload(session, payload) {
    if (!payload || typeof payload !== "object") return 0;
    if (!spCache.cachePayloadMatchesSession(payload, session)) {
      return 0;
    }
    const skipKeys = new Set(spCache.cachePayloadEntryKeys());
    let count = 0;
    if (payload.__format === CUE_CACHE_FORMAT && payload.lines && typeof payload.lines === "object") {
      for (const [storageKey, entry] of Object.entries(payload.lines)) {
        if (!entry || typeof entry !== "object") continue;
        const trans = typeof entry.trans === "string" ? entry.trans : null;
        if (!trans || translatedCueMap.has(storageKey)) continue;
        translatedCueMap.set(storageKey, entry);
        count++;
        if (diagOn()) diagCacheKeys.add(entry.orig || storageKey);
      }
      return count;
    }
    if (payload.__format === "cue_v1" && payload.lines && typeof payload.lines === "object") {
      for (const [cueId, entry] of Object.entries(payload.lines)) {
        if (!entry || typeof entry !== "object") continue;
        const trans = typeof entry.trans === "string" ? entry.trans : null;
        const orig = typeof entry.orig === "string" ? entry.orig : "";
        if (!trans) continue;
        const item = {
          cueId,
          text: orig,
          speaker: entry.speaker || null,
          multiSpeaker: !!entry.multiSpeaker,
          start: typeof entry.start === "number" ? entry.start : null,
          end: typeof entry.end === "number" ? entry.end : null
        };
        const storageKey = spLookup.buildTranslationLookupKey(item, session.style);
        if (translatedCueMap.has(storageKey)) continue;
        translatedCueMap.set(storageKey, { ...entry, orig, trans, cueId });
        count++;
        if (diagOn()) diagCacheKeys.add(orig || cueId);
      }
      return count;
    }
    for (const [storageKey, trans] of Object.entries(payload)) {
      if (skipKeys.has(storageKey)) continue;
      if (typeof trans !== "string" || translatedCueMap.has(storageKey)) continue;
      if (!spLookup.isCompositeCacheKey(storageKey)) continue;
      const parsedOrig = spBatch && spBatch.parseOrigFromStorageKey
        ? spBatch.parseOrigFromStorageKey(storageKey)
        : null;
      if (!parsedOrig) continue;
      translatedCueMap.set(storageKey, {
        orig: parsedOrig,
        trans,
        speaker: null,
        multiSpeaker: false,
        start: null,
        end: null,
        cueId: null
      });
      count++;
      if (diagOn()) diagCacheKeys.add(parsedOrig);
    }
    return count;
  }

  /**
   * エピソードキャッシュの読み込み（新規翻訳を失わないマージ）
   */
  async function loadEpisodeCache(session) {
    if (!isContextValid() || !isSessionActive(session)) return;
    try {
      const key = session.cacheKey;
      const data = await chrome.storage.local.get(key);
      if (!isSessionActive(session)) {
        return; // 読み込み中に世代が古くなった場合は破棄
      }
      if (data && data[key] && typeof data[key] === "object") {
        const loaded = importEpisodeCachePayload(session, data[key]);
        console.log(`[SouthPark-AI] Loaded ${loaded} cached lines for session #${session.id}`);
      }
    } catch (e) {
      console.warn("[SouthPark-AI] Cache load warning:", e);
    } finally {
      if (isSessionActive(session)) {
        isCacheLoaded = true;
        renderActiveSubtitles(currentVideo);
      }
    }
  }

  // エピソードキャッシュの保存（セッション確定キー・マージ保存）
  let saveCacheTimer = null;
  function scheduleSaveEpisodeCache(session) {
    if (!session || !isSessionActive(session)) return;
    if (saveCacheTimer) clearTimeout(saveCacheTimer);

    const saveCtx = {
      sessionId: session.id,
      cacheKey: session.cacheKey,
      revision: session.revision,
      engine: session.engine,
      model: session.model,
      style: session.style,
      path: session.path
    };

    saveCacheTimer = setTimeout(async () => {
      const hasEntries = translatedCueMap.size > 0;
      if (!isContextValid() || !hasEntries) return;
      if (
        !currentSession ||
        currentSession.id !== saveCtx.sessionId ||
        currentSession.cacheKey !== saveCtx.cacheKey ||
        currentSession.revision !== saveCtx.revision ||
        currentSession.style !== saveCtx.style
      ) {
        return;
      }
      const sessionForSave = currentSession;
      try {
        const key = saveCtx.cacheKey;
        const existingData = await chrome.storage.local.get(key);
        if (
          !currentSession ||
          currentSession.id !== saveCtx.sessionId ||
          currentSession.cacheKey !== saveCtx.cacheKey
        ) {
          return;
        }

        const existing = (existingData && existingData[key] && typeof existingData[key] === "object")
          ? existingData[key]
          : {};
        const existingCompatible = spCache.cachePayloadMatchesSession(existing, sessionForSave);
        let merged = serializeEpisodeCache(sessionForSave);
        const prevLines = existingCompatible && existing.__format === CUE_CACHE_FORMAT && existing.lines
          ? existing.lines
          : {};
        merged = {
          __format: CUE_CACHE_FORMAT,
          lines: { ...prevLines, ...merged.lines }
        };
        merged = spCache.attachCacheMetadata(merged, sessionForSave);
        await chrome.storage.local.set({ [key]: merged });
      } catch (e) {
        console.warn("[SouthPark-AI] Cache save warning:", e);
      }
    }, 1000);
    if (saveCacheTimer && typeof saveCacheTimer.unref === "function") {
      saveCacheTimer.unref();
    }
  }

  /**
   * タイムアウト付き background メッセージ送信
   * RPC 待ちは timeoutMs で打ち切るが、確定後に届く応答は onLateDelivery へ渡す（捨てない）
   */
  function sendMessageWithTimeout(message, timeoutMs = REQUEST_TIMEOUT_MS, onLateDelivery) {
    return new Promise((resolve, reject) => {
      let rpcSettled = false;
      let timerId = null;
      let promiseSettled = false;

      const finishRpc = (fn, val) => {
        if (rpcSettled) return;
        rpcSettled = true;
        if (timerId) {
          clearTimeout(timerId);
          timerId = null;
        }
        fn(val);
      };

      const deliverLate = (response, err) => {
        if (typeof onLateDelivery !== "function") return;
        if (err) {
          onLateDelivery(null, err);
        } else {
          onLateDelivery(response, null);
        }
      };

      const handleMessageResult = (response, err, isLate) => {
        if (isLate) {
          deliverLate(response, err);
          return;
        }
        if (err) {
          finishRpc(reject, err);
        } else {
          finishRpc(resolve, response);
        }
      };

      if (timeoutMs > 0) {
        let isSync = true;
        timerId = setTimeout(() => {
          if (isSync) {
            return;
          }
          finishRpc(reject, new Error(`Request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        isSync = false;
      }

      try {
        const ret = chrome.runtime.sendMessage(message, (response) => {
          const lastError = chrome.runtime.lastError;
          const err = lastError ? new Error(lastError.message || "Runtime error") : null;
          handleMessageResult(response, err, rpcSettled);
        });
        if (ret && typeof ret.then === "function") {
          ret.then(
            (response) => {
              if (promiseSettled) {
                deliverLate(response, null);
                return;
              }
              promiseSettled = true;
              if (rpcSettled) {
                deliverLate(response, null);
              } else {
                finishRpc(resolve, response);
              }
            },
            (err) => {
              if (promiseSettled) {
                deliverLate(null, err);
                return;
              }
              promiseSettled = true;
              if (rpcSettled) {
                deliverLate(null, err);
              } else {
                finishRpc(reject, err);
              }
            }
          );
        }
      } catch (err) {
        finishRpc(reject, err);
      }
    });
  }

  /**
   * バッチをキューに追加して処理開始
   */
  function enqueueBatch(items, session, priority) {
    const normalized = Array.isArray(items) ? items.map(normalizeBatchItem) : [];
    if (normalized.length === 0 || !isSessionActive(session)) return;
    normalized.forEach(item => inFlightTexts.add(translationInflightKey(item, session.style)));
    const job = { items: normalized, session };
    const urgent = priority !== "future";
    if (urgent) {
      batchQueueUrgent.push(job);
    } else {
      batchQueueFuture.push(job);
    }
    processBatchQueue();
  }

  /**
   * キューから並列数上限内で順次バッチを実行
   * 旧ワーカー終了時にも新ワーカーの実行状態を解除しない
   */
  function processBatchQueue() {
    const maxConcurrent = maxConcurrentBatchesForSession(currentSession);
    while (activeBatchCount < maxConcurrent && (batchQueueUrgent.length > 0 || batchQueueFuture.length > 0)) {
      if ((userSettings && userSettings.engine) === "gemini" && geminiSendPauseUntil > Date.now()) {
        scheduleGeminiPaceResume();
        break;
      }
      const item = shiftNextBatchJob();
      if (!item) break;
      if (!isSessionActive(item.session)) {
        item.items.forEach((t) => inFlightTexts.delete(translationInflightKey(t, item.session.style)));
        continue;
      }
      activeBatchCount++;
      executeBatchWithRetry(item.items, item.session, 0)
        .finally(() => {
          activeBatchCount = Math.max(0, activeBatchCount - 1);
          processBatchQueue();
        });
    }
  }

  /**
   * 再試行分類付きバッチ翻訳実行
   */
  function releaseInflightItems(items, session) {
    items.forEach((item) => inFlightTexts.delete(translationInflightKey(item, session.style)));
  }

  async function executeBatchWithRetry(items, session, attempt = 0) {
    items = Array.isArray(items) ? items.map(normalizeBatchItem) : [];
    items = attachContextToBatchItems(items);
    items = ensureBatchRequestIds(items, session);
    if (items.length === 0 || !isSessionActive(session)) {
      releaseInflightItems(items, session);
      return;
    }

    if (items.length > MAX_LINES_PER_TRANSLATE_RPC) {
      for (let i = 0; i < items.length; i += MAX_LINES_PER_TRANSLATE_RPC) {
        const slice = items.slice(i, i + MAX_LINES_PER_TRANSLATE_RPC);
        await executeBatchWithRetry(slice, session, attempt);
        if (!isSessionActive(session)) return;
      }
      return;
    }

    if (!isContextValid()) {
      cleanupAllTimers();
      releaseInflightItems(items, session);
      return;
    }

    if (isGeminiTranslationHalted()) {
      releaseInflightItems(items, session);
      return;
    }

    const apiKey = userSettings.engine === "gemini" ? userSettings.gemini_key : userSettings.deepl_auth;
    if (!apiKey) {
      if (isSessionActive(session)) {
        showStatusBadge("APIキーが未設定です。拡張機能アイコンから保存してください", false, 7000, true);
      }
      releaseInflightItems(items, session);
      return;
    }

    if (userSettings.show_notifications && isSessionActive(session)) {
      showStatusBadge(`翻訳中 (${items.length}行)...`, true, 2000);
    }

    const snapshot = buildBatchAcceptSnapshot(items, session);
    if (acceptedBatchKeys.has(snapshot.acceptKey)) {
      releaseInflightItems(items, session);
      return;
    }
    pendingBatchAccepts.set(snapshot.acceptKey, { snapshot, items, session });

    const onLateBatchDelivery = (response, lateErr) => {
      const pending = pendingBatchAccepts.get(snapshot.acceptKey);
      if (!pending) return;
      acceptBatchTranslationResult(
        snapshot,
        items,
        session,
        response,
        { source: "late", error: lateErr }
      );
      if (userSettings.show_notifications && isSessionActive(session) && !lateErr && response?.success) {
        showStatusBadge("翻訳完了（遅延回収）", false, 1500);
      }
    };

    try {
      if (needsGeminiSendPaceWait()) {
        await awaitGeminiSendPaceGates();
      }
      if (!isSessionActive(session)) {
        releaseInflightItems(items, session);
        return;
      }
      const rpcMessage = buildTranslateBatchMessage(items, session);
      const response = await sendMessageWithTimeout(
        rpcMessage,
        batchRequestTimeoutMs(items.length),
        onLateBatchDelivery
      );
      if (userSettings.engine === "gemini") {
        recordGeminiBatchSend();
      }

      if (!isSessionActive(session)) {
        releaseInflightItems(items, session);
        pendingBatchAccepts.delete(snapshot.acceptKey);
        return;
      }

      if (!response || !response.success) {
        noteGeminiSendPauseFromResponse(response || {});
        markBatchFailureCooldown(items, session, response || {});
        const errorMsg = rpcFailureUserMessage(response);
        const err = new Error(errorMsg);
        err.isRetryable = response?.isRetryable === true;
        err.status = response?.status;
        err.geminiErrorKind = response?.geminiErrorKind;
        err.failureStage = response?.failureStage || "rpc_failure";
        logBatchFailureDiag(snapshot, response, err, "rpc_failure");
        throw err;
      }

      if (
        items.length > 0 &&
        (!Array.isArray(response.translationsKeyed) || response.translationsKeyed.length === 0)
      ) {
        const emptyFail = {
          success: false,
          isRetryable: true,
          geminiErrorKind: "empty_keyed_payload",
          failureStage: "empty_keyed_payload",
          status: response.status,
          activeModelId: response.usedModel || response.activeModelId,
          error: "成功応答ですが keyed 訳文がありません"
        };
        markBatchFailureCooldown(items, session, emptyFail);
        const err = new Error(emptyFail.error);
        err.isRetryable = true;
        err.geminiErrorKind = emptyFail.geminiErrorKind;
        err.failureStage = emptyFail.failureStage;
        logBatchFailureDiag(snapshot, emptyFail, err, emptyFail.failureStage);
        throw err;
      }

      const acceptResult = acceptBatchTranslationResult(snapshot, items, session, response, { source: "rpc" });
      if (!acceptResult.accepted) {
        if (acceptResult.reason !== "duplicate") {
          const rejectPayload = {
            success: false,
            isRetryable: acceptResult.reason !== "model_mismatch",
            geminiErrorKind: acceptResult.reason,
            failureStage: "accept_reject",
            error: `結果受付不可: ${acceptResult.reason}`
          };
          markBatchFailureCooldown(items, session, rejectPayload);
          const err = new Error(rejectPayload.error);
          err.isRetryable = rejectPayload.isRetryable;
          err.geminiErrorKind = acceptResult.reason;
          err.failureStage = rejectPayload.failureStage;
          logBatchFailureDiag(snapshot, rejectPayload, err, rejectPayload.failureStage);
          throw err;
        }
        return;
      }

      if (userSettings.show_notifications && isSessionActive(session)) {
        showStatusBadge("翻訳完了", false, 1500);
      }
    } catch (err) {
      if (!isSessionActive(session)) {
        if (items) releaseInflightItems(items, session);
        return;
      }

      const isTimeout = err.message && err.message.includes("timed out");
      // 外部API受理・実行有無が不明なタイムアウト時は、多重実行を防止するため無条件再送を行わない
      const isRetryable = err.isRetryable === true && !isTimeout;

      noteGeminiSendPauseFromResponse(err);
      if (isRetryable && attempt < MAX_RETRIES) {
        const delayMs = batchRetryDelayMs(attempt, err);
        console.warn(`[SouthPark-AI] Retryable error (attempt ${attempt + 1}/${MAX_RETRIES + 1}). Retrying in ${delayMs}ms:`, err.message);
        setTimeout(() => {
          if (isSessionActive(session)) {
            executeBatchWithRetry(items, session, attempt + 1);
          } else {
            releaseInflightItems(items, session);
          }
        }, delayMs);
        return;
      }

      if (isTimeout) {
        console.error(
          `[SouthPark-AI] Translation failed (RPC timeout, auto-retry disabled; awaiting late response if in-flight) (batch attempt ${attempt + 1}/${MAX_RETRIES + 1}):`,
          err
        );
        scheduleRpcOrphanCleanup(snapshot, items, session, snapshot.acceptKey, items.length);
        if (isSessionActive(session)) {
          showStatusBadge(`翻訳待ちタイムアウト: 応答待機を継続…`, false, 5000, true);
        }
        return;
      } else {
        console.error(
          `[SouthPark-AI] Translation failed permanently (attempt ${attempt + 1}/${MAX_RETRIES + 1}):`,
          err
        );
      }
      if (isSessionActive(session)) {
        showStatusBadge(`翻訳エラー: ${err.message}`, false, 7000, true);
      }
      pendingBatchAccepts.delete(snapshot.acceptKey);
      releaseInflightItems(items, session);
      if (currentVideo && isSessionActive(session)) {
        renderActiveSubtitles(currentVideo);
      }
    }
  }

  // 設定読み込み＆初期化
  if (isContextValid()) {
    chrome.storage.local.get([
      "engine", "gemini_key", "deepl_auth", "deepl_type",
      "style", "display_mode", "font_size", "show_notifications", "mask_kenny_mumble",
      "context_translation_enabled", "sp_diag", "sp_gemini_runtime_v1"
    ]).then(async (data) => {
      applyDiagStorageFlag(data);
      applyStoredSettings(data);
      applyGeminiRuntimeFromStorage(data.sp_gemini_runtime_v1);
      if (!currentSession) {
        currentSession = createEpisodeSession(currentPath, userSettings.style);
        await loadEpisodeCache(currentSession);
        startVideoPolling();
      }
    });

    // 設定変更の監視
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local") {
        let cacheContextChanged = false;
        const cacheContextKeys = ["style", "engine", "deepl_type", "context_translation_enabled"];
        for (const [key, val] of Object.entries(changes)) {
          if (key.startsWith("sp_cache_")) continue;
          if (key === "sp_diag") {
            applyDiagStorageFlag({ sp_diag: val.newValue });
            continue;
          }
          if (key === "sp_gemini_runtime_v1") {
            applyGeminiRuntimeFromStorage(val.newValue);
            continue;
          }
          if (cacheContextKeys.includes(key) && val.newValue !== userSettings[key]) {
            cacheContextChanged = true;
          }
          userSettings[key] = val.newValue;
        }
        if (cacheContextChanged) {
          switchEpisodeSession(currentPath, userSettings.style);
          triggerPrefetch(currentVideo);
        }
        applyOverlayFontSize();
        if (currentVideo) {
          if (extensionOverlayControlsSubtitles()) {
            ensureNativeTextTracksHidden(currentVideo);
          } else {
            restoreNativeTextTracksForViewing(currentVideo);
          }
        }
        renderActiveSubtitles(currentVideo);
        tryEmitDiagForTargetLine(currentVideo);
      }
    });
  }

  // フルスクリーン切り替え時にオーバーレイ位置を再調整
  if (typeof document !== "undefined") {
    document.addEventListener("fullscreenchange", () => {
      if (currentVideo) {
        setupOverlay(currentVideo);
      }
    });
  }

  /**
   * 動画検出ポーリング（SPA遷移にも対応）
   */
  function startVideoPolling() {
    if (videoPollTimer) clearInterval(videoPollTimer);

    videoPollTimer = setInterval(() => {
      if (!isContextValid()) {
        cleanupAllTimers();
        return;
      }

      if (typeof location !== "undefined" && location.pathname !== currentPath) {
        switchEpisodeSession(location.pathname, userSettings.style);
      }

      if (typeof document !== "undefined") {
        const video = document.querySelector("video");
        if (video && video !== currentVideo) {
          lastSubtitleRenderSignature = "";
          currentVideo = video;
          attachToVideo(video);
          renderActiveSubtitles(video);
        } else if (video && currentVideo === video) {
          ensureOverlayAttached(video);
        }
      }
    }, 1000);
    if (videoPollTimer && typeof videoPollTimer.unref === "function") {
      videoPollTimer.unref();
    }
  }

  /**
   * video要素にアタッチ
   */
  function extensionOverlayControlsSubtitles() {
    return userSettings.display_mode !== "english_only";
  }

  function rememberTrackMode(track) {
    if (!track || savedNativeTrackModes.has(track)) return;
    savedNativeTrackModes.set(track, track.mode);
  }

  function ensureNativeTextTracksHidden(video) {
    if (!video || !video.textTracks || !extensionOverlayControlsSubtitles()) return;
    try {
      video.classList.add("sp-native-subs-suppressed");
    } catch (e) {
      // classList 不可環境は track.mode のみ
    }
    for (let i = 0; i < video.textTracks.length; i++) {
      const track = video.textTracks[i];
      if (track.mode === "disabled") continue;
      if (track.kind === "subtitles" || track.kind === "captions") {
        rememberTrackMode(track);
        if (track.mode === "showing") track.mode = "hidden";
      }
    }
  }

  function restoreNativeTextTracksForViewing(video) {
    if (!video || !video.textTracks) return;
    try {
      video.classList.remove("sp-native-subs-suppressed");
    } catch (e) {
      // noop
    }
    for (let i = 0; i < video.textTracks.length; i++) {
      const track = video.textTracks[i];
      const saved = savedNativeTrackModes.get(track);
      if (saved && (track.kind === "subtitles" || track.kind === "captions")) {
        track.mode = saved;
      }
    }
  }

  function primarySubtitleLine(item, displayMode) {
    const mode = displayMode || userSettings.display_mode;
    if (mode === "english_only") return item.orig;
    if (mode === "bilingual") return null;
    if (item.isTranslated && !isSubtitleDisplayTextEmpty(item.trans)) return item.trans;
    return item.orig;
  }

  /**
   * 整形後の表示文字が実質空か（空白・改行のみ）
   */
  function isSubtitleDisplayTextEmpty(text) {
    if (text == null) return true;
    const normalized = String(text)
      .replace(/\u00a0/g, " ")
      .replace(/\r/g, "");
    if (normalized.trim() === "") return true;
    const substantive = normalized
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .filter((line) => !isLineSubtitleDecorativeOnly(line));
    return substantive.length === 0;
  }

  function itemHasVisibleSubtitleContent(item, displayMode) {
    const mode = displayMode || userSettings.display_mode;
    if (!item || typeof item !== "object") return false;
    if (mode === "bilingual") {
      const origOk = !isSubtitleDisplayTextEmpty(item.orig);
      const transOk = item.isTranslated && !isSubtitleDisplayTextEmpty(item.trans);
      return origOk || transOk;
    }
    return !isSubtitleDisplayTextEmpty(primarySubtitleLine(item, mode));
  }

  function filterVisibleSubtitleDisplayItems(displayItems, displayMode) {
    if (!Array.isArray(displayItems)) return [];
    return displayItems.filter((item) => itemHasVisibleSubtitleContent(item, displayMode));
  }

  function setSubtitleOverlayVisible(container, visible) {
    if (!container) return;
    const classList = container.classList;
    if (classList && typeof classList.add === "function" && typeof classList.remove === "function") {
      if (visible) {
        classList.remove("sp-subtitle-hidden");
      } else {
        classList.add("sp-subtitle-hidden");
      }
    } else if (container.style) {
      container.style.display = visible ? "" : "none";
    }
    if (visible) {
      if (typeof container.removeAttribute === "function") container.removeAttribute("aria-hidden");
    } else if (typeof container.setAttribute === "function") {
      container.setAttribute("aria-hidden", "true");
    }
  }

  function clearSubtitleOverlay(container) {
    if (!container) return;
    if (container.innerHTML !== "") container.innerHTML = "";
    setSubtitleOverlayVisible(container, false);
  }

  function buildSubtitleOverlayHtml(displayItems, displayMode) {
    const mode = displayMode || userSettings.display_mode;
    const items = filterVisibleSubtitleDisplayItems(displayItems, mode);
    if (items.length === 0) return "";
    let html = "";
    for (const item of items) {
      if (mode === "bilingual") {
        const origOk = !isSubtitleDisplayTextEmpty(item.orig);
        const transOk = item.isTranslated && !isSubtitleDisplayTextEmpty(item.trans);
        if (!origOk && !transOk) continue;
        html += `<div class="sp-subtitle-box">`;
        if (origOk) {
          html += `<div class="sp-sub-original">${escapeHtml(item.orig)}</div>`;
        }
        if (transOk) {
          html += `<div class="sp-sub-translated">${escapeHtml(item.trans)}</div>`;
        }
        html += `</div>`;
        continue;
      }
      const line = primarySubtitleLine(item, mode);
      if (isSubtitleDisplayTextEmpty(line)) continue;
      html += `<div class="sp-subtitle-box">`;
      html += `<div class="sp-sub-translated">${escapeHtml(line)}</div>`;
      html += `</div>`;
    }
    return html;
  }

  function subtitleRenderSignature(video, displayItems, displayMode) {
    const mode = displayMode || userSettings.display_mode;
    const t = video && typeof video.currentTime === "number"
      ? Math.round(video.currentTime * 20) / 20
      : 0;
    const payload = {
      mode,
      t,
      items: (displayItems || []).map((item) => ({
        cueId: item.cueId || null,
        isTranslated: !!item.isTranslated,
        orig: item.orig,
        trans: item.trans
      }))
    };
    return JSON.stringify(payload);
  }

  function attachToVideo(video) {
    if (!video) return;
    const attachId = video._spAttachId || (video._spAttachId = `sp-v${++attachVideoIdCounter}`);
    if (attachedVideoIds.has(attachId)) {
      ensureOverlayAttached(video);
      if (extensionOverlayControlsSubtitles()) {
        ensureNativeTextTracksHidden(video);
      } else {
        restoreNativeTextTracksForViewing(video);
      }
      return;
    }
    attachedVideoIds.add(attachId);
    console.log("[SouthPark-AI] Attached to video player:", video);

    setupOverlay(video);

    video.addEventListener("timeupdate", () => renderActiveSubtitles(video));
    video.addEventListener("play", () => triggerPrefetch(video));
    video.addEventListener("loadedmetadata", () => triggerPrefetch(video));
    video.addEventListener("seeked", () => {
      renderActiveSubtitles(video);
      triggerPrefetch(video);
    });

    if (video.textTracks) {
      video.textTracks.addEventListener("addtrack", (e) => {
        setupTrack(e.track);
        triggerPrefetch(video);
      });
      for (let i = 0; i < video.textTracks.length; i++) {
        setupTrack(video.textTracks[i]);
      }
    }

    if (prefetchPollTimer) clearInterval(prefetchPollTimer);
    prefetchPollTimer = setInterval(() => triggerPrefetch(video), 3000);
    if (prefetchPollTimer && typeof prefetchPollTimer.unref === "function") {
      prefetchPollTimer.unref();
    }

    if (extensionOverlayControlsSubtitles()) {
      ensureNativeTextTracksHidden(video);
    }

    triggerPrefetch(video);
  }

  /**
   * 字幕トラックの購読
   */
  function setupTrack(track) {
    if (!track || activeTrackList.has(track)) return;
    activeTrackList.add(track);

    console.log(`[SouthPark-AI] Monitoring track: [${track.kind}] ${track.label || "default"}`);

    rememberTrackMode(track);
    if (track.mode === "showing") {
      track.mode = "hidden";
    }
    if (currentVideo) {
      ensureNativeTextTracksHidden(currentVideo);
    }

    track.addEventListener("cuechange", () => {
      ensureNativeTextTracksHidden(currentVideo);
      renderActiveSubtitles(currentVideo);
      triggerPrefetch(currentVideo);
    });
  }

  /**
   * 【2段階高速プリフェッチ】
   */
  async function triggerPrefetch(video) {
    if (!video || !video.textTracks || !isCacheLoaded || !currentSession) return;
    if (isGeminiTranslationHalted()) return;

    const currentTime = video.currentTime || 0;
    const urgentList = [];
    const futureList = [];

    for (let t = 0; t < video.textTracks.length; t++) {
      const track = video.textTracks[t];
      if (track.mode === "disabled") continue;

      if (track.cues && track.cues.length > 0) {
        for (let i = 0; i < track.cues.length; i++) {
          const cue = track.cues[i];
          const line = cueLineMeta(cue);
          if (!line.text || hasStoredTranslation(line, currentSession.style)
            || inFlightTexts.has(translationInflightKey(line, currentSession.style))
            || isBatchCooldownActive(line, currentSession.style)) {
            continue;
          }
          if (cue.endTime >= currentTime - 5 && cue.startTime <= currentTime + 90) {
            urgentList.push(line);
          } else {
            futureList.push(line);
          }
        }
      } else if (track.activeCues && track.activeCues.length > 0) {
        for (let i = 0; i < track.activeCues.length; i++) {
          const cue = track.activeCues[i];
          const line = cueLineMeta(cue);
          if (line.text && !hasStoredTranslation(line, currentSession.style)
            && !inFlightTexts.has(translationInflightKey(line, currentSession.style))
            && !isBatchCooldownActive(line, currentSession.style)) {
            urgentList.push(line);
          }
        }
      }
    }

    const uniqueUrgent = sortPrefetchLinesByProximity(
      [...new Map(urgentList.map(item => [
        translationInflightKey(item, currentSession.style),
        item
      ])).values()],
      currentTime
    );
    const uniqueFuture = [...new Map(futureList.map(item => [
      translationInflightKey(item, currentSession.style),
      item
    ])).values()].filter(
      (x) => !uniqueUrgent.some((u) => translationInflightKey(u, currentSession.style)
        === translationInflightKey(x, currentSession.style))
    );

    if (uniqueUrgent.length === 0 && uniqueFuture.length === 0) return;

    // 1. 直近のセリフ（最大25行）を最優先で即時リクエスト
    if (uniqueUrgent.length > 0) {
      const firstBatch = uniqueUrgent.slice(0, 25);
      enqueueBatch(firstBatch, currentSession, "urgent");

      const restUrgent = uniqueUrgent.slice(25);
      if (restUrgent.length > 0) {
        enqueueBatch(restUrgent, currentSession, "urgent");
      }
    }

    // 2. 残りの全編セリフをバックグラウンドで先読み
    if (uniqueFuture.length > 0) {
      enqueueBatch(uniqueFuture, currentSession, "future");
    }
  }

  function applyDiagStorageFlag(data) {
    diagStorageEnabled = !!(data && data.sp_diag === true);
  }

  function diagOn() {
    try {
      if (typeof sessionStorage !== "undefined" && sessionStorage.getItem("sp_diag") === "1") {
        return true;
      }
    } catch (e) {
      // sessionStorage 不可時は storage 側だけを見る
    }
    return diagStorageEnabled;
  }

  function diagItemFromMap(orig, video) {
    const stored = translatedMap.get(orig);
    const response = diagResponses.get(orig);
    if (!stored && !response) return null;
    return {
      orig: orig,
      trans: stored ? applyCharacterPostprocess(stored, null, {
        maskKenny: userSettings.mask_kenny_mumble !== false
      }) : orig,
      stored: stored || orig,
      isTranslated: translatedMap.has(orig),
      speaker: null,
      marks: { voice: null, vTags: [] },
      start: null,
      end: null
    };
  }

  function resolveDiagSpec(item, pathname) {
    const path = typeof pathname === "string" ? pathname : "";
    if (path !== DIAG_TARGET_PATH) return null;
    const text = item && typeof item.text === "string" ? item.text : "";
    if (!text) return null;
    const start = item && typeof item.start === "number" ? item.start : null;
    for (const spec of DIAG_TARGET_SPECS) {
      if (Array.isArray(spec.origExact) && spec.origExact.includes(text)) {
        return spec;
      }
      if (start == null || spec.timeMin == null || spec.timeMax == null) continue;
      if (start < spec.timeMin || start > spec.timeMax) continue;
      if (spec.origPrefix && text.startsWith(spec.origPrefix)) return spec;
    }
    return null;
  }

  function isDiagCaptureItem(item) {
    const path = typeof location !== "undefined" ? location.pathname : currentPath;
    return !!resolveDiagSpec(item, path);
  }

  function batchNeedsDiagMeta(items) {
    if (diagOn()) return true;
    const path = typeof location !== "undefined" ? location.pathname : currentPath;
    const normalized = Array.isArray(items) ? items.map(normalizeBatchItem) : [];
    return normalized.some((entry) => isDiagCaptureItem(entry));
  }

  function tryEmitDiagForTargetLine(video) {
    if (!diagOn()) return;
    const path = typeof location !== "undefined" ? location.pathname : "";
    if (path !== DIAG_TARGET_PATH) return;
    const candidates = new Set();
    for (const spec of DIAG_TARGET_SPECS) {
      if (Array.isArray(spec.origExact)) {
        for (const orig of spec.origExact) candidates.add(orig);
      }
    }
    for (const orig of translatedMap.keys()) candidates.add(orig);
    for (const orig of diagResponses.keys()) candidates.add(orig);
    for (const orig of candidates) {
      const item = diagItemFromMap(orig, video);
      if (!item) continue;
      logDiagCue(video, item);
    }
  }

  /**
   * 字幕のリアルタイム描画
   */
  function clipDiag(text) {
    const value = text == null ? "" : String(text);
    return value.length > 80 ? value.slice(0, 80) : value;
  }

  function rawSpeakerMarks(cue) {
    const voice = cue && typeof cue.voice === "string" && cue.voice.trim()
      ? cue.voice.trim().slice(0, 40)
      : null;
    const vTags = [];
    if (cue && typeof cue.text === "string") {
      const re = /<v(?:\.[^>\s]+)?\s+([^>]+?)>/gi;
      let match;
      while ((match = re.exec(cue.text)) !== null && vTags.length < 4) {
        vTags.push(String(match[1]).trim().slice(0, 40));
      }
    }
    return { voice, vTags };
  }

  function matchesDiagTarget(orig, pathname, start) {
    const path = typeof pathname === "string" ? pathname : "";
    return !!resolveDiagSpec({ text: orig, start: typeof start === "number" ? start : null }, path);
  }

  function diagLogPhase(hasFreshResponse) {
    return hasFreshResponse ? "resolved" : "pending";
  }

  function diagLogKey(orig, phase) {
    return `${orig}\0${phase}`;
  }

  function diagLookupKey(item) {
    if (!item || typeof item !== "object") return "";
    if (typeof item.cacheText === "string" && item.cacheText) return item.cacheText;
    if (typeof item.orig !== "string") return "";
    return item.orig;
  }

  function isDiagTargetItem(item) {
    if (!diagOn() || !item) return false;
    const lookup = diagLookupKey(item);
    if (!lookup) return false;
    const pathname = typeof location !== "undefined" ? location.pathname : "";
    return matchesDiagTarget(lookup, pathname, item.start);
  }

  function logDiagCue(video, item) {
    if (!isDiagTargetItem(item)) return;
    const lookup = diagLookupKey(item);
    const response = diagResponses.get(lookup);
    const hasFreshResponse = !!response;
    const phase = diagLogPhase(hasFreshResponse);
    const logKey = diagLogKey(lookup, phase);
    if (diagLogged.has(logKey)) return;
    diagLogged.add(logKey);

    let origin = "untranslated";
    if (hasFreshResponse) origin = "response";
    else if (diagCacheKeys.has(lookup)) origin = "cache";
    else if (item.isTranslated) origin = "memory";

    let version = null;
    try {
      version = chrome.runtime.getManifest().version;
    } catch (e) {
      version = null;
    }
    const row = response && response.row ? response.row : null;
    const pathname = typeof location !== "undefined" ? location.pathname : "";
    const spec = resolveDiagSpec({ text: lookup, start: item.start }, pathname);
    console.info("[SouthPark-AI][diag]", {
      version: version,
      diagTargetId: spec ? spec.id : null,
      phase: phase,
      episode: pathname,
      time: video && typeof video.currentTime === "number" ? Math.round(video.currentTime * 10) / 10 : null,
      cueStart: typeof item.start === "number" ? Math.round(item.start * 10) / 10 : null,
      cueEnd: typeof item.end === "number" ? Math.round(item.end * 10) / 10 : null,
      orig: clipDiag(item.orig),
      cueId: item.cueId || null,
      cacheKey: clipDiag(lookup),
      storageKey: clipDiag(
        spLookup.buildTranslationLookupKey({
          text: item.cacheText || lookup,
          cueId: item.cueId,
          speaker: item.speaker,
          multiSpeaker: false
        }, userSettings.style)
      ),
      voice: item.marks ? item.marks.voice : null,
      vTags: item.marks ? item.marks.vTags : [],
      speaker: item.speaker || null,
      engine: userSettings.engine || null,
      style: userSettings.style || null,
      settingsModel: userSettings.engine === "gemini" ? getGeminiModelForRequest() : null,
      origin: origin,
      responseModel: response ? response.model : null,
      directiveConfirmed: !!(row && row.directive),
      directive: row && row.directive ? row.directive : null,
      profile: row ? {
        speaker: row.speaker || null,
        priority: row.priority || null,
        firstPerson: row.firstPerson || null
      } : null,
      beforePost: clipDiag(response ? response.beforePost : item.stored),
      shown: clipDiag(item.trans)
    });
  }

  function isCueActiveAtTime(cue, currentTime) {
    if (!cue || typeof currentTime !== "number" || !Number.isFinite(currentTime)) return false;
    const start = typeof cue.startTime === "number" ? cue.startTime : null;
    const end = typeof cue.endTime === "number" ? cue.endTime : null;
    if (start == null || end == null) return false;
    return currentTime >= start && currentTime < end;
  }

  function cuesActiveAtPlaybackTime(track, currentTime) {
    const active = [];
    if (!track) return active;
    if (track.cues && track.cues.length > 0) {
      for (let i = 0; i < track.cues.length; i++) {
        const cue = track.cues[i];
        if (isCueActiveAtTime(cue, currentTime)) active.push(cue);
      }
      if (active.length > 0) return active;
    }
    if (track.activeCues) {
      for (let c = 0; c < track.activeCues.length; c++) {
        const cue = track.activeCues[c];
        if (isCueActiveAtTime(cue, currentTime)) active.push(cue);
      }
    }
    return active;
  }

  function prefetchPriorityScore(line, currentTime) {
    const start = typeof line.start === "number" ? line.start : null;
    const end = typeof line.end === "number" ? line.end : null;
    if (start != null && end != null && currentTime >= start && currentTime < end) {
      return -100000 + Math.abs(currentTime - start);
    }
    if (start != null) return Math.abs(currentTime - start);
    return 100000;
  }

  function sortPrefetchLinesByProximity(lines, currentTime) {
    return lines.slice().sort((a, b) => {
      const d = prefetchPriorityScore(a, currentTime) - prefetchPriorityScore(b, currentTime);
      if (d !== 0) return d;
      const as = typeof a.start === "number" ? a.start : 0;
      const bs = typeof b.start === "number" ? b.start : 0;
      return as - bs;
    });
  }

  function buildSubtitleDisplayItems(video, translationMap) {
    if (!video || !video.textTracks) return [];
    const map = translationMap || translatedMap;
    const currentTime = typeof video.currentTime === "number" ? video.currentTime : 0;
    const seenTexts = new Set();
    const activeList = [];

    for (let t = 0; t < video.textTracks.length; t++) {
      const track = video.textTracks[t];
      if (track.mode === "disabled") continue;
      const cueList = cuesActiveAtPlaybackTime(track, currentTime);
      for (let c = 0; c < cueList.length; c++) {
        const cue = cueList[c];
        let lineMeta = cueLineMeta(cue);
        lineMeta = enrichLineMetaWithContextFingerprint(lineMeta);
        const cueId = lineMeta.cueId;
        const cleaned = cleanText(cue.text);
        const displayDedupeKey = cueId ? `id:${cueId}` : cleaned;
        if (!cleaned || seenTexts.has(displayDedupeKey)) continue;
        seenTexts.add(displayDedupeKey);
        const utter = cueUtteranceInfo(cue.text);
        const speakerSwitch = cueHasConfirmedSpeakerSwitch(cue.text, utter);
        const displayOrig = applyDisplayVocalStageLocalization(
          formatUtteranceDisplay(
            utter.multiLine ? utter.lines.join("\n") : cleaned,
            speakerSwitch
          )
        );
        const storedTranslation = resolveStoredTranslation(
          lineMeta,
          userSettings.style,
          map,
          translatedCueMap
        );
        maybeLogResolveProbe(lineMeta);
        const speaker = lineMeta.speaker;
        const stored = storedTranslation != null ? storedTranslation : displayOrig;
        const trans = formatUtteranceDisplay(
          applyDisplayVocalStageLocalization(
            applyCharacterPostprocess(stored, speaker, {
              maskKenny: characterFeaturesEnabled(userSettings.style) && userSettings.mask_kenny_mumble !== false,
              style: userSettings.style
            })
          ),
          speakerSwitch
        );
        activeList.push({
          orig: displayOrig,
          cacheText: cleaned,
          trans,
          stored: storedTranslation != null ? storedTranslation : displayOrig,
          isTranslated: storedTranslation != null,
          speaker,
          multiSpeaker: lineMeta.multiSpeaker,
          contextFingerprint: lineMeta.contextFingerprint || "",
          marks: rawSpeakerMarks(cue),
          start: lineMeta.start,
          end: lineMeta.end,
          cueId
        });
      }
    }

    activeList.sort((a, b) => {
      const as = typeof a.start === "number" ? a.start : 0;
      const bs = typeof b.start === "number" ? b.start : 0;
      return as - bs;
    });
    return activeList.slice(-2);
  }

  function maybeLogRenderDiag(video, displayItems) {
    if (!diagOn() || !video) return;
    const currentTime = typeof video.currentTime === "number"
      ? Math.round(video.currentTime * 10) / 10
      : null;
    const payload = {
      currentTime,
      sessionId: currentSession ? currentSession.id : null,
      shownCueIds: displayItems.map((item) => item.cueId || null),
      shownOrig: displayItems.map((item) => clipDiag(item.orig)),
      translatedFlags: displayItems.map((item) => item.isTranslated),
      resolveOutcomes: displayItems.map((item) => explainTranslationResolve({
        text: item.cacheText,
        cueId: item.cueId,
        speaker: item.speaker,
        multiSpeaker: item.multiSpeaker,
        start: item.start,
        end: item.end,
        contextFingerprint: item.contextFingerprint
      }, userSettings.style).outcome),
      storageKeys: displayItems.map((item) => clipDiag(
        spLookup.buildTranslationLookupKey({
          text: item.cacheText,
          cueId: item.cueId,
          speaker: item.speaker,
          multiSpeaker: !!item.multiSpeaker,
          start: item.start,
          end: item.end,
          contextFingerprint: item.contextFingerprint || ""
        }, userSettings.style)
      ))
    };
    const snap = JSON.stringify(payload);
    if (snap === lastRenderDiagSnapshot) return;
    lastRenderDiagSnapshot = snap;
    console.info("[SouthPark-AI][render]", payload);
  }

  function renderActiveSubtitles(video) {
    if (!video || !video.textTracks || typeof document === "undefined") return;
    if (currentVideo && video !== currentVideo) return;

    const container = document.getElementById("sp-subtitle-container");
    if (!container) return;

    if (!extensionOverlayControlsSubtitles()) {
      restoreNativeTextTracksForViewing(video);
      lastSubtitleRenderSignature = "sp-overlay:hidden";
      clearSubtitleOverlay(container);
      return;
    }

    ensureNativeTextTracksHidden(video);

    const displayItems = buildSubtitleDisplayItems(video, translatedMap);
    maybeLogRenderDiag(video, displayItems);

    if (diagOn()) {
      for (const item of displayItems) logDiagCue(video, item);
    }

    const visibleItems = filterVisibleSubtitleDisplayItems(displayItems, userSettings.display_mode);
    recordUntranslatedVisibleDiag(video, visibleItems);
    const html = buildSubtitleOverlayHtml(visibleItems, userSettings.display_mode);
    const showOverlay = html.length > 0;
    const signature = showOverlay
      ? subtitleRenderSignature(video, visibleItems, userSettings.display_mode)
      : "sp-overlay:hidden";

    if (!showOverlay) {
      const hidden = container.classList && typeof container.classList.contains === "function"
        ? container.classList.contains("sp-subtitle-hidden")
        : container.style && container.style.display === "none";
      if (lastSubtitleRenderSignature === signature && hidden && container.innerHTML === "") {
        return;
      }
      lastSubtitleRenderSignature = signature;
      clearSubtitleOverlay(container);
      return;
    }

    const isHidden = container.classList && typeof container.classList.contains === "function"
      ? container.classList.contains("sp-subtitle-hidden")
      : container.style && container.style.display === "none";
    if (signature === lastSubtitleRenderSignature && container.innerHTML === html && !isHidden) {
      return;
    }
    lastSubtitleRenderSignature = signature;
    setSubtitleOverlayVisible(container, true);
    if (container.innerHTML !== html) container.innerHTML = html;
  }

  /**
   * 字幕オーバーレイ用コンテナ構築・フルスクリーン追従
   */
  function getTargetOverlayParent(video) {
    if (typeof document === "undefined") return null;
    if (document.fullscreenElement && document.fullscreenElement !== document.documentElement) {
      return document.fullscreenElement;
    }
    return video.parentElement || document.body;
  }

  function setupOverlay(video) {
    if (typeof document === "undefined") return;
    const parent = getTargetOverlayParent(video);
    if (!parent) return;

    let container = document.getElementById("sp-subtitle-container");
    if (!container) {
      container = document.createElement("div");
      container.id = "sp-subtitle-container";
      setSubtitleOverlayVisible(container, false);
    }
    if (container.parentElement !== parent) {
      if (typeof getComputedStyle !== "undefined" && getComputedStyle(parent).position === "static") {
        parent.style.position = "relative";
      }
      parent.appendChild(container);
    }
    applyOverlayFontSize();
  }

  function ensureOverlayAttached(video) {
    if (typeof document === "undefined") return;
    const container = document.getElementById("sp-subtitle-container");
    const parent = getTargetOverlayParent(video);
    if (!container || container.parentElement !== parent) {
      setupOverlay(video);
    }
  }

  function applyOverlayFontSize() {
    if (typeof document === "undefined") return;
    const container = document.getElementById("sp-subtitle-container");
    if (!container) return;

    let transSize = "22px";
    let origSize = "15px";
    if (userSettings.font_size === "small") {
      transSize = "17px";
      origSize = "12px";
    } else if (userSettings.font_size === "large") {
      transSize = "28px";
      origSize = "19px";
    }

    container.style.setProperty("--sp-trans-size", transSize);
    container.style.setProperty("--sp-orig-size", origSize);
  }

  function cleanText(text) {
    if (!text) return "";
    return text
      .replace(/<[^>]+>/g, " ")
      .replace(/♪/g, "")
      .replace(/\r?\n/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function stripCueMarkupPreserveBreaks(text) {
    if (!text) return "";
    return String(text)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/♪/g, "")
      .replace(/\u00a0/g, " ")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");
  }

  function analyzeUtteranceLines(plain) {
    const lines = plain.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim()).filter((line) => line.length > 0);
    return { multiLine: lines.length > 1, lines };
  }

  function cueUtteranceInfo(rawText) {
    const plain = stripCueMarkupPreserveBreaks(rawText);
    return analyzeUtteranceLines(plain);
  }

  const SUBTITLE_DIALOGUE_DASHES = "-–—－";
  const SUBTITLE_LINE_DASHES_ONLY_RE = new RegExp(`^[${SUBTITLE_DIALOGUE_DASHES}\\s]+$`);
  const SUBTITLE_LINE_PREFIX_STRIP_RE = /^[-–—－]\s*/;

  function lineHasDialoguePrefix(line) {
    const trimmed = typeof line === "string" ? line.trim() : "";
    return trimmed.length > 0 && /^[-–—－]\s*\S/.test(trimmed);
  }

  /**
   * 行が区切り用ダッシュ類と空白だけか（U+002D / U+2013 / U+2014 / 全角－）
   */
  function isLineSubtitleDecorativeOnly(line) {
    if (line == null) return true;
    const trimmed = String(line).replace(/\u00a0/g, " ").trim();
    if (trimmed === "") return true;
    if (SUBTITLE_LINE_DASHES_ONLY_RE.test(trimmed)) return true;
    const body = trimmed.replace(SUBTITLE_LINE_PREFIX_STRIP_RE, "");
    return body.trim() === "";
  }

  function listTaggedSpeakers(rawText) {
    const tagged = [];
    if (typeof rawText !== "string" || !rawText) return tagged;
    const re = /<v(?:\.[^>\s]+)?\s+([^>]+?)>/gi;
    let match;
    while ((match = re.exec(rawText)) !== null) {
      const name = usableSpeakerName(match[1]);
      if (name && !tagged.includes(name)) tagged.push(name);
    }
    return tagged;
  }

  function cueHasConfirmedSpeakerSwitch(rawText, utter) {
    if (!utter || !utter.multiLine) return false;
    if (listTaggedSpeakers(rawText).length > 1) return true;
    const lines = utter.lines || [];
    return lines.length >= 2 && lines.every(lineHasDialoguePrefix);
  }

  function normalizeUtteranceLinePrefix(line) {
    const trimmed = typeof line === "string" ? line.trim() : "";
    if (!trimmed) return "";
    const body = trimmed.replace(/^[-–—－]\s*/, "");
    if (!body) return "";
    return `- ${body}`;
  }

  function formatUtteranceDisplay(text, useSpeakerSwitchHyphens) {
    const source = text == null ? "" : String(text);
    const lines = source.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
    if (lines.length === 0) return "";
    const contentLines = lines.filter((line) => !isLineSubtitleDecorativeOnly(line));
    if (contentLines.length === 0) return "";
    if (!useSpeakerSwitchHyphens) {
      if (contentLines.length <= 1) return contentLines[0];
      return contentLines.join("\n");
    }
    if (contentLines.length <= 1) {
      const single = contentLines[0];
      return lineHasDialoguePrefix(single) ? normalizeUtteranceLinePrefix(single) : single;
    }
    return contentLines.map(normalizeUtteranceLinePrefix).join("\n");
  }

  function usableSpeakerName(name) {
    if (typeof name !== "string") return null;
    const trimmed = name.trim();
    if (!trimmed || /[\]\r\n]/.test(trimmed)) return null;
    return trimmed;
  }

  function usableCueId(id) {
    if (typeof id !== "string") return null;
    const trimmed = id.trim();
    if (!trimmed || trimmed.length > 64 || /[\r\n\]]/.test(trimmed)) return null;
    return trimmed;
  }

  function extractSpeakerFromTags(text, voice) {
    const voiceName = usableSpeakerName(voice);
    const tagged = [];
    if (typeof text === "string" && text) {
      const re = /<v(?:\.[^>\s]+)?\s+([^>]+?)>/gi;
      let match;
      while ((match = re.exec(text)) !== null) {
        const name = usableSpeakerName(match[1]);
        if (name && !tagged.includes(name)) tagged.push(name);
      }
    }
    if (tagged.length > 1) return null;
    if (tagged.length === 1) {
      if (voiceName && voiceName !== tagged[0]) return null;
      return { speaker: tagged[0], speakerSource: "v_tag" };
    }
    if (voiceName) return { speaker: voiceName, speakerSource: "voice" };
    return null;
  }

  function extractSpeakerMeta(text, voice) {
    const fromTags = extractSpeakerFromTags(text, voice);
    const fromBracket = spBracket.extractBracketSpeakerLabelAtCueStart(text);
    if (fromTags && fromBracket) {
      const a = spBracket.canonicalSpeakerToken(fromTags.speaker);
      const b = spBracket.canonicalSpeakerToken(fromBracket.speaker);
      if (a && b && a !== b) {
        return { speaker: null, speakerSource: null };
      }
      return fromTags;
    }
    if (fromTags) return fromTags;
    if (fromBracket) return fromBracket;
    return { speaker: null, speakerSource: null };
  }

  function cueLineMeta(cue) {
    const rawText = cue && typeof cue.text === "string" ? cue.text : "";
    const utter = cueUtteranceInfo(rawText);
    const speakerSwitch = cueHasConfirmedSpeakerSwitch(rawText, utter);
    const multiSpeaker = speakerSwitch === true;
    const meta = extractSpeakerMeta(rawText, cue ? cue.voice : undefined);
    const text = cleanText(rawText);
    const translationText = utter.multiLine ? utter.lines.join("\n") : text;
    return {
      text,
      translationText,
      multiUtterance: speakerSwitch,
      speakerSwitchCue: speakerSwitch,
      multiSpeaker,
      speaker: multiSpeaker ? null : meta.speaker,
      speakerSource: multiSpeaker ? null : meta.speakerSource,
      cueId: usableCueId(cue && cue.id),
      start: cue && typeof cue.startTime === "number" ? cue.startTime : null,
      end: cue && typeof cue.endTime === "number" ? cue.endTime : null
    };
  }

  function normalizeBatchItem(item) {
    if (typeof item === "string") {
      return {
        text: item,
        translationText: item,
        multiUtterance: false,
        speakerSwitchCue: false,
        speaker: null,
        speakerSource: null,
        multiSpeaker: false,
        cueId: null,
        start: null,
        end: null
      };
    }
    if (item && typeof item === "object") {
      const text = typeof item.text === "string" ? item.text : "";
      const translationText = typeof item.translationText === "string" ? item.translationText : text;
      const speakerSwitch = item.speakerSwitchCue === true || item.multiUtterance === true;
      const multiSpeaker = item.multiSpeaker === true || speakerSwitch;
      return {
        text,
        translationText,
        multiUtterance: speakerSwitch,
        speakerSwitchCue: speakerSwitch,
        multiSpeaker,
        speaker: multiSpeaker ? null : usableSpeakerName(item.speaker),
        speakerSource: multiSpeaker ? null : (item.speakerSource || null),
        cueId: usableCueId(item.cueId),
        start: typeof item.start === "number" ? item.start : null,
        end: typeof item.end === "number" ? item.end : null
      };
    }
    return {
      text: "",
      translationText: "",
      multiUtterance: false,
      speakerSwitchCue: false,
      speaker: null,
      speakerSource: null,
      multiSpeaker: false,
      cueId: null,
      start: null,
      end: null
    };
  }

  function textForTranslation(item, style) {
    const payload = item && typeof item.translationText === "string" && item.translationText
      ? item.translationText
      : (item ? item.text : "");
    const targetStyle = style || userSettings.style;
    if (characterFeaturesEnabled(targetStyle) && item && item.speaker) {
      return `[${item.speaker}] ${payload}`;
    }
    return payload;
  }

  function lineMetaForTranslation(item) {
    return {
      id: item && item.cueId ? item.cueId : null,
      requestId: item && item.requestId ? item.requestId : null,
      contextFingerprint: item && item.contextFingerprint ? item.contextFingerprint : null,
      speaker: item && item.speaker ? item.speaker : null,
      speakerSource: item && item.speakerSource ? item.speakerSource : null,
      multiSpeaker: !!(item && item.multiSpeaker),
      start: item && typeof item.start === "number" ? item.start : null,
      end: item && typeof item.end === "number" ? item.end : null
    };
  }

  // カートマンの一人称は「おいら」に寄せる（保存時・表示時共通）
  // 明示的にカートマンと判定できた発話だけに適用する。
  // 別話者や話者不明の「あたし」は変更しない。
  function fixCartmanPronoun(text, isCartman) {
    const source = text == null ? "" : String(text);
    if (isCartman && /あたし/.test(source)) {
      return source.replace(/あたし/g, "おいら");
    }
    return source;
  }

  // 保存時は maskKenny:false。表示時だけケニーマスクを足す。
  function applyCharacterPostprocess(text, speaker, options) {
    const style = options && options.style ? options.style : userSettings.style;
    if (!characterFeaturesEnabled(style)) {
      return text == null ? "" : String(text);
    }
    const maskKenny = !!(options && options.maskKenny);
    const fixed = fixCartmanPronoun(text, speaker === "Cartman");
    if (maskKenny && speaker === "Kenny") return "(もごもご…)";
    return fixed;
  }

  // 明示的な話者情報だけを使う。本文中の名前や I/my/me では話者を確定しない。
  // 角括弧ラベルは cueLineMeta / extractSpeakerMeta 経由。
  function extractSpeaker(text, voice) {
    return extractSpeakerMeta(text, voice).speaker;
  }

  function escapeHtml(text) {
    if (typeof document === "undefined") {
      return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML;
  }

  let badgeTimer = null;
  function showStatusBadge(text, showSpinner = false, autoHideMs = 0, isError = false) {
    if (typeof document === "undefined") return;
    if (!userSettings.show_notifications && !isError) {
      return;
    }

    let badge = document.getElementById("sp-translate-status-badge");
    if (!badge) {
      badge = document.createElement("div");
      badge.id = "sp-translate-status-badge";
      document.body.appendChild(badge);
    }

    if (badgeTimer) {
      clearTimeout(badgeTimer);
      badgeTimer = null;
    }

    badge.className = "";
    badge.innerHTML = "";

    if (isError) {
      badge.style.borderColor = "rgba(239, 68, 68, 0.6)";
      badge.style.color = "#fca5a5";
    } else {
      badge.style.borderColor = "rgba(255, 255, 255, 0.2)";
      badge.style.color = "#f0f0f0";
    }

    if (showSpinner) {
      const spinner = document.createElement("div");
      spinner.className = "sp-status-spinner";
      badge.appendChild(spinner);
    }

    const span = document.createElement("span");
    span.textContent = `[サウスパークAI] ${text}`;
    badge.appendChild(span);

    if (autoHideMs > 0) {
      badgeTimer = setTimeout(() => {
        if (badge && badge.classList && typeof badge.classList.add === "function") {
          badge.classList.add("sp-fade-out");
        }
      }, autoHideMs);
    }
  }

  // テスト用エクスポート（Node.jsテスト環境向け）
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      createEpisodeSession,
      isSessionActive,
      switchEpisodeSession,
      rebindEpisodeCacheContext,
      getGeminiModelForRequest,
      getRequestModelNameForEngine,
      responseModelMatchesSnapshot,
      triggerPrefetch,
      loadEpisodeCache,
      scheduleSaveEpisodeCache,
      sendMessageWithTimeout,
      enqueueBatch,
      processBatchQueue,
      executeBatchWithRetry,
      cleanText,
      stripCueMarkupPreserveBreaks,
      analyzeUtteranceLines,
      cueUtteranceInfo,
      cueHasConfirmedSpeakerSwitch,
      lineHasDialoguePrefix,
      listTaggedSpeakers,
      applyDisplayVocalStageLocalization,
      formatUtteranceDisplay,
      normalizeUtteranceLinePrefix,
      escapeHtml,
      extractSpeaker,
      extractSpeakerMeta,
      extractSpeakerFromTags,
      cueLineMeta,
      translationCacheEntryMatches,
      buildTranslationLookupKey: spLookup.buildTranslationLookupKey,
      textForTranslation,
      lineMetaForTranslation,
      fixCartmanPronoun,
      applyCharacterPostprocess,
      applyStoredSettings,
      renderActiveSubtitles,
      buildSubtitleOverlayHtml,
      isSubtitleDisplayTextEmpty,
      isLineSubtitleDecorativeOnly,
      itemHasVisibleSubtitleContent,
      filterVisibleSubtitleDisplayItems,
      setSubtitleOverlayVisible,
      clearSubtitleOverlay,
      subtitleRenderSignature,
      primarySubtitleLine,
      extensionOverlayControlsSubtitles,
      ensureNativeTextTracksHidden,
      restoreNativeTextTracksForViewing,
      characterFeaturesEnabled,
      usesCueIdCache,
      alignBatchTranslations,
      ensureBatchRequestIds,
      storeTranslationResult,
      resolveStoredTranslation,
      resolveFollowingPrefixContextReuse,
      cacheEntryMetaMatchesExceptContextFingerprint,
      explainTranslationResolve,
      lookupKeySnapshot,
      pipelineFlagsForItem,
      spUntranslatedReport,
      recordUntranslatedVisibleDiag,
      keyMismatchUntranslatedDiagFields,
      diagFirstStringDiff,
      diagFingerprintComponentDiff,
      parseContextCacheFingerprint,
      UNTRANSLATED_REASON_KEY_MISMATCH,
      untranslatedDiagByEpisode,
      RESOLVE_PROBE_CUE_IDS,
      hasStoredTranslation,
      translationInflightKey,
      serializeEpisodeCache,
      importEpisodeCachePayload,
      isCueActiveAtTime,
      cuesActiveAtPlaybackTime,
      buildSubtitleDisplayItems,
      sortPrefetchLinesByProximity,
      prefetchPriorityScore,
      getEpisodeCacheKey,
      TRANSLATION_REVISION: spCache.TRANSLATION_REVISION,
      isLegacyEpisodeCacheKey: spCache.isLegacyEpisodeCacheKey,
      buildEpisodeCacheStorageKey: spCache.buildEpisodeCacheStorageKey,
      modelTokenForCache: spCache.modelTokenForCache,
      cachePayloadMatchesSession: spCache.cachePayloadMatchesSession,
      attachCacheMetadata: spCache.attachCacheMetadata,
      MAX_CONCURRENT_BATCHES,
      MAX_GEMINI_SENDS_PER_MINUTE,
      batchQueueUrgent,
      batchQueueFuture,
      shiftNextBatchJob,
      pendingBatchQueueLength,
      maxConcurrentBatchesForSession,
      needsGeminiSendPaceWait,
      geminiMinuteCapReached,
      batchRetryDelayMs,
      noteGeminiSendPauseFromResponse,
      awaitGeminiSendPaceGates,
      MAX_RETRIES,
      REQUEST_TIMEOUT_MS,
      REQUEST_TIMEOUT_BASE_MS,
      REQUEST_TIMEOUT_MAX_MS,
      MAX_LINES_PER_TRANSLATE_RPC,
      batchRequestTimeoutMs,
      batchJobDeadlineMs,
      buildBatchAcceptKey,
      buildBatchAcceptSnapshot,
      buildTranslateBatchMessage,
      isContextTranslationEnabled,
      attachContextToBatchItems,
      contextPacketForBatchItem,
      enrichLineMetaWithContextFingerprint,
      acceptBatchTranslationResult,
      rpcFailureUserMessage,
      batchFailureCooldownMs,
      markBatchFailureCooldown,
      isBatchCooldownActive,
      snapshotMatchesAcceptContext,
      DIAG_TARGET_PATH,
      DIAG_TARGET_ORIG,
      DIAG_TARGET_SPECS,
      resolveDiagSpec,
      matchesDiagTarget,
      diagLogPhase,
      diagLogKey,
      batchNeedsDiagMeta,
      isDiagCaptureItem,
      applyDiagStorageFlag,
      _getState: () => ({
        currentSession,
        currentPath,
        translatedMap,
        translatedCueMap,
        inFlightTexts,
        acceptedBatchKeys,
        pendingBatchAccepts,
        activeBatchCount,
        batchQueueUrgent,
        batchQueueFuture,
        geminiSendPauseUntil,
        geminiSendTimestamps,
        isCacheLoaded,
        currentVideo,
        userSettings
      }),
      _setTestRpcTimeoutOverride: (ms) => {
        testRpcTimeoutOverrideMs = ms;
      },
      _setTestOrphanCleanupMs: (ms) => {
        testOrphanCleanupMs = ms;
      },
      rpcOrphanCleanupDelayMs,
      _setState: (patch) => {
        if (patch.currentSession !== undefined) currentSession = patch.currentSession;
        if (patch.currentPath !== undefined) currentPath = patch.currentPath;
        if (patch.currentVideo !== undefined) currentVideo = patch.currentVideo;
        if (patch.userSettings !== undefined) userSettings = { ...userSettings, ...patch.userSettings };
        if (patch.activeBatchCount !== undefined) activeBatchCount = patch.activeBatchCount;
        if (patch.isCacheLoaded !== undefined) isCacheLoaded = patch.isCacheLoaded;
      },
      _resetState: () => {
        currentSessionId = 0;
        currentSession = null;
        currentPath = "";
        currentVideo = null;
        translatedMap.clear();
        translatedCueMap.clear();
        inFlightTexts.clear();
        acceptedBatchKeys.clear();
        pendingBatchAccepts.clear();
        diagCacheKeys.clear();
        diagResponses.clear();
        diagLogged.clear();
        lastRenderDiagSnapshot = null;
        lastSubtitleRenderSignature = "";
        attachedVideoIds.clear();
        attachVideoIdCounter = 0;
        activeBatchCount = 0;
        batchQueueUrgent = [];
        batchQueueFuture = [];
        geminiSendPauseUntil = 0;
        geminiSendTimestamps = [];
        if (geminiPaceResumeTimer) {
          clearTimeout(geminiPaceResumeTimer);
          geminiPaceResumeTimer = null;
        }
        batchFailureCooldownUntil.clear();
        testOrphanCleanupMs = null;
        isCacheLoaded = false;
        userSettings = createDefaultUserSettings();
        cleanupAllTimers();
        testRpcTimeoutOverrideMs = null;
        resolveProbeLogged.clear();
        untranslatedDiagByEpisode.clear();
      }
    };
  }

  if (typeof globalThis !== "undefined") {
    try {
      globalThis.spUntranslatedReport = spUntranslatedReport;
    } catch (_e) {
      // noop
    }
  }

})();
