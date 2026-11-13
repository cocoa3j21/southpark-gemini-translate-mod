/**
 * キャラクター固有名詞辞書（名前のみ。口調・話者推定には使わない）。
 *
 * 参照: サウスパーク・アーカイブス Wiki（Fandom・ファンwiki・非公式）
 * https://southpark.fandom.com/ja/wiki/ポータル:主要キャラクター
 *
 * 利用上の注意（ライセンスは未確定のため「対応済み」としない）:
 * - Fandom コミュニティコンテンツには CC-BY-SA 系が適用されることが多い。
 * - 本モジュールは名前対応とメタデータのみ。記事本文・画像は転載しない。
 * - 翻訳時に Wiki へアクセスしない。status=adopted の promptPairs のみプロンプトへ渡す。
 */
(function (root) {
  const PORTAL_URL =
    "https://southpark.fandom.com/ja/wiki/%E3%83%9D%E3%83%BC%E3%82%BF%E3%83%AB:%E4%B8%BB%E8%A6%81%E3%82%AD%E3%83%A3%E3%83%A9%E3%82%AF%E3%82%BF%E3%83%BC";

  const CHARACTER_NAME_ENTRIES = [
    {
      id: "stan_marsh",
      englishFormal: "Stan Marsh",
      englishAliases: ["Stanley Marsh", "Stan", "Stanley"],
      japaneseName: "スタン・マーシュ",
      japaneseAliases: ["スタンリー・マーシュ", "スタン", "スタンリー"],
      sourceUrl: "https://southpark.fandom.com/ja/wiki/%E3%82%B9%E3%82%BF%E3%83%B3%E3%83%BB%E3%83%9E%E3%83%BC%E3%82%B7%E3%83%A5",
      status: "adopted",
      notes: "Infobox「スタンリー・“スタン”・マーシュ」。en: Stan Marsh",
      promptPairs: [
        ["Stan Marsh", "スタン・マーシュ"],
        ["Stanley Marsh", "スタンリー・マーシュ"],
        ["Stan", "スタン"],
        ["Stanley", "スタンリー"]
      ]
    },
    {
      id: "eric_cartman",
      englishFormal: "Eric Cartman",
      englishAliases: ["Cartman", "Eric"],
      japaneseName: "エリック・カートマン",
      japaneseAliases: ["カートマン"],
      sourceUrl: "https://southpark.fandom.com/ja/wiki/%E3%82%A8%E3%83%AA%E3%83%83%E3%82%AF%E3%83%BB%E3%82%AB%E3%83%BC%E3%83%88%E3%83%9E%E3%83%B3",
      status: "adopted",
      notes: "en: Eric Cartman",
      promptPairs: [
        ["Eric Cartman", "エリック・カートマン"],
        ["Cartman", "カートマン"],
        ["Eric", "エリック"]
      ]
    },
    {
      id: "kyle_broflovski",
      englishFormal: "Kyle Broflovski",
      englishAliases: ["Kyle"],
      japaneseName: "カイル・ブロフロフスキー",
      japaneseAliases: ["カイル"],
      sourceUrl: "https://southpark.fandom.com/ja/wiki/%E3%82%AB%E3%82%A4%E3%83%AB%E3%83%BB%E3%83%96%E3%83%AD%E3%83%95%E3%83%AD%E3%83%95%E3%82%B9%E3%82%AD%E3%83%BC",
      status: "adopted",
      notes: "en: Kyle Broflovski",
      promptPairs: [
        ["Kyle Broflovski", "カイル・ブロフロフスキー"],
        ["Kyle", "カイル"]
      ]
    },
    {
      id: "kenny_mccormick",
      englishFormal: "Kenny McCormick",
      englishAliases: ["Kenny", "Kenneth McCormick"],
      japaneseName: "ケニー・マコーミック",
      japaneseAliases: ["ケニー"],
      sourceUrl: "https://southpark.fandom.com/ja/wiki/%E3%82%B1%E3%83%8B%E3%83%BC%E3%83%BB%E3%83%9E%E3%82%B3%E3%83%BC%E3%83%9F%E3%83%83%E3%82%AF",
      status: "adopted",
      notes: "en: Kenny McCormick",
      promptPairs: [
        ["Kenny McCormick", "ケニー・マコーミック"],
        ["Kenny", "ケニー"]
      ]
    },
    {
      id: "wendy_testaburger",
      englishFormal: "Wendy Testaburger",
      englishAliases: ["Wendy"],
      japaneseName: "ウェンディ・テスタバーガー",
      japaneseAliases: ["ウェンディ"],
      sourceUrl: "https://southpark.fandom.com/ja/wiki/%E3%82%A6%E3%82%A7%E3%83%B3%E3%83%87%E3%82%A3%E3%83%BB%E3%83%86%E3%82%B9%E3%83%88%E3%83%90%E3%83%BC%E3%82%AC%E3%83%BC",
      status: "adopted",
      notes: "en: Wendy Testaburger。ポータル画像キャプションは「ウエンディ」、ページ題名は「ウェンディ」。",
      promptPairs: [
        ["Wendy Testaburger", "ウェンディ・テスタバーガー"],
        ["Wendy", "ウェンディ"]
      ]
    },
    {
      id: "herbert_garrison",
      englishFormal: "Herbert Garrison",
      englishAliases: ["Mr. Garrison", "Garrison"],
      japaneseName: "ハーバート・ギャリソン",
      japaneseAliases: ["ギャリソン先生"],
      sourceUrl: "https://southpark.fandom.com/ja/wiki/%E3%83%8F%E3%83%BC%E3%83%90%E3%83%BC%E3%83%88%E3%83%BB%E3%82%AE%E3%83%A3%E3%83%AA%E3%82%BD%E3%83%B3",
      status: "adopted",
      notes: "en: Herbert Garrison",
      promptPairs: [
        ["Herbert Garrison", "ハーバート・ギャリソン"],
        ["Mr. Garrison", "ギャリソン先生"],
        ["Garrison", "ギャリソン"]
      ]
    },
    {
      id: "mr_mackey",
      englishFormal: "Mr. Mackey",
      englishAliases: ["Mackey"],
      japaneseName: "マッケイ先生",
      japaneseAliases: ["マッケイ"],
      sourceUrl: "https://southpark.fandom.com/ja/wiki/%E3%83%9E%E3%83%83%E3%82%B1%E3%82%A4%E5%85%88%E7%94%9F",
      status: "adopted",
      notes: "en: Mr. Mackey",
      promptPairs: [
        ["Mr. Mackey", "マッケイ先生"],
        ["Mackey", "マッケイ"]
      ]
    },
    {
      id: "ms_ellen",
      englishFormal: "Ms. Ellen",
      englishAliases: ["Miss Ellen"],
      japaneseName: "エレン先生",
      japaneseAliases: [],
      sourceUrl: "https://southpark.fandom.com/ja/wiki/%E3%82%A8%E3%83%AC%E3%83%B3%E5%85%88%E7%94%9F",
      status: "adopted",
      notes: "en: Ms. Ellen。ポータル主要一覧には未掲載。",
      promptPairs: [
        ["Ms. Ellen", "エレン先生"],
        ["Miss Ellen", "エレン先生"]
      ]
    },
    {
      id: "butters_stotch",
      englishFormal: "Butters Stotch",
      englishAliases: ["Butters"],
      japaneseName: "バターズ・ストッチ",
      japaneseAliases: ["バターズ"],
      sourceUrl: "https://southpark.fandom.com/ja/wiki/%E3%83%90%E3%82%BF%E3%83%BC%E3%82%BA%E3%83%BB%E3%82%B9%E3%83%88%E3%83%83%E3%83%81",
      status: "adopted",
      notes: "en: Butters Stotch",
      promptPairs: [
        ["Butters Stotch", "バターズ・ストッチ"],
        ["Butters", "バターズ"]
      ]
    },
    {
      id: "randy_marsh",
      englishFormal: "Randy Marsh",
      englishAliases: ["Randy"],
      japaneseName: "ランディ・マーシュ",
      japaneseAliases: ["ランディ"],
      sourceUrl: "https://southpark.fandom.com/ja/wiki/%E3%83%A9%E3%83%B3%E3%83%87%E3%82%A3%E3%83%BB%E3%83%9E%E3%83%BC%E3%82%B7%E3%83%A5",
      status: "adopted",
      notes: "en: Randy Marsh",
      promptPairs: [
        ["Randy Marsh", "ランディ・マーシュ"],
        ["Randy", "ランディ"]
      ]
    },
    {
      id: "chef",
      englishFormal: "Jerome McElroy",
      englishAliases: ["Chef"],
      japaneseName: "シェフ",
      japaneseAliases: [],
      sourceUrl: "https://southpark.fandom.com/ja/wiki/%E3%82%B7%E3%82%A7%E3%83%95",
      status: "candidate",
      notes: "ポータル本文に Chef 言及。個別ページ en リンク未確認のため候補のみ。"
    }
  ];

  function getAdoptedEntries() {
    return CHARACTER_NAME_ENTRIES.filter((row) => row.status === "adopted");
  }

  function getCandidateEntries() {
    return CHARACTER_NAME_ENTRIES.filter((row) => row.status === "candidate");
  }

  function formatAdoptedNamePromptLines() {
    const lines = [];
    const seen = new Set();
    for (const row of getAdoptedEntries()) {
      const pairs = row.promptPairs || [];
      for (const [en, ja] of pairs) {
        const key = `${en}\0${ja}`;
        if (seen.has(key)) continue;
        seen.add(key);
        lines.push(`${en} → ${ja}`);
      }
    }
    return lines;
  }

  function formatCharacterNameGlossaryPrompt() {
    const mapping = formatAdoptedNamePromptLines().join("\n");
    return `【固有名詞・人物名（採用済みのみ。Fandom ファンwiki参照・非公式。記事本文は転載しない）】
参照ポータル: ${PORTAL_URL}
${mapping}
短縮名を不要にフルネームへ広げない。一般語（marsh 等）へ置換しない。話者判定・口調の根拠にしない。全文の単純置換は行わない。
呼びかけの Stan / Kyle 等は相手への名前であり、話者の一人称ではない。原文にその英語表記（または明らかな同一人の別表記）が無い箇所へ、採用辞書の日本語名を足さない。
辞書にない固有名を既知キャラへ寄せない。訳文だけ別人物名に差し替えない。dude 等のスラングを固有名詞として扱わない。`;
  }

  const api = {
    PORTAL_URL,
    CHARACTER_NAME_ENTRIES,
    getAdoptedEntries,
    getCandidateEntries,
    formatAdoptedNamePromptLines,
    formatCharacterNameGlossaryPrompt
  };

  root.SpCharacterNameGlossary = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
