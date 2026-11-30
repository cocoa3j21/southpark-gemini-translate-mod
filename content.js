// South Park AI Translate - Content Script v2.2.4 (Robust Async & Character Cues)

// 診断ログの保持件数。500 件だと render / render-empty が多く、
// throughput（送信レートの観測）に必要な時間窓が 1〜2 分しか確保できなかった。
// 実測 2026-11-29: render がリングの 97.5% を占有し cache-load / batch-accept / cache-token を
// 数秒で追放していた（`diagFreshness.evictionRisk=high`）。原因は件数上限ではなく
// **render の発火頻度**なので、下に間引きを入れて 1500 のまま維持する
// （上限を上げると diag が 1.2 MB 超からさらに膨らみ、桶＝訳の容量を圧迫する）。
const SP_DIAG_MAX_ENTRIES = 1500;
/**
 * render diag の最小発火間隔。
 * shownCueIds / 解決結果など**判定に効く部分**が変わったら即発火し、
 * 同じ状態の続き（currentTime だけが動くケース）はこの間隔で 1 件に絞る。
 * SW 側の stuck 検出は render サンプル 3 件以上（`background.js:1704`）なので、
 * 8 秒以上付かない cue は確実に 3 サンプル集まる（＝検出能力は落とさない）。
 */
const RENDER_DIAG_MIN_INTERVAL_MS = 2500;

async function spDiagContentLog(stage, data = {}) {
  try {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
    const diagData = await chrome.storage.local.get("sp_diag");
    if (!diagData || diagData.sp_diag !== true) return;
    const existing = await chrome.storage.local.get("sp_diag_logs_v1");
    let logs = [];
    if (
      existing &&
      existing.sp_diag_logs_v1 &&
      Array.isArray(existing.sp_diag_logs_v1.logs)
    ) {
      logs = existing.sp_diag_logs_v1.logs;
    }
    const entry = {
      ts: Date.now(),
      stage,
      ...data,
      /**
       * 発火元のステージ名（payload の stage で上書きされない別枠）。
       * batch-fail / model-exclude-summary などは payload 側にも stage があり、
       * stage フィールドが壊れるため群集解析に耐えなかった。
       */
      emitStage: stage
    };
    logs.push(entry);
    if (logs.length > SP_DIAG_MAX_ENTRIES) {
      logs = logs.slice(-SP_DIAG_MAX_ENTRIES);
    }
    await chrome.storage.local.set({
      sp_diag_logs_v1: {
        logs,
        meta: {
          createdAt: Date.now(),
          maxEntries: SP_DIAG_MAX_ENTRIES,
          extensionVersion: "2.2.4"
        }
      }
    });
  } catch (_e) {
    // ストレージエラーは無視して処理を継続する
  }
}

