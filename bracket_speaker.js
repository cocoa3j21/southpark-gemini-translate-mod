/**
 * 本家字幕の角括弧人物ラベル（cue 先頭のみ）。
 * 分析ツールとは別。許可リスト完全一致のみ。
 */
(function (root) {
  const BRACKET_LABEL_CANONICAL = new Map([
    ["cartman", "Cartman"],
    ["stan", "Stan"],
    ["kyle", "Kyle"],
    ["kenny", "Kenny"],
    ["butters", "Butters"],
    ["wendy", "Wendy"],
    ["randy", "Randy"],
    ["sharon", "Sharon"],
    ["sheila", "Sheila"],
    ["garrison", "Garrison"],
    ["mr. garrison", "Garrison"],
    ["ms. ellen", "Ms. Ellen"],
    ["tom", "Tom"]
  ]);

  const ALLOWLIST_SORTED = [...BRACKET_LABEL_CANONICAL.keys()].sort(
    (a, b) => b.length - a.length
  );

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function bracketLabelRegex() {
  const inner = ALLOWLIST_SORTED.map(escapeRegExp).join("|");
    return new RegExp(`^\\[(${inner})\\]\\s*`, "i");
  }

  const CUE_START_BRACKET_RE = bracketLabelRegex();

  function firstPlainLine(rawText) {
    if (typeof rawText !== "string" || !rawText) return "";
    const plain = rawText
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/\u00a0/g, " ")
      .replace(/\r\n/g, "\n");
    const lines = plain.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
    return lines[0] || "";
  }

  function normalizeBracketInner(inner) {
    return String(inner || "")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
  }

  /**
   * cue 先頭行の [Name] のみ。人物名＋動作は null。
   * @returns {{ speaker: string, speakerSource: 'bracket_label' } | null}
   */
  function extractBracketSpeakerLabelAtCueStart(rawText) {
    const line = firstPlainLine(rawText);
    if (!line) return null;
    const bracketOnly = line.match(/^\[([^\]]+)\]$/);
    const bracketOpen = line.match(CUE_START_BRACKET_RE);
    let inner = null;
    if (bracketOpen) {
      inner = bracketOpen[1];
    } else if (bracketOnly) {
      inner = bracketOnly[1];
    } else {
      return null;
    }
    const norm = normalizeBracketInner(inner);
    if (!BRACKET_LABEL_CANONICAL.has(norm)) {
      for (const key of ALLOWLIST_SORTED) {
        if (norm.startsWith(key + " ")) return null;
      }
      return null;
    }
    return {
      speaker: BRACKET_LABEL_CANONICAL.get(norm),
      speakerSource: "bracket_label"
    };
  }

  function canonicalSpeakerToken(name) {
    if (typeof name !== "string") return "";
    return name.trim().toLowerCase();
  }

  const api = {
    BRACKET_LABEL_CANONICAL,
    escapeRegExp,
    bracketLabelRegex,
    extractBracketSpeakerLabelAtCueStart,
    canonicalSpeakerToken,
    firstPlainLine
  };

  root.SpBracketSpeaker = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
