// South Park AI Translate - Background Service Worker (Manifest V3) v2.2.4
/* eslint-disable no-undef */
if (typeof importScripts === "function") {
  importScripts("gemini_model_selector.js");
  importScripts("gemini_send_pace.js");
  importScripts("gemini_standard_model.js");
  importScripts("translation_revision.js");
  importScripts("character_name_glossary.js");
  importScripts("batch_response_contract.js");
  importScripts("context_translation_plan.js");
  importScripts("deepl_client.js");
} else if (typeof require === "function") {
  globalThis.SpGeminiModelSelector = require("./gemini_model_selector.js");
  globalThis.SpGeminiSendPace = require("./gemini_send_pace.js");
  globalThis.SpGeminiStandardModel = require("./gemini_standard_model.js");
  globalThis.SpTranslationCache = require("./translation_revision.js");
  globalThis.SpCharacterNameGlossary = require("./character_name_glossary.js");
  globalThis.SpBatchResponseContract = require("./batch_response_contract.js");
  globalThis.SpContextTranslationPlan = require("./context_translation_plan.js");
  globalThis.SpDeepLClient = require("./deepl_client.js");
}

const spDeepL =
  typeof SpDeepLClient !== "undefined"
    ? SpDeepLClient
    : typeof require === "function"
      ? require("./deepl_client.js")
      : null;

function getBatchResponseContract() {
  if (typeof SpBatchResponseContract !== "undefined") return SpBatchResponseContract;
  return null;
}
console.log("[SouthPark-AI] Background Service Worker loaded. Version: 2.2.4");

function getSpGeminiSelector() {
  if (typeof SpGeminiModelSelector !== "undefined") return SpGeminiModelSelector;
  try {
    return require("./gemini_model_selector.js");
  } catch (_e) {
    return null;
  }
}

const spModelSel = getSpGeminiSelector();

function getSpSendPace() {
  if (typeof SpGeminiSendPace !== "undefined") return SpGeminiSendPace;
  try {
    return require("./gemini_send_pace.js");
  } catch (_e) {
    return null;
  }
}

const spSendPace = getSpSendPace();

/** 503 等 server_error の一時除外時間（ms）。過負荷は短時間で回復し得るため 60〜120 秒に収める */
const SERVER_ERROR_EXCLUDE_MS = 90 * 1000;

async function waitForGeminiSendPause(job) {
  if (!spSendPace) return;
  let remain = spSendPace.pauseRemainingMs(geminiRuntime);
  while (remain > 0) {
    job?.assertActive?.();
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, remain)));
    remain = spSendPace.pauseRemainingMs(geminiRuntime);
  }
}

let geminiRuntime = spModelSel ? spModelSel.createGeminiModelRuntime() : { activeModelId: null, excludedUntil: new Map() };
let geminiModelOpsChain = Promise.resolve();
let geminiListExploreInFlight = null;

function getGeminiStandardModelId() {
  if (spModelSel) {
    const id = spModelSel.getActiveModelId(geminiRuntime);
    if (id) return id;
    return null;
  }
  if (typeof SpGeminiStandardModel !== "undefined" && SpGeminiStandardModel.getDefaultCandidateId) {
    return SpGeminiStandardModel.getDefaultCandidateId();
  }
  return "gemini-flash-latest";
}

function resolveBatchModelName(request) {
  const engine = request && request.engine ? request.engine : "";
  if (engine === "gemini") {
    const snap = request && request.modelName ? String(request.modelName) : "";
    return snap || getGeminiStandardModelId();
  }
  return (request && request.modelName) || "";
}

function getGeminiModelStatusSnapshot() {
  const active = getGeminiStandardModelId();
  return {
    activeModelId: active,
    lastSwitchReason: geminiRuntime.lastSwitchReason || null,
    lastSwitchAt: geminiRuntime.lastSwitchAt || null,
    geminiHalt: geminiRuntime.geminiHalt || null,
    sendPauseUntil: geminiRuntime.sendPauseUntil || 0,
    unavailableModels: geminiRuntime.unavailableModels || {},
    eligibleIds: spModelSel ? spModelSel.getEligibleIdsFromRuntime(geminiRuntime) : [],
    candidates: spModelSel ? spModelSel.candidateIdsInOrder() : [],
    verified: spModelSel ? spModelSel.VERIFIED_GEMINI_CANDIDATES : []
  };
}

function makeNoEligibleGeminiError(detail) {
  const err = new Error(
    detail || "許可リストと一覧の共通候補がありません。字幕翻訳を停止します（原文表示）。"
  );
  err.geminiErrorKind = "no_eligible_model";
  err.isRetryable = false;
  err.failureStage = "model_gate";
  return err;
}

async function reconcileGeminiRuntimeForApiKey(apiKey) {
  if (!spModelSel || !apiKey) return;
  const fp = spModelSel.fingerprintApiKey(apiKey);
  if (
    fp &&
    geminiRuntime.apiKeyFingerprint &&
    geminiRuntime.apiKeyFingerprint !== fp
  ) {
    spModelSel.resetRuntimeForNewApiCredential(geminiRuntime);
  }
  if (fp) geminiRuntime.apiKeyFingerprint = fp;
  await persistGeminiRuntime();
}

async function prepareGeminiTranslationGate(apiKey, snapshotModel) {
  if (!spModelSel) return { ok: true, modelId: getGeminiStandardModelId() };
  await reconcileGeminiRuntimeForApiKey(apiKey);
  spModelSel.sanitizeRuntimeModels(geminiRuntime);
  if (
    spModelSel.isGeminiHalted(geminiRuntime) &&
    (spModelSel.isGeminiHaltRecoverableByListRefetch(geminiRuntime) ||
      spModelSel.isGeminiHaltRecoverableByReevaluation(geminiRuntime))
  ) {
    if (spModelSel.isGeminiHaltRecoverableByListRefetch(geminiRuntime)) {
      await ensureGeminiActiveFromList(apiKey, { forceListRefetch: true });
    } else if (
      geminiRuntime.listCache &&
      Array.isArray(geminiRuntime.listCache.availableIds) &&
      geminiRuntime.listCache.availableIds.length > 0
    ) {
      spModelSel.reevaluateHaltAndPick(
        geminiRuntime,
        geminiRuntime.listCache.availableIds,
        Date.now()
      );
      await persistGeminiRuntime();
    } else {
      await ensureGeminiActiveFromList(apiKey, { forceListRefetch: true });
    }
  } else if (
    spModelSel.isGeminiHalted(geminiRuntime) &&
    !spModelSel.isGeminiHaltRecoverableByListRefetch(geminiRuntime)
  ) {
    throw makeNoEligibleGeminiError(
      geminiRuntime.geminiHalt && geminiRuntime.geminiHalt.detail
        ? String(geminiRuntime.geminiHalt.detail)
        : null
    );
  }
  await ensureGeminiActiveFromList(apiKey);
  const modelId = spModelSel.getActiveModelId(geminiRuntime);
  if (!modelId) {
    spModelSel.setGeminiHalt(geminiRuntime, "no_eligible_model", "eligible_empty");
    await persistGeminiRuntime();
    throw makeNoEligibleGeminiError();
  }
  if (snapshotModel && !spModelSel.isAllowlistedModelId(snapshotModel)) {
    spModelSel.sanitizeRuntimeModels(geminiRuntime);
  }
  return { ok: true, modelId };
}

async function withGeminiModelOps(fn) {
  const run = geminiModelOpsChain.then(() => fn());
  geminiModelOpsChain = run.catch(() => {});
  return run;
}