(function () {
  console.log("[SouthPark-AI] Content Script v2.2.4 loaded.");

  function spDiagContentEmit(stage, data) {
    void spDiagContentLog(stage, data && typeof data === "object" ? data : {});
  }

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
      return {
        getGeminiModelIdForRequest: () => "gemini-3.5-flash-lite",
        getDefaultCandidateId: () => "gemini-3.5-flash-lite"
      };
    }
  }
  const spGemini = getSpGeminiStandardModel();

  function getGeminiModelForRequest() {
    const spSel = getSpGeminiModelSelector();
    if (isGeminiTranslationHalted()) return null;
    const active = userSettings.gemini_active_model;
    if (active && (!spSel || !spSel.isLiteCandidateId(active))) {
      // active が非 Lite / 未知なら、標準既定値（gemini-flash-latest は非 Lite）ではなく
      // 静的 allowlist 内の最初の Lite を使う。selector 未ロード時のみ従来動作。
      const lite = spSel && typeof spSel.getDefaultLiteCandidateId === "function"
        ? spSel.getDefaultLiteCandidateId()
        : null;
      return lite || spGemini.getDefaultCandidateId();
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

  /** 通常字幕翻訳で許容する Lite 候補か（キャッシュ照合・SAFETY 救済でも使う） */
  function isNormalGeminiCandidateId(modelId) {
    if (typeof modelId !== "string") return false;
    const spSel = getSpGeminiModelSelector();
    if (spSel && typeof spSel.isLiteCandidateId === "function") {
      return spSel.isLiteCandidateId(modelId);
    }
    // selector 未ロードの環境では従来どおり allowlist で扱う
    return !!(
      spSel &&
      typeof spSel.isAllowlistedModelId === "function" &&
      spSel.isAllowlistedModelId(modelId)
    );
  }

  function isGeminiLikeModelToken(modelId) {
    return typeof modelId === "string" && /^gemini-/i.test(modelId);
  }

  /**
   * 送信スナップショットの model トークンと応答の usedModel を照合する。
   * Gemini の通常経路は Lite 候補のみ受理する。
   * Lite 内での正当な切替のみ許可し、Lite 以外の応答や別モデルキャッシュへの混入は拒否する。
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
    // 要求モデルと応答モデルの完全一致のみ受理する。
    // （別の Lite 候補同士でも、このバッチが実際に要求したモデルでなければ混入取り違えとみなし拒否する）
    return got === expected;
  }

  /**
   * SW が同一 RPC 内でフォールバックした（要求 A が 503 等で B に替わり B が成功した）かを判別する。
   *
   * `responseModelMatchesSnapshot` の完全一致だけを通すと、この正当なフォールバック応答を
   * 全件破棄してしまい、①分辺り上限を消費する再 RPC、②「Translation failed permanently」の
   * 誤解を招くログ（実測 2026-11-28 `結果受付不可: model_mismatch`）を起こしていた。
   * 一方 `snapshotMatchesAcceptContext` は同じ切替を許容しており、2つの検証が非対称だった。
   *
   * 受理してよい条件（すべて必要）:
   *  - engine が gemini
   *  - 要求モデル・応答モデルの両方が翻訳可能な Lite 候補（-tts / -image 等は不可）
   *  - 実行モデルが要求と**実際に違う**（同じならフォールバックではない）
   *  - BG 自身が `requestedModel` で「あなたの要求したモデル」と**積極的に宣言**している
   *    （`requestedModel` 欠落の応答は旧契約どおり拒否＝別タブ・旧 code・他経路の混入を認めない）
   */
  function isLegitSwModelFallback(snapshot, response) {
    if (!snapshot || !response) return false;
    if ((snapshot.engine || "gemini") !== "gemini") return false;
    const expected = snapshot.requestModel || snapshot.model;
    const got = response.usedModel;
    const asked = response.requestedModel;
    if (!expected || !got) return false;
    if (got === expected) return false;
    if (asked !== expected) return false;
    return isNormalGeminiCandidateId(expected) && isNormalGeminiCandidateId(got);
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

  function shouldRebindGeminiCacheContext(nextSettings) {
    if (!currentSession || currentSession.engine !== "gemini") return false;
    const prevTok = currentSession.model || spCache.modelTokenForCache(userSettings);
    const nextTok = spCache.modelTokenForCache(nextSettings);
    return prevTok !== nextTok;
  }

  function geminiCacheTokenForDiag(settings) {
    if (spGemini && typeof spGemini.geminiModelTokenForCache === "function") {
      return spGemini.geminiModelTokenForCache(settings || userSettings);
    }
    return spCache.modelTokenForCache(settings || userSettings);
  }

  function logCacheTokenDiag(diag) {
    if (!diagOn()) return;
    const d = diag && typeof diag === "object" ? diag : {};
    spDiagContentEmit("cache-token", {
      cacheToken: geminiCacheTokenForDiag(userSettings),
      activeModelId: userSettings.gemini_active_model || null,
      runtimeActiveId: d.runtimeActiveId != null ? d.runtimeActiveId : null,
      rebind: d.rebind === true,
      skipRebindReason: d.skipRebindReason || null,
      sessionCacheModel: currentSession ? currentSession.model || null : null
    });
  }

  function applyGeminiRuntimeFromStorage(row) {
    if (!row || typeof row !== "object") return;
    const spSel = getSpGeminiModelSelector();
    const halt = row.geminiHalt && typeof row.geminiHalt === "object" ? row.geminiHalt : null;
    userSettings = {
      ...userSettings,
      gemini_halt_active: !!(halt && halt.active === true),
      gemini_halt_reason: halt && typeof halt.reason === "string" ? halt.reason : null,
      gemini_halt_detail: halt && typeof halt.detail === "string" ? halt.detail : null,
      // 全候補の一時除外だけなら「停止」ではなく解除予定まで待機する。
      // SW が記録した earliest 解除予定をここで保持し、再評価プローブの間隔に使う。
      gemini_halt_cooling: !!(halt && halt.cooling === true),
      gemini_halt_retry_after_ms:
        halt && typeof halt.retryAfterMs === "number" && halt.retryAfterMs > 0
          ? Math.round(halt.retryAfterMs)
          : null
    };
    if (userSettings.gemini_halt_active) {
      normalizeGeminiActiveModelForContent({ rebind: false });
      if (diagOn()) {
        spDiagContentEmit("runtime-apply", {
          haltSkipped: true,
          haltReason: userSettings.gemini_halt_reason || null,
          haltDetail: userSettings.gemini_halt_detail || null
        });
      }
      return;
    }
    const prev = userSettings.gemini_active_model;
    const next = typeof row.activeModelId === "string" && row.activeModelId
      ? row.activeModelId
      : null;

    if (next && spSel && !isNormalGeminiCandidateId(next)) {
      // 保存済み active が Lite 以外なら、新規送信では使わず Lite既定へ戻す。
      // ここで静的 allowlist を使うと、一覧から自動取得した新 Lite（3.1 等）を
      // タブ側だけで破棄して既定 Lite に戻してしまう（bg と食い違う）。
      const cleared = { ...userSettings, gemini_active_model: null };
      const rebindNonLite = shouldRebindGeminiCacheContext(cleared);
      userSettings = cleared;
      if (rebindNonLite) {
        rebindEpisodeCacheContext({ reason: "runtime_non_lite_active" });
      }
      logCacheTokenDiag({
        runtimeActiveId: null,
        rebind: rebindNonLite,
        skipRebindReason: rebindNonLite ? null : "cache_token_unchanged"
      });
      return;
    }

    let rebindTriggered = false;
    let skipRebindReason = null;
    if (next) {
      const merged = { ...userSettings, gemini_active_model: next };
      if (shouldRebindGeminiCacheContext(merged)) {
        userSettings = merged;
        rebindEpisodeCacheContext({ reason: "runtime_cache_token_change" });
        rebindTriggered = true;
      } else {
        userSettings = merged;
        if (prev && prev !== next) {
          skipRebindReason = "cache_token_unchanged";
        } else if (!prev) {
          skipRebindReason = "initial_active_sync";
        }
      }
    } else {
      /**
       * 3b: bg 側が halt 等で activeModelId を null にしても、タブ側は最後の Lite を保持する。
       * クリア＋rebind すると cache token が既定 Lite に変わり、その名前の桶がストレージに
       * 無い環境では保存済み訳を 1 件も読めなくなる（実測 2026-11-28 の halt 時症状）。
       * 非 Lite が残っている場合のみ、従来どおり既定へ戻す。
       */
      const held = userSettings.gemini_active_model;
      if (held && isNormalGeminiCandidateId(held)) {
        rebindTriggered = false;
        skipRebindReason = "hold_active_on_null_runtime";
      } else {
        rebindTriggered = normalizeGeminiActiveModelForContent({ rebind: true });
        if (!rebindTriggered) {
          skipRebindReason = "no_runtime_active_update";
        }
      }
    }
    logCacheTokenDiag({
      runtimeActiveId: next || null,
      rebind: rebindTriggered,
      skipRebindReason: rebindTriggered ? null : skipRebindReason
    });
    if (diagOn()) {
      spDiagContentEmit("runtime-apply", {
        prev: prev || null,
        next: next || null,
        rebindTriggered,
        haltSkipped: false
      });
    }
  }

  function isGeminiTranslationHalted() {
    return userSettings.engine === "gemini" && userSettings.gemini_halt_active === true;
  }

  /** halt が「一時的な選択不能」で、再評価プローブを送ってよいか */
  function isHaltReevalEligible() {
    if (!isGeminiTranslationHalted()) return false;
    if (userSettings.gemini_halt_reason !== "no_eligible_model") return false;
    return HALT_REEVAL_DETAILS.has(userSettings.gemini_halt_detail);
  }

  /** halt 解除時に再評価プローブの間隔・状態をリセット */
  function resetHaltReevalState() {
    haltReevalNextAt = 0;
    haltReevalIntervalMs = 0;
    haltReevalInFlight = false;
    haltReevalProbeOwnerAcceptKey = null;
    haltReevalProbeOwnerSessionId = null;
    haltReevalProbeOwnerDispatchSeq = 0;
    haltReevalProbePendingDispatchSeq = 0;
  }

  /**
   * 再評価プローブ RPC の所有者（acceptKey）。タイムアウト・孤児掃除・成否でロック解除する際に照合する。
   * isHaltReevalEligible() とは独立（解除判定に使わない）。
   */
  function noteHaltReevalProbeOwnerForBatch(snapshot, session) {
    if (!snapshot || !session) return;
    if (!isGeminiTranslationHalted() || !haltReevalInFlight) return;
    haltReevalProbeOwnerAcceptKey = snapshot.acceptKey;
    haltReevalProbeOwnerSessionId = session.id;
    haltReevalProbeOwnerDispatchSeq = haltReevalProbePendingDispatchSeq;
  }

  /** 当該 acceptKey のプローブが終了したときのみ再評価 inFlight ロックを解除（間隔・halt 状態は維持） */
  function releaseHaltReevalProbeLockForOwner(acceptKey, session, dispatchSeq) {
    if (!haltReevalInFlight) return false;
    /** 所有者未登録（note 前の早期 return）: acceptKey 未指定時のみプローブロックを戻す */
    if (!haltReevalProbeOwnerAcceptKey) {
      if (acceptKey) return false;
      haltReevalInFlight = false;
      haltReevalProbeOwnerSessionId = null;
      haltReevalProbeOwnerDispatchSeq = 0;
      return true;
    }
    if (haltReevalProbeOwnerAcceptKey !== acceptKey) return false;
    if (
      typeof dispatchSeq === "number" &&
      typeof haltReevalProbeOwnerDispatchSeq === "number" &&
      haltReevalProbeOwnerDispatchSeq !== dispatchSeq
    ) {
      return false;
    }
    if (
      typeof haltReevalProbeOwnerSessionId === "number" &&
      session &&
      session.id !== haltReevalProbeOwnerSessionId
    ) {
      return false;
    }
    haltReevalInFlight = false;
    haltReevalProbeOwnerAcceptKey = null;
    haltReevalProbeOwnerSessionId = null;
    haltReevalProbeOwnerDispatchSeq = 0;
    return true;
  }

  /** プローブバッチの早期 return 時のみロック解除を試みる */
  function releaseHaltReevalProbeOnEarlyBatchExit(acceptKey, session, dispatchSeq) {
    if (!haltReevalInFlight) return;
    releaseHaltReevalProbeLockForOwner(acceptKey, session, dispatchSeq);
  }

  /**
   * プローブがキューに滞留し inFlight のままのとき、間隔+猶予経過後にロックを解放する。
   * @returns {boolean} 解放した場合 true
   */
  function tryReleaseStuckHaltReevalProbeWatchdog() {
    if (!haltReevalInFlight) return false;
    const now = Date.now();
    const nextAt = typeof haltReevalNextAt === "number" ? haltReevalNextAt : 0;
    if (nextAt > 0) {
      if (now <= nextAt) return false;
      if (now - nextAt < HALT_REEVAL_WATCHDOG_GRACE_MS) return false;
    }

    const sessionStub =
      typeof haltReevalProbeOwnerSessionId === "number"
        ? (currentSession && currentSession.id === haltReevalProbeOwnerSessionId
            ? currentSession
            : { id: haltReevalProbeOwnerSessionId })
        : null;

    let released = false;
    if (haltReevalProbeOwnerAcceptKey) {
      released = releaseHaltReevalProbeLockForOwner(
        haltReevalProbeOwnerAcceptKey,
        sessionStub,
        haltReevalProbeOwnerDispatchSeq
      );
    } else {
      released = releaseHaltReevalProbeLockForOwner(null, sessionStub, null);
    }

    if (!released && haltReevalInFlight && !haltReevalProbeOwnerAcceptKey) {
      haltReevalInFlight = false;
      haltReevalProbeOwnerSessionId = null;
      haltReevalProbeOwnerDispatchSeq = 0;
      released = true;
    }

    if (!released && haltReevalInFlight) {
      return false;
    }

    haltReevalNextAt = 0;
    spDiagContentEmit("halt-reeval-watchdog", {
      detail: userSettings.gemini_halt_detail || null,
      hadOwner: !!haltReevalProbeOwnerAcceptKey,
      overdueMs: nextAt > 0 ? now - nextAt : null
    });
    return true;
  }

  /**
   * halt レコードの待機ヒント（cooling / retryAfterMs）から次プローブ間隔を作る。
   * 既定の指数バックオフ（60s→300s）は 503 由来の一時除外に対して早すぎ（空振り）／
   * 遅すぎ（回復が遅れる）になるため、SW が知っている earliest 解除予定を優先する。
   * @returns {number|null} 使えないときは null（従来どおり指数バックオフ）
   */
  function haltReevalIntervalFromHaltHint() {
    if (!userSettings || userSettings.gemini_halt_cooling !== true) return null;
    const raw = Number(userSettings.gemini_halt_retry_after_ms);
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return Math.min(HALT_REEVAL_MAX_MS, Math.max(HALT_REEVAL_BASE_MS, Math.round(raw)));
  }

  /**
   * halt 中でも一定間隔で「再評価を促す翻訳リクエスト」を1件だけ送る。
   * 既存の enqueueBatch を使い、新しいメッセージ種別は作らない。
   * 解除されなければ間隔を延長（上限 HALT_REEVAL_MAX_MS）。
   * SW が解除予定（retryAfterMs）を記録している場合は指数バックオフではなく実時間に合わせる。
   */
  function maybeSendHaltReevalProbe() {
    tryReleaseStuckHaltReevalProbeWatchdog();
    if (!isHaltReevalEligible()) return false;
    if (haltReevalInFlight) return false;
    const now = Date.now();
    if (haltReevalNextAt && now < haltReevalNextAt) return false;
    if (!currentSession || !currentVideo) return false;
    const line = pickHaltReevalProbeLine(currentVideo);
    if (!line) return false;

    const prevInterval = haltReevalIntervalMs;
    const hintInterval = haltReevalIntervalFromHaltHint();
    haltReevalIntervalMs = hintInterval != null
      ? hintInterval
      : (prevInterval ? Math.min(prevInterval * 2, HALT_REEVAL_MAX_MS) : HALT_REEVAL_BASE_MS);
    haltReevalNextAt = now + haltReevalIntervalMs;
    haltReevalInFlight = true;
    haltReevalProbePendingDispatchSeq += 1;

    if (diagOn()) {
      spDiagContentEmit("halt-reeval", {
        detail: userSettings.gemini_halt_detail,
        nextIntervalMs: haltReevalIntervalMs,
        intervalSource: hintInterval != null ? "halt-cooling" : "backoff"
      });
    }

    const queued = enqueueBatch([line], currentSession, "urgent", { isHaltReevalProbe: true });
    if (!queued) {
      haltReevalInFlight = false;
      haltReevalProbeOwnerAcceptKey = null;
      haltReevalProbeOwnerSessionId = null;
      haltReevalProbeOwnerDispatchSeq = 0;
      return false;
    }
    return true;
  }

  /** 再評価プローブに使う未訳行を1件選ぶ（字幕本文はログに出さない） */
  function pickHaltReevalProbeLine(video) {
    if (!video || !video.textTracks) return null;
    for (let t = 0; t < video.textTracks.length; t++) {
      const track = video.textTracks[t];
      if (track.mode === "disabled") continue;
      const cues = track.cues || track.activeCues;
      if (!cues || cues.length === 0) continue;
      for (let i = 0; i < cues.length; i++) {
        const line = cueLineMeta(cues[i]);
        if (!line.text) continue;
        if (hasStoredTranslation(line, currentSession.style)) continue;
        if (inFlightTexts.has(translationInflightKey(line, currentSession.style))) continue;
        return line;
      }
    }
    return null;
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
  let renderActiveSubtitlesCallCount = 0;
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
  // 直近受理した訳（診断用バッファ）
  // { usedModel, entries: [{ key, entry }] }
  let lastAcceptedBatch = null;
  /**
   * 同一視聴セッション内の表示専用ホールド（モデル切替後も受理済み訳を表示）。
   * 永続ストレージ・hasStoredTranslation・先読み判定には使わない。
   */
  let sessionAcceptedDisplayHold = null;
  /** rebind 読込中のみ：旧 map の表示用コピー（accept・保存には使わない） */
  let rebindDisplayStaging = null;
  let rebindStartedAt = 0;
  /** 直前の loadEpisodeCache が rebind 直後の読込か（診断用） */
  let cacheLoadFollowedRebind = false;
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
  /** render diag の間引き状態（payload 全文でなく判定_SIG_で比べる） */
  let lastRenderDiagSignature = "";
  let lastRenderDiagAt = 0;
  let lastRenderEmptyDiagSnapshot = null;
  /**
   * untranslated-report の自動送出間隔（diag 時のみ）。
   * 従来このレポートはタブ側から手動呼出が必要で、SW の capture では対象 cue を
   * 特定できなかった（「欠落 cue 未特定」の実測原因）。窓が詰まっていても
   * 累積した未訳一覧は残るので、定期送出すれば SW だけで判定できる。
   */
  const UNTRANSLATED_REPORT_INTERVAL_MS = 15000;
  let untranslatedReportLastAt = 0;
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
  /** 直近の排出で何ジョブを合流したか（診断専用。送信挙動には影響しない） */
  let lastBatchCoalesceJobs = 0;
  let lastBatchCoalesceAt = 0;
  /** 直近のキャッシュ保存失敗（quota 検出含む）。0 件なら null */
  let lastCacheSaveFailure = null;
  let cacheSaveFailureCount = 0;
  /** A案の保存時 prune 実績（ctxfp 旧世代）。診断用 */
  let lastCacheFpPrune = null;
  let cacheFpPruneTotal = 0;
  /** SW の同一 RPC 内フォールバック応答を受理した実績（model_mismatch 誤破棄の対策） */
  let lastModelFallbackAccept = null;
  let modelFallbackAcceptCount = 0;
  let geminiSendPauseUntil = 0;
  let geminiSendTimestamps = [];
  let geminiPaceResumeTimer = null;
  /**
   * 送信一時停止の待機上限（ms）。これを超える停止は await で待たず、
   * cue を冷却して解放し、復帰タイマー（scheduleGeminiPaceResume / 120秒刻み）で再評価する。
   * activeBatchCount（既定1）を長時間占有してキュー全体を止めるのを避けるため。
   */
  const PACING_AWAIT_MAX_MS = 20 * 1000;
  /** halt 中の再評価プローブ（デッドロック解消）。次回送信時刻・現在間隔・処理中フラグ */
  let haltReevalNextAt = 0;
  let haltReevalIntervalMs = 0;
  let haltReevalInFlight = false;
  let haltReevalProbeOwnerAcceptKey = null;
  let haltReevalProbeOwnerSessionId = null;
  /** 同一 acceptKey への再プローブでも世代を区別する（毎送信で増分） */
  let haltReevalProbeOwnerDispatchSeq = 0;
  let haltReevalProbePendingDispatchSeq = 0;
  const HALT_REEVAL_BASE_MS = 60 * 1000;
  const HALT_REEVAL_MAX_MS = 300 * 1000;
  /** 再評価間隔経過後、プローブがキュー/RPC に到達しないときの解放猶予 */
  const HALT_REEVAL_WATCHDOG_GRACE_MS = 30 * 1000;
  /** 再評価プローブを送ってよい halt detail（一時的な選択不能のみ） */
  const HALT_REEVAL_DETAILS = new Set([
    "eligible_empty",
    "all_allowlisted_blocked",
    "all_candidates_blocked",
    "allowlist_empty_intersection"
  ]);

  // 再試行設定
  const MAX_RETRIES = 2; // 追加再試行回数 (総試行回数は 1 + MAX_RETRIES = 3回)
  /** 503 (high demand) 時の追加再試行回数（0 = 初回のみ送信） */
  const MAX_RETRIES_HTTP_503 = 0;
  /** 先読み・urgent キュー投入・dequeue 再検証の「先」窓（秒） */
  // 案I: 先読み窓を 120→240 秒へ拡大。窓外の遠い未来 cue は
  // urgent/future 候補に積まず（futureBeyondWindow）、キュー肥大と無駄送信を防ぐ。
  const PREFETCH_AHEAD_SEC = 240;
  /**
   * 先読み poll の間隔（`prefetch_poll_enabled` が true のときだけ走る）。
   * 窓が 240 秒あるので 3 秒は過剰（SW 起床・走査頻度・ログ圧に対して割に合わない）。
   * 10 秒でも体感差は小さいため引き上げる。既定は OFF のまま（既存ユーザー動作不変）。
   */
  const PREFETCH_POLL_MS = 10000;

  function batchMaxRetriesForError(err) {
    const st = err && err.status;
    if (st === 503 || st === "503") return MAX_RETRIES_HTTP_503;
    return MAX_RETRIES;
  }
  // content→background の chrome.runtime.sendMessage 応答待ち（Gemini 本体＋モデル試行を含む往復）
  const REQUEST_TIMEOUT_BASE_MS = 45000;
  const REQUEST_TIMEOUT_PER_LINE_MS = 3500;
  const REQUEST_TIMEOUT_MAX_MS = 120000;
  const REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_BASE_MS; // 既定（1行相当の下限）
  // 無料枠ではリクエスト数が律速になるため、短い字幕をまとめて送る。
  // 1回20行・最大5回/分でも、従来の1回12行・4回/分より供給量を増やせる。
  const MAX_LINES_PER_TRANSLATE_RPC = 20;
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

  function finalizeOrphanRpcPending(acceptKey, items, session, snapshot, probeDispatchSeq) {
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
    releaseHaltReevalProbeLockForOwner(acceptKey, session, probeDispatchSeq);
    if (diagOn()) {
      spDiagContentEmit("batch-orphan-cleanup", {
        stage: "rpc_orphan_cleanup",
        engine: snapshot?.engine ?? null,
        acceptKey: clipDiag(acceptKey),
        sessionId: session.id
      });
    }
  }

  function scheduleRpcOrphanCleanup(snapshot, items, session, acceptKey, lineCount, probeDispatchSeq) {
    const delayMs = rpcOrphanCleanupDelayMs(lineCount);
    const timer = setTimeout(() => {
      finalizeOrphanRpcPending(acceptKey, items, session, snapshot, probeDispatchSeq);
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

  function enrichLineMetaWithContextFingerprint(lineMeta, orderedCues) {
    if (!lineMeta || !isContextTranslationEnabled(userSettings) || !spCtx) return lineMeta;
    // orderedCues（同一スキャンで共有した ordered）が渡された場合はそれを優先する。
    // 未指定時は従来どおり currentVideo から収集する（buildSubtitleDisplayItems 等の既存呼び出しは不変）。
    const ordered = (orderedCues !== undefined && orderedCues !== null)
      ? orderedCues
      : (currentVideo ? spCtx.collectOrderedCuesFromVideo(currentVideo) : []);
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
    if (kind === "content_blocked") {
      return (
        base ||
        "コンテンツフィルタにより翻訳を生成できませんでした（この字幕バッチはスキップします）"
      );
    }
    if (base) return base;
    if (response.status === 429) {
      return "(429) API レート制限";
    }
    return "翻訳結果が空です";
  }

  function batchFailureCooldownMs(response) {
    const now = Date.now();
    if (response && response.geminiErrorKind === "models_cooling") {
      if (typeof response.retryAfterMs === "number" && response.retryAfterMs > 0) {
        return response.retryAfterMs;
      }
    }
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
    // models_cooling は sendPause/quota を運ばないため、retryAfterMs を送信一時停止に換算して反映する。
    // 無いと cue 単位の冷却だけで、他の未訳 cue が同じ一時除外を何度も撃ち直す（ログ連発・レート浪費）。
    if (response && response.geminiErrorKind === "models_cooling" &&
        typeof response.retryAfterMs === "number" && response.retryAfterMs > 0) {
      candidates.push(now + response.retryAfterMs);
    }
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

  /**
   * MV3 Service Worker の再起動・拡張更新などで起きる一時的な RPC 切断。
   * API 応答エラーとは異なり content 側で再送しないと字幕キューが途切れる。
   * 対象を Chrome の既知文言に限定し、API キー・quota・通常の翻訳失敗は再送しない。
   */
  function isTransientRuntimeMessageChannelError(err) {
    const message = err && typeof err.message === "string" ? err.message : String(err || "");
    return /listener indicated an asynchronous response[\s\S]*message channel closed/i.test(message)
      || /message port closed before a response was received/i.test(message)
      // MV3: Service Worker がスリープ中／起動直後の sendMessage で返る既知文言。
      // 未達なので二重送信にならず、batchRetryDelayMs(3s+) の再送で復旧できる。
      || /could not establish connection[\s\S]*receiving end does not exist/i.test(message);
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

  // K1/K2 契約版: 欠落 cue のみを 5 秒冷却（成功 cue は冷却しない＝再送枠を食わせない）。
  function markBatchFailureCooldownIndices(items, indices, session, response, waitMs) {
    const base = (typeof waitMs === "number" && waitMs > 0) ? waitMs : batchFailureCooldownMs(response);
    const until = Date.now() + base;
    (Array.isArray(indices) ? indices : []).forEach((index) => {
      const item = items && items[index];
      if (!item) return;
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

  function buildBatchFailExcludeOneLine(response, err) {
    const kind = response?.geminiErrorKind ?? err?.geminiErrorKind ?? null;
    const retryMs = response?.retryAfterMs ?? err?.retryAfterMs ?? null;
    const attempted = response?.geminiModelsAttempted ?? err?.geminiModelsAttempted ?? null;
    const attemptedStr = Array.isArray(attempted) ? attempted.join("→") : "—";
    const retrySec =
      typeof retryMs === "number" && retryMs > 0 ? `${Math.ceil(retryMs / 1000)}s` : "—";
    const pauseUntil = response?.geminiSendPauseUntil ?? err?.geminiSendPauseUntil ?? null;
    const pauseNote =
      typeof pauseUntil === "number" && pauseUntil > Date.now()
        ? `pauseUntil≈${Math.ceil((pauseUntil - Date.now()) / 1000)}s`
        : null;
    const parts = [
      `kind=${kind || "?"}`,
      `models=${attemptedStr}`,
      `retryAfter=${retrySec}`,
      pauseNote
    ].filter(Boolean);
    return parts.join(" ");
  }

  /**
   * batch-fail の診断。items を受け取り、どの cue が落とされたかを特定できるようにする。
   * acceptKey だけでは cueId に戻せせず、「キャッシュに訳がない」層の切り分けができないため。
   */
  function logBatchFailureDiag(snapshot, response, err, stage, items) {
    if (!diagOn()) return;
    const geminiErrorKind = response?.geminiErrorKind ?? err?.geminiErrorKind ?? null;
    const retryAfterMs = response?.retryAfterMs ?? err?.retryAfterMs ?? null;
    const geminiModelsAttempted =
      response?.geminiModelsAttempted ?? err?.geminiModelsAttempted ?? null;
    const rows = Array.isArray(items) ? items : [];
    spDiagContentEmit("batch-fail", {
      stage: stage || err?.failureStage || response?.failureStage || "rpc",
      status: response?.status ?? err?.status ?? null,
      engine: snapshot?.engine ?? null,
      /** 欠落した可能性のある cue（先頭20件・字幕本文は cueHead のみ） */
      cueIds: rows.map((row) => row.cueId || null).slice(0, 20),
      cueStarts: rows
        .map((row) => (typeof row.start === "number" ? Math.round(row.start * 10) / 10 : null))
        .slice(0, 20),
      cueCount: rows.length,
      geminiErrorKind,
      deeplErrorKind: response?.deeplErrorKind ?? err?.deeplErrorKind ?? null,
      requestModel: snapshot?.requestModel ?? null,
      responseModel: response?.usedModel || response?.requestedModel || response?.activeModelId || null,
      attemptedModelId: response?.attemptedModelId ?? err?.attemptedModelId ?? null,
      httpSucceeded: response?.httpSucceeded ?? err?.httpSucceeded ?? null,
      responseKind: response?.responseKind ?? err?.responseKind ?? null,
      parseReason: response?.parseReason ?? err?.parseReason ?? null,
      rowIssue: response?.rowIssue ?? err?.rowIssue ?? null,
      geminiHttpSendCount: response?.geminiHttpSendCount ?? err?.geminiHttpSendCount ?? null,
      geminiModelsAttempted,
      retryAfterMs,
      modelSwitchReason: response?.modelSwitchReason ?? null,
      excludeOneLine: buildBatchFailExcludeOneLine(response, err),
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

  function snapshotMatchesAcceptContext(snapshot, response) {
    if (!snapshot || !currentSession) return false;
    if (currentSession.id !== snapshot.sessionId) return false;
    if (currentSession.revision !== snapshot.revision) return false;
    if (currentSession.style !== snapshot.style) return false;
    if (currentSession.engine !== snapshot.engine) return false;
    if (!!snapshot.contextTranslationEnabled !== isContextTranslationEnabled(userSettings)) return false;
    // model / cacheKey の不一致は「このバッチが実際に A→B へフォールバックし、
    // 応答の usedModel が現在のモデルと一致する」場合のみ許容する。
    // - 別タブが activeModelId を B に変えただけ（このバッチは A で成功）は拒否
    // - cacheKey だけの不一致（エピソード変更等）や model 同一は拒否
    if (currentSession.model !== snapshot.model || currentSession.cacheKey !== snapshot.cacheKey) {
      const spSel = getSpGeminiModelSelector();
      const engine = snapshot.engine || "gemini";
      const modelChanged = currentSession.model !== snapshot.model;
      const usedModel = response && (response.usedModel || response.requestedModel || response.activeModelId);
      const legitSwitch = modelChanged && engine === "gemini" && spSel &&
        // 静的 allowlist ではなく Lite 判定。一覧から自動取得した新 Lite 同士の
        // 正当なフォールバックを model_mismatch で捨てないため。
        isNormalGeminiCandidateId(snapshot.model) &&
        isNormalGeminiCandidateId(currentSession.model) &&
        // 応答の usedModel が現在のモデルと一致（このバッチが B で成功した証拠）
        !!usedModel && usedModel === currentSession.model;
      if (!legitSwitch) return false;
    }
    return isSessionActive({ ...currentSession, id: snapshot.sessionId, cacheKey: currentSession.cacheKey });
  }

  /** 応答から requestId -> 訳テキスト のマップを作る（部分受理用・値は trim） */
  function buildResponseTextById(response) {
    const map = new Map();
    const keyed = response && response.translationsKeyed;
    if (Array.isArray(keyed)) {
      for (const row of keyed) {
        if (!row || typeof row !== "object") continue;
        const id = row.id || row.requestId || row.request_id;
        const text = row.text != null ? row.text : row.translation;
        if (id && typeof text === "string" && text.trim()) map.set(String(id), text.trim());
      }
    } else if (keyed && typeof keyed === "object") {
      for (const [id, text] of Object.entries(keyed)) {
        if (typeof text === "string" && text.trim()) map.set(String(id), text.trim());
      }
    }
    return map;
  }

  /** keyed_mismatch などの構造化理由（字幕本文・APIキーは出さない） */
  function keyedMismatchDetail(response) {
    if (!response) return "no_response";
    if (response.parseReason) return String(response.parseReason);
    if (response.rowIssue && response.rowIssue.issue) return `row_${response.rowIssue.issue}`;
    if (response.keyedReason) return String(response.keyedReason);
    return "keyed_missing_or_unknown_id";
  }

  function acceptBatchTranslationResult(snapshot, items, session, response, meta = {}) {
    const acceptKey = snapshot.acceptKey;
    if (acceptedBatchKeys.has(acceptKey)) {
      releaseInflightItems(items, session);
      pendingBatchAccepts.delete(acceptKey);
      return { accepted: false, reason: "duplicate" };
    }
    if (!snapshotMatchesAcceptContext(snapshot, response)) {
      releaseInflightItems(items, session);
      pendingBatchAccepts.delete(acceptKey);
      return { accepted: false, reason: "context_mismatch" };
    }
    if (meta.error || !response || !response.success) {
      releaseInflightItems(items, session);
      pendingBatchAccepts.delete(acceptKey);
      return { accepted: false, reason: meta.error ? "transport_error" : "api_failure" };
    }

    // SAFETY 部分回収の救済: 応答モデルが許可リスト内の Lite 候補なら、ここで全件拒否しない。
    // （従来は usedModel が送信モデルと違うだけで model_mismatch になり、
    //   cue 分割・マスキングで回収した成功訳まで捨てて全件冷却していた）
    const gotModel = response.usedModel || response.requestedModel || response.activeModelId;
    const safetyPartialRecovery = response.partialRecovery === true &&
      (snapshot.engine || "gemini") === "gemini" && isNormalGeminiCandidateId(gotModel);
    // SW 内の同一 RPC で Lite→Lite のフォールバックが起きた場合は受理する（下文で counts に記録）
    const modelMatches = responseModelMatchesSnapshot(snapshot, response);
    const swModelFallback = !modelMatches && isLegitSwModelFallback(snapshot, response);
    if (!modelMatches && !safetyPartialRecovery && !swModelFallback) {
      releaseInflightItems(items, session);
      pendingBatchAccepts.delete(acceptKey);
      return { accepted: false, reason: "model_mismatch", detailReason: "response_model_differs" };
    }
    if (swModelFallback) {
      lastModelFallbackAccept = {
        at: Date.now(),
        requestModel: snapshot.requestModel || snapshot.model || null,
        usedModel: response.usedModel || null,
        cueCount: items.length,
        acceptKey: clipDiag(acceptKey)
      };
      modelFallbackAcceptCount += 1;
      if (diagOn()) {
        spDiagContentEmit("model-fallback-accept", {
          acceptKey: clipDiag(acceptKey),
          requestModel: lastModelFallbackAccept.requestModel,
          usedModel: lastModelFallbackAccept.usedModel,
          cueCount: items.length,
          modelSwitchReason: response.modelSwitchReason || null
        });
      }
    }

    // K1/K2 契約版: partialRecovery は詳細アライメントで欠落 index を確定する。
    const aligned = alignBatchTranslationsDetailed(items, response);
    if (!aligned.ok) {
      // 非 partial / unknown/duplicate/contract_unavailable: 従来どおり全体拒否（部分受理しない）
      releaseInflightItems(items, session);
      pendingBatchAccepts.delete(acceptKey);
      return {
        accepted: false,
        reason: "keyed_mismatch",
        detailReason: aligned.reason || keyedMismatchDetail(response)
      };
    }
    if (aligned.partial) {
      // 部分受理: 届いた行だけ保存し、欠落 cue のみを 5 秒冷却（成功 cue は冷却しない）
      const genModel = response.usedModel || response.requestedModel || response.activeModelId || null;
      const missingSet = new Set(aligned.missingIndexes);
      const partialEntries = [];
      let acceptedCount = 0;
      items.forEach((item, index) => {
        const sKey = translationInflightKey(item, session.style);
        if (missingSet.has(index)) {
          inFlightTexts.delete(sKey);
          return;
        }
        const raw = aligned.translations[index];
        const translated = applyCharacterPostprocess(raw, item.speaker, {
          maskKenny: false,
          style: session.style
        });
        storeTranslationResult(item, translated, session.style);
        const storedKey = spLookup.buildTranslationLookupKey(item, session.style);
        const storedEntry = translatedCueMap.get(storedKey);
        if (storedEntry) {
          partialEntries.push({ key: storedKey, entry: storedEntry });
          registerAcceptedTranslationForSessionDisplay(item, storedEntry, genModel, session);
        }
        inFlightTexts.delete(sKey);
        acceptedCount++;
      });
      markBatchFailureCooldownIndices(items, aligned.missingIndexes, session, response, 5000);
      lastAcceptedBatch = {
        usedModel: genModel,
        entries: partialEntries,
        path: session.path,
        engine: session.engine,
        style: session.style,
        revision: session.revision,
        contextTranslationEnabled: !!snapshot.contextTranslationEnabled
      };
      acceptedBatchKeys.add(acceptKey);
      pendingBatchAccepts.delete(acceptKey);
      scheduleSaveEpisodeCache(session);
      if (diagOn()) {
        spDiagContentEmit("batch-partial-accept", {
          source: meta.source || "unknown",
          acceptKey: clipDiag(snapshot.acceptKey),
          acceptedCount,
          missingCount: aligned.missingIndexes.length,
          missingIndexes: aligned.missingIndexes.slice(),
          /** 欠落 cue の ID・時刻（キャッシュ欠落層の特定に必須） */
          missingCueIds: aligned.missingIndexes.map(
            (idx) => (items[idx] && items[idx].cueId) || null
          ),
          missingStarts: aligned.missingIndexes.map((idx) => {
            const row = items[idx];
            return row && typeof row.start === "number" ? Math.round(row.start * 10) / 10 : null;
          })
        });
      }
      if (currentVideo && isSessionActive(session)) {
        renderActiveSubtitles(currentVideo);
      }
      return {
        accepted: true,
        partial: true,
        acceptedCount,
        missingCount: aligned.missingIndexes.length,
        detailReason: null,
        source: meta.source || "unknown"
      };
    }
    const results = aligned.translations;

    const wantDiagMeta = batchNeedsDiagMeta(items);
    if (diagOn()) {
      spDiagContentEmit("batch-accept", {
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

    const acceptedEntries = [];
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
      const storedKey = spLookup.buildTranslationLookupKey(item, session.style);
      const storedEntry = translatedCueMap.get(storedKey);
      const genModel = response.usedModel || response.requestedModel || response.activeModelId || null;
      if (storedEntry) {
        acceptedEntries.push({ key: storedKey, entry: storedEntry });
        registerAcceptedTranslationForSessionDisplay(item, storedEntry, genModel, session);
      }
      inFlightTexts.delete(translationInflightKey(item, session.style));
    });
    lastAcceptedBatch = {
      usedModel: response.usedModel || response.requestedModel || response.activeModelId || null,
      entries: acceptedEntries,
      // 元バッチの不変な非モデル文脈（復元時に一致を要求する）
      path: session.path,
      engine: session.engine,
      style: session.style,
      revision: session.revision,
      contextTranslationEnabled: !!snapshot.contextTranslationEnabled
    };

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

  function nonModelDisplayHoldContext(session) {
    if (!session) return null;
    return {
      sessionId: session.id,
      path: session.path,
      engine: session.engine,
      style: session.style,
      revision: session.revision,
      contextTranslationEnabled: !!session.contextTranslationEnabled
    };
  }

  function displayHoldContextsEqual(a, b) {
    if (!a || !b) return false;
    return (
      a.sessionId === b.sessionId &&
      a.path === b.path &&
      a.engine === b.engine &&
      a.style === b.style &&
      a.revision === b.revision &&
      !!a.contextTranslationEnabled === !!b.contextTranslationEnabled
    );
  }

  function clearSessionAcceptedDisplayHold() {
    sessionAcceptedDisplayHold = null;
  }

  function ensureSessionAcceptedDisplayHold(session) {
    const ctx = nonModelDisplayHoldContext(session);
    if (!ctx) return null;
    if (
      sessionAcceptedDisplayHold &&
      displayHoldContextsEqual(sessionAcceptedDisplayHold, ctx)
    ) {
      return sessionAcceptedDisplayHold;
    }
    sessionAcceptedDisplayHold = { ...ctx, byKey: new Map() };
    return sessionAcceptedDisplayHold;
  }

  function sessionAcceptedDisplayHoldActive() {
    if (!sessionAcceptedDisplayHold || !currentSession) return false;
    const want = nonModelDisplayHoldContext(currentSession);
    return displayHoldContextsEqual(sessionAcceptedDisplayHold, want);
  }

  /**
   * 受理直後の訳を表示ホールドへ登録（生成元 Lite モデルID付き。ストレージ保存とは独立）。
   */
  function registerAcceptedTranslationForSessionDisplay(item, entry, usedModel, session) {
    if (!item || !entry || !session || !isSessionActive(session)) return;
    const modelId = typeof usedModel === "string" ? usedModel : "";
    if (!modelId || !isNormalGeminiCandidateId(modelId)) return;
    if ((session.engine || userSettings.engine) === "deepl") return;
    const hold = ensureSessionAcceptedDisplayHold(session);
    if (!hold) return;
    const key = spLookup.buildTranslationLookupKey(item, session.style);
    hold.byKey.set(key, { entry: { ...entry }, usedModel: modelId });
  }

  function resolveSessionAcceptedDisplayTranslation(item, style) {
    if (!sessionAcceptedDisplayHoldActive() || !item) return null;
    const targetStyle = style || userSettings.style;
    const key = spLookup.buildTranslationLookupKey(item, targetStyle);
    const row = sessionAcceptedDisplayHold.byKey.get(key);
    if (!row || !row.entry) return null;
    const entry = row.entry;
    const trans = typeof entry.trans === "string" ? entry.trans : "";
    if (!trans.trim()) return null;
    const mismatch = classifyCacheEntryAgainstItem(item, entry);
    if (mismatch.length > 0) {
      if (diagOn()) {
        spDiagContentEmit("hold-miss", {
          cueId: item.cueId || null,
          mismatch,
          lookupKey: clipDiag(key)
        });
      }
      return null;
    }
    return trans;
  }

  function rebindDisplayStagingActive() {
    if (!rebindDisplayStaging || !currentSession) return false;
    return (
      rebindDisplayStaging.sessionId === currentSession.id &&
      rebindDisplayStaging.path === currentSession.path &&
      rebindDisplayStaging.style === currentSession.style
    );
  }

  function beginRebindDisplayStaging(session) {
    if (!session) return;
    rebindDisplayStaging = {
      sessionId: session.id,
      path: session.path,
      style: session.style,
      textMap: new Map(translatedMap),
      cueMap: new Map(translatedCueMap)
    };
    rebindStartedAt = Date.now();
  }

  function endRebindDisplayStaging() {
    rebindDisplayStaging = null;
    rebindStartedAt = 0;
  }

  function cacheEntryToLineMeta(entry) {
    if (!entry || typeof entry !== "object") return null;
    const text = typeof entry.orig === "string" ? entry.orig : "";
    if (!text.trim()) return null;
    return {
      text,
      cueId: entry.cueId || null,
      speaker: entry.speaker || null,
      multiSpeaker: !!entry.multiSpeaker,
      start: typeof entry.start === "number" ? entry.start : null,
      end: typeof entry.end === "number" ? entry.end : null,
      contextFingerprint: entry.contextFingerprint != null ? String(entry.contextFingerprint) : ""
    };
  }

  /**
   * rebind 前に translatedCueMap を表示ホールドへ退避（永続バケット・accept には影響しない）
   * @returns {number} 登録試行件数
   */
  function evacuateTranslatedCueMapToDisplayHold(session) {
    if (!session || !isSessionActive(session)) return 0;
    if ((session.engine || userSettings.engine) === "deepl") return 0;
    const usedModel = session.model;
    if (!usedModel || !isNormalGeminiCandidateId(usedModel)) return 0;
    let count = 0;
    for (const entry of translatedCueMap.values()) {
      const item = cacheEntryToLineMeta(entry);
      if (!item) continue;
      const trans = typeof entry.trans === "string" ? entry.trans : "";
      if (!trans.trim()) continue;
      registerAcceptedTranslationForSessionDisplay(item, entry, usedModel, session);
      count++;
    }
    return count;
  }

  function displayResolveSourceForItem(item, style) {
    if (!item) return "none";
    const targetStyle = style || userSettings.style;
    const explained = explainTranslationResolve(item, targetStyle, translatedMap, translatedCueMap);
    if (explained && explained.outcome === "hit") {
      // 4a: ctxfp 付きで当たったか、ベース別名で救済されたかを診断側で区別できるようにする
      return explained.reuseKind === "base_key_alias" ? "cueMap-alias" : "cueMap";
    }
    if (
      rebindDisplayStagingActive() &&
      resolveStoredTranslation(
        item,
        targetStyle,
        rebindDisplayStaging.textMap,
        rebindDisplayStaging.cueMap
      ) != null
    ) {
      return "staging";
    }
    if (resolveSessionAcceptedDisplayTranslation(item, style) != null) {
      return "hold";
    }
    return "none";
  }

  /** 表示用: 現モデルのメモリ/キャッシュを優先し、なければ同一セッション表示ホールド */
  function resolveStoredTranslationForDisplay(item, style, textMap, cueMap) {
    const fromBucket = resolveStoredTranslation(item, style, textMap, cueMap);
    if (fromBucket != null) return fromBucket;
    if (rebindDisplayStagingActive()) {
      const fromStaging = resolveStoredTranslation(
        item,
        style,
        rebindDisplayStaging.textMap,
        rebindDisplayStaging.cueMap
      );
      if (fromStaging != null) return fromStaging;
    }
    return resolveSessionAcceptedDisplayTranslation(item, style);
  }

  function isDisplayTranslatedViaHold(item, style) {
    if (hasStoredTranslation(item, style)) return true;
    if (rebindDisplayStagingActive()) {
      const explained = explainTranslationResolve(
        item,
        style,
        rebindDisplayStaging.textMap,
        rebindDisplayStaging.cueMap
      );
      if (explained.outcome === "hit") return true;
    }
    return resolveSessionAcceptedDisplayTranslation(item, style) != null;
  }

  function translationInflightKey(item, style) {
    const targetStyle = style || userSettings.style;
    // 案1(F1): in-flight / 冷却キーは contextFingerprint に依存させない。
    // add(normalizeBatchItem=指紋なし) と delete/cooling(attachContextToBatchItems 後=指紋あり) の
    // 非対称で失敗 cue が inFlight に残留し再送されない問題を、指紋を落として解消する。
    if (!item) return spLookup.buildTranslationLookupKey({}, targetStyle);
    const base = {
      text: typeof item.text === "string" ? item.text : "",
      cueId: item.cueId || null,
      speaker: item.speaker || null,
      multiSpeaker: item.multiSpeaker === true,
      start: typeof item.start === "number" ? item.start : null,
      end: typeof item.end === "number" ? item.end : null
    };
    return spLookup.buildTranslationLookupKey(base, targetStyle);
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

  /** ctxfp `ctxp<planRev>:<targetCueId>:<cueId:role>|...` を解析する（形式違いは null）
   *  E2: alias 用の圧縮形式 `ctxph<planRev>:` も同じ構造で解析できるよう許容する。 */
  function parseCtxFingerprint(fp) {
    const v = fp == null ? "" : String(fp);
    if (!/^ctxph?\d+:/.test(v)) return null;
    const first = v.indexOf(":");
    const second = v.indexOf(":", first + 1);
    if (second < 0) return null;
    const rest = v.slice(second + 1);
    return {
      plan: v.slice(0, first),
      target: v.slice(first + 1, second),
      list: rest ? rest.split("|").filter(Boolean) : []
    };
  }

  /** ctxfp の隣接リストを prior / following に分離する（`cueId:role` 行） */
  function splitCtxFingerprintLists(fp) {
    const parsed = parseCtxFingerprint(fp);
    if (!parsed) return null;
    const prior = [];
    const following = [];
    for (const row of parsed.list) {
      const idx = row.lastIndexOf(":");
      const cueId = idx >= 0 ? row.slice(0, idx) : row;
      const role = idx >= 0 ? row.slice(idx + 1) : "";
      if (role === "following" || role === "f") following.push(cueId);
      else prior.push(cueId);
    }
    return { plan: parsed.plan, target: parsed.target, prior, following };
  }

  /**
   * E2-b: alias に保存する ctxfp のトークンを短縮する。
   *
   * fp の比較（isCtxListPrefixOf / isCtxListSuffixOf / priorDriftOk）は**等値のみ**で行うため、
   * cueId（20〜33 字）を 40bit のハッシュ（10 字）に置換しても判定結果は変わらない。
   * 形式: `ctxp1:<target>:<id:role>|...` → `ctxph1:<h10>:<h10:role>|...`
   * role は `prior`→`p` / `following`→`f` に短縮する（splitCtxFingerprintLists が両対応）。
   */
  function hashCtxToken(s) {
    const v = s == null ? "" : String(s);
    let h1 = 0x811c9dc5 >>> 0;
    let h2 = 0x01000193 >>> 0;
    for (let i = 0; i < v.length; i++) {
      h1 = Math.imul(h1 ^ v.charCodeAt(i), 16777619) >>> 0;
      h2 = (h2 + Math.imul(v.charCodeAt(i), i + 1)) >>> 0;
    }
    return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).slice(0, 10);
  }

  function compactCtxFingerprint(fp) {
    const raw = fp == null ? "" : String(fp);
    if (/^ctxph/.test(raw)) return raw;   // 二重圧縮を防ぐ（冪等）
    const p = parseCtxFingerprint(raw);
    if (!p) return "";
    const list = p.list.map((row) => {
      const i = row.lastIndexOf(":");
      const id = i >= 0 ? row.slice(0, i) : row;
      const role = i >= 0 ? row.slice(i + 1) : "";
      const shortRole = role === "following" ? "f" : (role === "prior" ? "p" : role);
      return hashCtxToken(id) + ":" + shortRole;
    });
    return "ctxph1:" + hashCtxToken(p.target) + ":" + list.join("|");
  }

  function isCtxListPrefixOf(shortList, longList) {
    if (shortList.length > longList.length) return false;
    return shortList.every((x, i) => longList[i] === x);
  }

  function isCtxListSuffixOf(shortList, longList) {
    if (shortList.length > longList.length) return false;
    const offset = longList.length - shortList.length;
    return shortList.every((x, i) => longList[offset + i] === x);
  }

  /**
   * 保存時(storedFp) → 表示時(displayFp) の窓ズレだけを判定する。
   *
   *  実測（2026-11-28 14:27）で、ズレは「先頭が 1 件落ちて末尾に 1 件入る」**スライディング窓**
   *  だった（prior 4→4・共通 3＝重複率 0.75・順序矛盾なし）。prefix / suffix だけでは捕まらないため、
   *  次を受理する。
   *   1. planRev と targetCueId が同一
   *   2. following は保存側が display 側の接頭辞（保存側がより多くの未来を見た訳は流用しない
   *      ＝ `content_context_fingerprint_prefix_reuse.test.js` #6 と同じ向き）
   *   3. prior が どちらかの prefix / suffix（切り詰め）、
   *      または 重複率 >= CTX_PRIOR_OVERLAP_MIN かつ 順序矛盾がない（スライド）
   *   4. ctxp 形式でない指紋（`fp-a` 等）は解析不能なので拒否
   *      （`content_context_translation.test.js` #5「指紋不一致は拒否」を維持）
   */
  const CTX_PRIOR_OVERLAP_MIN = 0.6;

  /**
   * 実測⑮（2026-11-29）で、**following が完全一致する窓ズレ**に限り prior 重複 0.5 が
   * 6/7 件で出現した（prior 窓が 1 進み、先頭 cue が入れ替わる形）。この場合、prior は
   * 入れ替わっても「同じ未来文脈を見る同じ行」である保証が following 側にあるため、
   * **following 完全一致のときだけ** 0.5 を受理する（C 案）。
   * それ以外（following が保存側の prefix まで／不一致）は従来どおり 0.6 を要求する。
   */
  const CTX_PRIOR_OVERLAP_MIN_FOLLOWING_EQUAL = 0.5;

  function priorDriftOk(a, b, minOverlap) {
    const need = typeof minOverlap === "number" ? minOverlap : CTX_PRIOR_OVERLAP_MIN;
    if (isCtxListPrefixOf(a, b) || isCtxListSuffixOf(a, b)) return true;
    if (isCtxListPrefixOf(b, a) || isCtxListSuffixOf(b, a)) return true;
    const denom = Math.max(a.length, b.length);
    if (denom === 0) return true;
    const common = a.filter((x) => b.includes(x));
    if (common.length / denom < need) return false;
    // 共通要素の並び順が両者で一致していること（矛盾すれば別文脈）
    const ca = a.filter((x) => b.includes(x));
    const cb = b.filter((x) => a.includes(x));
    return ca.join(",") === cb.join(",");
  }

  function isFingerprintWindowDrift(storedFp, displayFp) {
    const a = splitCtxFingerprintLists(storedFp);
    const b = splitCtxFingerprintLists(displayFp);
    if (!a || !b) return false;
    if (a.plan !== b.plan) return false;
    if (a.target !== b.target) return false;
    if (!isCtxListPrefixOf(a.following, b.following)) return false;
    // C 案: following が完全一致する場合だけ prior 閾値を 0.5 に緩める
    const followingEqual =
      a.following.length > 0 && a.following.join(",") === b.following.join(",");
    return priorDriftOk(
      a.prior,
      b.prior,
      followingEqual ? CTX_PRIOR_OVERLAP_MIN_FOLLOWING_EQUAL : CTX_PRIOR_OVERLAP_MIN
    );
  }

  /**
   * Fix 4a: ctxfp（文脈指紋）を落としたベース検索キー。
   * 指紋は track.cues の隣接窓から作られるため、前後 cue の増減・統合・text 遅延ロードで
   * 後から変わる。キーに含めたままだと「同じ行なのに保存済み訳が永久に引けない」＝
   * 原文固定（字幕が切れる）になる。受領時は ctxfp 付きキーに加えてこのキーへも別名保存し、
   * 読みは ctxfp 付き → ベースの順で引く。
   */
  function baseLookupKeyFor(item, style) {
    if (!item) return null;
    const targetStyle = style || userSettings.style;
    if (item.contextFingerprint == null || item.contextFingerprint === "") {
      return spLookup.buildTranslationLookupKey(item, targetStyle);
    }
    return spLookup.buildTranslationLookupKey(
      { ...item, contextFingerprint: "" },
      targetStyle
    );
  }

  function memoryEntriesForCueId(cueId) {
    if (!cueId || typeof cueId !== "string") return [];
    const sep = spLookup.FIELD_SEP || "\x1e";
    const needle = `${sep}${cueId}${sep}`;
    const hits = [];
    for (const [key, entry] of translatedCueMap.entries()) {
      if (!key.startsWith(`cue${sep}`) || !key.includes(needle)) continue;
      /**
       * Fix 4a のベース別名エントリは「独立した訳の別候補」ではなく同じ訳の別キーであるため、
       * 診断の候補数（storedAlt / sameCueIdInMemory）には数えない。
       */
      if (entry && ((entry.aliasOfFp != null && entry.aliasOfFp !== "") || (entry.a != null && entry.a !== ""))) continue;
      hits.push({ key, entry });
    }
    return hits;
  }

  function classifyCacheEntryAgainstItem(item, entry) {
    if (!item || !entry || typeof entry !== "object") return ["no_entry"];
    const reasons = [];
    /**
     * E2: slim alias は短縮キー（s/m）で保存され、orig / start / end を持たない。
     * そのため「slim alias」のときだけ orig/start/end の照合を省く。
     * **full alias（aliasOfFp 持ち）は従来どおり orig/start/end を照合する**（既存契約を維持）。
     */
    const isSlimAlias = entry.a != null && entry.a !== "";
    const gotSpRaw = entry.speaker != null ? entry.speaker : entry.s;
    const wantSp = item.speaker ? String(item.speaker) : "";
    const gotSp = gotSpRaw != null ? String(gotSpRaw) : "";
    if (wantSp !== gotSp) reasons.push("speaker");
    const wantMs = !!item.multiSpeaker;
    const gotMs = entry.multiSpeaker != null ? !!entry.multiSpeaker : !!entry.m;
    if (wantMs !== gotMs) reasons.push("multiSpeaker");
    if (!isSlimAlias) {
      const wantText = typeof item.text === "string" ? item.text : "";
      const gotText = typeof entry.orig === "string" ? entry.orig : "";
      if (wantText && wantText !== gotText) reasons.push("orig");
      if (typeof item.start === "number" && typeof entry.start === "number" && item.start !== entry.start) {
        reasons.push("start");
      }
      if (typeof item.end === "number" && typeof entry.end === "number" && item.end !== entry.end) {
        reasons.push("end");
      }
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
    /**
     * 4a: ctxfp 付きキーも既存の fuzzy 一致も外れた行を、ベースキー（ctxfp なし）の別名で救う。
     * ただし**窓のズレ関係にあるときだけ**許可する（別文脈の訳を流し込まないため、
     * `content_context_translation.test.js` #5 の「指紋不一致は拒否」契約を維持する）。
     */
    const aliasKey = baseLookupKeyFor(item, targetStyle);
    if (aliasKey && aliasKey !== key && cMap.has(aliasKey)) {
      const aliasEntry = cMap.get(aliasKey);
      /**
       * E2: slim alias は短縮キー（t / a）で保存される。旧形式（trans / aliasOfFp）も両対応で読む
       * （移行不要）。compact 形式（ctxph）は表示側 fp にも同じ圧縮を掛けてから比較する。
       */
      const aliasTrans = aliasEntry && typeof aliasEntry.t === "string"
        ? aliasEntry.t
        : (aliasEntry && typeof aliasEntry.trans === "string" ? aliasEntry.trans : "");
      let wantFp = item.contextFingerprint != null ? String(item.contextFingerprint) : "";
      let gotFp = aliasEntry && aliasEntry.a != null
        ? String(aliasEntry.a)
        : (aliasEntry && aliasEntry.aliasOfFp != null ? String(aliasEntry.aliasOfFp) : "");
      if (gotFp.startsWith("ctxph")) wantFp = compactCtxFingerprint(wantFp);
      if (aliasTrans.trim() && isFingerprintWindowDrift(gotFp, wantFp)) {
        const aliasMismatch = classifyCacheEntryAgainstItem(
          { ...item, contextFingerprint: "" },
          aliasEntry
        );
        if (aliasMismatch.length === 0) {
          return {
            ...base,
            outcome: "hit",
            trans: aliasTrans,
            reuseKind: "base_key_alias",
            reuseLookupKey: clipDiag(aliasKey)
          };
        }
        base.aliasKeyMismatch = aliasMismatch;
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

    // 累積した未訳一覧を定期送出（SW の capture が対象 cue を確定できる）。
    // 15 秒間隔で、内容が変わらなければ emit 側で重複保存にならないため軽い。
    const nowMs = Date.now();
    if (nowMs - untranslatedReportLastAt >= UNTRANSLATED_REPORT_INTERVAL_MS) {
      untranslatedReportLastAt = nowMs;
      spUntranslatedReport(episode);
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
    if (diagOn()) {
      spDiagContentEmit("untranslated-report", report);
    }
    return report;
  }

  function maybeLogResolveProbe(lineMeta) {
    if (!diagOn() || !lineMeta || !lineMeta.cueId) return;
    if (!RESOLVE_PROBE_CUE_IDS.has(lineMeta.cueId)) return;
    if (resolveProbeLogged.has(lineMeta.cueId)) return;
    resolveProbeLogged.add(lineMeta.cueId);
    const report = explainTranslationResolve(lineMeta, userSettings.style);
    const pipeline = pipelineFlagsForItem(lineMeta, userSettings.style);
    spDiagContentEmit("resolve-probe", {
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
        spDiagContentEmit("resolve-probe-storage", {
          cueId: lineMeta.cueId,
          lookupKey: clipDiag(fullKey),
          inEpisodeStorage: inStorage,
          inMemoryCueMap: !!report.memoryCueMapHit
        });
      });
    }
  }

  /**
   * 原文と訳が「ほぼ同じ英語」か判定する（保存抑止用・読み取り専用）。
   * - 空白・改行・句読点・大文字小文字を緩く正規化して比較
   * - 訳に日本語（CJK）が含まれる場合は翻訳済みとみなし false
   * - 装飾行（[...] のみ）は対象外（false）
   * @returns {boolean} true なら「ほぼ同じ英語」＝保存しない
   */
  function isNearIdenticalEnglishTranslation(orig, trans) {
    const norm = (s) => String(s == null ? "" : s)
      .toLowerCase()
      .replace(/[\s\u3000]+/g, "")
      .replace(/[.,!?;:'"`\-–—…、。！？；：・「」『』（）()\[\]{}]/g, "");
    const origNorm = norm(orig);
    const transNorm = norm(trans);
    if (!origNorm || !transNorm) return false;
    // 訳に日本語（CJK）が含まれるなら翻訳済み
    if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff66-\uff9f]/.test(String(trans))) {
      return false;
    }
    // 装飾行（効果音タグのみ）は対象外
    const stripped = String(trans).replace(/\[[^\]]*\]/g, "").replace(/[\s\-–—]/g, "");
    if (!stripped) return false;
    // 完全一致
    if (origNorm === transNorm) return true;
    // 部分集合判定は短すぎる訳を誤検出しないよう、十分な長さのときのみ
    const minLen = 8;
    if (transNorm.length >= minLen && origNorm.includes(transNorm)) return true;
    if (origNorm.length >= minLen && transNorm.includes(origNorm)) return true;
    return false;
  }

  function storeTranslationResult(item, translated, style) {
    const targetStyle = style || userSettings.style;
    // 原文とほぼ同じ英語の訳は保存しない（翻訳待ち扱い）
    if (item && isNearIdenticalEnglishTranslation(item.text, translated)) {
      if (diagOn()) {
        spDiagContentEmit("store-skip-near-identical", {
          cueId: item.cueId || null,
          orig: clipDiag(item.text),
          trans: clipDiag(translated)
        });
      }
      return false;
    }
    const key = spLookup.buildTranslationLookupKey(item, targetStyle);
    const entry = cacheEntryFromItem(item, translated);
    translatedCueMap.set(key, entry);
    /**
     * 4a: ctxfp 付きキーに加え、ベースキー（ctxfp なし）へも別名保存する。
     * 既存のベースキーを上書きしない（初回の文脈付き訳を尊重し、窓ズレ時の受け皿に留める）。
     */
    const aliasKey = baseLookupKeyFor(item, targetStyle);
    if (aliasKey && aliasKey !== key && !translatedCueMap.has(aliasKey)) {
      const fp = item.contextFingerprint != null ? String(item.contextFingerprint) : "";
      /**
       * E2: cacheBaseAlias === "slim" のときは、読み（窓ズレ照合）に必要な最小限だけを保存する。
       *  - t: 訳文 / c: cueId / s: speaker / m: multiSpeaker / a: 圧縮した ctxfp（ctxph1:…）
       *  - orig / start / end / contextFingerprint は alias では照合しないので落とす（classify 側で両対応）
       * 既定（"full"）は従来どおり + aliasOfFp を保存する。
       */
      let aliasEntry;
      if (userSettings.cacheBaseAlias === "slim") {
        aliasEntry = {
          t: translated,
          c: item.cueId ? item.cueId : null,
          s: item.speaker ? item.speaker : null,
          m: !!item.multiSpeaker,
          a: compactCtxFingerprint(fp) || fp
        };
      } else {
        aliasEntry = cacheEntryFromItem({ ...item, contextFingerprint: "" }, translated);
        // 読み側で「窓のズレ」かどうかを照合できるよう、元指紋を控えておく
        aliasEntry.aliasOfFp = fp;
      }
      translatedCueMap.set(aliasKey, aliasEntry);
      if (diagOn()) {
        spDiagContentEmit("store-alias-base-key", {
          cueId: item.cueId || null,
          fullKey: clipDiag(key),
          baseKey: clipDiag(aliasKey)
        });
      }
    }
    return true;
  }

  function ensureBatchRequestIds(items, session) {
    if (spBatch && spBatch.ensureBatchItemsHaveRequestIds) {
      return spBatch.ensureBatchItemsHaveRequestIds(items, session);
    }
    return items;
  }

  // K1/K2 契約版: partialRecovery 応答のみ Partial 版へ委譲。それ以外は従来 strict（欠落で全体拒否）。
  function alignBatchTranslationsDetailed(items, response) {
    if (!spBatch) return { ok: false, reason: "contract_unavailable" };
    if (Array.isArray(response)) return { ok: false, reason: "legacy_array_payload" };
    const payload = response && typeof response === "object" ? response : null;
    if (!payload) return { ok: false, reason: "invalid_payload" };
    const isPartial = payload.partialRecovery === true && !!spBatch.alignItemsToKeyedTranslationsPartial;
    const aligned = isPartial
      ? spBatch.alignItemsToKeyedTranslationsPartial(items, payload)
      : (spBatch.alignItemsToKeyedTranslations ? spBatch.alignItemsToKeyedTranslations(items, payload) : { ok: false, reason: "contract_unavailable" });
    if (!aligned || !aligned.ok) {
      return { ok: false, reason: (aligned && aligned.reason) || "keyed_mismatch", partial: false };
    }
    return {
      ok: true,
      translations: aligned.translations,
      missingIndexes: Array.isArray(aligned.missingIndexes) ? aligned.missingIndexes : [],
      partial: aligned.partial === true || (Array.isArray(aligned.missingIndexes) && aligned.missingIndexes.length > 0)
    };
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
      context_translation_enabled: false,
      prefetch_poll_enabled: false,
      /** E2: "full"（既定・従来）| "slim"（alias を軽量化） */
      cacheBaseAlias: "full",
      /** 2: 85% 超で見終わった話の alias を自動整理する（false で停止） */
      cacheAliasAutoGc: true,
      /** 自動整理発火閾値（0〜1。既定 0.85 = 85% 超）。popup 側では表示のみ、変更は不可。 */
      aliasGcTriggerRatio: 0.85
    };
  }

  function syncPrefetchPollTimer(video) {
    if (prefetchPollTimer) {
      clearInterval(prefetchPollTimer);
      prefetchPollTimer = null;
    }
    if (!video || userSettings.prefetch_poll_enabled !== true) return;
    prefetchPollTimer = setInterval(() => triggerPrefetch(video), PREFETCH_POLL_MS);
    if (prefetchPollTimer && typeof prefetchPollTimer.unref === "function") {
      prefetchPollTimer.unref();
    }
  }

  // 設定キャッシュ。mask_kenny_mumble の未設定時だけ初期値ON。保存済みの false は上書きしない。
  let userSettings = createDefaultUserSettings();

  /**
   * 保存済み active が Lite 候補でなければ、新規送信・新規キャッシュで使わせない。
   * 既存の Lite 外キャッシュキー自体は削除しない。
   */
  function normalizeGeminiActiveModelForContent(options = {}) {
    if ((userSettings.engine || "gemini") !== "gemini") return false;
    const active = userSettings.gemini_active_model;
    if (!active || isNormalGeminiCandidateId(active)) return false;

    userSettings = { ...userSettings, gemini_active_model: null };
    if (options.rebind && shouldRebindGeminiCacheContext(userSettings)) {
      rebindEpisodeCacheContext({ reason: "normalize_non_lite_active" });
    }
    return true;
  }

  function applyLiteUserPrefsForDisplay(prefsRow) {
    const spSel = getSpGeminiModelSelector();
    if (!spSel || typeof spSel.applyLiteUserPrefs !== "function") {
      userSettings.gemini_lite_priority_order = null;
      userSettings.gemini_lite_quality_skip = null;
      return;
    }
    const stub = {};
    spSel.applyLiteUserPrefs(stub, prefsRow);
    userSettings.gemini_lite_priority_order = stub.liteUserPriorityOrder || null;
    userSettings.gemini_lite_quality_skip = stub.liteUserQualitySkipIds || null;
  }

  function applyStoredSettings(data) {
    if (!data || typeof data !== "object") return userSettings;
    const spSel = getSpGeminiModelSelector();
    const prefsKey = spSel && spSel.LITE_USER_PREFS_STORAGE_KEY
      ? spSel.LITE_USER_PREFS_STORAGE_KEY
      : "sp_gemini_lite_user_prefs_v1";
    const stored = {};
    for (const [key, value] of Object.entries(data)) {
      if (key === "sp_diag") continue;
      if (key === prefsKey) continue;
      if (value !== undefined) stored[key] = value;
    }
    userSettings = { ...userSettings, ...stored };
    applyLiteUserPrefsForDisplay(data[prefsKey]);
    normalizeGeminiActiveModelForContent();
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
      /** 引き継ぎ判定用。同一 video 内に限り下訳を保持する */
      videoId: currentVideo && currentVideo._spAttachId ? String(currentVideo._spAttachId) : null,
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
   * rebind 時にメモリ上の下訳を新桶へ引き継いでよいかの判定。
   *
   * 前提: ルックアップキー（cue|cueId|start|end|sp|ms[|ctxfp|fp]）にはモデル名が含まれない。
   * したがって桶（sp_cache_r<rev>_<path>_gemini_<model>_<style>_<ctx>）がモデル名だけで
   * 変わった場合、既存 entries はそのまま有効なのに clear すると一斉に消える＝字幕が落ちる。
   *
   * 一方で、過去に 1 枚の translatedCueMap をモデル間で無条件共有したとき、
   * 別コンテキストの訳が混入する問題があった。よって引き継ぎは
   * 同一 episode（path）・同一 video・同一 style・同一 ctx（＋revision）に限定する。
   * prev.videoId が未記録（セッション生成時に video が未添付）な場合は、その訳は
   * 現 video でしか生成され得ないため引き継ぎを許す。
   *
   * @returns {{ok: boolean, reason: ?string}}
   */
  function canCarryCacheContext(prev, next) {
    if (!prev || !next) return { ok: false, reason: "missing-context" };
    if (prev.revision !== next.revision) return { ok: false, reason: "revision" };
    if (prev.path !== next.path) return { ok: false, reason: "path" };
    if (prev.style !== next.style) return { ok: false, reason: "style" };
    if (!!prev.contextTranslationEnabled !== !!next.contextTranslationEnabled) {
      return { ok: false, reason: "ctx" };
    }
    if (!next.videoId) return { ok: false, reason: "no-video-id" };
    if (prev.videoId && prev.videoId !== next.videoId) return { ok: false, reason: "video" };
    return { ok: true, reason: null };
  }

  /**
   * エンジン等のキャッシュ文脈変更時：新 cacheKey 用にメモリ map を空にし別バケットを読み込む。
   * @param {{ reason?: string }} [options]
   */
  function rebindEpisodeCacheContext(options = {}) {
    if (!currentSession) return;
    const reason = options.reason || "unknown";
    if (saveCacheTimer) {
      clearTimeout(saveCacheTimer);
      saveCacheTimer = null;
    }
    const settings = userSettings;
    const prevModel = currentSession.model;
    const prevCacheKey = currentSession.cacheKey;
    const nextModel = spCache.modelTokenForCache(settings);
    const nextCacheKey = spCache.getEpisodeCacheKeyFromSettings(
      currentSession.path,
      currentSession.style || settings.style,
      settings,
      currentSession.revision
    );
    const cueMapSizeBefore = translatedCueMap.size;
    /**
     * 引き継ぎ可否を、currentSession を書き換える前に確定させる。
     * nextStyle / nextCtx は下流の代入（currentSession.style = ...）と同じ式を使う。
     */
    const nextVideoId =
      currentVideo && currentVideo._spAttachId ? String(currentVideo._spAttachId) : null;
    const prevCacheCtx = {
      path: currentSession.path,
      style: currentSession.style,
      contextTranslationEnabled: currentSession.contextTranslationEnabled === true,
      revision: currentSession.revision,
      videoId: currentSession.videoId || nextVideoId || null
    };
    const nextCacheCtx = {
      path: currentSession.path,
      style: settings.style || currentSession.style,
      contextTranslationEnabled: isContextTranslationEnabled(settings),
      revision: currentSession.revision,
      videoId: nextVideoId
    };
    const carry = canCarryCacheContext(prevCacheCtx, nextCacheCtx);
    const carriedCount = carry.ok ? translatedCueMap.size : 0;
    const holdSizeBefore =
      sessionAcceptedDisplayHold && sessionAcceptedDisplayHold.byKey
        ? sessionAcceptedDisplayHold.byKey.size
        : 0;

    const holdCtxBefore = nonModelDisplayHoldContext(currentSession);
    const willClearHold =
      !sessionAcceptedDisplayHold ||
      !displayHoldContextsEqual(sessionAcceptedDisplayHold, holdCtxBefore);
    if (willClearHold) {
      clearSessionAcceptedDisplayHold();
    }

    const evacuated = evacuateTranslatedCueMapToDisplayHold(currentSession);
    beginRebindDisplayStaging(currentSession);

    if (diagOn()) {
      const holdSizeAfterEvac =
        sessionAcceptedDisplayHold && sessionAcceptedDisplayHold.byKey
          ? sessionAcceptedDisplayHold.byKey.size
          : 0;
      spDiagContentEmit("cache-rebind", {
        reason,
        sessionId: currentSession.id,
        prevModel: prevModel || null,
        nextModel: nextModel || null,
        prevCacheKey: clipDiag(prevCacheKey),
        nextCacheKey: clipDiag(nextCacheKey),
        cueMapSizeBefore,
        evacuatedToHold: evacuated,
        holdSizeBefore,
        holdSizeAfterEvac,
        holdCleared: willClearHold,
        /** 引き継いだか（carried=false なら訳を破棄した＝字幕が落ちる側の分岐） */
        carried: carry.ok,
        carryBlockReason: carry.reason || null,
        carriedCount,
        videoId: nextVideoId || prevCacheCtx.videoId || null
      });
    }

    currentSession.engine = settings.engine || "gemini";
    currentSession.model = nextModel;
    currentSession.style = settings.style || currentSession.style;
    currentSession.cacheKey = nextCacheKey;
    currentSession.contextTranslationEnabled = isContextTranslationEnabled(settings);
    if (nextVideoId) currentSession.videoId = nextVideoId;
    translatedMap.clear();
    /**
     * 同一 episode / video / style / ctx なら下訳を保持したまま新桶へ移す。
     * loadEpisodeCache は既存メモリエントリを優先するマージ、保存も prevLines とマージなので、
     * 保持した訳は失われず現桶に書き込まれ、以降 miss しなくなる。
     * 条件外（ctx 変更・video 差替など）は従来どおり破棄し、別文脈の混入を防ぐ。
     */
    if (!carry.ok) translatedCueMap.clear();
    if (diagOn()) {
      const stagingSize =
        rebindDisplayStaging && rebindDisplayStaging.cueMap
          ? rebindDisplayStaging.cueMap.size
          : 0;
      spDiagContentEmit("cache-clear-window", {
        sessionId: currentSession.id,
        awaitingLoad: true,
        stagingCueMapSize: stagingSize
      });
    }
    lastAcceptedBatch = null;
    acceptedBatchKeys.clear();
    pendingBatchAccepts.clear();
    isCacheLoaded = false;
    cacheLoadFollowedRebind = true;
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
    resetHaltReevalState();
    translatedMap.clear();
    translatedCueMap.clear();
    clearSessionAcceptedDisplayHold();
    inFlightTexts.clear();
    batchQueueUrgent = [];
    batchQueueFuture = [];
    lastAcceptedBatch = null;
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

  /**
   * メモリ上の translatedCueMap から「原文とほぼ同じ英語の訳」を削除する（読み取り専用・ストレージ不変）。
   * 既にメモリに入った旧データを表示前に除外するための最小処理。
   * @returns {number} 削除件数
   */
  function purgeNearIdenticalEnglishFromMemory() {
    let removed = 0;
    for (const [key, entry] of translatedCueMap.entries()) {
      if (!entry || typeof entry !== "object") continue;
      const orig = typeof entry.orig === "string" ? entry.orig : "";
      const trans = typeof entry.trans === "string" ? entry.trans : "";
      if (isNearIdenticalEnglishTranslation(orig, trans)) {
        translatedCueMap.delete(key);
        removed++;
        if (diagOn()) {
          spDiagContentEmit("memory-purge-near-identical", {
            key: clipDiag(key),
            orig: clipDiag(orig),
            trans: clipDiag(trans)
          });
        }
      }
    }
    return removed;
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
        // 原文とほぼ同じ英語の訳はメモリに載せない（ストレージは変更しない）
        if (isNearIdenticalEnglishTranslation(entry.orig, trans)) {
          if (diagOn()) {
            spDiagContentEmit("cache-import-skip-near-identical", {
              key: clipDiag(storageKey),
              orig: clipDiag(entry.orig),
              trans: clipDiag(trans)
            });
          }
          continue;
        }
        translatedCueMap.set(storageKey, entry);
        count++;
        if (diagOn()) diagCacheKeys.add(entry.orig || storageKey);
      }
      return count;
    }
    if (payload.__format === "cue_v1" && payload.lines && typeof payload.lines === "object") {
      // 旧形式（cue_v1）は読み飛ばす。ストレージのデータは削除・変更しない。
      let skipped = 0;
      for (const entry of Object.values(payload.lines)) {
        if (!entry || typeof entry !== "object") continue;
        if (typeof entry.trans === "string" && entry.trans) skipped++;
      }
      if (skipped > 0 && diagOn()) {
        spDiagContentEmit("cache-import-skip", { format: "cue_v1", skipped });
      }
      return count;
    }
    // 旧形式（複合キー）を cue_v2 entry に変換して読み込む。ストレージのデータは削除・変更しない。
    // メモリに既存項目がある場合は新規翻訳側を優先して上書きしない（マージ保持）。
    let skippedComposite = 0;
    for (const [storageKey, trans] of Object.entries(payload)) {
      if (skipKeys.has(storageKey)) continue;
      if (typeof trans !== "string" || !trans) continue;
      if (!spLookup.isCompositeCacheKey(storageKey)) continue;
      if (translatedCueMap.has(storageKey)) continue;
      const parsedOrig = spBatch && spBatch.parseOrigFromStorageKey
        ? spBatch.parseOrigFromStorageKey(storageKey)
        : null;
      if (!parsedOrig) {
        skippedComposite++;
        continue;
      }
      // 原文とほぼ同じ英語の訳はメモリに載せない（cue_v2 経路と同一方針）
      if (isNearIdenticalEnglishTranslation(parsedOrig, trans)) continue;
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
    if (skippedComposite > 0 && diagOn()) {
      spDiagContentEmit("cache-import-skip", { format: "composite-unparsed", skipped: skippedComposite });
    }
    return count;
  }

  /**
   * 桶キー `sp_cache_r<rev>_<encPath>_<engine>_<encModel>_<style>_<ctx>` を解析する。
   * tail 4 分割（engine / model / style / ctx）はアンダースコアを含まないため右から確定できる。
   * path にアンダースコアが含まれても prefix 再構成は一致する。
   * @returns {{prefix:string, rev:number, engine:string, model:string, style:string, ctx:string}|null}
   */
  function parseCacheBucketKey(k) {
    const parts = String(k || "").split("_");
    if (parts.length < 7) return null;
    if (parts[0] !== "sp" || parts[1] !== "cache" || !/^r\d+$/.test(parts[2])) return null;
    const ctx = parts[parts.length - 1];
    const style = parts[parts.length - 2];
    const model = parts[parts.length - 3];
    const engine = parts[parts.length - 4];
    if (!/^ctx\d+$/.test(ctx)) return null;
    if (engine !== "gemini" && engine !== "deepl") return null;
    if (!model || !style) return null;
    return {
      prefix: parts.slice(0, parts.length - 4).join("_"),
      rev: Number(parts[2].slice(1)),
      engine,
      model,
      style,
      ctx
    };
  }

  function cachePayloadLineCount(p) {
    if (!p || typeof p !== "object") return 0;
    if (p.lines && typeof p.lines === "object") return Object.keys(p.lines).length;
    // 旧形式（複合キー直置き）も件数として数える
    const meta = spCache.cachePayloadEntryKeys();
    let n = 0;
    for (const [k, v] of Object.entries(p)) {
      if (meta.includes(k)) continue;
      if (typeof v === "string" && v) n++;
    }
    return n;
  }

  /**
   * 3a: 対象桶が無い／空のとき、**同一 rev・path・engine・style・ctx でモデル部だけ違う**
   * 兄弟桶のうち entries 最大の 1 個だけを選ぶ。
   * 複数桶をマージしない（モデルをまたいだ訳の混入を防ぐため、1 桶をそのまま採用する）。
   * @returns {{key:string, info:object, count:number}|null}
   */
  function pickFallbackSiblingCacheKey(allKeys, values, selfKey) {
    const selfInfo = parseCacheBucketKey(selfKey);
    if (!selfInfo) return null;
    let best = null;
    for (const k of allKeys) {
      if (k === selfKey) continue;
      const info = parseCacheBucketKey(k);
      if (!info) continue;
      if (info.prefix !== selfInfo.prefix) continue;
      if (info.rev !== selfInfo.rev) continue;
      if (info.engine !== selfInfo.engine) continue;
      if (info.style !== selfInfo.style) continue;
      if (info.ctx !== selfInfo.ctx) continue;
      if (info.model === selfInfo.model) continue;
      const count = cachePayloadLineCount(values[k]);
      if (count === 0) continue;
      if (!best || count > best.count) best = { key: k, info, count };
    }
    return best;
  }

  /**
   * エピソードキャッシュの読み込み（新規翻訳を失わないマージ）
   */
  async function loadEpisodeCache(session) {
    if (!isContextValid() || !isSessionActive(session)) return;
    const key = session.cacheKey;
    const loadStartedAt = Date.now();
    const loadFollowedRebind = cacheLoadFollowedRebind;
    cacheLoadFollowedRebind = false;
    let loadedCount = 0;
    let fallbackFrom = null;
    let fallbackModel = null;
    try {
      const data = await chrome.storage.local.get(key);
      if (!isSessionActive(session)) {
        endRebindDisplayStaging();
        return; // 読み込み中に世代が古くなった場合は破棄
      }
      let importSession = session;
      let payload = data && data[key] && typeof data[key] === "object" ? data[key] : null;
      if (cachePayloadLineCount(payload) === 0) {
        // 3a: 対象桶が無い／空 → 兄弟桶（モデル部違い・同 rev/path/engine/style/ctx）から 1 個だけ復活
        const all = await chrome.storage.local.get(null);
        if (!isSessionActive(session)) {
          endRebindDisplayStaging();
          return;
        }
        const sib = pickFallbackSiblingCacheKey(Object.keys(all || {}), all || {}, key);
        if (sib) {
          payload = all[sib.key];
          fallbackFrom = sib.key;
          fallbackModel = sib.info.model;
          // cachePayloadMatchesSession が session.model と衝突するので、採用桶側のモデルで照合する
          importSession = { ...session, model: sib.info.model, cacheKey: sib.key };
        }
      }
      if (payload && typeof payload === "object") {
        loadedCount = importEpisodeCachePayload(importSession, payload);
        console.log(`[SouthPark-AI] Loaded ${loadedCount} cached lines for session #${session.id}` +
          (fallbackFrom ? " (fallback bucket)" : ""));
      }
      // 既にメモリに入った旧データ（英語のままの訳）も除外する
      purgeNearIdenticalEnglishFromMemory();
    } catch (e) {
      console.warn("[SouthPark-AI] Cache load warning:", e);
    } finally {
      if (isSessionActive(session)) {
        isCacheLoaded = true;
        if (diagOn()) {
          const holdSize =
            sessionAcceptedDisplayHold && sessionAcceptedDisplayHold.byKey
              ? sessionAcceptedDisplayHold.byKey.size
              : 0;
          spDiagContentEmit("cache-load", {
            sessionId: session.id,
            cacheKey: clipDiag(key),
            loadedCount,
            cueMapSizeAfter: translatedCueMap.size,
            holdSizeAfter: holdSize,
            loadFollowedRebind,
            loadWithoutRebind: !loadFollowedRebind,
            loadDurationMs: Date.now() - loadStartedAt,
            msSinceRebind: rebindStartedAt > 0 ? Date.now() - rebindStartedAt : null,
            /** 3a: 兄弟桶から復活した場合、その桶キーとモデル */
            fallbackFrom: fallbackFrom ? clipDiag(fallbackFrom) : null,
            fallbackModel
          });
        }
        endRebindDisplayStaging();
        renderActiveSubtitles(currentVideo);
        // モデル切替後は次の定期ポーリングを待たず、現在位置から先読みを再開する。
        // これによりキャッシュ再読込の直後に原文だけが続く空白を最小化する。
        triggerPrefetch(currentVideo);
      } else {
        endRebindDisplayStaging();
      }
    }
  }

  // エピソードキャッシュの保存（セッション確定キー・マージ保存）
  let saveCacheTimer = null;
  /**
   * 保存失敗を診断に残す。
   * storage.local は unlimitedStorage 無しだと 10 MiB 上限で、満杯だと set は失敗するが
   * 訳はメモリにだけ残る＝リロードで消える（「受理したのに保存されていない」の真になり得る状態）。
   * 旧実装は console.warn のみで、capture でも全く見えていなかった。
   */
  function noteCacheSaveFailure(key, payload, err) {
    const msg = String((err && err.message) || err || "");
    const name = String((err && err.name) || "");
    const quotaExceeded =
      /quota/i.test(msg) || /quota/i.test(name) ||
      /^Quota(Bytes|PerItem)QuotaExceededError$/i.test(name);
    let bytes = 0;
    try {
      bytes = JSON.stringify(payload || {}).length;
    } catch (e) {
      bytes = 0;
    }
    const lines = payload && payload.lines ? Object.keys(payload.lines).length : 0;
    lastCacheSaveFailure = {
      at: Date.now(),
      key: clipDiag(String(key || "")),
      lines,
      bytes,
      quotaExceeded,
      name,
      message: msg.slice(0, 160)
    };
    cacheSaveFailureCount += 1;
    if (diagOn()) {
      spDiagContentEmit("cache-save-fail", {
        key: lastCacheSaveFailure.key,
        lines,
        bytes,
        quotaExceeded,
        name,
        message: msg.slice(0, 160)
      });
    }
  }

  /** 1 cueId につき保持する ctxfp 付き lineKey の上限（これ超の旧世代は落とす） */
  const MAX_CTXFP_VARIANTS_PER_CUE = 2;

  /**
   * A案: ctxfp 世代の無限蓄積を**保存側**で止める。
   *
   * `lines: { ...prevLines, ...merged.lines }` は旧キーを絶対に消さないため、
   * 実測で 1 cueId に 6 世代（`maxKeysPerCue: 6`）まで積み上がっていた
   * （桶 1203 entries / 動画 369 行）。うち 2086 群は「ベース+ctxfp」の**Fix 4a 別名ペア**で
   * それは意図的。落とすのは**同じ訳文を別 ctxfp 世代で書き直しただけの行**に限定する。
   *
   * 常に残す（＝失うと字幕が落ちる／情報が減る）:
   *  - ctxfp を含まないベースキー（読みは ctxfp付き → ベースの順。これを消すと窓ズレで落ちる）
   *  - 今回の保存と訳文が違う行（別の言い回し＝実データ 414 群）
   *  - 今回触っていない cueId の行
   * @param {object} prevLines 保存済みの lines
   * @param {object} newLines  今回の保存で書き込む lines
   * @returns {{lines: object, removed: number, removedSameTrans: number, overCapCues: number, keptAlias: number}}
   */
  function prunePrevLinesSupersededByFp(prevLines, newLines) {
    const sep = spLookup.FIELD_SEP || "\x1e";
    const nextLines = newLines || {};
    const out = { lines: {}, removed: 0, removedSameTrans: 0, overCapCues: 0, keptAlias: 0 };
    const prevKeys = Object.keys(prevLines || {});
    if (prevKeys.length === 0) {
      /** 保持する prev エントリは無い。newLines は呼び出し側がマージする */
      return out;
    }
    const transOf = (v) => (v && typeof v === "object" ? String(v.trans || "") : String(v || ""));

    /** cueId -> {newFpCount, newFpKeys[], newTrans:Set} */
    const byCue = new Map();
    for (const k of Object.keys(newLines || {})) {
      const parts = String(k).split(sep);
      const cueId = parts.length > 1 ? parts[1] : "";
      if (!cueId) continue;
      if (!byCue.has(cueId)) byCue.set(cueId, { fpKeys: [], trans: new Set() });
      const row = byCue.get(cueId);
      if (parts.indexOf("ctxfp") >= 0) row.fpKeys.push(k);
      const t = transOf(newLines[k]);
      if (t) row.trans.add(t);
    }

    /** 同一 cueId の ctxfp 付き prev キーを数えて上限管理するため、先に収集する */
    const prevFpByCue = new Map();
    for (const k of prevKeys) {
      const parts = String(k).split(sep);
      if (parts[0] !== "cue" || !parts[1]) continue;
      if (parts.indexOf("ctxfp") < 0) continue;
      if (!prevFpByCue.has(parts[1])) prevFpByCue.set(parts[1], []);
      prevFpByCue.get(parts[1]).push(k);
    }

    const drop = new Set();
    for (const [cueId, keys] of prevFpByCue) {
      const fresh = byCue.get(cueId);
      if (!fresh) continue; // 今回触っていない cueId はそのまま
      /**
       * 削除は**訳文が同一の旧 ctxfp 世代だけ**。
       * 訳文が違う行は「上限を超えていても」消さない（別の言い回しは情報そのもの）。
       * 実測 2193 群のうち訳文同一 1779 群＝今回の削除で減らせる分、
       * 訳文相違 414 群＝意図的に保持する分。
       */
      for (const k of keys) {
        /** 今回書き直すキーと同一なら「削除」ではなく上書き。数えない（実削減ゼロの誤計上を防ぐ） */
        if (Object.prototype.hasOwnProperty.call(nextLines, k)) continue;
        const t = transOf(prevLines[k]);
        if (t !== "" && fresh.trans.has(t)) {
          drop.add(k);
          out.removedSameTrans++;
        }
      }
      if (fresh.fpKeys.length + keys.length > MAX_CTXFP_VARIANTS_PER_CUE) out.overCapCues++;
    }

    for (const k of prevKeys) {
      if (drop.has(k)) {
        out.removed++;
        continue;
      }
      const parts = String(k).split(sep);
      if (parts.indexOf("ctxfp") < 0) out.keptAlias++;
      out.lines[k] = prevLines[k];
    }
    return out;
  }

  /**
   * 保存を続けてよいか（**model / cacheKey の移動は許容**するのが要点）。
   * 実測 2026-11-29: 従来は cacheKey 移動だけで中止し、受理済み 613 行を無言破棄していた。
   * 訳は send-time の桶に属するので、その桶へ書けば失わない。別動画・別設定だけ止める。
   */
  function isSameSaveContext(cur, ctx) {
    return !!cur &&
      !cur.cancelled &&
      cur.id === ctx.sessionId &&
      cur.path === ctx.path &&
      cur.engine === ctx.engine &&
      cur.style === ctx.style &&
      cur.revision === ctx.revision &&
      (ctx.videoId == null || cur.videoId == null || cur.videoId === ctx.videoId);
  }

  /** 中止した理由を 1 語で（unknown を出さず優先順で確定させる） */
  function saveAbortReason(cur, ctx) {
    if (!cur) return "no_session";
    if (cur.cancelled || cur.id !== ctx.sessionId) return "session_replaced";
    if (cur.path !== ctx.path) return "path_changed";
    if (ctx.videoId != null && cur.videoId != null && cur.videoId !== ctx.videoId) return "video_changed";
    if (cur.engine !== ctx.engine) return "engine_changed";
    if (cur.revision !== ctx.revision) return "revision_changed";
    if (cur.style !== ctx.style) return "style_changed";
    return "model_or_key_moved_only";
  }

  // === 2: 見終わった話の alias 自動整理（usedPct > 85% で発火） =================
  /**
   * 設計: `local-analysis/E2_SLIM_ALIAS_IMPL_PLAN.md` §4
   *  - 保存経路（この関数群の呼び元）から 1 行フックするだけ。新しい定期実行基盤は作らない。
   *  - 安全装置: 再生中の話は除外 / 60 秒に 1 回 / 1 回 3 話・2MB 上限 / 80% で停止 /
   *    例外は握りつぶす（保存フローを壊さない）/ 設定 cacheAliasAutoGc=false で即無効。
   */
  const STORAGE_QUOTA_BYTES = 10 * 1024 * 1024;
  const ALIAS_GC_MIN_INTERVAL_MS = 60 * 1000;
  const ALIAS_GC_TRIGGER_RATIO = 0.85;
  const ALIAS_GC_TARGET_RATIO = 0.8;
  const ALIAS_GC_MAX_EPISODES = 3;
  const ALIAS_GC_MAX_BYTES = 2 * 1024 * 1024;
  let lastAliasGcAt = 0;
  let lastAliasAutoGc = null;

  function isAliasCacheEntry(entry) {
    if (!entry || typeof entry !== "object") return false;
    return (
      (entry.aliasOfFp != null && entry.aliasOfFp !== "") ||
      (entry.a != null && entry.a !== "")
    );
  }

  function maybeRunAliasAutoGc() {
    try {
      if (userSettings.cacheAliasAutoGc === false) return null;
      const now = Date.now();
      if (now - lastAliasGcAt < ALIAS_GC_MIN_INTERVAL_MS) return null;
      if (!chrome || !chrome.storage || !chrome.storage.local) return null;
      if (typeof chrome.storage.local.getBytesInUse !== "function") return null;
      lastAliasGcAt = now;
      return runAliasAutoGc();
    } catch (e) {
      return null;
    }
  }

  async function runAliasAutoGc() {
    try {
      const used = await chrome.storage.local.getBytesInUse(null);
      const triggerRatio = userSettings.aliasGcTriggerRatio != null && Number.isFinite(userSettings.aliasGcTriggerRatio)
        ? Number(userSettings.aliasGcTriggerRatio)
        : ALIAS_GC_TRIGGER_RATIO;
      if (used / STORAGE_QUOTA_BYTES < triggerRatio) return null;
      const all = (await chrome.storage.local.get(null)) || {};
      const here = (String(location.pathname || "").match(/\/episodes\/([^/]+)\//) || [])[1] || "";
      const enc = new TextEncoder();
      const cands = [];
      for (const [k, v] of Object.entries(all)) {
        if (!k.startsWith("sp_cache_r") || !v || !v.lines) continue;
        const ep = (decodeURIComponent(k).match(/\/episodes\/([^/]+)\//) || [])[1] || "";
        if (!ep || ep === here) continue;
        let aliasBytes = 0;
        let aliasN = 0;
        for (const [lk, e] of Object.entries(v.lines)) {
          if (!isAliasCacheEntry(e)) continue;
          aliasBytes += enc.encode(lk + JSON.stringify(e)).length;
          aliasN++;
        }
        if (aliasN) cands.push({ key: k, ep, aliasBytes, v });
      }
      if (!cands.length) return null;
      cands.sort((a, b) => b.aliasBytes - a.aliasBytes);
      let freed = 0;
      let removed = 0;
      let episodes = 0;
      let cur = used;
      for (const c of cands) {
        if (episodes >= ALIAS_GC_MAX_EPISODES || freed >= ALIAS_GC_MAX_BYTES) break;
        if (cur / STORAGE_QUOTA_BYTES <= ALIAS_GC_TARGET_RATIO) break;
        const nextLines = {};
        for (const [lk, e] of Object.entries(c.v.lines)) {
          if (isAliasCacheEntry(e)) {
            freed += enc.encode(lk + JSON.stringify(e)).length;
            removed++;
            continue;
          }
          nextLines[lk] = e;
        }
        // 破壊的変更を避ける（set が失敗しても元の桶を壊さない）
        await chrome.storage.local.set({ [c.key]: { ...c.v, lines: nextLines } });
        cur = await chrome.storage.local.getBytesInUse(null);
        episodes++;
      }
      lastAliasAutoGc = {
        at: new Date().toISOString(),
        episodes,
        removed,
        freedBytes: freed,
        beforePct: Math.round((used / STORAGE_QUOTA_BYTES) * 1000) / 10,
        afterPct: Math.round((cur / STORAGE_QUOTA_BYTES) * 1000) / 10
      };
      if (diagOn()) spDiagContentEmit("alias-auto-gc", lastAliasAutoGc);
      return lastAliasAutoGc;
    } catch (e) {
      return null;
    }
  }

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
      path: session.path,
      /** 同一 path でも動画が差し替わったケースを捕まえるために保持する */
      videoId: session.videoId || null
    };

    saveCacheTimer = setTimeout(async () => {
      const hasEntries = translatedCueMap.size > 0;
      if (!isContextValid() || !hasEntries) return;
      /**
       * 保存を中止するのは「別動画・別設定」のときだけ。
       * 実測 2026-11-29: モデル切替で cacheKey だけ動いた窓で **受理済み 613 行を無言で捨てていた**
       * （reason=cache_key_moved）。訳は send-time の桶に属するので、その桶へ書けば失わない。
       * path / engine / style / revision / video / session が同一のときだけ続行する。
       */
      if (!isSameSaveContext(currentSession, saveCtx)) {
        /**
         * 受理済みの訳が「メモリにのみ存在しストレージに載らない」経路。
         * 従来は無言 return で、`D_保存済みで未描画` / `C_受理したが未保存` の区別が
         * 観測できなかった（レビュー 2026-11-28 派生バグ）。stage=pre で識別する。
         */
        if (diagOn()) {
          spDiagContentEmit("cache-save-skipped-stale-session", {
            /** payload に stage を入れると log.stage を汚染するため phase にする */
            phase: "pre",
            reason: saveAbortReason(currentSession, saveCtx),
            key: clipDiag(String(saveCtx.cacheKey || "")),
            liveKey: clipDiag(String((currentSession && currentSession.cacheKey) || "")),
            droppedEntries: translatedCueMap.size
          });
        }
        return;
      }
      if (currentSession.cacheKey !== saveCtx.cacheKey || currentSession.model !== saveCtx.model) {
        /** 旧桶へ書いて失わずに済んだ、という事実を counted な diag で残す */
        if (diagOn()) {
          spDiagContentEmit("cache-save-recovered", {
            phase: "pre",
            key: clipDiag(String(saveCtx.cacheKey || "")),
            liveKey: clipDiag(String(currentSession.cacheKey || "")),
            saveModel: saveCtx.model || null,
            liveModel: currentSession.model || null,
            entries: translatedCueMap.size
          });
        }
      }
      /** 桶キーと payload のメタを一致させるため、**送信時の値（saveCtx）**で書く */
      const sessionForSave = saveCtx;
      /**
       * try 内の `const`/`let` は **catch から参照できない**。
       * 以前は catch で `key`/`merged` を直接使っていたため `ReferenceError: key is not defined` になり、
       * 保存失敗の報告（noteCacheSaveFailure）自体が落ちて `cache-save-fail` が emit されなかった
       * （＝capture の cacheSaveFailures が常に空に見える）。報告用の値を外側へ退避する。
       */
      const keyForDiag = saveCtx && saveCtx.cacheKey ? saveCtx.cacheKey : null;
      let mergedForDiag = null;
      try {
        const key = saveCtx.cacheKey;
        const existingData = await chrome.storage.local.get(key);
        /**
         * get() を待っている間にもセッションは進み得る。ただし pre と同じく
         * **cacheKey / model の移動だけでは中止しない**（旧桶へそのまま書く）。
         * 別動画・別設定になった場合はやはり書かない。
         */
        /**
         * get() を待っている間にもセッションは進み得る。ただし pre と同じく
         * **cacheKey / model の移動だけでは中止しない**（旧桶へそのまま書く）。
         */
        if (!isSameSaveContext(currentSession, saveCtx)) {
          if (diagOn()) {
            spDiagContentEmit("cache-save-skipped-stale-session", {
              phase: "post",
              reason: saveAbortReason(currentSession, saveCtx),
              key: clipDiag(String(key || "")),
              liveKey: clipDiag(String((currentSession && currentSession.cacheKey) || "")),
              droppedEntries: translatedCueMap.size
            });
          }
          return;
        }
        if (currentSession.cacheKey !== saveCtx.cacheKey || currentSession.model !== saveCtx.model) {
          if (diagOn()) {
            spDiagContentEmit("cache-save-recovered", {
              phase: "post",
              key: clipDiag(String(key || "")),
              liveKey: clipDiag(String(currentSession.cacheKey || "")),
              saveModel: saveCtx.model || null,
              liveModel: currentSession.model || null,
              entries: translatedCueMap.size
            });
          }
        }

        const existing = (existingData && existingData[key] && typeof existingData[key] === "object")
          ? existingData[key]
          : {};
        const existingCompatible = spCache.cachePayloadMatchesSession(existing, sessionForSave);
        let merged = serializeEpisodeCache(sessionForSave);
        const prevLines = existingCompatible && existing.__format === CUE_CACHE_FORMAT && existing.lines
          ? existing.lines
          : {};
        const newLines = merged.lines || {};
        const pruned = prunePrevLinesSupersededByFp(prevLines, newLines);
        if (pruned.removed > 0) {
          lastCacheFpPrune = {
            at: Date.now(),
            key: clipDiag(String(key || "")),
            removed: pruned.removed,
            removedSameTrans: pruned.removedSameTrans,
            overCapCues: pruned.overCapCues,
            keptAlias: pruned.keptAlias
          };
          cacheFpPruneTotal += pruned.removed;
          if (diagOn()) {
            spDiagContentEmit("cache-fp-prune", {
              key: lastCacheFpPrune.key,
              removed: pruned.removed,
              removedSameTrans: pruned.removedSameTrans,
              overCapCues: pruned.overCapCues,
              keptAlias: pruned.keptAlias,
              prevEntries: Object.keys(prevLines).length,
              newEntries: Object.keys(newLines).length,
              outEntries: Object.keys(pruned.lines).length
            });
          }
        }
        merged = {
          __format: CUE_CACHE_FORMAT,
          lines: { ...pruned.lines, ...newLines }
        };
        merged = spCache.attachCacheMetadata(merged, sessionForSave);
        mergedForDiag = merged;
        await chrome.storage.local.set({ [key]: merged });
        // 2: 容量が 85% を超えていれば、見終わった話の alias を自動整理（失敗しても保存は完了済み）
        maybeRunAliasAutoGc();
      } catch (e) {
        noteCacheSaveFailure(keyForDiag, mergedForDiag, e);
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
  function enqueueBatch(items, session, priority, opts) {
    const normalized = Array.isArray(items) ? items.map(normalizeBatchItem) : [];
    if (normalized.length === 0 || !isSessionActive(session)) return false;
    normalized.forEach(item => inFlightTexts.add(translationInflightKey(item, session.style)));
    const job = { items: normalized, session };
    if (opts && opts.isHaltReevalProbe === true) {
      job.isHaltReevalProbe = true;
    }
    const urgent = priority !== "future";
    if (urgent) {
      batchQueueUrgent.push(job);
    } else {
      batchQueueFuture.push(job);
    }
    processBatchQueue();
    return true;
  }

  /**
   * キューから並列数上限内で順次バッチを実行
   * 旧ワーカー終了時にも新ワーカーの実行状態を解除しない
   */
  /**
   * ジョブ取り出し時に現在位置で再判定する（シーク後の範囲外ジョブを送信しない）。
   * 範囲外の行は送信せず inFlight を解放する。範囲内の行だけ残す。
   */
  function revalidateJobAtCurrentPosition(job) {
    if (!job || !Array.isArray(job.items)) return job;
    const video = currentVideo;
    if (!video || typeof video.currentTime !== "number") return job;
    const now = video.currentTime;
    const AHEAD = PREFETCH_AHEAD_SEC;
    const PAST = 30;
    const kept = [];
    const dropped = [];
    for (const it of job.items) {
      const st = typeof it.start === "number" ? it.start : null;
      const en = typeof it.end === "number" ? it.end : null;
      let inRange = false;
      if (st != null) {
        if (st >= now && st <= now + AHEAD) inRange = true;
        else if (en != null && en >= now - PAST && st < now) inRange = true;
      }
      if (inRange) kept.push(it);
      else dropped.push(it);
    }
    // 範囲外の行は inFlight を解放（送信しない）
    dropped.forEach((t) => inFlightTexts.delete(translationInflightKey(t, job.session.style)));
    if (kept.length === 0) {
      if (job.isHaltReevalProbe === true) {
        releaseHaltReevalProbeOnEarlyBatchExit(null, job.session, null);
      }
      return null;
    }
    return { ...job, items: kept };
  }

  /**
   * 排出時に urgent 内で（urgent が空なら future 内で）最大 MAX_LINES_PER_TRANSLATE_RPC 行まで
   * 合流して 1 ジョブとして取り出す。
   *
   * 従来は shiftNextBatchJob() が 1 ジョブをそのまま出していたため、cuechange 毎の 1〜4 行投入が
   * そのまま小バッチになり、分辺り上限（既定 5）に当たって未訳が積み上がっていた
   * （実測 2026-11-28: cueCount 1〜4 / queueUrgent 12 / minuteSendsUsed 4）。
   *
   * 維持する性質:
   *  - urgent を future と混ぜない（優先順の意味を変えない）
   *  - halt 再評価プローブは所有者ロックが 1 ジョブ単位なので単独で出す
   *  - 同一セッションに限定（別セッションは次のサイクルで処理）
   *  - 同一行の二重送信を防ぐ（in-flight キーで重複排除）
   *  - 上限を超える残余はジョブに残す（inFlight は保持したまま次の送信で送出）
   */
  function collectNextBatchItems() {
    const head = batchQueueUrgent.length > 0 ? batchQueueUrgent[0] : (batchQueueFuture.length > 0 ? batchQueueFuture[0] : null);
    if (head && head.isHaltReevalProbe === true) return shiftNextBatchJob();

    const merged = [];
    const seen = new Set();
    let session = null;
    let jobsTaken = 0;

    const takeFrom = (queue) => {
      while (merged.length < MAX_LINES_PER_TRANSLATE_RPC && queue.length > 0) {
        const job = queue[0];
        if (!job || !Array.isArray(job.items) || job.items.length === 0) {
          queue.shift();
          continue;
        }
        if (job.isHaltReevalProbe === true) return;
        if (!isSessionActive(job.session)) {
          const sty = (job.session && job.session.style) || "";
          job.items.forEach((t) => inFlightTexts.delete(translationInflightKey(t, sty)));
          queue.shift();
          continue;
        }
        if (session && job.session !== session) return;
        session = job.session;
        const sty = session.style || "";
        const rest = [];
        for (const it of job.items) {
          const k = translationInflightKey(it, sty);
          if (merged.length >= MAX_LINES_PER_TRANSLATE_RPC) {
            rest.push(it);
            continue;
          }
          if (seen.has(k)) continue;
          seen.add(k);
          merged.push(it);
        }
        if (rest.length > 0) {
          job.items = rest;
          jobsTaken += 1;
          return;
        }
        queue.shift();
        jobsTaken += 1;
      }
    };

    takeFrom(batchQueueUrgent);
    if (merged.length === 0) takeFrom(batchQueueFuture);
    if (merged.length === 0) return null;
    lastBatchCoalesceJobs = jobsTaken;
    lastBatchCoalesceAt = Date.now();
    return { items: merged, session };
  }

  function processBatchQueue() {
    const maxConcurrent = maxConcurrentBatchesForSession(currentSession);
    while (activeBatchCount < maxConcurrent && (batchQueueUrgent.length > 0 || batchQueueFuture.length > 0)) {
      if ((userSettings && userSettings.engine) === "gemini" && geminiSendPauseUntil > Date.now()) {
        scheduleGeminiPaceResume();
        break;
      }
      const rawItem = collectNextBatchItems();
      if (!rawItem) break;
      if (!isSessionActive(rawItem.session)) {
        rawItem.items.forEach((t) => inFlightTexts.delete(translationInflightKey(t, rawItem.session.style)));
        if (rawItem.isHaltReevalProbe === true) {
          releaseHaltReevalProbeOnEarlyBatchExit(null, rawItem.session, null);
        }
        continue;
      }
      // 取り出し時に現在位置で再判定（シーク後の範囲外ジョブを送信しない）
      const item = rawItem.isHaltReevalProbe === true
        ? rawItem
        : revalidateJobAtCurrentPosition(rawItem);
      if (!item) continue;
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
      releaseHaltReevalProbeOnEarlyBatchExit(null, session, null);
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
      releaseHaltReevalProbeOnEarlyBatchExit(null, session, null);
      return;
    }

    if (isGeminiTranslationHalted() && !haltReevalInFlight) {
      releaseInflightItems(items, session);
      return;
    }

    const apiKey = userSettings.engine === "gemini" ? userSettings.gemini_key : userSettings.deepl_auth;
    if (!apiKey) {
      if (isSessionActive(session)) {
        showStatusBadge("APIキーが未設定です。拡張機能アイコンから保存してください", false, 7000, true);
      }
      releaseInflightItems(items, session);
      releaseHaltReevalProbeOnEarlyBatchExit(null, session, null);
      return;
    }

    if (userSettings.show_notifications && isSessionActive(session)) {
      showStatusBadge(`翻訳中 (${items.length}行)...`, true, 2000);
    }

    const snapshot = buildBatchAcceptSnapshot(items, session);
    if (acceptedBatchKeys.has(snapshot.acceptKey)) {
      releaseInflightItems(items, session);
      releaseHaltReevalProbeOnEarlyBatchExit(null, session, null);
      return;
    }
    pendingBatchAccepts.set(snapshot.acceptKey, { snapshot, items, session });
    noteHaltReevalProbeOwnerForBatch(snapshot, session);
    const probeDispatchSeqAtSend =
      isGeminiTranslationHalted() &&
      haltReevalProbeOwnerAcceptKey === snapshot.acceptKey
        ? haltReevalProbeOwnerDispatchSeq
        : null;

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
        const pauseRemainMs = geminiSendPauseUntil - Date.now();
        if (pauseRemainMs > PACING_AWAIT_MAX_MS) {
          // 長時間の停止は await で待たない。activeBatchCount（既定1）を占有したまま
          // キュー全体を止めるのを避け、cue を冷却して解放し復帰タイマーで再評価する。
          markBatchFailureCooldown(items, session, {
            geminiErrorKind: "models_cooling",
            retryAfterMs: pauseRemainMs
          });
          scheduleGeminiPaceResume();
          releaseInflightItems(items, session);
          releaseHaltReevalProbeOnEarlyBatchExit(snapshot.acceptKey, session, probeDispatchSeqAtSend);
          return;
        }
        await awaitGeminiSendPaceGates();
      }
      if (!isSessionActive(session)) {
        releaseInflightItems(items, session);
        releaseHaltReevalProbeOnEarlyBatchExit(snapshot.acceptKey, session, probeDispatchSeqAtSend);
        return;
      }
      const rpcMessage = buildTranslateBatchMessage(items, session);
      /**
       * 律速の切り分け用。「窓・バッチサイズ・送信間隔・同時数のどれが枯れているか」を
       * 実数で見るために、送信瞬間のキュー状況をそのまま記録する（diagOn() のときだけ）。
       */
      const sendStartedAt = Date.now();
      if (diagOn()) {
        spDiagContentEmit("batch-send", {
          acceptKey: clipDiag(snapshot.acceptKey),
          cueCount: items.length,
          cueIds: items.map((row) => row.cueId || null).slice(0, 20),
          queueUrgent: batchQueueUrgent.length,
          queueFuture: batchQueueFuture.length,
          coalescedJobs: lastBatchCoalesceJobs,
          activeBatches: activeBatchCount,
          minuteCap: MAX_GEMINI_SENDS_PER_MINUTE,
          minuteSendsUsed: geminiSendTimestamps.length,
          sendPauseRemainMs: Math.max(0, geminiSendPauseUntil - Date.now()),
          timeoutMs: batchRequestTimeoutMs(items.length),
          engine: session.engine,
          model: snapshot.requestModel || null
        });
      }
      const response = await sendMessageWithTimeout(
        rpcMessage,
        batchRequestTimeoutMs(items.length),
        onLateBatchDelivery
      );
      if (userSettings.engine === "gemini") {
        recordGeminiBatchSend();
      }
      /** RPC 1件の実レイテンシ。窓拡幅・バッチ増量ではなく「1件あたりが遅い」場合の切り分けに使う */
      if (diagOn()) {
        spDiagContentEmit("batch-latency", {
          acceptKey: clipDiag(snapshot.acceptKey),
          elapsedMs: Date.now() - sendStartedAt,
          cueCount: items.length,
          ok: !!(response && response.success),
          timeoutMs: batchRequestTimeoutMs(items.length)
        });
      }

      if (!isSessionActive(session)) {
        releaseInflightItems(items, session);
        pendingBatchAccepts.delete(snapshot.acceptKey);
        releaseHaltReevalProbeOnEarlyBatchExit(snapshot.acceptKey, session, probeDispatchSeqAtSend);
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
        // 一時除外の残り時間を後段の表示・再送間隔で使う（models_cooling はここで冷却済み）
        if (response && typeof response.retryAfterMs === "number") {
          err.retryAfterMs = response.retryAfterMs;
        }
        logBatchFailureDiag(snapshot, response, err, "rpc_failure", items);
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
        logBatchFailureDiag(snapshot, emptyFail, err, emptyFail.failureStage, items);
        throw err;
      }

      const acceptResult = acceptBatchTranslationResult(snapshot, items, session, response, { source: "rpc" });
      if (!acceptResult.accepted) {
        if (acceptResult.reason !== "duplicate") {
          // context_mismatch / model_mismatch は「本当に古い結果」。
          // 通信エラーと同じ短時間自動再送はせず、非保存・後始末のみ行う。
          // 現在も必要な字幕は通常のキュー管理（ポーリング）で新コンテキストから再評価される。
          const nonRetryableReasons = new Set(["model_mismatch", "context_mismatch"]);
          const isRetryable = !nonRetryableReasons.has(acceptResult.reason);
          const rejectPayload = {
            success: false,
            isRetryable,
            geminiErrorKind: acceptResult.reason,
            failureStage: "accept_reject",
            error: `結果受付不可: ${acceptResult.reason}`
          };
          if (isRetryable) {
            markBatchFailureCooldown(items, session, rejectPayload);
          }
          const err = new Error(rejectPayload.error);
          err.isRetryable = isRetryable;
          err.geminiErrorKind = acceptResult.reason;
          err.failureStage = rejectPayload.failureStage;
          logBatchFailureDiag(snapshot, rejectPayload, err, rejectPayload.failureStage, items);
          throw err;
        }
        return;
      }

      // 再評価プローブが成功したら halt は解除済み。間隔をリセットする
      if (releaseHaltReevalProbeLockForOwner(snapshot.acceptKey, session, probeDispatchSeqAtSend)) {
        if (!isGeminiTranslationHalted()) resetHaltReevalState();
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
      // models_cooling は即時再試行しない（冷却 retryAfterMs 後に再送する）
      const isModelsCooling = err.geminiErrorKind === "models_cooling";
      // ECI: 拡張コンテキスト無効化はリトライしても復旧しないので再試行対象外にする
      const isContextInvalidated = err.message && err.message.includes("Extension context invalidated");
      // 外部API受理・実行有無が不明なタイムアウト時は、多重実行を防止するため無条件再送を行わない
      const isRetryable =
        (err.isRetryable === true || isTransientRuntimeMessageChannelError(err)) &&
        !isTimeout &&
        !isModelsCooling &&
        !isContextInvalidated;

      // ECI: 早期終了。リトライせず inFlight を解放し、以後の送信・タイマーを止める。
      if (isContextInvalidated) {
        cleanupAllTimers();
        releaseInflightItems(items, session);
        try {
          if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.lastError) {
            void chrome.runtime.lastError.message;
          }
        } catch (_e) {
          // lastError 読み取り自体が失敗したら握りつぶす
        }
        return;
      }

      noteGeminiSendPauseFromResponse(err);
      const retryCap = batchMaxRetriesForError(err);
      if (isRetryable && attempt < retryCap) {
        const delayMs = batchRetryDelayMs(attempt, err);
        console.warn(
          `[SouthPark-AI] Retryable error (attempt ${attempt + 1}/${retryCap + 1}). Retrying in ${delayMs}ms:`,
          err.message
        );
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
        const attemptCap = batchMaxRetriesForError(err);
        console.error(
          `[SouthPark-AI] Translation failed (RPC timeout, auto-retry disabled; awaiting late response if in-flight) (batch attempt ${attempt + 1}/${attemptCap + 1}):`,
          err
        );
        scheduleRpcOrphanCleanup(
          snapshot,
          items,
          session,
          snapshot.acceptKey,
          items.length,
          probeDispatchSeqAtSend
        );
        releaseHaltReevalProbeLockForOwner(snapshot.acceptKey, session, probeDispatchSeqAtSend);
        if (isSessionActive(session)) {
          showStatusBadge(`翻訳待ちタイムアウト: 応答待機を継続…`, false, 5000, true);
        }
        return;
      } else {
        const attemptCap = batchMaxRetriesForError(err);
        if (isModelsCooling) {
          // 全候補の一時除外待ち。即時再試行しないだけで再送予定はあるため、永続失敗として出さない。
          const coolSec = Math.max(1, Math.round((err.retryAfterMs || BATCH_FAIL_COOLDOWN_MS.default) / 1000));
          console.warn(
            `[SouthPark-AI] Models cooling: resending in about ${coolSec}s (auto-retry disabled during exclusion):`,
            err.message
          );
        } else if (err.failureStage === "accept_reject") {
          // 受理拒否（model_mismatch / context_mismatch / keyed_mismatch 等）は通信の失敗ではない。
          // inFlight は解放済みで通常のポーリングから再要求されるため「永続失敗」と出さない。
          console.warn(
            `[SouthPark-AI] Batch result discarded (${err.geminiErrorKind || "reject"}); ` +
            `re-requested from current context (attempt ${attempt + 1}/${attemptCap + 1}):`,
            err.message
          );
        } else {
          console.error(
            `[SouthPark-AI] Translation failed permanently (attempt ${attempt + 1}/${attemptCap + 1}):`,
            err
          );
        }
      }
      // 再評価プローブが失敗したら当該所有者のみ inFlight を解除（halt が残れば次回は延長済み間隔で再試行）
      releaseHaltReevalProbeLockForOwner(snapshot.acceptKey, session, probeDispatchSeqAtSend);
      if (isSessionActive(session)) {
        if (isModelsCooling) {
          const coolSec = Math.max(1, Math.round((err.retryAfterMs || BATCH_FAIL_COOLDOWN_MS.default) / 1000));
          showStatusBadge(`モデル一時除外中: 約${coolSec}秒後に自動再送`, false, 7000, true);
        } else if (err.failureStage === "accept_reject") {
          showStatusBadge("応答を破棄: 現在の状況から自動で再取得します", false, 5000, true);
        } else {
          showStatusBadge(`翻訳エラー: ${err.message}`, false, 7000, true);
        }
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
    const spSelBoot = getSpGeminiModelSelector();
    const litePrefsKey = spSelBoot && spSelBoot.LITE_USER_PREFS_STORAGE_KEY
      ? spSelBoot.LITE_USER_PREFS_STORAGE_KEY
      : "sp_gemini_lite_user_prefs_v1";
    chrome.storage.local.get([
      "engine", "gemini_key", "deepl_auth", "deepl_type",
      "style", "display_mode", "font_size", "show_notifications", "mask_kenny_mumble",
      "context_translation_enabled", "prefetch_poll_enabled", "sp_diag", "sp_gemini_runtime_v1",
      "cacheBaseAlias", "cacheAliasAutoGc",
      litePrefsKey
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
        let prefetchPollTouched = false;
        for (const [key, val] of Object.entries(changes)) {
          if (key.startsWith("sp_cache_")) continue;
          if (key === "prefetch_poll_enabled") {
            userSettings.prefetch_poll_enabled = val.newValue === true;
            prefetchPollTouched = true;
            continue;
          }
          if (key === "sp_diag") {
            applyDiagStorageFlag({ sp_diag: val.newValue });
            continue;
          }
          if (key === "sp_gemini_runtime_v1") {
            applyGeminiRuntimeFromStorage(val.newValue);
            continue;
          }
          const spSelCh = getSpGeminiModelSelector();
          const prefsKeyCh = spSelCh && spSelCh.LITE_USER_PREFS_STORAGE_KEY
            ? spSelCh.LITE_USER_PREFS_STORAGE_KEY
            : "sp_gemini_lite_user_prefs_v1";
          if (key === prefsKeyCh) {
            applyLiteUserPrefsForDisplay(val.newValue);
            continue;
          }
          if (cacheContextKeys.includes(key) && val.newValue !== userSettings[key]) {
            cacheContextChanged = true;
          }
          userSettings[key] = val.newValue;
        }
        normalizeGeminiActiveModelForContent({ rebind: true });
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
        if (prefetchPollTouched) syncPrefetchPollTimer(currentVideo);
      }
    });
  }

  /**
   * タブ復帰（可視化）時の字幕復旧。
   * - 非アクティブタブで描画トリガが止まり英語のまま残る問題を解消する。
   * - セッション(URL)変更時は再読込に任せ、それ以外は現在位置を描画＋必要分行字を先読みする。
   */
  function emitVisibilityResumeDiag(extra) {
    if (!diagOn()) return;
    const data = extra && typeof extra === "object" ? { ...extra } : {};
    spDiagContentEmit("visibility-resume", {
      pathname: typeof location !== "undefined" ? location.pathname : null,
      currentPath,
      visibilityState: typeof document !== "undefined" ? document.visibilityState : null,
      isCacheLoaded,
      haltActive: isGeminiTranslationHalted(),
      hasVideo: !!currentVideo,
      renderCallCount: renderActiveSubtitlesCallCount,
      ...data
    });
  }

  function handleVisibilityResume() {
    if (!isContextValid()) {
      emitVisibilityResumeDiag({ outcome: "skip", skipReason: "invalid_context" });
      return;
    }
    if (!currentVideo) {
      emitVisibilityResumeDiag({ outcome: "skip", skipReason: "no_video" });
      return;
    }
    if (!isCacheLoaded) {
      emitVisibilityResumeDiag({ outcome: "skip", skipReason: "cache_not_loaded" });
      return;
    }
    if (isGeminiTranslationHalted()) {
      emitVisibilityResumeDiag({ outcome: "skip", skipReason: "halt_active" });
      return;
    }
    emitVisibilityResumeDiag({ outcome: "render", renderCalled: true });
    renderActiveSubtitles(currentVideo);
    triggerPrefetch(currentVideo);
  }

  function onDocumentVisibilityChange() {
    if (!isContextValid()) return;
    if (typeof document === "undefined" || document.visibilityState !== "visible") return;
    // エピソード(URL)が変わっていればセッションを切り替えて今回は描画しない（読込完了で復旧）
    if (typeof location !== "undefined" && location.pathname !== currentPath) {
      emitVisibilityResumeDiag({ outcome: "session_switch", pathname: location.pathname });
      switchEpisodeSession(location.pathname, userSettings.style);
      return;
    }
    if (!isCacheLoaded) {
      emitVisibilityResumeDiag({ outcome: "skip", skipReason: "cache_not_loaded" });
      return;
    }
    if (isGeminiTranslationHalted()) {
      emitVisibilityResumeDiag({ outcome: "skip", skipReason: "halt_active_probe_only" });
      // halt 中は再送しない（一定間隔の再評価プローブのみ）
      tryReleaseStuckHaltReevalProbeWatchdog();
      maybeSendHaltReevalProbe();
      return;
    }
    handleVisibilityResume();
  }

  // フルスクリーン切り替え時にオーバーレイ位置を再調整
  if (typeof document !== "undefined") {
    document.addEventListener("fullscreenchange", () => {
      if (currentVideo) {
        setupOverlay(currentVideo);
      }
    });
    // タブ復帰（可視化）で字幕の取りこぼし・英語残り を解消
    document.addEventListener("visibilitychange", onDocumentVisibilityChange);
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
    if (currentSession && !currentSession.videoId) currentSession.videoId = attachId;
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

    syncPrefetchPollTimer(video);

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
    if (isGeminiTranslationHalted()) {
      // halt 中でも一時的な選択不能なら、一定間隔で再評価プローブを1件送る
      tryReleaseStuckHaltReevalProbeWatchdog();
      maybeSendHaltReevalProbe();
      return;
    }

    const currentTime = video.currentTime || 0;
    const urgentList = [];
    const futureList = [];
    // 案A(F2): 1スキャン内で orderedCues を1回だけ収集し、cues/activeCues 両経路の候補指紋を
    // 送信時（attachContextToBatchItems=同一 currentVideo）と同一文脈で揃える。
    // context OFF では収集せず null とする（enrich 側も context OFF では無変更を返す＝退歩なし）。
    const orderedForScan = (isContextTranslationEnabled(userSettings) && spCtx && video)
      ? spCtx.collectOrderedCuesFromVideo(video)
      : null;

    for (let t = 0; t < video.textTracks.length; t++) {
      const track = video.textTracks[t];
      if (track.mode === "disabled") continue;

      if (track.cues && track.cues.length > 0) {
        for (let i = 0; i < track.cues.length; i++) {
          const cue = track.cues[i];
          const line = enrichLineMetaWithContextFingerprint(cueLineMeta(cue), orderedForScan);
          if (!line.text || hasStoredTranslation(line, currentSession.style)
            || inFlightTexts.has(translationInflightKey(line, currentSession.style))
            || isBatchCooldownActive(line, currentSession.style)) {
            continue;
          }
          if (cue.endTime >= currentTime - 5 && cue.startTime <= currentTime + PREFETCH_AHEAD_SEC) {
            urgentList.push(line);
          } else {
            futureList.push(line);
          }
        }
      } else if (track.activeCues && track.activeCues.length > 0) {
        for (let i = 0; i < track.activeCues.length; i++) {
          const cue = track.activeCues[i];
          const line = enrichLineMetaWithContextFingerprint(cueLineMeta(cue), orderedForScan);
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

    // 2. 先読みは「現在位置～PREFETCH_AHEAD_SEC秒先」に限定する（範囲外の遠い未来を大量に積まない）。
    //    過去の行は再生位置に近い順で少数のみ。12行ずつに分け urgent が割り込めるようにする。
    if (uniqueFuture.length > 0) {
      const PREFETCH_PAST_SEC = 30;
      const inRange = uniqueFuture.filter((line) => {
        const st = typeof line.start === "number" ? line.start : null;
        const en = typeof line.end === "number" ? line.end : null;
        if (st == null) return false;
        // 現在～先読み窓内
        if (st >= currentTime && st <= currentTime + PREFETCH_AHEAD_SEC) return true;
        // 直近の過去（30秒以内に終わった行）
        if (en != null && en >= currentTime - PREFETCH_PAST_SEC && st < currentTime) return true;
        return false;
      });
      if (inRange.length > 0) {
        const orderedFuture = sortFutureLinesForPrefetch(inRange, currentTime);
        for (let i = 0; i < orderedFuture.length; i += MAX_LINES_PER_TRANSLATE_RPC) {
          const slice = orderedFuture.slice(i, i + MAX_LINES_PER_TRANSLATE_RPC);
          enqueueBatch(slice, currentSession, "future");
        }
      }
    }
  }

  /**
   * future 行の並び: 再生位置より後ろ（start >= currentTime）を近い順に先、
   * 過去の行（start < currentTime）は最後（過去の中では再生位置に近い順）。
   */
  function sortFutureLinesForPrefetch(lines, currentTime) {
    const now = typeof currentTime === "number" ? currentTime : 0;
    return lines.slice().sort((a, b) => {
      const as = typeof a.start === "number" ? a.start : null;
      const bs = typeof b.start === "number" ? b.start : null;
      const aFuture = as != null && as >= now;
      const bFuture = bs != null && bs >= now;
      if (aFuture !== bFuture) return aFuture ? -1 : 1;
      if (as == null && bs == null) return 0;
      if (as == null) return 1;
      if (bs == null) return -1;
      return Math.abs(as - now) - Math.abs(bs - now);
    });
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
    spDiagContentEmit("diag", {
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
        const utter = cueUtteranceInfo(cue.text);
        const speakerSwitch = cueHasConfirmedSpeakerSwitch(cue.text, utter);
        // F3是正: 表示の原文は raw cue 起点（表示専用で語分断なし）。
        // 送信の stripSubtitleHtmlTags は従来の空白化を維持。cacheText/dedupe/保存キー/REVISION/送信 textForTranslation は不変。
        const displayOrig = applyDisplayVocalStageLocalization(
          formatUtteranceDisplay(
            stripSubtitleHtmlTagsForDisplay(cue.text),
            speakerSwitch
          )
        );
        const hasDisplaySubstance = !isSubtitleDisplayTextEmpty(displayOrig);
        if (seenTexts.has(displayDedupeKey)) {
          if (diagOn()) {
            spDiagContentEmit("display-cue-skip", {
              reason: "dedupe",
              cueId: cueId || null,
              cueHead: clipDiag(cue.text)
            });
          }
          continue;
        }
        if (!cleaned && !hasDisplaySubstance) {
          if (diagOn()) {
            spDiagContentEmit("display-cue-skip", {
              reason: "empty_cleaned_and_display",
              cueId: cueId || null,
              cueHead: clipDiag(cue.text)
            });
          }
          continue;
        }
        seenTexts.add(displayDedupeKey);
        const storedTranslation = resolveStoredTranslationForDisplay(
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
          isTranslated: isDisplayTranslatedViaHold(lineMeta, userSettings.style),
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

  /**
   * render-empty の瞬間に「実際にアクティブだった cue」を読み取る（表示専用・状態を変えない）。
   * 「cue は有ったのに描画されなかった」のか「そもそも active が無かった」のかを
   * 層分割するために不可欠な情報。多い順に 4 件まで。
   */
  function collectActiveCuesForDiag(video) {
    const out = [];
    try {
      const tracks = video && video.textTracks;
      if (!tracks) return out;
      for (let t = 0; t < tracks.length; t++) {
        const track = tracks[t];
        if (!track || track.mode === "disabled") continue;
        const cues = track.activeCues;
        if (!cues || typeof cues.length !== "number") continue;
        for (let i = 0; i < cues.length && out.length < 4; i++) {
          const meta = cueLineMeta(cues[i]);
          if (!meta) continue;
          let stored = null;
          try {
            const sty = (currentSession && currentSession.style) || userSettings.style;
            stored = hasStoredTranslation(meta, sty) === true;
          } catch (_e) {
            stored = null;
          }
          out.push({
            cueId: meta.id || null,
            start: typeof meta.start === "number" ? Math.round(meta.start * 10) / 10 : null,
            textHead: clipDiag(meta.text),
            /** キャッシュに訳が有るか（有るのに描画されない／無い を分ける） */
            stored
          });
        }
        if (out.length >= 4) break;
      }
    } catch (_e) {
      // 診断目的の読み取り失敗は握りつぶす（翻訳処理には影響させない）
    }
    return out;
  }

  function maybeLogRenderEmptyDiag(video, displayItems, visibleItems, context) {
    if (!diagOn() || !video) return;
    const ctx = context && typeof context === "object" ? context : {};
    const currentTime = typeof video.currentTime === "number"
      ? Math.round(video.currentTime * 10) / 10
      : null;
    const payload = {
      stage: "render-empty",
      currentTime,
      sessionId: currentSession ? currentSession.id : null,
      isCacheLoaded,
      haltActive: isGeminiTranslationHalted(),
      displayMode: userSettings.display_mode,
      overlayControlsSubs: extensionOverlayControlsSubtitles(),
      builtCount: Array.isArray(displayItems) ? displayItems.length : 0,
      visibleCount: Array.isArray(visibleItems) ? visibleItems.length : 0,
      /** 3層判定用: この瞬間 active な cue と、訳がキャッシュにあるか */
      activeCues: collectActiveCuesForDiag(video),
      hasContainer: typeof document !== "undefined" && !!document.getElementById("sp-subtitle-container"),
      reason: ctx.reason || "no_visible_html",
      visibilityState: typeof document !== "undefined" ? document.visibilityState : null
    };
    const snap = JSON.stringify(payload);
    if (snap === lastRenderEmptyDiagSnapshot) return;
    lastRenderEmptyDiagSnapshot = snap;
    spDiagContentEmit("render-empty", payload);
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
      displayResolveSources: displayItems.map((item) => displayResolveSourceForItem({
        text: item.cacheText,
        cueId: item.cueId,
        speaker: item.speaker,
        multiSpeaker: item.multiSpeaker,
        start: item.start,
        end: item.end,
        contextFingerprint: item.contextFingerprint || ""
      }, userSettings.style)),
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
      )),
      /**
       * 保存キーを切り詰めなしの部品で保持（clipDiag は 80 字で ctxfp が切れる）。
       * 「訳がキャッシュにあるのに miss する」cue について、保存側キーと表示側キーの
       * どのフィールド（start / end / speaker / ms / ctxfp）がズレているかを
       * 1 回の採取で特定できるようにする。
       */
      keyParts: displayItems.map((item) => String(
        spLookup.buildTranslationLookupKey({
          text: item.cacheText,
          cueId: item.cueId,
          speaker: item.speaker,
          multiSpeaker: !!item.multiSpeaker,
          start: item.start,
          end: item.end,
          contextFingerprint: item.contextFingerprint || ""
        }, userSettings.style)
      ).split("\u001e"))
    };
    /**
     * 間引きの判定は payload 全文ではなく「見ている側が変わったか」で行う。
     * currentTime だけが進む毎フレーム発火がリングを占有していた原因（実測⑩: render 97.5%）。
     */
    const signature = [
      (payload.shownCueIds || []).join(","),
      (payload.translatedFlags || []).join(","),
      (payload.resolveOutcomes || []).join(","),
      (payload.displayResolveSources || []).join(",")
    ].join("|");
    const nowMs = Date.now();
    if (signature === lastRenderDiagSignature &&
        nowMs - lastRenderDiagAt < RENDER_DIAG_MIN_INTERVAL_MS) {
      return;
    }
    lastRenderDiagSignature = signature;
    lastRenderDiagAt = nowMs;
    spDiagContentEmit("render", payload);
  }

  function renderActiveSubtitles(video) {
    renderActiveSubtitlesCallCount++;
    if (!video || !video.textTracks || typeof document === "undefined") return;
    if (currentVideo && video !== currentVideo) return;

    const container = document.getElementById("sp-subtitle-container");
    if (!container) {
      if (diagOn()) {
        spDiagContentEmit("render-empty", {
          stage: "render-empty",
          reason: "no_overlay_container",
          currentTime: typeof video.currentTime === "number" ? video.currentTime : null
        });
      }
      return;
    }

    if (!extensionOverlayControlsSubtitles()) {
      restoreNativeTextTracksForViewing(video);
      lastSubtitleRenderSignature = "sp-overlay:hidden";
      clearSubtitleOverlay(container);
      if (diagOn()) {
        maybeLogRenderEmptyDiag(video, [], [], { reason: "display_mode_english_only" });
      }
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
      maybeLogRenderEmptyDiag(
        video,
        displayItems,
        visibleItems,
        {
          reason: displayItems.length === 0
            ? "no_active_cues"
            : visibleItems.length === 0
              ? "all_filtered_empty"
              : "html_empty"
        }
      );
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

  /**
   * 表示直前の正規化（キャッシュ・保存値は変更しない）。
   * - 二重ブラケット [[何か]] → [何か]（中身が空の [[ ]] は装飾行扱いに委ねる）
   * - 行頭の二重ハイフン -- → -（本文途中の -- は変更しない）
   */
  function normalizeDisplayBracketsAndHyphens(text) {
    if (text == null) return "";
    let out = String(text);
    // 二重ブラケット（中身付き）を単一ブラケットへ。空・空白のみの [[ ]] はそのまま残し装飾判定に委ねる。
    out = out.replace(/\[\[([^\[\]]*?\S[^\[\]]*?)\]\]/g, "[$1]");
    // 行頭の二重ハイフン（半角/全角）を単一ハイフンへ。本文途中は対象外。
    out = out.split(/\r?\n/).map((line) => line.replace(/^(\s*)[-－]{2,}\s*/, "$1- ")).join("\n");
    return out;
  }

  function formatUtteranceDisplay(text, useSpeakerSwitchHyphens) {
    const source = normalizeDisplayBracketsAndHyphens(text == null ? "" : String(text));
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
      rawText,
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
        end: typeof item.end === "number" ? item.end : null,
        // 送信元 requestId を保持（再試行・チャンク分割で ID を変えない）
        requestId: typeof item.requestId === "string" && item.requestId ? item.requestId : null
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

  /**
   * 翻訳入力专用的な HTML マークアップ除去。
   * <br> は改行として保持し、それ以外のタグ（<i>/<b>/<u>/<v ...> 等）は除去する。
   * cue の生テキスト（rawText）を翻訳へ渡す前に確実に装飾を落とすための最終関門。
   */
  function stripSubtitleHtmlTags(text) {
    if (typeof text !== "string" || !text) return "";
    return text
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/[ \t]*\n[ \t]*/g, "\n")
      .trim();
  }

  /**
   * F3是正: 表示専用のタグ除去（語内タグは空文字置換で語分断しない）。
   * 送信の stripSubtitleHtmlTags（空白化）とは分離し、textForTranslation・保存キーには関与しない。
   * cacheText / displayDedupeKey / buildTranslationLookupKey（保存キー） / REVISION は既存の cleanText 系で不変。
   */
  function stripSubtitleHtmlTagsForDisplay(text) {
    if (typeof text !== "string" || !text) return "";
    return text
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/[ \t]*\n[ \t]*/g, "\n")
      .trim();
  }

  function textForTranslation(item, style) {
    let payload;
    if (item && typeof item.rawText === "string" && item.rawText) {
      // cue 生のテキストを優先し、必ず HTML 除去してから翻訳へ渡す
      payload = stripSubtitleHtmlTags(item.rawText);
    } else if (item && typeof item.translationText === "string" && item.translationText) {
      payload = stripSubtitleHtmlTags(item.translationText);
    } else {
      payload = stripSubtitleHtmlTags(item ? item.text : "");
    }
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
      onDocumentVisibilityChange,
      handleVisibilityResume,
      getRenderActiveSubtitlesCallCount: () => renderActiveSubtitlesCallCount,
      resetRenderActiveSubtitlesCallCount: () => { renderActiveSubtitlesCallCount = 0; },
      rebindEpisodeCacheContext,
    canCarryCacheContext,
    baseLookupKeyFor,
    isFingerprintWindowDrift,
    compactCtxFingerprint,
    hashCtxToken,
    isAliasCacheEntry,
    runAliasAutoGc,
    maybeRunAliasAutoGc,
    getLastAliasAutoGc: () => lastAliasAutoGc,
    parseCacheBucketKey,
    pickFallbackSiblingCacheKey,
      applyGeminiRuntimeFromStorage,
      getGeminiModelForRequest,
      getRequestModelNameForEngine,
      responseModelMatchesSnapshot,
    isLegitSwModelFallback,
      triggerPrefetch,
      loadEpisodeCache,
      scheduleSaveEpisodeCache,
    prunePrevLinesSupersededByFp,
    MAX_CTXFP_VARIANTS_PER_CUE,
    noteCacheSaveFailure,
      sendMessageWithTimeout,
      enqueueBatch,
      processBatchQueue,
    collectNextBatchItems,
      executeBatchWithRetry,
      cleanText,
      stripSubtitleHtmlTags,
      stripSubtitleHtmlTagsForDisplay,
      stripCueMarkupPreserveBreaks,
      analyzeUtteranceLines,
      cueUtteranceInfo,
      cueHasConfirmedSpeakerSwitch,
      lineHasDialoguePrefix,
      listTaggedSpeakers,
      applyDisplayVocalStageLocalization,
      formatUtteranceDisplay,
      normalizeDisplayBracketsAndHyphens,
      normalizeUtteranceLinePrefix,
      escapeHtml,
      extractSpeaker,
      extractSpeakerMeta,
      extractSpeakerFromTags,
      cueLineMeta,
      translationCacheEntryMatches,
      translationInflightKey,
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
      alignBatchTranslationsDetailed,
      ensureBatchRequestIds,
      storeTranslationResult,
      isNearIdenticalEnglishTranslation,
      purgeNearIdenticalEnglishFromMemory,
      resolveStoredTranslation,
      resolveStoredTranslationForDisplay,
      resolveSessionAcceptedDisplayTranslation,
      isDisplayTranslatedViaHold,
      registerAcceptedTranslationForSessionDisplay,
      evacuateTranslatedCueMapToDisplayHold,
      rebindDisplayStagingActive,
      displayResolveSourceForItem,
      clearSessionAcceptedDisplayHold,
      sessionAcceptedDisplayHoldActive,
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
      sortFutureLinesForPrefetch,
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
      isTransientRuntimeMessageChannelError,
      noteGeminiSendPauseFromResponse,
      awaitGeminiSendPaceGates,
      MAX_RETRIES,
      REQUEST_TIMEOUT_MS,
      REQUEST_TIMEOUT_BASE_MS,
      REQUEST_TIMEOUT_MAX_MS,
      PREFETCH_AHEAD_SEC,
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
      markBatchFailureCooldownIndices,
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
        sessionAcceptedDisplayHold,
        inFlightTexts,
        acceptedBatchKeys,
        pendingBatchAccepts,
        activeBatchCount,
        batchQueueUrgent,
        batchQueueFuture,
        lastBatchCoalesceJobs,
        lastCacheSaveFailure,
        cacheSaveFailureCount,
        lastCacheFpPrune,
        cacheFpPruneTotal,
        lastModelFallbackAccept,
        modelFallbackAcceptCount,
        geminiSendPauseUntil,
        geminiSendTimestamps,
        isCacheLoaded,
        currentVideo,
        userSettings,
        haltReevalNextAt,
        haltReevalIntervalMs,
        haltReevalInFlight,
        haltReevalProbeOwnerAcceptKey,
        haltReevalProbeOwnerDispatchSeq
      }),
      isHaltReevalEligible,
      maybeSendHaltReevalProbe,
      haltReevalIntervalFromHaltHint,
      resetHaltReevalState,
      HALT_REEVAL_BASE_MS,
      HALT_REEVAL_MAX_MS,
      HALT_REEVAL_DETAILS,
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
        // halt 再評価プローブの間隔追従を検証するための試験フック（既定経路は触らない）
        if (patch.haltReevalNextAt !== undefined) haltReevalNextAt = patch.haltReevalNextAt;
        if (patch.haltReevalIntervalMs !== undefined) haltReevalIntervalMs = patch.haltReevalIntervalMs;
        if (patch.haltReevalInFlight !== undefined) haltReevalInFlight = !!patch.haltReevalInFlight;
      },
      _resetState: () => {
        currentSessionId = 0;
        currentSession = null;
        currentPath = "";
        currentVideo = null;
        translatedMap.clear();
        translatedCueMap.clear();
        clearSessionAcceptedDisplayHold();
        inFlightTexts.clear();
        acceptedBatchKeys.clear();
        pendingBatchAccepts.clear();
        lastAcceptedBatch = null;
        diagCacheKeys.clear();
        diagResponses.clear();
        diagLogged.clear();
        lastRenderDiagSignature = "";
        lastRenderDiagAt = 0;
        lastRenderEmptyDiagSnapshot = null;
        lastSubtitleRenderSignature = "";
        attachedVideoIds.clear();
        attachVideoIdCounter = 0;
        activeBatchCount = 0;
        lastAliasGcAt = 0;
        lastAliasAutoGc = null;
        batchQueueUrgent = [];
        batchQueueFuture = [];
        lastBatchCoalesceJobs = 0;
        lastBatchCoalesceAt = 0;
        lastCacheSaveFailure = null;
        cacheSaveFailureCount = 0;
        lastCacheFpPrune = null;
        cacheFpPruneTotal = 0;
        lastModelFallbackAccept = null;
        modelFallbackAcceptCount = 0;
        geminiSendPauseUntil = 0;
        geminiSendTimestamps = [];
        if (geminiPaceResumeTimer) {
          clearTimeout(geminiPaceResumeTimer);
          geminiPaceResumeTimer = null;
        }
        batchFailureCooldownUntil.clear();
        haltReevalNextAt = 0;
        haltReevalIntervalMs = 0;
        haltReevalInFlight = false;
        haltReevalProbeOwnerAcceptKey = null;
        haltReevalProbeOwnerSessionId = null;
        haltReevalProbeOwnerDispatchSeq = 0;
        haltReevalProbePendingDispatchSeq = 0;
        testOrphanCleanupMs = null;
        isCacheLoaded = false;
        userSettings = createDefaultUserSettings();
        cleanupAllTimers();
        testRpcTimeoutOverrideMs = null;
        resolveProbeLogged.clear();
        untranslatedDiagByEpisode.clear();
      untranslatedReportLastAt = 0;
      }
    };
  }

  /**
   * 一時デバッグ用（読み取り専用）: メモリ上の翻訳キャッシュを確認する。
   * - 引数なし: サイズと先頭10件を返す
   * - cueId 指定: キーまたは value に cueId を含むエントリを返す
   * キャッシュ・ストレージは一切変更しない。
   */
  function spDebugCueCache(cueId) {
    const takeFirst = (map, limit) => {
      const out = [];
      let i = 0;
      for (const [key, value] of map.entries()) {
        if (i >= limit) break;
        out.push([key, value]);
        i++;
      }
      return out;
    };
    const sessionInfo = {
      cacheKey: currentSession ? currentSession.cacheKey : null,
      revision: currentSession ? currentSession.revision : null,
      style: currentSession ? currentSession.style : null,
      engine: currentSession ? currentSession.engine : null,
      model: currentSession ? currentSession.model : null,
      isCacheLoaded: !!isCacheLoaded
    };
    const hasCueId = typeof cueId === "string" && cueId.length > 0;
    if (!hasCueId) {
      return {
        translatedCueMapSize: translatedCueMap.size,
        translatedMapSize: translatedMap.size,
        translatedCueMapFirst10: takeFirst(translatedCueMap, 10),
        translatedMapFirst10: takeFirst(translatedMap, 10),
        session: sessionInfo
      };
    }
    const matches = [];
    const valueContains = (value) => {
      if (value == null) return false;
      if (typeof value === "string") return value.includes(cueId);
      if (typeof value === "object") {
        try {
          return JSON.stringify(value).includes(cueId);
        } catch (_e) {
          return false;
        }
      }
      return false;
    };
    for (const [key, value] of translatedCueMap.entries()) {
      if (String(key).includes(cueId) || valueContains(value)) {
        matches.push({ source: "cueMap", key, value });
      }
    }
    for (const [key, value] of translatedMap.entries()) {
      if (String(key).includes(cueId) || valueContains(value)) {
        matches.push({ source: "textMap", key, value });
      }
    }
    return { matches, session: sessionInfo };
  }

  /**
   * halt・再評価プローブ状態（読取中心）。storage の excludedUntil は非同期的に console へ併記。
   */
  function spDebugHaltState() {
    const base = {
      haltActive: userSettings.gemini_halt_active === true,
      haltReason: userSettings.gemini_halt_reason || null,
      haltDetail: userSettings.gemini_halt_detail || null,
      haltCooling: userSettings.gemini_halt_cooling === true,
      haltRetryAfterMs: userSettings.gemini_halt_retry_after_ms || null,
      nextProbeIntervalMs: haltReevalIntervalFromHaltHint(),
      nextProbeAt: haltReevalNextAt || 0,
      engine: userSettings.engine || null,
      geminiActiveModel: userSettings.gemini_active_model || null,
      haltReevalInFlight: !!haltReevalInFlight,
      haltReevalNextAt: haltReevalNextAt || 0,
      haltReevalIntervalMs: haltReevalIntervalMs || 0,
      haltReevalEligible: isHaltReevalEligible(),
      litePriorityOrder: userSettings.gemini_lite_priority_order || null,
      liteQualitySkip: userSettings.gemini_lite_quality_skip || null,
      now: Date.now()
    };
    if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
      chrome.storage.local.get("sp_gemini_runtime_v1", (o) => {
        const r = o && o.sp_gemini_runtime_v1;
        spDiagContentEmit("debug-halt", {
          ...base,
          activeModelId: r && r.activeModelId ? r.activeModelId : null,
          listCacheAvailableIds: r && r.listCache && Array.isArray(r.listCache.availableIds)
            ? r.listCache.availableIds
            : null,
          listCacheAt: r && r.listCache ? r.listCache.at : null,
          excludedUntil: r && r.excludedUntil ? r.excludedUntil : null,
          geminiHalt: r && r.geminiHalt ? r.geminiHalt : null
        });
      });
    }
    return base;
  }

  /** halt 再評価プローブを1回強制（間隔ゲートをリセット）。動画タブ・未訳行が必要。 */
  function spDebugForceHaltReeval() {
    if (!isGeminiTranslationHalted()) {
      return { sent: false, reason: "not_halted" };
    }
    tryReleaseStuckHaltReevalProbeWatchdog();
    haltReevalNextAt = 0;
    const sent = maybeSendHaltReevalProbe();
    return {
      sent: !!sent,
      haltReevalInFlight: !!haltReevalInFlight,
      haltReevalNextAt,
      haltReevalIntervalMs,
      haltDetail: userSettings.gemini_halt_detail || null
    };
  }

  if (typeof globalThis !== "undefined") {
    try {
      globalThis.spUntranslatedReport = spUntranslatedReport;
    } catch (_e) {
      // noop
    }
    try {
      if (typeof globalThis.__spDebugCueCache !== "function") {
        globalThis.__spDebugCueCache = spDebugCueCache;
      }
    } catch (_e) {
      // noop
    }
    try {
      globalThis.__spDebugHaltState = spDebugHaltState;
      globalThis.__spDebugForceHaltReeval = spDebugForceHaltReeval;
    } catch (_e) {
      // noop
    }
  }

})();
