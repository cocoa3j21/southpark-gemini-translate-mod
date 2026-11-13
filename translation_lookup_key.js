/**
 * 翻訳キャッシュ・インフライトの共通ルックアップキー。
 */
(function (root) {
  const FIELD_SEP = "\x1e";

  function getContract() {
    if (typeof SpBatchResponseContract !== "undefined") return SpBatchResponseContract;
    try {
      return require("./batch_response_contract.js");
    } catch (_e) {
      return null;
    }
  }

  function usesCueIdCache(_style) {
    return true;
  }

  function isCompositeCacheKey(key) {
    if (typeof key !== "string" || !key) return false;
    return key.startsWith(`cue${FIELD_SEP}`) || key.startsWith(`slot${FIELD_SEP}`)
      || key.startsWith(`txt${FIELD_SEP}`) || key.startsWith(`id${FIELD_SEP}`);
  }

  function buildTranslationLookupKey(item, _style, options) {
    const contract = getContract();
    let base = "";
    if (contract && contract.buildCacheStorageKey) {
      base = contract.buildCacheStorageKey(item || {});
    } else {
      const speaker = item && item.speaker ? String(item.speaker) : "";
      const multi = item && item.multiSpeaker === true ? "1" : "0";
      if (item && item.cueId) {
        base = ["cue", item.cueId, "sp", speaker, "ms", multi].join(FIELD_SEP);
      } else {
        const text = item && typeof item.text === "string" ? item.text : "";
        base = ["txt", text, "sp", speaker, "ms", multi].join(FIELD_SEP);
      }
    }
    const ctxFp = options && options.contextFingerprint ? String(options.contextFingerprint) : "";
    if (item && item.contextFingerprint) {
      const fp = String(item.contextFingerprint);
      if (fp) return `${base}${FIELD_SEP}ctxfp${FIELD_SEP}${fp}`;
    }
    if (ctxFp) return `${base}${FIELD_SEP}ctxfp${FIELD_SEP}${ctxFp}`;
    return base;
  }

  const api = {
    FIELD_SEP,
    usesCueIdCache,
    isCompositeCacheKey,
    buildTranslationLookupKey
  };

  root.SpTranslationLookupKey = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
