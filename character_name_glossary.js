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

  // Wikipedia 日本語版の登場人物一覧（相互確認用のポータル。翻訳時にはアクセスしない）。
  const WIKI_PORTAL_URL =
    "https://ja.wikipedia.org/wiki/%E3%82%B5%E3%82%A6%E3%82%B9%E3%83%91%E3%83%BC%E3%82%AF%E3%81%AE%E7%99%BB%E5%A0%B4%E4%BA%BA%E7%89%A9";

  /**
   * Fandom 日本語版の個別ページ URL を生成する。
   * 既存エントリの手書き percent-encoding と同一形式を維持しつつ、
   * 18名の追加でエンコード誤りを起こさないよう集中化する。
   */
  function fandomJaUrl(pageTitle) {
    return `https://southpark.fandom.com/ja/wiki/${encodeURIComponent(pageTitle)}`;
  }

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
      japaneseName: "マッケイさん",
      japaneseAliases: ["マッケイ先生", "マッケイ"],
      sourceUrl: fandomJaUrl("マッケイ先生"),
      status: "adopted",
      notes: "en: Mr. Mackey。Fandom ページ題名は「マッケイ先生」。字幕・吹替での呼称は「マッケイさん」が安定のため訳語側を採用。",
      promptPairs: [
        ["Mr. Mackey", "マッケイさん"],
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
      id: "timmy_burch",
      englishFormal: "Timmy Burch",
      englishAliases: ["Timmy"],
      japaneseName: "ティミー・バーチ",
      japaneseAliases: ["ティミー"],
      sourceUrl: fandomJaUrl("ティミー・バーチ"),
      status: "adopted",
      notes: "en: Timmy Burch。車いすの同級生。",
      promptPairs: [
        ["Timmy Burch", "ティミー・バーチ"],
        ["Timmy", "ティミー"]
      ]
    },
    {
      id: "jimmy_vulmer",
      englishFormal: "Jimmy Vulmer",
      englishAliases: ["Jimmy", "Jimmy Valmer"],
      japaneseName: "ジミー・ヴァルマー",
      japaneseAliases: ["ジミー"],
      sourceUrl: fandomJaUrl("ジミー・ヴァルマー"),
      status: "adopted",
      notes: "en: Jimmy Valmer。表記揺れ Vulmer / Valmer を両受容（字幕側は Valmer が多い）。",
      promptPairs: [
        ["Jimmy Vulmer", "ジミー・ヴァルマー"],
        ["Jimmy Valmer", "ジミー・ヴァルマー"],
        ["Jimmy", "ジミー"]
      ]
    },
    {
      id: "tweek_tweak",
      englishFormal: "Tweek Tweak",
      englishAliases: ["Tweek"],
      japaneseName: "トゥイーク・トゥイーク",
      japaneseAliases: ["トゥイーク"],
      sourceUrl: fandomJaUrl("トゥイーク・トゥイーク"),
      status: "adopted",
      notes: "en: Tweek Tweak。一般語 tweak を単独キーにしない（話者誤変換防止）。",
      promptPairs: [
        ["Tweek Tweak", "トゥイーク・トゥイーク"],
        ["Tweek", "トゥイーク"]
      ]
    },
    {
      id: "craig_tucker",
      englishFormal: "Craig Tucker",
      englishAliases: ["Craig"],
      japaneseName: "クレイグ・タッカー",
      japaneseAliases: ["クレイグ"],
      sourceUrl: fandomJaUrl("クレイグ・タッカー"),
      status: "adopted",
      notes: "en: Craig Tucker",
      promptPairs: [
        ["Craig Tucker", "クレイグ・タッカー"],
        ["Craig", "クレイグ"]
      ]
    },
    {
      id: "clyde_donovan",
      englishFormal: "Clyde Donovan",
      englishAliases: ["Clyde"],
      japaneseName: "クライド・ドノヴァン",
      japaneseAliases: ["クライド"],
      sourceUrl: fandomJaUrl("クライド・ドノヴァン"),
      status: "adopted",
      notes: "en: Clyde Donovan",
      promptPairs: [
        ["Clyde Donovan", "クライド・ドノヴァン"],
        ["Clyde", "クライド"]
      ]
    },
    {
      id: "tolkien_black",
      englishFormal: "Tolkien Black",
      englishAliases: ["Token Black"],
      japaneseName: "トールキン・ブラック",
      japaneseAliases: ["トールキン"],
      sourceUrl: fandomJaUrl("トールキン・ブラック"),
      status: "adopted",
      notes: "en: Tolkien Black。字幕側の旧表記 Token Black を併記。一般語 token を単独キーにしない。",
      promptPairs: [
        ["Tolkien Black", "トールキン・ブラック"],
        ["Token Black", "トールキン・ブラック"]
      ]
    },
    {
      id: "bebe_stevens",
      englishFormal: "Bebe Stevens",
      englishAliases: ["Bebe"],
      japaneseName: "ベーベ・スティーヴンス",
      japaneseAliases: ["ベーベ"],
      sourceUrl: fandomJaUrl("ベーベ・スティーヴンス"),
      status: "adopted",
      notes: "en: Bebe Stevens",
      promptPairs: [
        ["Bebe Stevens", "ベーベ・スティーヴンス"],
        ["Bebe", "ベーベ"]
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
      id: "sharon_marsh",
      englishFormal: "Sharon Marsh",
      englishAliases: ["Sharon"],
      japaneseName: "シャロン・マーシュ",
      japaneseAliases: ["シャロン"],
      sourceUrl: fandomJaUrl("シャロン・マーシュ"),
      status: "adopted",
      notes: "en: Sharon Marsh。Stan の母。marsh 単独は一般語のためキー化しない。",
      promptPairs: [
        ["Sharon Marsh", "シャロン・マーシュ"],
        ["Sharon", "シャロン"]
      ]
    },
    {
      id: "shelley_marsh",
      englishFormal: "Shelley Marsh",
      englishAliases: ["Shelly Marsh"],
      japaneseName: "シェリー・マーシュ",
      japaneseAliases: ["シェリー"],
      sourceUrl: fandomJaUrl("シェリー・マーシュ"),
      status: "adopted",
      notes: "en: Shelley Marsh。Stan の姉。字幕側の表記 Shelly Marsh を併記。",
      promptPairs: [
        ["Shelley Marsh", "シェリー・マーシュ"],
        ["Shelly Marsh", "シェリー・マーシュ"]
      ]
    },
    {
      id: "gerald_broflovski",
      englishFormal: "Gerald Broflovski",
      englishAliases: ["Gerald"],
      japaneseName: "ジェラルド・ブロフロフスキー",
      japaneseAliases: ["ジェラルド"],
      sourceUrl: fandomJaUrl("ジェラルド・ブロフロフスキー"),
      status: "adopted",
      notes: "en: Gerald Broflovski。Kyle の父。",
      promptPairs: [
        ["Gerald Broflovski", "ジェラルド・ブロフロフスキー"],
        ["Gerald", "ジェラルド"]
      ]
    },
    {
      id: "sheila_broflovski",
      englishFormal: "Sheila Broflovski",
      englishAliases: ["Sheila"],
      japaneseName: "シーラ・ブロフロフスキー",
      japaneseAliases: ["シーラ"],
      sourceUrl: fandomJaUrl("シーラ・ブロフロフスキー"),
      status: "adopted",
      notes: "en: Sheila Broflovski。Kyle の母。",
      promptPairs: [
        ["Sheila Broflovski", "シーラ・ブロフロフスキー"],
        ["Sheila", "シーラ"]
      ]
    },
    {
      id: "ike_broflovski",
      englishFormal: "Ike Broflovski",
      englishAliases: ["Ike"],
      japaneseName: "アイク・ブロフロフスキー",
      japaneseAliases: ["アイク"],
      sourceUrl: fandomJaUrl("アイク・ブロフロフスキー"),
      status: "adopted",
      notes: "en: Ike Broflovski。Kyle の弟。",
      promptPairs: [
        ["Ike Broflovski", "アイク・ブロフロフスキー"],
        ["Ike", "アイク"]
      ]
    },
    {
      id: "liane_cartman",
      englishFormal: "Liane Cartman",
      englishAliases: ["Liane"],
      japaneseName: "リアン・カートマン",
      japaneseAliases: ["リアン"],
      sourceUrl: fandomJaUrl("リアン・カートマン"),
      status: "adopted",
      notes: "en: Liane Cartman。Cartman の母。",
      promptPairs: [
        ["Liane Cartman", "リアン・カートマン"],
        ["Liane", "リアン"]
      ]
    },
    {
      id: "officer_barbrady",
      englishFormal: "Officer Barbrady",
      englishAliases: ["Barbrady"],
      japaneseName: "バーブラディ巡査",
      japaneseAliases: ["バーブラディ"],
      sourceUrl: fandomJaUrl("バーブラディ巡査"),
      status: "adopted",
      notes: "en: Officer Barbrady。実在人物名とは無関係。",
      promptPairs: [
        ["Officer Barbrady", "バーブラディ巡査"],
        ["Barbrady", "バーブラディ"]
      ]
    },
    {
      id: "mayor_mcdaniels",
      englishFormal: "Mayor McDaniels",
      englishAliases: [],
      japaneseName: "マクダニエルズ市長",
      japaneseAliases: ["マクダニエルズ"],
      sourceUrl: fandomJaUrl("マクダニエルズ市長"),
      status: "adopted",
      notes: "en: Mayor McDaniels。初期シーズン。",
      promptPairs: [["Mayor McDaniels", "マクダニエルズ市長"]]
    },
    {
      id: "pc_principal",
      englishFormal: "PC Principal",
      englishAliases: [],
      japaneseName: "PC校長",
      japaneseAliases: [],
      sourceUrl: fandomJaUrl("ピーシー校長"),
      status: "adopted",
      notes: "en: PC Principal。一般語 pc 単独は誤変換の原因になるためキー化しない。",
      promptPairs: [["PC Principal", "PC校長"]]
    },
    {
      id: "mr_hankey",
      englishFormal: "Mr. Hankey",
      englishAliases: [],
      japaneseName: "ミスター・ハンキー",
      japaneseAliases: ["ハンキー"],
      sourceUrl: fandomJaUrl("ミスター・ハンキー"),
      status: "adopted",
      notes: "en: Mr. Hankey。クリスマス回頻出。",
      promptPairs: [["Mr. Hankey", "ミスター・ハンキー"]]
    },
    {
      id: "towelie",
      englishFormal: "Towelie",
      englishAliases: [],
      japaneseName: "タオリー",
      japaneseAliases: [],
      sourceUrl: fandomJaUrl("タオリー"),
      status: "adopted",
      notes: "en: Towelie。一般語 towel 単独はキー化しない。",
      promptPairs: [["Towelie", "タオリー"]]
    },
    {
      id: "chef",
      englishFormal: "Jerome McElroy",
      englishAliases: ["Chef"],
      japaneseName: "シェフ",
      japaneseAliases: [],
      sourceUrl: fandomJaUrl("シェフ"),
      status: "adopted",
      notes: "en: Chef。ポータル主要一覧掲載。固有名 Jerome McElroy はプロンプトに出さない（話者誤変換防止）。",
      promptPairs: [["Chef", "シェフ"]]
    },
    {
      id: "mr_slave",
      englishFormal: "Mr. Slave",
      englishAliases: [],
      japaneseName: "",
      japaneseAliases: [],
      sourceUrl: fandomJaUrl("ミスター・スレイブ"),
      status: "candidate",
      notes: "en: Mr. Slave。訳語が確定していないため候補のみ（プロンプトに行を出さない）。"
    },
    {
      id: "terrance",
      englishFormal: "Terrance",
      englishAliases: ["Terrance Henry Stoot"],
      japaneseName: "テレンス",
      japaneseAliases: [],
      sourceUrl: WIKI_PORTAL_URL,
      status: "adopted",
      notes: "2026-11-29 実測で採用。Wikipedia JA 登場人物一覧「テレンス&フィリップ（Terrance and Phillip）」本名はテレンス・ヘンリーストゥート。**テランス は誤記**。Fandom ja 個別ページは 403 で確認不能のため wiki 側を採用根拠とした。",
      promptPairs: [
        ["Terrance", "テレンス"],
        ["Terrance and Phillip", "テレンス&フィリップ"]
      ]
    },
    {
      id: "phillip",
      englishFormal: "Phillip",
      englishAliases: ["Phillip Niles Argyle"],
      japaneseName: "フィリップ",
      japaneseAliases: [],
      sourceUrl: WIKI_PORTAL_URL,
      status: "adopted",
      notes: "2026-11-29 実測で採用。Wikipedia JA 同話項（テレンスの相方）。表記揺れ: テレンス＆フィリップ（全角）/ テレンス&フィリップ / テレンスアンドフィリップ。",
      promptPairs: [
        ["Phillip", "フィリップ"]
      ]
    },
    {
      id: "satan",
      englishFormal: "Satan",
      englishAliases: [],
      japaneseName: "サタン",
      japaneseAliases: [],
      sourceUrl: WIKI_PORTAL_URL,
      status: "adopted",
      notes: "2026-11-29 実測で採用。Wikipedia JA「サタン（Satan）」＝地獄の支配者（悪魔）。息子ダミアン（同話項あり）は別エントリ化しない（1 回限りの転校生）。",
      promptPairs: [
        ["Satan", "サタン"]
      ]
    },
    {
      id: "dr_mephisto",
      englishFormal: "Dr. Mephisto",
      englishAliases: ["Dr. Alphonse Mephisto", "Mephisto"],
      japaneseName: "メフィスト博士",
      japaneseAliases: ["メフィスト"],
      sourceUrl: WIKI_PORTAL_URL,
      status: "adopted",
      notes: "2026-11-30 実測で採用。Wikipedia JA L381「メフィスト博士（Dr. Alphonse Mephisto）」。**同名の息子は「タランス・メフィスト（Terrance Mephesto）」で綴りも表記も別**（本エントリの Mephisto とは一致しないため混同しない）。",
      promptPairs: [
        ["Dr. Mephisto", "メフィスト博士"],
        ["Dr. Alphonse Mephisto", "メフィスト博士"],
        ["Mephisto", "メフィスト"]
      ]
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
    WIKI_PORTAL_URL,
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
