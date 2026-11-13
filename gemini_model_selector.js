/**
 * 無料利用を確認した Gemini 候補の許可リストとランタイム選択。
 * 一覧 API の掲載だけでは無料と見なさない（許可リストとの積集合のみ採用）。
 */
(function (root) {
  const VERIFIED_GEMINI_CANDIDATES = [
    {
      id: "gemini-flash-latest",
      verifySource:
        "Google AI for Developers 料金ページ・Flash 系の無料枠記載（https://ai.google.dev/gemini-api/docs/pricing ）と本拡張の従来既定",
      verifyDate: "2026-11-11",
      notes: "Google AI Studio キーで運用実績あり。プロジェクト別残量は API からは未確認"
    },
    {
      id: "gemini-3.5-flash-lite",
      verifySource:
        "Gemini API モデルドキュメント（https://ai.google.dev/gemini-api/docs/models ）の gemini-3.5-flash-lite。料金ページの無料枠一般記載を参照（https://ai.google.dev/gemini-api/docs/pricing ）",
      verifyDate: "2026-11-13",
      notes: "3.5 Lite 系。gemini-2.5-flash-lite が 404 NOT_FOUND（新規ユーザー利用不可）のため置換。プロジェクト別のアクセス制限・枠は API 一覧だけでは未確認"
    },
    {
      id: "gemini-2.5-flash",
      verifySource:
        "同上ドキュメントの gemini-2.5-flash。料金ページに Flash 系無料枠の記載あり（個別プロジェクトは未確認）",
      verifyDate: "2026-11-12",
      notes: "2.5 Flash バックアップ。2.5 系はキー/プロジェクトで利用不可のことがある"
    },
    {
      id: "gemini-2.0-flash-lite",
      verifySource:
        "Gemini API モデルドキュメント（https://ai.google.dev/gemini-api/docs/models ）の gemini-2.0-flash-lite。料金ページの無料枠一般記載を参照（https://ai.google.dev/gemini-api/docs/pricing ）",
      verifyDate: "2026-11-13",
      notes: "2.0 Lite 系。既存3モデルより後ろの最終バックアップ。プロジェクト別の枠は API 一覧だけでは未確認"
    }
  ];

  const DEFAULT_CANDIDATE_ID = VERIFIED_GEMINI_CANDIDATES[0].id;
  const STORAGE_KEY = "sp_gemini_runtime_v1";

  const ALLOWED_MODEL_ID_SET = new Set(
    VERIFIED_GEMINI_CANDIDATES.map((c) => c.id)
  );

  function candidateIdsInOrder() {
    return VERIFIED_GEMINI_CANDIDATES.map((c) => c.id);
  }

  function isAllowlistedModelId(modelId) {
    return typeof modelId === "string" && ALLOWED_MODEL_ID_SET.has(modelId);
  }

  function getEligibleIdsFromRuntime(runtime) {
    if (runtime && runtime.listCache && Array.isArray(runtime.listCache.availableIds)) {
      if (runtime.listCache.availableIds.length === 0) return [];
      return runtime.listCache.availableIds.filter(isAllowlistedModelId);
    }
    return [];
  }

  function isModelPermanentlyUnavailable(runtime, modelId) {
    if (!runtime || !modelId) return false;
    const row = runtime.unavailableModels && runtime.unavailableModels[modelId];
    return !!(row && row.reason);
  }

  function isModelBlocked(runtime, modelId, nowMs) {
    if (!isAllowlistedModelId(modelId)) return true;
    if (isModelPermanentlyUnavailable(runtime, modelId)) return true;
    return isModelExcluded(runtime, modelId, nowMs);
  }

  function markModelUnavailable(runtime, modelId, reason) {
    if (!runtime || !modelId) return;
    if (!runtime.unavailableModels || typeof runtime.unavailableModels !== "object") {
      runtime.unavailableModels = {};
    }
    runtime.unavailableModels[modelId] = {
      reason: reason || "unavailable",
      since: Date.now()
    };
    if (runtime.activeModelId === modelId) {
      runtime.activeModelId = null;
    }
    runtime.lastSwitchReason = reason || "unavailable";
    runtime.lastSwitchAt = Date.now();
  }

  function clearModelUnavailable(runtime, modelId) {
    if (!runtime || !runtime.unavailableModels) return;
    delete runtime.unavailableModels[modelId];
  }

  /** 一覧が空だった／選択不能だった時の no_eligible_model（状態再評価で解除） */
  const HALT_DETAIL_EMPTY_CANDIDATE = new Set([
    "allowlist_empty_intersection",
    "eligible_empty"
  ]);

  /** 一覧再取得を試す halt（legacy 名 eligible_empty を含む） */
  const HALT_DETAIL_LIST_RECOVERABLE = HALT_DETAIL_EMPTY_CANDIDATE;

  function isGeminiHaltRecoverableByListRefetch(runtime) {
    if (!isGeminiHalted(runtime)) return false;
    const detail = runtime.geminiHalt && runtime.geminiHalt.detail;
    return HALT_DETAIL_LIST_RECOVERABLE.has(detail);
  }

  const HALT_DETAIL_BLOCK_REEVAL_RECOVERABLE = new Set([
    "all_allowlisted_blocked",
    "all_candidates_blocked"
  ]);

  function isNoEligibleHaltDetailReevalRecoverable(detail) {
    return (
      HALT_DETAIL_EMPTY_CANDIDATE.has(detail) || HALT_DETAIL_BLOCK_REEVAL_RECOVERABLE.has(detail)
    );
  }

  /** キャッシュ済み一覧＋ブロック状態の再評価で解除し得る halt */
  function isGeminiHaltRecoverableByReevaluation(runtime) {
    if (!isGeminiHalted(runtime)) return false;
    const halt = runtime.geminiHalt;
    if (!halt || halt.reason !== "no_eligible_model") return false;
    return isNoEligibleHaltDetailReevalRecoverable(halt.detail);
  }

  /**
   * 一覧の積集合とブロック状態から halt を再評価し、選べれば active を設定（API 呼び出しなし）
   * @returns {string|null} 選択した model id
   */
  function reevaluateHaltAndPick(runtime, intersectionIds, nowMs) {
    if (!runtime) return null;
    const now = typeof nowMs === "number" ? nowMs : Date.now();
    const ids = (Array.isArray(intersectionIds) ? intersectionIds : []).filter(isAllowlistedModelId);
    if (runtime.listCache && typeof runtime.listCache === "object") {
      runtime.listCache.availableIds = ids;
      runtime.listCache.at = Date.now();
    }

    if (!ids.length) {
      setGeminiHalt(runtime, "no_eligible_model", "allowlist_empty_intersection");
      return null;
    }

    const picked = pickFirstUsableCandidate(runtime, ids, now);

    if (!picked) {
      setGeminiHalt(runtime, "no_eligible_model", "all_allowlisted_blocked");
      return null;
    }

    if (isGeminiHalted(runtime)) {
      const halt = runtime.geminiHalt;
      const reason = halt && halt.reason;
      const detail = halt && halt.detail;
      const mayClear =
        reason === "no_eligible_model" && isNoEligibleHaltDetailReevalRecoverable(detail);
      if (!mayClear) {
        return null;
      }
      clearGeminiHalt(runtime);
    }

    activateModel(runtime, picked, "halt_reeval_pick");
    return picked;
  }

  function isGeminiHaltRequiresQuotaRecheck(runtime) {
    if (!isGeminiHalted(runtime)) return false;
    const detail = runtime.geminiHalt && runtime.geminiHalt.detail;
    return detail === "all_allowlisted_blocked" || detail === "all_candidates_blocked";
  }

  /** ログ・storage にキー本体を出さない短い識別子 */
  function fingerprintApiKey(apiKey) {
    const t = typeof apiKey === "string" ? apiKey.trim() : "";
    if (!t) return "";
    if (t.length <= 8) return `len${t.length}`;
    return `n${t.length}.h${t.charCodeAt(0)}.${t.charCodeAt(t.length - 1)}`;
  }

  function resetRuntimeForNewApiCredential(runtime) {
    if (!runtime) return;
    clearGeminiHalt(runtime);
    runtime.unavailableModels = {};
    runtime.excludedUntil = new Map();
    runtime.activeModelId = null;
    runtime.listCache = null;
    runtime.lastSwitchReason = "api_credential_changed";
    runtime.lastSwitchAt = Date.now();
  }

  function setGeminiHalt(runtime, reason, detail) {
    if (!runtime) return;
    runtime.geminiHalt = {
      active: true,
      reason: reason || "halt",
      detail: detail || null,
      since: Date.now()
    };
    runtime.activeModelId = null;
    runtime.lastSwitchReason = reason || "halt";
    runtime.lastSwitchAt = Date.now();
  }

  function clearGeminiHalt(runtime) {
    if (!runtime) return;
    runtime.geminiHalt = { active: false, reason: null, since: null, detail: null };
  }

  function isGeminiHalted(runtime) {
    return !!(runtime && runtime.geminiHalt && runtime.geminiHalt.active === true);
  }

  /** storage / 一覧由来の active を許可リストで再検証 */
  function sanitizeRuntimeModels(runtime) {
    if (!runtime) return;
    if (runtime.activeModelId && !isAllowlistedModelId(runtime.activeModelId)) {
      runtime.lastSwitchReason = "reject_non_allowlisted_active";
      runtime.activeModelId = null;
    }
    if (runtime.unavailableModels && typeof runtime.unavailableModels === "object") {
      for (const id of Object.keys(runtime.unavailableModels)) {
        if (!isAllowlistedModelId(id)) delete runtime.unavailableModels[id];
      }
    }
  }

  function normalizeListedModel(m) {
    if (!m || typeof m !== "object") return null;
    const rawName = m.name || m.id || "";
    const id = String(rawName).replace(/^models\//, "");
    const methods = m.supportedGenerationMethods || m.methods || [];
    return { id, methods };
  }

  /**
   * 許可リスト順を維持し、API 一覧で generateContent 対応のものだけ返す。
   */
  function intersectAllowlistWithApiModels(apiModels) {
    const listed = new Map();
    (apiModels || []).forEach((m) => {
      const norm = normalizeListedModel(m);
      if (norm && norm.id) listed.set(norm.id, norm);
    });
    const out = [];
    for (const id of candidateIdsInOrder()) {
      const row = listed.get(id);
      if (!row) continue;
      if (!row.methods.includes("generateContent")) continue;
      out.push(id);
    }
    return out;
  }

  function parseErrorBody(bodyText) {
    if (!bodyText) return { message: "" };
    try {
      const j = JSON.parse(bodyText);
      const err = j.error || j;
      return {
        message: err.message || String(bodyText),
        status: err.status,
        code: err.code,
        details: err.details
      };
    } catch (_e) {
      return { message: String(bodyText) };
    }
  }

  function messageIndicatesFreeTierLimitZero(msg) {
    const s = String(msg || "");
    const lower = s.toLowerCase();
    const mentionsFree =
      lower.includes("free tier") || lower.includes("freetier") || lower.includes("free_tier");
    const limitZero = /\blimit:\s*0\b/i.test(s) || /"limit"\s*:\s*0/.test(s);
    if (mentionsFree && limitZero) return true;
    if (limitZero && lower.includes("deep-research")) return true;
    return false;
  }

  function messageLooksDailyQuota(msg) {
    const s = String(msg || "").toLowerCase();
    return (
      s.includes("per day") ||
      s.includes("perday") ||
      s.includes("daily") ||
      s.includes("generaterequestsperday") ||
      s.includes("quota exceeded for metric") && s.includes("day")
    );
  }

  function parseDurationSecondsString(value) {
    const s = String(value || "").trim();
    const m = s.match(/^([\d.]+)s$/);
    if (!m) return null;
    const sec = parseFloat(m[1]);
    return Number.isFinite(sec) && sec > 0 ? sec : null;
  }

  /** google.rpc.RetryInfo.retryDelay 等からミリ秒を抽出 */
  function parseRetryDelayMsFromDetails(details) {
    if (!Array.isArray(details)) return null;
    for (const row of details) {
      if (!row || typeof row !== "object") continue;
      const type = row["@type"] || row.type || "";
      if (!String(type).includes("RetryInfo")) continue;
      const sec = parseDurationSecondsString(row.retryDelay);
      if (sec != null) return Math.round(sec * 1000);
    }
    return null;
  }

  function parseRetryAfterHeaderMs(headerValue) {
    if (headerValue == null || headerValue === "") return null;
    const asNum = parseInt(String(headerValue).trim(), 10);
    if (Number.isFinite(asNum) && asNum > 0) return asNum * 1000;
    return null;
  }

  /**
   * 分類結果に API 明示の再試行時刻のみ付与（取得できない場合は推測しない）。
   */
  function enrichClassificationWithRetry(cls, bodyText, headerRetryAfterMs) {
    const base = cls && typeof cls === "object" ? { ...cls } : {};
    const parsed = parseErrorBody(bodyText);
    const fromBody = parseRetryDelayMsFromDetails(parsed.details);
    const retryAfterMs = headerRetryAfterMs || fromBody || null;
    if (retryAfterMs != null && retryAfterMs > 0) {
      const quotaRetryAt = Date.now() + retryAfterMs;
      base.retryAfterMs = retryAfterMs;
      base.quotaRetryAt = quotaRetryAt;
      if (base.excludeModel) base.excludeUntilMs = quotaRetryAt;
    } else {
      base.retryAfterMs = null;
      base.quotaRetryAt = null;
    }
    return base;
  }

  function messageLooksSharedProjectQuota(msg) {
    const s = String(msg || "").toLowerCase();
    return (
      s.includes("quota exceeded") &&
      (s.includes("project") || s.includes("consumer") || s.includes("billing"))
    );
  }

  /**
   * HTTP ステータスとエラー本文から切り替え方針を分類。
   */
  function classifyGeminiHttpError(status, bodyText) {
    const parsed = parseErrorBody(bodyText);
    const msg = parsed.message || "";
    const lower = msg.toLowerCase();
    const st = typeof status === "number" ? status : 500;

    const base = {
      kind: "unknown",
      switchable: false,
      excludeModel: false,
      excludeUntilMs: null,
      stopAllCandidates: false,
      isRetryable: false,
      message: msg
    };

    if (
      st === 401 ||
      st === 403 ||
      lower.includes("api key") ||
      lower.includes("api_key") ||
      lower.includes("permission denied") && !lower.includes("model")
    ) {
      return { ...base, kind: "auth_failure", isRetryable: false };
    }

    if (st === 404 || lower.includes("not found") || lower.includes("is not found for api version")) {
      // 404 NOT_FOUND（モデル利用不可）は恒久的。unavailableModels に入れ、別モデルへ進み再試行しない。
      return {
        ...base,
        kind: "model_inaccessible",
        switchable: true,
        excludeModel: true,
        permanentUnavailable: true,
        isRetryable: false
      };
    }

    if (st === 429 || lower.includes("resource_exhausted") || lower.includes("quota")) {
      if (messageIndicatesFreeTierLimitZero(msg)) {
        return {
          ...base,
          kind: "free_tier_limit_zero",
          switchable: true,
          excludeModel: true,
          excludeUntilMs: null,
          permanentUnavailable: true,
          isRetryable: false
        };
      }
      if (messageLooksDailyQuota(msg)) {
        return enrichClassificationWithRetry({
          ...base,
          kind: "daily_quota",
          switchable: true,
          excludeModel: true,
          excludeUntilMs: null,
          isRetryable: false
        }, bodyText, null);
      }
      if (messageLooksSharedProjectQuota(msg)) {
        return {
          ...base,
          kind: "shared_quota",
          switchable: false,
          stopAllCandidates: true,
          isRetryable: false
        };
      }
      return enrichClassificationWithRetry({
        ...base,
        kind: "rate_limit_short",
        switchable: true,
        excludeModel: true,
        excludeUntilMs: null,
        isRetryable: true
      }, bodyText, null);
    }

    if (st >= 500) {
      // 503 等の過負荷は一時的な切替対象。短時間だけ除外し別モデルへ移る（永久扱いにはしない）。
      return {
        ...base,
        kind: "server_error",
        switchable: true,
        excludeModel: true,
        excludeUntilMs: null,
        isRetryable: true
      };
    }

    return base;
  }

  function createGeminiModelRuntime(seed) {
    const s = seed && typeof seed === "object" ? seed : {};
    const excluded = new Map();
    if (s.excludedUntil && typeof s.excludedUntil === "object") {
      for (const [id, until] of Object.entries(s.excludedUntil)) {
        if (typeof until === "number") excluded.set(id, until);
      }
    }
    const unavailableModels =
      s.unavailableModels && typeof s.unavailableModels === "object"
        ? { ...s.unavailableModels }
        : {};
    const geminiHalt =
      s.geminiHalt && typeof s.geminiHalt === "object"
        ? { ...s.geminiHalt }
        : { active: false, reason: null, since: null, detail: null };
    const runtime = {
      activeModelId: typeof s.activeModelId === "string" ? s.activeModelId : null,
      lastSwitchReason: typeof s.lastSwitchReason === "string" ? s.lastSwitchReason : null,
      lastSwitchAt: typeof s.lastSwitchAt === "number" ? s.lastSwitchAt : null,
      excludedUntil: excluded,
      unavailableModels,
      geminiHalt,
      sendPauseUntil: typeof s.sendPauseUntil === "number" ? s.sendPauseUntil : 0,
      listCache: s.listCache && typeof s.listCache === "object" ? s.listCache : null,
      apiKeyFingerprint:
        typeof s.apiKeyFingerprint === "string" ? s.apiKeyFingerprint : null
    };
    sanitizeRuntimeModels(runtime);
    return runtime;
  }

  function isModelExcluded(runtime, modelId, nowMs) {
    if (!runtime || !modelId) return false;
    const until = runtime.excludedUntil.get(modelId);
    if (typeof until !== "number") return false;
    const now = typeof nowMs === "number" ? nowMs : Date.now();
    if (until <= now) {
      runtime.excludedUntil.delete(modelId);
      return false;
    }
    return true;
  }

  /** 全候補が一時除外のみのとき halt を掛けない（期限待ち）対象のエラー種別 */
  const TRANSIENT_EXCLUDE_KINDS = new Set(["rate_limit_short", "server_error"]);

  /**
   * 候補が無いとき halt を掛けるべきか。
   * rate_limit_short / server_error かつ全候補が一時除外のみのときは false（期限待ち）。
   */
  function shouldSetHaltWhenNoGeminiCandidate(runtime, eligible, nowMs, errorKind) {
    const ids = (Array.isArray(eligible) ? eligible : []).filter(isAllowlistedModelId);
    if (!ids.length) return true;
    if (!TRANSIENT_EXCLUDE_KINDS.has(errorKind)) return true;
    const now = typeof nowMs === "number" ? nowMs : Date.now();
    for (const id of ids) {
      if (isModelPermanentlyUnavailable(runtime, id)) return true;
      if (!isModelExcluded(runtime, id, now)) return true;
    }
    return false;
  }

  function pickFirstUsableCandidate(runtime, availableIds, nowMs) {
    const poolRaw =
      Array.isArray(availableIds) && availableIds.length > 0 ? availableIds : candidateIdsInOrder();
    const pool = poolRaw.filter(isAllowlistedModelId);
    const now = typeof nowMs === "number" ? nowMs : Date.now();
    for (const id of candidateIdsInOrder()) {
      if (!pool.includes(id)) continue;
      if (!isModelBlocked(runtime, id, now)) return id;
    }
    return null;
  }

  function getActiveModelId(runtime, nowMs) {
    if (isGeminiHalted(runtime)) return null;
    const now = typeof nowMs === "number" ? nowMs : Date.now();
    const eligible = getEligibleIdsFromRuntime(runtime);
    if (
      runtime &&
      runtime.activeModelId &&
      isAllowlistedModelId(runtime.activeModelId) &&
      eligible.includes(runtime.activeModelId) &&
      !isModelBlocked(runtime, runtime.activeModelId, now)
    ) {
      return runtime.activeModelId;
    }
    return pickFirstUsableCandidate(runtime, eligible, now);
  }

  function buildModelAttemptOrder(runtime, options) {
    const opts = options || {};
    const eligible = getEligibleIdsFromRuntime(runtime).filter((id) => isAllowlistedModelId(id));
    const now = Date.now();
    if (opts.pinEval === true) {
      const snap = opts.snapshotModel;
      if (
        snap &&
        isAllowlistedModelId(snap) &&
        eligible.includes(snap) &&
        !isModelBlocked(runtime, snap, now)
      ) {
        return [snap];
      }
      const one = pickFirstUsableCandidate(runtime, eligible, now);
      return one ? [one] : [];
    }
    const order = [];
    const snap = opts.snapshotModel;
    if (
      snap &&
      isAllowlistedModelId(snap) &&
      eligible.includes(snap) &&
      !isModelBlocked(runtime, snap, now)
    ) {
      order.push(snap);
    }
    const active = runtime && runtime.activeModelId;
    if (
      active &&
      isAllowlistedModelId(active) &&
      eligible.includes(active) &&
      !order.includes(active) &&
      !isModelBlocked(runtime, active, now)
    ) {
      order.push(active);
    }
    for (const id of candidateIdsInOrder()) {
      if (!eligible.includes(id)) continue;
      if (!order.includes(id) && !isModelBlocked(runtime, id, now)) order.push(id);
    }
    return order;
  }

  function excludeModel(runtime, modelId, untilMs, reason) {
    if (!runtime || !modelId) return;
    runtime.excludedUntil.set(modelId, untilMs);
    if (runtime.activeModelId === modelId) {
      runtime.activeModelId = null;
    }
    runtime.lastSwitchReason = reason || "excluded";
    runtime.lastSwitchAt = Date.now();
  }

  function activateModel(runtime, modelId, reason) {
    if (!runtime || !modelId) return;
    runtime.activeModelId = modelId;
    if (reason) runtime.lastSwitchReason = reason;
    runtime.lastSwitchAt = Date.now();
  }

  function serializeRuntime(runtime) {
    sanitizeRuntimeModels(runtime);
    return {
      activeModelId: runtime.activeModelId,
      lastSwitchReason: runtime.lastSwitchReason,
      lastSwitchAt: runtime.lastSwitchAt,
      excludedUntil: Object.fromEntries(runtime.excludedUntil.entries()),
      unavailableModels: runtime.unavailableModels || {},
      geminiHalt: runtime.geminiHalt || { active: false },
      sendPauseUntil: typeof runtime.sendPauseUntil === "number" ? runtime.sendPauseUntil : 0,
      listCache: runtime.listCache,
      apiKeyFingerprint: runtime.apiKeyFingerprint || null
    };
  }

  function summarizeModelBlocks(runtime, nowMs) {
    const now = typeof nowMs === "number" ? nowMs : Date.now();
    const blocks = [];
    for (const id of candidateIdsInOrder()) {
      if (isModelPermanentlyUnavailable(runtime, id)) {
        const row = runtime.unavailableModels[id];
        blocks.push({ id, kind: "unavailable", reason: row.reason || "unavailable" });
      } else if (isModelExcluded(runtime, id, now)) {
        const until = runtime.excludedUntil.get(id);
        blocks.push({ id, kind: "excluded_until", until: typeof until === "number" ? until : null });
      }
    }
    return blocks;
  }

  /**
   * 候補が消える段階の要約（キー・字幕なし）
   * @param {object} listFetch { ok, rawCount, intersectionIds, apiVersion, pageCount }
   */
  function buildCandidatePipelineReport(runtime, listFetch) {
    const allowlist = candidateIdsInOrder();
    const intersection = listFetch && Array.isArray(listFetch.intersectionIds)
      ? listFetch.intersectionIds
      : getEligibleIdsFromRuntime(runtime);
    const now = Date.now();
    const pickable = intersection.filter((id) => !isModelBlocked(runtime, id, now));
    const halt = runtime && runtime.geminiHalt ? runtime.geminiHalt : null;
    let phase = "unknown";
    if (listFetch && listFetch.ok === false) phase = "list_failed";
    else if (!intersection.length) phase = "empty_intersection";
    else if (!pickable.length) phase = "all_blocked";
    else if (runtime && runtime.activeModelId && pickable.includes(runtime.activeModelId)) {
      phase = "active_selected";
    } else if (pickable.length) phase = "pickable";
    return {
      allowlistIds: allowlist,
      listOk: !!(listFetch && listFetch.ok),
      listRawCount: listFetch && typeof listFetch.rawCount === "number" ? listFetch.rawCount : null,
      listPageCount: listFetch && typeof listFetch.pageCount === "number" ? listFetch.pageCount : null,
      apiVersion: listFetch && listFetch.apiVersion ? listFetch.apiVersion : null,
      intersectionIds: intersection,
      pickableIds: pickable,
      blocks: summarizeModelBlocks(runtime, now),
      haltActive: !!(halt && halt.active),
      haltReason: halt && halt.reason ? halt.reason : null,
      haltDetail: halt && halt.detail ? halt.detail : null,
      activeModelId: runtime && runtime.activeModelId ? runtime.activeModelId : null,
      phase
    };
  }

  function formatPipelineReportShort(report) {
    if (!report || typeof report !== "object") return "";
    const parts = [
      `許可=${(report.allowlistIds || []).join(",")}`,
      report.listRawCount != null ? `一覧=${report.listRawCount}件` : null,
      report.listPageCount != null && report.listPageCount > 1 ? `頁=${report.listPageCount}` : null,
      `積集合=${(report.intersectionIds || []).length}`,
      `選択可=${(report.pickableIds || []).join(",") || "なし"}`
    ];
    if (report.haltActive) {
      parts.push(`halt=${report.haltReason || "?"}${report.haltDetail ? `/${report.haltDetail}` : ""}`);
    }
    const blocks = report.blocks || [];
    if (blocks.length) {
      parts.push(
        `除外=${blocks.map((b) => `${b.id}:${b.kind}${b.reason ? `(${b.reason})` : ""}`).join("; ")}`
      );
    }
    return parts.filter(Boolean).join(" / ");
  }

  function batchIsContextEvalComparison(lineMeta) {
    const ids = (Array.isArray(lineMeta) ? lineMeta : [])
      .map((row) => row && row.requestId)
      .filter(Boolean);
    if (ids.length === 0) return false;
    return ids.every((id) => /^eval-.+-(off|on)$/.test(String(id)));
  }

  const api = {
    VERIFIED_GEMINI_CANDIDATES,
    DEFAULT_CANDIDATE_ID,
    STORAGE_KEY,
    isAllowlistedModelId,
    candidateIdsInOrder,
    getEligibleIdsFromRuntime,
    isModelPermanentlyUnavailable,
    isModelBlocked,
    markModelUnavailable,
    clearModelUnavailable,
    setGeminiHalt,
    clearGeminiHalt,
    isGeminiHalted,
    isGeminiHaltRecoverableByListRefetch,
    isGeminiHaltRecoverableByReevaluation,
    reevaluateHaltAndPick,
    HALT_DETAIL_EMPTY_CANDIDATE,
    HALT_DETAIL_BLOCK_REEVAL_RECOVERABLE,
    isNoEligibleHaltDetailReevalRecoverable,
    isGeminiHaltRequiresQuotaRecheck,
    fingerprintApiKey,
    resetRuntimeForNewApiCredential,
    HALT_DETAIL_LIST_RECOVERABLE,
    sanitizeRuntimeModels,
    buildModelAttemptOrder,
    intersectAllowlistWithApiModels,
    messageIndicatesFreeTierLimitZero,
    classifyGeminiHttpError,
    enrichClassificationWithRetry,
    parseRetryDelayMsFromDetails,
    parseRetryAfterHeaderMs,
    createGeminiModelRuntime,
    isModelExcluded,
    pickFirstUsableCandidate,
    shouldSetHaltWhenNoGeminiCandidate,
    getActiveModelId,
    excludeModel,
    activateModel,
    serializeRuntime,
    batchIsContextEvalComparison,
    parseErrorBody,
    summarizeModelBlocks,
    buildCandidatePipelineReport,
    formatPipelineReportShort
  };

  root.SpGeminiModelSelector = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
