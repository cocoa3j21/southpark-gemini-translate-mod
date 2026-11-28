/**
 * コンテンツ向け薄いラッパ（許可リスト自動選択の単一参照点）。
 * @see gemini_model_selector.js
 */
(function (root) {
  const sel =
    typeof SpGeminiModelSelector !== "undefined" ? SpGeminiModelSelector : null;
  const FALLBACK_ID = "gemini-flash-lite-latest";
  const DEFAULT_ID = sel ? sel.DEFAULT_CANDIDATE_ID : FALLBACK_ID;

  function getDefaultCandidateId() {
    return DEFAULT_ID;
  }

  /** @deprecated 互換名 */
  const GEMINI_STANDARD_MODEL_ID = DEFAULT_ID;

  function getGeminiModelIdForRequest(settings) {
    if (settings && typeof settings.gemini_active_model === "string" && settings.gemini_active_model) {
      return settings.gemini_active_model;
    }
    return DEFAULT_ID;
  }

  function geminiModelTokenForCache(settings) {
    return getGeminiModelIdForRequest(settings);
  }

  const api = {
    GEMINI_STANDARD_MODEL_ID,
    DEFAULT_CANDIDATE_ID: DEFAULT_ID,
    getDefaultCandidateId,
    getGeminiModelIdForRequest,
    geminiModelTokenForCache
  };

  root.SpGeminiStandardModel = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
