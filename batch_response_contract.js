/**
 * バッチ翻訳の requestId と応答 [{ id, text }] 契約（content / background 共通）
 */
(function (root) {
  const FIELD_SEP = "\x1e";

  function clipText(s, max) {
    const t = s == null ? "" : String(s);
    const n = typeof max === "number" ? max : 120;
    return t.length > n ? t.slice(0, n) : t;
  }

  function ensureBatchItemsHaveRequestIds(items, session) {
    const list = Array.isArray(items) ? items : [];
    const sessionId = session && session.id != null ? session.id : 0;
    return list.map((item, index) => {
      if (item && item.requestId) return item;
      const cuePart = item && item.cueId ? String(item.cueId) : `i${index}`;
      const startPart = item && typeof item.start === "number"
        ? String(Math.round(item.start * 1000))
        : "na";
      const endPart = item && typeof item.end === "number"
        ? String(Math.round(item.end * 1000))
        : "na";
      return {
        ...item,
        requestId: `r${sessionId}_${cuePart}_${startPart}_${endPart}_${index}`
      };
    });
  }

  function parseOrigFromStorageKey(key) {
    if (typeof key !== "string" || !key) return null;
    const parts = key.split(FIELD_SEP);
    if (parts[0] === "txt" && parts[1]) return parts[1];
    if (parts[0] === "slot" && parts[3]) return parts[3];
    return null;
  }

  function buildCacheStorageKey(item) {
    if (!item || typeof item !== "object") return "";
    const sp = item.speaker ? String(item.speaker) : "";
    const ms = item.multiSpeaker === true ? "1" : "0";
    const text = typeof item.text === "string" ? item.text : "";
    const st = typeof item.start === "number" ? String(item.start) : "u";
    const en = typeof item.end === "number" ? String(item.end) : "u";
    if (item.cueId) {
      return ["cue", item.cueId, st, en, sp, ms].join(FIELD_SEP);
    }
    return ["slot", st, en, clipText(text, 200), sp, ms].join(FIELD_SEP);
  }

  function translationCacheEntryMatches(item, entry) {
    if (!entry || typeof entry !== "object" || !item) return false;
    const wantSp = item.speaker ? String(item.speaker) : "";
    const gotSp = entry.speaker != null ? String(entry.speaker) : "";
    const wantMs = !!item.multiSpeaker;
    const gotMs = !!entry.multiSpeaker;
    if (wantSp !== gotSp || wantMs !== gotMs) return false;
    const wantText = typeof item.text === "string" ? item.text : "";
    const gotText = typeof entry.orig === "string" ? entry.orig : "";
    if (wantText && wantText !== gotText) return false;
    if (typeof item.start === "number" && typeof entry.start === "number" && item.start !== entry.start) {
      return false;
    }
    if (typeof item.end === "number" && typeof entry.end === "number" && item.end !== entry.end) {
      return false;
    }
    const wantCtx = item.contextFingerprint != null ? String(item.contextFingerprint) : "";
    const gotCtx = entry.contextFingerprint != null ? String(entry.contextFingerprint) : "";
    if (wantCtx !== gotCtx) return false;
    return true;
  }

  function normalizeKeyedRow(row) {
    if (!row || typeof row !== "object") return null;
    const id = row.id || row.requestId || row.request_id;
    const text = row.text != null ? row.text : row.translation;
    if (!id || typeof id !== "string") return null;
    if (typeof text !== "string" || !text.trim()) return null;
    return { id: String(id), text: text.trim() };
  }

  /**
   * @param {string[]} expectedIds
   * @param {Array<{id,text}>|object} keyed
   */
  function validateKeyedTranslations(expectedIds, keyed) {
    const expected = Array.isArray(expectedIds) ? expectedIds.filter(Boolean) : [];
    if (expected.length === 0) return { ok: true, byId: new Map() };

    let rows = [];
    if (Array.isArray(keyed)) {
      rows = keyed.map(normalizeKeyedRow).filter(Boolean);
    } else if (keyed && typeof keyed === "object") {
      rows = Object.entries(keyed).map(([id, text]) => normalizeKeyedRow({ id, text })).filter(Boolean);
    } else {
      return { ok: false, reason: "invalid_payload" };
    }

    const byId = new Map();
    for (const row of rows) {
      if (byId.has(row.id)) {
        return { ok: false, reason: "duplicate_id" };
      }
      byId.set(row.id, row.text);
    }

    for (const id of expected) {
      if (!byId.has(id)) {
        return { ok: false, reason: "missing_id" };
      }
    }
    for (const id of byId.keys()) {
      if (!expected.includes(id)) {
        return { ok: false, reason: "unknown_id" };
      }
    }
    return { ok: true, byId };
  }

  function alignItemsToKeyedTranslations(items, response) {
    const list = Array.isArray(items) ? items : [];
    const expectedIds = list.map((item) => item && item.requestId).filter(Boolean);
    if (expectedIds.length !== list.length) {
      return { ok: false, reason: "missing_request_id" };
    }
    const keyed = response && response.translationsKeyed;
    const validation = validateKeyedTranslations(expectedIds, keyed);
    if (!validation.ok) {
      return { ok: false, reason: validation.reason || "keyed_mismatch" };
    }
    const translations = list.map((item) => validation.byId.get(item.requestId));
    return { ok: true, translations };
  }

  /**
   * K1/K2 契約版: 部分応答（SAFETY 回復など）で届いた requestId だけ受理し、
   * 欠落は missingIndexes に列挙して全体拒否しない。unknown_id / duplicate_id / 全欠落(missing_id) は拒否。
   * 既存 validateKeyedTranslations（strict・全件必須）は不変。
   */
  function validateKeyedPartial(expectedIds, keyed) {
    const expected = Array.isArray(expectedIds) ? expectedIds.filter(Boolean) : [];
    if (expected.length === 0) return { ok: false, reason: "missing_id" };
    let rows = [];
    if (Array.isArray(keyed)) {
      rows = keyed.map(normalizeKeyedRow).filter(Boolean);
    } else if (keyed && typeof keyed === "object") {
      rows = Object.entries(keyed).map(([id, text]) => normalizeKeyedRow({ id, text })).filter(Boolean);
    } else {
      return { ok: false, reason: "invalid_payload" };
    }
    const byId = new Map();
    for (const row of rows) {
      if (byId.has(row.id)) return { ok: false, reason: "duplicate_id" };
      byId.set(row.id, row.text);
    }
    for (const id of byId.keys()) {
      if (!expected.includes(id)) return { ok: false, reason: "unknown_id" };
    }
    let present = 0;
    const missingIds = [];
    for (const id of expected) {
      if (byId.has(id)) present++;
      else missingIds.push(id);
    }
    if (present === 0) return { ok: false, reason: "missing_id" };
    return { ok: true, byId, missingIds };
  }

  function alignItemsToKeyedTranslationsPartial(items, response) {
    const list = Array.isArray(items) ? items : [];
    const expectedIds = list.map((item) => item && item.requestId).filter(Boolean);
    if (expectedIds.length !== list.length) {
      return { ok: false, reason: "missing_request_id" };
    }
    const keyed = response && response.translationsKeyed;
    const validation = validateKeyedPartial(expectedIds, keyed);
    if (!validation.ok) {
      return { ok: false, reason: validation.reason || "keyed_mismatch" };
    }
    const translations = [];
    const missingIndexes = [];
    list.forEach((item, index) => {
      if (validation.byId.has(item.requestId)) {
        translations.push(validation.byId.get(item.requestId));
      } else {
        translations.push(null);
        missingIndexes.push(index);
      }
    });
    return {
      ok: true,
      translations,
      missingIndexes,
      partial: missingIndexes.length > 0
    };
  }

  function formatRequestIdBlock(texts, lineMeta) {
    const list = Array.isArray(texts) ? texts : [];
    const meta = Array.isArray(lineMeta) ? lineMeta : [];
    const rows = list.map((_, index) => {
      const m = meta[index] || {};
      const rid = m.requestId || `line-${index}`;
      const cid = m.id || "";
      return `${index}\trequestId=${rid}${cid ? `\tcueId=${cid}` : ""}`;
    });
    return `【翻訳行 requestId（出力 JSON で requestId を入力どおり返す。IDを新規生成しない）】
${rows.join("\n")}
`;
  }

  function extractRowId(val) {
    if (val && typeof val === "object") {
      return val.requestId || val.id || val.request_id || null;
    }
    return null;
  }

  function extractRowText(val) {
    if (typeof val === "string") return val;
    if (val && typeof val === "object") {
      const t = val.text != null ? val.text : val.translation;
      return typeof t === "string" ? t : null;
    }
    return null;
  }

  /** HTTP エラー本文（Gemini error オブジェクト）が成功応答として渡された場合 */
  function looksLikeGeminiApiErrorJson(rawText) {
    const t = String(rawText || "").trim();
    if (!t.startsWith("{")) return false;
    try {
      const o = JSON.parse(t);
      return !!(o && typeof o === "object" && o.error && typeof o.error === "object");
    } catch (_e) {
      return /"error"\s*:\s*\{/.test(t) && t.indexOf("[") < 0;
    }
  }

  /** invalid_row の構造理由（字幕本文・requestId 値は出さない） */
  function diagnoseInvalidRow(entry, index) {
    const rowIndex = typeof index === "number" ? index : 0;
    if (entry === null || entry === undefined) {
      return { rowIndex, issue: "null_entry" };
    }
    if (typeof entry === "string") {
      return { rowIndex, issue: "legacy_string_element" };
    }
    if (typeof entry !== "object" || Array.isArray(entry)) {
      return { rowIndex, issue: "not_plain_object", valueType: typeof entry };
    }
    const fieldNames = Object.keys(entry);
    const id = extractRowId(entry);
    const textRaw = entry.text != null ? entry.text : entry.translation;
    if (!id) {
      return { rowIndex, issue: "missing_request_id", fieldNames };
    }
    if (typeof id !== "string") {
      return { rowIndex, issue: "request_id_wrong_type", valueType: typeof id, fieldNames };
    }
    if (textRaw == null) {
      return { rowIndex, issue: "missing_text", fieldNames };
    }
    if (typeof textRaw !== "string") {
      return { rowIndex, issue: "text_wrong_type", valueType: typeof textRaw, fieldNames };
    }
    if (!textRaw.trim()) {
      return { rowIndex, issue: "empty_text", fieldNames };
    }
    return { rowIndex, issue: "unknown", fieldNames };
  }

  /**
   * Gemini: requestId 付きオブジェクト配列のみ受理（旧 string[] は拒否）
   */
  function parseGeminiKeyedTranslationResponse(rawText, expectedIds) {
    const expected = Array.isArray(expectedIds) ? expectedIds.filter(Boolean) : [];
    if (expected.length === 0) return { ok: true, rows: [] };

    let clean = String(rawText || "").trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/```\s*$/, "")
      .trim();
    if (looksLikeGeminiApiErrorJson(clean)) {
      return { ok: false, reason: "error_json_in_response" };
    }
    const start = clean.indexOf("[");
    if (start < 0) {
      return { ok: false, reason: "no_array" };
    }
    let depth = 0;
    let inString = false;
    let escape = false;
    let end = -1;
    for (let i = start; i < clean.length; i++) {
      const ch = clean[i];
      if (inString) {
        if (escape) { escape = false; continue; }
        if (ch === "\\") { escape = true; continue; }
        if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end < 0) return { ok: false, reason: "truncated_array" };
    const slice = clean.slice(start, end + 1);
    let parsed;
    try {
      parsed = JSON.parse(slice);
    } catch (_e) {
      return { ok: false, reason: "json_parse" };
    }
    if (!Array.isArray(parsed)) return { ok: false, reason: "not_array" };

    const rows = [];
    for (let i = 0; i < parsed.length; i++) {
      const entry = parsed[i];
      if (typeof entry === "string") {
        return {
          ok: false,
          reason: "legacy_string_array",
          rowIssue: { rowIndex: i, issue: "legacy_string_element" }
        };
      }
      const id = extractRowId(entry);
      const text = extractRowText(entry);
      if (!id || !text || !text.trim()) {
        return { ok: false, reason: "invalid_row", rowIssue: diagnoseInvalidRow(entry, i) };
      }
      rows.push({ id: String(id), text: text.trim() });
    }

    const validation = validateKeyedTranslations(expected, rows);
    if (!validation.ok) {
      return { ok: false, reason: validation.reason };
    }
    return { ok: true, rows };
  }

  function wrapPositionalTranslationsAsKeyed(requestIds, translations) {
    const ids = Array.isArray(requestIds) ? requestIds : [];
    const arr = Array.isArray(translations) ? translations : [];
    if (ids.length !== arr.length) return { ok: false, reason: "count_mismatch" };
    const rows = ids.map((id, i) => {
      const text = arr[i];
      if (typeof text !== "string" || !text.trim()) return null;
      return { id, text: text.trim() };
    });
    if (rows.some((r) => !r)) return { ok: false, reason: "empty_translation" };
    const validation = validateKeyedTranslations(ids, rows);
    if (!validation.ok) return { ok: false, reason: validation.reason };
    return { ok: true, rows };
  }

  const api = {
    FIELD_SEP,
    ensureBatchItemsHaveRequestIds,
    parseOrigFromStorageKey,
    buildCacheStorageKey,
    translationCacheEntryMatches,
    validateKeyedTranslations,
    alignItemsToKeyedTranslations,
    validateKeyedPartial,
    alignItemsToKeyedTranslationsPartial,
    formatRequestIdBlock,
    parseGeminiKeyedTranslationResponse,
    wrapPositionalTranslationsAsKeyed,
    extractRowId,
    extractRowText,
    looksLikeGeminiApiErrorJson,
    diagnoseInvalidRow
  };

  root.SpBatchResponseContract = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