async function persistGeminiRuntime() {
  if (!spModelSel || typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
  const payload = spModelSel.serializeRuntime(geminiRuntime);
  payload.updatedAt = Date.now();
  try {
    await chrome.storage.local.set({ [spModelSel.STORAGE_KEY]: payload });
  } catch (_e) {
    // ignore persistence errors
  }
}

async function hydrateGeminiRuntimeFromStorage() {
  if (!spModelSel || typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
  try {
    const data = await chrome.storage.local.get(spModelSel.STORAGE_KEY);
    const row = data && data[spModelSel.STORAGE_KEY];
    if (row && typeof row === "object") {
      geminiRuntime = spModelSel.createGeminiModelRuntime(row);
      spModelSel.sanitizeRuntimeModels(geminiRuntime);
    }
  } catch (_e) {
    // keep in-memory defaults
  }
}

if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onInstalled) {
  hydrateGeminiRuntimeFromStorage();
}

// 同一リクエストの実行中重複抑止（In-flight Request Deduplication）
const inFlightRequests = new Map(); // key -> Promise
const MAX_IN_FLIGHT_CACHE = 100;

function getBatchDedupeKey(request) {
  const texts = request.texts || [];
  const model = resolveBatchModelName(request);
  const engine = request.engine || "";
  const style = request.style || "";
  const revision = request.translationRevision != null
    ? String(request.translationRevision)
    : (typeof SpTranslationCache !== "undefined" ? String(SpTranslationCache.TRANSLATION_REVISION) : "");
  let metaPart = "";
  if (Array.isArray(request.lineMeta)) {
    metaPart = request.lineMeta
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
  if (request.contextTranslationEnabled === true) {
    const plan = typeof SpContextTranslationPlan !== "undefined" ? SpContextTranslationPlan : null;
    const fps = Array.isArray(request.contextFingerprints) ? request.contextFingerprints : [];
    ctxPart = plan && plan.buildContextAwareDedupeSuffix
      ? plan.buildContextAwareDedupeSuffix(fps)
      : `:ctx:${fps.join("\u0004")}`;
  }
  return `r${revision}:${engine}:${model}:${style}:${metaPart}:${texts.join("\u0001")}${ctxPart}`;
}

const SIMPLE_TRANSLATION_DIRECTIVE = `自然で簡潔な日本語字幕に翻訳してください。
原文の意味、冗談、罵倒、怒りの強さを保ってください。
原文や文脈にない呼びかけ・主語・罵倒・台詞を足さない。比喩や場面説明を原文にない情報で膨らませない。
不必要な一人称や、原文から判断できない強い人物口調を付け足さないでください。
キャラクター別口調・一人称の付け替えは行わないでください。
呼びかけの人名（Stan 等）は相手への名前であり、話者自身の一人称ではない。原文にない人物名を訳文に追加しない。
改行は折り返しの可能性がある。改行・句点の数だけで複数話者とみなさない。同一cueで行頭に話者区切り（- 等）が付いた複数行、または話者タグが複数ある場合は訳文もその区切りと順序を保ち、各行を改行で区切る。勝手に結合・分割しない。行頭ハイフンから話者や性別を推測しない。`;

const MULTI_UTTERANCE_TRANSLATION_RULE = `改行は折り返しの可能性がある。改行・句点の数だけで複数話者とみなさない。同一cueで行頭に話者区切り（- 等）が付いた複数行、または話者タグが複数ある場合は訳文もその区切りと順序を保ち、各行を改行で区切る。勝手に結合・分割しない。行頭ハイフンから話者や性別を推測しない。`;

const SLANG_TRANSLATION_NOTE = `【スラング（単語固定訳にしない。発話全体の意味・役割を優先）】
dude：カタカナ誤音写（「ダード」等）は使わない。呼びかけ・感嘆・普通名詞を区別し、前後の文脈と口調に合わせて自然な日本語に意訳する（「デュード」「相棒」「お前」「なあ」「よう」「やつ」等へ一律固定しない。意図的に「デュード」を残すことも可）。dude から話者・相手の人物を推定しない。
スラングは皮肉・驚き・親しみ・罵倒の機能を保つ。原文にない罵倒や攻撃性を足さない。強い表現を一律に無害化もしない。`;

const VOCAL_STAGE_TRANSLATION_NOTE = `【発声・場面説明（角括弧・mumbles 等）】
[Kenny mumbles]、[gasps]、muffled speech 等は発声・演出説明であり、単独の台詞ではない。
角括弧「名前+動作」（Kenny mumbles 等）は話者確定に使わない。口調プロファイルを当てない。
訳文では簡潔な日本語の発声説明にしてよい（例：(もごもご…)、(息を飲む)）。原文にない台詞を足さない。
行頭ハイフンで区切られた複数行では各行を保ち、発声行と台詞行を結合しない。`;

const CONTEXT_REFERENCE_TRANSLATION_NOTE = `【参照文脈の使い方（参照ブロックありのとき）】
参照行は出力に含めない。参照行の話者・口調・一人称を対象行へ持ち込まない。
参照や前後の名前から、対象行の話者を確定しない。参照の呼びかけ名を対象行の一人称根拠にしない。
辞書にない固有名を訳文に足さない。対象原文にない呼びかけ・主語・罵倒・台詞を足さない。
話者不明・複数話者の行では、参照から人物口調を補わない（kotera の D と同旨）。`;

function formatSimpleLineIdBlock(texts, lineMeta) {
  const list = Array.isArray(texts) ? texts : [];
  const meta = Array.isArray(lineMeta) ? lineMeta : [];
  const rows = list.map((text, index) => {
    const id = meta[index] && meta[index].id ? meta[index].id : `line-${index}`;
    return `${index}\tid=${id}`;
  });
  return `【字幕ID対応（出力配列はこのインデックス順・同じ件数）】
${rows.join("\n")}
`;
}

function classifyError(err) {
  const msg = err?.message || String(err || "");
  let status = err?.status || 500;

  const statusMatch = msg.match(/\((\d{3})\)/) || msg.match(/HTTP\s*(\d{3})/i) || msg.match(/"code":\s*(\d{3})/);
  if (statusMatch) {
    status = parseInt(statusMatch[1], 10);
  }

  // 4xx系（429以外: 400, 401, 403, 404等）や認証エラーは再試行不可
  const lowerMsg = msg.toLowerCase();
  const is4xxClientError = status >= 400 && status < 500 && status !== 429;
  const isFatalMessage = lowerMsg.includes("api_key_invalid") ||
                         lowerMsg.includes("invalid api key") ||
                         lowerMsg.includes("api key invalid") ||
                         lowerMsg.includes("authentication failure") ||
                         msg.includes("認証に失敗しました") ||
                         msg.includes("APIキーが無効です") ||
                         msg.includes("設定されていません");

  let isRetryable = !is4xxClientError && !isFatalMessage;
  if (err?.failureStage === "gemini_keyed_parse" || err?.parseReason) {
    isRetryable = false;
  } else if (
    msg.includes("翻訳件数不一致") ||
    msg.includes("翻訳データの解析に失敗") ||
    msg.includes("件目が空または無効")
  ) {
    isRetryable = true;
  }
  if (err?.isRetryable === true) isRetryable = true;
  if (err?.isRetryable === false) isRetryable = false;

  let geminiErrorKind = err?.geminiErrorKind || null;
  if (!geminiErrorKind && spModelSel) {
    const cls = spModelSel.classifyGeminiHttpError(status, msg);
    geminiErrorKind = cls.kind;
    if (cls.kind === "daily_quota" || cls.kind === "shared_quota" || cls.stopAllCandidates) {
      isRetryable = false;
    }
  }
  if (
    geminiErrorKind === "daily_quota" ||
    geminiErrorKind === "free_tier_limit_zero" ||
    geminiErrorKind === "shared_quota" ||
    geminiErrorKind === "no_eligible_model" ||
    err?.stopAllCandidates
  ) {
    isRetryable = false;
  }

  const deeplErrorKind = err?.deeplErrorKind || null;
  if (
    deeplErrorKind === "deepl_auth" ||
    deeplErrorKind === "deepl_quota" ||
    deeplErrorKind === "deepl_client" ||
    deeplErrorKind === "deepl_bad_request"
  ) {
    isRetryable = false;
  }

  return {
    status,
    isRetryable,
    message: msg,
    geminiErrorKind,
    deeplErrorKind,
    retryAfterMs: err?.retryAfterMs ?? null,
    quotaRetryAt: err?.quotaRetryAt ?? null
  };
}

function buildBatchErrorResponse(err) {
  const classified = classifyError(err);
  return {
    success: false,
    error: classified.message,
    message: classified.message,
    status: classified.status,
    isRetryable: classified.isRetryable,
    geminiErrorKind: classified.geminiErrorKind || err?.geminiErrorKind || null,
    deeplErrorKind: classified.deeplErrorKind || err?.deeplErrorKind || null,
    retryAfterMs: err?.retryAfterMs ?? classified.retryAfterMs ?? null,
    quotaRetryAt: err?.quotaRetryAt ?? classified.quotaRetryAt ?? null,
    geminiSendPauseUntil: typeof geminiRuntime.sendPauseUntil === "number"
      ? geminiRuntime.sendPauseUntil
      : (err?.geminiSendPauseUntil ?? null),
    failureStage: err?.failureStage || "translate_batch",
    activeModelId: err?.usedModel || getGeminiStandardModelId(),
    modelSwitchReason: geminiRuntime.lastSwitchReason || null,
    requestedModel: err?.requestedModel || null,
    attemptedModelId: err?.attemptedModelId || null,
    httpSucceeded: err?.httpSucceeded === true,
    responseKind: err?.responseKind || null,
    parseReason: err?.parseReason || null,
    rowIssue: err?.rowIssue || null,
    geminiModelsAttempted: Array.isArray(err?.geminiModelsAttempted) ? err.geminiModelsAttempted : null,
    geminiHttpSendCount: typeof err?.geminiHttpSendCount === "number" ? err.geminiHttpSendCount : null
  };
}

chrome.runtime.onInstalled.addListener(() => {
  console.log("[SouthPark-AI] Extension installed / updated to v2.2.4.");
});

// メッセージディスパッチャー
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === "TEST_API_KEY") {
    handleTestApiKey(request)
      .then(res => sendResponse({ success: true, ...res }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.type === "FETCH_GEMINI_MODELS") {
    fetchAvailableGeminiModels(request.apiKey)
      .then(models => sendResponse({ success: true, models }))
      .catch(err => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (request.type === "GET_GEMINI_MODEL_STATUS") {
    sendResponse({ success: true, ...getGeminiModelStatusSnapshot() });
    return false;
  }

  if (request.type === "TRANSLATE_BATCH") {
    if (
      request.engine === "gemini" &&
      spModelSel &&
      spModelSel.isGeminiHalted(geminiRuntime) &&
      !spModelSel.isGeminiHaltRecoverableByListRefetch(geminiRuntime)
    ) {
      sendResponse(buildBatchErrorResponse(makeNoEligibleGeminiError()));
      return false;
    }
    const dedupeKey = getBatchDedupeKey(request);

    // 同一リクエストが既に実行中ならそのPromiseを共有
    if (inFlightRequests.has(dedupeKey)) {
      inFlightRequests.get(dedupeKey)
        .then(res => sendResponse({ success: true, ...res }))
        .catch(err => {
          sendResponse(buildBatchErrorResponse(err));
        });
      return true;
    }

    // 新規実行
    const executionPromise = handleTranslateBatch(request);

    // Mapが過大にならないよう最大上限で古いものを整理
    if (inFlightRequests.size > MAX_IN_FLIGHT_CACHE) {
      const firstKey = inFlightRequests.keys().next().value;
      inFlightRequests.delete(firstKey);
    }
    inFlightRequests.set(dedupeKey, executionPromise);

    executionPromise
      .then(res => sendResponse({ success: true, ...res }))
      .catch(err => {
        console.error("[SouthPark-AI] Translate Batch Fatal Error:", err);
        sendResponse(buildBatchErrorResponse(err));
      })
      .finally(() => {
        inFlightRequests.delete(dedupeKey);
      });
    return true;
  }
});

/**
 * Gemini モデル一覧 API（探索用。generateContent は送らない）
 */
async function fetchGeminiModelsListRaw(apiKey) {
  if (!apiKey) throw new Error("Gemini APIキーが入力されていません。");
  const versions = ["v1beta", "v1"];
  let lastError = null;
  for (const ver of versions) {
    try {
      const models = [];
      let pageToken = "";
      let pageCount = 0;
      do {
        let url =
          `https://generativelanguage.googleapis.com/${ver}/models?key=${encodeURIComponent(apiKey)}&pageSize=100`;
        if (pageToken) {
          url += `&pageToken=${encodeURIComponent(pageToken)}`;
        }
        const res = await fetch(url);
        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          throw new Error(errJson.error?.message || `HTTP ${res.status}`);
        }
        const data = await res.json();
        if (data.models && Array.isArray(data.models)) {
          models.push(...data.models);
          pageCount++;
        }
        pageToken = typeof data.nextPageToken === "string" ? data.nextPageToken : "";
      } while (pageToken);
      if (models.length > 0) {
        return { apiVersion: ver, models, pageCount };
      }
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`モデル一覧の取得に失敗しました: ${lastError?.message || "不明なエラー"}`);
}

/**
 * 許可リスト ∩ 一覧（generateContent）のみ返す。許可リスト順。
 */
async function fetchAvailableGeminiModels(apiKey) {
  const listed = await fetchGeminiModelsListRaw(apiKey);
  if (!spModelSel) {
    return (listed.models || []).map((m) => ({
      id: (m.name || "").replace(/^models\//, ""),
      displayName: m.displayName || m.name,
      apiVersion: listed.apiVersion
    }));
  }
  const ids = spModelSel.intersectAllowlistWithApiModels(listed.models);
  geminiRuntime.listCache = { at: Date.now(), availableIds: ids, apiVersion: listed.apiVersion };
  await persistGeminiRuntime();
  return ids.map((id) => {
    const src = (listed.models || []).find((m) => (m.name || "").replace(/^models\//, "") === id);
    return {
      id,
      displayName: (src && src.displayName) || id,
      apiVersion: listed.apiVersion
    };
  });
}

/**
 * 一覧取得に失敗しても、稼働中のモデルは維持する。
 */
async function ensureGeminiActiveFromList(apiKey, options) {
  if (!spModelSel) return getGeminiStandardModelId();
  const opts = options || {};
  const forceListRefetch = opts.forceListRefetch === true;
  return withGeminiModelOps(async () => {
    spModelSel.sanitizeRuntimeModels(geminiRuntime);
    const haltBlocks =
      spModelSel.isGeminiHalted(geminiRuntime) &&
      !spModelSel.isGeminiHaltRecoverableByListRefetch(geminiRuntime) &&
      !spModelSel.isGeminiHaltRecoverableByReevaluation(geminiRuntime);
    if (haltBlocks && !forceListRefetch) {
      return null;
    }
    const now = Date.now();
    const hasList =
      !forceListRefetch &&
      geminiRuntime.listCache &&
      Array.isArray(geminiRuntime.listCache.availableIds);
    if (hasList) {
      const reeval = spModelSel.reevaluateHaltAndPick(
        geminiRuntime,
        geminiRuntime.listCache.availableIds,
        now
      );
      if (reeval) {
        await persistGeminiRuntime();
        return reeval;
      }
      if (!spModelSel.isGeminiHalted(geminiRuntime)) {
        const current = spModelSel.getActiveModelId(geminiRuntime, now);
        if (current) {
          await persistGeminiRuntime();
          return current;
        }
      }
    }
    const runList = async () => {
      try {
        const listed = await fetchGeminiModelsListRaw(apiKey);
        const ids = spModelSel.intersectAllowlistWithApiModels(listed.models);
        geminiRuntime.listCache = { at: Date.now(), availableIds: ids, apiVersion: listed.apiVersion };
        const picked = spModelSel.reevaluateHaltAndPick(geminiRuntime, ids, now);
        await persistGeminiRuntime();
        return picked;
      } catch (e) {
        console.warn("[SouthPark-AI] Model list fetch failed; keeping active candidate:", e.message);
      }
      const fallback = spModelSel.getActiveModelId(geminiRuntime, now);
      if (fallback) {
        spModelSel.activateModel(geminiRuntime, fallback, "list_fallback");
        await persistGeminiRuntime();
      }
      return fallback;
    };
    if (geminiListExploreInFlight) {
      return geminiListExploreInFlight;
    }
    geminiListExploreInFlight = runList().finally(() => {
      geminiListExploreInFlight = null;
    });
    return geminiListExploreInFlight;
  });
}

/**
 * APIキーの疎通確認
 */
async function handleTestApiKey({ engine, apiKey, apiType }) {
  if (engine === "gemini") {
    if (!apiKey) throw new Error("Gemini APIキーが入力されていません。");

    await reconcileGeminiRuntimeForApiKey(apiKey);
    if (
      spModelSel &&
      spModelSel.isGeminiHalted(geminiRuntime) &&
      spModelSel.isGeminiHaltRecoverableByListRefetch(geminiRuntime)
    ) {
      await ensureGeminiActiveFromList(apiKey, { forceListRefetch: true });
    }

    let listFetch = { ok: false, rawCount: 0, intersectionIds: [], apiVersion: null, pageCount: 0 };
    try {
      const listed = await fetchGeminiModelsListRaw(apiKey);
      listFetch.ok = true;
      listFetch.rawCount = (listed.models || []).length;
      listFetch.apiVersion = listed.apiVersion || null;
      listFetch.pageCount = listed.pageCount || 1;
      listFetch.intersectionIds = spModelSel
        ? spModelSel.intersectAllowlistWithApiModels(listed.models)
        : [];
      geminiRuntime.listCache = {
        at: Date.now(),
        availableIds: listFetch.intersectionIds,
        apiVersion: listFetch.apiVersion
      };
      if (spModelSel && listFetch.intersectionIds.length > 0) {
        spModelSel.reevaluateHaltAndPick(geminiRuntime, listFetch.intersectionIds, Date.now());
      }
      await persistGeminiRuntime();
    } catch (e) {
      throw new Error(`【一覧取得失敗】${e.message}`);
    }

    const report = spModelSel
      ? spModelSel.buildCandidatePipelineReport(geminiRuntime, listFetch)
      : null;

    if (!listFetch.intersectionIds.length) {
      const detail = report && spModelSel ? spModelSel.formatPipelineReportShort(report) : "";
      throw new Error(
        `【一覧取得成功・利用可能候補なし】許可リストと一覧 API の積集合が空です。${detail}`
      );
    }

    const model =
      geminiRuntime.activeModelId || (await ensureGeminiActiveFromList(apiKey));
    if (!model) {
      const detail = report && spModelSel ? spModelSel.formatPipelineReportShort(report) : "";
      throw new Error(
        `【一覧取得成功・翻訳モデル未選択】generateContent 対応候補はありますが、停止・除外のため選択できません。${detail}`
      );
    }

    const switchNote = geminiRuntime.lastSwitchReason ? `（理由: ${geminiRuntime.lastSwitchReason}）` : "";
    return {
      message: `【接続成功・モデル選択済み（翻訳生成は未確認）】${model}${switchNote}`,
      activeModel: model,
      availableModels: listFetch.intersectionIds,
      candidateReport: report
    };
  } else if (engine === "deepl") {
    if (!spDeepL) throw new Error("DeepL クライアントが利用できません。");
    const authKey = spDeepL.resolveDeepLAuthKeyOrThrow(apiKey);
    const url = spDeepL.buildDeepLUsageUrl(apiType);
    const headers = spDeepL.buildDeepLAuthorizationHeader(authKey);
    const response = await fetch(url, { method: "GET", headers });
    if (!response.ok) {
      let detail = null;
      try {
        detail = await response.json();
      } catch (_e) {
        detail = null;
      }
      throw spDeepL.createDeepLHttpError(response.status, detail);
    }
    const data = await response.json();
    return {
      message: spDeepL.formatDeepLUsageMessage(data, apiType)
    };
  }
  throw new Error("未知の翻訳エンジンです。");
}

/**
 * 一括翻訳処理
 */
function buildDiagLines(texts, lineMeta, style, engine) {
  const list = Array.isArray(texts) ? texts : [];
  const applied = speechProfileApplies(engine, style);
  if (!applied) {
    return list.map((_, index) => ({
      index,
      profileApplied: false,
      engine: engine || null,
      style: style || null
    }));
  }
  return alignLineMeta(list, lineMeta).map((line) => ({
    index: line.index,
    id: line.id,
    speaker: line.speaker,
    priority: line.priority,
    firstPerson: line.firstPerson || "省略",
    profileApplied: true,
    engine: "gemini",
    style: style || null,
    directive: line.explicit || (line.priority === "neutral"
      ? NEUTRAL_LINE_NOTE
      : "確認済みプロファイル。固有指定はない。")
  }));
}

function createTranslationJobControl(request) {
  const fallbackMs = 120000;
  const jobDeadlineMs = typeof request.jobDeadlineMs === "number" && request.jobDeadlineMs > 0
    ? request.jobDeadlineMs
    : fallbackMs;
  const startedAt = Date.now();
  const deadlineAt = startedAt + jobDeadlineMs;
  const abortController = new AbortController();
  const abortTimer = setTimeout(() => {
    abortController.abort();
  }, jobDeadlineMs);
  if (abortTimer && typeof abortTimer.unref === "function") {
    abortTimer.unref();
  }
  return {
    abortSignal: abortController.signal,
    deadlineAt,
    requestedModel: request.modelName || null,
    dispose() {
      clearTimeout(abortTimer);
    },
    assertActive() {
      if (abortController.signal.aborted || Date.now() >= deadlineAt) {
        const err = new Error("Translation job deadline exceeded");
        err.isRetryable = false;
        throw err;
      }
    }
  };
}

async function handleTranslateBatch(request) {
  const {
    engine,
    apiKey,
    apiType,
    texts,
    style,
    targetLang,
    modelName,
    lineMeta,
    contextPackets,
    contextTranslationEnabled,
    diag
  } = request;
  if (!texts || texts.length === 0) return { translationsKeyed: [] };

  const deeplModelToken = apiType === "pro" ? "deepl-pro" : "deepl-free";
  const requestedModel = engine === "gemini"
    ? (modelName || getGeminiStandardModelId())
    : (typeof modelName === "string" && modelName.trim() ? modelName.trim() : deeplModelToken);

  const job = createTranslationJobControl(request);
  try {
    job.assertActive();
    if (engine === "gemini") {
      const gate = await prepareGeminiTranslationGate(apiKey, requestedModel);
      if (!gate.ok) throw makeNoEligibleGeminiError();
      await waitForGeminiSendPause(job);
      const result = await translateWithGemini(
        texts,
        apiKey,
        style,
        targetLang,
        requestedModel,
        lineMeta,
        contextTranslationEnabled === true ? contextPackets : null,
        job
      );
      if (diag === true) result.diagLines = buildDiagLines(texts, lineMeta, style, "gemini");
      result.requestedModel = requestedModel;
      result.activeModelId = result.usedModel || getGeminiStandardModelId();
      result.modelSwitchReason = geminiRuntime.lastSwitchReason || null;
      return result;
    }
    const contract = getBatchResponseContract();
    const requestIds = (lineMeta || []).map((row) => row && row.requestId).filter(Boolean);
    if (requestIds.length !== texts.length) {
      throw new Error("requestId が不足しています");
    }
    const positional = await translateWithDeepL(texts, apiKey, apiType, targetLang, job);
    if (!contract) {
      throw new Error("batch response contract unavailable");
    }
    const wrapped = contract.wrapPositionalTranslationsAsKeyed(requestIds, positional);
    if (!wrapped.ok) {
      const err = new Error(`DeepL応答検証失敗: ${wrapped.reason || "unknown"}`);
      err.isRetryable = true;
      throw err;
    }
    const result = {
      translationsKeyed: wrapped.rows,
      usedModel: deeplModelToken,
      requestedModel
    };
    if (diag === true) result.diagLines = buildDiagLines(texts, lineMeta, style, "deepl");
    return result;
  } finally {
    job.dispose();
  }
}

// 確認済み話者だけの口調表。性別ラベルでは語尾を強制しない。
// 表に無い名前は中立。本文中の人名からは引かない。
const SPEECH_PROFILES = {
  Cartman: {
    firstPerson: "おいら",
    politeness: "くだけ",
    casualness: "強い",
    tendency: "中立",
    explicit: "一人称は「おいら」だけ。あたし、私、俺、オレは使わない。語尾の見本は「だぜ」「じゃねえよ」で、毎文には付けない。"
  },
  Stan: {
    firstPerson: "オレ",
    politeness: "くだけ",
    casualness: "普通",
    tendency: "中立",
    explicit: null
  },
  Kyle: {
    firstPerson: "僕",
    politeness: "くだけ",
    casualness: "普通",
    tendency: "中立",
    explicit: "基本の一人称は「僕」。怒っても「オレ」へ変えない。"
  },
  Kenny: {
    firstPerson: null,
    politeness: "くだけ",
    casualness: "強い",
    tendency: "中立",
    explicit: "字幕の内容は訳す。一人称の指定はないので、省略できるときは省略する。"
  },
  Butters: {
    firstPerson: "ぼく",
    politeness: "やわらか",
    casualness: "弱い",
    tendency: "中立",
    explicit: "見本の「なんだもん」「だよぅ」は毎回付けない。"
  },
  Randy: {
    firstPerson: "俺",
    politeness: "くだけ",
    casualness: "強い",
    tendency: "中立",
    explicit: "ハイテンションでも一人称は「俺」のまま。"
  },
  Garrison: {
    firstPerson: "私",
    politeness: "普通",
    casualness: "普通",
    tendency: "中立",
    explicit: "皮肉は可。見本の語尾を毎文には使わない。"
  },
  Sharon: {
    firstPerson: "私",
    politeness: "普通",
    casualness: "普通",
    tendency: "中立",
    explicit: "一人称は「私」。怒っても変えない。「だわ」「かしら」は乱用しない。"
  },
  Sheila: {
    firstPerson: "私",
    politeness: "強い",
    casualness: "弱い",
    tendency: "中立",
    explicit: "一人称は「私」。語尾の見本を毎文には付けない。"
  },
  Liane: {
    firstPerson: "私",
    politeness: "やわらか",
    casualness: "弱い",
    tendency: "中立",
    explicit: "息子への呼びかけに「ママ」を使える。一人称の基本は「私」。"
  },
  Wendy: {
    firstPerson: "あたし",
    politeness: "普通",
    casualness: "ひかえめ",
    tendency: "中立",
    explicit: "一人称は「あたし」。怒っても「オレ」「俺」にしない。「だわ」「かしら」は乱用しない。"
  }
};

const KOTERA_PURPOSE = `A. 翻訳の目的
日本版に近い人物の口調を保ちつつ、原文の意味を正確に伝える自然で読みやすい日本語字幕にする。
短い会話・よいテンポ。冗談・罵倒・怒り・くだけた強さは落とさない（小寺陽子節の意訳感を参考にするが、公式台本の全文再現を保証しない）。
話者不明・複数話者の行では人物口調の再現（A・C）より D の話者不明ルールを優先する。`;

const KOTERA_ACCURACY = `B. 正確さ
否定・疑問・提案・条件・主語・目的語を取り違えない。原文にない説明やジョーク、呼びかけ（「おい」「ねえ」等の相手呼び）、主語、罵倒、台詞を足さない。
比喩・理由・場面設定を原文にない情報で膨らませない。要約しすぎて別のジョークやセリフに作り変えない。
皮肉・罵倒・性的表現などを勝手に穏当化しない。意訳は意味と笑いの機能を保つ範囲にする。
自然な日本語になる場合、不要な代名詞は省略してよい。
罵倒・スラングはリズムの良い日本語の生きた表現へ意訳してよい（直訳の「くそ」一句に寄せないだけ）。

${SLANG_TRANSLATION_NOTE}`;

const nameGlossaryApi = typeof SpCharacterNameGlossary !== "undefined" ? SpCharacterNameGlossary : null;
const PROPER_NOUN_GLOSSARY = nameGlossaryApi
  ? nameGlossaryApi.formatCharacterNameGlossaryPrompt()
  : "";

const KOTERA_CHARACTER_VOICE = `C. 人物の口調
確認済み話者の行だけ、下記【口調プロファイル】と行ごとの口調指定を適用する。
話者プレフィックス [名前] がある行はその話者を優先する。訳文に [話者名] は残さない。
本文の人名・I/my/me・Cartman 等の登場だけでは話者を決めない。呼びかけ（相手への名前）と自分の一人称を混同しない。
引用・物まね・他人のセリフの再現は、話者の一人称で行全体を置換しない。怒りや罵倒だけで一人称を変えない。
感情が強くなっても、根拠なく別キャラの一人称・語尾へ変えない。
同一確認済み話者が連続する行だけ、プロファイルの一人称・語尾を揃える（話者不明行は前後から引き継がない）。
カートマン一人称「おいら」は SPEECH_PROFILES / 固有指定どおり（他話者へ広げない）。
確認済み女性話者の行に、根拠なく絶対に男口調（オレ／俺／〜だぜ 等）を当てない。
角括弧の [Kenny mumbles] 等は発声説明であり、Kenny の話者確定根拠にしない（voice／<v>／先頭 [Kenny] ラベルのみ）。`;

const UNKNOWN_SPEAKER_RULES = `D. 話者不明（speaker=不明 / priority=neutral）
B（正確さ）と A（字幕としての自然さ）を適用する。人物プロファイル・キャラ参照見本は当てない（本ルールは行ブロックより優先）。
男性キャラの口調を既定にしない。根拠なく性別・人物像を補わない。一人称は自然に省略可。過度な役柄語尾を付けない。
my/I/me/our や my present 等の所有・発話内容だけから話者の「あたし」「オレ」「僕」を足さない（三人称の描写と話者自身を混同しない）。
中立＝敬語化・無感情化・罵倒や冗談の削除ではない。前後行と同一人物とは限らないので口調を引き継がない。

【向き例（固定訳・正誤判定ではない）】
実視聴で改善方向を確認した例：Stan, you know → スタン、あのね（避：なぁスタン／おいスタン 等の根拠ない男性呼びかけ型）
We should go on a cruise or something. → クルーズにでも行こうよ（避：オレたち、クルーズにでも行こうぜ）
話者未確定の一般例：Hey, Stan. → ねえ、スタン。／スタン、ちょっと（避：おい、スタン。／なぁ、スタン）
So you're all right? → それじゃ、大丈夫なの？／もう大丈夫？（避：おい、大丈夫なの？ 等、原文にない呼びかけ）`;

const KOTERA_OUTPUT_NOTE = `E. 出力契約（kotera）
行ごとの口調指定の添字と翻訳結果の配列インデックスを一致させる。訳文を別の cue へ移さない。
結合・削除・並べ替えは行わない。文脈説明欄を訳文に混ぜない。
${MULTI_UTTERANCE_TRANSLATION_RULE}`;

const KOTERA_SUBTITLE_STYLE = KOTERA_PURPOSE;

const NEUTRAL_LINE_NOTE = "話者不明：字幕スタイルのみ。プロファイルの一人称・呼びかけ・語尾を付けない。";
const MULTI_SPEAKER_LINE_NOTE =
  "複数話者cue：単一人物の口調・一人称を行全体に適用しない。話者不明ルールに準じる。";

function speechProfileApplies(engine, style) {
  return engine === "gemini" && style === "kotera";
}

function resolveSpeechProfile(speaker) {
  const raw = typeof speaker === "string" ? speaker.trim() : "";
  const neutral = {
    speaker: raw || null,
    priority: "neutral",
    firstPerson: null,
    politeness: "普通",
    casualness: "普通",
    tendency: "中立",
    explicit: null
  };
  if (!raw) return neutral;
  const key = Object.keys(SPEECH_PROFILES).find((name) => name.toLowerCase() === raw.toLowerCase());
  if (!key) return neutral;
  const profile = SPEECH_PROFILES[key];
  return {
    speaker: key,
    priority: profile.explicit ? "explicit" : "profile",
    firstPerson: profile.firstPerson,
    politeness: profile.politeness,
    casualness: profile.casualness,
    tendency: profile.tendency,
    explicit: profile.explicit
  };
}

function speakerFromOwnPrefix(text) {
  if (typeof text !== "string") return null;
  const match = text.match(/^\[([^\]\r\n]+)\]\s+/);
  return match ? match[1].trim() : null;
}

function alignLineMeta(texts, lineMeta) {
  const list = Array.isArray(texts) ? texts : [];
  const hasMeta = Array.isArray(lineMeta);
  return list.map((text, index) => {
    const meta = hasMeta ? lineMeta[index] : null;
    let speaker = null;
    let cueId = null;
    let multiSpeaker = false;
    if (hasMeta && meta && typeof meta === "object") {
      if (meta.multiSpeaker === true) multiSpeaker = true;
      if (typeof meta.speaker === "string" && meta.speaker.trim()) speaker = meta.speaker.trim();
      if (typeof meta.id === "string" && meta.id.trim()) cueId = meta.id.trim();
    } else if (!hasMeta) {
      speaker = speakerFromOwnPrefix(text);
    }
    if (multiSpeaker) {
      return {
        index,
        id: cueId || `batch-${index}`,
        idSource: cueId ? "cue" : "batch",
        speaker: null,
        priority: "neutral",
        firstPerson: null,
        politeness: "普通",
        casualness: "普通",
        tendency: "中立",
        explicit: MULTI_SPEAKER_LINE_NOTE,
        multiSpeaker: true
      };
    }
    const profile = resolveSpeechProfile(speaker);
    return {
      index,
      id: cueId || `batch-${index}`,
      idSource: cueId ? "cue" : "batch",
      speaker: profile.speaker,
      priority: profile.priority,
      firstPerson: profile.firstPerson,
      politeness: profile.politeness,
      casualness: profile.casualness,
      tendency: profile.tendency,
      explicit: profile.explicit
    };
  });
}

const PROFILE_GUIDE_HEADER = `【口調プロファイル（確認済み話者の行のみ。未登録キャラを公式準拠と断定しない）】
優先順位：1. キャラクター固有指定 2. 確認済み話者プロファイル 3. 引用・場面で実際の発言者 4. 不明なら D. 話者不明ルール。
話者不明にはプロファイルを当てない。本文・呼びかけの人名は話者ではない（相手名と一人称を混同しない）。`;

function profileGuideRow(name) {
  const profile = SPEECH_PROFILES[name];
  if (!profile) return "";
  const firstPerson = profile.firstPerson || "省略可";
  const note = profile.explicit || "固有指定なし。基本の一人称と丁寧さだけを使う。";
  return `- ${name}: 一人称「${firstPerson}」、丁寧さ「${profile.politeness}」、くだけ「${profile.casualness}」、表現傾向「${profile.tendency}」。${note}`;
}

function lineEligibleForProfileGuide(line) {
  if (!line || line.multiSpeaker) return false;
  if (line.priority !== "profile" && line.priority !== "explicit") return false;
  return typeof line.speaker === "string" && line.speaker.length > 0;
}

function collectSpeakersForProfileGuide(alignedLines) {
  const seen = new Set();
  const speakers = [];
  const list = Array.isArray(alignedLines) ? alignedLines : [];
  for (const line of list) {
    if (!lineEligibleForProfileGuide(line)) continue;
    const name = line.speaker;
    if (seen.has(name)) continue;
    seen.add(name);
    speakers.push(name);
  }
  return speakers;
}

/**
 * @param {string[]|undefined} speakerNames - 省略時は全登録話者（テスト・一覧用）。空配列は口調ガイドなし。
 */
function formatSpeechProfileGuide(speakerNames) {
  let names;
  if (speakerNames === undefined) {
    names = Object.keys(SPEECH_PROFILES);
  } else if (!Array.isArray(speakerNames) || speakerNames.length === 0) {
    return "";
  } else {
    names = [];
    const seen = new Set();
    for (const raw of speakerNames) {
      if (typeof raw !== "string") continue;
      const key = Object.keys(SPEECH_PROFILES).find(
        (name) => name.toLowerCase() === raw.trim().toLowerCase()
      );
      if (!key || seen.has(key)) continue;
      seen.add(key);
      names.push(key);
    }
  }
  if (names.length === 0) return "";
  const rows = names.map(profileGuideRow).filter(Boolean);
  if (rows.length === 0) return "";
  if (Array.isArray(speakerNames)) {
    return `${PROFILE_GUIDE_HEADER}
【本バッチで口調プロファイルを適用する話者】${names.join("、")}
${rows.join("\n")}`;
  }
  return `${PROFILE_GUIDE_HEADER}
${rows.join("\n")}`;
}

function formatSpeechDirectiveBlock(texts, lineMeta) {
  const lines = alignLineMeta(texts, lineMeta);
  const body = lines.map((line) => {
    const firstPerson = line.firstPerson || "省略";
    const note = line.explicit || (line.priority === "neutral"
      ? NEUTRAL_LINE_NOTE
      : "確認済みプロファイル。固有指定はない。");
    const speaker = line.speaker || "不明";
    return `${line.index}\tid=${line.id}\tspeaker=${speaker}\tpriority=${line.priority}\tfirstPerson=${firstPerson}\ttendency=${line.tendency}\t${note}`;
  }).join("\n");
  return `【行ごとの口調指定（添字は翻訳結果の配列と一致。訳文にこの欄を残さない）】
speaker=不明 / priority=neutral の行は、上記話者不明ルールをキャラクター辞書より優先する。
引用や他人の発言の再現は、話者の一人称で行全体を置換しない。
${body}
`;
}

function formatContextReferenceBlock(contextPackets, lineMeta) {
  const packets = Array.isArray(contextPackets) ? contextPackets : [];
  const meta = Array.isArray(lineMeta) ? lineMeta : [];
  const sections = [];
  for (let i = 0; i < packets.length; i++) {
    const pkt = packets[i];
    if (!pkt || !pkt.target) continue;
    const m = meta[i] || {};
    const ctxLines = (pkt.context || []).map((row) => ({
      role: row.role,
      cueId: row.cueId,
      text: row.text
    }));
    const rid = m.requestId || `line-${i}`;
    sections.push(
      `${i}\ttargetRequestId=${rid}\ttargetCueId=${pkt.target.cueId}\n参照のみ:\n${JSON.stringify(ctxLines)}`
    );
  }
  if (sections.length === 0) return "";
  return `【参照文脈（翻訳出力は対象 requestId のみ。文脈 cue の訳文・追加 requestId 禁止）】
${sections.join("\n\n")}
`;
}

function buildTranslationPrompt(systemPrompt, chunkTexts, lineMeta, includeProfiles, includeRequestIds, contextPackets) {
  const texts = Array.isArray(chunkTexts) ? chunkTexts : [];
  const contract = getBatchResponseContract();
  let profileSection = "";
  if (includeProfiles) {
    const aligned = alignLineMeta(texts, lineMeta);
    const speakers = collectSpeakersForProfileGuide(aligned);
    const guide = formatSpeechProfileGuide(speakers);
    if (guide) profileSection = `${guide}\n\n`;
  }
  const directive = includeProfiles ? formatSpeechDirectiveBlock(texts, lineMeta) : "";
  const meta = Array.isArray(lineMeta) ? lineMeta : [];
  const hasRequestIds = meta.length > 0 && meta.every((row) => row && row.requestId);
  let idBlock = "";
  if (includeRequestIds) {
    if (hasRequestIds && contract && contract.formatRequestIdBlock) {
      idBlock = contract.formatRequestIdBlock(texts, lineMeta);
    } else {
      idBlock = formatSimpleLineIdBlock(texts, lineMeta);
    }
  }
  const ctxBlock = formatContextReferenceBlock(contextPackets, lineMeta);
  const ctxRules = ctxBlock ? `\n${CONTEXT_REFERENCE_TRANSLATION_NOTE}\n` : "";
  return `${systemPrompt}
${profileSection}${directive}${ctxBlock}${ctxRules}${idBlock}
【翻訳対象の英語台詞（対象のみ・${texts.length}件。件数は変えない）】:
${JSON.stringify(texts, null, 2)}
`;
}

/**
 * Gemini API による翻訳（小寺陽子・桑原あつし節。口調は確認済み話者のプロファイル）
 */
async function translateWithGemini(texts, apiKey, style = "kotera", targetLang = "JA", modelName = "gemini-flash-latest", lineMeta = null, contextPackets = null, job = null) {
  if (!apiKey) throw new Error("Gemini APIキーが設定されていません。");
  const jobCtl = job || null;

  let styleInstruction = "";
  if (style === "kotera") {
    styleInstruction = `
【kotera：日本版吹替風（翻訳：小寺陽子、監修：クリスチャン・ストームズ、演出：桑原あつしを参考。全セリフの公式準拠を保証しない）】

${KOTERA_PURPOSE}

${KOTERA_ACCURACY}

${KOTERA_CHARACTER_VOICE}

${UNKNOWN_SPEAKER_RULES}

${KOTERA_OUTPUT_NOTE}

${PROPER_NOUN_GLOSSARY}

${VOCAL_STAGE_TRANSLATION_NOTE}
`;
  } else if (style === "simple") {
    styleInstruction = `
【スタイル：シンプル日本語字幕（通常利用）】
${SIMPLE_TRANSLATION_DIRECTIVE}

${SLANG_TRANSLATION_NOTE}

${PROPER_NOUN_GLOSSARY}

${VOCAL_STAGE_TRANSLATION_NOTE}
`;
  } else if (style === "extreme") {
    styleInstruction = `
【スタイル：超過激・無修正ネットスラングモード】
Fワード、Sワード、差別的・性的スラングを一切マイルドにせず、過激な日本語ネットスラングで全力で翻訳してください。話者不明の行は性別で口調を分けない。
`;
  } else {
    styleInstruction = `
【スタイル：直訳・英語学習重視モード】
英語の構文やスラングの意味がそのまま分かるように、忠実に翻訳してください。
`;
  }

  const systemPrompt = `あなたは米アニメ「サウスパーク (South Park)」のプロの日本語翻訳家です。
劇中のフィクション台詞として、英語字幕リストを生き生きとした日本語の台詞に翻訳してください。

${styleInstruction}

【最重要ルール】
- 出力は JSON 配列: [{"requestId":"(入力の requestId と同一)","text":"訳文"}, ...] のみ。
- requestId は入力どおり返す。新規生成・変更・省略はしない。
- 要素の結合や分割は絶対に行わず、入力N件に対して必ず出力N件を返してください。
- 出力はJSON配列のみとし、前後に解説等は含めないでください。
- 参照文脈ブロックの台詞は翻訳しない。出力配列は【翻訳対象】と同じ件数・同じ requestId のみ。`;

  const CHUNK_SIZE = 60;
  const includeProfiles = speechProfileApplies("gemini", style);
  const includeRequestIds = Array.isArray(lineMeta) && lineMeta.length > 0;
  const metas = Array.isArray(lineMeta) ? lineMeta : null;
  const ctxPkts = Array.isArray(contextPackets) ? contextPackets : null;
  const chunks = [];
  for (let i = 0; i < texts.length; i += CHUNK_SIZE) {
    chunks.push({
      texts: texts.slice(i, i + CHUNK_SIZE),
      meta: metas ? metas.slice(i, i + CHUNK_SIZE) : null,
      ctx: ctxPkts ? ctxPkts.slice(i, i + CHUNK_SIZE) : null
    });
  }

  const pinEval = spModelSel && spModelSel.batchIsContextEvalComparison(lineMeta);
  const results = [];
  let usedModel = null;

  async function runChunk(chunk) {
    return executeGeminiCallWithAdaptiveModel(
      chunk.texts,
      apiKey,
      systemPrompt,
      includeProfiles ? chunk.meta : null,
      includeProfiles,
      includeRequestIds,
      chunk.ctx,
      jobCtl,
      { snapshotModel: modelName, pinEval }
    );
  }

  if (chunks.length > 0) {
    jobCtl?.assertActive?.();
    const firstRes = await runChunk(chunks[0]);
    usedModel = firstRes.usedModel;
    results.push(...firstRes.translationsKeyed);

    const remainingChunks = chunks.slice(1);
    const CONCURRENCY = 2;
    for (let i = 0; i < remainingChunks.length; i += CONCURRENCY) {
      jobCtl?.assertActive?.();
      const batch = remainingChunks.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(batch.map((chunk) => runChunk(chunk)));
      for (const r of batchResults) {
        usedModel = r.usedModel || usedModel;
        results.push(...r.translationsKeyed);
      }
    }
  }

  return { translationsKeyed: results, usedModel: usedModel || getGeminiStandardModelId() };
}

/**
 * 許可リスト内で最大候補数まで切替。評価バッチは pin。
 */
async function executeGeminiCallWithAdaptiveModel(
  chunkTexts,
  apiKey,
  systemPrompt,
  lineMeta,
  includeProfiles,
  includeRequestIds,
  contextPackets,
  job,
  options
) {
  const opts = options || {};
  const pinEval = opts.pinEval === true;
  const snapshotModel = opts.snapshotModel ? String(opts.snapshotModel) : null;
  const maxSwitches = spModelSel ? spModelSel.candidateIdsInOrder().length : 1;
  let switchCount = 0;
  let lastError = null;
  let sharedQuotaSeen = false;
  const modelsAttempted = [];
  let httpSendCount = 0;

  if (spModelSel && spModelSel.isGeminiHalted(geminiRuntime)) {
    const err = makeNoEligibleGeminiError();
    err.failureStage = "pre_call_halt";
    throw err;
  }

  const models = spModelSel
    ? spModelSel.buildModelAttemptOrder(geminiRuntime, { snapshotModel, pinEval })
  : [getGeminiStandardModelId()];

  if (!models.length) {
    const err = makeNoEligibleGeminiError();
    err.failureStage = "empty_attempt_order";
    throw err;
  }
  await waitForGeminiSendPause(job);
  for (const model of models) {
    if (switchCount >= maxSwitches) break;
    job?.assertActive?.();
    try {
      await waitForGeminiSendPause(job);
      httpSendCount++;
      const translationsKeyed = await executeGeminiCall(
        chunkTexts,
        apiKey,
        systemPrompt,
        model,
        lineMeta,
        includeProfiles,
        includeRequestIds,
        contextPackets,
        job
      );
      if (spModelSel && !pinEval) {
        await withGeminiModelOps(async () => {
          spModelSel.clearModelUnavailable(geminiRuntime, model);
          spModelSel.activateModel(geminiRuntime, model, switchCount > 0 ? "switched_after_error" : "success");
          await persistGeminiRuntime();
        });
      }
      return { translationsKeyed, usedModel: model };
    } catch (err) {
      lastError = err;
      err.attemptedModelId = err.attemptedModelId || model;
      err.geminiHttpSendCount = httpSendCount;
      err.geminiModelsAttempted = modelsAttempted.concat(err.attemptedModelId ? [err.attemptedModelId] : []);
      if (err.failureStage === "gemini_keyed_parse" || err.parseReason) {
        err.modelSwitchEligible = false;
        break;
      }
      if (!spModelSel || pinEval) break;
      modelsAttempted.push(model);
      const status = err.status || err.httpStatus || 500;
      const bodyText = err.bodyText || err.message || "";
      const headerRetryMs = typeof err.retryAfterMs === "number" ? err.retryAfterMs : null;
      const cls = spModelSel.enrichClassificationWithRetry(
        spModelSel.classifyGeminiHttpError(status, bodyText),
        bodyText,
        headerRetryMs
      );
      err.geminiErrorKind = cls.kind;
      err.retryAfterMs = cls.retryAfterMs ?? err.retryAfterMs ?? null;
      err.quotaRetryAt = cls.quotaRetryAt ?? err.quotaRetryAt ?? null;
      if (cls.kind === "auth_failure") break;
      if (cls.stopAllCandidates || cls.kind === "shared_quota") {
        sharedQuotaSeen = true;
        break;
      }
      if (!cls.switchable && cls.kind !== "rate_limit_short") break;
      await withGeminiModelOps(async () => {
        const now = Date.now();
        if (cls.permanentUnavailable || cls.kind === "free_tier_limit_zero") {
          spModelSel.markModelUnavailable(geminiRuntime, model, cls.kind);
        } else if (cls.excludeModel || cls.kind === "rate_limit_short") {
          const until = cls.kind === "rate_limit_short" && spSendPace
            ? spSendPace.rateLimitPauseUntilFromClassification(cls, now)
            : cls.kind === "server_error"
              ? now + SERVER_ERROR_EXCLUDE_MS
              : typeof cls.excludeUntilMs === "number"
                ? cls.excludeUntilMs
                : now + 15 * 60 * 1000;
          spModelSel.excludeModel(geminiRuntime, model, until, cls.kind);
          if (cls.kind === "rate_limit_short" && spSendPace) {
            spSendPace.noteGeminiSendPause(geminiRuntime, until);
          }
        }
        const eligible = spModelSel.getEligibleIdsFromRuntime(geminiRuntime);
        const next = spModelSel.pickFirstUsableCandidate(geminiRuntime, eligible, now);
        if (next && next !== model) {
          spModelSel.activateModel(geminiRuntime, next, cls.kind);
        } else if (
          !next &&
          spModelSel.shouldSetHaltWhenNoGeminiCandidate(geminiRuntime, eligible, now, cls.kind)
        ) {
          spModelSel.setGeminiHalt(geminiRuntime, "no_eligible_model", "all_candidates_blocked");
        }
        await persistGeminiRuntime();
      });
      if (cls.kind === "rate_limit_short" && spSendPace) {
        err.isRetryable = true;
        err.geminiSendPauseUntil = spSendPace.getSendPauseUntil(geminiRuntime);
        err.quotaRetryAt = err.geminiSendPauseUntil;
        const next = spModelSel.pickFirstUsableCandidate(
          geminiRuntime,
          spModelSel.getEligibleIdsFromRuntime(geminiRuntime)
        );
        if (next && next !== model) {
          switchCount++;
          continue;
        }
        break;
      }
      if (!cls.switchable) break;
      switchCount++;
      continue;
    }
  }

  if (lastError) {
    if (sharedQuotaSeen) lastError.stopAllCandidates = true;
    lastError.failureStage = lastError.failureStage || "gemini_model_switch";
    if (typeof lastError.geminiHttpSendCount !== "number") {
      lastError.geminiHttpSendCount = httpSendCount;
    }
    if (!Array.isArray(lastError.geminiModelsAttempted) || !lastError.geminiModelsAttempted.length) {
      lastError.geminiModelsAttempted = modelsAttempted.length ? modelsAttempted.slice() : [];
    }
    throw lastError;
  }
  const ex = new Error("Geminiモデル候補をすべて試行しました");
  ex.failureStage = "gemini_model_exhausted";
  ex.isRetryable = false;
  throw ex;
}

/** テスト互換エイリアス */
async function executeGeminiCallWithFixedModel(chunkTexts, apiKey, systemPrompt, lineMeta, includeProfiles, includeRequestIds, contextPackets, job = null) {
  return executeGeminiCallWithAdaptiveModel(
    chunkTexts,
    apiKey,
    systemPrompt,
    lineMeta,
    includeProfiles,
    includeRequestIds,
    contextPackets,
    job,
    {}
  );
}

async function executeGeminiCallWithSmartFallback(chunkTexts, apiKey, systemPrompt, preferredModel, lineMeta, includeProfiles, includeRequestIds, contextPackets, job = null) {
  return executeGeminiCallWithAdaptiveModel(
    chunkTexts,
    apiKey,
    systemPrompt,
    lineMeta,
    includeProfiles,
    includeRequestIds,
    contextPackets,
    job,
    { snapshotModel: preferredModel }
  );
}

function stripModelJsonFence(raw) {
  if (raw == null) return "";
  return String(raw)
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/, "")
    .trim();
}

/**
 * 文字列リテラルを考慮して最外側の JSON 配列部分だけ取り出す（前後の説明文・切り詰め対策）
 */
function extractOutermostJsonArray(text) {
  const s = typeof text === "string" ? text : "";
  const start = s.indexOf("[");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

function extractJsonStringElements(text) {
  const out = [];
  const s = typeof text === "string" ? text : "";
  const re = /"(?:\\.|[^"\\])*"/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    try {
      const val = JSON.parse(m[0]);
      if (typeof val === "string") out.push(val);
    } catch (_e) {
      // skip malformed fragment
    }
  }
  return out;
}

/**
 * Gemini 翻訳応答（JSON 配列）の解析。件数不一致は line-split に落とさず再試行可能エラーとする。
 */
function parseGeminiTranslationArray(rawText, expectedCount) {
  const expected = typeof expectedCount === "number" && expectedCount > 0 ? expectedCount : 0;
  if (expected === 0) return [];

  const cleanJson = stripModelJsonFence(rawText);
  const candidates = [cleanJson, extractOutermostJsonArray(cleanJson)].filter(Boolean);
  const uniq = [...new Set(candidates)];

  let parseError = null;
  for (const candidate of uniq) {
    try {
      const parsed = JSON.parse(candidate);
      if (!Array.isArray(parsed)) continue;
      if (parsed.length !== expected) {
        const err = new Error(`翻訳件数不一致: 入力${expected}件 出力${parsed.length}件`);
        err.isRetryable = true;
        throw err;
      }
      const out = [];
      for (let j = 0; j < expected; j++) {
        const val = parsed[j];
        if (typeof val !== "string" || !val.trim()) {
          const err = new Error(`翻訳${j + 1}件目が空または無効です`);
          err.isRetryable = true;
          throw err;
        }
        out.push(val);
      }
      return out;
    } catch (e) {
      if (e && e.message && e.message.includes("翻訳件数不一致")) throw e;
      if (e && e.message && e.message.includes("件目が空")) throw e;
      parseError = e;
    }
  }

  const fromStrings = extractJsonStringElements(cleanJson);
  if (fromStrings.length >= expected) {
    const slice = fromStrings.slice(0, expected);
    if (slice.every((v) => typeof v === "string" && v.trim())) {
      console.warn("[SouthPark-AI] Recovered translations via string-element fallback");
      return slice;
    }
  }

  const lines = cleanJson.split("\n")
    .map((l) => l.replace(/^["'\d.\-\s[\]]+/, "").replace(/["',\]]+$/, "").trim())
    .filter(Boolean);
  if (lines.length >= expected) {
    return lines.slice(0, expected);
  }

  const err = new Error(`翻訳データの解析に失敗しました: ${cleanJson.slice(0, 160)}...`);
  err.isRetryable = true;
  if (parseError) err.cause = parseError;
  throw err;
}

/**
 * Gemini 単体呼び出し
 */
async function executeGeminiCall(chunkTexts, apiKey, systemPrompt, modelName, lineMeta, includeProfiles, includeRequestIds, contextPackets, job = null) {
  job?.assertActive?.();
  const model = modelName || getGeminiStandardModelId();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const promptText = buildTranslationPrompt(
    systemPrompt,
    chunkTexts,
    lineMeta,
    includeProfiles,
    includeRequestIds === true,
    contextPackets
  );

  const safetySettings = [
    { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" },
    { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH" },
    { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_ONLY_HIGH" },
    { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" }
  ];

  let res = await sendApiRequest(url, promptText, safetySettings, true, job?.abortSignal);

  if (!res.ok && res.status === 400) {
    job?.assertActive?.();
    res = await sendApiRequest(url, promptText, null, false, job?.abortSignal);
  }

  if (!res.ok) {
    const errText = await res.text();
    const err = new Error(`(${res.status}) ${errText}`);
    err.status = res.status;
    err.httpStatus = res.status;
    err.bodyText = errText;
    err.attemptedModelId = model;
    err.httpSucceeded = false;
    err.responseKind = "gemini_http_error";
    err.failureStage = "gemini_http_error";
    if (spModelSel) {
      const headerRetryMs = res.headers && res.headers.get
        ? spModelSel.parseRetryAfterHeaderMs(res.headers.get("Retry-After"))
        : null;
      const cls = spModelSel.enrichClassificationWithRetry(
        spModelSel.classifyGeminiHttpError(res.status, errText),
        errText,
        headerRetryMs
      );
      err.geminiErrorKind = cls.kind;
      err.isRetryable = cls.isRetryable;
      err.retryAfterMs = cls.retryAfterMs;
      err.quotaRetryAt = cls.quotaRetryAt;
      if (cls.stopAllCandidates) err.stopAllCandidates = true;
    }
    throw err;
  }

  const data = await res.json();
  const candidate = data.candidates?.[0];
  if (!candidate || !candidate.content?.parts?.[0]?.text) {
    const reason = candidate?.finishReason || "EMPTY";
    throw new Error(`Geminiから応答を取得できませんでした (理由: ${reason})`);
  }

  const rawText = candidate.content.parts[0].text;
  const contract = getBatchResponseContract();
  const requestIds = (lineMeta || []).map((row) => row && row.requestId).filter(Boolean);
  if (!contract || requestIds.length !== chunkTexts.length) {
    const err = new Error("requestId が不足しているため応答を受理できません");
    err.isRetryable = false;
    throw err;
  }
  const parsed = contract.parseGeminiKeyedTranslationResponse(rawText, requestIds);
  if (!parsed.ok) {
    const err = new Error(`翻訳データの解析に失敗しました (${parsed.reason || "unknown"})`);
    err.isRetryable = false;
    err.failureStage = "gemini_keyed_parse";
    err.parseReason = parsed.reason || "unknown";
    err.rowIssue = parsed.rowIssue || null;
    err.attemptedModelId = model;
    err.httpSucceeded = true;
    err.responseKind = "gemini_keyed";
    throw err;
  }
  return parsed.rows;
}

function parseGeminiKeyedTranslationResponse(rawText, expectedIds) {
  const contract = getBatchResponseContract();
  if (!contract || !contract.parseGeminiKeyedTranslationResponse) {
    return { ok: false, reason: "no_contract" };
  }
  return contract.parseGeminiKeyedTranslationResponse(rawText, expectedIds);
}

async function sendApiRequest(url, promptText, safetySettings, useJsonMode, abortSignal) {
  const body = {
    contents: [
      {
        parts: [{ text: promptText }]
      }
    ],
    generationConfig: {
      temperature: 0.6
    }
  };

  if (useJsonMode) {
    body.generationConfig.responseMimeType = "application/json";
  }
  if (safetySettings) {
    body.safetySettings = safetySettings;
  }

  const fetchOpts = {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  };
  if (abortSignal) {
    fetchOpts.signal = abortSignal;
  }
  return await fetch(url, fetchOpts);
}

/**
 * DeepL API による翻訳
 */
async function translateWithDeepL(texts, apiKey, apiType, targetLang = "JA", job = null) {
  if (!spDeepL) throw new Error("DeepL クライアントが利用できません。");

  const CHUNK_SIZE = 50;
  const results = [];

  for (let i = 0; i < texts.length; i += CHUNK_SIZE) {
    job?.assertActive?.();
    const chunk = texts.slice(i, i + CHUNK_SIZE);
    const req = spDeepL.buildDeepLTranslateRequest(apiKey, apiType, chunk, targetLang);
    const fetchOpts = {
      method: req.method,
      headers: req.headers,
      body: req.body
    };
    if (job?.abortSignal) fetchOpts.signal = job.abortSignal;
    const res = await fetch(req.url, fetchOpts);
    if (!res.ok) {
      let detail = null;
      try {
        detail = await res.json();
      } catch (_e) {
        detail = null;
      }
      throw spDeepL.createDeepLHttpError(res.status, detail);
    }

    const data = await res.json();
    const translatedList = (data.translations || []).map((t) => t.text);
    if (translatedList.length !== req.textCount) {
      const err = new Error(
        `DeepL応答件数不一致: 送信 ${req.textCount} 件、受信 ${translatedList.length} 件`
      );
      err.isRetryable = true;
      throw err;
    }
    for (let j = 0; j < translatedList.length; j++) {
      const row = translatedList[j];
      if (typeof row !== "string" || !row.trim()) {
        const err = new Error(`DeepL応答 ${j + 1} 件目が空または無効です。`);
        err.isRetryable = true;
        throw err;
      }
    }
    results.push(...translatedList);
  }

  return results;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    classifyError,
    buildBatchErrorResponse,
    getBatchDedupeKey,
    getGeminiStandardModelId,
    getGeminiModelStatusSnapshot,
    resolveBatchModelName,
    executeGeminiCallWithFixedModel,
    executeGeminiCallWithAdaptiveModel,
    executeGeminiCallWithSmartFallback,
    ensureGeminiActiveFromList,
    prepareGeminiTranslationGate,
    reconcileGeminiRuntimeForApiKey,
    makeNoEligibleGeminiError,
    fetchAvailableGeminiModels,
    geminiRuntime,
    setGeminiRuntimeForTests(next) {
      if (!next || typeof next !== "object") return;
      geminiRuntime = spModelSel ? spModelSel.createGeminiModelRuntime(next) : next;
      if (typeof module !== "undefined" && module.exports) {
        module.exports.geminiRuntime = geminiRuntime;
      }
    },
    inFlightRequests,
    MAX_IN_FLIGHT_CACHE,
    createTranslationJobControl,
    parseGeminiTranslationArray,
    parseGeminiKeyedTranslationResponse,
    stripModelJsonFence,
    extractOutermostJsonArray,
    handleTranslateBatch,
    handleTestApiKey,
    translateWithDeepL,
    speechProfileApplies,
    resolveSpeechProfile,
    alignLineMeta,
    formatSpeechProfileGuide,
    lineEligibleForProfileGuide,
    collectSpeakersForProfileGuide,
    formatSpeechDirectiveBlock,
    buildTranslationPrompt,
    formatContextReferenceBlock,
    formatSimpleLineIdBlock,
    SIMPLE_TRANSLATION_DIRECTIVE,
    KOTERA_SUBTITLE_STYLE,
    KOTERA_PURPOSE,
    KOTERA_ACCURACY,
    KOTERA_CHARACTER_VOICE,
    KOTERA_OUTPUT_NOTE,
    UNKNOWN_SPEAKER_RULES,
    SLANG_TRANSLATION_NOTE,
    VOCAL_STAGE_TRANSLATION_NOTE,
    CONTEXT_REFERENCE_TRANSLATION_NOTE,
    NEUTRAL_LINE_NOTE,
    MULTI_SPEAKER_LINE_NOTE,
    PROPER_NOUN_GLOSSARY,
    SpCharacterNameGlossary: nameGlossaryApi
  };
}
