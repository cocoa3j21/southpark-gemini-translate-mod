/**
 * Gemini 無料枠向け送信ペース（分間上限・全体一時停止）
 */
(function (root) {
  /** content→background 並列（Gemini 翻訳バッチ） */
  const MAX_CONCURRENT_GEMINI_BATCHES = 1;
  /** 1分あたりの generateContent 相当送信上限（Free Tier RPM 余裕。過去運用では 4→5 で長時間再生の枯渇を緩和） */
  const MAX_GEMINI_SENDS_PER_MINUTE = 5;
  /** RetryInfo が無い分間429の除外・全体停止の既定（ms） */
  const DEFAULT_RATE_LIMIT_PAUSE_MS = 60 * 1000;

  function getSendPauseUntil(runtime) {
    if (!runtime || typeof runtime.sendPauseUntil !== "number") return 0;
    return runtime.sendPauseUntil;
  }

  function noteGeminiSendPause(runtime, untilMs) {
    if (!runtime || typeof untilMs !== "number" || !Number.isFinite(untilMs)) return;
    const now = Date.now();
  const target = untilMs > now ? untilMs : now;
    runtime.sendPauseUntil = Math.max(getSendPauseUntil(runtime), target);
  }

  function pauseRemainingMs(runtime, nowMs) {
    const now = typeof nowMs === "number" ? nowMs : Date.now();
    const until = getSendPauseUntil(runtime);
    return until > now ? until - now : 0;
  }

  function rateLimitPauseUntilFromClassification(cls, nowMs) {
    const now = typeof nowMs === "number" ? nowMs : Date.now();
    if (cls && typeof cls.quotaRetryAt === "number" && cls.quotaRetryAt > now) {
      return cls.quotaRetryAt;
    }
    if (cls && typeof cls.excludeUntilMs === "number" && cls.excludeUntilMs > now) {
      return cls.excludeUntilMs;
    }
    if (cls && typeof cls.retryAfterMs === "number" && cls.retryAfterMs > 0) {
      return now + cls.retryAfterMs;
    }
    return now + DEFAULT_RATE_LIMIT_PAUSE_MS;
  }

  /** 再試行待ちの基準（ms）。過負荷時に短すぎると全滅しやすいため長めに取る */
  const RETRY_BASE_DELAY_MS = 3000;
  /** 指数バックオフの上限（ms） */
  const RETRY_MAX_DELAY_MS = 30000;
  /** ジッター上限（ms）。同時再送の衝突を避ける */
  const RETRY_JITTER_MAX_MS = 1500;

  function delayMsForRetryAttempt(attempt, err) {
    const n = typeof attempt === "number" && attempt > 0 ? attempt : 0;
    const exp = Math.min(RETRY_BASE_DELAY_MS * Math.pow(2, n), RETRY_MAX_DELAY_MS);
    let apiWait = 0;
    if (err && typeof err.quotaRetryAt === "number") {
      apiWait = Math.max(0, err.quotaRetryAt - Date.now());
    } else if (err && typeof err.retryAfterMs === "number" && err.retryAfterMs > 0) {
      apiWait = err.retryAfterMs;
    }
    const base = Math.max(exp, apiWait);
    const jitter = Math.floor(Math.random() * RETRY_JITTER_MAX_MS);
    return base + jitter;
  }

  const api = {
    MAX_CONCURRENT_GEMINI_BATCHES,
    MAX_GEMINI_SENDS_PER_MINUTE,
    DEFAULT_RATE_LIMIT_PAUSE_MS,
    getSendPauseUntil,
    noteGeminiSendPause,
    pauseRemainingMs,
    rateLimitPauseUntilFromClassification,
    delayMsForRetryAttempt
  };

  root.SpGeminiSendPace = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
