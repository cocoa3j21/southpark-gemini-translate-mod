/**
 * 28名の固定語彙（主要人物＋頻出準レギュラー）が翻訳プロンプトに載ることを検証する。
 * 目的は字幕本文・保存キー・REVISION・rawText を触らず、訳語だけを安定させること。
 * 安全側の指示文（話者判定へ流用しない・原文に無い名を足さない等）も不変として固定する。
 */
const assert = require("assert");
const names = require("../character_name_glossary.js");
const cache = require("../translation_revision.js");

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (e) {
    console.error(`  [FAIL] ${name}`, e);
    process.exit(1);
  }
}

const EXPECTED = [
  ["Stan Marsh", "スタン・マーシュ"],
  ["Kyle Broflovski", "カイル・ブロフロフスキー"],
  ["Eric Cartman", "エリック・カートマン"],
  ["Kenny McCormick", "ケニー・マコーミック"],
  ["Butters Stotch", "バターズ・ストッチ"],
  ["Wendy Testaburger", "ウェンディ・テスタバーガー"],
  ["Timmy Burch", "ティミー・バーチ"],
  ["Jimmy Vulmer", "ジミー・ヴァルマー"],
  ["Tweek Tweak", "トゥイーク・トゥイーク"],
  ["Craig Tucker", "クレイグ・タッカー"],
  ["Clyde Donovan", "クライド・ドノヴァン"],
  ["Tolkien Black", "トールキン・ブラック"],
  ["Bebe Stevens", "ベーベ・スティーヴンス"],
  ["Randy Marsh", "ランディ・マーシュ"],
  ["Sharon Marsh", "シャロン・マーシュ"],
  ["Shelley Marsh", "シェリー・マーシュ"],
  ["Gerald Broflovski", "ジェラルド・ブロフロフスキー"],
  ["Sheila Broflovski", "シーラ・ブロフロフスキー"],
  ["Ike Broflovski", "アイク・ブロフロフスキー"],
  ["Liane Cartman", "リアン・カートマン"],
  ["Mr. Garrison", "ギャリソン先生"],
  ["Mr. Mackey", "マッケイさん"],
  ["Chef", "シェフ"],
  ["Officer Barbrady", "バーブラディ巡査"],
  ["Mayor McDaniels", "マクダニエルズ市長"],
  ["PC Principal", "PC校長"],
  ["Mr. Hankey", "ミスター・ハンキー"],
  ["Towelie", "タオリー"]
];

const lines = names.formatAdoptedNamePromptLines();
const block = names.formatCharacterNameGlossaryPrompt();

console.log("=== character name fixed vocabulary (28) ===\n");

test("1. 28名すべてが adopted プロンプト行に含まれる", () => {
  const missing = EXPECTED.filter(([en, ja]) => !lines.includes(`${en} → ${ja}`));
  assert.deepStrictEqual(missing, [], "未収録: " + missing.map((m) => m[0]).join(","));
});

test("2. 件数: adopted >= 28、候補は mr_slave のみ", () => {
  assert.ok(names.getAdoptedEntries().length >= 28, "adopted " + names.getAdoptedEntries().length);
  assert.deepStrictEqual(names.getCandidateEntries().map((r) => r.id), ["mr_slave"]);
});

test("3. 候補（Mr. Slave）はプロンプトへ入れない", () => {
  assert.ok(!block.includes("スレイブ"), "候補がプロンプトに混入");
  assert.ok(block.includes("シェフ"), "Chef は採用済みで入る");
});

test("4. プロンプト行に重複が無い", () => {
  assert.strictEqual(new Set(lines).size, lines.length, "重複行あり");
});

test("5. 安全指示文は不変", () => {
  for (const phrase of [
    "短縮名を不要にフルネームへ広げない",
    "話者判定・口調の根拠にしない",
    "原文にその英語表記",
    "辞書にない固有名を既知キャラへ寄せない",
    "訳文だけ別人物名に差し替えない",
    "dude 等のスラングを固有名詞として扱わない"
  ]) {
    assert.ok(block.includes(phrase), "欠落: " + phrase);
  }
});

test("6. adopted 全件が promptPairs / japaneseName / sourceUrl を持つ", () => {
  for (const row of names.getAdoptedEntries()) {
    assert.ok(Array.isArray(row.promptPairs) && row.promptPairs.length > 0, row.id + " promptPairs 無し");
    assert.ok(typeof row.japaneseName === "string" && row.japaneseName.length > 0, row.id + " japaneseName 無し");
    assert.ok(/^https:\/\//.test(row.sourceUrl || ""), row.id + " sourceUrl 不正");
    for (const [en, ja] of row.promptPairs) {
      assert.ok(typeof en === "string" && en.length > 0, row.id + " 空の英語形");
      assert.ok(typeof ja === "string" && ja.length > 0, row.id + " 空の日本語名");
    }
  }
});

test("7. 一般語を短縮名として固定していない", () => {
  const keys = lines.map((l) => l.split(" → ")[0].toLowerCase());
  for (const bad of ["tweak", "towel", "token", "pc", "dude", "chef de cuisine", "marsh"]) {
    assert.ok(!keys.includes(bad), "一般語が単独キー化: " + bad);
  }
});

test("8. 表記揺れ（Jimmy / Tolkien / Shelley）を両受容する", () => {
  assert.ok(lines.includes("Jimmy Valmer → ジミー・ヴァルマー"));
  assert.ok(lines.includes("Token Black → トールキン・ブラック"));
  assert.ok(lines.includes("Shelly Marsh → シェリー・マーシュ"));
});

test("9. 実在人物は固定していない", () => {
  // 部分一致がキャラ名に当たりうるため、固有名そのもので検査する（バーブラディ ≠ バーブラ・ストライサンド）
  for (const real of ["Streisand", "ストライサンド", "Tom Cruise", "トム・クルーズ", "Lopez", "ジュリア・ロバーツ"]) {
    assert.ok(!block.includes(real), "実在人物が混入: " + real);
  }
  assert.ok(block.includes("バーブラディ巡査"), "巡査側は正常収録");
});

test("10. REVISION=11 は据え置き（辞書追加で契約を変えない）", () => {
  assert.strictEqual(cache.TRANSLATION_REVISION, 11);
});

test("11. 出典定数が公開されている", () => {
  assert.ok(names.PORTAL_URL.includes("southpark.fandom.com/ja/wiki"));
  assert.ok(names.WIKI_PORTAL_URL.includes("ja.wikipedia.org/wiki"));
});

console.log(`\n${passed} tests passed.`);
