/**
 * 発声・動作説明の角括弧を表示用に日本語化（翻訳API・キャッシュには触れない）
 */
(function (root) {
  const getGlossary = () => {
    if (typeof SpCharacterNameGlossary !== "undefined") return SpCharacterNameGlossary;
    try {
      return require("./character_name_glossary.js");
    } catch (_e) {
      return null;
    }
  };

  /** @type {Map<string, string>} */
  let englishToJaName = null;

  function buildEnglishToJaNameMap() {
    const map = new Map();
    const glossary = getGlossary();
    if (!glossary || !glossary.getAdoptedEntries) return map;
    for (const row of glossary.getAdoptedEntries()) {
      for (const [en, ja] of row.promptPairs || []) {
        const key = String(en).trim().toLowerCase();
        if (!key || map.has(key)) continue;
        map.set(key, ja);
      }
    }
    return map;
  }

  function resolveAdoptedJapaneseName(englishFragment) {
    if (!englishToJaName) englishToJaName = buildEnglishToJaNameMap();
    const norm = String(englishFragment || "").trim().toLowerCase();
    if (!norm) return null;
    if (englishToJaName.has(norm)) return englishToJaName.get(norm);
    let best = null;
    let bestLen = 0;
    for (const [en, ja] of englishToJaName.entries()) {
      if (norm === en || norm.startsWith(en + " ")) {
        if (en.length > bestLen) {
          bestLen = en.length;
          best = ja;
        }
      }
    }
    return best;
  }

  const NAME_ACTION_PATTERNS = [
    { action: "mumbles", ja: (name) => `${name}のもごもご声` },
    { action: "chuckles", ja: (name) => `${name}がくすくす笑う` },
    { action: "groans", ja: (name) => `${name}のうめき声` },
    { action: "gasps", ja: (name) => `${name}が息を呑む` },
    { action: "laughs", ja: (name) => `${name}の笑い声` },
    { action: "coughs", ja: (name) => `${name}が咳をする` }
  ];

  const STANDALONE_STAGE = [
    { re: /^muffled speech$/i, ja: "くぐもった声" },
    { re: /^sighs$/i, ja: "ため息" },
    { re: /^gasps$/i, ja: "息を呑む" },
    { re: /^laughs$/i, ja: "笑い声" },
    { re: /^groans$/i, ja: "うめき声" },
    { re: /^coughs$/i, ja: "咳" },
    { re: /^dance music pumping$/i, ja: "ダンスミュージックが鳴り響く" }
  ];

  /**
   * 単一の [ ... ] 内テキスト。未知は null（置換しない）。
   */
  function localizeVocalStageBracketInner(inner) {
    const body = String(inner || "").trim();
    if (!body) return null;
    for (const row of STANDALONE_STAGE) {
      if (row.re.test(body)) return row.ja;
    }
    for (const pat of NAME_ACTION_PATTERNS) {
      const m = body.match(new RegExp(`^(.+?)\\s+${pat.action}$`, "i"));
      if (!m) continue;
      const jaName = resolveAdoptedJapaneseName(m[1]);
      if (!jaName) return null;
      return pat.ja(jaName);
    }
    return null;
  }

  function localizeVocalStageBracketsInText(text) {
    if (text == null) return "";
    const source = String(text);
    return source.replace(/\[([^\]]+)\]/g, (full, inner) => {
      const localized = localizeVocalStageBracketInner(inner);
      return localized != null ? `[${localized}]` : full;
    });
  }

  const api = {
    localizeVocalStageBracketInner,
    localizeVocalStageBracketsInText,
    resolveAdoptedJapaneseName,
    resetNameMapForTests: () => { englishToJaName = null; }
  };

  root.SpVocalStageDisplay = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
