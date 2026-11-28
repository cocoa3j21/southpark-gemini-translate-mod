/**
 * Gemini SAFETY ブロック後の cue 分割再送・最小マスキング（送信原文のみ）
 */
(function (root) {
  const MASK_BULLET = "\u25cf";

  /** 長い語から先に適用（部分一致の誤マスクを避ける） */
  const SAFETY_MINIMAL_MASK_RULES = [
    {
      pattern: /\bpecker-face\b/gi,
      apply: (match) => {
        const head = match.slice(0, 1);
        return `${head}${MASK_BULLET.repeat(5)}-face`;
      }
    },
    {
      pattern: /\bretards\b/gi,
      apply: (match) => {
        const head = match.slice(0, 1);
        const tail = match.slice(-1);
        const mid = match.length - 2;
        return `${head}${MASK_BULLET.repeat(Math.max(0, mid))}${tail}`;
      }
    },
    {
      pattern: /\bretard\b/gi,
      apply: (match) => `${match.slice(0, 1)}${MASK_BULLET.repeat(Math.max(0, match.length - 1))}`
    },
    {
      pattern: /\bfag\b/gi,
      apply: (match) => `${match.slice(0, 1)}${MASK_BULLET.repeat(Math.max(0, match.length - 1))}`
    }
  ];

  /** 1語を 頭字＋● に置換する共通ヘルパ（既存ルールの形式に合わせる） */
  function maskWord(match) {
    return `${match.slice(0, 1)}${MASK_BULLET.repeat(Math.max(0, match.length - 1))}`;
  }

  /**
   * 追加語彙（既存 SAFETY_MINIMAL_MASK_RULES の4語では覆えないケース向け）。
   * 既存ルールで既に変わった場合は適用しないので、従来挙動は不変。
   */
  const SAFETY_EXTRA_MASK_RULES = [
    { pattern: /\bfaggots?\b/gi, apply: maskWord },
    { pattern: /\bfags\b/gi, apply: maskWord },
    { pattern: /\bniggers?\b/gi, apply: maskWord },
    { pattern: /\bniggas?\b/gi, apply: maskWord },
    { pattern: /\bcunts?\b/gi, apply: maskWord },
    { pattern: /\bwhores?\b/gi, apply: maskWord },
    { pattern: /\bsluts?\b/gi, apply: maskWord },
    { pattern: /\bbitches\b/gi, apply: maskWord },
    { pattern: /\bbitch\b/gi, apply: maskWord },
    { pattern: /\bassholes?\b/gi, apply: maskWord },
    { pattern: /\bmotherfuckers?\b/gi, apply: maskWord },
    { pattern: /\bjackasses\b/gi, apply: maskWord },
    { pattern: /\bjackass\b/gi, apply: maskWord },
    { pattern: /\bdumbasses\b/gi, apply: maskWord },
    { pattern: /\bdumbass\b/gi, apply: maskWord },
    { pattern: /\bbastards?\b/gi, apply: maskWord },
    { pattern: /\bretarded\b/gi, apply: maskWord },
    { pattern: /\btrannys?\b/gi, apply: maskWord },
    { pattern: /\bspics?\b/gi, apply: maskWord },
    { pattern: /\bkikes?\b/gi, apply: maskWord }
  ];

  /**
   * 語彙ルールで何も変わらなかった場合の最終手段。
   * 最も長い英単語を1つだけ部分マスクする（SAFETY ブロック後の再送専用なので
   * 意味保持を優先し、複数語はマスクしない）。
   */
  function applySafetyFallbackMask(text) {
    const raw = typeof text === "string" ? text : String(text ?? "");
    if (!raw) return raw;
    const re = /[A-Za-z][A-Za-z'’-]{5,}/g;
    let target = null;
    let targetIndex = -1;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (!target || m[0].length > target.length) {
        target = m[0];
        targetIndex = m.index;
      }
    }
    if (!target) return raw;
    return raw.slice(0, targetIndex) + maskWord(target) + raw.slice(targetIndex + target.length);
  }

  function applySafetyMinimalMask(text) {
    const raw = typeof text === "string" ? text : String(text ?? "");
    if (!raw) return raw;
    let out = raw;
    for (const rule of SAFETY_MINIMAL_MASK_RULES) {
      out = out.replace(rule.pattern, (m) => rule.apply(m));
    }
    if (out !== raw) return out;
    for (const rule of SAFETY_EXTRA_MASK_RULES) {
      out = out.replace(rule.pattern, (m) => rule.apply(m));
    }
    if (out !== raw) return out;
    return applySafetyFallbackMask(raw);
  }

  function normalizeRatingCategory(category) {
    const c = String(category || "").toUpperCase();
    if (c.includes("HARASSMENT")) return "harassment";
    if (c.includes("HATE")) return "hateSpeech";
    return null;
  }

  /** HARM_CATEGORY_HARASSMENT / HATE_SPEECH の probability のみ抽出 */
  function pickHarassmentHateFromRatings(safetyRatings) {
    const rows = Array.isArray(safetyRatings) ? safetyRatings : [];
    const out = { harassment: null, hateSpeech: null };
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const key = normalizeRatingCategory(row.category);
      if (!key) continue;
      const prob =
        typeof row.probability === "string"
          ? row.probability
          : row.probability != null
            ? String(row.probability)
            : null;
      if (prob) out[key] = prob;
    }
    return out;
  }

  const api = {
    applySafetyMinimalMask,
    applySafetyFallbackMask,
    pickHarassmentHateFromRatings,
    SAFETY_MINIMAL_MASK_RULES,
    SAFETY_EXTRA_MASK_RULES
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.SpGeminiSafetyRecovery = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof self !== "undefined" ? self : this);