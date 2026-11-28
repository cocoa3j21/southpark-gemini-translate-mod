/**
 * 翻訳ルール世代（拡張バージョンとは別）。
 * 次を変えたときだけ TRANSLATION_REVISION を上げる:
 * - 翻訳プロンプト / 人物口調 / 固有名詞表 / 訳に効く後処理
 * 診断・UI・表示同期だけの変更では上げない。
 */
(function (root) {
  // 11: kotera/simple 忠実度・名前混同・文脈参照の指示整合（プロンプトのみ）
  const TRANSLATION_REVISION = 11;

  function contextTranslationTokenForCache(settings) {
    return settings && settings.context_translation_enabled === true ? "ctx1" : "ctx0";
  }

  const CACHE_META_REVISION = "__revision";
  const CACHE_META_ENGINE = "__engine";
  const CACHE_META_MODEL = "__model";

  function modelTokenForCache(settings) {
    if (!settings || typeof settings !== "object") {
      return resolveGeminiCacheModelToken("gemini");
    }
    const engine = settings.engine || "gemini";
    if (engine === "deepl") {
      const type = settings.deepl_type === "pro" ? "pro" : "free";
      return `deepl-${type}`;
    }
    return resolveGeminiCacheModelToken(engine, settings);
  }

  function resolveGeminiCacheModelToken(engine, settings) {
    if (engine === "deepl") return "deepl-free";
    const gem =
      typeof SpGeminiStandardModel !== "undefined" ? SpGeminiStandardModel : null;
    return gem ? gem.geminiModelTokenForCache(settings) : "gemini-flash-lite-latest";
  }

  function buildEpisodeCacheStorageKey(path, style, engine, model, revision, contextToken) {
    const ep = typeof path === "string" ? path : "";
    const sty = typeof style === "string" ? style : "simple";
    const eng = typeof engine === "string" ? engine : "gemini";
    const mod = typeof model === "string" ? model : "gemini-flash-lite-latest";
    const rev = typeof revision === "number" ? revision : TRANSLATION_REVISION;
    const ctx = typeof contextToken === "string" ? contextToken : "ctx0";
    return `sp_cache_r${rev}_${encodeURIComponent(ep)}_${eng}_${encodeURIComponent(mod)}_${sty}_${ctx}`;
  }

  function getEpisodeCacheKeyFromSettings(path, style, settings, revision) {
    const sty = style || (settings && settings.style) || "simple";
    const eng = (settings && settings.engine) || "gemini";
    const mod = modelTokenForCache(settings);
    const rev = typeof revision === "number" ? revision : TRANSLATION_REVISION;
    const ctx = contextTranslationTokenForCache(settings);
    return buildEpisodeCacheStorageKey(path, sty, eng, mod, rev, ctx);
  }

  function isLegacyEpisodeCacheKey(key) {
    if (typeof key !== "string" || !key.startsWith("sp_cache_")) return false;
    return !/^sp_cache_r\d+_/.test(key);
  }

  function cachePayloadMatchesSession(payload, session) {
    if (!payload || typeof payload !== "object" || !session) return false;
    const wantRev = typeof session.revision === "number" ? session.revision : TRANSLATION_REVISION;
    const gotRev = typeof payload[CACHE_META_REVISION] === "number" ? payload[CACHE_META_REVISION] : null;
    if (gotRev !== wantRev) return false;
    if (typeof session.engine === "string" && payload[CACHE_META_ENGINE] && payload[CACHE_META_ENGINE] !== session.engine) {
      return false;
    }
    if (typeof session.model === "string" && payload[CACHE_META_MODEL] && payload[CACHE_META_MODEL] !== session.model) {
      return false;
    }
    return true;
  }

  function attachCacheMetadata(payload, session) {
    const base = payload && typeof payload === "object" ? { ...payload } : {};
    if (!session) return base;
    base[CACHE_META_REVISION] = typeof session.revision === "number" ? session.revision : TRANSLATION_REVISION;
    base[CACHE_META_ENGINE] = session.engine || "gemini";
    base[CACHE_META_MODEL] = session.model || modelTokenForCache(null);
    return base;
  }

  function cachePayloadEntryKeys() {
    return [CACHE_META_REVISION, CACHE_META_ENGINE, CACHE_META_MODEL, "__format", "lines"];
  }

  const api = {
    TRANSLATION_REVISION,
    CACHE_META_REVISION,
    CACHE_META_ENGINE,
    CACHE_META_MODEL,
    modelTokenForCache,
    resolveGeminiCacheModelToken,
    contextTranslationTokenForCache,
    buildEpisodeCacheStorageKey,
    getEpisodeCacheKeyFromSettings,
    isLegacyEpisodeCacheKey,
    cachePayloadMatchesSession,
    attachCacheMetadata,
    cachePayloadEntryKeys
  };

  root.SpTranslationCache = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
